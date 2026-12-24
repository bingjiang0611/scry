import { Cron } from 'croner'

export type ScheduleTrigger =
  | { kind: 'once'; at: number }
  | { kind: 'interval'; everyMs: number; anchorAt: number }
  | { kind: 'cron'; expression: string; timezone: string }

type CronTrigger = Extract<ScheduleTrigger, { kind: 'cron' }>
type IntervalTrigger = Extract<ScheduleTrigger, { kind: 'interval' }>

export const FLEET_MIN_INTERVAL_MS = 1000

const MAX_TIMESTAMP_MS = 8_640_000_000_000_000
const MAX_PREVIEW_COUNT = 100
const MAX_COMPILED_CRONS = 64
const CRON_MODE = '5-part'
const CRON_FIELDS = ['minute', 'hour', 'day-of-month', 'month', 'day-of-week']
const MONTH_NAMES = new Set(['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'])
const WEEKDAY_NAMES = new Set(['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'])
const compiledCrons = new Map<string, Cron>()

function invalid(message: string): Error {
  return new Error(`Invalid schedule trigger: ${message}`)
}

function assertTimestamp(value: unknown, name: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || Math.abs(value) > MAX_TIMESTAMP_MS) {
    throw invalid(`${name} must be a safe integer epoch millisecond within the JavaScript Date range`)
  }
}

function assertIntervalDuration(value: unknown, name: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < FLEET_MIN_INTERVAL_MS) {
    throw invalid(`${name} must be a safe integer of at least ${FLEET_MIN_INTERVAL_MS} milliseconds`)
  }
}

function validateTimezone(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim() || /^[+-]/.test(value)) {
    throw invalid('timezone must be an IANA timezone name, not a numeric offset')
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(0)
  } catch {
    throw invalid(`timezone "${value}" is not a valid IANA timezone`)
  }
}

function validateCronValue(raw: string, fieldIndex: number): void {
  if (/^\d+$/.test(raw)) return
  const names = fieldIndex === 3 ? MONTH_NAMES : fieldIndex === 4 ? WEEKDAY_NAMES : undefined
  if (names && /^[A-Za-z]{3}$/.test(raw) && names.has(raw.toUpperCase())) return
  throw invalid(`invalid cron ${CRON_FIELDS[fieldIndex]} value "${raw}"`)
}

function validateCronField(field: string, fieldIndex: number): void {
  if (field.length === 0) throw invalid(`cron ${CRON_FIELDS[fieldIndex]} field is empty`)
  for (const item of field.split(',')) {
    if (item.length === 0) throw invalid(`cron ${CRON_FIELDS[fieldIndex]} field has an empty list item`)
    const slash = item.indexOf('/')
    if (slash !== -1 && item.indexOf('/', slash + 1) !== -1) {
      throw invalid(`cron ${CRON_FIELDS[fieldIndex]} item "${item}" has more than one step`)
    }
    const base = slash === -1 ? item : item.slice(0, slash)
    if (slash !== -1) {
      const step = item.slice(slash + 1)
      if (!/^\d+$/.test(step) || Number(step) <= 0) {
        throw invalid(`cron ${CRON_FIELDS[fieldIndex]} item "${item}" has an invalid step`)
      }
    }
    if (base === '*') continue
    if (base.includes('-')) {
      const bounds = base.split('-')
      if (bounds.length !== 2 || bounds[0].length === 0 || bounds[1].length === 0) {
        throw invalid(`invalid cron ${CRON_FIELDS[fieldIndex]} range "${item}"`)
      }
      validateCronValue(bounds[0], fieldIndex)
      validateCronValue(bounds[1], fieldIndex)
      continue
    }
    if (slash !== -1) throw invalid(`cron ${CRON_FIELDS[fieldIndex]} stepping requires * or a range in "${item}"`)
    validateCronValue(base, fieldIndex)
  }
}

function normalizeCronExpression(expression: unknown): string {
  if (typeof expression !== 'string') throw invalid('cron expression must be a string')
  const trimmed = expression.trim()
  if (trimmed.length === 0) throw invalid('cron expression must not be empty')
  const fields = trimmed.split(/\s+/)
  if (fields.length !== 5) {
    throw invalid(`cron expression must have exactly 5 fields, got ${fields.length}`)
  }
  fields.forEach((field, index) => validateCronField(field, index))
  return fields.join(' ')
}

function compileCron(expression: unknown, timezone: string): Cron {
  const normalized = normalizeCronExpression(expression)
  const key = `${timezone}\u0000${normalized}`
  const cached = compiledCrons.get(key)
  if (cached) {
    compiledCrons.delete(key)
    compiledCrons.set(key, cached)
    return cached
  }
  let cron: Cron
  try {
    cron = new Cron(normalized, { timezone, mode: CRON_MODE, paused: true })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw invalid(`cron expression "${String(expression)}" is invalid: ${detail}`)
  }
  if (compiledCrons.size >= MAX_COMPILED_CRONS) {
    const oldest = compiledCrons.keys().next().value
    if (oldest !== undefined) compiledCrons.delete(oldest)
  }
  compiledCrons.set(key, cron)
  return cron
}

