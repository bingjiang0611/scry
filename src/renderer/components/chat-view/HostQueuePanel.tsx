import type { HostQueueState } from '../../hooks/useHostQueue'

/**
 * D1: the actions the queue panel can take. Every one of them is a host write; the panel re-reads
 * the queue afterwards instead of moving a local list, so two windows never disagree.
 */
export interface HostQueueActions {
  /** Which entry has a write in flight; the row's buttons wait on it. */
  busyRunId: string | null
  /** The exact text when the host still holds it inline, so edit and steer can act on it. */
  entryText: (runId: string) => string | null
  /** Steer needs the live run to accept input; absent means the action is explained, not hidden. */
  canSteer?: boolean
  move: (runId: string, direction: -1 | 1) => void
  edit: (runId: string) => void
  steer: (runId: string) => void
  remove: (runId: string) => void
}
import { HOST_QUEUE_COPY } from '../../constants/host-queue-copy'
import { Button } from '../primitives/Button'

/**
 * D1: what the host is actually holding for this session. It reuses the composer queue's own
 * classes on purpose — same block, same tokens, so the two never look like different features.
 */
export function HostQueuePanel({ state, onRelease, releasingRunId, releaseError, actions }: {
  state: HostQueueState
  /** D1: a held entry only moves when the user says so; without this the hold would be a dead end. */
  onRelease?: (runId: string) => void
  releasingRunId?: string | null
  releaseError?: string | null
  /** D1: the queue's own actions, all resolved against the host rather than a local list. */
  actions?: HostQueueActions
}) {
  const items = state.items
  // "unknown" and "unavailable" are not empty: saying nothing there would look like "nothing queued".
  if (state.status === 'idle') return null
  if (state.status !== 'ready') {
    const text = state.status === 'unknown' ? HOST_QUEUE_COPY.unknownSession : HOST_QUEUE_COPY.unavailable(state.reason)
    const hint = state.status === 'unknown' ? HOST_QUEUE_COPY.unknownHint : null
    return (
      <div className="prompt-queue" role="status">
        <div className="queue-title">
          <span className="queue-title-main">{HOST_QUEUE_COPY.title}</span>
          <span className="queue-hint">{text}</span>
        </div>
        {hint !== null && <div className="queue-hint">{hint}</div>}
      </div>
    )
  }
  if (items.length === 0) return null
  return (
    <div className="prompt-queue" aria-label={HOST_QUEUE_COPY.listLabel(items.length)}>
      <div className="queue-title">
        <span className="queue-title-main">{HOST_QUEUE_COPY.title}</span>
        <span className="queue-count">{items.length}</span>
        <span className="queue-hint">{HOST_QUEUE_COPY.hint}</span>
      </div>
      {releaseError !== null && releaseError !== undefined && <div className="queue-hint" role="alert">{releaseError}</div>}
      <div className="queue-list" role="list">
        {items.map((item) => (
          <div className="queue-row" role="listitem" key={item.runId} aria-label={HOST_QUEUE_COPY.rowLabel(item.position, item.note === HOST_QUEUE_COPY.held)}>
            <span className="queue-index" aria-hidden="true">{item.position}</span>
            <span className="queue-text" title={item.text}>{item.text}</span>
            {item.note !== null && <small className="queue-steer-reason">{item.note}</small>}
            {onRelease && item.note === HOST_QUEUE_COPY.held && (
              <Button size="sm" variant="quiet" aria-label={HOST_QUEUE_COPY.releaseLabel(item.position)}
                disabled={releasingRunId === item.runId} onClick={() => onRelease(item.runId)}>
                {releasingRunId === item.runId ? HOST_QUEUE_COPY.releasing : HOST_QUEUE_COPY.release}
              </Button>
            )}
            {actions !== undefined && (
              <span className="queue-row-actions">
                <Button size="sm" variant="quiet" aria-label={HOST_QUEUE_COPY.moveUpLabel(item.position)}
                  disabled={actions.busyRunId !== null || item.position <= 1}
                  onClick={() => actions.move(item.runId, -1)}>{HOST_QUEUE_COPY.moveUp}</Button>
                <Button size="sm" variant="quiet" aria-label={HOST_QUEUE_COPY.moveDownLabel(item.position)}
                  disabled={actions.busyRunId !== null || item.position >= items.length}
                  onClick={() => actions.move(item.runId, 1)}>{HOST_QUEUE_COPY.moveDown}</Button>
                <Button size="sm" variant="quiet" aria-label={HOST_QUEUE_COPY.editLabel(item.position)}
                  disabled={actions.busyRunId !== null}
                  title={actions.entryText(item.runId) === null ? HOST_QUEUE_COPY.editNeedsBody : undefined}
                  onClick={() => actions.edit(item.runId)}>{HOST_QUEUE_COPY.edit}</Button>
                <Button size="sm" variant="quiet" aria-label={HOST_QUEUE_COPY.steerLabel(item.position)}
                  disabled={actions.busyRunId !== null || actions.canSteer !== true}
                  title={actions.canSteer !== true ? HOST_QUEUE_COPY.steerNeedsBody : undefined}
                  onClick={() => actions.steer(item.runId)}>{HOST_QUEUE_COPY.steer}</Button>
                <Button size="sm" variant="quiet" aria-label={HOST_QUEUE_COPY.removeLabel(item.position)}
                  disabled={actions.busyRunId !== null}
                  onClick={() => actions.remove(item.runId)}>
                  {actions.busyRunId === item.runId ? HOST_QUEUE_COPY.removing : HOST_QUEUE_COPY.remove}
                </Button>
              </span>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
