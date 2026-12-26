import { describe, expect, it } from 'vitest'
import { PiTaskState, normalizeTaskModelAttempts, parseAsyncSnapshot, parseToolEvidence, type AsyncSnapshot, type PiTaskRunState } from './pi-task-state'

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

  it('links every task from a multi-result launch receipt to the same origin without merging them', () => {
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
    expect(state.snapshot().tasks).toHaveLength(3)
    expect(state.task('run-parent')).toMatchObject({ startedRunId: 'session-run', toolCallId: 'call-1' })
    expect(state.task('run-1')).toMatchObject({ startedRunId: 'session-run', toolCallId: 'call-1', observedAt: 10 })
    expect(state.task('run-2')).toMatchObject({ startedRunId: 'session-run', toolCallId: 'call-1', observedAt: 10 })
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

  it('identifies the same delivery batch independently of member order', () => {
    const state = new PiTaskState()
    const members = [{ runId: 'a', attemptId: 'a1' }, { runId: 'b', attemptId: 'b1' }]
    state.applyDelivery({ sessionId: 's', deliveryId: 'd1', members, owner: 'native', phase: 'pending', revision: 1 })
    state.applyDelivery({
      sessionId: 's', deliveryId: 'd1', members: [...members].reverse(),
      owner: 'host', phase: 'accepted', revision: 2, receiptId: 'r1'
    })
    expect(state.snapshot().deliveries[0]).toMatchObject({
      deliveryId: 'd1', owner: 'host', phase: 'accepted', members
    })
    state.applyDelivery({
      sessionId: 's', deliveryId: 'd1', members: [{ runId: 'b', attemptId: 'b1' }, { runId: 'a', attemptId: 'a2' }],
      owner: 'host', phase: 'failed', revision: 3
    })
    expect(state.snapshot().deliveries[0]).toMatchObject({ owner: 'host', phase: 'accepted' })

    const duplicates = [
      { runId: 'a', attemptId: 'a1' },
      { runId: 'a', attemptId: 'a1' },
      { runId: 'a', attemptId: 'a2' },
      { runId: 'b', attemptId: 'b1' }
    ]
    const reordered = [duplicates[3], duplicates[2], duplicates[0], duplicates[1]]
    const inputOrder = [...duplicates]
    state.applyDelivery({
      sessionId: 's', deliveryId: 'd2', members: duplicates, owner: 'native', phase: 'pending', revision: 1
    })
    state.applyDelivery({
      sessionId: 's', deliveryId: 'd2', members: reordered, owner: 'host', phase: 'accepted', revision: 2
    })
    const batch = () => state.snapshot().deliveries.find((delivery) => delivery.deliveryId === 'd2')
    expect(batch()).toMatchObject({ owner: 'host', phase: 'accepted', members: duplicates })
    expect(duplicates).toEqual(inputOrder)
    expect(reordered).toEqual([duplicates[3], duplicates[2], duplicates[0], duplicates[1]])
    state.applyDelivery({
      sessionId: 's', deliveryId: 'd2',
      members: [
        { runId: 'a', attemptId: 'a1' },
        { runId: 'a', attemptId: 'a2' },
        { runId: 'a', attemptId: 'a2' },
        { runId: 'b', attemptId: 'b1' }
      ],
      owner: 'host', phase: 'failed', revision: 3
    })
    expect(batch()).toMatchObject({ owner: 'host', phase: 'accepted', members: duplicates })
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
    state.applyCapabilities([{ runId: 'a', attemptId: 'a', canInspect: true, canStop: true }])
    expect(state.task('a')).toMatchObject({ canInspect: true, canStop: true })
    state.lose(2)
    const task = state.task('a')
    expect(task?.state).toBe('running')
    expect(task?.evidence).toBe('lost')
    expect(task?.canInspect).toBe(false)
    expect(task?.canStop).toBe(false)
    expect(state.pending).toBe(false)
    // The projection reaches UI consumers as an explicit lost state, not as generic unconfirmed.
    const work = state.backgroundWork(2, 'waiting')
    expect(work).toMatchObject({ phase: 'inactive', taskStop: 'unavailable' })
    expect(work.tasks).toEqual([expect.objectContaining({
      taskId: 'a', state: 'lost', canInspect: false, canStop: false
    })])
    expect(work.tasks[0]?.status).toBeUndefined()
  })

  it('keeps an unconfirmed task distinct from a lost one in the backgroundWork projection', () => {
    const state = new PiTaskState({ providerId: 'rotom' })
    state.applySnapshot(snapshot([node('a', 'running')], 1), 1)
    state.clearWidget(2)
    const work = state.backgroundWork(2, 'waiting')
    expect(work).toMatchObject({ phase: 'inactive' })
    expect(work.tasks).toEqual([expect.objectContaining({ taskId: 'a', state: 'running', status: 'unconfirmed' })])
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

  it('keeps sibling evidence when a single-task complete reply only reports its target', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([node('a', 'running'), node('b', 'running')], 1), 1,
      { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    // B's single-task reply is complete for B only. A stays confirmed and active.
    expect(state.applySnapshot(snapshot([node('b', 'complete')], 2), 2,
      { source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'task', runId: 'b' } })).toBeDefined()
    expect(state.task('a')).toMatchObject({ state: 'running', evidence: 'confirmed' })
    expect(state.task('b')).toMatchObject({ state: 'complete', evidence: 'confirmed' })
    expect(state.taskIds).toEqual(['a'])

    // A reply that leaks another row for B's scope is ignored, not applied to A.
    expect(state.applySnapshot(snapshot([node('a', 'complete')], 3), 3,
      { source: 'bridge', complete: true, bridgeRevision: 3, scope: { kind: 'task', runId: 'b' } })).toBeUndefined()
    expect(state.task('a')).toMatchObject({ state: 'running', evidence: 'confirmed' })
  })

  it('clears capabilities on same-run attempts omitted by a complete task-scoped reply', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([
      { id: 'r', attemptId: 'a1', kind: 'subagent', label: 'first', state: 'running' },
      { id: 'r', attemptId: 'a2', kind: 'subagent', label: 'second', state: 'running' },
      { id: 's', attemptId: 'b1', kind: 'subagent', label: 'other', state: 'running' }
    ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applyCapabilities([
      { runId: 'r', attemptId: 'a1', canInspect: true, canStop: true },
      { runId: 'r', attemptId: 'a2', canInspect: true, canStop: true },
      { runId: 's', attemptId: 'b1', canInspect: true, canStop: true }
    ])
    state.applySnapshot(snapshot([
      { id: 'r', attemptId: 'a2', kind: 'subagent', label: 'second', state: 'running' }
    ], 2), 2, { source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'task', runId: 'r' } })
    expect(state.task('r', 'a1')).toMatchObject({
      state: 'running', evidence: 'unconfirmed', missingSnapshots: 1, canInspect: false, canStop: false
    })
    expect(state.task('r', 'a2')).toMatchObject({ state: 'running', evidence: 'confirmed', canInspect: true, canStop: true })
    expect(state.task('s', 'b1')).toMatchObject({ evidence: 'confirmed', canInspect: true, canStop: true })
  })

  it('does not clear same-run attempts from an incomplete or pre-evidence scoped reply', () => {
    const setup = () => {
      const state = new PiTaskState()
      state.applySnapshot(snapshot([
        { id: 'r', attemptId: 'a1', kind: 'subagent', label: 'first', state: 'running' },
        { id: 'r', attemptId: 'a2', kind: 'subagent', label: 'second', state: 'running' }
      ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
      state.applyCapabilities([
        { runId: 'r', attemptId: 'a1', canInspect: true, canStop: true },
        { runId: 'r', attemptId: 'a2', canInspect: true, canStop: true }
      ])
      return state
    }
    const incomplete = setup()
    incomplete.applySnapshot(snapshot([
      { id: 'r', attemptId: 'a2', kind: 'subagent', label: 'second', state: 'running' }
    ], 2), 2, { source: 'bridge', complete: false, bridgeRevision: 2, scope: { kind: 'task', runId: 'r' } })
    expect(incomplete.task('r', 'a1')).toMatchObject({ evidence: 'confirmed', canInspect: true, canStop: true })

    const newer = setup()
    newer.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', state: 'running', label: 'first', at: 5 })
    newer.applySnapshot(snapshot([
      { id: 'r', attemptId: 'a2', kind: 'subagent', label: 'second', state: 'running' }
    ], 3), 6, {
      source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'task', runId: 'r' }, omissionCutoffAt: 3
    })
    expect(newer.task('r', 'a1')).toMatchObject({
      evidence: 'confirmed', canInspect: true, canStop: true, lastEvidenceAt: 5
    })

    const stopped = setup()
    stopped.noteStopRequested('r', 'a1', 10)
    stopped.applySnapshot(snapshot([
      { id: 'r', attemptId: 'a2', kind: 'subagent', label: 'second', state: 'running' }
    ], 5), 11, {
      source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'task', runId: 'r' }, omissionCutoffAt: 5
    })
    expect(stopped.task('r', 'a1')).toMatchObject({
      evidence: 'confirmed', missingSnapshots: 0, canInspect: true, canStop: false
    })
    stopped.applySnapshot(snapshot([
      { id: 'r', attemptId: 'a2', kind: 'subagent', label: 'second', state: 'running' }
    ], 20), 21, {
      source: 'bridge', complete: true, bridgeRevision: 3, scope: { kind: 'task', runId: 'r' }, omissionCutoffAt: 20
    })
    expect(stopped.task('r', 'a1')).toMatchObject({
      evidence: 'unconfirmed', missingSnapshots: 1, canInspect: false, canStop: false
    })
  })

  it('downgrades an omitted child-identified task on a complete task-scoped reply without touching its parent or siblings', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([
      { id: 'container', attemptId: 'p', kind: 'subagent', label: 'parent', state: 'running' },
      { id: 'container', childId: 'target', kind: 'subagent', label: 'target', state: 'running' },
      { id: 'container', childId: 'sibling', kind: 'subagent', label: 'sibling', state: 'running' },
      { id: 'peer', attemptId: 'e1', kind: 'subagent', label: 'peer', state: 'running' }
    ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applyCapabilities([
      { runId: 'container', attemptId: 'p', canInspect: true, canStop: true },
      { runId: 'container', attemptId: 'target', canInspect: true, canStop: true },
      { runId: 'container', attemptId: 'sibling', canInspect: true, canStop: true },
      { runId: 'peer', attemptId: 'e1', canInspect: true, canStop: true }
    ])
    state.applySnapshot(snapshot([], 2), 2,
      { source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'task', runId: 'target' } })
    expect(state.task('container', 'target')).toMatchObject({
      state: 'running', evidence: 'unconfirmed', missingSnapshots: 1, canInspect: false, canStop: false
    })
    expect(state.task('container', 'p')).toMatchObject({ evidence: 'confirmed', canInspect: true, canStop: true })
    expect(state.task('container', 'sibling')).toMatchObject({ evidence: 'confirmed', canInspect: true, canStop: true })
    expect(state.task('peer', 'e1')).toMatchObject({ evidence: 'confirmed', canInspect: true, canStop: true })
  })

  it('downgrades omitted nested descendants on a complete task-scoped reply across attempts and parent chains', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([
      {
        id: 'wf', attemptId: 'p', kind: 'workflow', label: 'workflow', state: 'running',
        children: [
          {
            id: 'child', kind: 'step', label: 'child', state: 'running',
            children: [{ id: 'leaf', kind: 'step', label: 'leaf', state: 'running' }]
          },
          { id: 'named', childId: 'c2', attemptId: 'a1', kind: 'step', label: 'named', state: 'running' },
          { id: 'multi', attemptId: 'm1', kind: 'step', label: 'multi 1', state: 'running' },
          { id: 'multi', attemptId: 'm2', kind: 'step', label: 'multi 2', state: 'running' }
        ]
      },
      { id: 'peer', attemptId: 'e1', kind: 'subagent', label: 'peer', state: 'running' }
    ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applyCapabilities([
      { runId: 'wf', attemptId: 'p', canInspect: true, canStop: true },
      { runId: 'child', attemptId: 'child', canInspect: true, canStop: true },
      { runId: 'leaf', attemptId: 'leaf', canInspect: true, canStop: true },
      { runId: 'named', attemptId: 'a1', canInspect: true, canStop: true },
      { runId: 'multi', attemptId: 'm1', canInspect: true, canStop: true },
      { runId: 'multi', attemptId: 'm2', canInspect: true, canStop: true },
      { runId: 'peer', attemptId: 'e1', canInspect: true, canStop: true }
    ])
    state.applySnapshot(snapshot([
      { id: 'wf', attemptId: 'p', kind: 'workflow', label: 'workflow', state: 'running' }
    ], 2), 2, { source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'task', runId: 'wf' } })
    for (const [runId, attemptId] of [
      ['child', 'child'], ['leaf', 'leaf'], ['named', 'a1'], ['multi', 'm1'], ['multi', 'm2']
    ] as const) {
      expect(state.task(runId, attemptId), `${runId}/${attemptId}`).toMatchObject({
        state: 'running', evidence: 'unconfirmed', missingSnapshots: 1, canInspect: false, canStop: false
      })
    }
    expect(state.task('wf', 'p')).toMatchObject({ evidence: 'confirmed', canInspect: true, canStop: true })
    expect(state.task('peer', 'e1')).toMatchObject({ evidence: 'confirmed', canInspect: true, canStop: true })
  })

  it('keeps ambiguous parent links and cycles out of a complete task-scoped omission', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([
      {
        id: 'wf', attemptId: 'p', kind: 'workflow', label: 'workflow', state: 'running',
        children: [{ id: 'shared', attemptId: 'inside', kind: 'step', label: 'inside', state: 'running' }]
      },
      {
        id: 'peer', attemptId: 'e1', kind: 'workflow', label: 'peer', state: 'running',
        children: [{ id: 'shared', attemptId: 'outside', kind: 'step', label: 'outside', state: 'running' }]
      },
      { id: 'ambiguous', attemptId: 'a1', kind: 'step', label: 'ambiguous', state: 'running', parentId: 'shared' },
      { id: 'direct', attemptId: 'd1', kind: 'step', label: 'direct', state: 'running', parentId: 'wf' },
      { id: 'loop-a', attemptId: 'la', kind: 'step', label: 'loop a', state: 'running', parentId: 'loop-b' },
      { id: 'loop-b', attemptId: 'lb', kind: 'step', label: 'loop b', state: 'running', parentId: 'loop-a' }
    ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applySnapshot(snapshot([
      { id: 'wf', attemptId: 'p', kind: 'workflow', label: 'workflow', state: 'running' }
    ], 2), 2, { source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'task', runId: 'wf' } })
    // The child links to a runId shared by one in-scope and one out-of-scope attempt; it cannot
    // be proven in scope, so a complete scoped read must not downgrade it. A cycle terminates.
    expect(state.task('ambiguous', 'a1')).toMatchObject({ evidence: 'confirmed' })
    for (const [runId, attemptId] of [['loop-a', 'la'], ['loop-b', 'lb'], ['shared', 'outside'], ['peer', 'e1']] as const) {
      expect(state.task(runId, attemptId), `${runId}/${attemptId}`).toMatchObject({ evidence: 'confirmed' })
    }
    expect(state.task('direct', 'd1')).toMatchObject({ evidence: 'unconfirmed' })
    expect(state.task('shared', 'inside')).toMatchObject({ evidence: 'unconfirmed' })
  })

  it('orders snapshots per instance and scope and accepts a reload generation with a lower revision', () => {
    const state = new PiTaskState()
    const session = { kind: 'session' as const }
    state.applySnapshot(snapshot([node('a', 'running')], 1), 1,
      { source: 'bridge', complete: true, bridgeRevision: 5, scope: session, instanceId: 'i1' })
    expect(state.applySnapshot(snapshot([node('a', 'complete')], 2), 2,
      { source: 'bridge', complete: true, bridgeRevision: 4, scope: session, instanceId: 'i1' })).toBeUndefined()
    expect(state.task('a')).toMatchObject({ state: 'running' })
    // A task-scoped read has its own revision stream and is not blocked by the session revision.
    expect(state.applySnapshot(snapshot([node('a', 'complete')], 3), 3,
      { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'task', runId: 'a' }, instanceId: 'i1' })).toBeDefined()
    expect(state.task('a')).toMatchObject({ state: 'complete' })
    // A reloaded bridge cannot be compared with the old generation's revision.
    expect(state.applySnapshot(snapshot([node('b', 'running')], 1), 4,
      { source: 'bridge', complete: true, bridgeRevision: 1, scope: session, instanceId: 'i2' })).toBeDefined()
    expect(state.task('b')).toMatchObject({ state: 'running' })
  })

  it('keeps retried attempts and same-name tasks distinct and ignores ambiguous late events', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', label: 'worker', at: 1 })
    state.applyTaskEvent({ type: 'terminal', runId: 'r', attemptId: 'a1', state: 'complete', at: 2 })
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a2', label: 'worker', at: 3 })
    // A late event for the first attempt cannot reopen it or touch the second attempt.
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', state: 'running', at: 4 })
    expect(state.task('r', 'a1')).toMatchObject({ state: 'complete' })
    expect(state.task('r', 'a2')).toMatchObject({ state: 'running' })
    // Same display name with another id is another task.
    state.applyTaskEvent({ type: 'started', runId: 'other', attemptId: 'other', label: 'worker', at: 5 })
    expect(state.snapshot().tasks).toHaveLength(3)
    // An event that names no attempt while two attempts exist is not guessed onto either one.
    state.applyTaskEvent({ type: 'terminal', runId: 'r', state: 'complete', at: 6 })
    expect(state.task('r', 'a2')).toMatchObject({ state: 'running' })
  })

  it('promotes a provisional launch row when a later snapshot carries its toolCallId', () => {
    const state = new PiTaskState()
    state.applyToolStart({ toolCallId: 'call-1', tool: 'subagent', input: { description: 'worker' }, runId: 'run-1' }, 5)
    state.applyToolResult({ toolCallId: 'call-1', tool: 'subagent', details: {} }, 6)
    expect(state.task('tool:call-1')).toMatchObject({ evidence: 'unconfirmed' })
    state.applySnapshot(snapshot([{
      id: 'async-1', attemptId: 'attempt-1', kind: 'subagent', label: 'scout', state: 'running', toolCallId: 'call-1'
    }], 1), 7, { source: 'bridge', complete: true, scope: { kind: 'session' } })
    expect(state.task('tool:call-1')).toBeUndefined()
    expect(state.task('async-1', 'attempt-1')).toMatchObject({
      toolCallId: 'call-1', startedRunId: 'run-1', observedAt: 5, state: 'running'
    })
    expect(state.snapshot().tasks).toHaveLength(1)
  })

  it('prefers a public title or safe role name and never lets a placeholder overwrite a usable name', () => {
    const state = new PiTaskState()
    state.applyToolResult({
      toolCallId: 'call-1', tool: 'subagent',
      details: { asyncId: 'r1', status: 'running', agent: 'scout' }
    }, 1)
    expect(state.task('r1')?.label).toBe('scout')
    const bridgeSnapshot = (row: Record<string, unknown>, generatedAt: number) => {
      const parsed = parseAsyncSnapshot({
        kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt,
        runs: [{ id: 'r1', attemptId: 'r1', kind: 'subagent', state: 'running', ...row }]
      })
      state.applySnapshot(parsed!, generatedAt, { source: 'bridge', complete: true, scope: { kind: 'session' } })
    }
    bridgeSnapshot({ label: 'prompt text', displayTitle: '[redacted]', agentName: 'scout' }, 2)
    expect(state.task('r1')?.label).toBe('scout')
    bridgeSnapshot({ label: 'prompt text', displayTitle: 'Review auth' }, 3)
    expect(state.task('r1')?.label).toBe('Review auth')
    // A redacted title must not fall back to the raw legacy label and replace the real title.
    bridgeSnapshot({ label: 'prompt text', displayTitle: '•••' }, 4)
    expect(state.task('r1')?.label).toBe('Review auth')
    // The old protocol without the new title fields still labels a new task.
    state.applySnapshot(snapshot([node('legacy', 'running', 'legacy worker')], 5), 5,
      { source: 'bridge', complete: true, scope: { kind: 'session' } })
    expect(state.task('legacy')?.label).toBe('legacy worker')
    // A redacted title on a brand-new row falls to a stable ordinal, never the raw prompt label.
    bridgeSnapshot({ id: 'r2', label: 'secret prompt text', displayTitle: '[redacted]', agentName: '•••' }, 6)
    expect(state.task('r2')?.label).toBe('subagent 1')
    // Events with no usable title also take an ordinal instead of leaking the run id.
    state.applyTaskEvent({ type: 'started', runId: 'raw-run-id', kind: 'subagent', at: 7 })
    expect(state.task('raw-run-id')?.label).toBe('subagent 2')
    state.applyTaskEvent({ type: 'started', runId: 'raw-run-id-2', label: '[redacted]', labelRank: 0, at: 8 })
    expect(state.task('raw-run-id-2')?.label).toBe('subagent 3')
    // No usable title at all gets a stable ordinal instead of leaking an id or prompt. The
    // state shares one sequence with the earlier ordinal rows, so it never duplicates one.
    const ordinal = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 6,
      runs: [{ id: 'u1', kind: 'subagent', label: '', state: 'running' }]
    })
    state.applySnapshot(ordinal!, 6, { source: 'bridge', complete: true, scope: { kind: 'session' } })
    expect(state.task('u1')?.label).toBe('subagent 4')
  })

  it('does not let a placeholder event label overwrite a usable title', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'x', attemptId: 'x', label: 'Review auth', at: 1 })
    state.applyTaskEvent({ type: 'started', runId: 'x', attemptId: 'x', label: '[redacted]', at: 2 })
    expect(state.task('x', 'x')?.label).toBe('Review auth')
  })

  it('clears and refuses control capabilities for unconfirmed evidence', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([{ ...node('a', 'running', 'worker'), attemptId: 'a1' }], 1), 1,
      { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applyCapabilities([{ runId: 'a', attemptId: 'a1', canInspect: true, canStop: true }])
    expect(state.task('a', 'a1')).toMatchObject({ canInspect: true, canStop: true })
    state.applySnapshot(snapshot([], 2), 2,
      { source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' } })
    expect(state.task('a', 'a1')).toMatchObject({ evidence: 'unconfirmed', canInspect: false, canStop: false })
    state.applyCapabilities([{ runId: 'a', attemptId: 'a1', canInspect: true, canStop: true }])
    expect(state.task('a', 'a1')).toMatchObject({ canInspect: false, canStop: false })
  })

  it('associates native notifications only through an exact task link', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', label: 'scout', at: 1 })
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a2', label: 'scout', at: 2 })
    const notice = (details: Record<string, unknown>, at: number) => state.observeNotification({
      role: 'custom', customType: 'subagent-notify', content: 'SECRET raw diagnostics', details
    }, at)
    // No identity, name-only, wrong attempt and ambiguous links stay unassociated.
    expect(notice({}, 3)).toEqual({ consumed: false, changed: false, unlinked: [{ category: 'no_reference', count: 1 }] })
    expect(notice({ label: 'scout', state: 'complete' }, 4)).toEqual({ consumed: false, changed: false, unlinked: [{ category: 'no_reference', count: 1 }] })
    expect(notice({ runId: 'r', attemptId: 'old', state: 'complete' }, 5)).toEqual({ consumed: false, changed: false, unlinked: [{ category: 'unmatched', count: 1 }] })
    expect(notice({ runId: 'r', state: 'complete' }, 6)).toEqual({ consumed: false, changed: false, unlinked: [{ category: 'ambiguous', count: 1 }] })
    expect(notice({ items: [] }, 6)).toEqual({ consumed: false, changed: false, unlinked: [{ category: 'no_reference', count: 1 }] })
    expect(state.task('r', 'a2')).toMatchObject({ state: 'running' })
    expect(notice({ runId: 'r', attemptId: 'a2', state: 'complete' }, 7)).toEqual({ consumed: true, changed: true, unlinked: [] })
    expect(state.task('r', 'a2')).toMatchObject({ state: 'complete' })
    expect(state.task('r', 'a1')).toMatchObject({ state: 'running' })
    expect(JSON.stringify([state.snapshot(), state.wire('s')])).not.toContain('SECRET')
  })

  it('treats a notification attemptId equal to runId as a placeholder for a promoted attempt', () => {
    const notice = (state: PiTaskState, details: Record<string, unknown>, at: number) => state.observeNotification({
      role: 'custom', customType: 'subagent-notify', content: 'SECRET raw diagnostics', details
    }, at)
    const snapshotPromoted = new PiTaskState()
    snapshotPromoted.applySnapshot(snapshot([
      { id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running' }
    ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(notice(snapshotPromoted, { runId: 'r', attemptId: 'r', state: 'complete' }, 2))
      .toEqual({ consumed: true, changed: true, unlinked: [] })
    expect(snapshotPromoted.task('r', 'a1')).toMatchObject({ state: 'complete' })
    expect(snapshotPromoted.task('r', 'r')).toBeUndefined()

    const toolPromoted = new PiTaskState()
    toolPromoted.applyToolResult({
      toolCallId: 'c1', tool: 'subagent',
      details: { asyncId: 'r', attemptId: 'real-1', status: 'running', agent: 'scout' }
    }, 1)
    expect(notice(toolPromoted, { runId: 'r', attemptId: 'r', state: 'complete' }, 2))
      .toEqual({ consumed: true, changed: true, unlinked: [] })
    expect(toolPromoted.task('r', 'real-1')).toMatchObject({ state: 'complete' })
    expect(toolPromoted.task('r', 'r')).toBeUndefined()

    const ambiguous = new PiTaskState()
    ambiguous.applySnapshot(snapshot([
      { id: 'r', attemptId: 'a1', kind: 'subagent', label: 'first', state: 'running', childId: 'kid' },
      { id: 'r', attemptId: 'a2', kind: 'subagent', label: 'second', state: 'running' }
    ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    // A run-only placeholder notification names the top-level attempt and never the child row.
    expect(notice(ambiguous, { runId: 'r', attemptId: 'r', state: 'complete' }, 2))
      .toEqual({ consumed: true, changed: true, unlinked: [] })
    expect(ambiguous.task('r', 'a1')).toMatchObject({ state: 'running' })
    expect(ambiguous.task('r', 'a2')).toMatchObject({ state: 'complete' })
    expect(notice(ambiguous, { runId: 'r', attemptId: 'r', childId: 'kid', state: 'complete' }, 3))
      .toEqual({ consumed: true, changed: true, unlinked: [] })
    expect(ambiguous.task('r', 'a1')).toMatchObject({ state: 'complete' })
    expect(ambiguous.task('r', 'a2')).toMatchObject({ state: 'complete' })
    expect(JSON.stringify([ambiguous.snapshot(), ambiguous.wire('s')])).not.toContain('SECRET')
  })

  it('links a run-only notification to the workflow root instead of its step rows', () => {
    const notice = (state: PiTaskState, details: Record<string, unknown>, at: number) =>
      state.observeNotification({ role: 'custom', customType: 'subagent-notify', details }, at)
    const receipt = () => {
      const state = new PiTaskState()
      state.applyToolResult({
        toolCallId: 'c-workflow', tool: 'subagent',
        details: {
          asyncId: 'w', mode: 'workflow', status: 'running',
          steps: [{ id: 's1', status: 'running' }, { id: 's2', status: 'running' }]
        }
      }, 1)
      return state
    }
    const state = receipt()
    expect(state.task('w', 'w')).toMatchObject({ kind: 'workflow', state: 'running' })
    expect(state.task('w', 's1')).toMatchObject({ kind: 'step', state: 'running' })
    expect(state.task('w', 's2')).toMatchObject({ kind: 'step', state: 'running' })
    expect(state.snapshot().tasks).toHaveLength(3)
    expect(notice(state, { runId: 'w', state: 'complete' }, 2))
      .toEqual({ consumed: true, changed: true, unlinked: [] })
    expect(state.task('w', 'w')).toMatchObject({ kind: 'workflow', state: 'complete', canStop: false })
    expect(state.task('w', 's1')).toMatchObject({ kind: 'step', state: 'running' })
    expect(state.task('w', 's2')).toMatchObject({ kind: 'step', state: 'running' })

    const placeholder = receipt()
    expect(notice(placeholder, { runId: 'w', childId: 'w', state: 'complete' }, 2))
      .toEqual({ consumed: true, changed: true, unlinked: [] })
    expect(placeholder.task('w', 'w')).toMatchObject({ state: 'complete' })
    expect(placeholder.task('w', 's1')).toMatchObject({ state: 'running' })

    expect(notice(state, { runId: 'w', childId: 's1', state: 'complete' }, 3))
      .toEqual({ consumed: true, changed: true, unlinked: [] })
    expect(state.task('w', 's1')).toMatchObject({ state: 'complete' })
    expect(state.task('w', 's2')).toMatchObject({ state: 'running' })

    expect(notice(placeholder, { runId: 'w', attemptId: 's1', state: 'complete' }, 3))
      .toEqual({ consumed: true, changed: true, unlinked: [] })
    expect(placeholder.task('w', 's1')).toMatchObject({ state: 'complete' })
    expect(placeholder.task('w', 's2')).toMatchObject({ state: 'running' })
  })

  it('links a run-only notification to a lone top-level childId owner without a root sibling', () => {
    const notice = (state: PiTaskState, details: Record<string, unknown>, at: number) =>
      state.observeNotification({ role: 'custom', customType: 'subagent-notify', details }, at)
    const leaf = new PiTaskState()
    leaf.applySnapshot(snapshot([
      { id: 'leaf', attemptId: 'a-leaf', kind: 'subagent', label: 'leaf', state: 'running', childId: 'leaf-1' }
    ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(notice(leaf, { runId: 'leaf', state: 'complete' }, 2))
      .toEqual({ consumed: true, changed: true, unlinked: [] })
    expect(leaf.task('leaf', 'a-leaf')).toMatchObject({ state: 'complete' })

    const explicitAttempt = new PiTaskState()
    explicitAttempt.applySnapshot(snapshot([
      { id: 'leaf', attemptId: 'a-leaf', kind: 'subagent', label: 'leaf', state: 'running', childId: 'leaf-1' }
    ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(notice(explicitAttempt, { runId: 'leaf', attemptId: 'a-leaf', childId: 'leaf', state: 'complete' }, 2))
      .toEqual({ consumed: true, changed: true, unlinked: [] })
    expect(explicitAttempt.task('leaf', 'a-leaf')).toMatchObject({ state: 'complete' })

    const ambiguous = new PiTaskState()
    ambiguous.applySnapshot(snapshot([
      { id: 'leaf', attemptId: 'a1', kind: 'subagent', label: 'first', state: 'running', childId: 'child-1' },
      { id: 'leaf', attemptId: 'a2', kind: 'subagent', label: 'second', state: 'running', childId: 'child-2' }
    ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    const before = ambiguous.snapshot()
    expect(notice(ambiguous, { runId: 'leaf', state: 'complete' }, 2))
      .toEqual({ consumed: false, changed: false, unlinked: [{ category: 'ambiguous', count: 1 }] })
    expect(ambiguous.snapshot()).toEqual(before)
    expect(ambiguous.task('leaf', 'a1')).toMatchObject({ state: 'running', lastEvidenceAt: 1 })
    expect(ambiguous.task('leaf', 'a2')).toMatchObject({ state: 'running', lastEvidenceAt: 1 })
  })

  it('keeps same-run attempts ambiguous without changing identity, index or clock', () => {
    const state = new PiTaskState()
    state.applyToolResult({
      toolCallId: 'c-attempts', tool: 'subagent',
      details: { results: [
        { asyncId: 'w', attemptId: 'a1', status: 'running' },
        { asyncId: 'w', attemptId: 'a2', status: 'running' }
      ] }
    }, 1)
    const before = state.snapshot()
    expect(state.observeNotification({
      role: 'custom', customType: 'subagent-notify', details: { runId: 'w', state: 'complete' }
    }, 2)).toEqual({ consumed: false, changed: false, unlinked: [{ category: 'ambiguous', count: 1 }] })
    expect(state.snapshot()).toEqual(before)
    expect(state.task('w', 'a1')).toMatchObject({ state: 'running', lastEvidenceAt: 1 })
    expect(state.task('w', 'a2')).toMatchObject({ state: 'running', lastEvidenceAt: 1 })
  })

  it('tallies mixed grouped notification items without creating tasks or changing unlinked attempts', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', label: 'scout', at: 1 })
    expect(state.observeNotification({
      role: 'custom', customType: 'subagent-notify', content: 'SECRET raw diagnostics',
      details: { items: [
        { agent: 'scout', status: 'completed', runId: 'r', attemptId: 'a1' },
        { agent: 'ghost', status: 'failed', runId: 'ghost-secret-id' },
        { agent: 'nameless', status: 'stopped' }
      ] }
    }, 2)).toEqual({
      consumed: true, changed: true,
      unlinked: [{ category: 'unmatched', count: 1 }, { category: 'no_reference', count: 1 }]
    })
    expect(state.task('r', 'a1')).toMatchObject({ state: 'complete' })
    expect(state.snapshot().tasks).toHaveLength(1)
    expect(JSON.stringify([state.snapshot(), state.wire('s')])).not.toMatch(/SECRET|ghost-secret-id|ghost|nameless/)
    state.lose(3)
    expect(state.observeNotification({
      role: 'custom', customType: 'subagent-notify', content: 'SECRET raw diagnostics',
      details: { items: [{ runId: 'r', attemptId: 'a1', status: 'failed' }, { runId: 'ghost' }] }
    }, 4)).toEqual({ consumed: false, changed: false, unlinked: [{ category: 'post_loss', count: 2 }] })
    expect(state.task('r', 'a1')).toMatchObject({ state: 'complete', evidence: 'confirmed' })
  })

  it('does not let a snapshot read before newer event evidence roll a non-terminal state back', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'a', attemptId: 'a1', state: 'queued', at: 200 })
    state.applySnapshot(snapshot([{ id: 'a', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running' }], 100), 100,
      { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' }, omissionCutoffAt: 100 })
    expect(state.task('a', 'a1')?.state).toBe('queued')
    state.applySnapshot(snapshot([{ id: 'a', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running' }], 300), 300,
      { source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' }, omissionCutoffAt: 300 })
    expect(state.task('a', 'a1')?.state).toBe('running')
  })

  it('drops the stop capability as soon as an attempt reaches a terminal state', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([{ ...node('a', 'running', 'worker'), attemptId: 'a1' }], 1), 1,
      { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applyCapabilities([{ runId: 'a', attemptId: 'a1', canInspect: true, canStop: true }])
    state.applyTaskEvent({ type: 'terminal', runId: 'a', attemptId: 'a1', state: 'complete', at: 2 })
    expect(state.task('a', 'a1')).toMatchObject({ state: 'complete', canStop: false, canInspect: true })
  })

  it('promotes a synthetic widget row to the real attempt named by a later receipt', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([node('r', 'running', 'worker')], 1), 1,
      { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applyToolResult({
      toolCallId: 'call-1', tool: 'subagent',
      details: { asyncId: 'r', attemptId: 'real-1', status: 'running', agent: 'scout' }
    }, 2)
    expect(state.snapshot().tasks).toHaveLength(1)
    expect(state.task('r', 'real-1')).toMatchObject({ state: 'running', label: 'scout' })
    expect(state.task('r')).toBeDefined()
  })

  it('uses a toolCallId to pick one retried attempt when an event names no attempt', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([
      { id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running', toolCallId: 'c1' },
      { id: 'r', attemptId: 'a2', kind: 'subagent', label: 'worker', state: 'running', toolCallId: 'c2' }
    ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applyTaskEvent({ type: 'terminal', runId: 'r', toolCallId: 'c2', state: 'complete', at: 2 })
    expect(state.task('r', 'a1')?.state).toBe('running')
    expect(state.task('r', 'a2')?.state).toBe('complete')
  })

  it('migrates a provisional tool row when a task event names its real run and tool call', () => {
    const state = new PiTaskState()
    state.applyToolStart({ toolCallId: 'call-1', tool: 'subagent', input: { description: 'worker' }, runId: 'scout-run' }, 5)
    state.applyTaskEvent({
      type: 'started', runId: 'async-1', attemptId: 'attempt-1', toolCallId: 'call-1', state: 'running', at: 6
    })
    expect(state.task('tool:call-1')).toBeUndefined()
    expect(state.task('async-1', 'attempt-1')).toMatchObject({
      runId: 'async-1', attemptId: 'attempt-1', label: 'worker', toolCallId: 'call-1',
      startedRunId: 'scout-run', state: 'running', evidence: 'confirmed', observedAt: 5
    })
    expect(state.snapshot().tasks).toHaveLength(1)
  })

  it('keeps explicit sibling task events separate after promoting a shared tool call', () => {
    const state = new PiTaskState()
    state.applyToolStart({ toolCallId: 'call-1', tool: 'subagent', input: { description: 'worker' } }, 1)
    state.applyTaskEvent({
      type: 'started', runId: 'run-a', attemptId: 'a1', toolCallId: 'call-1', label: 'A', at: 2
    })
    state.applyTaskEvent({
      type: 'started', runId: 'run-b', attemptId: 'b1', toolCallId: 'call-1', label: 'B', at: 3
    })
    expect(state.task('tool:call-1')).toBeUndefined()
    expect(state.task('run-a', 'a1')).toMatchObject({ state: 'running', label: 'A', toolCallId: 'call-1' })
    expect(state.task('run-b', 'b1')).toMatchObject({ state: 'running', label: 'B', toolCallId: 'call-1' })
    expect(state.snapshot().tasks).toHaveLength(2)
    state.applyTaskEvent({
      type: 'terminal', runId: 'run-a', attemptId: 'a1', toolCallId: 'call-1', state: 'complete', at: 4
    })
    state.applyTaskEvent({
      type: 'started', runId: 'run-a', attemptId: 'a1', toolCallId: 'call-1', state: 'running', at: 5
    })
    expect(state.task('run-a', 'a1')).toMatchObject({ state: 'complete', canStop: false })
    expect(state.task('run-b', 'b1')).toMatchObject({ state: 'running', canStop: false })
  })

  it('does not guess between sibling attempts sharing a run and tool call', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([
      { id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running', toolCallId: 'c1' },
      { id: 'r', attemptId: 'a2', kind: 'subagent', label: 'worker', state: 'running', toolCallId: 'c1' }
    ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applyTaskEvent({ type: 'terminal', runId: 'r', toolCallId: 'c1', state: 'complete', at: 2 })
    expect(state.task('r', 'a1')?.state).toBe('running')
    expect(state.task('r', 'a2')?.state).toBe('running')
  })

  it('keeps terminal evidence across a late tool row and does not reopen it', () => {
    const state = new PiTaskState()
    state.applyToolStart({ toolCallId: 'call-1', tool: 'subagent', input: { description: 'worker' } }, 1)
    state.applyTaskEvent({
      type: 'terminal', runId: 'async-1', attemptId: 'attempt-1', toolCallId: 'call-1', state: 'complete', at: 2
    })
    expect(state.task('tool:call-1')).toBeUndefined()
    expect(state.task('async-1', 'attempt-1')).toMatchObject({ state: 'complete', canStop: false })
    state.applyTaskEvent({
      type: 'started', runId: 'async-1', attemptId: 'attempt-1', toolCallId: 'call-1', state: 'running', at: 3
    })
    expect(state.task('async-1', 'attempt-1')).toMatchObject({ state: 'complete', canStop: false })
    expect(state.snapshot().tasks).toHaveLength(1)
  })

  it('does not create a duplicate tool row when its task event arrived first', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({
      type: 'started', runId: 'async-1', attemptId: 'attempt-1', toolCallId: 'call-1', label: 'scout', at: 1
    })
    state.applyToolStart({ toolCallId: 'call-1', tool: 'subagent', input: { description: 'raw' }, runId: 'scout-run' }, 2)
    expect(state.task('tool:call-1')).toBeUndefined()
    expect(state.snapshot().tasks).toHaveLength(1)
    expect(state.task('async-1', 'attempt-1')).toMatchObject({
      label: 'scout', startedRunId: 'scout-run', toolCallId: 'call-1', state: 'running'
    })
  })

  it('promotes an attemptless task event when a later event names the real attempt', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', toolCallId: 'call-1', label: 'scout', at: 1 })
    expect(state.task('r', 'r')).toMatchObject({ state: 'running', toolCallId: 'call-1', label: 'scout' })
    state.applyTaskEvent({
      type: 'terminal', runId: 'r', attemptId: 'a1', toolCallId: 'call-1', state: 'complete', at: 2
    })
    expect(state.task('r', 'r')).toBeUndefined()
    expect(state.task('r', 'a1')).toMatchObject({ state: 'complete', toolCallId: 'call-1', label: 'scout' })
    expect(state.snapshot().tasks).toHaveLength(1)
  })

  it('migrates a provisional tool row even when the event omits an attempt id', () => {
    const state = new PiTaskState()
    state.applyToolStart({ toolCallId: 'call-1', tool: 'subagent', input: { description: 'worker' } }, 1)
    state.applyTaskEvent({ type: 'terminal', runId: 'r', toolCallId: 'call-1', state: 'complete', at: 2 })
    expect(state.task('tool:call-1')).toBeUndefined()
    expect(state.task('r', 'r')).toMatchObject({
      state: 'complete', label: 'worker', toolCallId: 'call-1', evidence: 'confirmed'
    })
    expect(state.snapshot().tasks).toHaveLength(1)
  })

  it('does not invent or overwrite a synthetic row when a snapshot names only an ambiguous childId', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([
      { id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running', childId: 'c1' },
      { id: 'r', attemptId: 'a2', kind: 'subagent', label: 'worker', state: 'running', childId: 'c1' }
    ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    // Two attempts share childId c1; a node without an attempt id cannot pick one.
    state.applySnapshot(snapshot([
      { id: 'r', kind: 'subagent', label: 'worker', state: 'complete', childId: 'c1' }
    ], 2), 2, { source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' } })
    expect(state.snapshot().tasks).toHaveLength(2)
    expect(state.task('r', 'a1')?.state).toBe('running')
    expect(state.task('r', 'a2')?.state).toBe('running')
    // A provisional launch row matching the tool call must not be promoted to a synthetic row.
    state.applyToolStart({ toolCallId: 'call-2', tool: 'subagent', input: { description: 'worker' } }, 3)
    state.applySnapshot(snapshot([
      { id: 'r', kind: 'subagent', label: 'worker', state: 'running', childId: 'c1', toolCallId: 'call-2' }
    ], 4), 4, { source: 'bridge', complete: true, bridgeRevision: 3, scope: { kind: 'session' } })
    expect(state.task('tool:call-2')).toBeDefined()
    expect(state.task('r', 'r')).toBeUndefined()
  })

  it('does not create or overwrite a synthetic row when an attemptless event names an ambiguous childId', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([
      { id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running', childId: 'c1' },
      { id: 'r', attemptId: 'a2', kind: 'subagent', label: 'worker', state: 'running', childId: 'c1' }
    ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applyTaskEvent({ type: 'terminal', runId: 'r', childId: 'c1', state: 'complete', at: 2 })
    expect(state.snapshot().tasks).toHaveLength(2)
    expect(state.task('r', 'a1')?.state).toBe('running')
    expect(state.task('r', 'a2')?.state).toBe('running')
    // A provisional launch row matching the tool call must not become a synthetic third row.
    state.applyToolStart({ toolCallId: 'call-1', tool: 'subagent', input: { description: 'worker' } }, 3)
    state.applyTaskEvent({ type: 'started', runId: 'r', childId: 'c1', toolCallId: 'call-1', at: 4 })
    expect(state.task('tool:call-1')).toBeDefined()
    expect(state.task('r', 'r')).toBeUndefined()
    // A different childId on the same run must not overwrite the existing synthetic row.
    state.applyTaskEvent({ type: 'started', runId: 'x', childId: 'c-keep', label: 'keep', at: 5 })
    state.applyTaskEvent({ type: 'terminal', runId: 'x', childId: 'c-other', state: 'complete', at: 6 })
    expect(state.task('x', 'c-keep')).toMatchObject({ childId: 'c-keep', label: 'keep', state: 'running' })
    expect(state.task('x', 'c-other')).toMatchObject({ childId: 'c-other', state: 'complete' })
    expect(state.task('x', 'x')).toBeUndefined()
  })

  it('keeps snapshot ordinals stable and shares one sequence with events', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([{
      id: 'u1', kind: 'subagent', label: 'subagent 1', labelRank: 0, state: 'running'
    }], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(state.task('u1')?.label).toBe('subagent 1')
    // A new untitled row in a later snapshot takes the next free ordinal, not a duplicate 1,
    // and the existing row keeps the ordinal it was already given.
    const parsed = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 2,
      runs: [
        { id: 'u2', kind: 'subagent', state: 'running', displayTitle: '' },
        { id: 'u1', kind: 'subagent', state: 'running', displayTitle: '' }
      ]
    })
    state.applySnapshot(parsed!, 2, { source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' } })
    expect(state.task('u1')?.label).toBe('subagent 1')
    expect(state.task('u2')?.label).toBe('subagent 2')
    // An event without a usable title joins the same sequence.
    state.applyTaskEvent({ type: 'started', runId: 'evt', kind: 'subagent', at: 3 })
    expect(state.task('evt')?.label).toBe('subagent 3')
  })

  it('merges an adopted provisional row only once', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', label: 'scout', at: 1 })
    state.applyToolStart({ toolCallId: 'call-1', tool: 'subagent', input: { description: 'worker' } }, 2)
    const before = state.revision
    state.applyTaskEvent({ type: 'started', runId: 'r', toolCallId: 'call-1', at: 3 })
    expect(state.task('tool:call-1')).toBeUndefined()
    expect(state.task('r', 'r')).toMatchObject({ toolCallId: 'call-1', state: 'running' })
    // One merge and one event-state change; a second merge would bump the revision again.
    expect(state.revision).toBe(before + 2)
  })

  it('does not reuse ordinal labels after earlier rows are retitled', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'a', attemptId: 'a', at: 1 })
    state.applyTaskEvent({ type: 'started', runId: 'b', attemptId: 'b', at: 2 })
    expect(state.task('a', 'a')?.label).toBe('subagent 1')
    expect(state.task('b', 'b')?.label).toBe('subagent 2')
    state.applyTaskEvent({ type: 'started', runId: 'a', attemptId: 'a', label: 'Review auth', at: 3 })
    state.applyTaskEvent({ type: 'started', runId: 'c', attemptId: 'c', at: 4 })
    expect(state.task('c', 'c')?.label).toBe('subagent 3')
    state.applyTaskEvent({ type: 'started', runId: 'b', attemptId: 'b', label: 'Review tests', at: 5 })
    state.applyTaskEvent({ type: 'started', runId: 'd', attemptId: 'd', at: 6 })
    expect(state.task('d', 'd')?.label).toBe('subagent 4')
    expect(new Set(state.snapshot().tasks.map((task) => task.label)).size).toBe(4)
  })
})

describe('Pi task model attempts and usage', () => {
  it('keeps per-attempt failures and usage without summing a parent and its child', () => {
    const state = new PiTaskState()
    const parsed = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 1,
      runs: [
        { id: 'parent', attemptId: 'p1', kind: 'workflow', state: 'running', label: 'scout', displayTitle: 'Recon', agentName: 'scout' },
        {
          id: 'worker', attemptId: 'w1', kind: 'subagent', state: 'running', label: 'worker', modelAttempts: [
            { model: 'fixture/model-a', success: false, error: 'overloaded', exitCode: 1, usage: { input: 10, output: 4, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } },
            { model: 'fixture/model-b', success: true, usage: { input: 12, output: 6, cacheRead: 2, cacheWrite: 0, cost: 0.002, turns: 1 } }
          ]
        },
        {
          id: 'parent', attemptId: 'step1', kind: 'step', state: 'running', label: 'Recon',
          displayTitle: 'Recon', agentName: 'scout', parentId: 'parent', childId: 'wf-scout',
          modelAttempts: [{ model: 'fixture/model-a', success: true, usage: { input: 8, output: 3, cacheRead: 0, cacheWrite: 0, cost: 0.001, turns: 1 } }]
        }
      ]
    })
    expect(parsed).toBeDefined()
    state.applySnapshot(parsed!, 1, { source: 'bridge', complete: true, scope: { kind: 'session' } })
    expect(state.task('worker', 'w1')).toMatchObject({
      state: 'running',
      usageCoverage: 'complete',
      modelAttempts: [
        {
          model: 'fixture/model-a', success: false, exitCode: 1, error: 'nonzero_exit', usageCoverage: 'complete',
          usage: { input: 10, output: 4, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }
        },
        {
          model: 'fixture/model-b', success: true, usageCoverage: 'complete',
          usage: { input: 12, output: 6, cacheRead: 2, cacheWrite: 0, cost: 0.002, turns: 1 }
        }
      ]
    })
    expect(state.task('parent', 'p1')?.modelAttempts).toBeUndefined()
    expect(state.task('parent', 'p1')?.usageCoverage).toBeUndefined()
    expect(state.task('parent', 'step1')).toMatchObject({
      usageCoverage: 'complete', modelAttempts: [{ model: 'fixture/model-a' }]
    })
    const work = state.backgroundWork(2, 'working')
    expect(work.tasks.find((task) => task.taskId === 'worker')?.modelAttempts).toHaveLength(2)
    expect(work.tasks.find((task) => task.taskId === 'parent' && task.attemptId === 'p1')?.modelAttempts).toBeUndefined()
    expect(JSON.stringify([work, state.wire('s'), state.snapshot()])).not.toMatch(/totalTokens|totalCost|usageTotal/)
  })

  it('keeps requested models and legacy placeholders out of actual attempt evidence', () => {
    const state = new PiTaskState()
    const parsed = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 1,
      runs: [
        { id: 'requested', attemptId: 'r1', kind: 'subagent', state: 'running', label: 'worker', model: 'requested/model-x', attemptedModels: ['requested/model-x'] },
        {
          id: 'placeholder', attemptId: 'p1', kind: 'subagent', state: 'running', label: 'worker', modelAttempts: [
            { model: 'default', success: true, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 } },
            { model: 'fixture/model-a', success: false, error: 'boom', usage: { input: 5, turns: 1 } }
          ]
        }
      ]
    })
    state.applySnapshot(parsed!, 1, { source: 'bridge', complete: true, scope: { kind: 'session' } })
    expect(state.task('requested', 'r1')?.modelAttempts).toBeUndefined()
    expect(state.task('requested', 'r1')?.usageCoverage).toBeUndefined()
    expect(state.task('placeholder', 'p1')).toMatchObject({
      usageCoverage: 'partial',
      modelAttempts: [
        { success: true, usageCoverage: 'unavailable' },
        { model: 'fixture/model-a', success: false, error: 'reported', usageCoverage: 'partial', usage: { input: 5, turns: 1 } }
      ]
    })
    expect(state.task('placeholder', 'p1')?.modelAttempts?.[0]).not.toHaveProperty('model')
    expect(state.task('placeholder', 'p1')?.modelAttempts?.[0]).not.toHaveProperty('usage')
    expect(JSON.stringify([state.snapshot(), state.wire('s'), state.backgroundWork(2, 'working')])).not.toContain('requested/model-x')
  })

  it('preserves attempt evidence when a newer snapshot omits it and rejects stale attempt rows', () => {
    const state = new PiTaskState()
    const parse = (attempts?: unknown) => parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 5,
      runs: [{ id: 'a', attemptId: 'a1', kind: 'subagent', state: 'running', label: 'worker', ...(attempts ? { modelAttempts: attempts } : {}) }]
    })!
    const attempts = [{ model: 'fixture/model-a', success: true, usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } }]
    state.applySnapshot(parse(attempts), 1, { source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' }, instanceId: 'i1' })
    expect(state.task('a', 'a1')?.modelAttempts).toEqual([expect.objectContaining({ model: 'fixture/model-a', usageCoverage: 'complete' })])
    state.applySnapshot(parse(), 2, { source: 'bridge', complete: true, bridgeRevision: 3, scope: { kind: 'session' }, instanceId: 'i1' })
    expect(state.task('a', 'a1')?.modelAttempts).toHaveLength(1)
    state.applySnapshot(parse([{ model: 'fixture/old', success: false, error: 'old' }]), 3,
      { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' }, instanceId: 'i1' })
    expect(state.task('a', 'a1')?.modelAttempts?.[0]?.model).toBe('fixture/model-a')
  })

  it('accepts per-attempt evidence from a bridge task event', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({
      type: 'terminal', runId: 'r', attemptId: 'a1', state: 'failed', at: 2,
      modelAttempts: [
        { model: 'fixture/model-a', success: false, exitCode: 1, error: 'overloaded', usage: { input: 4, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } },
        { model: 'default', success: true },
        { success: false, exitCode: 1 }
      ]
    })
    expect(state.task('r', 'a1')).toMatchObject({
      state: 'failed',
      usageCoverage: 'partial',
      modelAttempts: [
        { model: 'fixture/model-a', success: false, exitCode: 1, error: 'nonzero_exit', usageCoverage: 'complete' },
        { success: true, usageCoverage: 'unavailable' },
        { success: false, exitCode: 1, usageCoverage: 'unavailable' }
      ]
    })
  })

  it('keeps unknown-model attempts when normalized again after the bridge', () => {
    const placeholder = [{ success: true }]
    expect(normalizeTaskModelAttempts(placeholder)).toEqual([{ success: true, usageCoverage: 'unavailable' }])
    const once = normalizeTaskModelAttempts([
      { model: 'default', success: true, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 } }
    ])
    expect(once).toBeDefined()
    expect(once).toEqual([{ success: true, usageCoverage: 'unavailable' }])
    expect(normalizeTaskModelAttempts(once)).toEqual(once)
    const parsed = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 1,
      runs: [{ id: 'r', attemptId: 'a1', kind: 'subagent', state: 'running', label: 'worker', modelAttempts: placeholder }]
    })
    expect(parsed?.runs[0].modelAttempts).toEqual([{ success: true, usageCoverage: 'unavailable' }])
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', state: 'running', at: 1, modelAttempts: placeholder })
    expect(state.task('r', 'a1')?.modelAttempts).toEqual([{ success: true, usageCoverage: 'unavailable' }])
  })

  it('redacts private paths and credentials from model attempt errors', () => {
    const rawPath = '/Users/alice/private/scry/secret.ts'
    const rawSecret = 'sk-ant-abcdefghijklmnopqrstuvwxyz0123456789'
    const rawValidation = `failed reading ${rawPath} with key=${rawSecret}`
    const rawDiagnostic = 'SECRET raw diagnostics'
    const state = new PiTaskState()
    state.applyTaskEvent({
      type: 'terminal', runId: 'r', attemptId: 'a1', state: 'failed', at: 2,
      modelAttempts: [
        {
          model: 'fixture/model-a', success: false, exitCode: 1, error: rawValidation,
          usage: { input: 4, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }
        },
        { model: 'fixture/model-b', success: false, error: rawDiagnostic }
      ]
    })
    const parsed = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 1,
      runs: [{
        id: 's', attemptId: 's1', kind: 'subagent', state: 'failed', label: 'worker',
        modelAttempts: [{ success: false, exitCode: 1, error: `ENOENT ${rawPath}` }]
      }]
    })!
    state.applySnapshot(parsed, 1, { source: 'bridge', complete: true, scope: { kind: 'session' } })
    const views = JSON.stringify([state.snapshot(), state.wire('sess'), state.backgroundWork(3, 'waiting')])
    expect(views).not.toContain(rawPath)
    expect(views).not.toContain('/Users/')
    expect(views).not.toContain(rawSecret)
    expect(views).not.toContain('sk-ant-')
    expect(views).not.toContain(rawDiagnostic)
    const attempts = state.task('r', 'a1')?.modelAttempts
    expect(attempts).toHaveLength(2)
    expect(attempts?.[0]).toMatchObject({
      model: 'fixture/model-a', success: false, exitCode: 1, usageCoverage: 'complete'
    })
    expect(attempts?.[1]).toMatchObject({ model: 'fixture/model-b', success: false, usageCoverage: 'unavailable' })
    expect(state.task('s', 's1')?.modelAttempts?.[0]).toMatchObject({
      success: false, exitCode: 1, usageCoverage: 'unavailable'
    })
  })
})

describe('Pi task state product identity', () => {
  it('stamps Rotom on projected background work without changing its task identity', () => {
    const state = new PiTaskState({ providerId: 'rotom' })
    state.applySnapshot(snapshot([node('a', 'running')], 1), 1)
    expect(state.backgroundWork(2, 'working')).toMatchObject({ providerId: 'rotom', phase: 'working', tasks: [{ taskId: 'a' }] })
    const pi = new PiTaskState()
    pi.applySnapshot(snapshot([node('a', 'running')], 1), 1)
    expect(pi.backgroundWork(2, 'working').providerId).toBe('pi')
  })
})

describe('Pi task state conflict counterexamples', () => {
  it('merges a synthetic snapshot row into an adopted provisional row instead of deleting its evidence', () => {
    const state = new PiTaskState()
    const synthetic = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 1,
      runs: [{
        id: 'r', kind: 'subagent', state: 'running', displayTitle: 'Recon', agentName: 'scout',
        modelAttempts: [{ model: 'fixture/model-a', success: true, usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } }]
      }]
    })!
    state.applySnapshot(synthetic, 1, {
      source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' }, runId: 'origin-run'
    })
    expect(state.task('r', 'r')).toMatchObject({ label: 'Recon', usageCoverage: 'complete', startedRunId: 'origin-run' })
    state.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'launch' } }, 2)
    const real = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 2,
      runs: [{ id: 'r', attemptId: 'a1', kind: 'subagent', state: 'running', toolCallId: 'c1', displayTitle: '', agentName: '' }]
    })!
    state.applySnapshot(real, 3, { source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' } })
    expect(state.task('r', 'r')).toBeUndefined()
    expect(state.task('tool:c1')).toBeUndefined()
    expect(state.task('r', 'a1')).toMatchObject({
      label: 'Recon', toolCallId: 'c1', startedRunId: 'origin-run', usageCoverage: 'complete', state: 'running'
    })
    expect(state.task('r', 'a1')?.modelAttempts).toHaveLength(1)
    expect(state.snapshot().tasks).toHaveLength(1)
  })

  it('does not let a stale snapshot terminal row overwrite newer terminal evidence', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'a', attemptId: 'a1', state: 'running', label: 'worker', at: 150 })
    state.applyTaskEvent({ type: 'terminal', runId: 'a', attemptId: 'a1', state: 'complete', at: 200 })
    const stale = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 100,
      runs: [{ id: 'a', attemptId: 'a1', kind: 'subagent', state: 'failed', label: 'worker' }]
    })!
    state.applySnapshot(stale, 100, {
      source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' }, omissionCutoffAt: 100
    })
    expect(state.task('a', 'a1')).toMatchObject({ state: 'complete', lastEvidenceAt: 200, canStop: false })
    const fresh = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 300,
      runs: [{ id: 'a', attemptId: 'a1', kind: 'subagent', state: 'stopped', label: 'worker' }]
    })!
    state.applySnapshot(fresh, 300, {
      source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' }, omissionCutoffAt: 300
    })
    expect(state.task('a', 'a1')).toMatchObject({ state: 'stopped', lastEvidenceAt: 300 })
  })

  it('does not adopt a same-run task whose childId differs from the snapshot node', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([
      { id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running', childId: 'c1' }
    ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applySnapshot(snapshot([
      { id: 'r', kind: 'subagent', label: 'other', state: 'complete', childId: 'c2' }
    ], 2), 2, { source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' } })
    expect(state.task('r', 'a1')).toMatchObject({ childId: 'c1', label: 'worker', state: 'running' })
    expect(state.task('r', 'c2')?.childId).toBe('c2')
    expect(state.task('r', 'r')).toBeUndefined()
    expect(state.snapshot().tasks).toHaveLength(2)
    // An attempt-bearing node must not relabel an existing attempt's child identity either.
    state.applySnapshot(snapshot([
      { id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running', childId: 'c2' }
    ], 3), 3, { source: 'bridge', complete: true, bridgeRevision: 3, scope: { kind: 'session' } })
    expect(state.task('r', 'a1')?.childId).toBe('c1')
  })

  it('marks conflicting-tool rows reported when a complete snapshot matches another attempt', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', toolCallId: 'c1', kind: 'subagent', at: 1 })
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a2', kind: 'subagent', at: 2 })
    state.applyCapabilities([
      { runId: 'r', attemptId: 'a1', canInspect: true, canStop: true },
      { runId: 'r', attemptId: 'a2', canInspect: true, canStop: true }
    ])
    state.applySnapshot(snapshot([
      { id: 'r', kind: 'subagent', label: 'live', state: 'running', toolCallId: 'c2' }
    ], 3), 3, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(state.task('r', 'a1')).toMatchObject({
      state: 'running', toolCallId: 'c1', evidence: 'confirmed', canInspect: true, canStop: true
    })
    expect(state.task('r', 'a2')).toMatchObject({
      state: 'running', toolCallId: 'c2', evidence: 'confirmed', canInspect: true, canStop: true
    })
    // Learning the second link must not make the same report count as an omission of the first.
    state.applySnapshot(snapshot([
      { id: 'r', kind: 'subagent', label: 'live', state: 'running', toolCallId: 'c2' }
    ], 4), 4, { source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' } })
    expect(state.task('r', 'a1')).toMatchObject({
      toolCallId: 'c1', evidence: 'confirmed', canInspect: true, canStop: true, lastEvidenceAt: 1
    })
    expect(state.task('r', 'a2')).toMatchObject({ toolCallId: 'c2', lastEvidenceAt: 4 })
    state.applySnapshot(snapshot([
      { id: 'r', attemptId: 'a2', kind: 'subagent', label: 'live', state: 'running', toolCallId: 'c2' }
    ], 5), 5, { source: 'bridge', complete: true, bridgeRevision: 3, scope: { kind: 'session' } })
    expect(state.task('r', 'a1')).toMatchObject({ evidence: 'unconfirmed', canInspect: false, canStop: false })

    const ambiguous = new PiTaskState()
    ambiguous.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', toolCallId: 'c1', kind: 'subagent', at: 1 })
    ambiguous.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a2', kind: 'subagent', at: 2 })
    ambiguous.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a3', kind: 'subagent', at: 3 })
    ambiguous.applyCapabilities([
      { runId: 'r', attemptId: 'a1', canInspect: true, canStop: true },
      { runId: 'r', attemptId: 'a2', canInspect: true, canStop: true },
      { runId: 'r', attemptId: 'a3', canInspect: true, canStop: true }
    ])
    ambiguous.applySnapshot(snapshot([
      { id: 'r', kind: 'subagent', label: 'live', state: 'running', toolCallId: 'c2' }
    ], 4), 4, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(ambiguous.task('r', 'a1')).toMatchObject({ evidence: 'confirmed', canInspect: true, canStop: true })
    expect(ambiguous.task('r', 'a2')).toMatchObject({ evidence: 'confirmed', canInspect: true, canStop: true })
    expect(ambiguous.task('r', 'a3')).toMatchObject({ evidence: 'confirmed', canInspect: true, canStop: true })
  })

  it('applies an attemptless snapshot to the compatible kind without treating a kind conflict as absent', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', kind: 'workflow', at: 1 })
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a2', kind: 'subagent', at: 2 })
    state.applySnapshot(snapshot([
      { id: 'r', kind: 'subagent', label: 'worker', state: 'complete' }
    ], 3), 3, { source: 'bridge', complete: true, bridgeRevision: 1 })
    expect(state.task('r', 'a1')).toMatchObject({
      kind: 'workflow', state: 'running', evidence: 'confirmed', lastEvidenceAt: 1
    })
    expect(state.task('r', 'a2')).toMatchObject({
      kind: 'subagent', state: 'complete', evidence: 'confirmed', lastEvidenceAt: 3
    })
  })

  it('keeps a provisional launch row when no receipt row can be associated', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([
      { id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running' },
      { id: 'r', attemptId: 'a2', kind: 'subagent', label: 'worker', state: 'running' }
    ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'scout' } }, 2)
    const before = state.snapshot()
    const result = state.applyToolResult({ toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'r', status: 'running' } }, 3)
    expect(result).toBeUndefined()
    expect(state.task('tool:c1')).toMatchObject({
      label: 'scout', state: 'running', evidence: 'partial', lastEvidenceAt: 2
    })
    expect(state.task('r', 'r')).toBeUndefined()
    expect(state.revision).toBe(before.revision)
    expect(state.snapshot().tasks).toHaveLength(3)
  })

  it('does not treat an established task named like a launch as a provisional row', () => {
    const state = new PiTaskState()
    state.applyToolStart({ tool: 'subagent', toolCallId: 'c1', input: { agent: 'assigned' } }, 1)
    state.applyToolResult({
      tool: 'subagent', toolCallId: 'c1',
      details: { asyncId: 'tool:c1', mode: 'workflow', parentWorkflowRunId: 'first', status: 'running' }
    }, 2)
    expect(state.task('tool:c1')).toMatchObject({ kind: 'workflow', parentId: 'first', evidence: 'confirmed' })
    state.applySnapshot(snapshot([{
      id: 'second', kind: 'subagent', state: 'complete', label: 'other', toolCallId: 'c1', parentId: 'other'
    }], 3), 3)
    expect(state.task('tool:c1')).toMatchObject({ kind: 'workflow', state: 'running', parentId: 'first' })
    expect(state.task('second')).toMatchObject({ kind: 'subagent', state: 'complete', parentId: 'other' })
  })

  it('gives unlabeled multi-result receipt rows a stable ordinal title rank instead of the launch title rank', () => {
    const state = new PiTaskState()
    state.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { agent: 'scout' } }, 5)
    state.applyToolResult({
      toolCallId: 'c1', tool: 'subagent',
      details: { results: [{ asyncId: 'r1', status: 'running' }, { asyncId: 'r2', status: 'running' }] }
    }, 6)
    expect(state.task('tool:c1')).toBeUndefined()
    expect(state.task('r1', 'r1')?.label).toBe('subagent 1')
    expect(state.task('r2', 'r2')?.label).toBe('subagent 2')
    // A later usable rank-1 label must still be able to replace the ordinal fallback.
    state.applyTaskEvent({ type: 'started', runId: 'r1', attemptId: 'r1', label: 'Review auth', at: 7 })
    expect(state.task('r1', 'r1')?.label).toBe('Review auth')
  })

  it('does not let a rejected or older task event replace confirmed model attempts', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({
      type: 'terminal', runId: 'r', attemptId: 'a1', state: 'complete', label: 'scout', at: 20,
      modelAttempts: [{ model: 'fixture/final', success: true, usage: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } }]
    })
    const revision = state.revision
    state.applyTaskEvent({
      type: 'started', runId: 'r', attemptId: 'a1', state: 'running', label: 'late', at: 30,
      modelAttempts: [{ model: 'fixture/stale', success: false, error: 'old' }]
    })
    expect(state.task('r', 'a1')).toMatchObject({
      state: 'complete', label: 'scout', usageCoverage: 'complete', lastEvidenceAt: 20
    })
    expect(state.task('r', 'a1')?.modelAttempts).toMatchObject([{ model: 'fixture/final' }])
    expect(state.revision).toBe(revision)
    // An event stamped before the confirmed attempt evidence cannot replace its attempts either.
    state.applyTaskEvent({
      type: 'terminal', runId: 'r', attemptId: 'a1', state: 'failed', at: 10,
      modelAttempts: [{ model: 'fixture/older', success: false, error: 'older' }]
    })
    expect(state.task('r', 'a1')?.modelAttempts).toMatchObject([{ model: 'fixture/final' }])
    expect(state.task('r', 'a1')?.state).toBe('complete')
  })

  it('does not rekey or consume a provisional launch when a stale bridge reply names an attempt', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', state: 'queued', label: 'worker', at: 100 })
    state.applyTaskEvent({ type: 'terminal', runId: 'r', state: 'complete', at: 130 })
    state.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' }, runId: 'origin' }, 140)
    const stale = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 100,
      runs: [{ id: 'r', attemptId: 'a1', kind: 'subagent', state: 'running', toolCallId: 'c1', displayTitle: 'stale' }]
    })!
    state.applySnapshot(stale, 100, {
      source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' }, omissionCutoffAt: 100
    })
    expect(state.task('tool:c1')).toMatchObject({
      state: 'running', evidence: 'partial', lastEvidenceAt: 140
    })
    expect(state.task('r', 'r')).toMatchObject({
      state: 'complete', label: 'worker', toolCallId: 'c1', startedRunId: 'origin', lastEvidenceAt: 130
    })
    expect(state.task('r', 'a1')).toBeUndefined()
    expect(state.snapshot().tasks).toHaveLength(2)
    const fresh = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 150,
      runs: [{ id: 'r', attemptId: 'a1', kind: 'subagent', state: 'complete', toolCallId: 'c1', displayTitle: 'fresh' }]
    })!
    state.applySnapshot(fresh, 150, {
      source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' }, omissionCutoffAt: 150
    })
    expect(state.task('tool:c1')).toBeUndefined()
    expect(state.task('r', 'r')).toBeUndefined()
    expect(state.task('r', 'a1')).toMatchObject({
      state: 'complete', label: 'fresh', toolCallId: 'c1', startedRunId: 'origin'
    })
    expect(state.snapshot().tasks).toHaveLength(1)
  })

  it('does not roll back lastEvidenceAt when an older attemptless event merges a provisional launch', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', state: 'queued', label: 'worker', at: 100 })
    state.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' } }, 105)
    state.applySnapshot(snapshot([{ id: 'r', kind: 'subagent', label: 'worker', state: 'paused', toolCallId: 'c1' }], 110), 110,
      { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applyTaskEvent({ type: 'started', runId: 'r', toolCallId: 'c1', state: 'running', at: 90 })
    expect(state.task('tool:c1')).toBeUndefined()
    expect(state.task('r', 'r')).toMatchObject({ state: 'paused', toolCallId: 'c1', lastEvidenceAt: 110 })
  })

  it('merges a provisional launch into an existing same-run task when a snapshot carries its toolCallId', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', state: 'running', label: 'worker', at: 1 })
    state.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' }, runId: 'origin' }, 2)
    expect(state.task('tool:c1')).toBeDefined()
    state.applySnapshot(snapshot([{ id: 'r', kind: 'subagent', label: 'worker', state: 'running', toolCallId: 'c1' }], 3), 3,
      { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(state.task('tool:c1')).toBeUndefined()
    expect(state.snapshot().tasks).toHaveLength(1)
    expect(state.task('r')).toMatchObject({ toolCallId: 'c1', startedRunId: 'origin', state: 'running', evidence: 'confirmed' })
  })

  it('attaches an attemptless tool event to the sole existing attempt instead of creating a synthetic duplicate', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([{ id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running' }], 1), 1,
      { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' }, runId: 'origin' }, 2)
    state.applyTaskEvent({ type: 'terminal', runId: 'r', toolCallId: 'c1', state: 'complete', at: 3 })
    expect(state.task('r', 'r')).toBeUndefined()
    expect(state.task('tool:c1')).toBeUndefined()
    expect(state.snapshot().tasks).toHaveLength(1)
    expect(state.task('r', 'a1')).toMatchObject({
      state: 'complete', toolCallId: 'c1', startedRunId: 'origin', evidence: 'confirmed', canStop: false
    })
  })

  it('treats an event attemptId equal to runId as a placeholder instead of a duplicate identity', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([
      { id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running' },
      { id: 'c', attemptId: 'c1', kind: 'subagent', label: 'child', state: 'running', childId: 'kid' }
    ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    // The Bridge repeats runId as attemptId when an event carries no real attempt id.
    state.applyTaskEvent({ type: 'terminal', runId: 'r', attemptId: 'r', state: 'complete', at: 2 })
    state.applyTaskEvent({ type: 'terminal', runId: 'c', attemptId: 'c', childId: 'kid', state: 'complete', at: 3 })
    expect(state.task('r', 'r')).toBeUndefined()
    expect(state.task('c', 'c')).toBeUndefined()
    expect(state.task('r', 'a1')).toMatchObject({ state: 'complete' })
    expect(state.task('c', 'c1')).toMatchObject({ state: 'complete', childId: 'kid' })
    expect(state.snapshot().tasks).toHaveLength(2)

    const fresh = new PiTaskState()
    fresh.applyTaskEvent({ type: 'started', runId: 'c', attemptId: 'c', childId: 'kid', label: 'child', at: 1 })
    expect(fresh.task('c', 'c')).toBeUndefined()
    expect(fresh.task('c', 'kid')).toMatchObject({
      runId: 'c', attemptId: 'kid', childId: 'kid', state: 'running'
    })
  })

  it('does not duplicate an ambiguous attempt when an event merely repeats runId as its attemptId', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([
      { id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running' },
      { id: 'r', attemptId: 'a2', kind: 'subagent', label: 'worker', state: 'running' }
    ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    const before = state.snapshot()
    state.applyTaskEvent({ type: 'terminal', runId: 'r', attemptId: 'r', state: 'complete', at: 2 })
    expect(state.task('r', 'r')).toBeUndefined()
    expect(state.snapshot()).toEqual(before)
  })

  it('keeps the launch origin run when a tool receipt attaches to an existing task', () => {
    const state = new PiTaskState()
    state.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' }, runId: 'session-run' }, 1)
    state.applySnapshot(snapshot([{ id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running' }], 2), 2,
      { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(state.task('r', 'a1')?.startedRunId).toBeUndefined()
    state.applyToolResult({
      toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'r', attemptId: 'a1', status: 'running' }
    }, 3)
    expect(state.task('tool:c1')).toBeUndefined()
    expect(state.task('r', 'a1')).toMatchObject({
      runId: 'r', attemptId: 'a1', startedRunId: 'session-run', toolCallId: 'c1', state: 'running'
    })
  })

  it('keeps launch links when a late tool receipt cannot reopen a terminal attempt', () => {
    const state = new PiTaskState()
    state.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' }, runId: 'session-run' }, 1)
    state.applyTaskEvent({ type: 'terminal', runId: 'r', attemptId: 'a1', state: 'complete', label: 'scout', at: 2 })
    const revision = state.revision
    const result = state.applyToolResult({
      toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'r', attemptId: 'a1', status: 'running', agent: 'late' }
    }, 3)
    expect(state.task('tool:c1')).toBeUndefined()
    expect(result).toBeDefined()
    expect(state.revision).toBeGreaterThan(revision)
    expect(state.task('r', 'a1')).toMatchObject({
      state: 'complete', label: 'scout', toolCallId: 'c1', startedRunId: 'session-run', evidence: 'confirmed'
    })
  })

  it('does not let a refused partial tool receipt rewrite a confirmed title', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([{ id: 'r', attemptId: 'a1', kind: 'subagent', label: 'scout', state: 'running' }], 1), 1,
      { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    const revision = state.revision
    const result = state.applyToolResult({
      toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'r', agent: 'newName' }
    }, 2)
    expect(state.task('r', 'a1')).toMatchObject({
      label: 'scout', state: 'running', evidence: 'confirmed', toolCallId: 'c1'
    })
    expect(state.revision).toBeGreaterThan(revision)
    expect(result).toBeDefined()
  })

  it('does not let a stale bridge reply unconfirm a linked provisional launch', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', state: 'running', label: 'worker', at: 100 })
    state.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' }, runId: 'origin' }, 140)
    const stale = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 100,
      runs: [{ id: 'r', attemptId: 'a1', kind: 'subagent', state: 'running', toolCallId: 'c1', displayTitle: 'worker' }]
    })!
    state.applySnapshot(stale, 100, {
      source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' }, omissionCutoffAt: 100
    })
    expect(state.task('tool:c1')).toMatchObject({ state: 'running', evidence: 'partial', lastEvidenceAt: 140 })
    expect(state.task('r', 'r')).toMatchObject({
      lastEvidenceAt: 100, toolCallId: 'c1', startedRunId: 'origin'
    })
    expect(state.task('r', 'a1')).toBeUndefined()
    state.applyCapabilities([{ runId: 'r', attemptId: 'r', canInspect: true, canStop: true }])
    state.applySnapshot(snapshot([], 135), 135, {
      source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' }, omissionCutoffAt: 135
    })
    expect(state.task('r', 'r')).toMatchObject({ evidence: 'confirmed', canStop: true })
    expect(state.pending).toBe(true)
  })

  it('does not let a flat named child node overwrite its parent workflow row', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([
      { id: 'parent', kind: 'workflow', label: 'workflow', state: 'running' }
    ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applySnapshot(snapshot([
      { id: 'parent', kind: 'step', label: 'scout', state: 'complete', childId: 'wf-scout' }
    ], 2), 2, { source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' } })
    expect(state.task('parent', 'parent')).toMatchObject({
      kind: 'workflow', state: 'running', label: 'workflow'
    })
    expect(state.task('parent', 'parent')?.childId).toBeUndefined()
    expect(state.task('parent', 'wf-scout')).toMatchObject({
      kind: 'step', state: 'complete', label: 'scout', childId: 'wf-scout'
    })
    expect(state.snapshot().tasks).toHaveLength(2)
  })

  it('does not adopt a sibling task from another run that shares a childId', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([
      { id: 'run-a', kind: 'step', label: 'a-step', state: 'running', childId: 'shared-child' }
    ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applySnapshot(snapshot([
      { id: 'run-b', kind: 'step', label: 'b-step', state: 'complete', childId: 'shared-child' }
    ], 2), 2, { source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' } })
    expect(state.task('run-a', 'shared-child')).toMatchObject({
      runId: 'run-a', kind: 'step', state: 'running', label: 'a-step', childId: 'shared-child'
    })
    expect(state.task('run-b', 'shared-child')).toMatchObject({
      runId: 'run-b', kind: 'step', state: 'complete', label: 'b-step', childId: 'shared-child'
    })
    expect(state.snapshot().tasks).toHaveLength(2)
  })

  it('does not promote a parent workflow row into a child step attempt', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([
      { id: 'parent', kind: 'workflow', label: 'workflow', state: 'running' }
    ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applyTaskEvent({
      type: 'started', runId: 'parent', attemptId: 'step1', kind: 'step', childId: 'wf-scout', label: 'scout', at: 2
    })
    expect(state.task('parent', 'parent')).toMatchObject({
      kind: 'workflow', state: 'running', label: 'workflow'
    })
    expect(state.task('parent', 'step1')).toMatchObject({
      kind: 'step', state: 'running', label: 'scout', childId: 'wf-scout'
    })
    expect(state.snapshot().tasks).toHaveLength(2)
  })

  it('does not let a late non-terminal snapshot overwrite terminal model attempts', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({
      type: 'terminal', runId: 'a', attemptId: 'a1', state: 'complete', label: 'worker', at: 200,
      modelAttempts: [{ model: 'fixture/final', success: true, usage: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } }]
    })
    const revision = state.revision
    const late = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 210,
      runs: [{
        id: 'a', attemptId: 'a1', kind: 'subagent', label: 'late', state: 'running',
        modelAttempts: [{ model: 'fixture/stale', success: false, error: 'old' }]
      }]
    })!
    state.applySnapshot(late, 210, {
      source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' }, omissionCutoffAt: 210
    })
    expect(state.task('a', 'a1')).toMatchObject({
      state: 'complete', label: 'worker', lastEvidenceAt: 200, usageCoverage: 'complete'
    })
    expect(state.task('a', 'a1')?.modelAttempts).toMatchObject([{ model: 'fixture/final' }])
    expect(state.revision).toBe(revision)
  })

  it('does not migrate a synthetic row that belongs to another tool call', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([{
      id: 'r', kind: 'subagent', label: 'other', state: 'running', toolCallId: 'c2'
    }], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' }, runId: 'origin' }, 2)
    state.applyToolResult({
      toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'r', attemptId: 'a1', status: 'running' }
    }, 3)
    expect(state.task('r', 'r')).toMatchObject({
      attemptId: 'r', toolCallId: 'c2', label: 'other', state: 'running'
    })
    expect(state.task('r', 'a1')).toMatchObject({
      toolCallId: 'c1', startedRunId: 'origin', state: 'running', label: 'worker'
    })
    expect(state.task('tool:c1')).toBeUndefined()
    expect(state.snapshot().tasks).toHaveLength(2)
  })

  it('consumes a provisional launch when a stale task event arrives', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', state: 'running', label: 'worker', at: 100 })
    state.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' }, runId: 'origin' }, 105)
    state.applyTaskEvent({ type: 'terminal', runId: 'r', toolCallId: 'c1', state: 'complete', at: 90 })
    expect(state.task('tool:c1')).toBeUndefined()
    expect(state.snapshot().tasks).toHaveLength(1)
    expect(state.task('r', 'r')).toMatchObject({
      state: 'running', toolCallId: 'c1', startedRunId: 'origin', lastEvidenceAt: 105
    })
    expect(state.pending).toBe(true)

    const exact = new PiTaskState()
    exact.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', state: 'running', label: 'worker', at: 100 })
    exact.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' }, runId: 'origin' }, 105)
    exact.applyTaskEvent({ type: 'terminal', runId: 'r', attemptId: 'a1', toolCallId: 'c1', state: 'complete', at: 90 })
    expect(exact.task('tool:c1')).toBeUndefined()
    expect(exact.snapshot().tasks).toHaveLength(1)
    expect(exact.task('r', 'a1')).toMatchObject({
      state: 'running', toolCallId: 'c1', startedRunId: 'origin', lastEvidenceAt: 105
    })
  })

  it('does not bump revision for repeated identical events, snapshots or receipts', () => {
    const state = new PiTaskState()
    const event = {
      type: 'started' as const, runId: 'r', attemptId: 'a1', state: 'running' as const, label: 'worker', at: 1
    }
    state.applyTaskEvent(event)
    const beforeEvent = state.snapshot()
    state.applyTaskEvent({ ...event })
    expect(state.snapshot()).toEqual(beforeEvent)
    const terminal = {
      type: 'terminal' as const, runId: 'r', attemptId: 'a1', state: 'complete' as const, label: 'worker', at: 2,
      modelAttempts: [{ model: 'fixture/model-a', success: true, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } }]
    }
    state.applyTaskEvent(terminal)
    const beforeTerminal = state.snapshot()
    state.applyTaskEvent({ ...terminal })
    expect(state.snapshot()).toEqual(beforeTerminal)

    const widget = new PiTaskState()
    const repeated = snapshot([{ id: 'b', kind: 'subagent', label: 'snap', state: 'running' }], 5)
    widget.applySnapshot(repeated, 5)
    const beforeSnapshot = widget.snapshot()
    widget.applySnapshot(repeated, 5)
    expect(widget.snapshot()).toEqual(beforeSnapshot)

    const receipts = new PiTaskState()
    receipts.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' } }, 1)
    const receipt = { toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'job', status: 'running' } }
    receipts.applyToolResult(receipt, 2)
    const beforeReceipt = receipts.snapshot()
    expect(receipts.applyToolResult(receipt, 2)).toBeUndefined()
    expect(receipts.snapshot()).toEqual(beforeReceipt)
  })

  it('bumps revision when stale, rejected or unknown-state events change visible fields', () => {
    const stale = new PiTaskState()
    stale.applyTaskEvent({ type: 'terminal', runId: 'r', attemptId: 'a1', state: 'complete', label: 'worker', at: 100 })
    const beforeStale = stale.revision
    stale.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', toolCallId: 'c1', state: 'running', at: 90 })
    expect(stale.task('r', 'a1')?.toolCallId).toBe('c1')
    expect(stale.revision).toBeGreaterThan(beforeStale)
    const afterLink = stale.revision
    stale.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', toolCallId: 'c2', state: 'running', at: 90 })
    expect(stale.task('r', 'a1')?.toolCallId).toBe('c1')
    expect(stale.revision).toBe(afterLink)

    const rejected = new PiTaskState()
    rejected.applyTaskEvent({ type: 'terminal', runId: 'r', attemptId: 'a1', state: 'complete', label: 'worker', at: 100 })
    const beforeRejected = rejected.revision
    rejected.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', toolCallId: 'c2', state: 'running', at: 200 })
    expect(rejected.task('r', 'a1')).toMatchObject({ state: 'complete', toolCallId: 'c2' })
    expect(rejected.revision).toBeGreaterThan(beforeRejected)

    const unknownState = new PiTaskState()
    unknownState.applyTaskEvent({ type: 'started', runId: 'x', attemptId: 'x1', state: 'running', label: 'old', at: 1 })
    const beforeUnknown = unknownState.revision
    unknownState.applyTaskEvent({
      type: 'started', runId: 'x', attemptId: 'x1', state: 'unknown', label: 'New Title', at: 2
    })
    expect(unknownState.task('x', 'x1')).toMatchObject({ state: 'running', label: 'New Title' })
    expect(unknownState.revision).toBeGreaterThan(beforeUnknown)
  })

  it('ignores a late terminal event stamped before newer in-flight evidence', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', state: 'running', label: 'worker', at: 200 })
    state.applyTaskEvent({ type: 'terminal', runId: 'r', attemptId: 'a1', state: 'complete', at: 150 })
    expect(state.task('r', 'a1')).toMatchObject({
      state: 'running', evidence: 'confirmed', lastEvidenceAt: 200
    })
  })

  it('does not let an older tool receipt downgrade newer task evidence', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([{
      id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running'
    }], 200), 200, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applyToolResult({
      toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'r', attemptId: 'a1', status: 'queued' }
    }, 100)
    expect(state.task('r', 'a1')).toMatchObject({
      state: 'running', evidence: 'confirmed', lastEvidenceAt: 200, toolCallId: 'c1'
    })
  })
})

describe('Pi task state attemptless snapshot identity', () => {
  const asyncSnapshot = (runs: Array<Record<string, unknown>>, generatedAt: number): AsyncSnapshot =>
    parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt, runs
    })!

  it('keeps an attemptless workflow step separate from its parent row sharing the run id', () => {
    const state = new PiTaskState()
    state.applySnapshot(asyncSnapshot([{
      id: 'parent', kind: 'workflow', state: 'running', label: 'workflow',
      children: [{ id: 'parent', kind: 'step', state: 'running', label: 'scout', childId: 'wf-scout' }]
    }], 1), 1, { source: 'widget', scope: { kind: 'session' } })
    expect(state.task('parent', 'parent')).toMatchObject({
      runId: 'parent', attemptId: 'parent', kind: 'workflow', state: 'running', label: 'workflow'
    })
    expect(state.task('parent', 'parent')?.parentId).toBeUndefined()
    expect(state.task('parent', 'parent')?.childId).toBeUndefined()
    expect(state.task('parent', 'wf-scout')).toMatchObject({
      runId: 'parent', attemptId: 'wf-scout', kind: 'step', state: 'running', label: 'scout',
      parentId: 'parent', childId: 'wf-scout'
    })
    expect(state.snapshot().tasks).toHaveLength(2)
  })

  it('keeps attemptless sibling steps under their own child identities', () => {
    const state = new PiTaskState()
    state.applySnapshot(asyncSnapshot([{
      id: 'parent', kind: 'workflow', state: 'running', label: 'workflow',
      children: [
        { id: 'parent', kind: 'step', state: 'running', label: 'scout-a', childId: 'wf-a' },
        { id: 'parent', kind: 'step', state: 'running', label: 'scout-b', childId: 'wf-b' }
      ]
    }], 1), 1, { source: 'widget', scope: { kind: 'session' } })
    expect(state.task('parent', 'parent')).toMatchObject({ kind: 'workflow', state: 'running', label: 'workflow' })
    expect(state.task('parent', 'wf-a')).toMatchObject({
      kind: 'step', state: 'running', label: 'scout-a', parentId: 'parent', childId: 'wf-a'
    })
    expect(state.task('parent', 'wf-b')).toMatchObject({
      kind: 'step', state: 'running', label: 'scout-b', parentId: 'parent', childId: 'wf-b'
    })
    // Reordering the siblings updates each row by its own child identity.
    state.applySnapshot(asyncSnapshot([{
      id: 'parent', kind: 'workflow', state: 'running', label: 'workflow',
      children: [
        { id: 'parent', kind: 'step', state: 'complete', label: 'scout-b', childId: 'wf-b' },
        { id: 'parent', kind: 'step', state: 'running', label: 'scout-a', childId: 'wf-a' }
      ]
    }], 2), 2, { source: 'widget', scope: { kind: 'session' } })
    expect(state.task('parent', 'parent')).toMatchObject({ kind: 'workflow', state: 'running', label: 'workflow' })
    expect(state.task('parent', 'wf-a')).toMatchObject({ state: 'running', label: 'scout-a' })
    expect(state.task('parent', 'wf-b')).toMatchObject({ state: 'complete', label: 'scout-b' })
  })

  it('does not let a top-level snapshot node adopt an existing child row', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([{
      id: 'wf', kind: 'workflow', label: 'workflow', state: 'running',
      children: [{ id: 'step-run', kind: 'step', label: 'step', state: 'running', attemptId: 's1', childId: 'c1' }]
    }], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(state.task('step-run', 's1')).toMatchObject({
      kind: 'step', state: 'running', label: 'step', childId: 'c1', parentId: 'wf'
    })
    state.applySnapshot(asyncSnapshot([
      { id: 'step-run', kind: 'subagent', state: 'complete', label: 'top-level' }
    ], 2), 2, { source: 'widget', scope: { kind: 'session' } })
    expect(state.task('step-run', 's1')).toMatchObject({
      kind: 'step', state: 'running', label: 'step', childId: 'c1', parentId: 'wf'
    })
    expect(state.task('step-run', 'step-run')).toMatchObject({
      kind: 'subagent', state: 'complete', label: 'top-level'
    })
  })

  it('does not overwrite an existing parent row when creating attemptless child steps', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([
      { id: 'parent', attemptId: 'p1', kind: 'workflow', label: 'workflow', state: 'running' }
    ], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applySnapshot(asyncSnapshot([{
      id: 'parent', kind: 'workflow', state: 'running', label: 'workflow',
      children: [
        { id: 'parent', kind: 'step', state: 'running', label: 'scout-a', childId: 'wf-a' },
        { id: 'parent', kind: 'step', state: 'running', label: 'scout-b', childId: 'wf-b' }
      ]
    }], 2), 2, { source: 'widget', scope: { kind: 'session' } })
    expect(state.task('parent', 'p1')).toMatchObject({
      runId: 'parent', attemptId: 'p1', kind: 'workflow', state: 'running', label: 'workflow'
    })
    expect(state.task('parent', 'p1')?.parentId).toBeUndefined()
    expect(state.task('parent', 'p1')?.childId).toBeUndefined()
    expect(state.task('parent', 'wf-a')).toMatchObject({
      kind: 'step', state: 'running', label: 'scout-a', parentId: 'parent', childId: 'wf-a'
    })
    expect(state.task('parent', 'wf-b')).toMatchObject({
      kind: 'step', state: 'running', label: 'scout-b', parentId: 'parent', childId: 'wf-b'
    })
  })

  it('migrates a provisional launch row to the child step without overwriting the parent row', () => {
    const state = new PiTaskState()
    state.applyToolStart({ toolCallId: 'call-1', tool: 'subagent', input: { description: 'worker' } }, 1)
    state.applySnapshot(asyncSnapshot([{
      id: 'parent', kind: 'workflow', state: 'running', label: 'workflow',
      children: [{
        id: 'parent', kind: 'step', state: 'running', label: 'scout', childId: 'wf-scout', toolCallId: 'call-1'
      }]
    }], 2), 2, { source: 'widget', scope: { kind: 'session' } })
    expect(state.task('tool:call-1')).toBeUndefined()
    expect(state.task('parent', 'parent')).toMatchObject({
      kind: 'workflow', state: 'running', label: 'workflow'
    })
    expect(state.task('parent', 'parent')?.childId).toBeUndefined()
    expect(state.task('parent', 'wf-scout')).toMatchObject({
      kind: 'step', state: 'running', label: 'scout', parentId: 'parent', childId: 'wf-scout',
      toolCallId: 'call-1', evidence: 'confirmed'
    })
  })

  it('upgrades an attemptless child step to its exact attempt without moving the parent row', () => {
    const state = new PiTaskState()
    state.applySnapshot(asyncSnapshot([{
      id: 'parent', kind: 'workflow', state: 'running', label: 'workflow',
      children: [{ id: 'parent', kind: 'step', state: 'running', label: 'scout', childId: 'wf-scout' }]
    }], 1), 1, { source: 'widget', scope: { kind: 'session' } })
    state.applySnapshot(asyncSnapshot([{
      id: 'parent', attemptId: 'step1', kind: 'step', state: 'complete', label: 'scout',
      parentId: 'parent', childId: 'wf-scout'
    }], 2), 2, { source: 'widget', scope: { kind: 'session' } })
    expect(state.task('parent', 'parent')).toMatchObject({
      kind: 'workflow', state: 'running', label: 'workflow'
    })
    expect(state.task('parent', 'parent')?.childId).toBeUndefined()
    expect(state.task('parent', 'wf-scout')).toBeUndefined()
    expect(state.task('parent', 'step1')).toMatchObject({
      kind: 'step', state: 'complete', label: 'scout', parentId: 'parent', childId: 'wf-scout'
    })
    expect(state.snapshot().tasks).toHaveLength(2)
  })

  it('upgrades attemptless workflow and step rows to exact attempts without duplicating them', () => {
    const state = new PiTaskState()
    state.applySnapshot(asyncSnapshot([{
      id: 'parent', kind: 'workflow', state: 'running', label: 'workflow',
      children: [{ id: 'parent', kind: 'step', state: 'running', label: 'scout', childId: 'wf-scout' }]
    }], 1), 1, { source: 'widget', scope: { kind: 'session' } })
    state.applySnapshot(asyncSnapshot([
      { id: 'parent', attemptId: 'p1', kind: 'workflow', state: 'running', label: 'workflow' },
      {
        id: 'parent', attemptId: 'step1', kind: 'step', state: 'complete', label: 'scout',
        parentId: 'parent', childId: 'wf-scout'
      }
    ], 2), 2, { source: 'bridge', scope: { kind: 'session' } })
    expect(state.task('parent', 'parent')).toBeUndefined()
    expect(state.task('parent', 'wf-scout')).toBeUndefined()
    expect(state.task('parent', 'p1')).toMatchObject({
      kind: 'workflow', state: 'running', label: 'workflow'
    })
    expect(state.task('parent', 'step1')).toMatchObject({
      kind: 'step', state: 'complete', label: 'scout', parentId: 'parent', childId: 'wf-scout'
    })
    expect(state.snapshot().tasks).toHaveLength(2)
  })
})

