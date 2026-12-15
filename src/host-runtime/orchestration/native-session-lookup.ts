import { sha256Hex } from './canonical-json'
import type { EventSink } from './event-sink'
import {
  anySourceTombstone,
  isSessionKeyTombstoned,
  lookupBoundSessionKey,
  tombstonedSessionKey,
  type NativeIdentityKey
} from './native-session-bindings'
import { mapSessionRow } from './projection-mappers'
import { readBoundNativeSession } from './provider-session-records'
import { OrchestrationStoreError, type SessionProjectionRow } from './types'

export { isSessionKeyTombstoned }

export interface NativeSessionIdentity {
  sessionId: string
  provider: string
  profile: string | null
  cwd: string | undefined
}

export type SessionReader = Pick<EventSink, 'getSession' | 'handle'>

export function scopedNativeSessionKey(identity: NativeSessionIdentity): string {
  return `native:${sha256Hex(JSON.stringify([identity.provider, identity.profile, identity.cwd, identity.sessionId]))}`
}

/** Tombstones are authoritative in the binding table, so event pruning cannot change deletion state. */
export function deletedNativeSessionKey(sink: SessionReader, identity: NativeSessionIdentity): string | undefined {
  return tombstonedSessionKey(sink, identity as NativeIdentityKey)
}

export function wasNativeSourceDeleted(sink: SessionReader, identity: NativeSessionIdentity): boolean {
  return anySourceTombstone(sink, { ...(identity as NativeIdentityKey), profile: null })
}

/**
 * B3: resolves a native identity through the binding table. Two matching bindings or two matching
 * projections are an error, never a fresh key allocation.
 */
export function findNativeSession(sink: SessionReader, identity: NativeSessionIdentity): SessionProjectionRow | undefined {
  const { sessionId, provider, profile, cwd } = identity
  // B3: a tombstoned identity stays deleted; re-import cannot resurrect it.
  if (tombstonedSessionKey(sink, identity as NativeIdentityKey)) return undefined
  const bound = lookupBoundSessionKey(sink, identity as NativeIdentityKey)
  if (bound) {
    const session = sink.getSession(bound)
    if (session) return session
    return undefined
  }
  if (cwd !== undefined) {
    const direct = sink.getSession(sessionId)
    if (direct && (!direct.conversationId || direct.conversationId === sessionId) &&
        (direct.provider ?? 'legacy_unknown') === provider &&
        direct.profile === profile && direct.cwd === cwd &&
        (direct.catalog?.nativeSessionId == null || direct.catalog.nativeSessionId === sessionId)) return direct
  }
  const rows = sink.handle.db.prepare(
    `SELECT * FROM orch_p_session
     WHERE conversation_id IS NULL AND COALESCE(provider, 'legacy_unknown') = ? AND profile IS ?
       AND (? IS NULL OR cwd = ?)
       AND (json_extract(catalog, '$.nativeSessionId') = ?
         OR (json_extract(catalog, '$.nativeSessionId') IS NULL AND session_key = ?))
     LIMIT 2`
  ).all(provider, profile, cwd ?? null, cwd ?? null, sessionId, sessionId) as Record<string, unknown>[]
  if (rows.length > 1) {
    throw new OrchestrationStoreError(
      'orchestration_binding_ambiguous',
      `Multiple projected sessions match native session ${sessionId}`
    )
  }
  return rows.length === 1 ? mapSessionRow(rows[0]) : undefined
}

export interface ResolvedNativeSession {
  /** The App key that owns the conversation, after folding in the rows older runs were recorded under. */
  sessionKey: string
  provider: string
  /** The binding's Agent Profile, normalized to '' — part of the handoff cursor key. */
  profile: string
  /** The binding's working directory, normalized to '' — part of the handoff cursor key. */
  cwd: string
  nativeSessionId: string
}

/** The conversation row a run belongs to, named by the App rather than by the Provider. */
function conversationKeyOfRun(sink: SessionReader, sessionKey: string, runId: string): string | undefined {
  const row = sink.handle.db.prepare(
    `SELECT conversation.session_key AS key FROM orch_p_session AS conversation
     WHERE conversation.conversation_id IS NOT NULL
       AND (conversation.session_key = ? OR conversation.last_run_id = ?
         OR conversation.session_key = (SELECT run.session_key FROM orch_p_run AS run WHERE run.run_id = ?))
     LIMIT 1`
  ).get(sessionKey, runId, runId) as { key: string } | undefined
  return row?.key
}

/**
 * F: the native identity of the conversation a finished run belongs to. The binding table answers
 * first, because a projection row may never have carried a catalog identity. A run whose projection
 * was recorded under its own key (before the one-row model) still resolves: the run key is one of the
 * candidate keys, so the same database answers without rewriting events.
 */
export function resolveConversationNativeSession(
  sink: SessionReader,
  run: { runId: string; sessionKey: string; provider: string | null }
): ResolvedNativeSession | undefined {
  const candidates: string[] = []
  for (const key of [conversationKeyOfRun(sink, run.sessionKey, run.runId), run.sessionKey, run.runId]) {
    if (key && !candidates.includes(key)) candidates.push(key)
  }
  const conversation = candidates
    .map((key) => sink.getSession(key))
    .find((session) => session?.conversationId)
  const sessionKey = conversation?.sessionKey ?? run.sessionKey
  for (const candidate of candidates) {
    const bound = readBoundNativeSession(sink.handle.db, candidate)
    if (bound) {
      return {
        sessionKey,
        provider: run.provider ?? bound.provider,
        profile: bound.profile,
        cwd: bound.cwd,
        nativeSessionId: bound.nativeSessionId
      }
    }
  }
  // Only a database predating the binding backfill still has an identity in the catalog alone.
  for (const candidate of candidates) {
    const session = sink.getSession(candidate)
    const nativeSessionId = session?.catalog?.nativeSessionId
    if (nativeSessionId) {
      return {
        sessionKey,
        provider: run.provider ?? session?.provider ?? 'legacy_unknown',
        profile: session?.profile ?? '',
        cwd: session?.cwd ?? '',
        nativeSessionId
      }
    }
  }
  return undefined
}
