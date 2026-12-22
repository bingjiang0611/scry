import { describe, expect, it, vi } from 'vitest'
import { PiSessionObserver, type PiWakeDecision } from './pi-session-observer'
import type { TraceEvent } from '../../shared/trace'

const PREFIX = 'PI_SUBAGENT_ASYNC_JSON:'
const HOST_CAPS = {
  snapshot: false, inspect: false, resultDelivery: true, stop: false, status: false, liveness: true, hostDelivery: true
}

function widget(runs: Array<{ id: string; state: string; kind?: string }>, generatedAt = 1, omittedRuns = 0) {
  return {
    type: 'extension_ui_request', method: 'setWidget', widgetKey: 'subagent-async',
    widgetLines: [PREFIX + JSON.stringify({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt,
      caps: { maxRuns: 20 }, omitted: { runs: omittedRuns, children: 0, byteLimitExceeded: false },
      runs: runs.map((run) => ({ ...run, kind: run.kind ?? 'subagent', label: run.id }))
    })]
  }
}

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
})
