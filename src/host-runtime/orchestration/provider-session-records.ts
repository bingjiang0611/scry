import type Database from 'better-sqlite3'

type SqliteDb = Database.Database

export interface ProviderSessionRecord {
  key: string
  provider: string
  /** Empty until the Provider reports its native session id for this process. */
  nativeSessionId?: string
  at: number
  /** G1: the generation this open was assigned. A release names the generation it belongs to. */
  generation?: number
}

/**
 * C1/G1: a session that was opened is a stored fact, so "reused" and "released because idle" are
 * claims the App can check instead of trusting a log line. Re-opening the same key starts a new
 * generation: the released marker is cleared and the previous native id is dropped, because the new
 * process has not reported one yet. Rows are never pruned.
 */
export function recordProviderSessionOpened(db: SqliteDb, record: ProviderSessionRecord): void {
  if (record.generation !== undefined) {
    db.prepare(
      `INSERT INTO orch_provider_session
         (key, provider, session_key, native_session_id, opened_at, last_used_at, released_at, release_reason, generation)
       VALUES (?, ?, NULL, ?, ?, ?, NULL, NULL, ?)
       ON CONFLICT(key) DO UPDATE SET
         last_used_at = excluded.last_used_at,
         opened_at = excluded.opened_at,
         native_session_id = excluded.native_session_id,
         released_at = NULL,
         release_reason = NULL,
         generation = excluded.generation`
    ).run(record.key, record.provider, record.nativeSessionId ?? null, record.at, record.at, record.generation)
    return
  }
  db.prepare(
    `INSERT INTO orch_provider_session
       (key, provider, session_key, native_session_id, opened_at, last_used_at, released_at, release_reason, generation)
     VALUES (?, ?, NULL, ?, ?, ?, NULL, NULL, 0)
     ON CONFLICT(key) DO UPDATE SET
       last_used_at = excluded.last_used_at,
       opened_at = excluded.opened_at,
       native_session_id = excluded.native_session_id,
       released_at = NULL,
       release_reason = NULL,
       generation = orch_provider_session.generation + 1`
  ).run(record.key, record.provider, record.nativeSessionId ?? null, record.at, record.at)
}

/**
 * The native id arrives after `session/new`. G1: a new open writes a new id, but an id reported by an
 * open this key already replaced must not overwrite the successor's.
 */
export function recordProviderSessionNativeId(
  db: SqliteDb,
  key: string,
  nativeSessionId: string,
  generation?: number
): void {
  if (generation === undefined) {
    db.prepare('UPDATE orch_provider_session SET native_session_id = ? WHERE key = ?').run(nativeSessionId, key)
    return
  }
  db.prepare(
    'UPDATE orch_provider_session SET native_session_id = ? WHERE key = ? AND generation = ?'
  ).run(nativeSessionId, key, generation)
}

/** G1: the release only lands when the row still is the generation that was released. */
export function recordProviderSessionReleased(
  db: SqliteDb,
  key: string,
  reason: string,
  at: number,
  generation?: number
): void {
  if (generation === undefined) {
    db.prepare(
      `UPDATE orch_provider_session SET released_at = ?, release_reason = ?, last_used_at = ?
       WHERE key = ? AND released_at IS NULL`
    ).run(at, reason, at, key)
    return
  }
  db.prepare(
    `UPDATE orch_provider_session SET released_at = ?, release_reason = ?, last_used_at = ?
     WHERE key = ? AND generation = ? AND released_at IS NULL`
  ).run(at, reason, at, key, generation)
}

/**
 * F: records how far a Provider session already received its conversation. The identity is the one
 * the production paths can name: the Provider and its native session id. `orch_provider_session.session_key`
 * is written as NULL, so keying on it would never find the row.
 */
export function recordHandoffSynced(
  db: SqliteDb,
  input: { provider: string; nativeSessionId: string; sessionKey?: string | null; syncedThroughOrdinal: number; at?: number }
): void {
  const ordinal = Math.max(0, Math.trunc(input.syncedThroughOrdinal))
  db.prepare(
    `INSERT INTO orch_handoff_cursor (provider, native_session_id, session_key, synced_through_ordinal, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(provider, native_session_id) DO UPDATE SET
       synced_through_ordinal = MAX(orch_handoff_cursor.synced_through_ordinal, excluded.synced_through_ordinal),
       session_key = COALESCE(excluded.session_key, orch_handoff_cursor.session_key),
       updated_at = excluded.updated_at`
  ).run(input.provider, input.nativeSessionId, input.sessionKey ?? null, ordinal, input.at ?? Date.now())
}