describe('Pi task state safe errors and cross-entry compatibility', () => {
  it('classifies attempt errors through one finite set instead of echoing raw text', () => {
    const leaks = [
      'ENOENT: open C:/Users/alice/private/secret.ts',
      'ENOENT: open \\\\server\\share\\private\\secret.ts',
      'failed open=/Users/alice/private/key.txt',
      'failed file:///Users/alice/private/key.txt',
      'failed https://example.test/private/key'
    ]
    const attempts = normalizeTaskModelAttempts(leaks.map((error) => ({ success: false, error })))!
    expect(attempts.map((attempt) => attempt.error)).toEqual(leaks.map(() => 'reported'))
    const state = new PiTaskState()
    state.applyTaskEvent({
      type: 'terminal', runId: 'r', attemptId: 'a1', state: 'failed', at: 2, modelAttempts: attempts
    })
    const views = JSON.stringify([state.snapshot(), state.wire('s'), state.backgroundWork(3, 'waiting')])
    for (const fragment of ['C:/Users', 'server\\\\share', '/Users/', 'file://', 'https://']) {
      expect(views).not.toContain(fragment)
    }
    expect(normalizeTaskModelAttempts([
      { success: false, error: 'overloaded' },
      { success: false, error: 'fixture provider overloaded' },
      { success: false, error: 'rate limit (429)' },
      { success: false, error: 'boom' }
    ])?.map((attempt) => attempt.error)).toEqual([
      'reported', 'reported', 'reported', 'reported'
    ])
  })

  it('never lets an ambiguous nested child adopt its parent workflow row', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([{
      id: 'parent', kind: 'workflow', label: 'workflow', state: 'running',
      children: [{ id: 'parent', kind: 'step', label: 'scout', state: 'complete' }]
    }], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(state.task('parent', 'parent')).toMatchObject({
      kind: 'workflow', state: 'running', label: 'workflow', evidence: 'confirmed'
    })
    expect(state.task('parent', 'parent')?.parentId).toBeUndefined()
    expect(state.task('parent', 'parent')?.childId).toBeUndefined()
    expect(state.snapshot().tasks).toHaveLength(1)

    // A nested child with its own run id is still recorded separately.
    const separate = new PiTaskState()
    separate.applySnapshot(snapshot([{
      id: 'wf', kind: 'workflow', label: 'workflow', state: 'running',
      children: [{ id: 'wf-child', kind: 'step', label: 'scout', state: 'running' }]
    }], 1), 1, { source: 'widget', scope: { kind: 'session' } })
    expect(separate.task('wf', 'wf')).toMatchObject({ kind: 'workflow', state: 'running', label: 'workflow' })
    expect(separate.task('wf-child', 'wf-child')).toMatchObject({
      kind: 'step', state: 'running', label: 'scout', parentId: 'wf', childId: 'wf-child'
    })

    // Reusing the parent's explicit attempt identity is still ambiguous parentage.
    const explicit = new PiTaskState()
    explicit.applySnapshot(snapshot([{
      id: 'parent', attemptId: 'p1', kind: 'workflow', label: 'workflow', state: 'running',
      children: [{ id: 'parent', attemptId: 'p1', kind: 'step', label: 'scout', state: 'complete' }]
    }], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(explicit.task('parent', 'p1')).toMatchObject({
      kind: 'workflow', state: 'running', label: 'workflow'
    })
    expect(explicit.task('parent', 'p1')?.parentId).toBeUndefined()
    expect(explicit.snapshot().tasks).toHaveLength(1)
  })

  it('does not adopt a single same-run row of another kind by run id alone', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([{ id: 'wf', kind: 'workflow', label: 'workflow', state: 'running' }], 1), 1,
      { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applySnapshot(snapshot([{ id: 'wf', kind: 'step', label: 'scout', state: 'complete' }], 2), 2,
      { source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' } })
    expect(state.task('wf', 'wf')).toMatchObject({ kind: 'workflow', state: 'running', label: 'workflow' })
    expect(state.snapshot().tasks).toHaveLength(1)
  })

  it('keeps a real title when a generic Subagent launch is merged', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', label: 'Review auth', at: 1 })
    state.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: {} }, 2)
    expect(state.task('tool:c1')?.label).toBe('subagent 1')
    state.applySnapshot(snapshot([{
      id: 'r', attemptId: 'a1', kind: 'subagent', label: 'Review auth', state: 'running', toolCallId: 'c1'
    }], 3), 3, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(state.task('tool:c1')).toBeUndefined()
    expect(state.task('r', 'a1')?.label).toBe('Review auth')

    // A launch with a real description still replaces an ordinal fallback title.
    const ordinal = new PiTaskState()
    ordinal.applyTaskEvent({ type: 'started', runId: 'x', attemptId: 'x1', at: 1 })
    ordinal.applyToolStart({ toolCallId: 'c2', tool: 'subagent', input: { description: 'worker' } }, 2)
    ordinal.applySnapshot(snapshot([{
      id: 'x', attemptId: 'x1', kind: 'subagent', label: '', labelRank: 0, state: 'running', toolCallId: 'c2'
    }], 3), 3, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(ordinal.task('x', 'x1')?.label).toBe('worker')
  })

  it('never attaches an attemptless event to a task attributed to another tool call', () => {
    // A retried sibling c2 exists; the c1 launch keeps its own identity.
    const sibling = new PiTaskState()
    sibling.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' }, runId: 'origin' }, 1)
    sibling.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a2', toolCallId: 'c2', label: 'other', at: 2 })
    sibling.applyTaskEvent({ type: 'terminal', runId: 'r', toolCallId: 'c1', state: 'complete', at: 3 })
    expect(sibling.task('r', 'a2')).toMatchObject({
      state: 'running', label: 'other', toolCallId: 'c2', lastEvidenceAt: 2
    })
    expect(sibling.task('tool:c1')).toBeUndefined()
    expect(sibling.task('r', 'r')).toMatchObject({
      state: 'complete', label: 'worker', toolCallId: 'c1', startedRunId: 'origin'
    })
    expect(sibling.snapshot().tasks).toHaveLength(2)

    // A sole task with a known toolCallId is not overwritten by another call's event.
    for (const initial of ['attemptless', 'attempt'] as const) {
      const state = new PiTaskState()
      if (initial === 'attemptless') {
        state.applyTaskEvent({ type: 'started', runId: 'r', toolCallId: 'c1', label: 'worker', at: 1 })
      } else {
        state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', toolCallId: 'c1', label: 'worker', at: 1 })
      }
      const before = state.snapshot()
      state.applyTaskEvent({ type: 'terminal', runId: 'r', toolCallId: 'c2', state: 'complete', at: 2 })
      expect(state.snapshot()).toEqual(before)
    }

    // Unknown ownership is not a conflict: an event may fill the toolCallId.
    const unknown = new PiTaskState()
    unknown.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', label: 'worker', at: 1 })
    unknown.applyTaskEvent({ type: 'terminal', runId: 'r', toolCallId: 'c1', state: 'complete', at: 2 })
    expect(unknown.task('r', 'a1')).toMatchObject({
      state: 'complete', toolCallId: 'c1', label: 'worker'
    })
    expect(unknown.task('r', 'r')).toBeUndefined()
  })

  it('never lets a tool receipt overwrite a task attributed to another tool call', () => {
    const snapshotFirst = new PiTaskState()
    snapshotFirst.applySnapshot(snapshot([{
      id: 'r', attemptId: 'a1', kind: 'subagent', label: 'scout', state: 'running', toolCallId: 'c2'
    }], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    snapshotFirst.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' }, runId: 'origin' }, 2)
    const before = snapshotFirst.revision
    const receipt = snapshotFirst.applyToolResult({
      toolCallId: 'c1', tool: 'subagent',
      details: { asyncId: 'r', attemptId: 'a1', status: 'complete', agent: 'late' }
    }, 3)
    expect(receipt).toBeUndefined()
    expect(snapshotFirst.revision).toBe(before)
    expect(snapshotFirst.task('r', 'a1')).toMatchObject({
      state: 'running', label: 'scout', toolCallId: 'c2', lastEvidenceAt: 1
    })
    expect(snapshotFirst.task('tool:c1')).toMatchObject({
      state: 'running', label: 'worker', toolCallId: 'c1', evidence: 'partial', startedRunId: 'origin'
    })

    // The reverse arrival order cannot overwrite the receipt's task either.
    const receiptFirst = new PiTaskState()
    receiptFirst.applyToolResult({
      toolCallId: 'c1', tool: 'subagent',
      details: { asyncId: 'r', attemptId: 'a1', status: 'running', agent: 'worker' }
    }, 2)
    receiptFirst.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' } }, 1)
    receiptFirst.applySnapshot(snapshot([{
      id: 'r', attemptId: 'a1', kind: 'subagent', label: 'other', state: 'complete', toolCallId: 'c2'
    }], 3), 3, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(receiptFirst.task('r', 'a1')).toMatchObject({
      state: 'running', label: 'worker', toolCallId: 'c1'
    })
    expect(receiptFirst.task('tool:c1')).toBeUndefined()
  })

  it('keeps an agent-name launch rank when a receipt inherits the title', () => {
    const state = new PiTaskState()
    state.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { agent: 'scout' } }, 1)
    state.applyToolResult({
      toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'r', status: 'running' }
    }, 2)
    expect(state.task('r')?.label).toBe('scout')
    state.applySnapshot(snapshot([{
      id: 'r', kind: 'subagent', label: 'legacy description', state: 'running'
    }], 3), 3, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(state.task('r', 'r')?.label).toBe('scout')
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'r', label: 'Review auth', labelRank: 3, at: 4 })
    expect(state.task('r', 'r')?.label).toBe('Review auth')
  })

  it('advances evidence time for accepted unknown-state metadata and ignores older evidence', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', state: 'running', label: 'old', at: 1 })
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', state: 'unknown', label: 'New Title', at: 5 })
    expect(state.task('r', 'a1')).toMatchObject({ state: 'running', label: 'New Title', lastEvidenceAt: 5 })
    const afterUnknown = state.snapshot()
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', state: 'running', label: 'Older', at: 3 })
    expect(state.snapshot()).toEqual(afterUnknown)
    // A snapshot read before the unknown-state metadata cannot roll it back either.
    state.applySnapshot(snapshot([{
      id: 'r', attemptId: 'a1', kind: 'subagent', label: 'snapshot', state: 'failed'
    }], 4), 4, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' }, omissionCutoffAt: 4 })
    expect(state.task('r', 'a1')).toMatchObject({ state: 'running', label: 'New Title', lastEvidenceAt: 5 })
    // Repeating the same unknown-state event changes nothing.
    const beforeRepeat = state.snapshot()
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', state: 'unknown', label: 'New Title', at: 5 })
    expect(state.snapshot()).toEqual(beforeRepeat)
  })

  it('resolves event, receipt and snapshot permutations to the same task identity', () => {
    const identity = (state: PiTaskState) => state.snapshot().tasks.map((task) => ({
      runId: task.runId, attemptId: task.attemptId, kind: task.kind, state: task.state,
      label: task.label, toolCallId: task.toolCallId, startedRunId: task.startedRunId,
      evidence: task.evidence
    }))
    const ops = {
      event: (state: PiTaskState) => state.applyTaskEvent({
        type: 'started', runId: 'r', attemptId: 'a1', toolCallId: 'c1', label: 'worker', labelRank: 1, state: 'running', at: 2
      }),
      receipt: (state: PiTaskState) => state.applyToolResult({
        toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'r', attemptId: 'a1', status: 'running', agent: 'scout' }
      }, 3),
      snapshot: (state: PiTaskState) => state.applySnapshot(snapshot([{
        id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', labelRank: 1, state: 'running', toolCallId: 'c1'
      }], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    }
    const orders = [
      ['event', 'receipt', 'snapshot'],
      ['event', 'snapshot', 'receipt'],
      ['receipt', 'event', 'snapshot'],
      ['receipt', 'snapshot', 'event'],
      ['snapshot', 'event', 'receipt'],
      ['snapshot', 'receipt', 'event']
    ] as const
    for (const order of orders) {
      const state = new PiTaskState()
      for (const name of order) ops[name](state)
      expect(identity(state), order.join(' -> ')).toEqual([{
        runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'running',
        label: 'scout', toolCallId: 'c1', startedRunId: undefined, evidence: 'confirmed'
      }])
    }
  })

  it('keeps repeated event, snapshot and receipt deliveries idempotent in any order', () => {
    const base = new PiTaskState()
    const ops: Array<{ name: string; run: (state: PiTaskState) => unknown }> = [
      {
        name: 'start',
        run: (state) => state.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { agent: 'scout' }, runId: 'origin' }, 1)
      },
      {
        name: 'event',
        run: (state) => state.applyTaskEvent({
          type: 'started', runId: 'r', attemptId: 'a1', toolCallId: 'c1', label: 'worker', labelRank: 1, state: 'running', at: 2
        })
      },
      {
        name: 'receipt',
        run: (state) => state.applyToolResult({
          toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'r', attemptId: 'a1', status: 'running', agent: 'scout' }
        }, 3)
      },
      {
        name: 'snapshot',
        run: (state) => state.applySnapshot(snapshot([{
          id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', labelRank: 1, state: 'running', toolCallId: 'c1'
        }], 4), 4, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
      }
    ]
    for (const op of ops) op.run(base)
    const expected = base.snapshot()
    const permutations = <T,>(items: T[]): T[][] => items.length <= 1
      ? [items]
      : items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)])
        .map((rest) => [item, ...rest]))
    for (const order of permutations(ops)) {
      const state = new PiTaskState()
      for (const op of ops) op.run(state)
      for (const op of order) op.run(state)
      expect(state.snapshot(), order.map((op) => op.name).join(' -> ')).toEqual(expected)
    }
  })
})

