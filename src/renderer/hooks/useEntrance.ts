import { useEffect, useRef } from 'react'
import { prefersReducedMotion } from '../motion'

/**
 * Entrances the Web Animations API has to drive, because CSS keyframes cannot start an
 * exit from the frame an entrance reached. Only the centred dialog uses this path today;
 * menus, drilling views and the hover card stay on the CSS entrance tokens in motion.css.
 *
 * Every value is read from those same tokens, so the development tuning panel moves this
 * path and the CSS path together.
 */
export type EntranceKind = 'panel'

type EntranceTokens = {
  duration: number
  curve: string
  opacity: number
  offset: string
  scale: number
  exit: number
  exitScale: number
}

type Frame = { transform: string; opacity: string }

const FALLBACK: EntranceTokens = {
  duration: 180,
  curve: 'cubic-bezier(0.18, 1.32, 0.32, 1)',
  opacity: 80,
  offset: '8px',
  scale: 0.94,
  exit: 150,
  exitScale: 0.98
}
const LATE_OPEN_MS = 280
const REDUCED_MOTION_MS = 150

function milliseconds(value: string, fallback: number): number {
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

export function readEntranceTokens(node: HTMLElement, kind: EntranceKind): EntranceTokens {
  const style = getComputedStyle(node)
  const token = (suffix: string): string => style.getPropertyValue(`--enter-${suffix}`).trim()
  const scale = Number.parseFloat(token(`${kind}-scale`))
  const exitScale = Number.parseFloat(token('exit-scale'))
  const sampled = token(`${kind}-curve`)
  // A sampled spring is only usable when this engine parses it; otherwise the plain curve
  // stays in charge and nothing throws inside Element.animate().
  const curve = sampled && CSS.supports('animation-timing-function', sampled) ? sampled : FALLBACK.curve
  return {
    duration: milliseconds(token(`${kind}-duration`), FALLBACK.duration),
    curve,
    opacity: milliseconds(token(`${kind}-opacity`), FALLBACK.opacity),
    offset: token(`${kind}-offset`) || FALLBACK.offset,
    scale: Number.isFinite(scale) ? scale : FALLBACK.scale,
    exit: milliseconds(token('exit-duration'), FALLBACK.exit),
    exitScale: Number.isFinite(exitScale) ? exitScale : FALLBACK.exitScale
  }
}

let lastInteractionAt = 0
if (typeof document !== 'undefined') {
  const stamp = (): void => { lastInteractionAt = performance.now() }
  document.addEventListener('pointerdown', stamp, true)
  document.addEventListener('keydown', stamp, true)
}

/** An entrance the trigger had to wait for shows at once: the motion budget is spent. */
export function shouldSkipEntrance(now: number, openedBy: number = lastInteractionAt): boolean {
  return openedBy > 0 && now - openedBy > LATE_OPEN_MS
}

function currentFrame(node: HTMLElement): Frame {
  const style = getComputedStyle(node)
  return { transform: style.transform, opacity: style.opacity }
}

/** `originFrame` lets the caller start the box at the element it grew out of (a clicked
 * row, a thumbnail). It only replaces the first transform frame: duration, curve, opacity,
 * exit and the late-open budget stay in this one owner. */
export function useEntrance(
  node: { readonly current: HTMLElement | null },
  present: boolean,
  kind: EntranceKind,
  originFrame?: () => string | null
): void {
  const phase = useRef<'idle' | 'enter' | 'exit'>('idle')
  const entering = useRef<Animation[]>([])
  const leaving = useRef<Animation>()

  useEffect(() => {
    const element = node.current
    if (!element || typeof element.animate !== 'function') return
    // A drawer or sheet variant slides from its own CSS keyframes; a second WAAPI
    // transform would stack on top of it, so the CSS owner keeps both entrance and exit.
    if (kind === 'panel' && element.matches('.modal--drawer')) return
    const reduced = prefersReducedMotion()

    if (present) {
      if (phase.current === 'enter') return
      const resuming = phase.current === 'exit'
      const from = resuming ? currentFrame(element) : null
      leaving.current?.cancel()
      leaving.current = undefined
      if (!resuming && shouldSkipEntrance(performance.now())) {
        phase.current = 'idle'
        return
      }
      const tokens = readEntranceTokens(element, kind)
      const start = from ?? { transform: originFrame?.() ?? `translateY(${tokens.offset}) scale(${tokens.scale})`, opacity: '0' }
      const animations: Animation[] = []
      if (!reduced) {
        // `add` keeps a transform the element already carries, such as translate(-50%).
        animations.push(element.animate([{ transform: start.transform }, { transform: 'none' }], {
          duration: tokens.duration, easing: tokens.curve, composite: from ? 'replace' : 'add', fill: 'backwards'
        }))
      }
      // Opacity is additive by nature, so it always replaces instead of adding.
      animations.push(element.animate([{ opacity: start.opacity }, { opacity: '1' }], {
        duration: reduced ? REDUCED_MOTION_MS : tokens.opacity, easing: 'ease-out', fill: 'backwards'
      }))
      entering.current = animations
      phase.current = 'enter'
      return
    }

    if (phase.current === 'exit') return
    const from = currentFrame(element)
    for (const animation of entering.current) animation.cancel()
    entering.current = []
    const tokens = readEntranceTokens(element, kind)
    leaving.current = element.animate([
      { transform: reduced ? 'none' : from.transform, opacity: from.opacity },
      { transform: reduced ? 'none' : `scale(${tokens.exitScale})`, opacity: '0' }
    ], { duration: reduced ? REDUCED_MOTION_MS : tokens.exit, easing: 'ease-in', fill: 'both' })
    phase.current = 'exit'
  }, [present, kind, node, originFrame])
}