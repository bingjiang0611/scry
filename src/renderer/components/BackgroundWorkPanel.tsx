import { useEffect, useRef, useState } from 'react'
import type { BackgroundTask, BackgroundTaskInspectResult, BackgroundTaskStopResult, BackgroundWork } from '@shared/background-work'
import { backgroundTaskKey } from '@shared/background-work'
import { BACKGROUND_WORK_COPY as copy } from '../constants/copy'
import { useFlipList } from '../hooks/useFlipList'
import { useBrowserLayoutEffect } from '../hooks/usePresence'
import { MOTION } from '../motion'
import { animateFromOrigin, takeOrigin } from '../shared-element'
import { Icon } from './primitives/Icon'
import { EmptyState } from './primitives/EmptyState'
import './background-work.css'
import { Button } from './primitives/Button'

const TERMINAL_TASK_STATES = new Set(['complete', 'failed', 'stopped', 'rejected'])

function isTerminalTask(task: BackgroundTask): boolean {
  return task.state !== undefined && TERMINAL_TASK_STATES.has(task.state)
}

export function backgroundTaskAge(observedAt: number, now: number): string | undefined {
  if (!Number.isFinite(observedAt) || observedAt > now) return undefined
  const seconds = Math.floor((now - observedAt) / 1000)
  if (seconds < 60) return '<1m'
  const minutes = Math.floor(seconds / 60)
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

export function BackgroundWorkPanel({ runId, work,
  stopTask = (task) => window.scry.stopBackgroundTask({
    runId, taskId: task.taskId, ...(task.attemptId ? { attemptId: task.attemptId } : {}),
    ...(work.sessionId && work.cwd ? {
      providerId: work.providerId,
      sessionId: work.sessionId,
      cwd: work.cwd,
      ...(work.agentProfileId ? { agentProfileId: work.agentProfileId } : {})
    } : {})
  }),
  inspectTask = (task) => window.scry.inspectBackgroundTask({
    runId, taskId: task.taskId, ...(task.attemptId ? { attemptId: task.attemptId } : {}),
    ...(task.childId ? { childId: task.childId } : {}),
    ...(work.sessionId && work.cwd ? {
      providerId: work.providerId,
      sessionId: work.sessionId,
      cwd: work.cwd,
      ...(work.agentProfileId ? { agentProfileId: work.agentProfileId } : {})
    } : {})
  }) }: {
  runId: string
  work: BackgroundWork
  stopTask?: (task: BackgroundTask) => Promise<BackgroundTaskStopResult>
  inspectTask?: (task: BackgroundTask) => Promise<BackgroundTaskInspectResult>
}) {
  const [now, setNow] = useState(Date.now)
  const [results, setResults] = useState<Record<string, BackgroundTaskStopResult | { status: 'sending'; message: string }>>({})
  const [inspections, setInspections] = useState<Record<string, { status: 'loading' } | BackgroundTaskInspectResult>>({})
  const taskListRef = useRef<HTMLElement>(null)
  useFlipList(taskListRef, work.tasks)
  // Opened from a notice: the panel grows out of that notice's box, so the click and the
  // surface are one move. A panel opened any other way keeps its ordinary entrance.
  useBrowserLayoutEffect(() => {
    animateFromOrigin(taskListRef.current, takeOrigin('background-panel'), { duration: MOTION.durationMd })
  }, [])
  const liveCommand = !work.quiet && work.providerId === 'pi' && work.tasks.some(task =>
    task.kind === 'command' && task.state === 'running' && !task.status)
  const tickMs = work.phase === 'inactive' || work.tasks.every(isTerminalTask) ? 0 : liveCommand ? 1_000 : 10_000
  useEffect(() => {
    if (!tickMs) return
    const timer = window.setInterval(() => setNow(Date.now()), tickMs)
    return () => window.clearInterval(timer)
  }, [tickMs])
  const stop = async (task: BackgroundTask): Promise<void> => {
    const key = backgroundTaskKey(task)
    setResults((previous) => ({ ...previous, [key]: { status: 'sending', message: copy.stopping } }))
    let result: BackgroundTaskStopResult
    try { result = await stopTask(task) } catch { result = { status: 'unknown', message: copy.stopUnknownMessage } }
    setResults((previous) => ({ ...previous, [key]: result }))
  }
  const inspect = async (task: BackgroundTask): Promise<void> => {
    const key = backgroundTaskKey(task)
    setInspections((previous) => ({ ...previous, [key]: { status: 'loading' } }))
    let result: BackgroundTaskInspectResult
    try { result = await inspectTask(task) } catch { result = { status: 'unknown', message: copy.inspectFailed } }
    setInspections((previous) => ({ ...previous, [key]: result }))
  }
  if (work.phase === 'inactive' && work.tasks.length === 0) return null
  const observedNow = Math.max(now, Date.now())
  const activeCount = work.tasks.filter((task) => !isTerminalTask(task)).length
  return <section ref={taskListRef} className="background-work-panel" aria-label={copy.regionLabel} data-quiet={work.quiet || undefined}>
    {activeCount > 1 && <p className="background-work-count" role="status">{copy.concurrent(activeCount)}</p>}
    {work.tasks.map((task) => {
      const key = backgroundTaskKey(task)
      const result = results[key]
      const inspection = inspections[key]
      const command = work.providerId === 'pi' && task.kind === 'command'
      const name = command ? copy.commandTitle(task.description) : task.description
      const age = command && observedNow >= task.observedAt && observedNow - task.observedAt < 60_000
        ? `${Math.floor((observedNow - task.observedAt) / 1000)}s`
        : backgroundTaskAge(task.observedAt, observedNow)
      const stopping = result?.status === 'sending'
      const requested = Boolean(task.stopState || stopping || result?.status === 'requested' || result?.status === 'unknown')
      const terminal = isTerminalTask(task)
      const unknown = work.quiet || task.status === 'unconfirmed' || task.state === 'unknown'
      const taskStatus = () => {
        if (command && task.state === 'failed' && task.exitCode !== undefined) return copy.commandFailure(task.exitCode)
        if (terminal && task.state) return copy.state[task.state]
        if (unknown) return copy.unknown
        if (command && task.state === 'running') return copy.runningCommand
        return task.state && task.state !== 'running' ? copy.state[task.state] : copy.waiting
      }
      const status = task.stopState === 'unconfirmed' || result?.status === 'unknown' ? copy.stopUnconfirmed
        : stopping ? copy.stopping : requested ? copy.stopRequested
          : result?.status === 'rejected' ? copy.stopRejected
            : result?.status === 'unavailable' ? copy.stopUnavailable
              : taskStatus()
      const canStop = !terminal && work.taskStop === 'available' && task.canStop !== false && !requested
      const uncertain = !terminal && (unknown || task.stopState === 'unconfirmed' || result?.status === 'unknown' || result?.status === 'rejected')
      return <article className="background-work-task" data-motion-key={key} data-status={command && terminal ? task.state : terminal ? 'complete' : uncertain ? 'unknown' : 'waiting'} key={key}>
        <header className="background-work-head">
          <Icon name={command ? 'terminal' : 'agents'} />
          <span className="background-work-identity">
            <strong className="background-work-name" title={name}>{name}</strong>
            <span className="background-work-provider">{copy.provider[work.providerId]}</span>
          </span>
          <span className="background-work-state" role="status"><i aria-hidden="true" />{status}</span>
          {command && (terminal || unknown)
            ? task.elapsed && <span className="background-work-age">{copy.commandDuration(task.elapsed)}</span>
            : age && <span className="background-work-age" title={copy.ageTitle}>{copy.age(age)}</span>}
        </header>
        <div className="background-work-actions">
          <details className="background-work-details">
            <summary aria-label={copy.detailsLabel(task.description)}>
              <span>{copy.details}</span><Icon name="chevronRight" />
            </summary>
            <dl className="background-work-evidence">
              {task.kind && <div><dt>{copy.kindLabel}</dt><dd>{copy.kind[task.kind]}</dd></div>}
              <div><dt>{copy.taskId}</dt><dd><code>{task.taskId}</code></dd></div>
              <div><dt>{copy.receipt}</dt><dd><time>{new Date(task.observedAt).toLocaleTimeString()}</time></dd></div>
            </dl>
            {task.canInspect === true && <div className="background-work-inspect">
              {!inspection && <Button size="sm" className="background-work-inspect-open"
                aria-label={copy.inspectLabel(task.description)} onClick={() => { void inspect(task) }}>
                {copy.inspect}
              </Button>}
              {inspection?.status === 'loading' && <p className="background-work-inspect-status" role="status">{copy.inspectLoading}</p>}
              {inspection?.status === 'ok' && <>
                <pre className="background-work-inspect-text" aria-label={copy.inspectLabel(task.description)}>{inspection.text}</pre>
                {inspection.truncated && <p className="background-work-inspect-status" role="status">{copy.inspectTruncated}</p>}
              </>}
              {inspection && inspection.status !== 'ok' && inspection.status !== 'loading' &&
                <p className="background-work-inspect-status" role="status">{inspection.message || copy.inspectUnavailable}</p>}
            </div>}
          </details>
          {work.taskStop === 'available' && task.canStop !== false && !terminal && <Button size="sm" className="background-work-stop" disabled={!canStop}
            aria-label={copy.stopLabel(task.taskId)} onClick={() => { void stop(task) }}>
            <Icon name="square" />{stopping ? copy.stopping : copy.stop}
          </Button>}
        </div>
        {result?.message && <p className="background-work-result" role="status">{result.message}</p>}
      </article>
    })}
    {work.tasks.length === 0 && <EmptyState size="row" className="background-work-empty" title={copy.empty} />}
    {work.quiet && <p className="background-work-warning" role="status">{copy.quiet}</p>}
  </section>
}
