import { randomUUID } from 'node:crypto'
import { TERMINAL_RUN_LIFECYCLES } from './run-transitions'
import type { ConversationStore } from '../../main/conversation-store'
import { canonicalJson, sha256Hex } from './canonical-json'
import { findEffectPolicy } from './effect-policy'
import type { EventSink } from './event-sink'
import { classifyTurnDelivery } from '../../main/conversation-delivery-verdict'

export interface RecorderTerminalEvidence {
  outcome: 'settled' | 'failed'
  settledAt: number
  reason?: string
  contentRef?: string
  outputSeq?: number
  evidence: string[]
}

export interface RecoverOrchestrationOptions {
  sink: EventSink
  leaseOwner: string
  now?: number
  findRecorderEvidence?: (runId: string) => RecorderTerminalEvidence | undefined
}

export interface RecoverOrchestrationSummary {
  cancelledPending: number
  cancelledClaimed: number
  interruptedDispatched: number
  settledFromEvidence: number
  closedOpenQuestions: number
  voidedProcessBoundEffects: number
  requeuedReplayableEffects: number
  failedUnknownEffects: number
  /** Queued steers restored to their slots because the old turn never confirmed consumption. */
  recoveredPendingSteers: number
}

export function recoverOrchestrationOnStartup(
  options: RecoverOrchestrationOptions
): RecoverOrchestrationSummary {
  const { sink, leaseOwner } = options
  const now = options.now ?? Date.now()
  const db = sink.handle.db

  const summary: RecoverOrchestrationSummary = {
    cancelledPending: 0,
    cancelledClaimed: 0,
    interruptedDispatched: 0,
    settledFromEvidence: 0,
    closedOpenQuestions: 0,
    voidedProcessBoundEffects: 0,
    requeuedReplayableEffects: 0,
    failedUnknownEffects: 0,
    recoveredPendingSteers: 0
  }

  sink.runInBatchTransaction(() => {
    const startPayload = { leaseOwner }
    sink.execute({
      type: 'host.start',
      commandId: `host-start:${leaseOwner}:${now}`,
      actor: 'system',
      scope: 'system',
      at: now,
      payload: startPayload,
      payloadSha256: sha256Hex(canonicalJson(startPayload))
    })

    const failUnknown = db.prepare(
      "UPDATE orch_outbox SET state = 'failed', lease_owner = NULL, claimed_at = NULL, completed_at = ?, last_error = ? WHERE effect_id = ?"
    )
    const updateOutbox = db.prepare(
      'UPDATE orch_outbox SET state = ?, lease_owner = ?, claimed_at = ?, completed_at = ? WHERE effect_id = ?'
    )
    const insertEffectVoided = db.prepare(
      `INSERT INTO orch_event (
        event_id, at, type, stream, session_key, run_id, cwd, command_id,
        actor, scope, payload, evidence, principal, via, actor_run_id
      ) VALUES (?, ?, 'effect.voided', ?, ?, ?, ?, NULL, 'system', 'system', ?, NULL, 'system', NULL, NULL)`
    )
    const readIntentEvent = db.prepare('SELECT at, actor, payload FROM orch_event WHERE seq = ?')

    const cancelRun = (runId: string, reason: string): void => {
      const payload = {
        runId,
        step: 'cancelled' as const,
        reason,
        delivery: 'not_sent' as const,
        outcome: {
          status: 'unavailable' as const,
          quality: 'unavailable' as const,
          source: ['host.recovery'],
          omissionReason: reason
        },
        evidence: ['host.recovery']
      }
      sink.execute({
        type: 'run.effect_result',
        commandId: `effect:recovery-${runId}:cancelled:${reason}`,
        actor: `effect:recovery-${runId}`,
        scope: 'system',
        at: now,
        payload,
        payloadSha256: sha256Hex(canonicalJson(payload))
      })
    }

    // G2: the old Provider turn is gone after restart. Without a recorded consumption signal the
    // message belongs back in its original queue slot; replay is safer than silently losing it.
    const pendingSteers = sink.handle.db
      .prepare("SELECT run_id AS runId, queue_steer_evidence AS evidence FROM orch_p_run WHERE queue_steer_state = 'pending'")
      .all() as Array<{ runId: string; evidence: string | null }>
    for (const held of pendingSteers) {
      let evidence: { messageId?: unknown; liveRunId?: unknown } = {}
      try { evidence = held.evidence ? JSON.parse(held.evidence) as typeof evidence : {} } catch { }
      const messageId = typeof evidence.messageId === 'string' ? evidence.messageId : 'recovered'
      const liveRunId = typeof evidence.liveRunId === 'string' ? evidence.liveRunId : undefined
      const payload = {
        runId: held.runId,
        messageId,
        ...(liveRunId ? { liveRunId } : {}),
        outcome: 'rejected' as const,
        reason: 'host_restarted_before_provider_consumed'
      }
      const payloadSha256 = sha256Hex(canonicalJson(payload))
      const restored = sink.execute({
        type: 'run.queue_steer_result',
        commandId: `queue-steer-recovered:${payloadSha256}`,
        actor: 'system',
        scope: 'system',
        at: now,
        payload,
        payloadSha256
      })
      if (restored.kind === 'accepted') summary.recoveredPendingSteers += 1
    }

    for (const row of sink.listOutbox()) {
      const orphanedExpiry = row.state === 'voided' && row.runId !== null &&
        (row.lastError === 'pending_expired' || (row.kind === 'provider.run.start' && row.expiresAt !== null))
      if (row.state !== 'pending' && row.state !== 'running' && !orphanedExpiry) continue
      const spec = findEffectPolicy(row.kind)
      if (!spec) {
        // A4: unknown kind must not block startup. Park the row as failed with its kind recorded — and
        // end the run it belonged to, because a non-terminal run keeps the whole session busy forever.
        failUnknown.run(now, `unregistered_effect_kind:${row.kind}`, row.effectId)
        const orphan = row.runId ? sink.getRun(row.runId) : undefined
        if (orphan && !TERMINAL_RUN_LIFECYCLES.has(orphan.lifecycle)) cancelRun(row.runId!, 'unregistered_effect_kind')
        summary.failedUnknownEffects += 1
        continue
      }

      if (spec.onRestart === 'void') {
        updateOutbox.run('voided', null, null, now, row.effectId)
        summary.voidedProcessBoundEffects += 1
        continue
      }

      if (spec.onRestart === 'requeue') {
        if (row.state === 'running') {
          updateOutbox.run('pending', null, null, null, row.effectId)
          summary.requeuedReplayableEffects += 1
        }
        continue
      }

      if (!row.runId) {
        updateOutbox.run('voided', null, null, now, row.effectId)
        continue
      }
      const run = sink.getRun(row.runId)
      if (!run || TERMINAL_RUN_LIFECYCLES.has(run.lifecycle)) {
        if (!orphanedExpiry) updateOutbox.run('done', row.leaseOwner, row.claimedAt, now, row.effectId)
        continue
      }
      if (orphanedExpiry) {
        // A dispatched/admitted run was already admitted for execution: a legacy voided row
        // cannot prove it never started, so leave it to the interruption evidence path.
        if (run.lifecycle === 'recorded' || run.lifecycle === 'queued') {
          cancelRun(run.runId, 'pending_expired')
          summary.cancelledPending += 1
        }
        continue
      }

      if (row.state === 'pending') {
        const intentRow = readIntentEvent.get(run.intentSeq) as
          | { at: number; actor: string; payload: string }
          | undefined
        const intentAt = intentRow?.at ?? now
        const intentActor = intentRow?.actor ?? run.ownerActor
        const intentPayload = intentRow ? (JSON.parse(intentRow.payload) as { isConversationRun?: boolean }) : {}
        const isConversationRun = Boolean(intentPayload.isConversationRun)

        if (intentActor.startsWith('agent:')) {
          updateOutbox.run('voided', null, null, now, row.effectId)
          cancelRun(run.runId, 'caller_run_gone')
          summary.cancelledPending += 1
        } else if (isConversationRun) {
          updateOutbox.run('voided', null, null, now, row.effectId)
          cancelRun(run.runId, 'conversation_start_unavailable')
          summary.cancelledPending += 1
        } else if (now < intentAt || (row.expiresAt !== null && now >= row.expiresAt)) {
          updateOutbox.run('voided', null, null, now, row.effectId)
          cancelRun(run.runId, 'pending_expired')
          summary.cancelledPending += 1
        } else if (run.lifecycle !== 'recorded' && run.lifecycle !== 'queued') {
          // The review found this list carrying runs that were already admitted or dispatched: a
          // pending outbox row is not proof that nothing ran. Their outcome comes from evidence below.
          updateOutbox.run('done', row.leaseOwner, row.claimedAt, now, row.effectId)
        }
        continue
      }

      if (run.lifecycle === 'queued') {
        // D1: the process died between claiming a queue entry and deferring it. Marking the effect done
        // would leave the run `queued` with nothing left to dispatch it — the session would never move.
        updateOutbox.run('pending', null, null, null, row.effectId)
        summary.requeuedReplayableEffects += 1
        continue
      }
      if (run.lifecycle === 'recorded') {
        insertEffectVoided.run(
          randomUUID(),
          now,
          `run:${run.runId}`,
          run.sessionKey,
          run.runId,
          run.cwd,
          canonicalJson({ effectId: row.effectId, kind: row.kind, reason: 'host_restarted_before_dispatch' })
        )
        updateOutbox.run('voided', null, null, now, row.effectId)
        cancelRun(run.runId, 'host_restarted_before_dispatch')
        summary.cancelledClaimed += 1
      } else {
        updateOutbox.run('done', row.leaseOwner, row.claimedAt, now, row.effectId)
      }
    }

    const openRuns = db
      .prepare("SELECT run_id FROM orch_p_run WHERE lifecycle IN ('admitted', 'dispatched')")
      .all() as Array<{ run_id: string }>
    for (const { run_id: runId } of openRuns) {
      const evidence = options.findRecorderEvidence?.(runId)
      if (evidence) {
        const psPayload = {
          runId,
          step: 'provider_settled' as const,
          isError: evidence.outcome === 'failed',
          ...(evidence.reason ? { reason: evidence.reason } : {}),
          evidence: evidence.evidence
        }
        sink.execute({
          type: 'run.effect_result',
          commandId: `effect:recovery-${runId}:provider_settled`,
          actor: `effect:recovery-${runId}`,
          scope: 'system',
          at: evidence.settledAt,
          payload: psPayload,
          payloadSha256: sha256Hex(canonicalJson(psPayload))
        })
        if (evidence.contentRef || evidence.outputSeq !== undefined) {
          const finPayload = {
            runId,
            step: 'finalized' as const,
            ...(evidence.contentRef ? { contentRef: evidence.contentRef } : {}),
            ...(evidence.outputSeq !== undefined ? { outputSeq: evidence.outputSeq } : {}),
            evidence: evidence.evidence
          }
          sink.execute({
            type: 'run.effect_result',
            commandId: `effect:recovery-${runId}:finalized`,
            actor: `effect:recovery-${runId}`,
            scope: 'system',
            at: evidence.settledAt,
            payload: finPayload,
            payloadSha256: sha256Hex(canonicalJson(finPayload))
          })
        }
        const termPayload = {
          runId,
          step: evidence.outcome,
          ...(evidence.reason ? { reason: evidence.reason } : {}),
          settledAt: evidence.settledAt,
          recoveredAt: now,
          outcome: {
            status: 'available' as const,
            quality: 'exact' as const,
            source: evidence.evidence,
            value: evidence.outcome
          },
          evidence: evidence.evidence
        }
        sink.execute({
          type: 'run.effect_result',
          commandId: `effect:recovery-${runId}:${evidence.outcome}`,
          actor: `effect:recovery-${runId}`,
          scope: 'system',
          at: evidence.settledAt,
          payload: termPayload,
          payloadSha256: sha256Hex(canonicalJson(termPayload))
        })
        summary.settledFromEvidence += 1
      } else {
        const intPayload = {
          runId,
          step: 'interrupted' as const,
          reason: 'host_restarted',
          settledAt: null,
          recoveredAt: now,
          outcome: {
            status: 'unavailable' as const,
            quality: 'unavailable' as const,
            source: ['host.recovery'],
            omissionReason: 'host_restarted'
          },
          evidence: ['host.recovery']
        }
        sink.execute({
          type: 'run.effect_result',
          commandId: `effect:recovery-${runId}:interrupted`,
          actor: `effect:recovery-${runId}`,
          scope: 'system',
          at: now,
          payload: intPayload,
          payloadSha256: sha256Hex(canonicalJson(intPayload))
        })
        summary.interruptedDispatched += 1
      }
    }

    const openInteractions = db
      .prepare("SELECT run_id, question_id FROM orch_p_interaction WHERE state = 'open'")
      .all() as Array<{ run_id: string; question_id: string }>
    for (const row of openInteractions) {
      const qPayload = {
        runId: row.run_id,
        step: 'question_closed' as const,
        questionId: row.question_id,
        reason: 'host_restarted',
        evidence: ['host.recovery']
      }
      sink.execute({
        type: 'run.effect_result',
        commandId: `effect:recovery-${row.run_id}:qclosed:${row.question_id}`,
        actor: `effect:recovery-${row.run_id}`,
        scope: 'system',
        at: now,
        payload: qPayload,
        payloadSha256: sha256Hex(canonicalJson(qPayload))
      })
      summary.closedOpenQuestions += 1
    }
  })

  return summary
}

