import { randomUUID } from 'node:crypto'
import {
  FLEET_SCHEDULE_HISTORY_DEFAULT_LIMIT,
  FLEET_SCHEDULE_HISTORY_MAX_LIMIT,
  type FleetMachineSelectionReason,
  type FleetModelChoice,
  type FleetOrigin,
  type ScheduleRun,
  type ScheduleRunStatus,
  type ScheduleRunTrigger
} from '../shared/fleet'
import { decodeCursor, encodeCursor, fleetOccurrenceId, type FleetStoreCore } from './fleet-store-core'
import { readScheduleRow, scheduleFromRow } from './fleet-store-plans'
import { readReceipt, requestHash, writeReceipt } from './fleet-store-receipts'
import {
  FleetStoreError,
  type FleetOccurrence,
  type FleetRunCreateInput,
  type FleetRunMutationResult,
  type FleetRunPage,
  type FleetRunQuery,
  type FleetRunSyncRecord
} from './fleet-store-types'

export type RunRow = Record<string, unknown>

export const TERMINAL_RUN_STATUSES: ReadonlySet<ScheduleRunStatus> = new Set([
  'succeeded', 'failed', 'stopped', 'skipped'
])

export function isTerminalRunStatus(status: ScheduleRunStatus): boolean {
  return TERMINAL_RUN_STATUSES.has(status)
}

export function occurrenceFromRow(row: Record<string, unknown>): FleetOccurrence {
  return {
    occurrenceId: String(row.occurrence_id),
    scheduleId: String(row.schedule_id),
    trigger: String(row.trigger) as ScheduleRunTrigger,
    scheduledFor: Number(row.scheduled_for),
    runId: row.run_id === null || row.run_id === undefined ? null : String(row.run_id),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    createdByMachine: String(row.created_by_machine)
  }
}

export function runSyncRecordFromRow(row: RunRow): FleetRunSyncRecord {
  const definition: ScheduleRun = {
    id: String(row.id),
    scheduleId: String(row.schedule_id),
    ...(row.schedule_revision === null || row.schedule_revision === undefined
      ? {}
      : { scheduleRevision: Number(row.schedule_revision) }),
    trigger: String(row.trigger) as ScheduleRunTrigger,
    status: String(row.status) as ScheduleRunStatus,
    scheduledFor: Number(row.scheduled_for),
    queuedFromRunId: row.queued_from_run_id === null || row.queued_from_run_id === undefined ? null : String(row.queued_from_run_id),
    dependencyRunId: row.dependency_run_id === null || row.dependency_run_id === undefined ? null : String(row.dependency_run_id),
    createdAt: Number(row.created_at),
    startedAt: row.started_at === null || row.started_at === undefined ? null : Number(row.started_at),
    endedAt: row.ended_at === null || row.ended_at === undefined ? null : Number(row.ended_at),
    machineId: row.machine_id === null || row.machine_id === undefined ? null : String(row.machine_id),
    machineReason:
      row.machine_reason === null || row.machine_reason === undefined
        ? null
        : (String(row.machine_reason) as FleetMachineSelectionReason),
    sessionKey: row.session_key === null || row.session_key === undefined ? null : String(row.session_key),
    runId: row.execution_run_id === null || row.execution_run_id === undefined ? null : String(row.execution_run_id),
    model: row.model_json === null || row.model_json === undefined ? null : (JSON.parse(String(row.model_json)) as FleetModelChoice),
    stopReason: row.stop_reason === null || row.stop_reason === undefined ? null : (String(row.stop_reason) as ScheduleRun['stopReason']),
    error: row.error === null || row.error === undefined ? null : String(row.error),
    clientRequestId:
      row.client_request_id === null || row.client_request_id === undefined ? null : String(row.client_request_id),
    origin: JSON.parse(String(row.origin_json)) as FleetOrigin
  }
  return {
    ...definition,
    groupId: String(row.group_id),
    occurrenceId: row.occurrence_id === null || row.occurrence_id === undefined ? null : String(row.occurrence_id),
    updatedAt: Number(row.updated_at),
    version: Number(row.version),
    updatedByMachine: String(row.updated_by_machine),
    canonicalRunId:
      row.canonical_run_id === null || row.canonical_run_id === undefined ? null : String(row.canonical_run_id)
  }
}

