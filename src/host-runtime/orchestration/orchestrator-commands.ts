import type { Evidence } from '../../shared/turn-record-contracts'
import type { SessionCatalogMetadata } from '../../shared/orchestration-subscribe'
import type { AgentPermissionMode } from '../../shared/runtime-types'
import {
  ORCHESTRATION_EVENT_TYPES,
  type AgentCommandIdentity,
  type OrchestrationEventType,
  type OrchestrationScope,
  type OrdinalOrigin,
  type PreparedBody,
  type SessionLineage,
  type TurnAuthor,
  type TurnDeliveryState,
  isAgentActor
} from './types'

export interface BaseCommand {
  commandId: string
  actor: string
  scope: OrchestrationScope
  at: number
  payloadSha256: string
  idPrefix?: string
  /** Cross-session authority; a local user's approval of a saved message carries it too.
   * Local artifact authorization carries its own scoped identity. */
  agent?: AgentCommandIdentity
}

export interface RunSubmitPayload {
  runId: string
  sessionKey: string | null
  conversationId?: string | null
  ordinal?: number
  ordinalOrigin?: OrdinalOrigin
  provider: string
  profile: string | null
  cwd: string
  promptPreview?: string
  userTextPreview?: string
  body?: PreparedBody
  /** Structured model/effort selected for this launch, copied into the run projection. */
  modelId?: string
  modelProviderId?: string
  effort?: string
  /** Managed delegation wakes only: the structural ref keys this wake delivers. */
  delegationRefs?: string[]
  claimMode: 'immediate' | 'queued'
  leaseOwner?: string
  pendingTtlMs?: number
  /** C3: `agent` marks a run the host started to wake the session after background work. */
  origin?: 'local' | 'remote' | 'system' | 'agent'
  /** The tier the target run is asked to start with; decide() checks it against the caller's run. */
  permissionMode?: AgentPermissionMode
  /** Envelope hop this run's message carries: 0 for a user-started message, +1 per agent forward. */
  hop?: number
  /** V24: the grant that admitted this run; absent for a user-started run. */
  grantId?: string
  /** W32-A P2: the run whose agent started this one, so the chain is walkable at stop time. */
  parentRunId?: string | null
  /** Project key of the target workspace, resolved by the host for the cross-session check. */
  workspaceKey?: string
  isConversationRun?: boolean
  shadowOnly?: boolean
  historicalBackfill?: boolean
  skipTurnProjection?: boolean
  intentDetailSha256?: string
  dispatchImmediately?: boolean
}

export interface RunResolveIntentPayload {
  targetCommandId: string
  tombstoneRunId: string
}

export interface RunStopPayload {
  runId: string
  scope?: 'collaboration_member'
  reason?: string
  shadowOnly?: boolean
  /** Delegation cancel: cascade only through the work subtree, not session-message runs. */
  excludeSessionMessage?: boolean
  /** Trusted delegation provenance used to attribute queue holds without parsing reason text. */
  delegationTaskId?: string
}

export interface SessionStopSubtasksPayload {
  sessionKey: string
  reason?: string
  shadowOnly?: boolean
}

/** Grants are directional. Only the host may record automatic admission. */
export interface SessionMessageGrantPayload {
  source?: 'auto'
  /** Projected as `grant_id`; revoke matches on this value, so it must be the id the ui holds. */
  grantId: string
  callerSessionKey: string
  targetSessionKey: string
}

export interface SessionMessageRevokePayload {
  grantId: string
  automatic?: boolean
}

/** D5: the host records a captured checkpoint; the git ref is the evidence, this is the row. */
export interface RunCheckpointPayload {
  runId: string
  ref: string
  tree: string
  sessionKey?: string | null
  cwd?: string | null
}

/** R9: retention dropped this run's ref, so the run must stop claiming a checkpoint it no longer has. */
export interface RunCheckpointForgottenPayload {
  runId: string
  ref: string
}

/**
 * D1: release one held queue entry. The hold exists so a stop does not let the queue keep firing; the
 * user has to say go once more, and this is that command.
 */
export interface RunReleaseQueuePayload {
  runId: string
  reason?: string
  /** D1: releasing an entry whose steer receipt was unknown also clears that state. */
  clearSteer?: boolean
}

/**
 * D1: the user reorders their own queue. The payload carries the whole order so the decision is a
 * single comparison — either it names exactly the session's queued runs, or it is refused.
 */
export interface RunQueueReorderPayload {
  sessionKey: string
  order: string[]
}

/**
 * D1: editing a queued message. The content is replaced, not appended: the run has not been
 * dispatched, so the edited prompt is what the Provider will receive.
 */
