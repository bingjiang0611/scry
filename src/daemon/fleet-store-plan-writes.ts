import type { AgentPermissionMode } from '../shared/runtime-types'
import type { FleetOrigin, Schedule, ScheduleDraft, SchedulePatch, ScheduleState, ScheduleStateInput } from '../shared/fleet'
import { nextOccurrence } from '../shared/fleet-clock'
import { isAgentPermissionMode, originMachineId, type FleetStoreCore } from './fleet-store-core'
import {
  appendPlanChange,
  assertDependencyGraph,
  readScheduleRow,
  scheduleFromRow,
  type ScheduleRow
} from './fleet-store-plans'
import { readReceipt, requestHash, writeReceipt } from './fleet-store-receipts'
import {
  FleetStoreError,
  type FleetScheduleCompleteInput,
  type FleetScheduleDeleteInput,
  type FleetScheduleDeleteResult,
  type FleetScheduleMutationResult,
  type FleetScheduleStateInput,
  type FleetScheduleUpdateInput
} from './fleet-store-types'

const PATCH_FIELDS: ReadonlySet<string> = new Set([
  'name', 'prompt', 'trigger', 'workspace', 'placement', 'strict',
  'models', 'notification', 'overlap', 'dependsOn', 'state'
])

function requireLiveRow(core: FleetStoreCore, scheduleId: string): ScheduleRow {
  const row = readScheduleRow(core, scheduleId)
  if (!row || (row.deleted_at !== null && row.deleted_at !== undefined)) {
    throw new FleetStoreError('schedule_not_found')
  }
  return row
}

function assertRevision(row: ScheduleRow, expectedRevision: number): void {
  if (Number(row.revision) !== expectedRevision) {
    throw new FleetStoreError(
      'revision_conflict',
      `schedule revision is ${String(row.revision)}, expected ${String(expectedRevision)}`
    )
  }
}

function mergePatch(draft: ScheduleDraft, patch: SchedulePatch): { draft: ScheduleDraft; state: ScheduleStateInput | null } {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new FleetStoreError('invalid_store_input', 'invalid_patch')
  }
  const entries = Object.entries(patch as Record<string, unknown>)
  const merged: Record<string, unknown> = { ...draft }
  for (const [key, value] of entries) {
    if (!PATCH_FIELDS.has(key)) throw new FleetStoreError('invalid_store_input', `unknown_patch_field:${key}`)
    if (value === undefined) continue
    if (key === 'state') continue
    merged[key] = value
  }
  let state: ScheduleStateInput | null = null
  if (patch.state !== undefined) {
    if ((patch.state as string) === 'completed') {
      throw new FleetStoreError('schedule_completed', 'completed is read-only; use completeSchedule')
    }
    if (patch.state !== 'active' && patch.state !== 'paused') {
      throw new FleetStoreError('invalid_store_input', 'invalid_schedule_state')
    }
    state = patch.state
  }
  return { draft: { ...merged, strict: merged.strict === true } as unknown as ScheduleDraft, state }
}

function nextRunAtValue(value: number | null | undefined): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new FleetStoreError('invalid_store_input', 'invalid_next_run_at')
  }
  return value
}

function writeScheduleRow(
  core: FleetStoreCore,
  row: ScheduleRow,
  changes: {
    draft?: ScheduleDraft
    state?: ScheduleState
    revision: number
    updatedAt: number
    nextRunAt?: number | null
    origin: FleetOrigin
    deleted?: { at: number | null; origin: FleetOrigin | null; byMachine: string | null }
  }
): ScheduleRow {
  const nextRunAt = changes.nextRunAt === undefined ? row.next_run_at : changes.nextRunAt
  const draftJson = changes.draft === undefined ? row.draft_json : JSON.stringify(changes.draft)
  const deletedAt = changes.deleted === undefined ? row.deleted_at : changes.deleted.at
  const deletedOrigin = changes.deleted === undefined ? row.deleted_origin_json : (changes.deleted.origin ? JSON.stringify(changes.deleted.origin) : null)
  const deletedBy = changes.deleted === undefined ? row.deleted_by_machine : changes.deleted.byMachine
  core.db.prepare(
    `UPDATE fleet_schedule SET
       state = ?, draft_json = ?, revision = ?, updated_at = ?, next_run_at = ?,
       deleted_at = ?, deleted_origin_json = ?, deleted_by_machine = ?,
       updated_by_machine = ?, updated_by_origin_json = ?
     WHERE id = ?`
  ).run(
    changes.state ?? String(row.state),
    draftJson,
    changes.revision,
    changes.updatedAt,
    nextRunAt,
    deletedAt,
    deletedOrigin,
    deletedBy,
    core.localId,
    JSON.stringify(changes.origin),
    String(row.id)
  )
  return readScheduleRow(core, String(row.id)) as ScheduleRow
}

