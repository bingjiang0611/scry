import { conversationProject } from '@shared/unbound-chat'
import type { AppViewContext } from './app-view-types'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { TurnDiffSnapshot } from '@shared/trace'
import type { ConversationSummary } from '@shared/conversation-api'
import type { AppView, AppStyle } from './app-types'
import type { ExecutionLocation } from './components/LocationPicker'
import type { RightSurfaceAction } from './right-surface'
import { composerDraftKey } from './composer-drafts'
import { focusComposerUnlessFocusMoved } from './composer-focus'
import { usePinnedSummaryVisibility } from './components/PinnedSummary'
import { LocationPicker } from './components/LocationPicker'
import { remoteDraftKey } from './components/RemoteChat'
import { REMOTE_ACCESS_COPY } from './constants/copy'
import { sessionComposerDraftKey, migrateSessionComposerDraft, updateSessionComposerDraft, hasSessionOverviewContext, latestSessionRuntimeProvider } from './app-model'
import { runtimeProviderForAgentId } from '@shared/runtime'
import { applyTheme, browserThemeStorage, persistTheme, type AppTheme } from './theme'
import { adoptConversationWithReadback, conversationTarget, legacyAdoptionSourceTarget } from './conversation-handoff'
import { useDiffInspector, useNarrowDiffLayout } from './hooks/useDiffInspector'
import { useWorkspaceSelection } from './hooks/useWorkspaceSelection'
import { useRemoteSessionSelection } from './hooks/useRemoteSessionSelection'
import { metaPromptInsertion, type MetaPromptTarget } from './hooks/remote-draft-owner'
import { useEventCallback } from './hooks/useEventCallback'
import { openProjectConversation, type OpenProjectChat } from './project-chat'
import { WorkspaceContext, workspaceSelectionAttentionItems } from './components/WorkspacePicker'
import type { DiffReviewSelection } from './hooks/useDiffReviewSelection'
import { runStructuralTransition } from './structural-motion'
import { ipcErrorMessage } from './constants/ipc-error-copy'
import { animatePaneChange, cancelPaneMotion } from './pane-motion'

// Sidebar order the user reads the app in: a switch travels the way the reader moves.
const VIEW_ORDER: readonly AppView[] = ['chat', 'conversation', 'analytics', 'quota', 'machines', 'meta-prompts', 'fleet', 'remote']

function viewDirection(from: AppView, to: AppView): 1 | -1 {
  const fromIndex = VIEW_ORDER.indexOf(from)
  const toIndex = VIEW_ORDER.indexOf(to)
  if (fromIndex < 0 || toIndex < 0) return 1
  return toIndex >= fromIndex ? 1 : -1
}

