import type Database from 'better-sqlite3'
import { TERMINAL_LIFECYCLE_SQL } from './run-transitions'
import { canonicalJson } from './canonical-json'
import { DELEGATION_WAKE_COMMAND_PREFIX } from './run-metadata'
import { normalizeManagedWakeCancelReason, ORCH_WAKE_CANCEL_REASON_SQL_FUNCTION } from './schema'

export const OUTBOX_DONE_RETENTION_MS = 72 * 3_600_000
export const OUTBOX_DEAD_RETENTION_MS = 30 * 24 * 3_600_000
/** 决定 C: events stay 30 days, and anything still retained must decode under the current build. */
export const DEFAULT_EVENT_RETENTION_MS = 30 * 24 * 3_600_000
const DEFAULT_BATCH_SIZE = 500

export interface PruneOptions {
  now: number
  eventRetentionMs?: number
  batchSize?: number
  /** Hard cap on pages per run so a large backlog cannot hold the writer forever. */
  maxBatches?: number
}

export interface PruneReport {
  deletedEvents: number
  deletedOutbox: number
  deletedReceipts: number
  clearedInlineBodies: number
  queuedBodyErasures: number
  prunedThrough: number
  wroteWatermarkFirst: boolean
  batches: number
}

const APPLIED_SEQ_KEY = 'projection_applied_seq'
const PRUNED_THROUGH_KEY = 'pruned_through'

function readMetaNumber(db: Database.Database, key: string): number {
  const raw = db.prepare('SELECT value FROM orch_meta WHERE key = ?').pluck().get(key) as string | undefined
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : 0
}

function writeMeta(db: Database.Database, key: string, value: number): void {
  db.prepare('INSERT OR REPLACE INTO orch_meta (key, value) VALUES (?, ?)').run(key, String(value))
}

/**
 * B2 (data §4.8): prunes event rows before `retentionMs` while never crossing the position any
 * projection has applied, never removing the newest event of a stream, and never removing an
 * event that still anchors a live outbox row. The watermark is written first so a crash can only
 * under-prune.
 */
export function pruneOrchestrationInDb(db: Database.Database, options: PruneOptions): PruneReport {
  const now = options.now
  const retentionMs = options.eventRetentionMs ?? DEFAULT_EVENT_RETENTION_MS
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE)
  const maxBatches = Math.max(1, options.maxBatches ?? 20)
  const cutoff = now - retentionMs
  const report: PruneReport = {
    deletedEvents: 0,
    deletedOutbox: 0,
    deletedReceipts: 0,
    clearedInlineBodies: 0,
    queuedBodyErasures: 0,
    prunedThrough: readMetaNumber(db, PRUNED_THROUGH_KEY),
    wroteWatermarkFirst: false,
    batches: 0
  }

  const appliedSeq = readMetaNumber(db, APPLIED_SEQ_KEY)

  const selectBatch = db.prepare(
    `SELECT e.seq FROM orch_event e
     WHERE e.at < :cutoff
       AND e.seq <= :applied
       AND e.seq < (SELECT MAX(head.seq) FROM orch_event head WHERE head.stream = e.stream)
       AND NOT EXISTS (
         SELECT 1 FROM orch_outbox o
         WHERE o.state IN ('pending', 'running') AND o.run_id IS NOT NULL AND o.run_id = e.run_id
           AND o.causation_seq > e.seq
       )
     ORDER BY e.seq ASC
     LIMIT :batch`
  )
  const deleteRow = db.prepare('DELETE FROM orch_event WHERE seq = ?')

  // The watermark must lead the deletes it authorises. Plan a bounded page set up front.
  const planned = selectBatch.all({ cutoff, applied: appliedSeq, batch: batchSize * maxBatches }) as Array<{
    seq: number
  }>
  const tx = db.transaction(() => {
    if (planned.length > 0) {
      const highest = planned.reduce((acc, row) => Math.max(acc, row.seq), 0)
      if (highest > report.prunedThrough) {
        writeMeta(db, PRUNED_THROUGH_KEY, highest)
        report.prunedThrough = highest
      }
    }
    report.wroteWatermarkFirst = true
    for (let page = 0; page < maxBatches; page += 1) {
      const rows = selectBatch.all({ cutoff, applied: appliedSeq, batch: batchSize }) as Array<{ seq: number }>
      if (rows.length === 0) break
      report.batches += 1
      for (const row of rows) {
        deleteRow.run(row.seq)
        report.deletedEvents += 1
      }
      if (rows.length < batchSize) break
    }

    report.deletedOutbox = db
      .prepare(
        `DELETE FROM orch_outbox
         WHERE (state = 'done' AND completed_at IS NOT NULL AND completed_at < ?)
            OR (state IN ('failed', 'voided') AND completed_at IS NOT NULL AND completed_at < ?)`
      )
      .run(now - OUTBOX_DONE_RETENTION_MS, now - OUTBOX_DEAD_RETENTION_MS).changes

    // B4: device/user receipts and resolveIntent tombstones are permanent; system and effect
    // receipts exist only to make their own commands idempotent, so they expire with the events.
    report.deletedReceipts = db
      .prepare(
        `DELETE FROM orch_command
         WHERE type != 'run.resolve_intent'
           AND (actor = 'system' OR actor LIKE 'effect:%')
           AND accepted_at < ?`
      )
      .run(cutoff).changes

    report.clearedInlineBodies = clearFinishedInlineBodies(db)
    const delegationErasures = queueRetainedBodyErasures(db, now - retentionMs)
    report.clearedInlineBodies += delegationErasures.clearedInline
    report.queuedBodyErasures = delegationErasures.queued
    scrubRetainedCancellationText(db, cutoff, batchSize, maxBatches)
  })
  tx()
  return report
}

