import { createHash } from 'node:crypto'
import type {
  FleetModelChoice,
  FleetNotificationPolicy,
  FleetNotificationSeverity,
  FleetSessionWorkspace,
  Schedule,
  ScheduleRun,
  ScheduleRunStatus,
  ScheduleWorkspace
} from '../shared/fleet'

export const ACTIVE_RUN_STATUSES: readonly ScheduleRunStatus[] = ['pending', 'starting', 'running']
export const TERMINAL_RUN_STATUSES: readonly ScheduleRunStatus[] = ['succeeded', 'failed', 'stopped', 'skipped']

export function isTerminalStatus(status: ScheduleRunStatus): boolean {
  return TERMINAL_RUN_STATUSES.includes(status)
}

export function isActiveStatus(status: ScheduleRunStatus): boolean {
  return ACTIVE_RUN_STATUSES.includes(status)
}

function digest(seed: string): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, 32)
}

/** Deterministic run/occurrence id for a dependency-triggered occurrence. */
export function dependencyOccurrenceId(scheduleId: string, dependencyRunIds: string[]): string {
  const sorted = [...dependencyRunIds].sort()
  return `occ_dep_${digest(`${scheduleId}\u0000${sorted.join('\u0000')}`)}`
}

/** One stable notification id per (run, kind); store insert is idempotent by id. */
export function notificationIdFor(runId: string, kind: 'schedule_run' | 'agent'): string {
  return `ntf_${digest(`${kind}\u0000${runId}`)}`
}

export function shouldAutoNotify(policy: FleetNotificationPolicy, status: ScheduleRunStatus): boolean {
  if (policy === 'always') return status !== 'skipped' && status !== 'pending'
  if (policy === 'failure') return status === 'failed' || status === 'unknown'
  return false
}

export function agentNotifyAllowed(policy: FleetNotificationPolicy, status: ScheduleRunStatus): boolean {
  if (policy === 'never') return false
  if (policy === 'failure') return status === 'failed' || status === 'unknown'
  return true
}

export function notificationSeverity(status: ScheduleRunStatus): FleetNotificationSeverity {
  if (status === 'succeeded') return 'success'
  if (status === 'failed' || status === 'unknown') return 'failure'
  if (status === 'stopped') return 'warning'
  return 'info'
}

export function autoNotificationTitle(schedule: Pick<Schedule, 'name'>, status: ScheduleRunStatus): string {
  return `Schedule "${schedule.name}" ${status}`
}

export function autoNotificationBody(run: ScheduleRun, schedule: Pick<Schedule, 'name' | 'id'>, status: ScheduleRunStatus): string {
  const parts = [
    `Schedule "${schedule.name}" (${schedule.id}) run ${run.id}`,
    `trigger=${run.trigger}`,
    `status=${status}`,
    `scheduledFor=${run.scheduledFor}`,
    run.machineId ? `machine=${run.machineId}` : null,
    run.model ? `model=${run.model.provider}/${run.model.model}` : null,
    run.stopReason ? `stopReason=${run.stopReason}` : null,
    run.error ? `error=${run.error}` : null
  ].filter((part): part is string => part !== null)
  return parts.join('; ')
}

/**
 * Workspace passed to launch for one machine attempt. `path` comes from the machine's own
 * observation; `git_repo` remains a repository reference only when no local path was resolved.
 */
export function sessionWorkspaceForAttempt(
  workspace: ScheduleWorkspace,
  path: string | null
): FleetSessionWorkspace | null {
  if (path !== null) {
    return workspace.branch === undefined
      ? { kind: 'path', path }
      : { kind: 'path', path, branch: workspace.branch }
  }
  if (workspace.kind === 'git_repo') {
    return workspace.branch === undefined
      ? { kind: 'git_repo', repository: workspace.repository }
      : { kind: 'git_repo', repository: workspace.repository, branch: workspace.branch }
  }
  return null
}

export interface FleetModelAttempt {
  machineId: string
  model: FleetModelChoice | null
  path: string | null
  reason: ScheduleRun['machineReason']
}
