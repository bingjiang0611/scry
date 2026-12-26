import { describe, expect, it } from 'vitest'
import type { BackgroundWork } from '../../shared/background-work'
import { PiSessionObserver } from './pi-session-observer'
import { PiTaskState, type AsyncSnapshot, type PiTaskRunState } from './pi-task-state'

const PREFIX = 'PI_SUBAGENT_ASYNC_JSON:'

function node(id: string, state: PiTaskRunState, label = id) {
  return { id, kind: 'subagent' as const, label, state }
}

function snapshot(runs: AsyncSnapshot['runs'], generatedAt = 1): AsyncSnapshot {
  return { generatedAt, runs, omittedRuns: 0 }
}

function widget(runs: Array<{ id: string; state: string }>, generatedAt = 1) {
  return {
    type: 'extension_ui_request', method: 'setWidget', widgetKey: 'subagent-async',
    widgetLines: [PREFIX + JSON.stringify({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt,
      caps: { maxRuns: 20 }, omitted: { runs: 0, children: 0, byteLimitExceeded: false },
      runs: runs.map((run) => ({ ...run, kind: 'subagent', label: run.id }))
    })]
  }
}

function bridgeOptions(bridgeRevision: number, instanceId = 'i1') {
  return {
    source: 'bridge' as const, complete: true, bridgeRevision,
    scope: { kind: 'session' as const }, instanceId
  }
}

describe('Pi task background work evidence clock', () => {
  it('projects lastEventAt from task evidence rather than the projection clock', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([node('a', 'running')], 100), 100)
    const first = state.backgroundWork(5_000, 'working')
    expect(first).toMatchObject({ lastEventAt: 100, phase: 'working', quiet: false })

    // Polling the same unchanged state later is not evidence and must not move the clock
    // or manufacture a new view revision.
    const repeated = state.backgroundWork(9_000, 'working')
    expect(repeated).toEqual(first)

    state.applyTaskEvent({ type: 'started', runId: 'a', attemptId: 'a', state: 'paused', at: 150 })
    const next = state.backgroundWork(100_000, 'working')
    expect(next.lastEventAt).toBe(150)
    expect(next.revision ?? 0).toBeGreaterThan(first.revision ?? 0)
  })

  it('treats a widget clear and process loss as evidence at their own boundary time', () => {
    const cleared = new PiTaskState()
    cleared.applySnapshot(snapshot([node('a', 'running')], 100), 100)
    cleared.clearWidget(240)
    const clearedWork = cleared.backgroundWork(5_000, 'waiting')
    expect(clearedWork.lastEventAt).toBe(240)
    expect(clearedWork.tasks[0]).toMatchObject({ taskId: 'a', state: 'running', status: 'unconfirmed' })

    const lost = new PiTaskState()
    lost.applySnapshot(snapshot([node('a', 'running')], 100), 100)
    lost.applyCapabilities([{ runId: 'a', attemptId: 'a', canInspect: true, canStop: true }])
    const beforeLoss = lost.revision
    lost.lose(350)
    const lostWork = lost.backgroundWork(9_000, 'waiting')
    expect(lost.revision).toBeGreaterThan(beforeLoss)
    expect(Number.isSafeInteger(lost.revision)).toBe(true)
    expect(lostWork).toMatchObject({ lastEventAt: 350, phase: 'inactive', quiet: false })
    expect(lostWork.tasks[0]).toMatchObject({ taskId: 'a', state: 'lost', canInspect: false, canStop: false })
    expect(lostWork.tasks[0]?.status).toBeUndefined()
  })

  it('includes command job evidence and keeps projection time out of idle polls', () => {
    const state = new PiTaskState()
    expect(state.observeCommand({
      type: 'tool_execution_end', toolName: 'job_start', toolCallId: 'call-1',
      result: { details: { job: { id: 'job1', state: 'running' } } }
    }, 'run-1', 120)).toBe(true)
    const work = state.backgroundWork(8_000, 'working')
    expect(work.lastEventAt).toBe(120)
    expect(work.tasks[0]).toMatchObject({ taskId: 'job1', state: 'running', kind: 'command' })
    expect(state.backgroundWork(12_000, 'working')).toEqual(work)
  })

  it('does not invent quiet or failure from elapsed projection time', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([node('a', 'running')], 100), 100)
    state.applyCapabilities([{ runId: 'a', attemptId: 'a', canInspect: true, canStop: true }])
    const work = state.backgroundWork(24 * 60 * 60_000, 'working')
    expect(work).toMatchObject({ quiet: false, phase: 'working', lastEventAt: 100 })
    expect(state.task('a')).toMatchObject({ state: 'running', evidence: 'confirmed', canStop: true })
  })

  it('keeps observer background work on evidence time across status and widget-only frames', () => {
    let now = 100
    const observer = new PiSessionObserver({ now: () => now, providerId: 'rotom' })
    const works: BackgroundWork[] = []
    observer.bind({ sessionId: 's', runId: 'run-1', onTasks: (work) => works.push(work) })
    observer.observe(widget([{ id: 'a', state: 'running' }], 1))
    expect(works.at(-1)).toMatchObject({ lastEventAt: 100, providerId: 'rotom' })

    // A UI-only status frame at a later projection time reports the same evidence clock.
    now = 5_000
    observer.observe({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'build', statusText: 'working' })
    expect(works.at(-1)).toMatchObject({
      lastEventAt: 100, quiet: false, ui: { statuses: [{ key: 'build', text: 'working' }] }
    })
    now = 6_000
    observer.observe({ type: 'extension_ui_request', method: 'setWidget', widgetKey: 'todo', widgetLines: ['tick'] })
    expect(works.at(-1)?.lastEventAt).toBe(100)

    // A new widget snapshot is new evidence observed at 7000.
    now = 7_000
    observer.observe(widget([{ id: 'a', state: 'running' }], 2))
    expect(works.at(-1)?.lastEventAt).toBe(7_000)
    // An explicit projection call cannot move the evidence clock either.
    expect(observer.backgroundWork(9_000).lastEventAt).toBe(7_000)

    observer.dispose(8_000)
    expect(works.at(-1)).toMatchObject({ lastEventAt: 8_000, phase: 'inactive' })
    expect(observer.backgroundWork(15_000).lastEventAt).toBe(8_000)
  })
})

