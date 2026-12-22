import { describe, expect, it } from 'vitest'
import { performanceJournalEnabled } from './performance-recording'

describe('performanceJournalEnabled', () => {
  it('is off by default', () => {
    expect(performanceJournalEnabled({})).toBe(false)
  })

  it('records when explicitly enabled or while stdout diagnostics run', () => {
    expect(performanceJournalEnabled({ SCRY_PERF_RECORD: '1' })).toBe(true)
    expect(performanceJournalEnabled({ SCRY_PERF_LOG: '1' })).toBe(true)
  })

  it('keeps the explicit disable authoritative', () => {
    expect(performanceJournalEnabled({ SCRY_PERF_RECORD: '0', SCRY_PERF_LOG: '1' })).toBe(false)
  })
})
