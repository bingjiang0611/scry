export const ORCHESTRATION_SCHEMA_VERSION = 31
export const ORCHESTRATION_PROJECTION_SCHEMA_VERSION = 6

import { DELEGATION_WAKE_COMMAND_PREFIX } from './run-metadata'
import { ORCH_DDL_V1 } from './schema-base'
import { ORCH_DDL_V23, ORCH_DDL_V24, ORCH_DDL_V25, ORCH_DDL_V30 } from './schema-session-messaging'

export { ORCH_DDL_V1 } from './schema-base'
export { ORCH_DDL_V23, ORCH_DDL_V24, ORCH_DDL_V25, ORCH_DDL_V30 } from './schema-session-messaging'

export const ORCH_DDL_V2: readonly string[] = [
  `CREATE TABLE orch_p_run_v2 (
    run_id TEXT PRIMARY KEY,
    session_key TEXT,
    owner_actor TEXT NOT NULL,
    scope TEXT NOT NULL,
    origin TEXT NOT NULL,
    provider TEXT,
    profile TEXT,
    cwd TEXT,
    prompt_preview TEXT,
    lifecycle TEXT NOT NULL,
    stop_state TEXT,
    output_seq INTEGER,
    intent_seq INTEGER NOT NULL,
    body TEXT,
    settled_at INTEGER,
    recovered_at INTEGER,
    outcome TEXT,
    rev_seq INTEGER NOT NULL,
    parent_run_id TEXT
  )`,
  `INSERT INTO orch_p_run_v2 (
    run_id, session_key, owner_actor, scope, origin, provider, profile, cwd,
    prompt_preview, lifecycle, stop_state, output_seq, intent_seq, body,
    settled_at, recovered_at, outcome, rev_seq, parent_run_id
  ) SELECT
    run_id, session_key, owner_actor, scope, origin, provider, profile, cwd,
    prompt_preview, lifecycle, stop_state,
    CASE WHEN output_seq = 0 THEN NULL ELSE output_seq END,
    intent_seq, body,
    settled_at, recovered_at, outcome, rev_seq, parent_run_id
  FROM orch_p_run`,
  `DROP TABLE orch_p_run`,
  `ALTER TABLE orch_p_run_v2 RENAME TO orch_p_run`,
  `CREATE INDEX IF NOT EXISTS idx_orch_p_run_lifecycle ON orch_p_run(lifecycle)`,
  `CREATE INDEX IF NOT EXISTS idx_orch_p_run_parent ON orch_p_run(parent_run_id)`,
  `CREATE INDEX IF NOT EXISTS idx_orch_p_run_origin_lifecycle ON orch_p_run(origin, lifecycle)`
]

export const ORCH_DDL_V3: readonly string[] = [
  'ALTER TABLE orch_p_session ADD COLUMN catalog TEXT',
  "UPDATE orch_meta SET value = '2' WHERE key = 'projection_schema_version'",
  "UPDATE orch_meta SET value = '' WHERE key = 'legacy_catalog_sha256'"
]

export const ORCH_DDL_V4: readonly string[] = [
  `CREATE TABLE orch_body_erase (
    session_key TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    PRIMARY KEY (session_key, sha256)
  )`,
  `CREATE INDEX idx_orch_event_deleted_native
   ON orch_event(json_extract(payload, '$.nativeIdentity')) WHERE type = 'session.deleted'`,
  `CREATE INDEX idx_orch_event_deleted_native_source
   ON orch_event(json_extract(payload, '$.nativeSource')) WHERE type = 'session.deleted'`
]

export const ORCH_DDL_V5: readonly string[] = [
  'ALTER TABLE orch_p_run ADD COLUMN app_run_id TEXT',
  "UPDATE orch_meta SET value = '3' WHERE key = 'projection_schema_version'"
]

