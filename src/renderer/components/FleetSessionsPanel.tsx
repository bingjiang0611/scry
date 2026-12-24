import { useEffect } from 'react'
import type { FleetSessionItem, FleetSessionListRow } from '@shared/fleet'
import type { FleetCopy } from '../constants/fleet-copy'
import { useFleet } from '../hooks/useFleet'
import {
  closeFleetSession,
  ensureFleetSessions,
  loadMoreFleetSessions,
  loadOlderFleetSession,
  openFleetSession,
  refreshFleetSessions,
  type FleetSessionDetailState
} from '../fleet-store'
import { Button } from './primitives/Button'
import { BusyLabel } from './primitives/BusyLabel'
import { EmptyState } from './primitives/EmptyState'
import { Icon } from './primitives/Icon'
import { Notice } from './primitives/Notice'
import { DelayedSkeletonRows } from './primitives/Skeleton'

function errorDetail(reason: string | null, copy: FleetCopy): string {
  return (reason ?? '').length > 0 ? reason! : copy.errors.unknown
}

export function FleetSessionsPanel({ copy }: { copy: FleetCopy }): JSX.Element {
  const state = useFleet()
  useEffect(() => { ensureFleetSessions() }, [])
  const detail = state.sessionDetail
  return (
    <section className="fleet-panel" aria-label={copy.sessions.title}>
      {detail ? (
        <FleetSessionDetail
          detail={detail}
          copy={copy}
          onBack={() => closeFleetSession()}
          onRetry={() => { void openFleetSession(detail.sessionKey, detail.machineId) }}
          onLoadOlder={() => { void loadOlderFleetSession() }}
        />
      ) : (
        <>
          <header className="fleet-panel-head">
            <div>
              <h2>{copy.sessions.title}</h2>
              <p className="fleet-hint">{copy.sessions.hint}</p>
            </div>
            <Button
              size="sm"
              disabled={state.sessions.status === 'loading'}
              aria-busy={state.sessions.status === 'loading' || undefined}
              onClick={() => { void refreshFleetSessions() }}
            >
              <Icon name="refresh" /> {state.sessions.status === 'loading' ? copy.common.refreshing : copy.common.refresh}
            </Button>
          </header>

          {state.sessions.status === 'error' && state.sessions.items.length === 0 && (
            <EmptyState
              size="page"
              picture="alert"
              announcement="alert"
              title={copy.sessions.readFailedTitle}
              description={copy.sessions.readFailedDetail(errorDetail(state.sessions.error, copy))}
              actions={[{ label: copy.common.retry, icon: 'refresh', onClick: () => { void refreshFleetSessions() } }]}
            />
          )}
          {state.sessions.status === 'error' && state.sessions.items.length > 0 && (
            <Notice
              tone="bad"
              role="alert"
              action={<Button size="sm" onClick={() => { void refreshFleetSessions() }}>{copy.common.retry}</Button>}
            >
              {copy.sessions.readFailedDetail(errorDetail(state.sessions.error, copy))}
            </Notice>
          )}
          {state.sessions.status === 'ready' && state.sessions.error && state.sessions.items.length > 0 && (
            <Notice
              tone="bad"
              role="alert"
              action={<Button size="sm" onClick={() => { void loadMoreFleetSessions() }}>{copy.common.retry}</Button>}
            >
              {copy.sessions.readFailedDetail(errorDetail(state.sessions.error, copy))}
            </Notice>
          )}
          {state.sessions.status === 'loading' && state.sessions.items.length === 0 && (
            <DelayedSkeletonRows loading rows={4} label={copy.sessions.loading} />
          )}
          {state.sessions.status === 'ready' && state.sessions.items.length === 0 && (
            <EmptyState size="row" picture="clock" title={copy.sessions.empty} />
          )}

          {state.sessions.items.length > 0 && (
            <>
              <p className="fleet-list-count">{copy.sessions.count(state.sessions.total, state.sessions.items.length)}</p>
              <ul className="fleet-session-list">
                {state.sessions.items.map((row) => (
                  <FleetSessionRow key={row.sessionKey} row={row} copy={copy} />
                ))}
              </ul>
            </>
          )}

          {state.sessions.cursor && state.sessions.items.length > 0 && (
            <div className="fleet-panel-more">
              <Button
                size="sm"
                disabled={state.sessions.loadingMore}
                aria-busy={state.sessions.loadingMore || undefined}
                onClick={() => { void loadMoreFleetSessions() }}
              >
                <BusyLabel busy={state.sessions.loadingMore}>
                  {state.sessions.loadingMore ? copy.sessions.loadingMore : copy.sessions.loadMore}
                </BusyLabel>
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  )
}

function FleetSessionRow({ row, copy }: { row: FleetSessionListRow; copy: FleetCopy }): JSX.Element {
  return (
    <li className="fleet-session-row">
      <div className="fleet-session-main">
        <h3>{row.title && row.title.trim().length > 0 ? row.title : copy.sessions.untitled}</h3>
        <div className="fleet-session-meta">
          {row.machineId && <span>{copy.sessions.machine(row.machineId)}</span>}
          {row.provider && <span>{copy.sessions.provider(row.provider)}</span>}
          {row.cwd && <span className="fleet-mono">{copy.sessions.cwd(row.cwd)}</span>}
          {row.activeRunId && <span>{copy.sessions.activeRun(row.activeRunId)}</span>}
          {row.pendingQuestions > 0 && <span>{copy.sessions.pendingQuestions(row.pendingQuestions)}</span>}
          {row.lastRunOutcome && <span>{copy.sessions.outcome(row.lastRunOutcome)}</span>}
        </div>
      </div>
      <Button size="sm" onClick={() => { void openFleetSession(row.sessionKey, row.machineId) }}>
        <Icon name="message" /> {copy.sessions.open}
      </Button>
    </li>
  )
}

function FleetSessionDetail({
  detail,
  copy,
  onBack,
  onRetry,
  onLoadOlder
}: {
  detail: FleetSessionDetailState
  copy: FleetCopy
  onBack: () => void
  onRetry: () => void
  onLoadOlder: () => void
}): JSX.Element {
  const page = detail.page
  const summary = page?.session ?? null
  const title = summary?.title && summary.title.trim().length > 0 ? summary.title : copy.sessions.untitled
  return (
    <section className="fleet-session-detail" aria-label={copy.sessions.detail.title}>
      <div className="fleet-session-detail-head">
        <Button size="sm" variant="quiet" onClick={onBack}>
          <Icon name="arrowLeft" /> {copy.sessions.detail.back}
        </Button>
      </div>
      {detail.status === 'loading' && <DelayedSkeletonRows loading rows={3} label={copy.sessions.detail.loading} />}
      {detail.status === 'error' && (
        <>
          <EmptyState
            size="row"
            picture="alert"
            announcement="alert"
            title={copy.sessions.readFailedTitle}
            actions={[{ label: copy.common.retry, icon: 'refresh', onClick: onRetry }]}
          />
          <p className="fleet-hint">{copy.sessions.detail.readFailed(errorDetail(detail.error, copy))}</p>
        </>
      )}
      {detail.status === 'ready' && page && (
        <>
          <header className="fleet-session-detail-summary">
            <h2>{title}</h2>
            <div className="fleet-session-meta">
              <span className="fleet-status-chip">{copy.sessions.detail.status(summary?.status ?? '')}</span>
              {summary?.machineId && <span>{copy.sessions.machine(summary.machineId)}</span>}
              {summary?.provider && <span>{copy.sessions.provider(summary.provider)}</span>}
              {summary?.cwd && <span className="fleet-mono">{copy.sessions.cwd(summary.cwd)}</span>}
              {summary?.activeRunId && <span>{copy.sessions.activeRun(summary.activeRunId)}</span>}
            </div>
          </header>

          {page.hasMore && page.items.length > 0 && (
            <div className="fleet-session-older">
              <Button
                size="sm"
                disabled={detail.loadingOlder}
                aria-busy={detail.loadingOlder || undefined}
                onClick={onLoadOlder}
              >
                <BusyLabel busy={detail.loadingOlder}>
                  {detail.loadingOlder ? copy.sessions.detail.loadingOlder : copy.sessions.detail.loadOlder}
                </BusyLabel>
              </Button>
            </div>
          )}
          {detail.olderError && (
            <Notice
              tone="bad"
              size="sm"
              role="alert"
              action={
                <Button size="sm" disabled={detail.loadingOlder} onClick={onLoadOlder}>
                  {copy.sessions.detail.loadOlder}
                </Button>
              }
            >
              {copy.sessions.detail.readFailed(errorDetail(detail.olderError, copy))}
            </Notice>
          )}

          {page.items.length === 0 ? (
            <EmptyState size="row" picture="message" title={copy.sessions.detail.empty} />
          ) : (
            <ol className="fleet-session-items">
              {page.items.map((item) => (
                <FleetSessionItemView key={item.itemId} item={item} copy={copy} />
              ))}
            </ol>
          )}
        </>
      )}
    </section>
  )
}

function FleetSessionItemView({ item, copy }: { item: FleetSessionItem; copy: FleetCopy }): JSX.Element {
  return (
    <li className="fleet-session-item" data-author={item.author}>
      <header className="fleet-session-item-head">
        <span className="fleet-session-item-label">
          {copy.sessions.detail.itemLabel(item.seq, copy.sessions.detail.authors[item.author])}
        </span>
        <span className="fleet-session-item-origin">{copy.sessions.detail.origins[item.origin]}</span>
        <span>{copy.sessions.detail.delivery(item.delivery)}</span>
        {item.outcome && <span>{copy.sessions.detail.outcome(item.outcome)}</span>}
      </header>
      <p className="fleet-session-item-text">{item.text}</p>
      {item.textTruncated && <p className="fleet-hint">{copy.sessions.detail.truncated}</p>}
    </li>
  )
}
