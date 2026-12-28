/**
 * Independent SQLite schema for fleet schedules, run history, notifications and
 * peer sync. The caller owns the connection; this module never touches the main
 * Scry ledger or its migrations.
 */
export interface FleetStatement {
  all(...params: unknown[]): unknown[]
  get(...params: unknown[]): unknown
  run(...params: unknown[]): { changes: number | bigint }
}

export interface FleetDatabase {
  prepare(sql: string): FleetStatement
  exec(sql: string): unknown
}

export const FLEET_STORE_SCHEMA_VERSION = 1

const FLEET_SCHEMA_V1: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS fleet_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS fleet_group (
    group_id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    revision INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    origin_json TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS fleet_group_member (
    group_id TEXT NOT NULL,
    machine_id TEXT NOT NULL,
    authorized INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    updated_by_machine TEXT NOT NULL,
    origin_json TEXT NOT NULL,
    PRIMARY KEY (group_id, machine_id)
  )`,
  `CREATE TABLE IF NOT EXISTS fleet_schedule (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    state TEXT NOT NULL,
    draft_json TEXT NOT NULL,
    origin_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    next_run_at INTEGER,
    deleted_at INTEGER,
    deleted_origin_json TEXT,
    deleted_by_machine TEXT,
    source_machine_id TEXT NOT NULL,
    updated_by_machine TEXT NOT NULL,
    updated_by_origin_json TEXT NOT NULL,
    voter_ids_json TEXT NOT NULL,
    permission_ceiling TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_fleet_schedule_group ON fleet_schedule(group_id, updated_at)`,
  `CREATE TABLE IF NOT EXISTS fleet_occurrence (
    occurrence_id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL,
    trigger TEXT NOT NULL,
    scheduled_for INTEGER NOT NULL,
    run_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    created_by_machine TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_fleet_occurrence_scheduled
    ON fleet_occurrence(schedule_id, scheduled_for) WHERE trigger = 'scheduled'`,
  `CREATE TABLE IF NOT EXISTS fleet_run (
    id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL,
    schedule_revision INTEGER,
    trigger TEXT NOT NULL,
    status TEXT NOT NULL,
    scheduled_for INTEGER NOT NULL,
    queued_from_run_id TEXT,
    dependency_run_id TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    ended_at INTEGER,
    machine_id TEXT,
    machine_reason TEXT,
    session_key TEXT,
    execution_run_id TEXT,
    model_json TEXT,
    stop_reason TEXT,
    error TEXT,
    client_request_id TEXT,
    origin_json TEXT NOT NULL,
    occurrence_id TEXT,
    group_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    version INTEGER NOT NULL,
    updated_by_machine TEXT NOT NULL,
    canonical_run_id TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_fleet_run_schedule ON fleet_run(schedule_id, scheduled_for)`,
  `CREATE INDEX IF NOT EXISTS idx_fleet_run_occurrence ON fleet_run(occurrence_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_fleet_run_canonical_occurrence
    ON fleet_run(occurrence_id) WHERE canonical_run_id IS NULL AND occurrence_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS fleet_notification (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    severity TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    schedule_id TEXT,
    run_id TEXT,
    session_key TEXT,
    channels_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    read_at INTEGER,
    group_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    source_machine_id TEXT NOT NULL,
    updated_by_machine TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_fleet_notification_created ON fleet_notification(created_at)`,
  `CREATE TABLE IF NOT EXISTS fleet_idempotency (
    client_request_id TEXT PRIMARY KEY,
    op TEXT NOT NULL,
    subject_id TEXT,
    request_hash TEXT NOT NULL,
    response_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS fleet_change (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    change_id TEXT NOT NULL UNIQUE,
    entity_kind TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_fleet_change_group ON fleet_change(group_id, seq)`,
  `CREATE TABLE IF NOT EXISTS fleet_sync_peer (
    peer_id TEXT PRIMARY KEY,
    pull_cursor INTEGER NOT NULL DEFAULT 0,
    push_cursor INTEGER NOT NULL DEFAULT 0,
    remote_epoch TEXT,
    last_sync_at INTEGER,
    last_error TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS fleet_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    actor_machine_id TEXT NOT NULL,
    actor_origin_json TEXT,
    action TEXT NOT NULL,
    entity_kind TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    group_id TEXT,
    detail_json TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_fleet_audit_entity ON fleet_audit(entity_kind, entity_id, id)`
]

export function ensureFleetStoreSchema(db: FleetDatabase): void {
  // The fleet store uses fleet_meta for its own version so a shared connection
  // never collides with the main ledger's user_version.
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const statement of FLEET_SCHEMA_V1) db.exec(statement)
    const current = db.prepare("SELECT value FROM fleet_meta WHERE key = 'schema_version'").get() as
      | { value?: string }
      | undefined
    if (current?.value !== undefined && Number(current.value) > FLEET_STORE_SCHEMA_VERSION) {
      throw new Error('fleet_store_schema_newer')
    }
    db.prepare("INSERT INTO fleet_meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(String(FLEET_STORE_SCHEMA_VERSION))
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* keep the original schema error */ }
    throw error
  }
}
