import { describe, expect, it } from 'vitest'
import { PiSessionObserver, type PiWakeDecision } from './pi-session-observer'

const PREFIX = 'PI_SUBAGENT_ASYNC_JSON:'
const HOST_CAPS = {
  snapshot: false, inspect: false, resultDelivery: true, stop: false, status: false, liveness: true, hostDelivery: true
}

function widget(runs: Array<Record<string, unknown>>, generatedAt: number) {
  return {
    type: 'extension_ui_request', method: 'setWidget', widgetKey: 'subagent-async',
    widgetLines: [PREFIX + JSON.stringify({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt, runs
    })]
  }
}

function hostHarness() {
  const wakes: PiWakeDecision[] = []
  const observer = new PiSessionObserver({ now: () => 100 })
  let hooks: {
    onInstance: (id: string, caps: Record<string, unknown>) => void
    onFrame: (frame: unknown) => void
  } | undefined
  observer.attachBridge({
    handoff: (value: typeof hooks) => { hooks = value },
    bindSession() {}, accept() { return false }, dispose: async () => undefined,
    request: () => new Promise(() => undefined)
  } as never)
  observer.bind({ sessionId: 's', runId: 'run-1', onWake: (wake) => wakes.push(wake) })
  hooks!.onInstance('bridge-1', HOST_CAPS)
  const deliver = (delivery: Record<string, unknown>) => {
    hooks!.onFrame({ type: 'delivery', delivery: { sessionId: 's', owner: 'host', phase: 'accepted', revision: 1, ...delivery } })
  }
  const notify = (member: Record<string, unknown>) => observer.observe({ type: 'message_end', message: {
    role: 'custom', customType: 'subagent-notify', details: member
  } })
  return { observer, wakes, deliver, notify }
}

