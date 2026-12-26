import { describe, expect, it } from 'vitest'
import {
  FLEET_MIN_INTERVAL_MS,
  nextOccurrence,
  previewOccurrences,
  previousOccurrence,
  validateTrigger,
  type ScheduleTrigger
} from './fleet-clock'

const ms = (iso: string): number => Date.parse(iso)
const bad = (value: unknown): ScheduleTrigger => value as ScheduleTrigger

describe('trigger validation', () => {
  it('accepts once, interval and standard 5-field cron triggers', () => {
    expect(() => validateTrigger({ kind: 'once', at: 0 })).not.toThrow()
    expect(() => validateTrigger({ kind: 'interval', everyMs: 60_000, anchorAt: 0 })).not.toThrow()
    expect(() => validateTrigger({ kind: 'interval', everyMs: FLEET_MIN_INTERVAL_MS, anchorAt: 0 })).not.toThrow()
    expect(() => validateTrigger({ kind: 'cron', expression: '0 9 * * 1-5', timezone: 'Asia/Shanghai' })).not.toThrow()
    expect(() => validateTrigger({ kind: 'cron', expression: '0 9 * * 7', timezone: 'UTC' })).not.toThrow()
    expect(() => validateTrigger({ kind: 'cron', expression: '  */15  9 * jan-mar MON-FRI  ', timezone: 'UTC' })).not.toThrow()
    expect(() => validateTrigger({ kind: 'cron', expression: '0 9 1 * *', timezone: 'America/New_York' })).not.toThrow()
  })

  it('rejects malformed trigger objects and timestamps', () => {
    for (const value of [null, undefined, 'once', 1, [], {}]) {
      expect(() => validateTrigger(bad(value))).toThrow(/Invalid schedule trigger/)
    }
    expect(() => validateTrigger(bad({ kind: 'later', at: 0 }))).toThrow(/unknown trigger kind/)
    expect(() => validateTrigger(bad({ kind: 'once', at: Number.NaN }))).toThrow(/at/)
    expect(() => validateTrigger(bad({ kind: 'once', at: Number.POSITIVE_INFINITY }))).toThrow(/at/)
    expect(() => validateTrigger(bad({ kind: 'once', at: 1.5 }))).toThrow(/at/)
    expect(() => validateTrigger(bad({ kind: 'once', at: '1' }))).toThrow(/at/)
    expect(() => validateTrigger(bad({ kind: 'once', at: 8_640_000_000_000_001 }))).toThrow(/at/)
  })

  it('rejects interval values below the contract minimum', () => {
    for (const everyMs of [0, 1, FLEET_MIN_INTERVAL_MS - 1, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '60000']) {
      expect(() => validateTrigger(bad({ kind: 'interval', everyMs, anchorAt: 0 }))).toThrow(/everyMs/)
    }
    expect(() => validateTrigger(bad({ kind: 'interval', everyMs: FLEET_MIN_INTERVAL_MS, anchorAt: Number.NaN }))).toThrow(/anchorAt/)
  })

  it('rejects non-5-field, out-of-range and unsupported cron syntax', () => {
    const expressions = [
      '', '   ', '* * * *', '* * * * * *', '@daily',
      '60 * * * *', '* 24 * * *', '* * 0 * *', '* * 32 * *', '* * * 0 *', '* * * 13 *', '* * * * 8',
      '5-2 * * * *', '*/0 * * * *', '5/15 * * * *', '1,,2 * * * *', '1-2-3 * * * *',
      '0 9 ? * *', '0 9 L * *', '0 9 * * 1#2', '0 9 * * 5W', '0 9 * * 1+2', '0 9 * * MONDAY'
    ]
    for (const expression of expressions) {
      expect(() => validateTrigger({ kind: 'cron', expression, timezone: 'UTC' }), expression).toThrow(/Invalid schedule trigger/)
    }
    expect(() => validateTrigger(bad({ kind: 'cron', expression: 42, timezone: 'UTC' }))).toThrow(/expression/)
  })

  it('rejects invalid or non-IANA timezones', () => {
    for (const timezone of ['', 'Mars/Phobos', '+08:00', '-05:00', ' UTC', 'UTC ']) {
      expect(() => validateTrigger({ kind: 'cron', expression: '0 9 * * *', timezone }), timezone).toThrow(/timezone|IANA/)
    }
    expect(() => validateTrigger(bad({ kind: 'cron', expression: '0 9 * * *', timezone: 8 }))).toThrow(/timezone/)
  })
})

