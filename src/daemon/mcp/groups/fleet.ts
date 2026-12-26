import {
  parseFleetRequest,
  type FleetNotification,
  type FleetNotificationSeverity,
  type FleetPort,
  type FleetRequest,
  type FleetResult
} from '../../../shared/fleet'
import type { AgentCallerIdentity, ToolCallContext, ToolGroup, ToolResult } from '../tool-group'
import {
  FLEET_GROUP_ID,
  FLEET_GROUP_LIMITS,
  FLEET_GROUP_SCHEMA_VERSION,
  FLEET_TOOLS,
  SCHEDULE_NOTIFY_MAX_SUMMARY,
  SCHEDULE_NOTIFY_TOOL
} from './fleet-tools'
import { toolError, toolText } from './tool-result'

export * from './fleet-tools'

/**
 * The endpoint resolves every call from its credential before any handler runs. This resolver
 * turns that freshly resolved identity into the caller-scoped fleet port, or refuses with no port.
 */
export type FleetPortForCaller = (caller: AgentCallerIdentity) => FleetPort | undefined

export interface ScheduleNotifySummary {
  body: string
  title?: string
  severity?: FleetNotificationSeverity
}

/**
 * Trusted scheduled-run sink: the scheduler maps the active run id to its schedule run and owns
 * the boundaries the tool cannot check. `null` means the run is unknown, was not started by a
 * schedule, its notification policy is not `agent`, or it has no channels. Repeating the call for
 * the same run returns the one notification stored for it instead of sending another.
 */
export type ScheduleNotifyFromRun = (
  runId: string,
  summary: ScheduleNotifySummary
) => Promise<FleetNotification | null> | FleetNotification | null

export interface FleetToolGroupDeps {
  fleetPortForCaller?: FleetPortForCaller
  notifyFromRun?: ScheduleNotifyFromRun
}

type Args = Record<string, unknown>
type ToolRequest<K extends FleetRequest['op']> = Extract<FleetRequest, { op: K }>

function argsObject(value: unknown): Args {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('arguments must be an object')
  return value as Args
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length > 0 ? error.message : fallback
}

/** Port failures keep their fixed code when they have one; nothing uncertain is reported as success. */
export function fleetFailure(error: unknown, fallback: string): ToolResult {
  const record = error && typeof error === 'object' ? (error as { code?: unknown; message?: unknown }) : undefined
  const message =
    typeof record?.message === 'string' && record.message.length > 0
      ? record.message
      : errorMessage(error, fallback)
  if (typeof record?.code === 'string' && record.code.length > 0) return toolError(record.code, message)
  if (message === 'timeout' || message === 'request_timeout') {
    return toolError('timeout', 'fleet request timed out; the outcome is unknown')
  }
  return toolError('fleet_error', message)
}

export function parseFleetToolRequest<K extends FleetRequest['op']>(
  raw: Record<string, unknown>
): { ok: true; request: ToolRequest<K> } | { ok: false; result: ToolResult } {
  try {
    return { ok: true, request: parseFleetRequest(raw) as ToolRequest<K> }
  } catch (error) {
    return { ok: false, result: toolError('invalid_request', errorMessage(error, 'invalid request')) }
  }
}

function notifySummary(args: unknown): string {
  const input = argsObject(args)
  const extra = Object.keys(input).filter((key) => key !== 'summary')
  if (extra.length > 0) throw new Error(`unknown argument: ${extra.join(', ')}`)
  const summary = input.summary
  if (
    typeof summary !== 'string' ||
    summary.trim().length === 0 ||
    summary.length > SCHEDULE_NOTIFY_MAX_SUMMARY ||
    summary.includes('\0')
  ) {
    throw new Error(`summary must be a non-empty string of at most ${SCHEDULE_NOTIFY_MAX_SUMMARY} characters`)
  }
  return summary
}

async function invoke<K extends FleetRequest['op']>(
  deps: FleetToolGroupDeps,
  call: ToolCallContext,
  op: K,
  check?: (result: FleetResult<ToolRequest<K>>) => ToolResult | undefined
): Promise<ToolResult> {
  const args = argsObject(call.args)
  if ('op' in args) throw new Error('unknown argument: op')
  const parsed = parseFleetToolRequest<K>({ ...args, op })
  if (!parsed.ok) return parsed.result
  const port = deps.fleetPortForCaller?.(call.caller)
  if (!port) return toolError('fleet_unavailable', 'fleet tools are not available to this caller')
  try {
    const result = await port.request(parsed.request)
    const value: unknown = result
    if (!value || typeof value !== 'object') {
      return toolError('outcome_unknown', `fleet request ${op} returned no result`)
    }
    return check?.(result) ?? toolText(result)
  } catch (error) {
    return fleetFailure(error, `fleet request ${op} failed`)
  }
}

