import type { SubscribeRequest } from '../../shared/orchestration-subscribe'
import type { DesktopRemoteCatalog, DesktopRemoteConnection, DesktopPairingResult, DesktopSshTarget } from '../../shared/desktop-remote'
import { DesktopRemoteClientBase } from './desktop-client-base'
import { fail, text, validateSsh, parseInvitation, connectionId, publicConnection, type EncryptedState, type StoredConnection } from './desktop-client-validation'
import { validateInfo } from './desktop-client-capabilities'
import { DesktopStatusSubscription } from './desktop-client-session-catalog'
import { DesktopSshNetworkError } from './desktop-transport'

const FIRST_RETRY_MS = 2_000
const MAX_RETRY_MS = 60_000

function canRetryConnection(error: unknown): boolean {
  if (error instanceof DesktopSshNetworkError) return true
  if (!(error instanceof Error)) return false
  return ['desktop_ssh_target_unreachable', 'desktop_lane_connect_timeout', 'desktop_lane_timeout'].includes(error.message) ||
    ['ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')
}

export abstract class DesktopRemoteClientConnections extends DesktopRemoteClientBase {
  private restoringId?: string

  protected connectedHost(id: string) {
    const active = this.active.get(id)
    return active?.tunnel.alive && !this.statusSubscriptions.get(id)?.unavailable ? active : undefined
  }

  async list(): Promise<DesktopRemoteConnection[]> {
    const state = await this.state()
    return state.connections.map((item) => {
      const active = this.connectedHost(item.id)
      return {
        ...publicConnection(item, !!active),
        ...(!active && (this.restoringId === item.id || this.reconnectTimers.has(item.id) || this.statusSubscriptions.get(item.id)?.reconnecting)
          ? { reconnecting: true as const } : {}),
        ...(active?.subscribe === 1 ? { subscribe: 1 as const } : {})
      }
    })
  }

  async pair(input: { label: string; ssh: DesktopSshTarget; invitation: string }): Promise<DesktopPairingResult> {
    return this.serializeLifecycle(() => this.pairInternal(input))
  }

  private async pairInternal(input: { label: string; ssh: DesktopSshTarget; invitation: string }): Promise<DesktopPairingResult> {
    this.assertLive()
    if (!text(input?.label, 200) || /[\u0000-\u001f]/.test(input.label)) fail('invalid_label')
    const ssh = validateSsh(input.ssh)
    const invitation = parseInvitation(input.invitation)
    const state = await this.state()
    const identity = state.identity
    const id = connectionId(invitation.hostId, invitation.anchorSHA256)
    // A changed CA is an identity change, not a replacement. Require explicit forget first.
    const replaced = state.connections.find((existing) => existing.hostId === invitation.hostId)
    if (replaced && replaced.anchorSHA256 !== invitation.anchorSHA256) fail('host_anchor_changed_forget_required')
    if (replaced) await this.disconnectActive(replaced.id)
    const item: StoredConnection = replaced
      ? { ...replaced, label: input.label, ssh, pairPort: invitation.pairPort, runPort: invitation.runPort,
          pending: { pairingId: invitation.pairingId, secret: invitation.secret, expiresAt: invitation.expiresAt, publicKeySHA256: identity.publicKeySHA256 } }
      : { id, label: input.label, hostId: invitation.hostId, anchorPEM: invitation.anchorPEM, anchorSHA256: invitation.anchorSHA256, ssh,
          pairPort: invitation.pairPort, runPort: invitation.runPort, pending: { pairingId: invitation.pairingId, secret: invitation.secret, expiresAt: invitation.expiresAt, publicKeySHA256: identity.publicKeySHA256 } }
    const connections = [...state.connections.filter((existing) => existing.id !== id), item]
    await this.save(state, connections)
    const response = await this.pairRequest(state, item, 'pair.prove')
    return await this.consumePairingResponse(state, item, response)
  }

  async finishPairing(connectionIdValue: string): Promise<DesktopPairingResult> {
    const state = await this.state(); const item = this.connection(state, connectionIdValue)
    if (!item.pending) fail('pairing_not_pending')
    // The persisted lease is only a UI hint after restart. The host remains the
    // authority and may return a durable grant after the invitation's expiry.
    const response = await this.pairRequest(state, item, 'pair.status')
    return await this.consumePairingResponse(state, item, response)
  }

  async updateSsh(connectionIdValue: string, value: DesktopSshTarget): Promise<void> {
    return this.serializeLifecycle(async () => {
      const ssh = validateSsh(value)
      const state = await this.state()
      const item = this.connection(state, connectionIdValue)
      // An address is routing information, not a new host identity. Keep the pinned
      // CA, device certificate and receipts; reconnect remains an explicit action.
      await this.disconnectActive(connectionIdValue)
      const connections = state.connections.map((connection) => connection.id === item.id ? { ...connection, ssh } : connection)
      await this.save(state, connections)
    })
  }

