import { useEffect, useId } from 'react'
import type { Schedule, ScheduleRun } from '@shared/fleet'
import type { FleetCopy } from '../constants/fleet-copy'
import type { FleetHistoryState } from '../fleet-store'
import { ensureFleetHistory, fleetBusyKeys } from '../fleet-store'
import {
  describeModelsValue,
  describePlacementValue,
  describeTrigger,
  describeWorkspaceValue,
  formatDateTime,
  triggerTimeZone
} from '../fleet-form'
import { Button } from './primitives/Button'
import { BusyLabel } from './primitives/BusyLabel'
import { EmptyState } from './primitives/EmptyState'
import { Icon } from './primitives/Icon'
import { Notice } from './primitives/Notice'
import { DelayedSkeletonRows } from './primitives/Skeleton'

function isActiveRun(run: ScheduleRun): boolean {
  return run.status === 'pending' || run.status === 'running' || run.status === 'starting'
}

export function isStopPending(run: ScheduleRun): boolean {
  return Boolean(run.stopReason) && (isActiveRun(run) || run.status === 'unknown')
}

export function FleetScheduleCard({
  schedule,
  history,
  copy,
  expanded,
  busy,
  onToggleHistory,
  onEdit,
  onDuplicate,
  onPause,
  onResume,
  onRunNow,
  onDelete,
  onStopRun,
  onOpenSession,
  onRetryHistory,
  onLoadMoreHistory
}: {
  schedule: Schedule
  history: FleetHistoryState | undefined
  copy: FleetCopy
  expanded: boolean
  busy: Readonly<Record<string, boolean>>
  onToggleHistory: () => void
  onEdit: () => void
  onDuplicate: () => void
  onPause: () => void
  onResume: () => void
  onRunNow: () => void
  onDelete: () => void
  onStopRun: (runId: string) => void
  onOpenSession: (sessionKey: string, machineId: string | null) => void
  onRetryHistory: () => void
  onLoadMoreHistory: () => void
}): JSX.Element {
  const historyId = useId()
  const running = Boolean(busy[fleetBusyKeys.run(schedule.id)])
  const updating = Boolean(busy[fleetBusyKeys.update(schedule.id)])
  const deleting = Boolean(busy[fleetBusyKeys.delete(schedule.id)])
  const tz = triggerTimeZone(schedule.trigger)
  const nextRun = schedule.nextRunAt !== null ? formatDateTime(schedule.nextRunAt, copy, tz) : copy.card.nextRunNone

  return (
    <article className="fleet-card" data-state={schedule.state} aria-label={schedule.name}>
      <header className="fleet-card-head">
        <div className="fleet-card-title">
          <h3>{schedule.name}</h3>
          <span className="fleet-state-badge" data-state={schedule.state}>{copy.states[schedule.state]}</span>
        </div>
        <span className="fleet-card-updated">{copy.card.updatedAt(formatDateTime(schedule.updatedAt, copy))}</span>
      </header>

      <p className="fleet-card-prompt" title={schedule.prompt}>
        <span className="visually-hidden">{copy.card.prompt}: </span>
        {schedule.prompt}
      </p>

      <dl className="fleet-card-facts">
        <div><dt>{copy.trigger.label}</dt><dd>{describeTrigger(schedule.trigger, copy)}</dd></div>
        <div><dt>{copy.card.nextRun}</dt><dd>{nextRun}</dd></div>
        <div><dt>{copy.workspace.label}</dt><dd>{copy.card.workspaceSummary(describeWorkspaceValue(schedule.workspace))}</dd></div>
        <div><dt>{copy.placement.label}</dt><dd>{copy.card.placementSummary(describePlacementValue(schedule.placement, copy))}</dd></div>
        <div><dt>{copy.models.label}</dt><dd>{copy.card.modelSummary(describeModelsValue(schedule.models))}</dd></div>
        <div>
          <dt>{copy.notification.label}</dt>
          <dd>{copy.notification.policies[schedule.notification.policy]} · {describeNotificationChannels(schedule, copy)}</dd>
        </div>
        <div>
          <dt>{copy.editor.sections.overlap}</dt>
          <dd>
            {copy.overlap.options[schedule.overlap]} · {schedule.strict ? copy.card.strictOn : copy.card.strictOff}
            {schedule.dependsOn.length > 0 ? ` · ${copy.card.dependenciesSummary(schedule.dependsOn.length)}` : ''}
          </dd>
        </div>
      </dl>

      <div className="fleet-card-actions" role="group" aria-label={copy.card.actionsLabel(schedule.name)}>
        <Button
          size="sm"
          variant={schedule.state === 'active' ? 'primary' : 'secondary'}
          disabled={running}
          aria-busy={running || undefined}
          onClick={onRunNow}
        >
          <BusyLabel busy={running}>{running ? copy.card.running : copy.card.runNow}</BusyLabel>
        </Button>
        {schedule.state === 'active' && (
          <Button size="sm" disabled={updating} aria-busy={updating || undefined} onClick={onPause}>
            <BusyLabel busy={updating}>{copy.card.pause}</BusyLabel>
          </Button>
        )}
        {schedule.state === 'paused' && (
          <Button size="sm" disabled={updating} aria-busy={updating || undefined} onClick={onResume}>
            <BusyLabel busy={updating}>{copy.card.resume}</BusyLabel>
          </Button>
        )}
        {schedule.state !== 'completed' && (
          <Button size="sm" onClick={onEdit}>{copy.card.edit}</Button>
        )}
        <Button size="sm" variant="quiet" disabled={Boolean(busy[fleetBusyKeys.create])} onClick={onDuplicate}>
          {copy.card.duplicate}
        </Button>
        <Button
          size="sm"
          variant="quiet"
          aria-expanded={expanded}
          aria-controls={historyId}
          onClick={onToggleHistory}
        >
          <Icon name={expanded ? 'chevronUp' : 'chevronDown'} />
          {expanded ? copy.card.hideHistory : copy.card.history}
        </Button>
        <Button
          size="sm"
          variant="quiet"
          disabled={deleting}
          aria-label={copy.card.delete}
          title={copy.card.delete}
          onClick={onDelete}
        >
          <Icon name="trash" />
        </Button>
      </div>

      {expanded && (
        <div className="fleet-history" id={historyId}>
          <FleetScheduleHistory
            schedule={schedule}
            history={history}
            copy={copy}
            busy={busy}
            onStop={onStopRun}
            onOpenSession={onOpenSession}
            onRetry={onRetryHistory}
            onLoadMore={onLoadMoreHistory}
          />
        </div>
      )}
    </article>
  )
}

