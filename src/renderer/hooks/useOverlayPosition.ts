import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react'
import {
  arrow as arrowMiddleware,
  autoPlacement as autoPlacementMiddleware,
  autoUpdate,
  flip,
  offset as offsetMiddleware,
  shift,
  size,
  useFloating,
  type Middleware,
  type Placement,
  type ReferenceType
} from '@floating-ui/react-dom'
import {
  OVERLAY_BAND,
  OVERLAY_OFFSET,
  anchorInRoom,
  measureOverlayBands,
  overlayInsets,
  overlayPadding,
  roomiestSide,
  type OverlayInsets
} from './overlay-room'

export type OverlayAnchor = ReferenceType | null

/** The four sides plus the four corners, ordered as the tooltip placement search. */
const ROOM_PLACEMENTS: Placement[] = [
  'top', 'top-start', 'top-end',
  'bottom', 'bottom-start', 'bottom-end',
  'left', 'left-start', 'left-end',
  'right', 'right-start', 'right-end'
]

const ARROW_SIDE = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' } as const

// Layout effects are the safe measurement point in the browser; the node-only unit
// harness renders without a DOM.
const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

// Layout-shift notifications arrive after paint. A portal opened during a page
// transition must follow the trigger in the frame that moves it.
const trackAnchor: typeof autoUpdate = (reference, floating, update) => {
  const moving: Promise<Animation>[] = []
  if (reference instanceof Element) {
    for (let node: Element | null = reference; node; node = node.parentElement) {
      for (const animation of node.getAnimations()) {
        const effect = animation.effect
        if (animation.playState !== 'running' || !animation.playbackRate || !(effect instanceof KeyframeEffect) ||
          !Number.isFinite(effect.getComputedTiming().endTime)) continue
        if (effect.getKeyframes().some(frame => frame.transform || frame.translate || frame.scale || frame.rotate)) {
          moving.push(animation.finished)
        }
      }
    }
  }
  if (!moving.length) return autoUpdate(reference, floating, update)
  let stop: (() => void) | undefined = autoUpdate(reference, floating, update, { animationFrame: true, layoutShift: false })
  void Promise.allSettled(moving).then(() => {
    if (!stop) return
    stop()
    stop = autoUpdate(reference, floating, update)
  })
  return () => {
    stop?.()
    stop = undefined
  }
}

function anchorSpan(anchor: OverlayAnchor): { left: number; right: number } | null {
  if (!anchor) return null
  const rect = anchor.getBoundingClientRect()
  return { left: rect.left, right: rect.right }
}

/** A pointer position as an anchor: the context menu opens where the click happened. */
export function pointerAnchor(x: number, y: number, context: Element): ReferenceType {
  const rect = { x, y, width: 0, height: 0, top: y, right: x, bottom: y, left: x }
  return { getBoundingClientRect: () => rect, contextElement: context }
}

/** The window less the sticky header and bottom bar that cross this anchor. */
export function useOverlayInsets(open: boolean, anchor: OverlayAnchor): OverlayInsets {
  const [insets, setInsets] = useState<OverlayInsets>({ top: 0, bottom: 0 })
  useEffect(() => {
    if (!open) return
    let frame: number | undefined
    const measure = (): void => {
      frame = undefined
      const next = overlayInsets(window.innerHeight, measureOverlayBands(), anchorSpan(anchor))
      setInsets((previous) => (previous.top === next.top && previous.bottom === next.bottom ? previous : next))
    }
    const schedule = (): void => {
      if (frame === undefined) frame = window.requestAnimationFrame(measure)
    }
    measure()
    window.addEventListener('scroll', schedule, true)
    window.addEventListener('resize', schedule)
    // own size changes of the bars themselves, not just window resizes
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    for (const band of document.querySelectorAll(`[${OVERLAY_BAND}]`)) observer?.observe(band)
    return () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame)
      window.removeEventListener('scroll', schedule, true)
      window.removeEventListener('resize', schedule)
      observer?.disconnect()
    }
  }, [open, anchor])
  return insets
}

type OverlayPositionOptions = {
  open: boolean
  anchor: OverlayAnchor
  /** Preferred side. Menus open below the trigger, start-aligned. */
  placement?: Placement
  offset?: number
  /** Cap to the room and scroll inside instead of running off the edge (menus). */
  capHeight?: boolean
  /** Pick the side with the most room instead of only the opposite side (tooltips). */
  chooseByRoom?: boolean
  /** Reserve space for an arrow, which keeps pointing at the trigger. */
  arrow?: boolean
}

type OverlayPosition = {
  setFloating: (node: HTMLElement | null) => void
  /** Attach to the arrow node; it keeps pointing at the trigger. */
  setArrow: (node: HTMLElement | null) => void
  floatingStyles: CSSProperties
  placement: Placement
  arrowStyles: CSSProperties | undefined
  ready: boolean
  insets: OverlayInsets
}

/**
 * Placement shared by every anchored overlay: offset, flip, shift and a height cap, all
 * measured against the room rather than the raw window, and re-run on open, scroll,
 * resize and the overlay's own size change.
 */
