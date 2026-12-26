import { join } from 'node:path'
import { readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { DesktopHostListeners, type DesktopHostListenerPorts } from './desktop-host-listeners'
import type { DesktopHostAccess, DesktopHostInvitation } from '../../shared/desktop-remote'
import { ensureHostIdentity } from './host-identity'
import { createHostController, type HostControllerBinding } from './host-controller-factory'
import type { HostController } from './host-controller'
import { InnerMtlsHost } from './inner-mtls-host'
import { ExecutionTargetRouter } from './execution-targets'
import { PairingTransport } from './pairing-transport'
import type { LocalEndpointHandlers } from './host-local-ops'
import { RelayClient } from './relay-client'
import { hostControllerDependencies, type RemoteHostServiceDependencies } from './remote-host-service-deps'
import { RemoteLanListener, type LanAdvertisement } from './remote-lan-listener'
import type { PairingAuthority, GrantApprovedVia } from './pairing'
import { isHostCliExperimentalEnabled } from '../../shared/experimental-host-cli'
import type { RemotePairingCode, RemoteDevice, RemoteStatus } from '../../shared/remote'
import { encodePairingDeviceCode, projectRemoteDevice, projectRemoteStatus } from './remote-host-status'

// The relay transport is INJECTED. When it is absent the host is fully
// constructed and can pair and serve locally, but no outbound relay leg is
// opened, so the subsystem is dormant until its owner supplies a relay. The
// app composition layer decides whether to inject the official default or a
// private override. The human-in-the-loop pairing

export type { RemoteHostServiceDependencies } from './remote-host-service-deps'

export interface FleetPairingBegin {
  pairingId: string
  secret: string
  expiresAt: number
  deviceCode: string | null
  direct?: { pairPort: number; runPort: number }
}

export class RemoteHostService {
  #binding: HostControllerBinding
  #host: InnerMtlsHost
  #pairing: PairingTransport
  #clients: RelayClient[]
  #relayAdvertisement: { host: string; port: number; tls: 'system' | 'plaintext' } | null
  #localEndpoint: LocalEndpointHandlers | undefined
  #starting: Promise<void> | null = null
  #disposing: Promise<void> | null = null
  #disposed = false
  #desktopListeners: DesktopHostListeners | null = null
  #desktopPorts: DesktopHostListenerPorts | null = null
  #desktopRestoreError: string | undefined
  #desktopChanging: Promise<unknown> | null = null
  #desktopSettingsPath: string
  #onPeerRevoked: RemoteHostServiceDependencies['onPeerRevoked']
  #serverCredentials: { certificatePEM: string; privateKeyPEM: string }
  #lanConfig: { port?: number; host?: string } | null
  #lan: RemoteLanListener | null = null
  #lanError: string | undefined
  readonly anchorSHA256: string
  readonly caCertificatePEM: string
  readonly hostId: string

  private constructor(init: {
    binding: HostControllerBinding
    stateDirectory: string
    host: InnerMtlsHost
    pairing: PairingTransport
    clients: RelayClient[]
    anchorSHA256: string
    caCertificatePEM: string
    hostId: string
    relayAdvertisement: { host: string; port: number; tls: 'system' | 'plaintext' } | null
    serverCredentials: { certificatePEM: string; privateKeyPEM: string }
    localEndpoint?: LocalEndpointHandlers
    onPeerRevoked?: (certificateSHA256: string) => void | Promise<void>
    lan?: { port?: number; host?: string }
  }) {
    this.#binding = init.binding
    this.#serverCredentials = init.serverCredentials
    this.#desktopSettingsPath = join(init.stateDirectory, 'desktop-listeners.json')
    this.#host = init.host
    this.#pairing = init.pairing
    this.#clients = init.clients
    this.anchorSHA256 = init.anchorSHA256
    this.caCertificatePEM = init.caCertificatePEM
    this.hostId = init.hostId
    this.#relayAdvertisement = init.relayAdvertisement ?? null
    this.#localEndpoint = init.localEndpoint
    this.#onPeerRevoked = init.onPeerRevoked
    this.#lanConfig = init.lan ?? null
  }

  static async create(deps: RemoteHostServiceDependencies): Promise<RemoteHostService> {
    const identity = await ensureHostIdentity(join(deps.stateDirectory, 'identity'))
    const binding = await createHostController(hostControllerDependencies(deps, identity))
    let host: InnerMtlsHost
    let pairing: PairingTransport
    let server: Awaited<ReturnType<typeof identity.issueHostServer>>
    try {
      server = await identity.issueHostServer()
      const executionTargets = deps.desktopRemoteClient
        ? new ExecutionTargetRouter({
          authorizePeer: (peer) => binding.controller.authorizeDevicePeer(peer),
          client: deps.desktopRemoteClient,
          gateway: { hostId: identity.hostId, label: deps.gatewayLabel ?? 'Mac1' }
        })
        : undefined
      host = new InnerMtlsHost({
        controller: binding.controller,
        serverCertPEM: server.certificatePEM,
        serverKeyPEM: server.privateKeyPEM,
        caPEM: identity.caCertificatePEM,
        networkSubscribe: deps.localEndpoint?.subscribe,
        ...(deps.remoteRoutes ? { remoteRoutes: deps.remoteRoutes } : {}),
        ...(executionTargets ? { executionTargets } : {})
      })
      pairing = new PairingTransport({
        authority: binding.controller.authority,
        serverCertPEM: server.certificatePEM,
        serverKeyPEM: server.privateKeyPEM
      })
    } catch (error) {
      // Never leak the durable leases if host assembly fails.
      await binding.close()
      throw error
    }
    const clients: RelayClient[] = []
    if (deps.createTransport) {
      const ctx = { hostId: identity.hostId, anchorSHA256: identity.anchorSHA256 }
      clients.push(new RelayClient({ host, transport: deps.createTransport({ ...ctx, mode: 'run' }) }))
      clients.push(new RelayClient({ host: pairing, transport: deps.createTransport({ ...ctx, mode: 'pair' }) }))
    }
    return new RemoteHostService({
      binding, host, pairing, clients,
      stateDirectory: deps.stateDirectory,
      anchorSHA256: identity.anchorSHA256,
      caCertificatePEM: identity.caCertificatePEM,
      hostId: identity.hostId,
      relayAdvertisement: deps.relayAdvertisement ?? null,
      serverCredentials: { certificatePEM: server.certificatePEM, privateKeyPEM: server.privateKeyPEM },
      ...(deps.localEndpoint ? { localEndpoint: deps.localEndpoint } : {}),
      ...(deps.onPeerRevoked ? { onPeerRevoked: deps.onPeerRevoked } : {}),
      ...(deps.lan ? { lan: deps.lan } : {})
    })
  }

  // Trusted LOCAL pairing-confirmation surface. HostController exposes the
  // authority whose begin/confirmLocal/cancel/revoke are only ever called by the
  // Mac's own UI, never from a device (devices reach only prove/status over the
  // verified transport).
  get authority(): PairingAuthority { return this.#binding.controller.authority }
  get controller(): HostController { return this.#binding.controller }
  get host(): InnerMtlsHost { return this.#host }

  /**
   * A second inner-mTLS endpoint for the daemon's own unix socket, marked as the local
   * transport. It shares the controller, the pinned CA and the server credential, but a
   * grant enrolled over that socket is refused here if it ever arrives over a network
   * transport instead.
   */
  createLocalHost(
    info: { version: string; build?: string },
    options: { onPeerDisconnected?: (fingerprint: string) => void; activeRuns?: () => number; isPackaged?: boolean; subscribe?: 1 } = {}
  ): InnerMtlsHost {
    return new InnerMtlsHost({
      controller: this.#binding.controller,
      serverCertPEM: this.#serverCredentials.certificatePEM,
      serverKeyPEM: this.#serverCredentials.privateKeyPEM,
      caPEM: this.caCertificatePEM,
      transport: 'local',
      info: {
        ...info,
        ...(options.activeRuns ? { activeRuns: options.activeRuns } : {}),
        ...(typeof options.isPackaged === 'boolean' ? { isPackaged: options.isPackaged } : {}),
        ...(options.subscribe === 1 ? { subscribe: 1 as const } : {})
      },
      ...(this.#localEndpoint ? { localEndpoint: this.#localEndpoint } : {}),
      ...(options.onPeerDisconnected ? { onPeerDisconnected: options.onPeerDisconnected } : {})
    })
  }

  hasActiveLocalGrant(now = Date.now()): boolean {
    return this.#binding.controller.authority.inspectLocal().grants.some((grant) =>
      grant.scope === 'local' && grant.revokedAt === null && grant.expiresAt > now)
  }

  /**
   * Issue the App's own grant. The caller has already proven it can read the 0600
   * enrollment secret on this machine and holds the private key behind the CSR;
   * `consumeSecret` is invoked inside the authority's transaction so reuse fails.
   */
  enrollLocalDevice(input: { csrPEM: string; deviceLabel: string }, consumeSecret: () => boolean) {
    return this.#binding.controller.authority.enrollLocal(input, consumeSecret)
  }
  get pairingTransport(): PairingTransport { return this.#pairing }
  get relayConfigured(): boolean { return this.#clients.length > 0 }

  // --- Trusted-LOCAL pairing UI operations (sanitized; renderer-facing) -------
  // These project only display-safe fields; the pairing secret verifier, private
  // keys, and certificate PEMs never cross to the renderer.

  desktopStatus(): DesktopHostAccess {
    return this.#desktopPorts ? { enabled: true, ...this.#desktopPorts } : {
      enabled: false, ...(this.#desktopRestoreError ? { reason: this.#desktopRestoreError } : {})
    }
  }

  async beginDesktopPairing(): Promise<string> {
    await this.start()
    return this.#changeDesktop(async () => {
      if (!this.#desktopPorts) await this.#enableDesktop()
      if (this.#disposed) throw new Error('remote_host_service_disposed')
      const code = await this.authority.begin()
      if (this.#disposed) throw new Error('remote_host_service_disposed')
      const invitation: DesktopHostInvitation = {
        version: 1, hostId: this.hostId, anchorPEM: this.caCertificatePEM,
        ...this.#desktopPorts!, pairingId: code.pairingId, secret: code.secret, expiresAt: code.expiresAt
      }
      return `scry-desktop1:${Buffer.from(JSON.stringify(invitation)).toString('base64url')}`
    })
  }

  async disableDesktop(): Promise<void> {
    await this.start()
    return this.#changeDesktop(async () => {
      // Persist the user's off decision before acknowledging it. Do not revoke
      // unrelated iOS grants or interrupt tasks already running on this host.
      rmSync(this.#desktopSettingsPath, { force: true })
      await this.#desktopListeners?.close()
      this.#desktopListeners = null
      this.#desktopPorts = null
      this.#desktopRestoreError = undefined
    })
  }

  async #changeDesktop<T>(action: () => Promise<T>): Promise<T> {
    if (this.#disposed) throw new Error('remote_host_service_disposed')
    if (this.#desktopChanging) throw new Error('desktop_access_busy')
    const pending = action()
    this.#desktopChanging = pending
    try { return await pending } finally { this.#desktopChanging = null }
  }

  async #enableDesktop(ports?: DesktopHostListenerPorts): Promise<void> {
    const listeners = new DesktopHostListeners({ pair: this.#pairing, run: { serve: (stream) => this.#host.serveDesktop(stream) }, ...ports })
    // Own the instance before awaiting bind, so dispose can close a pending start.
    this.#desktopListeners = listeners
    try {
      const bound = await listeners.start()
      if (this.#disposed) throw new Error('remote_host_service_disposed')
      const temp = `${this.#desktopSettingsPath}.tmp`
      writeFileSync(temp, JSON.stringify(bound), { mode: 0o600 })
      renameSync(temp, this.#desktopSettingsPath)
      this.#desktopPorts = bound
      this.#desktopRestoreError = undefined
    } catch (error) {
      await listeners.close()
      if (this.#desktopListeners === listeners) this.#desktopListeners = null
      throw error
    }
  }

  // Begin a fleet pairing. Relay-capable hosts reuse the phone pairing code.
  // Without a relay, the existing loopback desktop listeners are opened for an
  // SSH-forwarded direct invitation; no public listener is added.
  async beginFleetPairing(): Promise<FleetPairingBegin> {
    if (this.#relayAdvertisement && this.#clients.length > 0) {
      const code = await this.beginPairing()
      if (code.deviceCode) {
        return { pairingId: code.pairingId, secret: code.secret, expiresAt: code.expiresAt, deviceCode: code.deviceCode }
      }
      await this.authority.cancel(code.pairingId)
    }
    await this.start()
    return this.#changeDesktop(async () => {
      if (!this.#desktopPorts) await this.#enableDesktop()
      if (this.#disposed) throw new Error('remote_host_service_disposed')
      const code = await this.authority.begin()
      return {
        pairingId: code.pairingId,
        secret: code.secret,
        expiresAt: code.expiresAt,
        deviceCode: null,
        direct: { ...this.#desktopPorts! }
      }
    })
  }

  async beginPairing(): Promise<RemotePairingCode> {
    const code = await this.authority.begin()
    return {
      ...code,
      deviceCode: encodePairingDeviceCode({
        relay: this.#relayAdvertisement,
        relayConfigured: this.relayConfigured,
        hostId: this.hostId,
        caCertificatePEM: this.caCertificatePEM,
        code
      })
    }
  }

  // Confirm a proved pairing. The operator passes back the exact key fingerprint
  // shown on the Mac (and compared against the device), so a racing device that
  // proved a different key cannot be confirmed by accident - confirmLocal fails
  // closed unless the pairing's proven key matches.
  async confirmPairing(
    pairingId: string,
    expectedPublicKeySHA256: string,
    options?: { approvedVia?: GrantApprovedVia }
  ): Promise<RemoteDevice> {
    // Release-order isolation: write approvedVia ONLY when SCRY_EXPERIMENTAL_HOST_CLI=1.
    const approvedVia = isHostCliExperimentalEnabled() ? options?.approvedVia : undefined
    const grant = await this.authority.confirmLocal(
      pairingId,
      expectedPublicKeySHA256,
      approvedVia ? { approvedVia } : undefined
    )
    return projectRemoteDevice(grant)
  }

  cancelPairing(pairingId: string): Promise<void> {
    return this.authority.cancel(pairingId)
  }

  async revokeDevice(deviceId: string): Promise<void> {
    const peers = this.authority.inspectLocal().grants.filter((grant) => grant.deviceId === deviceId).map((grant) => grant.certificateSHA256)
    await this.authority.revoke(deviceId)
    // Authorization already fails on the next request; closing the kept-alive
    // tunnels also stops a revoked device from holding a lane open.
    for (const peer of peers) this.#host.closePeer(peer)
    await Promise.allSettled(peers.map(async (peer) => {
      try { await this.#onPeerRevoked?.(peer) } catch { /* revocation already took effect */ }
    }))
    await Promise.all(peers.map((peer) => this.#binding.controller.releaseDesktopPeer(peer)))
  }

  // The Mac woke or its network changed: outbound relay legs from before are
  // presumed dead. Replace every leg, including ones carrying phone lanes, so
  // the relay stops gluing phones to sockets that no longer reach this host.
  // `includeActive` also drops legs carrying phone lanes: right after a wake
  // they are presumed dead. Without it only idle legs are replaced, which
  // never interrupts a phone that is using the Mac.
  refreshRelay(options: { includeActive?: boolean } = { includeActive: true }): void {
    if (this.#disposed) return
    for (const client of this.#clients) client.refresh({ includeActive: options.includeActive === true })
  }

  status(): RemoteStatus {
    return projectRemoteStatus({
      state: this.authority.inspectLocal(),
      hostId: this.hostId,
      anchorSHA256: this.anchorSHA256,
      relayConfigured: this.relayConfigured,
      relayDiagnostics: this.#clients.map((client) => client.diagnostics())
    })
  }

  // Open the outbound relay leg(s), if a transport was configured. Idempotent;
  // a no-op when dormant.
  async start(): Promise<void> {
    if (this.#disposed) throw new Error('remote_host_service_disposed')
    return this.#starting ??= this.#start()
  }

  async #start(): Promise<void> {
    try {
      let saved: unknown
      try { saved = JSON.parse(readFileSync(this.#desktopSettingsPath, 'utf8')) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      if (saved !== undefined) {
        const ports = saved as Partial<DesktopHostListenerPorts> | null
        if (!ports || !Number.isInteger(ports.pairPort) || !Number.isInteger(ports.runPort) ||
            Number(ports.pairPort) < 1 || Number(ports.runPort) < 1 ||
            Number(ports.pairPort) > 65535 || Number(ports.runPort) > 65535 || ports.pairPort === ports.runPort) {
          throw new Error('desktop_listener_settings_invalid')
        }
        await this.#enableDesktop(ports as DesktopHostListenerPorts)
      }
    } catch (error) {
      if (this.#disposed) throw error
      // SSH restore is an independent optional transport. Keep it closed and
      // expose the failure; a port collision must not disable existing phone grants.
      this.#desktopRestoreError = `desktop_listener_restore_failed: ${String(error instanceof Error ? error.message : error).slice(0, 300)}`
    }
    for (const client of this.#clients) {
      if (this.#disposed) throw new Error('remote_host_service_disposed')
      await client.start()
    }
    await this.#startLan()
  }

  // Optional direct route. A failure (port refused, firewall) never affects
  // the relay or existing grants; it is kept for diagnostics only.
  async #startLan(): Promise<void> {
    if (!this.#lanConfig || this.#disposed) return
    const listener = new RemoteLanListener((socket) => this.#host.serve(socket))
    try {
      await listener.listen(this.#lanConfig.port, this.#lanConfig.host)
      if (this.#disposed) { await listener.close(); return }
      this.#lan = listener
      this.#lanError = undefined
      this.#host.setLanAdvertisement(() => this.#lan?.advertisement())
    } catch (error) {
      await listener.close().catch(() => undefined)
      this.#lanError = String(error instanceof Error ? error.message : error).slice(0, 200)
    }
  }

  lanStatus(): { advertisement?: LanAdvertisement; error?: string } {
    const advertisement = this.#lan?.advertisement()
    return { ...(advertisement ? { advertisement } : {}), ...(this.#lanError ? { error: this.#lanError } : {}) }
  }

  async dispose(): Promise<void> {
    this.#disposed = true
    return this.#disposing ??= this.#dispose()
  }

  async #dispose(): Promise<void> {
    this.#host.setLanAdvertisement(() => undefined)
    await this.#lan?.close().catch(() => undefined)
    this.#lan = null
    try { await this.#desktopListeners?.close() } finally {
      this.#desktopListeners = null
      this.#desktopPorts = null
      try { await Promise.all(this.#clients.map(client => client.close())) } finally {
        // Startup/enable callers receive their own failure. Drain them before
        // releasing the authority leases; none may publish a listener afterward.
        await this.#starting?.catch(() => undefined)
        await this.#desktopChanging?.catch(() => undefined)
        try { await this.#host.close() } finally {
          try { await this.#pairing.close() } finally { await this.#binding.close() }
        }
      }
    }
  }
}