/**
 * Stream heads survive retention for replay and cursors, but arbitrary cancellation text must not.
 * Keep the structural fields and a managed wake's normalized control tokens, and drop the rest.
 */
function scrubRetainedCancellationText(db: Database.Database, olderThanAt: number, batchSize: number, maxBatches: number): void {
  const select = db.prepare(
    `WITH expired AS (
       SELECT e.seq, e.type, e.payload,
              CASE WHEN EXISTS (
                SELECT 1 FROM orch_p_run r
                 WHERE r.run_id = e.run_id
                   AND COALESCE(r.intent_command_id, '') GLOB ?
              ) THEN 1 ELSE 0 END AS managed_wake
         FROM orch_event e
        WHERE e.seq > ?
          AND e.at < ?
          AND e.type IN ('run.cancelled', 'run.stop_requested', 'turn.delivery')
          AND json_valid(e.payload)
          AND (json_type(e.payload, '$.reason') IS NOT NULL OR json_type(e.payload, '$.detail') IS NOT NULL)
     )
     SELECT seq, type, payload, managed_wake
       FROM expired
      WHERE json_type(payload, '$.detail') IS NOT NULL
         OR NOT (
              type = 'run.cancelled' AND managed_wake = 1
              AND json_type(payload, '$.reason') = 'text'
              AND json_extract(payload, '$.reason') IS
                  ${ORCH_WAKE_CANCEL_REASON_SQL_FUNCTION}(json_extract(payload, '$.reason'))
            )
      ORDER BY seq ASC
      LIMIT ?`
  )
  const update = db.prepare('UPDATE orch_event SET payload = ? WHERE seq = ?')
  let afterSeq = -1
  for (let page = 0; page < maxBatches; page += 1) {
    const rows = select.all(`${DELEGATION_WAKE_COMMAND_PREFIX}*`, afterSeq, olderThanAt, batchSize) as Array<{
      seq: number
      type: string
      payload: string
      managed_wake: number
    }>
    if (rows.length === 0) break
    for (const row of rows) {
      afterSeq = row.seq
      let payload: Record<string, unknown>
      try {
        const parsed = JSON.parse(row.payload) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        payload = parsed as Record<string, unknown>
      } catch {
        continue
      }
      const next = { ...payload }
      let changed = false
      if ('detail' in next) {
        delete next.detail
        changed = true
      }
      if ('reason' in next) {
        const normalized = row.type === 'run.cancelled' && row.managed_wake === 1
          ? normalizeManagedWakeCancelReason(next.reason)
          : null
        if (normalized === null || normalized !== next.reason) {
          if (normalized === null) delete next.reason
          else next.reason = normalized
          changed = true
        }
      }
      if (changed) update.run(canonicalJson(next), row.seq)
    }
    if (rows.length < batchSize) break
  }
}

