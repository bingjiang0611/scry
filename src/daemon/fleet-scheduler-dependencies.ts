import type { Schedule, ScheduleRun, ScheduleRunStatus } from '../shared/fleet'

export interface FleetDependencyHistory {
  runsFor(scheduleId: string, status?: ScheduleRunStatus[]): ScheduleRun[]
}

export interface FleetDependencyTrigger {
  /** Latest succeeded run per dependency schedule id (deterministic occurrence seed). */
  dependencyRunIds: string[]
  /** The success that completed the set; recorded as ScheduleRun.dependencyRunId. */
  lastRunId: string
}

function finishedAt(run: ScheduleRun): number {
  return run.endedAt ?? run.createdAt
}

/**
 * A dependent schedule fires with trigger `dependency` once every `dependsOn` schedule has a
 * succeeded run since the dependent's previous dependency-triggered run (or since creation).
 * Runs from the same succeeded set are consumed by the created dependency run (baseline advances).
 */
export function resolveDependencyTrigger(
  schedule: Schedule,
  history: FleetDependencyHistory
): FleetDependencyTrigger | null {
  if (schedule.state !== 'active' || schedule.dependsOn.length === 0) return null
  const own = history.runsFor(schedule.id, ['succeeded', 'failed', 'stopped', 'skipped', 'unknown', 'running', 'starting', 'pending'])
  let baseline = schedule.createdAt
  for (const run of own) {
    if (run.trigger === 'dependency' && run.createdAt > baseline) baseline = run.createdAt
  }
  const latest: Array<{ scheduleId: string; run: ScheduleRun }> = []
  for (const dependencyId of schedule.dependsOn) {
    const succeeded = history.runsFor(dependencyId, ['succeeded']).filter(
      (run) => run.status === 'succeeded' && run.scheduleId === dependencyId && finishedAt(run) > baseline
    )
    if (succeeded.length === 0) return null
    let best = succeeded[0]
    for (const run of succeeded) {
      if (finishedAt(run) > finishedAt(best)) best = run
    }
    latest.push({ scheduleId: dependencyId, run: best })
  }
  latest.sort((a, b) => finishedAt(b.run) - finishedAt(a.run) || a.scheduleId.localeCompare(b.scheduleId))
  return {
    dependencyRunIds: latest.map((entry) => entry.run.id),
    lastRunId: latest[0].run.id
  }
}