const ORCH_DDL_V6: readonly string[] = [
  // Restore prior-history flags from discoveries of the current session generation.
  // Already written turn ordinals and subscriber revisions remain immutable.
  `UPDATE orch_p_session SET legacy = 1
   WHERE legacy = 0 AND EXISTS (
     SELECT 1 FROM orch_event AS discovery
     WHERE discovery.session_key = orch_p_session.session_key AND discovery.type = 'session.discovered'
       AND json_extract(discovery.payload, '$.transcript.status') = 'available'
       AND json_extract(discovery.payload, '$.transcript.quality') = 'exact'
       AND length(json_extract(discovery.payload, '$.transcript.value')) > 0
       AND NOT EXISTS (
         SELECT 1 FROM orch_event AS retired WHERE retired.session_key = discovery.session_key
           AND retired.seq > discovery.seq AND retired.type IN ('session.deleted', 'session.withdrawn')
       )
       AND NOT EXISTS (
         SELECT 1 FROM orch_event AS turn WHERE turn.session_key = discovery.session_key
           AND turn.seq < discovery.seq AND turn.type = 'turn.began'
           AND turn.seq > COALESCE((
             SELECT MAX(previous.seq) FROM orch_event AS previous WHERE previous.session_key = discovery.session_key
               AND previous.seq < discovery.seq AND previous.type IN ('session.deleted', 'session.withdrawn')
           ), 0)
       )
       AND NOT EXISTS (
         SELECT 1 FROM orch_p_turn AS projected
         LEFT JOIN orch_p_run AS run ON run.run_id = projected.run_id
         WHERE projected.session_key = discovery.session_key
           AND (projected.rev_seq < discovery.seq OR (run.intent_seq < discovery.seq AND NOT EXISTS (
             SELECT 1 FROM orch_event AS began WHERE began.run_id = projected.run_id AND began.type = 'turn.began'
           )))
       )
   )`,
  // Compaction can erase the discovery event but retains the scanner's verified frontier.
  // Only use it for a session with no projected turns, where their order cannot be ambiguous.
  `UPDATE orch_p_session SET legacy = 1
   WHERE legacy = 0
     AND NOT EXISTS (SELECT 1 FROM orch_p_turn WHERE session_key = orch_p_session.session_key)
     AND EXISTS (
       SELECT 1 FROM orch_meta AS frontier
       WHERE frontier.key = 'catalog_transcript:' || orch_p_session.session_key
         AND CASE WHEN json_valid(frontier.value) THEN
           json_extract(frontier.value, '$.source.provider') = orch_p_session.provider
           AND json_extract(frontier.value, '$.source.nativeSessionId') =
             COALESCE(json_extract(orch_p_session.catalog, '$.nativeSessionId'), orch_p_session.session_key)
           AND json_extract(frontier.value, '$.extent.size') > 0
           AND json_extract(frontier.value, '$.reference') LIKE 'transcript:%#bytes=%,sha256=%'
         ELSE FALSE END
     )`,
  "UPDATE orch_meta SET value = '4' WHERE key = 'projection_schema_version'"
]

/**
 * B3: native identity bindings and their tombstones move out of `orch_event`.
 * `UNIQUE(provider, profile, cwd, native_id)` makes a second key impossible, and a binding is
 * never reassigned after deletion, so a pruned event log can no longer resurrect a deleted session.
 */