function resolveNextOccurrence(trigger: ScheduleDraft['trigger'], now: number): number | null {
  try {
    return nextOccurrence(trigger, now)
  } catch (error) {
    throw new FleetStoreError('invalid_store_input', error instanceof Error ? error.message : 'invalid_trigger')
  }
}

function resolveStateChange(
  current: Schedule,
  trigger: ScheduleDraft['trigger'],
  targetState: ScheduleState,
  triggerChanged: boolean,
  now: number
): { state: ScheduleState; nextRunAt: number | null | undefined } {
  if (targetState === 'paused') return { state: 'paused', nextRunAt: null }
  if (targetState === 'active' && (current.state === 'paused' || triggerChanged || current.nextRunAt === null)) {
    const resolved = resolveNextOccurrence(trigger, now)
    return resolved === null
      ? { state: 'completed', nextRunAt: null }
      : { state: 'active', nextRunAt: resolved }
  }
  return { state: targetState, nextRunAt: undefined }
}

function normalizedCronExpression(expression: unknown): string | null {
  return typeof expression === 'string' ? expression.trim().split(/\s+/).join(' ').toUpperCase() : null
}

/** Compares triggers by meaning, ignoring field order and cosmetic cron formatting. */
function sameTrigger(left: ScheduleDraft['trigger'], right: ScheduleDraft['trigger']): boolean {
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  if (left.kind !== right.kind) return false
  if (left.kind === 'once' && right.kind === 'once') return left.at === right.at
  if (left.kind === 'interval' && right.kind === 'interval') {
    return left.everyMs === right.everyMs && left.anchorAt === right.anchorAt
  }
  if (left.kind === 'cron' && right.kind === 'cron') {
    const leftExpression = normalizedCronExpression(left.expression)
    const rightExpression = normalizedCronExpression(right.expression)
    return (
      leftExpression !== null &&
      leftExpression === rightExpression &&
      left.timezone === right.timezone
    )
  }
  return false
}

export function updateSchedule(core: FleetStoreCore, input: FleetScheduleUpdateInput): FleetScheduleMutationResult {
  const scheduleNextRun = input.scheduleNextRun === true
  const explicitNextRunAt = scheduleNextRun ? undefined : nextRunAtValue(input.nextRunAt)
  // Computed nextRunAt is resolved inside the transaction, so it must stay out of the retry hash.
  const hash = requestHash({
    scheduleId: input.scheduleId,
    expectedRevision: input.expectedRevision,
    patch: input.patch,
    origin: input.origin,
    ...(scheduleNextRun
      ? { scheduleNextRun: true, callerPermissionCeiling: input.callerPermissionCeiling }
      : { nextRunAt: explicitNextRunAt })
  })
  return core.tx(() => {
    const replay = readReceipt<Schedule>(core, 'schedule.update', input.clientRequestId, hash)
    if (replay.found) return { schedule: replay.value, replayed: true }
    const row = requireLiveRow(core, input.scheduleId)
    if (String(row.state) === 'completed') throw new FleetStoreError('schedule_completed')
    if (input.patch?.dependsOn !== undefined) {
      assertDependencyGraph(core, input.scheduleId, input.patch.dependsOn)
    }
    assertRevision(row, input.expectedRevision)
    const current = scheduleFromRow(row)
    const merged = mergePatch(current, input.patch)
    input.validateModels?.(merged.draft.models)
    const revision = Number(row.revision) + 1
    const now = core.now()
    let state: ScheduleState | undefined = merged.state ?? undefined
    let nextRunAt = explicitNextRunAt
    if (scheduleNextRun) {
      const triggerChanged =
        input.patch.trigger !== undefined && !sameTrigger(current.trigger, merged.draft.trigger)
      const resolved = resolveStateChange(
        current,
        merged.draft.trigger,
        merged.state ?? current.state,
        triggerChanged,
        now
      )
      state = resolved.state
      nextRunAt = resolved.nextRunAt
    }
    const next = writeScheduleRow(core, row, {
      draft: merged.draft,
      state,
      revision,
      updatedAt: now,
      nextRunAt,
      origin: input.origin
    })
    appendPlanChange(core, next)
    core.audit({
      action: 'schedule.update',
      entityKind: 'schedule',
      entityId: input.scheduleId,
      groupId: String(next.group_id),
      origin: input.origin,
      detail: { revision, state: next.state, nextRunAt: next.next_run_at, fields: Object.keys(input.patch) }
    })
    const schedule = scheduleFromRow(next)
    writeReceipt(core, 'schedule.update', input.clientRequestId, input.scheduleId, hash, schedule)
    return { schedule, replayed: false }
  })
}

