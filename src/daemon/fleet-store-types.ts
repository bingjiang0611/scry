import type { AgentPermissionMode } from '../shared/runtime-types'
import type {
  FleetMachineSelectionReason,
  FleetNotification,
  FleetNotificationChannel,
  FleetNotificationKind,
  FleetNotificationSeverity,
  FleetOrigin,
  FleetRequest,
  Schedule,
  ScheduleDraft,
  SchedulePatch,
  ScheduleRun,
  ScheduleRunStatus,
  ScheduleRunTrigger,
  ScheduleState,
  ScheduleStateInput
} from '../shared/fleet'
import type { FleetDatabase } from './fleet-store-schema'

export type { FleetDatabase, FleetStatement } from './fleet-store-schema'

export const FLEET_DEFAULT_GROUP_ID = 'local'
export const FLEET_SYNC_PROTOCOL_VERSION = 1

export type FleetStoreErrorCode =
  | 'schedule_not_found'
  | 'schedule_exists'
  | 'schedule_completed'
  | 'revision_conflict'
  | 'idempotency_conflict'
  | 'dependency_cycle'
  | 'unknown_dependency'
  | 'run_not_found'
  | 'invalid_run_transition'
  | 'terminal_run_immutable'
  | 'group_not_found'
  | 'group_exists'
  | 'unauthorized_group_member'
  | 'invalid_store_input'

export class FleetStoreError extends Error {
  readonly code: FleetStoreErrorCode

  constructor(code: FleetStoreErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'FleetStoreError'
    this.code = code
  }
}

/** Immutable plan authorization snapshot captured when the plan is created. */
export interface FleetPlanPermission {
  groupId: string
  /** Scheduling-group voter snapshot; unrelated to execution candidates. */
  voterIds: string[]
  /** Maximum provider permission mode runs of this plan may use. */
  permissionCeiling: AgentPermissionMode
}

export interface FleetGroupMember {
  machineId: string
  authorized: boolean
  updatedAt: number
  updatedByMachine: string
  origin: FleetOrigin
}

export interface FleetSchedulingGroup {
  id: string
  label: string
  revision: number
  createdAt: number
  updatedAt: number
  origin: FleetOrigin
  members: FleetGroupMember[]
}

export interface FleetScheduleRecord {
  schedule: Schedule
  permission: FleetPlanPermission
  sourceMachineId: string
  updatedByMachine: string
  updatedByOrigin: FleetOrigin
  deletedAt: number | null
  deletedOrigin: FleetOrigin | null
  deletedByMachine: string | null
}

export interface FleetScheduleListQuery {
  state?: ScheduleState | 'all'
  groupId?: string
  cursor?: string
  limit?: number
}

export interface FleetScheduleCreateInput {
  draft: ScheduleDraft
  validateModels?: (models: ScheduleDraft['models']) => void
  origin: FleetOrigin
  clientRequestId?: string
  /** Defaults to the store's default scheduling group. */
  groupId?: string
  /** Defaults to the group's authorized members at creation time. */
  voterIds?: string[]
  permissionCeiling?: AgentPermissionMode
  id?: string
  nextRunAt?: number | null
  /** Resolve the first nextRunAt from the trigger inside the create transaction (no second write). */
  scheduleNextRun?: boolean
  /** Trusted caller ceiling included in the idempotency hash; not stored. */
  callerPermissionCeiling?: AgentPermissionMode
}

export interface FleetScheduleUpdateInput {
  scheduleId: string
  expectedRevision: number
  patch: SchedulePatch
  /** Synchronous policy check for a new write, never part of the persisted request identity. */
  validateModels?: (models: ScheduleDraft['models']) => void
  origin: FleetOrigin
  clientRequestId?: string
  nextRunAt?: number | null
  /** Apply pause/resume/trigger nextRunAt rules and completion inside the same update transaction. */
  scheduleNextRun?: boolean
  /** Trusted caller ceiling included in the idempotency hash; not stored. */
  callerPermissionCeiling?: AgentPermissionMode
}

export interface FleetScheduleDeleteInput {
  scheduleId: string
  expectedRevision: number
  origin: FleetOrigin
  clientRequestId?: string
  /** Trusted caller ceiling included in the idempotency hash; not stored. */
  callerPermissionCeiling?: AgentPermissionMode
}

export interface FleetScheduleStateInput {
  scheduleId: string
  state: ScheduleStateInput
  expectedRevision: number
  origin: FleetOrigin
  clientRequestId?: string
}

export interface FleetScheduleCompleteInput {
  scheduleId: string
  expectedRevision: number
  origin: FleetOrigin
  clientRequestId?: string
}

export interface FleetScheduleMutationResult {
  schedule: Schedule
  replayed: boolean
}

export interface FleetScheduleDeleteResult {
  deleted: true
  scheduleId: string
  replayed: boolean
}

