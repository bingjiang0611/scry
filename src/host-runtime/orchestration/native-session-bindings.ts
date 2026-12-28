import type Database from 'better-sqlite3'
import { legacyRotomSuccessor } from '../../shared/legacy-rotom'
import { correctHandoffSynced } from './provider-session-records'
import { OrchestrationStoreError } from './types'

export interface NativeIdentityKey {
  sessionId: string
  provider: string
  profile: string | null
  cwd: string | undefined
}

function normalize(identity: NativeIdentityKey): { provider: string; profile: string; cwd: string; nativeId: string } {
  return {
    provider: identity.provider,
    profile: identity.profile ?? '',
    cwd: identity.cwd ?? '',
    nativeId: identity.sessionId
  }
}

/**
 * C4: a conversation can own several native identities, but only one is the session the host
 * resumes. Setting it is idempotent, so replaying a projection converges on the same row.
 */
function markCurrentBinding(
  db: Database.Database,
  sessionKey: string,
  identity: { provider: string; profile: string; cwd: string; nativeId: string }
): void {
  db.prepare('UPDATE orch_binding SET is_current = 0 WHERE session_key = ? AND is_current = 1')
    .run(sessionKey)
  db.prepare(
    `UPDATE orch_binding SET is_current = 1
     WHERE provider = ? AND profile = ? AND cwd = ? AND native_id = ? AND session_key = ?`
  ).run(identity.provider, identity.profile, identity.cwd, identity.nativeId, sessionKey)
}

/**
 * B3: records `(provider, profile, cwd, native_id) -> session_key`. Re-binding the same pair is
 * idempotent; binding the same identity to a different key is a conflict, never a silent reassign.
 */