describe('Pi task state identity, title and clock conflicts', () => {
  it('matches a top-level snapshot to a tool-result row whose receipt id is also the run id', () => {
    const state = new PiTaskState()
    // A real `details.results` entry may only carry `id`; it names the run, not a child.
    state.applyToolResult({
      toolCallId: 'c1', tool: 'subagent',
      details: { results: [{ id: 'r', status: 'running', agent: 'scout' }] }
    }, 10)
    expect(state.task('r', 'r')).toMatchObject({ state: 'running', label: 'scout', evidence: 'confirmed' })
    expect(state.task('r', 'r')?.childId).toBeUndefined()
    const parsed = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 20,
      runs: [{ id: 'r', kind: 'subagent', state: 'paused', agentName: 'scout' }]
    })!
    state.applySnapshot(parsed, 20, { source: 'widget', scope: { kind: 'session' } })
    expect(state.task('r', 'r')).toMatchObject({ state: 'paused', label: 'scout', evidence: 'confirmed' })
    expect(state.snapshot().tasks).toHaveLength(1)

    // An attempt-bearing snapshot upgrades the same row instead of duplicating it.
    const upgrade = new PiTaskState()
    upgrade.applyToolResult({
      toolCallId: 'c1', tool: 'subagent',
      details: { results: [{ id: 'r', status: 'running', agent: 'scout' }] }
    }, 10)
    upgrade.applySnapshot(snapshot([{
      id: 'r', attemptId: 'a1', kind: 'subagent', label: 'scout', state: 'complete'
    }], 20), 20, { source: 'widget', scope: { kind: 'session' } })
    expect(upgrade.task('r', 'r')).toBeUndefined()
    expect(upgrade.task('r', 'a1')).toMatchObject({ state: 'complete', label: 'scout' })
    expect(upgrade.task('r', 'a1')?.childId).toBeUndefined()

    // A receipt that carries a real attempt id but no distinct child is matched by run id.
    const attempt = new PiTaskState()
    attempt.applyToolResult({
      toolCallId: 'c1', tool: 'subagent',
      details: { results: [{ id: 'r', attemptId: 'a1', status: 'running', agent: 'scout' }] }
    }, 10)
    attempt.applySnapshot(parsed, 20, { source: 'widget', scope: { kind: 'session' } })
    expect(attempt.snapshot().tasks).toHaveLength(1)
    expect(attempt.task('r', 'a1')).toMatchObject({ state: 'paused' })
  })

  it('keeps a newer equal-rank title when a stale provisional launch is merged', () => {
    const state = new PiTaskState()
    state.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker A' } }, 10)
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', label: 'worker B', state: 'running', at: 100 })
    state.applySnapshot(snapshot([{
      id: 'r', attemptId: 'a1', kind: 'subagent', label: '', labelRank: 0, state: 'running', toolCallId: 'c1'
    }], 200), 200, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(state.task('tool:c1')).toBeUndefined()
    expect(state.task('r', 'a1')).toMatchObject({
      label: 'worker B', toolCallId: 'c1', state: 'running', lastEvidenceAt: 200
    })

    // The reverse chronological order still lets the newer launch title win at equal rank.
    const reverse = new PiTaskState()
    reverse.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', label: 'worker A', state: 'running', at: 10 })
    reverse.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker B' } }, 100)
    reverse.applySnapshot(snapshot([{
      id: 'r', attemptId: 'a1', kind: 'subagent', label: '', labelRank: 0, state: 'running', toolCallId: 'c1'
    }], 200), 200, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(reverse.task('r', 'a1')?.label).toBe('worker B')

    // A higher-priority role name still beats a newer legacy title.
    const ranked = new PiTaskState()
    ranked.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { agent: 'scout' } }, 10)
    ranked.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', label: 'worker B', state: 'running', at: 100 })
    ranked.applySnapshot(snapshot([{
      id: 'r', attemptId: 'a1', kind: 'subagent', label: '', labelRank: 0, state: 'running', toolCallId: 'c1'
    }], 200), 200, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(ranked.task('r', 'a1')?.label).toBe('scout')
  })

  it('keeps an ordinal or real title when a generic Subagent launch receipt arrives', () => {
    const sole = new PiTaskState()
    sole.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', at: 1 })
    expect(sole.task('r', 'a1')?.label).toBe('subagent 1')
    sole.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: {} }, 2)
    sole.applyToolResult({
      toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'r', status: 'running' }
    }, 3)
    expect(sole.task('r', 'a1')).toMatchObject({ label: 'subagent 1', state: 'running' })

    const exact = new PiTaskState()
    exact.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', at: 1 })
    exact.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: {} }, 2)
    exact.applyToolResult({
      toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'r', attemptId: 'a1', status: 'running' }
    }, 3)
    expect(exact.task('r', 'a1')?.label).toBe('subagent 1')

    const synthetic = new PiTaskState()
    synthetic.applySnapshot(snapshot([{
      id: 'r', attemptId: 'r', kind: 'subagent', label: '', labelRank: 0, state: 'running'
    }], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(synthetic.task('r', 'r')?.label).toBe('subagent 1')
    synthetic.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: {} }, 2)
    synthetic.applyToolResult({
      toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'r', attemptId: 'a1', status: 'running' }
    }, 3)
    expect(synthetic.task('r', 'a1')?.label).toBe('subagent 1')

    // A real launch description still replaces an ordinal fallback.
    const described = new PiTaskState()
    described.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', at: 1 })
    described.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' } }, 2)
    described.applyToolResult({
      toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'r', attemptId: 'a1', status: 'running' }
    }, 3)
    expect(described.task('r', 'a1')?.label).toBe('worker')
  })

  it('keys a distinct parentless child event by child identity and consumes the matching launch row', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'x', childId: 'c-keep', label: 'keep', at: 5 })
    state.applyToolStart({ toolCallId: 'call-1', tool: 'subagent', input: { description: 'worker' } }, 6)
    state.applyTaskEvent({
      type: 'terminal', runId: 'x', childId: 'c-other', toolCallId: 'call-1', state: 'complete', at: 7
    })
    expect(state.task('x', 'c-keep')).toMatchObject({
      childId: 'c-keep', label: 'keep', state: 'running', lastEvidenceAt: 5
    })
    expect(state.task('x', 'c-keep')?.toolCallId).toBeUndefined()
    expect(state.task('tool:call-1')).toBeUndefined()
    expect(state.task('x', 'c-other')).toMatchObject({
      runId: 'x', attemptId: 'c-other', childId: 'c-other', toolCallId: 'call-1',
      label: 'worker', state: 'complete', evidence: 'confirmed', lastEvidenceAt: 7
    })
    expect(state.snapshot().tasks).toHaveLength(2)

    // An event that omits childId is not proof about an occupant with a known child.
    const omitted = new PiTaskState()
    omitted.applyTaskEvent({ type: 'started', runId: 'x', childId: 'c-keep', label: 'keep', at: 5 })
    omitted.applyToolStart({ toolCallId: 'call-1', tool: 'subagent', input: { description: 'worker' } }, 6)
    omitted.applyTaskEvent({ type: 'terminal', runId: 'x', toolCallId: 'call-1', state: 'complete', at: 7 })
    expect(omitted.task('x', 'c-keep')).toMatchObject({
      childId: 'c-keep', label: 'keep', state: 'running', lastEvidenceAt: 5
    })
    expect(omitted.task('x', 'c-keep')?.toolCallId).toBeUndefined()
    expect(omitted.task('x', 'x')).toMatchObject({
      label: 'worker', state: 'complete', toolCallId: 'call-1'
    })
    expect(omitted.task('tool:call-1')).toBeUndefined()

    // The matching child identity still consumes the launch row and applies the event.
    const matching = new PiTaskState()
    matching.applyTaskEvent({ type: 'started', runId: 'x', childId: 'c-keep', label: 'keep', at: 5 })
    matching.applyToolStart({ toolCallId: 'call-1', tool: 'subagent', input: { description: 'worker' } }, 6)
    matching.applyTaskEvent({
      type: 'terminal', runId: 'x', childId: 'c-keep', toolCallId: 'call-1', state: 'complete', at: 7
    })
    expect(matching.task('x', 'c-keep')).toMatchObject({
      childId: 'c-keep', state: 'complete', toolCallId: 'call-1'
    })
    expect(matching.task('x', 'x')).toBeUndefined()
    expect(matching.task('tool:call-1')).toBeUndefined()
  })

  it('keeps same-run children distinct under out-of-order snapshots, events and equal-rank titles', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', childId: 'c1', label: 'worker A', at: 100 })
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a2', childId: 'c2', label: 'worker B', at: 200 })
    state.applyTaskEvent({
      type: 'started', runId: 'r', attemptId: 'a1', childId: 'c1', state: 'paused', label: 'worker A next', at: 300
    })
    // An older snapshot for the first child arrives after its newer paused evidence.
    const stale = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 250,
      runs: [{
        id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker A', childId: 'c1', state: 'running'
      }]
    })!
    state.applySnapshot(stale, 250, {
      source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' }, omissionCutoffAt: 250
    })
    expect(state.task('r', 'a1')).toMatchObject({
      childId: 'c1', state: 'paused', label: 'worker A next', lastEvidenceAt: 300
    })
    expect(state.task('r', 'a2')).toMatchObject({ childId: 'c2', state: 'running', label: 'worker B' })
    // An older equal-rank receipt for the second child cannot replace its newer title.
    state.applyToolResult({
      toolCallId: 'c2-receipt', tool: 'subagent',
      details: { asyncId: 'r', attemptId: 'a2', status: 'running', label: 'worker B old' }
    }, 150)
    expect(state.task('r', 'a2')).toMatchObject({
      childId: 'c2', state: 'running', label: 'worker B', lastEvidenceAt: 200
    })
    // The same attempt key with another child identity is refused instead of overwriting.
    state.applyTaskEvent({
      type: 'terminal', runId: 'r', attemptId: 'a1', childId: 'c-other', state: 'complete', at: 400
    })
    expect(state.task('r', 'a1')).toMatchObject({
      childId: 'c1', state: 'paused', label: 'worker A next', lastEvidenceAt: 300
    })
    const conflicting = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 500,
      runs: [{ id: 'r', attemptId: 'a1', kind: 'subagent', childId: 'c-other', state: 'failed' }]
    })!
    state.applySnapshot(conflicting, 500, {
      source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' }, omissionCutoffAt: 500
    })
    expect(state.task('r', 'a1')).toMatchObject({ childId: 'c1', state: 'paused', lastEvidenceAt: 300 })
    expect(state.task('r', 'c-other')).toBeUndefined()
  })

  it('keeps widget snapshots on the shared stream clock instead of the extension generatedAt', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({
      type: 'started', runId: 'r', attemptId: 'a1', label: 'worker', state: 'running', at: 100
    })
    // Bridge frames and widget frames share one ordered Pi event stream; generatedAt only
    // orders widget snapshots among themselves. A widget delivered after the event is newer
    // evidence even when the extension clock reports a lower generatedAt.
    const parsed = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 2,
      runs: [{ id: 'r', attemptId: 'a1', kind: 'subagent', state: 'complete', displayTitle: 'Review auth' }]
    })!
    state.applySnapshot(parsed, 100, { source: 'widget', scope: { kind: 'session' } })
    expect(state.task('r', 'a1')).toMatchObject({
      state: 'complete', label: 'Review auth', evidence: 'confirmed', lastEvidenceAt: 100
    })
    // Out-of-order widget snapshots are still rejected within the same scope.
    const newer = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 3,
      runs: [{ id: 'r', attemptId: 'a1', kind: 'subagent', state: 'running', displayTitle: 'Review auth' }]
    })!
    state.applySnapshot(newer, 100, { source: 'widget', scope: { kind: 'session' } })
    expect(state.task('r', 'a1')?.state).toBe('complete')
    const older = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 1,
      runs: [{ id: 'r', attemptId: 'a1', kind: 'subagent', state: 'failed', displayTitle: 'Review auth' }]
    })!
    expect(state.applySnapshot(older, 100, { source: 'widget', scope: { kind: 'session' } })).toBeUndefined()
    expect(state.task('r', 'a1')?.state).toBe('complete')
  })
})

