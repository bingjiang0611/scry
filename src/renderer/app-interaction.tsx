import { persistSessionSelection } from './session-restore'
import { browserStorage } from './browser-storage'
import { useEffect, useRef, useState } from 'react'
import type { ConversationSummary } from '@shared/conversation-api'
import type { SessionSaveState } from './session-save-state'
import { AppShell } from './app-shell'
import type { RemoteTarget } from './app-types'
import type { RemoteProviderRef } from '@shared/desktop-remote'
import { remoteDraftKey } from './components/RemoteChat'
import { useAppComposer } from './app-composer'
import { useAppRuntimeEffects } from './app-runtime'
import { useAppView } from './app-view'
import { useAppQueueActions } from './app-queue-actions'
import { useHostQueueActionWiring } from './hooks/useHostQueueActionWiring'
import { useEventCallback } from './hooks/useEventCallback'
import { createAppChatProps } from './app-chat-props'
import { useAppSlashCommands } from './hooks/useAppSlashCommands'
import { createSessionActions } from './app-session-actions'
import { useChatNavigation } from './hooks/useChatNavigation'
import { useRemoteWorkbench } from './hooks/useRemoteWorkbench'
import type { SessionRef } from './env'
import type { SettingsTab } from './components/Modals'
import { APP_PANE_LIMITS, useAppPanes, useSessionDetailWatch } from './hooks/useAppPanes'
import { applyProviderCatalogRefresh, type DraftAttachment } from './app-model'
import { focusComposerUnlessFocusMoved } from './composer-focus'
import { useChatBottom } from './hooks/use-chat-bottom'
import { useAppSidebarActions } from './app-sidebar-actions'
import { createConversationActions } from './app-conversation-actions'
import { useAppSessionRuntime } from './app-session-runtime'
import { useAppDraftPersistence } from './app-draft-persistence'
import { usePendingSubmissionReconciliation } from './hooks/usePendingSubmissionReconciliation'
import { useDiffReviewSelection } from './hooks/useDiffReviewSelection'
import { useConversationWorkspace } from './hooks/useConversationWorkspace'
import { useActiveSessionHostQueue } from './hooks/useActiveSessionHostQueue'
import { retryHistoryAction } from './retry-history'
const EMPTY_DRAFT_ATTACHMENTS: DraftAttachment[] = []
type AppInteractionContext = { state: ReturnType<typeof import('./app-state').useAppState> }
export function useAppInteraction(context: AppInteractionContext) {
  const { state } = context
  const { theme, setTheme, composerError, setComposerError, composerSubmitting, setComposerSubmitting, sessionLoading, setSessionLoading,
    sessionCacheVisible, setSessionCacheVisible, sessionSnapshots, sessionEvidenceGap, setSessionEvidenceGap, draftStartPendingRef,
    activeRunHydrated, setActiveRunHydrated, workspace, cwd, setCwd, recent, projects, activeSessionId, loadProjects, chooseFolder,
    removeRecentFolder, workspaceRoots, setRunningRunIds, setWaitingQuestionRunIds, setQuestionKindsByRun, terminalRunIdsRef, localRunIdsRef, localStartsRef, localDraftOwnersRef, markRunStarted,
    markRunFinished, cwdRef, activeSessionIdRef, selectSessionId, showSkills, setShowSkills, showMcp, setShowMcp,
    view, setView, logicalConversation, setLogicalConversation, setConversationError, setConversationAgent,
    conversationProjection, setConversationProjection, switchingAgent, setSwitchingAgent,
    switchingAgentRef, viewRef, integrations, selectedProviderSessionId, draftStore, setSessionDrafts, draftKey, rightSurfaces,
    currentSurface, dispatchRightSurface, migrateRightSurface, rightSurface, terminalOpen, hasSurfaceContext, setScopeDirty, setWorkspaceDirty, workspaceRefreshKey, setWorkspaceRefreshKey, workspaceOpenRequests,
    setWorkspaceOpenRequests, workspaceOpenSequenceRef, confirmWorkspaceTransition, draftContextRef, draftAttachments,
    editingQueuedRunId, setEditingQueuedRunId, releaseDraft, setInput, setDraftAttachments, providerSendBlockedReason,
    sendBlockedReason, sessionWorkspaceMissing, setMissingWorkspaceSessionId, providerCompatibilityIssue } = state
  const sessionRuntime = useAppSessionRuntime({
    activeSessionIdRef, localDraftOwnersRef, integrations, setSessionDrafts, migrateRightSurface,
    markRunFinished, setWorkspaceRefreshKey, selectSessionId, loadProjects, sessionLoading, activeSessionId, draftKey
  })
  const { session, steerCapability } = sessionRuntime
  useSessionDetailWatch(view === 'chat' && session.historyWindow?.sessionId === activeSessionId
    ? session.historyWindow?.projectionKey : undefined)
  const { sidebarPane, surfacePane } = useAppPanes()
  const [turnDiffSelection, setTurnDiffSelection] = useDiffReviewSelection(currentSurface.id)
  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null)
  const [archiveUndo, setArchiveUndo] = useState<{ ref: SessionRef; preview: string } | null>(null)
  const [sessionSaves, setSessionSaves] = useState<ReadonlyMap<string, SessionSaveState>>(() => new Map())
  useConversationWorkspace(view, logicalConversation, cwd, setConversationError, setComposerError)
  // First send, adoption and sidebar navigation all select a logical conversation here.
  useEffect(() => {
    if (view !== 'conversation' || !logicalConversation) return
    persistSessionSelection({
      cwd: logicalConversation.cwd,
      conversationId: logicalConversation.id,
      projectRootId: logicalConversation.projectMain ? logicalConversation.id : logicalConversation.delegation?.parentSessionKey,
      sessionId: null,
      providerId: integrations.selectedProviderId,
      agentProfileId: integrations.providerContext.agentProfileId
    }, browserStorage())
  }, [view, logicalConversation, integrations.selectedProviderId, integrations.providerContext.agentProfileId])
  const {
    remoteTarget, setRemoteTarget, remoteQueueStore, remoteAdoptedSession, setRemoteAdoptedSession, onProjectTargetChange,
    remoteSurfaces, remoteSurface, remoteSurfaceKey, remoteWorkspaceDirty, setRemoteWorkspaceDirty,
    remoteSurfaceTarget, setRemoteSurfaceTarget, remotePanelVisible, dispatchRemoteSurface, desktopConnections
  } = useRemoteWorkbench({ view, surfacePane })
  const scrollRef = useRef<HTMLDivElement>(null)
  const chatNavigation = useChatNavigation(scrollRef, view === 'chat' || view === 'conversation', session.turns.length,
    view === 'conversation' ? logicalConversation?.id : selectedProviderSessionId)
  const { focusedTurnRunId } = chatNavigation
  const { shouldStickToBottomRef, openingSessionBottomRef, requestChatBottom } =
    useChatBottom(scrollRef, chatNavigation.cancel)
  const sessionSelectionSeqRef = useRef(0)
  // Provider selection changes this callback's identity. Runtime subscriptions/bootstrap must
  // not restart with it, or the previous focused run can overwrite an in-flight session choice.
  const selectAgentRef = useRef(integrations.setSelectedId)
  selectAgentRef.current = integrations.setSelectedId
  const taRef = useRef<HTMLTextAreaElement>(null)
  const {
    slashCmds, slashReason, slashLoading, slashSel, setSlashSel,
    slashHidden, setSlashHidden, slashToken, slashOpen, retrySlash, refreshSlashCatalog
  } = useAppSlashCommands(integrations.providerContext, draftStore, draftKey)
  const refreshProviderCatalogs = (): Promise<void> => applyProviderCatalogRefresh({
    invalidateProviderContext: typeof window.scry.invalidateProviderContext === 'function'
      ? () => window.scry.invalidateProviderContext(integrations.providerContext)
      : undefined,
    refreshSkills: showSkills ? integrations.refreshSkills : undefined,
    retrySlash
  })

  useAppDraftPersistence({ draftStore, setComposerError, archiveUndo, setArchiveUndo })
  usePendingSubmissionReconciliation({ draftStore })


  // 崩溃重载后的会话恢复必须复用 canonical pickSession（它会重读会话与运行证据），而它由下面的
  // session actions 提供；effect 在渲染后执行，此处 ref 已赋值。
  const restoreStoredSelectionRef = useRef<((isCurrent: () => boolean) => Promise<'conversation' | void>) | null>(null)
  const sessionNavigationSeqRef = useRef(0)
  useAppRuntimeEffects({
    workspace, activeRunHydrated, setActiveRunHydrated, sessionSelectionSeqRef, sessionNavigationSeqRef, draftStartPendingRef, localRunIdsRef,
    localStartsRef, localDraftOwnersRef, terminalRunIdsRef, requestChatBottom, markRunStarted, setComposerError,
    setSessionLoading, session, selectAgentRef, setSessionCacheVisible, setCwd, selectSessionId, setView,
    activeSessionIdRef, cwdRef, draftContextRef, migrateRightSurface, integrations, setSessionDrafts,
    loadProjects, setRunningRunIds, setWaitingQuestionRunIds, setQuestionKindsByRun,
    setConversationError, restoreStoredSelection: restoreStoredSelectionRef
  })

  // D1: the host queue for this session. It is read before the composer so a send can join the
  // host's queue instead of jumping ahead of it.
  const [hostQueueRefresh, setHostQueueRefresh] = useState(0)
  const { state: hostQueue, release: hostQueueRelease, restartContinue } = useActiveSessionHostQueue({
    activeSessionId,
    providerContext: integrations.providerContext,
    cwd,
    projects,
    refreshKey: `${session.historyWindow?.projectionKey ?? ''}:${hostQueueRefresh}`
  })
  const hostQueueActions = useHostQueueActionWiring({
    state: hostQueue, sessionId: activeSessionId, refresh: () => setHostQueueRefresh((n) => n + 1),
    setInput, setSlashHidden, setComposerError, session,
    beginEditRun: (runId, text) => {
      setEditingQueuedRunId(runId)
      setInput(text)
      setSlashHidden(true)
      focusComposerUnlessFocusMoved(taRef, document.activeElement)
    },
    cancelEditRun: () => {
      setEditingQueuedRunId(null)
      setInput('')
      setSlashHidden(true)
      focusComposerUnlessFocusMoved(taRef, document.activeElement)
    }
  })
  const hostQueueDepth = hostQueue.status === 'ready' ? hostQueue.items.length : 0
  const steerBlockedReason = steerCapability?.status === 'unavailable' ? steerCapability.reason : null

  const composer = useAppComposer({
    openWorkspaceRun: (target, sessionId, runId) => openWorkspaceRun(target, sessionId, runId),
    view, cwd, setCwd, loadProjects, sessionSelectionSeqRef, viewRef, setView, switchingAgentRef, EMPTY_DRAFT_ATTACHMENTS,
    draftStore, draftKey, session, integrations, chatNavigation, scrollRef, taRef,
    selectedProviderSessionId, sessionLoading, sendBlockedReason, sessionWorkspaceMissing, setComposerError, setComposerSubmitting,
    setInput, setDraftAttachments, setSlashHidden, setSlashSel,
    slash: { slashCmds, slashReason, slashLoading, slashSel, setSlashSel, slashHidden, setSlashHidden, slashToken, slashOpen, retrySlash, refreshSlashCatalog },
    draftStartPendingRef, activeSessionIdRef, cwdRef, draftContextRef, localDraftOwnersRef, localRunIdsRef, localStartsRef,
    selectSessionId, setLogicalConversation, setConversationAgent, setConversationError, migrateRightSurface, shouldStickToBottomRef, openingSessionBottomRef,
    editingQueuedRunId, setEditingQueuedRunId, hostQueueDepth, refreshHostQueue: () => setHostQueueRefresh((n) => n + 1)
  })
  const { pickSlash, addPastedImages, addClipboardImage, send, openTurnInChat } = composer
  // 选一个工作目录 = 只重新绑定，停在新会话空态。
  const {
    pickRecent, unbindProject, newConversation, newConversationInProject,
    toggleProjectPin, renameProject, removeProject, pickSession, openWorkspaceRun, forkConversationTurn,
    togglePinSession, renameSession, archiveSession, undoArchive, restoreLastSelection
  } = createSessionActions({
    workspace, session, integrations, setSessionLoading, sessionSelectionSeqRef, sessionNavigationSeqRef,
    shouldStickToBottomRef, selectSessionId, setView, taRef,
    setSessionEvidenceGap, setMissingWorkspaceSessionId, setComposerError,
    confirmWorkspaceTransition, cwdRef, activeSessionIdRef, sessionLoading, sessionSnapshots,
    setSessionCacheVisible, requestChatBottom, selectedProviderSessionId,
    setArchiveUndo, archiveUndo, refreshProviderCatalogs, setSessionSaves
  })
  const forkTurnStable = useEventCallback(forkConversationTurn)
  const appView = useAppView({
    openWorkspaceRun, sessionNavigationSeqRef,
    theme, setTheme, setShowSkills, setShowMcp, refreshProviderCatalogs,
    view, setView, cwd, setCwd, activeSessionId, selectSessionId, session, integrations, sessionLoading, composerSubmitting,
    switchingAgentRef, setSwitchingAgent, setComposerError, draftAttachments, queuedCount: hostQueueDepth, draftKey, draftStore, setInput,
    releaseDraft, selectedProviderSessionId, sessionSelectionSeqRef, activeSessionIdRef, cwdRef, setSessionDrafts, migrateRightSurface,
    loadProjects, projects, recent, chooseFolder, removeRecentFolder, confirmWorkspaceTransition, logicalConversation, setConversationError, setConversationAgent, setLogicalConversation,
    remoteWorkspaceDirty, setRemoteWorkspaceDirty, remoteTarget, setRemoteTarget, setRemoteAdoptedSession,
    remoteSurfaces, remoteSurfaceKey, remotePanelVisible, remoteSurface, rightSurface, hasSurfaceContext, terminalOpen, sessionWorkspaceMissing, surfacePane,
    sidebarPane, rightSurfaces, currentSurface, dispatchRightSurface, setTurnDiffSelection, setWorkspaceDirty, turnDiffSelection, taRef, setSlashHidden,
    viewRef, conversationProjection, sessionEvidenceGap, workspaceRefreshKey,
    setSettingsTab, newConversation, unbindProject, pickRecent, setSessionLoading
  })
  const { openSkills, openMcp, changeView, pickConversation,
    selectChatAgent, openRemoteLocation, startNewConversation, renderLocationPicker, openMetaPrompts, openTurnDiffReview,
    pinnedSummary, activeEvidenceGap } = appView
  restoreStoredSelectionRef.current = isCurrent => restoreLastSelection(pickConversation, isCurrent)
  const queueActions = useAppQueueActions({
    session, integrations, cwd, selectedProviderSessionId,
    setComposerError, setInput, setSlashHidden, setDraftAttachments,
    draftStore, draftKey, taRef, setWorkspaceOpenRequests, workspaceOpenSequenceRef,
    currentSurface, surfacePane, dispatchRightSurface, refreshHostQueue: () => setHostQueueRefresh((n) => n + 1)
  })
  const { removeDraftAttachment,
    openWorkspaceFile, addWorkspaceReference, stopRun, loadOlderTurns, historyOlderLoading } = queueActions
  const retryHistory = retryHistoryAction(projects, activeSessionId, cwd, activeEvidenceGap?.status)
  const chatProps = createAppChatProps({
    workspaceContext: appView.workspaceContext, workspaceAttentionItems: appView.workspaceAttentionItems, workspaceSendLabel: appView.workspaceSendLabel, workspaceBlockedReason: appView.workspaceBlockedReason, workspaceSetup: appView.workspaceSetup,
    draftStore, draftKey, session, scrollRef, taRef, cwd, workspaceRoots, recent, integrations, switchingAgent, composerSubmitting,
    sessionLoading, activeSessionId, sendBlockedReason, sessionWorkspaceMissing, composerError, providerSendBlockedReason, providerCompatibilityIssue,
    sessionCacheVisible, hostQueue, hostQueueRelease, hostQueueActions, restartContinue, activeEvidenceGap, draftAttachments,
    steerBlockedReason, editingQueuedRunId, onCancelQueuedRunEdit: () => hostQueueActions.cancelEdit(),
    retryHistory: retryHistory ? () => {
      const { row } = retryHistory
      void pickSession(retryHistory.cwd, row.sessionId, row.providerId, row.externalSessionId, row.runId, row.agentProfileId)
    } : undefined,
    slashOpen, slashLoading,
    slashCmds, slashReason, slashSel, focusedTurnRunId, chatNavigation, addPastedImages, addClipboardImage, pickSlash, send,
    stopRun, loadOlderTurns, historyOlderLoading, openTurnDiffReview, forkConversationTurn: forkTurnStable, openWorkspaceFile, selectChatAgent,
    setInput, setComposerError, setSlashHidden, setSlashSel, chooseFolder, unbindProject, pickRecent, removeRecentFolder,
    renderLocationPicker, retrySlash, removeDraftAttachment, slashHidden
  })

  const applyConversationSummary = (updated: ConversationSummary): void => {
    workspace.setProjects(current => current.map(project => project.conversations
      ? { ...project, conversations: project.conversations.map(conversation => conversation.id === updated.id ? updated : conversation) }
      : project))
    setLogicalConversation(current => current?.id === updated.id ? updated : current)
  }
  const conversationActions = createConversationActions({
    applySummary: applyConversationSummary,
    onArchived: async (updated) => {
      if (view !== 'conversation' || logicalConversation?.id !== updated.id) return
      setLogicalConversation(undefined)
      await newConversation()
    }
  })
  const sidebarActions = useAppSidebarActions({
    startNewConversation, openRemoteLocation, remoteQueueStore, view, remoteTarget, remoteAdoptedSession, pickSession,
    togglePinSession, archiveSession, renameSession, ...conversationActions,
    newConversationInProject, openProjectChat: appView.openProjectChat, pickConversation, toggleProjectPin, renameProject,
    removeProject, undoArchive, changeView, openSkills, openMcp, openMetaPrompts,
    setSettingsTab
  })

  const adoptRemoteSession = (target: RemoteTarget, externalSessionId: string, provider: RemoteProviderRef, executionCwd = target.cwd): void => {
    if (!remoteSurfaceKey || target.projectMain) return
    const adoptedKey = remoteDraftKey(target.connectionId, executionCwd, externalSessionId)
    remoteSurfaces.migrate(remoteSurfaceKey, adoptedKey)
    setRemoteAdoptedSession(externalSessionId)
    const metaPrompt = appView.metaPromptTarget.current
    if (metaPrompt.view === 'remote' && metaPrompt.generation === target.generation && metaPrompt.draftKey === remoteSurfaceKey) metaPrompt.draftKey = adoptedKey
    setRemoteTarget(current => current ? {
      ...current,
      cwd: executionCwd,
      session: {
        sessionId: externalSessionId, externalSessionId, cwd: executionCwd,
        providerId: provider.id, agentProfileId: provider.agentProfileId,
        label: current.session?.label ?? '', ts: current.session?.ts ?? Date.now()
      }
    } : current)
  }

  const shellProps = {
    ...state,
    ...appView,
    appStyle: appView.appStyle,
    sidebarPane,
    surfacePane,
    draftStore,
    chatProps,
    sidebarActions,
    desktopConnections,
    remoteQueueStore,
    remoteSurfaceTarget,
    setRemoteSurfaceTarget,
    remoteSurface,
    remotePanelVisible,
    remoteAdoptedSession,
    remoteSurfaces,
    remoteTarget,
    onProjectTargetChange,
    adoptRemoteSession,
    dispatchRemoteSurface,
    scrollRef,
    taRef,
    setConversationProjection,
    setRemoteWorkspaceDirty,
    setScopeDirty,
    setWorkspaceOpenRequests,
    workspaceOpenRequests,
    workspaceRefreshKey,
    setArchiveUndo,
    archiveUndo,
    sessionSaves,
    settingsTab,
    setSettingsTab,
    theme,
    showSkills,
    showMcp,
    setShowSkills,
    setShowMcp,
    integrations,
    session,
    ...APP_PANE_LIMITS,
    openTurnInChat,
    addWorkspaceReference,
    summary: pinnedSummary,
    changeTheme: appView.changeTheme,
    mountedSurfaces: appView.mountedSurfaces,
    rightPanelMounted: appView.rightPanelMounted,
    panelVisible: appView.panelVisible,
    shellPanelMounted: appView.shellPanelMounted,
    shellPanelVisible: appView.shellPanelVisible,
    shellPanelMaximized: appView.shellPanelMaximized,
    summaryPersistent: appView.summaryPersistent,
    summaryVisible: appView.summaryVisible,
    displayedTurns: appView.displayedTurns,
    displayedBusy: appView.displayedBusy,
    panelRuntimeProvider: appView.panelRuntimeProvider,
    activeEvidenceGap: appView.activeEvidenceGap,
    showSessionOverview: appView.showSessionOverview,
    toggleOverviewPanel: appView.toggleOverviewPanel,
    setRemoteDraft: appView.setRemoteDraft,
    metaPromptTarget: appView.metaPromptTarget,
    returnToMainView: appView.returnToMainView,
    insertMetaPrompt: appView.insertMetaPrompt,
    diffInspector: appView.diffInspector,
    openWorkspaceDiff: appView.openWorkspaceDiff,
    handleRightSurfaceAction: appView.handleRightSurfaceAction
  }
  return <AppShell {...shellProps} />
}
