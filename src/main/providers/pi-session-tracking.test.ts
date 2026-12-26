import { describe, expect, it } from 'vitest'
import { PiSessionObserver, type PiWakeDecision } from './pi-session-observer'

function bound() {
  const wakes: PiWakeDecision[] = []
  const observer = new PiSessionObserver({ now: () => 200 })
  observer.bind({ sessionId: 'native-s', runId: 'run-1', onWake: (wake) => wakes.push(wake) })
  return { observer, wakes }
}

function completeSnapshot(count: number) {
  return Array.from({ length: count }, (_, index) => {
    const id = `m${String(index).padStart(2, '0')}`
    return { id, attemptId: id, kind: 'subagent' as const, label: id, state: 'complete' as const }
  })
}

describe('Pi session tracked-task resolution', () => {
  it('keeps a linked sibling outside the snapshot window and waits for it before waking', () => {
    const { observer, wakes } = bound()
    observer.observe({
      type: 'tool_execution_start', toolCallId: 'c1', toolName: 'subagent',
      args: { description: 'launch' }
    })
    observer.observe({ type: 'agent_settled' })
    observer.tasks.applySnapshot(
      { generatedAt: 200, runs: completeSnapshot(70), omittedRuns: 0 },
      200,
      { source: 'bridge', scope: { kind: 'session' } }
    )
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'c1', toolName: 'subagent',
      result: { details: { asyncId: 'zz-root', status: 'running', results: [{ runId: 'aa-sib', status: 'running' }] } }
    })
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'c1', toolName: 'subagent',
      result: { details: { asyncId: 'zz-root', status: 'complete' } }
    })
    expect(wakes).toEqual([])
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'c1', toolName: 'subagent',
      result: { details: { asyncId: 'aa-sib', status: 'complete' } }
    })
    expect(wakes).toHaveLength(1)
    expect([...(wakes[0]?.taskIds ?? [])].sort()).toEqual(['aa-sib', 'zz-root'])
    observer.dispose()
  })

  it('does not expand a tracked launch into step rows that cannot match a delivery', () => {
    const { observer, wakes } = bound()
    observer.observe({
      type: 'tool_execution_start', toolCallId: 'c1', toolName: 'subagent',
      args: { description: 'launch' }
    })
    observer.observe({ type: 'agent_settled' })
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'c1', toolName: 'subagent',
      result: { details: { asyncId: 'r', status: 'complete', steps: [{ id: 's1', status: 'running', agent: 'step' }] } }
    })
    expect(observer.tasks.task('r', 'r')?.state).toBe('complete')
    expect(observer.tasks.task('r', 's1')).toMatchObject({ kind: 'step', state: 'running' })
    expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    observer.dispose()
  })

  it('does not keep step rows tracked when the settle snapshot already contains them', () => {
    const { observer, wakes } = bound()
    observer.observe({
      type: 'tool_execution_start', toolCallId: 'c1', toolName: 'subagent',
      args: { description: 'launch' }
    })
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'c1', toolName: 'subagent',
      result: { details: { asyncId: 'r', status: 'running', steps: [{ id: 's1', status: 'running', agent: 'step' }] } }
    })
    observer.observe({ type: 'agent_settled' })
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'c1', toolName: 'subagent',
      result: { details: { asyncId: 'r', status: 'complete' } }
    })
    expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    observer.dispose()
  })

  function widget(runs: Array<Record<string, unknown>>, generatedAt: number) {
    return {
      type: 'extension_ui_request', method: 'setWidget', widgetKey: 'subagent-async',
      widgetLines: ['PI_SUBAGENT_ASYNC_JSON:' + JSON.stringify({
        kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt,
        runs: runs.map((run) => ({ kind: 'subagent', label: String(run.id), ...run }))
      })]
    }
  }

  it('keeps an active nested child tracked until it ends without waking for a terminal root', () => {
    const variants = [
      {
        name: 'different run',
        root: { id: 'root', attemptId: 'a-root', state: 'running' },
        child: { id: 'child', attemptId: 'a-child', state: 'running', parentId: 'root' }
      },
      {
        name: 'shared run different attempt',
        root: { id: 'wf', attemptId: 'a-wf', kind: 'workflow', state: 'running' },
        child: { id: 'wf', attemptId: 'a-step', kind: 'step', childId: 'wf-scout', parentId: 'wf', state: 'running' }
      },
      {
        name: 'shared run named child',
        root: { id: 'wf', attemptId: 'a-wf', kind: 'workflow', state: 'running' },
        child: { id: 'wf', attemptId: 'wf-scout', kind: 'step', childId: 'wf-scout', parentId: 'wf', state: 'running' }
      }
    ]
    for (const variant of variants) {
      const { observer, wakes } = bound()
      observer.observe(widget([variant.root, variant.child], 1))
      observer.observe({ type: 'agent_settled' })
      observer.observe(widget([{ ...variant.root, state: 'complete' }, variant.child], 2))
      expect(wakes, variant.name).toEqual([])
      observer.observe(widget([{ ...variant.root, state: 'complete' }, { ...variant.child, state: 'complete' }], 3))
      expect(wakes, variant.name).toEqual([{ taskIds: [String(variant.root.id)], reason: 'terminal' }])
      observer.dispose()
    }
  })

  it('wakes for an active nested child that finishes after an already terminal root', () => {
    const { observer, wakes } = bound()
    const root = { id: 'wf', attemptId: 'a-wf', kind: 'workflow', state: 'complete' }
    const child = { id: 'wf', attemptId: 'a-step', kind: 'step', childId: 'wf-scout', parentId: 'wf', state: 'running' }
    observer.observe(widget([root, child], 1))
    observer.observe({ type: 'agent_settled' })
    observer.observe(widget([root, { ...child, state: 'complete' }], 2))
    expect(wakes).toEqual([{ taskIds: ['wf'], reason: 'terminal' }])
    observer.dispose()
  })

  function hostBridgeHarness() {
    const wakes: PiWakeDecision[] = []
    const observer = new PiSessionObserver({ now: () => 100 })
    let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void; onFrame: (frame: unknown) => void } | undefined
    observer.attachBridge({
      handoff: (value: typeof hooks) => { hooks = value },
      bindSession() {}, accept() { return false }, dispose: async () => undefined,
      request: () => new Promise(() => undefined)
    } as never)
    observer.bind({ sessionId: 's', runId: 'run-1', onWake: (wake) => wakes.push(wake) })
    hooks!.onInstance('bridge-1', {
      snapshot: false, inspect: false, resultDelivery: true, stop: false, status: false, liveness: true, hostDelivery: true
    })
    const task = (event: string, task: Record<string, unknown>) => hooks!.onFrame({ type: 'task', event, task })
    const deliver = (delivery: Record<string, unknown>) => hooks!.onFrame({ type: 'delivery', delivery: {
      sessionId: 's', owner: 'host', phase: 'accepted', revision: 1, ...delivery } })
    return { observer, wakes, task, deliver }
  }

  it('keeps a true nested child that shares the root launch toolCallId tracked until it ends', () => {
    const { observer, wakes, task, deliver } = hostBridgeHarness()
    observer.observe({
      type: 'tool_execution_start', toolCallId: 'call-root', toolName: 'subagent',
      args: { description: 'workflow' }
    })
    task('started', { runId: 'wf', attemptId: 'a-root', kind: 'workflow', state: 'running', toolCallId: 'call-root', label: 'root' })
    task('started', { runId: 'wf', attemptId: 'a-step', kind: 'step', state: 'running', parentId: 'wf', childId: 'wf-scout', toolCallId: 'call-root', label: 'scout' })
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'call-root', toolName: 'subagent',
      result: { details: {
        asyncId: 'wf', attemptId: 'a-root', status: 'running',
        steps: [{ id: 'wf-scout', status: 'running', agent: 'scout' }]
      } }
    })
    expect(observer.tasks.task('wf', 'a-step')?.source).toBe('tool')
    observer.observe({ type: 'agent_settled' })
    deliver({ deliveryId: 'd-root', members: [{ runId: 'wf', attemptId: 'a-root' }] })
    task('terminal', { runId: 'wf', attemptId: 'a-root', kind: 'workflow', state: 'complete', toolCallId: 'call-root' })
    expect(wakes).toEqual([])
    task('terminal', { runId: 'wf', attemptId: 'a-step', kind: 'step', state: 'complete', parentId: 'wf', childId: 'wf-scout', toolCallId: 'call-root' })
    expect(wakes).toEqual([{ taskIds: ['wf'], reason: 'terminal' }])
    observer.dispose()
  })

  it('waits for new multi-level progress children that start after their root already ended', () => {
    const { observer, wakes, task, deliver } = hostBridgeHarness()
    task('started', { runId: 'wf', attemptId: 'a-root', kind: 'workflow', state: 'running', label: 'root' })
    observer.observe({ type: 'agent_settled' })
    task('terminal', { runId: 'wf', attemptId: 'a-root', kind: 'workflow', state: 'complete' })
    task('started', { runId: 'wf:step', attemptId: 'a-step', kind: 'step', state: 'running', parentId: 'wf', childId: 'wf-scout', label: 'scout' })
    task('started', { runId: 'wf:leaf', attemptId: 'a-leaf', kind: 'subagent', state: 'running', parentId: 'wf:step', childId: 'leaf-1', label: 'leaf' })
    deliver({ deliveryId: 'd-root', members: [{ runId: 'wf', attemptId: 'a-root' }] })
    expect(wakes).toEqual([])
    task('terminal', { runId: 'wf:step', attemptId: 'a-step', kind: 'step', state: 'complete', parentId: 'wf', childId: 'wf-scout' })
    expect(wakes).toEqual([])
    task('terminal', { runId: 'wf:leaf', attemptId: 'a-leaf', kind: 'subagent', state: 'complete', parentId: 'wf:step', childId: 'leaf-1' })
    expect(wakes).toEqual([{ taskIds: ['wf'], reason: 'terminal' }])
    observer.dispose()
  })

  it('tracks an active nested child beyond the display snapshot window', () => {
    const { observer, wakes } = bound()
    const fillers = Array.from({ length: 64 }, (_, index) => ({
      id: `z${String(index).padStart(2, '0')}`,
      attemptId: `z${String(index).padStart(2, '0')}`,
      state: 'complete'
    }))
    const root = { id: 'root', attemptId: 'a-root', kind: 'workflow', state: 'running' }
    const child = { id: 'child', attemptId: 'a-child', parentId: 'root', state: 'running' }
    observer.observe(widget([root], 1))
    observer.observe({ type: 'agent_settled' })
    observer.observe(widget([...fillers, root, child], 2))
    observer.observe(widget([...fillers, { ...root, state: 'complete' }, child], 3))
    expect(wakes).toEqual([])
    observer.observe(widget([...fillers, { ...root, state: 'complete' }, { ...child, state: 'complete' }], 4))
    expect(wakes).toEqual([{ taskIds: ['root'], reason: 'terminal' }])
    observer.dispose()
  })

  it('traverses a terminal intermediate ancestor beyond the display snapshot window', () => {
    const { observer, wakes } = bound()
    const fillers = Array.from({ length: 64 }, (_, index) => ({
      id: `z${String(index).padStart(2, '0')}`,
      attemptId: `z${String(index).padStart(2, '0')}`,
      state: 'complete'
    }))
    const root = { id: 'root', attemptId: 'a-root', kind: 'workflow', state: 'running' }
    const middle = { id: 'a-mid', attemptId: 'a-mid', parentId: 'root', kind: 'step', state: 'complete' }
    const leaf = { id: 'a-leaf', attemptId: 'a-leaf', parentId: 'a-mid', state: 'running' }
    observer.observe(widget([root], 1))
    observer.observe({ type: 'agent_settled' })
    observer.observe(widget([...fillers, root, middle, leaf], 2))
    observer.observe(widget([...fillers, { ...root, state: 'complete' }, middle, leaf], 3))
    expect(wakes).toEqual([])
    observer.observe(widget([...fillers, { ...root, state: 'complete' }, middle, { ...leaf, state: 'complete' }], 4))
    expect(wakes).toEqual([{ taskIds: ['root'], reason: 'terminal' }])
    observer.dispose()
  })

  it('keeps an independently reported child sharing the launch toolCallId beyond the display window', () => {
    const { observer, wakes } = bound()
    const fillers = Array.from({ length: 64 }, (_, index) => ({
      id: `z${String(index).padStart(2, '0')}`,
      attemptId: `z${String(index).padStart(2, '0')}`,
      state: 'complete'
    }))
    const root = { id: 'wf', attemptId: 'a-root', kind: 'workflow', state: 'running', toolCallId: 'call-root' }
    const child = {
      id: 'child-run', attemptId: 'a-child', kind: 'subagent', state: 'running',
      parentId: 'wf', childId: 'child-1'
    }
    observer.observe({
      type: 'tool_execution_start', toolCallId: 'call-root', toolName: 'subagent',
      args: { description: 'workflow' }
    })
    observer.observe(widget([root, child], 1))
    observer.observe({ type: 'agent_settled' })
    observer.observe(widget([...fillers, root, child], 2))
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'call-root', toolName: 'subagent',
      result: { details: {
        asyncId: 'wf', attemptId: 'a-root', status: 'running',
        results: [{ runId: 'child-run', id: 'child-1', status: 'running' }]
      } }
    })
    expect(observer.tasks.task('child-run', 'a-child')).toMatchObject({ source: 'tool', toolCallId: 'call-root' })
    observer.observe(widget([...fillers, { ...root, state: 'complete' }], 3))
    expect(wakes).toEqual([])
    observer.observe(widget([...fillers, { ...root, state: 'complete' }, { ...child, state: 'complete' }], 4))
    expect(wakes).toEqual([{ taskIds: ['wf'], reason: 'terminal' }])
    observer.dispose()
  })

  it('does not block a root on receipt-only display steps when no launch start was observed', () => {
    const { observer, wakes, task, deliver } = hostBridgeHarness()
    observer.observe({
      type: 'tool_execution_end', toolCallId: 'call-receipt', toolName: 'subagent',
      result: { details: {
        asyncId: 'r', attemptId: 'a1', status: 'running',
        steps: [{ id: 's1', status: 'running', agent: 'scout' }]
      } }
    })
    observer.observe({ type: 'agent_settled' })
    deliver({ deliveryId: 'd-r', members: [{ runId: 'r', attemptId: 'a1' }] })
    task('terminal', { runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'complete' })
    expect(wakes).toEqual([{ taskIds: ['r'], reason: 'terminal' }])
    observer.dispose()
  })
})