const ORCH_DDL_V7: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS orch_binding (
    provider TEXT NOT NULL,
    profile TEXT NOT NULL DEFAULT '',
    cwd TEXT NOT NULL DEFAULT '',
    native_id TEXT NOT NULL,
    session_key TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    deleted_at INTEGER,
    delete_epoch INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (provider, profile, cwd, native_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_orch_binding_deleted ON orch_binding(deleted_at, session_key)`,
  // Backfill from projections that already carry a catalog identity.
  `INSERT OR IGNORE INTO orch_binding (provider, profile, cwd, native_id, session_key, created_at)
   SELECT COALESCE(provider, 'legacy_unknown'), COALESCE(profile, ''), COALESCE(cwd, ''),
          json_extract(catalog, '$.nativeSessionId'), session_key, ts
   FROM orch_p_session
   WHERE json_extract(catalog, '$.nativeSessionId') IS NOT NULL`,
  // Backfill tombstones from retired sessions still present in the event log.
  `UPDATE orch_binding SET deleted_at = (
     SELECT MAX(retiring.at) FROM orch_event AS retiring
     WHERE retiring.type IN ('session.deleted', 'session.withdrawn')
       AND retiring.session_key = orch_binding.session_key
   )
   WHERE deleted_at IS NULL AND EXISTS (
     SELECT 1 FROM orch_event AS retiring
     WHERE retiring.type IN ('session.deleted', 'session.withdrawn')
       AND retiring.session_key = orch_binding.session_key
   )`,
  "UPDATE orch_meta SET value = '5' WHERE key = 'projection_schema_version'"
]

/**
 * B2: dispatch-ledger metadata was read back out of `run.intent_recorded` events, which made the
 * event log a durable index that pruning could never touch. It now lives on the run projection.
 */
const ORCH_DDL_V8: readonly string[] = [
  'ALTER TABLE orch_p_run ADD COLUMN intent_command_id TEXT',
  'ALTER TABLE orch_p_run ADD COLUMN intent_at INTEGER',
  'ALTER TABLE orch_p_run ADD COLUMN intent_detail_sha256 TEXT',
  `UPDATE orch_p_run SET
     intent_command_id = (SELECT command_id FROM orch_event WHERE type = 'run.intent_recorded' AND run_id = orch_p_run.run_id),
     intent_at = (SELECT at FROM orch_event WHERE type = 'run.intent_recorded' AND run_id = orch_p_run.run_id),
     intent_detail_sha256 = (
       SELECT json_extract(payload, '$.intentDetailSha256') FROM orch_event
       WHERE type = 'run.intent_recorded' AND run_id = orch_p_run.run_id
         AND json_extract(payload, '$.intentDetailSha256') IS NOT NULL
     )`,
  "UPDATE orch_meta SET value = '6' WHERE key = 'projection_schema_version'"
]

/** B1: the outbox needs its own session key to enforce per-session FIFO without reading the log. */
const ORCH_DDL_V9: readonly string[] = [
  'ALTER TABLE orch_outbox ADD COLUMN session_key TEXT',
  // A malformed payload must not abort the migration: `json_extract` throws on invalid JSON, so the
  // value is only read when the document parses and the run projection supplies the key otherwise.
  `UPDATE orch_outbox SET session_key = COALESCE(
     CASE WHEN json_valid(payload) THEN json_extract(payload, '$.sessionKey') END,
     (SELECT r.session_key FROM orch_p_run r WHERE r.run_id = orch_outbox.run_id)
   )`,
  'CREATE INDEX IF NOT EXISTS idx_orch_outbox_fifo ON orch_outbox(session_key, state, causation_seq, effect_id)'
]

/**
 * C1: which Provider sessions are open, and why they were released. The App can only claim a
 * session was reused or released if this row exists, so the reason is a stored fact rather than a
 * log line. Rows are never pruned: one row per opened session is the audit trail.
 */
const ORCH_DDL_V10: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS orch_provider_session (
     key TEXT PRIMARY KEY,
     provider TEXT NOT NULL,
     session_key TEXT,
     native_session_id TEXT,
     opened_at INTEGER NOT NULL,
     last_used_at INTEGER NOT NULL,
     released_at INTEGER,
     release_reason TEXT
   )`,
  'CREATE INDEX IF NOT EXISTS idx_orch_provider_session_released ON orch_provider_session(released_at)'
]

/**
 * D1: the prompt queue lives on the host, not in a renderer's `useState`. Position and the held
 * flag are projection columns so a restart or a second device reads the same queue.
 */
const ORCH_DDL_V11: readonly string[] = [
  'ALTER TABLE orch_p_run ADD COLUMN queue_position INTEGER',
  'ALTER TABLE orch_p_run ADD COLUMN queue_held INTEGER NOT NULL DEFAULT 0',
  'CREATE INDEX IF NOT EXISTS idx_orch_p_run_queue ON orch_p_run(session_key, queue_held, queue_position)'
]

/**
 * D5: checkpoints are git refs, so the host stores the ref name and the tree it points at, plus
 * when a run was rolled back. The columns are projections of recorded events, never the evidence.
 */
const ORCH_DDL_V12: readonly string[] = [
  'ALTER TABLE orch_p_run ADD COLUMN checkpoint_ref TEXT',
  'ALTER TABLE orch_p_run ADD COLUMN rolled_back_at INTEGER'
]

/**
 * C4: a usage limit the Provider named a reset time for becomes a pending item, so the resume is a
 * stored fact rather than a timer that dies with the process. `resumed_at` records the one resume,
 * and a null reset time means the item can never be resumed automatically.
 */
const ORCH_DDL_V13: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS orch_usage_limit (
    session_key TEXT NOT NULL,
    reset_at INTEGER,
    provider TEXT NOT NULL,
    profile TEXT,
    cwd TEXT NOT NULL,
    prompt TEXT NOT NULL,
    source TEXT,
    window TEXT,
    recorded_at INTEGER NOT NULL,
    resumed_at INTEGER,
    PRIMARY KEY (session_key, recorded_at)
  )`,
  'CREATE INDEX IF NOT EXISTS idx_orch_usage_limit_due ON orch_usage_limit(resumed_at, reset_at)'
]

/**
 * R1: when a claim may be retried. Without this column a deferred or retried row stays the global
 * head of the queue, so it is claimed, deferred and reclaimed in a tight loop and every other
 * session waits behind it.
 */
const ORCH_DDL_V14: readonly string[] = [
  'ALTER TABLE orch_outbox ADD COLUMN available_at INTEGER',
  'CREATE INDEX IF NOT EXISTS idx_orch_outbox_available ON orch_outbox(state, available_at)'
]

/**
 * A3: a run whose output capture failed is a stored fact. The App reports the gap while the run is
 * live; without a column the projection dropped `run.content_gap` and `run.finalized` then promoted
 * the session outcome to `exact` for a run whose content is only partial.
 */
const ORCH_DDL_V15: readonly string[] = [
  'ALTER TABLE orch_p_run ADD COLUMN content_gap_reason TEXT'
]

/**
 * F: how much of a conversation a Provider session was already given. Keyed by the identity the
 * production write path can actually name — Provider plus native session id — because
 * `orch_provider_session.session_key` is never filled in. A missing row means no cursor: the handoff
 * hands over the whole visible history, as it did before F.
 */
const ORCH_DDL_V16: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS orch_handoff_cursor (
     provider TEXT NOT NULL,
     native_session_id TEXT NOT NULL,
     session_key TEXT,
     synced_through_ordinal INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (provider, native_session_id)
   )`
]

