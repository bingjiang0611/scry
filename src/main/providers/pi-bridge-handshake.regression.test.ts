import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { parseBridgeFrame, type PiBridgeCapabilities } from './pi-bridge'
import { PiSessionObserver } from './pi-session-observer'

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
      writeFileSync(join(dir, `req-${requestId}.json`), JSON.stringify({ v: 1, op: 'readTasks', requestId }))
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
