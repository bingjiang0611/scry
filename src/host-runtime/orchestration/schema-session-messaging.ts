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