/** Drops inline prompt bytes from outbox rows that can no longer be dispatched. */
function clearFinishedInlineBodies(db: Database.Database): number {
  const rows = db
    .prepare(
      `SELECT effect_id, payload FROM orch_outbox
       WHERE state IN ('done', 'failed', 'voided')
         AND json_extract(payload, '$.body.storage') = 'inline'`
    )
    .all() as Array<{ effect_id: string; payload: string }>
  if (rows.length === 0) return 0
  const update = db.prepare('UPDATE orch_outbox SET payload = ? WHERE effect_id = ?')
  let cleared = 0
  for (const row of rows) {
    const payload = JSON.parse(row.payload) as { body?: { storage: string; sha256?: string; bytes?: number } }
    if (!payload.body || !('inline' in payload.body)) continue
    const { sha256, bytes } = payload.body
    update.run(canonicalJson({ ...payload, body: { storage: 'inline', ...(sha256 ? { sha256 } : {}), ...(bytes ? { bytes } : {}) } }), row.effect_id)
    cleared += 1
  }
  return cleared
}

/**
 * B2.4 (data §4.7): delegated task bodies and terminal run external bodies are dispatch input, not
 * evidence, and are no longer needed once settled past the retention window. Retired delegation
 * rows drop inline bytes or external references, their retained `session.delegated` event payload
 * is redacted in place (the newest event of a stream is never pruned), and external blobs go
 * through the durable `orch_body_erase` queue so unlink failures are retried instead of
 * resurrecting the bytes.
 */