describe('once trigger', () => {
  const at = ms('2026-01-01T00:00:00.000Z')
  const trigger: ScheduleTrigger = { kind: 'once', at }

  it('returns the instant only when strictly after the cursor for nextOccurrence', () => {
    expect(nextOccurrence(trigger, at - 1)).toBe(at)
    expect(nextOccurrence(trigger, at)).toBeNull()
    expect(nextOccurrence(trigger, at + 1)).toBeNull()
  })

  it('returns the instant only when not later than the cursor for previousOccurrence', () => {
    expect(previousOccurrence(trigger, at - 1)).toBeNull()
    expect(previousOccurrence(trigger, at)).toBe(at)
    expect(previousOccurrence(trigger, at + 1)).toBe(at)
  })

  it('previews at most one future occurrence', () => {
    expect(previewOccurrences(trigger, at - 1, 3)).toEqual([at])
    expect(previewOccurrences(trigger, at, 3)).toEqual([])
    expect(previewOccurrences(trigger, at - 1, 0)).toEqual([])
  })

  it('rejects invalid cursors and preview counts', () => {
    for (const cursor of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, '0']) {
      expect(() => nextOccurrence(trigger, cursor as number)).toThrow(/afterMs/)
      expect(() => previousOccurrence(trigger, cursor as number)).toThrow(/atMs/)
      expect(() => previewOccurrences(trigger, cursor as number, 1)).toThrow(/afterMs/)
    }
    for (const count of [-1, 1.5, 101, Number.NaN]) {
      expect(() => previewOccurrences(trigger, at - 1, count)).toThrow(/count/)
    }
  })
})

describe('interval trigger', () => {
  const anchorAt = ms('2026-01-01T00:00:00.000Z')
  const everyMs = 15 * 60_000
  const trigger: ScheduleTrigger = { kind: 'interval', everyMs, anchorAt }

  it('starts at anchorAt and never fires before it', () => {
    expect(nextOccurrence(trigger, anchorAt - 1)).toBe(anchorAt)
    expect(nextOccurrence(trigger, anchorAt)).toBe(anchorAt + everyMs)
    expect(previousOccurrence(trigger, anchorAt - 1)).toBeNull()
    expect(previousOccurrence(trigger, anchorAt)).toBe(anchorAt)
  })

  it('uses strict next and inclusive previous boundaries', () => {
    expect(nextOccurrence(trigger, anchorAt + everyMs - 1)).toBe(anchorAt + everyMs)
    expect(nextOccurrence(trigger, anchorAt + everyMs)).toBe(anchorAt + 2 * everyMs)
    expect(previousOccurrence(trigger, anchorAt + everyMs - 1)).toBe(anchorAt)
    expect(previousOccurrence(trigger, anchorAt + everyMs)).toBe(anchorAt + everyMs)
    expect(previousOccurrence(trigger, anchorAt + 2 * everyMs - 1)).toBe(anchorAt + everyMs)
  })

  it('jumps over missed executions without replaying them', () => {
    const outage = anchorAt + 10 * 86_400_000 + 7 * 60_000
    expect(nextOccurrence(trigger, outage)).toBe(anchorAt + 10 * 86_400_000 + everyMs)
    expect(previewOccurrences(trigger, outage, 3)).toEqual([
      anchorAt + 10 * 86_400_000 + everyMs,
      anchorAt + 10 * 86_400_000 + 2 * everyMs,
      anchorAt + 10 * 86_400_000 + 3 * everyMs
    ])
  })

  it('handles the minimum interval and the timestamp ceiling', () => {
    const fastest: ScheduleTrigger = { kind: 'interval', everyMs: FLEET_MIN_INTERVAL_MS, anchorAt: 0 }
    expect(nextOccurrence(fastest, FLEET_MIN_INTERVAL_MS)).toBe(2 * FLEET_MIN_INTERVAL_MS)
    expect(previousOccurrence(fastest, 2 * FLEET_MIN_INTERVAL_MS)).toBe(2 * FLEET_MIN_INTERVAL_MS)
    const nearCeiling: ScheduleTrigger = { kind: 'interval', everyMs: FLEET_MIN_INTERVAL_MS, anchorAt: 8_640_000_000_000_000 - FLEET_MIN_INTERVAL_MS }
    expect(nextOccurrence(nearCeiling, 8_640_000_000_000_000 - 1)).toBe(8_640_000_000_000_000)
    expect(nextOccurrence(nearCeiling, 8_640_000_000_000_000)).toBeNull()
    expect(previousOccurrence(nearCeiling, 8_640_000_000_000_000)).toBe(8_640_000_000_000_000)
  })

  it('previews consecutive interval occurrences', () => {
    expect(previewOccurrences(trigger, anchorAt, 3)).toEqual([
      anchorAt + everyMs,
      anchorAt + 2 * everyMs,
      anchorAt + 3 * everyMs
    ])
    expect(previewOccurrences(trigger, anchorAt, 0)).toEqual([])
  })
})

