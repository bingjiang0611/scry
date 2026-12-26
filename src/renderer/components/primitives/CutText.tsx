import { useEffect, useId, useRef, useState } from 'react'
import { splitMiddle } from './truncate'
import { TooltipBubble, noteTooltipShown, tooltipHoverDelay } from './Tooltip'

type CutMode = 'end' | 'middle'

type CutTextProps = {
  text: string
  /** end: the start identifies the value; middle: the tail does (ids, paths, file names). */
  mode?: CutMode
  className?: string
  /** Off when an ancestor already reveals the full text, so two reveals never compete. */
  tooltip?: boolean
}

function isCut(node: HTMLElement): boolean {
  // A middle cut clips the head, so the head is what reports an overflow.
  const clipped = node.querySelector<HTMLElement>('[data-mid="head"]') ?? node
  return clipped.scrollWidth > clipped.clientWidth + 1
}

/**
 * Text that is cut only when it has to be, and can always be read in full.
 *
 * Layout gives way first (see the give-way order in each component); this is the last
 * resort. The full value stays in the DOM for screen readers, and the tooltip opens
 * only when the text is actually clipped, never for text that fits.
 */
export function CutText({ text, mode = 'end', className, tooltip = true }: CutTextProps) {
  const ref = useRef<HTMLSpanElement | null>(null)
  const [cut, setCut] = useState(false)
  const [open, setOpen] = useState(false)
  const id = useId()

  useEffect(() => {
    const node = ref.current
    if (!node) return
    const measure = (): void => setCut(isCut(node))
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    for (const head of node.querySelectorAll<HTMLElement>('[data-mid="head"]')) observer.observe(head)
    return () => observer.disconnect()
  }, [text, mode])

  useEffect(() => {
    const host = ref.current
    if (!tooltip || !cut || !host) {
      setOpen(false)
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const hide = (): void => { clearTimeout(timer); setOpen(false) }
    const show = (): void => { clearTimeout(timer); noteTooltipShown(); setOpen(true) }
    const enter = (): void => { clearTimeout(timer); setOpen(false); timer = setTimeout(show, tooltipHoverDelay()) }
    const focusIn = (event: FocusEvent): void => { if (host.contains(event.target as Node)) show() }
    const focusOut = (event: FocusEvent): void => { if (!host.contains(event.relatedTarget as Node)) hide() }
    const key = (event: KeyboardEvent): void => { if (event.key === 'Escape') hide() }
    host.addEventListener('mouseenter', enter)
    host.addEventListener('mouseleave', hide)
    // Hover can reveal adjacent actions and clip a label after its mouseenter already fired.
    if (host.matches(':hover')) enter()
    document.addEventListener('focusin', focusIn)
    document.addEventListener('focusout', focusOut)
    document.addEventListener('scroll', hide, true)
    document.addEventListener('pointerdown', hide, true)
    document.addEventListener('keydown', key)
    window.addEventListener('resize', hide)
    return () => {
      clearTimeout(timer)
      host.removeEventListener('mouseenter', enter)
      host.removeEventListener('mouseleave', hide)
      document.removeEventListener('focusin', focusIn)
      document.removeEventListener('focusout', focusOut)
      document.removeEventListener('scroll', hide, true)
      document.removeEventListener('pointerdown', hide, true)
      document.removeEventListener('keydown', key)
      window.removeEventListener('resize', hide)
    }
  }, [cut, tooltip])

  const bubble = open && ref.current ? <TooltipBubble id={id} anchor={ref.current}>{text}</TooltipBubble> : null
  // data-tooltip="own": the native title helper must not add a competing tooltip here.
  const shared = {
    ref,
    className,
    'data-tooltip': 'own',
    'data-cut': cut ? '' : undefined,
    'aria-describedby': open ? id : undefined
  }

  // A value too short to split has no tail to keep, so a middle cut would only hide its
  // end. Fall back to the plain end cut instead.
  const split = mode === 'middle' ? splitMiddle(text) : null
  if (!split?.tail) {
    return <><span {...shared} data-truncate="">{text}</span>{bubble}</>
  }

  const { head, tail } = split
  return <>
    <span {...shared} data-truncate="middle">
      <span data-mid="head" aria-hidden="true">{head}</span>
      <span data-mid="mark" aria-hidden="true">…</span>
      <span data-mid="tail" aria-hidden="true">{tail}</span>
      <span className="visually-hidden">{text}</span>
    </span>
    {bubble}
  </>
}
