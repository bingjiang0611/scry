import { describe, expect, it } from 'vitest'
import { PiSessionObserver } from './pi-session-observer'
import type { PiDeliveryRecord } from './pi-task-state'

// Synthetic records mirroring Rotom's per-run result-watcher batches.
const accepted: PiDeliveryRecord = {
  sessionId: 'sess-fixture-0001', deliveryId: 'delivery-accepted',
  members: [{ runId: 'run-a', attemptId: 'attempt-a' }],
  owner: 'native', phase: 'accepted', revision: 2,
  receiptId: 'receipt-1', nativeTurnId: 'turn-1'
}
const pending: PiDeliveryRecord = {
  sessionId: 'sess-fixture-0001', deliveryId: 'delivery-pending',
  members: [{ runId: 'run-b', attemptId: 'attempt-b' }],
  owner: 'native', phase: 'pending', revision: 3
}
const PREFIX = 'PI_SUBAGENT_ASYNC_JSON:'

function widget(runs: Array<{ id: string; state: string }>, generatedAt: number) {
  return {
    type: 'extension_ui_request', method: 'setWidget', widgetKey: 'subagent-async',
    widgetLines: [PREFIX + JSON.stringify({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt,
      runs: runs.map((run) => ({ ...run, kind: 'subagent', label: 'worker' }))
    })]
  }
}

function harness(mode: 'single' | 'split' | 'late' | 'rev') {
  const wakes: unknown[] = []
  const observer = new PiSessionObserver({ now: () => 100 })
  let frame: ((value: unknown) => void) | undefined
  observer.attachBridge({
    handoff: (hooks: { onFrame: (value: unknown) => void }) => { frame = hooks.onFrame },
    bindSession() {}, accept() { return false }
  } as never)
  observer.bind({ sessionId: accepted.sessionId, onWake: (wake) => wakes.push(wake) })
  const rows = mode === 'split' ? [accepted, pending] : [accepted]
  const taskRows = rows.map((row) => ({ id: row.members[0]!.runId, state: 'running' }))
  observer.observe(widget(taskRows, 1))
  observer.observe({ type: 'agent_settled' })
  if (mode === 'rev') {
    observer.observe(widget(taskRows, 2))
    observer.observe(widget(taskRows, 3))
    frame!({ type: 'delivery', delivery: { ...accepted, phase: 'pending', revision: 1, receiptId: undefined, nativeTurnId: undefined } })
    frame!({ type: 'delivery', delivery: accepted })
  } else if (mode !== 'late') {
    for (const row of rows) frame!({ type: 'delivery', delivery: row })
  }
  observer.observe(widget(taskRows.map((row) => ({ ...row, state: 'complete' })), 5))
  if (mode === 'late') frame!({ type: 'delivery', delivery: accepted })
  return { observer, wakes }
}

