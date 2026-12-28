import { connect as tlsConnect, type TLSSocket } from 'node:tls'
import { createFleetRelayLeg } from '../main/remote/fleet-relay'
import { HOST_PROTOCOL_VERSION } from '../main/remote/remote-protocol'
import { FLEET_CAPABILITY, FLEET_INBOUND_OP } from '../main/remote/fleet-inbound-seam'
import {
  FLEET_CONNECT_TIMEOUT_MS, FLEET_MAX_REQUEST_BYTES, FLEET_MAX_RESPONSE_BYTES, parseFleetResponse,
  sanitizeFleetErrorCode, type FleetEndpoint
} from './fleet-transport-protocol'

// Low-level daemon fleet client: one pinned TLS 1.3 mTLS channel per peer over
// either a direct listener (tests/LAN) or the existing Scry byte relay. The
// host certificate chains to the CA pinned from the pairing invitation; the
// client presents the daemon device certificate issued by that host. Requests
// use the existing keepAlive+mux framing so several calls share one channel.

export interface FleetTlsCredentials {
  caPEM: string
  certPEM: string
  keyPEM: string
}

function errorWithCode(code: string): Error {
  const error = new Error(code)
  ;(error as { code?: string }).code = code
  return error
}

function readRelayReady(leg: ReturnType<typeof createFleetRelayLeg>, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      leg.off('connect', onConnect)
      leg.off('error', onError)
      leg.off('close', onClose)
      if (error) reject(error)
      else resolve()
    }
    const onConnect = (): void => finish()
    const onError = (error: Error): void => finish(error)
    const onClose = (): void => finish(errorWithCode('fleet_connect_failed'))
    const timer = setTimeout(() => finish(errorWithCode('fleet_connect_timeout')), timeoutMs)
    timer.unref()
    leg.once('connect', onConnect)
    leg.once('error', onError)
    leg.once('close', onClose)
  })
}

export async function openFleetTls(
  endpoint: FleetEndpoint,
  hostId: string,
  mode: 'run' | 'pair',
  credentials: FleetTlsCredentials,
  timeoutMs = FLEET_CONNECT_TIMEOUT_MS
): Promise<TLSSocket> {
  let relayLeg: ReturnType<typeof createFleetRelayLeg> | undefined
  let socket: TLSSocket | undefined
  try {
    if (endpoint.kind === 'relay') {
      relayLeg = createFleetRelayLeg(endpoint, hostId, mode)
      await readRelayReady(relayLeg, timeoutMs)
      relayLeg.on('error', () => {})
      socket = tlsConnect({
        socket: relayLeg,
        ca: credentials.caPEM,
        cert: credentials.certPEM,
        key: credentials.keyPEM,
        servername: 'scry-host',
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        rejectUnauthorized: true
      })
    } else {
      socket = tlsConnect({
        host: mode === 'pair' ? endpoint.pairHost : endpoint.runHost,
        port: mode === 'pair' ? endpoint.pairPort : endpoint.runPort,
        ca: credentials.caPEM,
        cert: credentials.certPEM,
        key: credentials.keyPEM,
        servername: 'scry-host',
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        rejectUnauthorized: true
      })
    }
    const connecting = socket
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const finish = (error?: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        connecting.off('secureConnect', onSecure)
        connecting.off('error', onError)
        connecting.off('close', onClose)
        if (error) reject(error)
        else resolve()
      }
      const onSecure = (): void => finish()
      const onError = (): void => finish(errorWithCode('fleet_connect_failed'))
      const onClose = (): void => finish(errorWithCode('fleet_connect_failed'))
      const timer = setTimeout(() => finish(errorWithCode('fleet_connect_timeout')), timeoutMs)
      timer.unref()
      connecting.once('secureConnect', onSecure)
      connecting.once('error', onError)
      connecting.once('close', onClose)
    })
    if (connecting.getProtocol() !== 'TLSv1.3' || connecting.isSessionReused()) {
      connecting.destroy()
      throw errorWithCode('fleet_connect_failed')
    }
    // Keep a listener in the gap before the lane attaches its own, so a late
    // socket error is never an unhandled event.
    connecting.on('error', () => {})
    return connecting
  } catch (error) {
    try { socket?.destroy() } catch { /* already closed */ }
    try { relayLeg?.destroy() } catch { /* already closed */ }
    if (error instanceof Error && error.message.startsWith('fleet_')) throw error
    throw errorWithCode('fleet_connect_failed')
  }
}