/**
 * D1: a queued entry that is being steered is held under its own state, so the queue can show
 * "插话中" / "回执未知" and the dispatcher can refuse it while the live run decides.
 */
const ORCH_DDL_V17: readonly string[] = [
  'ALTER TABLE orch_p_run ADD COLUMN queue_steer_state TEXT'
]

/**
 * D1: the state says whether the entry may dispatch; the evidence says what the Provider answered
 * and why. Keeping the receipt here is what lets the panel show the host's own reason instead of
 * remembering one in the window.
 */
const ORCH_DDL_V18: readonly string[] = [
  'ALTER TABLE orch_p_run ADD COLUMN queue_steer_evidence TEXT'
]

/**
 * G1: the generation an open was assigned. A release that names an older generation belongs to the
 * session this key replaced, so it must not mark the successor released.
 */
const ORCH_DDL_V19: readonly string[] = [
  'ALTER TABLE orch_provider_session ADD COLUMN generation INTEGER NOT NULL DEFAULT 0'
]

/**
 * 空号：曾预留给 W28-C，B 先发布后不能再用，见 V22。
 *
 * B shipped first, so every database main opened is already at user_version 21 and a
 * statement in this slot would never run again; `discarded_at` is added by V22.
 */
const ORCH_DDL_V20: readonly string[] = []

/**
 * C4: a conversation can own more than one native session. The old identity is kept, because a
 * scan of its transcript must still resolve to the same conversation and a delete must tombstone
 * it; `is_current` names the one the host resumes. Removing the unique key is what lets the rows
 * coexist, and `PRIMARY KEY (provider, profile, cwd, native_id)` still keeps one identity to one
 * conversation.
 */