describe('Rotom delivery ledger replay', () => {
  it('single: native accepted before completion does not wake', () => {
    expect(harness('single').wakes).toEqual([])
  })

  it('split: one native accepted and one native pending in the same turn do not wake', () => {
    expect(harness('split').wakes).toEqual([])
  })

  it('late: terminal first, then native accepted, does not wake', () => {
    expect(harness('late').wakes).toEqual([])
  })

  it('native accepted without a real turn does not wake the host', () => {
    const wakes: unknown[] = []
    const observer = new PiSessionObserver({ now: () => 100 })
    let frame: ((value: unknown) => void) | undefined
    observer.attachBridge({
      handoff: (hooks: { onFrame: (value: unknown) => void }) => { frame = hooks.onFrame },
      bindSession() {}, accept() { return false },
      request: async () => ({ ok: false, error: { code: 'disabled', message: 'test bridge has no reader' } })
    } as never)
    observer.bind({ sessionId: accepted.sessionId, onWake: (wake) => wakes.push(wake) })
    observer.observe(widget([{ id: 'run-a', state: 'running' }], 1))
    observer.observe({ type: 'agent_settled' })
    frame!({ type: 'delivery', delivery: { ...accepted, receiptId: 'receipt-1', nativeTurnId: undefined } })
    expect(observer.tasks.task('run-a')?.state).toBe('running')
    expect(wakes).toEqual([])
  })

  it('rev: pending revision 1 then accepted revision 2 stays accepted', () => {
    const { observer } = harness('rev')
    expect(observer.tasks.snapshot().deliveries).toMatchObject([{ phase: 'accepted', sourceRevision: 2 }])
  })

  it('delivery resync uses the terminal snapshot, not the receipt, to settle the row', async () => {
    const wakes: unknown[] = []
    const observer = new PiSessionObserver({ now: () => 100 })
    let frame: ((value: unknown) => void) | undefined
    let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void } | undefined
    const receipt = { ...accepted, receiptId: 'receipt-1', nativeTurnId: undefined }
    observer.attachBridge({
      handoff: (value: typeof hooks) => {
        hooks = value
        frame = (value as { onFrame?: (value: unknown) => void } | undefined)?.onFrame
      },
      bindSession() {}, accept() { return false },
      request: async (op: string) => op === 'readTasks'
        ? { ok: true, data: {
            sessionId: accepted.sessionId, complete: true,
            tasks: [{ runId: 'run-a', attemptId: 'attempt-a', state: 'complete', canInspect: false, canStop: false }],
            deliveries: [receipt]
          } }
        : { ok: false, error: { code: 'disabled', message: 'test bridge has no reader' } }
    } as never)
    observer.bind({ sessionId: accepted.sessionId, onWake: (wake) => wakes.push(wake) })
    hooks?.onInstance('instance', {
      snapshot: true, inspect: false, resultDelivery: true, stop: false, status: false, liveness: true, hostDelivery: false
    })
    observer.observe(widget([{ id: 'run-a', state: 'running' }], 1))
    observer.observe({ type: 'agent_settled' })
    frame!({ type: 'delivery', delivery: receipt })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(observer.tasks.task('run-a')?.state).toBe('complete')
    expect(wakes).toEqual([])
  })

  it('host accepted without negotiated hostDelivery does not wake', () => {
    const wakes: unknown[] = []
    const observer = new PiSessionObserver({ now: () => 100 })
    let frame: ((value: unknown) => void) | undefined
    observer.attachBridge({
      handoff: (hooks: { onFrame: (value: unknown) => void }) => { frame = hooks.onFrame },
      bindSession() {}, accept() { return false },
      request: async () => ({ ok: false, error: { code: 'disabled', message: 'test bridge has no reader' } })
    } as never)
    observer.bind({ sessionId: accepted.sessionId, onWake: (wake) => wakes.push(wake) })
    observer.observe(widget([{ id: 'run-a', state: 'running' }], 1))
    observer.observe({ type: 'agent_settled' })
    frame!({ type: 'delivery', delivery: { ...accepted, owner: 'host' } })
    observer.observe(widget([{ id: 'run-a', state: 'complete' }], 2))
    expect(wakes).toEqual([])
  })

  it('negotiated host accepted wakes once; pending is not consumed before acceptance', () => {
    const wakes: unknown[] = []
    const observer = new PiSessionObserver({ now: () => 100 })
    let frame: ((value: unknown) => void) | undefined
    let hooks: { onInstance: (id: string, caps: Record<string, unknown>) => void } | undefined
    observer.attachBridge({
      handoff: (value: typeof hooks) => {
        hooks = value
        frame = (value as { onFrame?: (value: unknown) => void } | undefined)?.onFrame
      },
      bindSession() {}, accept() { return false },
      request: async () => ({ ok: false, error: { code: 'disabled', message: 'test bridge has no reader' } })
    } as never)
    observer.bind({ sessionId: accepted.sessionId, onWake: (wake) => wakes.push(wake) })
    observer.observe(widget([{ id: 'run-a', state: 'running' }], 1))
    observer.observe({ type: 'agent_settled' })
    hooks?.onInstance('instance', {
      snapshot: false, inspect: false, resultDelivery: true, stop: false, status: false, liveness: true, hostDelivery: true
    })
    frame!({ type: 'delivery', delivery: { ...accepted, owner: 'host', phase: 'pending', revision: 1, receiptId: undefined, nativeTurnId: undefined } })
    observer.observe(widget([{ id: 'run-a', state: 'complete' }], 2))
    expect(wakes).toEqual([])
    frame!({ type: 'delivery', delivery: { ...accepted, owner: 'host' } })
    frame!({ type: 'delivery', delivery: { ...accepted, owner: 'host', revision: 3 } })
    expect(wakes).toEqual([{ taskIds: ['run-a'], reason: 'terminal' }])
  })
})
