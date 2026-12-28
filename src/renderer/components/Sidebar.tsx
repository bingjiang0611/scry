import type { SessionSaveState } from '../session-save-state'
// 会话行的置顶与存档是行内 hover 按钮；删除只在设置的「已存档会话」里发生，这里没有删除入口。
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { relTime } from '../format'
import { conversationQuestionRunId, sidebarActivity } from '../sidebar-activity'
import { SIDEBAR_ACTIVITY_COPY as activityCopy, SIDEBAR_PROJECT_COPY as projectCopy } from '../constants/copy'
import { SIDEBAR_TAB_COPY as tabCopy } from '../constants/sidebar-copy'
import { SidebarActivity } from './SidebarActivity'
import { SessionRow } from './SidebarSessionRow'
import { SidebarConversationRow } from './SidebarConversationRow'
import { SidebarProjects } from './SidebarProjects'
import { ProjectDialog } from './SidebarProjectDialog'
import { conversationBackgroundWork, type BackgroundWork } from '@shared/background-work'
import type { ConversationSummary } from '@shared/conversation-api'
import { conversationAttentionKey, sessionAttentionKey } from '@shared/session-attention'
import { Icon } from './primitives/Icon'
import { SidebarNav } from './SidebarNav'
import { Tabs } from './primitives/Tabs'
import { SidebarScheduling } from './SidebarScheduling'
import { EmptyState } from './primitives/EmptyState'
import { DelayedSkeletonRows } from './primitives/Skeleton'
import type { ProjectMeta, SessionMeta } from '../env'
import type { SessionProviderId } from '@shared/provider'
import type { SessionCollaboration } from '@shared/session-messaging-ipc'
import type { ProjectChatTask } from '@shared/project-chat'
import type { OpenProjectChat } from '../project-chat'
import type { CatalogHealth } from '@shared/provider'
import { sessionMatchesSelection } from '../session-selection'
import { SessionRenameMenu, type SessionMenuTarget } from './SessionRename'
import { pointerAnchor } from '../hooks/useOverlayPosition'
import { SessionHoverProvider } from './SessionHoverCard'
import type { ComposerDraftStore } from '../composer-drafts'
import type { RemoteSessionRef } from '@shared/desktop-remote'
import { SidebarRemoteProjects, useRemoteProjectGroups, type ActiveRemoteLocation } from './SidebarRemoteProjects'
import { SidebarProjectMenu } from './SidebarProjectMenu'
import { browserStorage } from '../browser-storage'
import { persistSidebarTab, persistSidebarView, readStoredSidebarTab, readStoredSidebarView, toggleSidebarViewShortcut, type SidebarTab, type SidebarView } from '../sidebar-view'
import { BackgroundNotices } from './BackgroundNotices'
import type { BackgroundNotice } from '../background-notices'
import { Button } from './primitives/Button'
import { detectRendererPlatform, shortcutModifierLabel } from '../platform'
import { ActionTooltip, useActionTooltip } from './SidebarActionTooltip'
import { useFleetCopy, useFleetUnreadBadge } from '../hooks/useFleet'
import { SidebarFleetSessions } from './SidebarFleetSessions'
import { ensureFleetBadge } from '../fleet-store'
import './fleet-sidebar-entry.css'

const sessionKey = (cwd: string, session: SessionMeta): string =>
  `${cwd}:${session.providerId}:${session.agentProfileId ?? ''}:${session.sessionId}`

