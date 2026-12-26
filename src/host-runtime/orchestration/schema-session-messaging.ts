/**
 * W32-A: the two durable pieces of session messaging. A grant is one ordered session pair and a
 * revoked row stays as the audit trail; a counter row is what makes a ceiling observable instead
 * of an in-process guess that a restart forgets.
 */
export const ORCH_DDL_V23: readonly string[] = [
  `CREATE TABLE orch_p_session_message_grant (
    grant_id TEXT PRIMARY KEY,
    caller_session_key TEXT NOT NULL,
    target_session_key TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
  )`,
  'CREATE INDEX idx_orch_grant_pair ON orch_p_session_message_grant(caller_session_key, target_session_key, revoked_at)',
  `CREATE TABLE orch_p_session_message_counter (
    kind TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    window_start INTEGER NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY (kind, scope_key, window_start)
  )`,
  'ALTER TABLE orch_p_run ADD COLUMN permission_mode TEXT'
]

/**
 * V24: the envelope chain belongs to the run, not to whoever is asking later. A user-started run is
 * hop 0 with no grant; an agent-started run records the hop it travelled and the grant that admitted
 * it, so attribution reads the projection instead of the caller's word.
 */
export const ORCH_DDL_V24: readonly string[] = [
  'ALTER TABLE orch_p_run ADD COLUMN hop INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE orch_p_run ADD COLUMN grant_id TEXT'
]

export const ORCH_DDL_V25: readonly string[] = [
  `CREATE TABLE orch_p_message_request (
    request_id TEXT PRIMARY KEY, caller TEXT NOT NULL, target TEXT NOT NULL,
    client_id TEXT NOT NULL, run_id TEXT NOT NULL, provider_key TEXT NOT NULL,
    expires_at INTEGER NOT NULL, status TEXT NOT NULL, message TEXT,
    mode TEXT NOT NULL, UNIQUE(caller, client_id)
  )`,
  "CREATE UNIQUE INDEX idx_message_pending ON orch_p_message_request(caller, target) WHERE status='awaiting_approval'",
  'CREATE INDEX idx_message_history ON orch_p_message_request(caller, expires_at DESC)',
  'CREATE TABLE orch_p_messaging_disabled (caller TEXT PRIMARY KEY)',
  'ALTER TABLE orch_p_session_message_grant ADD COLUMN block_requests INTEGER NOT NULL DEFAULT 0',
  'UPDATE orch_p_session_message_grant SET block_requests=1 WHERE revoked_at IS NOT NULL'
]

/**
 * F51: `block_requests` is mutable (a messaging toggle resets it) and V25 set it on every revoked
 * row, so it cannot prove why a grant was revoked. The event log is the only evidence, and
 * delegation checks need that reason to survive retention and restart: only a revocation whose
 * events prove automatic (with no explicit proof) is stored as automatic; any explicit proof is
 * explicit; a revoked row whose evidence did not survive stays unknown and fails closed.
 * A malformed payload or one without a readable grant id proves nothing about any grant: the read
 * is guarded so it neither aborts the migration nor poisons the correlated proof checks.
 */
export const ORCH_DDL_V30: readonly string[] = [
  'ALTER TABLE orch_p_session_message_grant ADD COLUMN revocation_source TEXT',
  `UPDATE orch_p_session_message_grant
      SET revocation_source = 'automatic'
    WHERE revoked_at IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM orch_event
         WHERE type = 'session_message.grant_revoked'
           AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.grantId') END
             = orch_p_session_message_grant.grant_id
           AND COALESCE(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.automatic') END, 0) = 1
      )
      AND NOT EXISTS (
        SELECT 1 FROM orch_event
         WHERE type = 'session_message.grant_revoked'
           AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.grantId') END
             = orch_p_session_message_grant.grant_id
           AND COALESCE(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.automatic') END, 0) <> 1
      )`,
  `UPDATE orch_p_session_message_grant
      SET revocation_source = 'explicit'
    WHERE revoked_at IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM orch_event
         WHERE type = 'session_message.grant_revoked'
           AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.grantId') END
             = orch_p_session_message_grant.grant_id
           AND COALESCE(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.automatic') END, 0) <> 1
      )`,
  `UPDATE orch_p_session_message_grant
      SET revocation_source = 'unknown'
    WHERE revoked_at IS NOT NULL AND revocation_source IS NULL`
]
