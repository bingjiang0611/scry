import { describe, expect, it } from 'vitest'
import { PI_DEFAULT_IDLE_MS, parsePiIdlePolicy, piIdleWindowMs } from './session-pool-policy'

describe('Pi idle policy', () => {
  it('defaults to thirty minutes for Pi regardless of resumability', () => {
    expect(piIdleWindowMs({})).toBe(PI_DEFAULT_IDLE_MS)
    expect(PI_DEFAULT_IDLE_MS).toBe(30 * 60_000)
  })

  it('prefers a positive SCRY_PI_IDLE_MS and treats 0 as unset', () => {
    expect(piIdleWindowMs({ SCRY_PI_IDLE_MS: '120000' }, 60)).toBe(120_000)
    expect(piIdleWindowMs({ SCRY_PI_IDLE_MS: '0' }, 60)).toBe(60 * 60_000)
    expect(piIdleWindowMs({ SCRY_PI_IDLE_MS: 'nope' }, 15)).toBe(15 * 60_000)
  })

  it('accepts only the enumerated host settings and a distinct Never', () => {
    for (const minutes of [15, 30, 60, 120] as const) expect(parsePiIdlePolicy(minutes)).toBe(minutes)
    expect(parsePiIdlePolicy('never')).toBe('never')
    expect(parsePiIdlePolicy(45)).toBeUndefined()
    expect(piIdleWindowMs({}, 'never')).toBe(Number.POSITIVE_INFINITY)
  })
})
