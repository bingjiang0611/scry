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
localStorage.setItem('scry.meta-prompts.v1', JSON.stringify([
  { id: 'p1', title: '评审', body: '请用清单列出风险。' },
  { id: 'p2', title: '解释', body: '用大白话解释这个改动。' }
]))
const sessions = ['monkey-a', 'monkey-b']
const convSummary = { id: 'conv-monkey', cwd: '/fixture/monkey', title: 'Fixture conversation', revision: 1, turnCount: 0 }
const projects: ProjectMeta[] = [{
  cwd: '/fixture/monkey',
  name: 'Monkey fixture',
  mtime: 1,
  conversations: [convSummary],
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
const editors: Array<{ id: string; kind: 'design' | 'docs' | 'slides'; title: string }> = []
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
  listSkills: async (context: ProviderContext) => ({ ...context, state: 'ready', observedAt: Date.now(), data: [
    { name: 'fixture-skill', dir: '/fixture/skills/fixture-skill', scope: 'project', description: 'Fixture skill for monkey testing', enabled: true }
  ] }),
  mcpSnapshot: async (context: ProviderContext) => ({ ...context, state: 'ready', observedAt: Date.now(), data: {
    configured: [{ name: 'fixture-mcp', scope: 'project', transport: 'stdio', detail: 'node fixture-server.js', enabled: true }],
    runtime: [{ name: 'fixture-mcp', status: 'connected', tools: 1, toolNames: ['fixture_tool'] }],
    operations: { authenticate: [] }
  } }),
  mcpGuardScan: async () => ({ findings: [] }),
  testMcp: async () => ({ ok: true, tools: 1, toolNames: ['fixture_tool'] }),
  cancelMcpSnapshot: async () => {},
  reauthenticateMcp: async () => ({ ok: true, status: 'authenticated' }),
  usageStats: async () => null,
  usageAnalytics: async (rangeDays: 1 | 7 | 30 | 90) => {
    const day = new Date().toISOString().slice(0, 10)
    const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, turns: 0, calls: 0, errors: 0, llmMs: 0, toolMs: 0, wallMs: 0 }
    return { status: 'ready', rangeDays, fromDay: day, toDay: day, observedAt: Date.now(), days: [day],
      totals: { ...zero, turns: 1 }, byDay: [{ day, ...zero, turns: 1 }], dailyByProvider: [], dailyByAgent: [],
      byProvider: [], byAgent: [], byModel: [] }
  },
  usageCredits: async (rangeDays: 1 | 7 | 30 | 90) => {
    const day = new Date().toISOString().slice(0, 10)
    const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, turns: 0, calls: 0, errors: 0, llmMs: 0, toolMs: 0, wallMs: 0 }
    return { status: 'ready', rangeDays, fromDay: day, toDay: day, observedAt: Date.now(), days: [day],
      totals: { ...zero, turns: 1 }, byDay: [{ day, ...zero, turns: 1 }], dailyByProvider: [], dailyByAgent: [],
      byProvider: [], byAgent: [], byModel: [] }
  },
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
  deleteArchivedSessions: async () => ({ ok: true, deleted: 0, failures: [] }),
  deleteSession: async () => ({ ok: true }),
  setSessionArchived: async () => {},
  listArchivedSessions: async () => [{
    cwd: '/fixture/archived', name: 'Archived fixture', mtime: 1,
    sessions: [{ sessionId: 'archived-1', externalSessionId: 'archived-1', providerId: 'claude', mtime: 1, preview: 'Archived prompt', count: 1, archivedAt: Date.now() }]
  }],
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
  conversations: {
    create: async (cwd: string) => ({ id: 'conv-created', cwd, title: '新对话', revision: 0, turnCount: 0 }),
    discardEmpty: async () => true,
    fork: async () => { throw new Error('fixture') },
    previewAdoption: async () => { throw new Error('fixture') },
    adopt: async () => { throw new Error('fixture') },
    previewDeletion: async () => ({ conversationId: 'conv-1', revision: 1, fingerprint: 'fp', targets: [] }),
    delete: async () => ({ status: 'deleted', conversationId: 'conv-1' }),
    previewSideChat: async () => { throw new Error('fixture') },
    createSideChat: async () => { throw new Error('fixture') },
    listSideChats: async () => ({ total: 0, items: [] }),
    findSideChatCommand: async () => ({ commandId: 'cmd', status: 'not-found' }),
    update: async () => { throw new Error('fixture') },
    list: async (cwd: string) => cwd === '/fixture/monkey' ? [convSummary] : [],
    read: async () => ({ summary: convSummary, bindings: [], turns: [] }),
    setViewed: async () => {},
    readSideChatSnapshot: async () => ({ items: [] }),
    readItem: async () => '',
    preview: async () => { throw new Error('fixture') },
    send: async () => ({ status: 'not_sent', reason: 'fixture' })
  },
  unreadSessions: async () => ({ revision: 0, unreadSessionKeys: [] }),
  backgroundServiceStatus: async () => ({
    mode: 'daemon', userDataDir: '/fixture/userData', connection: { state: 'ready' },
    version: '0.2.253', pid: 123, startedAt: Date.now() - 60000,
    devices: { state: 'remote-disabled' }, activeRuns: 0, checkedAt: Date.now()
  }),
  billingState: async () => null,
  agentQuotas: async () => [{ observedAt: Date.now(), source: 'fixture', status: 'available', providerId: 'claude', plan: 'Pro', windows: [{ label: '5 小时', remainingPercent: 80 }] }],
  sessionMessagingGrants: async () => [],
  sessionMessagingSetEnabled: async () => ({ ok: true }),
  sessionMessagingStopAll: async () => ({ ok: true }),
  workspaceList: async () => ({ entries: [
    { name: 'README.md', path: 'README.md', kind: 'file', size: 9, mtimeMs: 1 },
    { name: 'src', path: 'src', kind: 'directory', mtimeMs: 1 }
  ], truncated: false }),
  workspaceRead: async () => ({ name: 'README.md', path: 'README.md', content: '# Fixture', size: 9, mtimeMs: 1, revision: 'r1', language: 'markdown' }),
  workspaceReadPage: async () => ({ name: 'README.md', path: 'README.md', content: '# Fixture', offset: 0, nextOffset: 9, totalBytes: 9, hasMore: false, snapshot: 's1', language: 'markdown' }),
  workspaceReadKnown: async () => ({ name: 'README.md', path: 'README.md', content: '# Fixture', size: 9, mtimeMs: 1, revision: 'r1', language: 'markdown' }),
  workspaceReadPageKnown: async () => ({ name: 'README.md', path: 'README.md', content: '# Fixture', offset: 0, nextOffset: 9, totalBytes: 9, hasMore: false, snapshot: 's1', language: 'markdown' }),
  workspaceResolveFile: async () => ({ mode: 'text' }),
  workspaceOpenExternal: async () => true,
  workspaceOpenKnownExternal: async () => true,
  workspaceCreate: async ({ path }: { path: string }) => ({ name: path, path, kind: 'file', mtimeMs: 1 }),
  workspaceTrash: async () => true,
  workspaceSelection: unavailableWorkspaceSelection,
  gitDiffSnapshot: async () => ({ status: 'available', data: { patch: 'diff --git a/README.md b/README.md\n+Fixture', truncated: false, binary: false } }),
  gitDiff: async () => ({ patch: 'diff --git a/README.md b/README.md\n+Fixture', truncated: false, binary: false }),
  gitDiffCommits: async () => ({ commits: [], hasMore: false }),
  gitCommitDiffSnapshot: async () => null,
  sourceControl: {
    read: async () => ({ status: 'available', data: {
      id: 'repo-1', root: '/fixture/monkey', branch: 'fixture', head: 'abc123', revision: 'r1', observedAt: Date.now(),
      upstream: null, ahead: 0, behind: 0, remotes: [],
      files: [{ path: 'README.md', index: ' ', worktree: 'M', untracked: false, conflict: false }],
      writeBlocker: null, actionBlockers: {}
    } }),
    diff: async () => ({ status: 'available', data: { patch: 'diff --git a/README.md b/README.md\n+Fixture', truncated: false, binary: false } }),
    mutate: async () => ({ state: 'failed', message: 'fixture' }),
    operations: async () => [], reconcile: async () => ({ state: 'failed', message: 'fixture' }),
    acknowledge: async () => ({ state: 'failed', message: 'fixture' }), cancel: async () => false,
    pullRequests: async () => ({ status: 'unavailable', reason: 'fixture' }),
    pullRequest: async () => ({ status: 'unavailable', reason: 'fixture' }),
    saveCommitDraft: async () => {}, loadCommitDraft: async () => null,
    saveDraft: async () => {}, loadDraft: async () => null
  },
  artifactList: async () => [{ artifactId: 'art-1', versionId: 'v1', title: 'Fixture artifact', kind: 'markdown', path: 'artifact.md', createdAt: Date.now(), runId: null }],
  artifactRead: async () => '# Fixture artifact',
  artifactShow: async () => {},
  artifactHide: async () => {},
  artifactAdd: async () => null,
  artifactCapture: async () => ({ src: '', hits: [] }),
  artifactMove: async () => {},
  terminalActive: async () => [],
  terminalStart: async () => ({ id: 'term-1', title: 'zsh', cols: 80, rows: 24 }),
  terminalAttach: async () => ({ buffer: '', replay: '', alive: false, cols: 80, rows: 24 }),
  terminalWrite: async () => true, terminalResize: async () => true, terminalReady: async () => true,
  terminalAck: async () => true, terminalClose: async () => true,
  terminalRecordingList: async () => ({ items: [], total: 0 }),
  terminalRecordingRead: async () => ({ lines: [], offset: 0, nextOffset: 0, hasMore: false }),
  terminalRecordingDelete: async () => true,
  copyText: async () => true,
  clipboardImage: async () => null,
  setTheme: async () => ({ ok: true }),
  llmPerformanceSummary: async () => ({ observedAt: new Date().toISOString(), sessions: [] }),
  llmPerformanceHistory: async () => ({ rows: [], invalidLines: 0, truncated: false }),
  hostMetricsRead: async () => ({
    sampledAt: Date.now(), uptimeSec: 3 * 86400, cpu: { percent: 34, cores: 10, load1: 4.1 },
    memory: { totalBytes: 16 * 1024 ** 3, usedBytes: 9.1 * 1024 ** 3, pressure: 'medium', swapUsedBytes: 2 * 1024 ** 3, swapTotalBytes: 4 * 1024 ** 3 },
    disks: [{ role: 'data', totalBytes: 1000 * 1024 ** 3, freeBytes: 212 * 1024 ** 3 }],
    scry: { daemon: { cpuPercent: 0.8, rssBytes: 210 * 1024 ** 2 }, providers: [] }, runs: { active: 2, queued: 1 }
  }),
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
  editorList: async () => editors,
  editorShow: async () => {},
  editorCreate: async (_id: string, kind: 'design' | 'docs' | 'slides', title: string) => {
    const editor = { id: `editor-${editors.length + 1}`, kind, title }
    editors.push(editor)
    return editor
  },
  desktopRemote: {
    list: async () => [{ id: 'mac2', label: 'mac2', hostId: 'host-mac2', anchorSHA256: 'anchor',
      ssh: { hostname: 'mac2.example', username: 'fixture', port: 22 }, state: 'connected', expiresAt: 4102444800000 }],
    catalog: async () => ({
      projects: [{ path: '/fixture/remote', label: 'Remote fixture' }],
      providers: [{ id: 'claude', label: 'Claude Code', available: true }],
      providerEvidence: 'host_snapshot',
      sessions: [{ sessionId: 'remote-s1', externalSessionId: 'remote-1', providerId: 'claude', cwd: '/fixture/remote', label: 'Remote prompt', ts: Date.now() }],
      workbench: 1, hostMetrics: 1, traceDelta: 1
    }),
    hostMetrics: async () => ({
      sampledAt: Date.now(), uptimeSec: 86400, cpu: { percent: 20, cores: 8, load1: 1 },
      memory: { totalBytes: 16 * 1024 ** 3, usedBytes: 8 * 1024 ** 3, pressure: 'low', swapUsedBytes: 0, swapTotalBytes: 0 },
      disks: [{ role: 'data', totalBytes: 500 * 1024 ** 3, freeBytes: 200 * 1024 ** 3 }],
      scry: { daemon: { cpuPercent: 1, rssBytes: 100 * 1024 ** 2 }, providers: [] }, runs: { active: 0, queued: 0 }
    }),
    workbench: async () => null, pair: async () => { throw new Error('fixture_pair_unavailable') },
    finishPairing: async () => { throw new Error('fixture_pair_unavailable') }, updateSsh: async () => ({ status: 'failed', reason: 'fixture' }),
    connect: async () => ({ status: 'failed', reason: 'fixture' }), disconnect: async () => {}, forget: async () => {},
    setViewedSession: async () => {}, providerControls: async () => null, commands: async () => [],
    workspaceChoices: async () => ({ current: null, choices: [] }), validateWorkspaceBranch: async () => ({ ok: false, reason: 'fixture' }),
    sessionAction: async () => ({ status: 'failed', reason: 'fixture' }), forkSession: async () => ({ status: 'failed', reason: 'fixture' }),
    deleteSession: async () => ({ status: 'failed', reason: 'fixture' }), directories: async () => ({ entries: [], truncated: false }),
    selectDirectory: async () => ({ path: '/fixture/remote', label: 'Remote fixture' }), history: async () => ({ turns: [], hasOlder: false, source: 'trace_archive', status: 'available' }),
    trace: async () => null, traceDelta: async () => ({ status: 'available', events: [], nextCursor: null, done: true }),
    intents: async () => [], submit: async () => ({ status: 'failed', reason: 'fixture' }), intentStatus: async () => ({ status: 'failed', reason: 'fixture' }),
    resolveIntent: async () => ({ status: 'failed', reason: 'fixture' }), runStatus: async () => ({ state: 'idle' }),
    liveRun: async () => null, queue: async () => ({ rows: [] }), stop: async () => {},
    answer: async () => {}, files: async () => ({ entries: [], truncated: false }),
    file: async () => ({ name: 'README.md', path: 'README.md', content: '# Fixture', offset: 0, nextOffset: 9, totalBytes: 9, hasMore: false, snapshot: 's1', language: 'markdown' })
  },
  remoteStatus: async () => ({ kind: 'disabled' }),
  remoteDesktopHostStatus: async () => ({ enabled: true }),
  remoteDesktopHostInvite: async () => 'scry-pair-fixture-invitation',
  remoteDesktopHostDisable: async () => {},
  remoteBeginPairing: async () => ({ id: 'pairing-1', secret: 's', code: '000000', expiresAt: Date.now() + 60000, publicKeySHA256: 'abc' }),
  remoteConfirmPairing: async () => ({ id: 'device-1', label: 'iPhone', createdAt: Date.now(), lastSeenAt: Date.now(), publicKeySHA256: 'abc' }),
  remoteCancelPairing: async () => {},
  remoteRevokeDevice: async () => {},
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
