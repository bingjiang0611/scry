import { buildRunStartEffectPayload } from './run-start-effect'
import { truncatePreview } from './canonical-json'
import {
  decodeOrchestrationEvent,
  evaluatePreDispatchRecheck,
  type OrchestrationCommand
} from './orchestrator-commands'
import {
  acceptDecision,
  decideCatalogChange,
  decideRunEffectResult,
  makeEffect,
  makeEvent,
  retryableReject,
  stickyReject,
  type DecisionResult,
  type OrchestratorReadView
} from './orchestrator-handlers'
import { decideRunCheckpoint, decideRunCheckpointForgotten, decideRunRollback } from './orchestrator-checkpoint'
import { isManagedDelegationWake, normalizeDelegationWakeRefs, normalizeRunSelection } from './run-metadata'
import { decideRunRewind } from './orchestrator-rewind'
import { decideSessionMetadata } from './orchestrator-session-metadata'
import { decideApproval, decideSessionMessageGrant, decideSessionMessageRevoke } from './orchestrator-session-messaging'
import { decideDelegationConsume, decideSessionDelegationComplete, decideSessionDelegationFail } from './orchestrator-session-delegation'
import { agentSentEvent, decideAgentActor, decideArtifactAuthorization, type AgentSendPlan } from './agent-policy'
import { decideRunStop, decideSessionStopSubtasks } from './orchestrator-stop'
import { decideQueueEdit, decideQueueRelease, decideQueueReorder, decideQueueSteer, decideQueueSteerResult, decideSubmitQueue, queuedRunEvent } from './orchestrator-queue'
import {
  DEFAULT_PENDING_TTL_MS,
  LOCAL_USER_ACTOR,
  PROMPT_PREVIEW_MAX_CHARS,
  USER_TEXT_PREVIEW_MAX_CHARS,
  isAgentActor,
  isPeerActor,
  isValidP4Actor,
  type PendingOrchestrationEvent,
  type RejectionReason,
  type RetryableRejectionReason,
  type StickyRejectionReason
} from './types'

export { decodeOrchestrationEvent, evaluatePreDispatchRecheck }
export type { DecisionResult, OrchestratorReadView } from './orchestrator-handlers'
export type { OrchestrationCommand } from './orchestrator-commands'

const STICKY_REASONS: ReadonlySet<StickyRejectionReason> = new Set([
  'command_payload_conflict',
  'illegal_transition',
  'invalid_target',
  'resolved_absent',
  'agent_identity_incomplete',
  'target_workspace_mismatch',
  'permission_wider_than_caller',
  'cross_provider_permission_unsupported',
  'session_message_not_granted',
  'hop_limit_exceeded',
  'duplicate_client_request_id'
])

const RETRYABLE_REASONS: ReadonlySet<RetryableRejectionReason> = new Set([
  'session_run_active',
  'capacity_exceeded',
  'provider_authenticating',
  'device_not_authorized',
  'grant_revoked',
  'orchestration_write_indeterminate',
  'agent_commands_unsupported',
  'agent_run_not_active',
  'rate_limited',
  'queue_full'
])

export function isStickyRejection(reason: string): reason is StickyRejectionReason {
  return STICKY_REASONS.has(reason as StickyRejectionReason)
}

export function isRetryableRejection(reason: RejectionReason): reason is RetryableRejectionReason {
  return RETRYABLE_REASONS.has(reason as RetryableRejectionReason)
}