  restoreConnections(): Promise<void> {
    return this.restoration ??= this.restoreConnectionsInternal()
  }

  protected async restoreConnectionsInternal(): Promise<void> {
    const state = await this.state()
    for (const item of state.connections) {
      await this.serializeLifecycle(() => this.restoreHost(state, item))
      if (this.disposed) break
    }
  }

  private async restoreHost(state: EncryptedState, item: StoredConnection, previousDelay = 0): Promise<void> {
    // A routing change, disconnect or replacement invalidates the queued snapshot.
    if (this.disposed || !state.connections.includes(item) || item.autoConnect === false || item.pending ||
        !item.certificatePEM || !item.certificateExpiresAt || item.certificateExpiresAt <= Date.now() ||
        this.active.get(item.id)?.tunnel.alive) return
    this.restoringId = item.id
    try { await this.connectInternal(state, item) }
    catch (error) {
      const retry = canRetryConnection(error)
      if (!previousDelay || !retry) console.warn('[scry] desktop connection restore failed:', item.id, error)
      if (retry) this.scheduleReconnect(state, item, Math.min(MAX_RETRY_MS, previousDelay * 2 || FIRST_RETRY_MS))
    } finally {
      this.restoringId = undefined
    }
  }

  private scheduleReconnect(state: EncryptedState, item: StoredConnection, delay: number): void {
    if (this.disposed || this.reconnectTimers.has(item.id)) return
    const timer = setTimeout(() => {
      void this.serializeLifecycle(async () => {
        if (this.reconnectTimers.get(item.id) !== timer) return
        this.reconnectTimers.delete(item.id)
        await this.restoreHost(state, item, delay)
      })
    }, delay)
    timer.unref()
    this.reconnectTimers.set(item.id, timer)
  }

  async connect(connectionIdValue: string): Promise<void> {
    return this.serializeLifecycle(async () => {
      const state = await this.state()
      await this.connectInternal(state, this.connection(state, connectionIdValue))
    })
  }

  protected async connectInternal(state: EncryptedState, item: StoredConnection): Promise<void> {
    if (item.pending) fail('pairing_in_progress')
    if (!item.certificatePEM || !item.certificateExpiresAt || item.certificateExpiresAt <= Date.now()) fail('device_certificate_expired')
    await this.disconnectActive(item.id)
    this.attention?.disconnect(item.id)
    const tunnel = await this.transport.openTunnel({ ...item.ssh, pairPort: item.pairPort, runPort: item.runPort })
    try {
      // The first run request opens the control lane, so the catalog that follows
      // reuses this handshake; an old one-shot host fails here as a protocol mismatch.
      const response = await this.laneRequest(item.id, tunnel.runPath, item, state.identity, { op: 'desktop', query: { kind: 'info' } }, { tunnel, classifySshFailure: true })
      const capabilities = validateInfo(response, item.hostId)
      if (this.disposed) fail('desktop_client_disposed')
      if (capabilities.subscribe !== 1) fail('subscribe_unsupported')
      if (this.attention) {
        try {
          await this.openStatusSubscription(item.id, item.hostId, (request, signal) => this.laneRequest(
            item.id, tunnel.runPath, item, state.identity, { op: 'subscribe', ...request },
            { tunnel, classifySshFailure: true, signal }
          ))
        } catch (error) {
          if (this.disposed || !tunnel.alive ||
              (error instanceof Error && error.message === 'desktop_remote_device_not_authorized')) throw error
        }
      }
      if (this.disposed) fail('desktop_client_disposed')
      if (item.autoConnect === false) {
        await this.save(state, state.connections.map((connection) => connection.id === item.id ? { ...connection, autoConnect: true } : connection))
      }
      this.active.set(item.id, { tunnel, serial: Promise.resolve(),
        ...(capabilities.attachments ? { attachments: capabilities.attachments } : {}),
        subscribe: 1,
        ...(capabilities.traceDelta ? { traceDelta: capabilities.traceDelta } : {}),
        ...(capabilities.managedWorktrees === 1 ? { managedWorktrees: 1 as const } : {}) })
      await this.reconcileUnknown(state, item.id)
      const saved = this.connection(state, item.id)
      void tunnel.exited?.then(() => {
        if (this.active.get(item.id)?.tunnel === tunnel) this.scheduleReconnect(state, saved, FIRST_RETRY_MS)
      })
    } catch (error) {
      this.statusSubscriptions.get(item.id)?.close()
      this.statusSubscriptions.delete(item.id)
      this.lanes.closeConnection(item.id)
      this.active.delete(item.id)
      this.attention?.disconnect(item.id)
      await tunnel.close()
      throw error
    }
  }

