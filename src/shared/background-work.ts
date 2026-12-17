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
}

export type BackgroundTaskStopResult = {
  status: 'requested' | 'unavailable' | 'rejected' | 'unknown'
  message: string
}

export function isOlderBackgroundWork(candidate: BackgroundWork, previous: BackgroundWork): boolean {
  return candidate.revision !== undefined && previous.revision !== undefined && candidate.revision < previous.revision
}

export function backgroundWorkForRun(work: BackgroundWork, runId: string): BackgroundWork {
  if (work.providerId !== 'pi') return work
  const tasks = work.tasks.filter((task) => task.originRunId === runId)
  return { ...work, tasks, taskStop: tasks.some((task) => task.canStop) ? 'available' : 'unavailable' }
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
