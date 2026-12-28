import type Database from 'better-sqlite3'
import { legacyRotomCursorIdentities } from '../../shared/legacy-rotom'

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
 * W34: the handoff key is the conversation binding, not the Provider alone. Provider plus native id
 * can be shared by two Agent Profiles or two directories of the same Provider, so every read and
 * write is keyed on all four parts. Profile and cwd are normalized to the empty string because
 * SQLite treats NULLs as distinct in a primary key; this helper is the only place that encoding is
 * decided. A caller that cannot name the Provider and native id gets `null`, and no cursor means the
 * next handoff hands over the whole visible history.
 */
export interface HandoffCursorKey {
  provider?: string | null
  profile?: string | null
  cwd?: string | null
  nativeSessionId?: string | null
}

export function handoffCursorKey(key: HandoffCursorKey):
  { provider: string; profile: string; cwd: string; nativeSessionId: string } | null {
  if (!key.provider || !key.nativeSessionId) return null
  return {
    provider: key.provider,
    profile: key.profile ?? '',
    cwd: key.cwd ?? '',
    nativeSessionId: key.nativeSessionId
  }
}

/**
 * F: records how far a Provider session already received its conversation. The identity is the
 * verified binding: Provider, Agent Profile, working directory and native session id.
 */
export function recordHandoffSynced(
  db: SqliteDb,
  input: HandoffCursorKey & { sessionKey?: string | null; syncedThroughOrdinal: number; at?: number }
): void {
  const key = handoffCursorKey(input)
  if (!key) return
  const ordinal = Math.max(0, Math.trunc(input.syncedThroughOrdinal))
  const owner = bindingOwner(db, key) ?? input.sessionKey ?? null
  db.prepare(
    `INSERT INTO orch_handoff_cursor
       (provider, profile, cwd, native_session_id, session_key, synced_through_ordinal, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(provider, profile, cwd, native_session_id) DO UPDATE SET
       synced_through_ordinal = MAX(orch_handoff_cursor.synced_through_ordinal, excluded.synced_through_ordinal),
       session_key = COALESCE(excluded.session_key, orch_handoff_cursor.session_key),
       updated_at = excluded.updated_at`
  ).run(key.provider, key.profile, key.cwd, key.nativeSessionId, owner, ordinal, input.at ?? Date.now())
}

/**
 * G6: a rewind or a file rollback discarded turns the Provider already received, so the cursor has to
 * move back — `recordHandoffSynced` only ever moves it forward, which would keep counting a turn that
 * no longer exists in the conversation. The value is written exactly as the caller computed it, and a
 * non-positive ordinal removes the row: no cursor means the next handoff hands over the whole visible
 * history, which is the truth after everything was discarded.
 */
interface CursorTarget {
  provider: string
  profile: string
  cwd: string
  nativeSessionId: string
}

function bindingOwner(db: SqliteDb, target: CursorTarget): string | undefined {
  const row = db.prepare(
    'SELECT session_key FROM orch_binding WHERE provider = ? AND profile = ? AND cwd = ? AND native_id = ? LIMIT 1'
  ).get(target.provider, target.profile, target.cwd, target.nativeSessionId) as { session_key: string } | undefined
  return row?.session_key
}

interface CursorRow {
  sessionKey: string | null
}

function cursorRow(db: SqliteDb, target: CursorTarget): CursorRow | undefined {
  const row = db.prepare(
    'SELECT session_key FROM orch_handoff_cursor WHERE provider = ? AND profile = ? AND cwd = ? AND native_session_id = ?'
  ).get(target.provider, target.profile, target.cwd, target.nativeSessionId) as { session_key: string | null } | undefined
  return row ? { sessionKey: row.session_key } : undefined
}

function cursorOwner(db: SqliteDb, key: CursorTarget, explicit?: string | null): string | null {
  if (explicit !== undefined && explicit !== null) return explicit
  return bindingOwner(db, key) ?? cursorRow(db, key)?.sessionKey ?? null
}

/**
 * A legacy run binding can stay under its run key after the projection folds the run into the
 * conversation row. Both keys name the same owner; any other key is a different session.
 */
function foldedConversationOwner(db: SqliteDb, owner: string): string | undefined {
  const rows = db.prepare(
    `SELECT DISTINCT conversation.session_key AS key
     FROM orch_p_session AS conversation
     JOIN orch_p_run AS run
       ON conversation.session_key = run.session_key OR conversation.last_run_id = run.run_id
     WHERE conversation.conversation_id IS NOT NULL
       AND (run.run_id = ? OR run.session_key = ?)
     LIMIT 2`
  ).all(owner, owner) as Array<{ key: string }>
  return rows.length === 1 ? rows[0].key : undefined
}

function sameCursorOwner(db: SqliteDb, left: string, right: string): boolean {
  if (left === right) return true
  return foldedConversationOwner(db, left) === right || foldedConversationOwner(db, right) === left
}

function cursorOwnedByOther(db: SqliteDb, target: CursorTarget, owner: string | null, primary: boolean): boolean {
  const binding = bindingOwner(db, target)
  const row = cursorRow(db, target)
  if (binding !== undefined) {
    if (owner === null || !sameCursorOwner(db, binding, owner)) return true
    return row !== undefined && row.sessionKey !== null && !sameCursorOwner(db, binding, row.sessionKey)
  }
  if (!row) return !primary
  if (row.sessionKey !== null) return owner === null || !sameCursorOwner(db, row.sessionKey, owner)
  return !primary
}