const ORCH_DDL_V21: readonly string[] = [
  `CREATE TABLE orch_binding_v21 (
    provider TEXT NOT NULL,
    profile TEXT NOT NULL DEFAULT '',
    cwd TEXT NOT NULL DEFAULT '',
    native_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    is_current INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    deleted_at INTEGER,
    delete_epoch INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (provider, profile, cwd, native_id)
  )`,
  `INSERT INTO orch_binding_v21 (provider, profile, cwd, native_id, session_key, is_current, created_at, deleted_at, delete_epoch)
   SELECT provider, profile, cwd, native_id, session_key, 1, created_at, deleted_at, delete_epoch FROM orch_binding`,
  'DROP TABLE orch_binding',
  'ALTER TABLE orch_binding_v21 RENAME TO orch_binding',
  'CREATE INDEX IF NOT EXISTS idx_orch_binding_deleted ON orch_binding(deleted_at, session_key)',
  'CREATE INDEX IF NOT EXISTS idx_orch_binding_session ON orch_binding(session_key)',
  'CREATE INDEX IF NOT EXISTS idx_orch_binding_current ON orch_binding(session_key, is_current)'
]

/**
 * G6: a discarded turn is not deleted — the audit record stays, and every reader skips it. The
 * column is the only place a reader can learn that, so it is projected from `turn.discarded`
 * instead of being copied into each list.
 */
const ORCH_DDL_V22: readonly string[] = [
  'ALTER TABLE orch_p_turn ADD COLUMN discarded_at INTEGER'
]

/**
 * W34: the handoff cursor is a per-binding fact. Provider plus native session id is not an identity:
 * the same Provider can run the same native id under two Agent Profiles or two working directories,
 * and a shared row let the larger ordinal win and told the other identity it had already received
 * turns it never got. The key is normalized non-empty because SQLite treats NULLs as distinct in a
 * unique key, which would allow a second "no profile" row. Existing rows are carried over only when
 * one current binding proves their ownership; an unprovable row is dropped, because no cursor hands
 * over the whole visible history while a guessed one would silently skip a turn.
 */
const ORCH_DDL_V26: readonly string[] = [
  `CREATE TABLE orch_handoff_cursor_v26 (
     provider TEXT NOT NULL,
     profile TEXT NOT NULL DEFAULT '',
     cwd TEXT NOT NULL DEFAULT '',
     native_session_id TEXT NOT NULL,
     session_key TEXT,
     synced_through_ordinal INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (provider, profile, cwd, native_session_id)
   )`,
  `INSERT INTO orch_handoff_cursor_v26 (provider, profile, cwd, native_session_id, session_key, synced_through_ordinal, updated_at)
   SELECT cursor.provider, binding.profile, binding.cwd, cursor.native_session_id, cursor.session_key,
          cursor.synced_through_ordinal, cursor.updated_at
   FROM orch_handoff_cursor AS cursor
   JOIN orch_binding AS binding
     ON binding.session_key = cursor.session_key AND binding.provider = cursor.provider
    AND binding.is_current = 1 AND binding.deleted_at IS NULL
   WHERE cursor.session_key IS NOT NULL
     AND (SELECT COUNT(*) FROM orch_binding AS owned
          WHERE owned.session_key = cursor.session_key AND owned.provider = cursor.provider
            AND owned.is_current = 1 AND owned.deleted_at IS NULL) = 1`,
  'DROP TABLE orch_handoff_cursor',
  'ALTER TABLE orch_handoff_cursor_v26 RENAME TO orch_handoff_cursor'
]


/**
 * Scheme C (Rotom delegated sessions): one durable row per accepted delegation. Acceptance records
 * the reserved child session/run identity and target while no session row exists yet; the host
 * creation effect advances the stage. The task body stays in the orchestration body store so it is
 * only read by the managed first dispatch, never copied into list previews.
 */
