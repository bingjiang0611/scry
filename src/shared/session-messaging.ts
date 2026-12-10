/**
 * P6 §3.1/§3.6: the cross-line types for session messaging. A owns the behaviour behind them; B
 * injects the credential and C exposes the tools. Nothing here decides anything, so both sides can
 * compile against the same names before either lands.
 */
export type SessionMessageMode = 'auto' | 'immediate' | 'queue' | 'steer' | 'restart'

export type ToolGroupId = 'history.read' | 'session' | 'capabilities' | (string & {})

export interface AgentCallerIdentity {
  /** Initiating session A. */
  sessionKey: string
  /** A's provider session; the credential is bound to it. */
  providerSessionKey: string
  /** The run resolved at call time. */
  runId: string
  hop: number
  /** The grant the call relies on. */
  grantId: string
}

export interface SessionMessageRequest {
  targetSessionKey: string
  message: string
  mode?: SessionMessageMode
  /** Idempotency key; required, because an agent retries more often than a person. */
  clientRequestId: string
}

export type SessionMessageErrorCode =
  | 'session_not_found'
  | 'target_not_allowed'
  | 'target_workspace_mismatch'
  | 'permission_wider_than_caller'
  | 'cross_provider_permission_unsupported'
  | 'rate_limited'
  | 'hop_limit_exceeded'
  | 'queue_full'
  | 'duplicate_client_request_id'
  | 'orchestration_unavailable'
  | 'invalid_request'

export type SessionMessageResult =
  | {
      status: 'accepted'
      runId: string
      messageId: string
      delivery: 'started' | 'queued' | 'steered' | 'restarted'
      hop: number
      grantId: string
      seq: number
      queuePosition?: number
    }
  | { status: 'rejected'; code: SessionMessageErrorCode; message: string; retryAfterMs?: number }

export interface SessionMessageGrant {
  grantId: string
  callerSessionKey: string
  targetSessionKey: string
  createdAt: number
  revokedAt?: number
}

export type GrantCommand =
  | {
      type: 'session_message.grant'
      payload: { callerSessionKey: string; targetSessionKey: string }
    }
  | { type: 'session_message.revoke'; payload: { grantId: string } }