function describeNotificationChannels(schedule: Schedule, copy: FleetCopy): string {
  if (schedule.notification.policy === 'never' || schedule.notification.channels.length === 0) {
    return copy.notification.policies.never
  }
  return schedule.notification.channels.map((channel) => copy.notification.channelLabels[channel]).join(' / ')
}

export function FleetScheduleHistory({
  schedule,
  history,
  copy,
  busy,
  onStop,
  onOpenSession,
  onRetry,
  onLoadMore
}: {
  schedule: Schedule
  history: FleetHistoryState | undefined
  copy: FleetCopy
  busy: Readonly<Record<string, boolean>>
  onStop: (runId: string) => void
  onOpenSession: (sessionKey: string, machineId: string | null) => void
  onRetry: () => void
  onLoadMore: () => void
}): JSX.Element {
  const state = history ?? { status: 'idle' as const, runs: [], cursor: null, total: 0, error: null, loadingMore: false }
  const errorText = state.error ? state.error : copy.errors.unknown
  const tz = triggerTimeZone(schedule.trigger)
  useEffect(() => { ensureFleetHistory(schedule.id) }, [schedule.id])
  return (
    <section className="fleet-history-section" aria-label={copy.history.title} aria-busy={state.status === 'loading' || undefined}>
      <header className="fleet-history-head">
        <h4>{copy.history.title}</h4>
        {state.status === 'ready' && <span className="fleet-hint">{copy.history.total(state.total)}</span>}
        {state.status === 'loading' && state.runs.length > 0 && <span className="fleet-hint">{copy.common.refreshing}</span>}
      </header>
      {(state.status === 'idle' || (state.status === 'loading' && state.runs.length === 0)) && (
        <DelayedSkeletonRows loading rows={2} label={copy.history.loading} />
      )}
      {state.status === 'error' && state.runs.length === 0 && (
        <EmptyState
          size="row"
          picture="alert"
          announcement="alert"
          title={copy.history.readFailed(errorText)}
          actions={[{ label: copy.history.retry, icon: 'refresh', onClick: onRetry }]}
        />
      )}
      {state.status === 'error' && state.runs.length > 0 && (
        <Notice
          tone="bad"
          size="sm"
          role="alert"
          action={<Button size="sm" onClick={onRetry}>{copy.common.retry}</Button>}
        >
          {copy.history.readFailed(errorText)}
        </Notice>
      )}
      {state.status === 'ready' && state.runs.length === 0 && (
        <p className="fleet-history-empty">{copy.history.empty}</p>
      )}
      {state.runs.length > 0 && (
        <ol className="fleet-run-list">
          {state.runs.map((run) => (
            <FleetRunRow
              key={run.id}
              run={run}
              copy={copy}
              tz={tz}
              stopping={Boolean(busy[fleetBusyKeys.stop(run.id)])}
              onStop={onStop}
              onOpenSession={onOpenSession}
            />
          ))}
        </ol>
      )}
      {state.status === 'ready' && state.error && state.runs.length > 0 && (
        <Notice
          tone="bad"
          size="sm"
          role="alert"
          action={<Button size="sm" onClick={onLoadMore}>{copy.common.retry}</Button>}
        >
          {copy.history.readFailed(state.error || copy.errors.unknown)}
        </Notice>
      )}
      {state.cursor && state.status !== 'error' && state.runs.length > 0 && (
        <div>
          <Button size="sm" disabled={state.loadingMore} aria-busy={state.loadingMore || undefined} onClick={onLoadMore}>
            <BusyLabel busy={state.loadingMore}>{state.loadingMore ? copy.history.loadingMore : copy.history.loadMore}</BusyLabel>
          </Button>
        </div>
      )}
    </section>
  )
}