async function notify(deps: FleetToolGroupDeps, call: ToolCallContext): Promise<ToolResult> {
  const summary = notifySummary(call.args)
  if (!deps.notifyFromRun) return toolError('fleet_unavailable', 'scheduled notifications are not available')
  try {
    // The active run id is the endpoint's resolved identity, never an argument: the scheduler
    // looks up the schedule run itself, so a caller cannot name another run or schedule.
    const notification = await deps.notifyFromRun(call.caller.runId, { body: summary })
    if (notification === null) {
      return toolError(
        'notify_rejected',
        'scheduled notification was not accepted: this run is not a scheduled run with notification policy agent, or the schedule has no channels'
      )
    }
    const value: unknown = notification
    if (!value || typeof value !== 'object' || typeof notification.id !== 'string' || notification.id.length === 0) {
      return toolError('outcome_unknown', 'scheduled notification outcome is unknown')
    }
    return toolText({ status: 'notified', notificationId: notification.id })
  } catch (error) {
    return fleetFailure(error, 'scheduled notification failed')
  }
}

export function createFleetToolGroup(deps: FleetToolGroupDeps): ToolGroup {
  const tools = [
    ...(deps.fleetPortForCaller ? FLEET_TOOLS : []),
    ...(deps.notifyFromRun ? [SCHEDULE_NOTIFY_TOOL] : [])
  ]
  if (tools.length === 0) throw new Error('fleet tool group needs fleetPortForCaller or notifyFromRun')

  return {
    id: FLEET_GROUP_ID,
    schemaVersion: FLEET_GROUP_SCHEMA_VERSION,
    access: 'write',
    tools,
    limits: FLEET_GROUP_LIMITS,
    providers: {},
    async handle(call: ToolCallContext): Promise<ToolResult> {
      try {
        if (!tools.some((tool) => tool.name === call.tool)) {
          return toolError('invalid_request', `unknown tool: ${call.tool}`)
        }
        switch (call.tool) {
          case 'scry_schedule_create':
            return await invoke(deps, call, 'schedule.create', (result) =>
              result.schedule ? undefined : toolError('outcome_unknown', 'schedule create was not confirmed')
            )
          case 'scry_schedule_list':
            return await invoke(deps, call, 'schedule.list', (result) =>
              Array.isArray(result.schedules)
                ? undefined
                : toolError('outcome_unknown', 'schedule list returned no schedule page')
            )
          case 'scry_schedule_get':
            return await invoke(deps, call, 'schedule.get', (result) =>
              result.schedule ? undefined : toolError('outcome_unknown', 'schedule get returned no schedule')
            )
          case 'scry_schedule_update':
            return await invoke(deps, call, 'schedule.update', (result) =>
              result.schedule ? undefined : toolError('outcome_unknown', 'schedule update was not confirmed')
            )
          case 'scry_schedule_delete':
            return await invoke(deps, call, 'schedule.delete', (result) =>
              result.deleted === true
                ? undefined
                : toolError('outcome_unknown', 'schedule delete was not confirmed', { scheduleId: result.scheduleId })
            )
          case 'scry_schedule_run':
            return await invoke(deps, call, 'schedule.run', (result) => {
              if (!result.run) return toolError('outcome_unknown', 'schedule run returned no run')
              if (result.run.status === 'unknown') {
                return toolError(
                  'outcome_unknown',
                  'schedule run outcome is unknown; check scry_schedule_history before retrying',
                  { run: result.run }
                )
              }
              return undefined
            })
          case 'scry_schedule_history':
            return await invoke(deps, call, 'schedule.history', (result) =>
              Array.isArray(result.runs)
                ? undefined
                : toolError('outcome_unknown', 'schedule history returned no run page')
            )
          case 'scry_schedule_stop':
            return await invoke(deps, call, 'schedule.stop', (result) => {
              if (!result.run) return toolError('outcome_unknown', 'schedule stop returned no run')
              if (result.run.status === 'unknown') {
                return toolError(
                  'outcome_unknown',
                  'schedule stop outcome is unknown; check scry_schedule_history before retrying',
                  { run: result.run }
                )
              }
              return undefined
            })
          case 'scry_machine_list':
            return await invoke(deps, call, 'machine.list', (result) =>
              Array.isArray(result.machines)
                ? undefined
                : toolError('outcome_unknown', 'machine list returned no machine list')
            )
          case 'scry_machine_status':
            return await invoke(deps, call, 'machine.status', (result) =>
              result.status ? undefined : toolError('outcome_unknown', 'machine status returned no status')
            )
          case 'scry_machine_workspaces':
            return await invoke(deps, call, 'machine.workspaces', (result) =>
              Array.isArray(result.workspaces)
                ? undefined
                : toolError('outcome_unknown', 'machine workspaces returned no workspace list')
            )
          case 'scry_machine_providers':
            return await invoke(deps, call, 'machine.providers', (result) =>
              Array.isArray(result.providers)
                ? undefined
                : toolError('outcome_unknown', 'machine providers returned no provider list')
            )
          case 'scry_machine_select':
            return await invoke(deps, call, 'machine.select', (result) =>
              result.selection
                ? undefined
                : toolError('no_machine_available', 'no machine matched this placement', { rejected: result.rejected })
            )
          case 'scry_session_create':
            return await invoke(deps, call, 'session.create', (result) =>
              result.session ? undefined : toolError('outcome_unknown', 'session create was not confirmed')
            )
          case 'scry_schedule_notify':
            return await notify(deps, call)
          default:
            return toolError('invalid_request', `unknown tool: ${call.tool}`)
        }
      } catch (error) {
        return toolError('invalid_request', errorMessage(error, 'invalid arguments'))
      }
    }
  }
}
