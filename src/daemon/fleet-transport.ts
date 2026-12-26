import { randomUUID, X509Certificate as NodeCertificate, createPublicKey } from 'node:crypto'
import type { PairingAuthority } from '../main/remote/pairing'
import { createFleetPeerRoute } from '../main/remote/fleet-inbound-seam'
import type { AuthenticatedRemoteRoute } from '../main/remote/authenticated-remote-route'
import { FleetLane, fleetPairRequest } from './fleet-transport-client'
import { FleetInbound } from './fleet-transport-inbound'
import type { FleetHandler } from './fleet-transport-handler'
import {
  FLEET_CONNECT_TIMEOUT_MS, FLEET_DEFAULT_CALL_TIMEOUT_MS, FLEET_DEFAULT_PING_INTERVAL_MS,
  FLEET_DEFAULT_RECONNECT_MAX_MS, FLEET_DEFAULT_RECONNECT_MIN_MS, FLEET_MAX_CALL_TIMEOUT_MS,
  FLEET_MAX_INFLIGHT_OUTBOUND, FLEET_MAX_INFLIGHT_PER_PEER, FLEET_MAX_PEERS, FLEET_MAX_REQUEST_BYTES,
  FLEET_MAX_RESPONSE_BYTES, HASH, UUID, encodeFleetRequest, fleetDigest, parseFleetInvitation,
  sanitizeFleetErrorCode, validFleetLabel, validFleetMachineId,
  type FleetInvitation, type FleetStoredPeer, type StoredFleetHost
} from './fleet-transport-protocol'
import {
  loadOrCreateFleetIdentity, loadPeers, openHostRegistry, savePeers,
  type FleetHostRegistry, type FleetPairingExpectation
} from './fleet-transport-store'

// Daemon-to-daemon fleet transport. Both sides are background daemons: no
// Electron / DesktopRemoteClient dependency and no copy of the App's encrypted
// connection secrets. Each daemon owns a persistent device keypair and pairs
// as a remote device through the existing Scry host pairing/approval flow; the
// run channel is the existing inner TLS 1.3 mTLS endpoint. The transport owns
// connection lifecycle, capability negotiation, machine binding and revocation
// checks; business handlers are registered separately through `handle`.

export type { FleetInvitation, FleetEndpoint, FleetStoredPeer } from './fleet-transport-protocol'

export interface FleetPeerView {
  readonly id: string
  readonly label: string
  readonly online: boolean
}

export interface FleetPeerStatus extends FleetPeerView {
  readonly state: 'pending' | 'paired' | 'unpaired'
  readonly pairingId?: string
  readonly expiresAt?: number
  readonly deviceId?: string
}

export interface FleetTransportStatus {
  readonly machineId: string
  readonly publicKeySHA256: string
  readonly host: boolean
  readonly hosts: readonly StoredFleetHost[]
  readonly pendingHostPairings: readonly FleetPairingExpectation[]
  readonly peers: readonly FleetPeerStatus[]
}

export interface FleetPairResult {
  readonly state: 'pending' | 'paired'
  readonly publicKeySHA256: string
  readonly deviceId?: string
  readonly expiresAt?: number
}

export interface FleetTransportHost {
  authority: PairingAuthority
  hostId: string
  anchorSHA256: string
}

export interface FleetTransportTimeouts {
  connectMs?: number
  callMs?: number
  reconnectMinMs?: number
  reconnectMaxMs?: number
  pingIntervalMs?: number
  handlerTimeoutMs?: number
  pairingPollMs?: number
}

export interface FleetTransportLimits {
  maxPeers?: number
  maxRequestBytes?: number
  maxResponseBytes?: number
  maxOutbound?: number
}

export interface FleetTransportOptions {
  stateDirectory: string
  // Stable machine id owned by the machine layer. It is persisted together with
  // the daemon's fleet device identity; changing it requires removing fleet state.
  localId: string
  label?: string
  host?: FleetTransportHost
  timeouts?: FleetTransportTimeouts
  limits?: FleetTransportLimits
  now?: () => number
  log?: (line: string) => void
}

type PeerState = 'idle' | 'connecting' | 'connected' | 'unauthorized' | 'unsupported'

interface PeerRuntime {
  state: PeerState
  lane?: FleetLane
  connecting?: Promise<void>
  retryTimer?: NodeJS.Timeout
  pingTimer?: NodeJS.Timeout
  pairingTimer?: NodeJS.Timeout
  pairingPromise?: Promise<FleetPairResult>
  pinging: boolean
  retryDelayMs: number
  inflight: number
}

function coded(code: string): Error {
  const error = new Error(code)
  ;(error as { code?: string }).code = code
  return error
}

function peerCertificateDigest(publicKeyPEM: string): string {
  return fleetDigest(new Uint8Array(createPublicKey(publicKeyPEM).export({ type: 'spki', format: 'der' })))
}

