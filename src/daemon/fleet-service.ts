import { validateTrigger } from '../shared/fleet-clock'
import {
  type FleetNotification,
  type FleetNotificationPage,
  type FleetOrigin,
  type FleetRequest,
  type FleetResult,
  type FleetSchedulePage,
  type FleetScheduleRunPage,
  type Schedule,
  type ScheduleDraft,
  type SchedulePatch,
  type ScheduleRun,
  type ScheduleRunStatus,
  type ScheduleState
} from '../shared/fleet'
import type { ProviderId } from '../shared/provider'
import { permissionEffect, supportedPermissionModes } from '../shared/permission-policy'
import {
  isAgentPermissionMode,
  isPermissionModeWithin,
  type AgentPermissionMode
} from '../shared/runtime-types'
import type { FleetRunCreateInput, FleetRunStopRequest, FleetScheduleUpdateInput } from './fleet-store-types'
import { fleetModelDenial, type FleetModelDenialCode } from './fleet-policy'

export type FleetServiceErrorCode =
  | FleetModelDenialCode
  | 'invalid_caller'
  | 'unsupported_op'
  | 'schedule_not_found'
  | 'run_not_found'
  | 'permission_ceiling_exceeded'
  | 'model_permission_unsupported'
  | 'dependency_cycle'
  | 'unknown_dependency'

export class FleetServiceError extends Error {
  readonly code: FleetServiceErrorCode

  constructor(code: FleetServiceErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'FleetServiceError'
    this.code = code
  }
}

export interface FleetServiceScheduleRecord {
  schedule: Schedule
  permission: {
    groupId: string
    voterIds: readonly string[]
    permissionCeiling: AgentPermissionMode
  }
  deletedAt: number | null
}

export interface FleetServiceStore {
  getSchedule(scheduleId: string): Schedule | null
  getScheduleRecord(scheduleId: string): FleetServiceScheduleRecord | null
  listSchedules(query?: { state?: ScheduleState | 'all'; cursor?: string; limit?: number }): FleetSchedulePage
  createSchedule(input: {
    draft: ScheduleDraft
    origin: FleetOrigin
    clientRequestId?: string
    permissionCeiling?: AgentPermissionMode
    scheduleNextRun?: boolean
    callerPermissionCeiling?: AgentPermissionMode
    nextRunAt?: number | null
  }): { schedule: Schedule; replayed: boolean }
  updateSchedule(input: FleetScheduleUpdateInput): { schedule: Schedule; replayed: boolean }
  deleteSchedule(input: {
    scheduleId: string
    expectedRevision: number
    origin: FleetOrigin
    clientRequestId?: string
    callerPermissionCeiling?: AgentPermissionMode
  }): { deleted: true; scheduleId: string; replayed: boolean }
  completeSchedule(input: {
    scheduleId: string
    expectedRevision: number
    origin: FleetOrigin
    clientRequestId?: string
  }): { schedule: Schedule; replayed: boolean }
  getRun(runId: string): ScheduleRun | null
  listRuns(query?: {
    scheduleId?: string
    status?: ScheduleRunStatus[]
    from?: number
    to?: number
    cursor?: string
    limit?: number
  }): FleetScheduleRunPage
  listNotifications(query?: {
    unreadOnly?: boolean
    since?: number
    before?: number
    cursor?: string
    limit?: number
  }): FleetNotificationPage
  markNotificationsRead(ids: string[], options?: { readAt?: number }): FleetNotification[]
}

export interface FleetServiceClock {
  now(): number
}

export type FleetServiceManualRunInput = ScheduleRunInput &
  Pick<FleetRunCreateInput, 'origin' | 'callerDeviceId' | 'authorizedRevision' | 'validateModels'>

export type FleetServiceStopRunInput = FleetRunStopRequest

/** Matches the scheduler core's manual trigger and stop methods; the service never drives dispatch itself. */
export interface FleetServiceScheduler {
  triggerManualRun(input: FleetServiceManualRunInput): Promise<ScheduleRun>
  stopRun(input: FleetServiceStopRunInput): Promise<ScheduleRun>
}

/** Trusted caller identity supplied out of band by the router; never read from a request. */
export interface FleetServiceCaller {
  origin: FleetOrigin
  callerProvider?: ProviderId
  permissionCeiling?: AgentPermissionMode
  deviceId?: string
}

export interface FleetServiceDeps {
  store: FleetServiceStore
  clock: FleetServiceClock
  scheduler: FleetServiceScheduler
}

