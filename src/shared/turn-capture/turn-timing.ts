import type { ProviderId } from '../provider.js'
import { resultWallTiming, type ResultWallTiming } from '../result-timing.js'

export type TurnTiming = ResultWallTiming

type TimingEvent = {
  kind: string
  stage: string
  ts: string
  durationMs?: number
  text?: string
}


export function canonicalTurnTiming(events: readonly TimingEvent[]): TurnTiming | null {
  return resultWallTiming(events) ?? null
}


export function canonicalOrObservedTurnTiming(
  events: readonly TimingEvent[],
  providerId: ProviderId,
  status: 'completed' | 'failed' | 'cancelled' | 'interrupted',
  observed?: TurnTiming
): TurnTiming | null {
  const observedTiming = (() => {
    if (!observed) return null
    const started = Date.parse(observed.startedAt)
    const completed = Date.parse(observed.completedAt)
    if (
      !Number.isFinite(started) ||
      !Number.isFinite(completed) ||
      !Number.isFinite(observed.durationMs) ||
      observed.durationMs < 0 ||
      Math.max(0, completed - started) !== observed.durationMs
    ) return null
    return observed
  })()




  if (providerId === 'claude' && observedTiming) return observedTiming
  const canonical = canonicalTurnTiming(events)
  if (canonical) return canonical
  if ((providerId === 'qoder' || providerId === 'opencode') && status !== 'completed') return observedTiming
  return null
}