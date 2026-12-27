import {
  FLEET_MAX_DEPENDENCIES,
  FLEET_MAX_MACHINE_IDS,
  FLEET_MAX_MODEL_FALLBACKS,
  FLEET_MAX_PATH_MAPPINGS,
  FLEET_MAX_PROMPT_BYTES,
  FLEET_MIN_INTERVAL_MS,
  FLEET_PROVIDER_IDS
} from '@shared/fleet'
import type {
  FleetModelChoice,
  FleetModelPlan,
  FleetNotificationChannel,
  FleetNotificationPolicy,
  Schedule,
  ScheduleDraft,
  ScheduleNotification,
  ScheduleOverlapPolicy,
  SchedulePatch,
  SchedulePlacement,
  ScheduleTrigger,
  ScheduleWorkspace
} from '@shared/fleet'
import { validateTrigger } from '@shared/fleet-clock'
import type { ProviderId } from '@shared/provider'
import { fleetLocales, type FleetCopy, type FleetIntervalUnit, type FleetLocale } from './constants/fleet-copy'

export type FleetTriggerKind = 'once' | 'interval' | 'daily' | 'weekly' | 'monthly' | 'cron'
export type FleetWorkspaceKind = ScheduleWorkspace['kind']
export type FleetPlacementMode = SchedulePlacement['mode']
export type FleetModelField = 'provider' | 'model' | 'effort'

export interface FleetTriggerForm {
  kind: FleetTriggerKind
  onceAt: string
  onceAtOriginalAt?: number
  intervalValue: string
  intervalUnit: FleetIntervalUnit
  intervalOriginal?: { value: string; unit: FleetIntervalUnit; everyMs: number }
  intervalAnchor: string
  intervalAnchorOriginalAt?: number
  time: string
  weekday: string
  monthDay: string
  expression: string
  timezone: string
}

export interface FleetPathRowForm {
  machineId: string
  path: string
}

export interface FleetModelChoiceForm {
  provider: ProviderId
  model: string
  effort: string
}

export interface FleetForm {
  name: string
  prompt: string
  trigger: FleetTriggerForm
  workspaceKind: FleetWorkspaceKind
  repository: string
  branch: string
  paths: FleetPathRowForm[]
  placementMode: FleetPlacementMode
  machineIds: string[]
  machineDraft: string
  strict: boolean
  preferred: FleetModelChoiceForm
  fallbacks: FleetModelChoiceForm[]
  dependsOn: string[]
  overlap: ScheduleOverlapPolicy
  notificationPolicy: FleetNotificationPolicy
  notificationChannels: FleetNotificationChannel[]
}

export type FleetFormErrors = Record<string, string>

export interface TriggerValidation {
  trigger: ScheduleTrigger | null
  errors: FleetFormErrors
}

export interface FormValidation {
  draft: ScheduleDraft | null
  errors: FleetFormErrors
}

export const FLEET_NAME_MAX = 200
export const FLEET_REPOSITORY_MAX = 1024
export const FLEET_BRANCH_MAX = 240
export const FLEET_PATH_MAX = 1024
export const FLEET_CRON_MAX = 128
export const FLEET_TIMEZONE_MAX = 64
export const FLEET_MACHINE_ID_MAX = 128
export const FLEET_MODEL_MAX = 200
export const FLEET_EFFORT_MAX = 64

export const FLEET_INTERVAL_UNIT_MS: Record<FleetIntervalUnit, number> = {
  minutes: 60_000,
  hours: 3_600_000,
  days: 86_400_000,
  weeks: 604_800_000
}

const DEFAULT_TIMEZONE = 'UTC'
const TIMEZONE = /^[A-Za-z0-9_+\-/]+$/
const LOCAL_DATETIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/
const HHMM = /^(\d{2}):(\d{2})$/

export function pathMachineKey(index: number): string {
  return `pathMachine:${index}`
}

export function pathPathKey(index: number): string {
  return `pathPath:${index}`
}

export function preferredModelKey(field: FleetModelField): string {
  return `preferred.${field}`
}

