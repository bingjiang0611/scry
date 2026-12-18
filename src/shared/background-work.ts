export interface BackgroundTask {
  taskId: string
  attemptId?: string
  childId?: string
  parentId?: string
  originRunId?: string
  toolUseId: string
  tool: 'Bash' | 'Agent'
  description: string
  observedAt: number
  elapsed?: string
  exitCode?: number
  kind?: 'subagent' | 'command' | 'workflow' | 'step'
  state?: 'queued' | 'running' | 'paused' | 'complete' | 'failed' | 'stopped' | 'rejected' | 'unknown'
  stopState?: 'requested' | 'unconfirmed'
  status?: 'unconfirmed'
  canStop?: boolean
  canInspect?: boolean
}

export function backgroundTaskKey(task: BackgroundTask): string {
  return task.attemptId ? `${task.taskId}\u0000${task.attemptId}` : task.taskId
}

export interface BackgroundExtensionUi {
  statuses: Array<{ key: string; text: string }>
  widgets: Array<{ key: string; lines: string[]; placement: 'aboveEditor' | 'belowEditor' }>
}

export interface BackgroundWork {
  providerId: 'qoder' | 'pi'
  phase: 'working' | 'waiting' | 'inactive'
  quiet: boolean
  lastEventAt: number
  revision?: number
  tasks: BackgroundTask[]
  complete?: boolean
  coverage: 'partial'
  taskStop: 'available' | 'unavailable'
  ui?: BackgroundExtensionUi
  sessionId?: string
  agentProfileId?: string
  cwd?: string
  /** Managed conversation that owns this work; lets a conversation row follow turns beyond its latest run. */
  conversationId?: string
}

export type BackgroundTaskStopResult = {
  status: 'requested' | 'unavailable' | 'rejected' | 'unknown'
  message: string
}

export function isOlderBackgroundWork(candidate: BackgroundWork, previous: BackgroundWork): boolean {
  return candidate.revision !== undefined && previous.revision !== undefined && candidate.revision < previous.revision
}

const INACTIVE_TASK_STATES: ReadonlySet<string> = new Set(['complete', 'failed', 'stopped', 'rejected', 'unknown'])

/** A confirmed task still owing a result; terminal, unknown and unconfirmed rows are not liveness. */
export function isActiveBackgroundTask(task: BackgroundTask): boolean {
  if (task.status === 'unconfirmed') return false
  if (task.state === undefined) return true
  return !INACTIVE_TASK_STATES.has(task.state)
}

export function backgroundWorkForRun(work: BackgroundWork, runId: string): BackgroundWork {
  if (work.providerId !== 'pi') return work
  const tasks = work.tasks.filter((task) => task.originRunId === runId)
  const live = tasks.some(isActiveBackgroundTask)
  return {
    ...work,
    phase: live ? (work.phase === 'inactive' ? 'working' : work.phase) : 'inactive',
    tasks,
    taskStop: tasks.some((task) => task.canStop) ? 'available' : 'unavailable'
  }
}

/**
 * Aggregates the live projections owned by one conversation. A conversation can own work
 * under several origin runs; the latest turn alone is not enough to see the command still
 * running from an earlier turn.
 */
export function conversationBackgroundWork(
  workByRun: Readonly<Record<string, BackgroundWork>>,
  conversationId: string,
  fallbackRunId?: string
): BackgroundWork | undefined {
  let works = Object.values(workByRun).filter((work) => work.conversationId === conversationId)
  if (works.length === 0 && fallbackRunId) {
    const fallback = workByRun[fallbackRunId]
    if (fallback && (!fallback.conversationId || fallback.conversationId === conversationId)) works = [fallback]
  }
  const live = works.filter((work) => work.phase !== 'inactive' && work.tasks.some(isActiveBackgroundTask))
  if (live.length === 0) return undefined
  const tasks = new Map<string, BackgroundTask>()
  for (const work of live) {
    for (const task of work.tasks) {
      if (!isActiveBackgroundTask(task)) continue
      tasks.set(`${task.originRunId ?? ''}\u0000${backgroundTaskKey(task)}`, task)
    }
  }
  const merged = [...tasks.values()]
  return {
    ...live[0]!,
    phase: live.some((work) => work.phase === 'waiting') ? 'waiting' : 'working',
    quiet: live.every((work) => work.quiet),
    tasks: merged,
    taskStop: merged.some((task) => task.canStop) ? 'available' : 'unavailable',
    conversationId
  }
}

export function backgroundWorkByRun(work: BackgroundWork): Array<{ runId: string; work: BackgroundWork }> {
  if (work.providerId !== 'pi') return []
  const ids = [...new Set(work.tasks.map((task) => task.originRunId).filter((runId): runId is string => !!runId))]
  return ids.map((runId) => ({ runId, work: backgroundWorkForRun(work, runId) }))
}

export function latestBackgroundWork(items: readonly { backgroundWork?: BackgroundWork }[]): BackgroundWork | undefined {
  let latest: BackgroundWork | undefined
  for (const { backgroundWork } of items) {
    if (backgroundWork && (!latest || !isOlderBackgroundWork(backgroundWork, latest))) latest = backgroundWork
  }
  return latest
}

export type BackgroundTaskInspectRequest = {
  runId: string
  taskId: string
  attemptId?: string
  childId?: string
  lines?: number
}

export type BackgroundTaskInspectResult =
  | { status: 'ok'; text: string; truncated: boolean }
  | { status: 'unavailable' | 'rejected' | 'unknown'; message: string }
