import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import type Database from 'better-sqlite3'
import type { RunRegistry, RunRegistryControl, RunRegistryState } from '../../main/run-registry'
import type { BodyStore } from './body-store'
import { canonicalJson } from './canonical-json'
import { migrateOrchestrationDatabase } from './migrations'
import { applyEventToProjection } from './projection'
import { ORCHESTRATION_MIGRATIONS } from './schema'
import { catalogFrontierKey } from './transcript-interval'
import type { OrchestrationEventRow, OrchestrationScope } from './types'

const require = createRequire(import.meta.url)

export interface DeleteSessionInput {
  sessionKey: string
  cwd: string
  actor: string
  scope: OrchestrationScope
  at: number
  /** Run IDs verified by the host's deletion scope before an older run had a projected key. */
  unboundRunIds?: readonly string[]
  nativeIdentity?: string
  nativeSource?: string
  commandId?: string
  payloadSha256?: string
}

export type DeleteSessionOutcome =
  | { status: 'deleted'; deletedBodies: number; redactedEvents: number }
  | { status: 'not_present' }
  | { status: 'unavailable'; error: string }

export interface DelegationDraftCleanupRecord {
  delegationId: string
  childSessionKey: string
  taskId: string
  parentSessionKey: string
  clientRequestId: string
}

const DELEGATION_DRAFT_CLEANUP_META_KEY = 'delegation_draft_cleanup'

function parseDelegationDraftCleanups(raw: string | undefined): DelegationDraftCleanupRecord[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is DelegationDraftCleanupRecord => {
      if (!item || typeof item !== 'object') return false
      const value = item as Record<string, unknown>
      return ['delegationId', 'childSessionKey', 'taskId', 'parentSessionKey', 'clientRequestId']
        .every((key) => typeof value[key] === 'string' && (value[key] as string).length > 0)
    })
  } catch {
    return []
  }
}

function writeDelegationDraftCleanupsInDb(db: Database.Database, records: readonly DelegationDraftCleanupRecord[]): void {
  if (records.length === 0) {
    db.prepare('DELETE FROM orch_meta WHERE key = ?').run(DELEGATION_DRAFT_CLEANUP_META_KEY)
    return
  }
  db.prepare('INSERT OR REPLACE INTO orch_meta (key, value) VALUES (?, ?)')
    .run(DELEGATION_DRAFT_CLEANUP_META_KEY, canonicalJson(records))
}

function addDelegationDraftCleanupsInDb(db: Database.Database, records: readonly DelegationDraftCleanupRecord[]): void {
  if (records.length === 0) return
  const merged = new Map<string, DelegationDraftCleanupRecord>()
  for (const record of readDelegationDraftCleanupsInDb(db)) merged.set(record.delegationId, record)
  for (const record of records) merged.set(record.delegationId, record)
  writeDelegationDraftCleanupsInDb(db, [...merged.values()])
}

export function readDelegationDraftCleanupsInDb(db: Database.Database): DelegationDraftCleanupRecord[] {
  try {
    const row = db.prepare('SELECT value FROM orch_meta WHERE key = ?').get(DELEGATION_DRAFT_CLEANUP_META_KEY) as
      | { value: string }
      | undefined
    return parseDelegationDraftCleanups(row?.value)
  } catch {
    return []
  }
}

export function removeDelegationDraftCleanupsInDb(
  db: Database.Database,
  records: readonly DelegationDraftCleanupRecord[]
): void {
  if (records.length === 0) return
  const drop = new Set(records.map((record) =>
    `${record.delegationId}\0${record.childSessionKey}\0${record.taskId}\0${record.parentSessionKey}\0${record.clientRequestId}`))
  const remaining = readDelegationDraftCleanupsInDb(db).filter((record) =>
    !drop.has(`${record.delegationId}\0${record.childSessionKey}\0${record.taskId}\0${record.parentSessionKey}\0${record.clientRequestId}`))
  writeDelegationDraftCleanupsInDb(db, remaining)
}

function externalBodySha(raw: string | null): string | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as { storage?: string; sha256?: string }
    return parsed.storage === 'external' && parsed.sha256 ? parsed.sha256 : undefined
  } catch {
    return undefined
  }
}

/**
 * data §4.7: atomically emit `session.deleted` tombstone, drop projections/outbox,
 * redact historical event preview payloads to `{"redacted":true}`, and return
 * unreferenced external body sha256s for crash-safe post-commit unlink.
 */
