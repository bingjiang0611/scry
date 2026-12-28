import { conversationProject } from '@shared/unbound-chat'
import type { DingTalkQuote } from '@shared/dingtalk'
import { isSupportedImageMimeType } from '@shared/runtime'
import { useSessionCollaboration } from './hooks/useSessionCollaboration'
import type { AppShellProps } from './app-shell-types'
import { EmptyState } from './components/primitives/EmptyState'
import { DelayedSkeletonRows } from './components/primitives/Skeleton'
import { TERMINAL_EMPTY_COPY, WORKBENCH_EMPTY_COPY } from './constants/copy'
import { lazy, Suspense, useEffect, useMemo } from 'react'
import { Sidebar } from './components/Sidebar'
import { ConversationView } from './components/ConversationView'
import { PaneSplitter } from './components/PaneSplitter'
import { SessionChatView } from './components/ChatView'
import { MetaPromptsView } from './components/MetaPromptsView'
import { ViewChrome } from './components/ViewChrome'
import { QuotaView } from './components/QuotaView'
import { AuxViewTopbar } from './components/AuxViewTopbar'
import { OverviewPanel } from './components/OverviewPanel'
import { AppShellModals } from './components/AppShellModals'
import { BackgroundServiceNoticeStrip } from './components/BackgroundServiceNoticeStrip'
import { RemoteView } from './components/RemoteView'
import { MachinesView } from './components/MachinesView'
import { DiffInspector } from './components/DiffInspector'
import { WorkspacePanel } from './components/WorkspacePanel'
import { RightSurfacePanel } from './components/RightSurfacePanel'
import { SideChatHistoryDialog } from './components/SideChatHistoryDialog'
import { SideChatSurface } from './components/SideChatSurface'
import { useArtifacts } from './hooks/useArtifacts'
import { useEventCallback } from './hooks/useEventCallback'
import { ARTIFACT_COPY } from './constants/artifact-copy'
import { clipboardAttachmentToDraft, updateComposerDraft } from './composer-drafts'
import { focusComposerUnlessFocusMoved } from './composer-focus'
import { useRightWorkbench } from './hooks/useRightWorkbench'
import { terminalTurnCount } from './side-chat-scope'
import { useLegacyDiffPreviewDemand } from './hooks/useLegacyDiffPreviewDemand'
import { useConversationAttention } from './hooks/useConversationAttention'
import { useFleetCopy } from './hooks/useFleet'
import { SIDE_CHAT_COPY } from './constants/side-chat-copy'
import { SourceControlPanel } from './components/SourceControlPanel'
import { AgentsSurface } from './components/AgentsSurface'
import { DingTalkSurface } from './components/DingTalkSurface'
import { PinnedSummaryHost } from './components/PinnedSummary'
import { useBackgroundNoticeOpening } from './hooks/useBackgroundNoticeOpening'
import { useRevealTurnInChat } from './hooks/useRevealTurnInChat'
import { animatePaneChange } from './pane-motion'
import { EmptySessionOverview } from './app-model'
import packageJson from '../../package.json'

const ArtifactsSurface = lazy(() => import('./components/ArtifactsSurface').then(module => ({ default: module.ArtifactsSurface })))
const AnalyticsView = lazy(() => import('./components/AnalyticsView').then((module) => ({ default: module.AnalyticsView })))
const FleetView = lazy(() => import('./components/FleetView').then((module) => ({ default: module.FleetView })))
const TerminalSurface = lazy(() => import('./components/TerminalSurface').then((module) => ({ default: module.TerminalSurface })))