export class FleetTransport {
  readonly localId: string
  readonly #directory: string
  readonly #label: string
  readonly #identity: Awaited<ReturnType<typeof loadOrCreateFleetIdentity>>
  readonly #now: () => number
  readonly #log: (line: string) => void
  readonly #host: FleetTransportHost | undefined
  readonly #inbound: FleetInbound | undefined
  readonly #remoteRoute: AuthenticatedRemoteRoute | undefined
  readonly #registry: FleetHostRegistry
  readonly #peers: Map<string, FleetStoredPeer>
  readonly #runtime = new Map<string, PeerRuntime>()
  readonly #initialConnections = new Set<string>()
  readonly #connectMs: number
  readonly #callMs: number
  readonly #reconnectMinMs: number
  readonly #reconnectMaxMs: number
  readonly #pingIntervalMs: number
  readonly #pairingPollMs: number
  readonly #maxRequestBytes: number
  readonly #maxResponseBytes: number
  readonly #maxOutbound: number
  readonly #maxPeers: number
  #handler: FleetHandler | undefined
  #closed = false
  #outbound = 0

  private constructor(input: {
    directory: string
    localId: string
    label: string
    identity: Awaited<ReturnType<typeof loadOrCreateFleetIdentity>>
    host?: FleetTransportHost
    peers: Map<string, FleetStoredPeer>
    registry: FleetHostRegistry
    now: () => number
    log: (line: string) => void
    options: FleetTransportOptions
  }) {
    this.#directory = input.directory
    this.localId = input.localId
    this.#label = input.label
    this.#identity = input.identity
    this.#now = input.now
    this.#log = input.log
    this.#host = input.host
    this.#registry = input.registry
    this.#peers = input.peers
    const timeouts = input.options.timeouts ?? {}
    const limits = input.options.limits ?? {}
    this.#connectMs = Math.max(100, timeouts.connectMs ?? FLEET_CONNECT_TIMEOUT_MS)
    this.#callMs = Math.min(FLEET_MAX_CALL_TIMEOUT_MS, Math.max(100, timeouts.callMs ?? FLEET_DEFAULT_CALL_TIMEOUT_MS))
    this.#reconnectMinMs = Math.max(10, timeouts.reconnectMinMs ?? FLEET_DEFAULT_RECONNECT_MIN_MS)
    this.#reconnectMaxMs = Math.max(this.#reconnectMinMs, timeouts.reconnectMaxMs ?? FLEET_DEFAULT_RECONNECT_MAX_MS)
    this.#pingIntervalMs = Math.max(50, timeouts.pingIntervalMs ?? FLEET_DEFAULT_PING_INTERVAL_MS)
    this.#pairingPollMs = Math.max(50, timeouts.pairingPollMs ?? 1_000)
    this.#maxRequestBytes = Math.min(FLEET_MAX_REQUEST_BYTES, Math.max(1_024, limits.maxRequestBytes ?? FLEET_MAX_REQUEST_BYTES))
    this.#maxResponseBytes = Math.min(FLEET_MAX_RESPONSE_BYTES, Math.max(1_024, limits.maxResponseBytes ?? FLEET_MAX_RESPONSE_BYTES))
    this.#maxOutbound = Math.max(1, limits.maxOutbound ?? FLEET_MAX_INFLIGHT_OUTBOUND)
    this.#maxPeers = Math.min(FLEET_MAX_PEERS, Math.max(1, limits.maxPeers ?? FLEET_MAX_PEERS))
    this.#inbound = input.host
      ? new FleetInbound({
          localId: input.localId,
          authority: input.host.authority,
          registry: input.registry,
          handler: () => this.#handler,
          closed: () => this.#closed,
          now: input.now,
          handlerTimeoutMs: Math.min(FLEET_MAX_CALL_TIMEOUT_MS, Math.max(100, timeouts.handlerTimeoutMs ?? FLEET_DEFAULT_CALL_TIMEOUT_MS)),
          maxResponseBytes: this.#maxResponseBytes
        })
      : undefined
    this.#remoteRoute = this.#inbound ? createFleetPeerRoute(this.#inbound) : undefined
  }

  static async open(options: FleetTransportOptions): Promise<FleetTransport> {
    if (!options || typeof options.stateDirectory !== 'string' || options.stateDirectory.length === 0 || options.stateDirectory.includes('\0')) {
      throw coded('fleet_invalid_state_directory')
    }
    if (!validFleetMachineId(options.localId)) throw coded('fleet_invalid_machine_id')
    const label = options.label === undefined ? 'Scry daemon' : options.label
    if (!validFleetLabel(label)) throw coded('fleet_invalid_label')
    if (options.host) {
      const host = options.host
      if (!host.authority || typeof host.authority.authorizesCertificate !== 'function' || typeof host.authority.inspectLocal !== 'function' ||
          !UUID.test(host.hostId) || !HASH.test(host.anchorSHA256)) throw coded('fleet_invalid_host')
    }
    const now = options.now ?? Date.now
    const log = options.log ?? (() => {})
    const directory = options.stateDirectory
    const identity = await loadOrCreateFleetIdentity(directory, options.localId, now())
    const peers = loadPeers(directory, identity.publicKeySHA256)
    const registry = openHostRegistry(directory)
    return new FleetTransport({
      directory,
      localId: options.localId,
      label,
      identity,
      ...(options.host ? { host: options.host } : {}),
      peers,
      registry,
      now,
      log,
      options
    })
  }