describe('Pi tracked task owner links', () => {
  it('keeps a self-child placeholder as the deliverable top-level owner', () => {
    const { observer, wakes, deliver } = hostHarness()
    observer.observe(widget([
      { id: 'self', attemptId: 'a1', kind: 'subagent', label: 'self', state: 'running', childId: 'self' }
    ], 1))
    expect(observer.tasks.task('self', 'a1')).toMatchObject({ runId: 'self', attemptId: 'a1', state: 'running' })
    expect(observer.tasks.task('self', 'a1')?.childId).toBeUndefined()
    observer.observe({ type: 'agent_settled' })
    deliver({ deliveryId: 'd-self', members: [{ runId: 'self', attemptId: 'a1' }] })
    observer.observe(widget([
      { id: 'self', attemptId: 'a1', kind: 'subagent', label: 'self', state: 'complete', childId: 'self' }
    ], 2))
    expect(wakes).toEqual([{ taskIds: ['self'], reason: 'terminal' }])
    observer.dispose()
  })

  it('tracks the root owner and ignores a child row that shares the launch tool call', () => {
    const { observer, wakes, deliver, notify } = hostHarness()
    observer.observe({
      type: 'tool_execution_start', toolCallId: 'call-shared', toolName: 'subagent',
      args: { description: 'workflow' }
    })
    observer.observe({ type: 'agent_settled' })
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'call-shared', toolName: 'subagent',
      result: { details: {
        asyncId: 'root', attemptId: 'a-root', status: 'running',
        steps: [{ id: 'step-1', status: 'running', agent: 'child' }]
      } }
    })
    expect(observer.tasks.task('root', 'a-root')).toMatchObject({ state: 'running', toolCallId: 'call-shared' })
    expect(observer.tasks.task('root', 'step-1')).toMatchObject({
      state: 'running', parentId: 'root', childId: 'step-1', kind: 'step', toolCallId: 'call-shared'
    })
    deliver({ deliveryId: 'd-root', members: [{ runId: 'root', attemptId: 'a-root' }] })
    notify({ runId: 'root', attemptId: 'a-root', state: 'complete' })
    expect(wakes).toEqual([{ taskIds: ['root'], reason: 'terminal' }])
    // The still-running child shares the call and is not a second owner or a wake blocker.
    expect(observer.tasks.task('root', 'step-1')?.state).toBe('running')
    notify({ runId: 'root', attemptId: 'step-1', state: 'complete' })
    expect(wakes).toHaveLength(1)
    observer.dispose()
  })

  it('does not promote a flat explicit childId row into a deliverable owner', () => {
    const { observer, wakes, deliver, notify } = hostHarness()
    observer.observe({
      type: 'tool_execution_start', toolCallId: 'call-flat', toolName: 'subagent',
      args: { description: 'fan out' }
    })
    observer.observe({ type: 'agent_settled' })
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'call-flat', toolName: 'subagent',
      result: { details: {
        asyncId: 'container', attemptId: 'a-root', status: 'running',
        results: [{ asyncId: 'container', id: 'child-1', status: 'running' }]
      } }
    })
    expect(observer.tasks.task('container', 'a-root')).toMatchObject({ state: 'running', toolCallId: 'call-flat' })
    expect(observer.tasks.task('container', 'a-root')?.childId).toBeUndefined()
    expect(observer.tasks.task('container', 'child-1')).toMatchObject({
      state: 'running', childId: 'child-1', toolCallId: 'call-flat'
    })
    expect(observer.tasks.task('container', 'child-1')?.parentId).toBeUndefined()
    deliver({ deliveryId: 'd-container', members: [{ runId: 'container', attemptId: 'a-root' }] })
    // A broadened childId match would wait forever for a delivery member the ledger never emits.
    notify({ runId: 'container', attemptId: 'a-root', state: 'complete' })
    expect(wakes).toEqual([{ taskIds: ['container'], reason: 'terminal' }])
    notify({ runId: 'container', attemptId: 'child-1', state: 'complete' })
    expect(wakes).toHaveLength(1)
    observer.dispose()
  })

  it('keeps a top-level childId row without a root sibling tracked, pinned and wakeable', () => {
    const { observer, wakes, deliver } = hostHarness()
    observer.observe(widget([
      { id: 'leaf', attemptId: 'a-leaf', kind: 'subagent', label: 'leaf', state: 'running', childId: 'leaf-1' }
    ], 1))
    observer.observe({ type: 'agent_settled' })
    deliver({ deliveryId: 'd-leaf', members: [{ runId: 'leaf', attemptId: 'a-leaf' }] })
    observer.observe(widget([
      { id: 'leaf', attemptId: 'a-leaf', kind: 'subagent', label: 'leaf', state: 'running', childId: 'leaf-1' }
    ], 2))
    expect(wakes).toEqual([])
    expect(observer.backgroundPinIds()).toEqual(expect.arrayContaining(['a-leaf']))
    observer.observe(widget([
      { id: 'leaf', attemptId: 'a-leaf', kind: 'subagent', label: 'leaf', state: 'complete', childId: 'leaf-1' }
    ], 3))
    expect(wakes).toEqual([{ taskIds: ['leaf'], reason: 'terminal' }])
    observer.observe(widget([
      { id: 'leaf', attemptId: 'a-leaf', kind: 'subagent', label: 'leaf', state: 'complete', childId: 'leaf-1' }
    ], 4))
    expect(wakes).toHaveLength(1)
    observer.dispose()
  })

  it('pins a terminal childId owner and still wakes when its delivery arrives late', () => {
    const { observer, wakes, deliver } = hostHarness()
    observer.observe(widget([
      { id: 'leaf', attemptId: 'a-leaf', kind: 'subagent', label: 'leaf', state: 'running', childId: 'leaf-1' }
    ], 1))
    observer.observe({ type: 'agent_settled' })
    observer.observe(widget([
      { id: 'leaf', attemptId: 'a-leaf', kind: 'subagent', label: 'leaf', state: 'complete', childId: 'leaf-1' }
    ], 2))
    expect(wakes).toEqual([])
    expect(observer.backgroundPinIds()).toEqual(expect.arrayContaining(['a-leaf']))
    deliver({ deliveryId: 'd-leaf-late', members: [{ runId: 'leaf', attemptId: 'a-leaf' }] })
    expect(wakes).toEqual([{ taskIds: ['leaf'], reason: 'terminal' }])
    observer.dispose()
  })

  it('does not wait for a flat childId row that has a root sibling when both are active at settle', () => {
    const { observer, wakes, deliver } = hostHarness()
    observer.observe(widget([
      { id: 'container', attemptId: 'a-root', kind: 'subagent', label: 'root', state: 'running' },
      { id: 'container', attemptId: 'child-1', kind: 'subagent', label: 'child', state: 'running', childId: 'child-1' }
    ], 1))
    observer.observe({ type: 'agent_settled' })
    deliver({ deliveryId: 'd-root', members: [{ runId: 'container', attemptId: 'a-root' }] })
    observer.observe(widget([
      { id: 'container', attemptId: 'a-root', kind: 'subagent', label: 'root', state: 'complete' },
      { id: 'container', attemptId: 'child-1', kind: 'subagent', label: 'child', state: 'running', childId: 'child-1' }
    ], 2))
    expect(wakes).toEqual([{ taskIds: ['container'], reason: 'terminal' }])
    observer.dispose()
  })

  it('keeps every true sibling from one launch call tracked and waits for all of them', () => {
    const { observer, wakes, deliver, notify } = hostHarness()
    observer.observe({
      type: 'tool_execution_start', toolCallId: 'call-siblings', toolName: 'subagent',
      args: { description: 'fan out' }
    })
    observer.observe({ type: 'agent_settled' })
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'call-siblings', toolName: 'subagent',
      result: { details: { results: [
        { asyncId: 's1', attemptId: 'a1', status: 'running' },
        { asyncId: 's2', attemptId: 'a2', status: 'running' }
      ] } }
    })
    expect(observer.tasks.task('s1', 'a1')?.toolCallId).toBe('call-siblings')
    expect(observer.tasks.task('s1', 'a1')?.childId).toBeUndefined()
    expect(observer.tasks.task('s2', 'a2')?.toolCallId).toBe('call-siblings')
    expect(observer.tasks.task('s2', 'a2')?.childId).toBeUndefined()
    deliver({ deliveryId: 'd-siblings', members: [
      { runId: 's1', attemptId: 'a1' }, { runId: 's2', attemptId: 'a2' }
    ] })
    notify({ runId: 's1', attemptId: 'a1', state: 'complete' })
    expect(wakes).toEqual([])
    notify({ runId: 's2', attemptId: 'a2', state: 'complete' })
    expect(wakes).toEqual([{ taskIds: ['s1', 's2'], reason: 'terminal' }])
    notify({ runId: 's1', attemptId: 'a1', state: 'complete' })
    notify({ runId: 's2', attemptId: 'a2', state: 'complete' })
    expect(wakes).toHaveLength(1)
    observer.dispose()
  })

  it('keeps each attempt of one shared run tracked and wakes once after the last ends', () => {
    const { observer, wakes, deliver, notify } = hostHarness()
    observer.observe({
      type: 'tool_execution_start', toolCallId: 'call-retries', toolName: 'subagent',
      args: { description: 'fan out attempts' }
    })
    observer.observe({ type: 'agent_settled' })
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'call-retries', toolName: 'subagent',
      result: { details: { results: [
        { asyncId: 'r', attemptId: 'a1', status: 'running' },
        { asyncId: 'r', attemptId: 'a2', status: 'running' }
      ] } }
    })
    expect(observer.tasks.task('r', 'a1')?.toolCallId).toBe('call-retries')
    expect(observer.tasks.task('r', 'a2')?.toolCallId).toBe('call-retries')
    deliver({ deliveryId: 'd-retries', members: [
      { runId: 'r', attemptId: 'a1' }, { runId: 'r', attemptId: 'a2' }
    ] })
    notify({ runId: 'r', attemptId: 'a2', state: 'complete' })
    expect(wakes).toEqual([])
    notify({ runId: 'r', attemptId: 'a1', state: 'complete' })
    expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    expect(observer.backgroundPinIds()).toEqual(expect.arrayContaining(['a1', 'a2']))
    observer.dispose()
  })

  it('treats a notification attemptId equal to runId as an attemptless placeholder for a promoted attempt', () => {
    const { observer, wakes, deliver, notify } = hostHarness()
    observer.observe({
      type: 'tool_execution_start', toolCallId: 'call-p', toolName: 'subagent',
      args: { description: 'work' }
    })
    observer.observe({ type: 'agent_settled' })
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'call-p', toolName: 'subagent',
      result: { details: { asyncId: 'r', attemptId: 'a1', status: 'running' } }
    })
    expect(observer.tasks.task('r', 'a1')).toMatchObject({ state: 'running' })
    deliver({ deliveryId: 'd-p', members: [{ runId: 'r', attemptId: 'a1' }] })
    notify({ runId: 'r', attemptId: 'r', state: 'complete' })
    expect(observer.tasks.task('r', 'a1')).toMatchObject({ state: 'complete' })
    expect(observer.tasks.task('r', 'r')).toBeUndefined()
    expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    observer.dispose()
  })
})
