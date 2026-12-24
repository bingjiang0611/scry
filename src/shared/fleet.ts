import { FLEET_MIN_INTERVAL_MS, validateTrigger, type ScheduleTrigger } from './fleet-clock'
import type { ProviderId } from './provider'
import type { SessionMessageMode, SessionMessageResult } from './session-messaging'

export { FLEET_MIN_INTERVAL_MS, type ScheduleTrigger }

export const FLEET_SCHEMA_VERSION = 1
export const FLEET_PROVIDER_IDS = ['claude', 'codex', 'qoder', 'opencode', 'pi', 'antigravity'] as const satisfies readonly ProviderId[]

export const FLEET_MAX_CLIENT_REQUEST_ID = 200
export const FLEET_MAX_PROMPT_BYTES = 64 * 1024
export const FLEET_MAX_MODEL_FALLBACKS = 7
export const FLEET_MAX_MACHINE_IDS = 64
export const FLEET_MAX_DEPENDENCIES = 32
export const FLEET_MAX_PATH_MAPPINGS = 64

export const FLEET_SCHEDULE_LIST_DEFAULT_LIMIT = 50
export const FLEET_SCHEDULE_LIST_MAX_LIMIT = 100
export const FLEET_SCHEDULE_HISTORY_DEFAULT_LIMIT = 50
export const FLEET_SCHEDULE_HISTORY_MAX_LIMIT = 100

export const FLEET_NOTIFICATION_LIST_DEFAULT_LIMIT = 50
export const FLEET_NOTIFICATION_LIST_MAX_LIMIT = 100
export const FLEET_MAX_NOTIFICATION_IDS = 100

export const FLEET_SESSION_LIST_DEFAULT_LIMIT = 20
export const FLEET_SESSION_LIST_MAX_LIMIT = 100
export const FLEET_SESSION_READ_DEFAULT_LIMIT = 20
export const FLEET_SESSION_READ_MAX_LIMIT = 50
export const FLEET_SESSION_READ_DEFAULT_CHARS_PER_ITEM = 2000
export const FLEET_SESSION_READ_MAX_CHARS_PER_ITEM = 8000
export const FLEET_SESSION_WAIT_DEFAULT_TIMEOUT_MS = 20_000
export const FLEET_SESSION_WAIT_MAX_TIMEOUT_MS = 25_000
export const FLEET_SESSION_MAX_MESSAGE_BYTES = 16 * 1024
export const FLEET_SESSION_MAX_INTERRUPT_REASON = 500

export type FleetSurface = 'desktop' | 'iphone' | 'mcp'

export type FleetOrigin =
  | { kind: 'user'; surface: 'desktop' | 'iphone'; machineId?: string }
  | { kind: 'agent'; sessionKey: string }
  | { kind: 'schedule'; scheduleId: string; runId: string }

export interface FleetModelChoice {
  provider: ProviderId
  model: string
  effort?: string
}

export interface FleetModelPlan {
  preferred: FleetModelChoice
  fallbacks: FleetModelChoice[]
}

export type ScheduleWorkspace =
  | { kind: 'git_repo'; repository: string; branch?: string; paths?: Record<string, string> }
  | { kind: 'machine_paths'; paths: Record<string, string>; branch?: string }

export type SchedulePlacement =
  | { mode: 'auto' }
  | { mode: 'prefer'; machineIds: string[] }
  | { mode: 'fixed'; machineIds: string[] }

export type FleetNotificationPolicy = 'always' | 'failure' | 'agent' | 'never'
export type FleetNotificationChannel = 'desktop' | 'iphone' | 'center'

export interface ScheduleNotification {
  policy: FleetNotificationPolicy
  channels: FleetNotificationChannel[]
}

export type ScheduleOverlapPolicy = 'skip' | 'queue_once'

export interface ScheduleDraft {
  name: string
  prompt: string
  trigger: ScheduleTrigger
  workspace: ScheduleWorkspace
  placement: SchedulePlacement
  strict?: boolean
  models: FleetModelPlan
  notification: ScheduleNotification
  overlap: ScheduleOverlapPolicy
  dependsOn: string[]
}

export type ScheduleState = 'active' | 'paused' | 'completed'
export type ScheduleStateInput = 'active' | 'paused'

export interface Schedule extends ScheduleDraft {
  strict: boolean
  id: string
  state: ScheduleState
  revision: number
  origin: FleetOrigin
  createdAt: number
  updatedAt: number
  nextRunAt: number | null
}

export type SchedulePatch = Partial<ScheduleDraft> & { state?: ScheduleStateInput }

export type ScheduleRunTrigger = 'scheduled' | 'manual' | 'dependency'

export type ScheduleRunStatus =
  | 'pending'
  | 'starting'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'stopped'
  | 'skipped'
  | 'unknown'

export type ScheduleRunStopReason =
  | 'user'
  | 'schedule_paused'
  | 'schedule_deleted'
  | 'timeout'
  | 'machine_unreachable'

export type FleetMachineSelectionReason = 'auto' | 'preferred' | 'fallback' | 'manual'