export function useAppView(context: AppViewContext) {
  const { setTheme, setShowSkills, setShowMcp, refreshProviderCatalogs,
    view, viewRef, setView, cwd, setCwd, activeSessionId, selectSessionId, session, integrations, sessionLoading, composerSubmitting,
    switchingAgentRef, setSwitchingAgent, setComposerError, draftAttachments, queuedCount, draftKey, draftStore, setInput,
    releaseDraft, selectedProviderSessionId, sessionSelectionSeqRef, sessionNavigationSeqRef, activeSessionIdRef, cwdRef, setSessionDrafts, migrateRightSurface,
    loadProjects, projects, recent, chooseFolder, removeRecentFolder, confirmWorkspaceTransition, logicalConversation, conversationProjection,
    sessionEvidenceGap, setConversationError, setConversationAgent, setLogicalConversation, remoteWorkspaceDirty, setRemoteWorkspaceDirty,
    remoteTarget, sidebarPane, surfacePane, rightSurfaces, rightSurface,
    hasSurfaceContext, terminalOpen, sessionWorkspaceMissing, remoteSurface, remotePanelVisible, remoteSurfaceKey, currentSurface, dispatchRightSurface,
    setTurnDiffSelection, setWorkspaceDirty, setSettingsTab, newConversation, unbindProject, pickRecent,
    turnDiffSelection, taRef, setSlashHidden, workspaceRefreshKey } = context

  const openSkills = (): void => {
    setShowMcp(false)
    setShowSkills(true)
    void refreshProviderCatalogs()
  }
  const openMcp = (): void => {
    setShowSkills(false)
    setShowMcp(true)
    if (!integrations.mcpCapability) void integrations.refreshMcp().catch(() => { })
  }
  const changeTheme = (nextTheme: AppTheme): void => {
    cancelPaneMotion()
    runStructuralTransition('theme', () => {
      setTheme(nextTheme)
      applyTheme(nextTheme, document.documentElement)
      persistTheme(nextTheme, browserThemeStorage())
    })
  }

  const appStyle: AppStyle = {
    '--sidebar-w': `${sidebarPane.visibleWidth}px`,
    '--overview-panel-w': `${surfacePane.visibleWidth}px`
  }
  const mountedSurfaces = rightSurfaces.surfaces.some((surface) => surface.id === currentSurface.id)
    ? rightSurfaces.surfaces : [...rightSurfaces.surfaces, currentSurface]
  const rightPanelMounted = !sessionWorkspaceMissing && (hasSurfaceContext || rightSurface.visible || terminalOpen || rightSurfaces.surfaces.length > 0)
  const panelVisible = rightPanelMounted && (view === 'chat' || view === 'conversation') && rightSurface.visible && !surfacePane.collapsed
  const shellPanelMounted = rightPanelMounted || view === 'remote'
  const shellPanelVisible = view === 'remote' ? remotePanelVisible : panelVisible
  const narrowDiff = useNarrowDiffLayout()
  const shellPanelMaximized = shellPanelVisible && (view === 'remote'
    ? remoteSurface.maximized : rightSurface.maximized || (narrowDiff && rightSurface.activeId === 'diff'))
  const pinnedSummary = usePinnedSummaryVisibility(view === 'chat' || view === 'conversation', panelVisible)
  const summaryPersistent = pinnedSummary.persistent
  const summaryVisible = pinnedSummary.visible
  const workspaceCwd = view === 'conversation' && logicalConversation ? conversationProject(logicalConversation.cwd) : cwd
  const workspaceSelection = useWorkspaceSelection({
    cwd: workspaceCwd, draftKey, draftStore, selectionEpoch: sessionSelectionSeqRef.current,
    editable: view === 'chat' && !activeSessionId,
    active: view === 'chat' || view === 'conversation',
    busy: sessionLoading || composerSubmitting || session.busy,
    starting: composerSubmitting
  })
  const sessionUsesWorktree = view === 'conversation'
    ? !!logicalConversation && projects.some(project => project.cwd !== workspaceCwd &&
      project.conversations?.some(item => item.id === logicalConversation.id && item.cwd === workspaceCwd))
    : view === 'chat' && activeSessionId != null && projects.some(project =>
    project.sessions.some(candidate => candidate.cwd === workspaceCwd && candidate.cwd !== project.cwd &&
      [candidate.sessionId, candidate.externalSessionId, candidate.runId].includes(activeSessionId)))
  const openWorkspaceTargetRun = (target: string, runId: string): void => {
    void context.openWorkspaceRun(target, runId).catch(error => setComposerError(String(error)))
  }
  const workspaceContext = <WorkspaceContext controller={workspaceSelection} cwd={workspaceCwd} isWorktree={sessionUsesWorktree}
    onOpenRun={openWorkspaceTargetRun} />
  const workspaceAttentionItems = workspaceSelectionAttentionItems(workspaceSelection, openWorkspaceTargetRun)

  const displayedTurns = view === 'conversation'
    ? conversationProjection?.conversationId === logicalConversation?.id ? conversationProjection?.turns ?? [] : []
    : session.turns
  const displayedBusy = view === 'conversation' ? conversationProjection?.conversationId === logicalConversation?.id && conversationProjection?.busy === true : session.busy
  const panelRuntimeProvider = useMemo(
    () => latestSessionRuntimeProvider(displayedTurns) ?? runtimeProviderForAgentId(integrations.selectedId) ?? 'claude_sdk',
    [integrations.selectedId, displayedTurns]
  )
  // 只对当前选中且真的没有轮次的会话报证据缺失：新轮次一开始或切回新会话就自动消失。
  const activeEvidenceGap = session.turns.length === 0 && !session.busy &&
    activeSessionId != null && sessionEvidenceGap?.sessionId === activeSessionId
    ? sessionEvidenceGap
    : null
  const showSessionOverview = hasSessionOverviewContext(
    view === 'conversation' ? logicalConversation?.id ?? null : selectedProviderSessionId,
    displayedTurns.length,
    displayedBusy
  )
  const toggleOverviewPanel = (): void => {
    if (view !== 'chat' && view !== 'conversation') return
    animatePaneChange(() => {
      if (!rightSurface.visible || surfacePane.collapsed) {
        surfacePane.restore()
        dispatchRightSurface({ type: 'show' })
        return
      }
      dispatchRightSurface({ type: 'hide' })
    })
  }
  const changeView = (next: AppView): boolean => {
    if (view === 'remote' && next !== 'remote' && remoteWorkspaceDirty && !window.confirm(REMOTE_ACCESS_COPY.discardWorkspaceChanges)) return false
    setRemoteWorkspaceDirty(false)
    if (next !== view && next !== 'meta-prompts' && view !== 'meta-prompts') sessionNavigationSeqRef.current += 1
    cancelPaneMotion()
    runStructuralTransition('page', () => setView(next), { direction: viewDirection(view, next) })
    if (next === 'analytics') integrations.loadAnalytics()
    return true
  }
  const pickConversation = (conversation: ConversationSummary): boolean => {
    if (!confirmWorkspaceTransition() || !changeView('conversation')) return false
    sessionSelectionSeqRef.current += 1
    selectSessionId(null)
    setCwd(conversationProject(conversation.cwd))
    setConversationError(undefined)
    setConversationAgent(undefined)
    setLogicalConversation(conversation)
    return true
  }
  const pickCurrentConversation = useEventCallback(pickConversation)
  const openProjectChat: OpenProjectChat = async (projectCwd, target) => {
    const selection = sessionSelectionSeqRef.current
    const navigation = ++sessionNavigationSeqRef.current
    const current = () => selection === sessionSelectionSeqRef.current && navigation === sessionNavigationSeqRef.current
    try {
      await openProjectConversation({
        projectChat: window.scry.conversations?.projectChat,
        read: id => window.scry.conversations.read(id),
        current,
        pick: pickCurrentConversation
      }, projectCwd, target)
    } catch (error) {
      if (current()) throw error
    }
  }
  const selectChatAgent = (agentId: string): void => {
    if (switchingAgentRef.current) return
    if (view === 'conversation') { integrations.setSelectedId(agentId); return }
    if (composerSubmitting || session.busy || sessionLoading) return
    if (!activeSessionId && session.turns.length === 0) { integrations.setSelectedId(agentId); return }
    if (agentId === integrations.selectedId) return
    if (!cwd || !activeSessionId) { setComposerError('此轮缺少原生会话标识，无法安全交接；请先新建对话'); return }
    if (draftAttachments.length || queuedCount > 0) { setComposerError('请先处理附件或待发送队列；切换不会丢弃它们'); return }
    const sourceKey = draftKey
    const sourceSessionId = activeSessionId
    const sourceCwd = cwd
    const sequence = sessionSelectionSeqRef.current
    switchingAgentRef.current = sourceKey
    setSwitchingAgent(true)
    setComposerError(null)
    void (async () => {
      try {
        const sourceTarget = legacyAdoptionSourceTarget(integrations.selectedId)
        // The destination is the new send target, so it names the registered Pi profile of
        // the agent the user just picked; the source keeps the identity it was recorded as.
        const destination = conversationTarget(agentId, undefined, integrations.agents)
        const source = {
          providerId: sourceTarget.providerId,
          ...(sourceTarget.agentProfileId ? { agentProfileId: sourceTarget.agentProfileId } : {}),
          cwd: sourceCwd, externalSessionId: selectedProviderSessionId ?? sourceSessionId
        }
        const preview = await window.scry.conversations.previewAdoption(source, destination)
        // Navigation while planning cancels before any ownership write.
        if (viewRef.current !== 'chat' || sequence !== sessionSelectionSeqRef.current || activeSessionIdRef.current !== sourceSessionId || cwdRef.current !== sourceCwd) return
        const adopted = await adoptConversationWithReadback(window.scry.conversations, preview)
        const targetKey = composerDraftKey({ providerId: 'conversation', cwd: adopted.cwd, sessionId: adopted.id })
        setSessionDrafts(current => migrateSessionComposerDraft(current, sourceKey, targetKey))
        migrateRightSurface(sourceKey, targetKey)
        if (viewRef.current === 'chat' && sequence === sessionSelectionSeqRef.current && activeSessionIdRef.current === sourceSessionId && cwdRef.current === sourceCwd) {
          sessionSelectionSeqRef.current += 1
          selectSessionId(null)
          session.clearTurns()
          setConversationAgent(agentId)
          setConversationError(undefined)
          setLogicalConversation(adopted)
          setView('conversation')
          integrations.setSelectedId(agentId)
          requestAnimationFrame(() => taRef.current?.focus())
        }
        await loadProjects()
      } catch (error) {
        setComposerError(error instanceof Error ? error.message : String(error))
        // An IPC error may follow a committed adoption. Refresh the stable entry;
        // never repeat adoption or start a Provider automatically.
        void loadProjects()
      } finally { switchingAgentRef.current = undefined; setSwitchingAgent(false) }
    })()
  }
  const closeOverlays = (): void => {
    setSettingsTab(null)
    setShowSkills(false)
    setShowMcp(false)
  }
  const openRemoteAccessSettings = (): void => {
    closeOverlays()
    changeView('machines')
  }
  const openMachines = (): void => {
    closeOverlays()
    changeView('machines')
  }
  const setRemoteDraft = (key: string, value: string): void => {
    setSessionDrafts((current) => updateSessionComposerDraft(current, key, (draft) => ({ ...draft, input: value }), releaseDraft))
  }
  const draftText = (key: string): string => draftStore.getSnapshot().get(key)?.input ?? ''
  const openRemoteLocation = useRemoteSessionSelection(context, closeOverlays)
  // Switching the location of an unsent new draft carries its text along; an
  // existing session never reaches here because its location picker is locked.
  const pickRemoteLocation = (connectionId: string, remoteCwd: string): void => {
    const sourceKey = view === 'remote' && remoteTarget ? remoteDraftKey(remoteTarget.connectionId, remoteTarget.cwd) : draftKey
    const targetKey = remoteDraftKey(connectionId, remoteCwd)
    const text = draftText(sourceKey)
    if (sourceKey !== targetKey && text && !draftText(targetKey)) {
      setRemoteDraft(targetKey, text)
      if (sourceKey === draftKey) setInput('')
      else setRemoteDraft(sourceKey, '')
    }
    openRemoteLocation(connectionId, remoteCwd)
  }
  const pickLocalLocation = async (dir: string | null): Promise<void> => {
    if (view === 'remote' && remoteTarget) {
      const sourceKey = remoteDraftKey(remoteTarget.connectionId, remoteTarget.cwd)
      const targetKey = sessionComposerDraftKey({ providerId: integrations.selectedProviderId, cwd: dir, sessionId: null })
      const text = draftText(sourceKey)
      if (text && !draftText(targetKey)) {
        setRemoteDraft(targetKey, text)
        setRemoteDraft(sourceKey, '')
      }
      if (dir === cwd) {
        if (activeSessionId == null) { changeView('chat'); return }
        await newConversation()
        return
      }
    }
    if (dir == null) {
      if (cwd == null) changeView('chat')
      else await unbindProject()
      return
    }
    await pickRecent(dir)
  }
  const startNewConversation = async (): Promise<void> => {
    // A new conversation stays on the machine and project currently shown.
    if (view === 'remote' && remoteTarget) { openRemoteLocation(remoteTarget.connectionId, remoteTarget.cwd); return }
    await newConversation()
  }
  const renderLocationPicker = (current: ExecutionLocation) => (menu: { open: boolean; onOpenChange: (open: boolean) => void }) => (
    <LocationPicker
      current={current}
      localCwd={cwd}
      recent={recent}
      onPickLocal={(dir) => { void pickLocalLocation(dir).catch((error) => setComposerError(ipcErrorMessage(error))) }}
      onChooseLocalFolder={chooseFolder}
      onRemoveRecent={removeRecentFolder}
      onPickRemote={pickRemoteLocation}
      onManageHosts={openRemoteAccessSettings}
      open={menu.open}
      onOpenChange={menu.onOpenChange}
    />
  )
  const metaPromptTarget = useRef<MetaPromptTarget>({ view: 'chat', draftKey })
  // Auxiliary pages do not select a different conversation or execution machine.
  if (view === 'remote') {
    metaPromptTarget.current = { view, draftKey: remoteSurfaceKey, generation: remoteTarget?.generation }
  } else if (view === 'conversation' || view === 'chat') {
    metaPromptTarget.current = { view, draftKey: view === 'conversation' && !logicalConversation ? null : draftKey }
  }
  const openMetaPrompts = (): void => {
    if (view === 'meta-prompts' || !changeView('meta-prompts')) return
    closeOverlays()
  }
  const returnToMainView = (): void => {
    changeView(metaPromptTarget.current.view)
    focusComposerUnlessFocusMoved(taRef, document.activeElement)
  }
  const insert = metaPromptInsertion(metaPromptTarget.current, remoteTarget, remoteSurfaceKey)
  const insertMetaPrompt = !insert ? undefined : (body: string): void => {
    draftStore.update(current => insert(current, body))
    setComposerError(null)
    setSlashHidden(true)
    returnToMainView()
  }
  const diffOpener = useRef<HTMLElement | null>(null)
  const openDiff = useCallback((selection: DiffReviewSelection): void => {
    diffOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setTurnDiffSelection(selection)
    animatePaneChange(() => {
      surfacePane.restore()
      dispatchRightSurface({ type: 'open', kind: 'diff' })
    })
  }, [dispatchRightSurface, setTurnDiffSelection, surfacePane.restore])
  const openTurnDiffReview = useCallback((turn: { runId: string; userText: string }, _snapshot: TurnDiffSnapshot, path?: string): void => {
    openDiff({ scope: 'turn', runId: turn.runId, ...(path ? { initialPath: path } : {}) })
  }, [openDiff])
  const openWorkspaceDiff = useCallback((): void => openDiff({ scope: 'workspace' }), [openDiff])
  const diffInspector = useDiffInspector({
    cwd: view === 'conversation' && logicalConversation ? conversationProject(logicalConversation.cwd) : cwd,
    summaryCwd: cwd,
    summary: integrations.gitDiff,
    summaryRefreshing: integrations.gitDiffRefreshing,
    turns: displayedTurns,
    turnOffset: view === 'chat' ? session.historyWindow?.offset : undefined,
    selection: turnDiffSelection,
    select: setTurnDiffSelection,
    enabled: panelVisible && rightSurface.activeId === 'diff',
    refreshKey: workspaceRefreshKey
  })
  const handleRightSurfaceAction = useCallback((action: RightSurfaceAction): void => {
    if (action.type === 'close' && action.kind === 'files') {
      if (!confirmWorkspaceTransition()) return
      setWorkspaceDirty(false)
    }
    const commit = (): void => {
      if (action.type === 'close' && action.kind === 'diff') {
        setTurnDiffSelection(null)
        window.requestAnimationFrame(() => {
          const target = diffOpener.current?.isConnected ? diffOpener.current : taRef.current
          target?.focus()
        })
      }
      dispatchRightSurface(action)
    }
    if (action.type === 'activate') commit()
    else animatePaneChange(commit)
  }, [confirmWorkspaceTransition, dispatchRightSurface, setWorkspaceDirty, setTurnDiffSelection])
  useEffect(() => {
    if (rightSurface.activeId !== 'diff' || !panelVisible) return
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') handleRightSurfaceAction({ type: 'close', kind: 'diff' })
    }
    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [handleRightSurfaceAction, panelVisible, rightSurface.activeId])
  return {
    workspaceContext,
    workspaceAttentionItems,
    workspaceSendLabel: workspaceSelection.sendLabel,
    workspaceBlockedReason: workspaceSelection.blockedReason,
    workspaceSetup: workspaceSelection.workspaceSetup,
    openSkills,
    openMcp,
    changeTheme,
    appStyle,
    mountedSurfaces,
    rightPanelMounted,
    panelVisible,
    shellPanelMounted,
    shellPanelVisible,
    shellPanelMaximized,
    pinnedSummary,
    summaryPersistent,
    summaryVisible,
    displayedTurns,
    displayedBusy,
    panelRuntimeProvider,
    activeEvidenceGap,
    showSessionOverview,
    toggleOverviewPanel,
    changeView,
    pickConversation,
    openProjectChat,
    selectChatAgent,
    closeOverlays,
    openRemoteAccessSettings,
    openMachines,
    setRemoteDraft,
    openRemoteLocation,
    pickRemoteLocation,
    pickLocalLocation,
    startNewConversation,
    renderLocationPicker,
    metaPromptTarget,
    openMetaPrompts,
    returnToMainView,
    insertMetaPrompt,
    openTurnDiffReview,
    diffInspector,
    openWorkspaceDiff,
    handleRightSurfaceAction
  }
}
