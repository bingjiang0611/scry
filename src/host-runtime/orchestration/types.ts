import type { Evidence } from '../../shared/turn-record-contracts'
import type { SessionCatalogMetadata } from '../../shared/orchestration-subscribe'
import type { HostSteerEvidence } from '../../shared/host-queue'
import type { AgentPermissionMode } from '../../shared/runtime-types'
import type { SessionMessageLimitKind } from '../../shared/session-messaging-limits'

export const MAX_PAYLOAD_BYTES = 16 * 1024
export const INLINE_BODY_MAX_BYTES = 16 * 1024
/** Managed delegation wakes carry at most this many structural ref keys. */
export const DELEGATION_WAKE_REF_LIMIT = 8

/** The model and effort a run was started with, kept for same-profile delegation inheritance. */
export interface RunSelectionMetadata {
  modelId?: string
  modelProviderId?: string
  effort?: string
}
export const PROMPT_PREVIEW_MAX_CHARS = 200
export const USER_TEXT_PREVIEW_MAX_CHARS = 512
export const DEFAULT_PENDING_TTL_MS = 60_000

export type OrchestrationScope = 'local' | 'remote' | 'system'

export type OrchestrationOrigin = 'local' | 'remote' | 'system' | 'agent'

export type TurnAuthor = 'user' | 'agent' | 'system' | 'unavailable'

export type OrdinalOrigin = 'native' | 'since_import'

export type TurnDeliveryState = 'pending' | 'accepted' | 'not_sent' | 'unknown'

export type RunLifecycleState =
  | 'recorded'
  /** D1: accepted while another run of the same session is live; position ordering decides release. */
  | 'queued'
  | 'admitted'
  | 'dispatched'
  | 'settled'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  /** D5: the worktree was restored to a checkpoint of an earlier state of this run. */
  | 'rolled_back'

export type H1RunLifecycle = 'recorded' | 'dispatched' | 'settled' | 'failed' | 'cancelled'

export interface SessionLineage {
  kind: 'fork' | 'side_chat' | 'delegated'
  source: {
    sessionKey: string
    runId?: string
    throughOrdinal?: number
  }
  taskId?: string
}

export type OrchestrationEventType =
  | 'run.intent_recorded'
  | 'run.queued'
  | 'run.queue_edited'
  | 'run.queue_steering'
  | 'run.queue_steer_accepted'
  | 'run.queue_steer_restored'
  | 'run.queue_steer_unknown'
  | 'run.queue_released'
  | 'run.queue_held'
  | 'run.admitted'
  | 'run.dispatched'
  | 'run.session_bound'
  | 'run.stop_requested'
  | 'run.question_opened'
  | 'run.question_answered'
  | 'run.question_closed'
  | 'run.provider_settled'
  | 'run.finalized'
  | 'run.transcript_referenced'
  | 'run.settled'
  | 'run.failed'
  | 'run.cancelled'
  | 'run.interrupted'
  | 'run.content_gap'
  | 'run.rolled_back'
  | 'run.rewind_failed'
  | 'run.rewind_requested'
  | 'checkpoint.captured'
  | 'checkpoint.forgotten'
  | 'checkpoint.rollback_requested'
  | 'session.created'
  | 'session.renamed'
  | 'session.pinned'
  | 'session.unpinned'
  | 'session.archived'
  | 'session.restored'
  | 'session.deleted'
  | 'session.forked'
  | 'session.discovered'
  | 'session.withdrawn'
  | 'session.imported'
  | 'turn.began'
  | 'turn.delivery'
  | 'turn.discarded'
  | 'effect.voided'
  | 'host.started'
  | 'session_message.approval'
  | 'session_message.grant_recorded'
  | 'session_message.grant_revoked'
  | 'session_message.sent'
  | 'session.delegated'
  | 'session.delegation_ready'
  | 'session.delegation_failed'
  | 'delegation.consumed'

