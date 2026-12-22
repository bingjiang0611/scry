import { describe, expect, it } from 'vitest'
import { PiTaskState, parseToolEvidence, type AsyncSnapshot, type PiTaskRunState } from './pi-task-state'

function node(id: string, state: PiTaskRunState, label = id, children?: AsyncSnapshot['runs']) {
  return { id, kind: 'subagent' as const, label, state, ...(children ? { children } : {}) }
}
function snapshot(runs: AsyncSnapshot['runs'], generatedAt = 1, omittedRuns = 0): AsyncSnapshot {
  return { generatedAt, runs, omittedRuns }
}

describe('Pi session task state', () => {
  it('keeps A when a capped snapshot only reports B terminal (A/B truncation)', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([node('a', 'running'), node('b', 'running')], 1), 1)
    expect(state.taskIds).toEqual(['a', 'b'])
    // Rotom caps the widget; the omitted run may be A. Its absence is not a terminal.
    state.applySnapshot(snapshot([node('b', 'complete')], 2, 1), 2)
    expect(state.task('a')?.state).toBe('running')
    expect(state.task('a')?.evidence).toBe('confirmed')
    expect(state.task('b')?.state).toBe('complete')
    expect(state.pending).toBe(true)
    expect(state.taskIds).toEqual(['a'])
  })

  it('does not let a late running row reopen a finished attempt', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([node('a', 'running')], 1), 1)
    state.applySnapshot(snapshot([node('a', 'complete')], 2), 2)
    state.applySnapshot(snapshot([node('a', 'running')], 3), 3)
    expect(state.task('a')?.state).toBe('complete')
    expect(state.pending).toBe(false)
  })

  it('keeps a child step under its parent run when a later observer binding sees it', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([node('parent', 'running')], 1), 1, { runId: 'dispatch-run' })
    state.applySnapshot(snapshot([node('parent', 'running', 'parent', [node('step:0', 'complete')])], 2), 2, { runId: 'later-run' })
    expect(state.task('parent')?.startedRunId).toBe('dispatch-run')
    expect(state.task('step:0')?.startedRunId).toBe('dispatch-run')
  })

  it('treats a widget clear as an evidence gap, never as success or a terminal row', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([node('a', 'running')], 1), 1)
    const after = state.clearWidget(2)
    expect(after?.tasks[0].state).toBe('running')
    expect(after?.tasks[0].evidence).toBe('unconfirmed')
    // Unconfirmed work must not pin the process forever, and it must not look completed.
    expect(state.pending).toBe(false)
    expect(state.task('a')?.canStop).toBe(false)
  })

  it('ignores out-of-order snapshots instead of resurrecting or regressing state', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([node('a', 'running')], 5), 5)
    state.applySnapshot(snapshot([node('a', 'complete')], 6), 6)
    expect(state.applySnapshot(snapshot([node('a', 'running')], 4), 7)).toBeUndefined()
    expect(state.task('a')?.state).toBe('complete')
  })

  it('keeps one identity when a tool receipt names the async run', () => {
    const state = new PiTaskState()
    state.applyToolStart({ toolCallId: 'call-1', tool: 'subagent', input: { description: 'worker A' } }, 10)
    expect(state.taskIds).toEqual(['tool:call-1'])
    expect(state.activeTasks()[0].evidence).toBe('partial')
    state.applyToolResult({
      toolCallId: 'call-1', tool: 'subagent', details: { asyncId: 'async-1', status: 'queued' }
    }, 11)
    expect(state.taskIds).toEqual(['async-1'])
    expect(state.task('async-1')?.label).toBe('worker A')
    expect(state.task('async-1')?.state).toBe('queued')
    expect(state.task('tool:call-1')).toBeUndefined()
  })

  it('applies provisional launch metadata only to the first row of a multi-result tool receipt', () => {
    const state = new PiTaskState()
    state.applyToolStart({ toolCallId: 'call-1', tool: 'subagent', input: { description: 'worker' }, runId: 'session-run' }, 5)
    state.applyToolResult({
      toolCallId: 'call-1', tool: 'subagent',
      details: {
        asyncId: 'run-parent', status: 'running',
        results: [
          { asyncId: 'run-1', status: 'running', label: 'first' },
          { asyncId: 'run-2', status: 'running', label: 'second' }
        ]
      }
    }, 10)
    expect(state.task('run-parent')).toMatchObject({ observedAt: 5, startedRunId: 'session-run' })
    expect(state.task('run-1')?.startedRunId).toBeUndefined()
    expect(state.task('run-1')?.observedAt).toBe(10)
    expect(state.task('run-2')).toBeDefined()
    expect(state.task('run-2')?.startedRunId).toBeUndefined()
    expect(state.task('run-2')?.observedAt).toBe(10)
  })

  it('keeps newer partial evidence when a stale complete snapshot omits it', () => {
    const state = new PiTaskState()
    state.applyToolResult({ toolCallId: 'call-1', tool: 'subagent', details: { asyncId: 'run-1' } }, 10)
    state.applySnapshot(snapshot([], 8), 8, { source: 'bridge', complete: true })
    expect(state.task('run-1')).toMatchObject({ state: 'running', evidence: 'partial' })
    expect(state.pending).toBe(true)
  })

  it('leaves synthetic provisional launches out of snapshot omission downgrades', () => {
    const state = new PiTaskState()
    state.applyToolStart({ toolCallId: 'call-1', tool: 'subagent', input: { description: 'worker' } }, 10)
    state.applySnapshot(snapshot([], 20), 20, { source: 'bridge', complete: true })
    expect(state.task('tool:call-1')).toMatchObject({ state: 'running', evidence: 'partial' })
    expect(state.pending).toBe(true)
    state.applyToolResult({ toolCallId: 'call-1', tool: 'subagent', text: 'done' }, 21)
    expect(state.pending).toBe(false)
  })

  it('stops pinning a provisional subagent launch when the tool ends without an async identity', () => {
    const state = new PiTaskState()
    state.applyToolStart({ toolCallId: 'call-1', tool: 'subagent', input: { description: 'worker' } }, 10)
    expect(state.pending).toBe(true)
    const after = state.applyToolResult({ toolCallId: 'call-1', tool: 'subagent', text: 'done' }, 11)
    expect(after?.tasks[0]).toMatchObject({ state: 'running', evidence: 'unconfirmed' })
    expect(state.pending).toBe(false)
    expect(state.activeTasks()).toEqual([])
  })

  it('downgrades a partial task omitted by a complete snapshot so it cannot pin forever', () => {
    const state = new PiTaskState()
    state.applyToolResult({ toolCallId: 'call-1', tool: 'subagent', details: { asyncId: 'run-1' } }, 10)
    expect(state.pending).toBe(true)
    state.applySnapshot(snapshot([], 20), 20, { source: 'bridge', complete: true })
    expect(state.task('run-1')).toMatchObject({ state: 'running', evidence: 'unconfirmed' })
    expect(state.pending).toBe(false)
  })

  it('does not duplicate a bridge attempt when a late tool receipt carries only the run id', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([{ ...node('run', 'running', 'worker'), attemptId: 'attempt-1', kind: 'workflow' }], 1), 1,
      { source: 'bridge', complete: true })
    state.applyCapabilities([{
      runId: 'run', attemptId: 'attempt-1', kind: 'workflow', state: 'running',
      label: 'worker', canInspect: true, canStop: false
    }])
    state.applyToolResult({ toolCallId: 'call-1', tool: 'subagent', details: { asyncId: 'run', status: 'running' } }, 2)
    expect(state.snapshot().tasks).toHaveLength(1)
    expect(state.snapshot().tasks[0]).toMatchObject({
      runId: 'run', attemptId: 'attempt-1', canInspect: true, label: 'worker'
    })
  })

  it('does not invent a task from a receipt without an identity', () => {
    expect(parseToolEvidence({ toolCallId: 'c', details: { results: [] } }, 1)).toEqual([])
    const state = new PiTaskState()
    expect(state.applyToolResult({ toolCallId: 'c', details: { mode: 'management', results: [] } }, 1)).toBeUndefined()
    expect(state.snapshot().tasks).toEqual([])
  })

  it('records child nodes with a link to their parent', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([node('run', 'running', 'workflow', [node('run:1', 'running', 'step one')])], 1), 1)
    expect(state.task('run')?.childId).toBeUndefined()
    expect(state.task('run:1')?.parentId).toBe('run')
    expect(state.task('run:1')?.childId).toBe('run:1')
  })

  it('never downgrades an accepted delivery or rewrites its members', () => {
    const state = new PiTaskState()
    state.applyDelivery({
      sessionId: 's', deliveryId: 'd1', members: [{ runId: 'a', attemptId: 'a' }],
      owner: 'native', phase: 'accepted', revision: 2, receiptId: 'r1', nativeTurnId: 't1'
    })
    state.applyDelivery({
      sessionId: 's', deliveryId: 'd1', members: [{ runId: 'a', attemptId: 'a' }],
      owner: 'native', phase: 'pending', revision: 1
    })
    expect(state.snapshot().deliveries[0].phase).toBe('accepted')
    state.applyDelivery({
      sessionId: 's', deliveryId: 'd1', members: [{ runId: 'a', attemptId: 'a' }, { runId: 'b', attemptId: 'b' }],
      owner: 'native', phase: 'accepted', revision: 3
    })
    expect(state.snapshot().deliveries[0].members).toHaveLength(1)
  })

  it('separates delivery source ordering from the view revision', () => {
    const state = new PiTaskState()
    const base = { sessionId: 's', deliveryId: 'd1', members: [{ runId: 'a', attemptId: 'a' }], owner: 'native' as const }
    state.applyDelivery({ ...base, phase: 'pending', revision: 1 })
    const first = state.snapshot().deliveries[0]
    state.applyDelivery({ ...base, phase: 'accepted', revision: 2, receiptId: 'r1' })
    const accepted = state.snapshot().deliveries[0]
    expect(accepted).toMatchObject({ phase: 'accepted', sourceRevision: 2, receiptId: 'r1' })
    expect(accepted.revision).toBeGreaterThan(first.revision)
    // A duplicate at the same source revision changes nothing.
    expect(state.applyDelivery({ ...base, phase: 'accepted', revision: 2, receiptId: 'r1' })).toBeUndefined()

    // Accepted is terminal: a newer pending frame cannot downgrade it.
    state.applyDelivery({ ...base, phase: 'pending', revision: 3 })
    state.applyDelivery({ ...base, phase: 'accepted', revision: 2, receiptId: 'r2' })
    expect(state.snapshot().deliveries[0]).toMatchObject({ phase: 'accepted', sourceRevision: 2 })

    // A fresh process applies the source revision without inheriting a local view revision.
    const restarted = new PiTaskState()
    restarted.applyDelivery({ ...base, phase: 'accepted', revision: 2, receiptId: 'r1' })
    expect(restarted.snapshot().deliveries[0]).toMatchObject({ phase: 'accepted', sourceRevision: 2 })

    // A changed attempt is a different claim under the same delivery id.
    restarted.applyDelivery({ ...base, members: [{ runId: 'a', attemptId: 'a2' }], phase: 'failed', revision: 4 })
    expect(restarted.snapshot().deliveries[0]).toMatchObject({ phase: 'accepted', sourceRevision: 2 })

    // Independent deliveries keep their own monotonic view revisions.
    state.applyDelivery({ ...base, deliveryId: 'd2', phase: 'accepted', revision: 1 })
    const two = state.snapshot().deliveries
    expect(two).toHaveLength(2)
    expect(two[1].revision).toBeGreaterThan(two[0].revision)
  })

  it('marks live tasks lost when the process goes away, without claiming failure or success', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([node('a', 'running')], 1), 1)
    state.lose(2)
    const task = state.task('a')
    expect(task?.state).toBe('running')
    expect(task?.evidence).toBe('lost')
    expect(task?.canInspect).toBe(false)
    expect(state.pending).toBe(false)
  })

  it('attributes each task to the run that observed its first evidence', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([node('a', 'running')], 1), 1, { runId: 'run-a' })
    state.applySnapshot(snapshot([node('a', 'complete'), node('b', 'running')], 2), 2, { runId: 'run-b' })
    expect(state.backgroundWork(2, 'waiting').tasks).toEqual([
      expect.objectContaining({ taskId: 'a', originRunId: 'run-a', state: 'complete' }),
      expect.objectContaining({ taskId: 'b', originRunId: 'run-b', state: 'running' })
    ])
    state.applyToolStart({ toolCallId: 'call-1', tool: 'subagent', input: { description: 'worker' }, runId: 'run-c' }, 3)
    expect(state.backgroundWork(3, 'working').tasks.find((task) => task.description === 'worker')?.originRunId).toBe('run-c')
  })

  it('projects a read-only wire view without paths or detail', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([node('a', 'running', 'worker')], 1), 1)
    const wire = state.wire('s-1')
    expect(wire.tasks[0]).toEqual(expect.objectContaining({
      runId: 'a', attemptId: 'a', kind: 'subagent', state: 'running', label: 'worker',
      canInspect: false, canStop: false
    }))
    expect(JSON.stringify(wire)).not.toContain('/Users/')
  })
})