export const Sidebar = memo(function Sidebar({
  id,
  projects,
  activeCwd,
  activeSessionId = null,
  activeConversationId,
  activeProjectMain,
  activeConversationParentId,
  onPickConversation,
  activeProviderId,
  collaboration,
  activeAgentProfileId,
  draftStore,
  runningRunIds = new Set<string>(),
  waitingQuestionRunIds = new Set<string>(),
  unreadSessionKeys = new Set<string>(),
  backgroundNotices = [],
  onOpenBackgroundNotice,
  onDismissBackgroundNotice,
  backgroundWorkByRun = {},
  version = '0.1.0',
  onNewChat,
  onPick,
  onTogglePin,
  onArchive,
  onRenameSession,
  onTogglePinConversation,
  onArchiveConversation,
  onRenameConversation,
  onNewProjectChat,
  onOpenProjectChat,
  onToggleProjectPin,
  onRenameProject,
  onRemoveProject,
  onRevealProject,
  archiveUndo = null,
  sessionSaves,
  onUndoArchive,
  onAnalytics,
  analyticsActive = false,
  onQuota,
  quotaActive = false,
  onMachines,
  machinesActive = false,
  onSkills,
  onMcp,
  onMetaPrompts,
  metaPromptsActive = false,
  onFleet,
  fleetActive = false,
  onOpenFleetSession,
  onOpenAllFleetSessions,
  catalogHealth,
  catalogHealthError,
  projectsLoading = false,
  projectsError,
  onChooseFolder,
  onRetryProjects,
  onSettings,
  onToggleSidebar,
  activeRemote = null,
  onPickRemoteSession,
  onNewRemoteProjectChat,
  onOpenRemoteProjectChat,
  onOpenRemoteProjectTask,
  onArchiveRemoteSession,
  onArchivedRemoteSession,
  onRemovedRemoteProject
}: {
  id?: string
  projects: ProjectMeta[]
  activeCwd: string | null
  activeSessionId?: string | null
  activeConversationId?: string
  activeProjectMain?: boolean
  activeConversationParentId?: string
  onPickConversation?: (conversation: ConversationSummary) => void
  activeProviderId?: SessionProviderId
  collaboration?: SessionCollaboration
  activeAgentProfileId?: string
  draftStore?: ComposerDraftStore
  runningRunIds?: ReadonlySet<string>
  waitingQuestionRunIds?: ReadonlySet<string>
  unreadSessionKeys?: ReadonlySet<string>
  backgroundNotices?: readonly BackgroundNotice[]
  onOpenBackgroundNotice?: (notice: BackgroundNotice) => void
  onDismissBackgroundNotice?: (key: string) => void
  backgroundWorkByRun?: Readonly<Record<string, BackgroundWork>>
  version?: string
  onNewChat: () => void
  onPick: (cwd: string, sessionId: string, providerId: SessionProviderId, externalSessionId?: string, runId?: string, agentProfileId?: string, previewText?: string, previewRunId?: string) => void
  onTogglePin: (cwd: string, session: SessionMeta) => void
  onArchive: (cwd: string, session: SessionMeta) => void
  onRenameSession?: (cwd: string, session: SessionMeta, title: string) => Promise<void>
  onTogglePinConversation?: (conversation: ConversationSummary) => Promise<void>
  onArchiveConversation?: (conversation: ConversationSummary) => Promise<void>
  onRenameConversation?: (conversation: ConversationSummary, title: string) => Promise<void>
  onNewProjectChat?: (cwd: string) => void
  onOpenProjectChat?: OpenProjectChat
  onToggleProjectPin?: (project: ProjectMeta) => void
  onRenameProject?: (project: ProjectMeta, name: string) => void | Promise<void>
  onRemoveProject?: (project: ProjectMeta) => void | Promise<void>
  onRevealProject?: (project: ProjectMeta) => void
  archiveUndo?: { preview: string } | null
  /** Save status of optimistic row changes, keyed like the rows themselves. */
  sessionSaves?: ReadonlyMap<string, SessionSaveState>
  onUndoArchive?: () => void
  onAnalytics?: () => void
  analyticsActive?: boolean
  onQuota?: () => void
  quotaActive?: boolean
  onMachines?: () => void
  machinesActive?: boolean
  onSkills?: () => void
  onMcp?: () => void
  onMetaPrompts?: () => void
  metaPromptsActive?: boolean
  onFleet?: () => void
  fleetActive?: boolean
  onOpenFleetSession?: (sessionKey: string, machineId: string | null) => void
  onOpenAllFleetSessions?: () => void
  catalogHealth?: CatalogHealth
  // The catalog reads themselves failed (not a damaged index): the readable reason.
  catalogHealthError?: string | null
  projectsLoading?: boolean
  projectsError?: string | null
  onChooseFolder?: () => void
  onRetryProjects?: () => void
  onSettings?: () => void
  onToggleSidebar?: () => void
  activeRemote?: ActiveRemoteLocation | null
  onPickRemoteSession?: (connectionId: string, session: RemoteSessionRef) => void
  onNewRemoteProjectChat?: (connectionId: string, cwd: string) => void
  onOpenRemoteProjectChat?: (connectionId: string, cwd: string, rootId?: string) => void
  onOpenRemoteProjectTask?: (connectionId: string, cwd: string, rootId: string, task: ProjectChatTask & { conversationId: string }) => void
  onArchiveRemoteSession?: (connectionId: string, session: RemoteSessionRef) => void
  onArchivedRemoteSession?: (connectionId: string, session: RemoteSessionRef) => void
  onRemovedRemoteProject?: (connectionId: string, cwd: string) => void
}) {
  const fleetUnread = useFleetUnreadBadge()
  const fleetCopy = useFleetCopy()
  useEffect(() => { ensureFleetBadge() }, [])
  const [sessionMenu, setSessionMenu] = useState<SessionMenuTarget | null>(null)
  const openSessionMenu = useCallback((event: ReactMouseEvent<HTMLButtonElement>, cwd: string, session: SessionMeta): void => {
    event.preventDefault()
    setProjectMenu(null)
    const trigger = event.currentTarget
    const context = event.type === 'contextmenu' && (event.clientX !== 0 || event.clientY !== 0)
    setSessionMenu({
      cwd, session, trigger,
      anchor: context ? pointerAnchor(event.clientX, event.clientY, trigger) : trigger
    })
  }, [])
  // When a notice leaves, Chromium clamps scrollTop to the larger viewport.
  // Keep just enough space below the last row to hold the row under the mouse.
  const listTail = useRef<HTMLDivElement>(null)
  const hasNotices = backgroundNotices.length > 0
  const releaseListPosition = useCallback(() => {
    if (listTail.current) listTail.current.style.height = ''
  }, [])
  const holdListPosition = useCallback(() => {
    const tail = listTail.current
    const list = tail?.parentElement
    if (!tail || !list || (!hasNotices && !tail.style.height)) return
    const top = list.scrollTop
    if (top <= 0 || !list.matches(':hover')) return releaseListPosition()
    const remaining = list.scrollHeight - tail.offsetHeight - top
    tail.style.height = `max(0px, 100% - ${remaining}px)`
  }, [hasNotices, releaseListPosition])
  const [q, setQ] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const searchInput = useRef<HTMLInputElement>(null)
  const searchToggleRef = useRef<HTMLButtonElement>(null)
  const searchExpanded = searchOpen || q.length > 0
  const clearSearch = () => { setQ(''); searchInput.current?.focus({ preventScroll: true }) }
  const toggleSearch = () => {
    if (searchExpanded) {
      setQ('')
      setSearchOpen(false)
      return
    }
    setSearchOpen(true)
    window.requestAnimationFrame(() => searchInput.current?.focus({ preventScroll: true }))
  }
  // 侧栏视图必须跨 renderer 重载保留：崩溃后主进程自动 reload 会重挂全部组件。
  const [view, setViewState] = useState<SidebarView>(() => readStoredSidebarView(browserStorage()))
  const [tab, setTabState] = useState<SidebarTab>(() => readStoredSidebarTab(browserStorage()))
  useLayoutEffect(holdListPosition, [view, q, tab, holdListPosition])
  const setView = useCallback((next: SidebarView): void => {
    persistSidebarView(next, browserStorage())
    setViewState(next)
  }, [])
  const setTab = useCallback((next: SidebarTab): void => {
    persistSidebarTab(next, browserStorage())
    setTabState(next)
    setQ('')
    setSearchOpen(false)
  }, [])
  const hasWorkbenchNav = Boolean(onAnalytics || onQuota || onMachines || onSkills || onMcp || onMetaPrompts || onFleet)
  const workbenchHasActivePage = Boolean(analyticsActive || quotaActive || machinesActive || metaPromptsActive || fleetActive)
  const fleetBadge = fleetUnread !== null && fleetUnread > 0
    ? { text: fleetUnread > 99 ? fleetCopy.nav.badgeCap : String(fleetUnread), label: fleetCopy.nav.unread(fleetUnread) }
    : undefined
  const [workbenchOpen, setWorkbenchOpen] = useState(workbenchHasActivePage)
  useEffect(() => {
    if (workbenchHasActivePage) setWorkbenchOpen(true)
  }, [workbenchHasActivePage])
  const workbenchExpanded = workbenchOpen || workbenchHasActivePage
  const tooltip = useActionTooltip()
  const platform = detectRendererPlatform()
  const mod = shortcutModifierLabel(platform)
  const collapseShortcut = `${mod}B`
  const settingsShortcut = `${mod},`
  const remoteGroups = useRemoteProjectGroups(tab === 'scheduling' ? '' : q)
  const showRemote = tab !== 'scheduling' && Boolean(onPickRemoteSession && onNewRemoteProjectChat) && remoteGroups.length > 0
  const showSchedulingRemote = tab === 'scheduling' && Boolean(onPickRemoteSession && onNewRemoteProjectChat) && remoteGroups.length > 0
  const schedulingProjects = useMemo(() => projectsError ? [] : projects, [projects, projectsError])
  const schedulingLoading = !projectsError && projectsLoading && schedulingProjects.length === 0 && !showSchedulingRemote
  const activity = useMemo(() => view === 'activity'
    ? sidebarActivity(projects, runningRunIds, waitingQuestionRunIds, q, showRemote ? remoteGroups : [], unreadSessionKeys, backgroundWorkByRun) : [],
  [view, projects, runningRunIds, waitingQuestionRunIds, q, showRemote, remoteGroups, unreadSessionKeys, backgroundWorkByRun])
  const hasLiveActivity = runningRunIds.size > 0 || waitingQuestionRunIds.size > 0 || unreadSessionKeys.size > 0
  const canShowEmpty = !projectsLoading && !catalogHealthError && !projectsError && catalogHealth?.status !== 'unavailable'
  const tabId = `${id ?? 'sidebar'}-view`
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [projectMenu, setProjectMenu] = useState<{ project: ProjectMeta; anchor: HTMLElement } | null>(null)
  const [projectDialog, setProjectDialog] = useState<{ mode: 'rename' | 'remove'; project: ProjectMeta } | null>(null)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const primary = platform === 'macos' ? event.metaKey : event.ctrlKey
      if (!primary) return
      if (event.altKey && event.code === 'KeyU') {
        event.preventDefault()
        const next = toggleSidebarViewShortcut({ tab, view })
        if (next.tab !== tab) setTab(next.tab)
        setView(next.view)
        return
      }
      if (!event.altKey && !event.shiftKey && event.code === 'KeyB' && onToggleSidebar) {
        event.preventDefault()
        onToggleSidebar()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onToggleSidebar, platform, setTab, setView, tab, view])
  const toggle = (key: string): void =>
    setCollapsed((prev) => {
      const next = new Set(prev)
      next.has(key) ? next.delete(key) : next.add(key)
      return next
    })
  const isActive = (cwd: string, session: SessionMeta): boolean => sessionMatchesSelection(cwd, session, {
    cwd: activeCwd,
    sessionId: activeSessionId,
    providerId: activeProviderId,
    agentProfileId: activeAgentProfileId
  })
  const openProjectMenu = (event: ReactMouseEvent<HTMLButtonElement>, project: ProjectMeta): void => {
    setProjectMenu({ project, anchor: event.currentTarget })
  }
  const renderSession = (cwd: string, session: SessionMeta, projectName: string, showProjectName = false, motionKey?: string) => <SessionRow
    key={sessionKey(cwd, session)} cwd={cwd} session={session} projectName={projectName} showProjectName={showProjectName} motionKey={motionKey}
    relativeTime={relTime(session.mtime)} draftStore={draftStore} active={isActive(cwd, session)}
    running={Boolean(session.runId && runningRunIds.has(session.runId))}
    waitingForAnswer={Boolean(session.runId && waitingQuestionRunIds.has(session.runId))}
    unread={unreadSessionKeys.has(sessionAttentionKey({ providerId: session.providerId,
      agentProfileId: session.agentProfileId, cwd, sessionId: session.externalSessionId ?? session.sessionId }))}
    backgroundWork={session.runId ? backgroundWorkByRun[session.runId] : undefined}
    onPick={onPick} onTogglePin={onTogglePin} onArchive={onArchive}
    saveState={sessionSaves?.get(sessionKey(cwd, session))}
    onMenu={onRenameSession ? openSessionMenu : undefined} />
  const renderConversation = (conversation: ConversationSummary) => {
    const questionRunId = conversationQuestionRunId(conversation)
    return <SidebarConversationRow
      key={conversation.id} conversation={conversation} motionKey={view === 'projects' ? `conversation:${conversation.id}` : undefined}
      active={activeConversationId === conversation.id} draftStore={draftStore}
      unread={unreadSessionKeys.has(conversationAttentionKey(conversation.id))}
      waitingForAnswer={Boolean(questionRunId && waitingQuestionRunIds.has(questionRunId))}
      backgroundWork={conversationBackgroundWork(backgroundWorkByRun, conversation.id, conversation.lastTurn?.runId)}
      onPick={onPickConversation} onTogglePin={conversation.projectMain ? undefined : onTogglePinConversation}
      onArchive={onArchiveConversation} onRename={onRenameConversation} />
  }
  return (
    <aside className="sidebar" id={id} aria-label="会话与调度导航" data-sidebar-view={view} data-sidebar-tab={tab}>
      <div className="sb-brand">
        {onToggleSidebar && (
          <button
            type="button"
            className="sb-chrome-circle sb-collapse-btn"
            aria-label={projectCopy.collapseSidebar}
            onClick={() => { tooltip.hide(); onToggleSidebar() }}
            {...tooltip.bind(projectCopy.collapseSidebar, 'bottom', collapseShortcut)}
          >
            <Icon name="sidebar" />
          </button>
        )}
        <span className="name">Scry</span>
        <span className="ver">{version}</span>
        <div className="sb-chrome-twin">
          <button
            ref={searchToggleRef}
            type="button"
            className="sb-chrome-action sb-search-toggle"
            aria-label={projectCopy.searchToggle}
            aria-pressed={searchExpanded}
            onClick={() => { tooltip.hide(); toggleSearch() }}
            {...tooltip.bind(projectCopy.searchToggle, 'bottom')}
          >
            <Icon name="search" />
          </button>
          <button
            type="button"
            className="sb-new sb-chrome-action"
            aria-label={projectCopy.newSession}
            onClick={() => { tooltip.hide(); onNewChat() }}
            {...tooltip.bind(projectCopy.newSession, 'bottom')}
          >
            <Icon name="compose" />
          </button>
        </div>
      </div>

      <Tabs
        label={tabCopy.label}
        value={tab}
        onChange={setTab}
        className="sb-mode-tabs"
        items={[
          { value: 'sessions', label: tabCopy.sessions, labelText: tabCopy.sessions, id: `${tabId}-sessions`, controls: `${tabId}-panel` },
          { value: 'scheduling', label: tabCopy.scheduling, labelText: tabCopy.scheduling, id: `${tabId}-scheduling`, controls: `${tabId}-panel` }
        ]}
      />

      <div className="sb-search-drawer" data-open={searchExpanded ? 'true' : undefined}>
        <div className="sb-search-drawer-inner">
          <div className="sb-search">
            <Icon name="search" />
            <input
              ref={searchInput}
              placeholder={tab === 'scheduling' ? tabCopy.searchScheduling : tabCopy.searchSessions}
              value={q}
              tabIndex={searchExpanded ? 0 : -1}
              onFocus={() => setSearchOpen(true)}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Escape') return
                e.preventDefault()
                if (q) clearSearch()
                else {
                  setSearchOpen(false)
                  searchToggleRef.current?.focus()
                }
              }}
            />
            {q && (
              <button type="button" className="sb-search-clear" aria-label={projectCopy.clearSearch} onClick={clearSearch}>
                <Icon name="x" />
              </button>
            )}
          </div>
        </div>
      </div>

      {tab === 'sessions' && <div className="sb-list-header">
        <div className="sb-viewswitch" role="group" aria-label={tabCopy.views}>
          <button
            type="button"
            className="sb-projects-toggle"
            aria-pressed={view === 'projects'}
            aria-label={tabCopy.projectsViewLabel}
            title={tabCopy.projectsViewLabel}
            onClick={() => setView('projects')}
          >
            <Icon name="folder" />
            <span>{tabCopy.byProject}</span>
          </button>
          <button
            type="button"
            className="sb-activity-toggle"
            aria-pressed={view === 'activity'}
            aria-label={tabCopy.activityViewLabel}
            title={tabCopy.activityViewLabel}
            onClick={() => setView(view === 'activity' ? 'projects' : 'activity')}
          >
            <Icon name="activity" />
            <span>{tabCopy.byActivity}</span>
            {view === 'projects' && hasLiveActivity && <span className="sb-activity-live-dot" aria-hidden="true" />}
          </button>
        </div>
      </div>}
      <SessionHoverProvider><div className="sb-list" role="tabpanel" id={`${tabId}-panel`}
        aria-label={tab === 'scheduling' ? tabCopy.scheduling : view === 'projects' ? projectCopy.projects : activityCopy.activity} tabIndex={0}
        onPointerEnter={holdListPosition} onScroll={holdListPosition}
        onPointerLeave={releaseListPosition} onPointerCancel={releaseListPosition}>
        {tab === 'scheduling' ? <>
          {projectsError && <EmptyState size="card" className="sb-empty" picture="alert" announcement="alert"
            title={projectCopy.projectsReadFailedTitle}
            actions={onRetryProjects ? [{ label: projectCopy.retryProjects, onClick: onRetryProjects }] : undefined} />}
          {!projectsError && (catalogHealthError || catalogHealth?.status === 'unavailable') ? (
            <div data-catalog-read-error>
              <EmptyState size="card" className="sb-empty" picture="alert" announcement="alert"
                title={catalogHealthError ? projectCopy.catalogReadFailed : projectCopy.catalogUnavailable}
                actions={onRetryProjects ? [{ label: projectCopy.retryProjects, onClick: onRetryProjects }] : undefined} />
            </div>
          ) : catalogHealth?.status === 'degraded' && <div className="sb-empty" role="status">{projectCopy.catalogDegraded}</div>}
          {schedulingLoading &&
            <DelayedSkeletonRows loading rows={4} label={projectCopy.projectsLoading} />}
          {((!projectsError && (schedulingProjects.length > 0 || canShowEmpty)) || showSchedulingRemote) && !schedulingLoading && <SidebarScheduling
            projects={schedulingProjects}
            remoteGroups={showSchedulingRemote ? remoteGroups : []}
            query={q}
            activeCwd={activeCwd}
            activeConversationId={activeConversationId}
            activeProjectMain={activeProjectMain}
            activeConversationParentId={activeConversationParentId}
            activeRemote={activeRemote}
            onOpenProjectChat={onOpenProjectChat}
            onNewProjectChat={onNewProjectChat}
            onOpenRemoteProjectChat={onOpenRemoteProjectChat}
            onNewRemoteProjectChat={onNewRemoteProjectChat}
            onOpenProjectTask={onOpenProjectChat ? (cwd, rootId, task) => onOpenProjectChat(cwd, { rootId, task }) : undefined}
            onOpenRemoteProjectTask={onOpenRemoteProjectTask}
            onClearSearch={clearSearch}
          />}
        </> : <>
        {view === 'projects' && onOpenFleetSession && onOpenAllFleetSessions && (
          <SidebarFleetSessions copy={fleetCopy} onOpenSession={onOpenFleetSession} onOpenAll={onOpenAllFleetSessions} />
        )}
        {!projectsError && (catalogHealthError || catalogHealth?.status === 'unavailable') ? (
          <div data-catalog-read-error>
            <EmptyState size="card" className="sb-empty" picture="alert" announcement="alert"
              title={catalogHealthError ? projectCopy.catalogReadFailed : projectCopy.catalogUnavailable}
              actions={onRetryProjects ? [{ label: projectCopy.retryProjects, onClick: onRetryProjects }] : undefined} />
          </div>
        ) : catalogHealth?.status === 'degraded' && <div className="sb-empty" role="status">{projectCopy.catalogDegraded}</div>}
        {projectsLoading && projects.length === 0 && !showRemote &&
          <DelayedSkeletonRows loading rows={4} label={projectCopy.projectsLoading} />}
        {view === 'activity' && projectsError && <EmptyState size="card" className="sb-empty" picture="alert" announcement="alert"
          title={projectCopy.projectsReadFailedTitle}
          actions={onRetryProjects ? [{ label: projectCopy.retryProjects, onClick: onRetryProjects }] : undefined} />}
        {view === 'activity' ? <>
          <SidebarActivity entries={activity} query={q} onClearSearch={clearSearch} canShowEmpty={canShowEmpty} renderEntry={(entry) => entry.kind === 'conversation'
            ? renderConversation(entry.conversation)
            : entry.kind === 'remote' ? <SidebarRemoteProjects groups={[{ ...entry.project, sessions: [entry.session] }]}
              draftStore={draftStore} layout="activity" active={activeRemote} collapsed={collapsed} onToggle={toggle}
              onPickSession={onPickRemoteSession!} onNewProjectChat={onNewRemoteProjectChat!}
              onArchiveSession={onArchiveRemoteSession} onArchivedSession={onArchivedRemoteSession} />
            : renderSession(entry.session.cwd ?? entry.project.cwd, entry.session, entry.project.name, false)}
          />
        </> : <>
          <SidebarProjects projects={projects} projectsError={projectsError ?? null} canShowEmpty={canShowEmpty} q={q} remoteGroups={remoteGroups} showRemote={showRemote}
            onClearSearch={clearSearch} onChooseFolder={onChooseFolder} onRetryProjects={onRetryProjects}
            activeCwd={activeCwd} activeSessionId={activeSessionId} activeConversationId={activeConversationId}
            activeProviderId={activeProviderId} activeAgentProfileId={activeAgentProfileId}
            collapsed={collapsed} toggle={toggle}
            activeProjectMain={activeProjectMain} onOpenProjectChat={onOpenProjectChat}
            onNewProjectChat={onNewProjectChat} openProjectMenu={openProjectMenu}
            collaboration={collaboration}
            renderSession={renderSession} renderConversation={renderConversation}
            renderRemoteProject={(project) => <SidebarRemoteProjects key={project.key} groups={[project]}
              draftStore={draftStore} active={activeRemote} collapsed={collapsed} onToggle={toggle}
              onOpenProjectChat={onOpenRemoteProjectChat}
              onPickSession={onPickRemoteSession!} onNewProjectChat={onNewRemoteProjectChat!}
              onArchiveSession={onArchiveRemoteSession} onArchivedSession={onArchivedRemoteSession}
              onRemovedProject={onRemovedRemoteProject} />} />
        </>}
        </>}
        <div key={`${tab}:${view}:${q}`} ref={listTail} aria-hidden="true" />
      </div></SessionHoverProvider>

      {sessionMenu && onRenameSession && (
        <SessionRenameMenu target={sessionMenu} onRename={onRenameSession} onAdopted={onPickConversation ? conversation => {
          onPickConversation(conversation)
          setSessionMenu(null)
          window.requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(`[data-conversation-id="${conversation.id}"] textarea`)?.focus())
        } : undefined} onClose={() => {
          const trigger = sessionMenu.trigger
          setSessionMenu(null)
          window.requestAnimationFrame(() => { if (trigger.isConnected) trigger.focus() })
        }} />
      )}

      {projectMenu && (
        <SidebarProjectMenu
          menu={projectMenu}
          onClose={() => setProjectMenu(null)}
          onNewProjectChat={onNewProjectChat}
          onToggleProjectPin={onToggleProjectPin}
          onRevealProject={onRevealProject}
          onRenameProject={(project) => { setProjectDialog({ mode: 'rename', project }); setProjectMenu(null) }}
          onRemoveProject={(project) => { setProjectDialog({ mode: 'remove', project }); setProjectMenu(null) }}
        />
      )}

      {projectDialog && (
        <ProjectDialog
          key={`${projectDialog.mode}:${projectDialog.project.cwd}`}
          mode={projectDialog.mode}
          project={projectDialog.project}
          onClose={() => setProjectDialog(null)}
          onRename={async (name) => {
            await onRenameProject?.(projectDialog.project, name)
            setProjectDialog(null)
          }}
          onRemove={async () => {
            await onRemoveProject?.(projectDialog.project)
            setProjectDialog(null)
          }}
        />
      )}

      {onOpenBackgroundNotice && onDismissBackgroundNotice && <BackgroundNotices notices={backgroundNotices}
        onOpen={onOpenBackgroundNotice} onDismiss={onDismissBackgroundNotice} />}

      {archiveUndo && onUndoArchive && (
        <div className="sb-undo" role="status">
          <span>已存档「{archiveUndo.preview || '(无预览)'}」</span>
          <Button size="sm" onClick={onUndoArchive}>
            <Icon name="undo" /> 撤销
          </Button>
        </div>
      )}

      {(hasWorkbenchNav || onSettings) && (
        <div className="sb-footer">
          {hasWorkbenchNav && (
            <div className="sb-workbench-drawer" data-open={workbenchExpanded ? 'true' : undefined}>
              <div className="sb-workbench-drawer-inner" {...(!workbenchExpanded ? { inert: '' } : {})}>
                <SidebarNav
                  onAnalytics={onAnalytics} analyticsActive={analyticsActive}
                  onQuota={onQuota} quotaActive={quotaActive}
                  onMachines={onMachines} machinesActive={machinesActive}
                  onSkills={onSkills} onMcp={onMcp}
                  onMetaPrompts={onMetaPrompts} metaPromptsActive={metaPromptsActive}
                  onFleet={onFleet} fleetActive={fleetActive} fleetLabel={fleetCopy.nav.label} fleetBadge={fleetBadge}
                />
              </div>
            </div>
          )}
          <div className="sb-footer-bar">
            {hasWorkbenchNav && (
              <button
                type="button"
                className="sb-workbench-toggle"
                aria-expanded={workbenchExpanded}
                onClick={() => setWorkbenchOpen((open) => !open)}
              >
                <Icon name="grid" />
                <span>{projectCopy.workbench}</span>
                <Icon name="chevronRight" className={`sb-workbench-chevron${workbenchExpanded ? ' is-open' : ''}`} />
              </button>
            )}
            {onSettings && (
              <button
                type="button"
                className="sb-navitem sb-settings"
                onClick={() => { tooltip.hide(); onSettings() }}
                aria-haspopup="dialog"
                aria-label={projectCopy.settings}
                {...tooltip.bind(projectCopy.settings, 'top', settingsShortcut)}
              >
                <Icon name="settings" />
                <span className="sb-settings-label">{projectCopy.settings}</span>
              </button>
            )}
          </div>
        </div>
      )}
      <ActionTooltip tip={tooltip.tip} />
    </aside>
  )
})