  protected async statusSubscription(id: string): Promise<DesktopStatusSubscription> {
    const item = this.connection(await this.state(), id)
    const active = this.active.get(id)
    if (!active?.tunnel.alive) fail('desktop_not_connected')
    return this.openStatusSubscription(id, item.hostId,
      (request, signal) => this.requestForConnection(id, { op: 'subscribe', ...request }, undefined, signal))
  }

  private async openStatusSubscription(id: string, hostId: string,
    read: (request: SubscribeRequest, signal: AbortSignal) => Promise<Record<string, unknown>>
  ): Promise<DesktopStatusSubscription> {
    const existing = this.statusSubscriptions.get(id)
    if (existing) { await existing.open(); return existing }
    let baseline = true
    const subscription = new DesktopStatusSubscription({
      hostId, read,
      onChange: (change, hints) => {
        if (change.catalog && baseline) {
          this.attention?.baseline(id, subscription.sessions())
          baseline = false
        }
        const cached = this.catalogCache.get(id)?.catalog
        const catalog = cached && change.catalog
          ? this.withAttention(id, { ...cached, sessions: subscription.sessions() })
          : undefined
        const notices = hints.flatMap(hint => hint.kind === 'hostNotice' ? [hint.notice] : [])
        const next = catalog ?? (cached && notices.length ? this.withAttention(id, { ...cached, sessions: subscription.sessions() }) : undefined)
        if (next && notices.length) {
          const prior = next.hostAdminNoticeItems ?? []
          const unique = new Map([...prior, ...notices].map(notice => [notice.id, notice]))
          next.hostAdminNoticeItems = [...unique.values()].sort((left, right) => right.ts - left.ts).slice(0, 32)
        }
        this.publishSubscription?.({
          connectionId: id, ...(next ? { catalog: next } : {}),
          ...(change.runs ? { runs: true } : {}), ...(change.stale ? { stale: true } : {})
        })
      }
    })
    this.statusSubscriptions.set(id, subscription)
    try { await subscription.open() }
    catch (error) {
      if (this.statusSubscriptions.get(id) === subscription) this.statusSubscriptions.delete(id)
      subscription.close()
      throw error
    }
    return subscription
  }

  // Unread keys are this client's view state, derived from the host's catalog evidence
  // on every read (cached or fresh); they are never stored in the cached catalog.
  protected withAttention(connectionIdValue: string, catalog: DesktopRemoteCatalog): DesktopRemoteCatalog {
    const unreadSessionKeys = this.attention?.catalog(connectionIdValue, { sessions: catalog.sessions })
    return unreadSessionKeys ? { ...catalog, unreadSessionKeys: [...unreadSessionKeys] } : catalog
  }

  protected async disconnectActive(connectionIdValue: string): Promise<void> {
    clearTimeout(this.reconnectTimers.get(connectionIdValue))
    this.reconnectTimers.delete(connectionIdValue)
    const active = this.active.get(connectionIdValue)
    this.statusSubscriptions.get(connectionIdValue)?.close()
    this.statusSubscriptions.delete(connectionIdValue)
    this.detailSubscriptions.get(connectionIdValue)?.close()
    this.detailSubscriptions.delete(connectionIdValue)
    this.lanes.closeConnection(connectionIdValue)
    if (!active) return
    this.active.delete(connectionIdValue)
    await active.tunnel.close()
  }
  async disconnect(connectionIdValue: string): Promise<void> {
    return this.serializeLifecycle(async () => {
      const state = await this.state()
      const item = this.connection(state, connectionIdValue)
      await this.save(state, state.connections.map((connection) => connection.id === item.id ? { ...connection, autoConnect: false } : connection))
      await this.disconnectActive(item.id)
      this.attention?.disconnect(item.id)
    })
  }

  async forget(connectionIdValue: string): Promise<void> {
    return this.serializeLifecycle(async () => {
      const state = await this.state(); this.connection(state, connectionIdValue)
      if (state.intents.some((item) => item.connectionId === connectionIdValue && item.status === 'unknown')) fail('unknown_receipts_pending')
      await this.disconnectActive(connectionIdValue)
      this.attention?.forget(connectionIdValue)
      state.connections = state.connections.filter((item) => item.id !== connectionIdValue)
      state.intents = state.intents.filter((item) => item.connectionId !== connectionIdValue)
      for (const key of [...this.runWatch.keys()]) if (key.startsWith(`${connectionIdValue}:`)) this.runWatch.delete(key)
      for (const key of [...this.answerIds.keys()]) if (key.startsWith(`${connectionIdValue}:`)) this.answerIds.delete(key)
      await this.save(state)
    })
  }

}