describe('Pi task state unified identity decisions', () => {
  const bridge = (bridgeRevision: number, complete = true) => ({
    source: 'bridge' as const, complete, bridgeRevision, scope: { kind: 'session' as const }, instanceId: 'i1'
  })

  it('refuses conflicting snapshot links without stripping evidence or capabilities', () => {
    const conflicts: Array<{ name: string; node: Record<string, unknown> }> = [
      { name: 'childId', node: { childId: 'c2' } },
      { name: 'toolCallId', node: { toolCallId: 'c2' } },
      { name: 'parentId', node: { parentId: 'p2' } }
    ]
    for (const conflict of conflicts) {
      const state = new PiTaskState()
      state.applySnapshot(snapshot([{
        id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running',
        childId: 'c1', toolCallId: 'c1', parentId: 'p1'
      }], 1), 1, bridge(1))
      state.applyCapabilities([{ runId: 'r', attemptId: 'a1', canInspect: true, canStop: true }])
      state.applySnapshot(snapshot([{
        id: 'r', attemptId: 'a1', kind: 'subagent', label: 'other', state: 'complete', ...conflict.node
      }], 2), 2, bridge(2))
      expect(state.task('r', 'a1'), conflict.name).toMatchObject({
        state: 'running', evidence: 'confirmed', label: 'worker', childId: 'c1',
        toolCallId: 'c1', parentId: 'p1', canInspect: true, canStop: true,
        lastEvidenceAt: 1, missingSnapshots: 0
      })
      expect(state.pending, conflict.name).toBe(true)
      expect(state.snapshot().tasks, conflict.name).toHaveLength(1)
    }
  })

  it('keeps a step receipt from mutating the parent attempt and keys it by the child identity', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', label: 'worker', state: 'running', at: 10 })
    const receipt = {
      toolCallId: 'c1', tool: 'subagent',
      details: { asyncId: 'r', steps: [{ id: 's1', status: 'complete', agent: 'step worker' }] }
    }
    state.applyToolResult(receipt, 20)
    expect(state.task('r', 'a1')).toMatchObject({
      state: 'running', evidence: 'confirmed', label: 'worker', lastEvidenceAt: 10
    })
    expect(state.task('r', 's1')).toMatchObject({
      runId: 'r', attemptId: 's1', childId: 's1', parentId: 'r',
      state: 'complete', evidence: 'confirmed'
    })
    const after = state.snapshot()
    expect(state.applyToolResult(receipt, 20)).toBeUndefined()
    expect(state.snapshot()).toEqual(after)
  })

  it('keeps a nested child attempt separate from its synthetic parent row even with the same id and kind', () => {
    for (const kind of ['workflow', 'subagent'] as const) {
      const state = new PiTaskState()
      const nested = (at: number, childState: PiTaskRunState) => snapshot([{
        id: 'p', kind, label: 'parent', state: 'running',
        children: [{ id: 'p', attemptId: 'c1', kind, label: 'child', state: childState }]
      }], at)
      state.applySnapshot(nested(1, 'running'), 1, bridge(1))
      expect(state.task('p', 'p'), kind).toMatchObject({
        runId: 'p', attemptId: 'p', kind, label: 'parent', state: 'running', evidence: 'confirmed'
      })
      expect(state.task('p', 'p')?.parentId, kind).toBeUndefined()
      expect(state.task('p', 'c1'), kind).toMatchObject({
        runId: 'p', attemptId: 'c1', kind, label: 'child', state: 'running', evidence: 'confirmed'
      })
      state.applySnapshot(nested(2, 'complete'), 2, bridge(2))
      expect(state.task('p', 'p'), kind).toMatchObject({ label: 'parent', state: 'running', evidence: 'confirmed' })
      expect(state.task('p', 'c1'), kind).toMatchObject({ label: 'child', state: 'complete', evidence: 'confirmed' })
      expect(state.snapshot().tasks, kind).toHaveLength(2)
    }
  })

  it('treats a runId-only tool result as the run itself so snapshots can update it', () => {
    const parsed = parseToolEvidence({ toolCallId: 'c1', details: { results: [{ runId: 'r', status: 'running' }] } }, 10)
    expect(parsed[0]).toMatchObject({ runId: 'r', attemptId: 'r', state: 'running', evidence: 'confirmed' })
    expect(parsed[0]?.childId).toBeUndefined()
    const state = new PiTaskState()
    state.applyToolResult({
      toolCallId: 'c1', tool: 'subagent',
      details: { results: [{ runId: 'r', status: 'running', agent: 'scout' }] }
    }, 10)
    state.applySnapshot(snapshot([node('r', 'complete', 'worker')], 20), 20, bridge(1))
    expect(state.task('r', 'r')).toMatchObject({
      runId: 'r', attemptId: 'r', state: 'complete', evidence: 'confirmed', label: 'scout'
    })
    expect(state.task('r', 'r')?.childId).toBeUndefined()
    expect(state.snapshot().tasks).toHaveLength(1)
  })

  it('matches and updates self-child root rows without storing the self link', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([{
      id: 'r', childId: 'r', kind: 'subagent', label: 'worker', state: 'running'
    }], 1), 1, bridge(1))
    expect(state.task('r', 'r')).toMatchObject({ state: 'running', evidence: 'confirmed' })
    expect(state.task('r', 'r')?.childId).toBeUndefined()
    state.applySnapshot(snapshot([{
      id: 'r', childId: 'r', kind: 'subagent', label: 'worker', state: 'complete'
    }], 2), 2, bridge(2))
    expect(state.task('r', 'r')).toMatchObject({
      state: 'complete', evidence: 'confirmed', missingSnapshots: 0
    })
    expect(state.pending).toBe(false)
    state.applyTaskEvent({ type: 'started', runId: 'e', childId: 'e', state: 'running', label: 'self event', at: 3 })
    expect(state.task('e', 'e')?.childId).toBeUndefined()
    expect(state.task('e', 'e')).toMatchObject({ state: 'running', label: 'self event' })
  })

  it('never adopts a named child snapshot row owned by another parent', () => {
    const state = new PiTaskState()
    state.applyToolResult({
      toolCallId: 'c1', tool: 'subagent',
      details: { asyncId: 'r', parentWorkflowRunId: 'P1', status: 'running', agent: 'scout' }
    }, 10)
    expect(state.task('r', 'r')).toMatchObject({ parentId: 'P1', state: 'running' })
    state.applySnapshot(snapshot([{
      id: 'P2', kind: 'workflow', label: 'other workflow', state: 'running',
      children: [{ id: 'r', childId: 'c', kind: 'subagent', label: 'adopted', state: 'complete' }]
    }], 20), 20, bridge(1, false))
    expect(state.task('r', 'r')).toMatchObject({
      parentId: 'P1', state: 'running', label: 'scout', evidence: 'confirmed'
    })
    expect(state.task('r', 'c')).toMatchObject({
      parentId: 'P2', childId: 'c', state: 'complete', label: 'adopted', evidence: 'confirmed'
    })
    expect(state.snapshot().tasks).toHaveLength(3)
  })

  it('does not bump revision for repeated complete snapshots that omit an unconfirmed task', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([node('a', 'running')], 1), 1, bridge(5))
    state.applySnapshot(snapshot([], 2), 2, bridge(5))
    const first = state.snapshot()
    expect(state.task('a')).toMatchObject({ evidence: 'unconfirmed', missingSnapshots: 1 })
    state.applySnapshot(snapshot([], 3), 3, bridge(5))
    expect(state.snapshot()).toEqual(first)
  })

  it('keeps external bridge revisions safe and internally incrementable', () => {
    const huge = new PiTaskState()
    huge.applySnapshot(snapshot([], 1), 1, bridge(Number.MAX_SAFE_INTEGER))
    const base = huge.revision
    expect(Number.isSafeInteger(base)).toBe(true)
    huge.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', at: 2 })
    expect(Number.isSafeInteger(huge.revision)).toBe(true)
    expect(huge.revision).toBeGreaterThan(base)

    const unsafe = new PiTaskState()
    unsafe.applySnapshot(snapshot([], 1), 1, bridge(Number.MAX_SAFE_INTEGER + 100))
    expect(Number.isSafeInteger(unsafe.revision)).toBe(true)
    const before = unsafe.revision
    unsafe.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', at: 2 })
    expect(Number.isSafeInteger(unsafe.revision)).toBe(true)
    expect(unsafe.revision).toBeGreaterThan(before)
  })

  it('prefers the exact toolCallId over an unassigned sibling when an attemptless snapshot matches', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([
      { id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running', toolCallId: 'c1' },
      { id: 'r', attemptId: 'a2', kind: 'subagent', label: 'worker', state: 'running' }
    ], 1), 1, bridge(1))
    state.applySnapshot(snapshot([
      { id: 'r', kind: 'subagent', label: 'worker', state: 'complete', toolCallId: 'c1' },
      { id: 'r', attemptId: 'a2', kind: 'subagent', label: 'worker', state: 'running' }
    ], 2), 2, bridge(2))
    expect(state.task('r', 'a1')).toMatchObject({ state: 'complete', evidence: 'confirmed' })
    expect(state.task('r', 'a2')).toMatchObject({ state: 'running', evidence: 'confirmed' })
    expect(state.snapshot().tasks).toHaveLength(2)
  })

  it('preserves a provisional launch timestamp and title when a receipt is stale or rejected', () => {
    const stale = new PiTaskState()
    stale.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', label: 'worker', state: 'running', at: 100 })
    stale.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'fresh worker' } }, 140)
    stale.applyToolResult({
      toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'r', attemptId: 'a1', status: 'complete' }
    }, 90)
    expect(stale.task('r', 'a1')).toMatchObject({
      state: 'running', evidence: 'confirmed', label: 'fresh worker',
      toolCallId: 'c1', lastEvidenceAt: 140
    })
    expect(stale.task('tool:c1')).toBeUndefined()

    const rejected = new PiTaskState()
    rejected.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', label: 'old name', state: 'running', at: 10 })
    rejected.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'fresh launch' } }, 20)
    rejected.applyToolResult({
      toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'r', attemptId: 'a1', agent: 'late' }
    }, 30)
    expect(rejected.task('r', 'a1')).toMatchObject({
      state: 'running', evidence: 'confirmed', label: 'fresh launch',
      toolCallId: 'c1', lastEvidenceAt: 20
    })
  })

  it('keeps a higher-priority launch title over a usable lower-rank receipt label', () => {
    const created = new PiTaskState()
    created.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { agent: 'scout' } }, 1)
    created.applyToolResult({
      toolCallId: 'c1', tool: 'subagent',
      details: { asyncId: 'r', status: 'running', label: 'legacy prompt' }
    }, 2)
    expect(created.task('r', 'r')).toMatchObject({ label: 'scout', state: 'running', toolCallId: 'c1' })

    const existing = new PiTaskState()
    existing.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', label: 'old', state: 'running', at: 1 })
    existing.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { agent: 'scout' } }, 2)
    existing.applyToolResult({
      toolCallId: 'c1', tool: 'subagent',
      details: { asyncId: 'r', attemptId: 'a1', status: 'running', label: 'legacy prompt' }
    }, 3)
    expect(existing.task('r', 'a1')?.label).toBe('scout')
  })

  it('refuses an event that tries to reparent an established attempt', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({
      type: 'started', runId: 'r', attemptId: 'a1', parentId: 'p1', label: 'worker', state: 'running', at: 1
    })
    state.applyTaskEvent({
      type: 'terminal', runId: 'r', attemptId: 'a1', parentId: 'p2', label: 'other', state: 'complete', at: 2
    })
    expect(state.task('r', 'a1')).toMatchObject({
      parentId: 'p1', label: 'worker', state: 'running', evidence: 'confirmed', lastEvidenceAt: 1
    })
    state.applyTaskEvent({
      type: 'started', runId: 'r', attemptId: 'a1', parentId: 'p2', label: 'other', state: 'unknown', at: 3
    })
    expect(state.task('r', 'a1')).toMatchObject({
      parentId: 'p1', label: 'worker', state: 'running', lastEvidenceAt: 1
    })
    state.applyTaskEvent({
      type: 'started', runId: 'r', attemptId: 'a1', parentId: 'p1', label: 'new title', state: 'unknown', at: 4
    })
    expect(state.task('r', 'a1')).toMatchObject({ parentId: 'p1', label: 'new title', lastEvidenceAt: 4 })
  })

  it('keeps per-source invariant hold across every order and replay of public task updates', () => {
    const operations = [
      {
        name: 'snapshot',
        run: (state: PiTaskState) => state.applySnapshot(snapshot([
          { id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running', childId: 'c1' },
          { id: 'r', attemptId: 'a2', kind: 'subagent', label: 'worker', state: 'running', childId: 'c2' },
          { id: 'self', kind: 'subagent', label: 'self worker', state: 'running' }
        ], 10), 10, bridge(1))
      },
      {
        name: 'event',
        run: (state: PiTaskState) => state.applyTaskEvent({
          type: 'started', runId: 'r', attemptId: 'a1', childId: 'c1', label: 'Worker A', labelRank: 1, state: 'running', at: 20
        })
      },
      {
        name: 'receipt',
        run: (state: PiTaskState) => state.applyToolResult({
          toolCallId: 'c1', tool: 'subagent',
          details: { results: [{ asyncId: 'r', attemptId: 'a1', id: 'c1', status: 'running', agent: 'scout' }] }
        }, 30)
      },
      {
        name: 'public-title',
        run: (state: PiTaskState) => state.applyTaskEvent({
          type: 'started', runId: 'r', attemptId: 'a1', childId: 'c1', label: 'Review auth', labelRank: 3, state: 'running', at: 30
        })
      },
      {
        name: 'self-child',
        run: (state: PiTaskState) => state.applyTaskEvent({
          type: 'started', runId: 'self', childId: 'self', label: 'self worker', state: 'running', at: 5
        })
      }
    ]
    const permutations = <T,>(items: T[]): T[][] => items.length <= 1
      ? [items]
      : items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)])
        .map((rest) => [item, ...rest]))
    for (const order of permutations(operations)) {
      const state = new PiTaskState()
      for (const operation of order) {
        operation.run(state)
        operation.run(state)
      }
      const label = order.map((operation) => operation.name).join(' -> ')
      expect(state.task('r', 'a1'), label).toMatchObject({
        runId: 'r', attemptId: 'a1', childId: 'c1', state: 'running',
        label: 'Review auth', evidence: 'confirmed', lastEvidenceAt: 30
      })
      expect(state.task('r', 'a2'), label).toMatchObject({
        runId: 'r', attemptId: 'a2', childId: 'c2', state: 'running', evidence: 'confirmed'
      })
      expect(state.task('self', 'self'), label).toMatchObject({
        state: 'running', label: 'self worker', evidence: 'confirmed'
      })
      expect(state.task('self', 'self')?.childId, label).toBeUndefined()
      expect(state.snapshot().tasks, label).toHaveLength(3)
    }
  })

  it('keeps an established task intact across every conflicting snapshot, event and receipt', () => {
    const conflicts: Array<{ name: string; apply: (state: PiTaskState) => unknown }> = [
      {
        name: 'snapshot child',
        apply: (state) => state.applySnapshot(snapshot([{
          id: 'r', attemptId: 'a1', kind: 'subagent', label: 'other', state: 'complete', childId: 'c2'
        }], 50), 50, bridge(2))
      },
      {
        name: 'snapshot tool',
        apply: (state) => state.applySnapshot(snapshot([{
          id: 'r', attemptId: 'a1', kind: 'subagent', label: 'other', state: 'complete', toolCallId: 'c2'
        }], 50), 50, bridge(2))
      },
      {
        name: 'snapshot parent',
        apply: (state) => state.applySnapshot(snapshot([{
          id: 'r', attemptId: 'a1', kind: 'subagent', label: 'other', state: 'complete', parentId: 'p2'
        }], 50), 50, bridge(2))
      },
      {
        name: 'event child',
        apply: (state) => state.applyTaskEvent({
          type: 'terminal', runId: 'r', attemptId: 'a1', childId: 'c2', label: 'other', state: 'complete', at: 50
        })
      },
      {
        name: 'event parent',
        apply: (state) => state.applyTaskEvent({
          type: 'terminal', runId: 'r', attemptId: 'a1', parentId: 'p2', label: 'other', state: 'complete', at: 50
        })
      },
      {
        name: 'event tool',
        apply: (state) => state.applyTaskEvent({
          type: 'terminal', runId: 'r', attemptId: 'a1', toolCallId: 'c2', label: 'other', state: 'complete', at: 50
        })
      },
      {
        name: 'receipt tool',
        apply: (state) => state.applyToolResult({
          toolCallId: 'c2', tool: 'subagent',
          details: { asyncId: 'r', attemptId: 'a1', status: 'complete', agent: 'other' }
        }, 50)
      },
      {
        name: 'receipt child',
        apply: (state) => state.applyToolResult({
          toolCallId: 'c1', tool: 'subagent',
          details: { results: [{ asyncId: 'r', attemptId: 'a1', id: 'c2', status: 'complete', agent: 'other' }] }
        }, 50)
      }
    ]
    for (const conflict of conflicts) {
      const state = new PiTaskState()
      state.applySnapshot(snapshot([{
        id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running',
        childId: 'c1', toolCallId: 'c1', parentId: 'p1'
      }], 10), 10, bridge(1))
      state.applyCapabilities([{ runId: 'r', attemptId: 'a1', canInspect: true, canStop: true }])
      const before = state.task('r', 'a1')
      conflict.apply(state)
      expect(state.task('r', 'a1'), conflict.name).toEqual(before)
      expect(state.task('r', 'a1'), conflict.name).toMatchObject({
        childId: 'c1', toolCallId: 'c1', parentId: 'p1', state: 'running',
        evidence: 'confirmed', canInspect: true, canStop: true
      })
      expect(state.pending, conflict.name).toBe(true)
    }
  })
})

