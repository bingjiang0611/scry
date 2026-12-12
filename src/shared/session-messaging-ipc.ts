import type {
  SessionMessageGrantChoice,
  SessionMessageGrantSummary
} from './session-messaging-ui'

/**
 * C's typed IPC for the cross-session controls (design §8). Channel names are literals at both ends,
 * the same way `hostMetrics:read` is written: the IPC matrix scans preload and main for them, so a
 * constant would hide a channel from that scan. Payloads stay typed here, where both ends import them.
 */
export interface SessionMessageGrantDecisionInput {
  callerSessionKey: string
  targetSessionKey: string
  choice: SessionMessageGrantChoice
}

export interface SessionMessageGrantDecisionResult {
  /** True only when a durable grant exists afterwards. `once` never claims one. */
  granted: boolean
  grantId?: string
  /** Why an answer could not become a durable grant. Present instead of a silent failure. */
  reason?: string
}

export interface SessionMessageGrantsResult {
  grants: readonly SessionMessageGrantSummary[]
  /** Agent-started runs of this session that are still queued or running. */
  pending: number
}

export interface SessionMessageRevokeResult {
  revoked: boolean
  reason?: string
}

export interface SessionMessageSetEnabledInput {
  sessionKey: string
  enabled: boolean
}

export interface SessionMessageSetEnabledResult {
  enabled: boolean
  revokedGrants: number
  revokedCredentials: number
  reason?: string
}

export interface SessionMessageStopAllResult {
  stopped: boolean
  cancelledRunIds: readonly string[]
  reason?: string
}
