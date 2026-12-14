import { describe, expect, it } from 'vitest'
import { paceStep, STREAM_SPEED } from './pace'

/** Steady arrival at `inflowPerSecond`; returns how much text is still buffered. */
function simulate(inflowPerSecond: number, seconds = 3): number {
  let rate = 0
  let backlog = 0
  const dt = 1 / 60
  for (let frame = 0; frame < seconds * 60; frame += 1) {
    backlog += inflowPerSecond * dt
    const step = paceStep(rate, backlog, dt)
    rate = step.rate
    backlog = Math.max(0, backlog - step.take)
  }
  return backlog
}

describe('paceStep', () => {
  it('never drops below 40% of the speed while a buffer is waiting', () => {
    const { take } = paceStep(STREAM_SPEED, 0, 1 / 60)
    expect(take).toBeGreaterThanOrEqual(0.4 * STREAM_SPEED / 60 - 1e-9)
  })

  it('speeds up gently when a large chunk lands', () => {
    const calm = paceStep(STREAM_SPEED, 0, 1 / 60)
    const burst = paceStep(STREAM_SPEED, 400, 1 / 60)
    expect(burst.rate).toBeGreaterThan(calm.rate)
    expect(burst.rate).toBeLessThan(3 * STREAM_SPEED)
  })

  it('settles about 0.4s of text behind a steady stream', () => {
    // 110 chars/s * 0.4s ≈ 44 characters still in the buffer.
    expect(simulate(110)).toBeGreaterThan(20)
    expect(simulate(110)).toBeLessThan(70)
  })

  it('catches up after a burst instead of falling further behind', () => {
    const backlog = simulate(400)
    expect(backlog).toBeGreaterThan(20)
    expect(backlog).toBeLessThan(260)
  })

  it('clamps huge frame gaps instead of dumping the buffer at once', () => {
    const step = paceStep(STREAM_SPEED, 5_000, 5)
    expect(step.take).toBeLessThanOrEqual(step.rate * 0.05 + 1e-9)
  })
})