// One-shot pairing exchange (pair.prove / pair.status). The host serves this
// endpoint with a self-signed client certificate because the device has no
// grant yet; TLS still proves possession and pins the host CA.
export async function fleetPairRequest(
  endpoint: FleetEndpoint,
  hostId: string,
  credentials: FleetTlsCredentials,
  request: unknown,
  timeoutMs = FLEET_CONNECT_TIMEOUT_MS
): Promise<unknown> {
  const payload = JSON.stringify(request)
  if (typeof payload !== 'string' || Buffer.byteLength(payload) > 64 * 1024) throw errorWithCode('fleet_invalid_request')
  const socket = await openFleetTls(endpoint, hostId, 'pair', credentials, timeoutMs)
  try {
    return await new Promise<unknown>((resolve, reject) => {
      let settled = false
      let buffer = Buffer.alloc(0)
      const finish = (error?: Error, value?: unknown): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.off('data', onData)
        socket.off('error', onError)
        socket.off('close', onClose)
        socket.off('end', onEnd)
        if (error) reject(error)
        else resolve(value)
      }
      const onData = (chunk: Buffer): void => {
        if (buffer.length + chunk.length > 256 * 1024) { finish(errorWithCode('fleet_pairing_response_too_large')); socket.destroy(); return }
        buffer = Buffer.concat([buffer, chunk])
        const end = buffer.indexOf(10)
        if (end < 0) return
        try {
          const value: unknown = JSON.parse(buffer.subarray(0, end).toString('utf8'))
          finish(undefined, value)
        } catch { finish(errorWithCode('fleet_pairing_invalid_response')) }
        socket.destroy()
      }
      const onError = (): void => finish(errorWithCode('fleet_pairing_network_failed'))
      const onClose = (): void => finish(errorWithCode('fleet_pairing_network_failed'))
      const onEnd = (): void => finish(errorWithCode('fleet_pairing_network_failed'))
      const timer = setTimeout(() => { finish(errorWithCode('fleet_pairing_timeout')); socket.destroy() }, timeoutMs)
      timer.unref()
      socket.on('data', onData)
      socket.once('error', onError)
      socket.once('close', onClose)
      socket.once('end', onEnd)
      socket.write(`${payload}\n`, (error) => { if (error) { finish(errorWithCode('fleet_pairing_network_failed')); socket.destroy() } })
    })
  } finally {
    socket.destroy()
  }
}

interface PendingReply {
  resolve(value: Record<string, unknown>): void
  reject(error: Error): void
  timer: NodeJS.Timeout
}

export class FleetLane {
  readonly #socket: TLSSocket
  readonly #maxResponseBytes: number
  #closed = false
  #buffer: Buffer = Buffer.alloc(0)
  #nextId = 1
  readonly #pending = new Map<number, PendingReply>()
  readonly #abandoned = new Set<number>()
  #onClose?: (error: Error) => void