export interface ScheduleListQuery {
  state?: ScheduleState | 'all'
  cursor?: string
  limit?: number
}

export interface ScheduleCreateInput {
  draft: ScheduleDraft
  clientRequestId: string
}

export interface ScheduleUpdateInput {
  scheduleId: string
  revision: number
  patch: SchedulePatch
  clientRequestId: string
}

export interface ScheduleDeleteInput {
  scheduleId: string
  revision: number
  clientRequestId: string
}

export interface ScheduleRunInput {
  scheduleId: string
  clientRequestId: string
}

export interface ScheduleHistoryQuery {
  scheduleId: string
  status?: ScheduleRunStatus[]
  from?: number
  to?: number
  cursor?: string
  limit?: number
}

export interface ScheduleStopInput {
  scheduleId: string
  runId: string
  reason?: string
  clientRequestId: string
}

export interface NotificationListQuery {
  unreadOnly?: boolean
  since?: number
  before?: number
  cursor?: string
  limit?: number
}

export interface FleetService {
  request<R extends FleetRequest>(request: R, caller: FleetServiceCaller): Promise<FleetResult<R>>
  listSchedules(query?: ScheduleListQuery): Promise<FleetSchedulePage>
  getSchedule(scheduleId: string): Promise<Schedule>
  createSchedule(input: ScheduleCreateInput, caller: FleetServiceCaller): Promise<Schedule>
  updateSchedule(input: ScheduleUpdateInput, caller: FleetServiceCaller): Promise<Schedule>
  deleteSchedule(input: ScheduleDeleteInput, caller: FleetServiceCaller): Promise<{ deleted: true; scheduleId: string }>
  runSchedule(input: ScheduleRunInput, caller: FleetServiceCaller): Promise<ScheduleRun>
  scheduleHistory(query: ScheduleHistoryQuery): Promise<FleetScheduleRunPage>
  stopScheduleRun(input: ScheduleStopInput, caller: FleetServiceCaller): Promise<ScheduleRun>
  listNotifications(query?: NotificationListQuery): Promise<FleetNotificationPage>
  readNotifications(ids: string[]): Promise<{ notifications: FleetNotification[] }>
}

function callerCeiling(caller: FleetServiceCaller): AgentPermissionMode {
  if (!caller || typeof caller !== 'object' || !caller.origin || typeof caller.origin !== 'object') {
    throw new FleetServiceError('invalid_caller', 'fleet caller is missing a trusted origin')
  }
  if (caller.permissionCeiling !== undefined && !isAgentPermissionMode(caller.permissionCeiling)) {
    throw new FleetServiceError('invalid_caller', 'fleet caller permission ceiling is invalid')
  }
  return caller.permissionCeiling ?? 'default'
}

function assertWithinCeiling(caller: AgentPermissionMode, plan: AgentPermissionMode): void {
  if (!isPermissionModeWithin(caller, plan)) {
    throw new FleetServiceError(
      'permission_ceiling_exceeded',
      `schedule requires ${plan} permission, caller ceiling is ${caller}`
    )
  }
}

function assertScheduleModels(caller: FleetServiceCaller, models: ScheduleDraft['models'], targetMode: AgentPermissionMode): void {
  if (caller.origin.kind === 'agent') {
    const denial = fleetModelDenial(caller.callerProvider, caller.permissionCeiling, models, targetMode)
    if (denial) throw new FleetServiceError(denial.code, denial.message)
    return
  }
  for (const { provider } of [models.preferred, ...models.fallbacks]) {
    if (!supportedPermissionModes(provider).includes(targetMode)) {
      throw new FleetServiceError('model_permission_unsupported', `${provider} 不支持这项计划的权限，请更换首选模型或备用模型。`)
    }
  }
}

function newWriteModelCheck(caller: FleetServiceCaller, targetMode: AgentPermissionMode) {
  // An existing receipt still needs a valid caller. Only a new operation uses the current plan's models.
  if (caller.origin.kind === 'agent' && !permissionEffect(caller.callerProvider, caller.permissionCeiling)) {
    throw new FleetServiceError('cross_provider_permission_unsupported')
  }
  return (models: ScheduleDraft['models']) => assertScheduleModels(caller, models, targetMode)
}

