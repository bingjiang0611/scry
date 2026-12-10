import type { ProviderId } from './provider'

/**
 * One vocabulary shared by the orchestrator (A), the MCP base server (B) and the session tools
 * and UI (C). File ownership and the interface contracts live in
 * docs/plans/remote-runtime-v2/P6-session-messaging-plan.md §3.
 */
export type SessionMessageMode = 'auto' | 'immediate' | 'queue' | 'steer' | 'restart'

export type ToolGroupId = 'history.read' | 'session' | 'capabilities' | (string & {})

/**
 * Who is calling, as the daemon resolved it. A credential names one Provider session, so the
 * server resolves the active run and the grant on every call instead of trusting the caller's
 * copy. All five fields are required: a missing one is an invalid request, not a guess.
 */
export interface AgentCallerIdentity {
  /** The calling session A. */
  sessionKey: string
  /** A's Provider session, which is the object the credential is bound to. */
  providerSessionKey: string
  /** The run that was live when the call arrived. */
  runId: string
  /** Forward count of the envelope: a user-started message is 0 and each agent forward adds 1. */
  hop: number
  /** The grant record this call relies on. */
  grantId: string
}

export interface SessionMessageRequest {
  targetSessionKey: string
  message: string
  mode?: SessionMessageMode
  /** Idempotency key; required so a retried call cannot deliver twice. */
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

/** The subset of a tool definition a group publishes; the base server owns schema validation. */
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
  /** `orch_event.seq`, monotonic, so a caller can name the event it read. */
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

/**
 * The registration contract B implements in the base server. Kept here as types so the three
 * lanes share one signature without pulling implementation into `src/shared`.
 */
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