describe('Pi task state child upgrades and provisional reconciliation', () => {
  const bridge = (bridgeRevision: number, complete = true) => ({
    source: 'bridge' as const, complete, bridgeRevision, scope: { kind: 'session' as const }, instanceId: 'i1'
  })
  const permutations = <T,>(items: T[]): T[][] => items.length <= 1
    ? [items]
    : items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)])
      .map((rest) => [item, ...rest]))

  it('upgrades a nested attemptless snapshot child row to its explicit attempt without duplicating it', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([{
      id: 'wf', kind: 'workflow', label: 'workflow', state: 'running',
      children: [{ id: 'wf-child', kind: 'step', label: 'scout', state: 'running' }]
    }], 1), 1, bridge(1))
    expect(state.task('wf-child', 'wf-child')).toMatchObject({ parentId: 'wf', childId: 'wf-child' })
    state.applySnapshot(snapshot([{
      id: 'wf', kind: 'workflow', label: 'workflow', state: 'running',
      children: [{ id: 'wf-child', attemptId: 'a1', kind: 'step', label: 'scout', state: 'complete' }]
    }], 2), 2, bridge(2))
    expect(state.task('wf-child', 'wf-child')).toBeUndefined()
    expect(state.task('wf-child', 'a1')).toMatchObject({
      runId: 'wf-child', attemptId: 'a1', kind: 'step', state: 'complete', parentId: 'wf'
    })
    expect(state.task('wf', 'wf')).toMatchObject({ kind: 'workflow', state: 'running' })
    expect(state.snapshot().tasks).toHaveLength(2)
  })

  it('upgrades an attemptless snapshot child row keyed by childId when a bridge event names its attempt', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([{
      id: 'wf', kind: 'workflow', label: 'workflow', state: 'running',
      children: [{ id: 'wf', kind: 'step', childId: 'wf-scout', label: 'scout', state: 'running' }]
    }], 1), 1, bridge(1))
    expect(state.task('wf', 'wf-scout')).toMatchObject({
      kind: 'step', parentId: 'wf', childId: 'wf-scout', state: 'running'
    })
    state.applyTaskEvent({
      type: 'terminal', runId: 'wf', attemptId: 'step1', childId: 'wf-scout', parentId: 'wf',
      kind: 'step', state: 'complete', at: 2
    })
    expect(state.task('wf', 'wf-scout')).toBeUndefined()
    expect(state.task('wf', 'step1')).toMatchObject({
      runId: 'wf', attemptId: 'step1', kind: 'step', state: 'complete',
      parentId: 'wf', childId: 'wf-scout'
    })
    expect(state.task('wf', 'wf')).toMatchObject({ kind: 'workflow', state: 'running' })
    expect(state.snapshot().tasks).toHaveLength(2)
  })

  it('keys attemptless child events by child identity and upgrades each to its explicit attempt', () => {
    const state = new PiTaskState()
    const first = {
      type: 'started' as const, runId: 'wf', childId: 'c1', parentId: 'p', kind: 'step' as const, label: 'a', at: 1
    }
    const second = {
      type: 'started' as const, runId: 'wf', childId: 'c2', parentId: 'p', kind: 'step' as const, label: 'b', at: 2
    }
    state.applyTaskEvent(first)
    state.applyTaskEvent(second)
    state.applyTaskEvent(first)
    expect(state.task('wf', 'c1')).toMatchObject({ childId: 'c1', parentId: 'p', kind: 'step', label: 'a' })
    expect(state.task('wf', 'c2')).toMatchObject({ childId: 'c2', parentId: 'p', kind: 'step', label: 'b' })
    state.applyTaskEvent({
      type: 'terminal', runId: 'wf', attemptId: 'a1', childId: 'c2', parentId: 'p',
      kind: 'step', state: 'complete', at: 3
    })
    expect(state.task('wf', 'c2')).toBeUndefined()
    expect(state.task('wf', 'a1')).toMatchObject({
      runId: 'wf', attemptId: 'a1', kind: 'step', state: 'complete', childId: 'c2', parentId: 'p'
    })
    expect(state.task('wf', 'c1')).toMatchObject({ state: 'running', childId: 'c1' })
    expect(state.snapshot().tasks).toHaveLength(2)
  })

  it('resolves snapshot, event and replay permutations to one child attempt identity', () => {
    const nestedSnapshot = (attemptId: string | undefined, at: number) => snapshot([{
      id: 'wf', kind: 'workflow', label: 'workflow', state: 'running',
      children: [{
        id: 'wf', kind: 'step', childId: 'c1', label: 'scout', state: 'running',
        ...(attemptId ? { attemptId } : {})
      }]
    }], at)
    const ops: Array<{ name: string; run: (state: PiTaskState) => unknown }> = [
      {
        name: 'snapshot-attemptless',
        run: (state) => state.applySnapshot(nestedSnapshot(undefined, 1), 1, bridge(1))
      },
      {
        name: 'snapshot-attempt',
        run: (state) => state.applySnapshot(nestedSnapshot('a1', 1), 1, bridge(1))
      },
      {
        name: 'event-attempt',
        run: (state) => state.applyTaskEvent({
          type: 'terminal', runId: 'wf', attemptId: 'a1', childId: 'c1', parentId: 'wf',
          kind: 'step', label: 'scout', state: 'complete', at: 2
        })
      }
    ]
    for (const order of permutations(ops)) {
      const state = new PiTaskState()
      for (const op of order) {
        op.run(state)
        op.run(state)
      }
      const label = order.map((op) => op.name).join(' -> ')
      expect(state.snapshot().tasks, label).toHaveLength(2)
      expect(state.task('wf', 'wf'), label).toMatchObject({ kind: 'workflow', state: 'running' })
      expect(state.task('wf', 'a1'), label).toMatchObject({
        runId: 'wf', attemptId: 'a1', kind: 'step', state: 'complete', parentId: 'wf', childId: 'c1'
      })
    }
  })

  it('keeps the earliest observedAt when a provisional launch merges into a later row', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', label: 'worker', state: 'running', at: 5 })
    state.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' }, runId: 'origin' }, 1)
    state.applySnapshot(snapshot([{
      id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running', toolCallId: 'c1'
    }], 6), 6, bridge(1))
    expect(state.task('tool:c1')).toBeUndefined()
    expect(state.task('r', 'a1')).toMatchObject({
      observedAt: 1, lastEvidenceAt: 6, startedRunId: 'origin', toolCallId: 'c1', state: 'running'
    })

    const viaEvent = new PiTaskState()
    viaEvent.applyTaskEvent({ type: 'started', runId: 'r', state: 'running', label: 'worker', at: 5 })
    viaEvent.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' }, runId: 'origin' }, 1)
    viaEvent.applyTaskEvent({
      type: 'terminal', runId: 'r', attemptId: 'a1', toolCallId: 'c1', state: 'complete', at: 6
    })
    expect(viaEvent.task('r', 'a1')).toMatchObject({ observedAt: 1, lastEvidenceAt: 6, state: 'complete' })

    const viaReceipt = new PiTaskState()
    viaReceipt.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', state: 'running', label: 'worker', at: 5 })
    viaReceipt.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' }, runId: 'origin' }, 1)
    viaReceipt.applyToolResult({
      toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'r', attemptId: 'a1', status: 'running' }
    }, 6)
    expect(viaReceipt.task('r', 'a1')).toMatchObject({ observedAt: 1, lastEvidenceAt: 6, toolCallId: 'c1' })
  })

  it('keeps state evidence time when a delayed tool start only links its launching run', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({
      type: 'terminal', runId: 'r', attemptId: 'a1', toolCallId: 'c1', state: 'complete', label: 'worker', at: 200
    })
    state.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' }, runId: 'origin' }, 250)
    expect(state.task('r', 'a1')).toMatchObject({
      startedRunId: 'origin', state: 'complete', lastEvidenceAt: 200
    })
    const fresh = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 220,
      runs: [{
        id: 'r', attemptId: 'a1', kind: 'subagent', state: 'complete', displayTitle: 'Review auth',
        modelAttempts: [{
          model: 'fixture/final', success: true,
          usage: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }
        }]
      }]
    })!
    state.applySnapshot(fresh, 220, {
      source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' },
      omissionCutoffAt: 220, instanceId: 'i1'
    })
    expect(state.task('r', 'a1')).toMatchObject({
      state: 'complete', label: 'Review auth', usageCoverage: 'complete',
      lastEvidenceAt: 220, startedRunId: 'origin'
    })
    const after = state.snapshot()
    state.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' }, runId: 'origin' }, 250)
    expect(state.snapshot()).toEqual(after)
  })

  it('does not attach an attemptless parent receipt to a same-run child task', () => {
    const state = new PiTaskState()
    state.applyToolResult({
      toolCallId: 'c1', tool: 'subagent',
      details: { results: [{ asyncId: 'r', id: 'c', status: 'running' }] }
    }, 10)
    expect(state.task('r', 'c')).toMatchObject({ runId: 'r', attemptId: 'c', childId: 'c', state: 'running' })
    const parentReceipt = {
      toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'r', status: 'complete' }
    }
    state.applyToolResult(parentReceipt, 20)
    expect(state.task('r', 'c')).toMatchObject({ state: 'running', evidence: 'confirmed', lastEvidenceAt: 10 })
    expect(state.task('r', 'r')).toMatchObject({
      runId: 'r', attemptId: 'r', state: 'complete', evidence: 'confirmed'
    })
    expect(state.snapshot().tasks).toHaveLength(2)
    const after = state.snapshot()
    expect(state.applyToolResult(parentReceipt, 20)).toBeUndefined()
    expect(state.snapshot()).toEqual(after)

    const nested = new PiTaskState()
    nested.applySnapshot(snapshot([{
      id: 'wf', kind: 'workflow', label: 'workflow', state: 'running',
      children: [{ id: 'wf', kind: 'step', childId: 'wf-scout', label: 'scout', state: 'running' }]
    }], 1), 1, bridge(1))
    nested.applyToolResult({
      toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'wf', status: 'complete' }
    }, 20)
    expect(nested.task('wf', 'wf-scout')).toMatchObject({ state: 'running', evidence: 'confirmed' })
    expect(nested.task('wf', 'wf')).toMatchObject({ state: 'complete', kind: 'workflow' })
    expect(nested.snapshot().tasks).toHaveLength(2)

    const selfChild = new PiTaskState()
    selfChild.applySnapshot(snapshot([{
      id: 'p', kind: 'workflow', label: 'workflow', state: 'running',
      children: [{ id: 'r', childId: 'r', kind: 'step', label: 'scout', state: 'running' }]
    }], 1), 1, bridge(1))
    expect(selfChild.task('r', 'r')).toMatchObject({ parentId: 'p', childId: 'r', kind: 'step', state: 'running' })
    expect(selfChild.applyToolResult({
      toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'r', status: 'complete' }
    }, 20)).toBeUndefined()
    expect(selfChild.task('r', 'r')).toMatchObject({
      parentId: 'p', childId: 'r', kind: 'step', state: 'running', evidence: 'confirmed'
    })
    expect(selfChild.snapshot().tasks).toHaveLength(2)
  })

  it('keeps a parent synthetic row when a nested event shares the run id and kind', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'p', kind: 'subagent', label: 'parent', at: 1 })
    state.applyTaskEvent({
      type: 'started', runId: 'p', attemptId: 'c1', parentId: 'p', kind: 'subagent', label: 'child', at: 2
    })
    expect(state.task('p', 'p')).toMatchObject({ runId: 'p', attemptId: 'p', label: 'parent', state: 'running' })
    expect(state.task('p', 'c1')).toMatchObject({ runId: 'p', attemptId: 'c1', parentId: 'p', label: 'child' })
    expect(state.task('p', 'p')?.parentId).toBeUndefined()
    expect(state.snapshot().tasks).toHaveLength(2)
  })

  it('does not rewrite identity links when a stale or rejected receipt is refused', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([{
      id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'complete'
    }], 200), 200, bridge(1))
    state.applyTaskEvent({
      type: 'started', runId: 's', attemptId: 'b1', kind: 'subagent', label: 'other', state: 'complete', at: 200
    })
    const staleReceipt = {
      toolCallId: 'c1', tool: 'subagent',
      details: { asyncId: 'r', attemptId: 'a1', status: 'complete', parentWorkflowRunId: 'p1' }
    }
    state.applyToolResult(staleReceipt, 100)
    expect(state.task('r', 'a1')).toMatchObject({
      state: 'complete', label: 'worker', toolCallId: 'c1', lastEvidenceAt: 200
    })
    expect(state.task('r', 'a1')?.parentId).toBeUndefined()
    expect(state.task('r', 'a1')?.childId).toBeUndefined()
    const afterStale = state.snapshot()
    expect(state.applyToolResult(staleReceipt, 100)).toBeUndefined()
    expect(state.snapshot()).toEqual(afterStale)

    state.applyToolResult({
      toolCallId: 'c2', tool: 'subagent',
      details: { results: [{ asyncId: 's', attemptId: 'b1', id: 'c2', status: 'running', agent: 'late' }] }
    }, 300)
    expect(state.task('s', 'b1')).toMatchObject({
      state: 'complete', label: 'other', toolCallId: 'c2', lastEvidenceAt: 200
    })
    expect(state.task('s', 'b1')?.parentId).toBeUndefined()
    expect(state.task('s', 'b1')?.childId).toBeUndefined()
  })
})

