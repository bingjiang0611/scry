// 已保存的出站连接（P8 §2 第二块「执行目标」）。入站设备在 RemotePairing 的
// InboundDevices 里，两个方向授权不同，所以仍是两块界面。
import { useId, useRef, useState, type FormEvent } from 'react'
import type { DesktopRemoteConnection, DesktopSshTarget } from '@shared/desktop-remote'
import { formatHostAdminNoticeText } from '../../shared/host-admin'
import { REMOTE_ACCESS_COPY as copy, REMOTE_SESSION_COPY } from '../constants/copy'
import { desktopConnectionLabel, useDesktopConnections } from '../hooks/useDesktopConnections'
import { refreshDesktopConnections } from '../desktop-connections-store'
import { forgetRemoteCatalog, refreshRemoteCatalog } from '../remote-catalog-store'
import { useRemoteCatalog } from '../hooks/useRemoteCatalogs'
import { bridge, ClientPairForm } from './DesktopRemote'
import { HostStateDot, hostState } from './LocationPicker'
import { ModalFrame, requestModalClose } from './Modals'
import { useAsyncAction } from '../hooks/useAsyncAction'
import { BusyLabel } from './primitives/BusyLabel'
import { Icon } from './primitives/Icon'
import { EmptyState } from './primitives/EmptyState'
import { DelayedSkeletonRows } from './primitives/Skeleton'
import { ModalCloseButton } from './primitives/ModalCloseButton'
import { TargetMetrics } from './TargetMetrics'
import './hosts-view.css'
import { Button } from './primitives/Button'
import { Notice } from './primitives/Notice'
import { FieldMessage } from './primitives/FieldMessage'

function errorText(error: unknown): string {
  const message = copy.errorText(error)
  if (message.includes('desktop_protocol_host_older')) return REMOTE_SESSION_COPY.protocolHostOlder('远端主机')
  if (message.includes('desktop_protocol_client_older')) return REMOTE_SESSION_COPY.protocolClientOlder
  if (message.includes('desktop_protocol_mismatch') || message.includes('desktop_protocol_missing')) return REMOTE_SESSION_COPY.protocolMismatch
  return message
}

export function RemoteConnectionsSettings({ onNewSession, heading = copy.title, showSectionTitle = true }: {
  onNewSession: (connectionId: string, cwd: string) => void
  /** 机器页把这一块当页面小节，标题由它自己给。 */
  heading?: string
  showSectionTitle?: boolean
}): JSX.Element {
  const { connections, loaded, refreshing, error: readError } = useDesktopConnections()
  const [adding, setAdding] = useState(false)
  const refreshHosts = useAsyncAction<'read'>()
  const [expanded, setExpanded] = useState<string | null>(null)
  const titleId = useId()
  return (
    <section className="remote-connections-settings" aria-label={showSectionTitle ? copy.outboundTitle : heading}>
      <header className="remote-access-header">
        <h2>{heading}</h2>
        <Button variant="primary" onClick={() => setAdding(true)}>
          <Icon name="plus" /> {copy.addHost}
        </Button>
      </header>
      <section className="remote-access-section" aria-label={showSectionTitle ? copy.outboundTitle : heading}>
        {showSectionTitle && <h3>{copy.outboundTitle}</h3>}
        {readError && <EmptyState size="card" picture="alert" title={copy.hostsReadFailed} announcement="alert"
          actions={[{ label: copy.retry, icon: 'refresh', onClick: () => refreshHosts.run('read', refreshDesktopConnections), busy: refreshHosts.pending !== null }]} />}
        {(!loaded || refreshing) && !readError && connections.length === 0 && <DelayedSkeletonRows loading rows={3} label={copy.loadingHosts} />}
        {loaded && !refreshing && !readError && connections.length === 0 &&
          <EmptyState size="card" picture="server" title={copy.noHosts} actions={[{ label: copy.addHost, onClick: () => setAdding(true) }]} />}
        <ul className="hosts-list">
          {connections.map((connection) => (
            <HostRow
              key={connection.id}
              connection={connection}
              readError={readError}
              refreshing={refreshing}
              expanded={expanded === connection.id}
              onToggle={() => setExpanded((current) => current === connection.id ? null : connection.id)}
              onNewSession={(cwd) => onNewSession(connection.id, cwd)}
            />
          ))}
        </ul>
      </section>
      {adding && (
        <ModalFrame labelledBy={titleId} className="hosts-add-modal" onClose={() => setAdding(false)}>
          <div className="modal-head">
            <b id={titleId}>{copy.addHost}</b>
            <ModalCloseButton onClick={() => requestModalClose()} aria-label={copy.closeAddHost} />
          </div>
          <div className="modal-body">
            <ClientPairForm onPaired={async (id) => { await refreshDesktopConnections(); setExpanded(id) }} />
          </div>
        </ModalFrame>
      )}
    </section>
  )
}

