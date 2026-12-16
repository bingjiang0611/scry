import { createRoot } from 'react-dom/client'
import { unavailableWorkspaceSelection } from './workspace-selection-unavailable'
import { App } from '../../src/renderer/App'
import type { ActiveRun } from '../../src/shared/trace'
import type { AgentStartRequest } from '../../src/shared/runtime'
import type { ProviderContext } from '../../src/shared/provider'
import type { ConversationPage, ConversationSendRequest, ConversationSummary, ConversationTargetRequest } from '../../src/shared/conversation-api'
import type { ProjectMeta } from '../../src/preload'
import '../../src/renderer/styles.css'
import '../../src/renderer/motion.css'
import '../../src/renderer/codex-alignment.css'

// Production App, isolated bridge: no real Provider, workspace, or user data.
localStorage.clear()
const requests: AgentStartRequest[] = []
const managedAttempts: { commandId: string; prompt: string; expectedRevision: number; imageBytes: number[] }[] = []
let loseNextManagedSend = false
const controlRequests: ProviderContext[] = []
const archived = new Set<string>()
const stoppedRuns: string[] = []
let detectionFailure = false
let holdControls = false
let releaseControls: (() => void) | null = null
let holdArchive = false
let releaseArchive: (() => void) | null = null
let detectionReads = 0
const capabilityRequests: { skills: ProviderContext[]; mcp: ProviderContext[] } = { skills: [], mcp: [] }
const runs = new Map<string, ActiveRun>()
const conversations = new Map<string, { summary: ConversationSummary; bindings: ConversationPage['bindings']; turns: ConversationPage['turns'] }>()
let nextConversationIndex = 0
const projects: ProjectMeta[] = [{ cwd: '/fixture', name: 'Models', mtime: 1, sessions: [], conversations: [] }]
const listeners = new Map<string, Set<(event: never) => void>>()
function subscribe<T>(name: string, callback: (event: T) => void) {
  const set = listeners.get(name) ?? new Set()
  listeners.set(name, set)
  set.add(callback)
  return () => { set.delete(callback) }
}
function emit(name: string, event: unknown) {
  for (const callback of listeners.get(name) ?? []) callback(event as never)
}
let focusedRun: string | null = null
const status = document.createElement('output')
status.id = 'model-state'
status.hidden = true
const update = () => { status.textContent = JSON.stringify({ requests, deliveredSessions: Object.fromEntries([...runs].map(([id, run]) => [id, run.externalSessionId ?? null])), managedAttempts, capabilityRequests, controlRequests, detectionReads, stoppedRuns, runIds: [...runs.keys()] }) }
const agents = [
  { id: 'claude', name: 'Claude Code', path: '/fixture/claude', bin: 'claude' },
  { id: 'codex', name: 'Codex', path: '/fixture/codex', bin: 'codex' },
  { id: 'pi:rotom', agentProfileId: 'pi:aaaaaaaaaaaaaaaa', name: 'Pi Rotom', path: '/fixture/rotom', bin: 'rotom' },
  { id: 'pi:first', name: 'Pi first', path: '/fixture/pi', bin: 'pi' },
  { id: 'pi:second', name: 'Pi second', path: '/fixture/pi', bin: 'pi' }
]
const queuedStarts: { index: number; request: AgentStartRequest }[] = []
const conversationForSession = (sessionId: string | undefined) =>
  sessionId == null ? undefined : [...conversations.values()].find((entry) =>
    entry.bindings.some((binding) => binding.nativeSessionId === sessionId))
