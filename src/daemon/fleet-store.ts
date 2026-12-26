import type { FleetNotification, Schedule, ScheduleDraft, SchedulePatch, ScheduleRun, ScheduleState } from '../shared/fleet'
import { createFleetStoreCore, auditEntryFromRow, parseJson } from './fleet-store-core'
import {
  authorizedGroupIds as groupAuthorizedGroupIds,
  createGroup as createGroupRecord,
  getGroup as getGroupRecord,
  isGroupMember as groupIsMember,
  listGroups as listGroupRecords,
  setGroupMember as setGroupMemberRecord
} from './fleet-store-groups'
import {
  addNotification as addNotificationRecord,
  applyNotificationSyncRecord,
  getNotification as getNotificationRecord,
  listNotifications as listNotificationsRecord,
  markNotificationsRead as markNotificationsReadRecord,
  unreadNotificationCount as unreadNotificationCountRecord
} from './fleet-store-notifications'
import { applyPlanSyncRecord } from './fleet-store-plan-sync'
import {
  completeSchedule as completeScheduleRecord,
  deleteSchedule as deleteScheduleRecord,
  restoreSchedule as restoreScheduleRecord,
  setScheduleNextRun as setScheduleNextRunRecord,
  setScheduleState as setScheduleStateRecord,
  updateSchedule as updateScheduleRecord
} from './fleet-store-plan-writes'
import {
  createSchedule as createScheduleRecord,
  getSchedule as getScheduleRecord,
  getScheduleRecord as readScheduleRecord,
  listSchedules as listSchedulesRecord
} from './fleet-store-plans'
import { applyRunSyncRecord } from './fleet-store-run-sync'
import { reserveRunStop, updateRunStatus as updateRunStatusRecord } from './fleet-store-run-status'
import {
  createRun as createRunRecord,
  ensureOccurrence as ensureOccurrenceRecord,
  getOccurrence as getOccurrenceRecord,
  getRun as getRunRecord,
  getRunByExecutionRunId as getRunByExecutionRunIdRecord,
  getRunBySessionKey as getRunBySessionKeyRecord,
  getRunRecord as readRunRecord,
  hasNewerQueuedRun,
  listOccurrences as listOccurrencesRecord,
  listRuns as listRunsRecord
} from './fleet-store-runs'
import type { FleetDatabase } from './fleet-store-schema'
import {
  FleetStoreError,
  type FleetAuditEntry,
  type FleetAuditQuery,
  type FleetRunSyncRecord,
  type FleetSyncChange,
  type FleetSyncPeerState,
  type FleetStore,
  type FleetStoreOptions
} from './fleet-store-types'

export { fleetOccurrenceId } from './fleet-store-core'
export { FLEET_STORE_SCHEMA_VERSION } from './fleet-store-schema'
export { FLEET_DEFAULT_GROUP_ID, FleetStoreError } from './fleet-store-types'
export type * from './fleet-store-types'

function validLimit(value: number | undefined, fallback: number, max: number): number {
  const limit = value ?? fallback
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) {
    throw new FleetStoreError('invalid_store_input', 'invalid_limit')
  }
  return limit
}

