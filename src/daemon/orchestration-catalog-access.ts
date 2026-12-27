import { isSessionProviderId, type AppSession, type AppSessionRef } from '../main/app-store'
import type { ReadProjectedHistorySession } from '../main/bootstrap/history-catalog'
import { available } from '../shared/turn-record'
import type { Conversation } from '../shared/conversation'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import type { DeleteSessionOutcome } from '../host-runtime/orchestration/event-sink-maintenance'
import { deletedNativeSessionKey, findNativeSession, scopedNativeSessionKey } from '../host-runtime/orchestration/native-session-lookup'
import type { SessionDiscoverPayload } from '../host-runtime/orchestration/orchestrator-commands'
import { mapSessionRow } from '../host-runtime/orchestration/projection-mappers'
import type { SessionProjectionRow } from '../host-runtime/orchestration/types'
import { createConversationProjectionAccess } from './orchestration-conversation-projection'

type NativeIdentity = { sessionId: string; providerId?: string; agentProfileId?: string; cwd: string | undefined }

function identityKey(session: NativeIdentity): string {
  return JSON.stringify([session.providerId ?? 'legacy_unknown', session.agentProfileId ?? null, session.cwd, session.sessionId])
}

export function findProjectedNativeSession(sink: EventSink, session: NativeIdentity): SessionProjectionRow | undefined {
  return findNativeSession(sink, {
    sessionId: session.sessionId,
    provider: session.providerId ?? 'legacy_unknown',
    profile: session.agentProfileId ?? null,
    cwd: session.cwd
  })
}

function executeSessionDelete(
  sink: EventSink,
  payload: {
    sessionKey: string
    cwd: string
    unboundRunIds?: string[]
    nativeIdentity?: string
    nativeSource?: string
  },
  actor: string
): DeleteSessionOutcome {
  const payloadSha256 = sha256Hex(canonicalJson(payload))
  const session = sink.getSession(payload.sessionKey)
  const prior = session ? undefined : sink.handle.db.prepare(
    `SELECT event.command_id FROM orch_event AS event
     JOIN orch_command AS command ON command.command_id = event.command_id AND command.actor = event.actor
     WHERE event.type = 'session.deleted' AND event.session_key = ? AND event.cwd = ?
       AND event.actor = ? AND command.payload_sha256 = ?
     ORDER BY event.seq DESC LIMIT 1`
  ).get(payload.sessionKey, payload.cwd, actor, payloadSha256) as { command_id: string } | undefined
  const commandId = prior?.command_id ??
    `session-delete:${payload.sessionKey}:${session?.revSeq ?? 0}:${payloadSha256.slice(0, 12)}`
  const result = sink.execute({
    type: 'session.delete',
    commandId,
    actor,
    scope: 'system',
    at: Date.now(),
    payload,
    payloadSha256
  })
  if (result.kind === 'rejected') return { status: 'unavailable', error: result.reason }
  const receipt = result.receipt.result as {
    status?: string
    deletedBodies?: number
    redactedEvents?: number
  } | null
  if (receipt?.status === 'deleted') {
    return {
      status: 'deleted',
      deletedBodies: receipt.deletedBodies ?? 0,
      redactedEvents: receipt.redactedEvents ?? 0
    }
  }
  return { status: 'not_present' }
}

function displayedOutcome(value: string | undefined): AppSession['lastRunOutcome'] {
  if (value === 'settled' || value === 'completed') return 'completed'
  if (value === 'failed' || value === 'cancelled' || value === 'interrupted') return value
  return undefined
}

/**
 * B3: the key a new catalog row is created under. The App's `sessionId` is the Provider native id
 * whenever the row carries one — `projectAppSession` mirrors it that way — so the App must not create
 * a session under an id that belongs to the Provider's namespace. It gets its own scoped key instead,
 * and later writes resolve the row through `catalog.nativeSessionId`, not through the key.
 *
 * A row with no native id is keyed by an id the App allocated (the host run id), which the Provider
 * never chose. An id another session already owns still allocates a scoped key rather than colliding.
 */