export function fallbackModelKey(index: number, field: FleetModelField): string {
  return `fallback.${index}.${field}`
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

export function localDateTimeValue(ms: number): string {
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

export function parseLocalDateTime(value: string): number | null {
  const match = LOCAL_DATETIME.exec(value.trim())
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = match[6] === undefined ? 0 : Number(match[6])
  if (hour > 23 || minute > 59 || second > 59) return null
  const ms = new Date(year, month - 1, day, hour, minute, second).getTime()
  if (!Number.isFinite(ms) || ms < 0) return null
  const check = new Date(ms)
  if (
    check.getFullYear() !== year ||
    check.getMonth() !== month - 1 ||
    check.getDate() !== day ||
    check.getHours() !== hour ||
    check.getMinutes() !== minute
  ) {
    return null
  }
  return ms
}

export function defaultTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || DEFAULT_TIMEZONE
  } catch {
    return DEFAULT_TIMEZONE
  }
}

export function browserTimeZones(): string[] {
  const intl = Intl as typeof Intl & { supportedValuesOf?: (key: 'timeZone') => string[] }
  try {
    return typeof intl.supportedValuesOf === 'function' ? intl.supportedValuesOf('timeZone') : []
  } catch {
    return []
  }
}

export function isValidTimeZone(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > FLEET_TIMEZONE_MAX || !TIMEZONE.test(trimmed)) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed })
    return true
  } catch {
    return false
  }
}

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length
}

export function defaultFleetForm(now: number, timeZone: string): FleetForm {
  const provider = FLEET_PROVIDER_IDS[0]
  return {
    name: '',
    prompt: '',
    trigger: {
      kind: 'daily',
      onceAt: localDateTimeValue(now + 3_600_000),
      intervalValue: '1',
      intervalUnit: 'hours',
      intervalAnchor: localDateTimeValue(now),
      time: '09:00',
      weekday: '1',
      monthDay: '1',
      expression: '0 9 * * *',
      timezone: timeZone || DEFAULT_TIMEZONE
    },
    workspaceKind: 'git_repo',
    repository: '',
    branch: '',
    paths: [],
    placementMode: 'auto',
    machineIds: [],
    machineDraft: '',
    strict: false,
    preferred: { provider, model: '', effort: '' },
    fallbacks: [],
    dependsOn: [],
    overlap: 'skip',
    notificationPolicy: 'failure',
    notificationChannels: ['center']
  }
}

function parseCronTime(expression: string): { minute: number; hour: number; fields: string[] } | null {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) return null
  if (!/^\d{1,2}$/.test(fields[0]) || !/^\d{1,2}$/.test(fields[1])) return null
  const minute = Number(fields[0])
  const hour = Number(fields[1])
  if (minute > 59 || hour > 23) return null
  return { minute, hour, fields }
}