// A host start that resumes a tracked session appends its turn and marks the session active.
const attachRunToConversation = (runId: string, request: AgentStartRequest, sessionId: string | undefined) => {
  const entry = conversationForSession(sessionId)
  const binding = entry?.bindings.find((item) => item.nativeSessionId === sessionId)
  if (!entry || !binding) return
  const run = runs.get(runId)
  if (!run) return
  const ordinal = ++entry.summary.turnCount
  entry.summary.revision += 1
  entry.summary.activeRunId = runId
  entry.turns.push({
    ordinal, runId, bindingId: binding.id, providerId: run.providerId,
    ...(request.commandId ? { commandId: request.commandId } : {}),
    delivery: { status: 'pending' as const },
    history: { runId, providerId: run.providerId, userText: request.prompt, items: [], done: false }
  })
  emit('data-updated', { kind: 'conversation_changed', conversationId: entry.summary.id })
}
// The fixture plays the host: a queued start launches only when its session's run terminates.
const launch = (index: number, request: AgentStartRequest, inheritedSessionId?: string) => {
  const runId = `run-${index}`
  const externalSessionId = request.expectedExternalSessionId ?? inheritedSessionId
  const run: ActiveRun = { runId, providerId: 'claude', cwd: '/fixture',
    externalSessionId, userText: request.prompt, items: [], done: false }
  runs.set(runId, run)
  focusedRun = runId
  if (externalSessionId == null) projects[0].sessions.push({
    sessionId: runId, runId, providerId: 'claude', mtime: index,
    preview: request.prompt, count: 1
  })
  attachRunToConversation(runId, request, externalSessionId)
  // Production start publishes the provisional/resumed session before replying.
  emit('session', { runId, sessionId: run.externalSessionId ?? runId, providerId: 'claude',
    ...(run.externalSessionId ? { externalSessionId: run.externalSessionId } : { pending: true }) })
  update()
  return { runId }
}
// A queue claim behind a live run is owned by that run's session, so it resolves through the run.
const queuedSession = (request: AgentStartRequest) =>
  request.expectedExternalSessionId ?? runs.get(request.queueBehindRunId ?? '')?.externalSessionId ?? request.queueBehindRunId