export function scheduleRunFromRow(row: RunRow): ScheduleRun {
  const full = runSyncRecordFromRow(row)
  return {
    id: full.id,
    scheduleId: full.scheduleId,
    ...(full.scheduleRevision === undefined ? {} : { scheduleRevision: full.scheduleRevision }),
    trigger: full.trigger,
    status: full.status,
    scheduledFor: full.scheduledFor,
    queuedFromRunId: full.queuedFromRunId,
    dependencyRunId: full.dependencyRunId,
    createdAt: full.createdAt,
    startedAt: full.startedAt,
    endedAt: full.endedAt,
    machineId: full.machineId,
    machineReason: full.machineReason,
    sessionKey: full.sessionKey,
    runId: full.runId,
    model: full.model,
    stopReason: full.stopReason,
    error: full.error,
    clientRequestId: full.clientRequestId,
    origin: full.origin
  }
}

export function readRunRow(core: FleetStoreCore, runId: string): RunRow | undefined {
  return core.db.prepare('SELECT * FROM fleet_run WHERE id = ?').get(runId) as RunRow | undefined
}

export function resolveCanonicalRunRow(core: FleetStoreCore, runId: string): RunRow | undefined {
  let row = readRunRow(core, runId)
  const seen = new Set<string>()
  while (row && row.canonical_run_id !== null && row.canonical_run_id !== undefined) {
    const canonicalId = String(row.canonical_run_id)
    if (seen.has(canonicalId)) return row
    seen.add(canonicalId)
    row = readRunRow(core, canonicalId)
  }
  return row
}

export function appendRunChange(core: FleetStoreCore, row: RunRow, changeId?: string): void {
  core.appendChange({
    changeId: changeId ?? core.nextLocalChangeId(),
    entity: 'run',
    groupId: String(row.group_id),
    record: runSyncRecordFromRow(row)
  })
}

export function readOccurrence(core: FleetStoreCore, occurrenceId: string): FleetOccurrence | null {
  const row = core.db.prepare('SELECT * FROM fleet_occurrence WHERE occurrence_id = ?').get(occurrenceId) as
    | Record<string, unknown>
    | undefined
  return row ? occurrenceFromRow(row) : null
}

function validFor(value: number, key: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new FleetStoreError('invalid_store_input', `invalid_${key}`)
  return value
}

export function ensureOccurrence(
  core: FleetStoreCore,
  input: { scheduleId: string; trigger: ScheduleRunTrigger; scheduledFor: number; occurrenceId?: string; origin: FleetOrigin }
): { occurrence: FleetOccurrence; created: boolean } {
  validFor(input.scheduledFor, 'scheduled_for')
  const schedule = readScheduleRow(core, input.scheduleId)
  if (!schedule) throw new FleetStoreError('schedule_not_found')
  let occurrenceId = input.occurrenceId
  if (occurrenceId === undefined) {
    if (input.trigger !== 'scheduled') {
      throw new FleetStoreError('invalid_store_input', 'occurrence_id_required')
    }
    occurrenceId = fleetOccurrenceId(input.scheduleId, input.scheduledFor)
  }
  if (typeof occurrenceId !== 'string' || occurrenceId.length === 0 || occurrenceId.length > 128 || occurrenceId.includes('\0')) {
    throw new FleetStoreError('invalid_store_input', 'invalid_occurrence_id')
  }
  return core.tx(() => {
    const existing = core.db.prepare('SELECT * FROM fleet_occurrence WHERE occurrence_id = ?').get(occurrenceId) as
      | Record<string, unknown>
      | undefined
    if (existing) return { occurrence: occurrenceFromRow(existing), created: false }
    if (input.trigger === 'scheduled') {
      const scheduled = core.db
        .prepare("SELECT * FROM fleet_occurrence WHERE schedule_id = ? AND scheduled_for = ? AND trigger = 'scheduled'")
        .get(input.scheduleId, input.scheduledFor) as Record<string, unknown> | undefined
      if (scheduled) return { occurrence: occurrenceFromRow(scheduled), created: false }
    }
    const now = core.now()
    core.db.prepare(
      `INSERT INTO fleet_occurrence
       (occurrence_id, schedule_id, trigger, scheduled_for, run_id, created_at, updated_at, created_by_machine)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?)`
    ).run(occurrenceId, input.scheduleId, input.trigger, input.scheduledFor, now, now, core.localId)
    const occurrence = readOccurrence(core, occurrenceId) as FleetOccurrence
    return { occurrence, created: true }
  })
}

