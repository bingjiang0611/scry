import type { ScheduleRunStatus } from '../shared/fleet'
import type { FleetStoreCore } from './fleet-store-core'
import { readReceipt, requestHash, writeReceipt } from './fleet-store-receipts'
import {
  appendRunChange,
  isTerminalRunStatus,
  readRunRow,
  resolveCanonicalRunRow,
  scheduleRunFromRow,
  type RunRow
} from './fleet-store-runs'
import {
  FleetStoreError,
  type FleetRunStatusUpdate,
  type FleetRunStopRequest,
  type FleetRunUpdateResult
} from './fleet-store-types'

const TRANSITIONS: Readonly<Record<ScheduleRunStatus, readonly ScheduleRunStatus[]>> = {
  pending: ['pending', 'starting', 'running', 'succeeded', 'failed', 'stopped', 'skipped', 'unknown'],
  starting: ['starting', 'running', 'succeeded', 'failed', 'stopped', 'skipped', 'unknown'],
  running: ['running', 'succeeded', 'failed', 'stopped', 'skipped', 'unknown'],
  unknown: ['unknown', 'starting', 'running', 'succeeded', 'failed', 'stopped', 'skipped'],
  succeeded: ['succeeded'],
  failed: ['failed'],
  stopped: ['stopped'],
  skipped: ['skipped']
}

function nullableText(value: string | null | undefined, fallback: unknown): string | null {
  if (value === undefined) return fallback === null || fallback === undefined ? null : String(fallback)
  return value
}

export function reserveRunStop(core: FleetStoreCore, input: FleetRunStopRequest): FleetRunUpdateResult {
  const hash = requestHash(input)
  return core.tx(() => {
    const row = resolveCanonicalRunRow(core, input.runId)
    if (!row || row.schedule_id !== input.scheduleId) throw new FleetStoreError('run_not_found')
    const run = scheduleRunFromRow(row)
    const replay = readReceipt(core, 'schedule.stop', input.clientRequestId, hash)
    if (replay.found) return { run, replayed: true }
    // A receipt reserves one attempt, never a terminal outcome. A pending run can be stopped
    // locally in this same transaction, before recovery has a chance to launch it.
    writeReceipt(core, 'schedule.stop', input.clientRequestId, run.id, hash, { runId: run.id })
    if (run.status !== 'pending') return { run, replayed: false }
    return updateRunStatus(core, {
      runId: run.id, status: 'stopped', endedAt: core.now(), stopReason: input.stopReason, error: null
    })
  })
}

