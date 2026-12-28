import type { ScheduleRun } from '../shared/fleet'
import { fleetOccurrenceId, type FleetStoreCore } from './fleet-store-core'
import { readScheduleRow } from './fleet-store-plans'
import {
  isTerminalRunStatus,
  readOccurrence,
  readRunRow,
  resolveCanonicalRunRow,
  runSyncRecordFromRow,
  type RunRow
} from './fleet-store-runs'
import type { FleetOccurrence, FleetRunSyncRecord } from './fleet-store-types'

const STATUS_RANK: Readonly<Record<ScheduleRun['status'], number>> = {
  pending: 0,
  starting: 1,
  running: 2,
  unknown: 3,
  succeeded: 4,
  failed: 4,
  stopped: 4,
  skipped: 4
}

/**
 * Total order for merging two versions of the same logical run. Terminal state
 * always dominates a non-terminal update; within the same class newer metadata
 * wins and deterministic tie-breaks keep replicas convergent.
 */
export function compareRunSyncRecords(left: FleetRunSyncRecord, right: FleetRunSyncRecord): number {
  const leftTerminal = isTerminalRunStatus(left.status)
  const rightTerminal = isTerminalRunStatus(right.status)
  if (leftTerminal !== rightTerminal) return leftTerminal ? 1 : -1
  const comparisons: Array<[number, number]> = [
    [left.updatedAt, right.updatedAt],
    [left.version, right.version],
    [STATUS_RANK[left.status], STATUS_RANK[right.status]],
    [left.endedAt ?? -1, right.endedAt ?? -1],
    [left.startedAt ?? -1, right.startedAt ?? -1]
  ]
  for (const [a, b] of comparisons) {
    if (a !== b) return a < b ? -1 : 1
  }
  const textPairs: Array<[string, string]> = [
    [left.status, right.status],
    [left.updatedByMachine, right.updatedByMachine],
    [left.machineId ?? '', right.machineId ?? ''],
    [left.sessionKey ?? '', right.sessionKey ?? ''],
    [left.runId ?? '', right.runId ?? ''],
    [left.error ?? '', right.error ?? ''],
    [left.stopReason ?? '', right.stopReason ?? '']
  ]
  for (const [a, b] of textPairs) {
    if (a !== b) return a < b ? -1 : 1
  }
  return 0
}

function statusFields(record: FleetRunSyncRecord): Pick<
  FleetRunSyncRecord,
  'status' | 'startedAt' | 'endedAt' | 'machineId' | 'machineReason' | 'sessionKey' | 'runId' | 'model' |
  'stopReason' | 'error' | 'updatedAt' | 'version' | 'updatedByMachine'
> {
  return {
    status: record.status,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    machineId: record.machineId,
    machineReason: record.machineReason,
    sessionKey: record.sessionKey,
    runId: record.runId,
    model: record.model,
    stopReason: record.stopReason,
    error: record.error,
    updatedAt: record.updatedAt,
    version: record.version,
    updatedByMachine: record.updatedByMachine
  }
}

function mergeStatus(base: FleetRunSyncRecord, existing: FleetRunSyncRecord): FleetRunSyncRecord {
  return compareRunSyncRecords(existing, base) > 0 ? { ...base, ...statusFields(existing) } : base
}

function normalizeRecord(record: FleetRunSyncRecord): FleetRunSyncRecord {
  if (record.occurrenceId !== null) return record
  if (record.trigger !== 'scheduled') return record
  return { ...record, occurrenceId: fleetOccurrenceId(record.scheduleId, record.scheduledFor) }
}

