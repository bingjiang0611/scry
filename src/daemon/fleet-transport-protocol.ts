import { createHash, X509Certificate as NodeCertificate } from 'node:crypto'
import { FLEET_PROTOCOL_VERSION, validFleetMachineId } from '../main/remote/fleet-inbound-seam'
import type { FleetRelayEndpoint, FleetRelayTLS } from '../main/remote/fleet-relay'

// Wire and invitation rules for the daemon-to-daemon fleet channel. The channel
// reuses the existing Scry pairing code (`scry1:`) and relay/run transport; it
// introduces no second trust root and no cloud rendezvous of its own.

export { FLEET_PROTOCOL_VERSION, validFleetMachineId }

export const FLEET_MAX_PEERS = 64
export const FLEET_MAX_HOSTS = 64
export const FLEET_MAX_REQUEST_BYTES = 1_048_576
export const FLEET_MAX_RESPONSE_BYTES = 4 * 1024 * 1024
export const FLEET_MAX_INFLIGHT_OUTBOUND = 32
export const FLEET_MAX_INFLIGHT_INBOUND = 32
export const FLEET_MAX_INFLIGHT_PER_PEER = 8
export const FLEET_DEFAULT_CALL_TIMEOUT_MS = 60_000
export const FLEET_MAX_CALL_TIMEOUT_MS = 120_000
export const FLEET_CONNECT_TIMEOUT_MS = 10_000
export const FLEET_DEFAULT_RECONNECT_MIN_MS = 1_000
export const FLEET_DEFAULT_RECONNECT_MAX_MS = 60_000
export const FLEET_DEFAULT_PING_INTERVAL_MS = 20_000

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
export const HASH = /^[0-9a-f]{64}$/
export const SECRET = /^[A-Za-z0-9_-]{43}$/
const B64URL = /^[A-Za-z0-9_-]+$/
const SAFE_CODE = /^[a-z][a-z0-9_.:-]{0,63}$/
const CONTROL = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u

export type FleetDirectEndpoint = {
  kind: 'direct'
  pairHost: string
  pairPort: number
  runHost: string
  runPort: number
}

export type FleetEndpoint = FleetRelayEndpoint | FleetDirectEndpoint

export interface FleetInvitation {
  version: 1
  hostId: string
  anchorPEM: string
  anchorSHA256: string
  pairingId: string
  secret: string
  expiresAt: number
  endpoint: FleetEndpoint
  machineId?: string
}

export interface FleetStoredPeer {
  id: string
  label: string
  hostId: string
  anchorPEM: string
  anchorSHA256: string
  endpoint: FleetEndpoint
  identityPublicKeySHA256: string
  certificatePEM?: string
  certificateExpiresAt?: number
  deviceId?: string
  pending?: { pairingId: string; secret: string; expiresAt: number; publicKeySHA256: string }
  autoConnect: boolean
  pairedAt?: number
}

export interface StoredFleetIdentity {
  version: 1
  machineId: string
  keyPEM: string
  csrPEM: string
  bootstrapCertPEM: string
  publicKeySHA256: string
  createdAt: number
}

export interface StoredFleetHost {
  machineId: string
  label: string
  identityKey: string
  deviceId: string
  boundAt: number
}

export function fleetDigest(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

export function validFleetLabel(value: unknown, max = 200): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= max * 4 &&
    [...value].length <= max && !CONTROL.test(value)
}

export function validFleetHost(value: unknown, max = 253): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max &&
    !CONTROL.test(value) && !/[\s/\\?#'"]/.test(value)
}

export function validPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 65_535
}

export function validateAnchorPEM(value: unknown): { anchorPEM: string; anchorSHA256: string } {
  if (typeof value !== 'string' || Buffer.byteLength(value) > 32_768 ||
      !value.includes('-----BEGIN CERTIFICATE-----') || !value.includes('-----END CERTIFICATE-----')) {
    throw new Error('fleet_invalid_anchor')
  }
  let cert: NodeCertificate
  try { cert = new NodeCertificate(value) } catch { throw new Error('fleet_invalid_anchor') }
  if (!cert.ca || !cert.verify(cert.publicKey)) throw new Error('fleet_invalid_anchor')
  const anchorSHA256 = fleetDigest(cert.raw)
  if (!HASH.test(anchorSHA256)) throw new Error('fleet_invalid_anchor')
  return { anchorPEM: value, anchorSHA256 }
}