export function updateRunStatus(core: FleetStoreCore, input: FleetRunStatusUpdate): FleetRunUpdateResult {
  if (!isValidStatus(input.status)) throw new FleetStoreError('invalid_store_input', 'invalid_run_status')
  const hash = requestHash(input)
  return core.tx(() => {
    const row = resolveCanonicalRunRow(core, input.runId)
    if (!row) throw new FleetStoreError('run_not_found')
    const replay = readReceipt<ReturnType<typeof scheduleRunFromRow>>(core, 'run.update', input.clientRequestId, hash)
    if (replay.found) return { run: replay.value, replayed: true }
    const current = scheduleRunFromRow(row)
    const currentStatus = current.status
    const terminal = isTerminalRunStatus(currentStatus)
    if (terminal) {
      if (currentStatus !== input.status) {
        throw new FleetStoreError('terminal_run_immutable', `${currentStatus} cannot become ${input.status}`)
      }
      if (!metadataUnchanged(current, input)) {
        throw new FleetStoreError('terminal_run_immutable', 'terminal run metadata is immutable')
      }
      writeReceipt(core, 'run.update', input.clientRequestId, current.id, hash, current)
      return { run: current, replayed: true }
    }
    if (!TRANSITIONS[currentStatus].includes(input.status)) {
      throw new FleetStoreError('invalid_run_transition', `${currentStatus} cannot become ${input.status}`)
    }
    const now = core.now()
    const endedAt = input.endedAt === undefined ? current.endedAt : input.endedAt
    const next = {
      status: input.status,
      startedAt: input.startedAt === undefined ? row.started_at : input.startedAt,
      endedAt,
      machineId: nullableText(input.machineId, row.machine_id),
      machineReason: nullableText(input.machineReason, row.machine_reason),
      sessionKey: nullableText(input.sessionKey, row.session_key),
      executionRunId: nullableText(input.executionRunId, row.execution_run_id),
      model: input.model === undefined ? row.model_json : input.model === null ? null : JSON.stringify(input.model),
      stopReason: nullableText(input.stopReason, row.stop_reason),
      error: nullableText(input.error, row.error),
      scheduledFor: input.scheduledFor === undefined ? row.scheduled_for : input.scheduledFor,
      queuedFromRunId: nullableText(input.queuedFromRunId, row.queued_from_run_id),
      dependencyRunId: nullableText(input.dependencyRunId, row.dependency_run_id)
    }
    if (typeof next.scheduledFor !== 'number' || !Number.isSafeInteger(next.scheduledFor) || next.scheduledFor < 0) {
      throw new FleetStoreError('invalid_store_input', 'invalid_scheduled_for')
    }
    core.db.prepare(
      `UPDATE fleet_run SET
         status = ?, started_at = ?, ended_at = ?, machine_id = ?, machine_reason = ?, session_key = ?,
         execution_run_id = ?, model_json = ?, stop_reason = ?, error = ?, scheduled_for = ?,
         queued_from_run_id = ?, dependency_run_id = ?, updated_at = ?, version = version + 1,
         updated_by_machine = ?
       WHERE id = ?`
    ).run(
      next.status,
      next.startedAt,
      next.endedAt,
      next.machineId,
      next.machineReason,
      next.sessionKey,
      next.executionRunId,
      next.model,
      next.stopReason,
      next.error,
      next.scheduledFor,
      next.queuedFromRunId,
      next.dependencyRunId,
      now,
      core.localId,
      String(row.id)
    )
    const updated = readRunRow(core, String(row.id)) as RunRow
    appendRunChange(core, updated)
    core.audit({
      action: isTerminalRunStatus(input.status) ? 'run.terminal' : 'run.status',
      entityKind: 'run',
      entityId: String(row.id),
      groupId: String(updated.group_id),
      origin: current.origin,
      detail: { from: currentStatus, status: input.status, version: runVersion(updated) }
    })
    const run = scheduleRunFromRow(updated)
    writeReceipt(core, 'run.update', input.clientRequestId, run.id, hash, run)
    return { run, replayed: false }
  })
}

function isValidStatus(status: unknown): status is ScheduleRunStatus {
  return (
    status === 'pending' || status === 'starting' || status === 'running' || status === 'succeeded' ||
    status === 'failed' || status === 'stopped' || status === 'skipped' || status === 'unknown'
  )
}

function runVersion(row: RunRow): number {
  return Number(row.version)
}

function metadataUnchanged(current: ReturnType<typeof scheduleRunFromRow>, input: FleetRunStatusUpdate): boolean {
  if (input.startedAt !== undefined && input.startedAt !== current.startedAt) return false
  if (input.endedAt !== undefined && input.endedAt !== current.endedAt) return false
  if (input.machineId !== undefined && input.machineId !== current.machineId) return false
  if (input.machineReason !== undefined && input.machineReason !== current.machineReason) return false
  if (input.sessionKey !== undefined && input.sessionKey !== current.sessionKey) return false
  if (input.executionRunId !== undefined && input.executionRunId !== current.runId) return false
  if (input.model !== undefined && JSON.stringify(input.model) !== JSON.stringify(current.model)) return false
  if (input.stopReason !== undefined && input.stopReason !== current.stopReason) return false
  if (input.error !== undefined && input.error !== current.error) return false
  if (input.scheduledFor !== undefined && input.scheduledFor !== current.scheduledFor) return false
  if (input.queuedFromRunId !== undefined && input.queuedFromRunId !== current.queuedFromRunId) return false
  if (input.dependencyRunId !== undefined && input.dependencyRunId !== current.dependencyRunId) return false
  return true
}
