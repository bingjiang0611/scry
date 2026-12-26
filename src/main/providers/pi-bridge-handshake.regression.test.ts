import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { PI_BRIDGE_STATUS_KEY, PiBridgeChannel, parseBridgeFrame, type PiBridgeCapabilities } from './pi-bridge'
import { PiSessionObserver } from './pi-session-observer'
import { PiTaskState, parseAsyncSnapshot } from './pi-task-state'

const BRIDGE_RESOURCE = fileURLToPath(new URL('../../../resources/pi-bridge/pi-bridge.mjs', import.meta.url))
const CAPABILITIES = {
  version: 1,
  capabilities: {
    methods: ['ping', 'snapshot', 'inspect', 'stop'],
    snapshot: { version: 1 },
    resultDelivery: { version: 1 },
    inspect: { version: 1 }
  }
}
const FULL: PiBridgeCapabilities = {
  snapshot: true, inspect: true, resultDelivery: true, stop: true, status: false, liveness: true
}
const SNAPSHOT = {
  sessionId: 'sess-fixture-0001',
  revision: 7,
  complete: true,
  tasks: [
    { runId: 'wf', attemptId: 'attempt-wf', kind: 'workflow', state: 'running', label: 'scout', canInspect: true, canStop: false },
    { runId: 'sub', attemptId: 'attempt-sub', kind: 'subagent', state: 'running', label: 'sub', canInspect: true, canStop: true },
    { runId: 'wf', attemptId: 'attempt-step', kind: 'step', state: 'running', label: 'scout', canInspect: true, canStop: false, parentId: 'wf', childId: 'wf-scout' },
    { runId: 'wf', attemptId: 'attempt-step-2', kind: 'step', state: 'queued', label: 'builder', canInspect: true, canStop: false, parentId: 'wf', childId: 'wf-builder' }
  ],
  deliveries: []
}