export function AppShell(props: AppShellProps) {
  const {
    appStyle, view, sidebarPane, surfacePane, shellPanelMounted, shellPanelVisible, shellPanelMaximized,
    summaryVisible, summaryPersistent, draftStore, chatProps, sidebarActions, projects, cwd, activeSessionId,
    logicalConversation, conversationError, conversationAgent, loadProjects,
    setConversationProjection, pickConversation, desktopConnections, remoteTarget, remoteQueueStore, onProjectTargetChange,
    setRemoteDraft, scrollRef, taRef, renderLocationPicker, remoteSurfaces,
    remoteSurfaceTarget, setRemoteSurfaceTarget, remoteSurface, remotePanelVisible, remoteAdoptedSession,
    adoptRemoteSession, dispatchRemoteSurface, returnToMainView, insertMetaPrompt,
    metaPromptTarget, integrations, session, displayedTurns, displayedBusy, selectedProviderSessionId,
    panelRuntimeProvider, showSessionOverview, panelVisible, currentSurface, rightSurface, rightSurfaces,
    handleRightSurfaceAction, openTurnInChat, diffInspector, openWorkspaceDiff, workspaceRefreshKey,
    workspaceOpenRequests, setScopeDirty, addWorkspaceReference,
    showSkills, showMcp, openSkills, openMcp, settingsTab, setSettingsTab, theme, changeTheme, archiveUndo, sessionSaves,
    setArchiveUndo, workspace, runningRunIds, waitingQuestionRunIds, unreadSessionKeys, unreadRevision, backgroundWorkByRun,
    catalogHealth, catalogHealthError, projectsError, summary, sidebarMin, sidebarMax, panelMin, panelMax, rightPanelMounted, mountedSurfaces,
    setRemoteWorkspaceDirty, toggleOverviewPanel, openRemoteLocation, openMachines, setShowSkills, setShowMcp,
    draftKey, questionKindsByRun
  } = props
  const fleetCopy = useFleetCopy()
  const retryProjects = useEventCallback(() => { void loadProjects() })
  const chooseFolder = useEventCallback(() => { void workspace.chooseFolder() })
  const toggleSidebar = useEventCallback(() => {
    animatePaneChange(() => { sidebarPane.collapsed ? sidebarPane.restore() : sidebarPane.collapse() })
  })
  // Measured narrow layout and the side-chat tabs of this session. No child transcript
  // is read and no per-child IPC is issued here.
  const workbench = useRightWorkbench({
    sidebarWidth: sidebarPane.collapsed ? 0 : sidebarPane.visibleWidth,
    runningRunIds, waitingQuestionRunIds, questionKindsByRun,
    draftKey, view,
    ...(logicalConversation ? { conversation: logicalConversation } : {}),
    cwd, activeSessionId, selectedProviderSessionId,
    providerId: integrations.selectedProviderId,
    ...(integrations.providerContext.agentProfileId ? { agentProfileId: integrations.providerContext.agentProfileId } : {}),
    runControls: integrations.runControls,
    terminalTurns: terminalTurnCount(displayedTurns),
    draftStore, chatProps, pickConversation,
    loadProjects: workspace.loadProjects,
    openIds: currentSurface.state.sideChats,
    dispatch: rightSurfaces.dispatch,
    dispatchForScope: rightSurfaces.dispatchForScope,
    layoutSaved: rightSurfaces.layoutSaved,
    restorePane: surfacePane.restore
  })
  const { shellRef, narrowSingleColumn, panel: sideChatPanel, layoutSaved } = workbench
  const primaryPaneVisible = !shellPanelMaximized && !(narrowSingleColumn && shellPanelVisible)
  const artifactConversation = view === 'conversation' ? logicalConversation?.id : undefined
  const artifactsVisible = panelVisible && rightSurface.activeId === 'artifacts' && !rightSurface.activeSideChatId
  const artifacts = useArtifacts(artifactConversation, displayedBusy, artifactsVisible)
  const openArtifacts = (): void => {
    surfacePane.restore()
    handleRightSurfaceAction({ type: 'open', kind: 'artifacts' })
  }
  const latest = displayedTurns.at(-1)
  const localChat = view === 'chat' && !chatProps.sessionLoading && !chatProps.sessionCacheVisible
  const projectConversations = useMemo(() => projects.flatMap(project => project.conversations ?? []), [projects])
  const collaboration = useSessionCollaboration({
    owner: artifactConversation ?? (localChat ? chatProps.historyWindow?.projectionKey : undefined),
    conversations: projectConversations,
    runId: localChat && !latest?.pendingStart ? latest?.runId : undefined,
    pickConversation, pickSession: sidebarActions.onPick, runningRunIds, narrow: narrowSingleColumn,
    hidePanel: () => rightSurfaces.dispatch({ type: 'hide' }),
    restoreSplit: () => rightSurfaces.dispatch({ type: 'set-maximized', maximized: false }),
    showAgents: () => {
      summary.dismiss()
      surfacePane.restore()
      rightSurfaces.dispatch({ type: 'open', kind: 'agents' })
    }
  })
  const referenceArtifact = (reference: string): void => {
    draftStore.update(drafts => updateComposerDraft(drafts, draftKey, draft => ({
      ...draft, input: draft.input ? `${draft.input}\n${reference}` : reference
    })).drafts)
    if (!primaryPaneVisible) handleRightSurfaceAction({ type: 'hide' })
    focusComposerUnlessFocusMoved(taRef, document.activeElement)
  }
  const referenceDingTalkQuote = (quote: DingTalkQuote): void => {
    const unsupportedImages: string[] = []
    const attachments = quote.images.flatMap((image) => {
      if (!isSupportedImageMimeType(image.mimeType)) {
        unsupportedImages.push(image.name)
        return []
      }
      return [clipboardAttachmentToDraft({
        kind: 'image',
        name: image.name,
        mimeType: image.mimeType,
        dataBase64: image.dataBase64,
        size: image.size,
        ...(image.width !== undefined ? { width: image.width } : {}),
        ...(image.height !== undefined ? { height: image.height } : {})
      })]
    })
    const quoteText = unsupportedImages.length > 0
      ? `${quote.text}\n未引用图片：${unsupportedImages.join('、')}（当前输入框不支持该图片格式）`
      : quote.text
    draftStore.update(drafts => updateComposerDraft(drafts, draftKey, draft => ({
      ...draft,
      input: draft.input ? `${draft.input}\n${quoteText}` : quoteText,
      attachments: attachments.length > 0 ? [...draft.attachments, ...attachments] : draft.attachments
    })).drafts)
    if (!primaryPaneVisible) handleRightSurfaceAction({ type: 'hide' })
    focusComposerUnlessFocusMoved(taRef, document.activeElement)
  }
  const revealTurnInChat = useRevealTurnInChat({ primaryPaneVisible, handleRightSurfaceAction, openTurnInChat, scrollRef })
  // These surfaces share the primary run projection even when its transcript is hidden.
  const evidenceSurfaceVisible = panelVisible && !rightSurface.activeSideChatId
    && (rightSurface.activeId === 'overview' || rightSurface.activeId === 'diff' || rightSurface.activeId === 'agents')
  const mainLiveVisible = primaryPaneVisible || evidenceSurfaceVisible
  useLegacyDiffPreviewDemand(session.currentRunId, view === 'chat' && mainLiveVisible)
  useConversationAttention(view === 'conversation' && mainLiveVisible ? logicalConversation?.id : undefined)
  // 系统通知里的「设备页」指向已配对的设备，也就是「机器」页的第三块。
  useEffect(() => window.scry?.onHostAdminOpenDevices?.(openMachines), [openMachines])
  const backgroundNotices = useBackgroundNoticeOpening({
    unreadSessionKeys, unreadRevision, projects, runningRunIds, waitingQuestionRunIds, pickConversation,
    pickSession: sidebarActions.onPick
  })
  return (
    <div ref={shellRef} className={`app app-shell${shellPanelMounted ? ` has-right-panel right-panel-surface${shellPanelMaximized ? ' right-panel-maximized' : ''}${!shellPanelVisible ? ' right-panel-hidden' : ''}` : ''}${narrowSingleColumn ? ' narrow-single-column' : ''}${summaryVisible ? ' pinned-summary-visible' : ''}${summaryVisible && summaryPersistent ? ' pinned-summary-persistent' : ''}${sidebarPane.collapsed ? ' sidebar-collapsed' : ''}`} data-narrow-pane={narrowSingleColumn ? (shellPanelVisible ? 'panel' : 'main') : undefined} style={appStyle}>
      <Sidebar {...sidebarActions} id="sidebar-pane" draftStore={draftStore} version={packageJson.version} projects={projects} collaboration={collaboration.tree}
        activeCwd={view === 'remote' ? null : cwd}
        activeSessionId={view === 'remote' || view === 'conversation' ? null : activeSessionId}
        activeConversationId={view === 'conversation' ? logicalConversation?.id : undefined}
        activeProjectMain={view === 'conversation' && logicalConversation?.projectMain}
        activeConversationParentId={view === 'conversation' ? logicalConversation?.delegation?.parentSessionKey : undefined}
        activeRemote={view === 'remote' && remoteTarget ? {
          connectionId: remoteTarget.connectionId, cwd: remoteTarget.cwd, externalSessionId: remoteAdoptedSession,
          projectMain: remoteTarget.projectChat
            ? remoteTarget.projectChat.conversationId === remoteTarget.projectChat.rootId
            : Boolean(remoteTarget.projectMain && !remoteTarget.projectTask),
          ...(remoteTarget.projectChat ? { projectChat: remoteTarget.projectChat } : {})
        } : null}
        activeProviderId={integrations.selectedProviderId} activeAgentProfileId={integrations.providerContext.agentProfileId}
        runningRunIds={runningRunIds} waitingQuestionRunIds={waitingQuestionRunIds} unreadSessionKeys={unreadSessionKeys}
        backgroundNotices={backgroundNotices.notices} onOpenBackgroundNotice={backgroundNotices.open} onDismissBackgroundNotice={backgroundNotices.dismiss}
        backgroundWorkByRun={backgroundWorkByRun} archiveUndo={archiveUndo} sessionSaves={sessionSaves}
        catalogHealth={catalogHealth} catalogHealthError={catalogHealthError} projectsError={projectsError} projectsLoading={!workspace.hydrated}
        onRetryProjects={retryProjects} onChooseFolder={chooseFolder} onToggleSidebar={toggleSidebar} />
      <PaneSplitter className="sidebar-resizer" label="调整左侧栏宽度" controls="sidebar-pane" min={sidebarMin} max={sidebarMax}
        value={sidebarPane.width} collapsed={sidebarPane.collapsed} active={sidebarPane.resizing} onPointerDown={sidebarPane.startResize} onKeyDown={sidebarPane.onKeyDown} />
      <div className="main-area has-main-content" id="main-pane" aria-hidden={shellPanelMaximized || undefined} {...(shellPanelMaximized ? { inert: '' } : {})}>
        <>
          {view !== 'chat' && view !== 'conversation' && view !== 'remote' && (
            <AuxViewTopbar sidebarCollapsed={sidebarPane.collapsed} onToggleSidebar={toggleSidebar}
              {...(view === 'meta-prompts' ? {} : { onBack: returnToMainView })} />
          )}
          {(view === 'chat' || view === 'conversation') && <BackgroundServiceNoticeStrip onOpenSettings={() => setSettingsTab('service')} />}
          {view === 'conversation' ? <>
            {conversationError && <p role="alert">{conversationError}</p>}
            {logicalConversation ? <>
              <ViewChrome collaboration={collaboration} cwd={conversationProject(logicalConversation.cwd)} artifacts={{ count: artifacts.count, open: openArtifacts }} sidebarCollapsed={sidebarPane.collapsed} onToggleSidebar={toggleSidebar} showSummary={summaryVisible} showPanel={panelVisible} onToggleSummary={summary.toggle} onTogglePanel={toggleOverviewPanel} onQuota={sidebarActions.onQuota} />
              <div className="main-content main-content--single">
                {/* The sidebar never lists a side chat; a child handed here by another host action still keeps its own controls and snapshot reader. */}                {logicalConversation.sideChat
                  ? <SideChatSurface liveVisible={mainLiveVisible} key={logicalConversation.id} variant="main" conversation={logicalConversation} draftStore={draftStore}
                    agents={chatProps.agents} onOpenConversation={pickConversation} onChanged={() => { void loadProjects() }}
                    onProjection={setConversationProjection} {...(chatProps.onOpenFile ? { onOpenFile: chatProps.onOpenFile } : {})} />
                  : <ConversationView liveVisible={mainLiveVisible} key={logicalConversation.id} conversation={logicalConversation} draftStore={draftStore} chatProps={chatProps} initialAgentId={conversationAgent} onChanged={() => { void loadProjects() }} onProjection={setConversationProjection} onOpenConversation={pickConversation} onOpenProjectChat={sidebarActions.onOpenProjectChat} />}
              </div>
            </> : !conversationError && <p role="status">正在打开对话…</p>}
          </> : (view === 'remote' || (view === 'meta-prompts' && metaPromptTarget.current.view === 'remote')) && remoteTarget ? <>
            <div style={{ display: view === 'remote' ? 'contents' : 'none' }}>
              <RemoteView target={remoteTarget} connections={desktopConnections} draftStore={draftStore} queueStore={remoteQueueStore}
                onProjectTargetChange={onProjectTargetChange}
                onDraftInput={setRemoteDraft} scrollRef={scrollRef} textareaRef={taRef}
                renderLocationPicker={renderLocationPicker({ machineId: remoteTarget.connectionId, cwd: remoteTarget.cwd })}
                onSessionAdopted={(...args) => adoptRemoteSession(remoteTarget, ...args)} showPanel={remotePanelVisible} onTogglePanel={() => dispatchRemoteSurface(remotePanelVisible ? { type: 'hide' } : { type: 'show' })}
                surface={{ target: remoteSurfaceTarget, primaryVisible: primaryPaneVisible, state: remoteSurface, scopeId: remoteSurfaces.current.id, retainTerminal: remoteSurfaces.current.terminalMounted, onDirtyChange: setRemoteWorkspaceDirty, onAction: dispatchRemoteSurface }} />
            </div>
            {view === 'meta-prompts' && <div className="main-content main-content--single"><MetaPromptsView onBack={returnToMainView} onInsert={insertMetaPrompt} /></div>}
          </> : view === 'analytics' ? <div className="main-content main-content--single"><Suspense fallback={<div className="lazy-panel-loading">正在加载分析视图…</div>}>
            <AnalyticsView analytics={integrations.analytics ?? undefined} rangeDays={integrations.analyticsRange} loading={integrations.analyticsLoading} creditsPending={integrations.analyticsCreditsLoading} error={integrations.analyticsError} onRangeChange={integrations.setAnalyticsRange} onRefresh={() => integrations.loadAnalytics()} />
          </Suspense></div> : view === 'quota' ? <div className="main-content main-content--single"><QuotaView /></div>
          : view === 'machines' ? <div className="main-content main-content--single">
            <MachinesView onNewSession={(connectionId, machinesCwd) => openRemoteLocation(connectionId, machinesCwd)} />
          </div> : view === 'fleet' ? <div className="main-content main-content--single">
            <Suspense fallback={<DelayedSkeletonRows loading rows={4} label={fleetCopy.list.loading} />}>
              <FleetView />
            </Suspense>
          </div> : view === 'meta-prompts' ? <div className="main-content main-content--single"><MetaPromptsView onBack={returnToMainView} onInsert={insertMetaPrompt} /></div> : <>
            <ViewChrome collaboration={collaboration} cwd={cwd} sidebarCollapsed={sidebarPane.collapsed} onToggleSidebar={toggleSidebar} showSummary={summaryVisible} showPanel={panelVisible} onToggleSummary={summary.toggle} onQuota={sidebarActions.onQuota}
              onTogglePanel={chatProps.showSendBlockedReason ? undefined : toggleOverviewPanel} />
            <div className="main-content"><SessionChatView {...chatProps} /></div>
          </>}
          <PinnedSummaryHost
            visible={(view === 'chat' || view === 'conversation') && summaryVisible}
            cwd={diffInspector.cwd}
            gitDiff={diffInspector.summary}
            gitDiffRefreshing={diffInspector.summaryRefreshing}
            turns={displayedTurns}
            busy={displayedBusy}
            temporary={!summaryPersistent}
            onDismiss={summary.dismiss}
            onOpenChanges={() => { summary.dismiss(); openWorkspaceDiff() }}
            onOpenCall={(runId, event) => { summary.dismiss(); revealTurnInChat(runId, event, 'event') }}
            onOpenAgents={collaboration.showAgents}
          />
        </>
      </div>
      {view === 'remote' && <><>{remotePanelVisible && !remoteSurface.maximized && <PaneSplitter className="panel-resizer" label="调整右侧面板宽度" controls="remote-right-surface-pane" min={panelMin} max={panelMax} value={surfacePane.width} collapsed={surfacePane.collapsed} active={surfacePane.resizing} onPointerDown={surfacePane.startResize} onKeyDown={surfacePane.onKeyDown} />}</><div className="right-panel-slot" id="remote-right-surface-pane" ref={setRemoteSurfaceTarget} /></>}
      {rightPanelMounted && (
        <>
          {panelVisible && !rightSurface.maximized && <PaneSplitter className="panel-resizer" label="调整右侧面板宽度" controls="right-surface-pane" min={panelMin} max={panelMax} value={surfacePane.width} collapsed={surfacePane.collapsed} active={surfacePane.resizing} onPointerDown={surfacePane.startResize} onKeyDown={surfacePane.onKeyDown} />}
          <div className="right-panel-slot" id="right-surface-pane" style={view === 'remote' ? { display: 'none' } : undefined}>
            {mountedSurfaces.map((surface) => {
              const current = surface.id === currentSurface.id
              return <div key={surface.id} data-session-surface-current={current} style={{ display: current ? 'contents' : 'none' }}>
                <RightSurfacePanel openIds={surface.state.openIds} activeId={surface.state.activeId} retainTerminal={surface.terminalMounted}
                  workbenchPicker={current && rightSurfaces.choices.length > 1 ? <button type="button" className="surface-tab-activate" aria-label="切换此会话的保留工作区" title="会话身份合并后保留了多个工作区；点击切换，不会关闭终端" onClick={rightSurfaces.selectNext}>工作区 {rightSurfaces.selectedIndex + 1}/{rightSurfaces.choices.length}</button> : null}
                  maximized={surface.state.maximized}
                  sideChats={current ? surface.state.sideChats : []}
                  activeSideChatId={current ? surface.state.activeSideChatId : null}
                  sideChatTabs={current ? sideChatPanel.tabs : []}
                  sideChatEntry={current ? sideChatPanel.entry : undefined}
                  {...(current && !layoutSaved ? { layoutNotice: SIDE_CHAT_COPY.layoutUnsaved } : {})}
                  onActivateSideChat={(conversationId) => { if (current) sideChatPanel.activate(conversationId) }}
                  onCloseSideChat={(conversationId) => { if (current) sideChatPanel.close(conversationId) }}
                  // Ownership, not CSS: only this session's visible surface renders its children.
                  renderSideChat={current ? sideChatPanel.renderTab : undefined}
                  visible={current && panelVisible}
                  onOpen={(kind) => { surfacePane.restore(); handleRightSurfaceAction({ type: 'open', kind }) }} onActivate={(kind) => handleRightSurfaceAction({ type: 'activate', kind })} onClose={(kind) => handleRightSurfaceAction({ type: 'close', kind })} onHide={() => handleRightSurfaceAction({ type: 'hide' })} onToggleMaximized={() => handleRightSurfaceAction({ type: 'toggle-maximized' })}
                  contents={{
                    overview: surface.id !== currentSurface.id ? null : showSessionOverview ? <OverviewPanel turns={displayedTurns} sessionId={selectedProviderSessionId} selected={session.selected} usage={integrations.usage} stats={integrations.stats} runtimeProvider={panelRuntimeProvider} gitDiff={integrations.gitDiff} gitDiffRefreshing={integrations.gitDiffRefreshing} busy={displayedBusy} onSelect={session.setSelected} onOpenTurn={revealTurnInChat} /> : <EmptySessionOverview />,
                    'source-control': surface.cwd ? <SourceControlPanel key={surface.cwd} cwd={surface.cwd} active={current && panelVisible && surface.state.activeId === 'source-control'} /> : <EmptyState size="card" picture="branch" title={WORKBENCH_EMPTY_COPY.noGitProject} />,
                    artifacts: current && artifactsVisible ? artifactConversation
                      ? <Suspense fallback={<DelayedSkeletonRows loading rows={4} label={ARTIFACT_COPY.loading} />}>
                          <ArtifactsSurface key={artifactConversation} conversationId={artifactConversation} catalog={artifacts} onReference={referenceArtifact} />
                        </Suspense>
                      : <EmptyState size="card" picture="box" title={ARTIFACT_COPY.unavailable} /> : null,
                    files: surface.cwd ? <WorkspacePanel cwd={surface.cwd} active={current} refreshKey={workspaceRefreshKey} openRequest={workspaceOpenRequests.get(surface.id)} onDirtyChange={(dirty) => setScopeDirty(surface.id, dirty)} onAddReference={addWorkspaceReference}
                      {...(current && artifactConversation && surface.cwd === logicalConversation?.cwd ? {
                        onAddArtifact: (path: string) => { openArtifacts(); void artifacts.add(path) }
                      } : {})}
                      onClose={() => handleRightSurfaceAction({ type: 'close', kind: 'files' })} /> : <EmptyState size="card" picture="folder" title={WORKBENCH_EMPTY_COPY.noProject} />,
                    diff: surface.id !== currentSurface.id ? null : <DiffInspector state={diffInspector} onClose={() => handleRightSurfaceAction({ type: 'close', kind: 'diff' })}
                      history={view === 'chat' && chatProps.onLoadOlderTurns ? { hasOlder: chatProps.historyWindow?.hasOlder ?? false,
                        loading: chatProps.historyOlderLoading ?? false, load: chatProps.onLoadOlderTurns } : undefined} />,
                    terminal: <Suspense fallback={<DelayedSkeletonRows loading rows={4} label={TERMINAL_EMPTY_COPY.restoring} />}><TerminalSurface cwd={surface.cwd} scopeId={surface.id} active={current && panelVisible && surface.state.activeId === 'terminal'} /></Suspense>,
                    agents: current ? <AgentsSurface collaboration={collaboration} turns={displayedTurns} busy={displayedBusy} /> : null,
                    dingtalk: current ? <DingTalkSurface onQuote={referenceDingTalkQuote} /> : null
                  }}
                />
              </div>
            })}
          </div>
        </>
      )}
      {sideChatPanel.history.open && <SideChatHistoryDialog history={sideChatPanel.history}
        onClose={sideChatPanel.history.close} />}
      <AppShellModals
        cwd={cwd} integrations={integrations}
        showSkills={showSkills} showMcp={showMcp} openSkills={openSkills} openMcp={openMcp} setShowSkills={setShowSkills} setShowMcp={setShowMcp}
        settingsTab={settingsTab} setSettingsTab={setSettingsTab} theme={theme} changeTheme={changeTheme}
        setArchiveUndo={setArchiveUndo} workspace={workspace} pickConversation={pickConversation}
      />
    </div>
  )
}