function cursorTargets(key: CursorTarget): CursorTarget[] {
  return [key, ...legacyRotomCursorIdentities(key.provider, key.profile).map((legacy) => ({
    provider: legacy.providerId,
    profile: legacy.agentProfileId,
    cwd: key.cwd,
    nativeSessionId: key.nativeSessionId
  }))]
}

export function correctHandoffSynced(
  db: SqliteDb,
  input: HandoffCursorKey & { syncedThroughOrdinal: number; at?: number; sessionKey?: string | null }
): void {
  const key = handoffCursorKey(input)
  if (!key) return
  const ordinal = Math.max(0, Math.trunc(input.syncedThroughOrdinal))
  const keys = cursorTargets(key)
  const owner = cursorOwner(db, key, input.sessionKey)
  if (ordinal === 0) {
    const remove = db.prepare(
      'DELETE FROM orch_handoff_cursor WHERE provider = ? AND profile = ? AND cwd = ? AND native_session_id = ?'
    )
    for (let index = 0; index < keys.length; index++) {
      const target = keys[index]
      if (cursorOwnedByOther(db, target, owner, index === 0)) continue
      remove.run(target.provider, target.profile, target.cwd, target.nativeSessionId)
    }
    return
  }
  const write = db.prepare(
    `INSERT INTO orch_handoff_cursor
       (provider, profile, cwd, native_session_id, session_key, synced_through_ordinal, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(provider, profile, cwd, native_session_id) DO UPDATE SET
       session_key = COALESCE(excluded.session_key, orch_handoff_cursor.session_key),
       synced_through_ordinal = excluded.synced_through_ordinal,
       updated_at = excluded.updated_at`
  )
  for (let index = 0; index < keys.length; index++) {
    const target = keys[index]
    if (cursorOwnedByOther(db, target, owner, index === 0)) continue
    write.run(
      target.provider, target.profile, target.cwd, target.nativeSessionId,
      bindingOwner(db, target) ?? owner, ordinal, input.at ?? Date.now()
    )
  }
}

/**
 * F: the highest ordinal this binding was already given. All four key parts are required: a missing
 * profile or cwd would widen the query to another binding of the same Provider, and an unknown
 * ownership must fall back to a whole handoff instead of skipping a turn.
 */
export function readHandoffSynced(db: SqliteDb, input: HandoffCursorKey): number | null {
  const key = handoffCursorKey(input)
  if (!key) return null
  const read = db.prepare(
    `SELECT synced_through_ordinal AS synced FROM orch_handoff_cursor
     WHERE provider = ? AND profile = ? AND cwd = ? AND native_session_id = ?`
  )
  const keys = cursorTargets(key)
  const owner = cursorOwner(db, key)
  for (let index = 0; index < keys.length; index++) {
    const target = keys[index]
    if (cursorOwnedByOther(db, target, owner, index === 0)) continue
    const row = read.get(target.provider, target.profile, target.cwd, target.nativeSessionId) as { synced: number | null } | undefined
    if (typeof row?.synced === 'number') return row.synced
  }
  return null
}

/**
 * The Provider native id a session key was bound to. Native identity belongs to the binding table, so
 * a projection row without a catalog identity still answers here. Two live bindings for one key are
 * ambiguous; the caller gets nothing rather than a guessed identity.
 */
export function readBoundNativeSession(
  db: SqliteDb,
  sessionKey: string
): { provider: string; profile: string; cwd: string; nativeSessionId: string } | undefined {
  const rows = db.prepare(
    `SELECT provider, profile, cwd, native_id FROM orch_binding
     WHERE session_key = ? AND is_current = 1 AND deleted_at IS NULL
     LIMIT 2`
  ).all(sessionKey) as Array<{ provider: string; profile: string; cwd: string; native_id: string }>
  if (rows.length !== 1) return undefined
  return {
    provider: rows[0].provider,
    profile: rows[0].profile ?? '',
    cwd: rows[0].cwd ?? '',
    nativeSessionId: rows[0].native_id
  }
}

/**
 * The live binding that owns a session key, including a legacy binding recorded under a run key
 * the projection folded into its conversation row. Ambiguous folded state answers nothing.
 */
export function resolveBoundNativeSession(
  db: SqliteDb,
  sessionKey: string
): { provider: string; profile: string; cwd: string; nativeSessionId: string } | undefined {
  const exact = readBoundNativeSession(db, sessionKey)
  if (exact) return exact
  const rows = db.prepare(
    `SELECT DISTINCT binding.provider AS provider, binding.profile AS profile,
            binding.cwd AS cwd, binding.native_id AS native_id
     FROM orch_binding AS binding
     JOIN orch_p_run AS run
       ON run.run_id = binding.session_key OR run.session_key = binding.session_key
     JOIN orch_p_session AS conversation
       ON conversation.session_key = run.session_key OR conversation.last_run_id = run.run_id
     WHERE conversation.session_key = ?
       AND conversation.conversation_id IS NOT NULL
       AND binding.is_current = 1 AND binding.deleted_at IS NULL
     LIMIT 2`
  ).all(sessionKey) as Array<{ provider: string; profile: string; cwd: string; native_id: string }>
  if (rows.length !== 1) return undefined
  return {
    provider: rows[0].provider,
    profile: rows[0].profile ?? '',
    cwd: rows[0].cwd ?? '',
    nativeSessionId: rows[0].native_id
  }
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