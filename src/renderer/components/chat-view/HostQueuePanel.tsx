import type { HostQueueState } from '../../hooks/useHostQueue'
import type { HostQueueItem } from '../../hooks/host-queue-model'
import { HOST_QUEUE_COPY } from '../../constants/host-queue-copy'
import { Button } from '../primitives/Button'

/**
 * D1: what the host is actually holding for this session. The panel has no list of its own: every
 * row, slot and state below is the host's answer, and every action is a host write that is followed
 * by a re-read.
 */
export interface HostQueueActions {
  /** Which entry has a write in flight; that row's buttons wait on it. */
  busyRunId: string | null
  /** The exact text when the host still holds it inline, so edit can act on it. */
  entryText: (runId: string) => string | null
  move: (runId: string, direction: -1 | 1) => void
  edit: (runId: string) => void
  steer: (runId: string) => void
  remove: (runId: string) => void
  /** D1: an unknown receipt may go back to the queue on the user's word. */
  requeue: (runId: string) => void
}

export function HostQueuePanel({ state, onRelease, releasingRunId, releaseError, actions }: {
  state: HostQueueState
  onRelease?: (runId: string) => void
  releasingRunId?: string | null
  releaseError?: string | null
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
      {items.some((item) => item.blocksLaterEntries) && (
        <div className="queue-hint queue-steer-capability" role="status">{HOST_QUEUE_COPY.steerUnknownBlocks}</div>
      )}
      <div className="queue-list" role="list">
        {items.map((item) => (
          <QueueRow key={item.runId} item={item} total={items.length} actions={actions}
            onRelease={onRelease} releasingRunId={releasingRunId} />
        ))}
      </div>
    </div>
  )
}

function QueueRow({ item, total, actions, onRelease, releasingRunId }: {
  item: HostQueueItem
  total: number
  actions?: HostQueueActions
  onRelease?: (runId: string) => void
  releasingRunId?: string | null
}) {
  const unknown = item.steerState === 'unknown'
  const pending = item.steerState === 'pending'
  const attachmentsUnsupported = item.attachmentCount > 0
  const busy = actions?.busyRunId === item.runId
  // An unresolved steer keeps its payload: nothing here may remove it until the user says so.
  const removeDisabled = busy || pending
  const classes = [
    'queue-item',
    unknown ? 'is-steer-unknown' : '',
    pending ? 'is-steer-pending' : '',
    !unknown && !pending && item.position === 1 ? 'is-next' : ''
  ].filter(Boolean).join(' ')
  return (
    <div className={classes} role="listitem" aria-label={item.positionLabel} style={{ display: 'contents' }}>
      <span className="queue-index" aria-hidden="true">{item.position}</span>
      <span className="queue-text" title={item.promptText ?? item.text}>{item.text}</span>
      {item.attachmentCount > 0 && (
        <span className="queue-attach" title={HOST_QUEUE_COPY.attachmentsTitle(item.attachmentCount)}>
          {HOST_QUEUE_COPY.imagesOnly(item.attachmentCount)}
        </span>
      )}
      {pending && <small className="queue-steer-reason">{HOST_QUEUE_COPY.steerPending}</small>}
      {item.note !== null && <small className="queue-steer-reason">{item.note}</small>}
      {attachmentsUnsupported && (
        <span className="queue-steer-capability">{HOST_QUEUE_COPY.steerAttachmentsUnsupported}</span>
      )}
      {onRelease && item.note === HOST_QUEUE_COPY.held && (
        <Button size="sm" variant="quiet" aria-label={HOST_QUEUE_COPY.releaseLabel(item.position)}
          disabled={releasingRunId === item.runId} onClick={() => onRelease(item.runId)}>
          {releasingRunId === item.runId ? HOST_QUEUE_COPY.releasing : HOST_QUEUE_COPY.release}
        </Button>
      )}
      {unknown && actions && (
        <>
          <Button size="sm" variant="quiet" className="queue-requeue"
            aria-label={HOST_QUEUE_COPY.requeueLabel(item.position)}
            disabled={busy} onClick={() => actions.requeue(item.runId)}>
            {HOST_QUEUE_COPY.requeue}
          </Button>
          <Button size="sm" variant="quiet" className="queue-remove"
            aria-label={HOST_QUEUE_COPY.removeLabel(item.position)}
            disabled={removeDisabled} onClick={() => actions.remove(item.runId)}>
            {busy ? HOST_QUEUE_COPY.removing : HOST_QUEUE_COPY.remove}
          </Button>
        </>
      )}
      {!unknown && actions && (
        <>
          <Button size="sm" variant="quiet" className="queue-move-up"
            aria-label={HOST_QUEUE_COPY.moveUpLabel(item.position)}
            disabled={busy || item.position <= 1} onClick={() => actions.move(item.runId, -1)}>
            {HOST_QUEUE_COPY.moveUp}
          </Button>
          <Button size="sm" variant="quiet" className="queue-move-down"
            aria-label={HOST_QUEUE_COPY.moveDownLabel(item.position)}
            disabled={busy || item.position >= total} onClick={() => actions.move(item.runId, 1)}>
            {HOST_QUEUE_COPY.moveDown}
          </Button>
          <Button size="sm" variant="quiet" className="queue-edit"
            aria-label={HOST_QUEUE_COPY.editLabel(item.position)}
            disabled={busy || pending}
            title={actions.entryText(item.runId) === null ? HOST_QUEUE_COPY.editNeedsBody : undefined}
            onClick={() => actions.edit(item.runId)}>{HOST_QUEUE_COPY.edit}</Button>
          <Button size="sm" variant="quiet" className="queue-steer"
            aria-label={HOST_QUEUE_COPY.steerLabel(item.position)}
            disabled={busy || pending || attachmentsUnsupported}
            title={attachmentsUnsupported ? HOST_QUEUE_COPY.steerAttachmentsUnsupported : undefined}
            onClick={() => actions.steer(item.runId)}>{HOST_QUEUE_COPY.steer}</Button>
          <Button size="sm" variant="quiet" className="queue-remove"
            aria-label={HOST_QUEUE_COPY.removeLabel(item.position)}
            disabled={removeDisabled} onClick={() => actions.remove(item.runId)}>
            {busy ? HOST_QUEUE_COPY.removing : HOST_QUEUE_COPY.remove}
          </Button>
        </>
      )}
    </div>
  )
}