async function loadBridgeFactory(): Promise<(pi: unknown) => void> {
  const source = readFileSync(BRIDGE_RESOURCE)
  const module = await import(`data:text/javascript;base64,${source.toString('base64')}`)
  return module.default as (pi: unknown) => void
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

function useBridgePollingClock(): void {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
}

describe('Pi bridge handshake regression', () => {
  it('binds file-backed snapshots and events to the Pi UUID without accepting other sessions', async () => {
    const factory = await loadBridgeFactory()
    const dir = mkdtempSync(join(tmpdir(), 'bridge-identity-'))
    const sessionId = SNAPSHOT.sessionId
    const sessionFile = '/' + 'x'.repeat(260) + '/session.jsonl'
    const other = sessionFile + '.other'
    const delivery = { deliveryId: 'result', owner: 'native', phase: 'accepted', members: [{ runId: 'sub', attemptId: 'a' }] }
    const handlers = new Map<string, (value: unknown) => void>()
    const hooks: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {}
    const frames: Array<{ type: string, requestId?: string }> = []
    const emit = (name: string, value: unknown) => handlers.get(name)?.(value)
    const request = (id: string) => {
      const requestId = id.repeat(32)
      writeFileSync(join(dir, 'req-' + requestId + '.json'), JSON.stringify({ v: 1, op: 'readTasks', requestId, params: id === 'b' ? { id: 'other' } : {} }))
      return requestId
    }
    const allowed = request('a')
    const denied = request('b')
    handlers.set('subagents:rpc:v1:request', (request: unknown) => {
      const row = request as { requestId: string, method: string, params: { id?: string } }
      const data = row.method === 'ping' ? CAPABILITIES : {
        ...SNAPSHOT, sessionId: row.params.id === 'other' ? other : sessionFile,
        deliveries: [{ ...delivery, sessionId: sessionFile }]
      }
      emit('subagents:rpc:v1:reply:' + row.requestId, { version: 1, success: true, requestId: row.requestId, data })
    })
    try {
      vi.stubEnv('SCRY_PI_BRIDGE_DIR', dir)
      factory({
        on: (name: string, handler: typeof hooks[string]) => { hooks[name] = handler },
        events: { emit, on: (name: string, handler: (value: unknown) => void) => {
          handlers.set(name, handler)
          return () => handlers.delete(name)
        } }
      })
      await hooks.session_start({}, {
        sessionManager: { getSessionId: () => sessionId, getSessionFile: () => sessionFile },
        ui: { setStatus: (_key: string, value: string) => frames.push(JSON.parse(value)) }
      })
      for (const identity of [sessionFile, sessionId, other]) {
        emit('subagents:rpc:v1:delivery', { ...delivery, sessionId: identity, deliveryId: identity === other ? 'foreign' : 'result' })
        emit('subagent:async-complete', { runId: 'sub', sessionId: identity })
      }
      await vi.waitFor(() => expect(frames.filter(f => f.type === 'reply')).toHaveLength(2))
      expect(frames.find(f => f.requestId === allowed)).toMatchObject({
        ok: true, data: { sessionId, complete: true, deliveries: [{ sessionId, deliveryId: 'result' }] }
      })
      expect(frames.find(f => f.requestId === denied)).toMatchObject({ ok: false, error: { code: 'session_mismatch' } })
      expect(frames.filter(f => f.type === 'delivery')).toHaveLength(2)
      expect(frames.filter(f => f.type === 'task')).toHaveLength(2)
      expect(JSON.stringify(frames)).not.toContain(sessionFile)
    } finally {
      await hooks.session_shutdown?.({}, {})
      vi.unstubAllEnvs()
      rmSync(dir, { force: true, recursive: true })
    }
  })

  it('answers pending file requests with closed when the Pi session shuts down', async () => {
    const factory = await loadBridgeFactory()
    const dir = mkdtempSync(join(tmpdir(), 'bridge-close-'))
    const hooks: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {}
    const handlers = new Map<string, (value: unknown) => void>()
    const frames: Array<{ type: string; requestId?: string }> = []
    const requestId = 'a'.repeat(32)
    let snapshotRequested = false
    try {
      vi.stubEnv('SCRY_PI_BRIDGE_DIR', dir)
      writeFileSync(join(dir, `req-${requestId}.json`), JSON.stringify({ v: 1, op: 'readTasks', requestId }))
      factory({
        on: (name: string, handler: typeof hooks[string]) => { hooks[name] = handler },
        events: {
          on: (name: string, handler: (value: unknown) => void) => {
            handlers.set(name, handler)
            return () => handlers.delete(name)
          },
          emit: (_name: string, request: { requestId: string; method: string }) => {
            if (request.method === 'snapshot') snapshotRequested = true
            if (request.method === 'ping') handlers.get('subagents:rpc:v1:reply:' + request.requestId)?.({
              requestId: request.requestId, success: true, data: CAPABILITIES
            })
          }
        }
      })
      await hooks.session_start({}, {
        sessionManager: { getSessionId: () => SNAPSHOT.sessionId, getSessionFile: () => undefined },
        ui: { setStatus: (_key: string, value: string) => frames.push(JSON.parse(value)) }
      })
      await vi.waitFor(() => expect(snapshotRequested).toBe(true))
      await hooks.session_shutdown({}, {})
      await settle()
      expect(frames.find(frame => frame.requestId === requestId)).toMatchObject({
        type: 'reply', ok: false, error: { code: 'closed', message: 'bridge closed' }
      })
    } finally {
      await hooks.session_shutdown?.({}, {})
      vi.unstubAllEnvs()
      rmSync(dir, { force: true, recursive: true })
    }
  })

  it('scopes single-task snapshot replies and forwards display titles and tool links', async () => {
    const factory = await loadBridgeFactory()
    const dir = mkdtempSync(join(tmpdir(), 'bridge-scope-'))
    const sessionId = SNAPSHOT.sessionId
    const handlers = new Map<string, (value: unknown) => void>()
    const hooks: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {}
    const frames: Array<Record<string, unknown>> = []
    const emit = (name: string, value: unknown) => handlers.get(name)?.(value)
    const snapshot = {
      sessionId, revision: 4, complete: true,
      tasks: [
        {
          runId: 'task-a', attemptId: 'att-a', kind: 'subagent', state: 'running', label: 'raw prompt',
          displayTitle: 'Review auth', agentName: 'scout', toolCallId: 'call-1',
          prompt: 'SECRET prompt', model: 'requested/model-x', attemptedModels: ['requested/model-x'],
          modelAttempts: [
            { model: 'fixture/model-a', success: false, exitCode: 1, error: 'overloaded', usage: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } },
            { success: false, exitCode: 1 },
            { model: 'default', success: true, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 } },
            { model: '', success: true },
            { model: 'fixture/model-b', success: 'yes' }
          ]
        },
        { runId: 'task-b', attemptId: 'att-b', kind: 'subagent', state: 'running', label: 'other' }
      ],
      deliveries: []
    }
    handlers.set('subagents:rpc:v1:request', (request: unknown) => {
      const row = request as { requestId: string, method: string }
      emit('subagents:rpc:v1:reply:' + row.requestId, {
        version: 1, success: true, requestId: row.requestId,
        data: row.method === 'ping' ? CAPABILITIES : snapshot
      })
    })
    try {
      vi.stubEnv('SCRY_PI_BRIDGE_DIR', dir)
      const scopedId = 'a'.repeat(32)
      const fullId = 'b'.repeat(32)
      writeFileSync(join(dir, `req-${scopedId}.json`), JSON.stringify({ v: 1, op: 'readTasks', requestId: scopedId, params: { id: 'task-a' } }))
      writeFileSync(join(dir, `req-${fullId}.json`), JSON.stringify({ v: 1, op: 'readTasks', requestId: fullId, params: {} }))
      factory({
        on: (name: string, handler: typeof hooks[string]) => { hooks[name] = handler },
        events: {
          emit,
          on: (name: string, handler: (value: unknown) => void) => { handlers.set(name, handler); return () => handlers.delete(name) }
        }
      })
      await hooks.session_start({}, {
        sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
        ui: { setStatus: (_key: string, value: string) => frames.push(JSON.parse(value)) }
      })
      await vi.waitFor(() => expect(frames.filter((frame) => frame.type === 'reply' && (frame.requestId === scopedId || frame.requestId === fullId))).toHaveLength(2))
      const scoped = frames.find((frame) => frame.requestId === scopedId) as { data: Record<string, unknown> }
      expect(scoped.data).toMatchObject({
        scope: { kind: 'task', id: 'task-a' },
        complete: true,
        deliveries: [],
        tasks: [{
          runId: 'task-a', displayTitle: 'Review auth', agentName: 'scout', toolCallId: 'call-1',
          modelAttempts: [
            { model: 'fixture/model-a', success: false, exitCode: 1, error: 'nonzero_exit' },
            { success: false, exitCode: 1 },
            { success: true },
            { success: true }
          ]
        }]
      })
      expect(JSON.stringify(frames)).not.toContain('SECRET prompt')
      expect(JSON.stringify(frames)).not.toContain('requested/model-x')
      expect(JSON.stringify(frames)).not.toContain('"model":"default"')
      expect(typeof scoped.data.instanceId).toBe('string')
      const full = frames.find((frame) => frame.requestId === fullId) as { data: Record<string, unknown> }
      expect(full.data).toMatchObject({ scope: { kind: 'session' }, complete: true })
      expect((full.data.tasks as unknown[])).toHaveLength(2)
      emit('subagent:async-complete', {
        runId: 'task-a', attemptId: 'att-a', state: 'complete', toolCallId: 'call-1',
        displayTitle: 'Review auth', agentName: 'scout', childId: 'child-a', parentWorkflowRunId: 'wf',
        modelAttempts: [{ model: 'fixture/model-a', success: true, usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } }]
      })
      await vi.waitFor(() => expect(frames.filter((frame) => frame.type === 'task')).toHaveLength(1))
      expect(frames.find((frame) => frame.type === 'task')).toMatchObject({ task: {
        runId: 'task-a', attemptId: 'att-a', state: 'complete', toolCallId: 'call-1',
        displayTitle: 'Review auth', agentName: 'scout', childId: 'child-a', parentId: 'wf',
        modelAttempts: [{ model: 'fixture/model-a', success: true }]
      } })
    } finally {
      await hooks.session_shutdown?.({}, {})
      vi.unstubAllEnvs()
      rmSync(dir, { force: true, recursive: true })
    }
  })

  it('answers requests through polling fallback when directory watching is unavailable', async () => {
    const factory = await loadBridgeFactory()
    const root = mkdtempSync(join(tmpdir(), 'bridge-poll-'))
    const dir = join(root, 'requests')
    const sessionId = SNAPSHOT.sessionId
    const handlers = new Map<string, (value: unknown) => void>()
    const hooks: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {}
    const frames: Array<Record<string, unknown>> = []
    const emit = (name: string, value: unknown) => handlers.get(name)?.(value)
    handlers.set('subagents:rpc:v1:request', (request: unknown) => {
      const row = request as { requestId: string; method: string }
      emit('subagents:rpc:v1:reply:' + row.requestId, {
        version: 1, success: true, requestId: row.requestId,
        data: row.method === 'ping' ? CAPABILITIES : { sessionId, revision: 1, complete: true, tasks: [], deliveries: [] }
      })
    })
    try {
      useBridgePollingClock()
      vi.stubEnv('SCRY_PI_BRIDGE_DIR', dir)
      factory({
        on: (name: string, handler: typeof hooks[string]) => { hooks[name] = handler },
        events: {
          emit,
          on: (name: string, handler: (value: unknown) => void) => { handlers.set(name, handler); return () => handlers.delete(name) }
        }
      })
      await hooks.session_start({}, {
        sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
        ui: { setStatus: (_key: string, value: string) => frames.push(JSON.parse(value)) }
      })
      mkdirSync(dir, { mode: 0o700 })
      const ids = ['1'.repeat(32), '2'.repeat(32)]
      for (const requestId of ids) {
        writeFileSync(join(dir, `req-${requestId}.json`), JSON.stringify({ v: 1, op: 'readTasks', requestId }))
      }
      await settle()
      expect(frames.filter((frame) => frame.type === 'reply')).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1_999)
      expect(frames.filter((frame) => frame.type === 'reply')).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      await vi.waitFor(() => expect(frames.filter((frame) => frame.type === 'reply')).toHaveLength(2))
      const replies = frames.filter((frame) => frame.type === 'reply')
      expect(replies).toHaveLength(2)
      for (const requestId of ids) expect(replies.filter((frame) => frame.requestId === requestId)).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(2_000)
      await settle()
      expect(frames.filter((frame) => frame.type === 'reply')).toHaveLength(2)
    } finally {
      try {
        await hooks.session_shutdown?.({}, {})
      } finally {
        vi.useRealTimers()
        vi.unstubAllEnvs()
        rmSync(root, { force: true, recursive: true })
      }
    }
  })

  it('serves a new request through the real watcher on a valid private directory without polling', async () => {
    const factory = await loadBridgeFactory()
    const dir = mkdtempSync(join(tmpdir(), 'bridge-watch-'))
    const sessionId = SNAPSHOT.sessionId
    const handlers = new Map<string, (value: unknown) => void>()
    const hooks: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {}
    const frames: Array<Record<string, unknown>> = []
    let markWarmup!: () => void
    const warmupHandled = new Promise<void>((resolve) => { markWarmup = resolve })
    const emit = (name: string, value: unknown) => handlers.get(name)?.(value)
    handlers.set('subagents:rpc:v1:request', (request: unknown) => {
      const row = request as { requestId: string; method: string }
      if (row.method === 'snapshot') markWarmup()
      emit('subagents:rpc:v1:reply:' + row.requestId, {
        version: 1, success: true, requestId: row.requestId,
        data: row.method === 'ping' ? CAPABILITIES : { sessionId, revision: 3, complete: true, tasks: [], deliveries: [] }
      })
    })
    const warmupId = 'f'.repeat(32)
    writeFileSync(join(dir, `req-${warmupId}.json`), JSON.stringify({ v: 1, op: 'readTasks', requestId: warmupId }))
    try {
      useBridgePollingClock()
      vi.stubEnv('SCRY_PI_BRIDGE_DIR', dir)
      factory({
        on: (name: string, handler: typeof hooks[string]) => { hooks[name] = handler },
        events: {
          emit,
          on: (name: string, handler: (value: unknown) => void) => { handlers.set(name, handler); return () => handlers.delete(name) }
        }
      })
      await hooks.session_start({}, {
        sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
        ui: { setStatus: (_key: string, value: string) => frames.push(JSON.parse(value)) }
      })
      await warmupHandled
      await settle()
      const watchedId = 'e'.repeat(32)
      writeFileSync(join(dir, `req-${watchedId}.json`), JSON.stringify({ v: 1, op: 'readTasks', requestId: watchedId }))
      await vi.waitFor(() => expect(frames.some((frame) => frame.type === 'reply' && frame.requestId === watchedId)).toBe(true), { interval: 1 })
      expect(frames.find((frame) => frame.type === 'reply' && frame.requestId === watchedId)).toMatchObject({
        ok: true, data: { sessionId, scope: { kind: 'session' }, complete: true, tasks: [] }
      })
    } finally {
      try {
        await hooks.session_shutdown?.({}, {})
      } finally {
        vi.useRealTimers()
        vi.unstubAllEnvs()
        rmSync(dir, { force: true, recursive: true })
      }
    }
  })

  it('keeps scoped snapshot rows matched by childId and nested children without leaking siblings', async () => {
    const factory = await loadBridgeFactory()
    const dir = mkdtempSync(join(tmpdir(), 'bridge-scope-child-'))
    const sessionId = SNAPSHOT.sessionId
    const handlers = new Map<string, (value: unknown) => void>()
    const hooks: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {}
    const frames: Array<Record<string, unknown>> = []
    const emit = (name: string, value: unknown) => handlers.get(name)?.(value)
    const snapshot = {
      sessionId, revision: 9, complete: true,
      tasks: [
        { runId: 'container', attemptId: 'att-container', kind: 'subagent', state: 'running', label: 'container', childId: 'target' },
        { runId: 'grand', attemptId: 'att-grand', kind: 'workflow', state: 'running', label: 'grand', children: [
          { runId: 'middle', attemptId: 'att-middle', kind: 'step', state: 'running', label: 'middle', parentId: 'grand' },
          { runId: 'sibling', attemptId: 'att-sibling', kind: 'step', state: 'running', label: 'sibling', parentId: 'grand' }
        ] },
        { runId: 'other', attemptId: 'att-other', kind: 'subagent', state: 'running', label: 'other' }
      ],
      deliveries: []
    }
    handlers.set('subagents:rpc:v1:request', (request: unknown) => {
      const row = request as { requestId: string; method: string }
      emit('subagents:rpc:v1:reply:' + row.requestId, {
        version: 1, success: true, requestId: row.requestId,
        data: row.method === 'ping' ? CAPABILITIES : snapshot
      })
    })
    try {
      vi.stubEnv('SCRY_PI_BRIDGE_DIR', dir)
      const childRequest = 'd'.repeat(32)
      const nestedRequest = 'e'.repeat(32)
      writeFileSync(join(dir, `req-${childRequest}.json`), JSON.stringify({ v: 1, op: 'readTasks', requestId: childRequest, params: { id: 'target' } }))
      writeFileSync(join(dir, `req-${nestedRequest}.json`), JSON.stringify({ v: 1, op: 'readTasks', requestId: nestedRequest, params: { id: 'middle' } }))
      factory({
        on: (name: string, handler: typeof hooks[string]) => { hooks[name] = handler },
        events: {
          emit,
          on: (name: string, handler: (value: unknown) => void) => { handlers.set(name, handler); return () => handlers.delete(name) }
        }
      })
      await hooks.session_start({}, {
        sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
        ui: { setStatus: (_key: string, value: string) => frames.push(JSON.parse(value)) }
      })
      await vi.waitFor(() => expect(frames.filter((frame) => frame.type === 'reply' && (frame.requestId === childRequest || frame.requestId === nestedRequest))).toHaveLength(2))
      const child = frames.find((frame) => frame.requestId === childRequest) as { data: { complete: boolean; tasks: Array<Record<string, unknown>> } }
      expect(child.data.complete).toBe(true)
      expect(child.data.tasks).toEqual([expect.objectContaining({ runId: 'container', childId: 'target' })])
      const nested = frames.find((frame) => frame.requestId === nestedRequest) as { data: { complete: boolean; tasks: Array<Record<string, unknown>> } }
      expect(nested.data.complete).toBe(true)
      expect(nested.data.tasks).toEqual([expect.objectContaining({
        runId: 'grand',
        children: [expect.objectContaining({ runId: 'middle' })]
      })])
      expect(JSON.stringify(nested.data)).not.toContain('sibling')
    } finally {
      await hooks.session_shutdown?.({}, {})
      vi.unstubAllEnvs()
      rmSync(dir, { force: true, recursive: true })
    }
  })

  it('keeps empty protocol title fields and does not forward raw prompt labels', async () => {
    const factory = await loadBridgeFactory()
    const dir = mkdtempSync(join(tmpdir(), 'bridge-titles-'))
    const sessionId = SNAPSHOT.sessionId
    const handlers = new Map<string, (value: unknown) => void>()
    const hooks: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {}
    const frames: Array<Record<string, unknown>> = []
    const emit = (name: string, value: unknown) => handlers.get(name)?.(value)
    const snapshot = {
      sessionId, revision: 1, complete: true,
      tasks: [
        {
          runId: 'new-empty', attemptId: 'att-1', kind: 'subagent', state: 'running',
          label: 'raw prompt SECRET', displayTitle: '', agentName: '   '
        },
        { runId: 'legacy', attemptId: 'att-2', kind: 'subagent', state: 'running', label: 'legacy worker' }
      ],
      deliveries: []
    }
    handlers.set('subagents:rpc:v1:request', (request: unknown) => {
      const row = request as { requestId: string, method: string }
      emit('subagents:rpc:v1:reply:' + row.requestId, {
        version: 1, success: true, requestId: row.requestId,
        data: row.method === 'ping' ? CAPABILITIES : snapshot
      })
    })
    try {
      vi.stubEnv('SCRY_PI_BRIDGE_DIR', dir)
      const requestId = 'c'.repeat(32)
      writeFileSync(join(dir, `req-${requestId}.json`), JSON.stringify({ v: 1, op: 'readTasks', requestId }))
      factory({
        on: (name: string, handler: typeof hooks[string]) => { hooks[name] = handler },
        events: {
          emit,
          on: (name: string, handler: (value: unknown) => void) => { handlers.set(name, handler); return () => handlers.delete(name) }
        }
      })
      await hooks.session_start({}, {
        sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
        ui: { setStatus: (_key: string, value: string) => frames.push(JSON.parse(value)) }
      })
      await vi.waitFor(() => expect(frames.filter((frame) => frame.type === 'reply')).toHaveLength(1))
      const reply = frames.find((frame) => frame.type === 'reply') as { data: { tasks: Array<Record<string, unknown>> } }
      const empty = reply.data.tasks.find((task) => task.runId === 'new-empty')!
      expect(empty).toMatchObject({ displayTitle: '', agentName: '' })
      expect(empty).not.toHaveProperty('label')
      const legacy = reply.data.tasks.find((task) => task.runId === 'legacy')!
      expect(legacy).toMatchObject({ label: 'legacy worker' })
      expect(legacy).not.toHaveProperty('displayTitle')
      expect(legacy).not.toHaveProperty('agentName')

      emit('subagent:async-started', {
        runId: 'event-new', attemptId: 'att-3', state: 'running',
        label: 'raw event SECRET', agent: 'raw agent SECRET', displayTitle: '', agentName: ''
      })
      emit('subagent:async-complete', {
        runId: 'event-old', attemptId: 'att-4', state: 'complete', label: 'legacy event'
      })
      emit('subagent:async-started', { runId: 'event-step', attemptId: 'att-5', mode: 'step', state: 'running' })
      emit('subagent:async-started', { runId: 'event-workflow', attemptId: 'att-6', mode: 'workflow', state: 'running' })
      await vi.waitFor(() => expect(frames.filter((frame) => frame.type === 'task')).toHaveLength(4))
      const eventNew = frames.find((frame) => frame.type === 'task' && (frame.task as Record<string, unknown>).runId === 'event-new')!
      expect(eventNew.task).toMatchObject({ displayTitle: '', agentName: '' })
      expect(eventNew.task).not.toHaveProperty('label')
      expect(eventNew.task).not.toHaveProperty('kind')
      const eventOld = frames.find((frame) => frame.type === 'task' && (frame.task as Record<string, unknown>).runId === 'event-old')!
      expect(eventOld.task).toMatchObject({ label: 'legacy event' })
      expect(eventOld.task).not.toHaveProperty('displayTitle')
      expect(eventOld.task).not.toHaveProperty('kind')
      expect(frames.find((frame) => frame.type === 'task' && (frame.task as Record<string, unknown>).runId === 'event-step')?.task)
        .toMatchObject({ kind: 'step' })
      expect(frames.find((frame) => frame.type === 'task' && (frame.task as Record<string, unknown>).runId === 'event-workflow')?.task)
        .toMatchObject({ kind: 'workflow' })
      const json = JSON.stringify(frames)
      expect(json).not.toContain('raw prompt SECRET')
      expect(json).not.toContain('raw event SECRET')
      expect(json).not.toContain('raw agent SECRET')
    } finally {
      await hooks.session_shutdown?.({}, {})
      vi.unstubAllEnvs()
      rmSync(dir, { force: true, recursive: true })
    }
  })

  it('tracks liveness without attributing run-level events to confirmed attempts', async () => {
    const factory = await loadBridgeFactory()
    const root = mkdtempSync(join(tmpdir(), 'bridge-liveness-'))
    const dir = join(root, 'requests')
    const sessionId = SNAPSHOT.sessionId
    const handlers = new Map<string, (value: unknown) => void>()
    const hooks: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {}
    const frames: Array<Record<string, unknown>> = []
    const emit = (name: string, value: unknown) => handlers.get(name)?.(value)
    handlers.set('subagents:rpc:v1:request', (request: unknown) => {
      const row = request as { requestId: string }
      emit('subagents:rpc:v1:reply:' + row.requestId, {
        version: 1, success: true, requestId: row.requestId, data: CAPABILITIES
      })
    })
    let probeSeq = 0
    const probeIdle = async (): Promise<string> => {
      probeSeq += 1
      const requestId = probeSeq.toString(16).padStart(32, '0')
      writeFileSync(join(dir, `req-${requestId}.json`), JSON.stringify({ v: 1, op: 'probeIdle', requestId }))
      await vi.advanceTimersByTimeAsync(2_000)
      await vi.waitFor(() => expect(frames.some((frame) => frame.type === 'reply' && frame.requestId === requestId)).toBe(true))
      const reply = frames.find((frame) => frame.type === 'reply' && frame.requestId === requestId) as
        { ok: boolean, data: { status: string } }
      expect(reply.ok).toBe(true)
      return reply.data.status
    }
    try {
      useBridgePollingClock()
      vi.stubEnv('SCRY_PI_BRIDGE_DIR', dir)
      factory({
        on: (name: string, handler: typeof hooks[string]) => { hooks[name] = handler },
        events: {
          emit,
          on: (name: string, handler: (value: unknown) => void) => { handlers.set(name, handler); return () => handlers.delete(name) }
        }
      })
      await hooks.session_start({}, {
        sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
        ui: { setStatus: (_key: string, value: string) => frames.push(JSON.parse(value)) }
      })
      mkdirSync(dir, { mode: 0o700 })

      emit('subagent:async-started', { runId: 'run-delayed-attempt', state: 'running' })
      expect(await probeIdle()).toBe('active')
      emit('subagent:async-complete', { runId: 'run-delayed-attempt', attemptId: 'attempt-1', state: 'complete' })
      expect(await probeIdle()).toBe('idle')

      emit('subagent:async-started', { runId: 'run-early-attempt', attemptId: 'attempt-2', state: 'running' })
      expect(await probeIdle()).toBe('active')
      emit('subagent:async-complete', { runId: 'run-early-attempt', state: 'complete' })
      expect(await probeIdle()).toBe('active')
      emit('subagent:async-complete', { runId: 'run-early-attempt', attemptId: 'attempt-2', state: 'complete' })
      expect(await probeIdle()).toBe('idle')

      emit('subagent:async-complete', { runId: 'run-history', state: 'complete' })
      expect(await probeIdle()).toBe('idle')
      emit('subagent:async-started', { runId: 'run-history', attemptId: 'attempt-retry', state: 'running' })
      expect(await probeIdle()).toBe('active')
      emit('subagent:async-complete', { runId: 'run-history', attemptId: 'attempt-retry', state: 'complete' })
      expect(await probeIdle()).toBe('idle')

      emit('subagent:async-started', { runId: 'run-merge', state: 'running' })
      emit('subagent:async-started', { runId: 'run-merge', attemptId: 'attempt-merge', state: 'running' })
      expect(await probeIdle()).toBe('active')
      emit('subagent:async-complete', { runId: 'run-merge', attemptId: 'attempt-merge', state: 'complete' })
      expect(await probeIdle()).toBe('idle')

      emit('subagent:async-started', { runId: 'run-shared', attemptId: 'attempt-a', state: 'running' })
      emit('subagent:async-started', { runId: 'run-shared', attemptId: 'attempt-b', state: 'running' })
      expect(await probeIdle()).toBe('active')
      emit('subagent:async-complete', { runId: 'run-shared', state: 'complete' })
      expect(await probeIdle()).toBe('active')
      emit('subagent:async-complete', { runId: 'run-shared', attemptId: 'attempt-a', state: 'complete' })
      expect(await probeIdle()).toBe('active')
      emit('subagent:async-complete', { runId: 'run-shared', attemptId: 'attempt-b', state: 'complete' })
      expect(await probeIdle()).toBe('idle')

      emit('subagent:async-started', { runId: 'run-shared', attemptId: 'attempt-a', state: 'running' })
      expect(await probeIdle()).toBe('idle')
    } finally {
      try {
        await hooks.session_shutdown?.({}, {})
      } finally {
        vi.useRealTimers()
        vi.unstubAllEnvs()
        rmSync(root, { force: true, recursive: true })
      }
    }
  })

  it('sends a ready frame with parsed liveness and capabilities', async () => {
    const factory = await loadBridgeFactory()
    const handlers = new Map<string, (value: unknown) => void>()
    const hooks: Record<string, (event: unknown, ctx: unknown) => Promise<void> | void> = {}
    const frames: unknown[] = []
    const pi = {
      on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => { hooks[name] = handler },
      events: {
        on: (name: string, handler: (value: unknown) => void) => { handlers.set(name, handler); return () => handlers.delete(name) },
        emit: (name: string, value: unknown) => handlers.get(name)?.(value)
      }
    }
    handlers.set('subagents:rpc:v1:request', (request: unknown) => {
      const row = request as { requestId: string }
      handlers.get(`subagents:rpc:v1:reply:${row.requestId}`)?.({ success: true, version: 1, requestId: row.requestId, data: CAPABILITIES })
    })
    vi.stubEnv('SCRY_PI_BRIDGE_DIR', '')
    factory(pi)
    await hooks.session_start?.({}, {
      sessionManager: { getSessionId: () => 'sess-fixture-0001', getSessionFile: () => undefined },
      ui: { setStatus: (_key: string, value: string) => frames.push(JSON.parse(value)) }
    })
    const parsed = frames.map((frame) => parseBridgeFrame(JSON.stringify(frame), 'sess-fixture-0001'))
    expect(parsed.some((frame) => frame?.type === 'ready' && frame.capabilities?.snapshot === true)).toBe(true)
    expect(parsed.some((frame) => frame?.type === 'ready' && frame.capabilities?.liveness === true)).toBe(true)
    expect(parsed.some((frame) => frame?.type === 'ready' && frame.capabilities?.hostDelivery === false)).toBe(true)
    const ready = frames.filter((frame) => (frame as { type?: string }).type === 'ready')
    expect(ready.length).toBeGreaterThan(0)
    await hooks.session_shutdown?.({}, {})
    vi.unstubAllEnvs()
  })
})