type HostAction = 'connect' | 'finishPairing' | 'disconnect' | 'forget'

function HostRow({
  connection,
  readError,
  refreshing,
  expanded,
  onToggle,
  onNewSession
}: {
  connection: DesktopRemoteConnection
  readError: string | null
  refreshing: boolean
  expanded: boolean
  onToggle: () => void
  onNewSession: (cwd: string) => void
}) {
  const state = hostState(connection, readError, refreshing)
  const entry = useRemoteCatalog(connection.id)
  const [editing, setEditing] = useState(false)
  // SSH round trips take seconds: the pressed button shows it (after the shared delay),
  // a second press is ignored, and a failure stays on this row with a retry.
  const action = useAsyncAction<HostAction>(errorText)
  const busy = action.pending !== null
  const run = (key: HostAction, work: () => Promise<void>): void =>
    action.run(key, async () => { await work(); await refreshDesktopConnections() })
  const pressed = (key: HostAction) => ({
    'aria-busy': action.pending === key,
    'aria-disabled': busy,
    disabled: busy && action.pending !== key
  })
  const api = bridge()
  const detailsId = useId()
  return (
    <li className={`hosts-row ${expanded ? 'is-expanded' : ''}`} data-connection-id={connection.id}>
      <div className="hosts-row-head">
        <button type="button" className="hosts-row-toggle" aria-expanded={expanded} aria-controls={detailsId} onClick={onToggle}>
          <Icon name="server" />
          <span className="hosts-identity">
            <b>{connection.label}</b>
            <code>{connection.ssh.username}@{connection.ssh.hostname}:{connection.ssh.port}</code>
          </span>
        </button>
        <span className="hosts-state" data-state={state}><HostStateDot state={state} />{desktopConnectionLabel(connection, readError, refreshing)}</span>
        <span className="hosts-row-actions">
          {connection.state === 'disconnected' && (
            <Button {...pressed('connect')} onClick={() => run('connect', async () => {
              await api.connect(connection.id)
              await refreshRemoteCatalog(connection.id)
            })}><BusyLabel busy={action.showBusy && action.pending === 'connect'}>{copy.connect}</BusyLabel></Button>
          )}
          {connection.state === 'pairing' && (
            <Button {...pressed('finishPairing')} onClick={() => run('finishPairing', async () => { await api.finishPairing(connection.id) })}><BusyLabel busy={action.showBusy && action.pending === 'finishPairing'}>{copy.finishPairing}</BusyLabel></Button>
          )}
          {(connection.state === 'connected' || connection.reconnecting) && (
            <Button {...pressed('disconnect')} onClick={() => run('disconnect', () => api.disconnect(connection.id))}><BusyLabel busy={action.showBusy && action.pending === 'disconnect'}>{connection.reconnecting ? copy.cancelReconnect : copy.disconnect}</BusyLabel></Button>
          )}
          <button type="button" className="hosts-row-expand" aria-label={copy.hostDetails(expanded, connection.label)} onClick={onToggle}>
            <Icon name={expanded ? 'chevronUp' : 'chevronDown'} />
          </button>
        </span>
      </div>
      <TargetMetrics connection={connection} />
      {action.error && (
        <Notice tone="bad" className="hosts-error" role="alert" action={<Button size="sm" onClick={action.retry}>{copy.retry}</Button>}>
          {action.error.text}
        </Notice>
      )}
      {entry?.catalog?.hostAdminNoticeItems?.map((notice) => (
        <Notice key={notice.id} tone="warn" className="hosts-alert" role="status">
          {formatHostAdminNoticeText(notice)}
        </Notice>
      ))}
      {expanded && (
        <div className="hosts-row-details" id={detailsId}>
          <div className="hosts-address-summary">
            <dl className="fact-grid">
              <div className="fact"><dt className="fact-label">{copy.hostFingerprint}</dt><dd className="fact-value"><code>{connection.anchorSHA256}</code></dd></div>
            </dl>
            <Button disabled={busy} onClick={() => setEditing(true)}><Icon name="edit" /> {copy.editAddress}</Button>
          </div>
          <h4>{copy.projects}</h4>
          {state !== 'connected'
            ? <p className="hosts-muted">{entry?.catalog ? copy.cachedProjects : copy.connectForProjects}</p>
            : entry?.error ? <EmptyState size="card" picture="alert" title={copy.projectsReadFailed(connection.label)} announcement="alert"
                actions={[{ label: copy.retry, icon: 'refresh', busy: entry.loading, onClick: () => void refreshRemoteCatalog(connection.id) }]} />
              : !entry?.catalog && <DelayedSkeletonRows loading rows={3} label={copy.loadingProjects} />}
          {state === 'connected' && !entry?.error && !entry?.stale && entry?.catalog?.projects.length === 0 &&
            <EmptyState size="card" picture="folder" title={copy.noProjects} />}
          {entry?.catalog && entry.catalog.projects.length > 0 && (
            <ul className="hosts-projects">
              {entry.catalog.projects.map((project) => (
                <li key={project.path}>
                  <Icon name="folder" />
                  <span className="hosts-identity"><b>{project.label}</b><code>{project.path}</code></span>
                  <Button disabled={state !== 'connected'} onClick={() => onNewSession(project.path)}>{copy.newSession}</Button>
                </li>
              ))}
            </ul>
          )}
          <div className="hosts-forget">
            <Button variant="danger" {...pressed('forget')} onClick={() => run('forget', async () => {
              await api.forget(connection.id)
              forgetRemoteCatalog(connection.id)
            })}><BusyLabel busy={action.showBusy && action.pending === 'forget'}>{copy.removeHost}</BusyLabel></Button>
            <span className="hosts-muted">{copy.removeHostEffect}</span>
          </div>
        </div>
      )}
      {editing && <HostAddressEditor connection={connection} onClose={() => setEditing(false)} />}
    </li>
  )
}

