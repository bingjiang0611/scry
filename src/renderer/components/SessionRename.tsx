import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { normalizeSessionTitle, SESSION_TITLE_MAX_LENGTH } from '@shared/session-title'
import type { ConversationSummary } from '@shared/conversation-api'
import { ConversationAdoptionDialog } from './ConversationAdoptionDialog'
import { Menu, MenuItem } from './primitives/Menu'
import type { SessionMeta } from '../env'
import { ModalFrame, requestModalClose } from './Modals'
import { usePresence } from '../hooks/usePresence'
import { useOverlayDismiss, useOverlayPosition, type OverlayAnchor } from '../hooks/useOverlayPosition'
import { MOTION } from '../motion'
import { Icon } from './primitives/Icon'
import { ModalCloseButton } from './primitives/ModalCloseButton'
import { MODAL_COPY } from '../constants/copy'
import { isRedactionPlaceholder } from '../task-title'
import { Button } from './primitives/Button'
import { BusyLabel } from './primitives/BusyLabel'
import { FieldMessage } from './primitives/FieldMessage'

export interface SessionMenuTarget {
  cwd: string
  session: SessionMeta
  trigger: HTMLElement
  /** 右键位置；从行按钮打开时省略，锚点就是触发按钮。 */
  anchor?: OverlayAnchor
}

function ActionMenuShell({ label, trigger, anchor, onClose, children }: {
  label: string
  trigger: HTMLElement
  anchor?: OverlayAnchor
  onClose: () => void
  children: ReactNode
}) {
  const presence = usePresence({ onClose, exitMs: MOTION.durationExitSm, onExitStart: () => trigger.focus() })
  const menuRef = useRef<HTMLDivElement | null>(null)
  const resolvedAnchor = anchor ?? trigger
  const position = useOverlayPosition({ open: true, anchor: resolvedAnchor, placement: 'bottom-start', capHeight: true })
  useOverlayDismiss({ open: true, close: () => presence.requestClose('pointer'), anchor: resolvedAnchor, insets: position.insets, floatingRef: menuRef })
  useEffect(() => {
    if (!position.ready || presence.state === 'exit' || menuRef.current?.contains(document.activeElement)) return
    menuRef.current?.querySelector('button')?.focus()
  }, [position.ready, presence.state])
  useEffect(() => {
    if (presence.state === 'exit') return
    const pointer = (event: PointerEvent): void => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) presence.requestClose('pointer')
    }
    const key = (event: KeyboardEvent): void => {
      // Item movement and typeahead come from the Menu primitive; the document listener only closes.
      if (event.key === 'Escape' || event.key === 'Tab') {
        event.preventDefault()
        presence.requestClose('escape')
      }
    }
    document.addEventListener('pointerdown', pointer, true)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('pointerdown', pointer, true)
      document.removeEventListener('keydown', key)
    }
  }, [presence.state, presence.requestClose])
  const menu = (
    <Menu ref={(node) => { menuRef.current = node; presence.ref(node); position.setFloating(node) }} label={label} className="menu sb-session-menu" data-state={presence.state}
      style={{ ...position.floatingStyles, transformOrigin: 'top left' }}>
      {children}
    </Menu>
  )
  return typeof document === 'undefined' ? menu : createPortal(menu, document.body)
}