/** A session the host projected under the App's own run id, when it can be this conversation. */
function sameAppRunSession(session: SessionProjectionRow, row: AppSession): boolean {
  // The run's session exists before the Provider names a native id, and that binding records
  // provider and profile. Until then a null on either side is unknown, not a conflict.
  return (session.provider === null || session.provider === row.providerId) &&
    (session.profile === null || session.profile === (row.agentProfileId ?? null)) &&
    (session.cwd === null || session.cwd === row.cwd) &&
    (session.catalog?.nativeSessionId == null || session.catalog.nativeSessionId === row.externalSessionId)
}

/** The session the host opened under the App's own run id, once it proves to be this conversation. */
function sessionForAppRun(
  sink: { getSession: (key: string) => SessionProjectionRow | undefined },
  row: AppSession
): SessionProjectionRow | undefined {
  const key = row.runId ?? row.sessionId
  const session = key ? sink.getSession(key) : undefined
  return session && sameAppRunSession(session, row) ? session : undefined
}

function appOwnedSessionKey(
  sink: { getSession: (key: string) => SessionProjectionRow | undefined },
  row: AppSession,
  identity: string
): string {
  if (row.externalSessionId) return `native:${sha256Hex(JSON.stringify(['app-catalog', row.externalSessionId, row.providerId ?? null, row.agentProfileId ?? null, row.cwd ?? null]))}`
  const existing = sink.getSession(row.sessionId)
  if (!existing) return row.sessionId
  // A pending row's id is the App's own run id, never a Provider namespace. The host mirrors that id
  // as its session key, so a session already there is this conversation even before it records the
  // Provider; binding to it keeps one row. Only a session with a conflicting identity needs the
  // App-owned scoped key.
  return sameAppRunSession(existing, row) ? existing.sessionKey : `native:${sha256Hex(identity)}`
}

export function projectAppSession(row: SessionProjectionRow, appRunId: string | null): AppSession | undefined {
  if (!row.catalog || row.cwd === null) return undefined
  const { nativeSessionId, projectCwd, preview, runtimeProvider } = row.catalog
  return {
    sessionId: nativeSessionId ?? row.sessionKey,
    providerId: isSessionProviderId(row.provider) ? row.provider : 'legacy_unknown',
    agentProfileId: row.profile ?? undefined,
    cwd: row.cwd,
    title: row.title ?? undefined,
    ts: row.ts,
    runId: appRunId ?? undefined,
    lastRunOutcome: row.lastRunOutcome?.status === 'available'
      ? displayedOutcome(row.lastRunOutcome.value) : undefined,
    externalSessionId: nativeSessionId ?? undefined,
    projectCwd: projectCwd ?? undefined,
    runtimeProvider: runtimeProvider ?? undefined,
    preview: preview ?? '',
    pinnedAt: row.pinnedAt ?? undefined,
    archivedAt: row.archivedAt ?? undefined
  }
}

/** One conversation is one projection row: the App's catalog row for a run writes to the App key. */
function appRunConversation(sink: EventSink, appRunId: string | null | undefined): SessionProjectionRow | undefined {
  const run = appRunId ? sink.getRun(appRunId) : undefined
  const session = run?.sessionKey ? sink.getSession(run.sessionKey) : undefined
  return session?.conversationId ? session : undefined
}

