import { useEffect, useCallback, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import type { ProviderId } from '@shared/provider'
import type { useIntegrations } from './hooks/useIntegrations'
import type { SessionComposerDraft } from './app-model'
import { sessionComposerDraftKey, migrateSessionComposerDraft, applyTurnDoneEffects } from './app-model'
import { persistSessionSelection, sessionSelectionAfterTurnDone } from './session-restore'
import { browserStorage } from './browser-storage'
import { recordedSessionModel } from './hooks/useIntegrations'
import { latestSteerCapability } from './steer'
import { useAgentSession as createAgentSession } from './hooks/useAgentSession'
import { runStructuralTransition } from './structural-motion'

export interface AppSessionRuntimeContext {
  activeSessionIdRef: MutableRefObject<string | null>
  localDraftOwnersRef: MutableRefObject<Map<string, { key: string; providerId: ProviderId; agentProfileId?: string; cwd: string | null }>>
  integrations: ReturnType<typeof useIntegrations>
  setSessionDrafts: (update: (drafts: ReadonlyMap<string, SessionComposerDraft>) => ReadonlyMap<string, SessionComposerDraft>) => void
  migrateRightSurface: (from: string, to: string) => void
  markRunFinished: (runId: string) => void
  setWorkspaceRefreshKey: Dispatch<SetStateAction<number>>
  selectSessionId: (id: string | null) => void
  loadProjects: () => void | Promise<void>
  sessionLoading: boolean
  activeSessionId: string | null
  draftKey: string
}

export function useAppSessionRuntime(context: AppSessionRuntimeContext) {
  const { activeSessionIdRef, localDraftOwnersRef, integrations, setSessionDrafts, migrateRightSurface,
    markRunFinished, setWorkspaceRefreshKey, selectSessionId, loadProjects, sessionLoading, activeSessionId, draftKey } = context

  const session = createAgentSession({
    onTurnDone: (event) => {
      const previousSessionId = activeSessionIdRef.current
      const draftOwner = localDraftOwnersRef.current.get(event.runId)
      if (event.sessionId && draftOwner) {
        const capturedKey = sessionComposerDraftKey({ ...draftOwner, sessionId: event.sessionId })
        migrateRightSurface(draftOwner.key, capturedKey)
        integrations.migrateSessionModel(draftOwner.key, capturedKey)
        setSessionDrafts((current) => migrateSessionComposerDraft(current, draftOwner.key, capturedKey))
      }
      markRunFinished(event.runId)
      setWorkspaceRefreshKey((current) => current + 1)
      applyTurnDoneEffects(event, {
        activeSessionId: previousSessionId,
        setActiveSessionId: selectSessionId,
        refreshAfterTurn: integrations.refreshAfterTurn,
        loadProjects
      })
      const selection = sessionSelectionAfterTurnDone(event, previousSessionId, draftOwner)
      if (selection) persistSessionSelection(selection, browserStorage())
    },
    onError: (event) => {
      markRunFinished(event.runId)
      setWorkspaceRefreshKey((current) => current + 1)
      integrations.loadGitDiff()
      loadProjects()
    }
  })
  const presentedSessionId = useRef<string | null>(null)
  const clearPresentedSession = useCallback((...args: Parameters<typeof session.clearTurns>): void => {
    presentedSessionId.current = null
    session.clearTurns(...args)
  }, [session.clearTurns])
  const replacePresentedSession = useCallback((
    sessionId: Parameters<typeof session.replaceWithParsedSession>[0],
    parsed: Parameters<typeof session.replaceWithParsedSession>[1],
    options?: Parameters<typeof session.replaceWithParsedSession>[2],
    onPresented?: () => void
  ): void => {
    const hasContent = parsed.length > 0 || Boolean(options?.activeRun?.items.length)
    const commit = (): void => {
      session.replaceWithParsedSession(sessionId, parsed, options)
      if (hasContent) presentedSessionId.current = sessionId
      onPresented?.()
    }
    if (hasContent && presentedSessionId.current !== sessionId) runStructuralTransition('session', commit)
    else commit()
  }, [session.replaceWithParsedSession])
  const activeSteerTurn = [...session.turns].reverse().find((turn) => !turn.done && !turn.error)
  const steerCapability = activeSteerTurn ? latestSteerCapability(activeSteerTurn.items) ?? null : null
  useEffect(() => {
    if (activeSessionId == null || sessionLoading || integrations.hasSessionModel) return
    const recorded = recordedSessionModel(session.turns)
    if (recorded) integrations.restoreSessionModel(draftKey, recorded)
  }, [activeSessionId, draftKey, integrations.hasSessionModel, integrations.restoreSessionModel, session.turns, sessionLoading])
  return {
    session: { ...session, clearTurns: clearPresentedSession, replaceWithParsedSession: replacePresentedSession },
    steerCapability
  }
}