export function getOccurrence(core: FleetStoreCore, occurrenceId: string): FleetOccurrence | null {
  return readOccurrence(core, occurrenceId)
}

export function listOccurrences(core: FleetStoreCore, scheduleId: string): FleetOccurrence[] {
  const rows = core.db
    .prepare('SELECT * FROM fleet_occurrence WHERE schedule_id = ? ORDER BY scheduled_for ASC, occurrence_id ASC')
    .all(scheduleId) as Array<Record<string, unknown>>
  return rows.map(occurrenceFromRow)
}

export function createRun(core: FleetStoreCore, input: FleetRunCreateInput): FleetRunMutationResult {
  validFor(input.scheduledFor, 'scheduled_for')
  const status: ScheduleRunStatus = input.status ?? 'pending'
  // A manual caller requests the schedule by id. Time and revision are resolved by the scheduler.
  const { clientRequestId, scheduledFor, scheduleRevision, authorizedRevision, validateModels, ...intent } = input
  const hash = requestHash(input.trigger === 'manual' ? intent : { ...intent, scheduledFor, scheduleRevision })
  return core.tx(() => {
    const replay = readReceipt<ScheduleRun>(core, 'run.create', clientRequestId, hash, (id) => {
      if (input.trigger !== 'manual' || !id) return undefined
      const original = getRun(core, id)
      if (!original) return undefined
      return requestHash({
        ...intent,
        scheduledFor: original.scheduledFor,
        scheduleRevision: scheduleRevision === undefined ? undefined : original.scheduleRevision
      })
    })
    if (replay.found) {
      const row = resolveCanonicalRunRow(core, replay.value.id)
      const occurrence = row?.occurrence_id ? readOccurrence(core, String(row.occurrence_id)) : null
      return { run: replay.value, occurrence, created: false, replayed: true }
    }
    const schedule = readScheduleRow(core, input.scheduleId)
    if (!schedule || (input.trigger === 'manual' && schedule.deleted_at != null)) {
      throw new FleetStoreError('schedule_not_found')
    }
    if (authorizedRevision !== undefined && authorizedRevision !== rowRevision(schedule)) {
      throw new FleetStoreError('revision_conflict', 'The schedule changed while waiting for manual dispatch')
    }
    if (validateModels) validateModels(scheduleFromRow(schedule).models)
    const groupId = String(schedule.group_id)
    const occurrenceId =
      input.occurrenceId ??
      (input.trigger === 'scheduled' ? fleetOccurrenceId(input.scheduleId, input.scheduledFor) : null)
    let runId = input.id
    if (runId === undefined) {
      runId = input.trigger === 'scheduled' && occurrenceId !== null ? occurrenceId : randomUUID()
    }
    if (typeof runId !== 'string' || runId.length === 0 || runId.length > 128 || runId.includes('\0')) {
      throw new FleetStoreError('invalid_store_input', 'invalid_run_id')
    }
    const existingRun = readRunRow(core, runId)
    if (existingRun) {
      const canonicalRun = resolveCanonicalRunRow(core, runId) ?? existingRun
      const sameOccurrence =
        occurrenceId !== null &&
        canonicalRun.occurrence_id !== null &&
        canonicalRun.occurrence_id !== undefined &&
        String(canonicalRun.occurrence_id) === occurrenceId &&
        String(canonicalRun.schedule_id) === input.scheduleId
      if (sameOccurrence) {
        return {
          run: scheduleRunFromRow(canonicalRun),
          occurrence: readOccurrence(core, occurrenceId),
          created: false,
          replayed: false
        }
      }
      throw new FleetStoreError('invalid_store_input', 'run_exists')
    }
    let occurrence: FleetOccurrence | null = null
    if (occurrenceId !== null) {
      const ensured = ensureOccurrence(core, {
        scheduleId: input.scheduleId,
        trigger: input.trigger,
        scheduledFor: input.scheduledFor,
        occurrenceId,
        origin: input.origin
      })
      occurrence = ensured.occurrence
      if (occurrence.runId !== null) {
        const existing = resolveCanonicalRunRow(core, occurrence.runId)
        if (existing) {
          return { run: scheduleRunFromRow(existing), occurrence, created: false, replayed: false }
        }
      }
    }
    const now = core.now()
    const createdAt = input.createdAt ?? now
    core.db.prepare(
      `INSERT INTO fleet_run (
         id, schedule_id, schedule_revision, trigger, status, scheduled_for, queued_from_run_id,
         dependency_run_id, created_at, started_at, ended_at, machine_id, machine_reason, session_key,
         execution_run_id, model_json, stop_reason, error, client_request_id, origin_json,
         occurrence_id, group_id, updated_at, version, updated_by_machine, canonical_run_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, 1, ?, NULL)`
    ).run(
      runId,
      input.scheduleId,
      input.scheduleRevision ?? (rowRevision(schedule) ?? null),
      input.trigger,
      status,
      input.scheduledFor,
      input.queuedFromRunId ?? null,
      input.dependencyRunId ?? null,
      createdAt,
      input.machineId ?? null,
      input.machineReason ?? null,
      input.sessionKey ?? null,
      input.executionRunId ?? null,
      input.model ? JSON.stringify(input.model) : null,
      input.clientRequestId ?? null,
      JSON.stringify(input.origin),
      occurrenceId,
      groupId,
      now,
      core.localId
    )
    if (occurrenceId !== null) {
      core.db.prepare('UPDATE fleet_occurrence SET run_id = ?, updated_at = ? WHERE occurrence_id = ?')
        .run(runId, now, occurrenceId)
      occurrence = readOccurrence(core, occurrenceId)
    }
    const row = readRunRow(core, runId) as RunRow
    appendRunChange(core, row)
    core.audit({
      action: 'run.create',
      entityKind: 'run',
      entityId: runId,
      groupId,
      origin: input.origin,
      detail: { scheduleId: input.scheduleId, trigger: input.trigger, scheduledFor: input.scheduledFor }
    })
    const run = scheduleRunFromRow(row)
    writeReceipt(core, 'run.create', input.clientRequestId, runId, hash, run)
    return { run, occurrence, created: true, replayed: false }
  })
}

