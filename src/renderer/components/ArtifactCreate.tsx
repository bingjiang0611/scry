import { useId, useRef, useState } from 'react'
import type { EditorArtifact, EditorKind } from '@shared/artifacts'
import { ARTIFACT_COPY as copy } from '../constants/artifact-copy'
import { MODAL_COPY } from '../constants/copy'
import { ipcErrorMessage } from '../constants/ipc-error-copy'
import { useOverlayPosition } from '../hooks/useOverlayPosition'
import { ModalFrame, requestModalClose } from './ModalFrame'
import { OverlayPortal } from './OverlayPortal'
import { useMenuDismiss } from './picker-state'
import { BusyLabel } from './primitives/BusyLabel'
import { Button } from './primitives/Button'
import { Icon } from './primitives/Icon'
import { Menu, MenuItem } from './primitives/Menu'
import { ModalCloseButton } from './primitives/ModalCloseButton'
import { Notice } from './primitives/Notice'

interface Props {
  conversationId: string
  onCreated: (editor: EditorArtifact) => void
}

export function ArtifactCreate({ conversationId, onCreated }: Props) {
  const [step, setStep] = useState<'menu' | EditorKind>()
  const open = step === 'menu'
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement | null>(null)
  const position = useOverlayPosition({ open, anchor: trigger.current, placement: 'bottom-end', capHeight: true })
  const close = () => setStep(undefined)
  useMenuDismiss({ open, close, rootRef: trigger, triggerRef: trigger, menuRef: menu })
  return <>
    <Button ref={trigger} size="sm" aria-label={copy.create} aria-haspopup="menu" aria-expanded={open}
      onClick={() => setStep(open ? undefined : 'menu')}>
      {copy.create}<Icon name="chevronDown" />
    </Button>
    {open && <OverlayPortal>
      <Menu ref={node => { menu.current = node; position.setFloating(node) }} label={copy.create}
        style={{ ...position.floatingStyles, zIndex: 'var(--layer-dropdown)' }}
        onBlur={event => { if (!menu.current?.contains(event.relatedTarget) && event.relatedTarget !== trigger.current) close() }}>
        {(['design', 'docs', 'slides'] as const).map(kind =>
          <MenuItem key={kind} onClick={() => { trigger.current?.focus(); setStep(kind) }}>
            {copy.createKind(kind)}
          </MenuItem>)}
      </Menu>
    </OverlayPortal>}
    {step && step !== 'menu' && <CreateDialog conversationId={conversationId} kind={step} onClose={close}
      onCreated={editor => { close(); onCreated(editor) }} />}
  </>
}

function CreateDialog({ conversationId, kind, onClose, onCreated }: Props & { kind: EditorKind; onClose: () => void }) {
  const titleId = useId()
  const input = useRef<HTMLInputElement>(null)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const create = async () => {
    if (!name.trim() || busy) return
    setBusy(true)
    setError(undefined)
    try {
      if (!window.scry?.editorCreate) throw new Error(copy.upgrade)
      const created = await window.scry.editorCreate(conversationId, kind, name.trim())
      if (input.current) onCreated(created)
    } catch (reason) {
      setError(copy.createError(ipcErrorMessage(reason)))
      setBusy(false)
    }
  }
  return <ModalFrame labelledBy={titleId} initialFocusRef={input} className="project-dialog" closeDisabled={busy} onClose={onClose}>
    <div className="modal-head">
      <b id={titleId}>{copy.createKind(kind)}</b>
      <ModalCloseButton aria-label={MODAL_COPY.close} disabled={busy} onClick={() => requestModalClose()} />
    </div>
    <form onSubmit={event => { event.preventDefault(); void create() }}>
      <div className="project-dialog-body">
        <label>
          <span>{copy.name}</span>
          <input ref={input} aria-label={copy.name} value={name} maxLength={160} disabled={busy}
            onChange={event => setName(event.target.value)} />
        </label>
        {error && <Notice role="alert" tone="bad" size="sm">{error}</Notice>}
      </div>
      <div className="project-dialog-actions">
        <Button disabled={busy} onClick={() => requestModalClose()}>{copy.cancel}</Button>
        <Button type="submit" variant="primary" disabled={!name.trim() || busy} aria-busy={busy}>
          <BusyLabel busy={busy}>{copy.createAndOpen}</BusyLabel>
        </Button>
      </div>
    </form>
  </ModalFrame>
}