export function registerAppCatalogSession(
  sink: EventSink,
  row: AppSession,
  options: { prior?: AppSession; current?: SessionProjectionRow } = {}
): SessionProjectionRow {
  const identity = identityKey(row)
  const native = row.externalSessionId ? { ...row, sessionId: row.externalSessionId } : row
  // The host projects the run's own session before the App mirrors its catalog row, so a row must
  // resolve against the session under its App run id, not allocate a second row.
  const current = options.current ?? appRunConversation(sink, row.runId) ??
    findProjectedNativeSession(sink, native) ?? sessionForAppRun(sink, row)
  const sessionKey = current?.sessionKey ?? appOwnedSessionKey(sink, row, identity)
  const outcome = row.runId ? sink.getRun(row.runId)?.outcome : undefined
  const payload: SessionDiscoverPayload = {
    sessionKey,
    provider: row.providerId ?? 'legacy_unknown',
    profile: row.agentProfileId ?? null,
    cwd: row.cwd,
    catalog: {
      // A pending row has no native id yet; binding to a session that already recorded one must
      // not erase it, or the App loses the identity the Provider chose.
      nativeSessionId: row.externalSessionId ?? current?.catalog?.nativeSessionId ?? null,
      projectCwd: row.projectCwd ?? null,
      preview: row.preview,
      runtimeProvider: row.runtimeProvider ?? null
    },
    display: {
      title: row.title === options.prior?.title && current ? current.title : row.title ?? null,
      pinnedAt: row.pinnedAt === options.prior?.pinnedAt && current ? current.pinnedAt : row.pinnedAt ?? null,
      archivedAt: row.archivedAt === options.prior?.archivedAt && current ? current.archivedAt : row.archivedAt ?? null,
      lastRunId: row.runId ?? current?.lastRunId ?? null,
      lastRunOutcome: outcome ?? (row.lastRunOutcome
        ? available(row.lastRunOutcome, ['host.catalog_mutation'], 'inferred')
        : null)
    }
  }
  const payloadSha256 = sha256Hex(canonicalJson(payload))
  const updated = sink.execute({
    type: 'session.discover',
    commandId: `app-catalog:${sessionKey}:${current?.revSeq ?? 0}:${payloadSha256.slice(0, 16)}`,
    actor: 'system',
    scope: 'system',
    at: row.ts,
    payload,
    payloadSha256
  })
  if (updated.kind === 'rejected') throw new Error(updated.reason)
  const registered = sink.getSession(sessionKey)
  if (!registered) throw new Error('catalog_session_registration_missing')
  return registered
}

// Return the identifier used by the App's run lifecycle and archives when the
// authority has recorded that exact binding.
const nativeAppCatalog = `orch_p_session AS session
  LEFT JOIN orch_p_run AS run ON run.run_id = session.last_run_id AND run.session_key = session.session_key`

// A conversation owns its App catalog row. A catalog row recorded under the App run id (the shape
// written before the one-row projection) is the same conversation: it is folded back to the App key
// here, so one conversation lists once whether or not its own row ever carried a catalog.
const catalogProjectionRows = `SELECT session.*, COALESCE(run.app_run_id, session.last_run_id) AS app_run_id,
    COALESCE(session.conversation_id, (
      SELECT conversation.session_key FROM orch_p_run AS legacy_run
      JOIN orch_p_session AS conversation ON conversation.session_key = legacy_run.session_key
        AND conversation.conversation_id IS NOT NULL
      WHERE legacy_run.app_run_id = session.session_key OR legacy_run.run_id = session.session_key
      LIMIT 1)) AS owner_key
  FROM ${nativeAppCatalog} WHERE session.catalog IS NOT NULL
  ORDER BY session.ts DESC, session.session_key`

/** Catalog rows the App can list, one row per conversation, with the session key that owns each one. */
export function readCatalogProjectionRows(
  sink: EventSink
): (SessionProjectionRow & { appRunId: string | null })[] {
  const folded = new Map<string, SessionProjectionRow & { appRunId: string | null }>()
  const rows = sink.handle.db.prepare(catalogProjectionRows).all() as (Record<string, unknown> & {
    app_run_id: string | null
    owner_key: string | null
  })[]
  for (const raw of rows) {
    const row = { ...mapSessionRow(raw), appRunId: raw.app_run_id }
    const ownerKey = raw.owner_key ?? row.sessionKey
    const mapped = ownerKey === row.sessionKey ? row : { ...row, sessionKey: ownerKey, conversationId: ownerKey }
    const prior = folded.get(ownerKey)
    if (!prior || (!prior.conversationId && mapped.conversationId)) folded.set(ownerKey, mapped)
  }
  return foldRunSessionShadows(sink, [...folded.values()])
}

/**
 * A build that registered the pending catalog row before the run's own session recorded a Provider
 * left a second row behind, still pointing at the conversation by run id. The run id is the whole
 * conversation, so that row is a shadow: the conversation lists once, and user metadata recorded on
 * the shadow fills only what the conversation row leaves empty.
 */
