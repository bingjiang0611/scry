import { describe, expect, it } from 'vitest'
import { piSourceForRun } from './conversation-agent-switch-smoke.mjs'

const waitFrom = (attempts = 4) => async (fn: () => unknown, label: string) => {
  for (let index = 0; index < attempts; index += 1) {
    const result = fn()
    if (result) return result
  }
  throw new Error(`Timed out: ${label}`)
}

describe('Pi source selection after start', () => {
  it('waits for the started run receipt instead of taking the last Provider input', async () => {
    const stale = { runId: 'previous-run', providerId: 'claude', sessionId: 'stale-session' }
    const source = { runId: 'pi-source-run', providerId: 'pi', sessionId: 'smoke-session-pi-source-run' }
    let reads = 0
    const inputs = () => {
      reads += 1
      return reads === 1 ? [stale] : [stale, source, { runId: 'later', sessionId: 'other' }]
    }
    const wait = waitFrom(2)
    const fixture = {}
    await expect(piSourceForRun({ inputs, fixture, runId: source.runId, wait })).resolves.toBe(source.sessionId)
    expect(reads).toBe(2)
  })

  it('fails when the started run never wrote an input receipt', async () => {
    const stale = { runId: 'previous-run', providerId: 'claude', sessionId: 'stale-session' }
    const inputs = () => [stale]
    const wait = waitFrom(3)
    await expect(piSourceForRun({ inputs, fixture: {}, runId: 'pi-source-run', wait }))
      .rejects.toThrow('Pi source input receipt')
  })
})