function FleetRunRow({
  run,
  copy,
  tz,
  stopping,
  onStop,
  onOpenSession
}: {
  run: ScheduleRun
  copy: FleetCopy
  tz: string | undefined
  stopping: boolean
  onStop: (runId: string) => void
  onOpenSession: (sessionKey: string, machineId: string | null) => void
}): JSX.Element {
  const active = isActiveRun(run)
  const modelText = run.model
    ? `${run.model.provider}/${run.model.model}${run.model.effort ? ` (${run.model.effort})` : ''}`
    : null
  return (
    <li className="fleet-run" data-status={run.status}>
      <div className="fleet-run-head">
        <span className="fleet-run-status" data-status={run.status}>{copy.history.statuses[run.status]}</span>
        <span className="fleet-run-trigger">{copy.history.triggeredBy(copy.history.triggers[run.trigger])}</span>
        <span className="fleet-run-time">{copy.history.scheduledFor(formatDateTime(run.scheduledFor, copy, tz))}</span>
        <span className="fleet-run-actions">
          {run.sessionKey && (
            <Button size="sm" variant="quiet" onClick={() => onOpenSession(run.sessionKey!, run.machineId)}>
              <Icon name="message" /> {copy.history.openSession}
            </Button>
          )}
          {active && (
            <Button size="sm" variant="secondary" disabled={stopping} aria-busy={stopping || undefined} onClick={() => onStop(run.id)}>
              <BusyLabel busy={stopping}>{stopping ? copy.history.stopping : copy.history.stop}</BusyLabel>
            </Button>
          )}
        </span>
      </div>
      <div className="fleet-run-facts">
        <span>
          {run.machineId
            ? copy.history.machine(
                `${run.machineId}${run.machineReason ? ` · ${copy.history.machineReasons[run.machineReason]}` : ''}`
              )
            : copy.history.machineUnknown}
        </span>
        {run.startedAt !== null && <span>{copy.history.startedAt(formatDateTime(run.startedAt, copy))}</span>}
        {!active && run.status !== 'unknown' && run.endedAt !== null && <span>{copy.history.endedAt(formatDateTime(run.endedAt, copy))}</span>}
        {modelText && <span>{copy.history.model(modelText)}</span>}
        {run.stopReason && run.status === 'stopped' && <span>{copy.history.stopReasonText(copy.history.stopReasons[run.stopReason])}</span>}
        {isStopPending(run) && <span>{copy.history.stopRequested}</span>}
        {run.queuedFromRunId && <span>{copy.history.queuedFrom(run.queuedFromRunId)}</span>}
        {run.dependencyRunId && <span>{copy.history.dependencyRun(run.dependencyRunId)}</span>}
      </div>
      {run.error && <p className="fleet-run-error" role="alert">{copy.history.error(run.error)}</p>}
    </li>
  )
}