export function deleteSchedule(core: FleetStoreCore, input: FleetScheduleDeleteInput): FleetScheduleDeleteResult {
  const hash = requestHash({
    scheduleId: input.scheduleId,
    expectedRevision: input.expectedRevision,
    origin: input.origin,
    callerPermissionCeiling: input.callerPermissionCeiling
  })
  return core.tx(() => {
    const replay = readReceipt<{ deleted: true; scheduleId: string }>(core, 'schedule.delete', input.clientRequestId, hash)
    if (replay.found) return { ...replay.value, replayed: true }
    const row = requireLiveRow(core, input.scheduleId)
    assertRevision(row, input.expectedRevision)
    const now = core.now()
    const revision = Number(row.revision) + 1
    const next = writeScheduleRow(core, row, {
      revision,
      updatedAt: now,
      nextRunAt: null,
      origin: input.origin,
      deleted: { at: now, origin: input.origin, byMachine: core.localId }
    })
    appendPlanChange(core, next)
    core.audit({
      action: 'schedule.delete',
      entityKind: 'schedule',
      entityId: input.scheduleId,
      groupId: String(next.group_id),
      origin: input.origin,
      detail: { revision }
    })
    const response: { deleted: true; scheduleId: string } = { deleted: true, scheduleId: input.scheduleId }
    writeReceipt(core, 'schedule.delete', input.clientRequestId, input.scheduleId, hash, response)
    return { ...response, replayed: false }
  })
}

export function setScheduleState(core: FleetStoreCore, input: FleetScheduleStateInput): FleetScheduleMutationResult {
  if (input.state !== 'active' && input.state !== 'paused') {
    throw new FleetStoreError('invalid_store_input', 'invalid_schedule_state')
  }
  const hash = requestHash({
    scheduleId: input.scheduleId,
    state: input.state,
    expectedRevision: input.expectedRevision,
    origin: input.origin
  })
  return core.tx(() => {
    const replay = readReceipt<Schedule>(core, 'schedule.state', input.clientRequestId, hash)
    if (replay.found) return { schedule: replay.value, replayed: true }
    const row = requireLiveRow(core, input.scheduleId)
    if (String(row.state) === 'completed') throw new FleetStoreError('schedule_completed')
    assertRevision(row, input.expectedRevision)
    const current = scheduleFromRow(row)
    const revision = Number(row.revision) + 1
    const now = core.now()
    const resolved = resolveStateChange(current, current.trigger, input.state, false, now)
    const next = writeScheduleRow(core, row, {
      state: resolved.state,
      revision,
      updatedAt: now,
      nextRunAt: resolved.nextRunAt,
      origin: input.origin
    })
    appendPlanChange(core, next)
    core.audit({
      action: 'schedule.state',
      entityKind: 'schedule',
      entityId: input.scheduleId,
      groupId: String(next.group_id),
      origin: input.origin,
      detail: { state: next.state, revision, nextRunAt: next.next_run_at }
    })
    const schedule = scheduleFromRow(next)
    writeReceipt(core, 'schedule.state', input.clientRequestId, input.scheduleId, hash, schedule)
    return { schedule, replayed: false }
  })
}