function insertRecord(core: FleetStoreCore, record: FleetRunSyncRecord, canonicalRunId: string | null): void {
  core.db.prepare(
    `INSERT INTO fleet_run (
       id, schedule_id, schedule_revision, trigger, status, scheduled_for, queued_from_run_id,
       dependency_run_id, created_at, started_at, ended_at, machine_id, machine_reason, session_key,
       execution_run_id, model_json, stop_reason, error, client_request_id, origin_json,
       occurrence_id, group_id, updated_at, version, updated_by_machine, canonical_run_id
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    record.id,
    record.scheduleId,
    record.scheduleRevision ?? null,
    record.trigger,
    record.status,
    record.scheduledFor,
    record.queuedFromRunId,
    record.dependencyRunId,
    record.createdAt,
    record.startedAt,
    record.endedAt,
    record.machineId,
    record.machineReason,
    record.sessionKey,
    record.runId,
    record.model ? JSON.stringify(record.model) : null,
    record.stopReason,
    record.error,
    record.clientRequestId,
    JSON.stringify(record.origin),
    record.occurrenceId,
    record.groupId,
    record.updatedAt,
    record.version,
    record.updatedByMachine,
    canonicalRunId
  )
}

function overwriteRecord(core: FleetStoreCore, record: FleetRunSyncRecord, canonicalRunId: string | null): void {
  core.db.prepare(
    `UPDATE fleet_run SET
       schedule_id = ?, schedule_revision = ?, trigger = ?, status = ?, scheduled_for = ?,
       queued_from_run_id = ?, dependency_run_id = ?, created_at = ?, started_at = ?, ended_at = ?,
       machine_id = ?, machine_reason = ?, session_key = ?, execution_run_id = ?, model_json = ?,
       stop_reason = ?, error = ?, client_request_id = ?, origin_json = ?, occurrence_id = ?,
       group_id = ?, updated_at = ?, version = ?, updated_by_machine = ?, canonical_run_id = ?
     WHERE id = ?`
  ).run(
    record.scheduleId,
    record.scheduleRevision ?? null,
    record.trigger,
    record.status,
    record.scheduledFor,
    record.queuedFromRunId,
    record.dependencyRunId,
    record.createdAt,
    record.startedAt,
    record.endedAt,
    record.machineId,
    record.machineReason,
    record.sessionKey,
    record.runId,
    record.model ? JSON.stringify(record.model) : null,
    record.stopReason,
    record.error,
    record.clientRequestId,
    JSON.stringify(record.origin),
    record.occurrenceId,
    record.groupId,
    record.updatedAt,
    record.version,
    record.updatedByMachine,
    canonicalRunId,
    record.id
  )
}

function pickCanonical(left: { id: string; createdAt: number; machineId: string | null }, right: { id: string; createdAt: number; machineId: string | null }): 'left' | 'right' {
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? 'left' : 'right'
  const leftMachine = left.machineId ?? ''
  const rightMachine = right.machineId ?? ''
  if (leftMachine !== rightMachine) return leftMachine < rightMachine ? 'left' : 'right'
  if (left.id !== right.id) return left.id < right.id ? 'left' : 'right'
  return 'left'
}

function upsertOccurrenceLink(core: FleetStoreCore, record: FleetRunSyncRecord, canonicalId: string, existing: FleetOccurrence | null): void {
  if (record.occurrenceId === null) return
  const now = core.now()
  if (existing) {
    if (existing.runId !== canonicalId) {
      core.db.prepare('UPDATE fleet_occurrence SET run_id = ?, updated_at = ? WHERE occurrence_id = ?')
        .run(canonicalId, now, record.occurrenceId)
    }
    return
  }
  core.db.prepare(
    `INSERT INTO fleet_occurrence
     (occurrence_id, schedule_id, trigger, scheduled_for, run_id, created_at, updated_at, created_by_machine)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(record.occurrenceId, record.scheduleId, record.trigger, record.scheduledFor, canonicalId, now, now, record.updatedByMachine)
}

// A dependency slot is named by its upstream runs. Each peer timestamps its own observation.
function sameTime(time: unknown, record: FleetRunSyncRecord): boolean {
  return time === record.scheduledFor || (record.trigger === 'dependency' && record.occurrenceId !== null)
}

function sameOccurrence(row: RunRow, record: FleetRunSyncRecord): boolean {
  return row.group_id === record.groupId && row.schedule_id === record.scheduleId && row.trigger === record.trigger &&
    row.occurrence_id === record.occurrenceId && sameTime(row.scheduled_for, record)
}

export function applyRunSyncRecord(core: FleetStoreCore, input: FleetRunSyncRecord): 'applied' | 'stale' | 'deduped' | 'blocked' {
  const record = normalizeRecord(input)
  return core.tx(() => {
    const scheduleRow = readScheduleRow(core, record.scheduleId)
    if (!scheduleRow || scheduleRow.group_id !== record.groupId) return 'blocked'
    const occurrence = record.occurrenceId === null ? null : readOccurrence(core, record.occurrenceId)
    if (occurrence && (occurrence.scheduleId !== record.scheduleId || occurrence.trigger !== record.trigger ||
        !sameTime(occurrence.scheduledFor, record))) return 'blocked'
    const existingRow = readRunRow(core, record.id)
    if (existingRow) {
      if (!sameOccurrence(existingRow, record)) return 'blocked'
      const row = existingRow.canonical_run_id === null ? existingRow : resolveCanonicalRunRow(core, record.id)
      if (!row || !sameOccurrence(row, record)) return 'blocked'
      const existing = runSyncRecordFromRow(row)
      const comparison = compareRunSyncRecords(record, existing)
      if (comparison > 0) {
        overwriteRecord(core, { ...record, id: String(row.id) }, null)
        upsertOccurrenceLink(core, record, String(row.id), occurrence)
        return 'applied'
      }
      if (comparison < 0) return 'stale'
      return 'deduped'
    }
    let canonicalRow: RunRow | undefined
    if (record.occurrenceId !== null) {
      canonicalRow = core.db
        .prepare('SELECT * FROM fleet_run WHERE occurrence_id = ? AND canonical_run_id IS NULL')
        .get(record.occurrenceId) as RunRow | undefined
    }
    if (!canonicalRow) {
      insertRecord(core, record, null)
      upsertOccurrenceLink(core, record, record.id, occurrence)
      return 'applied'
    }
    if (!sameOccurrence(canonicalRow, record)) return 'blocked'
    const canonical = runSyncRecordFromRow(canonicalRow)
    const canonicalId = String(canonicalRow.id)
    const winner = pickCanonical(
      { id: canonical.id, createdAt: canonical.createdAt, machineId: canonical.machineId },
      { id: record.id, createdAt: record.createdAt, machineId: record.machineId }
    )
    if (winner === 'right') {
      const merged = mergeStatus(record, canonical)
      core.db.prepare('UPDATE fleet_run SET canonical_run_id = ? WHERE id = ?').run(record.id, canonicalId)
      insertRecord(core, merged, null)
      upsertOccurrenceLink(core, merged, record.id, occurrence)
      return 'applied'
    }
    const merged = mergeStatus(canonical, record)
    insertRecord(core, { ...record, occurrenceId: record.occurrenceId, id: record.id }, canonicalId)
    if (compareRunSyncRecords(record, canonical) > 0) overwriteRecord(core, merged, null)
    upsertOccurrenceLink(core, merged, canonicalId, occurrence)
    return 'applied'
  })
}

export function runRecordFor(core: FleetStoreCore, runId: string): FleetRunSyncRecord | null {
  const row = resolveCanonicalRunRow(core, runId)
  return row ? runSyncRecordFromRow(row) : null
}