describe('Pi task view revision under external bridge revisions', () => {
  it('does not let a huge external bridge revision stall local bumps or overflow on loss', () => {
    const state = new PiTaskState()
    const huge = Number.MAX_SAFE_INTEGER
    state.applySnapshot(snapshot([node('a', 'running')], 1), 1, bridgeOptions(huge))
    const base = state.revision
    expect(Number.isSafeInteger(base)).toBe(true)
    expect(base).toBeLessThan(huge)

    state.applyTaskEvent({ type: 'started', runId: 'b', attemptId: 'b1', at: 2 })
    const first = state.revision
    expect(Number.isSafeInteger(first)).toBe(true)
    expect(first).toBeGreaterThan(base)

    state.applyTaskEvent({ type: 'terminal', runId: 'b', attemptId: 'b1', state: 'complete', at: 3 })
    const second = state.revision
    expect(Number.isSafeInteger(second)).toBe(true)
    expect(second).toBeGreaterThan(first)

    state.lose(4)
    const lost = state.revision
    expect(Number.isSafeInteger(lost)).toBe(true)
    expect(lost).toBeGreaterThan(second)
    expect(state.snapshot().revision).toBe(lost)
    expect(state.snapshot().tasks.find((task) => task.runId === 'a')).toMatchObject({
      evidence: 'lost', revision: lost, lastEvidenceAt: 4
    })
    const work = state.backgroundWork(20_000, 'waiting')
    expect(work).toMatchObject({ revision: lost, lastEventAt: 4, phase: 'inactive' })

    // Loss is a freeze, not a counter that keeps overflowing or accepting more evidence.
    expect(state.applyTaskEvent({ type: 'started', runId: 'c', attemptId: 'c1', at: 5 })).toBeUndefined()
    expect(state.revision).toBe(lost)
  })

  it('keeps external revision ordering per instance and scope without seeding the local counter', () => {
    const state = new PiTaskState()
    const huge = Number.MAX_SAFE_INTEGER
    state.applySnapshot(snapshot([node('a', 'running')], 1), 1, bridgeOptions(huge))
    const base = state.revision
    expect(base).toBeLessThan(huge)

    // A stale external revision in the same instance/scope is still rejected.
    expect(state.applySnapshot(snapshot([node('a', 'complete')], 2), 2, bridgeOptions(huge - 2))).toBeUndefined()
    expect(state.task('a')?.state).toBe('running')
    expect(state.revision).toBe(base)

    // Another scope has its own revision stream and still advances the local view revision.
    expect(state.applySnapshot(snapshot([node('a', 'complete')], 3), 3, {
      source: 'bridge', complete: true, bridgeRevision: 1,
      scope: { kind: 'task', runId: 'a' }, instanceId: 'i1'
    })).toBeDefined()
    const afterScope = state.revision
    expect(afterScope).toBeGreaterThan(base)
    expect(state.task('a')?.state).toBe('complete')

    // A reloaded instance starts a new generation without jumping to the old huge revision.
    expect(state.applySnapshot(snapshot([node('b', 'running')], 1), 4, bridgeOptions(1, 'i2'))).toBeDefined()
    const afterReload = state.revision
    expect(afterReload).toBeGreaterThan(afterScope)
    expect(afterReload).toBeLessThan(huge)
  })

  it('ignores unsafe external revisions while local bumps keep advancing', () => {
    const state = new PiTaskState()
    const huge = Number.MAX_SAFE_INTEGER
    state.applySnapshot(snapshot([node('a', 'running')], 1), 1, bridgeOptions(huge + 100))
    const base = state.revision
    expect(Number.isSafeInteger(base)).toBe(true)
    expect(base).toBeLessThan(huge)
    state.applyTaskEvent({ type: 'started', runId: 'b', attemptId: 'b1', at: 2 })
    expect(Number.isSafeInteger(state.revision)).toBe(true)
    expect(state.revision).toBeGreaterThan(base)
  })

  it('keeps observer updates and loss safe after a bridge snapshot with a near-maximum revision', async () => {
    const huge = Number.MAX_SAFE_INTEGER
    let hooks: { onFrame?: (frame: unknown) => void } | undefined
    const observer = new PiSessionObserver({ now: () => 100 })
    observer.attachBridge({
      handoff: (value: { onFrame?: (frame: unknown) => void }) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async () => ({ ok: true, data: {
        sessionId: 's', instanceId: 'i1', scope: { kind: 'session' }, complete: true, revision: huge,
        tasks: [{
          runId: 'a', attemptId: 'a1', kind: 'subagent', displayTitle: 'worker', state: 'running',
          canInspect: true, canStop: true
        }]
      } })
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    await observer.refreshBackgroundWork()
    const base = observer.tasks.revision
    expect(Number.isSafeInteger(base)).toBe(true)
    expect(base).toBeLessThan(huge)

    hooks?.onFrame?.({ type: 'task', event: 'started', task: {
      runId: 'b', attemptId: 'b1', kind: 'subagent', displayTitle: 'second', state: 'running'
    } })
    const started = observer.tasks.revision
    expect(Number.isSafeInteger(started)).toBe(true)
    expect(started).toBeGreaterThan(base)
    hooks?.onFrame?.({ type: 'task', event: 'terminal', task: {
      runId: 'b', attemptId: 'b1', kind: 'subagent', displayTitle: 'second', state: 'complete'
    } })
    const terminal = observer.tasks.revision
    expect(Number.isSafeInteger(terminal)).toBe(true)
    expect(terminal).toBeGreaterThan(started)

    observer.dispose(200)
    expect(Number.isSafeInteger(observer.tasks.revision)).toBe(true)
    expect(observer.tasks.revision).toBeGreaterThan(terminal)
    const work = observer.backgroundWork(9_000)
    expect(work).toMatchObject({ lastEventAt: 200, phase: 'inactive', quiet: false })
    expect(work.tasks.find((task) => task.taskId === 'a')).toMatchObject({ state: 'lost', canStop: false })
  })
})
