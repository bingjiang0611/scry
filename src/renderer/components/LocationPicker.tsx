// Composer 执行位置：机器 + 目录。没有保存任何主机时退化为原工作目录选择器；
// 有主机时左栏选机器、右栏选该机器的项目。
import { useEffect, useId, useRef, useState } from 'react'
import { OverlayPortal } from './OverlayPortal'
import { useOverlayDismiss, useOverlayPosition } from '../hooks/useOverlayPosition'
import type { DesktopRemoteConnection } from '@shared/desktop-remote'
import { basename } from '../format'
import { useDesktopConnections } from '../hooks/useDesktopConnections'
import { refreshDesktopConnections } from '../desktop-connections-store'
import { refreshRemoteCatalog, type RemoteCatalogEntry } from '../remote-catalog-store'
import { useRemoteCatalogs } from '../hooks/useRemoteCatalogs'
import { REMOTE_ACCESS_COPY as copy, WORKDIR_PICKER_COPY, LOADING_COPY } from '../constants/copy'
import { DelayedLoadingStatus } from './LoadingStatus'
import { Icon } from './primitives/Icon'
import { EmptyState } from './primitives/EmptyState'
import { Button } from './primitives/Button'
import { CutText } from './primitives/CutText'
import { TurningIcon } from './primitives/TurningIcon'
import { FieldMessage } from './primitives/FieldMessage'
import { bridge } from './DesktopRemote'
import { RemoteDirectoryPicker } from './RemoteDirectoryPicker'
import { moveMenuFocus, WorkdirMenuItems, WorkdirPicker } from './WorkdirPicker'
import './remote-location.css'

export const LOCAL_MACHINE = 'local'

export interface ExecutionLocation {
  machineId: string
  cwd: string | null
}

export interface LocationPickerProps {
  current: ExecutionLocation
  localCwd: string | null
  recent: string[]
  onPickLocal: (cwd: string | null) => void
  onChooseLocalFolder: () => void
  onRemoveRecent: (cwd: string) => void
  onPickRemote: (connectionId: string, cwd: string) => void
  onManageHosts: () => void
  open?: boolean
  onOpenChange?: (open: boolean) => void
}

export type HostState = 'connected' | 'disconnected' | 'pairing' | 'unknown'

export function hostState(connection: DesktopRemoteConnection, readError: string | null, refreshing = false): HostState {
  if (readError || refreshing) return 'unknown'
  return connection.state
}

export function HostStateDot({ state }: { state: HostState }) {
  return <i className="host-dot" data-state={state} aria-hidden="true" />
}

export function LocationPicker(props: LocationPickerProps) {
  const { connections, refreshing, error: readError } = useDesktopConnections()
  const remoteCurrent = props.current.machineId !== LOCAL_MACHINE
  // No saved host: keep the original local picker so local-only users see no change.
  if (connections.length === 0 && !remoteCurrent) {
    return <WorkdirPicker
      cwd={props.localCwd}
      recent={props.recent}
      onChoose={props.onChooseLocalFolder}
      onUnbind={() => props.onPickLocal(null)}
      onPick={(dir) => props.onPickLocal(dir)}
      onRemove={props.onRemoveRecent}
      open={props.open}
      onOpenChange={props.onOpenChange}
    />
  }
  return <MachineLocationPicker {...props} connections={connections} readError={readError} refreshing={refreshing} />
}