  private constructor(socket: TLSSocket, maxResponseBytes: number) {
    this.#socket = socket
    this.#maxResponseBytes = maxResponseBytes
    socket.on('data', (chunk: Buffer) => this.#onData(chunk))
    socket.on('error', () => this.#fail(errorWithCode('fleet_peer_offline')))
    socket.on('close', () => this.#fail(errorWithCode('fleet_peer_offline')))
    socket.on('end', () => this.#fail(errorWithCode('fleet_peer_offline')))
  }

  static async open(input: {
    endpoint: FleetEndpoint
    hostId: string
    credentials: FleetTlsCredentials
    connectTimeoutMs?: number
    maxResponseBytes?: number
  }): Promise<FleetLane> {
    const socket = await openFleetTls(input.endpoint, input.hostId, 'run', input.credentials, input.connectTimeoutMs)
    const lane = new FleetLane(socket, input.maxResponseBytes ?? FLEET_MAX_RESPONSE_BYTES)
    try {
      const reply = await lane.requestRaw('ping', JSON.stringify({ protocol: HOST_PROTOCOL_VERSION }), input.connectTimeoutMs ?? FLEET_CONNECT_TIMEOUT_MS)
      const error = typeof reply.error === 'string' ? reply.error : undefined
      if (error) {
        if (error === 'device_not_authorized') throw errorWithCode('device_not_authorized')
        if (error === 'protocol_mismatch') throw errorWithCode('fleet_protocol_mismatch')
        if (error === 'fleet_unavailable' || error === 'unknown_op') throw errorWithCode('fleet_protocol_unsupported')
        throw errorWithCode(sanitizeFleetErrorCode(error))
      }
      const pong = reply.pong as { capabilities?: unknown } | undefined
      if (!pong || !Array.isArray(pong.capabilities) || !pong.capabilities.includes(FLEET_CAPABILITY)) {
        throw errorWithCode('fleet_protocol_unsupported')
      }
      return lane
    } catch (error) {
      lane.close()
      throw error
    }
  }

  get closed(): boolean { return this.#closed }
  get socketDestroyed(): boolean { return this.#socket.destroyed }

  onClose(listener: (error: Error) => void): void { this.#onClose = listener }

  async ping(timeoutMs: number): Promise<void> {
    const reply = await this.requestRaw('ping', JSON.stringify({ protocol: HOST_PROTOCOL_VERSION }), timeoutMs)
    if (typeof reply.error === 'string') {
      if (reply.error === 'device_not_authorized') throw errorWithCode('device_not_authorized')
      throw errorWithCode(sanitizeFleetErrorCode(reply.error))
    }
    const pong = reply.pong as { capabilities?: unknown } | undefined
    if (!pong || !Array.isArray(pong.capabilities) || !pong.capabilities.includes(FLEET_CAPABILITY)) {
      throw errorWithCode('fleet_protocol_unsupported')
    }
  }

  async call(envelope: string, timeoutMs: number): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> {
    const reply = await this.requestRaw(FLEET_INBOUND_OP, envelope, timeoutMs)
    return parseFleetResponse(reply)
  }

  // `suffix` is a JSON object body without the surrounding braces; keeping it
  // pre-encoded lets a large request avoid a second parse/stringify.
  requestRaw(op: 'ping' | typeof FLEET_INBOUND_OP, suffix: string, timeoutMs: number): Promise<Record<string, unknown>> {
    if (this.#closed || this.#socket.destroyed) return Promise.reject(errorWithCode('fleet_peer_offline'))
    const id = this.#nextId++
    if (this.#nextId > 2_000_000_000) this.#nextId = 1
    const head = op === FLEET_INBOUND_OP
      ? `{"keepAlive":true,"id":${id},"op":${JSON.stringify(FLEET_INBOUND_OP)},"protocol":${HOST_PROTOCOL_VERSION},${JSON.stringify(FLEET_INBOUND_OP)}:${suffix}}`
      : `{"keepAlive":true,"id":${id},"op":"ping",${suffix.slice(1)}`
    const frame = `${head}\n`
    if (Buffer.byteLength(frame) > FLEET_MAX_REQUEST_BYTES + 512) return Promise.reject(errorWithCode('fleet_request_too_large'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.#pending.delete(id)) return
        if (this.#abandoned.size >= 1_024) { this.#fail(errorWithCode('fleet_timeout')); return }
        this.#abandoned.add(id)
        reject(errorWithCode('fleet_timeout'))
      }, timeoutMs)
      timer.unref()
      this.#pending.set(id, { resolve, reject, timer })
      this.#socket.write(frame, (error) => {
        if (!error) return
        const pending = this.#pending.get(id)
        if (!pending) return
        this.#pending.delete(id)
        clearTimeout(pending.timer)
        pending.reject(errorWithCode('fleet_peer_offline'))
        this.#fail(errorWithCode('fleet_peer_offline'))
      })
    })
  }

  #onData(chunk: Buffer): void {
    if (this.#closed) return
    if (this.#buffer.length + chunk.length > this.#maxResponseBytes * 2) {
      this.#fail(errorWithCode('fleet_protocol_error'))
      return
    }
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk])
    for (let end = this.#buffer.indexOf(10); end >= 0; end = this.#buffer.indexOf(10)) {
      if (end > this.#maxResponseBytes) { this.#fail(errorWithCode('fleet_response_too_large')); return }
      const line = this.#buffer.subarray(0, end)
      this.#buffer = end === this.#buffer.length - 1 ? Buffer.alloc(0) : Buffer.from(this.#buffer.subarray(end + 1))
      let parsed: unknown
      try { parsed = JSON.parse(line.toString('utf8')) } catch { this.#fail(errorWithCode('fleet_protocol_error')); return }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { this.#fail(errorWithCode('fleet_protocol_error')); return }
      const reply = parsed as Record<string, unknown>
      if (reply.keepAlive !== true || typeof reply.id !== 'number' || !Number.isSafeInteger(reply.id)) {
        this.#fail(errorWithCode('fleet_protocol_error'))
        return
      }
      const id = reply.id
      if (this.#abandoned.delete(id)) continue
      const pending = this.#pending.get(id)
      if (!pending) { this.#fail(errorWithCode('fleet_protocol_error')); return }
      this.#pending.delete(id)
      clearTimeout(pending.timer)
      pending.resolve(reply)
    }
  }

  #fail(error: Error): void {
    if (this.#closed) return
    this.#closed = true
    this.#buffer = Buffer.alloc(0)
    const pending = [...this.#pending.values()]
    this.#pending.clear()
    for (const entry of pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.#abandoned.clear()
    try { this.#socket.destroy() } catch { /* already closed */ }
    this.#onClose?.(error)
  }

  close(): void {
    this.#fail(errorWithCode('fleet_peer_closed'))
  }
}
