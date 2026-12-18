import { createRoot } from 'react-dom/client'
import { App } from '../../src/renderer/App'
import type { ProjectMeta, SessionHistoryPage, TraceBacklogState, TraceBatchReceipt } from '../../src/preload'
import type { ActiveRun, TraceEvent } from '../../src/shared/trace'
import type { ProviderContext } from '../../src/shared/provider'
import { unavailableWorkspaceSelection } from './workspace-selection-unavailable'
import '../../src/renderer/styles.css'
import '../../src/renderer/motion.css'
import '../../src/renderer/analytics-page.css'
import '../../src/renderer/inventory-evidence.css'
import '../../src/renderer/session-evidence.css'
import '../../src/renderer/codex-alignment.css'

// Isolated full production renderer for property-based UI fuzzing.
// No provider, real filesystem, permissions, or personal session data is touched.
localStorage.clear()
localStorage.setItem('scry.session-selection.v1', JSON.stringify({
  cwd: '/fixture/monkey', sessionId: 'monkey-b', providerId: 'claude', externalSessionId: 'monkey-b'
}))
const sessions = ['monkey-a', 'monkey-b']
const projects: ProjectMeta[] = [{
  cwd: '/fixture/monkey',
  name: 'Monkey fixture',
  mtime: 1,
  sessions: sessions.map(sessionId => ({
    sessionId,
    externalSessionId: sessionId,
    providerId: 'claude',
    mtime: 1,
    preview: `Prompt ${sessionId}`,
    count: 1
  }))
}]

const noopSubscribe = () => () => {}
const agent = { id: 'claude', name: 'Claude Code', path: '/fixture/claude', bin: 'claude', health: { state: 'ready' } }

function page(sessionId: string): SessionHistoryPage {
  const runId = `${sessionId}-turn`
  const toolId = `${sessionId}-question`
  const ts = '2026-10-14T00:00:00Z'
  const request = {
    runId,
    questionId: toolId,
    providerId: 'claude' as const,
    questionKind: 'clarification' as const,
    source: 'fixture-question',
    questions: [{
      question: 'Pick a value?',
      header: 'Choice',
      multiSelect: false,
      options: [{ label: 'Alpha', description: 'First option' }, { label: 'Beta', description: 'Second option' }]
    }]
  }
  return {
    turns: [{
      runId,
      providerTurnId: `${sessionId}-native-turn`,
      userText: `Prompt ${sessionId}`,
      done: true,
      items: [
        { id: `${runId}-text`, runId, ts, kind: 'model', stage: 'text', text: `Authoritative ${sessionId}`, model: 'fixture-model' },
        { id: `${runId}-tool`, runId, ts, kind: 'tool', stage: 'tool_result', toolUseId: toolId, tool: 'AskUserQuestion', name: 'AskUserQuestion', text: '{}' },
        ...(sessionId === 'monkey-b' ? ['human-a', 'human-b'] : ['human-a']).map((suffix) => ({
          id: `${runId}-${suffix}`, runId, ts, kind: 'human' as const, stage: 'intervention' as const, toolUseId: toolId,
          durationMs: 120,
          intervention: sessionId === 'monkey-b' ? {
            kind: 'permission' as const,
            source: 'fixture-permission',
            resolution: 'answered' as const,
            request: { ...request, questionKind: 'permission' as const, source: 'fixture-permission' },
            response: { runId, questionId: toolId, behavior: 'answered' as const, answers: { 'Pick a value?': 'Alpha' } },
            openedAt: ts,
            closedAt: ts,
            durationMs: 120
          } : {
            kind: 'clarification' as const,
            source: 'fixture-question',
            resolution: 'answered' as const,
            request,
            response: { runId, questionId: toolId, behavior: 'answered' as const, answers: { 'Pick a value?': 'Alpha' } },
            openedAt: ts,
            closedAt: ts,
            durationMs: 120
          }
        }))
      ]
    }],
    offset: 0,
    totalTurns: 1,
    hasOlder: false,
    completeness: 'complete'
  } as SessionHistoryPage
}

