import { useCallback, useState } from 'react'
import { OverlayPortal } from './OverlayPortal'
import { useOverlayPosition } from '../hooks/useOverlayPosition'

export interface ActionTipState {
  anchor: HTMLElement
  label: string
  shortcut?: string
  placement: 'top' | 'bottom'
}

export function useActionTooltip() {
  const [tip, setTip] = useState<ActionTipState | null>(null)

  const show = useCallback((anchor: HTMLElement, label: string, placement: 'top' | 'bottom', shortcut?: string): void => {
    setTip({ anchor, label, placement, shortcut })
  }, [])

  const hide = useCallback((): void => {
    setTip(null)
  }, [])

  const bind = useCallback((label: string, placement: 'top' | 'bottom', shortcut?: string) => ({
    onMouseEnter: (event: React.MouseEvent<HTMLElement>) => show(event.currentTarget, label, placement, shortcut),
    onMouseLeave: hide,
    onFocus: (event: React.FocusEvent<HTMLElement>) => show(event.currentTarget, label, placement, shortcut),
    onBlur: hide
  }), [hide, show])

  return { tip, show, hide, bind }
}

export function ActionTooltip({ tip }: { tip: ActionTipState | null }) {
  const position = useOverlayPosition({
    open: tip !== null,
    anchor: tip?.anchor ?? null,
    placement: tip?.placement ?? 'bottom'
  })

  if (!tip) return null

  return (
    <OverlayPortal>
      <div
        ref={position.setFloating}
        className={`action-pill-tooltip${tip.shortcut ? ' has-shortcut' : ''}`}
        style={position.floatingStyles}
        role="tooltip"
      >
        <span>{tip.label}</span>
        {tip.shortcut && <span className="action-pill-shortcut">{tip.shortcut}</span>}
      </div>
    </OverlayPortal>
  )
}
