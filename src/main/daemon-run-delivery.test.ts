import { describe, expect, it } from 'vitest'
import type { ActiveRun, TraceEvent } from '../shared/trace'
import type { DesktopRemoteTraceRead, DesktopTraceRunMeta } from '../shared/desktop-remote'
import { planDelivery } from './daemon-run-delivery'

const event = (overrides: Partial<TraceEvent>): TraceEvent => ({
  id: 'e1', ts: '2026-12-17T00:00:00.000Z', runId: 'run-1', kind: 'model', messageId: 'm1', ...overrides
} as TraceEvent)

const run = (items: TraceEvent[]): ActiveRun => ({ runId: 'run-1', userText: '', items, done: false } as ActiveRun)
const meta = { runId: 'run-1', userText: '', done: false } as DesktopTraceRunMeta

describe('planDelivery growth', () => {
  it('delivers thinking growth in a snapshot as a thinking delta, not a text delta', () => {
    const pushed = [event({ id: 'think-1', stage: 'thinking', thinking: 'There' })]
    const next = event({ id: 'think-1', stage: 'thinking', thinking: "There's more" })
    const plan = planDelivery(pushed, { kind: 'snapshot', run: run([next]) })

    expect(plan.resyncRequired).toBe(false)
    expect(plan.events).toEqual([expect.objectContaining({ id: 'think-1#12', stage: 'thinking', thinking: "'s more", messageId: 'm1' })])
    expect(plan.pushed).toEqual([next])
  })

  it('delivers thinking growth in a delta without requesting resync', () => {
    const pushed = [event({ id: 'think-1', stage: 'thinking', thinking: 'There' })]
    const next = event({ id: 'think-1', stage: 'thinking', thinking: "There's more" })
    const read: DesktopRemoteTraceRead = {
      kind: 'delta', run: meta, base: 'b1', cursor: { revision: 'r2', count: 1 },
      changes: [{ index: 0, item: next }]
    }
    const plan = planDelivery(pushed, read)

    expect(plan.resyncRequired).toBe(false)
    expect(plan.events).toEqual([expect.objectContaining({ id: 'think-1#12', stage: 'thinking', thinking: "'s more" })])
    expect(plan.pushed).toEqual([next])
  })

  it('still requests resync when thinking was rewritten instead of extended', () => {
    const pushed = [event({ id: 'think-1', stage: 'thinking', thinking: 'There' })]
    const next = event({ id: 'think-1', stage: 'thinking', thinking: 'Different' })
    const read: DesktopRemoteTraceRead = {
      kind: 'delta', run: meta, base: 'b1', cursor: { revision: 'r2', count: 1 },
      changes: [{ index: 0, item: next }]
    }
    const plan = planDelivery(pushed, read)

    expect(plan.resyncRequired).toBe(true)
    expect(plan.events).toEqual([])
  })
})