export function createFleetService(deps: FleetServiceDeps): FleetService {
  const { store, clock, scheduler } = deps

  function requireRecord(scheduleId: string): FleetServiceScheduleRecord {
    const record = store.getScheduleRecord(scheduleId)
    if (!record) {
      throw new FleetServiceError('schedule_not_found', `schedule ${scheduleId} was not found`)
    }
    return record
  }

  async function listSchedules(query: ScheduleListQuery = {}): Promise<FleetSchedulePage> {
    return store.listSchedules({
      ...(query.state === undefined ? {} : { state: query.state }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      ...(query.limit === undefined ? {} : { limit: query.limit })
    })
  }

  async function getSchedule(scheduleId: string): Promise<Schedule> {
    const schedule = store.getSchedule(scheduleId)
    if (!schedule) throw new FleetServiceError('schedule_not_found', `schedule ${scheduleId} was not found`)
    return schedule
  }

  async function createSchedule(input: ScheduleCreateInput, caller: FleetServiceCaller): Promise<Schedule> {
    const ceiling = callerCeiling(caller)
    const draft = input.draft
    validateTrigger(draft.trigger)
    assertScheduleModels(caller, draft.models, ceiling)
    // The store validates dependencies after its receipt replay and writes plan, nextRunAt, receipt and change log in one transaction.
    return store.createSchedule({
      draft,
      origin: caller.origin,
      clientRequestId: input.clientRequestId,
      permissionCeiling: ceiling,
      callerPermissionCeiling: ceiling,
      scheduleNextRun: true
    }).schedule
  }

  async function updateSchedule(input: ScheduleUpdateInput, caller: FleetServiceCaller): Promise<Schedule> {
    const ceiling = callerCeiling(caller)
    const record = requireRecord(input.scheduleId)
    assertWithinCeiling(ceiling, record.permission.permissionCeiling)
    // Deleted or completed plans can still match an earlier update receipt; the store replays it before validating dependencies.
    if (record.deletedAt === null && record.schedule.state !== 'completed') {
      if (input.patch.trigger !== undefined) validateTrigger(input.patch.trigger)
    }
    return store.updateSchedule({
      scheduleId: input.scheduleId,
      expectedRevision: input.revision,
      patch: input.patch,
      ...(caller.origin.kind === 'agent' || input.patch.models || input.patch.state === 'active'
        ? { validateModels: newWriteModelCheck(caller, record.permission.permissionCeiling) }
        : {}),
      origin: caller.origin,
      clientRequestId: input.clientRequestId,
      callerPermissionCeiling: ceiling,
      scheduleNextRun: true
    }).schedule
  }

  async function deleteSchedule(
    input: ScheduleDeleteInput,
    caller: FleetServiceCaller
  ): Promise<{ deleted: true; scheduleId: string }> {
    const ceiling = callerCeiling(caller)
    const record = store.getScheduleRecord(input.scheduleId)
    if (!record) throw new FleetServiceError('schedule_not_found', `schedule ${input.scheduleId} was not found`)
    assertWithinCeiling(ceiling, record.permission.permissionCeiling)
    const result = store.deleteSchedule({
      scheduleId: input.scheduleId,
      expectedRevision: input.revision,
      origin: caller.origin,
      clientRequestId: input.clientRequestId,
      callerPermissionCeiling: ceiling
    })
    return { deleted: true, scheduleId: result.scheduleId }
  }

  async function runSchedule(input: ScheduleRunInput, caller: FleetServiceCaller): Promise<ScheduleRun> {
    const ceiling = callerCeiling(caller)
    const record = requireRecord(input.scheduleId)
    assertWithinCeiling(ceiling, record.permission.permissionCeiling)
    return scheduler.triggerManualRun({
      scheduleId: input.scheduleId,
      origin: caller.origin,
      validateModels: newWriteModelCheck(caller, record.permission.permissionCeiling),
      ...(caller.origin.kind === 'agent' ? { authorizedRevision: record.schedule.revision } : {}),
      ...(caller.deviceId === undefined ? {} : { callerDeviceId: caller.deviceId }),
      clientRequestId: input.clientRequestId
    })
  }

  async function scheduleHistory(query: ScheduleHistoryQuery): Promise<FleetScheduleRunPage> {
    return store.listRuns({
      scheduleId: query.scheduleId,
      ...(query.status === undefined ? {} : { status: query.status }),
      ...(query.from === undefined ? {} : { from: query.from }),
      ...(query.to === undefined ? {} : { to: query.to }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      ...(query.limit === undefined ? {} : { limit: query.limit })
    })
  }

  async function stopScheduleRun(input: ScheduleStopInput, caller: FleetServiceCaller): Promise<ScheduleRun> {
    const ceiling = callerCeiling(caller)
    const record = store.getScheduleRecord(input.scheduleId)
    if (!record) throw new FleetServiceError('schedule_not_found', `schedule ${input.scheduleId} was not found`)
    assertWithinCeiling(ceiling, record.permission.permissionCeiling)
    const run = store.getRun(input.runId)
    if (!run || run.scheduleId !== input.scheduleId) {
      throw new FleetServiceError('run_not_found', `run ${input.runId} does not belong to schedule ${input.scheduleId}`)
    }
    return scheduler.stopRun({
      scheduleId: input.scheduleId,
      runId: input.runId,
      clientRequestId: input.clientRequestId,
      origin: caller.origin,
      callerPermissionCeiling: ceiling,
      ...(caller.deviceId === undefined ? {} : { callerDeviceId: caller.deviceId }),
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      stopReason: 'user'
    })
  }

  async function listNotifications(query: NotificationListQuery = {}): Promise<FleetNotificationPage> {
    return store.listNotifications({
      ...(query.unreadOnly === undefined ? {} : { unreadOnly: query.unreadOnly }),
      ...(query.since === undefined ? {} : { since: query.since }),
      ...(query.before === undefined ? {} : { before: query.before }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      ...(query.limit === undefined ? {} : { limit: query.limit })
    })
  }

  async function readNotifications(ids: string[]): Promise<{ notifications: FleetNotification[] }> {
    return { notifications: store.markNotificationsRead(ids, { readAt: clock.now() }) }
  }

  async function request<R extends FleetRequest>(raw: R, caller: FleetServiceCaller): Promise<FleetResult<R>> {
    callerCeiling(caller)
    const request = raw as FleetRequest
    switch (request.op) {
      case 'schedule.list': {
        const page = await listSchedules({
          ...(request.state === undefined ? {} : { state: request.state }),
          ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
          ...(request.limit === undefined ? {} : { limit: request.limit })
        })
        return page as FleetResult<R>
      }
      case 'schedule.get':
        return { schedule: await getSchedule(request.scheduleId) } as FleetResult<R>
      case 'schedule.create':
        return {
          schedule: await createSchedule(
            { draft: request.draft, clientRequestId: request.clientRequestId },
            caller
          )
        } as FleetResult<R>
      case 'schedule.update':
        return {
          schedule: await updateSchedule(
            {
              scheduleId: request.scheduleId,
              revision: request.revision,
              patch: request.patch,
              clientRequestId: request.clientRequestId
            },
            caller
          )
        } as FleetResult<R>
      case 'schedule.delete':
        return (await deleteSchedule(
          {
            scheduleId: request.scheduleId,
            revision: request.revision,
            clientRequestId: request.clientRequestId
          },
          caller
        )) as FleetResult<R>
      case 'schedule.run':
        return {
          run: await runSchedule(
            { scheduleId: request.scheduleId, clientRequestId: request.clientRequestId },
            caller
          )
        } as FleetResult<R>
      case 'schedule.history':
        return (await scheduleHistory({
          scheduleId: request.scheduleId,
          ...(request.status === undefined ? {} : { status: request.status }),
          ...(request.from === undefined ? {} : { from: request.from }),
          ...(request.to === undefined ? {} : { to: request.to }),
          ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
          ...(request.limit === undefined ? {} : { limit: request.limit })
        })) as FleetResult<R>
      case 'schedule.stop':
        return {
          run: await stopScheduleRun(
            {
              scheduleId: request.scheduleId,
              runId: request.runId,
              ...(request.reason === undefined ? {} : { reason: request.reason }),
              clientRequestId: request.clientRequestId
            },
            caller
          )
        } as FleetResult<R>
      case 'notification.list':
        return (await listNotifications({
          ...(request.unreadOnly === undefined ? {} : { unreadOnly: request.unreadOnly }),
          ...(request.since === undefined ? {} : { since: request.since }),
          ...(request.before === undefined ? {} : { before: request.before }),
          ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
          ...(request.limit === undefined ? {} : { limit: request.limit })
        })) as FleetResult<R>
      case 'notification.read':
        return (await readNotifications(request.ids)) as FleetResult<R>
      default:
        throw new FleetServiceError('unsupported_op', `${request.op} is not served by fleet-service`)
    }
  }

  return {
    request,
    listSchedules,
    getSchedule,
    createSchedule,
    updateSchedule,
    deleteSchedule,
    runSchedule,
    scheduleHistory,
    stopScheduleRun,
    listNotifications,
    readNotifications
  }
}