const traceListeners = new Set<(events: TraceEvent[], receipt?: TraceBatchReceipt) => void>()
const healthListeners = new Set<(health: TraceBacklogState) => void>()
const focusListeners = new Set<(run: ActiveRun) => void>()

const bridge: Record<string, unknown> = {
  hostQueue: async () => ({ resolved: true, entries: [] }),
  restartNote: async () => ({ resolved: true, pending: false }),
  continueAfterRestart: async () => ({ ok: true }),
  releaseQueuedRun: async () => ({ ok: true }),
  setLegacyDiffPreviewDemand: async () => true,
  activeRun: async () => null,
  activeRuns: async () => [],
  focusedRunSnapshot: async () => null,
  onTrace: (callback: (events: TraceEvent[], receipt?: TraceBatchReceipt) => void) => {
    traceListeners.add(callback)
    return () => traceListeners.delete(callback)
  },
  traceAck: async () => true,
  onTraceHealth: (callback: (health: TraceBacklogState) => void) => {
    healthListeners.add(callback)
    return () => healthListeners.delete(callback)
  },
  traceResynchronized: async () => true,
  onSession: noopSubscribe,
  onTurnDone: noopSubscribe,
  onError: noopSubscribe,
  onStopState: noopSubscribe,
  onQuestion: noopSubscribe,
  onQuestionClosed: noopSubscribe,
  onQuestionAttention: noopSubscribe,
  onBackgroundWork: noopSubscribe,
  onUnreadSessions: noopSubscribe,
  onDesktopRemoteUpdate: noopSubscribe,
  onCollaborationChanged: noopSubscribe,
  onWorkspaceProgress: noopSubscribe,
  onRemoteSessionRecorded: noopSubscribe,
  onFocusedRun: (callback: (run: ActiveRun) => void) => {
    focusListeners.add(callback)
    return () => focusListeners.delete(callback)
  },
  onDataUpdated: noopSubscribe,
  onDeleteArchivedProgress: noopSubscribe,
  onTerminalData: noopSubscribe,
  onTerminalExit: noopSubscribe,
  onTerminalRecordingError: noopSubscribe,
  listProjects: async () => structuredClone(projects),
  listSessions: async () => structuredClone(projects),
  recentFolders: async () => ['/fixture/monkey'],
  catalogHealth: async () => ({ status: 'ready', source: 'empty' }),
  detectFast: async () => [agent],
  detect: async () => [agent],
  listSkills: async () => ({ state: 'unavailable', data: null }),
  mcpSnapshot: async () => ({ state: 'unavailable', data: null }),
  mcpGuardScan: async () => null,
  testMcp: async () => ({ ok: false, error: 'fixture' }),
  cancelMcpSnapshot: async () => {},
  reauthenticateMcp: async () => ({ ok: false, error: 'fixture' }),
  usageStats: async () => null,
  usageAnalytics: async () => null,
  stats: async () => null,
  setCwd: async (cwd: string) => cwd,
  focusRun: async () => true,
  newSession: async () => true,
  runControls: async (context: ProviderContext) => ({
    ...context,
    mode: 'read',
    state: 'ready',
    data: {
      models: [{ model: { id: 'fixture-model' }, label: 'Fixture model', efforts: [] }],
      permissions: [{ id: 'default', label: '默认审批', description: 'fixture' }]
    }
  }),
  loadSession: async (context: ProviderContext) => page(context.externalSessionId ?? 'monkey-a'),
  loadSessionOlder: async (context: ProviderContext) => page(context.externalSessionId ?? 'monkey-a'),
  start: async () => ({ ok: false, error: 'fixture' }),
  forkSession: async () => ({ ok: false, error: 'fixture' }),
  listArchivedSessions: async () => [],
  deleteArchivedSessions: async () => ({ ok: true }),
  setSessionArchived: async () => ({ ok: true }),
  setSessionPinned: async () => ({ ok: true }),
  renameSession: async () => ({ ok: true }),
  removeProject: async () => ({ ok: true }),
  renameProject: async () => ({ ok: true }),
  setProjectPinned: async () => ({ ok: true }),
  revealProject: async () => ({ ok: true }),
  chooseFolder: async () => null,
  removeRecentFolder: async () => {},
  conversations: async () => [],
  unreadSessions: async () => ({ revision: 0, unreadSessionKeys: [] }),
  backgroundServiceStatus: async () => ({
    mode: 'daemon', userDataDir: '/fixture/userData', connection: { state: 'ready' },
    version: '0.2.253', pid: 123, startedAt: Date.now() - 60000,
    devices: { state: 'remote-disabled' }, activeRuns: 0, checkedAt: Date.now()
  }),
  billingState: async () => null,
  agentQuotas: async () => null,
  sessionMessagingGrants: async () => [],
  sessionMessagingSetEnabled: async () => ({ ok: true }),
  sessionMessagingStopAll: async () => ({ ok: true }),
  workspaceList: async () => ({ status: 'unavailable', reason: 'fixture' }),
  workspaceRead: async () => ({ status: 'unavailable', reason: 'fixture' }),
  workspaceSelection: unavailableWorkspaceSelection,
  gitDiffSnapshot: async () => null,
  gitDiff: async () => null,
  gitDiffCommits: async () => null,
  gitCommitDiffSnapshot: async () => null,
  sourceControl: async () => ({ status: 'unavailable', reason: 'fixture' }),
  artifactList: async () => [],
  artifactRead: async () => ({ status: 'unavailable', reason: 'fixture' }),
  artifactShow: async () => ({ ok: true }),
  artifactHide: async () => ({ ok: true }),
  artifactAdd: async () => ({ ok: false, error: 'fixture' }),
  artifactCapture: async () => ({ ok: false, error: 'fixture' }),
  artifactMove: async () => ({ ok: true }),
  copyText: async () => true,
  clipboardImage: async () => null,
  setTheme: async () => ({ ok: true }),
  llmPerformanceSummary: async () => null,
  llmPerformanceHistory: async () => ({ rows: [], total: 0 }),
  hostMetricsRead: async () => null,
  billingState: async () => null,
  importBillingFixture: async () => ({ ok: false }),
  usageLimitResume: async () => ({ ok: false }),
  turnTerminalEvidence: async () => null,
  runTraces: async () => [],
  focusedRunSnapshot: async () => null,
  inspectBackgroundTask: async () => null,
  stopBackgroundTask: async () => ({ ok: true }),
  backgroundServiceStatus: async () => ({
    mode: 'daemon', userDataDir: '/fixture/userData', connection: { state: 'ready' },
    version: '0.2.253', pid: 123, startedAt: Date.now() - 60000,
    devices: { state: 'remote-disabled' }, activeRuns: 0, checkedAt: Date.now()
  }),
  restartBackgroundService: async () => ({ ok: false }),
  reconnectBackgroundService: async () => ({ ok: false }),
  editorList: async () => [],
  editorShow: async () => ({ ok: false }),
  editorCreate: async () => ({ ok: false }),
  desktopRemote: { list: async () => [], status: async () => ({ enabled: false }) },
  remoteStatus: async () => ({ enabled: false }),
  remote: { status: async () => ({ enabled: false }) },
  sessionMessagingGrants: async () => [],
  sessionMessagingSetEnabled: async () => ({ ok: true }),
  sessionMessagingStopAll: async () => ({ ok: true }),
  ...({
    performanceDiagnosticsEnabled: async () => false,
    reportRendererPerformance: async () => {},
    rendererReady: async () => {},
    onTerminalData: noopSubscribe,
    onTerminalExit: noopSubscribe,
    onTerminalRecordingError: noopSubscribe
  } as Record<string, unknown>)
}
Object.defineProperty(window, 'scry', { value: bridge })

const errors: string[] = []
window.addEventListener('error', (event) => { errors.push(String(event.error?.stack || event.message || 'error')) })
window.addEventListener('unhandledrejection', (event) => { errors.push(String(event.reason?.stack ?? event.reason ?? 'unhandledrejection')) })
Object.assign(window, { __monkeyErrors: errors })

createRoot(document.getElementById('root')!).render(<App />)
requestAnimationFrame(() => requestAnimationFrame(() => { Object.assign(window, { __monkeyReady: true }) }))