export function deleteSessionInDb(
  db: Database.Database,
  input: DeleteSessionInput,
  beforeCommitHook?: () => void
): { existed: boolean; redactedEvents: number } {
  let redactedEvents = 0
  let existed = false

  const tx = db.transaction(() => {
    const recordReceipt = (status: 'deleted' | 'not_present', resultSeq: number | null): void => {
      if (!input.commandId || !input.payloadSha256) return
      db.prepare(
        `INSERT INTO orch_command (
          command_id, actor, type, payload_sha256, accepted_at, status,
          reason, result, result_seq, principal, via, actor_run_id
        ) VALUES (?, ?, 'session.delete', ?, ?, 'accepted', NULL, ?, ?, ?, NULL, NULL)`
      ).run(
        input.commandId,
        input.actor,
        input.payloadSha256,
        input.at,
        canonicalJson({ sessionKey: input.sessionKey, status }),
        resultSeq,
        input.actor
      )
    }
    const sessionRow = db
      .prepare('SELECT provider, profile, cwd FROM orch_p_session WHERE session_key = ?')
      .get(input.sessionKey) as { provider: string | null; profile: string | null; cwd: string | null } | undefined
    const eventRow = db
      .prepare(`SELECT 1 FROM orch_event WHERE session_key = ? AND type != 'session.deleted'
                AND json_extract(payload, '$.redacted') IS NOT 1 LIMIT 1`)
      .get(input.sessionKey)
    db.prepare('DELETE FROM orch_usage_limit WHERE session_key = ?').run(input.sessionKey)
    db.prepare(
      `DELETE FROM orch_handoff_cursor
       WHERE session_key = ?
          OR (session_key IS NULL AND EXISTS (
                SELECT 1 FROM orch_binding AS binding
                WHERE binding.provider = orch_handoff_cursor.provider
                  AND binding.profile = orch_handoff_cursor.profile
                  AND binding.cwd = orch_handoff_cursor.cwd
                  AND binding.native_id = orch_handoff_cursor.native_session_id
                  AND binding.session_key = ?))`
    ).run(input.sessionKey, input.sessionKey)
    if (!sessionRow && !eventRow) {
      recordReceipt('not_present', null)
      return
    }
    existed = true
    db.prepare('DELETE FROM orch_meta WHERE key = ?').run(catalogFrontierKey(input.sessionKey))
    db.prepare('DELETE FROM orch_meta WHERE key = ?').run(`conversation_catalog:${input.sessionKey}`)

    const runRows = db
      .prepare(
        `SELECT run_id, body FROM orch_p_run WHERE session_key = ?
           OR (session_key IS NULL AND provider IS ? AND profile IS ? AND cwd = ?
              AND run_id IN (SELECT value FROM json_each(?)))`
      )
      .all(
        input.sessionKey, sessionRow?.provider ?? null, sessionRow?.profile ?? null, sessionRow?.cwd ?? null,
        canonicalJson(sessionRow ? input.unboundRunIds ?? [] : [])
      ) as Array<{ run_id: string; body: string | null }>
    const delegationRows = db
      .prepare(
        `SELECT delegation_id, body, stage, child_session_key, first_run_id, parent_session_key, client_request_id
         FROM orch_p_delegation WHERE parent_session_key = ? OR child_session_key = ?`
      )
      .all(input.sessionKey, input.sessionKey) as Array<{
        delegation_id: string
        body: string | null
        stage: string
        child_session_key: string
        first_run_id: string
        parent_session_key: string
        client_request_id: string
      }>
    const runIds = canonicalJson(runRows.map((row) => row.run_id))
    const candidateShas = new Set<string>()
    for (const r of runRows) {
      const sha = externalBodySha(r.body)
      if (sha) candidateShas.add(sha)
    }
    const turnRows = db
      .prepare('SELECT content_ref FROM orch_p_turn WHERE run_id IN (SELECT value FROM json_each(?))')
      .all(runIds) as Array<{ content_ref: string | null }>
    for (const r of turnRows) {
      const sha = externalBodySha(r.content_ref)
      if (sha) candidateShas.add(sha)
    }
    for (const r of delegationRows) {
      const sha = externalBodySha(r.body)
      if (sha) candidateShas.add(sha)
    }

    // A draft whose delegation never completed must be cleaned even when its pending create
    // effect is pruned below and no executor will ever see the reserved identity again.
    const draftCleanups: DelegationDraftCleanupRecord[] = []
    for (const r of delegationRows) {
      if (r.stage !== 'accepted' && r.stage !== 'failed') continue
      const childLive = db.prepare(
        `SELECT 1 FROM orch_p_session WHERE session_key = ?
         UNION ALL SELECT 1 FROM orch_p_run WHERE run_id = ? LIMIT 1`
      ).get(r.child_session_key, r.first_run_id)
      if (childLive) continue
      draftCleanups.push({
        delegationId: r.delegation_id,
        childSessionKey: r.child_session_key,
        taskId: r.first_run_id,
        parentSessionKey: r.parent_session_key,
        clientRequestId: r.client_request_id
      })
    }
    addDelegationDraftCleanupsInDb(db, draftCleanups)

    const redacted = db.prepare(
      `UPDATE orch_event SET payload = '{"redacted":true}'
       WHERE type != 'session.deleted'
         AND (
           session_key = ?
           OR run_id IN (SELECT value FROM json_each(?))
           OR (type = 'session.delegated' AND json_valid(payload)
               AND json_extract(payload, '$.parentSessionKey') = ?)
         )`
    ).run(input.sessionKey, runIds, input.sessionKey)
    redactedEvents = redacted.changes

    for (const table of ['orch_outbox', 'orch_p_interaction', 'orch_p_turn', 'orch_p_run']) {
      db.prepare(`DELETE FROM ${table} WHERE run_id IN (SELECT value FROM json_each(?))`).run(runIds)
    }
    // A pending delegation-create effect for a deleted parent/child must not run later: drop it in
    // the same transaction. Running effects stay until their lease settles so their active body
    // reference is not erased underneath them.
    if (delegationRows.length > 0) {
      db.prepare(
        `DELETE FROM orch_outbox
         WHERE kind = 'session.delegate.create' AND state = 'pending'
           AND json_valid(payload)
           AND json_extract(payload, '$.delegationId') IN (SELECT value FROM json_each(?))`
      ).run(canonicalJson(delegationRows.map((row) => row.delegation_id)))
    }

    // B3: the tombstone lives in the binding table, so pruning the event log cannot revive it.
    db.prepare(
      'UPDATE orch_binding SET deleted_at = COALESCE(deleted_at, ?), delete_epoch = delete_epoch + 1 WHERE session_key = ?'
    ).run(input.at, input.sessionKey)
    const tombstone = {
      sessionKey: input.sessionKey, cwd: input.cwd,
      ...(input.nativeIdentity ? { nativeIdentity: input.nativeIdentity } : {}),
      ...(input.nativeSource ? { nativeSource: input.nativeSource } : {})
    }
    const tombstonePayload = canonicalJson(tombstone)
    const info = db
      .prepare(
        `INSERT INTO orch_event (
          event_id, at, type, stream, session_key, run_id, cwd, command_id,
          actor, scope, payload, evidence, principal, via, actor_run_id
        ) VALUES (?, ?, 'session.deleted', ?, ?, NULL, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL)`
      )
      .run(
        randomUUID(),
        input.at,
        `session:${input.sessionKey}`,
        input.sessionKey,
        input.cwd,
        input.commandId ?? null,
        input.actor,
        input.scope,
        tombstonePayload,
        input.actor
      )
    const eventSeq = Number(info.lastInsertRowid)
    applyEventToProjection(db, {
      seq: eventSeq,
      eventId: '',
      at: input.at,
      type: 'session.deleted',
      stream: `session:${input.sessionKey}`,
      sessionKey: input.sessionKey,
      runId: null,
      cwd: input.cwd,
      commandId: input.commandId ?? null,
      actor: input.actor,
      scope: input.scope,
      payload: tombstone,
      evidence: null,
      principal: input.actor,
      via: null,
      actorRunId: null
    })
    recordReceipt('deleted', eventSeq)

    const stillReferencedByRow = new Set<string>()
    if (candidateShas.size > 0) {
      const surviving = db
        .prepare(`SELECT body FROM orch_p_run WHERE body IS NOT NULL
                  UNION ALL SELECT body FROM orch_p_delegation WHERE body IS NOT NULL`)
        .all() as Array<{ body: string }>
      for (const row of surviving) {
        const sha = externalBodySha(row.body)
        if (sha) stillReferencedByRow.add(sha)
      }
    }
    if (candidateShas.size > 0) {
      const pendingErase = db.prepare('INSERT OR IGNORE INTO orch_body_erase (session_key, sha256) VALUES (?, ?)')
      for (const sha of candidateShas) {
        // Keep a durable erasure intent even when only an active outbox effect still names the
        // body; resume defers it until that effect reaches a terminal state instead of leaking it.
        if (!stillReferencedByRow.has(sha)) pendingErase.run(input.sessionKey, sha)
      }
    }
    beforeCommitHook?.()
  })
  tx()

  return { existed, redactedEvents }
}