function boundSessionStatement(sink: EventSink): { get(runId: string): unknown } {
  return sink.handle.db.prepare(
    "SELECT payload FROM orch_event WHERE run_id = ? AND type = 'run.session_bound' ORDER BY seq DESC LIMIT 1"
  ) as { get(runId: string): unknown }
}

/**
 * One pending dispatched turn against its run. Shared by startup reconciliation and by the daemon's
 * terminal writeback so a remotely started turn is not left pending until the next restart.
 */
async function writeBackConversationTurn(input: {
  sink: EventSink
  conversationStore: ConversationStore
  conversation: { id: string; bindings: { id: string; nativeSessionId?: string | null }[] }
  turn: { runId: string; bindingId: string }
  stmtBoundSession: { get(runId: string): unknown }
}): Promise<'not_sent' | 'written' | 'binding_conflict' | 'pending'> {
  const { sink, conversationStore, conversation: conv, turn } = input
  const orchTurn = sink.getTurnByRunId(turn.runId)
  const orchRun = sink.getRun(turn.runId)
  if (!orchTurn && !orchRun) {
    const verdict = classifyTurnDelivery({
      runLifecycle: 'absent', provenNotSent: true, archive: false, reason: 'orchestration_intent_absent'
    })
    await conversationStore.settle(conv.id, turn.runId, verdict.status === 'not_sent'
      ? { status: 'not_sent', reason: verdict.reason }
      : { status: 'unknown', reason: 'orchestration_intent_absent' }, [])
    return 'not_sent'
  }
  if (!orchRun || !TERMINAL_RUN_LIFECYCLES.has(orchRun.lifecycle)) return 'pending'
  const boundRow = input.stmtBoundSession.get(turn.runId) as { payload: string } | undefined
  const boundNative = boundRow
    ? (JSON.parse(boundRow.payload) as { nativeSessionId?: string | null }).nativeSessionId ?? undefined
    : undefined
  const binding = conv.bindings.find((entry) => entry.id === turn.bindingId)
  if (boundNative && binding?.nativeSessionId && binding.nativeSessionId !== boundNative) {
    await conversationStore.settle(conv.id, turn.runId, { status: 'unknown', reason: 'conversation_binding_conflict' }, [])
    return 'binding_conflict'
  }
  const resolvedNative = boundNative ?? binding?.nativeSessionId
  // The same verdict the send path and startup recovery use. A settled run plus a known native id
  // is accepted (plan B) even without an archive; the body is then missing, not empty.
  const verdict = classifyTurnDelivery({
    runLifecycle: orchRun.lifecycle === 'settled' ? 'settled'
      : orchRun.lifecycle === 'cancelled' ? 'cancelled' : 'failed',
    provenNotSent: orchRun.lifecycle === 'cancelled' && orchTurn?.delivery === 'not_sent',
    archive: false,
    nativeSessionId: resolvedNative ?? null,
    reason: orchRun.outcome?.omissionReason ?? 'host_restarted'
  })
  if (verdict.status === 'accepted') {
    await conversationStore.settle(conv.id, turn.runId, {
      status: 'accepted', nativeSessionId: verdict.nativeSessionId, outcome: verdict.outcome, nativeItems: []
    }, [])
  } else if (verdict.status === 'not_sent') {
    await conversationStore.settle(conv.id, turn.runId, { status: 'not_sent', reason: verdict.reason }, [])
  } else {
    await conversationStore.settle(conv.id, turn.runId, {
      status: 'unknown', reason: verdict.status === 'unknown' ? verdict.reason : 'host_restarted'
    }, [])
  }
  return 'written'
}

