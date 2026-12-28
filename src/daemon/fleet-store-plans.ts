import { randomUUID } from 'node:crypto'
import type { AgentPermissionMode } from '../shared/runtime-types'
import { nextOccurrence } from '../shared/fleet-clock'
import {
  FLEET_MAX_MACHINE_IDS,
  FLEET_SCHEDULE_LIST_DEFAULT_LIMIT,
  FLEET_SCHEDULE_LIST_MAX_LIMIT,
  type FleetOrigin,
  type Schedule,
  type ScheduleDraft,
  type ScheduleState
} from '../shared/fleet'
import {
  decodeCursor,
  encodeCursor,
  isAgentPermissionMode,
  originMachineId,
  type FleetStoreCore
} from './fleet-store-core'
import { authorizedMemberIds, isGroupMember } from './fleet-store-groups'
import { readReceipt, requestHash, writeReceipt } from './fleet-store-receipts'
import {
  FleetStoreError,
  type FleetPlanPermission,
  type FleetPlanSyncRecord,
  type FleetScheduleCreateInput,
  type FleetScheduleListQuery,
  type FleetScheduleMutationResult,
  type FleetScheduleRecord
} from './fleet-store-types'

export type ScheduleRow = Record<string, unknown>

export function scheduleFromRow(row: ScheduleRow): Schedule {
  const draft = JSON.parse(String(row.draft_json)) as ScheduleDraft
  return {
    ...draft,
    strict: draft.strict === true,
    id: String(row.id),
    state: String(row.state) as ScheduleState,
    revision: Number(row.revision),
    origin: JSON.parse(String(row.origin_json)) as FleetOrigin,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    nextRunAt: row.next_run_at === null || row.next_run_at === undefined ? null : Number(row.next_run_at)
  }
}

export function permissionFromRow(row: ScheduleRow): FleetPlanPermission {
  return {
    groupId: String(row.group_id),
    voterIds: JSON.parse(String(row.voter_ids_json)) as string[],
    permissionCeiling: String(row.permission_ceiling) as AgentPermissionMode
  }
}

export function planSyncRecordFromRow(row: ScheduleRow): FleetPlanSyncRecord {
  return {
    ...scheduleFromRow(row),
    groupId: String(row.group_id),
    permission: permissionFromRow(row),
    sourceMachineId: String(row.source_machine_id),
    updatedByMachine: String(row.updated_by_machine),
    updatedByOrigin: JSON.parse(String(row.updated_by_origin_json)) as FleetOrigin,
    deletedAt: row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at),
    deletedOrigin:
      row.deleted_origin_json === null || row.deleted_origin_json === undefined
        ? null
        : (JSON.parse(String(row.deleted_origin_json)) as FleetOrigin),
    deletedByMachine:
      row.deleted_by_machine === null || row.deleted_by_machine === undefined
        ? null
        : String(row.deleted_by_machine)
  }
}

export function scheduleRecordFromRow(row: ScheduleRow): FleetScheduleRecord {
  const sync = planSyncRecordFromRow(row)
  return {
    schedule: scheduleFromRow(row),
    permission: sync.permission,
    sourceMachineId: sync.sourceMachineId,
    updatedByMachine: sync.updatedByMachine,
    updatedByOrigin: sync.updatedByOrigin,
    deletedAt: sync.deletedAt,
    deletedOrigin: sync.deletedOrigin,
    deletedByMachine: sync.deletedByMachine
  }
}

export function readScheduleRow(core: FleetStoreCore, scheduleId: string): ScheduleRow | undefined {
  return core.db.prepare('SELECT * FROM fleet_schedule WHERE id = ?').get(scheduleId) as ScheduleRow | undefined
}

export function appendPlanChange(core: FleetStoreCore, row: ScheduleRow, changeId?: string): void {
  core.appendChange({
    changeId: changeId ?? core.nextLocalChangeId(),
    entity: 'schedule',
    groupId: String(row.group_id),
    record: planSyncRecordFromRow(row)
  })
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !value.includes('\0')
}

function validNextRunAt(value: number | null | undefined): number | null {
  if (value === undefined || value === null) return null
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new FleetStoreError('invalid_store_input', 'invalid_next_run_at')
  }
  return value
}

function normalizeDraft(draft: ScheduleDraft): ScheduleDraft {
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) {
    throw new FleetStoreError('invalid_store_input', 'invalid_schedule_draft')
  }
  return { ...draft, strict: draft.strict === true }
}