function observerWithBridge(): {
  observer: PiSessionObserver
  onInstance: (capabilities?: PiBridgeCapabilities) => void
  requests: Array<{ op: string; params: Record<string, unknown> }>
} {
  const requests: Array<{ op: string; params: Record<string, unknown> }> = []
  let hooks: { onInstance: (id: string, capabilities: PiBridgeCapabilities) => void } | undefined
  const observer = new PiSessionObserver({ now: () => 10_000 })
  observer.attachBridge({
    handoff: (value: { onInstance: (id: string, capabilities: PiBridgeCapabilities) => void }) => { hooks = value },
    bindSession: () => undefined,
    accept: () => false,
    request: async (op: string, params: Record<string, unknown>) => {
      requests.push({ op, params })
      return op === 'readTasks' ? { ok: true as const, data: SNAPSHOT } : { ok: true as const, data: {} }
    },
    dispose: async () => undefined
  } as never)
  return {
    observer,
    onInstance: (capabilities = FULL) => hooks?.onInstance('instance', capabilities),
    requests
  }
}

describe('Pi observer binding and projection regression', () => {
  it('resyncs readTasks on bind after an early ready frame', async () => {
    const { observer, onInstance, requests } = observerWithBridge()
    onInstance()
    await settle()
    observer.bind({ sessionId: SNAPSHOT.sessionId })
    await settle()
    expect(requests.filter((row) => row.op === 'readTasks').length).toBeGreaterThan(0)
    expect(observer.backgroundWork().tasks).toHaveLength(4)
  })

  it('resyncs when the ready frame arrives after bind and after a reload', async () => {
    const { observer, onInstance, requests } = observerWithBridge()
    observer.bind({ sessionId: SNAPSHOT.sessionId })
    onInstance()
    await settle()
    onInstance()
    await settle()
    expect(requests.filter((row) => row.op === 'readTasks').length).toBeGreaterThanOrEqual(2)
  })

  it('keeps per-task capabilities and exact identities in the panel projection', async () => {
    const { observer, onInstance } = observerWithBridge()
    onInstance()
    observer.bind({ sessionId: SNAPSHOT.sessionId })
    await settle()
    const work = observer.backgroundWork()
    expect(work.tasks.map((task) => [task.kind, task.canInspect, task.canStop])).toEqual([
      ['subagent', true, true],
      ['workflow', true, false],
      ['step', true, false],
      ['step', true, false]
    ])
    expect(work.tasks[2]).toMatchObject({ taskId: 'wf', attemptId: 'attempt-step', parentId: 'wf', childId: 'wf-scout' })
    expect(work.taskStop).toBe('available')
  })

  it('clears a text widget even inside the update throttle window', () => {
    const observer = new PiSessionObserver({ now: () => 100 })
    observer.bind({ sessionId: 's-1' })
    observer.observe({ type: 'extension_ui_request', method: 'setWidget', widgetKey: 'todo', widgetLines: ['first'] })
    observer.observe({ type: 'extension_ui_request', method: 'setWidget', widgetKey: 'todo' })
    expect(observer.textWidgets).toEqual([])
  })

  it('keeps reserved widget and status keys private', () => {
    const observer = new PiSessionObserver({ now: () => 100 })
    observer.bind({ sessionId: 's-1' })
    expect(observer.observe({ type: 'extension_ui_request', method: 'setWidget', widgetKey: 'subagent-inspect', widgetLines: ['x'] })).toBe('private')
    expect(observer.observe({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'scry.pi.bridge.v1', statusText: 'x' })).toBe('private')
    expect(observer.textWidgets).toEqual([])
    expect(observer.statuses.size).toBe(0)
  })

  it('projects generic status and widget text and removes a cleared widget immediately', () => {
    const observer = new PiSessionObserver({ now: () => 100 })
    observer.bind({ sessionId: 's-1' })
    observer.observe({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'build', statusText: 'building' })
    observer.observe({ type: 'extension_ui_request', method: 'setWidget', widgetKey: 'todo', widgetLines: ['first'] })
    expect(observer.backgroundWork().ui).toMatchObject({
      statuses: [{ key: 'build', text: 'building' }],
      widgets: [{ key: 'todo', lines: ['first'] }]
    })
    observer.observe({ type: 'extension_ui_request', method: 'setWidget', widgetKey: 'todo' })
    expect(observer.backgroundWork().ui?.widgets).toEqual([])
  })
})