  get remoteRoute(): AuthenticatedRemoteRoute | undefined { return this.#remoteRoute }
  get publicKeySHA256(): string { return this.#identity.publicKeySHA256 }

  peers(): readonly FleetPeerView[] {
    const now = this.#now()
    return [...this.#peers.values()].map((peer) => {
      const runtime = this.#runtime.get(peer.id)
      const online = !this.#closed && runtime?.state === 'connected' && runtime.lane !== undefined &&
        !runtime.lane.closed && !runtime.lane.socketDestroyed &&
        peer.certificatePEM !== undefined && peer.certificateExpiresAt !== undefined && peer.certificateExpiresAt > now
      return { id: peer.id, label: peer.label, online }
    })
  }

  hosts(): readonly StoredFleetHost[] {
    return this.#inbound?.hosts() ?? []
  }

  status(): FleetTransportStatus {
    const now = this.#now()
    const peers: FleetPeerStatus[] = [...this.#peers.values()].map((peer) => {
      const runtime = this.#runtime.get(peer.id)
      const online = !this.#closed && runtime?.state === 'connected' && runtime.lane !== undefined &&
        !runtime.lane.closed && !runtime.lane.socketDestroyed &&
        peer.certificatePEM !== undefined && peer.certificateExpiresAt !== undefined && peer.certificateExpiresAt > now
      const pending = peer.pending && peer.pending.expiresAt > now ? peer.pending : undefined
      return {
        id: peer.id,
        label: peer.label,
        online,
        state: pending ? 'pending' : peer.certificatePEM && peer.certificateExpiresAt !== undefined && peer.certificateExpiresAt > now ? 'paired' : 'unpaired',
        ...(pending ? { pairingId: pending.pairingId, expiresAt: pending.expiresAt } : {}),
        ...(peer.deviceId ? { deviceId: peer.deviceId } : {})
      }
    })
    return {
      machineId: this.localId,
      publicKeySHA256: this.#identity.publicKeySHA256,
      host: this.#host !== undefined,
      hosts: this.#registry.list(),
      pendingHostPairings: this.#host ? this.#registry.pendingPairings(now) : [],
      peers
    }
  }