export function completeSchedule(core: FleetStoreCore, input: FleetScheduleCompleteInput): FleetScheduleMutationResult {
  const hash = requestHash({
    scheduleId: input.scheduleId,
    expectedRevision: input.expectedRevision,
    origin: input.origin
  })
  return core.tx(() => {
    const replay = readReceipt<Schedule>(core, 'schedule.complete', input.clientRequestId, hash)
    if (replay.found) return { schedule: replay.value, replayed: true }
    const row = requireLiveRow(core, input.scheduleId)
    assertRevision(row, input.expectedRevision)
    if (String(row.state) === 'completed') {
      return { schedule: scheduleFromRow(row), replayed: true }
    }
    const revision = Number(row.revision) + 1
    const now = core.now()
    const next = writeScheduleRow(core, row, {
      state: 'completed',
      revision,
      updatedAt: now,
      nextRunAt: null,
      origin: input.origin
    })
    appendPlanChange(core, next)
    core.audit({
      action: 'schedule.complete',
      entityKind: 'schedule',
      entityId: input.scheduleId,
      groupId: String(next.group_id),
      origin: input.origin,
      detail: { revision }
    })
    const schedule = scheduleFromRow(next)
    writeReceipt(core, 'schedule.complete', input.clientRequestId, input.scheduleId, hash, schedule)
    return { schedule, replayed: false }
  })
}

export function restoreSchedule(core: FleetStoreCore, input: FleetScheduleCompleteInput): FleetScheduleMutationResult {
  const hash = requestHash({
    scheduleId: input.scheduleId,
    expectedRevision: input.expectedRevision,
    origin: input.origin
  })
  return core.tx(() => {
    const replay = readReceipt<Schedule>(core, 'schedule.restore', input.clientRequestId, hash)
    if (replay.found) return { schedule: replay.value, replayed: true }
    const row = readScheduleRow(core, input.scheduleId)
    if (!row || row.deleted_at === null || row.deleted_at === undefined) {
      throw new FleetStoreError('schedule_not_found')
    }
    assertRevision(row, input.expectedRevision)
    const current = scheduleFromRow(row)
    const revision = Number(row.revision) + 1
    const now = core.now()
    const resolved = resolveNextOccurrence(current.trigger, now)
    const next = writeScheduleRow(core, row, {
      state: resolved === null ? 'completed' : 'active',
      revision,
      updatedAt: now,
      nextRunAt: resolved,
      origin: input.origin,
      deleted: { at: null, origin: null, byMachine: null }
    })
    appendPlanChange(core, next)
    core.audit({
      action: 'schedule.restore',
      entityKind: 'schedule',
      entityId: input.scheduleId,
      groupId: String(next.group_id),
      origin: input.origin,
      detail: { revision, state: next.state, nextRunAt: next.next_run_at }
    })
    const schedule = scheduleFromRow(next)
    writeReceipt(core, 'schedule.restore', input.clientRequestId, input.scheduleId, hash, schedule)
    return { schedule, replayed: false }
  })
}

export function setScheduleNextRun(
  core: FleetStoreCore,
  scheduleId: string,
  nextRunAt: number | null,
  options: { expectedRevision?: number; clientRequestId?: string; origin?: FleetOrigin } = {}
): FleetScheduleMutationResult {
  const value = nextRunAtValue(nextRunAt)
  if (value === undefined) throw new FleetStoreError('invalid_store_input', 'invalid_next_run_at')
  const origin: FleetOrigin = options.origin ?? { kind: 'schedule', scheduleId, runId: 'next-run' }
  const hash = requestHash({ scheduleId, nextRunAt: value, expectedRevision: options.expectedRevision })
  return core.tx(() => {
    const replay = readReceipt<Schedule>(core, 'schedule.next_run', options.clientRequestId, hash)
    if (replay.found) return { schedule: replay.value, replayed: true }
    const row = requireLiveRow(core, scheduleId)
    if (String(row.state) === 'completed') throw new FleetStoreError('schedule_completed')
    if (options.expectedRevision !== undefined) assertRevision(row, options.expectedRevision)
    const revision = Number(row.revision) + 1
    const now = core.now()
    const next = writeScheduleRow(core, row, {
      revision,
      updatedAt: now,
      nextRunAt: value,
      origin
    })
    appendPlanChange(core, next)
    core.audit({
      action: 'schedule.next_run',
      entityKind: 'schedule',
      entityId: scheduleId,
      groupId: String(next.group_id),
      origin,
      detail: { nextRunAt: value, revision }
    })
    const schedule = scheduleFromRow(next)
    writeReceipt(core, 'schedule.next_run', options.clientRequestId, scheduleId, hash, schedule)
    return { schedule, replayed: false }
  })
}

export { isAgentPermissionMode, originMachineId }
export type { AgentPermissionMode }
