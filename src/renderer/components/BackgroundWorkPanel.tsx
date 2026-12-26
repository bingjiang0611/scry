import { useEffect, useRef, useState } from 'react'
import type { BackgroundTask, BackgroundTaskInspectResult, BackgroundTaskModelAttempt, BackgroundTaskStopResult, BackgroundWork } from '@shared/background-work'
import { backgroundTaskKey, isActiveBackgroundTask } from '@shared/background-work'
import { BACKGROUND_WORK_COPY as copy } from '../constants/copy'
import { useFlipList } from '../hooks/useFlipList'
import { useBrowserLayoutEffect } from '../hooks/usePresence'
import { MOTION } from '../motion'
import { animateFromOrigin, takeOrigin } from '../shared-element'
import { Icon } from './primitives/Icon'
import { EmptyState } from './primitives/EmptyState'
import './background-work.css'
import { Button } from './primitives/Button'
import { visibleTaskTitle } from '../task-title'
import { usesPiRpcTransport } from '../rotom-provider'
import { fmtTok } from '../format'
import { formatCost } from './analytics-format'

const TERMINAL_TASK_STATES = new Set(['complete', 'failed', 'stopped', 'rejected'])

function taskState(task: BackgroundTask): string | undefined {
  const state = (task as BackgroundTask & { state?: unknown }).state
  return typeof state === 'string' ? state : undefined
}

function taskStateLabel(state: string): string {
  const labels = copy.state as Readonly<Record<string, string>>
  return Object.prototype.hasOwnProperty.call(labels, state) ? labels[state]! : copy.unknown
}

function isTerminalTask(task: BackgroundTask): boolean {
  const state = taskState(task)
  return state !== undefined && TERMINAL_TASK_STATES.has(state)
}

