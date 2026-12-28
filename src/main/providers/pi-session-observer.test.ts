import { describe, expect, it, vi } from 'vitest'
import { boundedInspectText, PiSessionObserver, type PiWakeDecision } from './pi-session-observer'
import type { PiBridgeReply } from './pi-bridge'
import type { TraceEvent } from '../../shared/trace'

const PREFIX = 'PI_SUBAGENT_ASYNC_JSON:'
const HOST_CAPS = {
  snapshot: false, inspect: false, resultDelivery: true, stop: false, status: false, liveness: true, hostDelivery: true
}

function widget(runs: Array<{ id: string; state: string; kind?: string; attemptId?: string }>, generatedAt = 1, omittedRuns = 0) {
  return {
    type: 'extension_ui_request', method: 'setWidget', widgetKey: 'subagent-async',
    widgetLines: [PREFIX + JSON.stringify({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt,
      caps: { maxRuns: 20 }, omitted: { runs: omittedRuns, children: 0, byteLimitExceeded: false },
      runs: runs.map((run) => ({ ...run, kind: run.kind ?? 'subagent', label: run.id }))
    })]
  }
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

function bound() {
  const wakes: PiWakeDecision[] = []
  const views: unknown[] = []
  const events: TraceEvent[] = []
  const observer = new PiSessionObserver({ now: () => 100 })
  observer.bind({
    sessionId: 'native-s', runId: 'run-1',
    emit: (event) => events.push(event),
    onWake: (wake) => wakes.push(wake),
    onView: (view) => views.push(view)
  })
  return { observer, wakes, views, events }
}

describe('Pi bridge control target identity', () => {
  function controls(rows: Array<Record<string, unknown>>, reply?: PiBridgeReply) {
    const observer = new PiSessionObserver({ providerId: 'rotom' })
    const sent: Array<{ op: string; params: Record<string, unknown> }> = []
    let instanceId: string | undefined
    let hooks!: {
      onInstance: (id: string, caps: typeof HOST_CAPS & { stopAttempt?: boolean }) => void
      onFrame: (frame: { type: 'gone' }) => void
    }
    const ready = (id: string, stopAttempt = true) => {
      instanceId = id
      hooks.onInstance(id, { ...HOST_CAPS, stop: true, stopAttempt })
    }
    let revision = 0
    observer.attachBridge({
      handoff(value: typeof hooks) { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async (op: string, params: Record<string, unknown>) => {
        if (op === 'readTasks') return { ok: true, data: {
          sessionId: 's', instanceId, complete: true, revision: ++revision,
          tasks: rows.map((row) => ({
            runId: 'r', kind: 'subagent', state: 'running', canStop: true, canInspect: true, ...row
          }))
        } }
        sent.push({ op, params })
        if (op === 'stop' && reply) return reply
        return { ok: true, data: { status: 'stopping' } }
      }
    } as never)
    observer.bind({ sessionId: 's', runId: 'foreground' })
    return { observer, sent, ready, shutdown: () => hooks.onFrame({ type: 'gone' }) }
  }

  it('requires a current unambiguous root and an explicit attempt even with precise stop support', async () => {
    const { observer, sent, ready } = controls([
      { attemptId: 'one' }, { attemptId: 'two' },
      { runId: 'unknown', kind: undefined, attemptId: 'a' },
      { runId: 'workflow', kind: 'workflow', attemptId: 'b' },
      { runId: 'step', kind: 'step', attemptId: 'c' },
      { runId: 'child', parentId: 'workflow', attemptId: 'd' },
      { runId: 'placeholder', attemptId: 'placeholder' },
      { runId: 'missing' },
      { runId: 'denied', attemptId: 'e', canStop: false }
    ])
    try {
      ready('first')
      const work = await observer.refreshBackgroundWork()
      expect(work.tasks).toHaveLength(9)
      for (const task of work.tasks) {
        expect(task.canStop).toBe(false)
        expect(await observer.stop(task.taskId, { attemptId: task.attemptId })).toMatchObject({ status: 'unavailable' })
      }
      expect(sent).toEqual([])
    } finally { observer.dispose() }
  })

  it('never falls back to a bare run after a lost stop reply, reload, or downgrade', async () => {
    const attemptId = 'attempt-0123456789abcdef01234567'
    const { observer, sent, ready, shutdown } = controls([{ attemptId }], {
      ok: false, error: { code: 'timeout', message: 'timeout' }
    })
    try {
      ready('first')
      await observer.refreshBackgroundWork()
      expect(await observer.stop('r', { attemptId: 'wrong' })).toMatchObject({ status: 'rejected' })
      expect(await observer.stop('r', { attemptId })).toMatchObject({ status: 'unknown' })
      expect(observer.tasks.task('r', attemptId)?.state).toBe('running')
      ready('second')
      expect(observer.backgroundWork().taskStop).toBe('unavailable')
      expect(await observer.stop('r', { attemptId })).toMatchObject({ status: 'unavailable' })
      await observer.refreshBackgroundWork()
      ready('second', false)
      expect(await observer.stop('r', { attemptId })).toMatchObject({ status: 'unavailable' })
      await observer.refreshBackgroundWork()
      shutdown()
      expect(observer.backgroundWork().taskStop).toBe('unavailable')
      expect(await observer.stop('r', { attemptId })).toMatchObject({ status: 'unavailable' })
      expect(sent).toEqual([{ op: 'stop', params: { id: 'r', attemptId } }])
    } finally { observer.dispose() }
  })

  it('never attributes a conflicting stop acknowledgement to the selected attempt', async () => {
    const { observer, sent, ready } = controls([{ attemptId: 'current' }], {
      ok: true, data: { runId: 'r', attemptId: 'other', state: 'stopping' }
    })
    try {
      ready('first')
      await observer.refreshBackgroundWork()
      expect(await observer.stop('r')).toMatchObject({ status: 'unknown' })
      expect(sent).toEqual([{ op: 'stop', params: { id: 'r', attemptId: 'current' } }])
      expect(observer.tasks.task('r', 'current')).toMatchObject({ state: 'running', canStop: true })
    } finally { observer.dispose() }
  })

  it('withholds and rejects both ambiguous attempts until a complete snapshot proves a unique target', async () => {
    const rows = [{ attemptId: 'first' }, { attemptId: 'second', childId: 'r' }]
    const { observer, sent } = controls(rows)
    try {
      const work = await observer.refreshBackgroundWork()
      for (const { attemptId } of rows) {
        expect.soft(await observer.stop('r', { attemptId })).toMatchObject({ status: 'unavailable' })
        expect.soft(await observer.inspect('r', { attemptId })).toMatchObject({ ok: false, code: 'unavailable' })
      }
      expect(sent).toEqual([])
      expect(work.taskStop).toBe('unavailable')
      for (const task of [...work.tasks, ...observer.tasks.wire('s').tasks]) {
        expect(task).toMatchObject({ canStop: false, canInspect: false })
      }
      rows.shift()
      await observer.refreshBackgroundWork()
      expect(await observer.stop('r', { attemptId: 'first' })).toMatchObject({ status: 'unavailable' })
      expect(await observer.inspect('r', { attemptId: 'second' })).toMatchObject({ ok: true })
      expect(await observer.stop('r', { attemptId: 'second' })).toMatchObject({ status: 'requested' })
      expect(sent).toEqual([{ op: 'inspect', params: { id: 'r' } }, { op: 'stop', params: { id: 'r' } }])
    } finally { observer.dispose() }
  })

  it('separates named children from their parent and rejects only the repeated child target', async () => {
    const { observer, sent } = controls([
      { attemptId: 'parent' },
      { attemptId: 'c1', childId: 'shared', parentId: 'r', kind: 'step' },
      { attemptId: 'c2', childId: 'shared', parentId: 'r', kind: 'step' },
      { attemptId: 'c3', childId: 'unique', parentId: 'r', kind: 'step' }
    ])
    try {
      await observer.refreshBackgroundWork()
      for (const attemptId of ['c1', 'c2']) {
        expect(await observer.inspect('r', { attemptId, childId: 'shared' })).toMatchObject({ ok: false })
      }
      expect(await observer.inspect('r', { attemptId: 'c3' })).toMatchObject({ ok: true })
      expect(await observer.inspect('r', { childId: 'unique' })).toMatchObject({ ok: true })
      expect(await observer.inspect('r', { attemptId: 'parent' })).toMatchObject({ ok: true })
      expect(await observer.stop('r', { attemptId: 'parent' })).toMatchObject({ status: 'requested' })
      expect(sent).toEqual([
        { op: 'inspect', params: { id: 'r', childId: 'unique' } },
        { op: 'inspect', params: { id: 'r', childId: 'unique' } },
        { op: 'inspect', params: { id: 'r' } },
        { op: 'stop', params: { id: 'r' } }
      ])
    } finally { observer.dispose() }
  })

  it('rechecks a newly reported retry before sending a previously available control', async () => {
    const { observer, sent } = controls([{ attemptId: 'first' }])
    try {
      expect((await observer.refreshBackgroundWork()).tasks[0]).toMatchObject({ canStop: true, canInspect: true })
      observer.tasks.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'second', at: Date.now() })
      expect(await observer.stop('r', { attemptId: 'first' })).toMatchObject({ status: 'unavailable' })
      expect(await observer.inspect('r', { attemptId: 'first' })).toMatchObject({ ok: false })
      expect(observer.backgroundWork().taskStop).toBe('unavailable')
      expect(observer.tasks.wire('s').tasks[0]).toMatchObject({ canStop: false, canInspect: false })
      expect(sent).toEqual([])
    } finally { observer.dispose() }
  })

  it('keeps a competing retry outside the display window in the control decision', async () => {
    const { observer, sent } = controls([
      { attemptId: 'first', canInspect: false, canStop: false },
      ...Array.from({ length: 65 }, (_, i) => ({ runId: 'other-' + i, attemptId: 'a' + i })),
      { attemptId: 'second' }
    ])
    try {
      observer.tasks.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'first', at: 1 })
      const work = await observer.refreshBackgroundWork()
      expect(work.complete).toBe(false)
      expect(work.tasks.some((row) => row.attemptId === 'first')).toBe(false)
      expect(work.tasks.find((row) => row.attemptId === 'second')).toMatchObject({ canStop: false, canInspect: false })
      expect(await observer.stop('r', { attemptId: 'second' })).toMatchObject({ status: 'unavailable' })
      expect(await observer.inspect('r', { attemptId: 'second' })).toMatchObject({ ok: false })
      expect(sent).toEqual([])
    } finally { observer.dispose() }
  })
})

