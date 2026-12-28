import { contextBridge, ipcRenderer } from 'electron'
import { eventApi } from './event-api'
import { remoteApi } from './remote-api'
import { conversationsApi } from './conversations'
import { runTracesApi } from './run-traces'
import { backgroundServiceApi } from './background-service'
import { machinesApi } from './machines'
import { sessionMessagingApi } from './session-messaging'
import { fleetApi } from './fleet'
import { terminalApi } from './terminal'
import { workspaceSelectionApi } from './workspace-selection'
import type { ArtifactBounds, ArtifactCapture, ArtifactRef, ArtifactSize, ArtifactVersion, EditorArtifact, EditorKind } from '../shared/artifacts'
import type { QoderAuthAccessSnapshot } from '../shared/qoder-auth-access'
import type { GitDiffScope, WorkspaceDiffSnapshotResult } from '../shared/workspace-diff'
import type { DiffCommitPage, DiffCommitPageRequest, DiffCommitSnapshot, DiffCommitSnapshotRequest } from '../shared/diff-history'
import type { SourceControlApi } from '../shared/source-control'
import type { DingTalkApi } from '../shared/dingtalk'
import { createSourceControlBridge } from './source-control-bridge'
import type { ConversationSummary } from '../shared/conversation-api'
import type { BackgroundTaskInspectResult, BackgroundTaskStopResult, BackgroundWork } from '../shared/background-work'
import type { SessionAttentionSnapshot } from '../shared/session-attention'
import type { HostQueueAnswer, HostQueueRequest } from '../shared/host-queue'
import type { RecorderContentPage, RecorderContentPageRequest } from '../shared/tool-content'
import type {
  ActiveRun,
  DbStats,
  TraceEvent,
  WorkspaceDiffResult,
  UsageAnalytics,
  UsageAnalyticsRangeDays,
  UsageStats
} from '../shared/trace'
import type { BillingFixtureImportResult, BillingGuardianState, BillingSyncResult } from '../shared/billing'
import type { AgentQuota } from '../shared/agent-quota'
import type { RendererPerformanceSample } from '../shared/performance'
import type { RendererRestartRecord } from '../shared/renderer-restart'
import type { LlmPerformanceHistory, LlmPerformanceSummary } from '../shared/llm-performance'
import type {
  AgentForkSessionRequest,
  AgentForkSessionResult,
  AgentInputAttachment,
  AgentQuestionResponse,
  AgentRunControlCatalog,
  AgentStartRequest,
  AgentStartResult,
  AgentSteerRequest,
  AgentSteerResult,
  RuntimeProvider
} from '../shared/runtime'
import type {
  CatalogHealth,
  CapabilityEnvelope,
  DeleteArchivedSessionsResult,
  DeleteSessionResult,
  McpAuthResult,
  McpSnapshot,
  McpTestResult,
  ProviderCommand,
  ProviderContext,
  ProviderDescriptor,
  ProviderId,
  SessionProviderId,
  SkillMeta
} from '../shared/provider'
import type { DetectedAgent as LocatedAgent } from '../main/claude-locate'
import type { LoadedSessionTurn, SessionHistoryPage } from '../shared/session-history'
import type { SessionHistoryPageRequest } from '../main/session-history'
import type { TraceBacklogState, TraceBatchReceipt } from '../main/trace-output'
import type {
  WorkspaceCreateRequest,
  WorkspaceEntry,
  WorkspaceFilePage,
  WorkspaceFilePageRequest,
  WorkspaceFileSnapshot,
  WorkspaceFileOpenTarget,
  WorkspaceListRequest,
  WorkspaceListResult,
  WorkspaceMoveRequest,
  WorkspacePathRequest,
  WorkspaceRenameRequest,
  WorkspaceWriteRequest
} from '../shared/workspace'
import type { ScanReport } from '../shared/mcpguard/index'
import { isMcpGuardReport } from '../shared/mcpguard-report'

export interface SessionMeta {
  sessionId: string
  runId?: string
  lastRunOutcome?: import('../shared/turn-record').AgentTurnRecord['status']
  externalSessionId?: string
  pending?: boolean
  providerId: SessionProviderId
  agentProfileId?: string
  runtimeProvider?: RuntimeProvider
  mtime: number
  preview: string
  count: number
  cwd?: string
  pinnedAt?: number
  archivedAt?: number
}