/**
 * G6: a rewind or a file rollback discarded turns the Provider already received, so the cursor has to
 * move back — `recordHandoffSynced` only ever moves it forward, which would keep counting a turn that
 * no longer exists in the conversation. The value is written exactly as the caller computed it, and a
 * non-positive ordinal removes the row: no cursor means the next handoff hands over the whole visible
 * history, which is the truth after everything was discarded.
 */
export function correctHandoffSynced(
  db: SqliteDb,
  input: { provider: string; nativeSessionId: string; syncedThroughOrdinal: number; at?: number }
): void {
  const ordinal = Math.max(0, Math.trunc(input.syncedThroughOrdinal))
  if (ordinal === 0) {
    db.prepare('DELETE FROM orch_handoff_cursor WHERE provider = ? AND native_session_id = ?')
      .run(input.provider, input.nativeSessionId)
    return
  }
  db.prepare(
    `INSERT INTO orch_handoff_cursor (provider, native_session_id, session_key, synced_through_ordinal, updated_at)
     VALUES (?, ?, NULL, ?, ?)
     ON CONFLICT(provider, native_session_id) DO UPDATE SET
       synced_through_ordinal = excluded.synced_through_ordinal,
       updated_at = excluded.updated_at`
  ).run(input.provider, input.nativeSessionId, ordinal, input.at ?? Date.now())
}

/**
 * F: the highest ordinal this session was already given. Both halves of the identity are required:
 * with either missing the query would widen to other conversations of the Provider.
 */
export function readHandoffSynced(
  db: SqliteDb,
  input: { provider?: string | null; nativeSessionId?: string | null }
): number | null {
  if (!input.provider || !input.nativeSessionId) return null
  const row = db.prepare(
    'SELECT synced_through_ordinal AS synced FROM orch_handoff_cursor WHERE provider = ? AND native_session_id = ?'
  ).get(input.provider, input.nativeSessionId) as { synced: number | null } | undefined
  const synced = row?.synced
  return typeof synced === 'number' ? synced : null
}

/**
 * The Provider native id a session key was bound to. Native identity belongs to the binding table, so
 * a projection row without a catalog identity still answers here. Two live bindings for one key are
 * ambiguous; the caller gets nothing rather than a guessed identity.
 */
export function readBoundNativeSession(
  db: SqliteDb,
  sessionKey: string
): { provider: string; nativeSessionId: string } | undefined {
  const rows = db.prepare(
    `SELECT provider, native_id FROM orch_binding
     WHERE session_key = ? AND is_current = 1 AND deleted_at IS NULL AND native_id <> session_key
     LIMIT 2`
  ).all(sessionKey) as Array<{ provider: string; native_id: string }>
  if (rows.length !== 1) return undefined
  return { provider: rows[0].provider, nativeSessionId: rows[0].native_id }
}

export interface ProviderSessionRow {
  key: string
  provider: string
  sessionKey: string | null
  nativeSessionId: string | null
  openedAt: number
  lastUsedAt: number
  releasedAt: number | null
  releaseReason: string | null
  generation: number
}

export function readProviderSessions(db: SqliteDb, limit = 50): ProviderSessionRow[] {
  const rows = db.prepare(
    `SELECT key, provider, session_key, native_session_id, opened_at, last_used_at, released_at,
            release_reason, generation
     FROM orch_provider_session ORDER BY opened_at DESC LIMIT ?`
  ).all(Math.max(1, Math.min(500, limit))) as Array<Record<string, unknown>>
  return rows.map((row) => ({
    key: String(row.key),
    provider: String(row.provider),
    sessionKey: row.session_key === null ? null : String(row.session_key),
    nativeSessionId: row.native_session_id === null ? null : String(row.native_session_id),
    openedAt: Number(row.opened_at),
    lastUsedAt: Number(row.last_used_at),
    releasedAt: row.released_at === null ? null : Number(row.released_at),
    releaseReason: row.release_reason === null ? null : String(row.release_reason),
    generation: Number(row.generation ?? 0)
  }))
}