describe('Pi retained background control regression', () => {
  it('advertises controls after settle only when the kept process retains authority', async () => {
    const { observer, onInstance } = observerWithBridge()
    onInstance()
    observer.bind({ sessionId: SNAPSHOT.sessionId })
    await settle()
    observer.observe({ type: 'agent_settled' })
    expect(observer.backgroundWork().taskStop).toBe('unavailable')
    observer.retainBackgroundControl()
    const work = observer.backgroundWork()
    expect(work.taskStop).toBe('available')
    expect(work.tasks.find((task) => task.attemptId === 'attempt-sub')?.canStop).toBe(true)
    expect(observer.sessionWork().tasks.find((task) => task.attemptId === 'attempt-sub')?.canStop).toBe(true)
  })
})

describe('Pi task control identity regression', () => {
  it('selects the exact attempt when a workflow and its steps share a runId', async () => {
    const { observer, onInstance } = observerWithBridge()
    onInstance()
    observer.bind({ sessionId: SNAPSHOT.sessionId })
    await settle()
    const stopped = await observer.stop('sub', { attemptId: 'attempt-sub' })
    expect(stopped.status).toBe('requested')
    const workflow = await observer.stop('wf', { attemptId: 'attempt-wf' })
    expect(workflow.status).toBe('unavailable')
  })
})

describe('Pi bridge task evidence and frame budget regression', () => {
  const startBridge = async (
    snapshot: Record<string, unknown>,
    onFrame: (raw: string, parsed: Record<string, unknown>) => void,
    seededRequestIds: string[] = []
  ) => {
    const factory = await loadBridgeFactory()
    const dir = mkdtempSync(join(tmpdir(), 'bridge-task-evidence-'))
    const sessionId = SNAPSHOT.sessionId
    const handlers = new Map<string, (value: unknown) => void>()
    const hooks: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {}
    const emit = (name: string, value: unknown) => handlers.get(name)?.(value)
    handlers.set('subagents:rpc:v1:request', (request: unknown) => {
      const row = request as { requestId: string; method: string }
      emit('subagents:rpc:v1:reply:' + row.requestId, {
        version: 1, success: true, requestId: row.requestId,
        data: row.method === 'ping' ? CAPABILITIES : snapshot
      })
    })
    vi.stubEnv('SCRY_PI_BRIDGE_DIR', dir)
    for (const requestId of seededRequestIds) {
      writeFileSync(join(dir, `req-${requestId}.json`), JSON.stringify({ v: 1, op: 'readTasks', requestId, params: {} }))
    }
    factory({
      on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => { hooks[name] = handler },
      events: {
        emit,
        on: (name: string, handler: (value: unknown) => void) => { handlers.set(name, handler); return () => handlers.delete(name) }
      }
    })
    await hooks.session_start!({}, {
      sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
      ui: {
        setStatus: (key: string, value: string) => {
          if (key === 'scry.pi.bridge.v1') onFrame(value, JSON.parse(value) as Record<string, unknown>)
        }
      }
    })
    return {
      dir, sessionId, hooks, emit,
      dispose: async () => {
        await hooks.session_shutdown?.({}, {})
        vi.unstubAllEnvs()
        rmSync(dir, { force: true, recursive: true })
      }
    }
  }

  it('retains success-only attempts and safe error classes from bridge snapshots and events into host projection', async () => {
    const snapshot = {
      sessionId: SNAPSHOT.sessionId, revision: 1, complete: true, deliveries: [],
      tasks: [{
        runId: 'attempts', attemptId: 'a1', kind: 'subagent', state: 'running', label: 'worker',
        displayTitle: 'worker', agentName: 'worker',
        modelAttempts: [
          { success: true },
          { success: false },
          { model: 'default', success: true, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 } },
          { model: 'fixture/model-a', success: false, exitCode: 1, error: 'SECRET /Users/alice/key sk-ant-xyz' },
          { model: 'fixture/model-b', success: true, usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } }
        ]
      }]
    }
    const frames: Array<{ raw: string; parsed: Record<string, unknown> }> = []
    const requestId = 'c'.repeat(32)
    const bridge = await startBridge(snapshot, (raw, parsed) => frames.push({ raw, parsed }), [requestId])
    try {
      await vi.waitFor(() => expect(frames.some((entry) =>
        entry.parsed.type === 'reply' && entry.parsed.requestId === requestId)).toBe(true))
      const reply = frames.find((entry) => entry.parsed.requestId === requestId)!
      const data = reply.parsed.data as { tasks: Array<Record<string, unknown>> }
      expect(data.tasks[0].modelAttempts).toEqual([
        { success: true },
        { success: false },
        { success: true },
        { model: 'fixture/model-a', success: false, exitCode: 1, error: 'nonzero_exit' },
        { model: 'fixture/model-b', success: true, usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } }
      ])
      expect(reply.raw).not.toContain('SECRET')
      expect(reply.raw).not.toContain('/Users/alice')
      expect(reply.raw).not.toContain('sk-ant')
      expect(parseBridgeFrame(reply.raw, bridge.sessionId)).toBeDefined()

      const parsed = parseAsyncSnapshot({
        kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 1,
        runs: data.tasks.map((row) => ({
          id: row.runId, attemptId: row.attemptId, kind: row.kind, state: row.state,
          displayTitle: row.displayTitle, agentName: row.agentName, label: row.label,
          modelAttempts: row.modelAttempts
        }))
      })!
      const state = new PiTaskState()
      state.applySnapshot(parsed, 1, {
        source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' }
      })
      const projected = state.task('attempts', 'a1')!
      expect(projected.modelAttempts).toEqual([
        { success: true, usageCoverage: 'unavailable' },
        { success: false, usageCoverage: 'unavailable' },
        { success: true, usageCoverage: 'unavailable' },
        { model: 'fixture/model-a', success: false, exitCode: 1, error: 'nonzero_exit', usageCoverage: 'unavailable' },
        { model: 'fixture/model-b', success: true, usageCoverage: 'complete',
          usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } }
      ])
      expect(projected.usageCoverage).toBe('partial')
      expect(projected.modelAttempts?.[0]).not.toHaveProperty('usage')
      expect(projected.modelAttempts?.[1]).not.toHaveProperty('usage')

      bridge.emit('subagent:async-complete', {
        runId: 'attempts', attemptId: 'a2', state: 'completed', displayTitle: 'worker', agentName: 'worker',
        modelAttempts: [
          { success: true },
          { success: false },
          { model: 'fixture/x', success: false, error: 'SECRET raw diagnostics' },
          { model: 'fixture/model-c', success: true, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } }
        ]
      })
      await vi.waitFor(() => expect(frames.filter((entry) => entry.parsed.type === 'task')).toHaveLength(1))
      const taskFrame = frames.find((entry) => entry.parsed.type === 'task')!
      const task = taskFrame.parsed.task as Record<string, unknown>
      expect(task.modelAttempts).toEqual([
        { success: true },
        { success: false },
        { model: 'fixture/x', success: false, error: 'reported' },
        { model: 'fixture/model-c', success: true, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } }
      ])
      expect(taskFrame.raw).not.toContain('SECRET')
      expect(parseBridgeFrame(taskFrame.raw, bridge.sessionId)).toBeDefined()
      const eventState = new PiTaskState()
      eventState.applyTaskEvent({
        type: 'complete', runId: 'attempts', attemptId: 'a2', state: 'complete', label: 'worker', labelRank: 3,
        at: 2, modelAttempts: task.modelAttempts
      })
      const projectedEvent = eventState.task('attempts', 'a2')!
      expect(projectedEvent.modelAttempts).toEqual([
        { success: true, usageCoverage: 'unavailable' },
        { success: false, usageCoverage: 'unavailable' },
        { model: 'fixture/x', success: false, error: 'reported', usageCoverage: 'unavailable' },
        { model: 'fixture/model-c', success: true, usageCoverage: 'complete',
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } }
      ])
      expect(projectedEvent.usageCoverage).toBe('partial')
    } finally {
      await bridge.dispose()
    }
  })

  it('bounds serialized snapshot frames on multibyte content while preserving truncation evidence', async () => {
    const fullUsage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }
    const exact = {
      runId: 'exact', attemptId: 'e1', kind: 'subagent', state: 'running', label: 'exact',
      displayTitle: 'exact', agentName: 'exact',
      modelAttempts: Array.from({ length: 32 }, (_, index) => ({
        model: `fixture/m${index}`, success: true, usage: fullUsage
      }))
    }
    const longModel = '模型'.repeat(100)
    const many = {
      runId: 'many', attemptId: 'm1', kind: 'subagent', state: 'running', label: 'many',
      displayTitle: 'many', agentName: 'many',
      modelAttempts: Array.from({ length: 33 }, () => ({
        model: longModel, success: true, error: 'SECRET raw diagnostic', usage: fullUsage
      }))
    }
    const snapshot = {
      sessionId: SNAPSHOT.sessionId, revision: 1, complete: true, deliveries: [],
      tasks: [exact, many]
    }
    const frames: Array<{ raw: string; parsed: Record<string, unknown> }> = []
    const first = 'a'.repeat(32)
    const bridge = await startBridge(snapshot, (raw, parsed) => frames.push({ raw, parsed }), [first])
    try {
      await vi.waitFor(() => expect(frames.some((entry) => entry.parsed.requestId === first)).toBe(true))
      const reply = frames.find((entry) => entry.parsed.requestId === first)!
      expect(Buffer.byteLength(reply.raw)).toBeLessThanOrEqual(16 * 1024)
      expect(parseBridgeFrame(reply.raw, bridge.sessionId)).toBeDefined()
      expect(reply.raw).not.toContain('SECRET')
      const data = reply.parsed.data as { complete: boolean; tasks: Array<Record<string, unknown>> }
      expect(data.complete).toBe(true)
      const exactTask = data.tasks.find((task) => task.runId === 'exact')!
      const manyTask = data.tasks.find((task) => task.runId === 'many')!
      expect(exactTask.modelAttempts).toHaveLength(32)
      expect(exactTask.modelAttempts).not.toContainEqual(expect.objectContaining({ truncated: true }))
      const manyAttempts = manyTask.modelAttempts as Array<Record<string, unknown>>
      expect(manyAttempts).toContainEqual({ truncated: true })
      expect(manyAttempts.length).toBeLessThan(33)
      for (const attempt of manyAttempts) {
        if (attempt.truncated === true) continue
        expect(attempt.model).toBe(longModel)
        expect(attempt.error).toBe('reported')
        expect(attempt).not.toHaveProperty('raw')
      }

      const parsed = parseAsyncSnapshot({
        kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 1,
        runs: data.tasks.map((row) => ({
          id: row.runId, attemptId: row.attemptId, kind: row.kind, state: row.state,
          displayTitle: row.displayTitle, agentName: row.agentName, label: row.label,
          modelAttempts: row.modelAttempts
        }))
      })!
      const state = new PiTaskState()
      state.applySnapshot(parsed, 1, {
        source: 'bridge', complete: data.complete, bridgeRevision: 1, scope: { kind: 'session' }
      })
      expect(state.task('exact', 'e1')).toMatchObject({ usageCoverage: 'complete' })
      expect(state.task('exact', 'e1')?.modelAttempts).toHaveLength(32)
      expect(state.task('many', 'm1')).toMatchObject({ usageCoverage: 'partial' })
      expect(state.task('many', 'm1')?.modelAttempts?.every((attempt) => attempt.usageCoverage === 'complete')).toBe(true)
    } finally {
      await bridge.dispose()
    }
  })

  it('bounds oversized multibyte task snapshots below the host frame limit without splitting text', async () => {
    const label = '任务'.repeat(40)
    const tasks = Array.from({ length: 32 }, (_, index) => ({
      runId: `task-${index}`, attemptId: `att-${index}`, kind: 'subagent', state: 'running',
      label, displayTitle: label, agentName: label, canInspect: true, canStop: true
    }))
    const snapshot = {
      sessionId: SNAPSHOT.sessionId, revision: 2, complete: true, deliveries: [], tasks
    }
    const frames: Array<{ raw: string; parsed: Record<string, unknown> }> = []
    const requestId = 'b'.repeat(32)
    const bridge = await startBridge(snapshot, (raw, parsed) => frames.push({ raw, parsed }), [requestId])
    try {
      await vi.waitFor(() => expect(frames.some((entry) => entry.parsed.requestId === requestId)).toBe(true))
      const reply = frames.find((entry) => entry.parsed.requestId === requestId)!
      expect(Buffer.byteLength(reply.raw)).toBeLessThanOrEqual(16 * 1024)
      expect(parseBridgeFrame(reply.raw, bridge.sessionId)).toBeDefined()
      const data = reply.parsed.data as { complete: boolean; tasks: Array<Record<string, unknown>> }
      expect(data.complete).toBe(false)
      expect(data.tasks.length).toBeGreaterThan(0)
      expect(data.tasks.length).toBeLessThan(32)
      for (const task of data.tasks) {
        expect(task.displayTitle).toBe(label)
        expect(task.agentName).toBe(label)
      }
    } finally {
      await bridge.dispose()
    }
  })
})


