import { useId, useRef, useState } from 'react'
import { QUOTA_COPY as copy } from '../constants/quota-copy'
import { useOverlayPosition } from '../hooks/useOverlayPosition'
import { OverlayPortal } from './OverlayPortal'
import { QuotaContent } from './QuotaView'
import { useMenuDismiss } from './picker-state'
import { Button } from './primitives/Button'
import { Icon } from './primitives/Icon'
import { IconButton } from './primitives/IconButton'

export function QuickQuota({ onDetails }: { onDetails: () => void }) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLElement | null>(null)
  const dialogId = useId()
  const titleId = useId()
  const position = useOverlayPosition({ open, anchor: trigger.current, placement: 'bottom-end', capHeight: true })
  useMenuDismiss({ open, close: () => setOpen(false), rootRef: trigger, triggerRef: trigger, menuRef: panel })

  return <>
    <IconButton ref={trigger} label={copy.title} className="tb-action panel-pill" size="sm" active={open}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? dialogId : undefined} onClick={() => setOpen(value => !value)}>
      <Icon name="chart" />
    </IconButton>
    {open && <OverlayPortal>
      <section id={dialogId} role="dialog" aria-labelledby={titleId} className="quota-quick"
        ref={node => { panel.current = node; position.setFloating(node) }} style={position.floatingStyles}
        onBlur={event => {
          if (event.relatedTarget && event.relatedTarget !== trigger.current && !event.currentTarget.contains(event.relatedTarget)) setOpen(false)
        }}>
        <QuotaContent compact title={<h2 id={titleId}>{copy.title} <small>{copy.local}</small></h2>}
          footer={<footer className="quota-quick-footer">
            <Button variant="quiet" size="sm" onClick={() => { trigger.current?.focus(); setOpen(false); onDetails() }}>
              {copy.details}<Icon name="chevronRight" />
            </Button>
          </footer>} />
      </section>
    </OverlayPortal>}
  </>
}