export interface ScheduleRun {
  id: string
  scheduleId: string
  scheduleRevision?: number
  trigger: ScheduleRunTrigger
  status: ScheduleRunStatus
  scheduledFor: number
  queuedFromRunId: string | null
  dependencyRunId: string | null
  createdAt: number
  startedAt: number | null
  endedAt: number | null
  machineId: string | null
  machineReason: FleetMachineSelectionReason | null
  sessionKey: string | null
  runId: string | null
  model: FleetModelChoice | null
  stopReason: ScheduleRunStopReason | null
  error: string | null
  clientRequestId: string | null
  origin: FleetOrigin
}

export type MachinePlatform = 'macos' | 'linux' | 'windows' | 'unknown'
export type MachineAvailability = 'available' | 'busy' | 'offline' | 'unauthorized' | 'unknown'

export interface MachineSummary {
  id: string
  name: string
  platform: MachinePlatform
  availability: MachineAvailability
  paired: boolean
  lastSeenAt: number | null
}

export type MachineProviderAvailability = 'ready' | 'auth_required' | 'unavailable' | 'unknown'

export interface MachineProviderStatus {
  providerId: ProviderId
  availability: MachineProviderAvailability
  models: string[] | null
}

export interface MachineWorkspace {
  path: string
  repository: string | null
  branch: string | null
  available: boolean
}

export interface MachineStatus extends MachineSummary {
  providers: MachineProviderStatus[]
  workspaces: MachineWorkspace[]
  activeRunIds: string[]
  observedAt: number
}

export type FleetMachineRejectionReason =
  | 'unpaired'
  | 'offline'
  | 'busy'
  | 'unauthorized'
  | 'unknown'
  | 'workspace_missing'
  | 'quorum_unmet'

export interface FleetMachineRejection {
  machineId: string
  reason: FleetMachineRejectionReason
}

export interface FleetMachineSelection {
  machineId: string
  reason: FleetMachineSelectionReason
  placementMode: SchedulePlacement['mode']
  candidates: string[]
  selectedAt: number
}

export type FleetNotificationKind = 'schedule_run' | 'agent' | 'system'
export type FleetNotificationSeverity = 'info' | 'success' | 'failure' | 'warning'

export interface FleetNotification {
  id: string
  kind: FleetNotificationKind
  severity: FleetNotificationSeverity
  title: string
  body: string
  scheduleId: string | null
  runId: string | null
  sessionKey: string | null
  channels: FleetNotificationChannel[]
  createdAt: number
  readAt: number | null
}

export type FleetSessionView = 'turns' | 'activity'
export type FleetSessionWaitUntil = 'turn_settled' | 'session_idle'
export type FleetSessionListScope = 'all' | 'workspace'

export interface FleetSessionListRow {
  sessionKey: string
  title: string | null
  provider: string | null
  profile: string | null
  cwd: string | null
  activeRunId: string | null
  lastRunOutcome: string | null
  pendingQuestions: number
  revSeq: number
  machineId: string | null
}

export interface FleetSessionSummary {
  sessionKey: string
  title: string | null
  provider: string | null
  profile: string | null
  cwd: string | null
  activeRunId: string | null
  status: string
  machineId: string | null
}

export interface FleetSessionItem {
  itemId: string
  seq: number
  ordinal: number
  author: 'user' | 'agent' | 'system' | 'unavailable'
  origin: 'local' | 'remote' | 'system' | 'agent'
  delivery: string
  outcome: string | null
  text: string
  textTruncated: boolean
  nextTextOffset: number | null
}

export type FleetSessionWorkspace =
  | { kind: 'path'; path: string; branch?: string }
  | { kind: 'git_repo'; repository: string; branch?: string }

export interface FleetSessionWaitState {
  sessionKey: string
  runId: string | null
  state: string
  lifecycle: string
  seq: number
  activeRunId: string | null
  pendingQuestions: number
  timedOut: boolean
  next: 'end_turn' | 'call_again'
}

export interface FleetSessionInterruptResult {
  status: 'accepted'
  sessionKey: string
  runId: string | null
  scope: 'run' | 'session'
  stoppedAt: number
}

export interface FleetSchedulePage {
  schedules: Schedule[]
  nextCursor: string | null
  total: number
}

export interface FleetScheduleRunPage {
  runs: ScheduleRun[]
  nextCursor: string | null
  total: number
}

export interface FleetSessionListPage {
  sessions: FleetSessionListRow[]
  nextCursor: string | null
  total: number
}

export interface FleetSessionReadPage {
  session: FleetSessionSummary
  items: FleetSessionItem[]
  nextSeq: number | null
  hasMore: boolean
}

export interface FleetNotificationPage {
  notifications: FleetNotification[]
  nextCursor: string | null
  total: number
  unread: number
}

