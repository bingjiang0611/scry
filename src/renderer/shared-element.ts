import { MOTION, prefersReducedMotion } from './motion'

/**
 * Entry continuity without a shared-element framework: the destination node keeps its own
 * identity and starts life at the box it grew out of, so nothing is cloned and no layout
 * property is animated. Motion is transform-only; the caller owns the end state.
 */
export type MotionOrigin = { left: number; top: number; width: number; height: number }

// A tiny origin that arrives late (a renderer that was still laying out) must not scale a
// whole surface from a point, so the scale factor keeps a floor instead of reaching zero.
const MIN_SCALE = 0.35

export function originOf(node: Element | null | undefined): MotionOrigin | null {
  if (!node) return null
  const rect = node.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0
    ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
    : null
}

/**
 * `explicit` is a caller that knows the two boxes are the same thing (a thumbnail and its
 * lightbox). `auto` is a guessed origin taken from whatever had focus, so it only travels
 * when the boxes are near each other and similar in size: a settings dialog opened from a
 * small sidebar button keeps its own centred entrance instead of flying in from the corner
 * with its controls outside the viewport mid-animation.
 *
 * The frame scales about the surface centre, so the travel is the distance between the two
 * centres. A top-left delta would land the start box short by half the scale difference.
 */
export function originFrame(
  target: MotionOrigin,
  origin: MotionOrigin,
  mode: 'auto' | 'explicit' = 'explicit'
): string | null {
  if (target.width <= 0 || target.height <= 0) return null
  const dx = origin.left + origin.width / 2 - (target.left + target.width / 2)
  const dy = origin.top + origin.height / 2 - (target.top + target.height / 2)
  const naturalX = origin.width / target.width
  const naturalY = origin.height / target.height
  if (mode === 'auto') {
    const near = Math.abs(dx) <= target.width * 0.12 && Math.abs(dy) <= target.height * 0.12
    if (!near || naturalX < 0.55 || naturalY < 0.55) return null
  }
  // Even an explicit origin stays readable: the box never starts smaller than the floor and
  // never travels further than its own size.
  const sx = Math.min(1, Math.max(MIN_SCALE, naturalX))
  const sy = Math.min(1, Math.max(MIN_SCALE, naturalY))
  const x = Math.max(-target.width, Math.min(target.width, dx))
  const y = Math.max(-target.height, Math.min(target.height, dy))
  if (Math.abs(x) < 8 && Math.abs(y) < 8 && Math.abs(sx - 1) < 0.02 && Math.abs(sy - 1) < 0.02) return null
  return `translate(${x}px, ${y}px) scale(${sx}, ${sy})`
}

// A container-sized origin (body, a full-bleed panel) says nothing about where the surface
// came from; travelling from it would read as a slide in from the page corner.
function isMeaningful(origin: MotionOrigin): boolean {
  return origin.width < window.innerWidth * 0.9 || origin.height < window.innerHeight * 0.9
}

/** The first transform frame for a surface that grows out of `origin`, or null when the
 * origin says nothing useful. Callers that own a full entrance animation use this as its
 * start frame instead of running a second animation on the same element. */
export function originTransform(
  node: HTMLElement | null,
  origin: MotionOrigin | null,
  mode: 'auto' | 'explicit' = 'auto'
): string | null {
  if (!node || !origin || !isMeaningful(origin)) return null
  const rect = node.getBoundingClientRect()
  return originFrame({ left: rect.left, top: rect.top, width: rect.width, height: rect.height }, origin, mode)
}

export function animateFromOrigin(
  node: HTMLElement | null,
  origin: MotionOrigin | null,
  options: { duration?: number } = {}
): Animation | undefined {
  if (!node || !origin || prefersReducedMotion() || typeof node.animate !== 'function' || !isMeaningful(origin)) {
    return undefined
  }
  const rect = node.getBoundingClientRect()
  const frame = originFrame({ left: rect.left, top: rect.top, width: rect.width, height: rect.height }, origin)
  if (!frame) return undefined
  return node.animate([{ transform: frame }, { transform: 'none' }], {
    duration: options.duration ?? MOTION.durationMd,
    easing: MOTION.easeOutStrong,
    id: 'scry-shared'
  })
}

/**
 * One-shot handoff between two components that never share a render: the trigger records
 * the box it occupied, the surface consumes it on mount. Keys are plain strings so a
 * caller cannot accidentally reuse another surface's origin.
 */
const pendingOrigins = new Map<string, { origin: MotionOrigin; at: number }>()
// A handoff older than one interaction is stale: opening a surface from code (a retry, a
// restored session) must not inherit the direction of a click made long before it.
const ORIGIN_TTL_MS = 1500

export function rememberOrigin(key: string, node: Element | null | undefined): void {
  const origin = originOf(node)
  if (origin) pendingOrigins.set(key, { origin, at: Date.now() })
  else pendingOrigins.delete(key)
}

export function takeOrigin(key: string): MotionOrigin | null {
  const entry = pendingOrigins.get(key) ?? null
  pendingOrigins.delete(key)
  return entry && Date.now() - entry.at <= ORIGIN_TTL_MS ? entry.origin : null
}