function triggerFormFromSchedule(trigger: ScheduleTrigger, fallbackTimeZone: string): FleetTriggerForm {
  const base = defaultFleetForm(0, fallbackTimeZone).trigger
  if (trigger.kind === 'once') {
    return {
      ...base,
      kind: 'once',
      onceAt: localDateTimeValue(trigger.at),
      onceAtOriginalAt: trigger.at,
      timezone: fallbackTimeZone
    }
  }
  if (trigger.kind === 'interval') {
    const order: FleetIntervalUnit[] = ['weeks', 'days', 'hours', 'minutes']
    const unit = order.find((candidate) => trigger.everyMs % FLEET_INTERVAL_UNIT_MS[candidate] === 0) ?? 'minutes'
    const value = trigger.everyMs / FLEET_INTERVAL_UNIT_MS[unit]
    const intervalValue = String(Number(value.toFixed(6)))
    return {
      ...base,
      kind: 'interval',
      intervalValue,
      intervalUnit: unit,
      intervalOriginal: { value: intervalValue, unit, everyMs: trigger.everyMs },
      intervalAnchor: localDateTimeValue(trigger.anchorAt),
      intervalAnchorOriginalAt: trigger.anchorAt,
      timezone: fallbackTimeZone
    }
  }
  const parsed = parseCronTime(trigger.expression)
  const next: FleetTriggerForm = {
    ...base,
    expression: trigger.expression,
    timezone: trigger.timezone
  }
  if (!parsed) return { ...next, kind: 'cron' }
  const time = `${pad2(parsed.hour)}:${pad2(parsed.minute)}`
  const [, , dayOfMonth, month, dayOfWeek] = parsed.fields
  if (dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
    return { ...next, kind: 'daily', time, expression: `${parsed.minute} ${parsed.hour} * * *` }
  }
  if (dayOfMonth === '*' && month === '*' && /^[0-6]$/.test(dayOfWeek)) {
    return {
      ...next,
      kind: 'weekly',
      time,
      weekday: dayOfWeek,
      expression: `${parsed.minute} ${parsed.hour} * * ${dayOfWeek}`
    }
  }
  if (/^\d{1,2}$/.test(dayOfMonth) && Number(dayOfMonth) >= 1 && Number(dayOfMonth) <= 31 && month === '*' && dayOfWeek === '*') {
    return {
      ...next,
      kind: 'monthly',
      time,
      monthDay: String(Number(dayOfMonth)),
      expression: `${parsed.minute} ${parsed.hour} ${Number(dayOfMonth)} * *`
    }
  }
  return { ...next, kind: 'cron' }
}

function modelFormFromChoice(choice: FleetModelChoice): FleetModelChoiceForm {
  return { provider: choice.provider, model: choice.model, effort: choice.effort ?? '' }
}

export function fleetFormFromSchedule(schedule: ScheduleDraft, fallbackTimeZone = defaultTimeZone()): FleetForm {
  const workspace = schedule.workspace
  const paths = Object.entries(workspace.paths ?? {}).map(([machineId, path]) => ({ machineId, path }))
  const placement = schedule.placement
  const trigger = triggerFormFromSchedule(schedule.trigger, fallbackTimeZone)
  // Only an existing schedule can retain its original time on unrelated edits.
  if (!('id' in schedule)) delete trigger.onceAtOriginalAt
  return {
    name: schedule.name,
    prompt: schedule.prompt,
    trigger,
    workspaceKind: workspace.kind,
    repository: workspace.kind === 'git_repo' ? workspace.repository : '',
    branch: workspace.branch ?? '',
    paths: workspace.kind === 'machine_paths' && paths.length === 0 ? [{ machineId: '', path: '' }] : paths,
    placementMode: placement.mode,
    machineIds: placement.mode === 'auto' ? [] : [...placement.machineIds],
    machineDraft: '',
    strict: schedule.strict ?? false,
    preferred: modelFormFromChoice(schedule.models.preferred),
    fallbacks: schedule.models.fallbacks.map(modelFormFromChoice),
    dependsOn: [...schedule.dependsOn],
    overlap: schedule.overlap,
    notificationPolicy: schedule.notification.policy,
    notificationChannels: [...schedule.notification.channels]
  }
}

function parseHHMM(value: string): { hour: number; minute: number } | null {
  const match = HHMM.exec(value.trim())
  if (!match) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour > 23 || minute > 59) return null
  return { hour, minute }
}

function validateTimezone(value: string, copy: FleetCopy, errors: FleetFormErrors): void {
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    errors.timezone = copy.validation.required(copy.trigger.timezone)
    return
  }
  if (trimmed.length > FLEET_TIMEZONE_MAX) {
    errors.timezone = copy.validation.tooLong(copy.trigger.timezone, FLEET_TIMEZONE_MAX)
    return
  }
  if (!TIMEZONE.test(trimmed) || !isValidTimeZone(trimmed)) {
    errors.timezone = copy.validation.unknownTimezone(trimmed)
  }
}

