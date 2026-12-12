import { AsyncLocalStorage } from 'node:async_hooks'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import type { ConversationService } from '../main/conversation-service'
import type { ManagedConversationStart } from '../main/conversation-service-deps'
import type { RemoteIntentRouting } from '../main/remote/host-controller'
import type { ManagedLaunch } from '../main/remote/managed-launches'
import type { AgentStartRequest } from '../shared/runtime'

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

export function messageLaunch(sink: EventSink, service: () => ConversationService) {
  return async (ledgerRunId: string, routing: RemoteIntentRouting): Promise<{ permissionMode: NonNullable<AgentStartRequest['permissionMode']>; launch?: Launch } | undefined> => {
    const run = sink.getRun(ledgerRunId)
    if (run?.origin !== 'agent' || !run.grantId) return
    const session = run.sessionKey && sink.getSession(run.sessionKey)
    const permissionMode = run.permissionMode ?? 'default'
    if (!session || permissionMode !== routing.permissionMode || run.lifecycle !== 'dispatched' || run.provider !== routing.providerId ||
        run.cwd !== routing.cwd || run.profile !== (routing.agentProfileId ?? null) || !routing.prompt) {
      throw new Error('invalid_message_target')
    }
    const conversationId = session.conversationId
    if (!conversationId) return { permissionMode }
    const target = { providerId: run.provider, agentProfileId: routing.agentProfileId, permissionMode }
    const preview = await service().preview(conversationId, target)
    const launch = await new Promise<Launch>((accept, fail) => {
      let claimed = false
      const start: Start = (request, managed) => {
        if (claimed || managed.conversationId !== conversationId || request.cwd !== run.cwd ||
            request.providerId !== run.provider || request.prompt !== routing.prompt ||
            managed.resumeSessionId !== (routing.resume ?? null)) throw new Error('message_binding_changed')
        claimed = true
        return new Promise((resolve, reject) => {
          accept({ request, managedConversation: managed,
            started: runId => resolve({ runId }), failed: reject })
        })
      }
      void starts.run(start, () => service().send({
        ...target, conversationId, expectedRevision: preview.revision,
        expectedContinuationKey: preview.target.continuationKey,
        commandId: ledgerRunId, prompt: routing.prompt, selectedItems: []
      })).then(result => {
        if (!claimed) fail(new Error(result.status === 'not_sent' ? result.reason : 'message_already_started'))
      }, fail)
    })
    return { permissionMode, launch }
  }
}
