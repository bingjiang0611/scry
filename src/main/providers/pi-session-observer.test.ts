import { describe, expect, it } from 'vitest'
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

  it('waits for a native continuation only when the Bridge can deliver it', async () => {
    const observations: string[] = []
    const observer = new PiSessionObserver({ now: () => 100 })
    expect(observer.nativeContinuationExpected()).toBe(false)
    observer.attachBridge({
      handoff: (bindings: Parameters<Parameters<PiSessionObserver['attachBridge']>[0]['handoff']>[0]) => {
        bindings.onInstance?.('bridge-1', { ...HOST_CAPS, hostDelivery: false })
      },
      bindSession: () => undefined,
      request: async () => ({ ok: false, error: { code: 'disabled', message: 'not used' } }),
      accept: () => false,
      closed: false,
      dispose: async () => undefined
    } as unknown as Parameters<PiSessionObserver['attachBridge']>[0])
    expect(observer.nativeContinuationExpected()).toBe(true)
    observer.bind({ sessionId: 'native-s', onView: (view) => observations.push(view.sessionId) })
    observer.observe({ type: 'agent_settled' })
    let settled = false
    const waiting = observer.waitForNativeContinuation().then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    observer.observe({ type: 'agent_start' })
    await Promise.resolve()
    expect(settled).toBe(false)
    observer.observe({ type: 'agent_settled' })
    await waiting
    expect(settled).toBe(true)
    expect(observations.length).toBeGreaterThan(0)
    expect(observations.every((sessionId) => sessionId === 'native-s')).toBe(true)
    observer.dispose()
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
