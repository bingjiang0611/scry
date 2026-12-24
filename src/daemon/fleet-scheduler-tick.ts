import type { Schedule } from '../shared/fleet'
import type { FleetSchedulerClock } from './fleet-scheduler-ports'

export const DEFAULT_LATE_TOLERANCE_MS = 60_000

export type FleetScheduleTickDecision =
  | { kind: 'idle' }
  | { kind: 'due'; scheduledFor: number; lateMs: number }
  | {
      kind: 'missed'
      scheduledFor: number
      lateMs: number
      /** Next occurrence strictly after `now`; intermediate missed occurrences are not caught up. */
      nextRunAt: number | null
      state: 'active' | 'completed'
    }

export interface FleetScheduleTickInput {
  schedule: Schedule
  now: number
  clock: FleetSchedulerClock
  lateToleranceMs?: number
}

/**
 * Decide what one active schedule needs at `now`.
 * - `due`: the persisted nextRunAt is within the lateness tolerance and may dispatch.
 * - `missed`: the occurrence was missed (sleep/offline); it is failed without catch-up and the
 *   schedule advances to the first occurrence strictly after `now`.
 */
export function decideScheduleTick(input: FleetScheduleTickInput): FleetScheduleTickDecision {
  const { schedule, now, clock } = input
  if (schedule.state !== 'active' || schedule.nextRunAt === null) return { kind: 'idle' }
  const scheduledFor = schedule.nextRunAt
  if (now < scheduledFor) return { kind: 'idle' }
  const lateMs = now - scheduledFor
  const tolerance = Math.max(0, input.lateToleranceMs ?? DEFAULT_LATE_TOLERANCE_MS)
  if (lateMs <= tolerance) return { kind: 'due', scheduledFor, lateMs }
  const nextRunAt = clock.nextOccurrence(schedule.trigger, now)
  return {
    kind: 'missed',
    scheduledFor,
    lateMs,
    nextRunAt,
    state: nextRunAt === null ? 'completed' : 'active'
  }
}

/** First occurrence strictly after `scheduledFor`; null means the schedule has no future occurrence. */
export function nextOccurrenceAfter(
  clock: FleetSchedulerClock,
  schedule: Pick<Schedule, 'trigger'>,
  scheduledFor: number
): number | null {
  return clock.nextOccurrence(schedule.trigger, scheduledFor)
}

/** Recompute a future occurrence for an active schedule (for example after resume or recovery). */
export function nextRunAtFromNow(
  clock: FleetSchedulerClock,
  schedule: Pick<Schedule, 'trigger'>,
  now: number
): number | null {
  return clock.nextOccurrence(schedule.trigger, now)
}
