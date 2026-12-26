import type { PairingAuthority } from '../main/remote/pairing'
import {
  FLEET_PROTOCOL_VERSION, parseFleetInboundEnvelope,
  type FleetInboundEnvelope, type FleetInboundHandler, type FleetInboundPeer
} from '../main/remote/fleet-inbound-seam'
import {
  FLEET_DEFAULT_CALL_TIMEOUT_MS, FLEET_MAX_INFLIGHT_INBOUND, FLEET_MAX_INFLIGHT_PER_PEER,
  FLEET_MAX_RESPONSE_BYTES, HASH, sanitizeFleetErrorCode, type StoredFleetHost
} from './fleet-transport-protocol'
import type { FleetHostRegistry } from './fleet-transport-store'
import type { FleetHandler } from './fleet-transport-handler'

export interface FleetInboundOptions {
  localId: string
  authority: PairingAuthority
  registry: FleetHostRegistry
  handler: () => FleetHandler | undefined
  closed: () => boolean
  now?: () => number
  handlerTimeoutMs?: number
  maxResponseBytes?: number
}

function coded(code: string): Error {
  const error = new Error(code)
  ;(error as { code?: string }).code = code
  return error
}

// Host-side authority for one fleet request. The verified TLS peer certificate
// selects the grant, and the grant's identity key must already have an explicit
// local machine association created by operator-approved fleet pairing. Nothing
// in the request selects or creates an association; the claimed machineId must
// match the stored binding. Each call rechecks the active grant, so revocation
// takes effect even when a kept-alive lane remains open.
export class FleetInbound implements FleetInboundHandler {
  readonly #options: FleetInboundOptions
  readonly #now: () => number
  readonly #timeoutMs: number
  readonly #maxResponseBytes: number
  #inflight = 0
  readonly #perPeer = new Map<string, number>()

  constructor(options: FleetInboundOptions) {
    this.#options = options
    this.#now = options.now ?? Date.now
    this.#timeoutMs = options.handlerTimeoutMs ?? FLEET_DEFAULT_CALL_TIMEOUT_MS
    this.#maxResponseBytes = options.maxResponseBytes ?? FLEET_MAX_RESPONSE_BYTES
  }

  hosts(): readonly StoredFleetHost[] {
    return this.#options.registry.list()
  }

  async handle(peer: FleetInboundPeer, raw: FleetInboundEnvelope): Promise<unknown> {
    if (this.#options.closed()) throw coded('fleet_closed')
    const envelope = parseFleetInboundEnvelope(raw)
    if (!envelope || envelope.version !== FLEET_PROTOCOL_VERSION) throw coded('invalid_request')
    if (envelope.machineId === this.#options.localId) throw coded('fleet_machine_mismatch')
    if (!HASH.test(peer.fingerprint)) throw coded('device_not_authorized')
    if (!this.#options.authority.authorizesCertificate(peer.fingerprint, 'network')) {
      throw coded('device_not_authorized')
    }
    const now = this.#now()
    const state = this.#authorityState()
    const grant = state.grants.find((item) =>
      item.certificateSHA256 === peer.fingerprint && item.revokedAt === null && item.expiresAt > now && item.scope === 'remote')
    if (!grant) throw coded('device_not_authorized')
    const binding = this.#options.registry.list().find((host) =>
      host.identityKey === grant.publicKeySHA256 && host.deviceId === grant.deviceId)
    if (!binding) throw coded('fleet_peer_not_bound')
    if (envelope.machineId !== binding.machineId) throw coded('fleet_machine_mismatch')
    const handler = this.#options.handler()
    if (!handler) throw coded('fleet_unavailable')
    const peerCount = this.#perPeer.get(binding.machineId) ?? 0
    if (this.#inflight >= FLEET_MAX_INFLIGHT_INBOUND || peerCount >= FLEET_MAX_INFLIGHT_PER_PEER) {
      throw coded('fleet_busy')
    }
    // A revocation that lands between the grant read above and dispatch must
    // still fail closed before any handler work begins.
    if (!this.#options.authority.authorizesCertificate(peer.fingerprint, 'network')) {
      throw coded('device_not_authorized')
    }
    this.#inflight += 1
    this.#perPeer.set(binding.machineId, peerCount + 1)
    const invocation = Promise.resolve().then(() => handler(binding.machineId, envelope.request))
    // Capacity follows the handler invocation, not the timeout race. An expired
    // reply is sent immediately, but the abandoned handler keeps its slot until
    // it resolves, rejects, or throws so late work cannot bypass the ceilings.
    void invocation.then(
      () => this.#release(binding.machineId),
      () => this.#release(binding.machineId)
    )
    let timer: NodeJS.Timeout | undefined
    try {
      const result = await Promise.race([
        invocation,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(coded('fleet_handler_timeout')), this.#timeoutMs)
          timer.unref()
        })
      ])
      return this.#checkedResult(result)
    } catch (error) {
      throw this.#handlerError(error)
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  #release(machineId: string): void {
    this.#inflight -= 1
    const remaining = (this.#perPeer.get(machineId) ?? 1) - 1
    if (remaining <= 0) this.#perPeer.delete(machineId)
    else this.#perPeer.set(machineId, remaining)
  }

  #authorityState(): ReturnType<PairingAuthority['inspectLocal']> {
    try { return this.#options.authority.inspectLocal() }
    catch { throw coded('fleet_authority_unavailable') }
  }

  #checkedResult(result: unknown): unknown {
    const value = result === undefined ? null : result
    let encoded: string | undefined
    try { encoded = JSON.stringify(value) } catch { throw coded('fleet_invalid_result') }
    if (typeof encoded !== 'string' || Buffer.byteLength(encoded) > this.#maxResponseBytes - 256) {
      throw coded('fleet_response_too_large')
    }
    try { return JSON.parse(encoded) } catch { throw coded('fleet_invalid_result') }
  }

  #handlerError(error: unknown): Error {
    if (error instanceof Error && error.message.startsWith('fleet_')) return error
    return coded(sanitizeFleetErrorCode(error))
  }
}
