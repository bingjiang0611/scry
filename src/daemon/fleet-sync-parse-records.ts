import {
  FLEET_MAX_CLIENT_REQUEST_ID,
  FLEET_MAX_MACHINE_IDS,
  FLEET_PROVIDER_IDS,
  parseFleetRequest,
  type FleetNotification,
  type FleetOrigin,
  type FleetModelChoice,
  type ScheduleRun,
  type ScheduleDraft
} from '../shared/fleet'
import type { AgentPermissionMode } from '../shared/runtime-types'
import { isAgentPermissionMode } from './fleet-store-core'
import type {
  FleetNotificationSyncRecord,
  FleetPlanSyncRecord,
  FleetRunSyncRecord,
  FleetSyncChange
} from './fleet-store-types'
import { FleetSyncError } from './fleet-sync-types'

export type Fields = Record<string, unknown>

const MAX_SAFE = Number.MAX_SAFE_INTEGER
const RUN_TRIGGERS = ['scheduled', 'manual', 'dependency'] as const
const RUN_STATUSES = ['pending', 'starting', 'running', 'succeeded', 'failed', 'stopped', 'skipped', 'unknown'] as const
const MACHINE_REASONS = ['auto', 'preferred', 'fallback', 'manual'] as const
const STOP_REASONS = ['user', 'schedule_paused', 'schedule_deleted', 'timeout', 'machine_unreachable'] as const
const NOTIFICATION_KINDS = ['schedule_run', 'agent', 'system'] as const
const NOTIFICATION_SEVERITIES = ['info', 'success', 'failure', 'warning'] as const
const NOTIFICATION_CHANNELS = ['desktop', 'iphone', 'center'] as const
const SCHEDULE_STATES = ['active', 'paused', 'completed'] as const

function fail(message: string): never {
  throw new FleetSyncError('sync_invalid_request', message)
}