export function pruneEventsInDb(
  db: Database.Database,
  olderThanAt: number,
  currentPrunedThrough: number
): { deletedEvents: number; prunedThrough: number } {
  let deletedEvents = 0
  let prunedThrough = currentPrunedThrough
  const tx = db.transaction(() => {
    const candidates = db
      .prepare(
        `SELECT e.seq FROM orch_event e
         WHERE e.at < ?
           AND e.seq < (SELECT MAX(e2.seq) FROM orch_event e2 WHERE e2.stream = e.stream)`
      )
      .all(olderThanAt) as Array<{ seq: number }>
    if (candidates.length === 0) return
    const maxPruned = candidates.reduce((acc, row) => Math.max(acc, row.seq), prunedThrough)
    const del = db.prepare('DELETE FROM orch_event WHERE seq = ?')
    for (const row of candidates) {
      del.run(row.seq)
      deletedEvents += 1
    }
    prunedThrough = maxPruned
    db.prepare("INSERT OR REPLACE INTO orch_meta (key, value) VALUES ('pruned_through', ?)").run(
      String(prunedThrough)
    )
  })
  tx()
  return { deletedEvents, prunedThrough }
}

export function verifyReplayConsistencyInDb(
  db: Database.Database,
  events: OrchestrationEventRow[]
): { matches: boolean; diff?: string } {
  const DatabaseCtor = require('better-sqlite3') as typeof import('better-sqlite3')
  const mem = new DatabaseCtor(':memory:')
  try {
    migrateOrchestrationDatabase(mem, ORCHESTRATION_MIGRATIONS)
    for (const evt of events) {
      applyEventToProjection(mem, evt)
    }
    const tables = ['orch_p_session', 'orch_p_turn', 'orch_p_run', 'orch_p_interaction'] as const
    for (const table of tables) {
      const actual = canonicalJson(db.prepare(`SELECT * FROM ${table}`).all())
      const replayed = canonicalJson(mem.prepare(`SELECT * FROM ${table}`).all())
      if (actual !== replayed) {
        return { matches: false, diff: `${table} mismatch:\nactual=${actual}\nreplayed=${replayed}` }
      }
    }
    return { matches: true }
  } finally {
    mem.close()
  }
}