const ORCH_DDL_V27: readonly string[] = [
  `CREATE TABLE orch_p_delegation (
    delegation_id TEXT PRIMARY KEY,
    parent_session_key TEXT NOT NULL,
    parent_run_id TEXT NOT NULL,
    caller_actor TEXT NOT NULL,
    client_request_id TEXT NOT NULL,
    intent_sha256 TEXT NOT NULL,
    child_session_key TEXT NOT NULL UNIQUE,
    first_run_id TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    task_sha256 TEXT NOT NULL,
    target_provider TEXT NOT NULL,
    target_profile TEXT,
    target_runtime_provider TEXT,
    target_model_id TEXT,
    target_model_provider_id TEXT,
    target_effort TEXT,
    permission_mode TEXT NOT NULL,
    caller_permission_mode TEXT NOT NULL,
    target_cwd TEXT NOT NULL,
    workspace_key TEXT NOT NULL,
    hop INTEGER NOT NULL,
    stage TEXT NOT NULL,
    grant_id TEXT,
    accepted_at INTEGER NOT NULL,
    ready_at INTEGER,
    failure_reason TEXT,
    UNIQUE(parent_session_key, client_request_id)
  )`,
  'CREATE INDEX IF NOT EXISTS idx_orch_p_delegation_parent_run ON orch_p_delegation(parent_run_id)',
  'CREATE INDEX IF NOT EXISTS idx_orch_p_delegation_child ON orch_p_delegation(child_session_key)'
]

/**
 * Minimal structural metadata the delegation readers need after retention clears inline bodies:
 * the selected model/effort for same-profile inheritance, and the ref keys of a managed wake.
 * Both are projected from the recording event and never hold prompt or result text.
 */
const ORCH_DDL_V28: readonly string[] = [
  'ALTER TABLE orch_p_run ADD COLUMN model_id TEXT',
  'ALTER TABLE orch_p_run ADD COLUMN model_provider_id TEXT',
  'ALTER TABLE orch_p_run ADD COLUMN effort TEXT',
  'ALTER TABLE orch_p_run ADD COLUMN delegation_refs TEXT'
]

/**
 * The only cancellation reasons a managed wake's coverage reader interprets. Everything else is
 * arbitrary text (user input or provider diagnostics) and must not outlive the pruned event row.
 */
const WAKE_CANCEL_EXACT_REASONS = [
  'delegation_wake_merged',
  'delegation_wake_recheck_failed',
  'delegation_revoked',
  'delegation_taken_over',
  'delegation_notice_withdrawn'
] as const
const WAKE_CANCEL_TASK_LIST_PREFIXES = [
  'delegation_cancelled',
  'delegation_revoked',
  'delegation_taken_over'
] as const
const WAKE_CANCEL_REF_LIST_PREFIXES = [
  'delegation_wake_merged',
  'delegation_notice_consumed',
  'delegation_result_consumed',
  'delegation_notice_withdrawn'
] as const
const WAKE_CANCEL_MAX_CHARS = 4096
const WAKE_CANCEL_TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/
const WAKE_CANCEL_REF_KEY = /^(?:result|question|message):[A-Za-z0-9._~!*'()+\-]{1,512}@[A-Za-z0-9._:@%~!*'()+\-]{1,512}$/

/**
 * Keeps only the structural control tokens a managed wake's coverage reader needs. Any arbitrary
 * cancellation reason returns null; the caller stores it only on a managed wake row.
 */
export function normalizeManagedWakeCancelReason(reason: unknown): string | null {
  if (typeof reason !== 'string' || reason.length === 0 || reason.length > WAKE_CANCEL_MAX_CHARS) return null
  if ((WAKE_CANCEL_EXACT_REASONS as readonly string[]).includes(reason)) return reason
  const colon = reason.indexOf(':')
  if (colon <= 0) return null
  const kind = reason.slice(0, colon)
  const tail = reason.slice(colon + 1)
  if (!tail) return null
  if ((WAKE_CANCEL_TASK_LIST_PREFIXES as readonly string[]).includes(kind)) {
    const ids = tail.split(',')
    if (!ids.every((id) => WAKE_CANCEL_TASK_ID.test(id))) return null
    return `${kind}:${ids.join(',')}`
  }
  if ((WAKE_CANCEL_REF_LIST_PREFIXES as readonly string[]).includes(kind)) {
    const keys = tail.split(',')
    if (!keys.every((key) => WAKE_CANCEL_REF_KEY.test(key))) return null
    return `${kind}:${keys.join(',')}`
  }
  return null
}