export function validateEndpoint(value: unknown): FleetEndpoint {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('fleet_invalid_endpoint')
  const input = value as Record<string, unknown>
  if (input.kind === 'relay') {
    const tls = input.relayTLS === undefined ? 'system' : input.relayTLS
    if (tls !== 'system' && tls !== 'plaintext') throw new Error('fleet_invalid_endpoint')
    if (!validFleetHost(input.relayHost) || !validPort(input.relayPort)) throw new Error('fleet_invalid_endpoint')
    return { kind: 'relay', relayHost: input.relayHost, relayPort: input.relayPort, relayTLS: tls as FleetRelayTLS }
  }
  if (input.kind === 'direct') {
    if (!validFleetHost(input.pairHost) || !validPort(input.pairPort) ||
        !validFleetHost(input.runHost) || !validPort(input.runPort)) throw new Error('fleet_invalid_endpoint')
    return {
      kind: 'direct',
      pairHost: input.pairHost,
      pairPort: input.pairPort,
      runHost: input.runHost,
      runPort: input.runPort
    }
  }
  throw new Error('fleet_invalid_endpoint')
}

function parseScry1Invitation(raw: string, now: number): FleetInvitation {
  const trimmed = raw.trim()
  const encoded = trimmed.slice('scry1:'.length)
  if (!encoded || encoded.length > 65_536 || !B64URL.test(encoded)) throw new Error('fleet_invalid_invitation')
  let value: unknown
  try { value = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) } catch { throw new Error('fleet_invalid_invitation') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('fleet_invalid_invitation')
  const input = value as Record<string, unknown>
  if (typeof input.hostId !== 'string' || !UUID.test(input.hostId) ||
      typeof input.pairingId !== 'string' || !UUID.test(input.pairingId) ||
      typeof input.secret !== 'string' || !SECRET.test(input.secret)) throw new Error('fleet_invalid_invitation')
  const anchor = validateAnchorPEM(input.anchorPEM)
  let endpoint: FleetEndpoint
  let expiresAt = now + 120_000
  if (input.direct !== undefined) {
    const direct = input.direct
    if (!direct || typeof direct !== 'object' || Array.isArray(direct)) throw new Error('fleet_invalid_invitation')
    const directValue = direct as Record<string, unknown>
    endpoint = validateEndpoint({
      kind: 'direct',
      pairHost: directValue.pairHost,
      pairPort: directValue.pairPort,
      runHost: directValue.runHost,
      runPort: directValue.runPort
    })
    if (input.expiresAt !== undefined) {
      if (typeof input.expiresAt !== 'number' || !Number.isSafeInteger(input.expiresAt) ||
          input.expiresAt <= now || input.expiresAt > now + 7 * 86_400_000) throw new Error('fleet_invalid_invitation')
      expiresAt = input.expiresAt
    }
  } else {
    endpoint = validateEndpoint({
      kind: 'relay',
      relayHost: input.relayHost,
      relayPort: input.relayPort,
      relayTLS: input.relayTLS
    })
  }
  let machineId: string | undefined
  if (input.machineId !== undefined) {
    if (!validFleetMachineId(input.machineId)) throw new Error('fleet_invalid_invitation')
    machineId = input.machineId
  }
  return {
    version: 1,
    hostId: input.hostId,
    anchorPEM: anchor.anchorPEM,
    anchorSHA256: anchor.anchorSHA256,
    pairingId: input.pairingId,
    secret: input.secret,
    expiresAt,
    endpoint,
    ...(machineId !== undefined ? { machineId } : {})
  }
}