export function object(value: unknown, key: string): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${key} must be an object`)
  return value as Fields
}

export function only(input: Fields, allowed: readonly string[], key: string): void {
  const set = new Set(allowed)
  const extra = Object.keys(input).filter((name) => !set.has(name))
  if (extra.length > 0) fail(`${key} has unknown fields: ${extra.sort().join(', ')}`)
}

export function text(value: unknown, key: string, min: number, max: number): string {
  if (typeof value !== 'string' || value.length < min || value.length > max || value.includes('\0')) {
    fail(`${key} must be a string of ${min}..${max} characters`)
  }
  return value
}

export function optionalText(value: unknown, key: string, min: number, max: number): string | undefined {
  return value === undefined ? undefined : text(value, key, min, max)
}

export function nullableText(value: unknown, key: string, max: number): string | null {
  if (value === null) return null
  return text(value, key, 1, max)
}

export function integer(value: unknown, key: string, min: number, max = MAX_SAFE): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    fail(`${key} must be an integer in ${min}..${max}`)
  }
  return value
}

export function optionalInteger(value: unknown, key: string, min: number, max = MAX_SAFE): number | undefined {
  return value === undefined ? undefined : integer(value, key, min, max)
}

export function nullableInteger(value: unknown, key: string, min: number): number | null {
  if (value === null) return null
  return integer(value, key, min)
}

export function flag(value: unknown, key: string): boolean {
  if (typeof value !== 'boolean') fail(`${key} must be a boolean`)
  return value
}

export function oneOf<T extends string>(value: unknown, key: string, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) fail(`${key} must be one of ${allowed.join(', ')}`)
  return value as T
}

export function nullableOneOf<T extends string>(value: unknown, key: string, allowed: readonly T[]): T | null {
  if (value === null) return null
  return oneOf(value, key, allowed)
}

function stringList(value: unknown, key: string, min: number, max: number): string[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) fail(`${key} must contain ${min}..${max} entries`)
  const result = value.map((item, index) => text(item, `${key}[${index}]`, 1, 128))
  if (new Set(result).size !== result.length) fail(`${key} must not contain duplicates`)
  return result
}

export function parseOrigin(value: unknown, key = 'origin'): FleetOrigin {
  const input = object(value, key)
  switch (input.kind) {
    case 'user': {
      only(input, ['kind', 'surface', 'machineId'], key)
      const surface = oneOf(input.surface, `${key}.surface`, ['desktop', 'iphone'] as const)
      const machineId = optionalText(input.machineId, `${key}.machineId`, 1, 128)
      return machineId === undefined ? { kind: 'user', surface } : { kind: 'user', surface, machineId }
    }
    case 'agent': {
      only(input, ['kind', 'sessionKey'], key)
      return { kind: 'agent', sessionKey: text(input.sessionKey, `${key}.sessionKey`, 1, 512) }
    }
    case 'schedule': {
      only(input, ['kind', 'scheduleId', 'runId'], key)
      return {
        kind: 'schedule',
        scheduleId: text(input.scheduleId, `${key}.scheduleId`, 1, 128),
        runId: text(input.runId, `${key}.runId`, 1, 128)
      }
    }
    default:
      fail(`${key}.kind must be user, agent or schedule`)
  }
}

function parseModel(value: unknown, key: string): FleetModelChoice {
  if (value === null) fail(`${key} must be a model object`)
  const input = object(value, key)
  only(input, ['provider', 'model', 'effort'], key)
  const provider = oneOf(input.provider, `${key}.provider`, FLEET_PROVIDER_IDS)
  const model = text(input.model, `${key}.model`, 1, 200)
  const effort = optionalText(input.effort, `${key}.effort`, 1, 64)
  return effort === undefined ? { provider, model } : { provider, model, effort }
}

export function parsePlanSyncRecord(value: unknown): FleetPlanSyncRecord {
  const input = object(value, 'record')
  only(
    input,
    [
      'id', 'groupId', 'revision', 'state', 'origin', 'createdAt', 'updatedAt', 'nextRunAt',
      'deletedAt', 'deletedOrigin', 'deletedByMachine', 'sourceMachineId', 'updatedByMachine',
      'updatedByOrigin', 'permission', 'strict', 'name', 'prompt', 'trigger', 'workspace', 'placement',
      'models', 'notification', 'overlap', 'dependsOn'
    ],
    'record'
  )
  const draftCandidate: Fields = {}
  for (const key of ['name', 'prompt', 'trigger', 'workspace', 'placement', 'strict', 'models', 'notification', 'overlap', 'dependsOn']) {
    draftCandidate[key] = input[key]
  }
  let parsed: ReturnType<typeof parseFleetRequest>
  try {
    parsed = parseFleetRequest({ op: 'schedule.create', clientRequestId: 'sync', draft: draftCandidate })
  } catch (error) {
    fail(`record draft is invalid: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (parsed.op !== 'schedule.create') fail('record draft is invalid')
  const draft: ScheduleDraft = parsed.draft as ScheduleDraft
  const groupId = text(input.groupId, 'record.groupId', 1, 128)
  const permissionInput = object(input.permission, 'record.permission')
  only(permissionInput, ['groupId', 'voterIds', 'permissionCeiling'], 'record.permission')
  const permissionGroup = text(permissionInput.groupId, 'record.permission.groupId', 1, 128)
  const voterIds = stringList(permissionInput.voterIds, 'record.permission.voterIds', 1, FLEET_MAX_MACHINE_IDS)
  const ceiling = permissionInput.permissionCeiling
  if (!isAgentPermissionMode(ceiling)) fail('record.permission.permissionCeiling is invalid')
  const deletedOrigin = input.deletedOrigin === null ? null : parseOrigin(input.deletedOrigin, 'record.deletedOrigin')
  const scheduleRecord: FleetPlanSyncRecord = {
    ...draft,
    strict: draft.strict === true,
    id: text(input.id, 'record.id', 1, 128),
    state: oneOf(input.state, 'record.state', SCHEDULE_STATES),
    revision: integer(input.revision, 'record.revision', 1),
    origin: parseOrigin(input.origin, 'record.origin'),
    createdAt: integer(input.createdAt, 'record.createdAt', 0),
    updatedAt: integer(input.updatedAt, 'record.updatedAt', 0),
    nextRunAt: nullableInteger(input.nextRunAt, 'record.nextRunAt', 0),
    groupId,
    permission: { groupId: permissionGroup, voterIds, permissionCeiling: ceiling as AgentPermissionMode },
    sourceMachineId: text(input.sourceMachineId, 'record.sourceMachineId', 1, 128),
    updatedByMachine: text(input.updatedByMachine, 'record.updatedByMachine', 1, 128),
    updatedByOrigin: parseOrigin(input.updatedByOrigin, 'record.updatedByOrigin'),
    deletedAt: nullableInteger(input.deletedAt, 'record.deletedAt', 0),
    deletedOrigin,
    deletedByMachine: input.deletedByMachine === null ? null : text(input.deletedByMachine, 'record.deletedByMachine', 1, 128)
  }
  if (scheduleRecord.permission.groupId !== scheduleRecord.groupId) {
    fail('record.permission.groupId must match record.groupId')
  }
  return scheduleRecord
}

