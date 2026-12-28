import type { ComponentProps, MutableRefObject, RefObject } from 'react'
import type { RemoteProviderRef } from '@shared/desktop-remote'
import type { RuntimeProvider } from '@shared/runtime'
import type { WorkspaceEntry } from '@shared/workspace'
import type { ConversationSummary } from '@shared/conversation-api'
import type { SessionRef } from './env'
import type { AppView, AppStyle, RemoteTarget } from './app-types'
import type { useWorkspaceState } from './hooks/useWorkspaceState'
import type { useIntegrations } from './hooks/useIntegrations'
import type { useAgentSession } from './hooks/useAgentSession'
import type { useDesktopConnections } from './hooks/useDesktopConnections'
import type { useSessionRightSurfaces } from './hooks/useSessionRightSurfaces'
import type { SettingsTab } from './components/Modals'
import type { RightSurfaceAction } from './right-surface'
import type { WorkspaceOpenRequest } from './components/WorkspacePanel'
import type { ExecutionLocation } from './components/LocationPicker'
import type { ConversationProjection } from './components/ConversationView'
import type { SessionChatView } from './components/ChatView'

export interface AppShellProps {
  appStyle: AppStyle
  view: AppView
  sidebarPane: ReturnType<typeof import('./hooks/useResizablePane').useResizablePane>
  surfacePane: ReturnType<typeof import('./hooks/useResizablePane').useResizablePane>
  shellPanelMounted: boolean
  shellPanelVisible: boolean
  shellPanelMaximized: boolean
  summaryVisible: boolean
  summaryPersistent: boolean
  draftStore: ReturnType<typeof import('./composer-drafts').createComposerDraftStore>
  /** Stable draft/run/native scope key of the parent session; side chats follow it. */
  draftKey: string
  chatProps: ComponentProps<typeof SessionChatView>
  sidebarActions: ReturnType<typeof import('./app-sidebar-actions').useAppSidebarActions>
  projects: ReturnType<typeof useWorkspaceState>['projects']
  cwd: string | null
  activeSessionId: string | null
  logicalConversation?: ConversationSummary
  conversationError?: string
  conversationAgent?: string
  loadProjects: ReturnType<typeof useWorkspaceState>['loadProjects']
  setConversationProjection: (projection: ConversationProjection | undefined) => void
  pickConversation: (conversation: ConversationSummary) => boolean
  desktopConnections: ReturnType<typeof useDesktopConnections>
  remoteTarget: RemoteTarget | null
  onProjectTargetChange: (target?: import('@shared/project-chat').ProjectChatTarget, task?: import('@shared/project-chat').ProjectChatTask) => void
  remoteQueueStore: import('./remote-prompt-queue').RemotePromptQueueStore
  setRemoteDraft: (key: string, value: string) => void
  scrollRef: RefObject<HTMLDivElement>
  taRef: RefObject<HTMLTextAreaElement>
  renderLocationPicker: (current: ExecutionLocation) => (menu: { open: boolean; onOpenChange: (open: boolean) => void }) => JSX.Element
  remoteSurfaces: ReturnType<typeof useSessionRightSurfaces>
  remoteSurfaceTarget: HTMLDivElement | null
  setRemoteSurfaceTarget: (target: HTMLDivElement | null) => void
  remoteSurface: ReturnType<typeof useSessionRightSurfaces>['current']['state']
  remotePanelVisible: boolean
  remoteAdoptedSession?: string
  adoptRemoteSession: (target: RemoteTarget, externalSessionId: string, provider: RemoteProviderRef, executionCwd?: string) => void
  dispatchRemoteSurface: (action: RightSurfaceAction) => void
  returnToMainView: () => void
  insertMetaPrompt?: (body: string) => void
  metaPromptTarget: MutableRefObject<import('./hooks/remote-draft-owner').MetaPromptTarget>
  integrations: ReturnType<typeof useIntegrations>
  session: ReturnType<typeof useAgentSession>
  displayedTurns: ComponentProps<typeof SessionChatView>['turns']
  displayedBusy: boolean
  selectedProviderSessionId: string | null
  panelRuntimeProvider: RuntimeProvider
  showSessionOverview: boolean
  panelVisible: boolean
  currentSurface: ReturnType<typeof useSessionRightSurfaces>['current']
  rightSurface: ReturnType<typeof useSessionRightSurfaces>['current']['state']
  rightSurfaces: ReturnType<typeof useSessionRightSurfaces>
  handleRightSurfaceAction: (action: RightSurfaceAction) => void
  openTurnInChat: (runId: string, event?: import('@shared/trace').TraceEvent | null, target?: 'turn' | 'event') => void
  diffInspector: ReturnType<typeof import('./hooks/useDiffInspector').useDiffInspector>
  openWorkspaceDiff: () => void
  workspaceRefreshKey: number
  workspaceOpenRequests: ReadonlyMap<string, WorkspaceOpenRequest>
  setScopeDirty: (id: string, dirty: boolean) => void
  addWorkspaceReference: (entry: WorkspaceEntry) => void
  showSkills: boolean
  showMcp: boolean
  openSkills: () => void
  openMcp: () => void
  settingsTab: SettingsTab | null
  setSettingsTab: (tab: SettingsTab | null) => void
  theme: import('./theme').AppTheme
  changeTheme: (theme: import('./theme').AppTheme) => void
  archiveUndo: { ref: SessionRef; preview: string } | null
  sessionSaves: ReadonlyMap<string, import('./session-save-state').SessionSaveState>
  setArchiveUndo: (value: { ref: SessionRef; preview: string } | null) => void
  workspace: ReturnType<typeof useWorkspaceState>
  runningRunIds: ReadonlySet<string>
  waitingQuestionRunIds: ReadonlySet<string>
  /** Pending question kind per run; a clarification is not an approval request. */
  questionKindsByRun: ReadonlyMap<string, import('@shared/runtime').AgentQuestionKind>
  unreadSessionKeys: ReadonlySet<string>
  /** -1 until the first unread snapshot has arrived. */
  unreadRevision: number
  backgroundWorkByRun: ReturnType<typeof import('./hooks/useBackgroundWork').useBackgroundWork>
  catalogHealth: ReturnType<typeof useWorkspaceState>['catalogHealth']
  catalogHealthError: ReturnType<typeof useWorkspaceState>['catalogHealthError']
  projectsError: ReturnType<typeof useWorkspaceState>['projectsError']
  summary: ReturnType<typeof import('./components/PinnedSummary').usePinnedSummaryVisibility>
  sidebarMin: number
  sidebarMax: number
  panelMin: number
  panelMax: number
  rightPanelMounted: boolean
  mountedSurfaces: ReturnType<typeof useSessionRightSurfaces>['surfaces']
  setRemoteWorkspaceDirty: (dirty: boolean) => void
  toggleOverviewPanel: () => void
  changeView: (view: AppView) => boolean
  openRemoteLocation: (connectionId: string, cwd: string, session?: import('@shared/desktop-remote').RemoteSessionRef) => void
  openMachines: () => void
  setShowSkills: (show: boolean) => void
  setShowMcp: (show: boolean) => void
}