export interface RunQueueSteerPayload {
  /** The queued run that stops being queued. */
  runId: string
  /** The live run the text is delivered into. */
  liveRunId: string
  messageId: string
  promptDigest: string
}

export interface RunQueueSteerResultPayload {
  runId: string
  messageId: string
  liveRunId?: string
  outcome: 'accepted' | 'consumed' | 'rejected' | 'unknown'
  reason?: string
}

export interface RunQueueEditPayload {
  runId: string
  promptPreview?: string
  userTextPreview?: string
  body?: PreparedBody
  /** Managed delegation wakes only: the structural ref keys the edited wake carries. */
  delegationRefs?: string[]
  intentDetailSha256?: string
}

/** G6: a user asked to discard this turn and every later one in the session. */
/**
 * G6: 倒回对话 is two recorded steps when the Provider keeps its own conversation.
 * - the first names the native boundary: the decision enqueues `provider.thread.rollback` and writes
 *   nothing else, so a Provider that cannot revert leaves the conversation exactly as it was;
 * - `applied` is the effect's own report after the Provider agreed: only then do the discarded turns
 *   and runs move. A payload with neither form is the no-native path and applies immediately.
 */
export interface RunRewindPayload {
  runId: string
  /** The Provider-side boundary. `discardedTurns` is the fallback when no native turn id is known. */
  native?: { keptNativeTurnId?: string; discardedTurns: number; provider: string; externalSessionId: string }
  /**
   * The caller runs the Provider call itself because no dispatcher will claim an effect here. The
   * request is still recorded; nothing is queued that nobody would ever pick up.
   */
  inline?: true
  /** The Provider agreed; this is the pass that discards. */
  applied?: true
  /** The Provider refused or could not revert: nothing is discarded and this is the only record. */
  failed?: string
}

/** D5: a user asked to put the worktree back to a captured checkpoint. */
export interface RunRollbackPayload {
  runId: string
  ref: string
  reason?: string
}

export type EffectResultStep =
  | 'admitted'
  | 'dispatched'
  | 'admitted_and_dispatched'
  | 'session_bound'
  | 'question_opened'
  | 'question_closed'
  | 'provider_settled'
  | 'finalized'
  | 'transcript_referenced'
  | 'settled'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'content_gap'

export interface RunEffectResultPayload {
  runId: string
  step: EffectResultStep
  reason?: string
  detail?: string
  isError?: boolean
  providerResultRef?: string
  transcript?: Evidence<string>
  nativeSessionId?: string
  attachNative?: true
  legacyRotomFrom?: string
  catalogRunId?: string
  bindingId?: string
  questionId?: string
  questionKind?: string
  questionSource?: string
  outputSeq?: number
  contentRef?: string
  evidence?: string[]
  outcome?: Evidence<string>
  delivery?: Exclude<TurnDeliveryState, 'pending'>
  settledAt?: number | null
  recoveredAt?: number | null
  historicalBackfill?: boolean
  extra?: Record<string, unknown>
}

export interface QuestionAnswerPayload {
  runId: string
  questionId: string
  answerId: string
  answerSha256: string
  answerPayload?: Record<string, unknown>
  answeredBy?: string
  shadowOnly?: boolean
}

export interface SessionCreatePayload {
  sessionKey: string
  conversationId?: string | null
  provider?: string | null
  profile?: string | null
  cwd?: string | null
  title?: string | null
  parentSessionKey?: string | null
  rootSessionKey?: string | null
  lineage?: SessionLineage | null
}

export interface SessionDelegatePayload {
  delegationId: string
  parentSessionKey: string
  parentRunId: string
  callerActor: string
  clientRequestId: string
  intentSha256: string
  childSessionKey: string
  firstRunId: string
  title: string
  taskSha256: string
  body: PreparedBody
  target: {
    providerId: string
    agentProfileId: string | null
    runtimeProvider: string | null
    model?: { id: string; providerId?: string }
    effort?: string
    permissionMode: AgentPermissionMode
    cwd: string
    workspaceKey: string
  }
  callerPermissionMode: AgentPermissionMode
  hop: number
}

export interface SessionDelegationCompletePayload {
  delegationId: string
  grantId: string
  /** The first-turn request body, already prepared by the host from the stored task text. */
  runBody?: PreparedBody
}

export interface SessionDelegationFailPayload {
  delegationId: string
  reason: string
}

/** Records that the recipient consumed one delegated ref (a result claim or a blocker notice). */
export interface DelegationConsumePayload {
  parentRunId: string
  refKey: string
  /** The terminal task run that produced a result claim. */
  resultRunId?: string
}

export interface SessionRenamePayload {
  sessionKey: string
  title: string
}

export interface SessionTogglePayload {
  sessionKey: string
}

