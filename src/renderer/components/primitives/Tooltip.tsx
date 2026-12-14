import { useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useBrowserLayoutEffect } from '../../hooks/usePresence'
import './tooltip.css'

/**
 * Text tooltips exist for exactly one job: showing the full value of text that layout
 * had to cut. Callers decide when that is true (see CutText); this module owns the
 * bubble, its placement and the timing shared across a list.
 */

export const TOOLTIP_HOVER_DELAY_MS = 400
/** While the reader moves along a row of cut text, the next one opens with no wait. */
const FOLLOW_WINDOW_MS = 1200
const VIEWPORT_EDGE = 8
const GAP = 8

let lastShownAt: number | null = null

export function tooltipHoverDelay(now = Date.now()): number {
  if (lastShownAt === null) return TOOLTIP_HOVER_DELAY_MS
  return now - lastShownAt < FOLLOW_WINDOW_MS ? 0 : TOOLTIP_HOVER_DELAY_MS
}

export function noteTooltipShown(now = Date.now()): void {
  lastShownAt = now
}

export function resetTooltipMemory(): void {
  lastShownAt = null
}

type Placement = 'above' | 'below'

type TooltipBubbleProps = {
  id: string
  /** The cut text the bubble describes; also the source of its type. */
  anchor: HTMLElement
  children: ReactNode
}

/**
 * Places the bubble above the text with its start lined up and the arrow pointing at
 * the text, or below when there is no room above. It stays inside the viewport and
 * never takes pointer events, so it cannot cover the row the reader is moving to.
 */
export function TooltipBubble({ id, anchor, children }: TooltipBubbleProps) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [box, setBox] = useState<{ left: number; top: number; placement: Placement; arrow: number; font: string } | null>(null)
  useBrowserLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    const anchorBox = anchor.getBoundingClientRect()
    const width = node.offsetWidth
    const height = node.offsetHeight
    const placement: Placement = anchorBox.top - height - GAP >= VIEWPORT_EDGE ? 'above' : 'below'
    const top = placement === 'above' ? anchorBox.top - height - GAP : anchorBox.bottom + GAP
    const left = Math.max(VIEWPORT_EDGE, Math.min(anchorBox.left, window.innerWidth - width - VIEWPORT_EDGE))
    const arrow = Math.max(12, Math.min(anchorBox.left + anchorBox.width / 2 - left, width - 12))
    const computed = window.getComputedStyle(anchor)
    setBox({ left, top, placement, arrow, font: `${computed.fontWeight} ${computed.fontSize}/${computed.lineHeight} ${computed.fontFamily}` })
  }, [anchor, children])
  return createPortal(
    <div
      id={id}
      ref={ref}
      role="tooltip"
      className="text-tooltip"
      data-placement={box?.placement ?? 'above'}
      style={box
        ? { left: box.left, top: box.top, font: box.font, '--tip-arrow-x': `${box.arrow}px` } as React.CSSProperties
        : { visibility: 'hidden' }}
    >
      {children}
    </div>,
    document.body
  )
}