function queueRetainedBodyErasures(
  db: Database.Database,
  olderThanAt: number
): { queued: number; clearedInline: number } {
  const insert = db.prepare('INSERT OR IGNORE INTO orch_body_erase (session_key, sha256) VALUES (?, ?)')
  const clearRunReference = db.prepare('UPDATE orch_p_run SET body = ? WHERE run_id = ?')
  const clearDelegationReference = db.prepare('UPDATE orch_p_delegation SET body = ? WHERE delegation_id = ?')
  let queued = 0
  let clearedInline = 0

  const runs = db
    .prepare(
      `SELECT run_id, body FROM orch_p_run
       WHERE lifecycle IN ${TERMINAL_LIFECYCLE_SQL}
         AND body IS NOT NULL
         AND COALESCE(settled_at, recovered_at) IS NOT NULL
         AND COALESCE(settled_at, recovered_at) < ?`
    )
    .all(olderThanAt) as Array<{ run_id: string; body: string }>
  for (const row of runs) {
    let descriptor: { storage?: string; sha256?: string; bytes?: number } | null = null
    try {
      descriptor = JSON.parse(row.body) as { storage?: string; sha256?: string; bytes?: number }
    } catch {
      continue
    }
    if (descriptor?.storage !== 'external' || !descriptor.sha256) continue
    // Drop this row's pin before queuing, mirroring delegation retirement below, so the durable
    // unlink cannot mistake the expired row itself for a surviving active reference.
    clearRunReference.run(
      canonicalJson({
        storage: 'inline',
        sha256: descriptor.sha256,
        ...(descriptor.bytes ? { bytes: descriptor.bytes } : {})
      }),
      row.run_id
    )
    queued += insert.run(`run:${row.run_id}`, descriptor.sha256).changes
  }

  // One pass over the event table yields both retirement gates and redaction targets instead of
  // rescanning it per historical delegation row. Already-redacted events are excluded so repeated
  // retention passes do not rewrite them.
  const eventState = db
    .prepare(
      `SELECT seq, type,
              CASE WHEN json_valid(payload) THEN json_extract(payload, '$.delegationId') END AS delegation_id
       FROM orch_event
       WHERE json_valid(payload)
         AND (
           (type = 'session.delegation_failed' AND at >= ?)
           OR (type = 'session.delegated' AND json_extract(payload, '$.redacted') IS NOT 1)
         )`
    )
    .all(olderThanAt) as Array<{ seq: number; type: string; delegation_id: unknown }>
  const recentFailed = new Set<string>()
  const unredactedSeqs = new Map<string, number[]>()
  for (const event of eventState) {
    if (typeof event.delegation_id !== 'string' || event.delegation_id.length === 0) continue
    if (event.type === 'session.delegation_failed') {
      recentFailed.add(event.delegation_id)
    } else if (event.type === 'session.delegated') {
      const seqs = unredactedSeqs.get(event.delegation_id)
      if (seqs) seqs.push(event.seq)
      else unredactedSeqs.set(event.delegation_id, [event.seq])
    }
  }

  const delegations = db
    .prepare(
      `SELECT d.delegation_id, d.body, d.stage,
              COALESCE(r.settled_at, r.recovered_at) AS run_retired_at,
              CASE WHEN r.lifecycle IN ${TERMINAL_LIFECYCLE_SQL} THEN 1 ELSE 0 END AS run_terminal
       FROM orch_p_delegation d
       LEFT JOIN orch_p_run r ON r.run_id = d.first_run_id
       WHERE d.stage IN ('failed', 'ready', 'dispatching')
         AND (
           (CASE WHEN json_valid(d.body) THEN
              (json_extract(d.body, '$.storage') = 'external'
               OR (json_extract(d.body, '$.storage') = 'inline' AND json_type(d.body, '$.inline') IS NOT NULL))
            ELSE 0 END)
           OR d.delegation_id IN (SELECT value FROM json_each(?))
         )`
    )
    .all(JSON.stringify([...unredactedSeqs.keys()])) as Array<{
      delegation_id: string
      body: string | null
      stage: string
      run_retired_at: number | null
      run_terminal: number
    }>
  const redactSeqs: number[] = []
  for (const row of delegations) {
    const retired = row.stage === 'failed'
      ? !recentFailed.has(row.delegation_id)
      : row.run_terminal === 1 && row.run_retired_at !== null && row.run_retired_at < olderThanAt
    if (!retired) continue
    const eventSeqs = unredactedSeqs.get(row.delegation_id)
    if (eventSeqs) redactSeqs.push(...eventSeqs)
    if (!row.body) continue
    let descriptor: { storage?: string; sha256?: string; bytes?: number; inline?: string } | null = null
    try {
      descriptor = JSON.parse(row.body) as { storage?: string; sha256?: string; bytes?: number; inline?: string }
    } catch {
      continue
    }
    if (!descriptor) continue
    if (descriptor.storage === 'external') {
      if (!descriptor.sha256) continue
      // The task bytes are no longer readable by any lifecycle stage. Drop the external reference
      // before queuing, mirroring clearFinishedInlineBodies for outbox rows, so the row cannot pin
      // the blob forever while the durable unlink is resumed.
      clearDelegationReference.run(
        canonicalJson({
          storage: 'inline',
          sha256: descriptor.sha256,
          ...(descriptor.bytes ? { bytes: descriptor.bytes } : {})
        }),
        row.delegation_id
      )
      queued += insert.run(`delegation:${row.delegation_id}`, descriptor.sha256).changes
      continue
    }
    if (descriptor.storage === 'inline' && 'inline' in descriptor) {
      clearDelegationReference.run(
        canonicalJson({
          storage: 'inline',
          ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
          ...(descriptor.bytes ? { bytes: descriptor.bytes } : {})
        }),
        row.delegation_id
      )
      clearedInline += 1
    }
  }
  if (redactSeqs.length > 0) {
    db.prepare(
      `UPDATE orch_event SET payload = '{"redacted":true}'
       WHERE seq IN (SELECT value FROM json_each(?))`
    ).run(JSON.stringify(redactSeqs))
  }
  return { queued, clearedInline }
}
