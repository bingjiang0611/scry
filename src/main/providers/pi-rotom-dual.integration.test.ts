import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { PiBridgeChannel } from './pi-bridge'
import { boundedInspectText, PiSessionObserver } from './pi-session-observer'

// Opt-in dual-repo check against Rotom's generated protocol fixtures. Point
// ROTOM_PROTOCOL_FIXTURES at packages/rotom-subagents/test/fixtures/protocol in the
// candidate checkout; the fixtures are built by Rotom's own builders and drift-tested there.
const root = process.env.ROTOM_PROTOCOL_FIXTURES
const load = (name: string) => JSON.parse(readFileSync(join(root!, name), 'utf8'))
const enabled = Boolean(root)
const BRIDGE_RESOURCE = fileURLToPath(new URL('../../../resources/pi-bridge/pi-bridge.mjs', import.meta.url))

async function loadBridgeFactory(): Promise<(pi: unknown) => void> {
  const source = readFileSync(BRIDGE_RESOURCE)
  const module = await import(`data:text/javascript;base64,${source.toString('base64')}`)
  return module.default as (pi: unknown) => void
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

function capabilities() {
  return { snapshot: true, inspect: true, resultDelivery: true, stop: true, status: true, liveness: true }
}

function observerWithBridge(replies: Record<string, (params: unknown) => unknown>, onWake?: (wake: unknown) => void) {
  const unlinked: Array<{ category: string; count: number; at: number }> = []
  const observer = new PiSessionObserver({
    now: () => 10_000,
    unlinkedNotificationSink: {
      recordUnlinkedNotification: (category, count, at) => unlinked.push({ category, count, at })
    }
  })
  let hooks: { onInstance: (id: string, caps: unknown) => void; onGap: () => void; onFrame: (frame: unknown) => void } | undefined
  const requests: Array<{ op: string; params: unknown }> = []
  observer.attachBridge({
    handoff: (value: typeof hooks) => { hooks = value },
    bindSession() {},
    accept() { return false },
    closed: false,
    async request(op: string, params: unknown) {
      requests.push({ op, params })
      const handler = replies[op]
      return handler ? handler(params) : { ok: false, error: { code: 'unsupported', message: op } }
    },
    dispose() {}
  } as never)
  const wakes: number[] = []
  observer.bind({ sessionId: 'sess-fixture-0001', onWake: (wake) => { wakes.push(1); onWake?.(wake) } })
  return { observer, requests, wakes, hooks: () => hooks!, unlinked }
}

describe.skipIf(!enabled)('Rotom candidate protocol integration', () => {
  it('maps the candidate liveness answers to protect/release decisions', async () => {
    const liveness = load('session-liveness.json')
    const { observer } = observerWithBridge({
      probeIdle: () => ({ ok: true, data: { status: liveness.answers.whileActive ? 'active' : 'idle' } })
    })
    await expect(observer.probeIdle()).resolves.toMatchObject({ status: 'active' })
    const idle = observerWithBridge({ probeIdle: () => ({ ok: true, data: { status: 'idle' } }) })
    await expect(idle.observer.probeIdle()).resolves.toMatchObject({ status: 'idle' })
  })

  it('suppresses every native candidate batch, including split and late', () => {
    const ledger = load('delivery-ledger.json').records as Array<Record<string, unknown>>
    const accepted = ledger.find((row) => row.owner === 'native' && row.phase === 'accepted')!
    const pending = ledger.find((row) => row.owner === 'native' && row.phase === 'pending')!
    for (const mode of ['single', 'split', 'late'] as const) {
      const { observer, hooks, wakes } = observerWithBridge({})
      const rows = mode === 'split' ? [accepted, pending] : [accepted]
      const runs = rows.map((row) => ({ id: (row.members as Array<{ runId: string }>)[0]!.runId, state: 'running' }))
      const widget = (state: string, at: number) => observer.observe({
        type: 'extension_ui_request', method: 'setWidget', widgetKey: 'subagent-async',
        widgetLines: ['PI_SUBAGENT_ASYNC_JSON:' + JSON.stringify({
          kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: at,
          runs: runs.map((run) => ({ ...run, state, kind: 'subagent', label: 'worker' }))
        })]
      })
      widget('running', 1)
      observer.observe({ type: 'agent_settled' })
      if (mode !== 'late') rows.forEach((delivery) => hooks().onFrame({ type: 'delivery', delivery }))
      widget('complete', 5)
      if (mode === 'late') hooks().onFrame({ type: 'delivery', delivery: accepted })
      expect(wakes, mode).toEqual([])
    }
  })

  it('reads the candidate snapshot and returns the real inspect reply', async () => {
    const snapshot = load('task-snapshot.json')
    const inspect = load('inspect-reply.json')
    const { observer, requests, hooks } = observerWithBridge({
      readTasks: () => ({ ok: true, data: snapshot }),
      inspect: () => ({ ok: true, data: inspect })
    })
    hooks().onInstance('rotom-instance', capabilities())
    await tick()
    const task = observer.tasks.task('11111111-1111-4111-8111-111111111111')
    expect(task).toMatchObject({ kind: 'subagent', canInspect: true, canStop: true })
    const detail = await observer.inspect(task!.runId)
    expect(detail.ok).toBe(true)
    const text = boundedInspectText((detail as { data: unknown }).data)
    expect(text.text).toBe('Synthetic final output for the fixture.')
    expect(requests.map((request) => request.op)).toContain('inspect')
  })

  it('keeps fixture workflow step identities distinct and unconfirms a worker omitted by a complete snapshot', async () => {
    const full = structuredClone(load('task-snapshot.json'))
    const filtered = structuredClone(load('task-snapshot-filtered.json'))
    let reads = 0
    const { observer, hooks } = observerWithBridge({
      readTasks: () => ({ ok: true, data: reads++ === 0 ? full : filtered })
    })
    const workerRun = '11111111-1111-4111-8111-111111111111'
    const workerAttempt = 'attempt-bdb7fb91db145a112f79ddf4'
    const workflowRun = '22222222-2222-4222-8222-222222222222'
    const workflowAttempt = 'attempt-71858412b63fba672cacaadc'
    const scoutAttempt = 'attempt-c57a0444e6a9d62629cde9e1'
    hooks().onInstance('rotom-instance', capabilities())
    await vi.waitFor(() => expect(observer.tasks.task(workerRun, workerAttempt)).toMatchObject({
      state: 'running', evidence: 'confirmed', canInspect: true, canStop: true
    }))
    expect(observer.tasks.task(workflowRun, workflowAttempt)).toMatchObject({
      kind: 'workflow', label: 'Recon', evidence: 'confirmed', canStop: false
    })
    expect(observer.tasks.task(workflowRun, scoutAttempt)).toMatchObject({
      kind: 'step', label: 'Recon', parentId: workflowRun, childId: 'wf-scout', evidence: 'confirmed'
    })
    expect(observer.tasks.snapshot().tasks).toHaveLength(4)
    hooks().onInstance('rotom-instance-2', capabilities())
    await vi.waitFor(() => expect(observer.tasks.task(workerRun, workerAttempt)).toMatchObject({
      evidence: 'unconfirmed'
    }))
    expect(observer.tasks.task(workerRun, workerAttempt)).toMatchObject({
      canInspect: false, canStop: false, missingSnapshots: 1
    })
    expect(observer.tasks.task(workflowRun, workflowAttempt)).toMatchObject({
      label: 'Recon', evidence: 'confirmed'
    })
    expect(observer.tasks.task(workflowRun, scoutAttempt)).toMatchObject({
      parentId: workflowRun, childId: 'wf-scout', evidence: 'confirmed'
    })
    expect(observer.tasks.snapshot().tasks).toHaveLength(4)
  })

  it('keeps fixture workflow steps tracked until nested work ends and attributes wake to the workflow delivery', async () => {
    const fixture = structuredClone(load('task-snapshot.json'))
    const workflowRun = '22222222-2222-4222-8222-222222222222'
    const workflowAttempt = 'attempt-71858412b63fba672cacaadc'
    const scoutAttempt = 'attempt-c57a0444e6a9d62629cde9e1'
    const root = fixture.tasks.find((task: { attemptId: string }) => task.attemptId === workflowAttempt)
    const scout = fixture.tasks.find((task: { attemptId: string }) => task.attemptId === scoutAttempt)
    for (const initiallyTerminal of [false, true]) {
      let tasks = [
        { ...root, state: initiallyTerminal ? 'complete' : 'running' },
        { ...scout, state: 'running' }
      ]
      let revision = 0
      const wakes: Array<{ taskIds: string[]; reason: string }> = []
      const delivery = {
        sessionId: fixture.sessionId, deliveryId: 'delivery-wf',
        members: [{ runId: workflowRun, attemptId: workflowAttempt }],
        owner: 'host', phase: 'accepted', revision: 1, receiptId: 'receipt-wf'
      }
      const { observer, hooks } = observerWithBridge({
        readTasks: () => ({ ok: true, data: {
          sessionId: fixture.sessionId, instanceId: 'rotom-instance', scope: { kind: 'session' }, complete: true,
          revision: ++revision, tasks, deliveries: [delivery]
        } })
      }, (wake) => wakes.push(wake as { taskIds: string[]; reason: string }))
      hooks().onInstance('rotom-instance', { ...capabilities(), hostDelivery: true })
      await vi.waitFor(() => expect(observer.tasks.task(workflowRun, scoutAttempt)).toMatchObject({
        kind: 'step', state: 'running', parentId: workflowRun, childId: 'wf-scout'
      }))
      observer.observe({ type: 'agent_settled' })
      if (!initiallyTerminal) {
        tasks = [{ ...root, state: 'complete' }, { ...scout, state: 'running' }]
        await observer.refreshBackgroundWork()
        expect(wakes, 'terminal root with running fixture step').toEqual([])
      }
      tasks = [{ ...root, state: 'complete' }, { ...scout, state: 'complete' }]
      await observer.refreshBackgroundWork()
      expect(wakes, String(initiallyTerminal)).toEqual([{ taskIds: [workflowRun], reason: 'terminal' }])
      observer.dispose()
    }
  })

  it('promotes a shared-run workflow child placeholder using protocol fixture identities', async () => {
    const fixture = load('task-snapshot.json')
    const workflowRun = '22222222-2222-4222-8222-222222222222'
    const workflowAttempt = 'attempt-71858412b63fba672cacaadc'
    const scoutAttempt = 'attempt-c57a0444e6a9d62629cde9e1'
    const workflowRow = structuredClone(fixture.tasks.find((row: { attemptId: string }) => row.attemptId === workflowAttempt))
    const scoutRow = structuredClone(fixture.tasks.find((row: { attemptId: string }) => row.attemptId === scoutAttempt))
    delete scoutRow.childId
    workflowRow.children = [scoutRow]
    const { observer, hooks } = observerWithBridge({
      readTasks: () => ({ ok: true, data: {
        sessionId: 'sess-fixture-0001', instanceId: 'rotom-instance', scope: { kind: 'session' }, complete: true, revision: 1,
        tasks: [workflowRow]
      } })
    })
    hooks().onInstance('rotom-instance', capabilities())
    await vi.waitFor(() => expect(observer.tasks.task(workflowRun, scoutAttempt)).toMatchObject({
      runId: workflowRun, parentId: workflowRun, kind: 'step', childId: workflowRun, state: 'running'
    }))
    observer.observe({
      type: 'extension_ui_request', method: 'setWidget', widgetKey: 'subagent-async',
      widgetLines: ['PI_SUBAGENT_ASYNC_JSON:' + JSON.stringify({
        kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 2,
        runs: [{
          id: workflowRun, kind: 'workflow', label: 'Recon', state: 'running',
          children: [{ id: workflowRun, kind: 'step', childId: 'wf-scout', label: 'Recon', state: 'complete' }]
        }]
      })]
    })
    const promoted = observer.tasks.task(workflowRun, scoutAttempt)
    expect(promoted).toMatchObject({
      runId: workflowRun, attemptId: scoutAttempt, parentId: workflowRun, childId: 'wf-scout',
      kind: 'step', state: 'complete', evidence: 'confirmed'
    })
    expect(observer.tasks.task(workflowRun, 'wf-scout')).toBeUndefined()
    expect(observer.tasks.task(workflowRun, workflowAttempt)).toMatchObject({
      kind: 'workflow', state: 'running', evidence: 'confirmed'
    })
    expect(observer.tasks.snapshot().tasks).toHaveLength(2)
    observer.dispose()
  })

  it('stops only the confirmed top-level task from the candidate snapshot', async () => {
    const snapshot = load('task-snapshot.json')
    const { observer, requests, hooks } = observerWithBridge({
      readTasks: () => ({ ok: true, data: snapshot }),
      stop: () => ({ ok: true, data: { status: 'stopping' } })
    })
    hooks().onInstance('rotom-instance', capabilities())
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    await expect(observer.stop('11111111-1111-4111-8111-111111111111')).resolves.toMatchObject({ status: 'requested' })
    expect(requests.find((request) => request.op === 'stop')?.params).toEqual({ id: '11111111-1111-4111-8111-111111111111' })
    // The workflow and its steps advertise canStop=false; the observer refuses them before the bridge.
    await expect(observer.stop('22222222-2222-4222-8222-222222222222')).resolves.toMatchObject({ status: 'unavailable' })
  })

  it('carries model attempts and the negotiated stop identity through the real bridge', async () => {
    const snapshot = structuredClone(load('task-snapshot.json'))
    snapshot.tasks[0].prompt = 'SECRET prompt'
    snapshot.tasks[0].model = 'requested/model-x'
    snapshot.tasks[0].attemptedModels = ['requested/model-x']
    const capabilitiesData = load('rpc-capabilities.json')
    const stopCalls: unknown[] = []
    const factory = await loadBridgeFactory()
    const dir = mkdtempSync(join(tmpdir(), 'rotom-dual-bridge-'))
    const sessionId = snapshot.sessionId as string
    const handlers = new Map<string, (value: unknown) => void>()
    const hooks: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {}
    const emit = (name: string, value: unknown) => handlers.get(name)?.(value)
    let channel: PiBridgeChannel | undefined
    try {
      channel = await PiBridgeChannel.create(sessionId, { dir })
      const observer = new PiSessionObserver({ now: () => 10_000, providerId: 'rotom' })
      observer.attachBridge(channel)
      observer.bind({ sessionId, runId: 'run-fixture' })
      handlers.set('subagents:rpc:v1:request', (request: unknown) => {
        const row = request as { requestId: string; method: string; params: unknown }
        if (row.method === 'stop') stopCalls.push(row.params)
        emit('subagents:rpc:v1:reply:' + row.requestId, {
          version: 1, success: true, requestId: row.requestId,
          data: row.method === 'ping' ? capabilitiesData : row.method === 'stop' ? { status: 'stopping' } : snapshot
        })
      })
      vi.stubEnv('SCRY_PI_BRIDGE_DIR', channel.env.SCRY_PI_BRIDGE_DIR!)
      vi.stubEnv('SCRY_PI_BRIDGE_NONCE', channel.nonce)
      factory({
        on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => { hooks[name] = handler },
        events: {
          emit,
          on: (name: string, handler: (value: unknown) => void) => {
            handlers.set(name, handler)
            return () => handlers.delete(name)
          }
        }
      })
      await hooks.session_start!({}, {
        sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
        ui: { setStatus: (key: string, value: string) => {
          channel!.accept({ type: 'extension_ui_request', method: 'setStatus', statusKey: key, statusText: value })
        } }
      })
      await vi.waitFor(() => expect(observer.sessionWork().tasks).toHaveLength(4), { timeout: 5_000 })
      const workerId = '11111111-1111-4111-8111-111111111111'
      const workerAttempt = 'attempt-bdb7fb91db145a112f79ddf4'
      expect(observer.tasks.task(workerId, workerAttempt)).toMatchObject({
        usageCoverage: 'complete',
        modelAttempts: [
          { model: 'fixture/model-a', success: false, error: 'reported', usageCoverage: 'complete' },
          { model: 'fixture/model-b', success: true, usageCoverage: 'complete' }
        ]
      })
      const work = observer.sessionWork()
      expect(work).toMatchObject({ providerId: 'rotom', phase: 'working' })
      const workflow = work.tasks.find((task) => task.taskId === '22222222-2222-4222-8222-222222222222' && task.attemptId === 'attempt-71858412b63fba672cacaadc')
      expect(workflow?.modelAttempts).toBeUndefined()
      expect(workflow?.usageCoverage).toBeUndefined()
      expect(work.tasks.find((task) => task.taskId === workerId)?.modelAttempts).toHaveLength(2)
      emit('subagent:async-complete', {
        runId: '22222222-2222-4222-8222-222222222222', attemptId: 'attempt-c57a0444e6a9d62629cde9e1', state: 'complete',
        displayTitle: 'Recon done', agentName: 'scout',
        modelAttempts: [{ model: 'fixture/model-a', success: true, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } }]
      })
      await vi.waitFor(() => expect(observer.tasks.task('22222222-2222-4222-8222-222222222222', 'attempt-c57a0444e6a9d62629cde9e1'))
        .toMatchObject({ kind: 'step', state: 'complete', label: 'Recon done', parentId: '22222222-2222-4222-8222-222222222222', childId: 'wf-scout' }))
      expect(observer.tasks.task('22222222-2222-4222-8222-222222222222', 'attempt-c57a0444e6a9d62629cde9e1')?.modelAttempts)
        .toEqual([expect.objectContaining({ model: 'fixture/model-a', success: true })])
      emit('subagent:async-started', {
        runId: 'explicit-step', attemptId: 'att-explicit', mode: 'step', state: 'running', agent: 'step worker'
      })
      await vi.waitFor(() => expect(observer.tasks.task('explicit-step', 'att-explicit'))
        .toMatchObject({ kind: 'step', state: 'running' }))
      const json = JSON.stringify([work, observer.tasks.wire(sessionId), observer.tasks.snapshot()])
      expect(json).not.toContain('SECRET prompt')
      expect(json).not.toContain('requested/model-x')
      expect(json).not.toMatch(/totalTokens|totalCost|usageTotal/)
      await expect(observer.stop(workerId, { attemptId: workerAttempt })).resolves.toMatchObject({ status: 'requested' })
      const scoped = capabilitiesData.capabilities.stopAttempt?.version === 1
      expect(stopCalls).toEqual([scoped ? { id: workerId, attemptId: workerAttempt } : { id: workerId }])
      expect(observer.tasks.task(workerId, workerAttempt)?.state).toBe('running')
    } finally {
      await hooks.session_shutdown?.({}, {})
      await channel?.dispose()
      vi.unstubAllEnvs()
      rmSync(dir, { force: true, recursive: true })
    }
  })

  it('keeps old snapshots and receipts without new fields as missing evidence', async () => {
    const snapshot = structuredClone(load('task-snapshot.json'))
    snapshot.deliveries = []
    for (const task of snapshot.tasks) {
      delete task.displayTitle
      delete task.agentName
      delete task.modelAttempts
    }
    const oldAccepted = structuredClone(load('delivery-ledger.json').event.data)
    delete oldAccepted.receiptId
    delete oldAccepted.nativeTurnId
    const { observer, hooks } = observerWithBridge({ readTasks: () => ({ ok: true, data: snapshot }) })
    hooks().onInstance('legacy-instance', capabilities())
    await tick()
    const workerId = '11111111-1111-4111-8111-111111111111'
    const worker = observer.tasks.task(workerId, 'attempt-bdb7fb91db145a112f79ddf4')
    expect(worker).toMatchObject({ label: 'worker', state: 'running', canInspect: true, canStop: true })
    expect(worker?.modelAttempts).toBeUndefined()
    expect(worker?.usageCoverage).toBeUndefined()
    const step = observer.tasks.task('22222222-2222-4222-8222-222222222222', 'attempt-c57a0444e6a9d62629cde9e1')
    expect(step).toMatchObject({ label: 'Recon' })
    expect(step?.modelAttempts).toBeUndefined()
    expect(step?.usageCoverage).toBeUndefined()
    hooks().onFrame({ type: 'delivery', delivery: oldAccepted })
    expect(observer.tasks.snapshot().deliveries).toEqual([
      expect.objectContaining({ deliveryId: oldAccepted.deliveryId, owner: 'native', phase: 'accepted' })
    ])
    expect(observer.tasks.snapshot().deliveries[0]).not.toHaveProperty('receiptId')
    expect(observer.tasks.snapshot().deliveries[0]).not.toHaveProperty('nativeTurnId')
    expect(JSON.stringify(observer.sessionWork())).not.toMatch(/modelAttempts|usageCoverage/)
  })

  it('does not turn requested models or default placeholders into actual attempts', async () => {
    const snapshot = structuredClone(load('task-snapshot.json'))
    const worker = snapshot.tasks.find((task: { kind: string }) => task.kind === 'subagent')
    delete worker.modelAttempts
    worker.model = 'requested/model-x'
    worker.attemptedModels = ['requested/model-x', 'requested/model-y']
    const builder = snapshot.tasks.find((task: { childId?: string }) => task.childId === 'wf-builder')
    builder.modelAttempts = [{ model: 'default', success: true, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 } }]
    const { observer, hooks } = observerWithBridge({ readTasks: () => ({ ok: true, data: snapshot }) })
    hooks().onInstance('rotom-instance', capabilities())
    await tick()
    expect(observer.tasks.task('11111111-1111-4111-8111-111111111111', 'attempt-bdb7fb91db145a112f79ddf4')?.modelAttempts).toBeUndefined()
    expect(observer.tasks.task('22222222-2222-4222-8222-222222222222', 'attempt-cf0f29bc220bfef18372291d')).toMatchObject({
      usageCoverage: 'unavailable',
      modelAttempts: [{ success: true, usageCoverage: 'unavailable' }]
    })
    const builderTask = observer.tasks.task('22222222-2222-4222-8222-222222222222', 'attempt-cf0f29bc220bfef18372291d')
    expect(builderTask?.modelAttempts?.[0]).not.toHaveProperty('model')
    expect(builderTask?.modelAttempts?.[0]).not.toHaveProperty('usage')
    expect(JSON.stringify([observer.tasks.snapshot(), observer.tasks.wire(snapshot.sessionId), observer.sessionWork()]))
      .not.toContain('requested/model-x')
  })

  it('links native notifications to fixture attempts without host wakes and keeps unlinked ones private', async () => {
    const snapshot = structuredClone(load('task-snapshot.json'))
    snapshot.tasks = snapshot.tasks.filter((task: { kind: string }) => task.kind === 'subagent')
    snapshot.deliveries = []
    const delivery = structuredClone(load('delivery-ledger.json').event.data)
    const { observer, wakes, hooks } = observerWithBridge({ readTasks: () => ({ ok: true, data: snapshot }) })
    hooks().onInstance('rotom-instance', capabilities())
    await tick()
    const workerId = '11111111-1111-4111-8111-111111111111'
    const workerAttempt = 'attempt-bdb7fb91db145a112f79ddf4'
    observer.observe({ type: 'agent_settled' })
    hooks().onFrame({ type: 'delivery', delivery })
    await tick()
    expect(observer.tasks.task(workerId, workerAttempt)).toMatchObject({ state: 'running' })
    expect(observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'subagent-notify', content: 'SECRET raw diagnostics',
      details: { members: [{ runId: workerId, attemptId: workerAttempt, state: 'complete' }] }
    } })).toBe('private')
    expect(observer.tasks.task(workerId, workerAttempt)).toMatchObject({ state: 'complete' })
    expect(observer.tasks.snapshot().deliveries).toEqual([
      expect.objectContaining({ deliveryId: delivery.deliveryId, phase: 'accepted', receiptId: delivery.receiptId, nativeTurnId: delivery.nativeTurnId })
    ])
    expect(wakes).toEqual([])
    expect(observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'subagent-notify', content: 'Unlinked child finished'
    } })).toBe('private')
    expect(JSON.stringify([observer.sessionWork(), observer.tasks.wire(snapshot.sessionId), observer.tasks.snapshot()]))
      .not.toContain('SECRET raw diagnostics')
  })

  it('keeps mixed real-protocol notification items linked only to the named fixture attempt', async () => {
    const snapshot = structuredClone(load('task-snapshot.json'))
    const { observer, wakes, hooks, unlinked } = observerWithBridge({ readTasks: () => ({ ok: true, data: snapshot }) })
    hooks().onInstance('rotom-instance', capabilities())
    await tick()
    const workerId = '11111111-1111-4111-8111-111111111111'
    const workerAttempt = 'attempt-bdb7fb91db145a112f79ddf4'
    observer.observe({ type: 'agent_settled' })
    expect(observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'subagent-notify', content: 'SECRET raw diagnostics',
      details: { items: [
        { agent: 'worker', status: 'completed', runId: workerId, attemptId: workerAttempt },
        { agent: 'ghost', status: 'failed', runId: 'ghost-never-reported', attemptId: 'ghost-attempt' }
      ] }
    } })).toBe('private')
    expect(observer.tasks.task(workerId, workerAttempt)).toMatchObject({ state: 'complete' })
    expect(unlinked).toEqual([{ category: 'unmatched', count: 1, at: 10_000 }])
    expect(observer.tasks.snapshot().tasks).toHaveLength(4)
    expect(wakes).toEqual([])
    expect(JSON.stringify([observer.sessionWork(), observer.tasks.wire(snapshot.sessionId), observer.tasks.snapshot()]))
      .not.toMatch(/SECRET|ghost-never-reported|ghost-attempt/)
    observer.dispose()
  })

  it('keeps command lifecycles separate from fixture worker failures', () => {
    const observer = new PiSessionObserver({ now: () => 10_000, providerId: 'rotom' })
    const wakes: number[] = []
    observer.bind({ sessionId: 'sess-fixture-0001', runId: 'run-fixture', onWake: () => wakes.push(1) })
    observer.tasks.applySnapshot({
      generatedAt: 1, omittedRuns: 0, runs: [{
        id: '11111111-1111-4111-8111-111111111111', attemptId: 'attempt-bdb7fb91db145a112f79ddf4',
        kind: 'subagent', label: 'worker', state: 'running'
      }]
    }, 1, { source: 'bridge', complete: true, scope: { kind: 'session' } })
    const start = { type: 'tool_execution_start', toolCallId: 'call-cmd', toolName: 'bash', args: { command: 'npm run build --token SECRET' } }
    observer.observe(start)
    observer.observe({ type: 'tool_execution_end', toolCallId: 'call-cmd', toolName: 'bash', result: { details: { job: { id: 'job7', state: 'running' } } } })
    observer.observe({ type: 'agent_settled' })
    expect(observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job', details: { headline: 'job7 completed', error: false }
    } })).toBe('private')
    expect(observer.tasks.task('job7', 'job:call-cmd')).toMatchObject({ state: 'running', evidence: 'unconfirmed' })
    expect(observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job',
      details: { toolCallId: 'call-cmd', job: { id: 'job7', state: 'exited', exitCode: 0, elapsed: '12s' } }
    } })).toBe('private')
    expect(observer.tasks.task('job7', 'job:call-cmd')).toMatchObject({ state: 'complete', exitCode: 0, elapsed: '12s' })
    observer.observe({ type: 'tool_execution_start', toolCallId: 'call-fail', toolName: 'bash', args: { command: 'false' } })
    observer.observe({ type: 'tool_execution_end', toolCallId: 'call-fail', toolName: 'bash', result: { details: { job: { id: 'job8', state: 'running' } } } })
    observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job',
      details: { toolCallId: 'call-fail', job: { id: 'job8', state: 'failed', exitCode: 1 } }
    } })
    expect(observer.tasks.task('job8', 'job:call-fail')).toMatchObject({ state: 'failed', exitCode: 1 })
    expect(observer.tasks.task('11111111-1111-4111-8111-111111111111', 'attempt-bdb7fb91db145a112f79ddf4'))
      .toMatchObject({ state: 'running', evidence: 'confirmed' })
    expect(wakes).toEqual([])
    expect(JSON.stringify([observer.sessionWork(), observer.tasks.wire('sess-fixture-0001')]))
      .not.toContain('SECRET')
    observer.dispose()
  })
})
