import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { scrollChatTargetIntoView } from '../chat-scroll'

// A navigation request is distinct from its run ID: activating the same turn
// again must reposition it, even while its previous highlight is still visible.
export function useChatNavigation(scrollRef: RefObject<HTMLDivElement>, enabled: boolean, turnCount: number, scope?: string | null) {
  const [request, setRequest] = useState<{ runId: string; eventId?: string } | null>(null)
  const active = useRef(false)
  // The request that expiry released: releasing the highlight unmounts the focused run's
  // action row above the turns, so the anchor has to be re-applied to the layout that remains.
  const released = useRef<{ runId: string; eventId?: string } | null>(null)
  const navigate = useCallback((runId: string, eventId?: string): void => {
    active.current = true
    released.current = null
    setRequest({ runId, eventId })
  }, [])

  const cancel = useCallback((): void => {
    active.current = false
    released.current = null
    setRequest(null)
  }, [])
  useEffect(cancel, [scope, cancel])

  const alignTo = useCallback((anchor: { runId: string; eventId?: string }): void => {
    const chat = scrollRef.current
    if (!chat) return
    const turn = Array.from(chat.querySelectorAll<HTMLElement>('.turn[data-run-id]')).find(element => element.dataset.runId === anchor.runId)
    const event = anchor.eventId && turn
      ? Array.from(turn.querySelectorAll<HTMLElement>('[data-trace-event-id]')).find(element => element.dataset.traceEventId === anchor.eventId)
      : undefined
    const target = event ?? turn?.querySelector<HTMLElement>('.turn-user') ?? turn
    if (target) scrollChatTargetIntoView(chat, target, 'auto', event ? 'center' : 'start')
  }, [scrollRef])

  useLayoutEffect(() => {
    if (request || !released.current) return
    const anchor = released.current
    released.current = null
    alignTo(anchor)
  }, [alignTo, request])

  useEffect(() => {
    if (!enabled) { cancel(); return }
    if (!request) return
    const chat = scrollRef.current
    if (!chat) return
    let frame: number | null = null
    const align = (): void => {
      frame = null
      alignTo(request)
    }
    const schedule = (): void => {
      if (frame === null) frame = requestAnimationFrame(align)
    }
    // Virtual neighbors replace estimated heights after the first positioning.
    // Keep a bounded, layout-driven anchor instead of a stale smooth-scroll endpoint.
    const resize = new ResizeObserver(schedule)
    resize.observe(chat)
    for (const child of chat.children) resize.observe(child)
    const mutation = new MutationObserver(schedule)
    mutation.observe(chat, { childList: true, subtree: true })
    const clear = (): void => {
      cancel()
    }
    const keydown = (event: KeyboardEvent): void => {
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) clear()
    }
    chat.addEventListener('wheel', clear, { passive: true })
    chat.addEventListener('touchstart', clear, { passive: true })
    chat.addEventListener('pointerdown', clear)
    chat.addEventListener('keydown', keydown)
    schedule()
    // Preserve the highlight lifetime, but finish observed layout changes before
    // releasing the anchor. A delayed frame must not be discarded by expiry.
    const timer = window.setTimeout(() => {
      // A user cancel already released this request; re-arming it would scroll back to that turn.
      if (!active.current) return
      if (frame !== null) {
        cancelAnimationFrame(frame)
        align()
      }
      // Cancel first: a user cancel drops the held anchor, this expiry has to keep it.
      clear()
      released.current = request
    }, 2200)
    return () => {
      resize.disconnect()
      mutation.disconnect()
      if (frame !== null) cancelAnimationFrame(frame)
      window.clearTimeout(timer)
      chat.removeEventListener('wheel', clear)
      chat.removeEventListener('touchstart', clear)
      chat.removeEventListener('pointerdown', clear)
      chat.removeEventListener('keydown', keydown)
    }
  }, [request, enabled, turnCount, scrollRef, cancel, alignTo])

  return { navigate, cancel, active, focusedTurnRunId: request?.runId ?? null }
}