export function validateTriggerForm(form: FleetTriggerForm, copy: FleetCopy): TriggerValidation {
  const errors: FleetFormErrors = {}
  const kind = form.kind

  if (kind === 'once') {
    if (form.onceAt.trim().length === 0) {
      errors.onceAt = copy.validation.required(copy.trigger.onceAt)
      return { trigger: null, errors }
    }
    const parsed = parseLocalDateTime(form.onceAt)
    if (parsed === null) {
      errors.onceAt = copy.validation.invalid(copy.trigger.onceAt)
      return { trigger: null, errors }
    }
    const original = form.onceAtOriginalAt
    const at =
      original !== undefined &&
      Number.isSafeInteger(original) &&
      original >= 0 &&
      form.onceAt === localDateTimeValue(original)
        ? original
        : parsed
    return { trigger: { kind: 'once', at }, errors }
  }

  if (kind === 'interval') {
    const raw = form.intervalValue.trim()
    let everyMs: number | null = null
    if (raw.length === 0) {
      errors.intervalValue = copy.validation.required(copy.trigger.intervalEvery)
    } else {
      const value = Number(raw)
      if (!Number.isFinite(value)) {
        errors.intervalValue = copy.validation.invalidNumber(copy.trigger.intervalEvery)
      } else {
        let candidate = Math.round(value * FLEET_INTERVAL_UNIT_MS[form.intervalUnit])
        const original = form.intervalOriginal
        if (
          original !== undefined &&
          original.value === raw &&
          original.unit === form.intervalUnit &&
          Number.isSafeInteger(original.everyMs) &&
          original.everyMs >= FLEET_MIN_INTERVAL_MS
        ) {
          candidate = original.everyMs
        }
        if (!Number.isSafeInteger(candidate) || candidate < FLEET_MIN_INTERVAL_MS) {
          errors.intervalValue = copy.validation.minInterval(FLEET_MIN_INTERVAL_MS / 1000)
        } else {
          everyMs = candidate
        }
      }
    }
    let anchorAt: number | null = null
    if (form.intervalAnchor.trim().length === 0) {
      errors.intervalAnchor = copy.validation.required(copy.trigger.intervalAnchor)
    } else {
      const parsed = parseLocalDateTime(form.intervalAnchor)
      if (parsed === null) {
        errors.intervalAnchor = copy.validation.invalid(copy.trigger.intervalAnchor)
      } else {
        const original = form.intervalAnchorOriginalAt
        anchorAt =
          original !== undefined &&
          Number.isSafeInteger(original) &&
          original >= 0 &&
          form.intervalAnchor === localDateTimeValue(original)
            ? original
            : parsed
      }
    }
    if (everyMs === null || anchorAt === null) return { trigger: null, errors }
    return { trigger: { kind: 'interval', everyMs, anchorAt }, errors }
  }

  let expression = ''
  if (kind === 'cron') {
    expression = form.expression.trim()
    if (expression.length === 0) {
      errors.expression = copy.validation.required(copy.trigger.cronExpression)
    } else if (expression.length > FLEET_CRON_MAX) {
      errors.expression = copy.validation.tooLong(copy.trigger.cronExpression, FLEET_CRON_MAX)
    } else if (expression.split(/\s+/).length !== 5) {
      errors.expression = copy.validation.cronFields
    } else {
      try {
        validateTrigger({ kind: 'cron', expression, timezone: 'UTC' })
      } catch {
        errors.expression = copy.validation.cronChars
      }
    }
  } else {
    const time = parseHHMM(form.time)
    if (form.time.trim().length === 0) {
      errors.time = copy.validation.required(copy.trigger.dailyTime)
    } else if (time === null) {
      errors.time = copy.validation.invalid(copy.trigger.dailyTime)
    }
    if (kind === 'weekly') {
      if (!/^[0-6]$/.test(form.weekday)) {
        errors.weekday = copy.validation.invalid(copy.trigger.weeklyDay)
      }
    }
    if (kind === 'monthly') {
      const day = Number(form.monthDay)
      if (form.monthDay.trim().length === 0) {
        errors.monthDay = copy.validation.required(copy.trigger.monthlyDay)
      } else if (!Number.isInteger(day) || day < 1 || day > 31) {
        errors.monthDay = copy.validation.outOfRange(copy.trigger.monthlyDay, 1, 31)
      }
    }
    if (time !== null) {
      const base = `${time.minute} ${time.hour}`
      if (kind === 'daily') expression = `${base} * * *`
      else if (kind === 'weekly') expression = `${base} * * ${form.weekday}`
      else expression = `${base} ${Number(form.monthDay)} * *`
    }
  }

  validateTimezone(form.timezone, copy, errors)

  if (Object.keys(errors).length > 0 || expression.length === 0) return { trigger: null, errors }
  return { trigger: { kind: 'cron', expression, timezone: form.timezone.trim() }, errors }
}