export function createFleetStore(
  db: FleetDatabase,
  localId: string,
  options: FleetStoreOptions = {}
): FleetStore {
  const core = createFleetStoreCore(db, localId, options)

  const changeOutcome = (change: FleetSyncChange, sourcePeerId: string): 'applied' | 'stale' | 'deduped' | 'blocked' => {
    const already = db.prepare('SELECT 1 AS present FROM fleet_change WHERE change_id = ?').get(change.changeId)
    if (already) return 'deduped'
    if (sourcePeerId !== core.localId && !groupIsMember(core, change.groupId, sourcePeerId)) return 'blocked'
    const outcome = core.tx(() => {
      if (change.entity === 'schedule') return applyPlanSyncRecord(core, change.record)
      if (change.entity === 'run') return applyRunSyncRecord(core, change.record as FleetRunSyncRecord)
      return applyNotificationSyncRecord(core, change.record)
    })
    if (outcome === 'blocked') {
      core.audit({
        action: 'sync.blocked',
        entityKind: 'sync',
        entityId: change.changeId,
        groupId: change.groupId,
        detail: { sourcePeerId, entity: change.entity }
      })
      return outcome
    }
    core.appendChange(change)
    if (outcome === 'applied') {
      core.audit({
        action: 'sync.apply',
        entityKind: 'sync',
        entityId: change.changeId,
        groupId: change.groupId,
        detail: { sourcePeerId, entity: change.entity, id: change.record.id }
      })
    }
    return outcome
  }

  const store: FleetStore = {
    localId: core.localId,
    defaultGroupId: core.defaultGroupId,
    db: core.db,
    // Plans
    getSchedule: (scheduleId) => getScheduleRecord(core, scheduleId),
    getScheduleRecord: (scheduleId) => readScheduleRecord(core, scheduleId),
    listSchedules: (query) => listSchedulesRecord(core, query),
    createSchedule: (input) => createScheduleRecord(core, input),
    updateSchedule: (input) => updateScheduleRecord(core, input),
    deleteSchedule: (input) => deleteScheduleRecord(core, input),
    setScheduleState: (input) => setScheduleStateRecord(core, input),
    completeSchedule: (input) => completeScheduleRecord(core, input),
    restoreSchedule: (input) => restoreScheduleRecord(core, input),
    setScheduleNextRun: (scheduleId, nextRunAt, nextOptions) =>
      setScheduleNextRunRecord(core, scheduleId, nextRunAt, nextOptions),
    // Occurrences and runs
    ensureOccurrence: (input) => ensureOccurrenceRecord(core, input),
    getOccurrence: (occurrenceId) => getOccurrenceRecord(core, occurrenceId),
    listOccurrences: (scheduleId) => listOccurrencesRecord(core, scheduleId),
    createRun: (input) => createRunRecord(core, input),
    getRun: (runId) => getRunRecord(core, runId),
    getRunByExecutionRunId: (executionRunId) => getRunByExecutionRunIdRecord(core, executionRunId),
    getRunBySessionKey: (sessionKey) => getRunBySessionKeyRecord(core, sessionKey),
    hasNewerQueuedRun: (run) => hasNewerQueuedRun(core, run),
    getRunRecord: (runId) => readRunRecord(core, runId),
    reserveRunStop: (input) => reserveRunStop(core, input),
    updateRunStatus: (input) => updateRunStatusRecord(core, input),
    listRuns: (query) => listRunsRecord(core, query),
    // Notifications
    addNotification: (input) => addNotificationRecord(core, input),
    getNotification: (notificationId) => getNotificationRecord(core, notificationId),
    listNotifications: (query) => listNotificationsRecord(core, query),
    markNotificationsRead: (ids, readOptions) => markNotificationsReadRecord(core, ids, readOptions),
    unreadNotificationCount: () => unreadNotificationCountRecord(core),
    // Groups and permissions
    createGroup: (input) => createGroupRecord(core, input),
    getGroup: (groupId) => getGroupRecord(core, groupId),
    listGroups: () => listGroupRecords(core),
    setGroupMember: (groupId, machineId, authorized, input) =>
      setGroupMemberRecord(core, groupId, machineId, authorized, input),
    isGroupMember: (groupId, machineId) => groupIsMember(core, groupId, machineId),
    authorizedGroupIds: (machineId) => groupAuthorizedGroupIds(core, machineId),
    // Audit
    appendAudit: (input) => {
      core.audit(input)
      const rows = core.db
        .prepare('SELECT * FROM fleet_audit ORDER BY id DESC LIMIT 1')
        .all() as Array<Record<string, unknown>>
      return auditEntryFromRow(rows[0])
    },
    listAudit: (query) => listAuditEntries(core, query),
    // Sync persistence
    syncEpoch: () => core.getMeta('sync_epoch') ?? '',
    syncHeadSeq: () => {
      const row = core.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM fleet_change').get() as { seq?: number }
      return Number(row?.seq ?? 0)
    },
    listSyncChanges: ({ afterSeq, limit, allowedGroupIds }) => {
      if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new FleetStoreError('invalid_store_input', 'invalid_cursor')
      const pageLimit = validLimit(limit, 100, 500)
      const groups = [...allowedGroupIds].filter((groupId) => typeof groupId === 'string' && groupId.length > 0)
      if (groups.length === 0) return { changes: [], nextCursor: afterSeq, hasMore: false }
      const placeholders = groups.map(() => '?').join(', ')
      const rows = core.db
        .prepare(`SELECT * FROM fleet_change WHERE seq > ? AND group_id IN (${placeholders}) ORDER BY seq ASC LIMIT ?`)
        .all(afterSeq, ...groups, pageLimit + 1) as Array<{ seq: number; group_id: string; payload_json: string }>
      const fetched = rows.slice(0, pageLimit)
      const changes: FleetSyncChange[] = []
      for (const row of fetched) {
        const change = parseJson<FleetSyncChange | null>(row.payload_json, null)
        if (change) changes.push(change)
      }
      const last = fetched[fetched.length - 1]
      return {
        changes,
        nextCursor: last ? Number(last.seq) : afterSeq,
        hasMore: rows.length > pageLimit
      }
    },
    applySyncChange: (change, sourcePeerId) => changeOutcome(change, sourcePeerId),
    applySyncChanges: (changes, sourcePeerId) => {
      const result = { received: changes.length, applied: 0, stale: 0, deduped: 0, blocked: 0 }
      core.tx(() => {
        for (const change of changes) {
          const outcome = changeOutcome(change, sourcePeerId)
          result[outcome] += 1
        }
      })
      return result
    },
    getSyncPeerState: (peerId) => readPeerState(core.db, peerId),
    setSyncPeerState: (peerId, patch) => writePeerState(core, peerId, patch),
    resetSyncPeerCursor: (peerId, direction) => {
      if (direction === 'pull') {
        db.prepare(
          `INSERT INTO fleet_sync_peer (peer_id, pull_cursor, push_cursor, remote_epoch)
           VALUES (?, 0, 0, NULL)
           ON CONFLICT(peer_id) DO UPDATE SET pull_cursor = 0, remote_epoch = NULL`
        ).run(peerId)
      } else {
        db.prepare(
          `INSERT INTO fleet_sync_peer (peer_id, pull_cursor, push_cursor)
           VALUES (?, 0, 0)
           ON CONFLICT(peer_id) DO UPDATE SET push_cursor = 0`
        ).run(peerId)
      }
    }
  }
  return store
}