const drainQueued = (sessionId: string) => {
  const at = queuedStarts.findIndex((entry) => queuedSession(entry.request) === sessionId)
  if (at < 0) return
  const [entry] = queuedStarts.splice(at, 1)
  launch(entry.index, entry.request, sessionId)
}
const dropQueued = (sessionId: string) => {
  for (let at = queuedStarts.length - 1; at >= 0; at -= 1) {
    if (queuedSession(queuedStarts[at].request) === sessionId) queuedStarts.splice(at, 1)
  }
}
Object.defineProperty(window, 'scry', { value: {
  setLegacyDiffPreviewDemand: async () => true,
  workspaceSelection: unavailableWorkspaceSelection,
  activeRun: async () => focusedRun ? runs.get(focusedRun) : null,
  activeRuns: async () => [...runs.values()],
  onTrace: (cb: (event: unknown) => void) => subscribe('trace', cb),
  onSession: (cb: (event: unknown) => void) => subscribe('session', cb),
  onTurnDone: (cb: (event: unknown) => void) => subscribe('done', cb),
  onError: () => () => {},
  // Match IPC snapshot identity; never share the mutable fixture catalog with React.
  listProjects: async () => structuredClone(projects.map((project) => ({
    ...project,
    sessions: project.sessions.filter((session) => !archived.has(session.sessionId)),
    conversations: [...conversations.values()]
      .map((entry) => entry.summary)
      .filter((summary) => summary.cwd === project.cwd && summary.turnCount > 0 && !summary.archivedAt)
  }))), recentFolders: async () => ['/fixture'],
  onDataUpdated: (cb: (event: unknown) => void) => subscribe('data-updated', cb),
  artifactList: async () => [],
  stop: async (runId: string) => {
    const run = runs.get(runId)
    if (!run || run.done) return false
    stoppedRuns.push(runId)
    run.done = true
    update()
    return true
  },
  conversations: {
    create: async (cwd: string): Promise<ConversationSummary> => {
      const id = `conv-${++nextConversationIndex}`
      const summary: ConversationSummary = { id, cwd, title: `对话 ${id}`, revision: 0, turnCount: 0 }
      conversations.set(id, { summary, bindings: [], turns: [] })
      return structuredClone(summary)
    },
    discardEmpty: async (id: string): Promise<boolean> => {
      const entry = conversations.get(id)
      if (!entry || entry.summary.turnCount > 0 || entry.summary.revision !== 0) return false
      conversations.delete(id)
      return true
    },
    preview: async (conversationId: string, target: ConversationTargetRequest) => {
      const entry = conversations.get(conversationId)
      if (!entry) throw new Error(`Missing conversation ${conversationId}`)
      const continuationKey = `${target.providerId}:${target.agentProfileId ?? ''}`
      return {
        conversationId,
        revision: entry.summary.revision,
        target: { providerId: target.providerId, ...(target.agentProfileId ? { agentProfileId: target.agentProfileId } : {}), continuationKey },
        continuation: { kind: 'fresh' as const },
        missingItems: []
      }
    },
    read: async (conversationId: string): Promise<ConversationPage> => {
      const entry = conversations.get(conversationId)
      if (!entry) throw new Error(`Missing conversation ${conversationId}`)
      return structuredClone({ summary: entry.summary, bindings: entry.bindings, turns: entry.turns })
    },
    list: async (cwd: string): Promise<ConversationSummary[]> =>
      structuredClone([...conversations.values()].map((e) => e.summary).filter((s) => s.cwd === cwd && !s.archivedAt)),
    listSideChats: async () => [],
    update: async (conversationId: string, _revision: number, change: { kind: string; archived?: boolean; title?: string; pinned?: boolean }): Promise<ConversationSummary> => {
      const entry = conversations.get(conversationId)
      if (!entry) throw new Error(`Missing conversation ${conversationId}`)
      if (change.kind === 'archive') {
        if (change.archived) {
          entry.summary.archivedAt = Date.now()
          if (entry.summary.activeRunId) {
            const run = runs.get(entry.summary.activeRunId)
            if (run && !run.done) {
              stoppedRuns.push(run.runId)
              run.done = true
              emit('done', { runId: run.runId, sessionId: run.externalSessionId ?? run.runId, providerId: run.providerId })
            }
            entry.summary.activeRunId = undefined
          }
          dropQueued(conversationId)
        } else {
          entry.summary.archivedAt = undefined
        }
        entry.summary.revision += 1
        update()
        emit('data-updated', { kind: 'conversation_changed', conversationId })
        if (holdArchive) await new Promise<void>((resolve) => { releaseArchive = resolve })
      }
      return structuredClone(entry.summary)
    },
    send: async (request: ConversationSendRequest) => {
      const entry = conversations.get(request.conversationId)
      if (!entry) throw new Error(`Missing conversation ${request.conversationId}`)
      managedAttempts.push({ commandId: request.commandId, prompt: request.prompt, expectedRevision: request.expectedRevision,
        imageBytes: (request.attachments ?? []).map((image) => image.dataBase64.length) })
      update()
      if (loseNextManagedSend) {
        loseNextManagedSend = false
        throw new Error('fixture: send response lost before dispatch')
      }
      const previous = entry.turns.find((turn) => turn.commandId === request.commandId)
      if (previous) return { status: 'accepted' as const, runId: previous.runId!, disposition: 'existing' as const }
      const startReq: AgentStartRequest = {
        cwd: entry.summary.cwd,
        prompt: request.prompt,
        providerId: request.providerId,
        ...(request.agentProfileId ? { agentProfileId: request.agentProfileId } : {}),
        ...(request.model ? { model: request.model } : {}),
        ...(request.effort ? { effort: request.effort } : {}),
        ...(request.permissionMode ? { permissionMode: request.permissionMode } : {}),
        expectedExternalSessionId: entry.bindings[0]?.nativeSessionId ?? null
      }
      requests.push(startReq)
      const index = requests.length
      const runId = `run-${index}`
      const bindingId = entry.bindings[0]?.id ?? `binding-${entry.summary.id}`
      if (!entry.bindings.length) {
        entry.bindings.push({
          id: bindingId, providerId: request.providerId, cwd: entry.summary.cwd,
          continuationKey: request.expectedContinuationKey, createdAt: index
        })
      }
      const run: ActiveRun = {
        runId, providerId: request.providerId, cwd: entry.summary.cwd,
        externalSessionId: entry.bindings[0]?.nativeSessionId, userText: request.prompt, items: [], done: false
      }
      runs.set(runId, run)
      focusedRun = runId
      if (entry.summary.turnCount === 0) entry.summary.title = request.prompt
      entry.summary.turnCount += 1
      entry.summary.revision += 1
      entry.summary.activeRunId = runId
      entry.turns.push({
        ordinal: entry.summary.turnCount, runId, bindingId, providerId: request.providerId,
        commandId: request.commandId, delivery: { status: 'pending' },
        history: { runId, providerId: request.providerId, userText: request.prompt, items: [], done: false }
      })
      update()
      emit('data-updated', { kind: 'conversation_changed', conversationId: entry.summary.id })
      return { status: 'accepted' as const, runId, disposition: 'created' as const }
    }
  },
  catalogHealth: async () => ({ status: 'ready', source: 'empty' }),
  detect: async () => {
    detectionReads++
    update()
    return agents.map((agent) => ({ ...agent, health: { state: detectionFailure ? 'unavailable' : 'ready',
      ...(detectionFailure ? { lastError: 'fixture detection timeout' } : {}) } }))
  },
  detectFast: async () => agents,
  listSkills: async (context: ProviderContext) => {
    capabilityRequests.skills.push(context)
    update()
    return { ...context, mode: 'read', state: 'unavailable', data: null, reason: 'fixture Skill unavailable' }
  },
  mcpSnapshot: async (context: ProviderContext) => {
    capabilityRequests.mcp.push(context)
    update()
    return { ...context, mode: 'read', state: 'unavailable', data: null, reason: 'fixture MCP unavailable' }
  },
  usageStats: async () => null, stats: async () => null,
  hostQueue: async () => ({ resolved: true, entries: [] }),
  restartNote: async () => ({ resolved: true, pending: false }),
  continueAfterRestart: async () => ({ ok: true }),
  releaseQueuedRun: async () => ({ ok: true }),
  setCwd: async (cwd: string) => cwd,
  focusRun: async (runId: string | null) => { focusedRun = runId; return true },
  adoptActiveRun: async (runId: string) => { focusedRun = runId; return runs.get(runId) },
  newSession: async () => true,
  setSessionArchived: async (ref: { externalSessionId: string }, value: boolean) => {
    if (value) {
      archived.add(ref.externalSessionId)
      dropQueued(ref.externalSessionId)
      for (const run of runs.values()) if (!run.done &&
        (run.externalSessionId ?? run.runId) === ref.externalSessionId) {
        stoppedRuns.push(run.runId)
        run.done = true
        emit('done', { runId: run.runId, sessionId: ref.externalSessionId, providerId: run.providerId })
      }
    } else archived.delete(ref.externalSessionId)
    update()
    if (holdArchive) await new Promise<void>((resolve) => { releaseArchive = resolve })
    return true
  },
  loadSession: async (context: ProviderContext) => ({
    turns: [...runs.values()].filter((run) => (run.externalSessionId ?? run.runId) === context.externalSessionId),
    offset: 0, totalTurns: 1, hasOlder: false, completeness: 'complete'
  }),
  runControls: async (context: ProviderContext) => {
    controlRequests.push(context)
    update()
    if (holdControls) await new Promise<void>((resolve) => { releaseControls = resolve })
    if (detectionFailure) return { ...context, mode: 'read', state: 'unavailable', data: null, reason: 'fixture detection timeout' }
    return { ...context, mode: 'read', state: 'ready', data: {
    models: [
      ...['model-1', 'model-2'].map((id) => ({
        model: { id }, label: id, efforts: [{ id: 'high', label: 'High' }]
      })),
      ...(new URLSearchParams(location.search).has('provider-models') ? [
        ...['provider-a', 'provider-b'].map((providerId) => ({
          model: { id: 'shared-id', providerId }, label: 'Shared Model', efforts: []
        })),
        { model: { id: 'internal-42', providerId: 'provider-a' }, label: 'Friendly Name', efforts: [] }
      ] : [])
    ],
    permissions: [context.providerId === 'pi'
      ? { id: 'full_access', label: '本机完全访问', description: 'fixture' }
      : { id: 'default', label: '默认审批', description: 'fixture' }]
    } }
  },
  start: async (request: AgentStartRequest) => {
    requests.push(request)
    const index = requests.length
    // D1: a busy session queues on the host. The queued run exists only when the host dispatches it.
    if (request.dispatchMode === 'queue') { queuedStarts.push({ index, request }); update(); return { runId: `run-${index}` } }
    return launch(index, request)
  }
} })
const controls = document.createElement('div')
controls.style.cssText = 'position:fixed;right:0;top:0;max-width:40vw;z-index:99999;background:white;color:black'
for (const [id, action] of Object.entries({
  'lose-managed-send': () => { loseNextManagedSend = true },
  'legacy-provisional': () => {
    // A new draft now creates a managed conversation. Reconnect to an existing legacy run.
    const request: AgentStartRequest = { cwd: '/fixture', providerId: 'claude', prompt: 'Provisional archive', expectedExternalSessionId: null }
    launch(requests.push(request), request)
  },
  'capture-first': () => {
    const run = runs.get('run-1')!
    run.externalSessionId = 'native-1'
    if (projects[0].sessions[0]) {
      projects[0].sessions[0].sessionId = 'native-1'
      projects[0].sessions[0].externalSessionId = 'native-1'
    }
    const conv = conversations.get('conv-1')
    if (conv?.bindings[0]) {
      conv.bindings[0].nativeSessionId = 'native-1'
      emit('data-updated', { kind: 'conversation_changed', conversationId: 'conv-1' })
    }
    emit('session', { runId: 'run-1', sessionId: 'native-1', providerId: run.providerId })
  },
  'finish-first': () => {
    runs.get('run-1')!.done = true
    const conv = conversations.get('conv-1')
    if (conv) {
      conv.summary.activeRunId = undefined
      conv.summary.lastRunOutcome = 'completed'
      const t = conv.turns.find((turn) => turn.runId === 'run-1')
      if (t) {
        t.delivery = { status: 'accepted', nativeSessionId: 'native-1', outcome: 'completed', nativeItems: [] }
        if (t.history) t.history.done = true
      }
      conv.summary.revision += 1
      emit('data-updated', { kind: 'conversation_changed', conversationId: 'conv-1' })
    }
    emit('done', { runId: 'run-1', sessionId: 'native-1', providerId: runs.get('run-1')!.providerId })
    drainQueued('native-1')
  },
  'finish-second': () => {
    runs.get('run-2')!.done = true
    runs.get('run-2')!.externalSessionId = 'native-2'
    if (projects[0].sessions[1]) {
      projects[0].sessions[1].sessionId = 'native-2'
      projects[0].sessions[1].externalSessionId = 'native-2'
    }
    const conv = conversations.get('conv-2')
    if (conv) {
      if (conv.bindings[0]) conv.bindings[0].nativeSessionId = 'native-2'
      conv.summary.activeRunId = undefined
      conv.summary.lastRunOutcome = 'completed'
      const t = conv.turns.find((turn) => turn.runId === 'run-2')
      if (t) {
        t.delivery = { status: 'accepted', nativeSessionId: 'native-2', outcome: 'completed', nativeItems: [] }
        if (t.history) t.history.done = true
      }
      conv.summary.revision += 1
      emit('data-updated', { kind: 'conversation_changed', conversationId: 'conv-2' })
    }
    // Native id first arrives at terminal, while another conversation is selected.
    emit('done', { runId: 'run-2', sessionId: 'native-2', providerId: 'claude' })
  },
  'legacy': () => {
    runs.set('legacy-run', { runId: 'legacy-run', providerId: 'claude', cwd: '/fixture',
      externalSessionId: 'legacy-session', userText: 'Legacy conversation', done: true, items: [{
        id: 'legacy-controls', runId: 'legacy-run', ts: '', kind: 'harness', stage: 'runtime:controls',
        input: { model: { id: 'model-1' }, effort: 'high', permissionMode: 'default' }
      }] })
    projects[0].sessions.push({ sessionId: 'legacy-alias', externalSessionId: 'legacy-session',
      providerId: 'claude', mtime: 1, preview: 'Legacy conversation', count: 1 })
    // A legacy session whose id is its own external id, so picking, sending and archiving agree.
    projects[0].sessions.push({ sessionId: 'legacy-archive', externalSessionId: 'legacy-archive',
      providerId: 'claude', mtime: 1, preview: 'Legacy archive', count: 0 })
    emit('done', { runId: 'legacy-run', sessionId: 'legacy-session', providerId: 'claude' })
  },
  'fail-detection': () => {
    detectionFailure = true
    root.unmount(); root = createRoot(document.getElementById('root')!); root.render(<App />)
  },
  'hold-detection': () => { holdControls = true },
  'release-detection': () => { holdControls = false; releaseControls?.(); releaseControls = null },
  'recover-detection': () => { detectionFailure = false },
  'hold-archive': () => { holdArchive = true },
  'release-archive': () => { holdArchive = false; releaseArchive?.(); releaseArchive = null },
  'remount': () => { root.unmount(); root = createRoot(document.getElementById('root')!); root.render(<App />) }
})) {
  const button = document.createElement('button')
  button.id = id
  button.textContent = id
  button.onclick = action
  controls.append(button)
}
controls.append(status)
document.body.append(controls)
update()
let root = createRoot(document.getElementById('root')!)
root.render(<App />)