export const ORCHESTRATION_EVENT_TYPE_LIST: readonly OrchestrationEventType[] = [
  'run.intent_recorded',
  'run.admitted',
  'run.queued',
  'run.queue_edited',
  'run.queue_steering',
  'run.queue_steer_accepted',
  'run.queue_steer_restored',
  'run.queue_steer_unknown',
  'run.queue_held',
  'run.queue_released',
  'run.dispatched',
  'run.session_bound',
  'run.stop_requested',
  'run.question_opened',
  'run.question_answered',
  'run.question_closed',
  'run.provider_settled',
  'run.finalized',
  'run.transcript_referenced',
  'run.settled',
  'run.failed',
  'run.cancelled',
  'run.interrupted',
  'run.content_gap',
  'run.rolled_back',
  'run.rewind_failed',
  'run.rewind_requested',
  'checkpoint.captured',
  'checkpoint.forgotten',
  'checkpoint.rollback_requested',
  'session.created',
  'session.renamed',
  'session.pinned',
  'session.unpinned',
  'session.archived',
  'session.restored',
  'session.deleted',
  'session.forked',
  'session.discovered',
  'session.withdrawn',
  'session.imported',
  'turn.began',
  'turn.delivery',
  'turn.discarded',
  'effect.voided',
  'host.started',
  'session_message.approval',
  'session_message.grant_recorded',
  'session_message.grant_revoked',
  'session_message.sent',
  'session.delegated',
  'session.delegation_ready',
  'session.delegation_failed',
  'delegation.consumed'
]

export const ORCHESTRATION_EVENT_TYPES: ReadonlySet<OrchestrationEventType> = new Set(
  ORCHESTRATION_EVENT_TYPE_LIST
)

export const RESERVED_TASK_EVENT_TYPES = [
  'task.requested',
  'task.child_bound',
  'task.settled',
  'task.cancel_requested'
] as const

export const RESERVED_EVIDENCE_PREFIXES = ['task-result:'] as const

export function isReservedEvidenceRef(ref: string): boolean {
  return RESERVED_EVIDENCE_PREFIXES.some((prefix) => ref.startsWith(prefix))
}

export interface BodyDescriptor {
  storage: 'inline' | 'external'
  sha256: string
  bytes: number
}

export interface PreparedBody extends BodyDescriptor {
  inline?: string
}

export type OutboxState = 'pending' | 'running' | 'done' | 'failed' | 'voided'

export type CommandStatus = 'accepted' | 'rejected'

export type StickyRejectionReason =
  | 'command_payload_conflict'
  | 'illegal_transition'
  | 'invalid_target'
  | 'resolved_absent'
  | 'agent_identity_incomplete'
  | 'target_workspace_mismatch'
  | 'permission_wider_than_caller'
  | 'cross_provider_permission_unsupported'
  | 'session_message_not_granted'
  | 'hop_limit_exceeded'
  | 'duplicate_client_request_id'

export type RetryableRejectionReason =
  | 'session_run_active'
  | 'capacity_exceeded'
  | 'provider_authenticating'
  | 'device_not_authorized'
  | 'grant_revoked'
  | 'orchestration_write_indeterminate'
  | 'agent_commands_unsupported'
  | 'agent_run_not_active'
  | 'rate_limited'
  | 'queue_full'
  | 'session_deleted_during_prepare'

export type RejectionReason = StickyRejectionReason | RetryableRejectionReason

export interface OrchestrationEventRow {
  seq: number
  eventId: string
  at: number
  type: OrchestrationEventType
  stream: string
  sessionKey: string | null
  runId: string | null
  cwd: string | null
  commandId: string | null
  actor: string
  scope: OrchestrationScope
  payload: Record<string, unknown>
  evidence: string[] | null
  principal: string
  via: string | null
  actorRunId: string | null
}

export type PendingOrchestrationEvent = Omit<OrchestrationEventRow, 'seq'>

export interface CommandReceiptRow {
  commandId: string
  actor: string
  type: string
  payloadSha256: string
  acceptedAt: number
  status: CommandStatus
  reason: string | null
  result: Record<string, unknown> | null
  resultSeq: number | null
  principal: string
  via: string | null
  actorRunId: string | null
}