function normalizeMachineIds(form: Pick<FleetForm, 'machineIds' | 'machineDraft'>): string[] {
  const raw = [...form.machineIds, form.machineDraft].map((value) => value.trim()).filter((value) => value.length > 0)
  const result: string[] = []
  for (const id of raw) {
    if (!result.includes(id)) result.push(id)
  }
  return result
}

export function pendingMachineIds(form: Pick<FleetForm, 'machineIds' | 'machineDraft'>): string[] {
  return normalizeMachineIds(form)
}

function validateModelChoice(
  choice: FleetModelChoiceForm,
  key: (field: FleetModelField) => string,
  copy: FleetCopy,
  errors: FleetFormErrors,
  label: string
): FleetModelChoice | null {
  const provider = choice.provider
  let valid = true
  if (!FLEET_PROVIDER_IDS.includes(provider)) {
    errors[key('provider')] = copy.validation.providerMissing
    valid = false
  }
  const model = choice.model.trim()
  if (model.length === 0) {
    errors[key('model')] = copy.validation.required(`${label} ${copy.models.model}`)
    valid = false
  } else if (model.length > FLEET_MODEL_MAX) {
    errors[key('model')] = copy.validation.tooLong(`${label} ${copy.models.model}`, FLEET_MODEL_MAX)
    valid = false
  }
  const effort = choice.effort.trim()
  if (effort.length > FLEET_EFFORT_MAX) {
    errors[key('effort')] = copy.validation.tooLong(`${label} ${copy.models.effort}`, FLEET_EFFORT_MAX)
    valid = false
  }
  if (!valid) return null
  return effort.length > 0 ? { provider, model, effort } : { provider, model }
}

export function toggleFleetDependency(form: FleetForm, id: string, checked: boolean): FleetForm {
  const dependsOn = form.dependsOn.filter(item => item !== id)
  if (checked) dependsOn.push(id)
  return { ...form, dependsOn }
}