export interface FleetOccurrence {
  occurrenceId: string
  scheduleId: string
  trigger: ScheduleRunTrigger
  scheduledFor: number
  runId: string | null
  createdAt: number
  updatedAt: number
  createdByMachine: string
}

export interface FleetRunCreateInput {
  id?: string
  /** Revision authorized at request time, checked only before creating a new run. */
  authorizedRevision?: number
  validateModels?: (models: ScheduleDraft['models']) => void
  /** Local receipt scope only. Never exported in replicated run history. */
  callerDeviceId?: string
  scheduleId: string
  scheduleRevision?: number
  trigger: ScheduleRunTrigger
  scheduledFor: number
  occurrenceId?: string
  status?: ScheduleRunStatus
  queuedFromRunId?: string | null
  dependencyRunId?: string | null
  machineId?: string | null
  machineReason?: FleetMachineSelectionReason | null
  sessionKey?: string | null
  /** Maps to ScheduleRun.runId, the provider execution run id. */
  executionRunId?: string | null
  model?: ScheduleRun['model']
  createdAt?: number
  origin: FleetOrigin
  clientRequestId?: string
}

export interface FleetRunMutationResult {
  run: ScheduleRun
  occurrence: FleetOccurrence | null
  created: boolean
  replayed: boolean
}

export interface FleetRunStatusUpdate {
  /** ScheduleRun.id */
  runId: string
  status: ScheduleRunStatus
  startedAt?: number | null
  endedAt?: number | null
  machineId?: string | null
  machineReason?: FleetMachineSelectionReason | null
  sessionKey?: string | null
  executionRunId?: string | null
  model?: ScheduleRun['model']
  stopReason?: ScheduleRun['stopReason']
  error?: string | null
  scheduledFor?: number
  queuedFromRunId?: string | null
  dependencyRunId?: string | null
  clientRequestId?: string
}

export interface FleetRunUpdateResult {
  run: ScheduleRun
  replayed: boolean
}

export type FleetRunStopRequest = Omit<Extract<FleetRequest, { op: 'schedule.stop' }>, 'op'> & {
  origin: FleetOrigin
  callerPermissionCeiling: AgentPermissionMode
  callerDeviceId?: string
  stopReason: 'user'
}

export interface FleetRunQuery {
  scheduleId?: string
  status?: ScheduleRunStatus[]
  from?: number
  to?: number
  cursor?: string
  limit?: number
}

export interface FleetRunPage {
  runs: ScheduleRun[]
  nextCursor: string | null
  total: number
}

export interface FleetNotificationQuery {
  unreadOnly?: boolean
  since?: number
  before?: number
  cursor?: string
  limit?: number
}

export interface FleetNotificationCreateInput {
  id?: string
  kind: FleetNotificationKind
  severity: FleetNotificationSeverity
  title: string
  body: string
  scheduleId?: string | null
  runId?: string | null
  sessionKey?: string | null
  channels: FleetNotificationChannel[]
  createdAt?: number
  groupId?: string
  origin?: FleetOrigin
}

export interface FleetNotificationPage {
  notifications: FleetNotification[]
  nextCursor: string | null
  total: number
  unread: number
}

export interface FleetAuditInput {
  action: string
  entityKind: 'schedule' | 'run' | 'notification' | 'group' | 'sync'
  entityId: string
  groupId?: string | null
  origin?: FleetOrigin | null
  detail?: Record<string, unknown>
}

export interface FleetAuditEntry {
  id: number
  ts: number
  actorMachineId: string
  action: string
  entityKind: 'schedule' | 'run' | 'notification' | 'group' | 'sync'
  entityId: string
  groupId: string | null
  origin: FleetOrigin | null
  detail: Record<string, unknown> | null
}

export interface FleetAuditQuery {
  entityKind?: string
  entityId?: string
  groupId?: string
  afterId?: number
  limit?: number
}

export interface FleetPlanSyncRecord extends Schedule {
  groupId: string
  permission: FleetPlanPermission
  sourceMachineId: string
  updatedByMachine: string
  updatedByOrigin: FleetOrigin
  deletedAt: number | null
  deletedOrigin: FleetOrigin | null
  deletedByMachine: string | null
}

export interface FleetRunSyncRecord extends ScheduleRun {
  groupId: string
  occurrenceId: string | null
  updatedAt: number
  version: number
  updatedByMachine: string
  canonicalRunId: string | null
}

export interface FleetNotificationSyncRecord extends FleetNotification {
  groupId: string
  updatedAt: number
  sourceMachineId: string
  updatedByMachine: string
}

export type FleetSyncChange =
  | { changeId: string; entity: 'schedule'; groupId: string; record: FleetPlanSyncRecord }
  | { changeId: string; entity: 'run'; groupId: string; record: FleetRunSyncRecord }
  | { changeId: string; entity: 'notification'; groupId: string; record: FleetNotificationSyncRecord }

