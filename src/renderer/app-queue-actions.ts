import { useCallback, useLayoutEffect, useRef, useState, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react'
import type { WorkspaceEntry } from '@shared/workspace'
import { OLDER_PAGE_LIMIT, loadOlderPages, withinOlderRapidWindow } from './history-older-batch'
import type { WorkspaceFileTarget } from './workspace-links'
import type { useAgentSession } from './hooks/useAgentSession'
import type { useIntegrations } from './hooks/useIntegrations'
import type { useSessionRightSurfaces } from './hooks/useSessionRightSurfaces'
import type { WorkspaceOpenRequest } from './components/WorkspacePanel'
import { focusComposerUnlessFocusMoved } from './composer-focus'
import type { DraftAttachment } from './app-model'
import { appendWorkspaceReference } from './app-model'
import { workspaceReferenceToken } from './components/WorkspacePanel'

/**
 * D1: the queue is the host's, so this hook keeps only the composer-side actions that are still the
 * window's own: text and attachments in the draft, opening a workspace file, and the stop press.
 */
export interface AppQueueContext {
  session: ReturnType<typeof useAgentSession>
  integrations: ReturnType<typeof useIntegrations>
  cwd: string | null
  selectedProviderSessionId: string | null
  setComposerError: Dispatch<SetStateAction<string | null>>
  setInput: Dispatch<SetStateAction<string>>
  setSlashHidden: Dispatch<SetStateAction<boolean>>
  setDraftAttachments: Dispatch<SetStateAction<DraftAttachment[]>>
  draftStore: ReturnType<typeof import('./composer-drafts').createComposerDraftStore>
  draftKey: string
  taRef: RefObject<HTMLTextAreaElement>
  setWorkspaceOpenRequests: Dispatch<SetStateAction<ReadonlyMap<string, WorkspaceOpenRequest>>>
  workspaceOpenSequenceRef: MutableRefObject<number>
  currentSurface: ReturnType<typeof useSessionRightSurfaces>['current']
  surfacePane: ReturnType<typeof import('./hooks/useResizablePane').useResizablePane>
  dispatchRightSurface: (action: import('./right-surface').RightSurfaceAction) => void
  /** D1: a stop changes what the host holds, so the panel asks again instead of guessing. */
  refreshHostQueue: () => void
}

export function useAppQueueActions(context: AppQueueContext) {
  const { session, integrations, cwd, selectedProviderSessionId, setComposerError, setInput, setDraftAttachments,
    taRef, setWorkspaceOpenRequests, workspaceOpenSequenceRef, currentSurface, surfacePane, dispatchRightSurface,
    refreshHostQueue } = context

  const removeDraftAttachment = (id: string): void => {
    setDraftAttachments((prev) => {
      const next = prev.filter((attachment) => attachment.id !== id)
      const removed = prev.filter((attachment) => attachment.id === id)
      for (const attachment of removed) {
        if (attachment.previewUrl.startsWith('blob:')) URL.revokeObjectURL(attachment.previewUrl)
      }
      return next
    })
  }
  const openWorkspaceFile = useCallback((target: WorkspaceFileTarget): void => {
    if (!cwd) return
    setComposerError(null)
    void window.scry.workspaceResolveFile(target).then(async (resolved) => {
      if (resolved.mode === 'external') {
        const open = resolved.cwd === cwd ? window.scry.workspaceOpenExternal : window.scry.workspaceOpenKnownExternal
        await open({ cwd: resolved.cwd, path: resolved.path })
        return
      }
      surfacePane.restore()
      const request = { id: ++workspaceOpenSequenceRef.current, cwd: resolved.cwd, path: resolved.path }
      setWorkspaceOpenRequests((previous) => new Map(previous).set(currentSurface.id, request))
      dispatchRightSurface({ type: 'open', kind: 'files' })
    }).catch((error) => {
      setComposerError(error instanceof Error ? error.message : String(error))
    })
  }, [cwd, surfacePane.restore, currentSurface.id, dispatchRightSurface])
  const addWorkspaceReference = useCallback((entry: WorkspaceEntry): void => {
    setInput((current) => appendWorkspaceReference(current, workspaceReferenceToken(entry)))
    focusComposerUnlessFocusMoved(taRef, document.activeElement)
  }, [setInput])
  const stopRun = async (): Promise<void> => {
    // D1: the queue is the host's. Stopping the run holds it there; the window has nothing to clear.
    // What it does have to do is ask the host again: the hold is the host's decision, and the panel
    // must show the queue the stop actually left behind.
    await session.stopRun()
    refreshHostQueue()
  }
  const [historyOlderLoading, setHistoryOlderLoading] = useState(false)
  const olderLoad = useRef<{ inFlight: boolean; settledAt: number | null }>({ inFlight: false, settledAt: null })
  const historySessionId = session.historyWindow?.sessionId ?? null
  const historyProviderId = integrations.selectedProviderId
  const historyProfileId = integrations.providerContext.agentProfileId
  useLayoutEffect(() => {
    olderLoad.current = { inFlight: false, settledAt: null }
    setHistoryOlderLoading(false)
  }, [historySessionId, historyProviderId, selectedProviderSessionId, historyProfileId, cwd])
  const loadOlderTurns = async (): Promise<void> => {
    const historyWindow = session.historyWindow
    if (!historyWindow?.hasOlder) return
    if (typeof window.scry.loadSessionOlder !== 'function' || !selectedProviderSessionId) return
    const loadSessionOlder = window.scry.loadSessionOlder
    const sessionId = historyWindow.sessionId
    const externalSessionId = selectedProviderSessionId
    const load = olderLoad.current
    if (load.inFlight) return
    const rapid = withinOlderRapidWindow(load.settledAt, Date.now())
    load.inFlight = true
    setHistoryOlderLoading(true)
    try {
      const page = await loadOlderPages({
        before: historyWindow.offset,
        rapid,
        loadPage: (before) => loadSessionOlder(
          {
            providerId: integrations.selectedProviderId,
            agentProfileId: integrations.providerContext.agentProfileId,
            cwd: cwd ?? '',
            externalSessionId
          },
          { before, limit: OLDER_PAGE_LIMIT }
        ),
        superseded: () => load !== olderLoad.current
      })
      if (load !== olderLoad.current || !page) return
      session.prependOlderTurns(sessionId, page)
    } finally {
      if (load === olderLoad.current) {
        load.inFlight = false
        load.settledAt = Date.now()
        setHistoryOlderLoading(false)
      }
    }
  }

  return { removeDraftAttachment, openWorkspaceFile, addWorkspaceReference, stopRun, loadOlderTurns, historyOlderLoading }
}