export type FleetRequest =
  | { op: 'schedule.list'; state?: ScheduleState | 'all'; cursor?: string; limit?: number }
  | { op: 'schedule.get'; scheduleId: string }
  | { op: 'schedule.create'; clientRequestId: string; draft: ScheduleDraft }
  | {
      op: 'schedule.update'
      scheduleId: string
      revision: number
      patch: SchedulePatch
      clientRequestId: string
    }
  | { op: 'schedule.delete'; scheduleId: string; revision: number; clientRequestId: string }
  | { op: 'schedule.run'; scheduleId: string; clientRequestId: string }
  | {
      op: 'schedule.history'
      scheduleId: string
      status?: ScheduleRunStatus[]
      from?: number
      to?: number
      cursor?: string
      limit?: number
    }
  | { op: 'schedule.stop'; scheduleId: string; runId: string; reason?: string; clientRequestId: string }
  | { op: 'machine.list' }
  | { op: 'machine.status'; machineId: string }
  | { op: 'machine.workspaces'; machineId: string; refresh?: boolean; limit?: number }
  | { op: 'machine.providers'; machineId: string; refresh?: boolean }
  | {
      op: 'machine.select'
      placement: SchedulePlacement
      workspace?: ScheduleWorkspace
      models?: FleetModelPlan
    }
  | {
      op: 'session.create'
      clientRequestId: string
      machineId: string
      workspace: FleetSessionWorkspace
      model: FleetModelChoice
      prompt: string
      title?: string
    }
  | {
      op: 'session.list'
      machineId?: string
      scope?: FleetSessionListScope
      cwd?: string
      provider?: string
      status?: string[]
      titleContains?: string
      cursor?: string
      limit?: number
    }
  | {
      op: 'session.read'
      sessionKey: string
      machineId?: string
      view?: FleetSessionView
      afterSeq?: number
      beforeSeq?: number
      limit?: number
      maxCharsPerItem?: number
      itemId?: string
      textOffset?: number
    }
  | {
      op: 'session.send'
      sessionKey: string
      machineId?: string
      message: string
      mode?: SessionMessageMode
      clientRequestId: string
    }
  | {
      op: 'session.wait'
      sessionKey: string
      machineId?: string
      runId?: string
      sinceSeq?: number
      timeoutMs?: number
      until?: FleetSessionWaitUntil
    }
  | {
      op: 'session.interrupt'
      sessionKey: string
      machineId?: string
      runId?: string
      reason?: string
      scope?: 'run' | 'session'
    }
  | {
      op: 'notification.list'
      unreadOnly?: boolean
      since?: number
      before?: number
      cursor?: string
      limit?: number
    }
  | { op: 'notification.read'; ids: string[] }

export type FleetOp = FleetRequest['op']

export interface FleetOpResultMap {
  'schedule.list': FleetSchedulePage
  'schedule.get': { schedule: Schedule }
  'schedule.create': { schedule: Schedule }
  'schedule.update': { schedule: Schedule }
  'schedule.delete': { deleted: true; scheduleId: string }
  'schedule.run': { run: ScheduleRun }
  'schedule.history': FleetScheduleRunPage
  'schedule.stop': { run: ScheduleRun }
  'machine.list': { machines: MachineSummary[] }
  'machine.status': { status: MachineStatus }
  'machine.workspaces': { workspaces: MachineWorkspace[]; observedAt: number }
  'machine.providers': { providers: MachineProviderStatus[]; observedAt: number }
  'machine.select': { selection: FleetMachineSelection | null; rejected: FleetMachineRejection[] }
  'session.create': { session: FleetSessionSummary }
  'session.list': FleetSessionListPage
  'session.read': FleetSessionReadPage
  'session.send': SessionMessageResult
  'session.wait': FleetSessionWaitState
  'session.interrupt': FleetSessionInterruptResult
  'notification.list': FleetNotificationPage
  'notification.read': { notifications: FleetNotification[] }
}

export type FleetResult<R extends FleetRequest> = FleetOpResultMap[R['op']]

export interface FleetPort {
  request<R extends FleetRequest>(request: R): Promise<FleetResult<R>>
}

type Fields = Record<string, unknown>

const MESSAGE_MODES: readonly SessionMessageMode[] = ['auto', 'immediate', 'queue', 'steer', 'restart']
const SCHEDULE_STATES: readonly (ScheduleState | 'all')[] = ['active', 'paused', 'completed', 'all']
const SCHEDULE_STATE_INPUTS: readonly ScheduleStateInput[] = ['active', 'paused']
const RUN_STATUSES: readonly ScheduleRunStatus[] = [
  'pending', 'starting', 'running', 'succeeded', 'failed', 'stopped', 'skipped', 'unknown'
]
const NOTIFICATION_POLICIES: readonly FleetNotificationPolicy[] = ['always', 'failure', 'agent', 'never']
const NOTIFICATION_CHANNELS: readonly FleetNotificationChannel[] = ['desktop', 'iphone', 'center']
const OVERLAP_POLICIES: readonly ScheduleOverlapPolicy[] = ['skip', 'queue_once']
const SESSION_VIEWS: readonly FleetSessionView[] = ['turns', 'activity']
const SESSION_WAIT_UNTIL: readonly FleetSessionWaitUntil[] = ['turn_settled', 'session_idle']
const SESSION_SCOPES: readonly ('run' | 'session')[] = ['run', 'session']
const SESSION_LIST_SCOPES: readonly FleetSessionListScope[] = ['all', 'workspace']
const DRAFT_FIELDS = [
  'name', 'prompt', 'trigger', 'workspace', 'placement', 'strict', 'models', 'notification', 'overlap', 'dependsOn'
] as const
const PATCH_FIELDS = [...DRAFT_FIELDS, 'state'] as const