export function SessionRenameMenu({ target, onRename, onAdopted, onClose }: {
  target: SessionMenuTarget
  onRename: (cwd: string, session: SessionMeta, title: string) => Promise<void>
  onAdopted?: (conversation: ConversationSummary) => void
  onClose: () => void
}) {
  const [editing, setEditing] = useState<'rename' | 'adopt'>()
  const provider = target.session.providerId
  const canAdopt = Boolean(onAdopted && !target.session.agentProfileId && (provider === 'claude' || provider === 'codex'))
  if (editing === 'adopt' && onAdopted && (provider === 'claude' || provider === 'codex')) return <ConversationAdoptionDialog
    source={{ providerId: provider, cwd: target.cwd, externalSessionId: target.session.externalSessionId ?? target.session.sessionId }}
    onAdopted={onAdopted} onClose={onClose} />
  if (editing === 'rename') return <SessionRenameDialog title={target.session.preview}
    onSave={(title) => onRename(target.cwd, target.session, title)} onClose={onClose} />
  return <ActionMenuShell label="会话操作" trigger={target.trigger} anchor={target.anchor} onClose={onClose}>
    <MenuItem icon={<Icon name="edit" />} onClick={() => { target.trigger.focus(); setEditing('rename') }}>重命名</MenuItem>
    {canAdopt && <MenuItem icon={<Icon name="archive" />} disabled={target.session.pending} onClick={() => { target.trigger.focus(); setEditing('adopt') }}>迁入已捕获历史…</MenuItem>}
  </ActionMenuShell>
}

export interface ConversationMenuTarget {
  conversation: ConversationSummary
  trigger: HTMLElement
  /** 右键位置；从行按钮打开时省略，锚点就是触发按钮。 */
  anchor?: OverlayAnchor
}

/** 受管对话行只有重命名一个菜单项；重命名对话框与普通会话共用。 */
export function ConversationRenameMenu({ target, onRename, onClose }: {
  target: ConversationMenuTarget
  onRename: (conversation: ConversationSummary, title: string) => Promise<void>
  onClose: () => void
}) {
  const [editing, setEditing] = useState(false)
  if (editing) return <SessionRenameDialog title={target.conversation.title}
    onSave={(title) => onRename(target.conversation, title)} onClose={onClose} />
  return <ActionMenuShell label="对话操作" trigger={target.trigger} anchor={target.anchor} onClose={onClose}>
    <MenuItem icon={<Icon name="edit" />} onClick={() => { target.trigger.focus(); setEditing(true) }}>重命名</MenuItem>
  </ActionMenuShell>
}

export function SessionRenameDialog({ title, onSave, onClose }: {
  title: string
  onSave: (title: string) => Promise<void>
  onClose: () => void
}) {
  const [name, setName] = useState(() => isRedactionPlaceholder(title) ? '' : title)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const pending = useRef(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const id = useId()
  useEffect(() => { inputRef.current?.select() }, [])
  const close = (): void => { if (!pending.current) onClose() }
  const save = async (): Promise<void> => {
    if (pending.current) return
    setError(null)
    try {
      const next = normalizeSessionTitle(name)
      pending.current = true
      setSaving(true)
      await onSave(next)
      onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      pending.current = false
      setSaving(false)
    }
  }
  return (
    <ModalFrame labelledBy={id} initialFocusRef={inputRef} className="project-dialog session-rename-dialog" closeDisabled={saving} onClose={close}>
      <div className="modal-head">
        <b id={id}>重命名会话</b>
        <ModalCloseButton aria-label={MODAL_COPY.closeRename} disabled={saving} onClick={() => requestModalClose()}>×</ModalCloseButton>
      </div>
      <form onSubmit={(event) => { event.preventDefault(); void save() }} aria-busy={saving}>
        <div className="project-dialog-body">
          <p id={`${id}-hint`}>取一个简短、容易辨认的名称。仅修改 Scry 中的显示名称。</p>
          <label>
            <span>会话名称</span>
            <input ref={inputRef} value={name} maxLength={SESSION_TITLE_MAX_LENGTH} disabled={saving}
              aria-describedby={`${id}-hint${error ? ` ${id}-error` : ''}`} aria-invalid={error ? true : undefined}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => { setName(event.target.value); setError(null) }} />
          </label>
          <FieldMessage id={`${id}-error`} tone="error" role="alert">{error}</FieldMessage>
        </div>
        <div className="project-dialog-actions">
          <Button disabled={saving} onClick={() => requestModalClose()}>取消</Button>
          <Button variant="primary" type="submit" disabled={saving || !name.trim()}><BusyLabel busy={saving}>保存</BusyLabel></Button>
        </div>
      </form>
    </ModalFrame>
  )
}