describe('Pi bridge delivery framing and wake regression', () => {
  type BridgeSnapshot = {
    sessionId: string
    revision: number
    complete: boolean
    deliveries: Array<Record<string, unknown>>
    tasks: Array<{
      runId: string
      attemptId: string
      kind: string
      state: string
      displayTitle: string
      agentName: string
      label?: string
    }>
  }
  const HOST_CAPABILITIES = {
    version: 1,
    capabilities: {
      methods: ['ping', 'snapshot', 'inspect', 'stop'],
      snapshot: { version: 1 },
      resultDelivery: { version: 1 },
      inspect: { version: 1 },
      stop: true,
      status: true,
      hostDelivery: true
    }
  }

  const startHostBridge = async (
    getSnapshot: () => Record<string, unknown>,
    configure?: (channel: PiBridgeChannel) => void,
    sessionId = SNAPSHOT.sessionId,
    options: { ping?: unknown; stopError?: { code: string; message: string } } = {}
  ) => {
    const factory = await loadBridgeFactory()
    const channel = await PiBridgeChannel.create(sessionId)
    const handlers = new Map<string, (value: unknown) => void>()
    const hooks: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {}
    const emit = (name: string, value: unknown) => handlers.get(name)?.(value)
    const raw: string[] = []
    const requests: Array<{ method: string; params?: unknown }> = []
    handlers.set('subagents:rpc:v1:request', (request: unknown) => {
      const row = request as { requestId: string; method: string; params?: unknown }
      requests.push({ method: row.method, ...(row.params !== undefined ? { params: row.params } : {}) })
      if (row.method === 'stop' && options.stopError) {
        emit('subagents:rpc:v1:reply:' + row.requestId, {
          version: 1, success: false, requestId: row.requestId, error: options.stopError
        })
        return
      }
      emit('subagents:rpc:v1:reply:' + row.requestId, {
        version: 1, success: true, requestId: row.requestId,
        data: row.method === 'ping' ? options.ping ?? HOST_CAPABILITIES : getSnapshot()
      })
    })
    configure?.(channel)
    vi.stubEnv('SCRY_PI_BRIDGE_DIR', channel.env.SCRY_PI_BRIDGE_DIR!)
    vi.stubEnv('SCRY_PI_BRIDGE_NONCE', channel.env.SCRY_PI_BRIDGE_NONCE!)
    factory({
      on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => { hooks[name] = handler },
      events: {
        emit,
        on: (name: string, handler: (value: unknown) => void) => { handlers.set(name, handler); return () => handlers.delete(name) }
      }
    })
    await hooks.session_start!({}, {
      sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
      ui: {
        setStatus: (key: string, value: string) => {
          if (key !== PI_BRIDGE_STATUS_KEY) return
          raw.push(value)
          channel.accept({
            type: 'extension_ui_request', method: 'setStatus', statusKey: key, statusText: value
          })
        }
      }
    })
    return {
      sessionId, hooks, emit, raw, channel, requests,
      dispose: async () => {
        await hooks.session_shutdown?.({}, {})
        await channel.dispose()
        vi.unstubAllEnvs()
      }
    }
  }

  const stopPing = (stopAttempt: unknown, stop = true, version = 1) => ({
    version, capabilities: { ...HOST_CAPABILITIES.capabilities, stop, stopAttempt }
  })
  const stopAttemptId = 'attempt-0123456789abcdef01234567'
  const stopSnapshot = {
    ...SNAPSHOT, tasks: SNAPSHOT.tasks.map(task => task.runId === 'sub' ? { ...task, attemptId: stopAttemptId } : task)
  }

  it.each([
    { ping: stopPing({ version: 1 }), scoped: true },
    { ping: HOST_CAPABILITIES, scoped: false },
    { ping: stopPing(true), scoped: false },
    { ping: stopPing({ version: '1' }), scoped: false },
    { ping: stopPing({ version: 1 }, false), scoped: false },
    { ping: stopPing({ version: 1 }, true, 2), scoped: false }
  ])('forwards the exact stop attempt only after a v1 handshake %#', async ({ ping, scoped }) => {
    const observer = new PiSessionObserver({ providerId: 'rotom' })
    const bridge = await startHostBridge(() => stopSnapshot, channel => {
      observer.attachBridge(channel)
      observer.bind({ sessionId: SNAPSHOT.sessionId })
    }, SNAPSHOT.sessionId, { ping })
    try {
      await observer.refreshBackgroundWork()
      expect(observer.tasks.task('sub')?.canStop).toBe(true)
      expect(await observer.stop('sub', { attemptId: stopAttemptId })).toMatchObject({ status: 'requested' })
      expect(bridge.requests.filter(row => row.method === 'stop')).toEqual([{
        method: 'stop', params: scoped ? { id: 'sub', attemptId: stopAttemptId } : { id: 'sub' }
      }])
    } finally {
      observer.dispose()
      await bridge.dispose()
    }
  })

  it.each([true, false])('never retries a rejected stop with a bare run id (negotiated=%s)', async scoped => {
    const observer = new PiSessionObserver({ providerId: 'rotom' })
    const stopError = { code: 'invalid_state', message: 'Cannot stop a stale attempt.' }
    const bridge = await startHostBridge(() => stopSnapshot, channel => {
      observer.attachBridge(channel)
      observer.bind({ sessionId: SNAPSHOT.sessionId })
    }, SNAPSHOT.sessionId, { ping: scoped ? stopPing({ version: 1 }) : HOST_CAPABILITIES, stopError })
    try {
      await observer.refreshBackgroundWork()
      expect(observer.tasks.task('sub')?.canStop).toBe(true)
      expect(await observer.stop('sub')).toEqual({ status: 'rejected', message: stopError.message })
      expect(bridge.requests.filter(row => row.method === 'stop')).toEqual([{
        method: 'stop', params: scoped ? { id: 'sub', attemptId: stopAttemptId } : { id: 'sub' }
      }])
      expect(observer.tasks.task('sub')?.state).toBe('running')
    } finally {
      observer.dispose()
      await bridge.dispose()
    }
  })

  it('never strips a malformed or no longer negotiated stop attempt at the file bridge', async () => {
    const bridge = await startHostBridge(() => SNAPSHOT, undefined, SNAPSHOT.sessionId, { ping: stopPing({ version: 1 }) })
    try {
      for (const attemptId of ['', null, 42, ' a ', 'x'.repeat(257), 'a\u0000b', 'sub']) {
        expect(await bridge.channel.request('stop', { id: 'sub', attemptId })).toMatchObject({ ok: false })
      }
      bridge.emit('subagents:rpc:v1:ready', HOST_CAPABILITIES)
      expect(await bridge.channel.request('stop', { id: 'sub', attemptId: stopAttemptId })).toMatchObject({ ok: false })
      expect(bridge.requests.filter(row => row.method === 'stop')).toEqual([])
    } finally { await bridge.dispose() }
  })

  it('rejects a queued stop from a previous session or bridge instance', async () => {
    const bridge = await startHostBridge(() => stopSnapshot, undefined, SNAPSHOT.sessionId, { ping: stopPing({ version: 1 }) })
    try {
      const requestIds = ['a'.repeat(32), 'b'.repeat(32)]
      for (const [index, requestId] of requestIds.entries()) {
        writeFileSync(join(bridge.channel.env.SCRY_PI_BRIDGE_DIR, 'req-' + requestId + '.json'), JSON.stringify({
          v: 1, requestId, op: 'stop', params: { id: 'sub', attemptId: stopAttemptId },
          sessionId: index === 0 ? bridge.sessionId : 'other',
          instanceId: index === 0 ? 'other' : bridge.channel.instanceId
        }))
      }
      await vi.waitFor(() => {
        const frames = bridge.raw.map(raw => parseBridgeFrame(raw, bridge.sessionId))
        for (const requestId of requestIds) {
          expect(frames.find(frame => frame?.requestId === requestId)).toMatchObject({
            ok: false, error: { code: 'invalid_state' }
          })
        }
      }, { timeout: 3_000 })
      expect(bridge.requests.filter(row => row.method === 'stop')).toEqual([])
    } finally { await bridge.dispose() }
  })

  it('never turns malformed native events or partial delivery batches into a host wake', async () => {
    const sessionId = SNAPSHOT.sessionId
    const worker = { runId: 'worker', attemptId: 'a b' }
    const snapshot = { sessionId, revision: 1, complete: true, deliveries: [], tasks: [{ ...worker, state: 'running' }] }
    const wakes: Array<{ taskIds: string[] }> = []
    const observer = new PiSessionObserver({ providerId: 'rotom' })
    const bridge = await startHostBridge(() => snapshot, (channel) => {
      observer.attachBridge(channel)
      observer.bind({ sessionId, runId: 'parent', onWake: (wake) => wakes.push(wake) })
    })
    try {
      await vi.waitFor(() => expect(observer.tasks.task('worker', 'a b')?.state).toBe('running'))
      observer.observe({ type: 'agent_settled' })
      const invalid = { ...worker, attemptId: 'a\u0000b' }
      bridge.emit('subagent:async-complete', { ...invalid, state: 'completed' })
      bridge.emit('subagent:async-complete', { ...worker, toolCallId: 'bad\u0000link', state: 'completed' })
      expect(observer.tasks.task('worker', 'a b')?.state).toBe('running')
      const deliver = (members: typeof worker[]) => bridge.emit('subagents:rpc:v1:delivery', {
        sessionId, deliveryId: 'batch', members, owner: 'host', phase: 'accepted', revision: 1
      })
      deliver([worker, invalid])
      deliver([worker, ...Array.from({ length: 64 }, (_, i) => ({ runId: 'r' + i, attemptId: 'a' + i }))])
      bridge.emit('subagent:async-complete', { ...worker, state: 'completed' })
      expect(observer.tasks.task('worker', 'a b')?.state).toBe('complete')
      expect(observer.tasks.snapshot().deliveries).toEqual([])
      expect(wakes).toEqual([])
      deliver([worker])
      expect(wakes).toEqual([{ taskIds: ['worker'], reason: 'terminal' }])
    } finally {
      await bridge.dispose()
      observer.dispose()
    }
  })

  it.each(['pi', 'rotom'] as const)('only clears %s history after a complete session read', async (providerId) => {
    let now = 100
    const observer = new PiSessionObserver({ providerId, now: () => now })
    const reports: ReturnType<typeof observer.backgroundWork>[] = []
    const bind = (runId: string) => observer.bind({
      sessionId: SNAPSHOT.sessionId, runId, onTasks: work => reports.push(work)
    })
    const empty = { sessionId: SNAPSHOT.sessionId, revision: 1, complete: true, tasks: [] }
    let current: Record<string, unknown> = { ...empty, tasks: undefined }
    const bridge = await startHostBridge(() => current, channel => {
      observer.attachBridge(channel)
      bind('first')
    })
    try {
      expect.soft(reports[0]).toMatchObject({ tasks: [], complete: false, lastEventAt: 0 })
      for (const response of [current, { ...empty, tasks: {} }, { ...empty, revision: undefined }, { ...empty, complete: false },
        { ...empty, truncated: true }, { ...empty, scope: { kind: 'task', id: 'other' } }]) {
        current = response
        expect.soft(await observer.refreshBackgroundWork()).toMatchObject({ tasks: [], complete: false })
      }
      current = { ...empty, revision: 2 }
      now = 200
      const confirmed = await observer.refreshBackgroundWork()
      expect(confirmed).toMatchObject({ tasks: [], complete: true, lastEventAt: 200 })
      now = 300
      expect(await observer.refreshBackgroundWork()).toEqual(confirmed)
      bind('next')
      expect(reports.at(-1)).toMatchObject({ tasks: [], complete: false, lastEventAt: 0 })
      expect(await observer.refreshBackgroundWork()).toMatchObject({ complete: true, lastEventAt: 300 })
    } finally {
      observer.dispose()
      await bridge.dispose()
    }
  })

  it('omits malformed snapshot identities and invalid whole batches without claiming completeness', async () => {
    const sessionId = SNAPSHOT.sessionId
    const task = { runId: 'worker', attemptId: 'a b', state: 'running', canStop: false }
    const bridge = await startHostBridge(() => ({
      sessionId, revision: 1, complete: true,
      tasks: [
        { ...task, attemptId: 'a\u0000b', canStop: true },
        { ...task, runId: 'bad\u0000id', canStop: true },
        { ...task, parentId: 'bad\u0000parent', canStop: true },
        { ...task, childId: 'bad\u0000child', canStop: true },
        { ...task, toolCallId: 'bad\u0000tool', canStop: true },
        { ...task, runId: 'x'.repeat(257), canStop: true },
        { ...task, runId: ' worker ', attemptId: ' a b ' }
      ],
      deliveries: [{
        sessionId, deliveryId: 'batch', members: [task, { ...task, attemptId: 'a\u0000b' }],
        owner: 'host', phase: 'accepted', revision: 1
      }]
    }))
    try {
      expect(await bridge.channel.request('readTasks', {})).toMatchObject({
        ok: true, data: { tasks: [task], deliveries: [], complete: false }
      })
      for (const id of ['bad id', 'x'.repeat(256)]) {
        expect(await bridge.channel.request('readTasks', { id })).toMatchObject({
          ok: true, data: { tasks: [], complete: false }
        })
      }
    } finally { await bridge.dispose() }
  })

  it('rejects malformed control targets without forwarding a different task id to the extension', async () => {
    const bridge = await startHostBridge(() => SNAPSHOT)
    try {
      const before = bridge.requests.length
      for (const id of ['worker\u0000id', 'x'.repeat(257)]) {
        for (const op of ['stop', 'readTasks', 'inspect'] as const) {
          expect(await bridge.channel.request(op, { id })).toMatchObject({ ok: false, error: { code: 'invalid_params' } })
        }
        expect(await bridge.channel.request('inspect', { id: 'worker', childId: id }))
          .toMatchObject({ ok: false, error: { code: 'invalid_params' } })
      }
      expect(bridge.requests).toHaveLength(before)
      await bridge.channel.request('stop', { id: 'worker id' })
      expect(bridge.requests.slice(before)).toEqual([{ method: 'stop', params: { id: 'worker id' } }])
    } finally { await bridge.dispose() }
  })

  it('never emits a partial multi-member delivery when the full batch exceeds the frame budget', async () => {
    const longMember = (index: number) => ({
      runId: (`m${index}` + '桥'.repeat(250)).slice(0, 256),
      attemptId: (`a${index}` + '桥'.repeat(250)).slice(0, 256)
    })
    const members = [
      { runId: 'r1', attemptId: 'a1' },
      ...Array.from({ length: 11 }, (_, index) => longMember(index)),
      { runId: 'r2', attemptId: 'a2' }
    ]
    const snapshot = {
      sessionId: SNAPSHOT.sessionId, revision: 1, complete: true, deliveries: [],
      tasks: [
        { runId: 'r1', attemptId: 'a1', kind: 'subagent', state: 'running', displayTitle: 'one', agentName: 'one' },
        { runId: 'r2', attemptId: 'a2', kind: 'subagent', state: 'running', displayTitle: 'two', agentName: 'two' }
      ]
    }
    let current = snapshot
    const wakes: Array<{ taskIds: string[] }> = []
    const observer = new PiSessionObserver({ now: () => 10_000, providerId: 'rotom' })
    const bridge = await startHostBridge(() => current, (channel) => {
      observer.attachBridge(channel)
      observer.bind({ sessionId: SNAPSHOT.sessionId, runId: 'run-1', onWake: (wake) => wakes.push(wake) })
    })
    try {
      await vi.waitFor(() => {
        expect(observer.tasks.task('r1', 'a1')).toMatchObject({ state: 'running' })
        expect(observer.tasks.task('r2', 'a2')).toMatchObject({ state: 'running' })
      })
      observer.observe({ type: 'agent_settled' })
      bridge.emit('subagents:rpc:v1:delivery', {
        sessionId: SNAPSHOT.sessionId, deliveryId: 'batch-over', members, owner: 'host', phase: 'pending', revision: 1
      })
      await observer.refreshBackgroundWork()
      bridge.emit('subagent:async-complete', { runId: 'r1', attemptId: 'a1', state: 'completed', displayTitle: 'one', agentName: 'one' })
      bridge.emit('subagent:async-complete', { runId: 'r2', attemptId: 'a2', state: 'completed', displayTitle: 'two', agentName: 'two' })
      current = { ...snapshot, revision: 2, tasks: snapshot.tasks.map((task) => ({ ...task, state: 'complete' })) }
      bridge.emit('subagents:rpc:v1:delivery', {
        sessionId: SNAPSHOT.sessionId, deliveryId: 'batch-over', members, owner: 'host', phase: 'accepted', revision: 2
      })
      await observer.refreshBackgroundWork()
      for (const frameRaw of bridge.raw) {
        expect(Buffer.byteLength(frameRaw)).toBeLessThanOrEqual(16 * 1024)
      }
      const deliveries = observer.tasks.snapshot().deliveries
      for (const delivery of deliveries) expect(delivery.members).toEqual(members)
      expect(deliveries).toEqual([])
      expect(wakes).toEqual([])
    } finally {
      await bridge.dispose()
      observer.dispose()
    }
  })

  it('never sends a fitted frame above the host UTF-8 byte limit', async () => {
    const sessionId = 'sess-' + '界'.repeat(6000)
    const snapshot = {
      sessionId, revision: 1, complete: true, deliveries: [],
      tasks: [{ runId: 'r', attemptId: 'a', kind: 'subagent', state: 'running', displayTitle: 'x', agentName: 'x' }]
    }
    const bridge = await startHostBridge(() => snapshot, undefined, sessionId)
    try {
      bridge.emit('subagent:async-complete', { runId: 'r', attemptId: 'a', state: 'completed', displayTitle: 'x', agentName: 'x' })
      for (const frameRaw of bridge.raw) {
        expect(Buffer.byteLength(frameRaw)).toBeLessThanOrEqual(16 * 1024)
      }
    } finally {
      await bridge.dispose()
    }
  })

  it('keeps every member through long UTF-8 pending and accepted deliveries and wakes once', async () => {
    const longMember = (index: number) => ({
      runId: (`m${index}` + '桥'.repeat(240)).slice(0, 256),
      attemptId: (`a${index}` + '桥'.repeat(240)).slice(0, 256)
    })
    const members = [
      { runId: 'r1', attemptId: 'a1' },
      { runId: 'r2', attemptId: 'a2' },
      ...Array.from({ length: 10 }, (_, index) => longMember(index))
    ]
    const delivery = (phase: 'pending' | 'accepted', revision: number) => ({
      sessionId: SNAPSHOT.sessionId, deliveryId: 'batch-valid', members, owner: 'host', phase, revision,
      receiptId: '票'.repeat(256), nativeTurnId: '转'.repeat(256)
    })
    let current: BridgeSnapshot = {
      sessionId: SNAPSHOT.sessionId, revision: 1, complete: true, deliveries: [],
      tasks: [
        { runId: 'r1', attemptId: 'a1', kind: 'subagent', state: 'running', displayTitle: 'one', agentName: 'one' },
        { runId: 'r2', attemptId: 'a2', kind: 'subagent', state: 'running', displayTitle: 'two', agentName: 'two' }
      ]
    }
    const wakes: Array<{ taskIds: string[]; reason: string }> = []
    const observer = new PiSessionObserver({ now: () => 10_000, providerId: 'rotom' })
    const bridge = await startHostBridge(() => current, (channel) => {
      observer.attachBridge(channel)
      observer.bind({ sessionId: SNAPSHOT.sessionId, runId: 'run-1', onWake: (wake) => wakes.push(wake) })
    })
    try {
      await vi.waitFor(() => {
        expect(observer.tasks.task('r1', 'a1')).toMatchObject({ state: 'running' })
        expect(observer.tasks.task('r2', 'a2')).toMatchObject({ state: 'running' })
      })
      observer.observe({ type: 'agent_settled' })
      bridge.emit('subagents:rpc:v1:delivery', delivery('pending', 1))
      await observer.refreshBackgroundWork()
      expect(observer.tasks.snapshot().deliveries).toMatchObject([{
        deliveryId: 'batch-valid', phase: 'pending', owner: 'host', members
      }])
      expect(observer.tasks.snapshot().deliveries[0]).not.toHaveProperty('receiptId')
      bridge.emit('subagent:async-complete', { runId: 'r1', attemptId: 'a1', state: 'completed', displayTitle: 'one', agentName: 'one' })
      current = { ...current, revision: 2, tasks: current.tasks.map((task) => task.runId === 'r1' ? { ...task, state: 'complete' } : task) }
      await observer.refreshBackgroundWork()
      expect(wakes).toEqual([])
      bridge.emit('subagent:async-complete', { runId: 'r2', attemptId: 'a2', state: 'completed', displayTitle: 'two', agentName: 'two' })
      current = { ...current, revision: 3, tasks: current.tasks.map((task) => ({ ...task, state: 'complete' })) }
      await observer.refreshBackgroundWork()
      expect(wakes).toEqual([])
      bridge.emit('subagents:rpc:v1:delivery', delivery('accepted', 2))
      await vi.waitFor(() => expect(wakes).toHaveLength(1))
      await observer.refreshBackgroundWork()
      expect(wakes).toEqual([{ taskIds: ['r1', 'r2'], reason: 'terminal' }])
      expect(observer.tasks.snapshot().deliveries).toMatchObject([{
        deliveryId: 'batch-valid', phase: 'accepted', owner: 'host', members
      }])
      const deliveryFrames = bridge.raw
        .map((frameRaw) => parseBridgeFrame(frameRaw, SNAPSHOT.sessionId))
        .filter((frame) => frame?.type === 'delivery')
      expect(deliveryFrames).toHaveLength(2)
      for (const frame of deliveryFrames) {
        expect(frame?.delivery).toMatchObject({ members })
      }
      for (const frameRaw of bridge.raw) {
        expect(Buffer.byteLength(frameRaw)).toBeLessThanOrEqual(16 * 1024)
      }
    } finally {
      await bridge.dispose()
      observer.dispose()
    }
  })

  it('omits oversized snapshot deliveries whole and wakes only after a later smaller complete snapshot', async () => {
    const label = '任务'.repeat(40)
    const fillers = Array.from({ length: 32 }, (_, index) => ({
      runId: `filler-${index}`, attemptId: `filler-att-${index}`, kind: 'subagent', state: 'complete',
      displayTitle: label, agentName: label, label
    }))
    const tasks = [
      { runId: 'r1', attemptId: 'a1', kind: 'subagent', state: 'complete', displayTitle: 'one', agentName: 'one' },
      { runId: 'r2', attemptId: 'a2', kind: 'subagent', state: 'complete', displayTitle: 'two', agentName: 'two' }
    ]
    const delivery = {
      sessionId: SNAPSHOT.sessionId, deliveryId: 'batch-late',
      members: [{ runId: 'r1', attemptId: 'a1' }, { runId: 'r2', attemptId: 'a2' }],
      owner: 'host', phase: 'accepted', revision: 1
    }
    let current: BridgeSnapshot = {
      sessionId: SNAPSHOT.sessionId, revision: 1, complete: true, deliveries: [],
      tasks: tasks.map((task) => ({ ...task, state: 'running' }))
    }
    const wakes: Array<{ taskIds: string[]; reason: string }> = []
    const observer = new PiSessionObserver({ now: () => 10_000, providerId: 'rotom' })
    const bridge = await startHostBridge(() => current, (channel) => {
      observer.attachBridge(channel)
      observer.bind({ sessionId: SNAPSHOT.sessionId, runId: 'run-1', onWake: (wake) => wakes.push(wake) })
    })
    try {
      await vi.waitFor(() => {
        expect(observer.tasks.task('r1', 'a1')).toMatchObject({ state: 'running' })
        expect(observer.tasks.task('r2', 'a2')).toMatchObject({ state: 'running' })
      })
      observer.observe({ type: 'agent_settled' })
      bridge.emit('subagent:async-complete', { runId: 'r1', attemptId: 'a1', state: 'completed', displayTitle: 'one', agentName: 'one' })
      bridge.emit('subagent:async-complete', { runId: 'r2', attemptId: 'a2', state: 'completed', displayTitle: 'two', agentName: 'two' })
      current = {
        sessionId: SNAPSHOT.sessionId, revision: 2, complete: true,
        deliveries: [delivery], tasks: [...tasks, ...fillers]
      }
      await observer.refreshBackgroundWork()
      expect(observer.tasks.snapshot().deliveries).toEqual([])
      expect(wakes).toEqual([])
      const replies = bridge.raw
        .map((frameRaw) => parseBridgeFrame(frameRaw, SNAPSHOT.sessionId))
        .filter((frame) => frame?.type === 'reply' && frame.ok === true)
      expect(replies.some((frame) => {
        const data = (frame?.data ?? {}) as { complete?: boolean; tasks?: unknown[] }
        return Array.isArray(data.tasks) && data.complete === false
      })).toBe(true)
      current = {
        sessionId: SNAPSHOT.sessionId, revision: 3, complete: true,
        deliveries: [delivery], tasks
      }
      await observer.refreshBackgroundWork()
      await vi.waitFor(() => expect(wakes).toHaveLength(1))
      expect(wakes).toEqual([{ taskIds: ['r1', 'r2'], reason: 'terminal' }])
      expect(observer.tasks.snapshot().deliveries).toMatchObject([{
        deliveryId: 'batch-late', phase: 'accepted', owner: 'host', members: delivery.members
      }])
      for (const frameRaw of bridge.raw) {
        expect(Buffer.byteLength(frameRaw)).toBeLessThanOrEqual(16 * 1024)
      }
    } finally {
      await bridge.dispose()
      observer.dispose()
    }
  })

  it('recovers scoped tasks and nested children beyond the 32-row prefix without leaking siblings or faking completeness', async () => {
    const fillers = Array.from({ length: 32 }, (_, index) => ({
      runId: `filler-${index}`, attemptId: `filler-att-${index}`, kind: 'subagent', state: 'complete',
      displayTitle: `filler-${index}`, agentName: 'filler'
    }))
    const target = {
      runId: 'task-33', attemptId: 'att-33', kind: 'workflow', state: 'running',
      displayTitle: 'Workflow 33', agentName: 'lead', prompt: 'SECRET prompt', canInspect: true, canStop: true,
      children: [
        { runId: 'child-sibling', attemptId: 'att-sib', kind: 'step', state: 'running', displayTitle: 'Sibling child', parentId: 'task-33' },
        { runId: 'child-target', attemptId: 'att-child', kind: 'step', state: 'running', displayTitle: 'Child target', parentId: 'task-33' }
      ]
    }
    const deepParent = {
      runId: 'task-34', attemptId: 'att-34', kind: 'workflow', state: 'running',
      displayTitle: 'Workflow 34', agentName: 'lead', canStop: true,
      children: [
        ...Array.from({ length: 32 }, (_, index) => ({
          runId: `bulk-${index}`, attemptId: `bulk-att-${index}`, kind: 'step', state: 'running',
          displayTitle: `bulk ${index}`, parentId: 'task-34'
        })),
        { runId: 'deep-child', attemptId: 'att-deep', kind: 'step', state: 'paused', displayTitle: 'Deep child', parentId: 'task-34' }
      ]
    }
    const terminal = {
      runId: 'task-35', attemptId: 'att-35', kind: 'subagent', state: 'completed',
      displayTitle: 'Done 35', agentName: 'done', canStop: true, canInspect: true
    }
    const base = {
      sessionId: SNAPSHOT.sessionId, revision: 11, complete: true,
      deliveries: [{
        sessionId: SNAPSHOT.sessionId, deliveryId: 'secret-delivery', owner: 'native', phase: 'accepted',
        members: [{ runId: 'task-33', attemptId: 'att-33' }]
      }],
      tasks: [...fillers, target, deepParent, terminal]
    }
    let current: Record<string, unknown> = base
    const bridge = await startHostBridge(() => current)
    const dataOf = (reply: Awaited<ReturnType<typeof bridge.channel.request>>) => {
      expect(reply.ok).toBe(true)
      return (reply.ok ? reply.data : {}) as {
        scope?: Record<string, unknown>; complete?: boolean; deliveries?: unknown[]
        tasks: Array<Record<string, unknown>>
      }
    }
    try {
      const full = dataOf(await bridge.channel.request('readTasks', {}))
      expect(full.scope).toEqual({ kind: 'session' })
      expect(full.tasks).toHaveLength(32)
      expect(full.complete).toBe(false)
      expect(bridge.requests.some((request) =>
        request.method === 'snapshot' && JSON.stringify(request.params) === '{}')).toBe(true)

      const task33 = dataOf(await bridge.channel.request('readTasks', { id: 'task-33' }))
      expect(task33.scope).toEqual({ kind: 'task', id: 'task-33' })
      expect(task33.complete).toBe(true)
      expect(task33.deliveries).toEqual([])
      expect(task33.tasks).toEqual([expect.objectContaining({
        runId: 'task-33', state: 'running',
        children: [expect.objectContaining({ runId: 'child-sibling' }), expect.objectContaining({ runId: 'child-target' })]
      })])
      expect(bridge.requests.some((request) =>
        request.method === 'snapshot' && JSON.stringify(request.params) === JSON.stringify({ id: 'task-33' }))).toBe(true)
      const task33Reply = bridge.raw.find((frameRaw) => {
        const frame = parseBridgeFrame(frameRaw, SNAPSHOT.sessionId)
        const data = frame?.type === 'reply' ? frame.data as { scope?: { id?: string } } : undefined
        return data?.scope?.id === 'task-33'
      })!
      expect(task33Reply).not.toContain('SECRET')
      expect(task33Reply).not.toContain('secret-delivery')
      expect(task33Reply).not.toContain('filler-0')

      const childTarget = dataOf(await bridge.channel.request('readTasks', { id: 'child-target' }))
      expect(childTarget.scope).toEqual({ kind: 'task', id: 'child-target' })
      expect(childTarget.complete).toBe(true)
      expect(childTarget.tasks).toEqual([expect.objectContaining({
        runId: 'task-33', children: [expect.objectContaining({ runId: 'child-target' })]
      })])
      expect(JSON.stringify(childTarget.tasks)).not.toContain('child-sibling')
      expect(JSON.stringify(childTarget.tasks)).not.toContain('Sibling child')

      const deepChild = dataOf(await bridge.channel.request('readTasks', { id: 'deep-child' }))
      expect(deepChild.complete).toBe(true)
      expect(deepChild.tasks).toEqual([expect.objectContaining({
        runId: 'task-34', children: [expect.objectContaining({ runId: 'deep-child', state: 'paused' })]
      })])
      expect(JSON.stringify(deepChild.tasks)).not.toContain('bulk-0')

      const deepParentReply = dataOf(await bridge.channel.request('readTasks', { id: 'task-34' }))
      expect(deepParentReply.complete).toBe(false)
      expect(deepParentReply.tasks).toHaveLength(1)
      expect(deepParentReply.tasks[0].children).toHaveLength(32)
      expect(JSON.stringify(deepParentReply.tasks)).not.toContain('deep-child')

      const done = dataOf(await bridge.channel.request('readTasks', { id: 'task-35' }))
      expect(done.complete).toBe(true)
      expect(done.tasks).toEqual([expect.objectContaining({
        runId: 'task-35', state: 'complete', canStop: false, canInspect: true
      })])

      current = { ...base, complete: false }
      const incomplete = dataOf(await bridge.channel.request('readTasks', { id: 'task-33' }))
      expect(incomplete.tasks).toHaveLength(1)
      expect(incomplete.complete).toBe(false)

      current = { ...base, tasks: fillers }
      const upstreamTruncated = dataOf(await bridge.channel.request('readTasks', { id: 'task-33' }))
      expect(upstreamTruncated.scope).toEqual({ kind: 'task', id: 'task-33' })
      expect(upstreamTruncated.tasks).toEqual([])
      expect(upstreamTruncated.complete).toBe(false)

      current = { ...base, tasks: [{ runId: 'task-broken', attemptId: 'att-broken', state: 'mystery' }] }
      const unavailable = dataOf(await bridge.channel.request('readTasks', { id: 'task-broken' }))
      expect(unavailable.scope).toEqual({ kind: 'task', id: 'task-broken' })
      expect(unavailable.tasks).toEqual([])
      expect(unavailable.complete).toBe(false)
    } finally {
      await bridge.dispose()
    }
  })

  it('marks scoped replies incomplete when a matching descendant lies below the depth cap', async () => {
    const leaf = {
      runId: 'depth-target', attemptId: 'att-deep', kind: 'step', state: 'running',
      displayTitle: 'Deep target', agentName: 'step'
    }
    const nestedRoot = {
      runId: 'depth-root', attemptId: 'att-root', kind: 'workflow', state: 'running',
      displayTitle: 'Depth root', agentName: 'lead',
      children: [{
        runId: 'd1', attemptId: 'att-1', kind: 'step', state: 'running', displayTitle: 'd1', agentName: 'step',
        children: [{
          runId: 'd2', attemptId: 'att-2', kind: 'step', state: 'running', displayTitle: 'd2', agentName: 'step',
          children: [{
            runId: 'd3', attemptId: 'att-3', kind: 'step', state: 'running', displayTitle: 'd3', agentName: 'step',
            children: [{
              runId: 'd4', attemptId: 'att-4', kind: 'step', state: 'running', displayTitle: 'd4', agentName: 'step',
              children: [leaf]
            }]
          }]
        }]
      }]
    }
    const current = {
      sessionId: SNAPSHOT.sessionId, revision: 21, complete: true, deliveries: [],
      tasks: [
        { runId: 'depth-target', attemptId: 'att-top', kind: 'subagent', state: 'running', displayTitle: 'Top target', agentName: 'worker' },
        nestedRoot
      ]
    }
    const bridge = await startHostBridge(() => current)
    const dataOf = (reply: Awaited<ReturnType<typeof bridge.channel.request>>) => {
      expect(reply.ok).toBe(true)
      return (reply.ok ? reply.data : {}) as { tasks: Array<Record<string, unknown>>; complete?: boolean }
    }
    try {
      const reply = dataOf(await bridge.channel.request('readTasks', { id: 'depth-target' }))
      expect(reply.tasks.map((task) => [task.runId, task.attemptId])).toEqual([['depth-target', 'att-top']])
      expect(reply.complete).toBe(false)
    } finally {
      await bridge.dispose()
    }
  })

  it('matches a scoped id exactly instead of by a shared prefix', async () => {
    const current = {
      sessionId: SNAPSHOT.sessionId, revision: 22, complete: true, deliveries: [],
      tasks: [
        { runId: 'task', attemptId: 'att-task', kind: 'workflow', state: 'running', displayTitle: 'Task', agentName: 'lead' },
        { runId: 'task-extra', attemptId: 'att-extra', kind: 'workflow', state: 'running', displayTitle: 'Extra', agentName: 'lead' },
        { runId: `${'x'.repeat(200)}-other`, attemptId: 'att-long', kind: 'workflow', state: 'running', displayTitle: 'Long', agentName: 'lead' }
      ]
    }
    const bridge = await startHostBridge(() => current)
    const dataOf = (reply: Awaited<ReturnType<typeof bridge.channel.request>>) => {
      expect(reply.ok).toBe(true)
      return (reply.ok ? reply.data : {}) as { tasks: Array<Record<string, unknown>>; complete?: boolean }
    }
    try {
      const short = dataOf(await bridge.channel.request('readTasks', { id: 'task' }))
      expect(short.tasks.map((task) => task.runId)).toEqual(['task'])
      expect(short.complete).toBe(true)
      const long = dataOf(await bridge.channel.request('readTasks', { id: 'x'.repeat(200) }))
      expect(long.tasks).toEqual([])
      expect(long.complete).toBe(false)
    } finally {
      await bridge.dispose()
    }
  })

  it('bounds scoped matches and multibyte scoped frames without enlarging limits', async () => {
    const longModel = '模型'.repeat(128)
    const fullUsage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }
    const fillers = Array.from({ length: 32 }, (_, index) => ({
      runId: `filler-${index}`, attemptId: `filler-att-${index}`, kind: 'subagent', state: 'complete',
      displayTitle: `filler-${index}`, agentName: 'filler'
    }))
    const manyMatches = Array.from({ length: 40 }, (_, index) => ({
      runId: 'shared-wf', attemptId: `shared-att-${index}`, kind: 'subagent', state: 'running',
      displayTitle: `shared ${index}`, agentName: 'shared'
    }))
    const target = {
      runId: 'task-33', attemptId: 'att-33', kind: 'subagent', state: 'running',
      displayTitle: 'Target 33', agentName: 'scout', label: 'Target 33',
      modelAttempts: Array.from({ length: 32 }, () => ({
        model: longModel, success: true, error: 'SECRET diagnostic', usage: fullUsage
      }))
    }
    let current: Record<string, unknown> = {
      sessionId: SNAPSHOT.sessionId, revision: 21, complete: true, deliveries: [],
      tasks: manyMatches
    }
    const bridge = await startHostBridge(() => current)
    try {
      const capped = await bridge.channel.request('readTasks', { id: 'shared-wf' })
      expect(capped.ok).toBe(true)
      const cappedData = (capped.ok ? capped.data : {}) as {
        scope?: Record<string, unknown>; complete?: boolean; tasks: Array<Record<string, unknown>>
      }
      expect(cappedData.scope).toEqual({ kind: 'task', id: 'shared-wf' })
      expect(cappedData.tasks).toHaveLength(32)
      expect(cappedData.complete).toBe(false)

      current = {
        sessionId: SNAPSHOT.sessionId, revision: 22, complete: true, deliveries: [],
        tasks: [...fillers, target]
      }
      const reply = await bridge.channel.request('readTasks', { id: 'task-33' })
      expect(reply.ok).toBe(true)
      const data = (reply.ok ? reply.data : {}) as {
        scope?: Record<string, unknown>; complete?: boolean; tasks: Array<Record<string, unknown>>
      }
      expect(data.scope).toEqual({ kind: 'task', id: 'task-33' })
      expect(data.complete).toBe(true)
      expect(data.tasks).toHaveLength(1)
      expect(data.tasks[0].runId).toBe('task-33')
      const attempts = data.tasks[0].modelAttempts as Array<Record<string, unknown>>
      expect(attempts).toContainEqual({ truncated: true })
      expect(attempts.length).toBeLessThan(33)
      for (const attempt of attempts) {
        if (attempt.truncated === true) continue
        expect(attempt.model).toBe(longModel)
        expect(attempt).not.toHaveProperty('raw')
      }
      for (const frameRaw of bridge.raw) {
        expect(Buffer.byteLength(frameRaw, 'utf8')).toBeLessThanOrEqual(16 * 1024)
      }
      const frame = parseBridgeFrame(bridge.raw.find((frameRaw) => {
        const parsed = parseBridgeFrame(frameRaw, SNAPSHOT.sessionId)
        const payload = parsed?.type === 'reply' ? parsed.data as { scope?: { id?: string } } : undefined
        return payload?.scope?.id === 'task-33'
      })!, SNAPSHOT.sessionId)
      expect(frame?.type).toBe('reply')
      expect(JSON.stringify(bridge.raw)).not.toContain('SECRET')
      expect(JSON.stringify(bridge.raw)).not.toContain('filler-0')
    } finally {
      await bridge.dispose()
    }
  })
})
