import { describe, expect, it, vi } from 'vitest'
import { pumpQueueAfterTerminal } from './orchestration-run-terminal'

// The projection is the only thing asked: a run's session, and whether that session still has a
// queued entry. Both fakes answer as the real rows would.
function sinkFor(input: { sessionKey: string | null; waiting: boolean }) {
  const asked: unknown[] = []
  return {
    asked,
    getRun: () => ({ sessionKey: input.sessionKey }),
    handle: {
      db: {
        prepare: (sql: string) => ({
          get: (...params: unknown[]) => {
            asked.push([sql, ...params])
            return input.waiting ? { one: 1 } : undefined
          }
        })
      }
    }
  }
}

describe('pumpQueueAfterTerminal', () => {
  it('wakes the dispatcher when the session still has a queued entry', () => {
    const pump = vi.fn()
    expect(pumpQueueAfterTerminal(sinkFor({ sessionKey: 'session-1', waiting: true }), 'run-1', pump)).toBe(true)
    expect(pump).toHaveBeenCalledTimes(1)
  })

  it('leaves the dispatcher alone when nothing waits, or when the run has no session', () => {
    const pump = vi.fn()
    expect(pumpQueueAfterTerminal(sinkFor({ sessionKey: 'session-1', waiting: false }), 'run-1', pump)).toBe(false)
    expect(pumpQueueAfterTerminal(sinkFor({ sessionKey: null, waiting: true }), 'run-1', pump)).toBe(false)
    expect(pump).not.toHaveBeenCalled()
  })

  it('asks the projection for the session of the run that ended', () => {
    const sink = sinkFor({ sessionKey: 'session-7', waiting: true })
    pumpQueueAfterTerminal(sink, 'run-7', () => {})
    expect(sink.asked).toHaveLength(1)
    expect((sink.asked[0] as unknown[]).slice(1)).toEqual(['session-7'])
  })
})