describe('Pi task state identity hierarchy and source cleaning regressions', () => {
  const bridge = (bridgeRevision: number, complete = true) => ({
    source: 'bridge' as const, complete, bridgeRevision, scope: { kind: 'session' as const }, instanceId: 'i1'
  })

  it('keeps a flat named child and its parent workflow in either order', () => {
    const child = { id: 'parent', kind: 'step' as const, label: 'scout', state: 'running' as const, childId: 'wf-scout' }
    const parent = { id: 'parent', kind: 'workflow' as const, label: 'workflow', state: 'running' as const }
    const parentFirst = new PiTaskState()
    parentFirst.applySnapshot(snapshot([parent], 1), 1, bridge(1))
    parentFirst.applySnapshot(snapshot([child], 2), 2, bridge(2))
    const childFirst = new PiTaskState()
    childFirst.applySnapshot(snapshot([child], 1), 1, bridge(1))
    childFirst.applySnapshot(snapshot([parent], 2), 2, bridge(2))
    const sameSnapshot = new PiTaskState()
    sameSnapshot.applySnapshot(snapshot([child, parent], 1), 1, bridge(1))
    const widgetChildFirst = new PiTaskState()
    widgetChildFirst.applySnapshot(snapshot([child], 1), 1, { source: 'widget', scope: { kind: 'session' } })
    widgetChildFirst.applySnapshot(snapshot([parent], 2), 2, { source: 'widget', scope: { kind: 'session' } })
    for (const [name, state] of [
      ['parent-first', parentFirst], ['child-first', childFirst],
      ['same-snapshot', sameSnapshot], ['widget-child-first', widgetChildFirst]
    ] as const) {
      expect(state.task('parent', 'parent'), name).toMatchObject({
        kind: 'workflow', state: 'running', label: 'workflow'
      })
      expect(state.task('parent', 'parent')?.childId, name).toBeUndefined()
      expect(state.task('parent', 'wf-scout'), name).toMatchObject({
        kind: 'step', state: 'running', label: 'scout', childId: 'wf-scout'
      })
      expect(state.snapshot().tasks, name).toHaveLength(2)
    }
  })

  it('resolves real protocol flat, nested and receipt rows in every order and source', () => {
    const parentRow = {
      id: '22222222-2222-4222-8222-222222222222', attemptId: 'attempt-parent',
      kind: 'workflow' as const, label: 'Recon', state: 'running' as const
    }
    const childRow = {
      id: '22222222-2222-4222-8222-222222222222', attemptId: 'attempt-step',
      kind: 'step' as const, label: 'Recon', state: 'running' as const,
      parentId: '22222222-2222-4222-8222-222222222222', childId: 'wf-scout'
    }
    for (const [name, source] of [['bridge', 'bridge'], ['widget', 'widget']] as const) {
      for (const order of [[parentRow, childRow], [childRow, parentRow]] as const) {
        const state = new PiTaskState()
        const options = source === 'bridge'
          ? bridge(1)
          : { source: 'widget' as const, scope: { kind: 'session' as const } }
        state.applySnapshot(snapshot([...order], 1), 1, options)
        const reversed = source === 'bridge'
          ? bridge(2)
          : { source: 'widget' as const, scope: { kind: 'session' as const } }
        state.applySnapshot(snapshot([...order].reverse(), 2), 2, reversed)
        expect(state.task('22222222-2222-4222-8222-222222222222', 'attempt-parent'), name).toMatchObject({
          kind: 'workflow', state: 'running'
        })
        expect(state.task('22222222-2222-4222-8222-222222222222', 'attempt-step'), name).toMatchObject({
          kind: 'step', parentId: '22222222-2222-4222-8222-222222222222',
          childId: 'wf-scout', state: 'running'
        })
        expect(state.snapshot().tasks, name).toHaveLength(2)
      }
    }
    const nested = new PiTaskState()
    nested.applySnapshot(snapshot([{
      ...parentRow,
      children: [{
        id: '22222222-2222-4222-8222-222222222222', attemptId: 'attempt-step', kind: 'step',
        label: 'Recon', state: 'running', parentId: '22222222-2222-4222-8222-222222222222', childId: 'wf-scout'
      }]
    }], 1), 1, bridge(1))
    expect(nested.task('22222222-2222-4222-8222-222222222222', 'attempt-parent')).toMatchObject({ kind: 'workflow' })
    expect(nested.task('22222222-2222-4222-8222-222222222222', 'attempt-step')).toMatchObject({
      kind: 'step', parentId: '22222222-2222-4222-8222-222222222222', childId: 'wf-scout'
    })
    expect(nested.snapshot().tasks).toHaveLength(2)
  })

  it('keeps a parentless named child and a parent row in either event order', () => {
    for (const order of [['child', 'parent'], ['parent', 'child']] as const) {
      const state = new PiTaskState()
      const ops = {
        child: () => state.applyTaskEvent({
          type: 'started', runId: 'x', childId: 'c-keep', label: 'keep', at: 5
        }),
        parent: () => state.applyTaskEvent({
          type: 'started', runId: 'x', label: 'parent', at: 6
        })
      }
      for (const name of order) ops[name]()
      expect(state.task('x', 'x'), order.join(' -> ')).toMatchObject({ label: 'parent', state: 'running' })
      expect(state.task('x', 'c-keep'), order.join(' -> ')).toMatchObject({
        childId: 'c-keep', label: 'keep', state: 'running'
      })
      expect(state.snapshot().tasks, order.join(' -> ')).toHaveLength(2)
    }
  })

  it('records a distinct parentless child event and consumes the matching launch row', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'x', childId: 'c-keep', label: 'keep', at: 5 })
    state.applyToolStart({
      toolCallId: 'call-1', tool: 'subagent', input: { description: 'worker' }
    }, 6)
    state.applyTaskEvent({
      type: 'terminal', runId: 'x', childId: 'c-other', toolCallId: 'call-1', state: 'complete', at: 7
    })
    expect(state.task('x', 'c-keep')).toMatchObject({
      childId: 'c-keep', label: 'keep', state: 'running', lastEvidenceAt: 5
    })
    expect(state.task('x', 'c-keep')?.toolCallId).toBeUndefined()
    expect(state.task('tool:call-1')).toBeUndefined()
    expect(state.task('x', 'c-other')).toMatchObject({
      runId: 'x', attemptId: 'c-other', childId: 'c-other', toolCallId: 'call-1',
      label: 'worker', state: 'complete', evidence: 'confirmed', lastEvidenceAt: 7
    })
    expect(state.snapshot().tasks).toHaveLength(2)
  })

  it('matches and updates self-child nested placeholders against real distinct child identities', () => {
    for (const kind of ['snapshot', 'event'] as const) {
      const state = new PiTaskState()
      state.applySnapshot(snapshot([{
        id: 'p', kind: 'workflow', label: 'workflow', state: 'running',
        children: [{ id: 'r', parentId: 'p', childId: 'r', kind: 'step', label: 'scout', state: 'running' }]
      }], 1), 1, bridge(1))
      expect(state.task('r', 'r'), kind).toMatchObject({ parentId: 'p', childId: 'r', kind: 'step' })
      if (kind === 'snapshot') {
        state.applySnapshot(snapshot([{
          id: 'r', parentId: 'p', childId: 'c2', kind: 'step', label: 'scout', state: 'complete'
        }], 2), 2, bridge(2))
      } else {
        state.applyTaskEvent({
          type: 'terminal', runId: 'r', parentId: 'p', childId: 'c2', kind: 'step',
          label: 'scout', state: 'complete', at: 2
        })
      }
      expect(state.task('r', 'r'), kind).toMatchObject({ parentId: 'p', childId: 'c2', state: 'complete' })
      expect(state.snapshot().tasks, kind).toHaveLength(2)
    }
    for (const kind of ['snapshot', 'event'] as const) {
      const state = new PiTaskState()
      state.applySnapshot(snapshot([{
        id: 'p', kind: 'workflow', label: 'workflow', state: 'running',
        children: [{
          id: 'r', attemptId: 'a1', parentId: 'p', childId: 'r', kind: 'step', label: 'scout', state: 'running'
        }]
      }], 1), 1, bridge(1))
      expect(state.task('r', 'a1'), kind).toMatchObject({ parentId: 'p', childId: 'r', state: 'running' })
      if (kind === 'snapshot') {
        state.applySnapshot(snapshot([{
          id: 'r', attemptId: 'a1', parentId: 'p', childId: 'c2', kind: 'step', label: 'scout', state: 'complete'
        }], 2), 2, bridge(2))
      } else {
        state.applyTaskEvent({
          type: 'terminal', runId: 'r', attemptId: 'a1', parentId: 'p', childId: 'c2', kind: 'step',
          state: 'complete', at: 2
        })
      }
      expect(state.task('r', 'a1'), kind).toMatchObject({ parentId: 'p', childId: 'c2', state: 'complete' })
      expect(state.snapshot().tasks, kind).toHaveLength(2)
    }
  })

  it('keeps an explicit child identity when later evidence carries only a self-child placeholder or none', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([{
      id: 'p', kind: 'workflow', label: 'workflow', state: 'running',
      children: [{
        id: 'r', attemptId: 'a1', parentId: 'p', childId: 'c2', kind: 'step', label: 'scout', state: 'running'
      }]
    }], 1), 1, bridge(1))
    expect(state.task('r', 'a1')).toMatchObject({ parentId: 'p', childId: 'c2', state: 'running' })
    state.applyTaskEvent({
      type: 'started', runId: 'r', attemptId: 'a1', parentId: 'p', childId: 'r', kind: 'step',
      label: 'stale placeholder', state: 'paused', at: 2
    })
    state.applyTaskEvent({
      type: 'started', runId: 'r', attemptId: 'a1', parentId: 'p', kind: 'step',
      label: 'no child', state: 'running', at: 3
    })
    expect(state.task('r', 'a1')).toMatchObject({
      parentId: 'p', childId: 'c2', state: 'running', evidence: 'confirmed', lastEvidenceAt: 3
    })
    expect(state.snapshot().tasks).toHaveLength(2)
  })

  it('matches a tool step receipt to a snapshot step row in either order', () => {
    for (const order of [['snapshot', 'receipt'], ['receipt', 'snapshot']] as const) {
      const state = new PiTaskState()
      const snapshotOp = () => state.applySnapshot(snapshot([{
        id: 'wf', kind: 'workflow', label: 'workflow', state: 'running',
        children: [{ id: 'wf', kind: 'step', childId: 'wf-scout', label: 'scout', state: 'running' }]
      }], 1), 1, bridge(1))
      const receiptOp = () => state.applyToolResult({
        toolCallId: 'c1', tool: 'subagent',
        details: {
          mode: 'workflow', asyncId: 'wf',
          steps: [{ id: 'wf-scout', status: 'complete', agent: 'scout' }]
        }
      }, 2)
      const ops = { snapshot: snapshotOp, receipt: receiptOp }
      for (const name of order) ops[name]()
      expect(state.task('wf', 'wf-scout'), order.join(' -> ')).toMatchObject({
        kind: 'step', parentId: 'wf', childId: 'wf-scout', state: 'complete', evidence: 'confirmed'
      })
      expect(state.task('wf', 'wf'), order.join(' -> ')).toMatchObject({
        kind: 'workflow', state: 'running'
      })
      expect(state.snapshot().tasks, order.join(' -> ')).toHaveLength(2)
    }
  })

  it('inherits the launching run through a nested parent to grandchildren across binding changes', () => {
    const nested = new PiTaskState()
    nested.applySnapshot(snapshot([{
      id: 'grand', kind: 'workflow', label: 'grand', state: 'running',
      children: [{ id: 'middle', kind: 'workflow', label: 'middle', state: 'running' }]
    }], 1), 1, { runId: 'dispatch-run' })
    nested.applySnapshot(snapshot([{
      id: 'grand', kind: 'workflow', label: 'grand', state: 'running',
      children: [{
        id: 'middle', kind: 'workflow', label: 'middle', state: 'running',
        children: [{ id: 'leaf', kind: 'step', label: 'leaf', state: 'running' }]
      }]
    }], 2), 2, { runId: 'later-run' })
    expect(nested.task('middle', 'middle')?.startedRunId).toBe('dispatch-run')
    expect(nested.task('leaf', 'leaf')?.startedRunId).toBe('dispatch-run')
    expect(nested.backgroundWork(3, 'working').tasks.find((task) => task.taskId === 'leaf')?.originRunId).toBe('dispatch-run')

    const flat = new PiTaskState()
    flat.applySnapshot(snapshot([{
      id: 'grand', kind: 'workflow', label: 'grand', state: 'running',
      children: [{ id: 'middle', kind: 'workflow', label: 'middle', state: 'running' }]
    }], 1), 1, { runId: 'dispatch-run' })
    flat.applySnapshot(snapshot([{
      id: 'leaf', kind: 'step', label: 'leaf', state: 'running', parentId: 'middle'
    }], 2), 2, { runId: 'later-run' })
    expect(flat.task('leaf', 'leaf')?.startedRunId).toBe('dispatch-run')
  })

  it('inherits startedRunId through a flat parent link when the parent row carries an explicit child id', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([{
      id: 'grand', kind: 'workflow', label: 'grand', state: 'running',
      children: [{ id: 'middle', kind: 'workflow', childId: 'wf-middle', label: 'middle', state: 'running' }]
    }], 1), 1, { runId: 'dispatch-run' })
    state.applySnapshot(snapshot([{
      id: 'leaf', kind: 'step', label: 'leaf', state: 'running', parentId: 'middle'
    }], 2), 2, { runId: 'later-run' })
    expect(state.task('middle', 'wf-middle')?.startedRunId).toBe('dispatch-run')
    expect(state.task('leaf', 'leaf')?.startedRunId).toBe('dispatch-run')
  })

  it('does not guess startedRunId from ambiguous flat parent rows', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([
      { id: 'middle', attemptId: 'a1', kind: 'workflow', label: 'middle a', state: 'running' },
      { id: 'middle', attemptId: 'a2', kind: 'workflow', label: 'middle b', state: 'running' }
    ], 1), 1, { runId: 'dispatch-run' })
    state.applySnapshot(snapshot([{
      id: 'leaf', kind: 'step', label: 'leaf', state: 'running', parentId: 'middle'
    }], 2), 2, { runId: 'later-run' })
    expect(state.task('leaf', 'leaf')?.startedRunId).toBe('later-run')
  })

  it('accepts scoped snapshots matched by childId or nested children without admitting siblings', () => {
    const nested = new PiTaskState()
    const nestedResult = nested.applySnapshot(snapshot([{
      id: 'grand', kind: 'workflow', label: 'grand', state: 'running',
      children: [
        { id: 'middle', kind: 'step', label: 'middle', state: 'running', parentId: 'grand' },
        { id: 'sibling', kind: 'step', label: 'sibling', state: 'running', parentId: 'grand' }
      ]
    }], 1), 1, { source: 'bridge', complete: true, scope: { kind: 'task', runId: 'middle' } })
    expect(nestedResult).toBeDefined()
    expect(nested.task('middle', 'middle')).toMatchObject({ state: 'running', evidence: 'confirmed' })
    expect(nested.task('sibling', 'sibling')).toBeUndefined()

    const named = new PiTaskState()
    const namedResult = named.applySnapshot(snapshot([{
      id: 'container', childId: 'target', kind: 'subagent', label: 'target', state: 'complete'
    }], 1), 1, { source: 'bridge', complete: true, scope: { kind: 'task', runId: 'target' } })
    expect(namedResult).toBeDefined()
    expect(named.task('container', 'target')).toMatchObject({ state: 'complete', childId: 'target' })
  })

  it('rejects an overlong identity rather than attaching it to a valid prefix', () => {
    const runId = 'r'.repeat(256)
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId, attemptId: 'one', at: 1 })
    state.applyTaskEvent({ type: 'terminal', runId: runId + 'other', attemptId: 'one', state: 'complete', at: 2 })
    expect(state.task(runId, 'one')?.state).toBe('running')
  })

  it('trims tool-evidence parent links and refuses links that would alias another workflow', () => {
    const longParent = '  ' + 'p'.repeat(400) + '  '
    const state = new PiTaskState()
    state.applyToolResult({
      toolCallId: 'c1', tool: 'subagent',
      details: { asyncId: 'r', parentWorkflowRunId: longParent, status: 'running', agent: 'scout' }
    }, 10)
    expect(state.task('r', 'r')).toBeUndefined()
    state.applyToolResult({
      toolCallId: 'c2', tool: 'subagent',
      details: { asyncId: 'r', parentWorkflowRunId: '  ' + 'p'.repeat(256) + '  ', status: 'running', agent: 'scout' }
    }, 11)
    expect(state.task('r', 'r')?.parentId).toBe('p'.repeat(256))
    expect(state.task('r', 'r')?.runId).toBe('r')
    expect(JSON.stringify(state.wire('s'))).not.toContain('p'.repeat(257))

    const steps = new PiTaskState()
    steps.applyToolResult({
      toolCallId: 'c2', tool: 'subagent',
      details: { asyncId: '  r  ', steps: [{ id: ' s1 ', status: 'complete', agent: 'scout' }] }
    }, 11)
    expect(steps.task('r', 's1')).toMatchObject({
      runId: 'r', attemptId: 's1', childId: 's1', parentId: 'r', kind: 'step', state: 'complete'
    })
    expect(steps.task('r', '  r  ')).toBeUndefined()
  })

  it('does not promote a root row into a nested child attempt when the event names another parent', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', kind: 'subagent', label: 'root', at: 1 })
    state.applyTaskEvent({
      type: 'started', runId: 'r', attemptId: 'a1', parentId: 'p', kind: 'subagent', label: 'child', at: 2
    })
    expect(state.task('r', 'r')).toMatchObject({
      runId: 'r', attemptId: 'r', label: 'root', state: 'running'
    })
    expect(state.task('r', 'r')?.parentId).toBeUndefined()
    expect(state.task('r', 'a1')).toMatchObject({
      runId: 'r', attemptId: 'a1', parentId: 'p', label: 'child', state: 'running'
    })
    expect(state.snapshot().tasks).toHaveLength(2)
  })
})

