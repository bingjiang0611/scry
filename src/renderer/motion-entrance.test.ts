import { describe, expect, it } from 'vitest'
import {
  DAMPING_DEFAULT, KINDS, PLOT, bounceCurve, bounceY1, formatToken, formatValue, parseCubicBezier,
  parseLinear, parseMilliseconds, readCurve, rowTokenValue, springCurve
} from './motion-entrance'

describe('entrance tokens', () => {
  it('reads the menu bounce back as the overshoot it draws', () => {
    const reading = readCurve(bounceCurve(1.45), 360)
    expect(reading.peakPercent).toBeCloseTo(6.6, 1)
    expect(reading.peakMs).toBeGreaterThan(100)
    expect(reading.overshoot).toBe(true)
  })

  it('samples a spring from its damping ratio', () => {
    const soft = readCurve(springCurve(0.68, 180), 180)
    expect(soft.peakPercent).toBeGreaterThan(3)
    expect(soft.peakPercent).toBeLessThan(9)
    expect(readCurve(springCurve(1, 180), 180).overshoot).toBe(false)
  })

  it('parses every curve form the tokens use', () => {
    expect(parseCubicBezier('ease-out')).toEqual([0, 0, 0.58, 1])
    expect(parseLinear('linear(0, 0.5, 1)')).toEqual([0, 0.5, 1])
    expect(parseMilliseconds('150ms')).toBe(150)
    // The panel multiplies durations by a speed factor, so a var() cannot be one of them.
    expect(parseMilliseconds('var(--duration-exit-sm)')).toBeNull()
  })

  it('describes every kind with rows that write entrance tokens', () => {
    for (const kind of KINDS) {
      expect(kind.rows.length).toBeGreaterThan(0)
      for (const row of kind.rows) expect(row.token).toMatch(/^--enter-/)
      expect(PLOT[kind.id].curve).toMatch(/^--enter-/)
    }
    expect(KINDS.find((kind) => kind.id === 'panel')?.rows.map((row) => row.id)).toEqual(['scale', 'damping'])
  })

  it('formats a value with the unit its row asks for', () => {
    expect(formatValue({ id: 'offset', token: 't', min: 0, max: 24, step: 1, unit: 'px' }, 8)).toBe('8px')
    expect(rowTokenValue({ id: 'duration', token: 't', min: 120, max: 420, step: 10, unit: 'ms' }, 240)).toBe('240ms')
    expect(formatToken('--enter-menu-offset', '6px')).toBe('  --enter-menu-offset: 6px;')
    expect(DAMPING_DEFAULT).toBe(0.68)
    expect(bounceY1('cubic-bezier(0.2, 1.9, 0.35, 1)')).toBe(1.9)
  })
})