describe('cron trigger in UTC', () => {
  const daily: ScheduleTrigger = { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' }

  it('applies strict next and inclusive previous boundaries', () => {
    expect(nextOccurrence(daily, ms('2026-01-05T08:59:59.999Z'))).toBe(ms('2026-01-05T09:00:00.000Z'))
    expect(nextOccurrence(daily, ms('2026-01-05T09:00:00.000Z'))).toBe(ms('2026-01-06T09:00:00.000Z'))
    expect(nextOccurrence(daily, ms('2026-01-05T09:00:00.001Z'))).toBe(ms('2026-01-06T09:00:00.000Z'))
    expect(previousOccurrence(daily, ms('2026-01-05T08:59:59.999Z'))).toBe(ms('2026-01-04T09:00:00.000Z'))
    expect(previousOccurrence(daily, ms('2026-01-05T09:00:00.000Z'))).toBe(ms('2026-01-05T09:00:00.000Z'))
    expect(previousOccurrence(daily, ms('2026-01-05T09:00:00.001Z'))).toBe(ms('2026-01-05T09:00:00.000Z'))
  })

  it('previews future occurrences without replaying missed ones', () => {
    expect(previewOccurrences(daily, ms('2026-01-05T09:00:00.000Z'), 3)).toEqual([
      ms('2026-01-06T09:00:00.000Z'),
      ms('2026-01-07T09:00:00.000Z'),
      ms('2026-01-08T09:00:00.000Z')
    ])
  })

  it('supports the daily, weekly and monthly schedules produced by the UI', () => {
    const weekly: ScheduleTrigger = { kind: 'cron', expression: '0 9 * * 3', timezone: 'UTC' }
    const monthly: ScheduleTrigger = { kind: 'cron', expression: '0 9 15 * *', timezone: 'UTC' }
    expect(nextOccurrence(daily, ms('2026-01-01T00:00:00.000Z'))).toBe(ms('2026-01-01T09:00:00.000Z'))
    expect(nextOccurrence(weekly, ms('2026-01-01T00:00:00.000Z'))).toBe(ms('2026-01-07T09:00:00.000Z'))
    expect(nextOccurrence(monthly, ms('2026-01-01T00:00:00.000Z'))).toBe(ms('2026-01-15T09:00:00.000Z'))
  })

  it('treats 0 and 7 as Sunday and accepts month and weekday names', () => {
    const sunday7: ScheduleTrigger = { kind: 'cron', expression: '30 8 * * 7', timezone: 'UTC' }
    const sunday0: ScheduleTrigger = { kind: 'cron', expression: '30 8 * * SUN', timezone: 'UTC' }
    const named: ScheduleTrigger = { kind: 'cron', expression: '0 9 * jan-mar mon-fri', timezone: 'UTC' }
    expect(nextOccurrence(sunday7, ms('2026-01-01T00:00:00.000Z'))).toBe(ms('2026-01-04T08:30:00.000Z'))
    expect(nextOccurrence(sunday0, ms('2026-01-01T00:00:00.000Z'))).toBe(ms('2026-01-04T08:30:00.000Z'))
    expect(nextOccurrence(named, ms('2026-01-10T00:00:00.000Z'))).toBe(ms('2026-01-12T09:00:00.000Z'))
  })

  it('handles month-end and leap-day schedules by skipping months without the day', () => {
    const day31: ScheduleTrigger = { kind: 'cron', expression: '0 0 31 * *', timezone: 'UTC' }
    const day30: ScheduleTrigger = { kind: 'cron', expression: '0 0 30 * *', timezone: 'UTC' }
    const leap: ScheduleTrigger = { kind: 'cron', expression: '0 0 29 2 *', timezone: 'UTC' }
    expect(nextOccurrence(day31, ms('2026-01-31T00:00:00.000Z'))).toBe(ms('2026-03-31T00:00:00.000Z'))
    expect(previousOccurrence(day31, ms('2026-03-30T23:59:59.999Z'))).toBe(ms('2026-01-31T00:00:00.000Z'))
    expect(nextOccurrence(day30, ms('2026-01-30T00:00:00.000Z'))).toBe(ms('2026-03-30T00:00:00.000Z'))
    expect(nextOccurrence(leap, ms('2026-01-01T00:00:00.000Z'))).toBe(ms('2028-02-29T00:00:00.000Z'))
    expect(nextOccurrence(leap, ms('2028-02-29T00:00:00.000Z'))).toBe(ms('2032-02-29T00:00:00.000Z'))
    expect(previousOccurrence(leap, ms('2028-02-28T00:00:00.000Z'))).toBe(ms('2024-02-29T00:00:00.000Z'))
  })

  it('uses OR when both day-of-month and day-of-week are restricted', () => {
    const trigger: ScheduleTrigger = { kind: 'cron', expression: '0 9 1 * 1', timezone: 'UTC' }
    expect(previewOccurrences(trigger, ms('2026-01-01T00:00:00.000Z'), 5)).toEqual([
      ms('2026-01-01T09:00:00.000Z'),
      ms('2026-01-05T09:00:00.000Z'),
      ms('2026-01-12T09:00:00.000Z'),
      ms('2026-01-19T09:00:00.000Z'),
      ms('2026-01-26T09:00:00.000Z')
    ])
  })

  it('supports lists, ranges and steps', () => {
    const every15: ScheduleTrigger = { kind: 'cron', expression: '*/15 * * * *', timezone: 'UTC' }
    const oddHours: ScheduleTrigger = { kind: 'cron', expression: '0 9-17/2 * * *', timezone: 'UTC' }
    const weekdays: ScheduleTrigger = { kind: 'cron', expression: '0 9 * * MON-FRI', timezone: 'UTC' }
    expect(previewOccurrences(every15, ms('2026-01-01T00:00:00.000Z'), 3)).toEqual([
      ms('2026-01-01T00:15:00.000Z'),
      ms('2026-01-01T00:30:00.000Z'),
      ms('2026-01-01T00:45:00.000Z')
    ])
    expect(previewOccurrences(oddHours, ms('2026-01-01T00:00:00.000Z'), 3)).toEqual([
      ms('2026-01-01T09:00:00.000Z'),
      ms('2026-01-01T11:00:00.000Z'),
      ms('2026-01-01T13:00:00.000Z')
    ])
    expect(nextOccurrence(weekdays, ms('2026-01-09T09:00:00.000Z'))).toBe(ms('2026-01-12T09:00:00.000Z'))
  })

  it('returns null for a calendar combination that can never match', () => {
    const impossible: ScheduleTrigger = { kind: 'cron', expression: '0 0 31 2 *', timezone: 'UTC' }
    expect(() => validateTrigger(impossible)).not.toThrow()
    expect(nextOccurrence(impossible, ms('2026-01-01T00:00:00.000Z'))).toBeNull()
    expect(previousOccurrence(impossible, ms('2026-01-01T00:00:00.000Z'))).toBeNull()
  })
})

describe('cron triggers across IANA timezones', () => {
  it('evaluates wall-clock fields in the trigger timezone', () => {
    const shanghai: ScheduleTrigger = { kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Shanghai' }
    const kolkata: ScheduleTrigger = { kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Kolkata' }
    expect(nextOccurrence(shanghai, ms('2026-01-05T00:00:00.000Z'))).toBe(ms('2026-01-05T01:00:00.000Z'))
    expect(previousOccurrence(shanghai, ms('2026-01-05T00:59:59.999Z'))).toBe(ms('2026-01-04T01:00:00.000Z'))
    expect(nextOccurrence(kolkata, ms('2026-01-05T00:00:00.000Z'))).toBe(ms('2026-01-05T03:30:00.000Z'))
  })

  it('keeps local 09:00 across offset changes', () => {
    const newYork: ScheduleTrigger = { kind: 'cron', expression: '0 9 * * *', timezone: 'America/New_York' }
    expect(nextOccurrence(newYork, ms('2026-03-07T14:00:00.000Z'))).toBe(ms('2026-03-08T13:00:00.000Z'))
    expect(nextOccurrence(newYork, ms('2026-10-31T13:00:00.000Z'))).toBe(ms('2026-11-01T14:00:00.000Z'))
  })
})

describe('cron DST policy in America/New_York', () => {
  it('fixed-time job in a DST gap runs at the first valid instant after the gap', () => {
    const fixed: ScheduleTrigger = { kind: 'cron', expression: '30 2 * * *', timezone: 'America/New_York' }
    expect(nextOccurrence(fixed, ms('2026-03-08T00:00:00.000Z'))).toBe(ms('2026-03-08T07:00:00.000Z'))
    expect(nextOccurrence(fixed, ms('2026-03-08T07:00:00.000Z'))).toBe(ms('2026-03-09T06:30:00.000Z'))
    expect(previousOccurrence(fixed, ms('2026-03-08T06:59:59.999Z'))).toBe(ms('2026-03-07T07:30:00.000Z'))
    expect(previousOccurrence(fixed, ms('2026-03-08T07:00:00.000Z'))).toBe(ms('2026-03-08T07:00:00.000Z'))
    expect(previewOccurrences(fixed, ms('2026-03-07T12:00:00.000Z'), 3)).toEqual([
      ms('2026-03-08T07:00:00.000Z'),
      ms('2026-03-09T06:30:00.000Z'),
      ms('2026-03-10T06:30:00.000Z')
    ])
  })

  it('interval job skips wall times that do not exist in a DST gap', () => {
    const intervalCron: ScheduleTrigger = { kind: 'cron', expression: '*/30 2 * * *', timezone: 'America/New_York' }
    expect(nextOccurrence(intervalCron, ms('2026-03-08T05:00:00.000Z'))).toBe(ms('2026-03-09T06:00:00.000Z'))
    expect(previewOccurrences(intervalCron, ms('2026-03-08T05:00:00.000Z'), 2)).toEqual([
      ms('2026-03-09T06:00:00.000Z'),
      ms('2026-03-09T06:30:00.000Z')
    ])
    expect(previousOccurrence(intervalCron, ms('2026-03-08T06:59:59.999Z'))).toBe(ms('2026-03-07T07:30:00.000Z'))
  })

  it('fixed-time job on a repeated wall time runs once at the first occurrence', () => {
    const fixed: ScheduleTrigger = { kind: 'cron', expression: '30 1 * * *', timezone: 'America/New_York' }
    expect(nextOccurrence(fixed, ms('2026-11-01T05:30:00.000Z'))).toBe(ms('2026-11-02T06:30:00.000Z'))
    expect(previousOccurrence(fixed, ms('2026-11-01T06:45:00.000Z'))).toBe(ms('2026-11-01T05:30:00.000Z'))
    expect(previousOccurrence(fixed, ms('2026-11-01T05:30:00.000Z'))).toBe(ms('2026-11-01T05:30:00.000Z'))
    expect(previewOccurrences(fixed, ms('2026-10-31T12:00:00.000Z'), 2)).toEqual([
      ms('2026-11-01T05:30:00.000Z'),
      ms('2026-11-02T06:30:00.000Z')
    ])
  })

  it('treats multiple minute values as an interval cron job', () => {
    const listed: ScheduleTrigger = { kind: 'cron', expression: '0,30 1 * * *', timezone: 'America/New_York' }
    expect(previewOccurrences(listed, ms('2026-11-01T04:00:00.000Z'), 4)).toEqual([
      ms('2026-11-01T05:00:00.000Z'),
      ms('2026-11-01T05:30:00.000Z'),
      ms('2026-11-01T06:00:00.000Z'),
      ms('2026-11-01T06:30:00.000Z')
    ])
  })

  it('interval job runs on both occurrences of a repeated wall time', () => {
    const intervalCron: ScheduleTrigger = { kind: 'cron', expression: '*/30 1 * * *', timezone: 'America/New_York' }
    expect(previewOccurrences(intervalCron, ms('2026-11-01T04:00:00.000Z'), 4)).toEqual([
      ms('2026-11-01T05:00:00.000Z'),
      ms('2026-11-01T05:30:00.000Z'),
      ms('2026-11-01T06:00:00.000Z'),
      ms('2026-11-01T06:30:00.000Z')
    ])
    expect(nextOccurrence(intervalCron, ms('2026-11-01T05:30:00.000Z'))).toBe(ms('2026-11-01T06:00:00.000Z'))
    expect(previousOccurrence(intervalCron, ms('2026-11-01T06:15:00.000Z'))).toBe(ms('2026-11-01T06:00:00.000Z'))
    expect(previousOccurrence(intervalCron, ms('2026-11-01T06:00:00.000Z'))).toBe(ms('2026-11-01T06:00:00.000Z'))
    expect(nextOccurrence(intervalCron, ms('2026-11-01T06:30:00.000Z'))).toBe(ms('2026-11-02T06:00:00.000Z'))
  })
})

describe('cron scheduling bounds and performance', () => {
  it('jumps across decades and previews bounded batches without scanning missed runs', () => {
    const utcDaily: ScheduleTrigger = { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' }
    const newYorkDaily: ScheduleTrigger = { kind: 'cron', expression: '0 9 * * *', timezone: 'America/New_York' }
    const start = performance.now()
    expect(nextOccurrence(utcDaily, ms('1970-01-01T00:00:00.000Z'))).toBe(ms('1970-01-01T09:00:00.000Z'))
    expect(previousOccurrence(utcDaily, ms('2100-06-15T12:00:00.000Z'))).toBe(ms('2100-06-15T09:00:00.000Z'))
    const preview = previewOccurrences(newYorkDaily, ms('2026-01-01T00:00:00.000Z'), 100)
    expect(preview).toHaveLength(100)
    expect(preview.every((value, index) => index === 0 || value > preview[index - 1])).toBe(true)
    expect(performance.now() - start).toBeLessThan(2000)
  })

  it('rejects invalid cursors for cron triggers', () => {
    const daily: ScheduleTrigger = { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' }
    expect(() => nextOccurrence(daily, Number.NaN)).toThrow(/afterMs/)
    expect(() => previousOccurrence(daily, 1.5)).toThrow(/atMs/)
  })

  it('does not throw at the JavaScript Date range edges', () => {
    const daily: ScheduleTrigger = { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' }
    const max = 8_640_000_000_000_000
    expect(nextOccurrence(daily, max)).toBeNull()
    expect(nextOccurrence(daily, max - 1)).toBeNull()
    expect(previousOccurrence(daily, -max + 1)).toBeNull()
  })
})
