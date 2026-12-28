import type { AuthenticatedRemoteRoute } from './authenticated-remote-route'

// Daemon-to-daemon fleet RPC seam over the existing authenticated network
// endpoint. This module owns only the wire envelope, the route adapter, and the
// capability name; peer authorization and explicit machine binding stay with
// the daemon fleet transport.

export const FLEET_INBOUND_OP = 'fleetPeer'
export const FLEET_PROTOCOL_VERSION = 1
// Advertised in `ping.pong.capabilities` only when this host accepts fleet calls.
export const FLEET_CAPABILITY = 'fleetPeer'
export const FLEET_MAX_MACHINE_ID = 128

const MACHINE_ID = /^[^\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]{1,128}$/

export interface FleetInboundEnvelope {
  version: number
  machineId: string
  request: unknown
}

export interface FleetInboundPeer {
  // SHA-256 of the verified peer certificate (the same value PairingAuthority
  // and HostController authorize against).
  fingerprint: string
}

export interface FleetInboundHandler {
  handle(peer: FleetInboundPeer, envelope: FleetInboundEnvelope): Promise<unknown>
}

export function validFleetMachineId(value: unknown): value is string {
  return typeof value === 'string' && MACHINE_ID.test(value) && value.trim() === value
}

export function parseFleetInboundEnvelope(value: unknown): FleetInboundEnvelope | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const input = value as Record<string, unknown>
  if (Object.keys(input).sort().join('\0') !== 'machineId\0request\0version') return undefined
  if (input.version !== FLEET_PROTOCOL_VERSION || !validFleetMachineId(input.machineId)) return undefined
  if (input.request === undefined) return undefined
  return { version: FLEET_PROTOCOL_VERSION, machineId: input.machineId, request: input.request }
}

export function createFleetPeerRoute(handler: FleetInboundHandler): AuthenticatedRemoteRoute {
  return {
    op: FLEET_INBOUND_OP,
    async handle(peerCertificateSHA256, request) {
      if (request.op !== FLEET_INBOUND_OP) return { error: 'invalid_request' }
      if (Object.keys(request).some((key) => key !== 'op' && key !== FLEET_INBOUND_OP)) return { error: 'invalid_request' }
      const envelope = parseFleetInboundEnvelope(request[FLEET_INBOUND_OP])
      if (!envelope) return { error: 'invalid_request' }
      const result = await handler.handle({ fingerprint: peerCertificateSHA256 }, envelope)
      return { [FLEET_INBOUND_OP]: { version: FLEET_PROTOCOL_VERSION, result: result === undefined ? null : result } }
    }
  }
}
