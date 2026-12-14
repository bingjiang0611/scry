import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { MOTION, prefersReducedMotion, subscribeReducedMotion } from '../motion'

const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

/**
 * Keeps one indicator on the selected item. `axis` follows the strip's direction: tabs run
 * along x and scale by width, stacked nav rows run along y and scale by height. The indicator
 * is a 1px box scaled into shape, so the move never touches layout.
 */
export function useTabIndicator(
  container: RefObject<HTMLElement>,
  selected: string | null,
  items: ReadonlyMap<string, HTMLElement | null>,
  keys: readonly string[],
  axis: 'x' | 'y' = 'x'
) {
  const order = keys.join('\0')
  const indicatorRef = useRef<HTMLSpanElement>(null)
  const animation = useRef<Animation | null>(null)
  const previous = useRef<{ selected: string | null; order: string }>()
  const geometry = useRef<{ at: number; size: number }>()
  const cancel = (): void => { animation.current?.cancel(); animation.current = null }
  const place = (at: number, size: number): string => axis === 'y'
    ? `translateY(${at}px) scaleY(${size})`
    : `translateX(${at}px) scaleX(${size})`
  const position = (animate: boolean): void => {
    const target = selected == null ? null : items.get(selected)
    const indicator = indicatorRef.current
    if (!indicator || !container.current) return
    if (!target) {
      cancel(); indicator.hidden = true; delete container.current.dataset.indicatorReady; geometry.current = undefined
      return
    }
    const next = axis === 'y'
      ? { at: target.offsetTop, size: target.offsetHeight }
      : { at: target.offsetLeft, size: target.offsetWidth }
    if (geometry.current?.at === next.at && geometry.current.size === next.size) return
    const from = animate ? getComputedStyle(indicator).transform : 'none'
    const previousBox = geometry.current
    // All geometry/current-presentation reads precede writes and cancellation.
    cancel()
    const transform = place(next.at, next.size)
    indicator.hidden = false
    indicator.style.transform = transform
    container.current.dataset.indicatorReady = 'true'
    geometry.current = next
    if (animate && !prefersReducedMotion()) {
      // The pill leads at the front, stretches over the distance it has to cover and
      // settles back to the item's own size, so the move reads as one object travelling.
      const stretch = previousBox
        ? Math.max(previousBox.size, next.size) + Math.min(24, Math.abs(next.at - previousBox.at) * 0.12)
        : next.size
      const mid = previousBox ? (previousBox.at + next.at) / 2 : next.at
      animation.current = indicator.animate([
        { transform: from },
        { transform: place(mid, stretch) },
        { transform }
      ], { id: 'scry-tab-indicator', duration: MOTION.durationMd, easing: MOTION.easeInOut })
    }
  }
  const latestPosition = useRef(position)
  latestPosition.current = position
  useBrowserLayoutEffect(() => {
    // Rendered keys are authoritative; ref maps may still contain closed tabs.
    const animate = previous.current !== undefined && previous.current.order === order && previous.current.selected !== selected
    latestPosition.current(animate)
    previous.current = { selected, order }
  }, [selected, order])
  useEffect(() => {
    const observer = new ResizeObserver(() => latestPosition.current(false))
    if (container.current) observer.observe(container.current)
    for (const key of keys) {
      const item = items.get(key)
      if (item) observer.observe(item)
    }
    return () => observer.disconnect()
  }, [order])
  useEffect(() => {
    const unsubscribe = subscribeReducedMotion(reduced => { if (reduced) { cancel(); latestPosition.current(false) } })
    return () => { unsubscribe(); cancel() }
  }, [])
  return { indicatorRef }
}