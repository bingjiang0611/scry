import { conversationChannelTable } from '../../main/bootstrap/conversation'
import { canonicalJson, sha256Hex } from '../../host-runtime/orchestration/canonical-json'
import { resolveSessionRunIds } from '../../main/db'
import { deleteConversationHistory } from '../../main/conversation-history'
import type { Conversation } from '../../shared/conversation'
import type { DesktopAttachmentReference } from '../../main/remote/desktop-attachments'
import { localOpCaller } from '../../main/remote/host-local-ops'
import { withoutEvent, type DaemonLocalOpGroup } from './deps'

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cancelQueuedRuns(deps: Parameters<DaemonLocalOpGroup>[0], conversation: Conversation): number {
  const reader = deps.orchestrationReader?.()
  if (!reader || !('execute' in reader)) return 0
  const names = new Set<string>([conversation.id])
  for (const row of reader.handle.db.prepare(
    'SELECT session_key FROM orch_p_session WHERE conversation_id = ? OR session_key = ?'
  ).all(conversation.id, conversation.id) as Array<{ session_key: string }>) names.add(row.session_key)
  const keys = [...names]
  const rows = reader.handle.db.prepare(
    `SELECT run_id AS runId FROM orch_p_run WHERE lifecycle = 'queued' AND session_key IN (${keys.map(() => '?').join(', ')})`
  ).all(...keys) as Array<{ runId: string }>
  const sink = reader as unknown as { execute: (command: unknown) => { kind: string; reason?: string } }
  for (const { runId } of rows) {
    const payload = { runId, reason: 'conversation_archived' }
    const result = sink.execute({
      type: 'run.stop', commandId: `archive-stop:${runId}:${Date.now()}`, actor: 'system', scope: 'system',
      at: Date.now(), payload, payloadSha256: sha256Hex(canonicalJson(payload))
    })
    if (result.kind === 'rejected') console.warn('[scry] queued run stop was rejected after archive:', runId, result.reason)
  }
  return rows.length
}

async function hydrateManagedSend(deps: Parameters<DaemonLocalOpGroup>[0], request: unknown): Promise<{ request: unknown; release: () => Promise<void> }> {
  if (!record(request) || !Array.isArray(request.attachments) || request.attachments.length === 0 ||
    !request.attachments.every((item) => record(item) && typeof item.attachmentId === 'string')) {
    return { request, release: async () => {} }
  }
  const peer = localOpCaller()
  const controller = deps.attachmentController()
  if (!peer || !controller) throw new Error('daemon_host_not_ready')
  const references = request.attachments.map((item) => ({ ...item, peer })) as unknown as Array<DesktopAttachmentReference & { kind: 'image'; dataBase64: '' }>
  const attachments = await controller.readLocalAttachments(peer, references)
  return {
    request: { ...request, attachments },
    release: async () => {
      try { await controller.removeLocalAttachments(peer, references.map((reference) => reference.attachmentId)) }
      catch (error) { console.warn('[scry] managed conversation attachment cleanup failed:', error) }
    }
  }
}

export const conversationLocalOps: DaemonLocalOpGroup = (deps) => {
  const { catalog, workspace, providers, session, history, conversationSend, publishHint } = deps
  const table = conversationChannelTable({
    resolveKnownProjectDirectory: workspace.resolveKnownProjectDirectory,
    providerContextKey: session.providerContextKey,
    providerSessionKey: session.providerSessionKey,
    contextAdmission: session.contextAdmission,
    getStartupManagedRecovery: deps.startupManagedRecovery,
    appSessionStore: catalog.appSessionStore,
    conversationStore: catalog.conversationStore,
    conversationService: catalog.conversationService,
    assertLegacyConversationWriteAllowed: catalog.assertLegacyConversationWriteAllowed,
    getRuns: deps.runs,
    requestRunStop: deps.requestRunStop,
    cancelQueuedRuns: (conversation) => { cancelQueuedRuns(deps, conversation) },
    providerRegistry: providers.providerRegistry,
    rememberProject: workspace.rememberProject,
    deletingSessions: session.deletingSessions,
    adoptingSessionKeys: session.adoptingSessionKeys,
    dockBadge: session.dockBadge,
    invalidateSessionHistoryLoad: history.invalidateSessionHistoryLoad,
    publishDataUpdated: (event) => publishHint({ kind: 'data', event }),
    deleteOneSession: async (request, options) => {
      if (!deps.links.deleteOneSession) throw new Error('daemon_capability_unavailable:session-delete')
      return await deps.links.deleteOneSession(request, options)
    },
    resolveSessionRunIds,
    deleteConversationHistory,
    deleteConversationProjection: deps.links.deleteConversationProjection,
    appUserDataDir: deps.userDataDir
  })
  deps.links.prepareConversationDeletion = table.prepareConversationDeletion
  deps.links.sideChatCascade = table.sideChatCascade
  const ops = withoutEvent(table.handlers)
  if (deps.projectChat) ops['conversation:projectChat'] = deps.projectChat
  const send = ops['conversation:send'] as (request: unknown) => Promise<unknown>
  ops['conversation:send'] = conversationSend.answer(async (request: unknown) => {
    const hydrated = await hydrateManagedSend(deps, request)
    try { return await send(hydrated.request) }
    finally { await hydrated.release() }
  })
  const removeConversation = ops['conversation:delete'] as ((id: unknown, fingerprint: unknown) => Promise<unknown>) | undefined
  if (removeConversation) {
    ops['conversation:delete'] = async (id, fingerprint) => {
      try {
        return await removeConversation(id, fingerprint)
      } finally {
        try {
          await deps.links.resumeDelegationDraftCleanup?.()
        } catch (error) {
          deps.log?.(`daemon.delegation-draft-cleanup-failed ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
  }
  return ops
}