export function draftFromFleetForm(form: FleetForm, copy: FleetCopy, now = Date.now()): FormValidation {
  const errors: FleetFormErrors = {}

  const name = form.name.trim()
  if (name.length === 0) errors.name = copy.validation.required(copy.editor.name)
  else if (name.length > FLEET_NAME_MAX) errors.name = copy.validation.tooLong(copy.editor.name, FLEET_NAME_MAX)

  if (form.prompt.trim().length === 0) {
    errors.prompt = copy.validation.required(copy.editor.prompt)
  } else if (utf8ByteLength(form.prompt) > FLEET_MAX_PROMPT_BYTES) {
    errors.prompt = copy.validation.bytesExceeded(FLEET_MAX_PROMPT_BYTES)
  }

  const triggerValidation = validateTriggerForm(form.trigger, copy)
  Object.assign(errors, triggerValidation.errors)
  const trigger = triggerValidation.trigger
  if (trigger?.kind === 'once' && trigger.at <= now && trigger.at !== form.trigger.onceAtOriginalAt) {
    errors.onceAt = copy.validation.onceFuture
  }

  const branch = form.branch.trim()
  if (branch.length > FLEET_BRANCH_MAX) errors.branch = copy.validation.tooLong(copy.workspace.branch, FLEET_BRANCH_MAX)

  let workspace: ScheduleWorkspace | null = null
  if (form.workspaceKind === 'git_repo') {
    const repository = form.repository.trim()
    if (repository.length === 0) errors.repository = copy.validation.required(copy.workspace.repository)
    else if (repository.length > FLEET_REPOSITORY_MAX) {
      errors.repository = copy.validation.tooLong(copy.workspace.repository, FLEET_REPOSITORY_MAX)
    }
    const pathRows = form.paths
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => row.machineId.trim().length > 0 || row.path.trim().length > 0)
    const paths = collectPathMappings(pathRows, copy, errors)
    if (errors.repository === undefined && paths !== null) {
      const result: Extract<ScheduleWorkspace, { kind: 'git_repo' }> = { kind: 'git_repo', repository }
      if (branch.length > 0) result.branch = branch
      if (paths !== undefined) result.paths = paths
      workspace = result
    }
  } else {
    const pathRows = form.paths
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => row.machineId.trim().length > 0 || row.path.trim().length > 0)
    if (pathRows.length === 0) {
      errors.paths = copy.validation.pathMappingsRequired
    }
    const paths = collectPathMappings(pathRows, copy, errors)
    if (paths !== null && paths !== undefined) {
      const result: Extract<ScheduleWorkspace, { kind: 'machine_paths' }> = { kind: 'machine_paths', paths }
      if (branch.length > 0) result.branch = branch
      workspace = result
    }
  }

  let placement: SchedulePlacement | null = null
  if (form.placementMode === 'auto') {
    placement = { mode: 'auto' }
  } else {
    const ids = normalizeMachineIds(form)
    let valid = true
    if (ids.length === 0) {
      errors.placement = copy.validation.machineMissing
      valid = false
    } else if (ids.length > FLEET_MAX_MACHINE_IDS) {
      errors.placement = copy.validation.tooMany(copy.placement.machines, FLEET_MAX_MACHINE_IDS)
      valid = false
    } else if (ids.some((id) => id.length > FLEET_MACHINE_ID_MAX || id.includes('\0'))) {
      errors.placement = copy.validation.tooLong(copy.placement.machineId, FLEET_MACHINE_ID_MAX)
      valid = false
    }
    if (valid) placement = { mode: form.placementMode, machineIds: ids }
  }

  const preferred: FleetModelChoice | null = validateModelChoice(
    form.preferred,
    preferredModelKey,
    copy,
    errors,
    copy.models.preferred
  )
  if (form.fallbacks.length > FLEET_MAX_MODEL_FALLBACKS) {
    errors.fallbacks = copy.validation.tooMany(copy.models.fallbacks, FLEET_MAX_MODEL_FALLBACKS)
  }
  const fallbacks: FleetModelChoice[] = []
  let fallbacksValid = true
  form.fallbacks.forEach((choice, index) => {
    const label = copy.models.fallback(index)
    const parsed = validateModelChoice(choice, (field) => fallbackModelKey(index, field), copy, errors, label)
    if (parsed) fallbacks.push(parsed)
    else fallbacksValid = false
  })
  const models: FleetModelPlan | null =
    preferred !== null && fallbacksValid && form.fallbacks.length <= FLEET_MAX_MODEL_FALLBACKS
      ? { preferred, fallbacks }
      : null

  const dependsOn: string[] = []
  let dependsValid = true
  for (const id of form.dependsOn) {
    if (!dependsOn.includes(id)) dependsOn.push(id)
  }
  if (dependsOn.length > FLEET_MAX_DEPENDENCIES) {
    errors.dependsOn = copy.validation.tooMany(copy.dependencies.label, FLEET_MAX_DEPENDENCIES)
    dependsValid = false
  }

  const channels: FleetNotificationChannel[] = []
  for (const channel of form.notificationChannels) {
    if (!channels.includes(channel)) channels.push(channel)
  }
  let notification: ScheduleNotification | null = null
  if (form.notificationPolicy === 'never') {
    if (channels.length > 0) errors.notification = copy.validation.notificationChannelsForbidden
    else notification = { policy: 'never', channels: [] }
  } else if (channels.length === 0) {
    errors.notification = copy.validation.notificationChannels
  } else {
    notification = { policy: form.notificationPolicy, channels }
  }

  const ok =
    Object.keys(errors).length === 0 &&
    triggerValidation.trigger !== null &&
    workspace !== null &&
    placement !== null &&
    models !== null &&
    notification !== null &&
    dependsValid

  if (!ok) return { draft: null, errors }

  return {
    draft: {
      name,
      prompt: form.prompt,
      trigger: triggerValidation.trigger as ScheduleTrigger,
      workspace: workspace as ScheduleWorkspace,
      placement: placement as SchedulePlacement,
      strict: form.strict,
      models: models as FleetModelPlan,
      notification: notification as ScheduleNotification,
      overlap: form.overlap,
      dependsOn
    },
    errors
  }
}