export function parseRunSyncRecord(value: unknown): FleetRunSyncRecord {
  const input = object(value, 'record')
  only(
    input,
    [
      'id', 'scheduleId', 'scheduleRevision', 'trigger', 'status', 'scheduledFor', 'queuedFromRunId',
      'dependencyRunId', 'createdAt', 'startedAt', 'endedAt', 'machineId', 'machineReason', 'sessionKey',
      'runId', 'model', 'stopReason', 'error', 'clientRequestId', 'origin', 'groupId', 'occurrenceId',
      'updatedAt', 'version', 'updatedByMachine', 'canonicalRunId'
    ],
    'record'
  )
  const scheduleRevision = optionalInteger(input.scheduleRevision, 'record.scheduleRevision', 0)
  const definition: ScheduleRun = {
    id: text(input.id, 'record.id', 1, 128),
    scheduleId: text(input.scheduleId, 'record.scheduleId', 1, 128),
    ...(scheduleRevision === undefined ? {} : { scheduleRevision }),
    trigger: oneOf(input.trigger, 'record.trigger', RUN_TRIGGERS),
    status: oneOf(input.status, 'record.status', RUN_STATUSES),
    scheduledFor: integer(input.scheduledFor, 'record.scheduledFor', 0),
    queuedFromRunId: input.queuedFromRunId === null ? null : text(input.queuedFromRunId, 'record.queuedFromRunId', 1, 128),
    dependencyRunId: input.dependencyRunId === null ? null : text(input.dependencyRunId, 'record.dependencyRunId', 1, 128),
    createdAt: integer(input.createdAt, 'record.createdAt', 0),
    startedAt: nullableInteger(input.startedAt, 'record.startedAt', 0),
    endedAt: nullableInteger(input.endedAt, 'record.endedAt', 0),
    machineId: input.machineId === null ? null : text(input.machineId, 'record.machineId', 1, 128),
    machineReason: nullableOneOf(input.machineReason, 'record.machineReason', MACHINE_REASONS),
    sessionKey: input.sessionKey === null ? null : text(input.sessionKey, 'record.sessionKey', 1, 512),
    runId: input.runId === null ? null : text(input.runId, 'record.runId', 1, 512),
    model: input.model === null ? null : parseModel(input.model, 'record.model'),
    stopReason: nullableOneOf(input.stopReason, 'record.stopReason', STOP_REASONS),
    error: input.error === null ? null : text(input.error, 'record.error', 1, 4096),
    clientRequestId:
      input.clientRequestId === null
        ? null
        : text(input.clientRequestId, 'record.clientRequestId', 1, FLEET_MAX_CLIENT_REQUEST_ID),
    origin: parseOrigin(input.origin, 'record.origin')
  }
  return {
    ...definition,
    groupId: text(input.groupId, 'record.groupId', 1, 128),
    occurrenceId: input.occurrenceId === null ? null : text(input.occurrenceId, 'record.occurrenceId', 1, 128),
    updatedAt: integer(input.updatedAt, 'record.updatedAt', 0),
    version: integer(input.version, 'record.version', 1),
    updatedByMachine: text(input.updatedByMachine, 'record.updatedByMachine', 1, 128),
    canonicalRunId: input.canonicalRunId === null ? null : text(input.canonicalRunId, 'record.canonicalRunId', 1, 128)
  }
}

