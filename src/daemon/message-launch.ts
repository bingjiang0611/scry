import { AsyncLocalStorage } from 'node:async_hooks'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import { isDelegationNotice } from '../host-runtime/orchestration/run-metadata'
import type { ConversationService } from '../main/conversation-service'
import type { ManagedConversationStart } from '../main/conversation-service-deps'
import type { RemoteIntentRouting } from '../main/remote/host-controller'
import type { ManagedLaunch } from '../main/remote/managed-launches'
import type { AgentInputAttachment, AgentStartRequest } from '../shared/runtime'
import type { ProviderId } from '../shared/provider'
import { fleetFirstRunPermission } from './fleet-session'
import { isAgentWake, verifiedWakePrompt } from './agent-wake'
import { restartLaunchPermission } from './local-ops/restart-note'

type Launch = ManagedLaunch<ManagedConversationStart>
type Start = (request: AgentStartRequest, managed: ManagedConversationStart) => Promise<{ runId: string }>

// The outbox already owns the intent. Capture the managed turn instead of submitting a second one.
const starts = new AsyncLocalStorage<Start>()

export function routeMessageStart(fallback: Start) {
  return (request: AgentStartRequest, options?: { managedConversation?: ManagedConversationStart }) => {
    if (!options?.managedConversation) throw new Error('daemon_catalog_start_requires_conversation')
    return (starts.getStore() ?? fallback)(request, options.managedConversation)
  }
}

/** The prompt a queued user message actually delivers: text attachments become explicit blocks. */
function routedPrompt(routing: RemoteIntentRouting): string {
  const prompt = routing.prompt ?? ''
  const textFiles = (routing.attachments ?? []).filter((item) => item.kind === 'text')
  if (textFiles.length === 0) return prompt
  return [prompt, textFiles.map((file) => {
    const content = Buffer.from(file.dataBase64, 'base64').toString('utf8')
    return `<scry_attached_file name=${JSON.stringify(file.name)} mime=${JSON.stringify(file.mimeType)}>\n${content}\n</scry_attached_file>`
  }).join('\n\n')].join('\n\n')
}

function imageAttachments(routing: RemoteIntentRouting): AgentInputAttachment[] {
  return (routing.attachments ?? []).filter((item) => item.kind === 'image').map((item) => ({
    kind: 'image', name: item.name, mimeType: item.mimeType as AgentInputAttachment['mimeType'],
    dataBase64: item.dataBase64, size: item.size
  }))
}

/** The target of a managed send, rebuilt from the intent the user queued. */
function queuedTarget(routing: RemoteIntentRouting, permissionMode: NonNullable<AgentStartRequest['permissionMode']>) {
  return {
    providerId: routing.providerId as ProviderId,
    ...(routing.agentProfileId ? { agentProfileId: routing.agentProfileId } : {}),
    ...(routing.modelId ? { model: { id: routing.modelId, ...(routing.modelProviderId ? { providerId: routing.modelProviderId } : {}) } } : {}),
    ...(routing.effort ? { effort: routing.effort } : {}),
    permissionMode: routing.permissionMode ?? permissionMode
  }
}