export function bindNativeSession(
  source: { handle: { db: Database.Database } },
  identity: NativeIdentityKey,
  sessionKey: string,
  at = Date.now()
): string {
  const db = source.handle.db
  const { provider, profile, cwd, nativeId } = normalize(identity)
  const existing = db
    .prepare(
      'SELECT session_key, deleted_at FROM orch_binding WHERE provider = ? AND profile = ? AND cwd = ? AND native_id = ?'
    )
    .get(provider, profile, cwd, nativeId) as { session_key: string; deleted_at: number | null } | undefined
  if (existing) {
    if (existing.session_key !== sessionKey) {
      throw new OrchestrationStoreError(
        'orchestration_binding_conflict',
        `Native session ${nativeId} is already bound to ${existing.session_key}`
      )
    }
    return existing.session_key
  }
  try {
    db.prepare(
      `INSERT INTO orch_binding (provider, profile, cwd, native_id, session_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(provider, profile, cwd, nativeId, sessionKey, at)
  } catch (error) {
    throw new OrchestrationStoreError(
      'orchestration_binding_conflict',
      error instanceof Error ? error.message : String(error)
    )
  }
  markCurrentBinding(db, sessionKey, { provider, profile, cwd, nativeId })
  return sessionKey
}

/** Returns the live (non-tombstoned) session key bound to this native identity. */
export function lookupBoundSessionKey(
  source: { handle: { db: Database.Database } },
  identity: NativeIdentityKey
): string | undefined {
  const { provider, profile, cwd, nativeId } = normalize(identity)
  const rows = source.handle.db
    .prepare(
      `SELECT session_key FROM orch_binding
       WHERE provider = ? AND profile = ? AND cwd = ? AND native_id = ? AND deleted_at IS NULL
       LIMIT 2`
    )
    .all(provider, profile, cwd, nativeId) as Array<{ session_key: string }>
  if (rows.length > 1) {
    throw new OrchestrationStoreError(
      'orchestration_binding_ambiguous',
      `Multiple bindings for native session ${nativeId}`
    )
  }
  return rows[0]?.session_key
}

/** Marks the binding retired. The row stays so the identity can never be re-bound. */
export function tombstoneBinding(
  source: { handle: { db: Database.Database } },
  sessionKey: string,
  at: number
): void {
  source.handle.db
    .prepare('UPDATE orch_binding SET deleted_at = COALESCE(deleted_at, ?), delete_epoch = delete_epoch + 1 WHERE session_key = ?')
    .run(at, sessionKey)
}

/** Tombstoned key for an exact identity (profile included). */
export function tombstonedSessionKey(
  source: { handle: { db: Database.Database } },
  identity: NativeIdentityKey
): string | undefined {
  const { provider, profile, cwd, nativeId } = normalize(identity)
  const row = source.handle.db
    .prepare(
      `SELECT session_key FROM orch_binding
       WHERE provider = ? AND profile = ? AND cwd = ? AND native_id = ? AND deleted_at IS NOT NULL
       LIMIT 1`
    )
    .get(provider, profile, cwd, nativeId) as { session_key: string } | undefined
  return row?.session_key
}

/** B2: tombstone lookup by session key, used where the native id is not the session key. */
export function isSessionKeyTombstoned(
  source: { handle: { db: Database.Database } },
  sessionKey: string
): boolean {
  return Boolean(
    source.handle.db
      .prepare('SELECT 1 FROM orch_binding WHERE session_key = ? AND deleted_at IS NOT NULL LIMIT 1')
      .get(sessionKey)
  )
}

/** True when any profile of this provider+cwd identity has a tombstone. */
export function anySourceTombstone(
  source: { handle: { db: Database.Database } },
  identity: NativeIdentityKey
): boolean {
  const { provider, cwd, nativeId } = normalize(identity)
  return Boolean(
    source.handle.db
      .prepare(
        `SELECT 1 FROM orch_binding
         WHERE provider = ? AND cwd = ? AND native_id = ? AND deleted_at IS NOT NULL LIMIT 1`
      )
      .get(provider, cwd, nativeId)
  )
}

/**
 * B3: projects the native identity of a session into the binding table. One conversation owns one
 * binding row, so a conversation that reopens in a new native session moves that row instead of
 * being refused by `UNIQUE(session_key)`. A tombstoned row stays tombstoned, and an identity
 * already bound to another conversation is never reassigned.
 */
export function projectSessionBinding(
  db: Database.Database,
  input: {
    sessionKey: string
    provider: string | null
    profile: string | null
    cwd: string | null
    catalog: unknown
    at: number
    /** Verified Pi profile a managed migration continues; never inferred from profile names. */
    legacyRotomFrom?: string
  }
): void {
  const catalog = input.catalog as { nativeSessionId?: unknown } | null | undefined
  const nativeId = typeof catalog?.nativeSessionId === 'string' ? catalog.nativeSessionId : undefined
  if (!nativeId) return
  const provider = input.provider ?? 'legacy_unknown'
  const profile = input.profile ?? ''
  const cwd = input.cwd ?? ''
  const rows = db.prepare(
    'SELECT provider, profile, cwd, native_id, deleted_at, is_current FROM orch_binding WHERE session_key = ?'
  ).all(input.sessionKey) as Array<{ provider: string; profile: string; cwd: string; native_id: string; deleted_at: number | null; is_current: number }>
  // A tombstoned conversation stays tombstoned; a fresh identity must not revive it.
  if (rows.some((row) => row.deleted_at !== null)) return
  const current = rows.find((row) => row.is_current === 1)
  const legacyTransition = current !== undefined && current.native_id === nativeId
    && current.cwd === cwd
    && legacyRotomSuccessor(
      { providerId: current.provider, agentProfileId: current.profile },
      { providerId: provider, agentProfileId: profile },
      input.legacyRotomFrom ? new Set([input.legacyRotomFrom]) : new Set()
    )
  if (current?.native_id === nativeId && !legacyTransition) return
  if (legacyTransition) {
    // The same verified runtime continues the native session under its Rotom identity. Keep the
    // legacy row for traceable history, move `is_current`, and never rewrite it in reverse.
    // A tombstoned or differently owned identity must not be revived or silently reassigned.
    const existing = db.prepare(
      'SELECT session_key, deleted_at FROM orch_binding WHERE provider = ? AND profile = ? AND cwd = ? AND native_id = ? LIMIT 1'
    ).get(provider, profile, cwd, nativeId) as { session_key: string; deleted_at: number | null } | undefined
    if (existing) {
      if (existing.deleted_at === null && existing.session_key === input.sessionKey) {
        markCurrentBinding(db, input.sessionKey, { provider, profile, cwd, nativeId })
      }
      return
    }
    const inserted = db.prepare(
      `INSERT OR IGNORE INTO orch_binding (provider, profile, cwd, native_id, session_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(provider, profile, cwd, nativeId, input.sessionKey, input.at)
    if (inserted.changes === 1) markCurrentBinding(db, input.sessionKey, { provider, profile, cwd, nativeId })
    return
  }
  const taken = db.prepare(
    'SELECT 1 FROM orch_binding WHERE provider = ? AND profile = ? AND cwd = ? AND native_id = ? LIMIT 1'
  ).get(provider, profile, cwd, nativeId)
  if (taken) return
  // C4: the conversation reopened in a new native session. The old identity stays bound to this
  // conversation so a scan of its transcript resolves here and a delete tombstones it too.
  db.prepare(
    `INSERT OR IGNORE INTO orch_binding (provider, profile, cwd, native_id, session_key, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(provider, profile, cwd, nativeId, input.sessionKey, input.at)
  markCurrentBinding(db, input.sessionKey, { provider, profile, cwd, nativeId })
  if (!current) return
  // The old identity could not be resumed, so a cursor claiming it already synced history would
  // let a later handoff to that identity skip it. The live session records its own cursor. Drop
  // only this identity's cursor together with its verified legacy Rotom alias.
  correctHandoffSynced(db, {
    provider: current.provider,
    profile: current.profile ?? '',
    cwd: current.cwd ?? '',
    nativeSessionId: current.native_id,
    sessionKey: input.sessionKey,
    syncedThroughOrdinal: 0
  })
}