function shadowOfRunSession(sink: EventSink, row: SessionProjectionRow): SessionProjectionRow | undefined {
  if (row.catalog?.nativeSessionId !== null || !row.lastRunId || row.lastRunId === row.sessionKey) return undefined
  const owner = sink.getSession(row.lastRunId)
  if (!owner?.catalog) return undefined
  const agree = (a: string | null, b: string | null): boolean => a === null || b === null || a === b
  return agree(owner.provider, row.provider) && agree(owner.profile, row.profile) ? owner : undefined
}

function foldRunSessionShadows<T extends SessionProjectionRow & { appRunId: string | null }>(
  sink: EventSink,
  rows: T[]
): T[] {
  const byKey = new Map(rows.map((row) => [row.sessionKey, row]))
  return rows.filter((row) => {
    const owner = shadowOfRunSession(sink, row)
    const target = owner ? byKey.get(owner.sessionKey) : undefined
    if (!target) return true
    target.title ??= row.title
    target.pinnedAt ??= row.pinnedAt
    target.archivedAt ??= row.archivedAt
    return false
  })
}

/** Withdraws the shadows that hold no user metadata; a metadata-bearing shadow is folded, not deleted. */
export function withdrawRunSessionShadows(sink: EventSink): number {
  if (sink.isWriteIndeterminate()) return 0
  const keys = sink.handle.db.prepare(
    `SELECT session_key FROM orch_p_session
     WHERE catalog IS NOT NULL AND json_extract(catalog, '$.nativeSessionId') IS NULL`
  ).pluck().all() as string[]
  let withdrawn = 0
  for (const key of keys) {
    const row = sink.getSession(key)
    if (!row || row.activeRunId || row.title !== null || row.pinnedAt !== null || row.archivedAt !== null) continue
    if (!shadowOfRunSession(sink, row)) continue
    const payload = { sessionKey: key }
    const result = sink.execute({
      type: 'session.withdraw',
      commandId: `app-catalog-withdraw:${key}:${row.revSeq}`,
      actor: 'system',
      scope: 'system',
      at: Date.now(),
      payload,
      payloadSha256: sha256Hex(canonicalJson(payload))
    })
    if (result.kind === 'accepted') withdrawn += 1
  }
  return withdrawn
}

