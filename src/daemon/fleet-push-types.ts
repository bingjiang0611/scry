export type FleetPushEnvironment = 'production' | 'sandbox'
export type FleetPushKind = 'attention' | 'run_completed' | 'run_failed'
export type FleetPushDisabledReason =
  | 'not_configured'
  | 'invalid_config'
  | 'identity_unavailable'
  | 'keychain_unavailable'

export interface FleetPushStatus {
  enabled: boolean
  reason?: FleetPushDisabledReason
}

export interface FleetPushRegistration {
  enabled: boolean
  registered: boolean
  reason?: FleetPushDisabledReason
}

export interface FleetPushNotifyOptions {
  /** Aborted when the caller (background queue timeout or shutdown) stops waiting. */
  signal?: AbortSignal
  /** Absolute wall-clock deadline in milliseconds; no send starts after it. */
  deadlineAt?: number
}

// APNs HTTP 200 is an acceptance by APNs, never proof of arrival on the device.
export type FleetPushNotifyStatus = 'accepted' | 'partial' | 'failed' | 'no_devices' | 'disabled'

export interface FleetPushNotifyResult {
  status: FleetPushNotifyStatus
  accepted: number
  failed: number
  rejected: number
  skipped: number
  reason?: FleetPushDisabledReason | 'identity_unavailable' | 'store_unavailable' | 'invalid_kind' | 'aborted'
}

export type FleetPushErrorCode =
  | 'fleet_push_disabled'
  | 'device_not_authorized'
  | 'invalid_push_token'
  | 'binding_capacity_exceeded'
  | 'fleet_push_store_failed'

// Failures cross the authenticated remote route as bounded codes, never as a
// raw filesystem/APNs message that could include a token or key path.
export class FleetPushError extends Error {
  readonly code: FleetPushErrorCode

  constructor(code: FleetPushErrorCode) {
    super(code)
    this.name = 'FleetPushError'
    this.code = code
  }
}

export function isFleetPushKind(value: unknown): value is FleetPushKind {
  return value === 'attention' || value === 'run_completed' || value === 'run_failed'
}