export interface SessionDeletePayload {
  sessionKey: string
  cwd: string
  unboundRunIds?: string[]
  nativeIdentity?: string
  nativeSource?: string
}

export interface SessionForkPayload {
  sessionKey: string
  conversationId?: string | null
  provider?: string | null
  profile?: string | null
  cwd?: string | null
  title?: string | null
  parentSessionKey: string
  rootSessionKey: string
  lineage: SessionLineage
}

export interface SessionDiscoverPayload {
  sessionKey: string
  provider: string | null
  conversationId?: string
  profile?: string | null
  cwd: string
  title?: string | null
  catalog?: SessionCatalogMetadata
  transcript?: Evidence<string>
  display?: {
    title: string | null
    pinnedAt: number | null
    archivedAt: number | null
    lastRunId: string | null
    lastRunOutcome: Evidence<string> | null
  }
  evidence?: string[]
}

export interface SessionImportPayload {
  sessionKey: string
  conversationId?: string | null
  provider?: string | null
  profile?: string | null
  cwd?: string | null
  title?: string | null
  ts: number
  pinnedAt?: number | null
  archivedAt?: number | null
  lastRunId?: string | null
  lastRunOutcome?: Evidence<string> | null
  catalog?: SessionCatalogMetadata
  parentSessionKey?: string | null
  rootSessionKey?: string | null
  lineage?: SessionLineage | null
  evidence?: string[]
}

export interface HostStartPayload {
  leaseOwner: string
}

export interface TurnBeganPayload {
  sessionKey: string
  ordinal: number
  runId: string
  ordinalOrigin: OrdinalOrigin
  userTextPreview?: string | null
  author: TurnAuthor
}

export interface TurnRecordDeliveryPayload {
  sessionKey: string
  runId: string
  ordinal: number
  ordinalOrigin?: OrdinalOrigin
  delivery: Exclude<TurnDeliveryState, 'pending'>
  outcome?: Evidence<string>
  reason?: string
  evidence?: string[]
  settledAt?: number | null
}

/** W32-A: a steered delivery has no run to submit, so its ceiling rows are recorded by command. */
export interface SessionMessageSentPayload {
  delivery?: 'steered' | 'restarted' | 'unknown'
  runId: string
  targetSessionKey: string
  hop: number
}

export type MessageApproval =
  | { action: 'request'; caller: string; target: string; requestId: string; runId: string; providerKey: string;
      clientId: string; expiresAt: number; message: string; mode: string }
  | { action: 'resolve'; caller: string; requestId: string; status: 'denied' | 'expired' | 'delivered' }
  | { action: 'toggle'; caller: string; enabled: boolean }

export type OrchestrationCommand =
  | (BaseCommand & { type: 'session_message.approval'; payload: MessageApproval })
  | (BaseCommand & { type: 'artifact.authorize_publish'; payload: {
    sessionKey: string
    appSessionKey: string
    appRunId: string
    providerId: string
    providerSessionKey: string
    cwd: string
    inputSha256: string
  } })
  | (BaseCommand & { type: 'run.submit'; payload: RunSubmitPayload })
  | (BaseCommand & { type: 'run.resolve_intent'; payload: RunResolveIntentPayload })
  | (BaseCommand & { type: 'run.stop'; payload: RunStopPayload })
  | (BaseCommand & { type: 'run.checkpoint'; payload: RunCheckpointPayload })
  | (BaseCommand & { type: 'run.checkpoint_forgotten'; payload: RunCheckpointForgottenPayload })
  | (BaseCommand & { type: 'run.rollback'; payload: RunRollbackPayload })
  | (BaseCommand & { type: 'run.rewind'; payload: RunRewindPayload })
  | (BaseCommand & { type: 'run.release_queue'; payload: RunReleaseQueuePayload })
  | (BaseCommand & { type: 'run.queue_reorder'; payload: RunQueueReorderPayload })
  | (BaseCommand & { type: 'run.queue_edit'; payload: RunQueueEditPayload })
  | (BaseCommand & { type: 'run.queue_steer'; payload: RunQueueSteerPayload })
  | (BaseCommand & { type: 'run.queue_steer_result'; payload: RunQueueSteerResultPayload })
  | (BaseCommand & { type: 'session.stop_subtasks'; payload: SessionStopSubtasksPayload })
  | (BaseCommand & { type: 'session_message.grant'; payload: SessionMessageGrantPayload })
  | (BaseCommand & { type: 'session_message.revoke'; payload: SessionMessageRevokePayload })
  | (BaseCommand & { type: 'session_message.sent'; payload: SessionMessageSentPayload })
  | (BaseCommand & { type: 'run.effect_result'; payload: RunEffectResultPayload })
  | (BaseCommand & { type: 'turn.record_delivery'; payload: TurnRecordDeliveryPayload })
  | (BaseCommand & { type: 'question.answer'; payload: QuestionAnswerPayload })
  | (BaseCommand & { type: 'session.create'; payload: SessionCreatePayload })
  | (BaseCommand & { type: 'session.delegate'; payload: SessionDelegatePayload })
  | (BaseCommand & { type: 'session.delegation.complete'; payload: SessionDelegationCompletePayload })
  | (BaseCommand & { type: 'session.delegation.fail'; payload: SessionDelegationFailPayload })
  | (BaseCommand & { type: 'delegation.consume'; payload: DelegationConsumePayload })
  | (BaseCommand & { type: 'session.rename'; payload: SessionRenamePayload })
  | (BaseCommand & { type: 'session.pin'; payload: SessionTogglePayload })
  | (BaseCommand & { type: 'session.unpin'; payload: SessionTogglePayload })
  | (BaseCommand & { type: 'session.archive'; payload: SessionTogglePayload })
  | (BaseCommand & { type: 'session.restore'; payload: SessionTogglePayload })
  | (BaseCommand & { type: 'session.delete'; payload: SessionDeletePayload })
  | (BaseCommand & { type: 'session.fork'; payload: SessionForkPayload })
  | (BaseCommand & { type: 'session.discover'; payload: SessionDiscoverPayload })
  | (BaseCommand & { type: 'session.withdraw'; payload: { sessionKey: string } })
  | (BaseCommand & { type: 'session.import'; payload: SessionImportPayload })
  | (BaseCommand & { type: 'host.start'; payload: HostStartPayload })