function validatePermissionInput(
  core: FleetStoreCore,
  groupId: string,
  voterIds: string[] | undefined,
  permissionCeiling: AgentPermissionMode | undefined
): FleetPlanPermission {
  if (!validId(groupId)) throw new FleetStoreError('invalid_store_input', 'invalid_group_id')
  const group = core.db.prepare('SELECT 1 AS present FROM fleet_group WHERE group_id = ?').get(groupId)
  if (!group) throw new FleetStoreError('group_not_found')
  const ceiling = permissionCeiling ?? 'default'
  if (!isAgentPermissionMode(ceiling)) throw new FleetStoreError('invalid_store_input', 'invalid_permission_ceiling')
  const voters = voterIds === undefined ? authorizedMemberIds(core, groupId) : [...voterIds]
  if (voters.length === 0 || voters.length > FLEET_MAX_MACHINE_IDS) {
    throw new FleetStoreError('invalid_store_input', 'invalid_voter_ids')
  }
  if (new Set(voters).size !== voters.length || voters.some((id) => !validId(id))) {
    throw new FleetStoreError('invalid_store_input', 'invalid_voter_ids')
  }
  for (const machineId of voters) {
    if (!isGroupMember(core, groupId, machineId)) {
      throw new FleetStoreError('unauthorized_group_member', `voter ${machineId} is not an authorized group member`)
    }
  }
  return { groupId, voterIds: voters, permissionCeiling: ceiling }
}

export function getSchedule(core: FleetStoreCore, scheduleId: string): Schedule | null {
  const row = readScheduleRow(core, scheduleId)
  if (!row || row.deleted_at !== null && row.deleted_at !== undefined) return null
  return scheduleFromRow(row)
}

export function getScheduleRecord(core: FleetStoreCore, scheduleId: string): FleetScheduleRecord | null {
  const row = readScheduleRow(core, scheduleId)
  return row ? scheduleRecordFromRow(row) : null
}

function resolveNextOccurrence(trigger: ScheduleDraft['trigger'], now: number): number | null {
  try {
    return nextOccurrence(trigger, now)
  } catch (error) {
    throw new FleetStoreError('invalid_store_input', error instanceof Error ? error.message : 'invalid_trigger')
  }
}

export function assertDependencyGraph(
  core: FleetStoreCore,
  scheduleId: string | null,
  dependsOn: readonly string[]
): void {
  if (!Array.isArray(dependsOn)) {
    throw new FleetStoreError('invalid_store_input', 'invalid_depends_on')
  }
  if (dependsOn.length === 0) return
  const live = liveDependencyEdges(core)
  for (const dependency of dependsOn) {
    if (typeof dependency !== 'string' || dependency.length === 0) {
      throw new FleetStoreError('invalid_store_input', 'invalid_depends_on')
    }
    if (scheduleId !== null && dependency === scheduleId) {
      throw new FleetStoreError('dependency_cycle', 'schedule must not depend on itself')
    }
    if (!live.has(dependency)) {
      throw new FleetStoreError('unknown_dependency', `dependency ${dependency} is not a live schedule`)
    }
  }
  if (scheduleId === null) return
  const visited = new Set<string>()
  const reachesSelf = (id: string): boolean => {
    if (id === scheduleId) return true
    if (visited.has(id)) return false
    visited.add(id)
    const edges = live.get(id) ?? []
    return edges.some(reachesSelf)
  }
  for (const dependency of dependsOn) {
    if (reachesSelf(dependency)) {
      throw new FleetStoreError('dependency_cycle', `dependency ${dependency} would close a cycle`)
    }
  }
}

function liveDependencyEdges(core: FleetStoreCore): Map<string, string[]> {
  const rows = core.db
    .prepare('SELECT id, draft_json FROM fleet_schedule WHERE deleted_at IS NULL')
    .all() as Array<{ id?: unknown; draft_json?: unknown }>
  const live = new Map<string, string[]>()
  for (const row of rows) {
    const draft = JSON.parse(String(row.draft_json)) as { dependsOn?: unknown }
    const edges = Array.isArray(draft?.dependsOn)
      ? draft.dependsOn.filter((item): item is string => typeof item === 'string')
      : []
    live.set(String(row.id), edges)
  }
  return live
}

