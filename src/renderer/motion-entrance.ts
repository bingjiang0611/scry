/**
 * One description of the entrance tokens, shared by the development tuning panel and its
 * tests. Nothing here touches the DOM; the panel writes the values this module derives.
 */

export type KindId = 'menu' | 'submenu' | 'panel' | 'tooltip' | 'content' | 'list' | 'toast' | 'view'

/** The dialog's stated damping default; the sampled curve cannot be read back as a ratio. */
export const DAMPING_DEFAULT = 0.68

export type RowId = 'squash' | 'scale' | 'damping' | 'bounce' | 'offset' | 'duration' | 'lag' | 'stagger'

export type Row = {
  id: RowId
  /** CSS custom property the row writes. */
  token: string
  min: number
  max: number
  step: number
  unit: '' | 'px' | 'ms'
}

export type Kind = {
  id: KindId
  /** Elements the kind covers, used by the panel's specimen classes. */
  rows: readonly Row[]
}

export const DURATION_TOKENS = [
  '--enter-menu-duration', '--enter-menu-opacity',
  '--enter-submenu-duration', '--enter-submenu-opacity',
  '--enter-tooltip-duration', '--enter-tooltip-opacity',
  '--enter-panel-duration', '--enter-panel-opacity',
  '--enter-content-duration', '--enter-content-exit-duration', '--enter-content-lag-duration',
  '--enter-list-duration',
  '--enter-toast-duration', '--enter-toast-opacity',
  '--enter-view-duration', '--enter-view-opacity',
  '--enter-exit-duration', '--enter-recede-duration'
] as const

const squash = (token: string): Row => ({ id: 'squash', token, min: 0.5, max: 1, step: 0.01, unit: '' })
const bounce = (token: string): Row => ({ id: 'bounce', token, min: 1, max: 2.2, step: 0.01, unit: '' })
const offset = (token: string): Row => ({ id: 'offset', token, min: 0, max: 24, step: 1, unit: 'px' })
const duration = (token: string): Row => ({ id: 'duration', token, min: 120, max: 420, step: 10, unit: 'ms' })

export const KINDS: readonly Kind[] = [
  { id: 'menu', rows: [squash('--enter-menu-squash'), offset('--enter-menu-offset'), bounce('--enter-menu-curve')] },
  { id: 'submenu', rows: [squash('--enter-submenu-squash'), offset('--enter-submenu-offset'), bounce('--enter-submenu-curve')] },
  {
    id: 'panel',
    rows: [
      { id: 'scale', token: '--enter-panel-scale', min: 0.6, max: 1, step: 0.01, unit: '' },
      { id: 'damping', token: '--enter-panel-curve', min: 0.35, max: 1, step: 0.01, unit: '' }
    ]
  },
  { id: 'tooltip', rows: [duration('--enter-tooltip-duration'), offset('--enter-tooltip-offset')] },
  {
    id: 'content',
    rows: [duration('--enter-content-duration'), offset('--enter-content-slide'), { id: 'lag', token: '--enter-content-lag', min: 0, max: 120, step: 5, unit: 'ms' }]
  },
  {
    id: 'list',
    rows: [duration('--enter-list-duration'), offset('--enter-list-rise'), { id: 'stagger', token: '--enter-list-stagger', min: 0, max: 80, step: 5, unit: 'ms' }]
  },
  { id: 'toast', rows: [duration('--enter-toast-duration'), offset('--enter-toast-offset')] },
  { id: 'view', rows: [duration('--enter-view-duration'), offset('--enter-view-offset')] }
]

/** Curve token each kind draws its plot from, and the duration that plot spans. */
export const PLOT: Record<KindId, { curve: string; duration: string }> = {
  menu: { curve: '--enter-menu-curve', duration: '--enter-menu-duration' },
  submenu: { curve: '--enter-submenu-curve', duration: '--enter-submenu-duration' },
  panel: { curve: '--enter-panel-curve', duration: '--enter-panel-duration' },
  tooltip: { curve: '--enter-tooltip-curve', duration: '--enter-tooltip-duration' },
  content: { curve: '--enter-content-curve', duration: '--enter-content-duration' },
  list: { curve: '--enter-list-curve', duration: '--enter-list-duration' },
  toast: { curve: '--enter-toast-curve', duration: '--enter-toast-duration' },
  view: { curve: '--enter-view-curve', duration: '--enter-view-duration' }
}

const KEYWORD_CURVES: Record<string, readonly [number, number, number, number]> = {
  linear: [0, 0, 1, 1],
  ease: [0.25, 0.1, 0.25, 1],
  'ease-in': [0.42, 0, 1, 1],
  'ease-out': [0, 0, 0.58, 1],
  'ease-in-out': [0.42, 0, 0.58, 1]
}