function readPeerState(db: FleetDatabase, peerId: string): FleetSyncPeerState {
  const row = db.prepare('SELECT * FROM fleet_sync_peer WHERE peer_id = ?').get(peerId) as
    | Record<string, unknown>
    | undefined
  if (!row) {
    return { peerId, pullCursor: 0, pushCursor: 0, remoteEpoch: null, lastSyncAt: null, lastError: null }
  }
  return {
    peerId,
    pullCursor: Number(row.pull_cursor ?? 0),
    pushCursor: Number(row.push_cursor ?? 0),
    remoteEpoch: row.remote_epoch === null || row.remote_epoch === undefined ? null : String(row.remote_epoch),
    lastSyncAt: row.last_sync_at === null || row.last_sync_at === undefined ? null : Number(row.last_sync_at),
    lastError: row.last_error === null || row.last_error === undefined ? null : String(row.last_error)
  }
}

function writePeerState(
  core: ReturnType<typeof createFleetStoreCore>,
  peerId: string,
  patch: Partial<Pick<FleetSyncPeerState, 'pullCursor' | 'pushCursor' | 'remoteEpoch' | 'lastSyncAt' | 'lastError'>>
): void {
  const current = readPeerState(core.db, peerId)
  const pullCursor = patch.pullCursor ?? current.pullCursor
  const pushCursor = patch.pushCursor ?? current.pushCursor
  const remoteEpoch = patch.remoteEpoch !== undefined ? patch.remoteEpoch : current.remoteEpoch
  const lastSyncAt = patch.lastSyncAt !== undefined ? patch.lastSyncAt : current.lastSyncAt
  const lastError = patch.lastError !== undefined ? patch.lastError : current.lastError
  for (const cursor of [pullCursor, pushCursor]) {
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new FleetStoreError('invalid_store_input', 'invalid_cursor')
  }
  core.db.prepare(
    `INSERT INTO fleet_sync_peer (peer_id, pull_cursor, push_cursor, remote_epoch, last_sync_at, last_error)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(peer_id) DO UPDATE SET
       pull_cursor = excluded.pull_cursor,
       push_cursor = excluded.push_cursor,
       remote_epoch = excluded.remote_epoch,
       last_sync_at = excluded.last_sync_at,
       last_error = excluded.last_error`
  ).run(peerId, pullCursor, pushCursor, remoteEpoch, lastSyncAt, lastError)
}

function listAuditEntries(
  core: ReturnType<typeof createFleetStoreCore>,
  query: FleetAuditQuery = {}
): FleetAuditEntry[] {
  const limit = validLimit(query.limit, 100, 500)
  const clauses: string[] = []
  const params: unknown[] = []
  if (query.entityKind !== undefined) {
    clauses.push('entity_kind = ?')
    params.push(query.entityKind)
  }
  if (query.entityId !== undefined) {
    clauses.push('entity_id = ?')
    params.push(query.entityId)
  }
  if (query.groupId !== undefined) {
    clauses.push('group_id = ?')
    params.push(query.groupId)
  }
  if (query.afterId !== undefined) {
    clauses.push('id > ?')
    params.push(query.afterId)
  }
  const where = clauses.length === 0 ? '1 = 1' : clauses.join(' AND ')
  const rows = core.db
    .prepare(`SELECT * FROM fleet_audit WHERE ${where} ORDER BY id ASC LIMIT ?`)
    .all(...params, limit) as Array<Record<string, unknown>>
  return rows.map(auditEntryFromRow)
}

export type { FleetDatabase, FleetNotification, Schedule, ScheduleDraft, SchedulePatch, ScheduleRun, ScheduleState }