export function createOrchestrationCatalogAccess(getSink: () => EventSink | undefined, log = console.warn) {
  const readDetail: ReadProjectedHistorySession = (context, canonicalCwd) => {
    const sink = getSink()
    if (!sink) return undefined
    if (!context.externalSessionId) return null
    const identity = { ...context, sessionId: context.externalSessionId, cwd: canonicalCwd }
    const row = findProjectedNativeSession(sink, identity)
    if (!row && canonicalCwd !== undefined && findProjectedNativeSession(sink, { ...identity, cwd: undefined })) {
      throw new Error('会话工作目录与 catalog 不一致')
    }
    if (!row) return null
    const appRun = sink.handle.db.prepare(
      `SELECT COALESCE(run.app_run_id, session.last_run_id) AS app_run_id
       FROM ${nativeAppCatalog} WHERE session.session_key = ?`
    ).get(row.sessionKey) as { app_run_id: string | null }
    const session = projectAppSession(row, appRun.app_run_id)
    if (!session) return null
    return { session, identity: { sessionKey: row.sessionKey, ...(row.legacy ? { legacyBefore: true } : {}) } }
  }
  return {
    readDetail,
    ...createConversationProjectionAccess(getSink, log),
    deleteNative(ref: AppSessionRef, runIds: ReadonlySet<string>, actor?: string): DeleteSessionOutcome {
      const sink = getSink()
      if (!sink) return { status: 'not_present' }
      if (!sink.handle.db.open || sink.isWriteIndeterminate()) {
        return { status: 'unavailable', error: 'orchestration_write_indeterminate' }
      }
      const session = findProjectedNativeSession(sink, { ...ref, sessionId: ref.externalSessionId })
      const identity = {
        sessionId: ref.externalSessionId, provider: ref.providerId, profile: ref.agentProfileId ?? null, cwd: ref.cwd
      }
      const sessionKey = session?.sessionKey ?? deletedNativeSessionKey(sink, identity)
      if (!sessionKey) return { status: 'not_present' }
      return executeSessionDelete(sink, {
        sessionKey,
        cwd: session?.cwd ?? ref.cwd,
        unboundRunIds: [...runIds],
        nativeIdentity: scopedNativeSessionKey(identity),
        nativeSource: scopedNativeSessionKey({ ...identity, profile: null })
      }, actor ?? 'system')
    },

    deleteConversation(conversation: Conversation, actor?: string): DeleteSessionOutcome {
      const sink = getSink()
      if (!sink) return { status: 'not_present' }
      if (!sink.handle.db.open || sink.isWriteIndeterminate()) {
        return { status: 'unavailable', error: 'orchestration_write_indeterminate' }
      }
      const { id: sessionKey, cwd } = conversation
      const session = sink.getSession(sessionKey)
      if (session) {
        if (session.cwd !== cwd) return { status: 'not_present' }
        // Older run-created rows have no conversationId. Prove their ownership
        // with the dispatched run IDs from the authorized conversation ledger.
        if (session.conversationId !== sessionKey && (session.conversationId !== null || !sink.handle.db
          .prepare('SELECT 1 FROM orch_p_run WHERE session_key = ? AND run_id IN (SELECT value FROM json_each(?)) LIMIT 1')
          .get(sessionKey, canonicalJson(conversation.turns.map(turn => turn.runId))))) return { status: 'not_present' }
      } else if (!sink.handle.db
        .prepare("SELECT 1 FROM orch_event WHERE type = 'session.deleted' AND session_key = ? AND cwd = ? LIMIT 1")
        .get(sessionKey, cwd)) {
        return { status: 'not_present' }
      }
      return executeSessionDelete(sink, { sessionKey, cwd }, actor ?? 'system')
    },

    read(excludeConversation?: (id: string, cwd: string) => boolean): AppSession[] | undefined {
      const sink = getSink()
      if (!sink) return undefined
      return readCatalogProjectionRows(sink)
        .filter(row => !(row.conversationId && row.cwd !== null && excludeConversation?.(row.conversationId, row.cwd)))
        .map(({ appRunId, ...row }) => projectAppSession(row, appRunId))
        .filter((row): row is AppSession => row !== undefined)
    },

    beforeMirrorWrite(previous: readonly AppSession[], next: readonly AppSession[]): void {
      const sink = getSink()
      if (!sink) return
      const byIdentity = new Map(previous.map((row) => [identityKey(row), row]))
      const pendingByRun = new Map(previous.filter((row) => !row.externalSessionId && row.runId).map((row) => [row.runId, row]))
      sink.runInBatchTransaction(() => {
        for (const row of next) {
          const identity = identityKey(row)
          const prior = byIdentity.get(identity)
          if (prior && canonicalJson(prior) === canonicalJson(row)) continue

          const pending = row.runId ? pendingByRun.get(row.runId) : undefined
          const native = row.externalSessionId ? { ...row, sessionId: row.externalSessionId } : row
          const current = findProjectedNativeSession(sink, native) ??
            (pending ? findProjectedNativeSession(sink, pending) : undefined) ??
            sessionForAppRun(sink, row)
          registerAppCatalogSession(sink, row, { prior, current })
        }
        const kept = new Set(next.map(identityKey))
        for (const pending of pendingByRun.values()) {
          if (kept.has(identityKey(pending))) continue
          // A pending row now binds to the session under its own run id, so a withdrawn conversation
          // has to resolve there too; otherwise the deleted row would come back as a ghost.
          const session = findProjectedNativeSession(sink, pending) ?? sessionForAppRun(sink, pending)
          if (session?.catalog?.nativeSessionId !== null || session.activeRunId) continue
          const payload = { sessionKey: session.sessionKey }
          const updated = sink.execute({
            type: 'session.withdraw',
            commandId: `app-catalog-withdraw:${session.sessionKey}:${session.revSeq}`,
            actor: 'system',
            scope: 'system',
            at: Date.now(),
            payload,
            payloadSha256: sha256Hex(canonicalJson(payload))
          })
          if (updated.kind === 'rejected') throw new Error(updated.reason)
        }
      })
    }
  }
}