export interface ProjectMeta {
  cwd: string
  name: string
  mtime: number
  sessions: SessionMeta[]
  conversations?: ConversationSummary[]
  pinnedAt?: number
}

export interface SessionRef {
  providerId: SessionProviderId
  agentProfileId?: string
  cwd: string
  externalSessionId: string
}

export type DetectedAgent = LocatedAgent & {
  agentProfileId?: string
  runtimeProvider?: RuntimeProvider
  transport?: string
  capabilities?: ProviderDescriptor['capabilities']
  accountNote?: string
  health?: ProviderDescriptor['health']
  unavailableReason?: string
  compatibility?: ProviderDescriptor['compatibility']
}

export type ParsedTurn = LoadedSessionTurn
export type { SessionHistoryPage, SessionHistoryPageRequest }
export type { TraceBacklogState, TraceBatchReceipt }

const sourceControl: SourceControlApi = createSourceControlBridge(ipcRenderer)

const dingtalk: DingTalkApi = {
  status: () => ipcRenderer.invoke('dingtalk:status'),
  setAgentRead: (enabled) => ipcRenderer.invoke('dingtalk:setAgentRead', enabled),
  conversations: (input) => ipcRenderer.invoke('dingtalk:conversations', input ?? {}),
  recentConversations: (input) => ipcRenderer.invoke('dingtalk:recentConversations', input ?? {}),
  unreadConversations: (input) => ipcRenderer.invoke('dingtalk:unreadConversations', input ?? {}),
  mentions: (input) => ipcRenderer.invoke('dingtalk:mentions', input ?? {}),
  searchConversations: (input) => ipcRenderer.invoke('dingtalk:searchConversations', input),
  searchMessages: (input) => ipcRenderer.invoke('dingtalk:searchMessages', input),
  messages: (input) => ipcRenderer.invoke('dingtalk:messages', input),
  image: (input) => ipcRenderer.invoke('dingtalk:image', input),
  downloadAttachment: (input) => ipcRenderer.invoke('dingtalk:downloadAttachment', input),
  quote: (input) => ipcRenderer.invoke('dingtalk:quote', input)
}

