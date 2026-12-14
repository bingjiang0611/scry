import { flushSync } from 'react-dom'
import { MOTION, prefersReducedMotion, subscribeReducedMotion } from './motion'
import { takeOrigin } from './shared-element'

type StructuralKind = 'page' | 'session' | 'theme'
let cancelActive: (() => void) | null = null

// Sidebar rows sit anywhere vertically, so the travel is clamped to a short, legible move
// instead of scrolling a whole transcript across the screen.
const MAX_SESSION_TRAVEL = 24
const PAGE_TRAVEL = 12

export function cancelStructuralMotion(): void {
  cancelActive?.()
}

/**
 * Live DOM only: commits and errors remain synchronous; captured-page hit testing is never used.
 * `direction` is the page-order direction; a session switch instead travels from the row that
 * was clicked, which the sidebar records before selecting.
 */
export function runStructuralTransition(
  kind: StructuralKind,
  commit: () => void,
  options: { direction?: 1 | -1 } = {}
): void {
  cancelStructuralMotion()
  flushSync(commit)
  if (typeof document === 'undefined' || document.hidden || typeof Element.prototype.animate !== 'function') return
  // User-approved exception: theme changes immediately, without a whole-window snapshot.
  if (kind === 'theme') return
  const page = Array.from(document.querySelectorAll<HTMLElement>('.main-content')).find(node => node.getClientRects().length > 0)
  if (!page) return
  const reduced = prefersReducedMotion()
  const origin = kind === 'session' ? takeOrigin('session-row') : null
  // Only a session switch with a recorded row needs the page box; everything else stays
  // measurable on a harness that stubs the page node without geometry.
  const pageBox = origin ? page.getBoundingClientRect() : null
  const travel = kind === 'page'
    ? (options.direction ?? 1) * PAGE_TRAVEL
    : origin && pageBox
      ? Math.max(-MAX_SESSION_TRAVEL, Math.min(MAX_SESSION_TRAVEL,
        origin.top + origin.height / 2 - (pageBox.top + pageBox.height / 2)))
      : 6
  const frames = reduced
    ? [{ opacity: 0 }, { opacity: 1 }]
    : kind === 'page'
      ? [{ opacity: 0, transform: `translateX(${travel}px)` }, { opacity: 1, transform: 'none' }]
      : [{ opacity: 0, transform: `translateY(${travel}px)` }, { opacity: 1, transform: 'none' }]
  const animation = page.animate(frames, {
    duration: reduced ? MOTION.durationReduced : MOTION.durationMd,
    easing: MOTION.easeOut
  })
  animation.id = 'scry-structure'
  const unsubscribe = subscribeReducedMotion(value => { if (value) cancel() })
  const finish = (): void => {
    if (cancelActive !== cancel) return
    cancelActive = null
    unsubscribe()
  }
  const cancel = (): void => { animation.cancel(); finish() }
  cancelActive = cancel
  void animation.finished.then(finish, finish)
}