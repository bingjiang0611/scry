/**
 * The statements that turn a current orchestration database back into a v5 one, so a test can reopen it
 * and drive every later migration for real. Each later migration that adds a column drops it here; a
 * column that is forgotten makes the upgrade fail loudly with `duplicate column name` rather than
 * passing on a database that was never downgraded.
 */
import assert from 'node:assert/strict'
import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { upsertTraceArchiveTurn } from '../main/transcript-archive'
import type { EventSink } from '../host-runtime/orchestration/event-sink'

export const ORCHESTRATION_V5_DOWNGRADE = `
  DROP TABLE IF EXISTS orch_binding;
  DROP TABLE IF EXISTS orch_provider_session;
  DROP INDEX IF EXISTS idx_orch_p_run_queue;
  ALTER TABLE orch_p_run DROP COLUMN queue_position;
  ALTER TABLE orch_p_run DROP COLUMN queue_held;
  ALTER TABLE orch_p_run DROP COLUMN checkpoint_ref;
  ALTER TABLE orch_p_run DROP COLUMN rolled_back_at;
  ALTER TABLE orch_p_run DROP COLUMN content_gap_reason;
  ALTER TABLE orch_p_run DROP COLUMN queue_steer_state;
  ALTER TABLE orch_p_run DROP COLUMN queue_steer_evidence;
  ALTER TABLE orch_p_turn DROP COLUMN discarded_at;
  DROP TABLE IF EXISTS orch_handoff_cursor;
  DROP INDEX IF EXISTS idx_orch_p_delegation_parent_run;
  DROP INDEX IF EXISTS idx_orch_p_delegation_child;
  DROP TABLE IF EXISTS orch_p_delegation;
  DROP INDEX IF EXISTS idx_orch_outbox_fifo;
  DROP INDEX IF EXISTS idx_orch_outbox_available;
  ALTER TABLE orch_p_run DROP COLUMN intent_command_id;
  ALTER TABLE orch_p_run DROP COLUMN intent_at;
  ALTER TABLE orch_p_run DROP COLUMN intent_detail_sha256;
  ALTER TABLE orch_outbox DROP COLUMN session_key;
  ALTER TABLE orch_outbox DROP COLUMN available_at;
  ALTER TABLE orch_p_run DROP COLUMN permission_mode;
  DROP INDEX IF EXISTS idx_orch_grant_pair;
  DROP TABLE IF EXISTS orch_p_message_request;
  DROP TABLE IF EXISTS orch_p_messaging_disabled;
  DROP TABLE IF EXISTS orch_p_session_message_counter;
  DROP TABLE IF EXISTS orch_p_session_message_grant;
  ALTER TABLE orch_p_run DROP COLUMN hop;
  ALTER TABLE orch_p_run DROP COLUMN grant_id;
  ALTER TABLE orch_p_run DROP COLUMN model_id;
  ALTER TABLE orch_p_run DROP COLUMN model_provider_id;
  ALTER TABLE orch_p_run DROP COLUMN effort;
  ALTER TABLE orch_p_run DROP COLUMN delegation_refs;
  ALTER TABLE orch_p_run DROP COLUMN terminal_seq;
  ALTER TABLE orch_p_run DROP COLUMN cancel_reason;
`
/** A profile-owned session whose only turn exists in the transcript archive, not in the projection. */
export function ownedArchive(root: string, sessionId: string): {
  cwd: string; userDataDir: string; homeDir: string; sessionId: string
} {
  const userDataDir = join(root, 'userData')
  mkdirSync(join(root, '已归属项目'))
  const cwd = realpathSync(join(root, '已归属项目'))
  assert(upsertTraceArchiveTurn({
    cwd, sessionId, providerId: 'claude', runtimeProvider: 'claude_sdk', userDataDir,
    turn: { runId: 'run-owned', userText: '归档里的一句话', items: [], done: true }
  }))
  return { cwd, userDataDir, homeDir: join(root, 'home'), sessionId }
}

/** How many sessions the projection mirrors for one native id; two would be one session too many. */
export function countProjected(sink: EventSink, sessionId: string): number {
  return (sink.handle.db.prepare(
    `SELECT COUNT(*) AS count FROM orch_p_session WHERE json_extract(catalog, '$.nativeSessionId') = ?`
  ).get(sessionId) as { count: number }).count
}