function record(value: unknown, key: string): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${key} must be an object`)
  return value as Fields
}

function only(input: Fields, allowed: readonly string[]): void {
  const keys = new Set(allowed)
  const extra = Object.keys(input).filter((key) => !keys.has(key))
  if (extra.length > 0) throw new Error(`unknown field: ${extra.sort().join(', ')}`)
}

function text(value: unknown, key: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || value.includes('\0')) {
    throw new Error(`${key} must be a non-empty string of at most ${max} characters`)
  }
  return value
}

function optionalText(value: unknown, key: string, max: number): string | undefined {
  return value === undefined ? undefined : text(value, key, max)
}

function id(value: unknown, key: string): string {
  return text(value, key, 128)
}

function idList(value: unknown, key: string, max: number): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > max) {
    throw new Error(`${key} must be an array of 1 to ${max} ids`)
  }
  const result = value.map((item) => id(item, key))
  if (new Set(result).size !== result.length) throw new Error(`${key} must not contain duplicates`)
  return result
}

function int(value: unknown, key: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${key} must be an integer between ${min} and ${max}`)
  }
  return value
}

function epoch(value: unknown, key: string): number {
  return int(value, key, 0, Number.MAX_SAFE_INTEGER)
}

function flag(value: unknown, key: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${key} must be a boolean`)
  return value
}

function optionalFlag(value: unknown, key: string): boolean | undefined {
  return value === undefined ? undefined : flag(value, key)
}

function oneOf<T extends string>(value: unknown, key: string, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new Error(`${key} must be one of ${allowed.join(', ')}`)
  }
  return value as T
}

function optionalOneOf<T extends string>(value: unknown, key: string, allowed: readonly T[]): T | undefined {
  return value === undefined ? undefined : oneOf(value, key, allowed)
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length
}

function parseClientRequestId(value: unknown): string {
  return text(value, 'clientRequestId', FLEET_MAX_CLIENT_REQUEST_ID)
}

function parseLimit(value: unknown, key: string, fallback: number, max: number): number {
  return value === undefined ? fallback : int(value, key, 1, max)
}

function parseCursor(value: unknown): string | undefined {
  return optionalText(value, 'cursor', 512)
}

function parseModelChoice(value: unknown, key: string): FleetModelChoice {
  const input = record(value, key)
  only(input, ['provider', 'model', 'effort'])
  const provider = oneOf(input.provider, `${key}.provider`, FLEET_PROVIDER_IDS as readonly ProviderId[])
  const model = text(input.model, `${key}.model`, 200)
  const effort = optionalText(input.effort, `${key}.effort`, 64)
  return effort === undefined ? { provider, model } : { provider, model, effort }
}

function parseModelPlan(value: unknown): FleetModelPlan {
  const input = record(value, 'models')
  only(input, ['preferred', 'fallbacks'])
  const preferred = parseModelChoice(input.preferred, 'models.preferred')
  if (input.fallbacks === undefined) return { preferred, fallbacks: [] }
  if (!Array.isArray(input.fallbacks) || input.fallbacks.length > FLEET_MAX_MODEL_FALLBACKS) {
    throw new Error(`models.fallbacks must be an array of at most ${FLEET_MAX_MODEL_FALLBACKS} choices`)
  }
  return {
    preferred,
    fallbacks: input.fallbacks.map((item, index) => parseModelChoice(item, `models.fallbacks[${index}]`))
  }
}

function triggerTimestamp(value: unknown, key: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error(`${key} must be a safe integer epoch millisecond`)
  }
  return value
}

function triggerDuration(value: unknown, key: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < FLEET_MIN_INTERVAL_MS) {
    throw new Error(`${key} must be a safe integer of at least ${FLEET_MIN_INTERVAL_MS} milliseconds`)
  }
  return value
}

function parseTrigger(value: unknown): ScheduleTrigger {
  const input = record(value, 'trigger')
  switch (input.kind) {
    case 'once': {
      only(input, ['kind', 'at'])
      const trigger: ScheduleTrigger = { kind: 'once', at: triggerTimestamp(input.at, 'trigger.at') }
      validateTrigger(trigger)
      return trigger
    }
    case 'interval': {
      only(input, ['kind', 'everyMs', 'anchorAt'])
      const trigger: ScheduleTrigger = {
        kind: 'interval',
        everyMs: triggerDuration(input.everyMs, 'trigger.everyMs'),
        anchorAt: triggerTimestamp(input.anchorAt, 'trigger.anchorAt')
      }
      validateTrigger(trigger)
      return trigger
    }
    case 'cron': {
      only(input, ['kind', 'expression', 'timezone'])
      const expression = text(input.expression, 'trigger.expression', 128).trim().split(/\s+/).join(' ')
      const timezone = text(input.timezone, 'trigger.timezone', 64)
      const trigger: ScheduleTrigger = { kind: 'cron', expression, timezone }
      validateTrigger(trigger)
      return trigger
    }
    default:
      throw new Error('trigger.kind must be once, interval or cron')
  }
}

function parsePathMappings(value: unknown, key: string): Record<string, string> {
  const input = record(value, key)
  const entries = Object.entries(input)
  if (entries.length === 0 || entries.length > FLEET_MAX_PATH_MAPPINGS) {
    throw new Error(`${key} must map 1 to ${FLEET_MAX_PATH_MAPPINGS} machines`)
  }
  const result = Object.create(null) as Record<string, string>
  for (const [machineId, path] of entries) {
    result[id(machineId, `${key} key`)] = text(path, `${key}.${machineId}`, 1024)
  }
  return result
}

function parseBranch(value: unknown): string | undefined {
  return optionalText(value, 'branch', 240)
}

function parseWorkspace(value: unknown): ScheduleWorkspace {
  const input = record(value, 'workspace')
  switch (input.kind) {
    case 'git_repo': {
      only(input, ['kind', 'repository', 'branch', 'paths'])
      const result: ScheduleWorkspace = {
        kind: 'git_repo',
        repository: text(input.repository, 'workspace.repository', 1024)
      }
      const branch = parseBranch(input.branch)
      if (branch !== undefined) result.branch = branch
      if (input.paths !== undefined) result.paths = parsePathMappings(input.paths, 'workspace.paths')
      return result
    }
    case 'machine_paths': {
      only(input, ['kind', 'paths', 'branch'])
      const result: ScheduleWorkspace = {
        kind: 'machine_paths',
        paths: parsePathMappings(input.paths, 'workspace.paths')
      }
      const branch = parseBranch(input.branch)
      if (branch !== undefined) result.branch = branch
      return result
    }
    default:
      throw new Error('workspace.kind must be git_repo or machine_paths')
  }
}

function parseSessionWorkspace(value: unknown): FleetSessionWorkspace {
  const input = record(value, 'workspace')
  switch (input.kind) {
    case 'path': {
      only(input, ['kind', 'path', 'branch'])
      const result: FleetSessionWorkspace = { kind: 'path', path: text(input.path, 'workspace.path', 1024) }
      const branch = parseBranch(input.branch)
      if (branch !== undefined) result.branch = branch
      return result
    }
    case 'git_repo': {
      only(input, ['kind', 'repository', 'branch'])
      const result: FleetSessionWorkspace = {
        kind: 'git_repo',
        repository: text(input.repository, 'workspace.repository', 1024)
      }
      const branch = parseBranch(input.branch)
      if (branch !== undefined) result.branch = branch
      return result
    }
    default:
      throw new Error('workspace.kind must be path or git_repo')
  }
}

function parsePlacement(value: unknown): SchedulePlacement {
  const input = record(value, 'placement')
  switch (input.mode) {
    case 'auto':
      only(input, ['mode'])
      return { mode: 'auto' }
    case 'prefer':
      only(input, ['mode', 'machineIds'])
      return { mode: 'prefer', machineIds: idList(input.machineIds, 'placement.machineIds', FLEET_MAX_MACHINE_IDS) }
    case 'fixed':
      only(input, ['mode', 'machineIds'])
      return { mode: 'fixed', machineIds: idList(input.machineIds, 'placement.machineIds', FLEET_MAX_MACHINE_IDS) }
    default:
      throw new Error('placement.mode must be auto, prefer or fixed')
  }
}

function parseNotification(value: unknown): ScheduleNotification {
  const input = record(value, 'notification')
  only(input, ['policy', 'channels'])
  const policy = oneOf(input.policy, 'notification.policy', NOTIFICATION_POLICIES)
  if (!Array.isArray(input.channels) || input.channels.length > NOTIFICATION_CHANNELS.length) {
    throw new Error(`notification.channels must be an array of at most ${NOTIFICATION_CHANNELS.length} channels`)
  }
  const channels = input.channels.map((item) => oneOf(item, 'notification.channels', NOTIFICATION_CHANNELS))
  if (new Set(channels).size !== channels.length) throw new Error('notification.channels must not contain duplicates')
  if (policy === 'never' && channels.length > 0) throw new Error('notification.channels must be empty when policy is never')
  if (policy !== 'never' && channels.length === 0) throw new Error('notification.channels must not be empty')
  return { policy, channels }
}

function parseOverlap(value: unknown): ScheduleOverlapPolicy {
  return oneOf(value, 'overlap', OVERLAP_POLICIES)
}

function parseDependsOn(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > FLEET_MAX_DEPENDENCIES) {
    throw new Error(`dependsOn must be an array of at most ${FLEET_MAX_DEPENDENCIES} schedule ids`)
  }
  const result = value.map((item) => id(item, 'dependsOn'))
  if (new Set(result).size !== result.length) throw new Error('dependsOn must not contain duplicates')
  return result
}

function parsePrompt(value: unknown, key: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw new Error(`${key} must be a non-empty string`)
  }
  if (utf8Length(value) > FLEET_MAX_PROMPT_BYTES) {
    throw new Error(`${key} exceeds ${FLEET_MAX_PROMPT_BYTES} bytes`)
  }
  return value
}

function parseDraft(value: unknown): ScheduleDraft {
  const input = record(value, 'draft')
  only(input, DRAFT_FIELDS)
  return {
    name: text(input.name, 'draft.name', 200),
    prompt: parsePrompt(input.prompt, 'draft.prompt'),
    trigger: parseTrigger(input.trigger),
    workspace: parseWorkspace(input.workspace),
    placement: input.placement === undefined ? { mode: 'auto' } : parsePlacement(input.placement),
    strict: input.strict === undefined ? false : flag(input.strict, 'draft.strict'),
    models: parseModelPlan(input.models),
    notification:
      input.notification === undefined
        ? { policy: 'failure', channels: ['center'] }
        : parseNotification(input.notification),
    overlap: input.overlap === undefined ? 'skip' : parseOverlap(input.overlap),
    dependsOn: input.dependsOn === undefined ? [] : parseDependsOn(input.dependsOn)
  }
}

function parsePatch(value: unknown): SchedulePatch {
  const input = record(value, 'patch')
  only(input, PATCH_FIELDS)
  if (Object.keys(input).length === 0) throw new Error('patch must change at least one field')
  const patch: SchedulePatch = {}
  if (input.state !== undefined) patch.state = oneOf(input.state, 'patch.state', SCHEDULE_STATE_INPUTS)
  if (input.name !== undefined) patch.name = text(input.name, 'patch.name', 200)
  if (input.prompt !== undefined) patch.prompt = parsePrompt(input.prompt, 'patch.prompt')
  if (input.trigger !== undefined) patch.trigger = parseTrigger(input.trigger)
  if (input.workspace !== undefined) patch.workspace = parseWorkspace(input.workspace)
  if (input.placement !== undefined) patch.placement = parsePlacement(input.placement)
  if (input.strict !== undefined) patch.strict = flag(input.strict, 'patch.strict')
  if (input.models !== undefined) patch.models = parseModelPlan(input.models)
  if (input.notification !== undefined) patch.notification = parseNotification(input.notification)
  if (input.overlap !== undefined) patch.overlap = parseOverlap(input.overlap)
  if (input.dependsOn !== undefined) patch.dependsOn = parseDependsOn(input.dependsOn)
  return patch
}

function parseSessionKey(value: unknown): string {
  return text(value, 'sessionKey', 512)
}

function parseSessionItemId(value: unknown, sessionKey: string): string | undefined {
  if (value === undefined) return undefined
  const itemId = text(value, 'itemId', 1024)
  const prefix = `${sessionKey}:`
  if (!itemId.startsWith(prefix) || !/^\d+$/.test(itemId.slice(prefix.length))) {
    throw new Error('itemId does not belong to this session')
  }
  return itemId
}

function statusFilter(value: unknown): ScheduleRunStatus[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > RUN_STATUSES.length) {
    throw new Error(`status must be an array of 1 to ${RUN_STATUSES.length} run statuses`)
  }
  const result = value.map((item) => oneOf(item, 'status', RUN_STATUSES))
  if (new Set(result).size !== result.length) throw new Error('status must not contain duplicates')
  return result
}

function parseSessionStatusFilter(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 8) throw new Error('status must be an array of at most 8 entries')
  return value.map((item) => text(item, 'status', 64))
}

function parseRequestFields(input: Fields): FleetRequest {
  switch (input.op) {
    case 'schedule.list': {
      only(input, ['op', 'state', 'cursor', 'limit'])
      const state = optionalOneOf(input.state, 'state', SCHEDULE_STATES)
      const cursor = parseCursor(input.cursor)
      return {
        op: 'schedule.list',
        ...(state !== undefined ? { state } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        limit: parseLimit(input.limit, 'limit', FLEET_SCHEDULE_LIST_DEFAULT_LIMIT, FLEET_SCHEDULE_LIST_MAX_LIMIT)
      }
    }
    case 'schedule.get': {
      only(input, ['op', 'scheduleId'])
      return { op: 'schedule.get', scheduleId: id(input.scheduleId, 'scheduleId') }
    }
    case 'schedule.create': {
      only(input, ['op', 'clientRequestId', 'draft'])
      return {
        op: 'schedule.create',
        clientRequestId: parseClientRequestId(input.clientRequestId),
        draft: parseDraft(input.draft)
      }
    }
    case 'schedule.update': {
      only(input, ['op', 'scheduleId', 'revision', 'patch', 'clientRequestId'])
      const scheduleId = id(input.scheduleId, 'scheduleId')
      const patch = parsePatch(input.patch)
      if (patch.dependsOn?.includes(scheduleId)) throw new Error('dependsOn must not include the schedule itself')
      return {
        op: 'schedule.update',
        scheduleId,
        revision: int(input.revision, 'revision', 0, Number.MAX_SAFE_INTEGER),
        patch,
        clientRequestId: parseClientRequestId(input.clientRequestId)
      }
    }
    case 'schedule.delete': {
      only(input, ['op', 'scheduleId', 'revision', 'clientRequestId'])
      return {
        op: 'schedule.delete',
        scheduleId: id(input.scheduleId, 'scheduleId'),
        revision: int(input.revision, 'revision', 0, Number.MAX_SAFE_INTEGER),
        clientRequestId: parseClientRequestId(input.clientRequestId)
      }
    }
    case 'schedule.run': {
      only(input, ['op', 'scheduleId', 'clientRequestId'])
      return {
        op: 'schedule.run',
        scheduleId: id(input.scheduleId, 'scheduleId'),
        clientRequestId: parseClientRequestId(input.clientRequestId)
      }
    }
    case 'schedule.history': {
      only(input, ['op', 'scheduleId', 'status', 'from', 'to', 'cursor', 'limit'])
      const status = input.status === undefined ? undefined : statusFilter(input.status)
      const from = input.from === undefined ? undefined : epoch(input.from, 'from')
      const to = input.to === undefined ? undefined : epoch(input.to, 'to')
      if (from !== undefined && to !== undefined && to < from) throw new Error('to must not be before from')
      const cursor = parseCursor(input.cursor)
      return {
        op: 'schedule.history',
        scheduleId: id(input.scheduleId, 'scheduleId'),
        ...(status !== undefined ? { status } : {}),
        ...(from !== undefined ? { from } : {}),
        ...(to !== undefined ? { to } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        limit: parseLimit(
          input.limit,
          'limit',
          FLEET_SCHEDULE_HISTORY_DEFAULT_LIMIT,
          FLEET_SCHEDULE_HISTORY_MAX_LIMIT
        )
      }
    }
    case 'schedule.stop': {
      only(input, ['op', 'scheduleId', 'runId', 'reason', 'clientRequestId'])
      const reason = optionalText(input.reason, 'reason', FLEET_SESSION_MAX_INTERRUPT_REASON)
      return {
        op: 'schedule.stop',
        scheduleId: id(input.scheduleId, 'scheduleId'),
        runId: id(input.runId, 'runId'),
        ...(reason !== undefined ? { reason } : {}),
        clientRequestId: parseClientRequestId(input.clientRequestId)
      }
    }
    case 'machine.list': {
      only(input, ['op'])
      return { op: 'machine.list' }
    }
    case 'machine.status': {
      only(input, ['op', 'machineId'])
      return { op: 'machine.status', machineId: id(input.machineId, 'machineId') }
    }
    case 'machine.workspaces': {
      only(input, ['op', 'machineId', 'refresh', 'limit'])
      const refresh = optionalFlag(input.refresh, 'refresh')
      return {
        op: 'machine.workspaces',
        machineId: id(input.machineId, 'machineId'),
        ...(refresh !== undefined ? { refresh } : {}),
        limit: parseLimit(input.limit, 'limit', FLEET_SCHEDULE_LIST_DEFAULT_LIMIT, FLEET_SCHEDULE_LIST_MAX_LIMIT)
      }
    }
    case 'machine.providers': {
      only(input, ['op', 'machineId', 'refresh'])
      const refresh = optionalFlag(input.refresh, 'refresh')
      return {
        op: 'machine.providers',
        machineId: id(input.machineId, 'machineId'),
        ...(refresh !== undefined ? { refresh } : {})
      }
    }
    case 'machine.select': {
      only(input, ['op', 'placement', 'workspace', 'models'])
      const workspace = input.workspace === undefined ? undefined : parseWorkspace(input.workspace)
      const models = input.models === undefined ? undefined : parseModelPlan(input.models)
      return {
        op: 'machine.select',
        placement: parsePlacement(input.placement),
        ...(workspace !== undefined ? { workspace } : {}),
        ...(models !== undefined ? { models } : {})
      }
    }
    case 'session.create': {
      only(input, ['op', 'clientRequestId', 'machineId', 'workspace', 'model', 'prompt', 'title'])
      const title = optionalText(input.title, 'title', 200)
      return {
        op: 'session.create',
        clientRequestId: parseClientRequestId(input.clientRequestId),
        machineId: id(input.machineId, 'machineId'),
        workspace: parseSessionWorkspace(input.workspace),
        model: parseModelChoice(input.model, 'model'),
        prompt: parsePrompt(input.prompt, 'prompt'),
        ...(title !== undefined ? { title } : {})
      }
    }
    case 'session.list': {
      only(input, ['op', 'machineId', 'scope', 'cwd', 'provider', 'status', 'titleContains', 'cursor', 'limit'])
      const machineId = input.machineId === undefined ? undefined : id(input.machineId, 'machineId')
      const scope = optionalOneOf(input.scope, 'scope', SESSION_LIST_SCOPES)
      const cwd = optionalText(input.cwd, 'cwd', 1024)
      const provider = optionalText(input.provider, 'provider', 64)
      const status = parseSessionStatusFilter(input.status)
      const titleContains = optionalText(input.titleContains, 'titleContains', 200)
      const cursor = parseCursor(input.cursor)
      return {
        op: 'session.list',
        ...(machineId !== undefined ? { machineId } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(provider !== undefined ? { provider } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(titleContains !== undefined ? { titleContains } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        limit: parseLimit(input.limit, 'limit', FLEET_SESSION_LIST_DEFAULT_LIMIT, FLEET_SESSION_LIST_MAX_LIMIT)
      }
    }
    case 'session.read': {
      only(input, ['op', 'sessionKey', 'machineId', 'view', 'afterSeq', 'beforeSeq', 'limit', 'maxCharsPerItem', 'itemId', 'textOffset'])
      const sessionKey = parseSessionKey(input.sessionKey)
      const machineId = input.machineId === undefined ? undefined : id(input.machineId, 'machineId')
      const view = optionalOneOf(input.view, 'view', SESSION_VIEWS)
      const afterSeq = input.afterSeq === undefined ? undefined : int(input.afterSeq, 'afterSeq', 0, Number.MAX_SAFE_INTEGER)
      const beforeSeq = input.beforeSeq === undefined ? undefined : int(input.beforeSeq, 'beforeSeq', 0, Number.MAX_SAFE_INTEGER)
      if (afterSeq !== undefined && beforeSeq !== undefined) throw new Error('afterSeq and beforeSeq are exclusive')
      const itemId = parseSessionItemId(input.itemId, sessionKey)
      const textOffset = input.textOffset === undefined ? undefined : int(input.textOffset, 'textOffset', 0, Number.MAX_SAFE_INTEGER)
      if (textOffset !== undefined && itemId === undefined) throw new Error('textOffset requires itemId')
      return {
        op: 'session.read',
        sessionKey,
        ...(machineId !== undefined ? { machineId } : {}),
        ...(view !== undefined ? { view } : {}),
        ...(afterSeq !== undefined ? { afterSeq } : {}),
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        limit: parseLimit(input.limit, 'limit', FLEET_SESSION_READ_DEFAULT_LIMIT, FLEET_SESSION_READ_MAX_LIMIT),
        maxCharsPerItem: parseLimit(
          input.maxCharsPerItem,
          'maxCharsPerItem',
          FLEET_SESSION_READ_DEFAULT_CHARS_PER_ITEM,
          FLEET_SESSION_READ_MAX_CHARS_PER_ITEM
        ),
        ...(itemId !== undefined ? { itemId } : {}),
        ...(textOffset !== undefined ? { textOffset } : {})
      }
    }
    case 'session.send': {
      only(input, ['op', 'sessionKey', 'machineId', 'message', 'mode', 'clientRequestId'])
      const sessionKey = parseSessionKey(input.sessionKey)
      const machineId = input.machineId === undefined ? undefined : id(input.machineId, 'machineId')
      const message = text(input.message, 'message', FLEET_SESSION_MAX_MESSAGE_BYTES)
      if (utf8Length(message) > FLEET_SESSION_MAX_MESSAGE_BYTES) {
        throw new Error(`message exceeds the ${FLEET_SESSION_MAX_MESSAGE_BYTES} byte payload limit`)
      }
      const mode = optionalOneOf(input.mode, 'mode', MESSAGE_MODES)
      return {
        op: 'session.send',
        sessionKey,
        ...(machineId !== undefined ? { machineId } : {}),
        message,
        ...(mode !== undefined ? { mode } : {}),
        clientRequestId: parseClientRequestId(input.clientRequestId)
      }
    }
    case 'session.wait': {
      only(input, ['op', 'sessionKey', 'machineId', 'runId', 'sinceSeq', 'timeoutMs', 'until'])
      const sessionKey = parseSessionKey(input.sessionKey)
      const machineId = input.machineId === undefined ? undefined : id(input.machineId, 'machineId')
      const runId = input.runId === undefined ? undefined : text(input.runId, 'runId', 512)
      const sinceSeq = input.sinceSeq === undefined ? undefined : int(input.sinceSeq, 'sinceSeq', 0, Number.MAX_SAFE_INTEGER)
      const until = optionalOneOf(input.until, 'until', SESSION_WAIT_UNTIL)
      return {
        op: 'session.wait',
        sessionKey,
        ...(machineId !== undefined ? { machineId } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(sinceSeq !== undefined ? { sinceSeq } : {}),
        timeoutMs:
          input.timeoutMs === undefined
            ? FLEET_SESSION_WAIT_DEFAULT_TIMEOUT_MS
            : int(input.timeoutMs, 'timeoutMs', 1, FLEET_SESSION_WAIT_MAX_TIMEOUT_MS),
        ...(until !== undefined ? { until } : {})
      }
    }
    case 'session.interrupt': {
      only(input, ['op', 'sessionKey', 'machineId', 'runId', 'reason', 'scope'])
      const sessionKey = parseSessionKey(input.sessionKey)
      const machineId = input.machineId === undefined ? undefined : id(input.machineId, 'machineId')
      const runId = input.runId === undefined ? undefined : text(input.runId, 'runId', 512)
      const reason = optionalText(input.reason, 'reason', FLEET_SESSION_MAX_INTERRUPT_REASON)
      const scope = optionalOneOf(input.scope, 'scope', SESSION_SCOPES)
      return {
        op: 'session.interrupt',
        sessionKey,
        ...(machineId !== undefined ? { machineId } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(scope !== undefined ? { scope } : {})
      }
    }
    case 'notification.list': {
      only(input, ['op', 'unreadOnly', 'since', 'before', 'cursor', 'limit'])
      const unreadOnly = optionalFlag(input.unreadOnly, 'unreadOnly')
      const since = input.since === undefined ? undefined : epoch(input.since, 'since')
      const before = input.before === undefined ? undefined : epoch(input.before, 'before')
      if (since !== undefined && before !== undefined && before < since) throw new Error('before must not be before since')
      const cursor = parseCursor(input.cursor)
      return {
        op: 'notification.list',
        ...(unreadOnly !== undefined ? { unreadOnly } : {}),
        ...(since !== undefined ? { since } : {}),
        ...(before !== undefined ? { before } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        limit: parseLimit(input.limit, 'limit', FLEET_NOTIFICATION_LIST_DEFAULT_LIMIT, FLEET_NOTIFICATION_LIST_MAX_LIMIT)
      }
    }
    case 'notification.read': {
      only(input, ['op', 'ids'])
      return { op: 'notification.read', ids: idList(input.ids, 'ids', FLEET_MAX_NOTIFICATION_IDS) }
    }
    default:
      throw new Error(`unknown fleet op: ${String(input.op)}`)
  }
}

export function parseFleetRequest(value: unknown): FleetRequest {
  const input = record(value, 'request')
  if (typeof input.op !== 'string' || input.op.length === 0) throw new Error('op must be a non-empty string')
  return parseRequestFields(input)
}
