export const STREAM_SPEED = 110
export const STREAM_LAG_SECONDS = 0.4

export interface PaceStep {
  readonly rate: number
  readonly take: number
}

/**
 * Characters to release this frame. A large backlog pulls the rate up so the
 * screen stays about `STREAM_LAG_SECONDS` behind the arrival, and the rate
 * approaches its target instead of snapping, so bursts read as acceleration.
 */
export function paceStep(rate: number, backlog: number, dt: number, speed = STREAM_SPEED): PaceStep {
  const seconds = Math.min(0.05, Math.max(0.001, dt))
  const target = Math.max(0.4 * speed, backlog / STREAM_LAG_SECONDS)
  const next = rate + (target - rate) * Math.min(1, seconds * 5)
  return { rate: next, take: next * seconds }
}