describe('Pi command job tool-call identity', () => {
  const launch = (observer: PiSessionObserver, call: string) => {
    observer.observe({
      type: 'tool_execution_start', toolCallId: call, toolName: 'bash',
      args: { command: 'sleep 5' }
    })
    observer.observe({
      type: 'tool_execution_end', toolCallId: call, toolName: 'bash',
      result: { details: { job: { id: 'job1', state: 'running' } } }
    })
  }
  const finish = (observer: PiSessionObserver, toolCallId?: string) => {
    observer.observe({
      type: 'message_end',
      message: {
        role: 'custom', customType: 'background-job',
        details: {
          job: { id: 'job1', state: 'exited', exitCode: 0, elapsed: '1s' },
          ...(toolCallId !== undefined ? { toolCallId } : {})
        }
      }
    })
  }

  it('resolves a structured receipt after canonicalizing a non-canonical launch toolCallId', () => {
    const { observer } = bound()
    launch(observer, ' call-1')
    expect(observer.tasks.task('job1', 'job:call-1')?.state).toBe('running')
    finish(observer, ' call-1')
    expect(observer.tasks.task('job1', 'job:call-1')).toMatchObject({ state: 'complete', exitCode: 0 })
    expect(observer.backgroundPinIds()).toEqual([])
    observer.dispose()
  })

  it('keeps long toolCallIds with the same 256-character prefix as distinct launches', () => {
    const { observer } = bound()
    const prefix = 'x'.repeat(256)
    const first = `${prefix}-a`
    const second = `${prefix}-b`
    const launchJob = (call: string, id: string) => {
      observer.observe({
        type: 'tool_execution_start', toolCallId: call, toolName: 'bash',
        args: { command: 'sleep 5' }
      })
      observer.observe({
        type: 'tool_execution_end', toolCallId: call, toolName: 'bash',
        result: { details: { job: { id, state: 'running' } } }
      })
    }
    launchJob(first, 'job1')
    launchJob(second, 'job2')
    expect(observer.tasks.snapshot().tasks
      .filter((task) => task.kind === 'command')
      .map(({ runId, state, toolCallId }) => ({ runId, state, toolCallId })))
      .toEqual([
        { runId: 'job1', state: 'running', toolCallId: first },
        { runId: 'job2', state: 'running', toolCallId: second }
      ])
    observer.observe({
      type: 'message_end',
      message: {
        role: 'custom', customType: 'background-job',
        details: {
          toolCallId: second,
          job: { id: 'job2', state: 'exited', exitCode: 0, elapsed: '1s' }
        }
      }
    })
    expect(observer.tasks.task('job1')?.state).toBe('running')
    expect(observer.tasks.task('job2')).toMatchObject({ state: 'complete', exitCode: 0 })
    observer.observe({
      type: 'message_end',
      message: {
        role: 'custom', customType: 'background-job',
        details: { job: { id: 'job1', state: 'exited', exitCode: 0, elapsed: '2s' } }
      }
    })
    expect(observer.tasks.task('job1')).toMatchObject({ state: 'complete', exitCode: 0 })
    observer.dispose()
  })

  it('keeps matching when the structured receipt omits toolCallId', () => {
    const { observer } = bound()
    launch(observer, 'call-1')
    finish(observer)
    expect(observer.tasks.task('job1', 'job:call-1')).toMatchObject({ state: 'complete', exitCode: 0 })
    observer.dispose()
  })
})