export function parseNotificationSyncRecord(value: unknown): FleetNotificationSyncRecord {
  const input = object(value, 'record')
  only(
    input,
    [
      'id', 'kind', 'severity', 'title', 'body', 'scheduleId', 'runId', 'sessionKey', 'channels',
      'createdAt', 'readAt', 'groupId', 'updatedAt', 'sourceMachineId', 'updatedByMachine'
    ],
    'record'
  )
  if (!Array.isArray(input.channels) || input.channels.length > NOTIFICATION_CHANNELS.length) {
    fail('record.channels must be an array')
  }
  const channels = input.channels.map((item, index) => oneOf(item, `record.channels[${index}]`, NOTIFICATION_CHANNELS))
  if (new Set(channels).size !== channels.length) fail('record.channels must not contain duplicates')
  const notification: FleetNotification = {
    id: text(input.id, 'record.id', 1, 128),
    kind: oneOf(input.kind, 'record.kind', NOTIFICATION_KINDS),
    severity: oneOf(input.severity, 'record.severity', NOTIFICATION_SEVERITIES),
    title: text(input.title, 'record.title', 1, 500),
    body: text(input.body, 'record.body', 0, 32_768),
    scheduleId: input.scheduleId === null ? null : text(input.scheduleId, 'record.scheduleId', 1, 128),
    runId: input.runId === null ? null : text(input.runId, 'record.runId', 1, 128),
    sessionKey: input.sessionKey === null ? null : text(input.sessionKey, 'record.sessionKey', 1, 512),
    channels,
    createdAt: integer(input.createdAt, 'record.createdAt', 0),
    readAt: nullableInteger(input.readAt, 'record.readAt', 0)
  }
  return {
    ...notification,
    groupId: text(input.groupId, 'record.groupId', 1, 128),
    updatedAt: integer(input.updatedAt, 'record.updatedAt', 0),
    sourceMachineId: text(input.sourceMachineId, 'record.sourceMachineId', 1, 128),
    updatedByMachine: text(input.updatedByMachine, 'record.updatedByMachine', 1, 128)
  }
}

export function parseSyncChange(value: unknown, key = 'change'): FleetSyncChange {
  const input = object(value, key)
  only(input, ['changeId', 'entity', 'groupId', 'record'], key)
  const changeId = text(input.changeId, `${key}.changeId`, 3, 300)
  const separator = changeId.lastIndexOf(':')
  const prefix = separator > 0 ? changeId.slice(0, separator) : ''
  const suffix = separator > 0 ? changeId.slice(separator + 1) : ''
  if (prefix.length === 0 || prefix.length > 200 || !/^\d{1,20}$/.test(suffix)) {
    fail(`${key}.changeId is invalid`)
  }
  const entity = oneOf(input.entity, `${key}.entity`, ['schedule', 'run', 'notification'] as const)
  const groupId = text(input.groupId, `${key}.groupId`, 1, 128)
  if (entity === 'schedule') {
    const record = parsePlanSyncRecord(input.record)
    if (record.groupId !== groupId) fail(`${key}.groupId must match schedule groupId`)
    return { changeId, entity, groupId, record }
  }
  if (entity === 'run') {
    const record = parseRunSyncRecord(input.record)
    if (record.groupId !== groupId) fail(`${key}.groupId must match run groupId`)
    return { changeId, entity, groupId, record }
  }
  const record = parseNotificationSyncRecord(input.record)
  if (record.groupId !== groupId) fail(`${key}.groupId must match notification groupId`)
  return { changeId, entity, groupId, record }
}
