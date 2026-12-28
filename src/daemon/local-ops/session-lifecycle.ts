import { createSessionLifecycle, type SessionDeletionRequest } from '../../main/bootstrap/session-lifecycle'
import { normalizeAgentForkSessionRequest } from '../../shared/runtime'
import type { DaemonLocalOpGroup } from './deps'

export const sessionLifecycleLocalOps: DaemonLocalOpGroup = (deps) => {
  const { catalog, session, publishHint } = deps
  const lifecycle = createSessionLifecycle({
    getRuns: deps.runs,
    appSessionStore: catalog.appSessionStore,
    deleteNativeProjection: deps.links.deleteNativeProjection,
    conversationStore: catalog.conversationStore,
    contextAdmission: session.contextAdmission,
    getStartupManagedRecovery: deps.startupManagedRecovery,
    providerContextKey: session.providerContextKey,
    providerSessionKey: session.providerSessionKey,
    deletingSessions: session.deletingSessions,
    sessionDiffBaselines: session.sessionDiffBaselines,
    sessionBaselineKey: session.sessionBaselineKey,
    recordingBlockedSessions: session.recordingBlockedSessions,
    assertLegacyConversationWriteAllowed: catalog.assertLegacyConversationWriteAllowed,
    sessionByContext: session.sessionByContext,
    adoptingSessionKeys: session.adoptingSessionKeys,
    dockBadge: session.dockBadge,
    appUserDataDir: deps.userDataDir,
    requestRunStop: deps.requestRunStop,
    prepareConversationDeletion: (conversation) => {
      if (!deps.links.prepareConversationDeletion) throw new Error('daemon_capability_unavailable:conversation-deletion')
      return deps.links.prepareConversationDeletion(conversation)
    },
    sideChatCascade: {
      count: (scope) => {
        if (!deps.links.sideChatCascade) throw new Error('daemon_capability_unavailable:side-chat-cascade')
        return deps.links.sideChatCascade.count(scope)
      },
      run: (scope) => {
        if (!deps.links.sideChatCascade) throw new Error('daemon_capability_unavailable:side-chat-cascade')
        return deps.links.sideChatCascade.run(scope)
      }
    },
    publishDataUpdated: (event) => publishHint({ kind: 'data', event }),
    recordSessionMetadata: (input) =>
      deps.getOrchestrationAuthority?.()?.recordSessionMetadata?.(input) ??
      { status: 'unavailable', reason: 'orchestration_authority_unavailable' },
    warnSessionMetadata: (message, error) => deps.log?.(`${message}: ${String(error)}`),
    publishDeleteProgress: (progress) => publishHint({ kind: 'window', channel: 'agent:deleteArchivedProgress', payload: progress })
  })
  const drainDelegationDrafts = async (): Promise<void> => {
    try {
      await deps.links.resumeDelegationDraftCleanup?.()
    } catch (error) {
      deps.log?.(`daemon.delegation-draft-cleanup-failed ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  deps.links.deleteOneSession = async (request, options) => {
    try {
      return await lifecycle.deleteOneSession(request as SessionDeletionRequest, options as Parameters<typeof lifecycle.deleteOneSession>[1])
    } finally {
      await drainDelegationDrafts()
    }
  }
  deps.links.sessionRefFromRequest = (value) => lifecycle.sessionRefFromRequest(value)
  deps.links.changeLegacySessionMetadata = (ref, change, meta) => lifecycle.changeLegacySessionMetadata(ref, change, meta)
  deps.links.reconcileSessionMetadata = lifecycle.reconcileSessionMetadata
  void lifecycle.reconcileSessionMetadata()
  return {
    'agent:deleteSession': async (request: unknown) => {
      try {
        return await lifecycle.deleteOneSession(request as SessionDeletionRequest, { confirm: false, notifyFailure: false })
      } finally {
        await drainDelegationDrafts()
      }
    },
    'agent:renameSession': (request: unknown, title: unknown) => lifecycle.renameSession(request, title),
    'agent:setSessionPinned': (request: unknown, pinned: unknown) => lifecycle.setSessionPinned(request, pinned),
    'agent:setSessionArchived': async (request: unknown, archived: unknown) => {
      return await lifecycle.setSessionArchived(request, archived)
    },
    'agent:listArchivedSessions': () => lifecycle.listArchivedSessions(),
    'agent:forkSession': (payload: unknown) => deps.forkSessionWithAuthority(normalizeAgentForkSessionRequest(payload)),
    'agent:deleteArchivedSessions': async (confirmedCount: unknown) => {
      if (typeof confirmedCount !== 'number' || !Number.isSafeInteger(confirmedCount) || confirmedCount < 0) throw new Error('已存档会话删除未经确认')
      try {
        return await lifecycle.deleteArchivedSessions(confirmedCount)
      } finally {
        await drainDelegationDrafts()
      }
    }
  }
}