export function decide(cmd: OrchestrationCommand, view: OrchestratorReadView): DecisionResult {
  let agentSend: AgentSendPlan | undefined
  if (cmd.type === 'artifact.authorize_publish') {
    // Publishing to one's own conversation has no cross-session grant or target.
    if (!isAgentActor(cmd.actor)) return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
  } else if (isAgentActor(cmd.actor) || (cmd.actor === LOCAL_USER_ACTOR && cmd.agent)) {
    const agentDecision = decideAgentActor(cmd, view)
    if (agentDecision.kind === 'decide') return agentDecision.result
    if (agentDecision.kind === 'none') return retryableReject('device_not_authorized')
    agentSend = agentDecision.send
  } else if (!isValidP4Actor(cmd.actor) || !view.isActorAuthorized(cmd.actor)) {
    return retryableReject('device_not_authorized')
  }

  if (cmd.type !== 'run.resolve_intent') {
    const existing = view.getReceipt(cmd.commandId, cmd.actor)
    if (existing) {
      if (existing.payloadSha256 === cmd.payloadSha256) return { kind: 'duplicate', receipt: existing }
      return stickyReject(cmd, 'command_payload_conflict', { writeReceipt: false })
    }
  }

  switch (cmd.type) {
    case 'artifact.authorize_publish':
      return decideArtifactAuthorization(cmd, view)
    case 'run.submit': {
      const p = cmd.payload
      if (p.sessionKey && cmd.scope === 'system' && view.isSessionDeleted?.(p.sessionKey)) {
        return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
      }
      const queueDecision = decideSubmitQueue(view, p)
      if (queueDecision === 'reject') return retryableReject('session_run_active')
      if (!p.historicalBackfill && view.activeRunCount() >= view.maxActiveRuns()) {
        return retryableReject('capacity_exceeded')
      }
      if (!p.historicalBackfill && view.isProviderAuthenticating(p.provider, p.profile)) {
        return retryableReject('provider_authenticating')
      }
      if (view.getRun(p.runId)) return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
      // A1: an explicit ordinal taken by another run is a decision-time invariant failure, not a
      // storage fault. Reject the command so the sink never sees a `(session_key, ordinal)` conflict.
      if (p.sessionKey && !p.skipTurnProjection && p.ordinal !== undefined) {
        const taken = view.getTurnByOrdinal?.(p.sessionKey, p.ordinal)
        if (taken && taken.runId !== p.runId) return stickyReject(cmd, 'illegal_transition', { writeReceipt: true })
      }

      const promptPreview = truncatePreview(p.promptPreview, PROMPT_PREVIEW_MAX_CHARS)
      const selection = normalizeRunSelection(p)
      if (selection === null) return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
      let delegationRefs: string[] | undefined
      if (p.delegationRefs !== undefined) {
        if (!isManagedDelegationWake(cmd.actor, cmd.commandId)) return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
        const normalized = normalizeDelegationWakeRefs(p.delegationRefs)
        if (!normalized) return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
        delegationRefs = normalized
      }
      const bodyDescriptor = p.body ? { storage: p.body.storage, sha256: p.body.sha256, bytes: p.body.bytes } : null
      const events: PendingOrchestrationEvent[] = [
        makeEvent(cmd, 0, {
          type: 'run.intent_recorded',
          stream: `run:${p.runId}`,
          sessionKey: p.sessionKey,
          runId: p.runId,
          cwd: p.cwd,
          payload: {
            runId: p.runId,
            sessionKey: p.sessionKey,
            provider: p.provider,
            profile: p.profile,
            cwd: p.cwd,
            origin: agentSend ? 'agent' : p.origin ?? (cmd.scope === 'local' ? 'local' : cmd.scope === 'remote' ? 'remote' : 'system'),
            ...(promptPreview !== null ? { promptPreview } : {}),
            ...(p.intentDetailSha256 ? { intentDetailSha256: p.intentDetailSha256 } : {}),
            ...(bodyDescriptor ? { body: bodyDescriptor } : {}),
            // D1: a queued claim is not the session's active run, so the projection has to know how
            // the message arrived before it decides which run is running.
            claimMode: p.claimMode,
            // W32-A: the chain and the tier a started run asked for. The projection reads both from
            // this payload, so an agent's chain stays walkable and its tier stays readable.
            ...(p.parentRunId ? { parentRunId: p.parentRunId } : {}),
            ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}),
            ...(selection ?? {}),
            ...(delegationRefs ? { delegationRefs } : {}),
            ...(typeof p.hop === 'number' ? { hop: p.hop } : {}),
            ...(typeof p.grantId === 'string' && p.grantId.length > 0 ? { grantId: p.grantId } : {}),
            ...(p.isConversationRun ? { isConversationRun: true } : {}),
            ...(p.historicalBackfill ? { historicalBackfill: true } : {})
          }
        })
      ]
      if (p.sessionKey && !p.skipTurnProjection) {
        const ordinal = p.ordinal ?? view.getNextTurnOrdinal?.(p.sessionKey) ?? 1
        const ordinalOrigin =
          p.ordinalOrigin ?? (view.getSession(p.sessionKey)?.legacy ? 'since_import' : 'native')
        events.push(
          makeEvent(cmd, 1, {
            type: 'turn.began',
            stream: `session:${p.sessionKey}`,
            sessionKey: p.sessionKey,
            runId: p.runId,
            cwd: p.cwd,
            payload: {
              sessionKey: p.sessionKey,
              runId: p.runId,
              ordinal,
              ordinalOrigin,
              userTextPreview: truncatePreview(p.userTextPreview ?? p.promptPreview, USER_TEXT_PREVIEW_MAX_CHARS),
              // C3: an agent wake is not the user's turn. A turn an agent caused is the agent's.
              author: agentSend || p.origin === 'agent' ? 'agent' : 'user'
            }
          })
        )
      }
      if (queueDecision === 'queued') events.push(queuedRunEvent(cmd, events.length, p, view))
      // W32-A: the accepted send is where the ceilings it consumed become observable rows.
      if (agentSend) events.push(agentSentEvent(cmd, events.length, p, agentSend))
      const effectPayload = buildRunStartEffectPayload(p)
      const isImmediate = p.claimMode === 'immediate'
      if (p.dispatchImmediately && isImmediate && !p.shadowOnly && !p.historicalBackfill) {
        const dispatchFields = { stream: `run:${p.runId}`, sessionKey: p.sessionKey, runId: p.runId, cwd: p.cwd, payload: { runId: p.runId } }
        events.push(makeEvent(cmd, events.length, { ...dispatchFields, type: 'run.admitted' }))
        events.push(makeEvent(cmd, events.length, { ...dispatchFields, type: 'run.dispatched' }))
      }
      const boundedPendingTtlMs = Math.min(Math.max(1, p.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS), DEFAULT_PENDING_TTL_MS)
      // D1: a session's user queue is not a dispatch with a deadline. The claim mode says so, not the
      // branch the submit happened to take: a `queued` claim that arrived while the session was idle
      // went down the immediate path and still got the 60 second deadline, which voided the entry.
      // A claim without a session has no queue to wait in, so the pending TTL still applies to it.
      const isUserQueueEntry = p.claimMode === 'queued' && Boolean(p.sessionKey)
      const effect = makeEffect(cmd, 0, {
        kind: 'provider.run.start',
        runId: p.runId,
        payload: effectPayload,
        // B1: the outbox owns dispatch. Live submissions enqueue `pending` and a worker claims
        // them with a lease. Shadow writes and historical backfill replay a record instead of
        // starting a Provider run, so they are never claimable.
        state: p.shadowOnly || p.historicalBackfill ? 'done' : 'pending',
        // D1: a queued turn is the user's queue, not a pending dispatch. The TTL exists to void a
        // dispatch nobody will claim; the queue may legitimately wait minutes, so it has no deadline.
        expiresAt: p.shadowOnly || p.historicalBackfill || isImmediate || isUserQueueEntry
          ? null
          : cmd.at + boundedPendingTtlMs,
        leaseOwner: p.shadowOnly ? 'shadow:no-dispatch' : p.historicalBackfill ? 'historical:no-dispatch' : null,
        claimedAt: p.shadowOnly || p.historicalBackfill ? cmd.at : null
      })
      return acceptDecision(cmd, events, [effect], {
        runId: p.runId,
        ...((cmd.actor === 'system' || cmd.actor === LOCAL_USER_ACTOR) && p.intentDetailSha256
          ? { intentDetailSha256: p.intentDetailSha256 }
          : {})
      })
    }

    case 'run.resolve_intent': {
      const existing = view.getReceipt(cmd.payload.targetCommandId, cmd.actor)
      if (existing) return { kind: 'duplicate', receipt: existing }
      const tombstoneResult = { runId: cmd.payload.tombstoneRunId, state: 'cancelled' }
      return stickyReject(cmd, 'resolved_absent', {
        writeReceipt: true,
        overrideReceipt: {
          commandId: cmd.payload.targetCommandId,
          actor: cmd.actor,
          type: 'run.submit',
          payloadSha256: 'resolved_absent',
          result: tombstoneResult
        },
        result: tombstoneResult
      })
    }

    case 'run.checkpoint_forgotten':
      return decideRunCheckpointForgotten(cmd, view)

    case 'run.checkpoint':
      return decideRunCheckpoint(cmd, view)

    case 'run.rollback':
      return decideRunRollback(cmd, view)
    case 'run.rewind':
      return decideRunRewind(cmd, view)

    case 'run.release_queue':
      return decideQueueRelease(cmd, view)

    // D1: the queue is the user's, and it lives here. Reordering and editing are decisions with
    // receipts, so two clients cannot disagree about what the queue holds.
    case 'run.queue_reorder':
      return decideQueueReorder(cmd, view)

    case 'run.queue_edit':
      return decideQueueEdit(cmd, view)

    case 'run.queue_steer':
      return decideQueueSteer(cmd, view)

    case 'run.queue_steer_result':
      return decideQueueSteerResult(cmd, view)

    case 'run.stop':
      return decideRunStop(cmd, view)

    case 'session_message.approval':
      return decideApproval(cmd, view)

    case 'session.delegation.complete':
      return decideSessionDelegationComplete(cmd, view)
    case 'session.delegation.fail':
      return decideSessionDelegationFail(cmd, view)
    case 'delegation.consume':
      return decideDelegationConsume(cmd, view)
    case 'session_message.grant':
      return decideSessionMessageGrant(cmd, view)

    case 'session_message.revoke':
      return decideSessionMessageRevoke(cmd, view)

    case 'session_message.sent':
      return retryableReject('agent_commands_unsupported')

    case 'session.stop_subtasks':
      // W32-A P2: the user or a paired owner may stop a session's subtasks. An agent only ever
      // reaches its own chain, decided in agent-policy.
      if (!isPeerActor(cmd.actor) && cmd.actor !== LOCAL_USER_ACTOR) return retryableReject('device_not_authorized')
      return decideSessionStopSubtasks(cmd, view)

    case 'run.effect_result':
      return decideRunEffectResult(cmd, view)

    case 'turn.record_delivery': {
      const p = cmd.payload
      const events: PendingOrchestrationEvent[] = []
      const existingTurn = view.getTurnByRunId?.(p.runId)
      const session = view.getSession(p.sessionKey)
      if (!existingTurn) {
        // A1: the turn is located by `run_id`. A caller-supplied ordinal that is already owned by a
        // different run is rejected here instead of reaching the `(session_key, ordinal)` primary key.
        const taken = view.getTurnByOrdinal?.(p.sessionKey, p.ordinal)
        if (taken && taken.runId !== p.runId) return stickyReject(cmd, 'illegal_transition', { writeReceipt: true })
        events.push(
          makeEvent(cmd, events.length, {
            type: 'turn.began',
            stream: `session:${p.sessionKey}`,
            sessionKey: p.sessionKey,
            runId: p.runId,
            cwd: session?.cwd ?? null,
            payload: {
              sessionKey: p.sessionKey,
              runId: p.runId,
              ordinal: p.ordinal,
              ordinalOrigin: p.ordinalOrigin ?? (session?.legacy ? 'since_import' : 'native'),
              userTextPreview: null,
              author: 'user'
            }
          })
        )
      }
      events.push(
        makeEvent(cmd, events.length, {
          type: 'turn.delivery',
          stream: `session:${p.sessionKey}`,
          sessionKey: p.sessionKey,
          runId: p.runId,
          cwd: session?.cwd ?? null,
          payload: {
            runId: p.runId,
            delivery: p.delivery,
            ...(p.reason ? { reason: p.reason } : {}),
            ...(p.outcome ? { outcome: p.outcome } : {}),
            ...(p.settledAt !== undefined ? { settledAt: p.settledAt } : {})
          },
          evidence: p.evidence ?? null
        })
      )
      return acceptDecision(cmd, events, [], { sessionKey: p.sessionKey, runId: p.runId, delivery: p.delivery })
    }

    case 'question.answer': {
      const p = cmd.payload
      const interaction = view.getInteraction(p.runId, p.questionId)
      if (!interaction) return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
      if (interaction.state !== 'open') return stickyReject(cmd, 'illegal_transition', { writeReceipt: true })
      const run = view.getRun(p.runId)
      const events = [
        makeEvent(cmd, 0, {
          type: 'run.question_answered',
          stream: `run:${p.runId}`,
          sessionKey: run?.sessionKey ?? null,
          runId: p.runId,
          cwd: run?.cwd ?? null,
          payload: {
            runId: p.runId,
            questionId: p.questionId,
            answerId: p.answerId,
            answerSha256: p.answerSha256,
            answeredBy: p.answeredBy ?? (isPeerActor(cmd.actor) ? cmd.actor : 'unavailable')
          }
        })
      ]
      const effects = [
        makeEffect(cmd, 0, {
          kind: 'question.respond',
          runId: p.runId,
          payload: {
            runId: p.runId,
            questionId: p.questionId,
            answerId: p.answerId,
            // R7: the daemon reads this payload to deliver the answer; it is never optional.
            answerPayload: p.answerPayload,
            ...(p.shadowOnly ? { shadowOnly: true } : {})
          },
          state: p.shadowOnly ? 'done' : 'pending',
          leaseOwner: p.shadowOnly ? 'shadow:no-dispatch' : null,
          claimedAt: p.shadowOnly ? cmd.at : null
        })
      ]
      return acceptDecision(cmd, events, effects, { runId: p.runId, questionId: p.questionId })
    }

    case 'session.create': {
      const p = cmd.payload
      if (p.lineage?.kind === 'delegated') return retryableReject('agent_commands_unsupported')
      const event = makeEvent(cmd, 0, {
        type: 'session.created',
        stream: `session:${p.sessionKey}`,
        sessionKey: p.sessionKey,
        cwd: p.cwd ?? null,
        payload: {
          sessionKey: p.sessionKey,
          conversationId: p.conversationId ?? null,
          provider: p.provider ?? null,
          profile: p.profile ?? null,
          cwd: p.cwd ?? null,
          title: p.title ?? null,
          parentSessionKey: p.parentSessionKey ?? null,
          rootSessionKey: p.rootSessionKey ?? null,
          lineage: p.lineage ?? null,
          createdBy: cmd.actor
        }
      })
      return acceptDecision(cmd, [event], [], { sessionKey: p.sessionKey })
    }

    case 'session.fork': {
      const p = cmd.payload
      if (p.lineage.kind !== 'fork') return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
      const event = makeEvent(cmd, 0, {
        type: 'session.forked',
        stream: `session:${p.sessionKey}`,
        sessionKey: p.sessionKey,
        cwd: p.cwd ?? null,
        payload: {
          sessionKey: p.sessionKey,
          conversationId: p.conversationId ?? null,
          provider: p.provider ?? null,
          profile: p.profile ?? null,
          cwd: p.cwd ?? null,
          title: p.title ?? null,
          parentSessionKey: p.parentSessionKey,
          rootSessionKey: p.rootSessionKey,
          lineage: p.lineage,
          createdBy: cmd.actor
        }
      })
      return acceptDecision(cmd, [event], [], { sessionKey: p.sessionKey })
    }

    case 'session.rename':
    case 'session.pin':
    case 'session.unpin':
    case 'session.archive':
    case 'session.restore':
      return decideSessionMetadata(cmd, view)

    // Deletion is executed by EventSink because tombstone, redaction and receipt share one transaction.
    case 'session.delete':
      return stickyReject(cmd, 'invalid_target', { writeReceipt: false })

    case 'session.discover':
    case 'session.withdraw':
      return decideCatalogChange(cmd, view)

    case 'session.import': {
      const p = cmd.payload
      const sanitizedOutcome = p.lastRunOutcome
        ? {
            ...p.lastRunOutcome,
            quality: p.lastRunOutcome.quality === 'exact' ? 'inferred' : p.lastRunOutcome.quality
          }
        : null
      const event = makeEvent(cmd, 0, {
        type: 'session.imported',
        stream: `session:${p.sessionKey}`,
        sessionKey: p.sessionKey,
        cwd: p.cwd ?? null,
        payload: {
          sessionKey: p.sessionKey,
          conversationId: p.conversationId ?? null,
          provider: p.provider ?? null,
          profile: p.profile ?? null,
          cwd: p.cwd ?? null,
          title: p.title ?? null,
          ts: p.ts,
          pinnedAt: p.pinnedAt ?? null,
          archivedAt: p.archivedAt ?? null,
          lastRunId: p.lastRunId ?? null,
          lastRunOutcome: sanitizedOutcome,
          ...(p.catalog ? { catalog: p.catalog } : {}),
          parentSessionKey: p.parentSessionKey ?? null,
          rootSessionKey: p.rootSessionKey ?? null,
          lineage: p.lineage ?? null
        },
        evidence: p.evidence ?? null
      })
      return acceptDecision(cmd, [event], [], { sessionKey: p.sessionKey })
    }

    case 'host.start': {
      const event = makeEvent(cmd, 0, {
        type: 'host.started',
        stream: 'host',
        payload: { leaseOwner: cmd.payload.leaseOwner }
      })
      return acceptDecision(cmd, [event], [], { leaseOwner: cmd.payload.leaseOwner })
    }
    default:
      return retryableReject('agent_commands_unsupported')
  }
}
