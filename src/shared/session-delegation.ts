import type { ProviderId } from './provider'
import type { AgentPermissionMode } from './runtime-types'
import type { DelegationWaitAndReadResult, DelegationWaitPendingResult } from './session-delegation-delivery'

export const SESSION_DELEGATION_LIMITS = {
  taskBytes: 16 * 1024,
  titleChars: 120,
  clientRequestIdChars: 256,
  modelIdChars: 128,
  effortChars: 64,
  profileChars: 160
} as const

export interface SessionDelegateModelRequest {
  id: string
  providerId?: string
}

export interface SessionDelegateRequest {
  clientRequestId: string
  task: string
  continueThread?: string
  title?: string
  providerId?: string
  agentProfileId?: string
  model?: SessionDelegateModelRequest
  effort?: string
  mode?: 'async' | 'wait'
}

export interface SessionDelegateTargetModel {
  id: string
  providerId?: string
}

export interface SessionDelegateTarget {
  providerId: ProviderId
  agentProfileId: string | null
  runtimeProvider: string | null
  model?: SessionDelegateTargetModel
  effort?: string
  permissionMode: AgentPermissionMode
  cwd: string
  workspaceKey: string
}

export interface SessionDelegateAccepted {
  status: 'accepted'
  taskId: string
  parentRunId: string
  sessionKey: string
  runId: string
  stage: 'accepted' | 'ready' | 'dispatching' | 'failed'
  target: SessionDelegateTarget
  clientRequestId: string
  seq: number
  failureReason?: string
  wait?: DelegationWaitAndReadResult | DelegationWaitPendingResult
  waitError?: { code: string; message: string }
}

export type SessionDelegateErrorCode =
  | 'session_not_found'
  | 'task_not_found'
  | 'target_not_allowed'
  | 'target_workspace_mismatch'
  | 'workspace_not_authorized'
  | 'capability_denied'
  | 'permission_wider_than_caller'
  | 'permission_mode_escalation_denied'
  | 'full_access_not_enabled'
  | 'trust_gate_rejected'
  | 'rate_limited'
  | 'limit_exceeded'
  | 'hop_limit_exceeded'
  | 'queue_full'
  | 'duplicate_client_request_id'
  | 'command_payload_conflict'
  | 'caller_not_active'
  | 'provider_unavailable'
  | 'model_unavailable'
  | 'model_selection_required'
  | 'effort_unavailable'
  | 'orchestration_unavailable'
  | 'invalid_request'

export type SessionDelegateResult =
  | SessionDelegateAccepted
  | {
      status: 'rejected'
      code: SessionDelegateErrorCode
      message: string
      retryAfterMs?: number
      availableModels?: readonly string[]
      availablePermissionModes?: readonly AgentPermissionMode[]
    }
