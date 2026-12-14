import { describe, expect, it } from 'vitest'
import type { TraceEvent } from '@shared/trace'
import { latestSteerCapability } from './steer'

function event(id: string, patch: Partial<TraceEvent>): TraceEvent {
  return { id, ts: id, runId: 'run', kind: 'harness', stage: 'runtime:steer', ...patch }
}

// D1: what a queued message can still ask for is the live run's own answer. The queue itself, its
// order, its receipts and who may delete an entry are the host's, so this module only reads the trace.
describe('renderer Steer capability', () => {
  it('uses the latest capability the run declared', () => {
    const items = [
      event('cap-1', { steerCapability: { status: 'unavailable', reason: 'waiting' } }),
      event('cap-2', { steerCapability: { status: 'available', attachments: true } })
    ]
    expect(latestSteerCapability(items)).toEqual({ status: 'available', attachments: true })
  })

  it('has no answer before the run says anything', () => {
    expect(latestSteerCapability([])).toBeUndefined()
    expect(latestSteerCapability([event('text', { kind: 'model', stage: 'text' })])).toBeUndefined()
  })
})