export interface FleetSyncChangeList {
  changes: FleetSyncChange[]
  nextCursor: number
  hasMore: boolean
}

export interface FleetSyncApplyResult {
  received: number
  applied: number
  stale: number
  deduped: number
  blocked: number
}

export interface FleetSyncPeerState {
  peerId: string
  pullCursor: number
  pushCursor: number
  remoteEpoch: string | null
  lastSyncAt: number | null
  lastError: string | null
}

export interface FleetStoreOptions {
  clock?: () => number
  defaultGroupId?: string
}

export interface FleetStore {
  readonly localId: string
  readonly defaultGroupId: string
  readonly db: FleetDatabase
  // Plans
  getSchedule(scheduleId: string): Schedule | null
  getScheduleRecord(scheduleId: string): FleetScheduleRecord | null
  listSchedules(query?: FleetScheduleListQuery): { schedules: Schedule[]; nextCursor: string | null; total: number }
  createSchedule(input: FleetScheduleCreateInput): FleetScheduleMutationResult
  updateSchedule(input: FleetScheduleUpdateInput): FleetScheduleMutationResult
  deleteSchedule(input: FleetScheduleDeleteInput): FleetScheduleDeleteResult
  setScheduleState(input: FleetScheduleStateInput): FleetScheduleMutationResult
  completeSchedule(input: FleetScheduleCompleteInput): FleetScheduleMutationResult
  restoreSchedule(input: FleetScheduleCompleteInput): FleetScheduleMutationResult
  setScheduleNextRun(scheduleId: string, nextRunAt: number | null, options?: { expectedRevision?: number; clientRequestId?: string }): FleetScheduleMutationResult
  // Occurrences and runs
  ensureOccurrence(input: {
    scheduleId: string
    trigger: ScheduleRunTrigger
    scheduledFor: number
    occurrenceId?: string
    origin: FleetOrigin
  }): { occurrence: FleetOccurrence; created: boolean }
  getOccurrence(occurrenceId: string): FleetOccurrence | null
  listOccurrences(scheduleId: string): FleetOccurrence[]
  createRun(input: FleetRunCreateInput): FleetRunMutationResult
  getRun(runId: string): ScheduleRun | null
  getRunByExecutionRunId(executionRunId: string): ScheduleRun | null
  getRunBySessionKey(sessionKey: string): ScheduleRun | null
  hasNewerQueuedRun(run: ScheduleRun): boolean
  getRunRecord(runId: string): FleetRunSyncRecord | null
  reserveRunStop(input: FleetRunStopRequest): FleetRunUpdateResult
  updateRunStatus(input: FleetRunStatusUpdate): FleetRunUpdateResult
  listRuns(query?: FleetRunQuery): FleetRunPage
  // Notifications
  addNotification(input: FleetNotificationCreateInput): { notification: FleetNotification; created: boolean }
  getNotification(notificationId: string): FleetNotification | null
  listNotifications(query?: FleetNotificationQuery): FleetNotificationPage
  markNotificationsRead(ids: string[], options?: { readAt?: number }): FleetNotification[]
  unreadNotificationCount(): number
  // Scheduling groups and permissions
  createGroup(input: { id: string; label: string; origin: FleetOrigin; members?: string[] }): FleetSchedulingGroup
  getGroup(groupId: string): FleetSchedulingGroup | null
  listGroups(): FleetSchedulingGroup[]
  setGroupMember(groupId: string, machineId: string, authorized: boolean, input: { origin: FleetOrigin }): FleetSchedulingGroup
  isGroupMember(groupId: string, machineId: string): boolean
  authorizedGroupIds(machineId: string): string[]
  // Audit
  appendAudit(input: FleetAuditInput): FleetAuditEntry
  listAudit(query?: FleetAuditQuery): FleetAuditEntry[]
  // Sync persistence
  syncEpoch(): string
  syncHeadSeq(): number
  listSyncChanges(input: { afterSeq: number; limit: number; allowedGroupIds: ReadonlySet<string> }): FleetSyncChangeList
  applySyncChange(change: FleetSyncChange, sourcePeerId: string): 'applied' | 'stale' | 'deduped' | 'blocked'
  applySyncChanges(changes: readonly FleetSyncChange[], sourcePeerId: string): FleetSyncApplyResult
  getSyncPeerState(peerId: string): FleetSyncPeerState
  setSyncPeerState(peerId: string, patch: Partial<Pick<FleetSyncPeerState, 'pullCursor' | 'pushCursor' | 'remoteEpoch' | 'lastSyncAt' | 'lastError'>>): void
  resetSyncPeerCursor(peerId: string, direction: 'pull' | 'push'): void
}

export type { FleetNotification, Schedule, ScheduleDraft, SchedulePatch, ScheduleRun, ScheduleState }