export function backgroundTaskAge(observedAt: number, now: number): string | undefined {
  if (!Number.isFinite(observedAt) || observedAt > now) return undefined
  const seconds = Math.floor((now - observedAt) / 1000)
  if (seconds < 60) return '<1m'
  const minutes = Math.floor(seconds / 60)
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

function usageCoverageText(value: unknown): string | undefined {
  return value === 'complete' || value === 'partial' || value === 'unavailable'
    ? copy.usageCoverage[value]
    : undefined
}

function observedCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

// Show each confirmed attempt's own numbers only. Retries and cumulative provider counters
// must not be added into a made-up task total, and unavailable usage stays missing.
function attemptUsageParts(attempt: BackgroundTaskModelAttempt): string[] {
  if (!attempt || attempt.usageCoverage === 'unavailable') return []
  const usage = attempt.usage
  if (!usage || typeof usage !== 'object') return []
  const parts: string[] = []
  if (observedCount(usage.input)) parts.push(copy.attemptUsage.input(fmtTok(usage.input)))
  if (observedCount(usage.output)) parts.push(copy.attemptUsage.output(fmtTok(usage.output)))
  if (observedCount(usage.cacheRead)) parts.push(copy.attemptUsage.cacheRead(fmtTok(usage.cacheRead)))
  if (observedCount(usage.cacheWrite)) parts.push(copy.attemptUsage.cacheWrite(fmtTok(usage.cacheWrite)))
  if (observedCount(usage.cost)) parts.push(copy.attemptUsage.cost(formatCost(usage.cost)))
  if (observedCount(usage.turns)) parts.push(copy.attemptUsage.turns(usage.turns))
  return parts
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
  const piRpcProvider = usesPiRpcTransport(work.providerId)
  const liveCommand = !work.quiet && piRpcProvider && work.tasks.some(task =>
    task.kind === 'command' && taskState(task) === 'running' && !task.status)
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
  const activeCount = work.tasks.filter(isActiveBackgroundTask).length
  return <section ref={taskListRef} className="background-work-panel" aria-label={copy.regionLabel} data-quiet={work.quiet || undefined}>
    {activeCount > 1 && <p className="background-work-count" role="status">{copy.concurrent(activeCount)}</p>}
    {work.tasks.map((task) => {
      const key = backgroundTaskKey(task)
      const result = results[key]
      const inspection = inspections[key]
      const command = piRpcProvider && task.kind === 'command'
      const rawName = visibleTaskTitle(task.description, task.kind, task.taskId)
      const name = command ? copy.commandTitle(rawName) : rawName
      const age = command && observedNow >= task.observedAt && observedNow - task.observedAt < 60_000
        ? `${Math.floor((observedNow - task.observedAt) / 1000)}s`
        : backgroundTaskAge(task.observedAt, observedNow)
      const stopping = result?.status === 'sending'
      const requested = Boolean(task.stopState || stopping || result?.status === 'requested' || result?.status === 'unknown')
      const state = taskState(task)
      const attempts = (Array.isArray(task.modelAttempts) ? task.modelAttempts : [])
        .filter((attempt): attempt is BackgroundTaskModelAttempt => Boolean(attempt) && typeof attempt === 'object')
      const terminal = state !== 'lost' && isTerminalTask(task)
      const unknown = work.quiet || task.status === 'unconfirmed' || state === 'unknown'
      const taskStatus = () => {
        if (command && state === 'unknown') return copy.commandExitUnknown
        if (command && state === 'failed' && task.exitCode !== undefined) return copy.commandFailure(task.exitCode)
        if (terminal && state) return taskStateLabel(state)
        // A lost row is unconfirmed evidence, not an unknown state; keep its loss wording.
        if (state === 'lost') return taskStateLabel('lost')
        if (unknown) return copy.unknown
        if (command && state === 'running') return copy.runningCommand
        return state ? taskStateLabel(state) : copy.waiting
      }
      const status = task.stopState === 'unconfirmed' || result?.status === 'unknown' ? copy.stopUnconfirmed
        : stopping ? copy.stopping : requested ? copy.stopRequested
          : result?.status === 'rejected' ? copy.stopRejected
            : result?.status === 'unavailable' ? copy.stopUnavailable
              : taskStatus()
      const canStop = !terminal && state !== 'lost' && state !== 'unknown' && work.taskStop === 'available' && task.canStop !== false && !requested
      const uncertain = !terminal && (state === 'lost' || unknown || task.stopState === 'unconfirmed' || result?.status === 'unknown' || result?.status === 'rejected')
      return <article className="background-work-task" data-motion-key={key} data-status={state === 'lost' ? 'lost' : command && terminal ? state : terminal ? 'complete' : uncertain ? 'unknown' : 'waiting'} data-task-id={task.taskId} key={key}>
        <header className="background-work-head">
          <Icon name={command ? 'terminal' : 'agents'} />
          <span className="background-work-identity">
            <strong className="background-work-name" title={name}>{name}</strong>
            <span className="background-work-provider">{copy.provider[work.providerId as keyof typeof copy.provider] ?? String(work.providerId)}</span>
          </span>
          <span className="background-work-state" role="status"><i aria-hidden="true" />{status}</span>
          {command && (terminal || unknown)
            ? task.elapsed && <span className="background-work-age">{copy.commandDuration(task.elapsed)}</span>
            : age && <span className="background-work-age" title={copy.ageTitle}>{copy.age(age)}</span>}
        </header>
        <div className="background-work-actions">
          <details className="background-work-details">
            <summary aria-label={copy.detailsLabel(rawName)}>
              <span>{copy.details}</span><Icon name="chevronRight" />
            </summary>
            <dl className="background-work-evidence">
              {task.kind && <div><dt>{copy.kindLabel}</dt><dd>{copy.kind[task.kind]}</dd></div>}
              <div><dt>{copy.taskId}</dt><dd><code>{task.taskId}</code></dd></div>
              <div><dt>{copy.receipt}</dt><dd><time>{new Date(task.observedAt).toLocaleTimeString()}</time></dd></div>
              {usageCoverageText(task.usageCoverage) && <div><dt>{copy.usageCoverageLabel}</dt><dd>{usageCoverageText(task.usageCoverage)}</dd></div>}
            </dl>
            {attempts.length > 0 && <div className="background-work-attempts">
              <p className="background-work-attempts-title">{copy.modelAttempts}</p>
              <ol className="background-work-attempt-list">
                {attempts.map((attempt, index) => {
                  const coverage = usageCoverageText(attempt.usageCoverage)
                  const usageParts = attemptUsageParts(attempt)
                  const rawModel = typeof attempt.model === 'string' ? attempt.model.trim() : ''
                  const model = rawModel && rawModel.toLowerCase() !== 'default' ? rawModel : copy.modelUnspecified
                  const result = attempt.success === true ? copy.attemptSucceeded : attempt.success === false ? copy.attemptFailed : undefined
                  const exitCode = observedCount(attempt.exitCode) ? attempt.exitCode : undefined
                  return <li className="background-work-attempt" data-attempt-index={index} data-attempt-success={attempt.success === true ? 'true' : attempt.success === false ? 'false' : undefined} key={index}>
                    <span className="background-work-attempt-name">{copy.modelAttempt(index + 1)}</span>
                    <span className="background-work-attempt-model">{model}</span>
                    {result && <span className="background-work-attempt-result">{result}</span>}
                    {exitCode !== undefined && <span className="background-work-attempt-exit">{copy.attemptExitCode(exitCode)}</span>}
                    {coverage && <span className="background-work-attempt-coverage">{copy.attemptCoverage(coverage)}</span>}
                    {usageParts.length > 0 && <span className="background-work-attempt-usage">{usageParts.join(' · ')}</span>}
                  </li>
                })}
              </ol>
            </div>}
            {task.canInspect === true && <div className="background-work-inspect">
              {!inspection && <Button size="sm" className="background-work-inspect-open"
                aria-label={copy.inspectLabel(rawName)} onClick={() => { void inspect(task) }}>
                {copy.inspect}
              </Button>}
              {inspection?.status === 'loading' && <p className="background-work-inspect-status" role="status">{copy.inspectLoading}</p>}
              {inspection?.status === 'ok' && <>
                <pre className="background-work-inspect-text" aria-label={copy.inspectLabel(rawName)}>{inspection.text}</pre>
                {inspection.truncated && <p className="background-work-inspect-status" role="status">{copy.inspectTruncated}</p>}
              </>}
              {inspection && inspection.status !== 'ok' && inspection.status !== 'loading' &&
                <p className="background-work-inspect-status" role="status">{inspection.message || copy.inspectUnavailable}</p>}
            </div>}
          </details>
          {work.taskStop === 'available' && task.canStop !== false && !terminal && state !== 'lost' && state !== 'unknown' && <Button size="sm" className="background-work-stop" disabled={!canStop}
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
