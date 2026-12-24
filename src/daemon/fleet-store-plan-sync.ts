import type { ScheduleDraft } from '../shared/fleet'
import type { FleetStoreCore } from './fleet-store-core'
import { authorizedMemberIds } from './fleet-store-groups'
import { planSyncRecordFromRow, readScheduleRow, type ScheduleRow } from './fleet-store-plans'
import type { FleetPlanSyncRecord } from './fleet-store-types'

const DRAFT_KEYS = [
  'name', 'prompt', 'trigger', 'workspace', 'placement', 'strict',
  'models', 'notification', 'overlap', 'dependsOn'
] as const

function draftOf(record: FleetPlanSyncRecord): ScheduleDraft {
  const draft: Record<string, unknown> = {}
  for (const key of DRAFT_KEYS) draft[key] = record[key]
  return draft as unknown as ScheduleDraft
}

function sameIds(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false
  const a = [...left].sort()
  const b = [...right].sort()
  return a.every((value, index) => value === b[index])
}

function immutableMatch(existing: FleetPlanSyncRecord, incoming: FleetPlanSyncRecord): boolean {
  return (
    existing.groupId === incoming.groupId &&
    existing.permission.groupId === incoming.permission.groupId &&
    existing.permission.permissionCeiling === incoming.permission.permissionCeiling &&
    sameIds(existing.permission.voterIds, incoming.permission.voterIds)
  )
}

/**
 * Total order for plan/tombstone convergence. Higher revision wins, then newer
 * updatedAt, then deterministic tie-breaks so replicas never flap. A tombstone
 * beats a same-revision update (no stale resurrection); a strictly newer
 * non-deleted revision may restore a deleted plan.
 */
export function comparePlanSyncRecords(left: FleetPlanSyncRecord, right: FleetPlanSyncRecord): number {
  if (left.revision !== right.revision) return left.revision < right.revision ? -1 : 1
  const leftDeleted = left.deletedAt !== null
  const rightDeleted = right.deletedAt !== null
  if (leftDeleted !== rightDeleted) return leftDeleted ? 1 : -1
  const leftCompleted = left.state === 'completed'
  const rightCompleted = right.state === 'completed'
  if (leftCompleted !== rightCompleted) return leftCompleted ? 1 : -1
  if (left.updatedAt !== right.updatedAt) return left.updatedAt < right.updatedAt ? -1 : 1
  const pairs: Array<[string, string]> = [
    [left.state, right.state],
    [left.name, right.name],
    [left.updatedByMachine, right.updatedByMachine],
    [JSON.stringify(left), JSON.stringify(right)]
  ]
  for (const [a, b] of pairs) {
    if (a !== b) return a < b ? -1 : 1
  }
  return 0
}

function trustedVoterSnapshot(core: FleetStoreCore, record: FleetPlanSyncRecord): boolean {
  const voters = record.permission.voterIds
  if (voters.length === 0 || new Set(voters).size !== voters.length) return false
  const authorized = authorizedMemberIds(core, record.permission.groupId)
  if (authorized.length === 0) return false
  const allowed = new Set(authorized)
  // A plan may carry an authorized subset snapshot (e.g. A,B fixed before the group later
  // gains C). Keep that snapshot verbatim rather than recomputing existing quorum.
  return voters.every((voterId) => allowed.has(voterId))
}

function insertPlan(core: FleetStoreCore, record: FleetPlanSyncRecord): void {
  core.db.prepare(
    `INSERT INTO fleet_schedule (
       id, group_id, revision, state, draft_json, origin_json, created_at, updated_at, next_run_at,
       deleted_at, deleted_origin_json, deleted_by_machine, source_machine_id, updated_by_machine,
       updated_by_origin_json, voter_ids_json, permission_ceiling
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    record.id,
    record.permission.groupId,
    record.revision,
    record.state,
    JSON.stringify(draftOf(record)),
    JSON.stringify(record.origin),
    record.createdAt,
    record.updatedAt,
    record.nextRunAt,
    record.deletedAt,
    record.deletedOrigin ? JSON.stringify(record.deletedOrigin) : null,
    record.deletedByMachine,
    record.sourceMachineId,
    record.updatedByMachine,
    JSON.stringify(record.updatedByOrigin),
    JSON.stringify(record.permission.voterIds),
    record.permission.permissionCeiling
  )
}

function overwritePlan(core: FleetStoreCore, record: FleetPlanSyncRecord): void {
  core.db.prepare(
    `UPDATE fleet_schedule SET
       group_id = ?, revision = ?, state = ?, draft_json = ?, origin_json = ?, created_at = ?,
       updated_at = ?, next_run_at = ?, deleted_at = ?, deleted_origin_json = ?, deleted_by_machine = ?,
       source_machine_id = ?, updated_by_machine = ?, updated_by_origin_json = ?,
       voter_ids_json = ?, permission_ceiling = ?
     WHERE id = ?`
  ).run(
    record.permission.groupId,
    record.revision,
    record.state,
    JSON.stringify(draftOf(record)),
    JSON.stringify(record.origin),
    record.createdAt,
    record.updatedAt,
    record.nextRunAt,
    record.deletedAt,
    record.deletedOrigin ? JSON.stringify(record.deletedOrigin) : null,
    record.deletedByMachine,
    record.sourceMachineId,
    record.updatedByMachine,
    JSON.stringify(record.updatedByOrigin),
    JSON.stringify(record.permission.voterIds),
    record.permission.permissionCeiling,
    record.id
  )
}

export function applyPlanSyncRecord(
  core: FleetStoreCore,
  record: FleetPlanSyncRecord
): 'applied' | 'stale' | 'deduped' | 'blocked' {
  return core.tx(() => {
    const existingRow = readScheduleRow(core, record.id) as ScheduleRow | undefined
    if (!existingRow) {
      if (!trustedVoterSnapshot(core, record)) return 'blocked'
      insertPlan(core, record)
      return 'applied'
    }
    const existing = planSyncRecordFromRow(existingRow)
    if (!immutableMatch(existing, record)) return 'blocked'
    const comparison = comparePlanSyncRecords(record, existing)
    if (comparison > 0) {
      overwritePlan(core, record)
      return 'applied'
    }
    if (comparison < 0) return 'stale'
    return 'deduped'
  })
}