function rowRevision(row: Record<string, unknown>): number | undefined {
  return row.revision === undefined ? undefined : Number(row.revision)
}

export function getRun(core: FleetStoreCore, runId: string): ScheduleRun | null {
  const row = resolveCanonicalRunRow(core, runId)
  return row ? scheduleRunFromRow(row) : null
}

export function getRunByExecutionRunId(core: FleetStoreCore, executionRunId: string): ScheduleRun | null {
  const row = core.db
    .prepare('SELECT * FROM fleet_run WHERE execution_run_id = ? AND canonical_run_id IS NULL ORDER BY created_at DESC, id ASC LIMIT 1')
    .get(executionRunId) as RunRow | undefined
  return row ? scheduleRunFromRow(row) : null
}

// Exact session key lookup so routing and notification targets never depend on
// a bounded page scan. Row order and canonical scope match listRuns.
export function getRunBySessionKey(core: FleetStoreCore, sessionKey: string): ScheduleRun | null {
  const row = core.db
    .prepare('SELECT * FROM fleet_run WHERE session_key = ? AND canonical_run_id IS NULL ORDER BY scheduled_for DESC, created_at DESC, id ASC LIMIT 1')
    .get(sessionKey) as RunRow | undefined
  return row ? scheduleRunFromRow(row) : null
}