/**
 * The daemon's per-terminal writeback: the same conclusion startup reconciliation would draw, drawn as
 * soon as the run reaches a terminal state. Idempotent — a turn that is no longer pending is skipped.
 */
export async function writeBackConversationRun(options: {
  sink: EventSink
  conversationStore: ConversationStore
  runId: string
}): Promise<'written' | 'not_sent' | 'binding_conflict' | 'none'> {
  const ownership = await options.conversationStore.loadOwnership()
  const stmtBoundSession = boundSessionStatement(options.sink)
  for (const conv of ownership.values()) {
    for (const turn of conv.turns) {
      if (turn.origin !== 'dispatch' || turn.delivery.status !== 'pending' || turn.runId !== options.runId) continue
      const written = await writeBackConversationTurn({
        sink: options.sink, conversationStore: options.conversationStore, conversation: conv, turn, stmtBoundSession
      })
      return written === 'pending' ? 'none' : written
    }
  }
  return 'none'
}

export interface TwoLedgerReconciliationSummary {
  markedNotSent: number
  writtenBack: number
  bindingConflicts: number
}

export async function reconcileTwoLedgersOnStartup(options: {
  sink: EventSink
  conversationStore: ConversationStore
}): Promise<TwoLedgerReconciliationSummary> {
  const { sink, conversationStore } = options
  const summary: TwoLedgerReconciliationSummary = {
    markedNotSent: 0,
    writtenBack: 0,
    bindingConflicts: 0
  }
  const stmtBoundSession = boundSessionStatement(sink)

  const ownership = await conversationStore.loadOwnership()
  for (const conv of ownership.values()) {
    for (const turn of conv.turns) {
      if (turn.origin !== 'dispatch' || turn.delivery.status !== 'pending') continue
      const written = await writeBackConversationTurn({
        sink, conversationStore, conversation: conv, turn, stmtBoundSession
      })
      if (written === 'not_sent') summary.markedNotSent += 1
      else if (written === 'written') summary.writtenBack += 1
      else if (written === 'binding_conflict') summary.bindingConflicts += 1
    }
  }
  try {
    await conversationStore.recoverAll(new Set())
  } catch (error) {
    console.warn('[scry] conversation post-reconciliation recovery failed:', error)
  }
  return summary
}