describe('Rotom terminal attempt recovery', () => {
  const task = (attemptId: string, state = 'running', runId = 'r') => ({
    runId, attemptId, state, kind: 'subagent', label: attemptId, canStop: state === 'running', canInspect: true
  })

  function fixture(providerId: 'rotom' | 'pi' = 'rotom') {
    let now = 100
    let instanceId = 'bridge'
    let revision = 0
    let full: Record<string, unknown>
    const reads: string[] = []
    const onRead = vi.fn()
    const wakes: PiWakeDecision[] = []
    const observer = new PiSessionObserver({ providerId, now: () => now })
    let hooks!: { onInstance: (id: string, caps: typeof HOST_CAPS) => void }
    const scoped: Record<string, unknown> = { tasks: [task('disk', 'complete')] }
    const reload = (next = 'reloaded') => {
      instanceId = next
      hooks.onInstance(instanceId, HOST_CAPS)
    }
    observer.attachBridge({
      handoff(value: typeof hooks) { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async (op: string, { id }: { id?: string }) => {
        if (op !== 'readTasks') throw new Error('expected a read')
        const data = {
          instanceId, sessionId: 's', revision: ++revision, complete: true,
          scope: id ? { kind: 'task', id } : { kind: 'session' }, ...(id ? scoped : full)
        }
        if (id) {
          reads.push(id)
          onRead()
        }
        return { ok: true, data }
      }
    } as never)
    observer.bind({ sessionId: 's', runId: 'foreground', onWake: wake => wakes.push(wake) })
    hooks.onInstance(instanceId, HOST_CAPS)
    const refresh = (tasks: Array<Record<string, unknown>>, extra = {}) => {
      now += 10
      full = { tasks, ...extra }
      return observer.refreshBackgroundWork()
    }
    return { observer, reads, onRead, wakes, scoped, reload, refresh }
  }

  it.each(['stopped', 'complete'])('confirms the exact omitted disk attempt as %s without granting controls or waking twice', async state => {
    const { observer, reads, wakes, scoped, refresh } = fixture()
    try {
      await refresh([task('memory')])
      await refresh([task('disk')])
      expect(reads).toEqual([])
      observer.observe({ type: 'agent_settled' })
      scoped.tasks = [{ ...task('disk', state), canStop: true, label: 'unexpected replacement' }]
      const deliveries = [{
        deliveryId: 'native', members: [{ runId: 'r', attemptId: 'disk' }], owner: 'native', phase: 'accepted', revision: 1
      }]
      const work = await refresh([task('memory', state)], { deliveries })
      expect(work.tasks).toHaveLength(2)
      expect(work.tasks.find(row => row.attemptId === 'disk')).toMatchObject({ state, canStop: false, canInspect: false })
      expect(observer.tasks.task('r', 'disk')).toMatchObject({ label: 'disk', evidence: 'confirmed' })
      await refresh([task('memory', state)], { deliveries })
      expect(reads).toEqual(['r'])
      expect(wakes).toEqual([])
      expect(observer.backgroundPinIds()).toEqual([])
    } finally { observer.dispose() }
  })

  it('deduplicates missing attempts and keeps the full read authoritative for every other row', async () => {
    const { observer, reads, scoped, refresh } = fixture()
    try {
      await refresh([task('disk'), task('another'), task('active')])
      scoped.tasks = [task('disk', 'failed')]
      await refresh([task('memory', 'complete'), task('active')])
      expect(reads).toEqual(['r'])
      expect(observer.tasks.task('r', 'disk')).toMatchObject({ state: 'failed', evidence: 'confirmed' })
      expect(observer.tasks.task('r', 'another')).toMatchObject({ state: 'running', evidence: 'unconfirmed' })
      expect(observer.tasks.task('r', 'active')).toMatchObject({ state: 'running', evidence: 'confirmed', canStop: true })
    } finally { observer.dispose() }
  })

  it('recovers an attempt already unconfirmed by a widget clear before the memory task ended', async () => {
    const { observer, reads, refresh } = fixture()
    try {
      await refresh([task('memory')])
      await refresh([task('disk')])
      observer.observe({ type: 'extension_ui_request', method: 'setWidget', widgetKey: 'subagent-async' })
      await refresh([task('memory')])
      expect(reads).toEqual([])
      await refresh([task('memory', 'complete')])
      expect(observer.tasks.task('r', 'disk')).toMatchObject({ state: 'complete', evidence: 'confirmed' })
      expect(reads).toEqual(['r'])
    } finally { observer.dispose() }
  })

  it('shares the existing per-read budget with recovery of wholly absent runs', async () => {
    const { observer, reads, refresh } = fixture()
    try {
      const ids = Array.from({ length: 10 }, (_, i) => 'run-' + i)
      await refresh([task('absent'), ...ids.map(id => task('disk', 'running', id))])
      await refresh(ids.map(id => task('memory', 'complete', id)))
      expect(reads).toHaveLength(8)
      expect(reads).toContain('r')
      expect(new Set(reads).size).toBe(8)
    } finally { observer.dispose() }
  })

  it('wakes once only for an explicitly host-accepted delivery of the recovered attempt', async () => {
    const { observer, wakes, refresh } = fixture()
    try {
      await refresh([task('disk')])
      observer.observe({ type: 'agent_settled' })
      const deliveries = [{
        deliveryId: 'host', members: [{ runId: 'r', attemptId: 'disk' }], owner: 'host', phase: 'accepted', revision: 1
      }]
      await refresh([task('memory', 'complete')], { deliveries })
      await refresh([task('memory', 'complete')], { deliveries })
      expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    } finally { observer.dispose() }
  })

  it.each(['rebind', 'reload', 'reload-back', 'progress'])('ignores a late reply after %s', async change => {
    const { observer, reads, refresh, onRead, reload } = fixture()
    try {
      await refresh([task('disk')])
      onRead.mockImplementationOnce(() => {
        if (change === 'progress') observer.observe({ type: 'message_end', message: {
          role: 'custom', customType: 'subagent-notify', details: task('disk', 'paused')
        } })
        if (change === 'rebind') observer.bind({ sessionId: 's', runId: 'next' })
        if (change.startsWith('reload')) reload()
        if (change === 'reload-back') reload('bridge')
      })
      await refresh([task('memory', 'complete')])
      expect(reads).toEqual(['r'])
      expect(observer.tasks.task('r', 'disk')?.state).toBe(change === 'progress' ? 'paused' : 'running')
    } finally { observer.dispose() }
  })

  it('keeps the previous task-scope revision boundary', async () => {
    const { observer, reads, refresh, scoped } = fixture()
    try {
      await refresh([task('disk')])
      Object.assign(scoped, { revision: 8, tasks: [task('disk')] })
      await refresh([])
      Object.assign(scoped, { revision: 7, tasks: [task('disk', 'complete')] })
      await refresh([task('memory', 'complete')])
      expect(reads).toEqual(['r', 'r'])
      expect(observer.tasks.task('r', 'disk')).toMatchObject({ state: 'running', evidence: 'unconfirmed' })
    } finally { observer.dispose() }
  })

  it.each([
    { sessionId: 'foreign' }, { instanceId: 'other' }, { instanceId: undefined },
    { scope: { kind: 'session' } }, { scope: { kind: 'task', id: 'other' } }, { scope: undefined },
    { complete: false }, { truncated: true }, { revision: -1 },
    { tasks: [task('unknown', 'stopped')] }, { tasks: [task('disk', 'stopped', 'another')] },
    { tasks: [task('disk')] }, { tasks: [{ ...task('disk', 'failed'), parentId: 'other' }] },
    { tasks: [task('disk', 'complete'), task('disk', 'failed')] }
  ])('rejects an unproven scoped reply %# without creating or reopening tasks', async invalid => {
    const { observer, reads, scoped, refresh } = fixture()
    try {
      await refresh([task('disk')])
      Object.assign(scoped, invalid)
      await refresh([task('memory', 'stopped')])
      expect(reads).toEqual(['r'])
      expect(observer.tasks.snapshot().tasks).toHaveLength(2)
      expect(observer.tasks.task('r', 'disk')).toMatchObject({
        state: 'running', evidence: 'unconfirmed', canInspect: false, canStop: false
      })
    } finally { observer.dispose() }
  })

  it('does not probe ordinary Pi, incomplete snapshots, or an attempt seen only by a previous instance', async () => {
    for (const provider of ['pi', 'rotom'] as const) {
      const { observer, reads, reload, refresh } = fixture(provider)
      try {
        await refresh([task('disk')])
        await refresh([task('memory', 'stopped')], { complete: false })
        await refresh([task('memory', 'stopped')], { truncated: true })
        if (provider === 'rotom') reload()
        await refresh([task('memory', 'stopped')])
        expect(reads).toEqual([])
        expect(observer.tasks.task('r', 'disk')?.state).toBe('running')
      } finally { observer.dispose() }
    }
  })
})

describe('Pi session observer', () => {
  it('never wakes for a truncated snapshot that only reports a sibling', () => {
    const { observer, wakes } = bound()
    observer.observe(widget([{ id: 'a', state: 'running' }, { id: 'b', state: 'running' }], 1))
    observer.observe({ type: 'agent_settled' })
    // 21st run omitted: A may be the one missing. Only B's row is terminal.
    observer.observe(widget([{ id: 'b', state: 'complete' }], 2, 1))
    expect(wakes).toEqual([])
    expect(observer.tasks.task('a')?.state).toBe('running')
    observer.observe(widget([{ id: 'a', state: 'complete' }, { id: 'b', state: 'complete' }], 3))
    expect(wakes).toEqual([{ taskIds: ['a', 'b'], reason: 'terminal' }])
    // A repeated snapshot is the same completion, not a second wake.
    observer.observe(widget([{ id: 'a', state: 'complete' }, { id: 'b', state: 'complete' }], 4))
    expect(wakes).toHaveLength(1)
  })

  it('does not wake on a widget clear or on an unrelated agent_start', () => {
    const { observer, wakes } = bound()
    observer.observe(widget([{ id: 'a', state: 'running' }], 1))
    observer.observe({ type: 'agent_settled' })
    observer.observe({ type: 'extension_ui_request', method: 'setWidget', widgetKey: 'subagent-async' })
    expect(wakes).toEqual([])
    expect(observer.tasks.task('a')?.evidence).toBe('unconfirmed')
    observer.observe({ type: 'agent_start' })
    expect(wakes).toEqual([])
  })

  it('does not turn a native continuation into a queued host turn', () => {
    const { observer, wakes } = bound()
    observer.observe(widget([{ id: 'a', state: 'running' }], 1))
    observer.observe({ type: 'agent_settled' })
    observer.observe({ type: 'agent_start' })
    observer.observe(widget([{ id: 'a', state: 'complete' }], 2))
    expect(observer.nativeContinuationAt).toBe(100)
    expect(wakes).toEqual([])
  })

  it('pins settled work until the accepted wake, not only while it is active', () => {
    const { observer } = bound()
    observer.observe(widget([{ id: 'a', state: 'running' }], 1))
    observer.observe({ type: 'agent_settled' })
    observer.observe(widget([{ id: 'a', state: 'complete' }], 2))
    expect(observer.backgroundPinIds()).toEqual(['a'])
    observer.clearTrackedWork()
    expect(observer.backgroundPinIds()).toEqual([])
  })

  it('stops resync polling and clears tracked work on dispose', async () => {
    vi.useFakeTimers()
    const { observer } = bound()
    const resync = vi.spyOn(observer as unknown as { resync(force: boolean): Promise<void> }, 'resync')
    try {
      observer.observe(widget([{ id: 'a', state: 'running' }]))
      observer.observe({ type: 'agent_settled' })
      resync.mockClear()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(resync).toHaveBeenCalledTimes(1)
      observer.dispose()
      await vi.advanceTimersByTimeAsync(3_000)
      expect(resync).toHaveBeenCalledTimes(1)
      expect(observer.backgroundPinIds()).toEqual([])
    } finally {
      observer.dispose()
      vi.useRealTimers()
    }
  })

  it('native/intercom/none with a real turn do not become host input', () => {
    function harness() {
      const wakes: PiWakeDecision[] = []
      const observer = new PiSessionObserver({ now: () => 100 })
      let frame: ((value: unknown) => void) | undefined
      let hooks: { onFrame: (value: unknown) => void; onInstance: (id: string, caps: typeof HOST_CAPS) => void } | undefined
      observer.attachBridge({
        handoff: (value: typeof hooks) => { hooks = value; frame = value?.onFrame },
        bindSession() {}, accept() { return false },
        request: async () => ({ ok: false, error: { code: 'disabled', message: 'test bridge has no reader' } })
      } as never)
      observer.bind({ sessionId: 'native-s', runId: 'run-1', onWake: (wake) => wakes.push(wake) })
      observer.observe(widget([{ id: 'a', state: 'running' }], 1))
      observer.observe({ type: 'agent_settled' })
      return { observer, wakes, negotiate: () => hooks?.onInstance('instance', HOST_CAPS), deliver: (delivery: Record<string, unknown>) => frame!({ type: 'delivery', delivery }) }
    }
    for (const owner of ['native', 'intercom', 'none'] as const) {
      const current = harness()
      current.deliver({
        sessionId: 'native-s', deliveryId: `d-${owner}`, members: [{ runId: 'a', attemptId: 'attempt-a' }],
        owner, phase: 'accepted', revision: 1, nativeTurnId: 'turn-1'
      })
      current.observer.observe(widget([{ id: 'a', state: 'complete' }], 2))
      expect(current.wakes).toEqual([])
    }
    const pending = harness()
    pending.negotiate()
    pending.deliver({
      sessionId: 'native-s', deliveryId: 'd-pending', members: [{ runId: 'a', attemptId: 'attempt-a' }],
      owner: 'host', phase: 'pending', revision: 1
    })
    pending.observer.observe(widget([{ id: 'a', state: 'complete' }], 2))
    expect(pending.wakes).toEqual([])
    pending.deliver({
      sessionId: 'native-s', deliveryId: 'd-pending', members: [{ runId: 'a', attemptId: 'attempt-a' }],
      owner: 'host', phase: 'accepted', revision: 2, receiptId: 'r-1'
    })
    expect(pending.wakes).toEqual([{ taskIds: ['a'], reason: 'terminal' }])

    const host = harness()
    host.deliver({
      sessionId: 'native-s', deliveryId: 'd-host', members: [{ runId: 'a', attemptId: 'attempt-a' }],
      owner: 'host', phase: 'accepted', revision: 2, receiptId: 'r-1'
    })
    host.observer.observe(widget([{ id: 'a', state: 'complete' }], 2))
    host.deliver({
      sessionId: 'native-s', deliveryId: 'd-host', members: [{ runId: 'a', attemptId: 'attempt-a' }],
      owner: 'host', phase: 'accepted', revision: 3
    })
    // A bridge alone is not host-delivery negotiation: no wake, and no consumed delivery.
    expect(host.wakes).toEqual([])

    const negotiated = harness()
    negotiated.negotiate()
    negotiated.deliver({
      sessionId: 'native-s', deliveryId: 'd-host', members: [{ runId: 'a', attemptId: 'attempt-a' }],
      owner: 'host', phase: 'accepted', revision: 2, receiptId: 'r-1'
    })
    negotiated.observer.observe(widget([{ id: 'a', state: 'complete' }], 2))
    negotiated.deliver({
      sessionId: 'native-s', deliveryId: 'd-host', members: [{ runId: 'a', attemptId: 'attempt-a' }],
      owner: 'host', phase: 'accepted', revision: 3
    })
    expect(negotiated.wakes).toEqual([{ taskIds: ['a'], reason: 'terminal' }])
  })

  it('streams tool progress in place, bounded and tied to the tool call', () => {
    const { observer, events } = bound()
    observer.observe({
      type: 'tool_execution_update', toolCallId: 'call-1',
      partialResult: { content: [{ type: 'text', text: 'x'.repeat(5_000) }] }
    })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'tool', stage: 'tool_progress', toolUseId: 'call-1' })
    expect(events[0].text).toHaveLength(2_000)
    expect(events[0].runtimeMetadata?.replacesToolResult).toBe(true)
  })

  it('keeps private status and text widgets out of the run log', () => {
    const { observer, events } = bound()
    // Status text also reaches the existing run handler; it is additionally projected here.
    expect(observer.observe({
      type: 'extension_ui_request', method: 'setStatus', statusKey: 'other-ext', statusText: 'Working'
    })).toBe('public')
    expect(observer.observe({
      type: 'extension_ui_request', method: 'setWidget', widgetKey: 'todo', widgetLines: ['one', 'two']
    })).toBe('private')
    expect(events).toEqual([])
    expect(observer.statuses.get('other-ext')).toBe('Working')
    expect(observer.textWidgets[0]?.lines).toEqual(['one', 'two'])
    // A plain notify still reaches the user through the run handler.
    expect(observer.observe({ type: 'extension_ui_request', method: 'notify', message: 'hello' })).toBe('public')
  })

  it('remaps a tracked provisional launch to the real async id after promotion', () => {
    const { observer, wakes } = bound()
    observer.observe({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'subagent', args: { description: 'worker' } })
    observer.observe({ type: 'agent_settled' })
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'subagent',
      result: { details: { asyncId: 'run-1', status: 'complete' } }
    })
    expect(wakes).toEqual([{ taskIds: ['run-1'], reason: 'terminal' }])
  })

  it('keeps an unconfirmed tracked task revivable without pinning while unconfirmed', async () => {
    let now = 100
    const mutable = new PiSessionObserver({ now: () => now })
    let tasks: Array<Record<string, unknown>> = []
    mutable.attachBridge({
      handoff: () => undefined,
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async (op: string) => op === 'readTasks'
        ? { ok: true, data: { sessionId: 'native-s', complete: true, revision: 1, tasks } }
        : { ok: false, error: { code: 'disabled', message: 'test bridge has no reader' } }
    } as never)
    mutable.bind({ sessionId: 'native-s', runId: 'run-1', onWake: () => undefined })
    mutable.observe(widget([{ id: 'a', state: 'running' }], 1))
    mutable.observe({ type: 'agent_settled' })
    now = 200
    tasks = []
    await mutable.refreshBackgroundWork()
    expect(mutable.backgroundPinIds()).toEqual([])
    tasks = [{ runId: 'a', attemptId: 'a', kind: 'subagent', label: 'a', state: 'complete' }]
    now = 300
    await mutable.refreshBackgroundWork()
    expect(mutable.backgroundPinIds()).toEqual(['a'])
    mutable.dispose()
  })

  it('uses the read request time, not the response time, to judge an older snapshot', async () => {
    let now = 100
    let release!: (value: unknown) => void
    const observer = new PiSessionObserver({ now: () => now })
    observer.attachBridge({
      handoff: () => undefined,
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: (_op: string, params: Record<string, unknown>) => params.id
        ? Promise.resolve({ ok: true, data: { sessionId: 'native-s', tasks: [] } })
        : new Promise((resolve) => { release = resolve })
    } as never)
    observer.bind({ sessionId: 'native-s', runId: 'run-1' })
    const pending = observer.refreshBackgroundWork()
    now = 200
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'subagent',
      result: { details: { asyncId: 'run-1' } }
    })
    now = 300
    release({ ok: true, data: { sessionId: 'native-s', complete: true, revision: 1, tasks: [] } })
    await pending
    expect(observer.tasks.task('run-1')).toMatchObject({ state: 'running', evidence: 'partial' })
    observer.dispose()
  })

  it('does not duplicate a promoted runId already tracked at settle', () => {
    const { observer, wakes } = bound()
    observer.observe(widget([{ id: 'run-1', state: 'running' }], 1))
    observer.observe({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'subagent', args: { description: 'worker' } })
    observer.observe({ type: 'agent_settled' })
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'subagent',
      result: { details: { asyncId: 'run-1', status: 'running' } }
    })
    observer.observe(widget([{ id: 'run-1', state: 'complete' }], 2))
    expect(wakes).toEqual([{ taskIds: ['run-1'], reason: 'terminal' }])
  })

  it('stops track polling once only unconfirmed tasks remain tracked', async () => {
    vi.useFakeTimers()
    const { observer } = bound()
    const resync = vi.spyOn(observer as unknown as { resync(force: boolean): Promise<void> }, 'resync')
    try {
      observer.observe({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'subagent', args: { description: 'worker' } })
      observer.observe({ type: 'agent_settled' })
      resync.mockClear()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(resync).toHaveBeenCalledTimes(1)
      observer.observe({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'subagent', result: {} })
      expect(observer.backgroundPinIds()).toEqual([])
      resync.mockClear()
      await vi.advanceTimersByTimeAsync(3_000)
      expect(resync).not.toHaveBeenCalled()
    } finally {
      observer.dispose()
      vi.useRealTimers()
    }
  })

  it('accepts a bridge reply that lands after a newer widget snapshot', async () => {
    let now = 100
    let release!: (value: unknown) => void
    const observer = new PiSessionObserver({ now: () => now })
    observer.attachBridge({
      handoff: () => undefined,
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: (_op: string, params: Record<string, unknown>) => params.id
        ? Promise.resolve({ ok: true, data: { sessionId: 'native-s', tasks: [{ runId: 'w', attemptId: 'w', kind: 'subagent', label: 'w', state: 'running' }] } })
        : new Promise((resolve) => { release = resolve })
    } as never)
    observer.bind({ sessionId: 'native-s', runId: 'run-1' })
    const pending = observer.refreshBackgroundWork()
    now = 150
    observer.observe(widget([{ id: 'w', state: 'running' }], 150))
    now = 160
    release({
      ok: true,
      data: { sessionId: 'native-s', complete: true, revision: 1, tasks: [{ runId: 'b', attemptId: 'b', kind: 'subagent', label: 'b', state: 'running' }] }
    })
    await pending
    expect(observer.tasks.task('b')).toMatchObject({ state: 'running' })
    expect(observer.tasks.task('w')).toMatchObject({ state: 'running', evidence: 'confirmed' })
    observer.dispose()
  })

  it('drops a tracked task once it is downgraded to unconfirmed', () => {
    const { observer, wakes } = bound()
    observer.observe({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'subagent', args: { description: 'worker' } })
    observer.observe({ type: 'agent_settled' })
    expect(observer.backgroundPinIds()).toEqual(['tool:call-1'])
    observer.observe({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'subagent', result: {} })
    expect(observer.backgroundPinIds()).toEqual([])
    expect(wakes).toEqual([])
  })

  it('tracks the same task once across tool, widget and event evidence', () => {
    const { observer } = bound()
    observer.observe({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'subagent', args: { description: 'worker' } })
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'subagent',
      result: { details: { asyncId: 'async-1', status: 'running' } }
    })
    observer.observe(widget([{ id: 'async-1', state: 'running' }], 1))
    expect(observer.tasks.snapshot().tasks).toHaveLength(1)
    expect(observer.tasks.task('async-1')?.toolCallId).toBe('call-1')
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'subagent',
      result: { details: { asyncId: 'async-1', status: 'running' } }
    })
    expect(observer.tasks.snapshot().tasks).toHaveLength(1)
  })

  it('dedupes single-task recovery by run and keeps a sibling confirmed across scoped replies', async () => {
    let now = 100
    const calls: Array<Record<string, unknown>> = []
    const observer = new PiSessionObserver({ now: () => now })
    let full: Array<Record<string, unknown>> = [
      { runId: 'a', attemptId: 'a1', kind: 'subagent', label: 'worker A', state: 'running', canInspect: true, canStop: true },
      { runId: 'b', attemptId: 'b1', kind: 'subagent', label: 'worker B', state: 'running', canInspect: true, canStop: true },
      { runId: 'b', attemptId: 'b2', kind: 'subagent', label: 'worker B2', state: 'running', canInspect: false, canStop: true }
    ]
    observer.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async (op: string, params: Record<string, unknown>) => {
        calls.push({ op, ...params })
        if (op !== 'readTasks') return { ok: false, error: { code: 'unsupported', message: 'none' } }
        if (params.id === 'b') {
          return { ok: true, data: { sessionId: 's', complete: true, revision: 3,
            tasks: [{ runId: 'b', attemptId: 'b1', kind: 'subagent', label: 'worker B', state: 'complete', canInspect: true, canStop: false }] } }
        }
        return { ok: true, data: { sessionId: 's', complete: true, revision: calls.length, tasks: full } }
      }
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    await observer.refreshBackgroundWork()
    full = [{ runId: 'a', attemptId: 'a1', kind: 'subagent', label: 'worker A', state: 'running', canInspect: true, canStop: true }]
    now = 200
    await observer.refreshBackgroundWork()
    // Two tracked attempts share run 'b'; only one single-task query is sent.
    expect(calls.filter((call) => call.id === 'b')).toHaveLength(1)
    expect(calls.some((call) => call.id === 'a')).toBe(false)
    // B's task-scoped complete reply never downgrades or stops A.
    expect(observer.tasks.task('a', 'a1')).toMatchObject({ state: 'running', evidence: 'confirmed', canStop: true })
    expect(observer.tasks.task('b', 'b1')).toMatchObject({ state: 'complete', evidence: 'confirmed', canInspect: true })
    expect(observer.tasks.task('b', 'b2')?.evidence).toBe('unconfirmed')
    expect(observer.backgroundPinIds()).toContain('a1')
    observer.dispose()
  })

  it('clears stale capabilities on attempts omitted by a complete scoped recovery reply', async () => {
    let now = 100
    const requests: Array<Record<string, unknown>> = []
    let fullReads = 0
    const observer = new PiSessionObserver({ now: () => now })
    observer.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async (op: string, params: Record<string, unknown>) => {
        requests.push({ op, ...params })
        if (op !== 'readTasks') return { ok: false, error: { code: 'unsupported', message: 'none' } }
        if (params.id === 'r') {
          return { ok: true, data: {
            sessionId: 's', instanceId: 'bridge-1', scope: { kind: 'task', id: 'r' }, complete: true, revision: 3,
            tasks: [{
              runId: 'r', attemptId: 'a2', kind: 'subagent', label: 'second', state: 'running',
              canInspect: true, canStop: true
            }]
          } }
        }
        fullReads += 1
        if (fullReads === 1) {
          return { ok: true, data: {
            sessionId: 's', instanceId: 'bridge-1', scope: { kind: 'session' }, complete: true, revision: 1,
            tasks: [{
              runId: 'r', attemptId: 'a1', kind: 'subagent', label: 'first', state: 'running',
              canInspect: true, canStop: true
            }]
          } }
        }
        return { ok: true, data: {
          sessionId: 's', instanceId: 'bridge-1', scope: { kind: 'session' }, complete: false, revision: 2, tasks: []
        } }
      }
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    await observer.refreshBackgroundWork()
    expect(observer.tasks.task('r', 'a1')).toMatchObject({ evidence: 'confirmed', canInspect: true, canStop: true })
    now = 200
    await observer.refreshBackgroundWork()
    expect(requests.some((request) => request.op === 'readTasks' && request.id === 'r')).toBe(true)
    expect(observer.tasks.task('r', 'a1')).toMatchObject({
      state: 'running', evidence: 'unconfirmed', missingSnapshots: 1, canInspect: false, canStop: false
    })
    expect(observer.tasks.task('r', 'a2')).toMatchObject({
      state: 'running', evidence: 'confirmed', canInspect: true, canStop: true
    })
    await expect(observer.stop('r', { attemptId: 'a1' })).resolves.toMatchObject({ status: 'unavailable' })
    observer.dispose()
  })

  it('ignores replies whose declared scope or instance does not match the request', async () => {
    let now = 100
    let reply: Record<string, unknown> = {}
    let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void } | undefined
    const observer = new PiSessionObserver({ now: () => now })
    observer.attachBridge({
      handoff: (value: typeof hooks) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async () => ({ ok: true, data: reply })
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    hooks!.onInstance('own', { snapshot: false, inspect: false, resultDelivery: false, stop: false, status: false, liveness: true })
    reply = { sessionId: 's', instanceId: 'own', scope: { kind: 'session' }, complete: true, revision: 3,
      tasks: [{ runId: 'a', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running' }] }
    await observer.refreshBackgroundWork()
    expect(observer.tasks.task('a', 'a1')?.state).toBe('running')
    // A reply from another bridge instance or the wrong scope is not evidence about this task.
    reply = { sessionId: 's', instanceId: 'foreign', scope: { kind: 'session' }, complete: true, revision: 4,
      tasks: [{ runId: 'a', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'complete' }] }
    await observer.refreshBackgroundWork()
    expect(observer.tasks.task('a', 'a1')?.state).toBe('running')
    reply = { sessionId: 's', instanceId: 'own', scope: { kind: 'task', id: 'other' }, complete: true, revision: 5,
      tasks: [{ runId: 'a', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'complete' }] }
    await observer.refreshBackgroundWork()
    expect(observer.tasks.task('a', 'a1')?.state).toBe('running')
    // A reload starts a new generation whose lower revision is still accepted.
    hooks!.onInstance('own-2', { snapshot: false, inspect: false, resultDelivery: false, stop: false, status: false, liveness: true })
    reply = { sessionId: 's', instanceId: 'own-2', scope: { kind: 'session' }, complete: true, revision: 1,
      tasks: [{ runId: 'a', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'complete' }] }
    await observer.refreshBackgroundWork()
    expect(observer.tasks.task('a', 'a1')?.state).toBe('complete')
    observer.dispose()
  })

  it('promotes a provisional launch from the bridge toolCallId and keeps a public title against placeholders', async () => {
    let now = 100
    let reply: Record<string, unknown> = {}
    const observer = new PiSessionObserver({ now: () => now })
    observer.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async () => ({ ok: true, data: reply })
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    observer.observe({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'subagent', args: { description: 'raw prompt SECRET' } })
    observer.observe({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'subagent', result: { details: {} } })
    expect(observer.tasks.task('tool:call-1')).toMatchObject({ evidence: 'unconfirmed' })
    reply = { sessionId: 's', complete: true, revision: 1, tasks: [{
      runId: 'async-1', attemptId: 'attempt-1', kind: 'subagent', label: 'prompt text',
      displayTitle: 'Review auth', state: 'running', toolCallId: 'call-1'
    }] }
    await observer.refreshBackgroundWork()
    expect(observer.tasks.task('tool:call-1')).toBeUndefined()
    expect(observer.tasks.task('async-1', 'attempt-1')).toMatchObject({
      toolCallId: 'call-1', startedRunId: 'run-1', label: 'Review auth', observedAt: 100
    })
    reply = { sessionId: 's', complete: true, revision: 2, tasks: [{
      runId: 'async-1', attemptId: 'attempt-1', kind: 'subagent', label: '[redacted]', state: 'running'
    }] }
    await observer.refreshBackgroundWork()
    expect(observer.tasks.task('async-1', 'attempt-1')).toMatchObject({
      state: 'running', label: 'Review auth', evidence: 'confirmed'
    })
    const json = JSON.stringify([observer.sessionWork(), observer.tasks.wire('s')])
    expect(json).not.toContain('SECRET')
    observer.dispose()
  })

  it('runs the forced resync from a reloaded bridge after the previous read settles', async () => {
    const observer = new PiSessionObserver({ now: () => 100 })
    let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void } | undefined
    const requests: Array<{ op: string; done: (reply: unknown) => void }> = []
    observer.attachBridge({
      handoff: (value: typeof hooks) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: (op: string) => new Promise((resolve) => { requests.push({ op, done: resolve }) })
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    const caps = { snapshot: true, inspect: false, resultDelivery: false, stop: false, status: false, liveness: true }
    hooks!.onInstance('gen-1', caps)
    expect(requests.map((request) => request.op)).toEqual(['readTasks'])
    // PiBridgeChannel fails the pending reply with instance_changed, then invokes onInstance
    // synchronously in the same call stack; the old read's continuation has not run yet.
    requests[0].done({ ok: false, error: { code: 'instance_changed', message: 'bridge instance changed' } })
    hooks!.onInstance('gen-2', caps)
    await tick()
    expect(requests.map((request) => request.op)).toEqual(['readTasks', 'readTasks'])
    requests[1].done({ ok: true, data: { sessionId: 's', instanceId: 'gen-2', scope: { kind: 'session' }, complete: true, revision: 1,
      tasks: [{ runId: 'a', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running' }] } })
    await tick()
    expect(observer.tasks.task('a', 'a1')?.state).toBe('running')
    observer.dispose()
  })

  it('does not apply capabilities from a stale bridge revision', async () => {
    let reply: Record<string, unknown> = {}
    const observer = new PiSessionObserver({ now: () => 100 })
    observer.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async () => ({ ok: true, data: reply })
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    reply = { sessionId: 's', complete: true, revision: 2, tasks: [{
      runId: 'a', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running', canInspect: true, canStop: true
    }] }
    await observer.refreshBackgroundWork()
    expect(observer.tasks.task('a', 'a1')).toMatchObject({ canInspect: true, canStop: true })
    reply = { sessionId: 's', complete: true, revision: 1, tasks: [{
      runId: 'a', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running', canInspect: true, canStop: false
    }] }
    await observer.refreshBackgroundWork()
    expect(observer.tasks.task('a', 'a1')).toMatchObject({ state: 'running', canInspect: true, canStop: true })
    observer.dispose()
  })

  it('routes linked and unlinked native notifications privately without mutating unmatched tasks', () => {
    const { observer } = bound()
    observer.observe(widget([{ id: 'a', state: 'running' }], 1))
    expect(observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'subagent-notify', content: 'SECRET raw diagnostics',
      details: { runId: 'a', attemptId: 'a', state: 'complete' }
    } })).toBe('private')
    expect(observer.tasks.task('a')?.state).toBe('complete')
    expect(JSON.stringify([observer.sessionWork(), observer.tasks.wire('native-s')])).not.toContain('SECRET')
    const revision = observer.tasks.revision
    expect(observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'subagent-notify', content: 'New child finished'
    } })).toBe('private')
    expect(observer.tasks.revision).toBe(revision)
    expect(observer.tasks.snapshot().tasks).toHaveLength(1)
    expect(observer.tasks.task('a')?.state).toBe('complete')
    observer.dispose()
  })

  it('projects per-attempt model evidence and reads finalOutput as task detail', async () => {
    const observer = new PiSessionObserver({ now: () => 100 })
    observer.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async (op: string) => op === 'inspect'
        ? { ok: true, data: { kind: 'pi-subagents.inspect-reply', version: 1, requestId: 'r', asyncId: 'a', status: 'complete', label: 'a', finalOutput: 'final output text' } }
        : { ok: true, data: { sessionId: 's', complete: true, revision: 1, tasks: [{
            runId: 'a', attemptId: 'a1', kind: 'subagent', label: 'secret prompt', displayTitle: 'Review', state: 'running',
            prompt: 'SECRET prompt', canInspect: true, canStop: false,
            modelAttempts: [{ model: 'fixture/model-a', success: false, error: 'overloaded', usage: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } }]
          }] } }
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    await observer.refreshBackgroundWork()
    expect(observer.sessionWork().tasks[0]).toMatchObject({
      modelAttempts: [{ model: 'fixture/model-a', success: false, error: 'reported', usageCoverage: 'complete' }],
      usageCoverage: 'complete'
    })
    const detail = await observer.inspect('a', { attemptId: 'a1' })
    expect(detail.ok).toBe(true)
    expect(boundedInspectText((detail as { data: unknown }).data).text).toBe('final output text')
    expect(JSON.stringify([observer.sessionWork(), observer.tasks.wire('s')])).not.toContain('SECRET prompt')
    observer.dispose()
  })

  it('keeps new protocol title semantics when a bridge row has empty title fields', async () => {
    const observer = new PiSessionObserver({ now: () => 100 })
    observer.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async () => ({ ok: true, data: {
        sessionId: 's', complete: true, revision: 1, tasks: [
          { runId: 'r1', attemptId: 'a1', kind: 'subagent', label: 'raw prompt SECRET', displayTitle: '', agentName: '', state: 'running' },
          { runId: 'r2', attemptId: 'a2', kind: 'subagent', label: 'legacy worker', state: 'running' }
        ]
      } })
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    await observer.refreshBackgroundWork()
    expect(observer.tasks.task('r1', 'a1')?.label).toBe('subagent 1')
    expect(observer.tasks.task('r2', 'a2')?.label).toBe('legacy worker')
    expect(JSON.stringify([observer.sessionWork(), observer.tasks.wire('s')])).not.toContain('SECRET')
    observer.dispose()
  })

  it('carries the configured Rotom product identity on live and session background work', () => {
    const observer = new PiSessionObserver({ now: () => 100, providerId: 'rotom' })
    observer.bind({ sessionId: 'native-s', runId: 'run-1', emit: () => undefined })
    observer.observe(widget([{ id: 'a', state: 'running' }], 1))
    expect(observer.backgroundWork()).toMatchObject({ providerId: 'rotom', tasks: [{ taskId: 'a' }] })
    expect(observer.sessionWork()).toMatchObject({ providerId: 'rotom', tasks: [{ taskId: 'a' }] })
  })

  it('keeps every background-job and task notification private without publishing when it changes no row', () => {
    const { observer, views } = bound()
    const viewsBefore = views.length
    const receipt = (headline: string) => ({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job', details: { headline, error: false, last: 'SECRET' }
    } })
    expect(observer.observe(receipt('job2 exited 0 · 1s'))).toBe('private')
    expect(observer.observe(receipt('job2 still starting'))).toBe('private')
    expect(views).toHaveLength(viewsBefore)
    expect(observer.observe({ type: 'message_end', message: { role: 'assistant', content: 'hello' } })).toBe('public')
    expect(observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'subagent-notify', content: 'New child finished'
    } })).toBe('private')
    expect(observer.tasks.snapshot().tasks).toEqual([])
    expect(views).toHaveLength(viewsBefore)
    observer.dispose()
  })

  it('keeps a parented nested row tracked when no root owner exists in the session', () => {
    const snapshot = (state: string, generatedAt: number) => ({
      type: 'extension_ui_request', method: 'setWidget', widgetKey: 'subagent-async',
      widgetLines: [PREFIX + JSON.stringify({
        kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt,
        runs: [{
          id: 'wf', attemptId: 'a-kid', kind: 'step', label: 'kid', state,
          parentId: 'wf', childId: 'kid-1'
        }]
      })]
    })
    const { observer, wakes } = bound()
    observer.observe(snapshot('running', 1))
    observer.observe({ type: 'agent_settled' })
    observer.observe(snapshot('complete', 2))
    expect(wakes).toEqual([{ taskIds: ['wf'], reason: 'terminal' }])
    observer.dispose()
  })

  it('maps nested bridge child rows recursively and keeps host stop limited to top-level tasks', async () => {
    const observer = new PiSessionObserver({ now: () => 100 })
    observer.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async () => ({ ok: true, data: {
        sessionId: 's', instanceId: 'bridge-1', scope: { kind: 'session' }, complete: true, revision: 1,
        tasks: [{
          runId: 'wf', attemptId: 'att-wf', kind: 'workflow', state: 'running', displayTitle: 'Recon',
          canInspect: true, canStop: false,
          children: [{
            runId: 'wf:step', attemptId: 'att-step', kind: 'step', state: 'running', displayTitle: 'Scan',
            parentId: 'wf', childId: 'step-1', canInspect: true, canStop: true,
            children: [{
              runId: 'wf:step:leaf', attemptId: 'att-leaf', kind: 'subagent', state: 'complete', displayTitle: 'Leaf',
              parentId: 'wf:step', childId: 'leaf-1', canInspect: true, canStop: false
            }]
          }]
        }]
      } })
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    await observer.refreshBackgroundWork()
    expect(observer.tasks.task('wf', 'att-wf')).toMatchObject({
      state: 'running', label: 'Recon', evidence: 'confirmed', canInspect: true, canStop: false
    })
    expect(observer.tasks.task('wf:step', 'att-step')).toMatchObject({
      kind: 'step', parentId: 'wf', childId: 'step-1', state: 'running', label: 'Scan',
      evidence: 'confirmed', canInspect: true, canStop: false
    })
    expect(observer.tasks.task('wf:step:leaf', 'att-leaf')).toMatchObject({
      kind: 'subagent', parentId: 'wf:step', state: 'complete', label: 'Leaf',
      evidence: 'confirmed', canInspect: true, canStop: false
    })
    expect(observer.sessionWork().tasks).toHaveLength(3)
    observer.dispose()
  })

  it('keeps a nested child confirmed across a complete bridge snapshot without a single-task recovery read', async () => {
    const requests: Array<{ op: string; params: Record<string, unknown> }> = []
    let hooks: { onFrame: (frame: unknown) => void } | undefined
    const observer = new PiSessionObserver({ now: () => 100 })
    observer.attachBridge({
      handoff: (value: typeof hooks) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async (op: string, params: Record<string, unknown>) => {
        requests.push({ op, params })
        if (op !== 'readTasks') return { ok: false, error: { code: 'unsupported', message: 'none' } }
        if (params.id) return { ok: true, data: {
          sessionId: 's', scope: { kind: 'task', id: params.id }, complete: false, revision: 2, tasks: []
        } }
        return { ok: true, data: {
          sessionId: 's', instanceId: 'bridge-1', scope: { kind: 'session' }, complete: true, revision: 2,
          tasks: [{
            runId: 'wf', attemptId: 'att-wf', kind: 'workflow', state: 'running', displayTitle: 'Recon',
            canInspect: true, canStop: false,
            children: [{
              runId: 'wf:step', attemptId: 'att-step', kind: 'step', state: 'running', displayTitle: 'Scan',
              parentId: 'wf', childId: 'step-1', canInspect: true, canStop: false
            }]
          }]
        } }
      }
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    hooks!.onFrame({ type: 'task', event: 'started', task: {
      runId: 'wf:step', attemptId: 'att-step', kind: 'step', state: 'running', displayTitle: 'Scan',
      parentId: 'wf', childId: 'step-1'
    } })
    expect(observer.tasks.task('wf:step', 'att-step')).toMatchObject({ state: 'running', evidence: 'confirmed' })
    await observer.refreshBackgroundWork()
    expect(observer.tasks.task('wf:step', 'att-step')).toMatchObject({
      state: 'running', evidence: 'confirmed', parentId: 'wf', childId: 'step-1', canInspect: true
    })
    expect(requests.filter((request) => request.op === 'readTasks' && request.params.id === 'wf:step')).toEqual([])
    observer.dispose()
  })

  it('applies a bridge task event with missing kind to an explicit step row while keeping the kind distinction', () => {
    const observer = new PiSessionObserver({ now: () => 100 })
    let hooks: { onFrame: (frame: unknown) => void } | undefined
    observer.attachBridge({
      handoff: (value: typeof hooks) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async () => ({ ok: false, error: { code: 'disabled', message: 'test bridge has no reader' } })
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    hooks!.onFrame({ type: 'task', event: 'started', task: {
      runId: 'wf', attemptId: 'att-step', kind: 'step', state: 'running', parentId: 'wf', childId: 'wf-scout'
    } })
    hooks!.onFrame({ type: 'task', event: 'terminal', task: {
      runId: 'wf', attemptId: 'att-step', state: 'complete',
      modelAttempts: [{ model: 'fixture/model-a', success: true }]
    } })
    expect(observer.tasks.task('wf', 'att-step')).toMatchObject({
      kind: 'step', state: 'complete', parentId: 'wf', childId: 'wf-scout',
      modelAttempts: [{ model: 'fixture/model-a', success: true }]
    })
    hooks!.onFrame({ type: 'task', event: 'started', task: {
      runId: 'plain', attemptId: 'a1', state: 'running'
    } })
    expect(observer.tasks.task('plain', 'a1')).toMatchObject({ kind: 'subagent', state: 'running' })
    hooks!.onFrame({ type: 'task', event: 'started', task: {
      runId: 'plain', attemptId: 'a1', kind: 'step', state: 'running'
    } })
    expect(observer.tasks.task('plain', 'a1')).toMatchObject({ kind: 'step', state: 'running' })
    hooks!.onFrame({ type: 'task', event: 'started', task: {
      runId: 'explicit', attemptId: 'a2', kind: 'step', state: 'running'
    } })
    expect(observer.tasks.task('explicit', 'a2')).toMatchObject({ kind: 'step', state: 'running' })
    observer.dispose()
  })

  it('derives advertised stop from the merged identity when a later raw bridge row omits learned links', async () => {
    for (const links of [{ parentId: 'root' }, { childId: 'kid-1' }] as const) {
      const observer = new PiSessionObserver({ now: () => 100 })
      let hooks: { onFrame: (frame: unknown) => void } | undefined
      observer.attachBridge({
        handoff: (value: typeof hooks) => { hooks = value },
        bindSession() {}, accept() { return false }, dispose: async () => undefined,
        request: async (op: string) => op === 'readTasks'
          ? { ok: true, data: {
              sessionId: 's', instanceId: 'bridge-1', scope: { kind: 'session' }, complete: true, revision: 1,
              tasks: [{
                runId: 'kid', attemptId: 'a-kid', kind: 'subagent', label: 'kid', state: 'running',
                canInspect: true, canStop: true
              }]
            } }
          : { ok: false, error: { code: 'disabled', message: 'test bridge has no reader' } }
      } as never)
      observer.bind({ sessionId: 's', runId: 'run-1' })
      hooks!.onFrame({ type: 'task', event: 'started', task: {
        runId: 'kid', attemptId: 'a-kid', kind: 'subagent', state: 'running', ...links
      } })
      await observer.refreshBackgroundWork()
      expect(observer.tasks.task('kid', 'a-kid')).toMatchObject({ ...links, canStop: false })
      await expect(observer.stop('kid', { attemptId: 'a-kid' })).resolves.toMatchObject({ status: 'unavailable' })
      observer.dispose()
    }
  })

  it('advertises stop only when stop() accepts the same top-level task', async () => {
    const requests: Array<{ op: string; params: Record<string, unknown> }> = []
    const observer = new PiSessionObserver({ now: () => 100 })
    observer.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async (op: string, params: Record<string, unknown>) => {
        requests.push({ op, params })
        if (op === 'stop') return { ok: true, data: { status: 'stopping' } }
        return { ok: true, data: {
          sessionId: 's', instanceId: 'bridge-1', scope: { kind: 'session' }, complete: true, revision: 1,
          tasks: [
            { runId: 'top', attemptId: 'a-top', kind: 'subagent', label: 'top', state: 'running', canInspect: true, canStop: true },
            { runId: 'wf', attemptId: 'a-wf', kind: 'workflow', label: 'wf', state: 'running', canStop: true },
            { runId: 'step', attemptId: 'a-step', kind: 'step', label: 'step', state: 'running', canStop: true },
            { runId: 'kid', attemptId: 'a-kid', kind: 'subagent', label: 'kid', state: 'running', parentId: 'top', canStop: true },
            { runId: 'leaf', attemptId: 'a-leaf', kind: 'subagent', label: 'leaf', state: 'running', childId: 'leaf-1', canStop: true }
          ]
        } }
      }
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    await observer.refreshBackgroundWork()
    expect(observer.tasks.task('top', 'a-top')?.canStop).toBe(true)
    for (const [runId, attemptId] of [['wf', 'a-wf'], ['step', 'a-step'], ['kid', 'a-kid'], ['leaf', 'a-leaf']] as const) {
      expect(observer.tasks.task(runId, attemptId)?.canStop).toBe(false)
      await expect(observer.stop(runId, { attemptId })).resolves.toMatchObject({ status: 'unavailable' })
    }
    await expect(observer.stop('top', { attemptId: 'a-top' })).resolves.toMatchObject({ status: 'requested' })
    expect(requests.filter((request) => request.op === 'stop')).toHaveLength(1)
    expect(observer.backgroundWork().taskStop).toBe('unavailable')
    observer.dispose()
  })

  it('advertises and stops a self-child root row through normalized identity', async () => {
    const requests: Array<{ op: string; params: Record<string, unknown> }> = []
    const observer = new PiSessionObserver({ now: () => 100 })
    observer.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async (op: string, params: Record<string, unknown>) => {
        requests.push({ op, params })
        if (op === 'stop') return { ok: true, data: { status: 'stopping' } }
        return { ok: true, data: {
          sessionId: 's', instanceId: 'bridge-1', scope: { kind: 'session' }, complete: true, revision: 1,
          tasks: [
            { runId: 'root', attemptId: 'root', kind: 'subagent', label: 'root', state: 'running',
              childId: 'root', canInspect: true, canStop: true },
            { runId: 'kid', attemptId: 'a-kid', kind: 'subagent', label: 'kid', state: 'running',
              childId: 'kid', parentId: 'root', canInspect: true, canStop: true }
          ]
        } }
      }
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    await observer.refreshBackgroundWork()
    expect(observer.tasks.task('root', 'root')).toMatchObject({ canStop: true })
    expect(observer.tasks.task('root', 'root')?.childId).toBeUndefined()
    expect(observer.tasks.task('kid', 'a-kid')?.canStop).toBe(false)
    await expect(observer.stop('root', { attemptId: 'root' })).resolves.toMatchObject({ status: 'requested' })
    await expect(observer.stop('kid', { attemptId: 'a-kid' })).resolves.toMatchObject({ status: 'unavailable' })
    expect(requests.filter((request) => request.op === 'stop')).toHaveLength(1)
    observer.dispose()
  })

  it('applies snapshot capabilities to a child row whose placeholder attempt equals its run id', async () => {
    const observer = new PiSessionObserver({ now: () => 100 })
    observer.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async () => ({ ok: true, data: {
        sessionId: 's', instanceId: 'bridge-1', scope: { kind: 'session' }, complete: true, revision: 1,
        tasks: [{
          runId: 'leaf', attemptId: 'leaf', kind: 'subagent', label: 'leaf', state: 'running',
          childId: 'leaf-1', canInspect: true, canStop: true
        }]
      } })
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    await observer.refreshBackgroundWork()
    expect(observer.tasks.task('leaf', 'leaf-1')).toMatchObject({ canInspect: true, canStop: false })
    await expect(observer.stop('leaf', { attemptId: 'leaf-1' })).resolves.toMatchObject({ status: 'unavailable' })
    observer.dispose()
  })

  it('applies capabilities from a scoped reply row matched by childId without leaking an ancestor', async () => {
    let now = 100
    const requests: Array<{ op: string; params: Record<string, unknown> }> = []
    let snapshot: Array<Record<string, unknown>> = [{
      runId: 'target', attemptId: 'att-t', kind: 'subagent', label: 'target', state: 'running',
      canInspect: false, canStop: false
    }, {
      runId: 'other', attemptId: 'att-o', kind: 'subagent', label: 'other', state: 'running', canStop: true
    }]
    const observer = new PiSessionObserver({ now: () => now })
    observer.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async (op: string, params: Record<string, unknown>) => {
        requests.push({ op, params })
        if (op !== 'readTasks') return { ok: false, error: { code: 'unsupported', message: 'none' } }
        if (params.id === 'target') {
          return { ok: true, data: {
            sessionId: 's', instanceId: 'bridge-1', scope: { kind: 'task', id: 'target' }, complete: true, revision: 2,
            tasks: [{
              runId: 'container', attemptId: 'att-c', kind: 'subagent', label: 'container', state: 'running',
              childId: 'target', canInspect: true, canStop: false
            }, {
              runId: 'other', attemptId: 'att-o', kind: 'subagent', label: 'other', state: 'complete', canStop: false
            }]
          } }
        }
        return { ok: true, data: {
          sessionId: 's', instanceId: 'bridge-1', scope: { kind: 'session' }, complete: true, revision: 1, tasks: snapshot
        } }
      }
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    await observer.refreshBackgroundWork()
    now = 5_000
    snapshot = [{ runId: 'other', attemptId: 'att-o', kind: 'subagent', label: 'other', state: 'running', canStop: true }]
    await observer.refreshBackgroundWork()
    expect(requests.some((request) => request.op === 'readTasks' && request.params.id === 'target')).toBe(true)
    expect(observer.tasks.task('other', 'att-o')).toMatchObject({ state: 'running', canStop: true })
    expect(observer.tasks.task('container', 'att-c')).toMatchObject({ canInspect: true, canStop: false })
    observer.dispose()
  })

  it('holds a forced background refresh until the queued read applies', async () => {
    const observer = new PiSessionObserver({ now: () => 10_000 })
    const reads: Array<(reply: unknown) => void> = []
    observer.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: (op: string, params: Record<string, unknown>) => op === 'readTasks' && !params.id
        ? new Promise((resolve) => { reads.push(resolve) })
        : Promise.resolve({ ok: false, error: { code: 'unsupported', message: 'none' } })
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    observer.observe(widget([{ id: 'a', state: 'running' }], 1))
    expect(reads).toHaveLength(1)
    let forcedSettled = false
    const forced = observer.refreshBackgroundWork().then((work) => { forcedSettled = true; return work })
    await tick()
    expect(reads).toHaveLength(1)
    expect(forcedSettled).toBe(false)
    reads[0]({ ok: true, data: { sessionId: 's', complete: true, revision: 1, tasks: [
      { runId: 'a', attemptId: 'a', kind: 'subagent', label: 'a', state: 'running' }
    ] } })
    await tick()
    expect(reads).toHaveLength(2)
    expect(forcedSettled).toBe(false)
    reads[1]({ ok: true, data: { sessionId: 's', complete: true, revision: 2, tasks: [
      { runId: 'a', attemptId: 'a', kind: 'subagent', label: 'a', state: 'complete' }
    ] } })
    const work = await forced
    expect(forcedSettled).toBe(true)
    expect(work.tasks.find((task) => task.taskId === 'a')).toMatchObject({ state: 'complete' })
    observer.dispose()
  })

  it('queues an ordinary read behind an in-flight read instead of dropping it', async () => {
    let now = 10_000
    const observer = new PiSessionObserver({ now: () => now })
    const reads: Array<{ done: (reply: unknown) => void }> = []
    observer.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: () => new Promise((resolve) => { reads.push({ done: resolve }) })
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    observer.observe(widget([{ id: 'a', state: 'running' }], 1))
    expect(reads).toHaveLength(1)
    now = 12_000
    observer.observe(widget([{ id: 'a', state: 'running' }], 2))
    expect(reads).toHaveLength(1)
    reads[0].done({ ok: true, data: { sessionId: 's', complete: true, revision: 1, tasks: [
      { runId: 'a', attemptId: 'a', kind: 'subagent', label: 'a', state: 'running' }
    ] } })
    await tick()
    expect(reads).toHaveLength(2)
    reads[1].done({ ok: true, data: { sessionId: 's', complete: true, revision: 2, tasks: [
      { runId: 'a', attemptId: 'a', kind: 'subagent', label: 'a', state: 'complete' }
    ] } })
    await tick()
    expect(observer.tasks.task('a')?.state).toBe('complete')
    observer.dispose()
  })

  it('settles a forced refresh on dispose or a closed bridge without hanging', async () => {
    const hanging = () => new Promise<never>(() => undefined)
    const active = new PiSessionObserver({ now: () => 10_000 })
    active.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: hanging
    } as never)
    active.bind({ sessionId: 's', runId: 'run-1' })
    const direct = active.refreshBackgroundWork()
    active.dispose()
    await expect(Promise.race([
      direct.then(() => 'settled'),
      new Promise((resolve) => setTimeout(() => resolve('hung'), 200))
    ])).resolves.toBe('settled')

    const queued = new PiSessionObserver({ now: () => 10_000 })
    queued.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: hanging
    } as never)
    queued.bind({ sessionId: 's', runId: 'run-1' })
    queued.observe(widget([{ id: 'a', state: 'running' }], 1))
    const waiting = queued.refreshBackgroundWork()
    queued.dispose()
    await expect(Promise.race([
      waiting.then(() => 'settled'),
      new Promise((resolve) => setTimeout(() => resolve('hung'), 200))
    ])).resolves.toBe('settled')

    let calls = 0
    const closed = new PiSessionObserver({ now: () => 10_000 })
    closed.attachBridge({
      closed: true,
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async () => { calls += 1; return { ok: false, error: { code: 'closed', message: 'closed' } } }
    } as never)
    closed.bind({ sessionId: 's', runId: 'run-1' })
    await closed.refreshBackgroundWork()
    expect(calls).toBe(0)
    closed.dispose()
  })

  it('wakes only after every attempt sharing a runId is terminal, without guessing', () => {
    const { observer, wakes } = bound()
    observer.observe(widget([
      { id: 'r', attemptId: 'a1', state: 'running' },
      { id: 'r', attemptId: 'a2', state: 'running' },
      { id: 'q', attemptId: 'b1', state: 'running' },
      { id: 'q', attemptId: 'b2', state: 'running' }
    ], 1))
    observer.observe({ type: 'agent_settled' })
    const complete = (runId: string, attemptId: string) => observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'subagent-notify', details: { runId, attemptId, state: 'complete' }
    } })
    expect(complete('r', 'a1')).toBe('private')
    expect(complete('q', 'b2')).toBe('private')
    expect(wakes).toEqual([])
    expect(complete('q', 'b1')).toBe('private')
    expect(wakes).toEqual([])
    expect(complete('r', 'a2')).toBe('private')
    expect(wakes).toEqual([{ taskIds: ['q', 'r'], reason: 'terminal' }])
    observer.observe(widget([
      { id: 'r', attemptId: 'a1', state: 'complete' },
      { id: 'r', attemptId: 'a2', state: 'complete' },
      { id: 'q', attemptId: 'b1', state: 'complete' },
      { id: 'q', attemptId: 'b2', state: 'complete' }
    ], 2))
    expect(wakes).toEqual([{ taskIds: ['q', 'r'], reason: 'terminal' }])
    observer.dispose()
  })

  it('waits for every attempt in one shared host delivery before a single wake', () => {
    const wakes: PiWakeDecision[] = []
    const observer = new PiSessionObserver({ now: () => 10_000 })
    let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
    observer.attachBridge({
      handoff: (value: typeof hooks) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: () => new Promise(() => undefined)
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1', onWake: (wake) => wakes.push(wake) })
    hooks!.onInstance('bridge-1', {
      snapshot: true, inspect: false, resultDelivery: true, stop: false, status: false, liveness: true, hostDelivery: true
    })
    observer.observe(widget([
      { id: 'r', attemptId: 'a1', state: 'running' },
      { id: 'r', attemptId: 'a2', state: 'running' }
    ], 1))
    observer.observe({ type: 'agent_settled' })
    hooks!.onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: 'd-1',
      members: [{ runId: 'r', attemptId: 'a1' }, { runId: 'r', attemptId: 'a2' }],
      owner: 'host', phase: 'accepted', revision: 1
    } })
    observer.observe(widget([
      { id: 'r', attemptId: 'a1', state: 'complete' },
      { id: 'r', attemptId: 'a2', state: 'running' }
    ], 2))
    expect(wakes).toEqual([])
    observer.observe(widget([
      { id: 'r', attemptId: 'a1', state: 'complete' },
      { id: 'r', attemptId: 'a2', state: 'complete' }
    ], 3))
    expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    observer.dispose()
  })

  it('reports a runId split across two host deliveries once without dropping other runs', () => {
    const wakes: PiWakeDecision[] = []
    const observer = new PiSessionObserver({ now: () => 10_000 })
    let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
    observer.attachBridge({
      handoff: (value: typeof hooks) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: () => new Promise(() => undefined)
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1', onWake: (wake) => wakes.push(wake) })
    hooks!.onInstance('bridge-1', {
      snapshot: true, inspect: false, resultDelivery: true, stop: false, status: false, liveness: true, hostDelivery: true
    })
    const task = (event: string, runId: string, attemptId: string, state: string) => hooks!.onFrame({ type: 'task', event, task: {
      runId, attemptId, kind: 'subagent', state
    } })
    task('started', 'r', 'a1', 'running')
    task('started', 'r', 'a2', 'running')
    task('started', 'z', 'b1', 'running')
    observer.observe({ type: 'agent_settled' })
    hooks!.onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: 'd-1', members: [{ runId: 'r', attemptId: 'a1' }],
      owner: 'host', phase: 'accepted', revision: 1, receiptId: 'receipt-1'
    } })
    hooks!.onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: 'd-2', members: [{ runId: 'r', attemptId: 'a2' }, { runId: 'z', attemptId: 'b1' }],
      owner: 'host', phase: 'accepted', revision: 2, receiptId: 'receipt-2'
    } })
    task('terminal', 'r', 'a1', 'complete')
    task('terminal', 'z', 'b1', 'complete')
    expect(wakes).toEqual([])
    task('terminal', 'r', 'a2', 'complete')
    expect(wakes).toEqual([
      { taskIds: ['r'], reason: 'terminal' },
      { taskIds: ['z'], reason: 'terminal' }
    ])
    observer.dispose()
  })

  it('defers host wake until every split delivery covering a run is host-accepted, then wakes once', () => {
    const wakes: PiWakeDecision[] = []
    const observer = new PiSessionObserver({ now: () => 10_000 })
    let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
    observer.attachBridge({
      handoff: (value: typeof hooks) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: () => new Promise(() => undefined)
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1', onWake: (wake) => wakes.push(wake) })
    hooks!.onInstance('bridge-1', {
      snapshot: true, inspect: false, resultDelivery: true, stop: false, status: false, liveness: true, hostDelivery: true
    })
    const task = (event: string, attemptId: string, state: string) => hooks!.onFrame({ type: 'task', event, task: {
      runId: 'r', attemptId, kind: 'subagent', state
    } })
    const delivery = (id: string, attemptId: string, owner: string, phase: string, revision: number) =>
      hooks!.onFrame({ type: 'delivery', delivery: {
        sessionId: 's', deliveryId: id, members: [{ runId: 'r', attemptId }], owner, phase, revision
      } })
    task('started', 'a1', 'running')
    task('started', 'a2', 'running')
    observer.observe({ type: 'agent_settled' })
    delivery('d-1', 'a1', 'host', 'accepted', 1)
    delivery('d-2', 'a2', 'host', 'pending', 2)
    task('terminal', 'a1', 'complete')
    task('terminal', 'a2', 'complete')
    expect(wakes).toEqual([])
    delivery('d-2', 'a2', 'host', 'accepted', 3)
    expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    delivery('d-1', 'a1', 'host', 'accepted', 4)
    delivery('d-2', 'a2', 'host', 'accepted', 4)
    expect(wakes).toHaveLength(1)
    observer.dispose()
  })

  it('does not treat a run with a natively delivered attempt as host-deliverable', () => {
    const wakes: PiWakeDecision[] = []
    const observer = new PiSessionObserver({ now: () => 10_000 })
    let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
    observer.attachBridge({
      handoff: (value: typeof hooks) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: () => new Promise(() => undefined)
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1', onWake: (wake) => wakes.push(wake) })
    hooks!.onInstance('bridge-1', {
      snapshot: true, inspect: false, resultDelivery: true, stop: false, status: false, liveness: true, hostDelivery: true
    })
    const task = (event: string, runId: string, attemptId: string, state: string) => hooks!.onFrame({ type: 'task', event, task: {
      runId, attemptId, kind: 'subagent', state
    } })
    const delivery = (id: string, member: { runId: string; attemptId: string }, owner: string, phase: string, revision: number) =>
      hooks!.onFrame({ type: 'delivery', delivery: {
        sessionId: 's', deliveryId: id, members: [member], owner, phase, revision
      } })
    task('started', 'r', 'a1', 'running')
    task('started', 'r', 'a2', 'running')
    task('started', 'z', 'b1', 'running')
    observer.observe({ type: 'agent_settled' })
    delivery('d-1', { runId: 'r', attemptId: 'a1' }, 'host', 'accepted', 1)
    delivery('d-2', { runId: 'r', attemptId: 'a2' }, 'native', 'accepted', 2)
    delivery('d-z', { runId: 'z', attemptId: 'b1' }, 'host', 'accepted', 3)
    task('terminal', 'r', 'a1', 'complete')
    task('terminal', 'r', 'a2', 'complete')
    task('terminal', 'z', 'b1', 'complete')
    expect(wakes).toEqual([{ taskIds: ['z'], reason: 'terminal' }])
    observer.dispose()
  })

  it('waits for a failed host delivery retry before waking and dedupes the accepted retry', () => {
    const wakes: PiWakeDecision[] = []
    const observer = new PiSessionObserver({ now: () => 10_000 })
    let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
    observer.attachBridge({
      handoff: (value: typeof hooks) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: () => new Promise(() => undefined)
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1', onWake: (wake) => wakes.push(wake) })
    hooks!.onInstance('bridge-1', {
      snapshot: true, inspect: false, resultDelivery: true, stop: false, status: false, liveness: true, hostDelivery: true
    })
    const task = (event: string, attemptId: string, state: string) => hooks!.onFrame({ type: 'task', event, task: {
      runId: 'r', attemptId, kind: 'subagent', state
    } })
    const delivery = (id: string, attemptId: string, owner: string, phase: string, revision: number) =>
      hooks!.onFrame({ type: 'delivery', delivery: {
        sessionId: 's', deliveryId: id, members: [{ runId: 'r', attemptId }], owner, phase, revision
      } })
    task('started', 'a1', 'running')
    task('started', 'a2', 'running')
    observer.observe({ type: 'agent_settled' })
    delivery('d-1', 'a1', 'host', 'accepted', 1)
    delivery('d-2', 'a2', 'host', 'failed', 2)
    task('terminal', 'a1', 'complete')
    task('terminal', 'a2', 'complete')
    expect(wakes).toEqual([])
    delivery('d-3', 'a2', 'host', 'pending', 3)
    expect(wakes).toEqual([])
    delivery('d-3', 'a2', 'host', 'accepted', 4)
    expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    delivery('d-3', 'a2', 'host', 'accepted', 5)
    expect(wakes).toHaveLength(1)
    observer.dispose()
  })

  it('wakes a deliverable run while another run of the same settle still has a pending delivery', () => {
    const wakes: PiWakeDecision[] = []
    const observer = new PiSessionObserver({ now: () => 10_000 })
    let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
    observer.attachBridge({
      handoff: (value: typeof hooks) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: () => new Promise(() => undefined)
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1', onWake: (wake) => wakes.push(wake) })
    hooks!.onInstance('bridge-1', {
      snapshot: true, inspect: false, resultDelivery: true, stop: false, status: false, liveness: true, hostDelivery: true
    })
    const task = (event: string, runId: string, attemptId: string, state: string) => hooks!.onFrame({ type: 'task', event, task: {
      runId, attemptId, kind: 'subagent', state
    } })
    const delivery = (id: string, member: { runId: string; attemptId: string }, phase: string, revision: number) =>
      hooks!.onFrame({ type: 'delivery', delivery: {
        sessionId: 's', deliveryId: id, members: [member], owner: 'host', phase, revision
      } })
    task('started', 'r', 'a1', 'running')
    task('started', 'r', 'a2', 'running')
    task('started', 'z', 'b1', 'running')
    observer.observe({ type: 'agent_settled' })
    delivery('d-1', { runId: 'r', attemptId: 'a1' }, 'accepted', 1)
    delivery('d-2', { runId: 'r', attemptId: 'a2' }, 'pending', 2)
    delivery('d-z', { runId: 'z', attemptId: 'b1' }, 'accepted', 3)
    task('terminal', 'r', 'a1', 'complete')
    task('terminal', 'r', 'a2', 'complete')
    task('terminal', 'z', 'b1', 'complete')
    expect(wakes).toEqual([{ taskIds: ['z'], reason: 'terminal' }])
    delivery('d-2', { runId: 'r', attemptId: 'a2' }, 'accepted', 4)
    expect(wakes).toEqual([
      { taskIds: ['z'], reason: 'terminal' },
      { taskIds: ['r'], reason: 'terminal' }
    ])
    delivery('d-1', { runId: 'r', attemptId: 'a1' }, 'accepted', 5)
    expect(wakes).toHaveLength(2)
    observer.dispose()
  })

  it('wakes a deliverable run even when another tracked run has no delivery evidence yet', () => {
    const wakes: PiWakeDecision[] = []
    const observer = new PiSessionObserver({ now: () => 10_000 })
    let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
    observer.attachBridge({
      handoff: (value: typeof hooks) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: () => new Promise(() => undefined)
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1', onWake: (wake) => wakes.push(wake) })
    hooks!.onInstance('bridge-1', {
      snapshot: true, inspect: false, resultDelivery: true, stop: false, status: false, liveness: true, hostDelivery: true
    })
    const task = (event: string, runId: string, attemptId: string, state: string) => hooks!.onFrame({ type: 'task', event, task: {
      runId, attemptId, kind: 'subagent', state
    } })
    task('started', 'r', 'a1', 'running')
    task('started', 'z', 'b1', 'running')
    observer.observe({ type: 'agent_settled' })
    hooks!.onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: 'd-z', members: [{ runId: 'z', attemptId: 'b1' }],
      owner: 'host', phase: 'accepted', revision: 1
    } })
    task('terminal', 'r', 'a1', 'complete')
    task('terminal', 'z', 'b1', 'complete')
    expect(wakes).toEqual([{ taskIds: ['z'], reason: 'terminal' }])
    hooks!.onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: 'd-r', members: [{ runId: 'r', attemptId: 'a1' }],
      owner: 'host', phase: 'accepted', revision: 2
    } })
    expect(wakes).toEqual([
      { taskIds: ['z'], reason: 'terminal' },
      { taskIds: ['r'], reason: 'terminal' }
    ])
    observer.dispose()
  })

  it('wakes for a new attempt of the same runId tracked in a later settle', () => {
    const wakes: PiWakeDecision[] = []
    const observer = new PiSessionObserver({ now: () => 10_000 })
    let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
    observer.attachBridge({
      handoff: (value: typeof hooks) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: () => new Promise(() => undefined)
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1', onWake: (wake) => wakes.push(wake) })
    hooks!.onInstance('bridge-1', {
      snapshot: true, inspect: false, resultDelivery: true, stop: false, status: false, liveness: true, hostDelivery: true
    })
    const task = (event: string, attemptId: string, state: string) => hooks!.onFrame({ type: 'task', event, task: {
      runId: 'r', attemptId, kind: 'subagent', state
    } })
    task('started', 'a1', 'running')
    observer.observe({ type: 'agent_settled' })
    hooks!.onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: 'd-1', members: [{ runId: 'r', attemptId: 'a1' }],
      owner: 'host', phase: 'accepted', revision: 1, receiptId: 'receipt-1'
    } })
    task('terminal', 'a1', 'complete')
    expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    // A later turn revives the run with a new attempt and its own accepted delivery.
    observer.observe({ type: 'agent_start' }, true)
    task('started', 'a2', 'running')
    observer.observe({ type: 'agent_settled' })
    hooks!.onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: 'd-2', members: [{ runId: 'r', attemptId: 'a2' }],
      owner: 'host', phase: 'accepted', revision: 2, receiptId: 'receipt-2'
    } })
    task('terminal', 'a2', 'complete')
    expect(wakes).toEqual([
      { taskIds: ['r'], reason: 'terminal' },
      { taskIds: ['r'], reason: 'terminal' }
    ])
    observer.dispose()
  })

  it('keeps following a tracked widget attempt after a bridge snapshot names its real attempt', async () => {
    const wakes: PiWakeDecision[] = []
    let reply: Record<string, unknown> = { sessionId: 's', complete: true, revision: 1, tasks: [] }
    let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void } | undefined
    const observer = new PiSessionObserver({ now: () => 10_000 })
    observer.attachBridge({
      handoff: (value: typeof hooks) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async () => ({ ok: true, data: reply })
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1', onWake: (wake) => wakes.push(wake) })
    hooks!.onInstance('bridge-1', {
      snapshot: false, inspect: false, resultDelivery: true, stop: false, status: false, liveness: true, hostDelivery: true
    })
    observer.observe(widget([{ id: 'r', state: 'running' }], 1))
    observer.observe({ type: 'agent_settled' })
    reply = { sessionId: 's', complete: true, revision: 1,
      tasks: [{ runId: 'r', attemptId: 'a1', kind: 'subagent', label: 'r', state: 'running' }],
      deliveries: [{ sessionId: 's', deliveryId: 'd-1', members: [{ runId: 'r', attemptId: 'a1' }],
        owner: 'host', phase: 'accepted', revision: 1 }] }
    await observer.refreshBackgroundWork()
    expect(observer.tasks.task('r', 'a1')?.state).toBe('running')
    observer.observe(widget([{ id: 'r', attemptId: 'a1', state: 'complete' }], 2))
    expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    observer.dispose()
  })

  it('queues an ordinary resync inside the throttle window while a read is in flight', async () => {
    let now = 10_000
    const observer = new PiSessionObserver({ now: () => now })
    const reads: Array<(reply: unknown) => void> = []
    observer.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: () => new Promise((resolve) => { reads.push(resolve) })
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    observer.observe(widget([{ id: 'a', state: 'running' }], 1))
    expect(reads).toHaveLength(1)
    // A widget update inside the 1s throttle still needs the capabilities from a fresh read.
    now = 10_500
    observer.observe(widget([{ id: 'a', state: 'running' }], 2))
    expect(reads).toHaveLength(1)
    reads[0]({ ok: true, data: { sessionId: 's', complete: true, revision: 1, tasks: [
      { runId: 'a', attemptId: 'a', kind: 'subagent', label: 'a', state: 'running' }
    ] } })
    await tick()
    expect(reads).toHaveLength(2)
    reads[1]({ ok: true, data: { sessionId: 's', complete: true, revision: 2, tasks: [
      { runId: 'a', attemptId: 'a', kind: 'subagent', label: 'a', state: 'running', canInspect: true, canStop: true }
    ] } })
    await tick()
    expect(observer.tasks.task('a', 'a')).toMatchObject({ canInspect: true, canStop: true })
    observer.dispose()
  })

  it('does not re-advertise stop from a snapshot requested before the accepted stop', async () => {
    let now = 1_000
    const reads: Array<(reply: unknown) => void> = []
    let stopRequests = 0
    const observer = new PiSessionObserver({ now: () => now })
    observer.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: (op: string) => {
        if (op === 'stop') {
          stopRequests += 1
          return Promise.resolve({ ok: true, data: { status: 'stopping' } })
        }
        return new Promise((resolve) => { reads.push(resolve) })
      }
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    const first = observer.refreshBackgroundWork()
    reads[0]({ ok: true, data: { sessionId: 's', complete: true, revision: 1, tasks: [
      { runId: 'a', attemptId: 'a1', kind: 'subagent', label: 'a', state: 'running', canInspect: true, canStop: true }
    ] } })
    await first
    now = 2_000
    const pending = observer.refreshBackgroundWork()
    now = 2_100
    await expect(observer.stop('a', { attemptId: 'a1' })).resolves.toMatchObject({ status: 'requested' })
    expect(observer.tasks.task('a', 'a1')?.canStop).toBe(false)
    reads[1]({ ok: true, data: { sessionId: 's', complete: true, revision: 2, tasks: [
      { runId: 'a', attemptId: 'a1', kind: 'subagent', label: 'a', state: 'running', canInspect: true, canStop: true }
    ] } })
    await pending
    expect(observer.tasks.task('a', 'a1')?.canStop).toBe(false)
    await expect(observer.stop('a', { attemptId: 'a1' })).resolves.toMatchObject({ status: 'unavailable' })
    expect(stopRequests).toBe(1)
    observer.dispose()
  })

  it('pairs capabilities with the exact accepted row after invalid and padded identities', async () => {
    const observer = new PiSessionObserver({ now: () => 100 })
    observer.attachBridge({
      handoff() {}, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async () => ({ ok: true, data: { sessionId: 's', complete: true, revision: 1, tasks: [
        { runId: 'worker', attemptId: 'a1', toolCallId: 'bad\u0000tool', state: 'running', canInspect: false, canStop: true },
        { runId: ' worker ', attemptId: ' a1 ', toolCallId: ' launch ', state: 'running', canInspect: true, canStop: false }
      ] } })
    } as never)
    try {
      observer.bind({ sessionId: 's', runId: 'run-1' })
      await observer.refreshBackgroundWork()
      expect(observer.tasks.snapshot().tasks).toHaveLength(1)
      expect(observer.tasks.task('worker', 'a1')).toMatchObject({ toolCallId: 'launch', canInspect: true, canStop: false })
      await expect(observer.stop('worker', { attemptId: 'a1' })).resolves.toMatchObject({ status: 'unavailable' })
    } finally { observer.dispose() }
  })

  it('does not apply capabilities from a stale or refused snapshot row', async () => {
    let now = 100
    const reads: Array<(reply: unknown) => void> = []
    const observer = new PiSessionObserver({ now: () => now })
    observer.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: () => new Promise((resolve) => { reads.push(resolve) })
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    const first = observer.refreshBackgroundWork()
    reads[0]({ ok: true, data: { sessionId: 's', complete: true, revision: 1, tasks: [
      { runId: 'a', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running',
        childId: 'c1', toolCallId: 'call-1', parentId: 'p1', canInspect: false, canStop: false }
    ] } })
    await first
    // A conflicting snapshot row keeps the existing identity and must not overwrite its capabilities.
    now = 200
    const conflict = observer.refreshBackgroundWork()
    reads[1]({ ok: true, data: { sessionId: 's', complete: true, revision: 2, tasks: [
      { runId: 'a', attemptId: 'a1', kind: 'subagent', label: 'other', state: 'complete',
        childId: 'c2', toolCallId: 'call-1', parentId: 'p1', canInspect: true, canStop: true }
    ] } })
    await conflict
    expect(observer.tasks.task('a', 'a1')).toMatchObject({
      state: 'running', label: 'worker', childId: 'c1', canInspect: false, canStop: false
    })
    // A snapshot requested before newer task evidence cannot overwrite capabilities either.
    now = 300
    const stale = observer.refreshBackgroundWork()
    now = 350
    observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'subagent-notify', details: { runId: 'a', attemptId: 'a1', state: 'running' }
    } })
    reads[2]({ ok: true, data: { sessionId: 's', complete: true, revision: 3, tasks: [
      { runId: 'a', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running',
        childId: 'c1', toolCallId: 'call-1', parentId: 'p1', canInspect: true, canStop: true }
    ] } })
    await stale
    expect(observer.tasks.task('a', 'a1')).toMatchObject({ canInspect: false, canStop: false })
    observer.dispose()
  })

  it('does not apply capabilities from a stale sibling row to another accepted attempt of the run', async () => {
    let now = 100
    const reads: Array<(reply: unknown) => void> = []
    const observer = new PiSessionObserver({ now: () => now })
    observer.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: () => new Promise((resolve) => { reads.push(resolve) })
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    const first = observer.refreshBackgroundWork()
    reads[0]({ ok: true, data: { sessionId: 's', complete: true, revision: 1, tasks: [
      { runId: 'r', attemptId: 'a1', kind: 'subagent', label: 'r', state: 'running', canInspect: false, canStop: false },
      { runId: 'r', attemptId: 'a2', kind: 'subagent', label: 'r', state: 'running', canInspect: false, canStop: false }
    ] } })
    await first
    now = 200
    const second = observer.refreshBackgroundWork()
    now = 250
    observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'subagent-notify', details: { runId: 'r', attemptId: 'a2', state: 'running' }
    } })
    reads[1]({ ok: true, data: { sessionId: 's', complete: true, revision: 2, tasks: [
      { runId: 'r', attemptId: 'a1', kind: 'subagent', label: 'r', state: 'running', canInspect: false, canStop: false },
      { runId: 'r', attemptId: 'a2', kind: 'subagent', label: 'r', state: 'running', canInspect: true, canStop: true }
    ] } })
    await second
    expect(observer.tasks.task('r', 'a1')).toMatchObject({ canInspect: false, canStop: false })
    expect(observer.tasks.task('r', 'a2')).toMatchObject({ canInspect: false, canStop: false })
    observer.dispose()
  })

  it('does not apply capabilities from a refused duplicate row for an accepted attempt', async () => {
    const reads: Array<(reply: unknown) => void> = []
    const observer = new PiSessionObserver({ now: () => 100 })
    observer.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: () => new Promise((resolve) => { reads.push(resolve) })
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    const first = observer.refreshBackgroundWork()
    reads[0]({ ok: true, data: { sessionId: 's', complete: true, revision: 1, tasks: [
      { runId: 'r', attemptId: 'a1', kind: 'subagent', label: 'r', state: 'complete', canInspect: false, canStop: false },
      { runId: 'r', attemptId: 'a1', kind: 'subagent', label: 'r', state: 'running', canInspect: true, canStop: true }
    ] } })
    await first
    expect(observer.tasks.task('r', 'a1')).toMatchObject({ state: 'complete', canInspect: false, canStop: false })
    observer.dispose()
  })

  it('does not apply capabilities from a conflicting duplicate row while keeping the accepted row', async () => {
    const reads: Array<(reply: unknown) => void> = []
    const observer = new PiSessionObserver({ now: () => 100 })
    observer.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: () => new Promise((resolve) => { reads.push(resolve) })
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    const first = observer.refreshBackgroundWork()
    reads[0]({ ok: true, data: { sessionId: 's', complete: true, revision: 1, tasks: [
      { runId: 'r', attemptId: 'a1', kind: 'subagent', label: 'r', state: 'running',
        childId: 'c1', canInspect: false, canStop: false }
    ] } })
    await first
    const second = observer.refreshBackgroundWork()
    reads[1]({ ok: true, data: { sessionId: 's', complete: true, revision: 2, tasks: [
      { runId: 'r', attemptId: 'a1', kind: 'subagent', label: 'r', state: 'running',
        childId: 'c1', canInspect: false, canStop: false },
      { runId: 'r', attemptId: 'a1', kind: 'subagent', label: 'r', state: 'running',
        childId: 'c2', canInspect: true, canStop: true }
    ] } })
    await second
    expect(observer.tasks.task('r', 'a1')).toMatchObject({ childId: 'c1', canInspect: false, canStop: false })
    observer.dispose()
  })

  it('applies capabilities from both accepted duplicate rows in snapshot order', async () => {
    const reads: Array<(reply: unknown) => void> = []
    const observer = new PiSessionObserver({ now: () => 100 })
    observer.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: () => new Promise((resolve) => { reads.push(resolve) })
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    const first = observer.refreshBackgroundWork()
    reads[0]({ ok: true, data: { sessionId: 's', complete: true, revision: 1, tasks: [
      { runId: 'r', attemptId: 'a1', kind: 'subagent', label: 'r', state: 'running', canInspect: false, canStop: false },
      { runId: 'r', attemptId: 'a1', kind: 'subagent', label: 'r', state: 'running', canInspect: true, canStop: true }
    ] } })
    await first
    expect(observer.tasks.task('r', 'a1')).toMatchObject({ canInspect: true, canStop: true })
    observer.dispose()
  })

  it.each([undefined, 'leaf-1'])('tracks every task in a multi-result receipt, including a lone child owner (%s)', (id) => {
    const { observer, wakes } = bound()
    observer.observe({
      type: 'tool_execution_start', toolCallId: 'call-multi', toolName: 'subagent', args: { description: 'fan out' }
    })
    observer.observe({ type: 'agent_settled' })
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'call-multi', toolName: 'subagent',
      result: { details: { results: [
        { asyncId: 'r1', attemptId: 'a1', status: 'running' },
        { asyncId: 'r2', id, attemptId: 'a2', status: 'running' }
      ] } }
    })
    expect(observer.tasks.task('tool:call-multi')).toBeUndefined()
    expect(observer.tasks.task('r1', 'a1')).toMatchObject({ state: 'running', toolCallId: 'call-multi' })
    expect(observer.tasks.task('r2', 'a2')).toMatchObject({ state: 'running', toolCallId: 'call-multi' })
    expect(wakes).toEqual([])
    const complete = (runId: string, attemptId: string) => observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'subagent-notify', details: { runId, attemptId, state: 'complete' }
    } })
    complete('r1', 'a1')
    expect(wakes).toEqual([])
    complete('r2', 'a2')
    expect(wakes).toEqual([{ taskIds: ['r1', 'r2'], reason: 'terminal' }])
    complete('r2', 'a2')
    expect(wakes).toHaveLength(1)
    observer.dispose()
  })

  it('keeps tracking a launch sibling created after a snapshot promoted the tracked attempt', async () => {
    const wakes: PiWakeDecision[] = []
    const observer = new PiSessionObserver({ now: () => 10_000 })
    let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
    let fullReads = 0
    observer.attachBridge({
      handoff: (value: typeof hooks) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: (op: string, params: Record<string, unknown>) => {
        if (op !== 'readTasks' || params.id || fullReads++ > 0) {
          return Promise.resolve({ ok: false, error: { code: 'unsupported', message: 'none' } })
        }
        return Promise.resolve({ ok: true, data: {
          sessionId: 's', complete: true, revision: 1, tasks: [
            { runId: 'r', attemptId: 'a1', kind: 'subagent', label: 'r', state: 'running', toolCallId: 'call-multi' }
          ]
        } })
      }
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1', onWake: (wake) => wakes.push(wake) })
    hooks!.onInstance('bridge-1', {
      snapshot: false, inspect: false, resultDelivery: true, stop: false, status: false, liveness: true, hostDelivery: true
    })
    observer.observe({
      type: 'tool_execution_start', toolCallId: 'call-multi', toolName: 'subagent', args: { description: 'fan out' }
    })
    await observer.refreshBackgroundWork()
    expect(observer.tasks.task('r', 'a1')).toMatchObject({ state: 'running', toolCallId: 'call-multi' })
    observer.observe({ type: 'agent_settled' })
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'call-multi', toolName: 'subagent',
      result: { details: { results: [
        { asyncId: 'r', attemptId: 'a1', status: 'running' },
        { asyncId: 'r', attemptId: 'a2', status: 'running' }
      ] } }
    })
    expect(observer.tasks.task('r', 'a2')).toMatchObject({ state: 'running', toolCallId: 'call-multi' })
    hooks!.onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: 'd-1',
      members: [{ runId: 'r', attemptId: 'a1' }],
      owner: 'host', phase: 'accepted', revision: 1, receiptId: 'receipt-1'
    } })
    hooks!.onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: 'd-2',
      members: [{ runId: 'r', attemptId: 'a2' }],
      owner: 'host', phase: 'accepted', revision: 2, receiptId: 'receipt-2'
    } })
    const complete = (attemptId: string) => observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'subagent-notify', details: { runId: 'r', attemptId, state: 'complete' }
    } })
    complete('a1')
    // a2 is still running; waking now would report the settled turn before its result exists.
    expect(wakes).toEqual([])
    complete('a2')
    expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    expect(observer.backgroundPinIds()).toEqual(expect.arrayContaining(['a1', 'a2']))
    observer.dispose()
  })

  it('waits for every attempt from a multi-result launch against one shared host delivery', () => {
    const wakes: PiWakeDecision[] = []
    const observer = new PiSessionObserver({ now: () => 10_000 })
    let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
    observer.attachBridge({
      handoff: (value: typeof hooks) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: () => new Promise(() => undefined)
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1', onWake: (wake) => wakes.push(wake) })
    hooks!.onInstance('bridge-1', {
      snapshot: true, inspect: false, resultDelivery: true, stop: false, status: false, liveness: true, hostDelivery: true
    })
    observer.observe({
      type: 'tool_execution_start', toolCallId: 'call-multi', toolName: 'subagent', args: { description: 'fan out' }
    })
    observer.observe({ type: 'agent_settled' })
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'call-multi', toolName: 'subagent',
      result: { details: { results: [
        { asyncId: 'r', attemptId: 'a1', status: 'running' },
        { asyncId: 'r', attemptId: 'a2', status: 'running' }
      ] } }
    })
    hooks!.onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: 'd-1',
      members: [{ runId: 'r', attemptId: 'a1' }, { runId: 'r', attemptId: 'a2' }],
      owner: 'host', phase: 'accepted', revision: 1
    } })
    const notify = (items: Array<Record<string, unknown>>) => observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'subagent-notify', details: { items }
    } })
    notify([{ runId: 'r', attemptId: 'a1', state: 'complete' }])
    expect(wakes).toEqual([])
    notify([{ runId: 'r', attemptId: 'a1', state: 'complete' }, { runId: 'r', attemptId: 'a2', state: 'complete' }])
    expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    notify([{ runId: 'r', attemptId: 'a1', state: 'complete' }, { runId: 'r', attemptId: 'a2', state: 'complete' }])
    expect(wakes).toHaveLength(1)
    observer.dispose()
  })

  it('keeps scoped ancestor bridge capabilities while refusing a conflicting duplicate row', async () => {
    const observer = new PiSessionObserver({ now: () => 100 })
    observer.attachBridge({
      handoff: () => undefined, bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async (op: string, params: Record<string, unknown>) => {
        if (op !== 'readTasks') return { ok: false, error: { code: 'unsupported', message: 'none' } }
        if (params.id === 'target') {
          return { ok: true, data: {
            sessionId: 's', instanceId: 'bridge-1', scope: { kind: 'task', id: 'target' }, complete: true, revision: 2,
            tasks: [{
              runId: 'root', attemptId: 'a-root', kind: 'subagent', label: 'root', state: 'running',
              canInspect: true, canStop: true,
              children: [{
                runId: 'mid', attemptId: 'a-mid', kind: 'subagent', label: 'mid', state: 'running',
                canInspect: true, canStop: false,
                children: [{
                  runId: 'target', attemptId: 'a-target', kind: 'subagent', label: 'target', state: 'running',
                  childId: 'c1', canInspect: false, canStop: false
                }]
              }]
            }, {
              runId: 'target', attemptId: 'a-target', kind: 'subagent', label: 'target', state: 'running',
              parentId: 'mid', childId: 'c2', canInspect: true, canStop: true
            }]
          } }
        }
        return { ok: true, data: {
          sessionId: 's', instanceId: 'bridge-1', scope: { kind: 'session' }, complete: true, revision: 1, tasks: []
        } }
      }
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1' })
    observer.observe(widget([{ id: 'target', attemptId: 'a-target', state: 'running' }], 1))
    await observer.refreshBackgroundWork()
    expect(observer.tasks.task('root', 'a-root')).toMatchObject({ canInspect: true, canStop: true })
    expect(observer.tasks.task('mid', 'a-mid')).toMatchObject({ canInspect: true, canStop: false })
    expect(observer.tasks.task('target', 'a-target')).toMatchObject({ canInspect: false, canStop: false })
    observer.dispose()
  })

  it('clears only the woken run so deferred attempts still wake and unpin later', () => {
    const wakes: PiWakeDecision[] = []
    const observer = new PiSessionObserver({ now: () => 10_000 })
    let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
    observer.attachBridge({
      handoff: (value: typeof hooks) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: () => new Promise(() => undefined)
    } as never)
    observer.bind({
      sessionId: 's', runId: 'run-1',
      onWake: (wake) => { wakes.push(wake); observer.clearTrackedWork(wake.taskIds) }
    })
    hooks!.onInstance('bridge-1', HOST_CAPS)
    const task = (event: string, runId: string, attemptId: string, state: string) => hooks!.onFrame({ type: 'task', event, task: {
      runId, attemptId, kind: 'subagent', state
    } })
    const delivery = (id: string, member: { runId: string; attemptId: string }, phase: string, revision: number) =>
      hooks!.onFrame({ type: 'delivery', delivery: {
        sessionId: 's', deliveryId: id, members: [member], owner: 'host', phase, revision
      } })
    task('started', 'r', 'a1', 'running')
    task('started', 'r', 'a2', 'running')
    task('started', 'z', 'b1', 'running')
    observer.observe({ type: 'agent_settled' })
    delivery('d-r1', { runId: 'r', attemptId: 'a1' }, 'accepted', 1)
    delivery('d-r2', { runId: 'r', attemptId: 'a2' }, 'pending', 2)
    delivery('d-z', { runId: 'z', attemptId: 'b1' }, 'accepted', 3)
    task('terminal', 'r', 'a1', 'complete')
    task('terminal', 'r', 'a2', 'complete')
    task('terminal', 'z', 'b1', 'complete')
    expect(wakes).toEqual([{ taskIds: ['z'], reason: 'terminal' }])
    expect(observer.backgroundPinIds()).toEqual(expect.arrayContaining(['a1', 'a2']))
    expect(observer.backgroundPinIds()).not.toContain('b1')
    delivery('d-r2', { runId: 'r', attemptId: 'a2' }, 'accepted', 4)
    expect(wakes).toEqual([
      { taskIds: ['z'], reason: 'terminal' },
      { taskIds: ['r'], reason: 'terminal' }
    ])
    expect(observer.backgroundPinIds()).toEqual([])
    delivery('d-r1', { runId: 'r', attemptId: 'a1' }, 'accepted', 5)
    delivery('d-r2', { runId: 'r', attemptId: 'a2' }, 'accepted', 6)
    expect(wakes).toHaveLength(2)
    observer.dispose()
  })

  it('recovers a deferred run after the woken run was cleared and delivery retried', async () => {
    const wakes: PiWakeDecision[] = []
    let reply: Record<string, unknown> = { sessionId: 's', complete: true, revision: 1, tasks: [] }
    const observer = new PiSessionObserver({ now: () => 10_000 })
    let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
    observer.attachBridge({
      handoff: (value: typeof hooks) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: async () => ({ ok: true, data: reply })
    } as never)
    observer.bind({
      sessionId: 's', runId: 'run-1',
      onWake: (wake) => { wakes.push(wake); observer.clearTrackedWork(wake.taskIds) }
    })
    hooks!.onInstance('bridge-1', HOST_CAPS)
    const task = (event: string, runId: string, attemptId: string, state: string) => hooks!.onFrame({ type: 'task', event, task: {
      runId, attemptId, kind: 'subagent', state
    } })
    const delivery = (id: string, member: { runId: string; attemptId: string }, phase: string, revision: number) =>
      hooks!.onFrame({ type: 'delivery', delivery: {
        sessionId: 's', deliveryId: id, members: [member], owner: 'host', phase, revision
      } })
    task('started', 'r', 'a1', 'running')
    task('started', 'z', 'b1', 'running')
    observer.observe({ type: 'agent_settled' })
    delivery('d-r', { runId: 'r', attemptId: 'a1' }, 'failed', 1)
    delivery('d-z', { runId: 'z', attemptId: 'b1' }, 'accepted', 2)
    task('terminal', 'r', 'a1', 'complete')
    task('terminal', 'z', 'b1', 'complete')
    expect(wakes).toEqual([{ taskIds: ['z'], reason: 'terminal' }])
    expect(observer.backgroundPinIds()).toEqual([])
    reply = {
      sessionId: 's', complete: true, revision: 2,
      tasks: [
        { runId: 'r', attemptId: 'a1', kind: 'subagent', label: 'r', state: 'complete' },
        { runId: 'z', attemptId: 'b1', kind: 'subagent', label: 'z', state: 'complete' }
      ],
      deliveries: [
        { sessionId: 's', deliveryId: 'd-r', members: [{ runId: 'r', attemptId: 'a1' }], owner: 'host', phase: 'accepted', revision: 2 },
        { sessionId: 's', deliveryId: 'd-z', members: [{ runId: 'z', attemptId: 'b1' }], owner: 'host', phase: 'accepted', revision: 3 }
      ]
    }
    await observer.refreshBackgroundWork()
    expect(wakes).toEqual([
      { taskIds: ['z'], reason: 'terminal' },
      { taskIds: ['r'], reason: 'terminal' }
    ])
    expect(observer.backgroundPinIds()).toEqual([])
    observer.dispose()
  })

  it('stops pinning and polling a host-failed terminal run but still wakes when its retry is accepted', async () => {
    vi.useFakeTimers()
    try {
      const wakes: PiWakeDecision[] = []
      const observer = new PiSessionObserver({ now: () => 10_000 })
      const resync = vi.spyOn(observer as unknown as { resync(force: boolean): Promise<void> }, 'resync')
      let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
      observer.attachBridge({
        handoff: (value: typeof hooks) => { hooks = value },
        bindSession() {}, accept() { return false }, dispose: async () => undefined,
        request: async () => ({ ok: false, error: { code: 'disabled', message: 'test bridge has no snapshot' } })
      } as never)
      observer.bind({
        sessionId: 's', runId: 'run-1',
        onWake: (wake) => { wakes.push(wake); observer.clearTrackedWork(wake.taskIds) }
      })
      hooks!.onInstance('bridge-1', HOST_CAPS)
      hooks!.onFrame({ type: 'task', event: 'started', task: {
        runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'running'
      } })
      observer.observe({ type: 'agent_settled' })
      const delivery = (id: string, phase: string, revision: number) => hooks!.onFrame({ type: 'delivery', delivery: {
        sessionId: 's', deliveryId: id, members: [{ runId: 'r', attemptId: 'a1' }],
        owner: 'host', phase, revision
      } })
      delivery('d-1', 'failed', 1)
      hooks!.onFrame({ type: 'task', event: 'terminal', task: {
        runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'complete'
      } })
      expect(wakes).toEqual([])
      expect(observer.backgroundPinIds()).toEqual([])
      resync.mockClear()
      await vi.advanceTimersByTimeAsync(3_000)
      expect(resync).not.toHaveBeenCalled()
      delivery('d-2', 'pending', 2)
      expect(observer.backgroundPinIds()).toEqual(['a1'])
      delivery('d-2', 'accepted', 3)
      expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
      expect(observer.backgroundPinIds()).toEqual([])
      observer.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a host-failed terminal run unpinned while a sibling is active or unknown', async () => {
    vi.useFakeTimers()
    try {
      const wakes: PiWakeDecision[] = []
      const observer = new PiSessionObserver({ now: () => 10_000 })
      const resync = vi.spyOn(observer as unknown as { resync(force: boolean): Promise<void> }, 'resync')
      let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
      let reply: Record<string, unknown> = { sessionId: 's', complete: true, revision: 1, tasks: [] }
      observer.attachBridge({
        handoff: (value: typeof hooks) => { hooks = value },
        bindSession() {}, accept() { return false }, dispose: async () => undefined,
        request: async () => ({ ok: true, data: reply })
      } as never)
      observer.bind({ sessionId: 's', runId: 'run-1', onWake: (wake) => wakes.push(wake) })
      hooks!.onInstance('bridge-1', { ...HOST_CAPS, snapshot: true })
      const task = (event: string, runId: string, attemptId: string, state: string) => hooks!.onFrame({ type: 'task', event, task: {
        runId, attemptId, kind: 'subagent', state
      } })
      const row = (runId: string, attemptId: string, state: string) => ({
        runId, attemptId, kind: 'subagent', label: runId, state
      })
      task('started', 'r', 'a1', 'running')
      task('started', 'b', 'b1', 'running')
      observer.observe({ type: 'agent_settled' })
      reply = { sessionId: 's', complete: true, revision: 2, tasks: [row('r', 'a1', 'complete'), row('b', 'b1', 'running')] }
      hooks!.onFrame({ type: 'delivery', delivery: {
        sessionId: 's', deliveryId: 'd-a', members: [{ runId: 'r', attemptId: 'a1' }],
        owner: 'host', phase: 'failed', revision: 1
      } })
      task('terminal', 'r', 'a1', 'complete')
      expect(observer.backgroundPinIds()).toEqual(['b1'])
      reply = { sessionId: 's', complete: true, revision: 3, tasks: [row('r', 'a1', 'complete')] }
      await observer.refreshBackgroundWork()
      expect(observer.tasks.task('b', 'b1')).toMatchObject({ state: 'running', evidence: 'unconfirmed' })
      expect(observer.backgroundPinIds()).toEqual([])
      resync.mockClear()
      await vi.advanceTimersByTimeAsync(3_000)
      expect(resync).not.toHaveBeenCalled()
      expect(wakes).toEqual([])
      observer.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('releases a terminal non-host run per run while a sibling is active or unconfirmed', async () => {
    vi.useFakeTimers()
    try {
      for (const owner of ['native', 'intercom', 'none'] as const) {
        const wakes: PiWakeDecision[] = []
        const observer = new PiSessionObserver({ now: () => 10_000 })
        const resync = vi.spyOn(observer as unknown as { resync(force: boolean): Promise<void> }, 'resync')
        let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
        let reply: Record<string, unknown> = { sessionId: 's', complete: true, revision: 1, tasks: [] }
        observer.attachBridge({
          handoff: (value: typeof hooks) => { hooks = value },
          bindSession() {}, accept() { return false }, dispose: async () => undefined,
          request: async () => ({ ok: true, data: reply })
        } as never)
        observer.bind({ sessionId: 's', runId: 'run-1', onWake: (wake) => wakes.push(wake) })
        hooks!.onInstance('bridge-1', { ...HOST_CAPS, snapshot: true })
        const task = (event: string, runId: string, attemptId: string, state: string) => hooks!.onFrame({ type: 'task', event, task: {
          runId, attemptId, kind: 'subagent', state
        } })
        const row = (runId: string, attemptId: string, state: string) => ({
          runId, attemptId, kind: 'subagent', label: runId, state
        })
        task('started', 'r', 'a1', 'running')
        task('started', 'b', 'b1', 'running')
        observer.observe({ type: 'agent_settled' })
        hooks!.onFrame({ type: 'delivery', delivery: {
          sessionId: 's', deliveryId: 'd-r', members: [{ runId: 'r', attemptId: 'a1' }],
          owner, phase: 'accepted', revision: 1
        } })
        task('terminal', 'r', 'a1', 'complete')
        expect(observer.backgroundPinIds(), owner).toEqual(['b1'])
        expect(observer.tasks.task('b', 'b1')).toMatchObject({ state: 'running', evidence: 'confirmed' })
        reply = { sessionId: 's', complete: true, revision: 2, tasks: [row('r', 'a1', 'complete')] }
        await observer.refreshBackgroundWork()
        expect(observer.tasks.task('b', 'b1')).toMatchObject({ state: 'running', evidence: 'unconfirmed' })
        expect(observer.backgroundPinIds(), owner).toEqual([])
        expect(wakes, owner).toEqual([])
        resync.mockClear()
        await vi.advanceTimersByTimeAsync(3_000)
        expect(resync).not.toHaveBeenCalled()
        observer.dispose()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a terminal non-host pending or unnegotiated host run deferred with an unconfirmed sibling', async () => {
    for (const mode of ['pending-native', 'unnegotiated-host'] as const) {
      const wakes: PiWakeDecision[] = []
      const observer = new PiSessionObserver({ now: () => 10_000 })
      let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
      observer.attachBridge({
        handoff: (value: typeof hooks) => { hooks = value },
        bindSession() {}, accept() { return false }, dispose: async () => undefined,
        request: async () => ({ ok: true, data: {
          sessionId: 's', complete: true, revision: 2,
          tasks: [{ runId: 'r', attemptId: 'a1', kind: 'subagent', label: 'r', state: 'complete' }]
        } })
      } as never)
      observer.bind({ sessionId: 's', runId: 'run-1', onWake: (wake) => wakes.push(wake) })
      hooks!.onInstance('bridge-1', mode === 'pending-native' ? { ...HOST_CAPS, snapshot: true } : { ...HOST_CAPS, snapshot: true, hostDelivery: undefined })
      for (const [runId, attemptId] of [['r', 'a1'], ['b', 'b1']] as const) {
        hooks!.onFrame({ type: 'task', event: 'started', task: { runId, attemptId, kind: 'subagent', state: 'running' } })
      }
      observer.observe({ type: 'agent_settled' })
      hooks!.onFrame({ type: 'delivery', delivery: {
        sessionId: 's', deliveryId: 'd-r', members: [{ runId: 'r', attemptId: 'a1' }],
        owner: mode === 'pending-native' ? 'native' : 'host', phase: mode === 'pending-native' ? 'pending' : 'accepted', revision: 1
      } })
      hooks!.onFrame({ type: 'task', event: 'terminal', task: { runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'complete' } })
      await observer.refreshBackgroundWork()
      expect(observer.tasks.task('b', 'b1'), mode).toMatchObject({ state: 'running', evidence: 'unconfirmed' })
      expect(observer.backgroundPinIds(), mode).toContain('a1')
      expect(wakes, mode).toEqual([])
      observer.dispose()
    }
  })

  it('releases a host-failed terminal run without later events and starts a reopened observer clean', async () => {
    vi.useFakeTimers()
    try {
      const wakes: PiWakeDecision[] = []
      const observer = new PiSessionObserver({ now: () => 10_000 })
      const resync = vi.spyOn(observer as unknown as { resync(force: boolean): Promise<void> }, 'resync')
      let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
      observer.attachBridge({
        handoff: (value: typeof hooks) => { hooks = value },
        bindSession() {}, accept() { return false }, dispose: async () => undefined,
        request: async () => ({ ok: false, error: { code: 'disabled', message: 'test bridge has no snapshot' } })
      } as never)
      observer.bind({ sessionId: 's', runId: 'run-1', onWake: (wake) => wakes.push(wake) })
      hooks!.onInstance('bridge-1', HOST_CAPS)
      hooks!.onFrame({ type: 'task', event: 'started', task: {
        runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'running'
      } })
      observer.observe({ type: 'agent_settled' })
      hooks!.onFrame({ type: 'delivery', delivery: {
        sessionId: 's', deliveryId: 'd-1', members: [{ runId: 'r', attemptId: 'a1' }],
        owner: 'host', phase: 'failed', revision: 1
      } })
      hooks!.onFrame({ type: 'task', event: 'terminal', task: {
        runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'complete'
      } })
      expect(observer.backgroundPinIds()).toEqual([])
      resync.mockClear()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(resync).not.toHaveBeenCalled()
      observer.dispose()

      const reopenedWakes: PiWakeDecision[] = []
      const reopened = new PiSessionObserver({ now: () => 10_000 })
      const reopenedResync = vi.spyOn(reopened as unknown as { resync(force: boolean): Promise<void> }, 'resync')
      let reopenedHooks: { onInstance: (id: string, caps: Record<string, unknown>) => void } | undefined
      reopened.attachBridge({
        handoff: (value: typeof reopenedHooks) => { reopenedHooks = value },
        bindSession() {}, accept() { return false }, dispose: async () => undefined,
        request: async () => ({ ok: true, data: {
          sessionId: 's', complete: true, revision: 1,
          tasks: [{ runId: 'r', attemptId: 'a1', kind: 'subagent', label: 'r', state: 'complete' }],
          deliveries: [{ sessionId: 's', deliveryId: 'd-1', members: [{ runId: 'r', attemptId: 'a1' }], owner: 'host', phase: 'failed', revision: 1 }]
        } })
      } as never)
      reopened.bind({ sessionId: 's', runId: 'run-2', onWake: (wake) => reopenedWakes.push(wake) })
      reopenedHooks!.onInstance('bridge-2', { ...HOST_CAPS, snapshot: true })
      await reopened.refreshBackgroundWork()
      expect(reopened.tasks.task('r', 'a1')?.state).toBe('complete')
      expect(reopened.backgroundPinIds()).toEqual([])
      reopenedResync.mockClear()
      await vi.advanceTimersByTimeAsync(3_000)
      expect(reopenedResync).not.toHaveBeenCalled()
      expect(reopenedWakes).toEqual([])
      reopened.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('wakes a host-failed terminal run when its retried batch reuses the delivery id', () => {
    const wakes: PiWakeDecision[] = []
    const observer = new PiSessionObserver({ now: () => 10_000 })
    let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
    observer.attachBridge({
      handoff: (value: typeof hooks) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: () => new Promise(() => undefined)
    } as never)
    observer.bind({
      sessionId: 's', runId: 'run-1',
      onWake: (wake) => { wakes.push(wake); observer.clearTrackedWork(wake.taskIds) }
    })
    hooks!.onInstance('bridge-1', HOST_CAPS)
    hooks!.onFrame({ type: 'task', event: 'started', task: {
      runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'running'
    } })
    observer.observe({ type: 'agent_settled' })
    const delivery = (phase: string, revision: number) => hooks!.onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: 'd-1', members: [{ runId: 'r', attemptId: 'a1' }],
      owner: 'host', phase, revision, ...(phase === 'accepted' ? { receiptId: 'receipt-1' } : {})
    } })
    delivery('failed', 1)
    hooks!.onFrame({ type: 'task', event: 'terminal', task: {
      runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'complete'
    } })
    expect(wakes).toEqual([])
    expect(observer.backgroundPinIds()).toEqual([])
    delivery('accepted', 2)
    expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    expect(observer.backgroundPinIds()).toEqual([])
    delivery('accepted', 3)
    expect(wakes).toHaveLength(1)
    observer.dispose()
  })

  it('unpins a failed host retry that fails again and wakes only on the accepted delivery', () => {
    const wakes: PiWakeDecision[] = []
    const observer = new PiSessionObserver({ now: () => 10_000 })
    let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
    observer.attachBridge({
      handoff: (value: typeof hooks) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: () => new Promise(() => undefined)
    } as never)
    observer.bind({
      sessionId: 's', runId: 'run-1',
      onWake: (wake) => { wakes.push(wake); observer.clearTrackedWork(wake.taskIds) }
    })
    hooks!.onInstance('bridge-1', HOST_CAPS)
    hooks!.onFrame({ type: 'task', event: 'started', task: {
      runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'running'
    } })
    observer.observe({ type: 'agent_settled' })
    const delivery = (id: string, phase: string, revision: number) => hooks!.onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: id, members: [{ runId: 'r', attemptId: 'a1' }],
      owner: 'host', phase, revision
    } })
    delivery('d-1', 'failed', 1)
    hooks!.onFrame({ type: 'task', event: 'terminal', task: {
      runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'complete'
    } })
    expect(observer.backgroundPinIds()).toEqual([])
    delivery('d-2', 'pending', 2)
    expect(observer.backgroundPinIds()).toEqual(['a1'])
    delivery('d-2', 'failed', 3)
    expect(observer.backgroundPinIds()).toEqual([])
    delivery('d-3', 'accepted', 4)
    expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    expect(observer.backgroundPinIds()).toEqual([])
    delivery('d-3', 'accepted', 5)
    expect(wakes).toHaveLength(1)
    observer.dispose()
  })

  it('releases terminal native and intercom owned runs without waking or pinning', () => {
    for (const owner of ['native', 'intercom', 'none'] as const) {
      const wakes: PiWakeDecision[] = []
      const observer = new PiSessionObserver({ now: () => 10_000 })
      let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
      observer.attachBridge({
        handoff: (value: typeof hooks) => { hooks = value },
        bindSession() {}, accept() { return false }, dispose: async () => undefined,
        request: () => new Promise(() => undefined)
      } as never)
      observer.bind({ sessionId: 's', runId: 'run-1', onWake: (wake) => wakes.push(wake) })
      hooks!.onInstance('bridge-1', HOST_CAPS)
      hooks!.onFrame({ type: 'task', event: 'started', task: {
        runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'running'
      } })
      observer.observe({ type: 'agent_settled' })
      hooks!.onFrame({ type: 'delivery', delivery: {
        sessionId: 's', deliveryId: `d-${owner}`, members: [{ runId: 'r', attemptId: 'a1' }],
        owner, phase: 'accepted', revision: 1
      } })
      hooks!.onFrame({ type: 'task', event: 'terminal', task: {
        runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'complete'
      } })
      expect(wakes).toEqual([])
      expect(observer.backgroundPinIds()).toEqual([])
      observer.dispose()
    }
  })
})

describe('Pi host delivery capability negotiation', () => {
  function bridgeHarness(clearOnWake = false) {
    const wakes: PiWakeDecision[] = []
    const observer = new PiSessionObserver({ now: () => 10_000 })
    let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
    observer.attachBridge({
      handoff: (value: typeof hooks) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: () => new Promise(() => undefined)
    } as never)
    observer.bind({
      sessionId: 's', runId: 'run-1',
      onWake: (wake) => {
        wakes.push(wake)
        if (clearOnWake) observer.clearTrackedWork(wake.taskIds)
      }
    })
    return { observer, wakes, hooks: () => hooks! }
  }

  function terminalHostRun(hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void }, observer: PiSessionObserver) {
    hooks.onFrame({ type: 'task', event: 'started', task: {
      runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'running'
    } })
    observer.observe({ type: 'agent_settled' })
    hooks.onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: 'd-host', members: [{ runId: 'r', attemptId: 'a1' }],
      owner: 'host', phase: 'accepted', revision: 1
    } })
    hooks.onFrame({ type: 'task', event: 'terminal', task: {
      runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'complete'
    } })
  }

  it('uses canonical task and delivery ids without aliasing malformed bridge evidence', () => {
    const { observer, wakes, hooks } = bridgeHarness(true)
    try {
      hooks().onInstance('bridge-1', HOST_CAPS)
      hooks().onFrame({ type: 'task', event: 'started', task: {
        runId: ' worker ', attemptId: ' a b ', state: 'running'
      } })
      observer.observe({ type: 'agent_settled' })
      const finish = (attemptId: string) => hooks().onFrame({ type: 'task', event: 'terminal', task: {
        runId: 'worker', attemptId, state: 'complete'
      } })
      finish('a\u0000b')
      expect(observer.tasks.task('worker', 'a b')?.state).toBe('running')
      finish('a b')
      const deliver = (...attempts: string[]) => hooks().onFrame({ type: 'delivery', delivery: {
        sessionId: 's', deliveryId: 'd', members: attempts.map((attemptId) => ({ runId: 'worker', attemptId })),
        owner: 'host', phase: 'accepted', revision: 1
      } })
      deliver('a\u0000b')
      expect(wakes).toEqual([])
      deliver('a b', 'invalid\u0000sibling')
      expect(wakes).toEqual([])
      deliver('a b', ...Array.from({ length: 64 }, (_, index) => `other-${index}`))
      expect(wakes).toEqual([])
      deliver(' a b ')
      expect(wakes).toEqual([{ taskIds: ['worker'], reason: 'terminal' }])
      expect(observer.backgroundPinIds()).toEqual([])
    } finally { observer.dispose() }
  })

  it('does not consume a terminal host run before capabilities are reported, then wakes once', () => {
    const { observer, wakes, hooks } = bridgeHarness()
    terminalHostRun(hooks(), observer)
    expect(wakes).toEqual([])
    expect(observer.backgroundPinIds()).toEqual(['a1'])
    hooks().onInstance('bridge-1', HOST_CAPS)
    expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    hooks().onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: 'd-host', members: [{ runId: 'r', attemptId: 'a1' }],
      owner: 'host', phase: 'accepted', revision: 2
    } })
    expect(wakes).toHaveLength(1)
    observer.dispose()
  })

  it('defers a terminal host run across a bridge reload until hostDelivery is negotiated', () => {
    const { observer, wakes, hooks } = bridgeHarness()
    hooks().onInstance('bridge-1', HOST_CAPS)
    hooks().onFrame({ type: 'task', event: 'started', task: {
      runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'running'
    } })
    observer.observe({ type: 'agent_settled' })
    const { hostDelivery: _negotiated, ...pending } = HOST_CAPS
    hooks().onInstance('bridge-2', pending)
    hooks().onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: 'd-host', members: [{ runId: 'r', attemptId: 'a1' }],
      owner: 'host', phase: 'accepted', revision: 1
    } })
    hooks().onFrame({ type: 'task', event: 'terminal', task: {
      runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'complete'
    } })
    expect(wakes).toEqual([])
    expect(observer.backgroundPinIds()).toEqual(['a1'])
    hooks().onInstance('bridge-2', HOST_CAPS)
    expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    hooks().onFrame({ type: 'task', event: 'terminal', task: {
      runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'complete'
    } })
    expect(wakes).toHaveLength(1)
    observer.dispose()
  })

  it('releases an explicitly unsupported host run and revives it only when a reload negotiates support', () => {
    const { observer, wakes, hooks } = bridgeHarness()
    hooks().onInstance('bridge-1', { ...HOST_CAPS, hostDelivery: false })
    terminalHostRun(hooks(), observer)
    expect(wakes).toEqual([])
    expect(observer.backgroundPinIds()).toEqual([])
    hooks().onInstance('bridge-1', { ...HOST_CAPS, hostDelivery: false })
    expect(wakes).toEqual([])
    hooks().onInstance('bridge-2', HOST_CAPS)
    expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    hooks().onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: 'd-host', members: [{ runId: 'r', attemptId: 'a1' }],
      owner: 'host', phase: 'accepted', revision: 2
    } })
    expect(wakes).toHaveLength(1)
    observer.dispose()
  })

  it('wakes a late-tracked sibling from a shared host delivery', () => {
    const { observer, wakes, hooks } = bridgeHarness()
    hooks().onInstance('bridge-1', HOST_CAPS)
    const task = (event: string, runId: string, attemptId: string, state: string) => hooks().onFrame({ type: 'task', event, task: {
      runId, attemptId, toolCallId: 'call-shared', kind: 'subagent', state
    } })
    task('started', 'r', 'a1', 'running')
    observer.observe({ type: 'agent_settled' })
    hooks().onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: 'd-shared',
      members: [{ runId: 'r', attemptId: 'a1' }, { runId: 's', attemptId: 'a2' }],
      owner: 'host', phase: 'accepted', revision: 1
    } })
    task('terminal', 'r', 'a1', 'complete')
    expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    task('started', 's', 'a2', 'running')
    task('terminal', 's', 'a2', 'complete')
    expect(wakes).toEqual([
      { taskIds: ['r'], reason: 'terminal' },
      { taskIds: ['s'], reason: 'terminal' }
    ])
    observer.dispose()
  })

  it('retains a capability-released sibling when an earlier accepted wake is cleared later', () => {
    const { observer, wakes, hooks } = bridgeHarness()
    try {
      hooks().onInstance('bridge-1', HOST_CAPS)
      const terminal = (runId: string) => hooks().onFrame({ type: 'task', event: 'terminal', task: {
        runId, attemptId: runId, kind: 'subagent', state: 'complete'
      } })
      for (const runId of ['first', 'second']) {
        hooks().onFrame({ type: 'task', event: 'started', task: {
          runId, attemptId: runId, kind: 'subagent', state: 'running'
        } })
      }
      observer.observe({ type: 'agent_settled' })
      terminal('first')
      terminal('second')
      const delivery = (runId: string) => hooks().onFrame({ type: 'delivery', delivery: {
        sessionId: 's', deliveryId: `d-${runId}`, members: [{ runId, attemptId: runId }],
        owner: 'host', phase: 'accepted', revision: 1
      } })
      delivery('first')
      expect(wakes).toEqual([{ taskIds: ['first'], reason: 'terminal' }])
      hooks().onInstance('bridge-2', { ...HOST_CAPS, hostDelivery: false })
      delivery('second')
      observer.clearTrackedWork(wakes[0].taskIds)
      expect(observer.backgroundPinIds()).toEqual([])
      hooks().onInstance('bridge-3', HOST_CAPS)
      expect(wakes.map((wake) => wake.taskIds)).toEqual([['first'], ['second']])
    } finally { observer.dispose() }
  })

  it('wakes a sibling from a shared host delivery after capability revival', () => {
    const { observer, wakes, hooks } = bridgeHarness()
    hooks().onInstance('bridge-1', HOST_CAPS)
    const task = (event: string, runId: string, attemptId: string, state: string) => hooks().onFrame({ type: 'task', event, task: {
      runId, attemptId, toolCallId: 'call-shared', kind: 'subagent', state
    } })
    task('started', 'r', 'a1', 'running')
    observer.observe({ type: 'agent_settled' })
    hooks().onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: 'd-shared',
      members: [{ runId: 'r', attemptId: 'a1' }, { runId: 's', attemptId: 'a2' }],
      owner: 'host', phase: 'accepted', revision: 1
    } })
    task('terminal', 'r', 'a1', 'complete')
    expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    task('started', 's', 'a2', 'running')
    hooks().onInstance('bridge-2', { ...HOST_CAPS, hostDelivery: false })
    task('terminal', 's', 'a2', 'complete')
    expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    hooks().onInstance('bridge-3', HOST_CAPS)
    expect(wakes).toEqual([
      { taskIds: ['r'], reason: 'terminal' },
      { taskIds: ['s'], reason: 'terminal' }
    ])
    observer.dispose()
  })

  it('keeps a non-host owned run released when hostDelivery is later negotiated', () => {
    const { observer, wakes, hooks } = bridgeHarness()
    hooks().onFrame({ type: 'task', event: 'started', task: {
      runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'running'
    } })
    observer.observe({ type: 'agent_settled' })
    hooks().onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: 'd-native', members: [{ runId: 'r', attemptId: 'a1' }],
      owner: 'native', phase: 'accepted', revision: 1
    } })
    hooks().onFrame({ type: 'task', event: 'terminal', task: {
      runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'complete'
    } })
    expect(observer.backgroundPinIds()).toEqual([])
    hooks().onInstance('bridge-1', HOST_CAPS)
    expect(wakes).toEqual([])
    observer.dispose()
  })

  it('keeps pending and unknown non-host deliveries deferred until the same batch becomes host-accepted', () => {
    for (const owner of ['native', 'intercom', 'none'] as const) {
      for (const phase of ['pending', 'unknown'] as const) {
        const { observer, wakes, hooks } = bridgeHarness(true)
        hooks().onInstance('bridge-1', HOST_CAPS)
        hooks().onFrame({ type: 'task', event: 'started', task: {
          runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'running'
        } })
        observer.observe({ type: 'agent_settled' })
        const delivery = (patch: Record<string, unknown>) => hooks().onFrame({ type: 'delivery', delivery: {
          sessionId: 's', deliveryId: 'd-provisional', members: [{ runId: 'r', attemptId: 'a1' }],
          owner, phase, revision: 1, ...patch
        } })
        delivery({})
        hooks().onFrame({ type: 'task', event: 'terminal', task: {
          runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'complete'
        } })
        expect(wakes).toEqual([])
        expect(observer.backgroundPinIds()).toEqual(['a1'])
        expect(observer.tasks.task('r', 'a1')?.state).toBe('complete')
        delivery({ owner: 'host', phase: 'accepted', revision: 2, receiptId: 'receipt-1' })
        expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
        expect(observer.backgroundPinIds()).toEqual([])
        delivery({ owner: 'host', phase: 'accepted', revision: 3 })
        expect(wakes).toHaveLength(1)
        observer.dispose()
      }
    }
  })

  it('releases a deferred non-host batch once it resolves to a terminal non-host phase', () => {
    for (const phase of ['pending', 'unknown'] as const) {
      const { observer, wakes, hooks } = bridgeHarness(true)
      hooks().onInstance('bridge-1', HOST_CAPS)
      hooks().onFrame({ type: 'task', event: 'started', task: {
        runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'running'
      } })
      observer.observe({ type: 'agent_settled' })
      const delivery = (nextPhase: string, revision: number) => hooks().onFrame({ type: 'delivery', delivery: {
        sessionId: 's', deliveryId: 'd-provisional', members: [{ runId: 'r', attemptId: 'a1' }],
        owner: 'native', phase: nextPhase, revision
      } })
      delivery(phase, 1)
      hooks().onFrame({ type: 'task', event: 'terminal', task: {
        runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'complete'
      } })
      expect(observer.backgroundPinIds()).toEqual(['a1'])
      delivery('accepted', 2)
      expect(wakes).toEqual([])
      expect(observer.backgroundPinIds()).toEqual([])
      observer.dispose()
    }
  })

  it('defers an overlapping non-host pending batch until every covering batch resolves', () => {
    for (const resolution of ['host', 'native'] as const) {
      const { observer, wakes, hooks } = bridgeHarness(true)
      hooks().onInstance('bridge-1', HOST_CAPS)
      hooks().onFrame({ type: 'task', event: 'started', task: {
        runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'running'
      } })
      observer.observe({ type: 'agent_settled' })
      const delivery = (deliveryId: string, owner: string, phase: string, revision: number) =>
        hooks().onFrame({ type: 'delivery', delivery: {
          sessionId: 's', deliveryId, members: [{ runId: 'r', attemptId: 'a1' }], owner, phase, revision
        } })
      delivery('d-host', 'host', 'accepted', 1)
      delivery('d-provisional', 'native', 'pending', 2)
      hooks().onFrame({ type: 'task', event: 'terminal', task: {
        runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'complete'
      } })
      expect(wakes).toEqual([])
      expect(observer.backgroundPinIds()).toEqual(['a1'])
      delivery('d-provisional', resolution, 'accepted', 3)
      if (resolution === 'host') {
        expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
        delivery('d-provisional', 'host', 'accepted', 4)
        expect(wakes).toHaveLength(1)
      } else {
        expect(wakes).toEqual([])
      }
      expect(observer.backgroundPinIds()).toEqual([])
      observer.dispose()
    }
  })

  it('defers a pending non-host batch without negotiation and recovers it when host delivery is negotiated', () => {
    for (const initial of ['unknown', 'unsupported'] as const) {
      const { observer, wakes, hooks } = bridgeHarness(true)
      if (initial === 'unsupported') hooks().onInstance('bridge-1', { ...HOST_CAPS, hostDelivery: false })
      hooks().onFrame({ type: 'task', event: 'started', task: {
        runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'running'
      } })
      observer.observe({ type: 'agent_settled' })
      const delivery = (owner: string, phase: string, revision: number) => hooks().onFrame({ type: 'delivery', delivery: {
        sessionId: 's', deliveryId: 'd-provisional', members: [{ runId: 'r', attemptId: 'a1' }],
        owner, phase, revision
      } })
      delivery('native', 'pending', 1)
      hooks().onFrame({ type: 'task', event: 'terminal', task: {
        runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'complete'
      } })
      expect(wakes).toEqual([])
      expect(observer.backgroundPinIds()).toEqual(initial === 'unknown' ? ['a1'] : [])
      hooks().onInstance('bridge-2', HOST_CAPS)
      expect(observer.backgroundPinIds()).toEqual(['a1'])
      delivery('host', 'accepted', 2)
      expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
      expect(observer.backgroundPinIds()).toEqual([])
      observer.dispose()
    }
  })

  it('wakes a deferred non-host pending run when the same batch becomes host-accepted in another member order', () => {
    const { observer, wakes, hooks } = bridgeHarness(true)
    hooks().onInstance('bridge-1', HOST_CAPS)
    for (const attemptId of ['a1', 'a2']) {
      hooks().onFrame({ type: 'task', event: 'started', task: {
        runId: 'r', attemptId, kind: 'subagent', state: 'running'
      } })
    }
    observer.observe({ type: 'agent_settled' })
    const members = [{ runId: 'r', attemptId: 'a1' }, { runId: 'r', attemptId: 'a2' }]
    hooks().onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: 'd-batch', members, owner: 'native', phase: 'pending', revision: 1
    } })
    for (const attemptId of ['a1', 'a2']) {
      hooks().onFrame({ type: 'task', event: 'terminal', task: {
        runId: 'r', attemptId, kind: 'subagent', state: 'complete'
      } })
    }
    expect(wakes).toEqual([])
    hooks().onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: 'd-batch', members: [...members].reverse(),
      owner: 'host', phase: 'accepted', revision: 2
    } })
    expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    expect(observer.backgroundPinIds()).toEqual([])
    observer.dispose()
  })

  it('keeps an active nested child tracked, pinned and attributed to its root delivery', () => {
    const variants = [
      {
        name: 'same run different attempt',
        root: { runId: 'wf', attemptId: 'att-wf', kind: 'workflow', state: 'running' },
        child: { runId: 'wf', attemptId: 'att-scout', kind: 'step', parentId: 'wf', childId: 'wf-scout', state: 'running' }
      },
      {
        name: 'different run',
        root: { runId: 'wf-root', attemptId: 'att-root', kind: 'workflow', state: 'running' },
        child: { runId: 'wf:step', attemptId: 'att-step', kind: 'step', parentId: 'wf-root', childId: 'step-1', state: 'running' }
      },
      {
        name: 'the only top-level owner carries its own child id',
        root: { runId: 'leaf', attemptId: 'att-leaf', childId: 'leaf-1', kind: 'subagent', state: 'running' },
        child: { runId: 'leaf:step', attemptId: 'att-step', kind: 'step', parentId: 'leaf', childId: 'step-1', state: 'running' }
      },
      {
        name: 'shared run child attempt',
        root: { runId: 'p', attemptId: 'p', kind: 'workflow', state: 'running' },
        child: { runId: 'p', attemptId: 'c1', kind: 'workflow', parentId: 'p', state: 'running' }
      }
    ]
    for (const variant of variants) {
      const { observer, wakes, hooks } = bridgeHarness(true)
      hooks().onInstance('bridge-1', HOST_CAPS)
      hooks().onFrame({ type: 'task', event: 'started', task: variant.root })
      hooks().onFrame({ type: 'task', event: 'started', task: variant.child })
      observer.observe({ type: 'agent_settled' })
      hooks().onFrame({ type: 'delivery', delivery: {
        sessionId: 's', deliveryId: 'd-root',
        members: [{ runId: variant.root.runId, attemptId: variant.root.attemptId }],
        owner: 'host', phase: 'accepted', revision: 1, receiptId: 'r-1'
      } })
      hooks().onFrame({ type: 'task', event: 'terminal', task: { ...variant.root, state: 'complete' } })
      expect(wakes, variant.name).toEqual([])
      expect(observer.backgroundPinIds(), variant.name).toContain(variant.child.attemptId)
      hooks().onFrame({ type: 'task', event: 'terminal', task: { ...variant.child, state: 'complete' } })
      expect(wakes, variant.name).toEqual([{ taskIds: [variant.root.runId], reason: 'terminal' }])
      expect(observer.backgroundPinIds(), variant.name).toEqual([])
      observer.dispose()
    }
  })

  it('keeps a rootless parented child tracked as the delivery owner', () => {
    const { observer, wakes, hooks } = bridgeHarness(true)
    hooks().onInstance('bridge-1', HOST_CAPS)
    hooks().onFrame({ type: 'task', event: 'started', task: {
      runId: 'wf', attemptId: 'a-kid', kind: 'step', state: 'running', parentId: 'wf', childId: 'kid-1'
    } })
    observer.observe({ type: 'agent_settled' })
    hooks().onFrame({ type: 'delivery', delivery: {
      sessionId: 's', deliveryId: 'd-wf', members: [{ runId: 'wf', attemptId: 'a-kid' }],
      owner: 'host', phase: 'accepted', revision: 1, receiptId: 'r-1'
    } })
    hooks().onFrame({ type: 'task', event: 'terminal', task: {
      runId: 'wf', attemptId: 'a-kid', kind: 'step', state: 'complete', parentId: 'wf', childId: 'kid-1'
    } })
    expect(wakes).toEqual([{ taskIds: ['wf'], reason: 'terminal' }])
    expect(observer.backgroundPinIds()).toEqual([])
    observer.dispose()
  })

})