export interface SessionProjectionRow {
  sessionKey: string
  conversationId: string | null
  provider: string | null
  profile: string | null
  cwd: string | null
  title: string | null
  ts: number
  pinnedAt: number | null
  archivedAt: number | null
  lastRunId: string | null
  lastRunOutcome: Evidence<string> | null
  activeRunId: string | null
  pendingQuestions: number
  legacy: boolean
  revSeq: number
  catalog: SessionCatalogMetadata | null
  parentSessionKey: string | null
  rootSessionKey: string | null
  lineage: SessionLineage | null
  createdBy: string | null
}

export interface TurnProjectionRow {
  sessionKey: string
  ordinal: number
  runId: string
  ordinalOrigin: OrdinalOrigin
  userTextPreview: string | null
  delivery: TurnDeliveryState
  outcome: Evidence<string> | null
  startedAt: number | null
  settledAt: number | null
  recoveredAt: number | null
  contentRef: string | null
  evidence: string[] | null
  /** G6: the turn was discarded by a rewind; it stays in the audit record and every reader skips it. */
  discardedAt: number | null
  revSeq: number
  author: TurnAuthor
}

/** Durable delegated-task row. Acceptance inserts it; the host creation effect advances it. */
export interface DelegationProjectionRow {
  delegationId: string
  parentSessionKey: string
  parentRunId: string
  callerActor: string
  clientRequestId: string
  intentSha256: string
  childSessionKey: string
  firstRunId: string
  title: string
  body: PreparableDelegationBody
  taskSha256: string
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
  stage: 'accepted' | 'ready' | 'dispatching' | 'failed'
  grantId: string | null
  acceptedAt: number
  readyAt: number | null
  failureReason: string | null
}

type PreparableDelegationBody = {
  storage: 'inline' | 'external'
  sha256: string
  bytes: number
  inline?: string
}

export interface RunProjectionRow {
  runId: string
  appRunId?: string
  sessionKey: string | null
  ownerActor: string
  scope: OrchestrationScope
  origin: OrchestrationOrigin
  provider: string | null
  profile: string | null
  cwd: string | null
  promptPreview: string | null
  lifecycle: RunLifecycleState
  stopState: string | null
  outputSeq: number | null
  intentSeq: number
  body: BodyDescriptor | null
  settledAt: number | null
  recoveredAt: number | null
  outcome: Evidence<string> | null
  revSeq: number
  parentRunId: string | null
  /**
   * V24: envelope hop of the message that started this run; 0 for a user-started run. The mapper
   * always fills it, so an absent value only appears in a fixture written before V24.
   */
  hop?: number
  /** V24: the grant that admitted an agent-started run; null for a user-started one. */
  grantId?: string | null
  /** D1: 1-based slot while a run waits in its session's queue. */
  queuePosition?: number | null
  /** D1: a stop holds the queue entry until something explicitly releases it. */
  queueHeld?: boolean
  /** D5: the checkpoint ref captured at settlement, when one was captured. */
  checkpointRef?: string | null
  /** D5: set once the run's worktree content was rolled back. */
  rolledBackAt?: number | null
  /** A3: why this run's captured content is partial, when the App reported a gap. */
  contentGapReason?: string | null
  /** D1: `pending` / `unknown` while a queued entry is being steered; absent when it is a plain queue entry. */
  queueSteerState?: 'pending' | 'unknown' | null
  /** D1: the host's receipt for this entry's last steer attempt; absent when it has none. */
  queueSteerEvidence?: HostSteerEvidence | null
  /** The permission tier the run actually started with, recorded so a later agent send can compare. */
  permissionMode?: AgentPermissionMode | null
  /** Structured selection recorded at start, independent of the prunable detail body. */
  modelId?: string | null
  modelProviderId?: string | null
  effort?: string | null
  /** Managed delegation wakes only: the ref keys the wake owns, independent of prompt text. */
  delegationRefs?: string[] | null
  /** The command that recorded this run's intent; identifies managed delegation wakes. */
  intentCommandId?: string | null
}

export interface InteractionProjectionRow {
  runId: string
  questionId: string
  kind: string
  source: string
  state: 'open' | 'answered' | 'closed'
  answerId: string | null
  answerSha256: string | null
  openedSeq: number
  closedSeq: number | null
  answeredBy: string | null
}