function HostAddressEditor({ connection, onClose }: { connection: DesktopRemoteConnection; onClose: () => void }) {
  const titleId = useId()
  const noteId = useId()
  const hostnameRef = useRef<HTMLInputElement>(null)
  const [hostname, setHostname] = useState(connection.ssh.hostname)
  const [username, setUsername] = useState(connection.ssh.username)
  const [port, setPort] = useState(String(connection.ssh.port))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const ssh: DesktopSshTarget = { hostname: hostname.trim(), username: username.trim(), port: Number(port) }
  const changed = ssh.hostname !== connection.ssh.hostname || ssh.username !== connection.ssh.username || ssh.port !== connection.ssh.port
  const close = (): void => { if (!saving) onClose() }
  const save = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (saving || !changed) return
    setSaving(true); setError(null)
    try {
      await bridge().updateSsh(connection.id, ssh)
      await refreshDesktopConnections()
      onClose()
    } catch (reason) {
      setError(copy.saveFailed(errorText(reason)))
      // A failed persistence step may still have closed the old tunnel.
      await refreshDesktopConnections()
    } finally { setSaving(false) }
  }
  return (
    <ModalFrame labelledBy={titleId} initialFocusRef={hostnameRef} className="hosts-add-modal" closeDisabled={saving} onClose={close}>
      <div className="modal-head">
        <b id={titleId}>{copy.editAddress}</b>
        <ModalCloseButton disabled={saving} onClick={() => requestModalClose()} aria-label={copy.closeEditAddress} />
      </div>
      <form className="modal-body desktop-remote__card hosts-address-form" onSubmit={(event) => void save(event)} aria-describedby={noteId} aria-busy={saving}>
        <p><strong>{connection.label}</strong></p>
        <p className="hosts-muted" id={noteId}>{copy.editAddressEffect}</p>
        <label>{copy.hostname}<input ref={hostnameRef} name="hostname" value={hostname} onChange={(event) => setHostname(event.target.value)} required maxLength={253} autoComplete="off" spellCheck={false} readOnly={saving} /></label>
        <div className="desktop-remote__form-grid">
          <label>{copy.sshUsername}<input name="username" value={username} onChange={(event) => setUsername(event.target.value)} required maxLength={253} autoComplete="off" spellCheck={false} readOnly={saving} /></label>
          <label>{copy.sshPort}<input name="port" type="number" value={port} onChange={(event) => setPort(event.target.value)} required min={1} max={65535} readOnly={saving} /></label>
        </div>
        <FieldMessage tone="error" role="alert">{error}</FieldMessage>
        <div className="hosts-address-actions">
          <Button disabled={saving} onClick={() => requestModalClose()}>{copy.cancel}</Button>
          <Button variant="primary" type="submit" disabled={saving || !changed}>{saving ? copy.saving : copy.saveAddress}</Button>
        </div>
      </form>
    </ModalFrame>
  )
}