export function stopRunBypassingFenceInRegistry<
  State extends RunRegistryState,
  Control extends RunRegistryControl
>(
  runId: string,
  registry: RunRegistry<State, Control>,
  stopControl: (control: Control) => void
): string[] {
  const visited = new Set<string>()
  const queue = [runId]
  const stopped: string[] = []
  while (queue.length > 0) {
    const current = queue.shift()!
    if (visited.has(current)) continue
    visited.add(current)
    const entry = registry.get(current)
    if (entry && !entry.state.done) {
      stopControl(entry.control)
      stopped.push(current)
    }
    for (const active of registry.activeStates()) {
      if (active.parentRunId === current && !visited.has(active.runId)) {
        queue.push(active.runId)
      }
    }
  }
  return stopped
}

function activeOutboxNeedsBody(
  db: Database.Database,
  row: { kind: string; payload: string }
): boolean {
  if (row.kind !== 'session.delegate.create') return true
  let delegationId: unknown
  try {
    delegationId = (JSON.parse(row.payload) as { delegationId?: unknown }).delegationId
  } catch {
    return true
  }
  if (typeof delegationId !== 'string' || delegationId.length === 0) return true
  const delegation = db
    .prepare('SELECT stage FROM orch_p_delegation WHERE delegation_id = ?')
    .get(delegationId) as { stage: string } | undefined
  // Only an accepted delegation still needs its task body; terminal stages settle without reading it.
  return !delegation || delegation.stage === 'accepted'
}