export function validateTrigger(trigger: ScheduleTrigger): void {
  if (typeof trigger !== 'object' || trigger === null) throw invalid('trigger must be an object')
  const record = trigger as unknown as Record<string, unknown>
  switch (record.kind) {
    case 'once':
      assertTimestamp(record.at, 'at')
      return
    case 'interval':
      assertIntervalDuration(record.everyMs, 'everyMs')
      assertTimestamp(record.anchorAt, 'anchorAt')
      return
    case 'cron':
      validateTimezone(record.timezone)
      compileCron(record.expression, record.timezone)
      return
    default:
      throw invalid(`unknown trigger kind "${String(record.kind)}"`)
  }
}

function nextInterval(trigger: IntervalTrigger, afterMs: number): number | null {
  if (afterMs < trigger.anchorAt) return trigger.anchorAt
  const step = trigger.everyMs
  const k = Math.floor((afterMs - trigger.anchorAt) / step) + 1
  let next = trigger.anchorAt + k * step
  if (!Number.isSafeInteger(next)) return null
  while (next <= afterMs) {
    const candidate = next + step
    if (!Number.isSafeInteger(candidate)) return null
    next = candidate
  }
  while (next - step > afterMs && next - step >= trigger.anchorAt && Number.isSafeInteger(next - step)) {
    next -= step
  }
  return next <= MAX_TIMESTAMP_MS ? next : null
}

function previousInterval(trigger: IntervalTrigger, atMs: number): number | null {
  if (atMs < trigger.anchorAt) return null
  const step = trigger.everyMs
  const k = Math.floor((atMs - trigger.anchorAt) / step)
  let previous = trigger.anchorAt + k * step
  if (!Number.isSafeInteger(previous)) return null
  while (previous > atMs) {
    const candidate = previous - step
    if (candidate < trigger.anchorAt || !Number.isSafeInteger(candidate)) return null
    previous = candidate
  }
  while (Number.isSafeInteger(previous + step) && previous + step <= atMs) previous += step
  return previous <= atMs ? previous : null
}

function nextCron(trigger: CronTrigger, afterMs: number): number | null {
  const cron = compileCron(trigger.expression, trigger.timezone)
  let next: Date | null
  try {
    next = cron.nextRun(new Date(Math.floor(afterMs)))
  } catch (error) {
    if (error instanceof RangeError) return null
    throw error
  }
  if (!next) return null
  const ms = next.getTime()
  return Number.isSafeInteger(ms) && ms > afterMs ? ms : null
}

function previousCron(trigger: CronTrigger, atMs: number): number | null {
  const cron = compileCron(trigger.expression, trigger.timezone)
  const referenceMs = Math.floor(atMs) + 1
  if (referenceMs > MAX_TIMESTAMP_MS) return null
  let results: Date[]
  try {
    results = cron.previousRuns(1, new Date(referenceMs))
  } catch (error) {
    if (error instanceof RangeError) return null
    throw error
  }
  const previous = results[0]
  if (!previous) return null
  const ms = previous.getTime()
  return Number.isSafeInteger(ms) && ms <= atMs ? ms : null
}

function nextValidated(trigger: ScheduleTrigger, afterMs: number): number | null {
  switch (trigger.kind) {
    case 'once':
      return trigger.at > afterMs ? trigger.at : null
    case 'interval':
      return nextInterval(trigger, afterMs)
    case 'cron':
      return nextCron(trigger, afterMs)
  }
}

function previousValidated(trigger: ScheduleTrigger, atMs: number): number | null {
  switch (trigger.kind) {
    case 'once':
      return trigger.at <= atMs ? trigger.at : null
    case 'interval':
      return previousInterval(trigger, atMs)
    case 'cron':
      return previousCron(trigger, atMs)
  }
}

export function nextOccurrence(trigger: ScheduleTrigger, afterMs: number): number | null {
  validateTrigger(trigger)
  assertTimestamp(afterMs, 'afterMs')
  return nextValidated(trigger, afterMs)
}

export function previousOccurrence(trigger: ScheduleTrigger, atMs: number): number | null {
  validateTrigger(trigger)
  assertTimestamp(atMs, 'atMs')
  return previousValidated(trigger, atMs)
}

export function previewOccurrences(trigger: ScheduleTrigger, afterMs: number, count: number): number[] {
  validateTrigger(trigger)
  assertTimestamp(afterMs, 'afterMs')
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > MAX_PREVIEW_COUNT) {
    throw invalid(`count must be an integer between 0 and ${MAX_PREVIEW_COUNT}`)
  }
  const occurrences: number[] = []
  let cursor = afterMs
  while (occurrences.length < count) {
    const next = nextValidated(trigger, cursor)
    if (next === null || next <= cursor) break
    occurrences.push(next)
    cursor = next
  }
  return occurrences
}
