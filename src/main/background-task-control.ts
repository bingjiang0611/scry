import { latestBackgroundWork, type BackgroundTaskInspectResult, type BackgroundTaskStopResult } from '../shared/background-work'
import type { TraceEvent } from '../shared/trace'

interface ActiveTaskRun {
  state: { done: boolean; providerId?: string; items: TraceEvent[] }
  control: {
    stopBackgroundTask?: (taskId: string) => Promise<BackgroundTaskStopResult>
    inspectBackgroundTask?: (taskId: string, options?: { lines?: number }) => Promise<BackgroundTaskInspectResult>
  }
}

/** Resolves a stop request against tasks observed in an active run; forwards only the task ID. */
export async function stopObservedBackgroundTask(payload: unknown, lookup: (runId: string) => ActiveTaskRun | undefined): Promise<BackgroundTaskStopResult> {
  const denied: BackgroundTaskStopResult = { status: 'rejected', message: '不是当前活动轮次中可停止的后台任务。' }
  if (!payload || typeof payload !== 'object') return denied
  const { runId, taskId } = payload as Record<string, unknown>
  if (typeof runId !== 'string' || !runId || runId.length > 256 || typeof taskId !== 'string' || !taskId || taskId.length > 256) return denied
  const run = lookup(runId)
  if (!run) return denied
  // A finished run has no live control handle; that is a missing capability, not an invalid target.
  if (run.state.done) return { status: 'unavailable', message: '本轮已结束，不能停止该后台任务。' }
  if (run.state.providerId !== 'qoder' && run.state.providerId !== 'pi') return denied
  const work = latestBackgroundWork(run.state.items)
  const task = work?.tasks.find((candidate) => candidate.taskId === taskId)
  if (!work || work.phase === 'inactive' || !task || task.stopState) return denied
  if (task.canStop === false) return { status: 'unavailable', message: '该任务没有提供停止能力。' }
  if (work.taskStop !== 'available' || !run.control.stopBackgroundTask) return { status: 'unavailable', message: '当前 Provider 不支持单任务停止。' }
  return run.control.stopBackgroundTask(taskId)
}

/** Read-only detail for one observed task. It is never broadcast, cached or written to trace. */
export async function inspectObservedBackgroundTask(payload: unknown, lookup: (runId: string) => ActiveTaskRun | undefined): Promise<BackgroundTaskInspectResult> {
  const denied: BackgroundTaskInspectResult = { status: 'rejected', message: '不是当前轮次中可读取的后台任务。' }
  if (!payload || typeof payload !== 'object') return denied
  const { runId, taskId, lines } = payload as Record<string, unknown>
  if (typeof runId !== 'string' || !runId || runId.length > 256 || typeof taskId !== 'string' || !taskId || taskId.length > 256) return denied
  const run = lookup(runId)
  if (!run) return denied
  if (run.state.providerId !== 'qoder' && run.state.providerId !== 'pi') return denied
  const work = latestBackgroundWork(run.state.items)
  const task = work?.tasks.find((candidate) => candidate.taskId === taskId)
  if (!work || !task) return denied
  if (task.canInspect === false) return { status: 'unavailable', message: '该任务没有提供详情能力。' }
  if (!run.control.inspectBackgroundTask) return { status: 'unavailable', message: '当前 Provider 不支持任务详情。' }
  const limit = typeof lines === 'number' && Number.isFinite(lines)
    ? Math.min(200, Math.max(1, Math.trunc(lines))) : 200
  return run.control.inspectBackgroundTask(taskId, { lines: limit })
}