export function useOverlayPosition({
  open,
  anchor,
  placement = 'bottom-start',
  offset = OVERLAY_OFFSET,
  capHeight = false,
  chooseByRoom = false,
  arrow = false
}: OverlayPositionOptions): OverlayPosition {
  const arrowRef = useRef<HTMLElement | null>(null)
  // Declared before the layout effect: `refs` from useFloating is still in its temporal
  // dead zone there, and reading it in the deps array crashes the first render.
  const floatingNodeRef = useRef<HTMLElement | null>(null)
  const insets = useOverlayInsets(open, anchor)
  const padding = useMemo(() => overlayPadding(insets), [insets])
  // floating-ui 的首次计算是异步的。没有这个同步临时位置，浮层会有一帧停在原点且
  // 不可命中，真实点击或 UI 检查会在那一帧落空。
  const [provisional, setProvisional] = useState<{ left: number; top: number } | null>(null)
  useBrowserLayoutEffect(() => {
    if (!open || !anchor) { setProvisional(null); return }
    const rect = anchor.getBoundingClientRect()
    const node = floatingNodeRef.current
    const size = { width: node?.offsetWidth ?? 0, height: node?.offsetHeight ?? 0 }
    const room = {
      left: padding.left,
      top: padding.top,
      right: window.innerWidth - padding.right,
      bottom: window.innerHeight - padding.bottom
    }
    const [side, align] = (chooseByRoom ? roomiestSide(rect, room, size) : placement).split('-')
    const aligned = (start: number, end: number, length: number): number =>
      align === 'start' ? start : align === 'end' ? end - length : (start + end - length) / 2
    const left = side === 'right' ? rect.right + offset
      : side === 'left' ? rect.left - size.width - offset
      : aligned(rect.left, rect.right, size.width)
    const top = side === 'bottom' ? rect.bottom + offset
      : side === 'top' ? rect.top - size.height - offset
      : aligned(rect.top, rect.bottom, size.height)
    // 首帧读取可能发生在库定位之前，所以临时位置本身也必须落在房间里。
    const clamp = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), Math.max(min, max))
    setProvisional({
      left: clamp(left, room.left, room.right - size.width),
      top: clamp(top, room.top, room.bottom - size.height)
    })
  }, [anchor, chooseByRoom, offset, open, padding, placement])

  const middleware = useMemo<Middleware[]>(() => {
    const list: Middleware[] = [offsetMiddleware(offset)]
    if (chooseByRoom) {
      list.push(autoPlacementMiddleware({ allowedPlacements: ROOM_PLACEMENTS, padding, autoAlignment: true }))
    } else {
      list.push(flip({ padding, fallbackAxisSideDirection: 'end' }))
    }
    list.push(shift({ padding, crossAxis: !chooseByRoom }))
    if (capHeight) {
      list.push(size({
        padding,
        apply({ availableHeight, elements }) {
          elements.floating.style.maxHeight = `${Math.max(0, Math.floor(availableHeight))}px`
          elements.floating.style.overflowY = 'auto'
        }
      }))
    }
    if (arrow) list.push(arrowMiddleware({ element: arrowRef, padding: 8 }))
    return list
  }, [arrow, capHeight, chooseByRoom, offset, padding])

  const { refs, x, y, placement: resolved, middlewareData, isPositioned } = useFloating({
    open,
    elements: { reference: open ? anchor : null },
    placement: chooseByRoom ? undefined : placement,
    strategy: 'fixed',
    middleware,
    whileElementsMounted: trackAnchor
  })

  const arrowStyles = useMemo<CSSProperties | undefined>(() => {
    if (!arrow) return undefined
    const data = middlewareData.arrow
    const side = ARROW_SIDE[resolved.split('-')[0] as keyof typeof ARROW_SIDE]
    if (!data || !side) return undefined
    return {
      position: 'absolute',
      left: data.x === undefined ? undefined : `${data.x}px`,
      top: data.y === undefined ? undefined : `${data.y}px`,
      [side]: '-4px'
    } as CSSProperties
  }, [arrow, middlewareData.arrow, resolved])

  // left/top rather than a transform: menu surfaces animate their own transform on enter.
  const floatingStyles = useMemo<CSSProperties>(() => ({
    position: 'fixed',
    left: `${isPositioned ? x : provisional?.left ?? 0}px`,
    top: `${isPositioned ? y : provisional?.top ?? 0}px`,
    visibility: isPositioned || provisional ? 'visible' : 'hidden'
  }), [isPositioned, provisional, x, y])

  return {
    setFloating: (node: HTMLElement | null) => { floatingNodeRef.current = node; refs.setFloating(node) },
    setArrow: (node: HTMLElement | null) => { arrowRef.current = node },
    floatingStyles,
    placement: resolved,
    arrowStyles,
    ready: isPositioned,
    insets
  }
}

/**
 * Menus fade out and close when the page scrolls while the pointer is outside them, and
 * when their trigger scrolls under the header or out of the window.
 */
export function useOverlayDismiss({
  open,
  close,
  anchor,
  insets,
  floatingRef
}: {
  open: boolean
  close: () => void
  anchor: OverlayAnchor
  insets: OverlayInsets
  floatingRef: RefObject<HTMLElement | null>
}): void {
  const closeRef = useRef(close)
  closeRef.current = close
  const insetsRef = useRef(insets)
  insetsRef.current = insets
  useEffect(() => {
    if (!open) return
    const onScroll = (event: Event): void => {
      const floating = floatingRef.current
      const target = event.target
      // The overlay scrolling its own list is not the page scrolling.
      if (target instanceof Node && floating?.contains(target)) return
      // A sibling pane can scroll as a reply arrives without moving the menu trigger.
      const trigger = anchor instanceof Element ? anchor : anchor?.contextElement
      if (trigger && target instanceof Element && !target.contains(trigger)) return
      if (anchor) {
        const rect = anchor.getBoundingClientRect()
        if (!anchorInRoom(rect, insetsRef.current, window.innerHeight)) {
          closeRef.current()
          return
        }
      }
      closeRef.current()
    }
    window.addEventListener('scroll', onScroll, true)
    return () => window.removeEventListener('scroll', onScroll, true)
  }, [anchor, floatingRef, open])
}