describe('Pi task state kind authority and delayed launch titles', () => {
  it('upgrades an omitted-kind synthetic workflow row when a workflow receipt names its attempt', () => {
    const state = new PiTaskState()
    const parsed = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 1,
      runs: [{ id: 'run', state: 'running', label: 'worker' }]
    })!
    state.applySnapshot(parsed, 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(state.task('run', 'run')).toBeDefined()
    state.applyToolResult({
      toolCallId: 'c1', tool: 'subagent',
      details: { mode: 'workflow', asyncId: 'run', attemptId: 'a1', status: 'running', agent: 'workflow' }
    }, 2)
    expect(state.task('run', 'run')).toBeUndefined()
    expect(state.task('run', 'a1')).toMatchObject({ kind: 'workflow', state: 'running' })
    expect(state.snapshot().tasks).toHaveLength(1)
  })

  it('resolves omitted-kind events and workflow receipts to one row in either order', () => {
    const receiptFirst = new PiTaskState()
    receiptFirst.applyToolResult({
      toolCallId: 'c1', tool: 'subagent',
      details: { mode: 'workflow', asyncId: 'run', attemptId: 'a1', status: 'running' }
    }, 1)
    receiptFirst.applyTaskEvent({ type: 'started', runId: 'run', state: 'running', label: 'worker', at: 2 })
    expect(receiptFirst.task('run', 'a1')).toMatchObject({ kind: 'workflow', state: 'running' })
    expect(receiptFirst.snapshot().tasks).toHaveLength(1)

    const eventFirst = new PiTaskState()
    eventFirst.applyTaskEvent({ type: 'started', runId: 'run', state: 'running', label: 'worker', at: 1 })
    eventFirst.applyToolResult({
      toolCallId: 'c1', tool: 'subagent',
      details: { mode: 'workflow', asyncId: 'run', attemptId: 'a1', status: 'running' }
    }, 2)
    expect(eventFirst.task('run', 'run')).toBeUndefined()
    expect(eventFirst.task('run', 'a1')).toMatchObject({ kind: 'workflow', state: 'running' })
    expect(eventFirst.snapshot().tasks).toHaveLength(1)
  })

  it('keeps an explicit kind contradiction separate when promoting a synthetic row', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([{
      id: 'run', attemptId: 'run', kind: 'subagent', label: 'synthetic', state: 'running'
    }], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applyToolResult({
      toolCallId: 'c1', tool: 'subagent',
      details: { mode: 'workflow', asyncId: 'run', attemptId: 'a1', status: 'running' }
    }, 2)
    expect(state.task('run', 'run')).toMatchObject({ kind: 'subagent', state: 'running' })
    expect(state.task('run', 'a1')).toMatchObject({ kind: 'workflow' })
    expect(state.snapshot().tasks).toHaveLength(2)
  })

  it('applies a delayed launch title to a task already linked by toolCallId', () => {
    const fromSnapshot = new PiTaskState()
    fromSnapshot.applySnapshot(snapshot([{
      id: 'run', attemptId: 'a1', kind: 'subagent', label: '', labelRank: 0,
      state: 'running', toolCallId: 'c1'
    }], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(fromSnapshot.task('run', 'a1')?.label).toBe('subagent 1')
    fromSnapshot.applyToolStart({
      toolCallId: 'c1', tool: 'subagent', input: { description: 'worker A' }, runId: 'origin'
    }, 2)
    expect(fromSnapshot.task('run', 'a1')).toMatchObject({
      label: 'worker A', startedRunId: 'origin', state: 'running', lastEvidenceAt: 1
    })

    const fromReceipt = new PiTaskState()
    fromReceipt.applyToolResult({
      toolCallId: 'c1', tool: 'subagent',
      details: { asyncId: 'run', attemptId: 'a1', status: 'running' }
    }, 1)
    expect(fromReceipt.task('run', 'a1')?.label).toBe('subagent 1')
    fromReceipt.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: { agent: 'scout' } }, 5)
    expect(fromReceipt.task('run', 'a1')).toMatchObject({ label: 'scout' })

    const existing = new PiTaskState()
    existing.applyTaskEvent({
      type: 'started', runId: 'run', attemptId: 'a1', toolCallId: 'c1', label: 'scout', at: 1
    })
    existing.applyToolStart({
      toolCallId: 'c1', tool: 'subagent', input: { description: 'raw description' }, runId: 'origin'
    }, 2)
    expect(existing.task('run', 'a1')).toMatchObject({ label: 'scout', startedRunId: 'origin' })
  })

  it('matches an attemptless event that omits kind to an existing workflow or step row', () => {
    const workflow = new PiTaskState()
    workflow.applySnapshot(snapshot([{
      id: 'run', kind: 'workflow', label: 'workflow', state: 'running'
    }], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    workflow.applyTaskEvent({ type: 'complete', runId: 'run', state: 'complete', at: 2 })
    expect(workflow.task('run', 'run')).toMatchObject({ kind: 'workflow', state: 'complete' })
    expect(workflow.snapshot().tasks).toHaveLength(1)

    const step = new PiTaskState()
    step.applySnapshot(snapshot([{
      id: 'run', kind: 'workflow', label: 'workflow', state: 'running',
      children: [{ id: 'run', kind: 'step', childId: 'wf-step', label: 'scout', state: 'running' }]
    }], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    step.applyTaskEvent({ type: 'complete', runId: 'run', childId: 'wf-step', state: 'complete', at: 2 })
    expect(step.task('run', 'wf-step')).toMatchObject({ kind: 'step', state: 'complete' })
    expect(step.snapshot().tasks).toHaveLength(2)

    const reverse = new PiTaskState()
    reverse.applyTaskEvent({ type: 'started', runId: 'run', state: 'running', at: 1 })
    reverse.applySnapshot(snapshot([{
      id: 'run', kind: 'workflow', label: 'workflow', state: 'complete'
    }], 2), 2, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(reverse.task('run', 'run')).toMatchObject({ kind: 'workflow', state: 'complete' })
    expect(reverse.snapshot().tasks).toHaveLength(1)
  })

  it('keeps an explicit kind mismatch as a conflict for attemptless events', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([{
      id: 'run', kind: 'workflow', label: 'workflow', state: 'running'
    }], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applyTaskEvent({ type: 'terminal', runId: 'run', kind: 'step', state: 'complete', at: 2 })
    expect(state.task('run', 'run')).toMatchObject({ kind: 'workflow', state: 'running' })
    expect(state.snapshot().tasks).toHaveLength(1)
  })

  it('upgrades a parentless named child under a shared parent run id to its real attempt', () => {
    for (const mode of ['event', 'snapshot'] as const) {
      const state = new PiTaskState()
      state.applyTaskEvent({
        type: 'started', runId: 'parent', childId: 'wf-scout', kind: 'step', label: 'scout', at: 1
      })
      expect(state.task('parent', 'wf-scout')).toMatchObject({ childId: 'wf-scout', kind: 'step' })
      if (mode === 'event') {
        state.applyTaskEvent({
          type: 'terminal', runId: 'parent', attemptId: 'step1', parentId: 'parent', childId: 'wf-scout',
          kind: 'step', label: 'scout', state: 'complete', at: 2
        })
      } else {
        state.applySnapshot(snapshot([{
          id: 'parent', kind: 'workflow', label: 'workflow', state: 'running',
          children: [{
            id: 'parent', attemptId: 'step1', parentId: 'parent', childId: 'wf-scout',
            kind: 'step', label: 'scout', state: 'complete'
          }]
        }], 2), 2, { source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' } })
      }
      expect(state.task('parent', 'step1'), mode).toMatchObject({
        parentId: 'parent', childId: 'wf-scout', kind: 'step', state: 'complete'
      })
      expect(state.task('parent', 'wf-scout'), mode).toBeUndefined()
      expect(state.snapshot().tasks, mode).toHaveLength(mode === 'snapshot' ? 2 : 1)
    }

    const root = new PiTaskState()
    root.applyTaskEvent({ type: 'started', runId: 'parent', kind: 'workflow', label: 'workflow', at: 1 })
    root.applyTaskEvent({
      type: 'terminal', runId: 'parent', attemptId: 'step1', parentId: 'parent',
      kind: 'step', label: 'scout', state: 'complete', at: 2
    })
    expect(root.task('parent', 'parent')).toMatchObject({ kind: 'workflow', state: 'running' })
    expect(root.task('parent', 'step1')).toMatchObject({ parentId: 'parent', kind: 'step', state: 'complete' })
    expect(root.snapshot().tasks).toHaveLength(2)
  })

  it('promotes a self-child workflow placeholder when named child evidence shares the parent run id', () => {
    for (const mode of ['event', 'snapshot'] as const) {
      const state = new PiTaskState()
      state.applySnapshot(snapshot([{
        id: 'wf', kind: 'workflow', label: 'workflow', state: 'running',
        children: [{ id: 'wf', attemptId: 'step-attempt', kind: 'step', label: 'scout', state: 'running' }]
      }], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
      expect(state.task('wf', 'wf'), mode).toMatchObject({ kind: 'workflow', label: 'workflow', state: 'running' })
      expect(state.task('wf', 'wf')?.parentId, mode).toBeUndefined()
      expect(state.task('wf', 'step-attempt'), mode).toMatchObject({
        parentId: 'wf', kind: 'step', childId: 'wf', state: 'running'
      })
      if (mode === 'event') {
        state.applyTaskEvent({
          type: 'terminal', runId: 'wf', parentId: 'wf', childId: 'wf-scout',
          kind: 'step', label: 'scout', state: 'complete', at: 2
        })
      } else {
        state.applySnapshot(snapshot([
          { id: 'wf', kind: 'workflow', label: 'workflow', state: 'running' },
          { id: 'wf', parentId: 'wf', childId: 'wf-scout', kind: 'step', label: 'scout', state: 'complete' }
        ], 2), 2, { source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' } })
      }
      const child = state.task('wf', 'step-attempt')
      expect(child, mode).toMatchObject({
        parentId: 'wf', childId: 'wf-scout', kind: 'step', state: 'complete', evidence: 'confirmed'
      })
      expect(state.task('wf', 'wf-scout'), mode).toBeUndefined()
      expect(state.task('wf', 'wf'), mode).toMatchObject({
        runId: 'wf', kind: 'workflow', label: 'workflow', state: 'running', evidence: 'confirmed'
      })
      expect(state.task('wf', 'wf')?.parentId, mode).toBeUndefined()
      expect(state.task('wf', 'wf')?.childId, mode).toBeUndefined()
      expect(state.snapshot().tasks, mode).toHaveLength(2)
    }
  })

  it('does not merge parallel shared-run child placeholders when named child evidence is ambiguous', () => {
    for (const mode of ['event', 'snapshot'] as const) {
      const state = new PiTaskState()
      state.applySnapshot(snapshot([{
        id: 'wf', kind: 'workflow', label: 'workflow', state: 'running',
        children: [
          { id: 'wf', attemptId: 'step-a', kind: 'step', label: 'scout', state: 'running' },
          { id: 'wf', attemptId: 'step-b', kind: 'step', label: 'scout', state: 'running' }
        ]
      }], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
      if (mode === 'event') {
        state.applyTaskEvent({
          type: 'terminal', runId: 'wf', parentId: 'wf', childId: 'wf-scout',
          kind: 'step', label: 'scout', state: 'complete', at: 2
        })
      } else {
        state.applySnapshot(snapshot([
          { id: 'wf', kind: 'workflow', label: 'workflow', state: 'running' },
          { id: 'wf', parentId: 'wf', childId: 'wf-scout', kind: 'step', label: 'scout', state: 'complete' }
        ], 2), 2, { source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' } })
      }
      expect(state.task('wf', 'step-a'), mode).toMatchObject({
        parentId: 'wf', childId: 'wf', state: 'running', lastEvidenceAt: 1
      })
      expect(state.task('wf', 'step-b'), mode).toMatchObject({
        parentId: 'wf', childId: 'wf', state: 'running', lastEvidenceAt: 1
      })
      expect(state.task('wf', 'wf-scout'), mode).toBeUndefined()
      expect(state.task('wf', 'wf'), mode).toMatchObject({
        kind: 'workflow', state: 'running', evidence: 'confirmed'
      })
      expect(state.snapshot().tasks, mode).toHaveLength(3)
    }
  })

  it('does not adopt a shared-run child placeholder owned by another parent', () => {
    for (const mode of ['event', 'snapshot'] as const) {
      const state = new PiTaskState()
      state.applySnapshot(snapshot([{
        id: 'wf', kind: 'workflow', label: 'workflow', state: 'running',
        children: [{ id: 'wf', attemptId: 'step-attempt', kind: 'step', label: 'scout', state: 'running' }]
      }], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
      if (mode === 'event') {
        state.applyTaskEvent({
          type: 'terminal', runId: 'wf', parentId: 'other', childId: 'wf-scout',
          kind: 'step', label: 'scout', state: 'complete', at: 2
        })
      } else {
        state.applySnapshot(snapshot([
          { id: 'wf', kind: 'workflow', label: 'workflow', state: 'running' },
          { id: 'wf', parentId: 'other', childId: 'wf-scout', kind: 'step', label: 'scout', state: 'complete' }
        ], 2), 2, { source: 'bridge', complete: false, bridgeRevision: 2, scope: { kind: 'session' } })
      }
      expect(state.task('wf', 'step-attempt'), mode).toMatchObject({
        parentId: 'wf', childId: 'wf', state: 'running', lastEvidenceAt: 1
      })
      expect(state.task('wf', 'wf-scout'), mode).toMatchObject({
        parentId: 'other', childId: 'wf-scout', state: 'complete'
      })
      expect(state.task('wf', 'wf'), mode).toMatchObject({ kind: 'workflow', state: 'running' })
      expect(state.snapshot().tasks, mode).toHaveLength(3)
    }
  })

  it('keeps a provisional default subagent kind inferred through adoption and receipt upgrades', () => {
    const viaSnapshot = new PiTaskState()
    viaSnapshot.applyToolStart({
      toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' }, runId: 'origin'
    }, 1)
    viaSnapshot.applySnapshot({
      generatedAt: 2,
      runs: [{
        id: 'r', attemptId: 'a1', kind: 'subagent', kindExplicit: false, label: 'worker', labelRank: 1,
        state: 'running', toolCallId: 'c1'
      }],
      omittedRuns: 0
    }, 2, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(viaSnapshot.task('r', 'a1')).toMatchObject({
      kind: 'subagent', toolCallId: 'c1', startedRunId: 'origin'
    })
    expect(viaSnapshot.task('tool:c1')).toBeUndefined()
    viaSnapshot.applyTaskEvent({
      type: 'terminal', runId: 'r', kind: 'workflow', label: 'workflow', state: 'complete', at: 3
    })
    expect(viaSnapshot.task('r', 'a1')).toMatchObject({ kind: 'workflow', state: 'complete' })
    expect(viaSnapshot.task('r', 'r')).toBeUndefined()
    expect(viaSnapshot.snapshot().tasks).toHaveLength(1)

    const viaEvent = new PiTaskState()
    viaEvent.applyToolStart({
      toolCallId: 'c2', tool: 'subagent', input: { description: 'worker' }, runId: 'origin'
    }, 1)
    viaEvent.applyTaskEvent({
      type: 'started', runId: 'r', attemptId: 'a1', toolCallId: 'c2', state: 'running', at: 2
    })
    expect(viaEvent.task('r', 'a1')).toMatchObject({ kind: 'subagent', toolCallId: 'c2' })
    viaEvent.applyToolResult({
      toolCallId: 'c2', tool: 'subagent',
      details: { results: [{ id: 'r', asyncId: 'r', attemptId: 'a1', kind: 'workflow', status: 'running' }] }
    }, 3)
    expect(viaEvent.task('r', 'a1')).toMatchObject({ kind: 'workflow', state: 'running' })
    expect(viaEvent.task('r', 'r')).toBeUndefined()
    expect(viaEvent.snapshot().tasks).toHaveLength(1)

    const explicit = new PiTaskState()
    explicit.applyToolStart({
      toolCallId: 'c3', tool: 'subagent', input: { description: 'worker' }
    }, 1)
    explicit.applySnapshot({
      generatedAt: 2,
      runs: [{ id: 'r', kind: 'workflow', kindExplicit: true, label: 'workflow', state: 'running', toolCallId: 'c3' }],
      omittedRuns: 0
    }, 2, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(explicit.task('r', 'r')).toMatchObject({ kind: 'workflow' })
    explicit.applyTaskEvent({ type: 'terminal', runId: 'r', kind: 'subagent', state: 'complete', at: 3 })
    expect(explicit.task('r', 'r')).toMatchObject({ kind: 'workflow', state: 'running' })
    expect(explicit.snapshot().tasks).toHaveLength(1)
  })

  it('does not relocate a newer synthetic task to the attempt named by a stale event', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', state: 'running', label: 'worker', at: 100 })
    expect(state.task('r', 'r')).toMatchObject({ state: 'running', lastEvidenceAt: 100 })
    const before = state.revision
    state.applyTaskEvent({
      type: 'terminal', runId: 'r', attemptId: 'a-old', state: 'complete', label: 'worker', at: 90
    })
    expect(state.task('r', 'r')).toMatchObject({ state: 'running', label: 'worker', lastEvidenceAt: 100 })
    expect(state.task('r', 'a-old')).toBeUndefined()
    expect(state.snapshot().tasks).toHaveLength(1)
    expect(state.revision).toBe(before)
    state.applyTaskEvent({
      type: 'terminal', runId: 'r', attemptId: 'a-new', state: 'complete', label: 'worker', at: 120
    })
    expect(state.task('r', 'a-new')).toMatchObject({ state: 'complete', lastEvidenceAt: 120 })
    expect(state.task('r', 'r')).toBeUndefined()
    expect(state.snapshot().tasks).toHaveLength(1)
  })

  it('does not adopt a newer provisional launch for a stale task event', () => {
    const state = new PiTaskState()
    state.applyToolStart({
      toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' }, runId: 'origin'
    }, 105)
    state.applyTaskEvent({
      type: 'terminal', runId: 'r', attemptId: 'a-old', toolCallId: 'c1', state: 'complete', at: 90
    })
    expect(state.task('tool:c1')).toMatchObject({ state: 'running', lastEvidenceAt: 105 })
    expect(state.task('r', 'a-old')).toBeUndefined()
    expect(state.snapshot().tasks).toHaveLength(1)
    state.applyTaskEvent({
      type: 'started', runId: 'r', attemptId: 'a1', toolCallId: 'c1', state: 'running', at: 110
    })
    expect(state.task('r', 'a1')).toMatchObject({ startedRunId: 'origin', toolCallId: 'c1' })
    expect(state.task('tool:c1')).toBeUndefined()
    expect(state.snapshot().tasks).toHaveLength(1)
  })

  it('leaves a newer synthetic row and its provisional launch untouched by a stale receipt', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', state: 'running', label: 'newer', at: 200 })
    state.applyToolStart({
      toolCallId: 'c1', tool: 'subagent', input: { description: 'old worker' }, runId: 'origin'
    }, 150)
    const before = state.snapshot()
    expect(state.applyToolResult({
      toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'r', attemptId: 'a-old', status: 'complete' }
    }, 100)).toBeUndefined()
    expect(state.snapshot()).toEqual(before)
    expect(state.task('r', 'r')).toMatchObject({ state: 'running', label: 'newer', lastEvidenceAt: 200 })
    expect(state.task('r', 'r')?.toolCallId).toBeUndefined()
    expect(state.task('tool:c1')).toMatchObject({ state: 'running', lastEvidenceAt: 150 })
    expect(state.task('r', 'a-old')).toBeUndefined()
    state.applyToolResult({
      toolCallId: 'c1', tool: 'subagent', details: { asyncId: 'r', attemptId: 'a-new', status: 'complete' }
    }, 220)
    expect(state.task('r', 'a-new')).toMatchObject({
      state: 'complete', toolCallId: 'c1', startedRunId: 'origin', lastEvidenceAt: 220
    })
    expect(state.task('r', 'r')).toBeUndefined()
    expect(state.snapshot().tasks).toHaveLength(1)
  })

  it('leaves a newer synthetic row and provisional launch untouched by a stale explicit attempt event', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', state: 'running', label: 'newer', at: 200 })
    state.applyToolStart({
      toolCallId: 'c1', tool: 'subagent', input: { description: 'old worker' }, runId: 'origin'
    }, 150)
    const before = state.snapshot()
    state.applyTaskEvent({
      type: 'terminal', runId: 'r', attemptId: 'a-old', toolCallId: 'c1', state: 'complete', at: 100
    })
    expect(state.snapshot()).toEqual(before)
    expect(state.task('tool:c1')).toMatchObject({ state: 'running', lastEvidenceAt: 150 })
    expect(state.task('r', 'a-old')).toBeUndefined()
  })

  it('does not rekey a newer synthetic row when a stale snapshot names its attempt', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', state: 'running', label: 'worker', at: 200 })
    const before = state.snapshot()
    const stale = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 100,
      runs: [{ id: 'r', attemptId: 'a1', kind: 'subagent', label: 'stale', state: 'complete' }]
    })!
    const result = state.applySnapshot(stale, 100, {
      source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' }, omissionCutoffAt: 100
    })
    expect(result?.accepted).toEqual([])
    expect(state.task('r', 'r')).toMatchObject({
      state: 'running', label: 'worker', lastEvidenceAt: 200
    })
    expect(state.task('r', 'a1')).toBeUndefined()
    expect(state.snapshot()).toEqual(before)
  })

  it('does not move or consume a newer provisional launch when a stale snapshot names its attempt', () => {
    const state = new PiTaskState()
    state.applyToolStart({
      toolCallId: 'c1', tool: 'subagent', input: { description: 'worker' }, runId: 'origin'
    }, 200)
    const before = state.snapshot()
    const stale = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 100,
      runs: [{ id: 'r', attemptId: 'a1', kind: 'subagent', label: 'stale', state: 'complete', toolCallId: 'c1' }]
    })!
    const result = state.applySnapshot(stale, 100, {
      source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' }, omissionCutoffAt: 100
    })
    expect(result?.accepted).toEqual([])
    expect(state.task('tool:c1')).toMatchObject({
      state: 'running', evidence: 'partial', lastEvidenceAt: 200, startedRunId: 'origin'
    })
    expect(state.task('r', 'a1')).toBeUndefined()
    expect(state.snapshot()).toEqual(before)
  })

  it('does not rekey a terminal synthetic row for a newer non-terminal snapshot attempt', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'terminal', runId: 'r', state: 'complete', label: 'worker', at: 150 })
    const before = state.snapshot()
    const running = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 200,
      runs: [{ id: 'r', attemptId: 'a1', kind: 'subagent', label: 'late', state: 'running' }]
    })!
    const result = state.applySnapshot(running, 200, {
      source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' }, omissionCutoffAt: 200
    })
    expect(result?.accepted).toEqual([])
    expect(state.task('r', 'r')).toMatchObject({
      state: 'complete', label: 'worker', lastEvidenceAt: 150
    })
    expect(state.task('r', 'a1')).toBeUndefined()
    expect(state.snapshot()).toEqual(before)
  })
})

describe('Pi task state attempt truncation, identity and title contracts', () => {
  const fullUsage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }
  const fullAttempt = (index: number) => ({ model: `fixture/m${index}`, success: true, usage: fullUsage })
  const parseRuns = (generatedAt: number, runs: Array<Record<string, unknown>>) => parseAsyncSnapshot({
    kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt, runs
  })!

  it('rejects invalid identity fields instead of joining an unrelated run or attempt', () => {
    const state = new PiTaskState()
    state.applyToolResult({ tool: 'subagent', toolCallId: 'call', details: { results: [
      { asyncId: 'a\u0000b', attemptId: 'c', status: 'running' },
      { asyncId: 'a', attemptId: 'b\u0000c', status: 'complete' },
      { asyncId: 'a', attemptId: 'b c', status: 'running' }
    ] } }, 1)
    expect(state.snapshot().tasks).toHaveLength(1)
    const malformed = { runId: 'a', attemptId: 'b\u0000c', state: 'complete' }
    const notice = state.observeNotification({
      role: 'custom', customType: 'subagent-notify', details: malformed
    }, 2)
    expect(notice).toMatchObject({ consumed: false, changed: false })
    expect(state.task('a', 'b c')).toMatchObject({ state: 'running' })
    state.applyToolResult({
      tool: 'subagent', details: { asyncId: 'a', attemptId: 'b\u0000c', status: 'complete' }
    }, 3)
    expect(state.task('a', 'b c')).toMatchObject({ state: 'running' })
  })

  it('normalizes every snapshot link before matching tool and native evidence', () => {
    const state = new PiTaskState()
    state.applyToolStart({ toolCallId: ' launch ', tool: 'subagent', runId: 'origin' }, 1)
    const snapshot = parseRuns(2, [
      { id: '  ', state: 'running' },
      { id: ' bad\u0000id ', state: 'running' },
      { id: ' worker ', attemptId: ' a1 ', parentId: ' parent ', childId: ' child ', toolCallId: ' launch ', state: 'running' }
    ])
    expect(snapshot.runs).toHaveLength(1)
    state.applySnapshot(snapshot, 2)
    expect(state.snapshot().tasks).toHaveLength(1)
    expect(state.task('worker', 'a1')).toMatchObject({
      startedRunId: 'origin', parentId: 'parent', childId: 'child', toolCallId: 'launch'
    })
    state.observeNotification({ role: 'custom', customType: 'subagent-notify', details: {
      runId: 'worker', attemptId: 'a1', childId: 'child', toolCallId: 'launch', state: 'complete'
    } }, 3)
    expect(state.task('worker', 'a1')?.state).toBe('complete')
  })

  it('does not spread a shared launch timestamp across multiple independent attempts', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r1', attemptId: 'a1', at: 40 })
    state.applyTaskEvent({ type: 'started', runId: 'r2', attemptId: 'a2', at: 60 })
    state.applyToolStart({ toolCallId: 'launch', tool: 'subagent', runId: 'origin' }, 100)
    state.applyToolResult({ tool: 'subagent', toolCallId: 'launch', details: { results: [
      { asyncId: 'r1', attemptId: 'a1', status: 'running' },
      { asyncId: 'r2', attemptId: 'a2', status: 'running' }
    ] } }, 50)
    for (const [runId, attemptId] of [['r1', 'a1'], ['r2', 'a2']]) {
      state.applyTaskEvent({ type: 'terminal', runId, attemptId, state: 'complete', at: 80 })
      expect(state.task(runId, attemptId)).toMatchObject({
        state: 'complete', lastEvidenceAt: 80, toolCallId: 'launch', startedRunId: 'origin'
      })
    }
  })

  it('prefers a usable public agent role to a lower-ranked launch description', () => {
    const state = new PiTaskState()
    const input = { description: 'legacy private description', agent: 'scout' }
    state.applyToolStart({ tool: 'subagent', toolCallId: 'new', input }, 1)
    state.applyTaskEvent({ type: 'started', runId: 'existing', toolCallId: 'linked', label: 'older label', at: 2 })
    state.applyToolStart({ tool: 'subagent', toolCallId: 'linked', input }, 3)
    expect(state.task('tool:new')?.label).toBe('scout')
    expect(state.task('existing')?.label).toBe('scout')
    expect(JSON.stringify(state.wire('s'))).not.toContain('legacy private description')
  })

  it('keeps usage coverage complete for 31 and exactly 32 attempts but partial when any attempt is dropped', () => {
    for (const count of [31, 32]) {
      const state = new PiTaskState()
      state.applyTaskEvent({
        type: 'started', runId: 'r', attemptId: 'a1', state: 'running', at: 1,
        modelAttempts: Array.from({ length: count }, (_, index) => fullAttempt(index))
      })
      expect(state.task('r', 'a1')?.usageCoverage).toBe('complete')
      expect(state.task('r', 'a1')?.modelAttempts).toHaveLength(count)
    }
    for (const count of [33, 40]) {
      const state = new PiTaskState()
      state.applyTaskEvent({
        type: 'started', runId: 'r', attemptId: 'a1', state: 'running', at: 1,
        modelAttempts: Array.from({ length: count }, (_, index) => fullAttempt(index))
      })
      expect(state.task('r', 'a1')?.usageCoverage).toBe('partial')
      expect(state.task('r', 'a1')?.modelAttempts).toHaveLength(32)
      expect(state.wire('s').tasks[0].usageCoverage).toBe('partial')
      expect(state.backgroundWork(2, 'working').tasks[0].usageCoverage).toBe('partial')
    }
    const sentinel = new PiTaskState()
    const parsed = parseRuns(1, [{
      id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running',
      modelAttempts: [...Array.from({ length: 32 }, (_, index) => fullAttempt(index)), { truncated: true }]
    }])
    sentinel.applySnapshot(parsed, 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    expect(sentinel.task('r', 'a1')).toMatchObject({ usageCoverage: 'partial' })
    expect(sentinel.task('r', 'a1')?.modelAttempts).toHaveLength(32)
  })

  it('does not let late or repeated evidence turn truncated attempts back into complete', () => {
    const state = new PiTaskState()
    const attempts = Array.from({ length: 33 }, (_, index) => fullAttempt(index))
    const build = (generatedAt: number, rows: unknown[]) => parseRuns(generatedAt, [{
      id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running', modelAttempts: rows
    }])
    state.applySnapshot(build(20, attempts), 20, {
      source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' }, instanceId: 'i'
    })
    expect(state.task('r', 'a1')).toMatchObject({ usageCoverage: 'partial' })
    expect(state.applySnapshot(build(10, attempts.slice(0, 32)), 10, {
      source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' }, instanceId: 'i'
    })).toBeUndefined()
    expect(state.task('r', 'a1')).toMatchObject({ usageCoverage: 'partial' })
    state.applyTaskEvent({
      type: 'started', runId: 'r', attemptId: 'a1', state: 'running', at: 15,
      modelAttempts: attempts.slice(0, 32)
    })
    expect(state.task('r', 'a1')).toMatchObject({ usageCoverage: 'partial' })
    expect(state.task('r', 'a1')?.modelAttempts).toHaveLength(32)
    state.applySnapshot(build(30, attempts), 30, {
      source: 'bridge', complete: true, bridgeRevision: 3, scope: { kind: 'session' }, instanceId: 'i'
    })
    expect(state.task('r', 'a1')).toMatchObject({ usageCoverage: 'partial' })
  })

  it('retains success-only attempts without inventing zero usage and marks truncated evidence partial', () => {
    expect(normalizeTaskModelAttempts([{ success: true }, { success: false }])).toEqual([
      { success: true, usageCoverage: 'unavailable' },
      { success: false, usageCoverage: 'unavailable' }
    ])
    const state = new PiTaskState()
    state.applyTaskEvent({
      type: 'started', runId: 'r', attemptId: 'a1', state: 'running', at: 1,
      modelAttempts: Array.from({ length: 33 }, (_, index) => ({ success: index % 2 === 0 }))
    })
    expect(state.task('r', 'a1')?.usageCoverage).toBe('partial')
    expect(state.task('r', 'a1')?.modelAttempts).toHaveLength(32)
    expect(state.task('r', 'a1')?.modelAttempts?.[0]).toEqual({ success: true, usageCoverage: 'unavailable' })
    expect(state.task('r', 'a1')?.modelAttempts).not.toContainEqual(expect.objectContaining({ usage: expect.anything() }))
  })

  it('keeps a self-child notification placeholder bound to the root row only', () => {
    const notice = (state: PiTaskState, details: Record<string, unknown>, at: number) =>
      state.observeNotification({ role: 'custom', customType: 'subagent-notify', details }, at)
    const childOnly = new PiTaskState()
    childOnly.applyTaskEvent({
      type: 'started', runId: 'r', attemptId: 'child1', childId: 'c1', parentId: 'p',
      kind: 'subagent', label: 'child', at: 1
    })
    expect(notice(childOnly, { runId: 'r', childId: 'r', state: 'complete' }, 2))
      .toEqual({ consumed: false, changed: false, unlinked: [{ category: 'unmatched', count: 1 }] })
    expect(childOnly.task('r', 'child1')).toMatchObject({ state: 'running', evidence: 'confirmed' })

    const both = new PiTaskState()
    both.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'root1', kind: 'workflow', label: 'root', at: 1 })
    both.applyTaskEvent({
      type: 'started', runId: 'r', attemptId: 'child1', childId: 'c1', parentId: 'p',
      kind: 'subagent', label: 'child', at: 2
    })
    expect(notice(both, { runId: 'r', childId: 'r', state: 'complete' }, 3))
      .toEqual({ consumed: true, changed: true, unlinked: [] })
    expect(both.task('r', 'root1')).toMatchObject({ state: 'complete' })
    expect(both.task('r', 'child1')).toMatchObject({ state: 'running' })
    expect(notice(both, { runId: 'r', childId: 'c1', state: 'complete' }, 4))
      .toEqual({ consumed: true, changed: true, unlinked: [] })
    expect(both.task('r', 'child1')).toMatchObject({ state: 'complete' })
  })

  it('refuses attemptless kind conflicts without creating rows, overwriting state or clearing evidence', () => {
    const state = new PiTaskState()
    state.applySnapshot(snapshot([{
      id: 'r', attemptId: 'a1', kind: 'workflow', label: 'workflow', state: 'running'
    }], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    state.applyTaskEvent({ type: 'terminal', runId: 'r', kind: 'subagent', state: 'complete', at: 2 })
    expect(state.snapshot().tasks).toHaveLength(1)
    expect(state.task('r', 'a1')).toMatchObject({ kind: 'workflow', state: 'running', evidence: 'confirmed' })
    expect(state.task('r', 'r')).toBeUndefined()

    state.applyTaskEvent({ type: 'terminal', runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'complete', at: 3 })
    expect(state.task('r', 'a1')).toMatchObject({ kind: 'workflow', state: 'running', evidence: 'confirmed' })

    const conflictingSnapshot = parseRuns(5, [{
      id: 'r', kind: 'subagent', label: 'conflict', state: 'complete'
    }])
    state.applySnapshot(conflictingSnapshot, 5, {
      source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' }
    })
    expect(state.snapshot().tasks).toHaveLength(1)
    expect(state.task('r', 'a1')).toMatchObject({ kind: 'workflow', state: 'running', evidence: 'confirmed' })
    expect(state.task('r', 'r')).toBeUndefined()

    const receipt = new PiTaskState()
    receipt.applySnapshot(snapshot([{
      id: 'r', attemptId: 'a1', kind: 'workflow', label: 'workflow', state: 'running', toolCallId: 'c1'
    }], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    receipt.applyToolResult({
      toolCallId: 'c1', tool: 'subagent',
      details: { asyncId: 'r', mode: 'subagent', status: 'complete', agent: 'other' }
    }, 2)
    expect(receipt.snapshot().tasks).toHaveLength(1)
    expect(receipt.task('r', 'a1')).toMatchObject({
      kind: 'workflow', state: 'running', evidence: 'confirmed', label: 'workflow'
    })
    expect(receipt.task('r', 'r')).toBeUndefined()

    const explicitAttempt = new PiTaskState()
    explicitAttempt.applySnapshot(snapshot([{
      id: 'r', attemptId: 'a1', kind: 'workflow', label: 'workflow', state: 'running', toolCallId: 'c1'
    }], 1), 1, { source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' } })
    explicitAttempt.applyTaskEvent({
      type: 'terminal', runId: 'r', attemptId: 'a1', kind: 'subagent', state: 'complete', at: 2
    })
    explicitAttempt.applyToolResult({
      toolCallId: 'c1', tool: 'subagent',
      details: { asyncId: 'r', attemptId: 'a1', mode: 'subagent', status: 'complete', agent: 'other' }
    }, 3)
    expect(explicitAttempt.snapshot().tasks).toHaveLength(1)
    expect(explicitAttempt.task('r', 'a1')).toMatchObject({
      kind: 'workflow', state: 'running', evidence: 'confirmed', label: 'workflow'
    })
  })

  it('shares stable ordinals between unlabeled launches and snapshots without overriding explicit titles', () => {
    const state = new PiTaskState()
    state.applyToolStart({ toolCallId: 'c1', tool: 'subagent', input: {} }, 1)
    state.applyToolStart({ toolCallId: 'c2', tool: 'subagent', input: {} }, 2)
    expect(state.task('tool:c1')?.label).toBe('subagent 1')
    expect(state.task('tool:c2')?.label).toBe('subagent 2')
    const unlabeled = (id: string, toolCallId: string, generatedAt: number) => parseRuns(generatedAt, [{
      id, attemptId: `att-${id}`, kind: 'subagent', state: 'running', label: '', toolCallId
    }])
    state.applySnapshot(unlabeled('r1', 'c1', 3), 3, {
      source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' }
    })
    state.applySnapshot(unlabeled('r2', 'c2', 4), 4, {
      source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' }
    })
    expect(state.task('r1', 'att-r1')?.label).toBe('subagent 1')
    expect(state.task('r2', 'att-r2')?.label).toBe('subagent 2')
    state.applyToolStart({ toolCallId: 'c3', tool: 'subagent', input: {} }, 5)
    expect(state.task('tool:c3')?.label).toBe('subagent 3')
    state.applySnapshot(unlabeled('r3', 'c3', 6), 6, {
      source: 'bridge', complete: true, bridgeRevision: 3, scope: { kind: 'session' }
    })
    expect(state.task('r3', 'att-r3')?.label).toBe('subagent 3')

    const titled = parseRuns(7, [{
      id: 'r1', attemptId: 'att-r1', kind: 'subagent', state: 'running', displayTitle: 'Review auth'
    }])
    state.applySnapshot(titled, 7, {
      source: 'bridge', complete: true, bridgeRevision: 4, scope: { kind: 'session' }
    })
    expect(state.task('r1', 'att-r1')?.label).toBe('Review auth')
    expect(state.task('r2', 'att-r2')?.label).toBe('subagent 2')
    const repeated = parseRuns(8, [{
      id: 'r1', attemptId: 'att-r1', kind: 'subagent', state: 'running', displayTitle: '', agentName: ''
    }])
    state.applySnapshot(repeated, 8, {
      source: 'bridge', complete: true, bridgeRevision: 5, scope: { kind: 'session' }
    })
    expect(state.task('r1', 'att-r1')?.label).toBe('Review auth')

    const snapshotFirst = new PiTaskState()
    snapshotFirst.applySnapshot(unlabeled('s1', 'd1', 1), 1, {
      source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' }
    })
    expect(snapshotFirst.task('s1', 'att-s1')?.label).toBe('subagent 1')
    snapshotFirst.applyToolStart({ toolCallId: 'd1', tool: 'subagent', input: {} }, 2)
    expect(snapshotFirst.task('s1', 'att-s1')?.label).toBe('subagent 1')
    snapshotFirst.applyToolStart({ toolCallId: 'd2', tool: 'subagent', input: {} }, 3)
    expect(snapshotFirst.task('tool:d2')?.label).toBe('subagent 2')
    const oldProtocol = new PiTaskState()
    oldProtocol.applySnapshot(snapshot([{
      id: 'legacy', kind: 'subagent', label: 'legacy worker', state: 'running'
    }], 1), 1, { source: 'widget', scope: { kind: 'session' } })
    expect(oldProtocol.task('legacy')?.label).toBe('legacy worker')
    oldProtocol.applySnapshot(snapshot([{
      id: 'legacy', kind: 'subagent', label: '', state: 'running'
    }], 2), 2, { source: 'widget', scope: { kind: 'session' } })
    expect(oldProtocol.task('legacy')?.label).toBe('legacy worker')
  })

  it('keeps truncated-only attempt evidence partial for new and previously complete tasks', () => {
    const parseTruncatedOnly = (generatedAt: number) => parseRuns(generatedAt, [{
      id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running',
      modelAttempts: [{ truncated: true }]
    }])
    const full = Array.from({ length: 32 }, (_, index) => fullAttempt(index))
    const fresh = new PiTaskState()
    const parsed = parseTruncatedOnly(1)
    expect(parsed.runs[0].modelAttempts).toBeUndefined()
    expect(parsed.runs[0].modelAttemptsTruncated).toBe(true)
    fresh.applySnapshot(parsed, 1, {
      source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' }, instanceId: 'i'
    })
    expect(fresh.task('r', 'a1')).toMatchObject({ usageCoverage: 'partial' })
    expect(fresh.task('r', 'a1')?.modelAttempts).toBeUndefined()
    expect(fresh.wire('s').tasks[0]).toMatchObject({ usageCoverage: 'partial' })
    expect(fresh.wire('s').tasks[0].modelAttempts).toBeUndefined()
    expect(fresh.backgroundWork(2, 'working').tasks[0]).toMatchObject({ usageCoverage: 'partial' })
    expect(fresh.backgroundWork(2, 'working').tasks[0].modelAttempts).toBeUndefined()

    const existing = new PiTaskState()
    existing.applyTaskEvent({
      type: 'started', runId: 'r', attemptId: 'a1', state: 'running', at: 10, modelAttempts: full
    })
    expect(existing.task('r', 'a1')).toMatchObject({ usageCoverage: 'complete' })
    existing.applySnapshot(parseTruncatedOnly(20), 20, {
      source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' }, instanceId: 'i'
    })
    expect(existing.task('r', 'a1')).toMatchObject({ usageCoverage: 'partial' })
    expect(existing.task('r', 'a1')?.modelAttempts).toHaveLength(32)
    expect(existing.wire('s').tasks[0]).toMatchObject({ usageCoverage: 'partial' })
    expect(existing.wire('s').tasks[0].modelAttempts).toHaveLength(32)
    existing.applySnapshot(parseRuns(10, [{
      id: 'r', attemptId: 'a1', kind: 'subagent', label: 'worker', state: 'running', modelAttempts: full
    }]), 10, {
      source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' }, instanceId: 'i'
    })
    expect(existing.task('r', 'a1')).toMatchObject({ usageCoverage: 'partial' })
    expect(existing.task('r', 'a1')?.modelAttempts).toHaveLength(32)

    const eventUpdated = new PiTaskState()
    eventUpdated.applyTaskEvent({
      type: 'started', runId: 'r', attemptId: 'a1', state: 'running', at: 10, modelAttempts: full
    })
    eventUpdated.applyTaskEvent({
      type: 'started', runId: 'r', attemptId: 'a1', state: 'running', at: 20,
      modelAttempts: [{ truncated: true }]
    })
    expect(eventUpdated.task('r', 'a1')).toMatchObject({ usageCoverage: 'partial' })
    expect(eventUpdated.task('r', 'a1')?.modelAttempts).toHaveLength(32)

    const eventCreated = new PiTaskState()
    eventCreated.applyTaskEvent({
      type: 'started', runId: 'e', attemptId: 'e1', state: 'running', at: 1,
      modelAttempts: [{ truncated: true }]
    })
    expect(eventCreated.task('e', 'e1')).toMatchObject({ usageCoverage: 'partial' })
    expect(eventCreated.task('e', 'e1')?.modelAttempts).toBeUndefined()

    const absent = new PiTaskState()
    absent.applyTaskEvent({ type: 'started', runId: 'n', attemptId: 'n1', state: 'running', at: 1 })
    expect(absent.task('n', 'n1')?.usageCoverage).toBeUndefined()
  })

  it('keeps empty and omitted attempt lists from clearing evidence or seeding a new attempt', () => {
    const full = Array.from({ length: 2 }, (_, index) => fullAttempt(index))
    const parseWith = (generatedAt: number, attemptId: string, modelAttempts?: unknown[]) => parseRuns(generatedAt, [{
      id: 'r', attemptId, kind: 'subagent', label: 'worker', state: 'running',
      ...(modelAttempts !== undefined ? { modelAttempts } : {})
    }])
    const state = new PiTaskState()
    state.applyTaskEvent({
      type: 'started', runId: 'r', attemptId: 'a1', state: 'running', at: 1, modelAttempts: full
    })
    expect(state.task('r', 'a1')).toMatchObject({ usageCoverage: 'complete' })
    expect(state.task('r', 'a1')?.modelAttempts).toHaveLength(2)

    state.applySnapshot(parseWith(2, 'a1', []), 2, {
      source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'session' }, instanceId: 'i1'
    })
    expect(state.task('r', 'a1')).toMatchObject({ usageCoverage: 'complete' })
    expect(state.task('r', 'a1')?.modelAttempts).toHaveLength(2)
    state.applySnapshot(parseWith(3, 'a1'), 3, {
      source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'session' }, instanceId: 'i1'
    })
    expect(state.task('r', 'a1')).toMatchObject({ usageCoverage: 'complete' })
    expect(state.task('r', 'a1')?.modelAttempts).toHaveLength(2)
    state.applyTaskEvent({
      type: 'started', runId: 'r', attemptId: 'a1', state: 'running', at: 4, modelAttempts: []
    })
    expect(state.task('r', 'a1')).toMatchObject({ usageCoverage: 'complete' })
    expect(state.task('r', 'a1')?.modelAttempts).toHaveLength(2)

    // A new attempt in the same run or a reloaded bridge generation starts with unknown usage
    // unless a truncation sentinel explicitly marks it partial; it never inherits a1's attempts.
    state.applySnapshot(parseWith(5, 'a2', []), 5, {
      source: 'bridge', complete: true, bridgeRevision: 1, scope: { kind: 'task', runId: 'r' }, instanceId: 'i2'
    })
    expect(state.task('r', 'a2')?.modelAttempts).toBeUndefined()
    expect(state.task('r', 'a2')?.usageCoverage).toBeUndefined()
    state.applySnapshot(parseWith(6, 'a3', [{ truncated: true }]), 6, {
      source: 'bridge', complete: true, bridgeRevision: 2, scope: { kind: 'task', runId: 'r' }, instanceId: 'i2'
    })
    expect(state.task('r', 'a3')?.modelAttempts).toBeUndefined()
    expect(state.task('r', 'a3')?.usageCoverage).toBe('partial')
    expect(state.task('r', 'a1')?.modelAttempts).toHaveLength(2)
  })

  it('keeps terminal evidence across duplicate grouped notification members in any order', () => {
    const base = () => {
      const state = new PiTaskState()
      state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', toolCallId: 'c1', label: 'worker', at: 1 })
      state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a2', label: 'other', at: 1 })
      return state
    }
    const groups: Array<Array<Record<string, unknown>>> = [
      [{ runId: 'r', attemptId: 'a1', state: 'complete' }, { runId: 'r', attemptId: 'a1', state: 'running' }],
      [{ runId: 'r', attemptId: 'a1', state: 'running' }, { runId: 'r', attemptId: 'a1', state: 'complete' }],
      [{ runId: 'r', attemptId: 'a1', state: 'complete' }, { runId: 'r', toolCallId: 'c1', state: 'running' }],
      [{ runId: 'r', attemptId: 'a1', state: 'complete' }, { runId: 'r', attemptId: 'a1' }]
    ]
    for (const items of groups) {
      const state = base()
      const result = state.observeNotification({
        role: 'custom', customType: 'subagent-notify',
        details: { items: [...items, { runId: 'r', attemptId: 'a2', state: 'failed' }] }
      }, 2)
      expect(result).toEqual({ consumed: true, changed: true, unlinked: [] })
      expect(state.task('r', 'a1')).toMatchObject({ state: 'complete', canStop: false, lastEvidenceAt: 2 })
      expect(state.task('r', 'a2')).toMatchObject({ state: 'failed', canStop: false })
    }
  })

  it('keeps duplicate, unknown and conflicting terminal notification evidence consistent', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', attemptId: 'a1', label: 'worker', at: 1 })
    const group = (items: Array<Record<string, unknown>>) => state.observeNotification({
      role: 'custom', customType: 'subagent-notify', details: { items }
    }, 2)
    expect(group([
      { runId: 'r', attemptId: 'a1', state: 'running' },
      { runId: 'r', attemptId: 'a1', state: 'running' }
    ])).toEqual({ consumed: true, changed: true, unlinked: [] })
    expect(state.task('r', 'a1')).toMatchObject({ state: 'running', lastEvidenceAt: 2 })
    expect(group([
      { runId: 'r', attemptId: 'a1', state: 'complete' },
      { runId: 'r', attemptId: 'a1', status: 'unknown' }
    ])).toEqual({ consumed: true, changed: true, unlinked: [] })
    expect(state.task('r', 'a1')).toMatchObject({ state: 'complete', lastEvidenceAt: 2 })
    state.applyTaskEvent({ type: 'terminal', runId: 'r', attemptId: 'a1', state: 'failed', at: 20 })
    state.applyTaskEvent({ type: 'terminal', runId: 'r', attemptId: 'a1', state: 'stopped', at: 10 })
    expect(state.task('r', 'a1')).toMatchObject({ state: 'failed', lastEvidenceAt: 20 })
  })

  it('does not relocate a newer synthetic task to the attempt named by a stale receipt', () => {
    const state = new PiTaskState()
    state.applyTaskEvent({ type: 'started', runId: 'r', state: 'running', label: 'worker', at: 100 })
    const receipt = {
      toolCallId: 'c1', tool: 'subagent',
      details: { asyncId: 'r', attemptId: 'a-old', status: 'complete', agent: 'worker' }
    }
    state.applyToolResult(receipt, 90)
    expect(state.task('r', 'r')).toMatchObject({
      runId: 'r', attemptId: 'r', state: 'running', label: 'worker', lastEvidenceAt: 100
    })
    expect(state.task('r', 'a-old')).toBeUndefined()
    expect(state.snapshot().tasks).toHaveLength(1)
    const afterStale = state.snapshot()
    expect(state.applyToolResult(receipt, 90)).toBeUndefined()
    expect(state.snapshot()).toEqual(afterStale)
    state.applyToolResult({
      toolCallId: 'c1', tool: 'subagent',
      details: { asyncId: 'r', attemptId: 'a-new', status: 'complete', agent: 'worker' }
    }, 120)
    expect(state.task('r', 'a-new')).toMatchObject({ state: 'complete', lastEvidenceAt: 120 })
    expect(state.task('r', 'r')).toBeUndefined()
  })
})