export function getRunRecord(core: FleetStoreCore, runId: string): FleetRunSyncRecord | null {
  const row = resolveCanonicalRunRow(core, runId)
  return row ? runSyncRecordFromRow(row) : null
}

// A replica can learn about the replacement only after it already finished.
export function hasNewerQueuedRun(core: FleetStoreCore, run: ScheduleRun): boolean {
  const latest = core.db.prepare(
    `SELECT id FROM fleet_run
     WHERE schedule_id = ? AND scheduled_for >= ? AND COALESCE(schedule_revision, 0) >= ?
       AND canonical_run_id IS NULL AND queued_from_run_id IS NOT NULL AND trigger <> 'manual'
     ORDER BY scheduled_for DESC, created_at DESC, id ASC LIMIT 1`
  ).get(run.scheduleId, run.scheduledFor, run.scheduleRevision ?? 0) as { id: string } | undefined
  return latest !== undefined && latest.id !== run.id
}

export function listRuns(core: FleetStoreCore, query: FleetRunQuery = {}): FleetRunPage {
  const limit = query.limit ?? FLEET_SCHEDULE_HISTORY_DEFAULT_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > FLEET_SCHEDULE_HISTORY_MAX_LIMIT) {
    throw new FleetStoreError('invalid_store_input', 'invalid_limit')
  }
  const clauses = ['canonical_run_id IS NULL']
  const params: unknown[] = []
  if (query.scheduleId !== undefined) {
    clauses.push('schedule_id = ?')
    params.push(query.scheduleId)
  }
  if (query.status !== undefined && query.status.length > 0) {
    clauses.push(`status IN (${query.status.map(() => '?').join(', ')})`)
    params.push(...query.status)
  }
  if (query.from !== undefined) {
    clauses.push('scheduled_for >= ?')
    params.push(query.from)
  }
  if (query.to !== undefined) {
    clauses.push('scheduled_for <= ?')
    params.push(query.to)
  }
  const baseWhere = clauses.join(' AND ')
  const totalRow = core.db.prepare(`SELECT COUNT(*) AS count FROM fleet_run WHERE ${baseWhere}`).get(...params) as { count?: number }
  const pageParams = [...params]
  const cursor = decodeCursor(query.cursor)
  if (cursor !== undefined) {
    const parts = cursor.split(':')
    const scheduledFor = Number(parts[0])
    const createdAt = Number(parts[1])
    const id = parts.slice(2).join(':')
    if (parts.length < 3 || !Number.isSafeInteger(scheduledFor) || !Number.isSafeInteger(createdAt) || id.length === 0) {
      throw new FleetStoreError('invalid_store_input', 'invalid_cursor')
    }
    clauses.push('(scheduled_for < ? OR (scheduled_for = ? AND (created_at < ? OR (created_at = ? AND id > ?))))')
    pageParams.push(scheduledFor, scheduledFor, createdAt, createdAt, id)
  }
  const rows = core.db
    .prepare(`SELECT * FROM fleet_run WHERE ${clauses.join(' AND ')} ORDER BY scheduled_for DESC, created_at DESC, id ASC LIMIT ?`)
    .all(...pageParams, limit + 1) as RunRow[]
  const page = rows.slice(0, limit)
  const last = page[page.length - 1]
  const nextCursor = rows.length > limit && last
    ? encodeCursor(`${String(last.scheduled_for)}:${String(last.created_at)}:${String(last.id)}`)
    : null
  return { runs: page.map(scheduleRunFromRow), nextCursor, total: Number(totalRow?.count ?? 0) }
}