const api = {
  rendererReady: (): void => ipcRenderer.send('app:rendererReady'),
  setTheme: (theme: 'dark' | 'light'): Promise<true> => ipcRenderer.invoke('app:setTheme', theme),
  copyText: (text: string): Promise<true> => ipcRenderer.invoke('app:copyText', text),
  performanceDiagnosticsEnabled: (): Promise<boolean> => ipcRenderer.invoke('app:performanceDiagnosticsEnabled'),
  rendererRestart: (): Promise<RendererRestartRecord | null> => ipcRenderer.invoke('app:rendererRestart'),
  reportRendererPerformance: (sample: RendererPerformanceSample): Promise<boolean> =>
    ipcRenderer.invoke('app:reportRendererPerformance', sample),
  detectFast: (): Promise<DetectedAgent[]> => ipcRenderer.invoke('agent:detectFast'),
  detect: (): Promise<DetectedAgent[]> => ipcRenderer.invoke('agent:detect'),
  addPiProfile: (): Promise<DetectedAgent | null> => ipcRenderer.invoke('agent:addPiProfile'),
  removePiProfile: (id: string): Promise<true> => ipcRenderer.invoke('agent:removePiProfile', id),
  providerDescriptors: (): Promise<ProviderDescriptor[]> => ipcRenderer.invoke('agent:providerDescriptors'),
  recentFolders: (): Promise<string[]> => ipcRenderer.invoke('agent:recentFolders'),
  removeRecentFolder: (dir: string): Promise<string[]> => ipcRenderer.invoke('agent:removeRecentFolder', dir),
  chooseFolder: (): Promise<string | null> => ipcRenderer.invoke('agent:chooseFolder'),
  clipboardImage: (): Promise<AgentInputAttachment | null> => ipcRenderer.invoke('agent:clipboardImage'),
  sourceControl,
  dingtalk,
  workspaceSelection: workspaceSelectionApi,
  conversations: conversationsApi,
  workspaceList: (request: WorkspaceListRequest): Promise<WorkspaceListResult> => ipcRenderer.invoke('workspace:list', request),
  workspaceResolveFile: (request: WorkspacePathRequest): Promise<WorkspaceFileOpenTarget> => ipcRenderer.invoke('workspace:resolveFile', request),
  workspaceRead: (request: WorkspacePathRequest): Promise<WorkspaceFileSnapshot> => ipcRenderer.invoke('workspace:read', request),
  workspaceReadPage: (request: WorkspaceFilePageRequest): Promise<WorkspaceFilePage> => ipcRenderer.invoke('workspace:readPage', request),
  workspaceReadKnown: (request: WorkspacePathRequest): Promise<WorkspaceFileSnapshot> => ipcRenderer.invoke('workspace:readKnown', request),
  workspaceReadPageKnown: (request: WorkspaceFilePageRequest): Promise<WorkspaceFilePage> => ipcRenderer.invoke('workspace:readPageKnown', request),
  workspaceOpenExternal: (request: WorkspacePathRequest): Promise<boolean> => ipcRenderer.invoke('workspace:openExternal', request),
  workspaceOpenKnownExternal: (request: WorkspacePathRequest): Promise<boolean> => ipcRenderer.invoke('workspace:openKnownExternal', request),
  workspaceWrite: (request: WorkspaceWriteRequest): Promise<WorkspaceFileSnapshot> => ipcRenderer.invoke('workspace:write', request),
  workspaceCreate: (request: WorkspaceCreateRequest): Promise<WorkspaceEntry> => ipcRenderer.invoke('workspace:create', request),
  workspaceRename: (request: WorkspaceRenameRequest): Promise<WorkspaceEntry> => ipcRenderer.invoke('workspace:rename', request),
  workspaceMove: (request: WorkspaceMoveRequest): Promise<WorkspaceEntry> => ipcRenderer.invoke('workspace:move', request),
  workspaceTrash: (request: WorkspacePathRequest): Promise<true> => ipcRenderer.invoke('workspace:trash', request),
  ...terminalApi,
  setCwd: (dir: string | null, clearIfMissing?: boolean): Promise<string | null> =>
    ipcRenderer.invoke('agent:setCwd', ...(clearIfMissing ? [dir, true] : [dir])),
  // D1: the host's queue for one session, in the order it will dispatch them.
  hostQueue: (request: HostQueueRequest): Promise<HostQueueAnswer> => ipcRenderer.invoke('agent:hostQueue', request),
  // F: the handoff cursor for one session, so a replacement session receives only the delta.
  handoffCursor: (request: { sessionId: string; providerId?: string; nativeSessionId?: string }):
    Promise<{ resolved: boolean; syncedThroughOrdinal: number | null }> => ipcRenderer.invoke('agent:handoffCursor', request),
  // D1: the user's queue is the host's. Reorder sends the whole order; edit replaces the queued text.
  reorderQueuedRun: (request: { sessionId: string; order: string[] }): Promise<{ ok: boolean; reason?: string }> =>
    ipcRenderer.invoke('agent:reorderQueuedRun', request),
  editQueuedRun: (request: { runId: string; prompt: string }): Promise<{ ok: boolean; reason?: string }> =>
    ipcRenderer.invoke('agent:editQueuedRun', request),
  steerQueuedRun: (request: { runId: string; liveRunId: string; messageId: string }):
    Promise<{ ok: boolean; reason?: string; outcome?: 'accepted' | 'rejected' | 'unknown' | 'refused' }> =>
    ipcRenderer.invoke('agent:steerQueuedRun', request),
  // D5: whether the host can still roll this run back, with its own reason when it cannot.
  runCheckpoint: (runId: string): Promise<{ available: boolean; reason?: string }> =>
    ipcRenderer.invoke('agent:runCheckpoint', runId),
  // D5: rewrite a run's worktree back to its checkpoint. The host decides what may be reset.
  rollbackRun: (runId: string): Promise<unknown> => ipcRenderer.invoke('agent:rollbackRun', { runId }),
  // G6: 倒回对话 cuts the conversation at this turn; the worktree is not touched.
  rewindRun: (runId: string): Promise<unknown> => ipcRenderer.invoke('agent:rewindRun', runId),
  // C4: whether a restart left background work to continue, and the press that continues it once.
  restartNote: (request: HostQueueRequest): Promise<{ resolved: boolean; pending: boolean; canContinue?: boolean }> =>
    ipcRenderer.invoke('agent:restartNote', request),
  continueAfterRestart: (request: HostQueueRequest): Promise<{ ok: boolean; reason?: string }> =>
    ipcRenderer.invoke('agent:continueAfterRestart', request),
  // D1: say "go" for one held queue entry; the host decides whether it may move.
  releaseQueuedRun: (runId: string): Promise<{ ok: boolean; reason?: string }> => ipcRenderer.invoke('agent:releaseQueuedRun', runId),
  removeQueuedRun: (runId: string): Promise<{ ok: boolean; reason?: string }> => ipcRenderer.invoke('agent:removeQueuedRun', runId),
  newSession: (context: ProviderContext): Promise<boolean> => ipcRenderer.invoke('agent:newSession', context),
  forkSession: (request: AgentForkSessionRequest): Promise<AgentForkSessionResult> => ipcRenderer.invoke('agent:forkSession', request),
  invalidateProviderContext: (context: ProviderContext): Promise<true> => ipcRenderer.invoke('agent:invalidateProviderContext', context),
  listSessions: (context: ProviderContext): Promise<SessionMeta[]> => ipcRenderer.invoke('agent:listSessions', context),
  listProjects: (): Promise<ProjectMeta[]> => ipcRenderer.invoke('agent:listProjects'),
  setProjectPinned: (cwd: string, pinned: boolean): Promise<boolean> => ipcRenderer.invoke('agent:setProjectPinned', cwd, pinned),
  renameProject: (cwd: string, name: string): Promise<boolean> => ipcRenderer.invoke('agent:renameProject', cwd, name),
  removeProject: (cwd: string): Promise<true> => ipcRenderer.invoke('agent:removeProject', cwd),
  revealProject: (cwd: string): Promise<true> => ipcRenderer.invoke('agent:revealProject', cwd),
  listArchivedSessions: (): Promise<ProjectMeta[]> => ipcRenderer.invoke('agent:listArchivedSessions'),
  catalogHealth: (): Promise<CatalogHealth> => ipcRenderer.invoke('agent:catalogHealth'),
  listSkills: (context: ProviderContext): Promise<CapabilityEnvelope<SkillMeta[]>> => ipcRenderer.invoke('agent:listSkills', context),
  mcpSnapshot: (context: ProviderContext, refresh = false): Promise<CapabilityEnvelope<McpSnapshot>> =>
    ipcRenderer.invoke('agent:mcpSnapshot', { context, refresh }),
  cancelMcpSnapshot: (context: ProviderContext): Promise<boolean> =>
    ipcRenderer.invoke('agent:cancelMcpSnapshot', context),
  mcpGuardScan: async (context: ProviderContext): Promise<CapabilityEnvelope<ScanReport>> => {
    const envelope = await ipcRenderer.invoke('agent:mcpGuardScan', context) as CapabilityEnvelope<unknown>
    if (envelope.data !== null && !isMcpGuardReport(envelope.data)) throw new Error('main 返回了无效的 mcpguard 报告')
    return envelope as CapabilityEnvelope<ScanReport>
  },
  testMcp: (context: ProviderContext, targetId: string): Promise<CapabilityEnvelope<McpTestResult>> =>
    ipcRenderer.invoke('agent:testMcp', { context, targetId }),
  reauthenticateMcp: (context: ProviderContext, targetId: string): Promise<CapabilityEnvelope<McpAuthResult>> =>
    ipcRenderer.invoke('agent:reauthenticateMcp', { context, targetId }),
  listCommands: (context: ProviderContext): Promise<CapabilityEnvelope<ProviderCommand[]>> =>
    ipcRenderer.invoke('agent:listCommands', context),
  runControls: (context: ProviderContext): Promise<CapabilityEnvelope<AgentRunControlCatalog>> =>
    ipcRenderer.invoke('agent:runControls', context),
  usageStats: (context: ProviderContext): Promise<UsageStats> =>
    ipcRenderer.invoke('agent:usageStats', context),
  stats: (): Promise<DbStats> => ipcRenderer.invoke('agent:stats'),
  usageAnalytics: (rangeDays: UsageAnalyticsRangeDays): Promise<UsageAnalytics> =>
    ipcRenderer.invoke('agent:usageAnalytics', rangeDays),
  agentQuotas: (providerId?: ProviderId): Promise<AgentQuota[]> => providerId === undefined
    ? ipcRenderer.invoke('agent:quotas')
    : ipcRenderer.invoke('agent:quotas', providerId),
  usageCredits: (rangeDays: UsageAnalyticsRangeDays): Promise<UsageAnalytics> =>
    ipcRenderer.invoke('agent:usageCredits', rangeDays),
  llmPerformanceHistory: (): Promise<LlmPerformanceHistory> =>
    ipcRenderer.invoke('agent:llmPerformanceHistory'),
  llmPerformanceSummary: (): Promise<LlmPerformanceSummary> =>
    ipcRenderer.invoke('agent:llmPerformanceSummary'),
  billingState: (): Promise<BillingGuardianState> => ipcRenderer.invoke('agent:billingState'),
  syncBillingAdmin: (): Promise<BillingSyncResult> => ipcRenderer.invoke('agent:syncBillingAdmin'),
  importBillingFixture: (): Promise<BillingFixtureImportResult> => ipcRenderer.invoke('agent:importBillingFixture'),
  gitDiff: (cwd: string): Promise<WorkspaceDiffResult> => ipcRenderer.invoke('agent:gitDiff', cwd),
  gitDiffSnapshot: (cwd: string, scope: GitDiffScope = 'workspace'): Promise<WorkspaceDiffSnapshotResult> => ipcRenderer.invoke('agent:gitDiffSnapshot', cwd, scope),
  gitDiffCommits: (request: DiffCommitPageRequest): Promise<DiffCommitPage> => ipcRenderer.invoke('agent:gitDiffCommits', request),
  gitCommitDiffSnapshot: (request: DiffCommitSnapshotRequest): Promise<DiffCommitSnapshot> => ipcRenderer.invoke('agent:gitCommitDiffSnapshot', request),
  recorderContentPage: (request: RecorderContentPageRequest): Promise<RecorderContentPage> =>
    ipcRenderer.invoke('agent:recorderContentPage', request),
  loadSession: (context: ProviderContext, request?: SessionHistoryPageRequest): Promise<SessionHistoryPage | null> =>
    ipcRenderer.invoke('agent:loadSession', context, request),
  loadSessionOlder: (context: ProviderContext, request: SessionHistoryPageRequest): Promise<SessionHistoryPage | null> =>
    ipcRenderer.invoke('agent:loadSessionOlder', context, request),
  turnTerminalEvidence: (context: ProviderContext, runId: string): Promise<TraceEvent[]> =>
    ipcRenderer.invoke('agent:turnTerminalEvidence', context, runId),
  deleteSession: (context: Omit<ProviderContext, 'providerId'> & { providerId: SessionProviderId }): Promise<DeleteSessionResult> =>
    ipcRenderer.invoke('agent:deleteSession', context),
  renameSession: (context: SessionRef, title: string): Promise<boolean> =>
    ipcRenderer.invoke('agent:renameSession', context, title),
  setSessionPinned: (context: SessionRef, pinned: boolean): Promise<boolean> =>
    ipcRenderer.invoke('agent:setSessionPinned', context, pinned),
  setSessionArchived: (context: SessionRef, archived: boolean): Promise<boolean> =>
    ipcRenderer.invoke('agent:setSessionArchived', context, archived),
  deleteArchivedSessions: (): Promise<DeleteArchivedSessionsResult> => ipcRenderer.invoke('agent:deleteArchivedSessions'),
  start: (request: AgentStartRequest): Promise<AgentStartResult> =>
    ipcRenderer.invoke('agent:start', request),
  activeRun: (): Promise<ActiveRun | null> => ipcRenderer.invoke('agent:activeRun'),
  watchSessionDetail: (key: string | null): Promise<boolean> => ipcRenderer.invoke('agent:watchSessionDetail', key),
  unreadSessions: (): Promise<SessionAttentionSnapshot> => ipcRenderer.invoke('agent:unreadSessions'),
  viewSessions: (request: { viewId: string; main: boolean; sessionKeys: string[] }): Promise<boolean> => ipcRenderer.invoke('agent:viewSessions', request),
  focusedRunSnapshot: (): Promise<ActiveRun | null> => ipcRenderer.invoke('agent:focusedRunSnapshot'),
  activeRuns: (): Promise<ActiveRun[]> => ipcRenderer.invoke('agent:activeRuns'),
  activeBackgroundWork: (): Promise<Array<{ runId: string; work: BackgroundWork }>> => ipcRenderer.invoke('agent:activeBackgroundWork'),
  focusRun: (runId: string | null): Promise<boolean> => ipcRenderer.invoke('agent:focusRun', runId),
  adoptActiveRun: (runId: string): Promise<ActiveRun | null> => ipcRenderer.invoke('agent:adoptActiveRun', runId),
  answerQuestion: (response: AgentQuestionResponse): Promise<boolean> => ipcRenderer.invoke('agent:answerQuestion', response),
  stop: (runId: string): Promise<boolean> => ipcRenderer.invoke('agent:stop', runId),
  steer: (request: AgentSteerRequest): Promise<AgentSteerResult> => ipcRenderer.invoke('agent:steer', request),
  stopBackgroundTask: (request: { runId: string; taskId: string; attemptId?: string; childId?: string; providerId?: 'pi' | 'qoder' | 'rotom'; sessionId?: string; agentProfileId?: string; cwd?: string }): Promise<BackgroundTaskStopResult> => ipcRenderer.invoke('agent:stopBackgroundTask', request),
  inspectBackgroundTask: (request: { runId: string; taskId: string; attemptId?: string; childId?: string; lines?: number; providerId?: 'pi' | 'qoder' | 'rotom'; sessionId?: string; agentProfileId?: string; cwd?: string }): Promise<BackgroundTaskInspectResult> => ipcRenderer.invoke('agent:inspectBackgroundTask', request),
  ...eventApi,
  editorList: (id: string): Promise<EditorArtifact[]> => ipcRenderer.invoke('editor:list', id),
  editorCreate: (id: string, kind: EditorKind, title: string): Promise<EditorArtifact> =>
    ipcRenderer.invoke('editor:create', id, kind, title),
  editorShow: (id: string, editorId: string, token: string, bounds: ArtifactBounds): Promise<void> =>
    ipcRenderer.invoke('editor:show', id, editorId, token, bounds),
  artifactList: (id: string): Promise<ArtifactVersion[]> => ipcRenderer.invoke('artifact:list', id),
  artifactAdd: (id: string, path?: string): Promise<ArtifactVersion | null> => ipcRenderer.invoke('artifact:add', id, path),
  artifactRead: (ref: ArtifactRef): Promise<string> => ipcRenderer.invoke('artifact:read', ref),
  artifactCapture: (ref: ArtifactRef, size: ArtifactSize): Promise<ArtifactCapture> => ipcRenderer.invoke('artifact:capture', ref, size),
  artifactShow: (ref: ArtifactRef, token: string, bounds: ArtifactBounds, size?: ArtifactSize): Promise<void> =>
    ipcRenderer.invoke('artifact:show', ref, token, bounds, size),
  artifactMove: (token: string, bounds: ArtifactBounds): Promise<void> => ipcRenderer.invoke('artifact:move', token, bounds),
  artifactHide: (token: string, temporary?: boolean): Promise<void> => ipcRenderer.invoke('artifact:hide', token, temporary),
  ...remoteApi,
  ...runTracesApi,
  ...backgroundServiceApi,
  ...machinesApi,
  ...sessionMessagingApi,
  ...fleetApi,
  qoderAuthAccess: (): Promise<QoderAuthAccessSnapshot> => ipcRenderer.invoke('app:qoderAuthAccess'),
  openFilesAndFoldersSettings: (): Promise<boolean> => ipcRenderer.invoke('app:openFilesAndFoldersSettings')
}

contextBridge.exposeInMainWorld('scry', api)

export type ScryApi = typeof api
