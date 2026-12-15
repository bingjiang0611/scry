import { useEffect, useId, useRef } from 'react'
import { createPortal } from 'react-dom'
import { usePickerOpen, type PickerOpenProps } from './picker-state'
import { useOverlayDismiss, useOverlayPosition } from '../hooks/useOverlayPosition'
import { basename } from '../format'
import { WORKDIR_PICKER_COPY } from '../constants/copy'
import { Icon } from './primitives/Icon'
import { MenuCheck } from './primitives/Menu'
import { CutText } from './primitives/CutText'

// Arrow/Home/End move between enabled menu buttons. Shared by composer context menus.
export function moveMenuFocus(event: { key: string; preventDefault: () => void }, menu: HTMLElement | null): void {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const actions = Array.from(menu?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])
  if (actions.length === 0) return
  event.preventDefault()
  const current = actions.indexOf(document.activeElement as HTMLButtonElement)
  const next = event.key === 'Home'
    ? 0
    : event.key === 'End'
      ? actions.length - 1
      : event.key === 'ArrowUp'
        ? (current <= 0 ? actions.length - 1 : current - 1)
        : (current + 1) % actions.length
  actions[next]?.focus()
}

export function WorkdirPicker({
  cwd,
  recent,
  onChoose,
  onUnbind,
  onPick,
  onRemove,
  open: controlledOpen,
  onOpenChange
}: {
  cwd: string | null
  recent: string[]
  onChoose: () => void
  onUnbind: () => void
  onPick: (d: string) => void
  onRemove: (d: string) => void
} & PickerOpenProps) {
  const [open, setOpen] = usePickerOpen(controlledOpen, onOpenChange)
  const menuId = useId()
  const pickerRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const position = useOverlayPosition({ open, anchor: buttonRef.current, placement: 'top-start', capHeight: true })
  useOverlayDismiss({ open, close: () => setOpen(false), anchor: buttonRef.current, insets: position.insets, floatingRef: menuRef })

  useEffect(() => {
    if (!open) return
    const focusTimer = window.setTimeout(() => menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus(), 0)
    const dismissOnOutsidePointer = (event: PointerEvent): void => {
      if (event.target instanceof Node && !pickerRef.current?.contains(event.target) && !menuRef.current?.contains(event.target)) setOpen(false)
    }
    const dismissOnEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      buttonRef.current?.focus()
    }
    document.addEventListener('pointerdown', dismissOnOutsidePointer, true)
    document.addEventListener('keydown', dismissOnEscape)
    return () => {
      window.clearTimeout(focusTimer)
      document.removeEventListener('pointerdown', dismissOnOutsidePointer, true)
      document.removeEventListener('keydown', dismissOnEscape)
    }
  }, [open])

  const menu = open ? (
    <div
      id={menuId}
      ref={(node) => { menuRef.current = node; position.setFloating(node) }}
      className="menu-surface menu wdmenu"
      role="dialog"
      aria-label="选择工作目录"
      style={{ ...position.floatingStyles, transformOrigin: 'bottom left' }}
      onKeyDown={(event) => { if (!(event.target instanceof HTMLSelectElement)) moveMenuFocus(event, menuRef.current) }}
    >
      <WorkdirMenuItems
        cwd={cwd}
        recent={recent}
        onClose={() => setOpen(false)}
        onChoose={onChoose}
        onUnbind={onUnbind}
        onPick={onPick}
        onRemove={onRemove}
      />
    </div>
  ) : null
  return (
    <div className="wdpick" ref={pickerRef}>
      <button
        ref={buttonRef}
        type="button"
        className="wdbtn"
        title={cwd ?? WORKDIR_PICKER_COPY.unbound}
        aria-label={`工作目录：${cwd ?? WORKDIR_PICKER_COPY.unbound}`}
        aria-expanded={open}
        aria-controls={menuId}
        aria-haspopup="dialog"
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown') return
          event.preventDefault()
          setOpen(true)
        }}
      >
        <Icon name="folder" />
        <CutText className="workdir-label" mode="middle" text={cwd ? basename(cwd) : WORKDIR_PICKER_COPY.unbound} />
        <Icon name="chevronDown" className="chev" />
      </button>
      {menu && (typeof document === 'undefined' ? menu : createPortal(menu, document.body))}
    </div>
  )
}

// Local workdir choices. `cwd` is the current local binding; pass `current={false}`
// when the composer currently targets another machine so nothing is selected.
export function WorkdirMenuItems({
  cwd,
  recent,
  current = true,
  onClose,
  onChoose,
  onUnbind,
  onPick,
  onRemove
}: {
  cwd: string | null
  recent: string[]
  current?: boolean
  onClose: () => void
  onChoose: () => void
  onUnbind: () => void
  onPick: (d: string) => void
  onRemove: (d: string) => void
}) {
  const listed = recent.filter(dir => !current || dir !== cwd)
  const currentDir = current && cwd ? cwd : null
  const pickDir = (dir: string | null): void => {
    onClose()
    if (dir === null) onUnbind()
    else onPick(dir)
  }
  return (
    <>
      <div className="mhdr">{WORKDIR_PICKER_COPY.projectDir}</div>
      <div className="wdoptions" role="listbox" aria-label={WORKDIR_PICKER_COPY.projectDir}>
        {currentDir && (
          <button type="button" className="mitem wdoption" role="option" aria-selected="true"
            data-workdir-path={currentDir} title={currentDir} onClick={onClose}>
            <MenuCheck selected />
            <span className="wdrecent-copy"><b>{basename(currentDir)}</b><code>{currentDir}</code></span>
          </button>
        )}
        <button type="button" className="mitem wdoption" role="option" aria-selected={current && !cwd}
          data-workdir-option="unbound" onClick={() => pickDir(null)}>
          <MenuCheck selected={current && !cwd} />
          <span className="wdrecent-copy"><b>{WORKDIR_PICKER_COPY.unbound}</b></span>
        </button>
        {listed.map(dir => (
          <button key={dir} type="button" className="mitem wdoption" role="option" aria-selected={false}
            data-workdir-path={dir} title={dir} onClick={() => pickDir(dir)}>
            <MenuCheck selected={false} />
            <span className="wdrecent-copy"><b>{basename(dir)}</b><code>{dir}</code></span>
          </button>
        ))}
      </div>
      <div className="mdiv" role="separator" />
      <button type="button" className="mitem wdchoose" onClick={() => { onClose(); onChoose() }}>
        <Icon name="folder" /> {WORKDIR_PICKER_COPY.chooseFolder}
      </button>
      {listed.length > 0 && <details className="workdir-recent-actions">
        <summary><Icon name="chevronRight" className="wdcaret" />{WORKDIR_PICKER_COPY.manageRecent}</summary>
        <div className="wdrecent-list">
          {listed.map(dir => (
            <button key={dir} type="button" className="mitem" title={dir}
              aria-label={WORKDIR_PICKER_COPY.removeRecentLabel(dir)}
              onClick={event => {
                event.currentTarget.closest('details')?.querySelector('summary')?.focus()
                onRemove(dir)
              }}>
              <Icon name="x" /><span className="wdrecent-copy"><b>{basename(dir)}</b><code>{dir}</code></span>
            </button>
          ))}
        </div>
      </details>}
    </>
  )
}