export function parseMilliseconds(value: string): number | null {
  const parsed = Number.parseFloat(value)
  if (!Number.isFinite(parsed)) return null
  return value.trim().endsWith('ms') ? parsed : parsed * 1000
}

export function parseCubicBezier(value: string): [number, number, number, number] | null {
  const match = /^cubic-bezier\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)$/.exec(value.trim())
  const keyword = KEYWORD_CURVES[value.trim()]
  if (keyword) return [...keyword]
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])]
}

export function parseLinear(value: string): number[] | null {
  const match = /^linear\((.*)\)$/.exec(value.trim())
  if (!match) return null
  const numbers = match[1].split(',').map((item) => Number.parseFloat(item))
  return numbers.every((item) => Number.isFinite(item)) ? numbers : null
}

const bezier = (t: number, a: number, b: number): number => {
  const inverse = 1 - t
  return 3 * inverse * inverse * t * a + 3 * inverse * t * t * b + t * t * t
}

/** y at a given x: the control points give x as well, so solve for t first. */
export function cubicBezierY(x1: number, y1: number, x2: number, y2: number, x: number): number {
  let low = 0
  let high = 1
  for (let step = 0; step < 24; step += 1) {
    const middle = (low + high) / 2
    if (bezier(middle, x1, x2) < x) low = middle
    else high = middle
  }
  return bezier((low + high) / 2, y1, y2)
}

/** Progress over normalised time for any easing the tokens can hold. */
export function sampleCurve(curve: string, count = 60): number[] {
  const points = parseLinear(curve)
  if (points) {
    return Array.from({ length: count }, (_, index) => {
      const position = (index / (count - 1)) * (points.length - 1)
      const low = Math.floor(position)
      const high = Math.min(points.length - 1, low + 1)
      const mix = position - low
      return points[low] + (points[high] - points[low]) * mix
    })
  }
  const cubic = parseCubicBezier(curve)
  if (cubic) return Array.from({ length: count }, (_, index) => cubicBezierY(cubic[0], cubic[1], cubic[2], cubic[3], index / (count - 1)))
  // A keyframe name or an unparsable value: draw a straight settle rather than nothing.
  return Array.from({ length: count }, (_, index) => index / (count - 1))
}

export type CurveReading = { samples: number[]; peak: number; peakPercent: number; peakMs: number; overshoot: boolean }

export function readCurve(curve: string, durationMs: number, count = 60): CurveReading {
  const samples = sampleCurve(curve, count)
  let peakIndex = 0
  for (let index = 1; index < samples.length; index += 1) if (samples[index] > samples[peakIndex]) peakIndex = index
  const peak = samples[peakIndex]
  return {
    samples,
    peak,
    peakPercent: (peak - 1) * 100,
    peakMs: (peakIndex / (samples.length - 1)) * durationMs,
    overshoot: peak > 1
  }
}

/** The menu bounce is the curve's first control point: cubic-bezier(0.2, y1, 0.35, 1). */
export function bounceCurve(y1: number): string {
  return `cubic-bezier(0.2, ${Number(y1.toFixed(2))}, 0.35, 1)`
}

export function bounceY1(curve: string): number {
  const cubic = parseCubicBezier(curve)
  return cubic ? cubic[1] : 1.45
}

/** A sampled spring for the dialog: settle inside the duration, overshoot follows ζ. */
export function springCurve(zeta: number, durationMs: number, count = 20): string {
  const omega = (4 / Math.max(0.05, zeta)) / (Math.max(1, durationMs) / 1000)
  const damped = omega * Math.sqrt(Math.max(0, 1 - zeta * zeta))
  const samples = Array.from({ length: count + 1 }, (_, index) => {
    const time = (index / count) * (durationMs / 1000)
    const value = 1 - Math.exp(-zeta * omega * time) * (Math.cos(damped * time) + (zeta / Math.sqrt(Math.max(1e-6, 1 - zeta * zeta))) * Math.sin(damped * time))
    return Number(value.toFixed(4))
  })
  samples[samples.length - 1] = 1
  return `linear(${samples.join(', ')})`
}

export function formatToken(name: string, value: string): string {
  return `  ${name}: ${value};`
}

/** Numeric value of a token, for a slider handle. */
export function tokenNumber(value: string): number {
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : 0
}

export function formatValue(row: Row, value: number): string {
  const rounded = row.step >= 1 ? Math.round(value) : Number(value.toFixed(2))
  return row.id === 'damping' ? rounded.toFixed(2) : `${rounded}${row.unit}`
}

/** What the row writes for a handle position. */
export function rowTokenValue(row: Row, value: number): string {
  if (row.id === 'bounce') return bounceCurve(value)
  if (row.id === 'damping') return springCurve(value, 180)
  if (row.unit === 'ms') return `${Math.round(value)}ms`
  if (row.unit === 'px') return `${Math.round(value)}px`
  return String(Number(value.toFixed(2)))
}