function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

export const ORCH_WAKE_CANCEL_REASON_SQL_FUNCTION = 'orch_normalize_wake_cancel_reason'

/** SQL hook for normalizeManagedWakeCancelReason, so migrations reuse the runtime validator. */
function wakeCancelReasonSql(reasonExpr: string): string {
  return `${ORCH_WAKE_CANCEL_REASON_SQL_FUNCTION}(${reasonExpr})`
}

/**
 * Scheme C delivery consistency: terminal event seq and managed-wake cancellation control fields
 * survive event retention. Wake coverage decides whether refs are still pending from the
 * cancellation reason, so losing it when run.cancelled is pruned would mark undelivered refs
 * covered. Only the structural control tokens of a managed wake are kept; arbitrary cancellation
 * text is not copied out of the event row and must not outlive its retention window. A malformed
 * payload has no readable reason and leaves the fields empty instead of aborting the upgrade.
 */
const ORCH_DDL_V29: readonly string[] = [
  'ALTER TABLE orch_p_run ADD COLUMN terminal_seq INTEGER',
  'ALTER TABLE orch_p_run ADD COLUMN cancel_reason TEXT',
  `UPDATE orch_p_run
      SET terminal_seq = (
            SELECT MAX(e.seq) FROM orch_event e
             WHERE e.run_id = orch_p_run.run_id
               AND e.type IN ('run.settled', 'run.failed', 'run.cancelled', 'run.interrupted', 'run.rolled_back')
          ),
          cancel_reason = CASE
            WHEN COALESCE(intent_command_id, '') GLOB ${sqlLiteral(`${DELEGATION_WAKE_COMMAND_PREFIX}*`)} THEN (
              SELECT ${wakeCancelReasonSql("CASE WHEN json_valid(e.payload) THEN json_extract(e.payload, '$.reason') END")}
                FROM orch_event e
               WHERE e.run_id = orch_p_run.run_id AND e.type = 'run.cancelled'
               ORDER BY e.seq DESC LIMIT 1
            )
            ELSE NULL
          END
    WHERE lifecycle IN ('settled', 'failed', 'cancelled', 'interrupted', 'rolled_back')`
]

/**
 * Repair cancel_reason values already written by the earlier V29 SQL mirror, which could accept
 * malformed token lists. Re-normalize managed wakes and clear any other surviving value without
 * touching events or unrelated run history.
 */
const ORCH_DDL_V31: readonly string[] = [
  `UPDATE orch_p_run
      SET cancel_reason = CASE
            WHEN COALESCE(intent_command_id, '') GLOB ${sqlLiteral(`${DELEGATION_WAKE_COMMAND_PREFIX}*`)} THEN ${wakeCancelReasonSql('cancel_reason')}
            ELSE NULL
          END
    WHERE cancel_reason IS NOT NULL`
]

export const ORCHESTRATION_MIGRATIONS: readonly (readonly string[])[] = [
  ORCH_DDL_V1, ORCH_DDL_V2, ORCH_DDL_V3, ORCH_DDL_V4, ORCH_DDL_V5, ORCH_DDL_V6, ORCH_DDL_V7, ORCH_DDL_V8,
  ORCH_DDL_V9, ORCH_DDL_V10, ORCH_DDL_V11, ORCH_DDL_V12, ORCH_DDL_V13, ORCH_DDL_V14, ORCH_DDL_V15,
  ORCH_DDL_V16, ORCH_DDL_V17, ORCH_DDL_V18, ORCH_DDL_V19, ORCH_DDL_V20, ORCH_DDL_V21,
  ORCH_DDL_V22,
  ORCH_DDL_V23,
  ORCH_DDL_V24,
  ORCH_DDL_V25,
  ORCH_DDL_V26,
  ORCH_DDL_V27,
  ORCH_DDL_V28,
  ORCH_DDL_V29,
  ORCH_DDL_V30,
  ORCH_DDL_V31
]