export function encodeFleetInvitation(invitation: FleetInvitation): string {
  validateAnchorPEM(invitation.anchorPEM)
  validateEndpoint(invitation.endpoint)
  if (invitation.machineId !== undefined && !validFleetMachineId(invitation.machineId)) throw new Error('fleet_invalid_invitation')
  if (!UUID.test(invitation.hostId) || !UUID.test(invitation.pairingId) || !SECRET.test(invitation.secret) ||
      !Number.isSafeInteger(invitation.expiresAt)) throw new Error('fleet_invalid_invitation')
  const base = {
    hostId: invitation.hostId,
    pairingId: invitation.pairingId,
    secret: invitation.secret,
    anchorPEM: invitation.anchorPEM,
    ...(invitation.machineId !== undefined ? { machineId: invitation.machineId } : {})
  }
  const payload = invitation.endpoint.kind === 'relay'
    ? { ...base, relayHost: invitation.endpoint.relayHost, relayPort: invitation.endpoint.relayPort, relayTLS: invitation.endpoint.relayTLS }
    : {
        ...base,
        expiresAt: invitation.expiresAt,
        direct: {
          pairHost: invitation.endpoint.pairHost,
          pairPort: invitation.endpoint.pairPort,
          runHost: invitation.endpoint.runHost,
          runPort: invitation.endpoint.runPort
        }
      }
  return `scry1:${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`
}

export function parseFleetInvitation(input: string | FleetInvitation, now = Date.now()): FleetInvitation {
  if (typeof input === 'string') {
    if (!input.trim().startsWith('scry1:')) throw new Error('fleet_invalid_invitation')
    return parseScry1Invitation(input, now)
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('fleet_invalid_invitation')
  const value = input as unknown as Record<string, unknown>
  if (value.version !== 1 || typeof value.hostId !== 'string' || !UUID.test(value.hostId) ||
      typeof value.pairingId !== 'string' || !UUID.test(value.pairingId) ||
      typeof value.secret !== 'string' || !SECRET.test(value.secret) ||
      typeof value.expiresAt !== 'number' || !Number.isSafeInteger(value.expiresAt) ||
      value.expiresAt <= now || value.expiresAt > now + 7 * 86_400_000) throw new Error('fleet_invalid_invitation')
  const anchor = validateAnchorPEM(value.anchorPEM)
  if (value.anchorSHA256 !== undefined && value.anchorSHA256 !== anchor.anchorSHA256) throw new Error('fleet_invalid_invitation')
  if (value.machineId !== undefined && !validFleetMachineId(value.machineId)) throw new Error('fleet_invalid_invitation')
  return {
    version: 1,
    hostId: value.hostId,
    anchorPEM: anchor.anchorPEM,
    anchorSHA256: anchor.anchorSHA256,
    pairingId: value.pairingId,
    secret: value.secret,
    expiresAt: value.expiresAt,
    endpoint: validateEndpoint(value.endpoint),
    ...(value.machineId !== undefined ? { machineId: value.machineId as string } : {})
  }
}

export function encodeFleetRequest(request: unknown, machineId: string, maxBytes = FLEET_MAX_REQUEST_BYTES): string {
  if (!validFleetMachineId(machineId)) throw new Error('fleet_invalid_machine_id')
  let encoded: string | undefined
  try { encoded = JSON.stringify(request) } catch { throw new Error('fleet_request_not_serializable') }
  if (typeof encoded !== 'string') throw new Error('fleet_request_not_serializable')
  const envelope = `{"version":${FLEET_PROTOCOL_VERSION},"machineId":${JSON.stringify(machineId)},"request":${encoded}}`
  if (Buffer.byteLength(envelope) > maxBytes) throw new Error('fleet_request_too_large')
  return envelope
}

export function sanitizeFleetErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | undefined)?.code
  if (typeof code === 'string' && SAFE_CODE.test(code)) return code
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  if (SAFE_CODE.test(message)) return message
  return 'fleet_error'
}

export function parseFleetResponse(value: unknown): { ok: true; result: unknown } | { ok: false; error: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'fleet_protocol_error' }
  const reply = value as Record<string, unknown>
  if (typeof reply.error === 'string' && reply.error.length > 0 && reply.error.length <= 128) {
    return { ok: false, error: SAFE_CODE.test(reply.error) ? reply.error : 'fleet_error' }
  }
  const fleet = reply.fleetPeer
  if (!fleet || typeof fleet !== 'object' || Array.isArray(fleet)) return { ok: false, error: 'fleet_protocol_error' }
  const body = fleet as Record<string, unknown>
  if (Object.keys(body).sort().join('\0') !== 'result\0version' || body.version !== FLEET_PROTOCOL_VERSION) {
    return { ok: false, error: 'fleet_protocol_error' }
  }
  return { ok: true, result: body.result }
}