export function messageLaunch(
  sink: EventSink,
  service: () => ConversationService,
  onStarted?: (conversationId: string) => void
) {
  return async (ledgerRunId: string, routing: RemoteIntentRouting, verifyProjectChat?: (owner: string) => Promise<void>): Promise<{ permissionMode: NonNullable<AgentStartRequest['permissionMode']>; launch?: Launch; wakePrompt?: string } | undefined> => {
    const project = routing.projectChat
    const run = sink.getRun(ledgerRunId)
    if (!run) {
      if (project) throw new Error('invalid_message_target')
      return
    }
    const verifyTarget = async (): Promise<void> => {
      if (!project || !verifyProjectChat || run.sessionKey !== project.conversationId ||
          run.scope !== 'remote' || run.origin !== 'remote') throw new Error('invalid_message_target')
      await verifyProjectChat(run.ownerActor)
      const current = sink.getRun(ledgerRunId)
      const session = sink.getSession(project.conversationId)
      if (!current || current.intentSeq !== run.intentSeq || current.ownerActor !== run.ownerActor ||
          current.sessionKey !== project.conversationId || current.lifecycle !== 'dispatched' || current.stopState === 'requested' ||
          current.provider !== routing.providerId || current.profile !== (routing.agentProfileId ?? null) ||
          current.cwd !== routing.cwd || current.permissionMode !== (routing.permissionMode ?? null) ||
          current.modelId !== (routing.modelId ?? null) || current.modelProviderId !== (routing.modelProviderId ?? null) ||
          current.effort !== (routing.effort ?? null) || session?.conversationId !== project.conversationId ||
          session.cwd !== routing.cwd || session.archivedAt !== null || session.activeRunId !== ledgerRunId) {
        throw new Error('invalid_message_target')
      }
    }
    if (project) await verifyTarget()
    const permissionMode = run.permissionMode ?? 'default'
    const session = run.sessionKey && sink.getSession(run.sessionKey)
    const restartPermission = restartLaunchPermission(sink, run, routing)
    if (restartPermission) return { permissionMode: restartPermission }
    const fleetPermission = fleetFirstRunPermission(sink, run)
    if (fleetPermission) {
      if (!session || session.conversationId || run.lifecycle !== 'dispatched' ||
          run.provider !== routing.providerId || run.cwd !== routing.cwd ||
          run.profile !== (routing.agentProfileId ?? null) || run.permissionMode !== routing.permissionMode) {
        throw new Error('invalid_message_target')
      }
      return { permissionMode: fleetPermission }
    }
    const wake = isAgentWake(run)
    const wakePrompt = wake ? verifiedWakePrompt(sink, run, routing) : undefined
    if (wake && (run.lifecycle !== 'dispatched' || !wakePrompt)) throw new Error('invalid_wake_target')
    if (!session) return
    const conversationId = session.conversationId
    if (run.origin !== 'agent') {
      // A user's queued message for a managed conversation starts that conversation's next managed
      // turn. Authorization, trust and binding checks already ran for the intent; this seam only
      // proves the projection still describes the same target, then lets ConversationService decide
      // whether the conversation is still writable.
      // Without a managed conversation this seam owns nothing: leaving the override undefined keeps
      // the binding's own permission mode instead of downgrading every older conversation.
      if (!conversationId) return
      if (run.lifecycle !== 'dispatched' || run.provider !== routing.providerId || run.cwd !== routing.cwd ||
          run.profile !== (routing.agentProfileId ?? null)) throw new Error('invalid_message_target')
      const prompt = routedPrompt(routing)
      const attachments = imageAttachments(routing)
      if (!prompt.trim() && attachments.length === 0) throw new Error('invalid_message_target')
      const target = queuedTarget(routing, permissionMode)
      const preview = await service().preview(conversationId, target)
      const launch = await new Promise<Launch>((accept, fail) => {
        let claimed = false
        const start: Start = async (request, managed) => {
          if (project) {
            await verifyTarget()
            if (request.permissionMode !== target.permissionMode || request.agentProfileId !== target.agentProfileId ||
                request.model?.id !== routing.modelId || request.model?.providerId !== routing.modelProviderId ||
                request.effort !== routing.effort ||
                managed.conversationId !== project.conversationId) throw new Error('message_binding_changed')
          }
          if (claimed || managed.conversationId !== conversationId || request.cwd !== run.cwd ||
              request.providerId !== run.provider || request.prompt !== prompt) throw new Error('message_binding_changed')
          claimed = true
          onStarted?.(conversationId)
          return new Promise((resolve, reject) => {
            accept({ request, managedConversation: managed,
              started: runId => resolve({ runId }), failed: reject })
          })
        }
        void starts.run(start, () => service().send({
          ...target, conversationId, expectedRevision: preview.revision,
          expectedContinuationKey: preview.target.continuationKey,
          commandId: ledgerRunId, prompt, ...(attachments.length ? { attachments } : {}),
          selectedItems: preview.missingItems.map((item) => item.ref)
        })).then(result => {
          if (!claimed) fail(new Error(result.status === 'not_sent' ? result.reason : 'message_already_started'))
        }, fail)
      })
      return { permissionMode: target.permissionMode, launch }
    }
    if (!run.grantId && !wake) return
    const prompt = wakePrompt ?? routing.prompt
    // A native-only agent run has no managed conversation to launch; its admitted permission is
    // the answer, exactly as before managed sends existed.
    if (!conversationId) return { permissionMode, ...(wakePrompt ? { wakePrompt } : {}) }
    if (permissionMode !== routing.permissionMode || run.lifecycle !== 'dispatched' || run.provider !== routing.providerId ||
        run.cwd !== routing.cwd || run.profile !== (routing.agentProfileId ?? null) || !prompt) {
      throw new Error('invalid_message_target')
    }
    const target = {
      providerId: run.provider as ProviderId,
      agentProfileId: routing.agentProfileId,
      ...(routing.modelId ? { model: { id: routing.modelId, ...(routing.modelProviderId ? { providerId: routing.modelProviderId } : {}) } } : {}),
      ...(routing.effort ? { effort: routing.effort } : {}),
      permissionMode,
      ...(routing.runtimeProvider ? { runtimeProvider: routing.runtimeProvider as NonNullable<AgentStartRequest['runtimeProvider']> } : {})
    }
    const preview = await service().preview(conversationId, target)
    const launch = await new Promise<Launch>((accept, fail) => {
      let claimed = false
      const start: Start = (request, managed) => {
        if (claimed || managed.conversationId !== conversationId || request.cwd !== run.cwd ||
            request.providerId !== run.provider || request.prompt !== prompt ||
            managed.resumeSessionId !== (routing.resume ?? null)) throw new Error('message_binding_changed')
        claimed = true
        return new Promise((resolve, reject) => {
          accept({
            request,
            managedConversation: wake && isDelegationNotice(run) ? { ...managed, delegationNotice: true } : managed,
            started: runId => {
              resolve({ runId })
              onStarted?.(conversationId)
            },
            failed: reject
          })
        })
      }
      void starts.run(start, () => service().send({
        ...target, conversationId, expectedRevision: preview.revision,
        expectedContinuationKey: preview.target.continuationKey,
        commandId: ledgerRunId, prompt, selectedItems: []
      })).then(result => {
        if (!claimed) fail(new Error(result.status === 'not_sent' ? result.reason : 'message_already_started'))
      }, fail)
    })
    return { permissionMode, launch }
  }
}
