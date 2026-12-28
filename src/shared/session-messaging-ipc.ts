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

export const COLLABORATION_STATUS_PRIORITY: Readonly<Record<CollaborationStatus, number>> = {
  running: 4,
  stopping: 4,
  queued: 3,
  pending: 3,
  unknown: 1,
  completed: 1,
  failed: 1,
  stopped: 1
}

export interface CollaborationMember {
  rowId?: string
  parentRowId?: string | null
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
  rounds?: readonly CollaborationRound[]
}

export interface CollaborationRound {
  runId: string
  status: CollaborationStatus
  at: number
  task: string | null
  rootId?: string
  canStop?: boolean
}

export interface CollaborationThread {
  threadId: string
  rootId: string
  rootIds?: readonly string[]
  parentThreadId: string | null
  sessionKey: string
  parentKey: string | null
  title: string | null
  provider: SessionProviderId
  status: CollaborationStatus
  at: number
  task: string | null
  target: CollaborationMember['target']
  rounds: readonly CollaborationRound[]
  canStop: boolean
  stopRunId?: string | null
  taskId?: string | null
  parentRunId?: string | null
  grantId?: string | null
}

export interface CollaborationRoot {
  rootId: string
  pending: number
  task: string | null
  sessionKeys: readonly string[]
  status: CollaborationStatus
  active: boolean
}

const COLLABORATION_ACTIVE_STATUS: ReadonlySet<string> = new Set(['pending', 'queued', 'running', 'stopping'])

export function isCollaborationRootActive(root: Pick<CollaborationRoot, 'pending' | 'status'>): boolean {
  return root.pending > 0 || COLLABORATION_ACTIVE_STATUS.has(String(root.status))
}

export interface SessionCollaboration {
  rootId: string
  members: CollaborationMember[]
  pending: number
  roots: readonly CollaborationRoot[]
  threads?: readonly CollaborationThread[]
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