  // Local operator APIs for the host side of fleet pairing. An incoming device
  // is not fleet-authorized until the operator starts a pair with an explicit
  // remote machine id and later approves that exact pairing.
  expectPeerPairing(pairingId: string, machineId: string, label?: string, expiresAt?: number): FleetPairingExpectation {
    if (!this.#host) throw coded('fleet_not_host')
    const now = this.#now()
    const expiry = expiresAt ?? now + 120_000
    this.#registry.expectPairing({
      pairingId,
      machineId,
      ...(label !== undefined ? { label } : {}),
      expiresAt: expiry
    }, now)
    return {
      pairingId,
      machineId,
      ...(label !== undefined ? { label } : {}),
      expiresAt: expiry
    }
  }

  pendingPeerPairing(pairingId: string): FleetPairingExpectation | undefined {
    if (!this.#host) throw coded('fleet_not_host')
    return this.#registry.pendingPairing(pairingId, this.#now())
  }

  approvePeerPairing(input: {
    pairingId: string
    identityKey: string
    deviceId: string
    label: string
    boundAt?: number
  }): StoredFleetHost {
    if (!this.#host) throw coded('fleet_not_host')
    const now = this.#now()
    let state: ReturnType<PairingAuthority['inspectLocal']>
    try { state = this.#host.authority.inspectLocal() }
    catch { throw coded('fleet_authority_unavailable') }
    const activeIdentities = new Set(state.grants
      .filter((grant) => grant.scope === 'remote' && grant.revokedAt === null && grant.expiresAt > now)
      .map((grant) => grant.publicKeySHA256))
    return this.#registry.approvePairing({
      pairingId: input.pairingId,
      identityKey: input.identityKey,
      deviceId: input.deviceId,
      label: input.label,
      boundAt: input.boundAt ?? now
    }, (key) => activeIdentities.has(key), now)
  }

  cancelPeerPairing(pairingId: string): void {
    if (!this.#host) throw coded('fleet_not_host')
    this.#registry.cancelPairing(pairingId)
  }

  revokeHostBinding(deviceId: string): number {
    if (!this.#host) throw coded('fleet_not_host')
    return this.#registry.removeByDevice(deviceId)
  }

  handle(handler: FleetHandler): void {
    if (typeof handler !== 'function') throw coded('fleet_invalid_handler')
    if (this.#closed) throw coded('fleet_closed')
    this.#handler = handler
  }

  initialConnectionPending(peerId: string): boolean {
    return !this.#closed && this.#initialConnections.has(peerId)
  }

  async start(): Promise<void> {
    if (this.#closed) throw coded('fleet_closed')
    const now = this.#now()
    for (const peer of this.#peers.values()) {
      if (peer.pending && peer.pending.expiresAt > now) this.#schedulePairingPoll(peer.id)
      else if (peer.certificatePEM && peer.certificateExpiresAt !== undefined && peer.certificateExpiresAt > now &&
               peer.autoConnect && peer.identityPublicKeySHA256 === this.#identity.publicKeySHA256) {
        this.#initialConnections.add(peer.id)
        void this.#ensureConnected(peer.id).catch(() => {}).finally(() => this.#initialConnections.delete(peer.id))
      }
    }
  }

  async call(peerId: string, request: unknown): Promise<unknown> {
    if (this.#closed) throw coded('fleet_closed')
    if (!validFleetMachineId(peerId)) throw coded('fleet_invalid_machine_id')
    const peer = this.#peers.get(peerId)
    if (!peer) throw coded('fleet_unknown_peer')
    const envelope = encodeFleetRequest(request, this.localId, this.#maxRequestBytes)
    const runtime = this.#runtimeFor(peerId)
    if (this.#outbound >= this.#maxOutbound || runtime.inflight >= FLEET_MAX_INFLIGHT_PER_PEER) throw coded('fleet_busy')
    this.#outbound += 1
    runtime.inflight += 1
    try {
      await this.#ensureConnected(peerId)
      const lane = runtime.lane
      if (!lane || lane.closed || lane.socketDestroyed) throw coded('fleet_peer_offline')
      let response: { ok: true; result: unknown } | { ok: false; error: string }
      try {
        response = await lane.call(envelope, this.#callMs)
      } catch (error) {
        const code = sanitizeFleetErrorCode(error)
        if (code === 'device_not_authorized') this.#markUnauthorized(peerId)
        throw coded(code === 'fleet_peer_closed' ? 'fleet_peer_offline' : code)
      }
      if (response.ok) return response.result
      if (response.error === 'device_not_authorized') {
        this.#markUnauthorized(peerId)
        throw coded('device_not_authorized')
      }
      if (response.error === 'protocol_mismatch') {
        this.#markUnsupported(peerId)
        throw coded('fleet_protocol_mismatch')
      }
      throw coded(response.error)
    } finally {
      this.#outbound -= 1
      runtime.inflight -= 1
    }
  }

  async pairPeer(target: { id: string; label: string }, invitation: string | FleetInvitation): Promise<FleetPairResult> {
    if (this.#closed) throw coded('fleet_closed')
    if (!target || typeof target.id !== 'string' || !validFleetMachineId(target.id) || target.id === this.localId) {
      throw coded('fleet_invalid_machine_id')
    }
    if (!validFleetLabel(target.label)) throw coded('fleet_invalid_label')
    const now = this.#now()
    const parsed = parseFleetInvitation(invitation, now)
    if (parsed.expiresAt <= now) throw coded('fleet_invitation_expired')
    if (parsed.machineId !== undefined && parsed.machineId !== target.id) throw coded('fleet_machine_mismatch')
    const existing = this.#peers.get(target.id)
    if (existing && (existing.hostId !== parsed.hostId || existing.anchorSHA256 !== parsed.anchorSHA256)) {
      throw coded('fleet_peer_identity_changed')
    }
    if (!existing && this.#peers.size >= this.#maxPeers) throw coded('fleet_peer_capacity_exceeded')
    if (existing && existing.certificatePEM && existing.certificateExpiresAt !== undefined &&
        existing.certificateExpiresAt > now && this.#runtime.get(target.id)?.state !== 'unauthorized') {
      throw coded('fleet_peer_already_paired')
    }
    const pairing = { pairingId: parsed.pairingId, secret: parsed.secret, expiresAt: parsed.expiresAt, publicKeySHA256: this.#identity.publicKeySHA256 }
    const requestId = randomUUID()
    const reply = await this.#pairingRequest(parsed, {
      protocolMajor: 1,
      requestId,
      operation: 'pair.prove',
      pairingId: pairing.pairingId,
      secret: pairing.secret,
      csrPEM: this.#identity.csrPEM,
      deviceLabel: this.#pairingDeviceLabel()
    })
    return await this.#handlePairingReply(target, parsed, requestId, reply, {
      pending: pairing,
      previous: existing
    })
  }

  async finishPairing(peerId: string): Promise<FleetPairResult> {
    if (this.#closed) throw coded('fleet_closed')
    if (!validFleetMachineId(peerId)) throw coded('fleet_invalid_machine_id')
    const peer = this.#peers.get(peerId)
    if (!peer) throw coded('fleet_unknown_peer')
    const runtime = this.#runtime.get(peerId)
    if (runtime?.pairingPromise) {
      try {
        const result = await runtime.pairingPromise
        if (result.state === 'paired') return result
      } catch (error) {
        // The background poll may have already consumed a terminal denial; keep
        // that truthful code instead of turning it into "not pending".
        if (!this.#peers.get(peerId)?.pending) throw error
      }
    }
    return await this.#startPairingPoll(peerId)
  }

  async removePeer(peerId: string): Promise<void> {
    if (!validFleetMachineId(peerId)) throw coded('fleet_invalid_machine_id')
    const peer = this.#peers.get(peerId)
    if (!peer) throw coded('fleet_unknown_peer')
    this.#dropRuntime(peerId)
    this.#peers.delete(peerId)
    savePeers(this.#directory, this.#peers.values())
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    for (const runtime of this.#runtime.values()) {
      this.#clearRuntimeTimers(runtime)
      const lane = runtime.lane
      runtime.lane = undefined
      runtime.state = 'idle'
      try { lane?.close() } catch { /* already closed */ }
    }
    this.#runtime.clear()
    this.#handler = undefined
  }

  #pairingDeviceLabel(): string {
    return [...this.#label].slice(0, 80).join('')
  }

  #runtimeFor(peerId: string): PeerRuntime {
    let runtime = this.#runtime.get(peerId)
    if (!runtime) {
      runtime = {
        state: 'idle',
        pinging: false,
        retryDelayMs: this.#reconnectMinMs,
        inflight: 0
      }
      this.#runtime.set(peerId, runtime)
    }
    return runtime
  }

  #clearRuntimeTimers(runtime: PeerRuntime): void {
    if (runtime.retryTimer) { clearTimeout(runtime.retryTimer); runtime.retryTimer = undefined }
    if (runtime.pingTimer) { clearInterval(runtime.pingTimer); runtime.pingTimer = undefined }
    if (runtime.pairingTimer) { clearTimeout(runtime.pairingTimer); runtime.pairingTimer = undefined }
  }

  #dropRuntime(peerId: string): void {
    const runtime = this.#runtime.get(peerId)
    if (!runtime) return
    this.#clearRuntimeTimers(runtime)
    const lane = runtime.lane
    runtime.lane = undefined
    runtime.state = 'idle'
    try { lane?.close() } catch { /* already closed */ }
    this.#runtime.delete(peerId)
  }

  #markUnauthorized(peerId: string): void {
    const runtime = this.#runtime.get(peerId)
    if (!runtime) return
    this.#clearRuntimeTimers(runtime)
    const lane = runtime.lane
    runtime.lane = undefined
    runtime.state = 'unauthorized'
    try { lane?.close() } catch { /* already closed */ }
    this.#log(`fleet.unauthorized peer=${peerId}`)
  }

  #markUnsupported(peerId: string): void {
    const runtime = this.#runtime.get(peerId)
    if (!runtime) return
    this.#clearRuntimeTimers(runtime)
    const lane = runtime.lane
    runtime.lane = undefined
    runtime.state = 'unsupported'
    try { lane?.close() } catch { /* already closed */ }
    this.#log(`fleet.unsupported peer=${peerId}`)
  }

  #scheduleReconnect(peerId: string, runtime: PeerRuntime): void {
    if (this.#closed || runtime.retryTimer || runtime.state === 'unauthorized' || runtime.state === 'unsupported') return
    const peer = this.#peers.get(peerId)
    if (!peer || !peer.autoConnect || !peer.certificatePEM || peer.certificateExpiresAt === undefined ||
        peer.certificateExpiresAt <= this.#now() || peer.identityPublicKeySHA256 !== this.#identity.publicKeySHA256) return
    const delay = Math.min(this.#reconnectMaxMs, runtime.retryDelayMs)
    runtime.retryDelayMs = Math.min(this.#reconnectMaxMs, Math.max(this.#reconnectMinMs, delay * 2))
    const timer = setTimeout(() => {
      if (runtime.retryTimer === timer) runtime.retryTimer = undefined
      if (this.#closed) return
      void this.#ensureConnected(peerId).catch(() => {})
    }, delay)
    timer.unref()
    runtime.retryTimer = timer
  }

  async #ensureConnected(peerId: string): Promise<void> {
    if (this.#closed) throw coded('fleet_closed')
    const peer = this.#peers.get(peerId)
    if (!peer) throw coded('fleet_unknown_peer')
    if (peer.identityPublicKeySHA256 !== this.#identity.publicKeySHA256) throw coded('fleet_peer_identity_changed')
    if (!peer.certificatePEM || !peer.deviceId || peer.certificateExpiresAt === undefined) {
      throw coded(peer.pending ? 'fleet_pairing_pending' : 'fleet_peer_not_paired')
    }
    if (peer.certificateExpiresAt <= this.#now()) throw coded('fleet_certificate_expired')
    const runtime = this.#runtimeFor(peerId)
    if (runtime.state === 'connected' && runtime.lane && !runtime.lane.closed && !runtime.lane.socketDestroyed) return
    if (runtime.state === 'unauthorized') throw coded('device_not_authorized')
    if (runtime.state === 'unsupported') throw coded('fleet_protocol_unsupported')
    if (runtime.connecting) return await runtime.connecting
    if (runtime.retryTimer) { clearTimeout(runtime.retryTimer); runtime.retryTimer = undefined }
    runtime.state = 'connecting'
    const attempt = (async () => {
      try {
        const lane = await FleetLane.open({
          endpoint: peer.endpoint,
          hostId: peer.hostId,
          credentials: { caPEM: peer.anchorPEM, certPEM: peer.certificatePEM!, keyPEM: this.#identity.keyPEM },
          connectTimeoutMs: this.#connectMs,
          maxResponseBytes: this.#maxResponseBytes
        })
        if (this.#closed || this.#peers.get(peerId) !== peer) {
          lane.close()
          throw coded(this.#closed ? 'fleet_closed' : 'fleet_peer_offline')
        }
        runtime.lane = lane
        runtime.state = 'connected'
        runtime.retryDelayMs = this.#reconnectMinMs
        lane.onClose((error) => this.#onLaneClose(peerId, runtime, lane, error))
        this.#startPing(peerId, runtime, lane)
        this.#log(`fleet.connected peer=${peerId}`)
      } catch (error) {
        if (this.#closed) throw coded('fleet_closed')
        const code = sanitizeFleetErrorCode(error)
        if (code === 'device_not_authorized') {
          runtime.state = 'unauthorized'
          this.#log(`fleet.unauthorized peer=${peerId}`)
          throw coded('device_not_authorized')
        }
        if (code === 'fleet_protocol_unsupported' || code === 'fleet_protocol_mismatch') {
          runtime.state = 'unsupported'
          this.#log(`fleet.unsupported peer=${peerId} code=${code}`)
          throw coded(code)
        }
        runtime.state = 'idle'
        this.#scheduleReconnect(peerId, runtime)
        throw coded(code === 'fleet_connect_timeout' ? 'fleet_peer_offline' : code)
      }
    })()
    runtime.connecting = attempt
    try { await attempt } finally {
      if (runtime.connecting === attempt) runtime.connecting = undefined
    }
  }

  #onLaneClose(peerId: string, runtime: PeerRuntime, lane: FleetLane, error: Error): void {
    if (runtime.lane !== lane) return
    runtime.lane = undefined
    if (runtime.pingTimer) { clearInterval(runtime.pingTimer); runtime.pingTimer = undefined }
    if (runtime.state === 'connected') runtime.state = 'idle'
    this.#log(`fleet.disconnected peer=${peerId} reason=${sanitizeFleetErrorCode(error)}`)
    this.#scheduleReconnect(peerId, runtime)
  }

  #startPing(peerId: string, runtime: PeerRuntime, lane: FleetLane): void {
    if (runtime.pingTimer) clearInterval(runtime.pingTimer)
    const timer = setInterval(() => {
      if (this.#closed || runtime.lane !== lane || lane.closed || runtime.pinging) return
      runtime.pinging = true
      void lane.ping(Math.min(15_000, this.#callMs)).then(
        () => { runtime.pinging = false },
        (error: unknown) => {
          runtime.pinging = false
          if (this.#closed || runtime.lane !== lane) return
          const code = sanitizeFleetErrorCode(error)
          if (code === 'device_not_authorized') { this.#markUnauthorized(peerId); return }
          if (code === 'fleet_protocol_unsupported' || code === 'fleet_protocol_mismatch') { this.#markUnsupported(peerId); return }
          runtime.lane = undefined
          if (runtime.pingTimer) { clearInterval(runtime.pingTimer); runtime.pingTimer = undefined }
          runtime.state = 'idle'
          try { lane.close() } catch { /* already closed */ }
          this.#log(`fleet.disconnected peer=${peerId} reason=${code}`)
          this.#scheduleReconnect(peerId, runtime)
        }
      )
    }, this.#pingIntervalMs)
    timer.unref()
    runtime.pingTimer = timer
  }

  async #pairingRequest(invitation: FleetInvitation, request: unknown): Promise<Record<string, unknown>> {
    const raw = await fleetPairRequest(
      invitation.endpoint,
      invitation.hostId,
      { caPEM: invitation.anchorPEM, certPEM: this.#identity.bootstrapCertPEM, keyPEM: this.#identity.keyPEM },
      request,
      this.#connectMs
    )
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw coded('fleet_pairing_invalid_response')
    return raw as Record<string, unknown>
  }

  #validatePairReply(reply: Record<string, unknown>, invitation: { pairingId: string }, requestId: string): void {
    if (reply.protocolMajor !== 1 || reply.requestId !== requestId) throw coded('fleet_pairing_invalid_response')
    if (reply.kind === 'pair.pending' || reply.kind === 'pair.granted' || reply.kind === 'pair.revoked') {
      if (reply.pairingId !== invitation.pairingId) throw coded('fleet_pairing_invalid_response')
    }
  }

  async #handlePairingReply(
    target: { id: string; label: string },
    invitation: FleetInvitation,
    requestId: string,
    reply: Record<string, unknown>,
    context: { pending: FleetStoredPeer['pending']; previous?: FleetStoredPeer }
  ): Promise<FleetPairResult> {
    if (this.#closed) throw coded('fleet_closed')
    this.#validatePairReply(reply, invitation, requestId)
    if (reply.kind === 'pair.pending') {
      if (reply.publicKeySHA256 !== this.#identity.publicKeySHA256) throw coded('fleet_pairing_key_mismatch')
      const existing = context.previous
      const previousBinding = existing && existing.certificatePEM !== undefined && existing.certificateExpiresAt !== undefined
        ? { certificatePEM: existing.certificatePEM, certificateExpiresAt: existing.certificateExpiresAt, deviceId: existing.deviceId, pairedAt: existing.pairedAt }
        : undefined
      const peer: FleetStoredPeer = {
        id: target.id,
        label: target.label,
        hostId: invitation.hostId,
        anchorPEM: invitation.anchorPEM,
        anchorSHA256: invitation.anchorSHA256,
        endpoint: invitation.endpoint,
        identityPublicKeySHA256: this.#identity.publicKeySHA256,
        autoConnect: existing?.autoConnect ?? true,
        // Keep an existing certificate record until the new grant is approved so a
        // denied, cancelled or expired pairing keeps the previous record intact.
        ...(previousBinding
          ? {
              certificatePEM: previousBinding.certificatePEM,
              certificateExpiresAt: previousBinding.certificateExpiresAt,
              ...(previousBinding.deviceId !== undefined ? { deviceId: previousBinding.deviceId } : {}),
              ...(previousBinding.pairedAt !== undefined ? { pairedAt: previousBinding.pairedAt } : {})
            }
          : {}),
        ...(context.pending ? { pending: context.pending } : {})
      }
      this.#storePeer(peer)
      this.#replaceRuntimePeer(peer.id)
      this.#schedulePairingPoll(peer.id)
      return { state: 'pending', publicKeySHA256: reply.publicKeySHA256 as string }
    }
    if (reply.kind === 'pair.granted') {
      const grant = this.#validateGrant(reply, invitation)
      const existing = context.previous
      const peer: FleetStoredPeer = {
        id: target.id,
        label: target.label,
        hostId: invitation.hostId,
        anchorPEM: invitation.anchorPEM,
        anchorSHA256: invitation.anchorSHA256,
        endpoint: invitation.endpoint,
        identityPublicKeySHA256: this.#identity.publicKeySHA256,
        certificatePEM: grant.certificatePEM,
        certificateExpiresAt: grant.expiresAt,
        deviceId: grant.deviceId,
        autoConnect: existing?.autoConnect ?? true,
        pairedAt: this.#now()
      }
      this.#storePeer(peer)
      this.#replaceRuntimePeer(peer.id)
      void this.#ensureConnected(peer.id).catch(() => {})
      return { state: 'paired', publicKeySHA256: this.#identity.publicKeySHA256, deviceId: grant.deviceId, expiresAt: grant.expiresAt }
    }
    const code = typeof reply.code === 'string' && reply.code.length <= 64 ? sanitizeFleetErrorCode(reply.code) : 'pairing_denied'
    if (context.previous) {
      const previous = context.previous
      const pending = previous.pending
      if (pending) {
        const next = { ...previous }
        delete next.pending
        this.#storePeer(next)
      }
      void pending
    }
    if (reply.kind === 'pair.revoked') throw coded('device_revoked')
    throw coded(code)
  }

  #validateGrant(reply: Record<string, unknown>, invitation: FleetInvitation): { certificatePEM: string; expiresAt: number; deviceId: string } {
    const now = this.#now()
    if (typeof reply.deviceId !== 'string' || !UUID.test(reply.deviceId) ||
        typeof reply.certificatePEM !== 'string' || Buffer.byteLength(reply.certificatePEM) > 32_768 ||
        typeof reply.certificateSHA256 !== 'string' || !/^[0-9a-f]{64}$/.test(reply.certificateSHA256) ||
        typeof reply.expiresAt !== 'number' || !Number.isSafeInteger(reply.expiresAt) || reply.expiresAt <= now ||
        reply.scope !== 'g0_echo_only') throw coded('fleet_invalid_device_grant')
    let cert: NodeCertificate
    try { cert = new NodeCertificate(reply.certificatePEM) } catch { throw coded('fleet_invalid_device_grant') }
    const anchor = new NodeCertificate(invitation.anchorPEM)
    if (cert.ca || !cert.checkIssued(anchor) || !cert.verify(anchor.publicKey) ||
        fleetDigest(cert.raw) !== reply.certificateSHA256 || Date.parse(cert.validTo) !== reply.expiresAt ||
        Date.parse(cert.validFrom) > now + 60_000 ||
        peerCertificateDigest(reply.certificatePEM) !== this.#identity.publicKeySHA256) throw coded('fleet_invalid_device_grant')
    return { certificatePEM: reply.certificatePEM, expiresAt: reply.expiresAt, deviceId: reply.deviceId }
  }

  #storePeer(peer: FleetStoredPeer): void {
    const next = new Map(this.#peers)
    next.set(peer.id, peer)
    if (next.size > this.#maxPeers) throw coded('fleet_peer_capacity_exceeded')
    savePeers(this.#directory, next.values())
    this.#peers.clear()
    for (const [id, value] of next) this.#peers.set(id, value)
  }

  #replaceRuntimePeer(peerId: string): void {
    this.#dropRuntime(peerId)
  }

  #schedulePairingPoll(peerId: string): void {
    if (this.#closed) return
    const peer = this.#peers.get(peerId)
    if (!peer?.pending) return
    const runtime = this.#runtimeFor(peerId)
    if (runtime.pairingTimer) return
    const timer = setTimeout(() => {
      if (runtime.pairingTimer === timer) runtime.pairingTimer = undefined
      if (this.#closed) return
      const current = this.#peers.get(peerId)
      if (!current?.pending) return
      const pending = current.pending
      void this.#startPairingPoll(peerId).then(
        (result) => {
          if (result.state === 'pending') {
            const still = this.#peers.get(peerId)
            if (still?.pending === pending) {
              if (this.#now() >= pending.expiresAt + 5_000) {
                const next = { ...still }
                delete next.pending
                try { this.#storePeer(next) } catch { /* ignore polling expiry save errors */ }
              } else this.#schedulePairingPoll(peerId)
            }
          }
        },
        (error: unknown) => {
          const code = sanitizeFleetErrorCode(error)
          const still = this.#peers.get(peerId)
          if (still?.pending !== pending) return
          if (code === 'pairing_expired' || code === 'pairing_not_active' || code === 'pairing_cancelled' || code === 'pairing_rejected') {
            const next = { ...still }
            delete next.pending
            try { this.#storePeer(next) } catch { /* ignore */ }
          } else if (code !== 'fleet_pairing_superseded') this.#schedulePairingPoll(peerId)
        }
      )
    }, this.#pairingPollMs)
    timer.unref()
    runtime.pairingTimer = timer
  }

  #startPairingPoll(peerId: string): Promise<FleetPairResult> {
    const runtime = this.#runtimeFor(peerId)
    if (runtime.pairingPromise) return runtime.pairingPromise
    const promise = this.#pollPairingOnce(peerId).finally(() => {
      if (runtime.pairingPromise === promise) runtime.pairingPromise = undefined
    })
    runtime.pairingPromise = promise
    return promise
  }

  async #pollPairingOnce(peerId: string): Promise<FleetPairResult> {
    if (this.#closed) throw coded('fleet_closed')
    const peer = this.#peers.get(peerId)
    if (!peer) throw coded('fleet_unknown_peer')
    const pending = peer.pending
    if (!pending) throw coded('fleet_pairing_not_pending')
    const invitation: FleetInvitation = {
      version: 1,
      hostId: peer.hostId,
      anchorPEM: peer.anchorPEM,
      anchorSHA256: peer.anchorSHA256,
      pairingId: pending.pairingId,
      secret: pending.secret,
      expiresAt: pending.expiresAt,
      endpoint: peer.endpoint
    }
    const requestId = randomUUID()
    const reply = await this.#pairingRequest(invitation, {
      protocolMajor: 1,
      requestId,
      operation: 'pair.status',
      pairingId: pending.pairingId,
      secret: pending.secret
    })
    if (this.#closed) throw coded('fleet_closed')
    if (this.#peers.get(peerId)?.pending !== pending) throw coded('fleet_pairing_superseded')
    return await this.#handlePairingReply({ id: peer.id, label: peer.label }, invitation, requestId, reply, {
      pending,
      previous: peer
    })
  }
}
