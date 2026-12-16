export interface BackgroundTask {
  taskId: string
  toolUseId: string
  tool: 'Bash' | 'Agent'
  description: string
  observedAt: number
  /** Public task shape for the detail view; never a path, prompt or result body. */
  kind?: 'subagent' | 'command' | 'workflow' | 'step'
  stopState?: 'requested' | 'unconfirmed'
  status?: 'unconfirmed'
  /** Per-task capability; a session-wide switch must not imply this task can stop. */
  canStop?: boolean
  /** Per-task capability for an on-demand, bounded detail read. */
  canInspect?: boolean
}

export interface BackgroundWork {
  providerId: 'qoder' | 'pi'
  phase: 'working' | 'waiting' | 'inactive'
  quiet: boolean
  lastEventAt: number
  revision?: number
  tasks: BackgroundTask[]
  coverage: 'partial'
  taskStop: 'available' | 'unavailable'
}

export type BackgroundTaskStopResult = {
  status: 'requested' | 'unavailable' | 'rejected' | 'unknown'
  message: string
}

export function isOlderBackgroundWork(candidate: BackgroundWork, previous: BackgroundWork): boolean {
  return candidate.revision !== undefined && previous.revision !== undefined && candidate.revision < previous.revision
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
  lines?: number
}

/** Detail is returned only to the caller's renderer; it is never broadcast or written to trace. */
export type BackgroundTaskInspectResult =
  | { status: 'ok'; text: string; truncated: boolean }
  | { status: 'unavailable' | 'rejected' | 'unknown'; message: string }