function collectPathMappings(
  rows: Array<{ row: FleetPathRowForm; index: number }>,
  copy: FleetCopy,
  errors: FleetFormErrors
): Record<string, string> | undefined | null {
  if (rows.length === 0) return undefined
  if (rows.length > FLEET_MAX_PATH_MAPPINGS) {
    errors.paths = copy.validation.tooMany(copy.workspace.paths, FLEET_MAX_PATH_MAPPINGS)
    return null
  }
  const result: Record<string, string> = {}
  let valid = true
  for (const { row, index } of rows) {
    const machineId = row.machineId.trim()
    const path = row.path.trim()
    if (machineId.length === 0) {
      errors[pathMachineKey(index)] = copy.validation.required(copy.workspace.machine)
      valid = false
    } else if (machineId.length > FLEET_MACHINE_ID_MAX) {
      errors[pathMachineKey(index)] = copy.validation.tooLong(copy.workspace.machine, FLEET_MACHINE_ID_MAX)
      valid = false
    }
    if (path.length === 0) {
      errors[pathPathKey(index)] = copy.validation.required(copy.workspace.path)
      valid = false
    } else if (path.length > FLEET_PATH_MAX) {
      errors[pathPathKey(index)] = copy.validation.tooLong(copy.workspace.path, FLEET_PATH_MAX)
      valid = false
    }
    if (machineId.length > 0 && path.length > 0) {
      if (Object.prototype.hasOwnProperty.call(result, machineId)) {
        errors.paths = copy.validation.duplicates(copy.workspace.machine)
        valid = false
      } else {
        result[machineId] = path
      }
    }
  }
  if (!valid) return null
  return result
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export function changedSchedulePatch(schedule: Schedule, draft: ScheduleDraft): SchedulePatch | null {
  const patch: SchedulePatch = {}
  const keys: Array<keyof ScheduleDraft> = [
    'name',
    'prompt',
    'trigger',
    'workspace',
    'placement',
    'strict',
    'models',
    'notification',
    'overlap',
    'dependsOn'
  ]
  for (const key of keys) {
    if (canonical(schedule[key]) !== canonical(draft[key])) {
      ;(patch as Record<string, unknown>)[key] = draft[key]
    }
  }
  return Object.keys(patch).length > 0 ? patch : null
}

export function draftFromSchedule(schedule: Schedule): ScheduleDraft {
  return {
    name: schedule.name,
    prompt: schedule.prompt,
    trigger: schedule.trigger,
    workspace: schedule.workspace,
    placement: schedule.placement,
    strict: schedule.strict,
    models: schedule.models,
    notification: schedule.notification,
    overlap: schedule.overlap,
    dependsOn: [...schedule.dependsOn]
  }
}

export function duplicateScheduleDraft(schedule: Schedule, copy: FleetCopy): ScheduleDraft {
  const suffix = copy.localeTag.startsWith('zh')
    ? ` ${copy.editorDefaults.copySuffix}`
    : ` (${copy.editorDefaults.copySuffix})`
  const base = schedule.name.slice(0, Math.max(0, FLEET_NAME_MAX - suffix.length))
  const draft = draftFromSchedule(schedule)
  draft.name = `${base}${suffix}`
  return draft
}

function formatIntl(ms: number, copy: FleetCopy, options: Intl.DateTimeFormatOptions, timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat(copy.localeTag, { ...options, timeZone }).format(ms)
  } catch {
    return new Intl.DateTimeFormat(copy.localeTag, options).format(ms)
  }
}