export interface PreDispatchRecheckInput {
  actor: string
  principal: string
  cwdMatches: boolean
  workspaceAuthorized: boolean
  grantValid: boolean
  operationGateAcquired: boolean
  trustGatePassed: boolean
  callerRunTerminal?: boolean
  callerRunStopRequested?: boolean
  agentCredentialRevoked?: boolean
  permissionCeilingViolated?: boolean
  projectDelegationDisabled?: boolean
  repoFingerprintMatchesUserRun?: boolean
}

export type PreDispatchRecheckResult =
  | { ok: true }
  | { ok: false; action: 'fail'; reason: string }
  | { ok: false; action: 'requeue'; reason: 'provider_authenticating' }

export function evaluatePreDispatchRecheck(input: PreDispatchRecheckInput): PreDispatchRecheckResult {
  if (!input.cwdMatches) return { ok: false, action: 'fail', reason: 'cwd_changed' }
  if (!input.workspaceAuthorized) return { ok: false, action: 'fail', reason: 'workspace_not_authorized' }
  if (!input.grantValid) return { ok: false, action: 'fail', reason: 'grant_revoked' }
  if (!input.operationGateAcquired) return { ok: false, action: 'requeue', reason: 'provider_authenticating' }
  if (!input.trustGatePassed) return { ok: false, action: 'fail', reason: 'trust_gate_rejected' }

  if (isAgentActor(input.actor)) {
    if (input.callerRunTerminal) return { ok: false, action: 'fail', reason: 'caller_run_gone' }
    if (input.callerRunStopRequested) return { ok: false, action: 'fail', reason: 'caller_run_stopping' }
    if (input.agentCredentialRevoked) return { ok: false, action: 'fail', reason: 'agent_credential_revoked' }
    if (input.permissionCeilingViolated) return { ok: false, action: 'fail', reason: 'permission_ceiling_exceeded' }
    if (input.projectDelegationDisabled) return { ok: false, action: 'fail', reason: 'delegation_disabled' }
    if (input.repoFingerprintMatchesUserRun === false) {
      return { ok: false, action: 'fail', reason: 'trust_gate_rejected' }
    }
  }

  return { ok: true }
}

export function decodeOrchestrationEvent(raw: unknown):
  | { ok: true; type: OrchestrationEventType; payload: Record<string, unknown> }
  | { ok: false; reason: 'invalid_shape' | 'unknown_event_type' } {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'invalid_shape' }
  const candidate = raw as { type?: unknown; payload?: unknown }
  if (typeof candidate.type !== 'string' || !candidate.payload || typeof candidate.payload !== 'object' || Array.isArray(candidate.payload)) {
    return { ok: false, reason: 'invalid_shape' }
  }
  if (!ORCHESTRATION_EVENT_TYPES.has(candidate.type as OrchestrationEventType)) {
    return { ok: false, reason: 'unknown_event_type' }
  }
  return {
    ok: true,
    type: candidate.type as OrchestrationEventType,
    payload: candidate.payload as Record<string, unknown>
  }
}