function MachineLocationPicker({
  current,
  localCwd,
  recent,
  onPickLocal,
  onChooseLocalFolder,
  onRemoveRecent,
  onPickRemote,
  onManageHosts,
  open: controlledOpen,
  onOpenChange,
  connections,
  readError,
  refreshing
}: LocationPickerProps & { connections: DesktopRemoteConnection[]; readError: string | null; refreshing: boolean }) {
  const [localOpen, setLocalOpen] = useState(false)
  const open = controlledOpen ?? localOpen
  const setOpen = (value: boolean): void => {
    if (controlledOpen === undefined) setLocalOpen(value)
    onOpenChange?.(value)
  }
  const [shown, setShown] = useState(current.machineId)
  const [directoryHost, setDirectoryHost] = useState<DesktopRemoteConnection | null>(null)
  const catalogs = useRemoteCatalogs()
  const menuId = useId()
  const pickerRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const currentConnection = connections.find((connection) => connection.id === current.machineId)
  const machineLabel = current.machineId === LOCAL_MACHINE ? copy.localMachine : currentConnection?.label ?? copy.hostUnavailable
  const shownConnection = connections.find((connection) => connection.id === shown)
  const position = useOverlayPosition({ open, anchor: buttonRef.current, placement: 'top-start', capHeight: true })
  useOverlayDismiss({ open, close: () => setOpen(false), anchor: buttonRef.current, insets: position.insets, floatingRef: menuRef })

  useEffect(() => {
    if (!open) return
    setShown(current.machineId)
    const focusTimer = window.setTimeout(() => {
      const selected = menuRef.current?.querySelector<HTMLButtonElement>('.location-machine[aria-selected="true"]')
      const fallback = menuRef.current?.querySelector<HTMLButtonElement>('.location-machine-list button:not(:disabled)')
      ;(selected ?? fallback)?.focus()
    }, 0)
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

  const connect = async (connectionId: string): Promise<void> => {
    await bridge().connect(connectionId)
    await refreshDesktopConnections()
    await refreshRemoteCatalog(connectionId)
  }

  const machineRow = (id: string, label: string, detail: string | null, state: HostState, selected: boolean, status: string | null, onSelect: () => void) => (
    <button
      key={id}
      type="button"
      className="mitem location-machine"
      role="option"
      aria-selected={selected}
      data-machine-id={id}
      title={detail ? `${label} · ${detail}` : label}
      onClick={onSelect}
    >
      <HostStateDot state={state} />
      <span className="location-copy"><b>{label}</b>{detail && <code>{detail}</code>}</span>
      {status && <span className="location-state">{status}</span>}
      {selected && <span className="ck"><Icon name="check" /></span>}
    </button>
  )

  return (
    <div className="wdpick location-picker" ref={pickerRef}>
      <button
        ref={buttonRef}
        type="button"
        className="wdbtn location-button"
        title={`${machineLabel} / ${current.cwd ?? WORKDIR_PICKER_COPY.unbound}`}
        aria-label={`执行位置：${machineLabel} / ${current.cwd ?? WORKDIR_PICKER_COPY.unbound}`}
        aria-expanded={open}
        aria-controls={menuId}
        aria-haspopup="dialog"
        onClick={() => setOpen(!open)}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown') return
          event.preventDefault()
          setOpen(true)
        }}
      >
        <Icon name={current.machineId === LOCAL_MACHINE ? 'laptop' : 'server'} />
        <span className="location-machine-label">{machineLabel}</span>
        <span className="location-sep" aria-hidden="true">/</span>
        <Icon name="folder" />
        <CutText className="workdir-label" mode="middle" text={current.cwd ? basename(current.cwd) : WORKDIR_PICKER_COPY.unbound} />
        <Icon name="chevronDown" className="chev" />
      </button>
      {open && <OverlayPortal>
        <div
          id={menuId}
          ref={(node) => { menuRef.current = node; position.setFloating(node) }}
          className="menu-surface menu wdmenu location-menu"
          role="dialog"
          aria-label="选择执行位置"
          style={{ ...position.floatingStyles, transformOrigin: 'bottom left' }}
          onKeyDown={event => moveMenuFocus(event, menuRef.current)}
        >
          <div className="location-col location-machines" role="group" aria-label={copy.machinesLabel}>
            <div className="mhdr">{copy.machinesLabel}</div>
            <div className="location-machine-list" role="listbox" aria-label={copy.machinesLabel}>
              {machineRow(LOCAL_MACHINE, copy.localMachine, null, 'connected', shown === LOCAL_MACHINE, null, () => setShown(LOCAL_MACHINE))}
              {connections.map(connection => {
                const state = hostState(connection, readError, refreshing)
                return machineRow(
                  connection.id,
                  connection.label,
                  `${connection.ssh.username}@${connection.ssh.hostname}`,
                  state,
                  shown === connection.id,
                  state === 'connected' ? null : copy.status[state],
                  () => setShown(connection.id)
                )
              })}
              {current.machineId !== LOCAL_MACHINE && !currentConnection && machineRow(
                current.machineId,
                copy.hostUnavailable,
                null,
                'unknown',
                shown === current.machineId,
                copy.status.unknown,
                () => setShown(current.machineId)
              )}
            </div>
            <div className="mdiv" role="separator" />
            <button type="button" className="mitem location-manage" onClick={() => { setOpen(false); buttonRef.current?.focus(); onManageHosts() }}>
              <Icon name="settings" /> {copy.manage}
            </button>
          </div>
          <div className="location-col location-projects" role="group" aria-label={copy.projectsLabel}>
            {shown === LOCAL_MACHINE ? (
              <WorkdirMenuItems
                cwd={localCwd}
                recent={recent}
                current={current.machineId === LOCAL_MACHINE}
                onClose={() => setOpen(false)}
                onChoose={onChooseLocalFolder}
                onUnbind={() => onPickLocal(null)}
                onPick={(dir) => onPickLocal(dir)}
                onRemove={onRemoveRecent}
              />
            ) : (
              <RemoteProjects
                connection={shownConnection}
                state={shownConnection ? hostState(shownConnection, readError, refreshing) : 'unknown'}
                entry={catalogs.get(shown)}
                currentCwd={current.machineId === shown ? current.cwd : null}
                onConnect={() => connect(shown)}
                onRetry={() => void refreshRemoteCatalog(shown)}
                onPick={(cwd) => { setOpen(false); buttonRef.current?.focus(); onPickRemote(shown, cwd) }}
                onCustom={() => {
                  if (!shownConnection) return
                  buttonRef.current?.focus()
                  setDirectoryHost(shownConnection)
                  setOpen(false)
                }}
              />
            )}
          </div>
        </div>
      </OverlayPortal>}
      {directoryHost && <RemoteDirectoryPicker
        key={directoryHost.id}
        connection={directoryHost}
        initialPath={current.machineId === directoryHost.id ? current.cwd ?? undefined : undefined}
        onPick={(cwd) => onPickRemote(directoryHost.id, cwd)}
        onClose={() => setDirectoryHost(null)}
      />}
    </div>
  )
}

