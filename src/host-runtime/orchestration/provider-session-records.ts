import type Database from 'better-sqlite3'

type SqliteDb = Database.Database

export interface ProviderSessionRecord {
  key: string
  provider: string
  /** Empty until the Provider reports its native session id for this process. */
  nativeSessionId?: string
  at: number
}

/**
 * C1: a session that was opened is a stored fact, so "reused" and "released because idle" are
 * claims the App can check instead of trusting a log line. Rows are never pruned.
 */
export function recordProviderSessionOpened(db: SqliteDb, record: ProviderSessionRecord): void {
  db.prepare(
    `INSERT INTO orch_provider_session (key, provider, session_key, native_session_id, opened_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET last_used_at = excluded.last_used_at`
  ).run(record.key, record.provider, null, record.nativeSessionId ?? null, record.at, record.at)
}

/** The native id arrives after `session/new`; the row must not claim a session it did not open. */
export function recordProviderSessionNativeId(db: SqliteDb, key: string, nativeSessionId: string): void {
  db.prepare(
    'UPDATE orch_provider_session SET native_session_id = ? WHERE key = ? AND native_session_id IS NULL'
  ).run(nativeSessionId, key)
}

export function recordProviderSessionReleased(
  db: SqliteDb,
  key: string,
  reason: string,
  at: number
): void {
  db.prepare(
    `UPDATE orch_provider_session SET released_at = ?, release_reason = ?, last_used_at = ?
     WHERE key = ? AND released_at IS NULL`
  ).run(at, reason, at, key)
}

/**
 * F: how much of the conversation this Provider session has already been given. Only ever moves
 * forward: a later handoff that carried fewer turns does not un-send what an earlier one delivered.
 */
export function recordProviderSessionSynced(
  db: SqliteDb,
  input: {
    /** The pool row, when the caller knows it. */
    key?: string
    /** Otherwise the conversation the run belongs to and the Provider it ran on. */
    sessionKey?: string | null
    nativeSessionId?: string | null
    provider?: string | null
    syncedThroughOrdinal: number
  }
): void {
  const ordinal = Math.max(0, Math.trunc(input.syncedThroughOrdinal))
  // A write with no identity would touch every row of the Provider: refuse it instead.
  if (input.key === undefined && !input.sessionKey && !input.nativeSessionId) return
  if (input.key !== undefined) {
    db.prepare(
      `UPDATE orch_provider_session
       SET synced_through_ordinal = MAX(COALESCE(synced_through_ordinal, 0), ?)
       WHERE key = ?`
    ).run(ordinal, input.key)
    return
  }
  db.prepare(
    `UPDATE orch_provider_session
     SET synced_through_ordinal = MAX(COALESCE(synced_through_ordinal, 0), ?)
     WHERE (? IS NULL OR session_key = ?) AND (? IS NULL OR native_session_id = ?)
       AND (? IS NULL OR provider = ?)`
  ).run(
    ordinal,
    input.sessionKey ?? null, input.sessionKey ?? null,
    input.nativeSessionId ?? null, input.nativeSessionId ?? null,
    input.provider ?? null, input.provider ?? null
  )
}

/**
 * F: the highest ordinal this session was already given, across every row for the conversation.
 * NULL means no cursor: the handoff hands over the whole visible history, as it did before.
 */
export function readProviderSessionSynced(
  db: SqliteDb,
  input: { sessionKey?: string | null; nativeSessionId?: string | null; provider?: string | null }
): number | null {
  // Without a session identity the query would widen to every row of the Provider, and the answer
  // would be another conversation's cursor. "No identity" is "no cursor", never the global maximum.
  if (!input.sessionKey && !input.nativeSessionId) return null
  const row = db.prepare(
    `SELECT MAX(synced_through_ordinal) AS synced FROM orch_provider_session
     WHERE (? IS NULL OR session_key = ?) AND (? IS NULL OR native_session_id = ?)
       AND (? IS NULL OR provider = ?)`
  ).get(
    input.sessionKey ?? null, input.sessionKey ?? null,
    input.nativeSessionId ?? null, input.nativeSessionId ?? null,
    input.provider ?? null, input.provider ?? null
  ) as { synced: number | null } | undefined
  const synced = row?.synced
  return typeof synced === 'number' ? synced : null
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
}

export function readProviderSessions(db: SqliteDb, limit = 50): ProviderSessionRow[] {
  const rows = db.prepare(
    `SELECT key, provider, session_key, native_session_id, opened_at, last_used_at, released_at, release_reason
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
    releaseReason: row.release_reason === null ? null : String(row.release_reason)
  }))
}
