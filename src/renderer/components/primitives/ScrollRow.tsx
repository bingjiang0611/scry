import { useRef, useState, type RefObject } from 'react'
import { Icon } from './Icon'
import { useBrowserLayoutEffect } from '../../hooks/usePresence'
import { prefersReducedMotion } from '../../motion'
import './scroll-row.css'

/**
 * A row of items that scrolls as a whole instead of cutting every item. The row itself
 * keeps its own scrolling rule; this adds what a reader needs to know there is more:
 * an edge fade that exists only while something is hidden there, a quiet arrow over
 * that edge, and a way to bring a chosen item fully into view.
 */

export type ScrollEdges = { start: boolean; end: boolean }

const EDGE_SLACK = 1
/** Room left for the fade and its arrow, so a revealed item never sits under either. */
const REVEAL_PADDING = 32

export function scrollEdgeProps(edges: ScrollEdges): Record<string, string | undefined> {
  return { 'data-more-start': edges.start ? '' : undefined, 'data-more-end': edges.end ? '' : undefined }
}

export function useScrollRow<T extends HTMLElement>(ref: RefObject<T | null>) {
  const [edges, setEdges] = useState<ScrollEdges>({ start: false, end: false })
  const frame = useRef<number>()

  const measure = (): void => {
    frame.current = undefined
    const node = ref.current
    if (!node) return
    const remaining = node.scrollWidth - node.clientWidth - node.scrollLeft
    setEdges({ start: node.scrollLeft > EDGE_SLACK, end: remaining > EDGE_SLACK })
  }

  const schedule = (): void => {
    if (frame.current !== undefined) return
    frame.current = requestAnimationFrame(measure)
  }

  useBrowserLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    measure()
    node.addEventListener('scroll', schedule, { passive: true })
    if (typeof ResizeObserver === 'undefined') return () => node.removeEventListener('scroll', schedule)
    const observer = new ResizeObserver(schedule)
    observer.observe(node)
    for (const child of node.children) observer.observe(child)
    const mutation = new MutationObserver(schedule)
    mutation.observe(node, { childList: true })
    return () => {
      node.removeEventListener('scroll', schedule)
      observer.disconnect()
      mutation.disconnect()
      if (frame.current !== undefined) cancelAnimationFrame(frame.current)
    }
  }, [ref])

  /** Scrolls the least amount that keeps `item` whole and clear of both fades. */
  const reveal = (item: HTMLElement | null | undefined): void => {
    const node = ref.current
    if (!node || !item) return
    const start = item.offsetLeft - REVEAL_PADDING
    const end = item.offsetLeft + item.offsetWidth + REVEAL_PADDING
    if (start < node.scrollLeft) node.scrollLeft = Math.max(0, start)
    else if (end > node.scrollLeft + node.clientWidth) node.scrollLeft = end - node.clientWidth
    schedule()
  }

  const scrollBy = (direction: -1 | 1): void => {
    const node = ref.current
    if (!node) return
    node.scrollBy({
      left: direction * Math.round(node.clientWidth * 0.8),
      behavior: prefersReducedMotion() ? 'auto' : 'smooth'
    })
  }

  return { edges, reveal, scrollBy }
}

type ScrollRowArrowProps = {
  direction: 'start' | 'end'
  visible: boolean
  label: string
  onScroll: (direction: -1 | 1) => void
}

/**
 * The arrow over a faded edge. It is a redundant affordance for pointer users: the row
 * already scrolls by wheel, trackpad, touch and keyboard, so it stays out of the Tab
 * order and out of the tablist.
 */
export function ScrollRowArrow({ direction, visible, label, onScroll }: ScrollRowArrowProps) {
  if (!visible) return null
  return (
    <button
      type="button"
      tabIndex={-1}
      className="scroll-row-arrow"
      data-dir={direction}
      aria-label={label}
      onClick={() => onScroll(direction === 'start' ? -1 : 1)}
    >
      <Icon name="chevronRight" />
    </button>
  )
}