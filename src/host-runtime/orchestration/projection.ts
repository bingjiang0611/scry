import type Database from 'better-sqlite3'
import type { Evidence } from '../../shared/turn-record'
import { canonicalJson } from './canonical-json'
import { mergeTurnEvidence, promoteLastRunOutcomeToExact } from './projection-evidence'
import { projectSessionBinding } from './native-session-bindings'
import { upsertSessionRow } from './projection-session-create'
import type { OrchestrationEventRow } from './types'
import { applyQueueEvent } from './projection-queue'
import { applySessionMessageProjection } from './projection-session-messaging'
import { applySessionDelegationProjection } from './projection-session-delegation'
import { claimSessionRun, ensureSessionForRun } from './projection-session-run'
import { DELEGATION_WAKE_COMMAND_PREFIX } from './run-metadata'
import { normalizeManagedWakeCancelReason } from './schema'

export {
  mapInteractionRow,
  mapReceiptRow,
  mapRunRow,
  mapSessionRow,
  mapTurnRow
} from './projection-mappers'

export function applyEventToProjection(db: Database.Database, event: OrchestrationEventRow): void {
  const p = event.payload
  if (p.redacted === true) return
  if (applySessionDelegationProjection(db, event)) return
  if (applySessionMessageProjection(db, event)) return
  switch (event.type) {
    case 'run.intent_recorded': {
      db.prepare(
        `INSERT INTO orch_p_run (
          run_id, session_key, owner_actor, scope, origin, provider, profile, cwd,
          prompt_preview, lifecycle, stop_state, output_seq, intent_seq, body,
          settled_at, recovered_at, outcome, rev_seq, parent_run_id,
          intent_command_id, intent_at, intent_detail_sha256, permission_mode, hop, grant_id,
          model_id, model_provider_id, effort, delegation_refs
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'recorded', NULL, NULL, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        event.runId,
        event.sessionKey,
        event.actor,
        event.scope,
        String(p.origin ?? event.scope),
        (p.provider as string | null) ?? null,
        (p.profile as string | null) ?? null,
        event.cwd,
        (p.promptPreview as string | null) ?? null,
        event.seq,
        p.body ? canonicalJson(p.body) : null,
        event.seq,
        (p.parentRunId as string | null) ?? null,
        event.commandId,
        event.at,
        typeof p.intentDetailSha256 === 'string' ? p.intentDetailSha256 : null,
        typeof p.permissionMode === 'string' ? p.permissionMode : null,
        // V24: the chain travels with the run, so attribution reads it instead of guessing.
        typeof p.hop === 'number' && Number.isSafeInteger(p.hop) && p.hop >= 0 ? p.hop : 0,
        typeof p.grantId === 'string' && p.grantId.length > 0 ? p.grantId : null,
        typeof p.modelId === 'string' && p.modelId.length > 0 ? p.modelId : null,
        typeof p.modelProviderId === 'string' && p.modelProviderId.length > 0 ? p.modelProviderId : null,
        typeof p.effort === 'string' && p.effort.length > 0 ? p.effort : null,
        Array.isArray(p.delegationRefs) && p.delegationRefs.every((ref) => typeof ref === 'string')
          ? canonicalJson(p.delegationRefs)
          : null
      )
      ensureSessionForRun(db, event, p)
      return
    }

    case 'run.queued':
    case 'run.queue_edited':
    case 'run.queue_steering':
    case 'run.queue_steer_accepted':
    case 'run.queue_steer_restored':
    case 'run.queue_steer_unknown':
    case 'run.queue_held':
    case 'run.queue_released': {
      applyQueueEvent(db, event)
      return
    }

    case 'run.admitted':
    case 'run.dispatched': {
      claimSessionRun(db, event)
      const lifecycle = event.type === 'run.admitted' ? 'admitted' : 'dispatched'
      db.prepare('UPDATE orch_p_run SET lifecycle = ?, rev_seq = ? WHERE run_id = ?').run(
        lifecycle,
        event.seq,
        event.runId
      )
      return
    }

    case 'run.stop_requested': {
      db.prepare("UPDATE orch_p_run SET stop_state = 'requested', rev_seq = ? WHERE run_id = ?").run(
        event.seq,
        event.runId
      )
      return
    }

    case 'run.question_opened': {
      db.prepare(
        `INSERT OR REPLACE INTO orch_p_interaction (
          run_id, question_id, kind, source, state, answer_id, answer_sha256,
          opened_seq, closed_seq, answered_by
        ) VALUES (?, ?, ?, ?, 'open', NULL, NULL, ?, NULL, NULL)`
      ).run(
        event.runId,
        String(p.questionId),
        String(p.kind ?? 'question'),
        String(p.source ?? 'provider'),
        event.seq
      )
      if (event.sessionKey) {
        db.prepare(
          'UPDATE orch_p_session SET pending_questions = pending_questions + 1, rev_seq = ? WHERE session_key = ?'
        ).run(event.seq, event.sessionKey)
      }
      return
    }

    case 'run.question_answered': {
      db.prepare(
        `UPDATE orch_p_interaction
         SET state = 'answered', answer_id = ?, answer_sha256 = ?, answered_by = ?
         WHERE run_id = ? AND question_id = ?`
      ).run(
        String(p.answerId ?? ''),
        String(p.answerSha256 ?? ''),
        String(p.answeredBy ?? event.actor),
        event.runId,
        String(p.questionId)
      )
      return
    }

    case 'run.question_closed': {
      const prev = db
        .prepare('SELECT state FROM orch_p_interaction WHERE run_id = ? AND question_id = ?')
        .get(event.runId, String(p.questionId)) as { state: string } | undefined
      db.prepare(
        "UPDATE orch_p_interaction SET state = 'closed', closed_seq = ? WHERE run_id = ? AND question_id = ?"
      ).run(event.seq, event.runId, String(p.questionId))
      if (event.sessionKey && prev && prev.state !== 'closed') {
        db.prepare(
          'UPDATE orch_p_session SET pending_questions = MAX(0, pending_questions - 1), rev_seq = ? WHERE session_key = ?'
        ).run(event.seq, event.sessionKey)
      }
      return
    }

    // D5: the checkpoint row carries the ref name; the git object itself is the evidence.
    case 'checkpoint.forgotten': {
      db.prepare('UPDATE orch_p_run SET checkpoint_ref = NULL, rev_seq = ? WHERE run_id = ? AND checkpoint_ref = ?')
        .run(event.seq, event.runId, p.ref as string)
      return
    }

    case 'checkpoint.captured': {
      db.prepare('UPDATE orch_p_run SET checkpoint_ref = ?, rev_seq = ? WHERE run_id = ?')
        .run(String(p.ref), event.seq, event.runId)
      return
    }

    case 'checkpoint.rollback_requested':
      // Nothing to project: the restore is an outbox effect, and its outcome is `run.rolled_back`.
      return

    case 'run.rolled_back': {
      db.prepare("UPDATE orch_p_run SET lifecycle = 'rolled_back', rolled_back_at = ?, terminal_seq = ?, cancel_reason = NULL, rev_seq = ? WHERE run_id = ?")
        .run(Number(p.rolledBackAt ?? event.at), event.seq, event.seq, event.runId)
      return
    }

    case 'run.transcript_referenced': {
      if (event.evidence?.length) {
        db.prepare(
          `UPDATE orch_p_turn SET evidence = (
            SELECT json_group_array(value) FROM (
              SELECT value FROM json_each(evidence) UNION SELECT value FROM json_each(?)
            )
          ), rev_seq = ? WHERE run_id = ?`
        ).run(canonicalJson(event.evidence), event.seq, event.runId)
      }
      return
    }
    case 'run.finalized': {
      if (typeof p.outputSeq === 'number') {
        db.prepare('UPDATE orch_p_run SET output_seq = ?, rev_seq = ? WHERE run_id = ?').run(
          p.outputSeq,
          event.seq,
          event.runId
        )
      }
      if (event.runId) {
        db.prepare(
          'UPDATE orch_p_turn SET content_ref = COALESCE(?, content_ref), rev_seq = ? WHERE run_id = ?'
        ).run((p.contentRef as string | null) ?? null, event.seq, event.runId)
        mergeTurnEvidence(db, event.runId, event.evidence)
        promoteLastRunOutcomeToExact(db, event.runId, event.evidence, event.seq)
      }
      return
    }

    case 'run.settled':
    case 'run.failed':
    case 'run.cancelled':
    case 'run.interrupted': {
      const lifecycle = event.type.slice(4)
      const outcomeJson = p.outcome ? canonicalJson(p.outcome) : null
      const settledAt = p.settledAt === undefined ? null : (p.settledAt as number | null)
      const recoveredAt = p.recoveredAt === undefined ? null : (p.recoveredAt as number | null)
      // Retention can prune the terminal event while the row remains, so readers must not rely on
      // the event log for the result version or the wake cancellation reason. Only a managed wake
      // keeps structural control tokens; an arbitrary cancellation reason is not copied onto the row.
      const cancelReason = event.type === 'run.cancelled' && typeof p.reason === 'string'
        ? normalizeManagedWakeCancelReason(p.reason)
        : null
      db.prepare(
        `UPDATE orch_p_run
         SET lifecycle = ?, settled_at = ?, recovered_at = ?, outcome = ?, app_run_id = COALESCE(app_run_id, ?),
             terminal_seq = ?, cancel_reason = CASE WHEN COALESCE(intent_command_id, '') GLOB ? THEN ? ELSE NULL END,
             rev_seq = ?
         WHERE run_id = ?`
      ).run(lifecycle, settledAt, recoveredAt, outcomeJson, typeof p.appRunId === 'string' ? p.appRunId : null, event.seq, `${DELEGATION_WAKE_COMMAND_PREFIX}*`, cancelReason, event.seq, event.runId)
      if (event.sessionKey) {
        const histFlag = p.historicalBackfill === true ? 1 : 0
        db.prepare(
          `UPDATE orch_p_session
           SET active_run_id = CASE WHEN active_run_id = ? THEN NULL ELSE active_run_id END,
               last_run_id = CASE WHEN ? = 1 AND last_run_id IS NOT NULL AND ? <= ts THEN last_run_id ELSE ? END,
               last_run_outcome = CASE WHEN ? = 1 AND last_run_id IS NOT NULL AND ? <= ts THEN last_run_outcome ELSE ? END,
               ts = MAX(ts, ?), rev_seq = ?
           WHERE session_key = ?`
        ).run(
          event.runId,
          histFlag,
          event.at,
          event.runId,
          histFlag,
          event.at,
          outcomeJson,
          event.at,
          event.seq,
          event.sessionKey
        )
      }
      if (event.runId) {
        db.prepare(
          `UPDATE orch_p_turn
           SET settled_at = ?, recovered_at = ?, outcome = COALESCE(?, outcome), rev_seq = ?
           WHERE run_id = ?`
        ).run(settledAt, recoveredAt, outcomeJson, event.seq, event.runId)
      }
      return
    }

    case 'turn.began': {
      db.prepare(
        `INSERT INTO orch_p_turn (
          session_key, ordinal, run_id, ordinal_origin, user_text_preview,
          delivery, outcome, started_at, settled_at, recovered_at,
          content_ref, evidence, rev_seq, author
        ) VALUES (?, ?, ?, ?, ?, 'pending', NULL, ?, NULL, NULL, NULL, NULL, ?, ?)`
      ).run(
        String(p.sessionKey),
        Number(p.ordinal),
        String(p.runId),
        String(p.ordinalOrigin ?? 'native'),
        (p.userTextPreview as string | null) ?? null,
        event.at,
        event.seq,
        String(p.author ?? 'unavailable')
      )
      return
    }

    // G6: the turn stays in the audit record; the marker is what makes every reader skip it.
    case 'turn.discarded': {
      db.prepare(
        `UPDATE orch_p_turn SET discarded_at = ?, rev_seq = ? WHERE run_id = ?`
      ).run(Number(p.discardedAt ?? event.at), event.seq, String(p.runId ?? event.runId))
      return
    }

    case 'turn.delivery': {
      db.prepare(
        `UPDATE orch_p_turn
         SET delivery = ?,
             outcome = COALESCE(?, outcome),
             settled_at = COALESCE(?, settled_at),
             rev_seq = ?
         WHERE run_id = ?`
      ).run(
        String(p.delivery),
        p.outcome ? canonicalJson(p.outcome) : null,
        p.settledAt === undefined ? null : (p.settledAt as number | null),
        event.seq,
        String(p.runId)
      )
      mergeTurnEvidence(db, String(p.runId), event.evidence)
      return
    }

    case 'session.created':
    case 'session.forked':
      upsertSessionRow(db, event, p)
      return

    case 'session.discovered': {
      // Verified transcript bytes that predate any projected turn are prior history.
      const transcript = p.transcript as Evidence<string> | undefined
      const priorHistory = transcript?.status === 'available' && transcript.quality === 'exact' && Boolean(transcript.value)
      db.prepare(
        `INSERT INTO orch_p_session (
          session_key, provider, profile, cwd, title, ts, legacy, rev_seq, created_by, catalog, conversation_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_key) DO UPDATE SET
          conversation_id = COALESCE(excluded.conversation_id, orch_p_session.conversation_id),
          -- A catalog row can name the Provider and Profile the run's own binding had not recorded yet.
          provider = COALESCE(excluded.provider, orch_p_session.provider),
          profile = COALESCE(excluded.profile, orch_p_session.profile),
          title = COALESCE(excluded.title, orch_p_session.title),
          ts = MAX(orch_p_session.ts, excluded.ts),
          catalog = COALESCE(excluded.catalog, orch_p_session.catalog),
          legacy = CASE WHEN excluded.legacy = 1 AND NOT EXISTS (
            SELECT 1 FROM orch_p_turn WHERE session_key = excluded.session_key
          ) THEN 1 ELSE orch_p_session.legacy END,
          rev_seq = excluded.rev_seq`
      ).run(
        String(p.sessionKey),
        (p.provider as string | null) ?? null,
        (p.profile as string | null) ?? null,
        (p.cwd as string | null) ?? null,
        (p.title as string | null) ?? null,
        event.at,
        priorHistory ? 1 : 0,
        event.seq,
        event.actor,
        p.catalog ? canonicalJson(p.catalog) : null,
        (p.conversationId as string | null) ?? null
      )
      projectSessionBinding(db, {
        sessionKey: String(p.sessionKey),
        provider: (p.provider as string | null) ?? null,
        profile: (p.profile as string | null) ?? null,
        cwd: (p.cwd as string | null) ?? null,
        catalog: p.catalog ?? null,
        at: event.at
      })
      if (p.display) {
        const display = p.display as Record<string, unknown>
        db.prepare(
          `UPDATE orch_p_session SET title = ?, pinned_at = ?, archived_at = ?,
             last_run_id = ?, last_run_outcome = ?
           WHERE session_key = ?`
        ).run(
          display.title,
          display.pinnedAt,
          display.archivedAt,
          display.lastRunId,
          display.lastRunOutcome ? canonicalJson(display.lastRunOutcome) : null,
          p.sessionKey
        )
      }
      return
    }

    case 'session.imported': {
      db.prepare(
        `INSERT INTO orch_p_session (
          session_key, conversation_id, provider, profile, cwd, title, ts,
          pinned_at, archived_at, last_run_id, last_run_outcome, active_run_id,
          pending_questions, legacy, rev_seq,
          parent_session_key, root_session_key, lineage, created_by, catalog
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 1, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_key) DO UPDATE SET
          conversation_id = COALESCE(excluded.conversation_id, orch_p_session.conversation_id),
          provider = COALESCE(excluded.provider, orch_p_session.provider),
          profile = COALESCE(excluded.profile, orch_p_session.profile),
          cwd = COALESCE(excluded.cwd, orch_p_session.cwd),
          title = excluded.title,
          ts = MAX(orch_p_session.ts, excluded.ts),
          pinned_at = excluded.pinned_at,
          archived_at = excluded.archived_at,
          last_run_id = COALESCE(excluded.last_run_id, orch_p_session.last_run_id),
          last_run_outcome = COALESCE(excluded.last_run_outcome, orch_p_session.last_run_outcome),
          catalog = COALESCE(excluded.catalog, orch_p_session.catalog),
          legacy = 1,
          rev_seq = excluded.rev_seq,
          parent_session_key = COALESCE(excluded.parent_session_key, orch_p_session.parent_session_key),
          root_session_key = COALESCE(excluded.root_session_key, orch_p_session.root_session_key),
          lineage = COALESCE(excluded.lineage, orch_p_session.lineage)`
      ).run(
        String(p.sessionKey),
        (p.conversationId as string | null) ?? null,
        (p.provider as string | null) ?? null,
        (p.profile as string | null) ?? null,
        (p.cwd as string | null) ?? null,
        (p.title as string | null) ?? null,
        Number(p.ts ?? event.at),
        (p.pinnedAt as number | null) ?? null,
        (p.archivedAt as number | null) ?? null,
        (p.lastRunId as string | null) ?? null,
        p.lastRunOutcome ? canonicalJson(p.lastRunOutcome) : null,
        event.seq,
        (p.parentSessionKey as string | null) ?? null,
        (p.rootSessionKey as string | null) ?? null,
        p.lineage ? canonicalJson(p.lineage) : null,
        event.actor,
        p.catalog ? canonicalJson(p.catalog) : null
      )
      projectSessionBinding(db, {
        sessionKey: String(p.sessionKey),
        provider: (p.provider as string | null) ?? null,
        profile: (p.profile as string | null) ?? null,
        cwd: (p.cwd as string | null) ?? null,
        catalog: p.catalog ?? null,
        at: event.at
      })
      return
    }

    case 'session.renamed':
      db.prepare('UPDATE orch_p_session SET title = ?, rev_seq = ? WHERE session_key = ?').run(
        String(p.title ?? ''),
        event.seq,
        event.sessionKey
      )
      return
    case 'session.pinned':
      db.prepare('UPDATE orch_p_session SET pinned_at = ?, rev_seq = ? WHERE session_key = ?').run(
        event.at,
        event.seq,
        event.sessionKey
      )
      return
    case 'session.unpinned':
      db.prepare('UPDATE orch_p_session SET pinned_at = NULL, rev_seq = ? WHERE session_key = ?').run(
        event.seq,
        event.sessionKey
      )
      return
    case 'session.archived':
      db.prepare('UPDATE orch_p_session SET archived_at = ?, pinned_at = NULL, rev_seq = ? WHERE session_key = ?').run(
        event.at,
        event.seq,
        event.sessionKey
      )
      return
    case 'session.restored':
      db.prepare('UPDATE orch_p_session SET archived_at = NULL, rev_seq = ? WHERE session_key = ?').run(
        event.seq,
        event.sessionKey
      )
      return
    case 'session.withdrawn':
      db.prepare('DELETE FROM orch_p_session WHERE session_key = ?').run(event.sessionKey)
      return
    case 'session.deleted':
      if (event.sessionKey) {
        db.prepare('DELETE FROM orch_p_interaction WHERE run_id IN (SELECT run_id FROM orch_p_run WHERE session_key = ?)').run(event.sessionKey)
        db.prepare('DELETE FROM orch_p_turn WHERE session_key = ?').run(event.sessionKey)
        db.prepare('DELETE FROM orch_p_run WHERE session_key = ?').run(event.sessionKey)
        db.prepare('DELETE FROM orch_p_session WHERE session_key = ?').run(event.sessionKey)
      }
      return
    case 'run.session_bound':
      if (event.runId) {
        const sessionKey = event.sessionKey
        const appRunId = typeof p.appRunId === 'string' ? p.appRunId : null
        if (sessionKey || appRunId) {
          db.prepare(`UPDATE orch_p_run SET session_key = COALESCE(?, session_key),
            app_run_id = COALESCE(app_run_id, ?), rev_seq = ? WHERE run_id = ?`).run(
            sessionKey, appRunId, event.seq, event.runId
          )
        }
        if (sessionKey) ensureSessionForRun(db, event, p)
        if (sessionKey && p.attachNative === true && typeof p.nativeSessionId === 'string') {
          db.prepare(
            `UPDATE orch_p_session SET catalog = json_set(COALESCE(catalog, '{}'), '$.nativeSessionId', ?), rev_seq = ?
             WHERE session_key = ? AND json_extract(catalog, '$.nativeSessionId') IS NULL`
          ).run(p.nativeSessionId, event.seq, sessionKey)
          projectSessionBinding(db, {
            sessionKey, provider: typeof p.provider === 'string' ? p.provider : null,
            profile: typeof p.profile === 'string' ? p.profile : null, cwd: event.cwd ?? null,
            catalog: { nativeSessionId: p.nativeSessionId }, at: event.at,
            ...(typeof p.legacyRotomFrom === 'string' ? { legacyRotomFrom: p.legacyRotomFrom } : {})
          })
        }
      }
      return
    case 'run.content_gap': {
      // A3: the run's content coverage is partial. Recorded here so the reader can tell, and so
      // `run.finalized` cannot promote a run whose output was never captured to `exact`.
      const reason = typeof p.reason === 'string' ? p.reason : 'output_capture_failed'
      db.prepare('UPDATE orch_p_run SET content_gap_reason = ?, rev_seq = ? WHERE run_id = ?').run(
        reason,
        event.seq,
        event.runId
      )
      return
    }
    case 'delegation.consumed':
      // Consumption is recorded in the event and its command receipt; no run row changes.
      return
    case 'run.provider_settled':
    case 'effect.voided':
    case 'host.started':
      return
  }
}
