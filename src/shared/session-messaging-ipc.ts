import type {
  SessionMessageGrantChoice,
  SessionMessageGrantSummary
} from './session-messaging-ui'

export interface SessionMessageGrantDecisionInput {
  callerSessionKey: string
  targetSessionKey: string
  choice: SessionMessageGrantChoice
}

export interface SessionMessageGrantDecisionResult {
  granted: boolean
  grantId?: string
  reason?: string
}

export interface SessionMessageGrantsResult {
  grants: readonly SessionMessageGrantSummary[]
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
