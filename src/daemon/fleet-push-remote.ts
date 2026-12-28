import type { AuthenticatedRemoteRoute } from '../main/remote/authenticated-remote-route'
import { FleetPushError } from './fleet-push-types'

export type FleetPushRemoteTarget = Pick<
  import('./fleet-push').FleetPushService,
  'registrationStatus' | 'register' | 'revoke'
>

const REQUEST_KEYS = ['op', 'method', 'token', 'platform']

// The narrow authenticated route registered by the host. `peer` is the SHA-256
// fingerprint derived from the verified inner-mTLS certificate; the request
// body cannot name or replace the device identity.
export function createFleetPushRemoteRoute(service: FleetPushRemoteTarget): AuthenticatedRemoteRoute {
  return {
    op: 'fleetPush',
    handle(peerCertificateSHA256, request) {
      if (!request || typeof request !== 'object' || Array.isArray(request)) return { error: 'invalid_request' }
      if (Object.keys(request).some((key) => !REQUEST_KEYS.includes(key))) return { error: 'invalid_request' }
      const method = request.method
      try {
        if (method === 'status') {
          if (request.token !== undefined || request.platform !== undefined) return { error: 'invalid_request' }
          return { fleetPush: service.registrationStatus(peerCertificateSHA256) }
        }
        if (method === 'register') {
          if ((request.token !== undefined && typeof request.token !== 'string') ||
              (request.platform !== undefined && request.platform !== 'ios')) return { error: 'invalid_request' }
          return { fleetPush: service.register(peerCertificateSHA256, {
            token: request.token,
            platform: request.platform ?? 'ios'
          }) }
        }
        if (method === 'revoke') {
          if (request.token !== undefined || request.platform !== undefined) return { error: 'invalid_request' }
          return { fleetPush: service.revoke(peerCertificateSHA256) }
        }
        return { error: 'invalid_request' }
      } catch (error) {
        if (error instanceof FleetPushError) return { error: error.code }
        return { error: 'fleet_push_failed' }
      }
    }
  }
}
