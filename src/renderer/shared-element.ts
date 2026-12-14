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
 * The start frame for a surface that grows out of `origin`, or null when the origin says
 * nothing useful. Callers that own a full entrance animation use this as its first frame
 * instead of running a second animation on the same element.
 */
/**
 * `explicit` is a caller that knows the two boxes are the same thing (a thumbnail and its
 * lightbox). `auto` is a guessed origin taken from whatever had focus, so it only travels
 * when the boxes are near each other and similar in size: a settings dialog opened from a
 * small sidebar button must keep its own centred entrance instead of flying in from the
 * corner and leaving its controls outside the viewport mid-animation.
 */
export function originTransform(
  node: HTMLElement | null,
  origin: MotionOrigin | null,
  mode: 'auto' | 'explicit' = 'auto'
): string | null {
  if (!node || !origin) return null
  // A container-sized origin (body, a full-bleed panel) says nothing about where the
  // surface came from; travelling from it would read as a slide in from the page corner.
  if (origin.width >= window.innerWidth * 0.9 && origin.height >= window.innerHeight * 0.9) return null
  const target = node.getBoundingClientRect()
  if (target.width <= 0 || target.height <= 0) return null
  let dx = origin.left - target.left
  let dy = origin.top - target.top
  let sx = origin.width / target.width
  let sy = origin.height / target.height
  if (mode === 'auto') {
    const near = Math.abs(dx) <= target.width * 0.12 && Math.abs(dy) <= target.height * 0.12
    if (!near || sx < 0.55 || sy < 0.55) return null
  }
  // Even an explicit origin stays readable: the box never starts smaller than the floor and
  // never travels further than its own size.
  sx = Math.min(1, Math.max(MIN_SCALE, sx))
  sy = Math.min(1, Math.max(MIN_SCALE, sy))
  dx = Math.max(-target.width, Math.min(target.width, dx))
  dy = Math.max(-target.height, Math.min(target.height, dy))
  if (Math.abs(dx) < 8 && Math.abs(dy) < 8 && Math.abs(sx - 1) < 0.02 && Math.abs(sy - 1) < 0.02) return null
  return `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`
}

export function animateFromOrigin(
  node: HTMLElement | null,
  origin: MotionOrigin | null,
  options: { duration?: number; minTravel?: number } = {}
): Animation | undefined {
  if (!node || !origin || prefersReducedMotion() || typeof node.animate !== 'function') return undefined
  // A container-sized origin (body, a full-bleed panel) says nothing about where the
  // surface came from; travelling from it would read as a slide in from the page corner.
  if (origin.width >= window.innerWidth * 0.9 && origin.height >= window.innerHeight * 0.9) return undefined
  const target = node.getBoundingClientRect()
  if (target.width <= 0 || target.height <= 0) return undefined
  const dx = origin.left - target.left
  const dy = origin.top - target.top
  const sx = Math.min(1, Math.max(MIN_SCALE, origin.width / target.width))
  const sy = Math.min(1, Math.max(MIN_SCALE, origin.height / target.height))
  const minTravel = options.minTravel ?? 8
  if (Math.abs(dx) < minTravel && Math.abs(dy) < minTravel && Math.abs(sx - 1) < 0.02 && Math.abs(sy - 1) < 0.02) {
    return undefined
  }
  return node.animate(
    [
      { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})` },
      { transform: 'none' }
    ],
    { duration: options.duration ?? MOTION.durationMd, easing: MOTION.easeOutStrong, id: 'scry-shared' }
  )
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