export function unlinkUnreferencedExternalBodyInDb(
  db: Database.Database,
  bodyStore: BodyStore,
  sha256: string
): 'pinned' | 'referenced' | 'active_effect' | 'erased' {
  if (bodyStore.isPinned(sha256)) return 'pinned'
  const surviving = db
    .prepare(`SELECT body FROM orch_p_run WHERE body IS NOT NULL
              UNION ALL SELECT body FROM orch_p_delegation WHERE body IS NOT NULL`)
    .all() as Array<{ body: string }>
  for (const row of surviving) {
    if (externalBodySha(row.body) === sha256) return 'referenced'
  }
  const survivingTurns = db
    .prepare('SELECT content_ref FROM orch_p_turn WHERE content_ref IS NOT NULL')
    .all() as Array<{ content_ref: string }>
  for (const row of survivingTurns) {
    if (externalBodySha(row.content_ref) === sha256) return 'referenced'
  }
  const activeOutbox = db
    .prepare("SELECT kind, payload FROM orch_outbox WHERE state IN ('pending', 'running')")
    .all() as Array<{ kind: string; payload: string }>
  for (const row of activeOutbox) {
    if (row.payload.includes(sha256) && activeOutboxNeedsBody(db, row)) return 'active_effect'
  }
  bodyStore.unlinkBody(sha256)
  return 'erased'
}

export function resumeBodyErasure(
  db: Database.Database,
  bodyStore: BodyStore,
  options: { sessionKey?: string; sha256?: string; canWrite?: () => boolean } = {}
): { completed: number; erased: number; deferred: number; error?: string } {
  const select = 'SELECT session_key, sha256 FROM orch_body_erase'
  const rows = (options.sessionKey !== undefined ? db.prepare(`${select} WHERE session_key = ?`).all(options.sessionKey)
    : options.sha256 !== undefined ? db.prepare(`${select} WHERE sha256 = ?`).all(options.sha256)
    : db.prepare(select).all()) as Array<{ session_key: string; sha256: string }>
  const clear = db.prepare('DELETE FROM orch_body_erase WHERE session_key = ? AND sha256 = ?')
  let completed = 0
  let erased = 0
  let deferred = 0
  let error: string | undefined
  for (const row of rows) {
    try {
      const result = unlinkUnreferencedExternalBodyInDb(db, bodyStore, row.sha256)
      if (result === 'active_effect') {
        // Another pending/running effect may still read the bytes; keep the durable erasure row so
        // a later resume (or maintenance after that effect terminates) performs the unlink.
        deferred += 1
        continue
      }
      if (result === 'pinned') {
        // The deleting session has no remaining references. A concurrent submit
        // still owns the bytes until commit or abandonment. Retain the durable
        // erasure queue through that boundary and recheck all surviving owners.
        bodyStore.eraseAfterUnpin(row.sha256, () => {
          if (!db.open || options.canWrite?.() === false) return
          try {
            const next = resumeBodyErasure(db, bodyStore, { sha256: row.sha256, canWrite: options.canWrite })
            if (next.error) console.warn('[scry] orchestration body erasure pending:', next.error)
          } catch (failure) {
            console.warn('[scry] orchestration body erasure pending:', failure)
          }
        })
        deferred += 1
        continue
      }
      clear.run(row.session_key, row.sha256)
      completed += 1
      if (result === 'erased') erased += 1
    } catch (failure) {
      error ??= failure instanceof Error ? failure.message : String(failure)
    }
  }
  return { completed, erased, deferred, ...(error ? { error } : {}) }
}

export interface SessionErasureContext {
  db: Database.Database
  bodyStore: BodyStore
  isFenced: () => boolean
  onFenced: () => void
  bumpDeleteEpoch: (sessionKey: string) => void
  onCommitted: () => void
  beforeCommitHook?: () => void
}

/**
 * Deletes a session projection, redacts its events, and erases uncommitted bodies. Any failure
 * fences the store because the deletion outcome is then unknown.
 */
export function deleteSessionWithErasure(
  ctx: SessionErasureContext,
  input: DeleteSessionInput
): DeleteSessionOutcome {
  try {
    const { existed, redactedEvents } = deleteSessionInDb(ctx.db, input, ctx.beforeCommitHook)
    if (existed) {
      ctx.bumpDeleteEpoch(input.sessionKey)
      ctx.onCommitted()
    }
    const erased = resumeBodyErasure(ctx.db, ctx.bodyStore, {
      sessionKey: input.sessionKey,
      canWrite: () => !ctx.isFenced()
    })
    if (erased.error) return { status: 'unavailable', error: erased.error }
    if (!existed && erased.completed === 0 && erased.deferred === 0) return { status: 'not_present' }
    return { status: 'deleted', deletedBodies: erased.erased, redactedEvents }
  } catch (error) {
    ctx.onFenced()
    return { status: 'unavailable', error: error instanceof Error ? error.message : String(error) }
  }
}
