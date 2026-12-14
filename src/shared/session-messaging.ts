import type { ProviderId } from './provider'

export type SessionMessageMode = 'auto' | 'immediate' | 'queue' | 'steer' | 'restart'

export type ToolGroupId = 'history.read' | 'session' | 'capabilities' | (string & {})

export interface AgentCallerIdentity {
  sessionKey: string
  providerSessionKey: string
  runId: string
  hop: number
  grantId: string
}

export interface SessionMessageRequest {
  targetSessionKey: string
  message: string
  mode?: SessionMessageMode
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

export type SessionMessageDelivery = 'started' | 'queued' | 'steered' | 'restarted'

export type SessionMessageResult =
  | { status: 'awaiting_approval'; requestId: string }
  | {
      status: 'accepted'
      runId: string
      messageId: string
      delivery: SessionMessageDelivery
      hop: number
      grantId: string
      seq: number
      queuePosition?: number
    }
  | {
      status: 'rejected'
      code: SessionMessageErrorCode
      message: string
      retryAfterMs?: number
    }

export interface SessionMessageToolDefinition {
  name: string
  description: string
  inputSchema: unknown
  annotations?: {
    readOnlyHint?: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
    openWorldHint?: boolean
  }
}

export interface ToolGroupLimits {
  perRun: number
  perMinute: number
  maxConcurrent: number
  timeoutMs: number
}

export interface ToolCallContext {
  caller: AgentCallerIdentity
  group: ToolGroupId
  args: unknown
  seq: number
}

export interface ToolResultContent {
  type: 'text'
  text: string
}

export interface ToolResult {
  content: readonly ToolResultContent[]
  isError?: boolean
}

export interface ToolGroup {
  id: ToolGroupId
  schemaVersion: number
  access: 'read' | 'write'
  tools: readonly SessionMessageToolDefinition[]
  limits: ToolGroupLimits
  providers: Readonly<Partial<Record<ProviderId, 'available' | 'unavailable'>>>
  handle(call: ToolCallContext): Promise<ToolResult>
}

export type RegisterToolGroup = (group: ToolGroup) => void

export type ToolGroupsFor = (input: {
  granted: readonly ToolGroupId[]
  providerId: ProviderId
}) => readonly ToolGroup[]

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
  | {
      type: 'session_message.revoke'
      payload: { grantId: string }
    }
