import type Database from 'better-sqlite3'
import type { OrchestrationEventRow } from './types'

/** A queue request can arrive after the previous run ended and skip run.queued. */
export function claimSessionRun(db: Database.Database, event: OrchestrationEventRow): void {
  if (!event.sessionKey || !event.runId) return
  db.prepare(
    `UPDATE orch_p_session SET active_run_id = ?, rev_seq = ?
      WHERE session_key = ? AND active_run_id IS NULL
        AND EXISTS (SELECT 1 FROM orch_p_run
          WHERE run_id = ? AND session_key = orch_p_session.session_key
            AND lifecycle IN ('recorded', 'queued', 'admitted'))`
  ).run(event.runId, event.seq, event.sessionKey, event.runId)
}

/**
 * The session row a run's own first event guarantees: a run that arrives before any
 * `session.created` still has a session to belong to, and its `active_run_id` is the run the host
 * would point a steer at.
 */
export function ensureSessionForRun(db: Database.Database, event: OrchestrationEventRow, p: Record<string, unknown>): void {
  if (!event.sessionKey) return
  const isHistorical = p.historicalBackfill === true
  const histFlag = isHistorical ? 1 : 0
  // D1: a queued claim waits for the session's run to end; it is not that run. Marking it active
  // made a steer ask the queue entry to steer itself, and hid the live run from the host.
  const activeRunId = p.claimMode === 'queued' ? null : event.runId
  db.prepare(
    `INSERT INTO orch_p_session (
      session_key, provider, profile, cwd, ts, last_run_id, active_run_id, rev_seq, created_by
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_key) DO UPDATE SET
      provider = CASE WHEN ? = 1 THEN COALESCE(orch_p_session.provider, excluded.provider) ELSE COALESCE(excluded.provider, orch_p_session.provider) END,
      profile = CASE WHEN ? = 1 THEN COALESCE(orch_p_session.profile, excluded.profile) ELSE COALESCE(excluded.profile, orch_p_session.profile) END,
      cwd = CASE WHEN ? = 1 THEN COALESCE(orch_p_session.cwd, excluded.cwd) ELSE COALESCE(excluded.cwd, orch_p_session.cwd) END,
      ts = MAX(orch_p_session.ts, excluded.ts),
      last_run_id = CASE WHEN ? = 1 AND orch_p_session.last_run_id IS NOT NULL AND excluded.ts <= orch_p_session.ts THEN orch_p_session.last_run_id ELSE excluded.last_run_id END,
      active_run_id = CASE WHEN ? = 1 THEN orch_p_session.active_run_id
        ELSE COALESCE(orch_p_session.active_run_id, excluded.active_run_id) END,
      rev_seq = excluded.rev_seq`
  ).run(
    event.sessionKey,
    (p.provider as string | null) ?? null,
    (p.profile as string | null) ?? null,
    event.cwd,
    event.at,
    event.runId,
    isHistorical ? null : activeRunId,
    event.seq,
    event.actor,
    histFlag,
    histFlag,
    histFlag,
    histFlag,
    histFlag
  )
}
