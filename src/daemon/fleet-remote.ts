import type { AuthenticatedRemoteRoute } from '../main/remote/authenticated-remote-route'
import { parseFleetRequest } from '../shared/fleet'
import {
  fleetErrorCode,
  isFleetOpAllowedRemotely,
  type FleetCaller,
  type FleetPortFactory
} from '../shared/fleet-host'

export interface FleetRemoteRouteDeps {
  /** Returns `remote` only for an active network-scope grant; anything else is denied. */
  authorize: (peerCertificateSHA256: string) => 'remote' | undefined
  fleet?: FleetPortFactory
}

function parseEnvelope(value: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined {
  const keys = Object.keys(value)
  if (keys.length !== 2 || !keys.includes('op') || !keys.includes('request')) return undefined
  if (value.op !== 'fleet') return undefined
  const request = value.request
  if (!request || typeof request !== 'object' || Array.isArray(request)) return undefined
  return request as Record<string, unknown>
}

/**
 * Device-facing fleet management route. The caller identity comes only from the verified
 * inner-mTLS certificate fingerprint; the grant scope and op allowlist are re-checked here
 * so a stale or unauthorized peer never reaches the injected port.
 */
export function createFleetRemoteRoute(deps: FleetRemoteRouteDeps): AuthenticatedRemoteRoute {
  return {
    op: 'fleet',
    async handle(peerCertificateSHA256, request) {
      if (deps.authorize(peerCertificateSHA256) !== 'remote') return { error: 'device_not_authorized' }
      const envelope = parseEnvelope(request)
      if (!envelope) return { error: 'invalid_request' }
      let parsed
      try {
        parsed = parseFleetRequest(envelope)
      } catch {
        return { error: 'invalid_request' }
      }
      if (!isFleetOpAllowedRemotely(parsed.op)) return { error: 'fleet_op_not_allowed' }
      const caller: FleetCaller = { surface: 'iphone', scope: 'remote', peer: peerCertificateSHA256 }
      let port
      try {
        port = deps.fleet?.(caller)
      } catch (error) {
        return { error: fleetErrorCode(error) }
      }
      if (!port) return { error: 'fleet_unavailable' }
      try {
        return { fleet: await port.request(parsed) }
      } catch (error) {
        return { error: fleetErrorCode(error) }
      }
    }
  }
}