export interface OutboxEffectRow {
  effectId: string
  kind: string
  policy: 'process_bound' | 'replayable'
  runId: string | null
  causationSeq: number
  payload: Record<string, unknown>
  state: OutboxState
  expiresAt: number | null
  attempts: number
  leaseOwner: string | null
  claimedAt: number | null
  completedAt: number | null
  resultSeq: number | null
  lastError: string | null
}

export type PendingOutboxEffect = Omit<OutboxEffectRow, 'causationSeq' | 'attempts' | 'completedAt' | 'resultSeq' | 'lastError'>

export type OrchestrationErrorCode =
  | 'orchestration_write_indeterminate'
  | 'orchestration_schema_newer'
  | 'orchestration_db_corrupt'
  | 'orchestration_network_filesystem'
  | 'orchestration_db_locked'
  | 'orchestration_payload_too_large'
  | 'orchestration_invalid_event'
  | 'orchestration_invalid_effect_kind'
  | 'orchestration_body_corrupt'
  | 'orchestration_usage_forbidden_in_event'
  | 'orchestration_binding_conflict'
  | 'orchestration_binding_ambiguous'

/**
 * What an agent actor must prove on every command. The daemon resolves these from the credential
 * and the caller's live run, never from the caller's arguments; a missing field is a refusal.
 */
export interface AgentCommandIdentity {
  sessionKey: string
  providerSessionKey: string
  runId: string
  /** Envelope hop of the message this command forwards; the send it causes carries `hop + 1`. */
  hop: number
  grantId: string
  /** The caller run's own tier, recorded when it started. */
  permissionMode: AgentPermissionMode
  /**
   * The project key of the caller's workspace. The host resolves it (canonical cwd, and the git
   * common directory for a managed worktree), so decide() can compare two sessions without I/O.
   */
  workspaceKey: string
}

/** Why a grant was revoked: an explicit user action, an automatic revocation, or an unprovable legacy row. */
export type GrantRevocationSource = 'explicit' | 'automatic' | 'unknown'

/** One row of the per-session-pair grant table. Absent or revoked means deny. */
export interface SessionMessageGrantRow {
  grantId: string
  callerSessionKey: string
  targetSessionKey: string
  createdAt: number
  revokedAt: number | null
  /** Durable revocation reason; messaging toggles never reset it. Null while the grant is active. */
  revocationSource: GrantRevocationSource | null
  /** Mutable messaging projection: 1 blocks sends after an explicit revoke; toggles reset it. */
  blockRequests?: number
}

/** A ceiling the messaging path counted against; the row is what makes the count observable. */
export interface SessionMessageLimitCounterRow {
  kind: SessionMessageLimitKind
  scopeKey: string
  windowStart: number
  count: number
}

export interface SessionMessageLimitIncrement {
  kind: SessionMessageLimitKind
  scopeKey: string
  windowStart: number
  limit: number
}

export class OrchestrationStoreError extends Error {
  readonly code: OrchestrationErrorCode
  constructor(code: OrchestrationErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'OrchestrationStoreError'
    this.code = code
  }
}

const PEER_ACTOR_RE = /^peer:[0-9a-f]{64}$/
const EFFECT_ACTOR_RE = /^effect:[^\s]+$/

/**
 * R13: the local App's commands are the user's, not the host's. `system` is reserved for commands the
 * host writes for itself (checkpoint, effect results, delivery), so a user action keeps its receipt.
 */
export const LOCAL_USER_ACTOR = 'user:local'

/** Commands the host writes for itself; these receipts exist only to make the command idempotent. */
export function isHostActor(actor: string): boolean {
  return actor === 'system' || actor.startsWith('effect:')
}

export function isAgentActor(actor: string): boolean {
  return actor.startsWith('agent:')
}

export function isPeerActor(actor: string): boolean {
  return PEER_ACTOR_RE.test(actor)
}

export function isValidP4Actor(actor: string): boolean {
  // R13: the local App's commands are the local user's, not the host's `system` actor.
  return actor === 'system' || actor === LOCAL_USER_ACTOR || PEER_ACTOR_RE.test(actor) || EFFECT_ACTOR_RE.test(actor)
}
