import { conversationChannelTable } from '../../main/bootstrap/conversation'
import { resolveSessionRunIds } from '../../main/db'
import { deleteConversationHistory } from '../../main/conversation-history'
import type { DesktopAttachmentReference } from '../../main/remote/desktop-attachments'
import { localOpCaller } from '../../main/remote/host-local-ops'
import { withoutEvent, type DaemonLocalOpGroup } from './deps'

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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
  const send = ops['conversation:send'] as (request: unknown) => Promise<unknown>
  ops['conversation:send'] = conversationSend.answer(async (request: unknown) => {
    const hydrated = await hydrateManagedSend(deps, request)
    try { return await send(hydrated.request) }
    finally { await hydrated.release() }
  })
  return ops
}