export function formatDateTime(ms: number, copy: FleetCopy, timeZone?: string): string {
  return formatIntl(
    ms,
    copy,
    { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' },
    timeZone
  )
}

export function formatTime(ms: number, copy: FleetCopy, timeZone?: string): string {
  return formatIntl(ms, copy, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }, timeZone)
}

export function triggerTimeZone(trigger: ScheduleTrigger): string | undefined {
  return trigger.kind === 'cron' ? trigger.timezone : undefined
}

export function formatTriggerMoment(ms: number, trigger: ScheduleTrigger, copy: FleetCopy): string {
  return formatDateTime(ms, copy, triggerTimeZone(trigger))
}

function durationText(everyMs: number, copy: FleetCopy): string {
  const units: Array<{ unit: 'week' | 'day' | 'hour' | 'minute' | 'second'; ms: number }> = [
    { unit: 'week', ms: 604_800_000 },
    { unit: 'day', ms: 86_400_000 },
    { unit: 'hour', ms: 3_600_000 },
    { unit: 'minute', ms: 60_000 },
    { unit: 'second', ms: 1000 }
  ]
  for (const { unit, ms } of units) {
    if (everyMs % ms === 0) return copy.trigger.duration(everyMs / ms, unit)
  }
  return copy.trigger.duration(Number((everyMs / 1000).toFixed(2)), 'second')
}

export function describeTrigger(trigger: ScheduleTrigger, copy: FleetCopy): string {
  if (trigger.kind === 'once') {
    return copy.trigger.describe.once(formatDateTime(trigger.at, copy))
  }
  if (trigger.kind === 'interval') {
    return copy.trigger.describe.interval(durationText(trigger.everyMs, copy), formatDateTime(trigger.anchorAt, copy))
  }
  const parsed = parseCronTime(trigger.expression)
  if (parsed) {
    const time = `${pad2(parsed.hour)}:${pad2(parsed.minute)}`
    const [, , dayOfMonth, month, dayOfWeek] = parsed.fields
    if (dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
      return copy.trigger.describe.daily(time, trigger.timezone)
    }
    if (dayOfMonth === '*' && month === '*' && /^[0-6]$/.test(dayOfWeek)) {
      return copy.trigger.describe.weekly(copy.trigger.weekdays[Number(dayOfWeek)] ?? dayOfWeek, time, trigger.timezone)
    }
    if (/^\d{1,2}$/.test(dayOfMonth) && month === '*' && dayOfWeek === '*') {
      return copy.trigger.describe.monthly(Number(dayOfMonth), time, trigger.timezone)
    }
  }
  return copy.trigger.describe.cron(trigger.expression, trigger.timezone)
}

export function describeWorkspaceValue(workspace: ScheduleWorkspace): string {
  const branch = workspace.branch ? ` @ ${workspace.branch}` : ''
  if (workspace.kind === 'git_repo') return `${workspace.repository}${branch}`
  const paths = Object.values(workspace.paths ?? {})
  return `${paths.join(', ')}${branch}`
}

export function describePlacementValue(placement: SchedulePlacement, copy: FleetCopy): string {
  if (placement.mode === 'auto') return copy.placement.modes.auto
  return `${copy.placement.modes[placement.mode]} · ${placement.machineIds.join(', ')}`
}

export function describeModelsValue(models: FleetModelPlan): string {
  const base = `${models.preferred.provider}/${models.preferred.model}`
  return models.fallbacks.length > 0 ? `${base} +${models.fallbacks.length}` : base
}

export function describeNotificationValue(notification: ScheduleNotification, copy: FleetCopy): string {
  if (notification.policy === 'never') return copy.notification.policies.never
  const channels = notification.channels.map((channel) => copy.notification.channelLabels[channel]).join(' / ')
  return `${copy.notification.policies[notification.policy]} · ${channels}`
}

export function localeFromUnknown(value: string | null | undefined): FleetLocale | null {
  return fleetLocales().includes(value as FleetLocale) ? (value as FleetLocale) : null
}