export function createSchedule(core: FleetStoreCore, input: FleetScheduleCreateInput): FleetScheduleMutationResult {
  const draft = normalizeDraft(input.draft)
  const groupId = input.groupId ?? core.defaultGroupId
  const ceiling = input.permissionCeiling ?? 'default'
  const scheduleNextRun = input.scheduleNextRun === true
  const explicitNextRunAt: number | null = scheduleNextRun ? null : validNextRunAt(input.nextRunAt)
  const scheduleId = input.id ?? randomUUID()
  if (!validId(scheduleId)) throw new FleetStoreError('invalid_store_input', 'invalid_schedule_id')
  // Computed nextRunAt is resolved inside the transaction, so it must stay out of the retry hash.
  const hashFor = (voterIds: string[] | undefined): string => requestHash({
    draft,
    origin: input.origin,
    groupId,
    voterIds,
    permissionCeiling: ceiling,
    id: input.id,
    ...(scheduleNextRun
      ? { scheduleNextRun: true, callerPermissionCeiling: input.callerPermissionCeiling }
      : { nextRunAt: explicitNextRunAt })
  })
  const hash = hashFor(input.voterIds)
  return core.tx(() => {
    // Older runtimes hashed the explicit voter list; accept that hash only when replaying by stored snapshot.
    const legacyHashFor = input.voterIds === undefined
      ? (scheduleId: string | null): string | undefined => {
          if (!scheduleId) return undefined
          const row = readScheduleRow(core, scheduleId)
          if (!row) return undefined
          return hashFor(JSON.parse(String(row.voter_ids_json)) as string[])
        }
      : undefined
    const replay = readReceipt<Schedule>(core, 'schedule.create', input.clientRequestId, hash, legacyHashFor)
    if (replay.found) return { schedule: replay.value, replayed: true }
    input.validateModels?.(draft.models)
    assertDependencyGraph(core, null, draft.dependsOn ?? [])
    if (readScheduleRow(core, scheduleId)) throw new FleetStoreError('schedule_exists')
    const permission = validatePermissionInput(core, groupId, input.voterIds, ceiling)
    const now = core.now()
    let state: ScheduleState = 'active'
    let nextRunAt: number | null = explicitNextRunAt
    if (scheduleNextRun) {
      const resolved = resolveNextOccurrence(draft.trigger, now)
      if (resolved === null) {
        state = 'completed'
        nextRunAt = null
      } else {
        nextRunAt = resolved
      }
    }
    const originMachine = originMachineId(input.origin, core.localId)
    core.db.prepare(
      `INSERT INTO fleet_schedule (
         id, group_id, revision, state, draft_json, origin_json, created_at, updated_at, next_run_at,
         deleted_at, deleted_origin_json, deleted_by_machine, source_machine_id, updated_by_machine,
         updated_by_origin_json, voter_ids_json, permission_ceiling
       ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?)`
    ).run(
      scheduleId,
      groupId,
      state,
      JSON.stringify(draft),
      JSON.stringify(input.origin),
      now,
      now,
      nextRunAt,
      originMachine,
      core.localId,
      JSON.stringify(input.origin),
      JSON.stringify(permission.voterIds),
      permission.permissionCeiling
    )
    const row = readScheduleRow(core, scheduleId) as ScheduleRow
    appendPlanChange(core, row)
    core.audit({
      action: 'schedule.create',
      entityKind: 'schedule',
      entityId: scheduleId,
      groupId,
      origin: input.origin,
      detail: {
        revision: 1,
        state,
        nextRunAt,
        voterIds: permission.voterIds,
        permissionCeiling: permission.permissionCeiling
      }
    })
    const schedule = scheduleFromRow(row)
    writeReceipt(core, 'schedule.create', input.clientRequestId, scheduleId, hash, schedule)
    return { schedule, replayed: false }
  })
}

export function listSchedules(
  core: FleetStoreCore,
  query: FleetScheduleListQuery = {}
): { schedules: Schedule[]; nextCursor: string | null; total: number } {
  const limit = query.limit ?? FLEET_SCHEDULE_LIST_DEFAULT_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > FLEET_SCHEDULE_LIST_MAX_LIMIT) {
    throw new FleetStoreError('invalid_store_input', 'invalid_limit')
  }
  const clauses = ['deleted_at IS NULL']
  const params: unknown[] = []
  if (query.state !== undefined && query.state !== 'all') {
    clauses.push('state = ?')
    params.push(query.state)
  }
  if (query.groupId !== undefined) {
    clauses.push('group_id = ?')
    params.push(query.groupId)
  }
  const baseWhere = clauses.join(' AND ')
  const totalRow = core.db.prepare(`SELECT COUNT(*) AS count FROM fleet_schedule WHERE ${baseWhere}`).get(...params) as { count?: number }
  const pageParams = [...params]
  const cursorValue = decodeCursor(query.cursor)
  if (cursorValue !== undefined) {
    const separator = cursorValue.indexOf(':')
    const updatedAt = Number(cursorValue.slice(0, separator))
    const id = cursorValue.slice(separator + 1)
    if (separator <= 0 || !Number.isSafeInteger(updatedAt) || id.length === 0) {
      throw new FleetStoreError('invalid_store_input', 'invalid_cursor')
    }
    clauses.push('(updated_at < ? OR (updated_at = ? AND id > ?))')
    pageParams.push(updatedAt, updatedAt, id)
  }
  const rows = core.db
    .prepare(`SELECT * FROM fleet_schedule WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC, id ASC LIMIT ?`)
    .all(...pageParams, limit + 1) as ScheduleRow[]
  const page = rows.slice(0, limit)
  const nextCursor =
    rows.length > limit
      ? encodeCursor(`${String(page[page.length - 1].updated_at)}:${String(page[page.length - 1].id)}`)
      : null
  return {
    schedules: page.map(scheduleFromRow),
    nextCursor,
    total: Number(totalRow?.count ?? 0)
  }
}
