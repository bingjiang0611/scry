import { describe, expect, it } from 'vitest'
import { rewindDecision, rewindOutcome } from './hooks/useRewindRun'
import { REWIND_COPY } from './constants/rollback-copy'

/**
 * G6: 倒回对话 changes what the conversation is, so the entry is offered only where the host can do it:
 * a finished turn on a Provider with a native fork boundary, with no run in flight. Every refusal names
 * its reason — a silently missing entry reads as a broken feature.
 */
describe('rewindDecision', () => {
  it('allows a focused turn with a boundary while the session is idle', () => {
    expect(rewindDecision({ runId: 'r1', boundary: true, available: true, busy: false })).toEqual({ allowed: true })
  })

  it.each([
    [{ runId: null, boundary: true, available: true, busy: false }, REWIND_COPY.noRun],
    [{ runId: 'r1', boundary: false, available: true, busy: false }, REWIND_COPY.noBoundary],
    [{ runId: 'r1', boundary: true, available: false, busy: false }, REWIND_COPY.unsupported],
    [{ runId: 'r1', boundary: true, available: true, busy: true }, REWIND_COPY.busy]
  ])('refuses %o with its reason', (context, reason) => {
    expect(rewindDecision(context)).toEqual({ allowed: false, reason })
  })
})

describe('rewindOutcome', () => {
  it('reports done only on the host\'s rewound status', () => {
    expect(rewindOutcome({ status: 'rewound', discardedFrom: 4 })).toEqual({ status: 'done' })
  })

  it('reports a refusal with the host reason', () => {
    expect(rewindOutcome({ status: 'unavailable', reason: 'illegal_transition' }))
      .toEqual({ status: 'refused', message: REWIND_COPY.refused('illegal_transition') })
  })

  it('treats a shapeless answer or a call error as unknown, never as done', () => {
    expect(rewindOutcome({ error: 'econnreset' }).status).toBe('unknown')
    expect(rewindOutcome(null).status).toBe('unknown')
    expect(rewindOutcome({ status: 'rewound!' }).status).toBe('unknown')
  })
})