function RemoteProjects({
  connection,
  state,
  entry,
  currentCwd,
  onConnect,
  onRetry,
  onPick,
  onCustom
}: {
  connection: DesktopRemoteConnection | undefined
  state: HostState
  entry: RemoteCatalogEntry | undefined
  currentCwd: string | null
  onConnect: () => Promise<void>
  onRetry: () => void
  onPick: (cwd: string) => void
  onCustom: () => void
}) {
  const [connectError, setConnectError] = useState<string | null>(null)
  const [connecting, setConnecting] = useState(false)
  if (!connection) return <EmptyState size="menu" className="location-empty" title={copy.hostRemoved} />
  if (state !== 'connected') {
    return (
      <div className="location-empty">
        <EmptyState size="menu" title={state === 'unknown' ? copy.hostUnknown(connection.label)
          : state === 'pairing' ? copy.hostUnapproved(connection.label) : copy.hostDisconnected(connection.label)} />
        {state === 'disconnected' && (
          <button type="button" className="location-action" disabled={connecting} onClick={() => {
            setConnecting(true); setConnectError(null)
            void onConnect().catch((error) => {
              console.error('[Scry] remote host connect failed', error)
              setConnectError(copy.connectFailed(connection.label))
            }).finally(() => setConnecting(false))
          }}>{connecting ? '正在连接…' : '连接'}</button>
        )}
        <FieldMessage tone="error" role="alert">{connectError}</FieldMessage>
      </div>
    )
  }
  if (!entry?.catalog) {
    return entry?.error
      ? <div className="location-empty">
          <EmptyState size="menu" announcement="alert" title={copy.projectsReadFailed(connection.label)} />
          <Button size="sm" variant="quiet" aria-disabled={entry.loading} onClick={() => { if (!entry.loading) onRetry() }}>
            <TurningIcon busy={entry.loading} />{copy.retry}
          </Button>
        </div>
      : <div className="location-empty" aria-busy="true"><DelayedLoadingStatus loading title={LOADING_COPY.remoteProjects(connection.label)} /></div>
  }
  const projects = entry.catalog.projects
  return (
    <>
      <div className="mhdr">{connection.label} 上的项目</div>
      <button type="button" className="mitem location-custom-directory location-choose" disabled={!entry.catalog.directorySelection} onClick={onCustom}><Icon name="folder" />选择其他目录…</button>
      {!entry.catalog.directorySelection && <p className="location-empty">{copy.updateHostForDirectories(connection.label)}</p>}
      {projects.length === 0 && !entry.error && !entry.stale && <>
        <EmptyState size="menu" className="location-empty" title={copy.noProjects} />
        {!entry.catalog.directorySelection && <p className="location-empty">{copy.openHostProject(connection.label)}</p>}
      </>}
      <div className="wdrecent-list location-project-list" role="listbox" aria-label="远程项目">
        {projects.map((project) => (
          <button
            key={project.path}
            type="button"
            role="option"
            aria-selected={currentCwd === project.path}
            className="mitem wdrecent-pick"
            title={project.path}
            data-remote-project={project.path}
            onClick={() => onPick(project.path)}
          >
            <Icon name="folder" />
            <span className="wdrecent-copy"><b>{project.label}</b><code>{project.path}</code></span>
            {currentCwd === project.path && <span className="ck"><Icon name="check" /> {WORKDIR_PICKER_COPY.current}</span>}
          </button>
        ))}
      </div>
      {entry.error && <div className="location-empty">
        <EmptyState size="menu" announcement="alert" title={copy.projectsReadFailed(connection.label)} />
        <Button size="sm" variant="quiet" aria-disabled={entry.loading} onClick={() => { if (!entry.loading) onRetry() }}>
          <TurningIcon busy={entry.loading} />{copy.retry}
        </Button>
      </div>}
    </>
  )
}
