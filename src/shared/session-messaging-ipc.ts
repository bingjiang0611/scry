import type { SessionProviderId } from './provider'
import type {
  SessionMessageGrantChoice,
  SessionMessageGrantSummary,
  SessionMessageGrantRequest
} from './session-messaging-ui'

export interface SessionMessageGrantDecisionInput {
  requestId: string
  callerSessionKey: string
  targetSessionKey: string
  choice: SessionMessageGrantChoice
}

export interface SessionMessageGrantDecisionResult {
  granted: boolean
  grantId?: string
  reason?: string
}

export interface PendingMessageCaller {
  sessionKey: string
  conversationId: string | null
  nativeId: string | null
  provider: string | null
  profile: string | null
  cwd: string | null
  expiresAt: number
}

export type CollaborationStatus = 'pending' | 'running' | 'queued' | 'completed' | 'failed' | 'stopped' | 'stopping' | 'unknown'

export interface CollaborationMember {
  sessionKey: string
  parentKey: string | null
  title: string | null
  provider: SessionProviderId
  status: CollaborationStatus
  task: string | null
  at: number
  target:
    | { kind: 'conversation'; conversationId: string }
    | { kind: 'native'; cwd: string; sessionId: string; externalSessionId?: string; profile?: string; runId?: string }
    | null
}

export interface SessionCollaboration {
  rootId: string
  members: CollaborationMember[]
  pending: number
}

export interface SessionMessageGrantsResult {
  collaboration?: SessionCollaboration
  sessionKey: string
  grants: readonly SessionMessageGrantSummary[]
  pending: number
  enabled: boolean
  requests: readonly (SessionMessageGrantRequest & { requestId: string; expiresAt: number; message: string })[]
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
