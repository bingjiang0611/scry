import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { SessionMeta } from '../env'
import { relTime } from '../format'
import { Icon } from './primitives/Icon'
import { usePresence } from '../hooks/usePresence'
import { useEventCallback } from '../hooks/useEventCallback'
import { useOverlayPosition } from '../hooks/useOverlayPosition'
import { anchorInRoom } from '../hooks/overlay-room'
import { MOTION } from '../motion'
import { visibleTitle } from '../task-title'
import { uiProviderLabel } from '../constants/provider-copy'

// Focus and pointer hover may belong to different rows. Ownership is shared so
// stale leave timers or a still-focused row can never render a second card.
type HoverClaim = { id: string; dismiss: () => void }
const HoverOwner = createContext<{
  claim: (next: HoverClaim) => void
  release: (id: string) => void
} | null>(null)

export function SessionHoverProvider({ children }: { children: ReactNode }) {
  const current = useRef<HoverClaim | null>(null)
  // Ownership is coordination, not list state. Only the previous card needs to close.
  const value = useMemo(() => ({
    claim(next: HoverClaim) {
      const previous = current.current
      current.current = next
      if (previous?.id !== next.id) previous?.dismiss()
    },
    release(id: string) {
      if (current.current?.id === id) current.current = null
    }
  }), [])
  return <HoverOwner.Provider value={value}>{children}</HoverOwner.Provider>
}

export function useSessionHoverCard(session: SessionMeta, cwd: string, projectName: string | undefined, running: boolean, runLabel = '正在运行') {
  const owner = useContext(HoverOwner)
  const id = useId()
  const anchor = useRef<HTMLButtonElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>()
  const frame = useRef<number>()
  const [visible, setOpen] = useState(false)
  const presence = usePresence({ onClose: () => setOpen(false), exitMs: MOTION.durationExitSm })
  const open = visible && owner !== null
  const position = useOverlayPosition({ open, anchor: anchor.current, chooseByRoom: true, arrow: true, capHeight: true })
  // A fresh inline ref makes React detach and reattach the portal node on every row
  // update, and each reattach resets floating-ui through refs.setFloating(null).
  const setCard = useEventCallback((node: HTMLDivElement | null) => {
    position.setFloating(node)
    presence.ref(node)
  })
  const clear = (): void => {
    clearTimeout(timer.current)
    if (frame.current !== undefined) cancelAnimationFrame(frame.current)
  }
  const dismiss = (): void => { clear(); if (open) presence.requestClose('pointer') }
  const dismissImmediately = (): void => { clear(); presence.finishNow(); setOpen(false) }
  const show = (): void => { clear(); presence.reset(); setOpen(true) }
  const enter = (): void => {
    clear()
    setOpen(false)
    owner?.claim({ id, dismiss: dismissImmediately })
    timer.current = setTimeout(show, 350)
  }
  const leave = (): void => { clear(); timer.current = setTimeout(dismiss, 120) }
  const focus = (): void => {
    clear()
    setOpen(false)
    owner?.claim({ id, dismiss: dismissImmediately })
    // Let the browser scroll a keyboard-focused row into view before opening.
    frame.current = requestAnimationFrame(show)
  }
  useEffect(() => () => {
    clearTimeout(timer.current)
    if (frame.current !== undefined) cancelAnimationFrame(frame.current)
    owner?.release(id)
  }, [owner, id])
  useEffect(() => {
    if (!open) return
    const hide = (): void => { clearTimeout(timer.current); dismiss() }
    const key = (event: KeyboardEvent): void => { if (event.key === 'Escape') hide() }
    // Scrolling re-places the card (autoUpdate); it hides only once its row leaves the room.
    const scroll = (): void => {
      const row = anchor.current?.getBoundingClientRect()
      if (!row || !anchorInRoom(row, position.insets, window.innerHeight)) hide()
    }
    const focus = (event: FocusEvent): void => { if (event.target !== anchor.current) hide() }
    document.addEventListener('scroll', scroll, true)
    document.addEventListener('pointerdown', hide, true)
    document.addEventListener('keydown', key)
    document.addEventListener('focusin', focus)
    return () => {
      document.removeEventListener('scroll', scroll, true)
      document.removeEventListener('pointerdown', hide, true)
      document.removeEventListener('keydown', key)
      document.removeEventListener('focusin', focus)
    }
  }, [open])
  const validTime = Number.isFinite(session.mtime) && session.mtime > 0
  return {
    // A menu or selection takes ownership immediately; pointer leave / blur
    // still use the decorative exit above.
    dismiss: dismissImmediately,
    triggerProps: {
      ref: anchor,
      'aria-describedby': open && presence.state === 'enter' ? id : undefined,
      onMouseEnter: enter,
      onMouseLeave: leave,
      onFocus: focus,
      onBlur: dismiss
    },
    tooltip: open ? createPortal(
      <div id={id} ref={setCard} role="tooltip" className="session-hover-card"
        data-state={presence.state} data-placement={position.placement} style={position.floatingStyles}
        onMouseEnter={clear} onMouseLeave={dismiss}>
        <span className="session-hover-arrow" ref={position.setArrow} style={position.arrowStyles} aria-hidden="true" />
        <div className="session-hover-heading">
          <strong>{visibleTitle(session.preview) ?? '(无标题)'}</strong>
        </div>
        <div className="session-hover-project"><Icon name="folder" />
          <span className="session-hover-project-name">{cwd ? projectName || cwd.split('/').filter(Boolean).at(-1) || cwd : '未关联工作目录'}</span>
          <span className="session-hover-age">{validTime ? relTime(session.mtime) : '时间未知'}</span>
          <span className="session-hover-provider">{session.providerId === 'legacy_unknown' ? '历史 Provider 未知' : uiProviderLabel(session.providerId)}{running ? ` · ${runLabel}` : ''}</span>
        </div>
      </div>, document.body
    ) : null
  }
}
