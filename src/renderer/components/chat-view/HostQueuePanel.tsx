import { useState } from 'react'
import type { HostQueueState } from '../../hooks/useHostQueue'
import type { HostQueueItem } from '../../hooks/host-queue-model'
import { HOST_QUEUE_COPY } from '../../constants/host-queue-copy'
import { Button } from '../primitives/Button'

/**
 * D1: what the host is actually holding for this session. The panel has no list of its own: every
 * row, slot, state and receipt below is the host's answer, and every action is a host write that is
 * followed by a re-read.
 */
export interface HostQueueActions {
  /** Which entry has a write in flight; that row's buttons wait on it. */
  busyRunId: string | null
  /** The exact text when the host still holds it inline, so edit can act on it. */
  entryText: (runId: string) => string | null
  move: (runId: string, direction: -1 | 1) => void
  edit: (runId: string) => void
  /** P2: inline save directly inside the queue row without touching the main composer draft. */
  saveEdit?: (runId: string, text: string) => Promise<boolean>
  steer: (runId: string) => void
  remove: (runId: string) => void
  /** D1: an unknown receipt may go back to the queue on the user's word. */
  requeue: (runId: string) => void
}

export function HostQueuePanel({ state, onRelease, releasingRunId, releaseError, actions, editingRunId, onCancelEdit, steerBlockedReason, editBlockedReason = null }: {
  state: HostQueueState
  onRelease?: (runId: string) => void
  releasingRunId?: string | null
  releaseError?: string | null
  actions?: HostQueueActions
  /** D1: the entry whose text is in the composer; its row shows the cancel affordance instead. */
  editingRunId?: string | null
  onCancelEdit?: () => void
  /** The live run's own answer about steering, when it cannot steer at all. */
  steerBlockedReason?: string | null
  /** Why editing is refused right now — a filled composer would be silently replaced. */
  editBlockedReason?: string | null
}) {
  const [inlineEditing, setInlineEditing] = useState<{ runId: string; text: string } | null>(null)
  const items = state.items
  // "unknown" and "unavailable" are not empty: saying nothing there would look like "nothing queued".
  if (state.status === 'idle') return null
  if (state.status !== 'ready') {
    const text = state.status === 'unknown' ? HOST_QUEUE_COPY.unknownSession : HOST_QUEUE_COPY.unavailable(state.reason)
    const hint = state.status === 'unknown' ? HOST_QUEUE_COPY.unknownHint : null
    return (
      <div className="prompt-queue motion-grow" role="status">
        <div className="queue-title">
          <span className="queue-title-main">{HOST_QUEUE_COPY.title}</span>
          <span className="queue-hint">{text}</span>
        </div>
        {hint !== null && <div className="queue-hint">{hint}</div>}
      </div>
    )
  }
  if (items.length === 0) return null
  const activeEditingRunId = inlineEditing?.runId ?? editingRunId ?? null
  // The row that goes next is the first one not being edited, exactly as the list reads.
  const nextRunId = items.find((item) => item.runId !== activeEditingRunId)?.runId ?? null
  return (
    <div className="prompt-queue motion-grow" aria-label={HOST_QUEUE_COPY.listLabel(items.length)}>
      <div className="queue-title">
        <span className="queue-title-main">{HOST_QUEUE_COPY.title}</span>
        <span className="queue-count">{items.length}</span>
        <span className="queue-hint">{actions === undefined ? HOST_QUEUE_COPY.readOnly : HOST_QUEUE_COPY.hint}</span>
      </div>
      {releaseError !== null && releaseError !== undefined && <div className="queue-hint" role="alert">{releaseError}</div>}
      {steerBlockedReason !== null && steerBlockedReason !== undefined && (
        <div className="queue-steer-capability" role="note">{HOST_QUEUE_COPY.steerUnavailable(steerBlockedReason)}</div>
      )}
      {items.some((item) => item.blocksLaterEntries) && (
        <div className="queue-hint queue-steer-capability" role="status">{HOST_QUEUE_COPY.steerUnknownBlocks}</div>
      )}
      <div className="queue-list" role="list">
        {items.map((item) => (
          <QueueRow key={item.runId} item={item} total={items.length} actions={actions}
            onRelease={onRelease} releasingRunId={releasingRunId}
            editing={item.runId === activeEditingRunId}
            inlineEditText={inlineEditing?.runId === item.runId ? inlineEditing.text : null}
            onStartInlineEdit={(runId, text) => setInlineEditing({ runId, text })}
            onChangeInlineEdit={(text) => setInlineEditing((current) => current ? { ...current, text } : null)}
            onSaveInlineEdit={async (runId, text) => {
              if (!actions?.saveEdit) return
              const saved = await actions.saveEdit(runId, text)
              if (saved) setInlineEditing((current) => current?.runId === runId ? null : current)
            }}
            onCancelEdit={() => {
              if (inlineEditing?.runId === item.runId) setInlineEditing(null)
              else onCancelEdit?.()
            }}
            next={item.runId === nextRunId} steerBlockedReason={steerBlockedReason ?? null}
            editBlockedReason={actions?.saveEdit ? null : editBlockedReason} />
        ))}
      </div>
    </div>
  )
}

function QueueRow({ item, total, actions, onRelease, releasingRunId, editing, inlineEditText, onStartInlineEdit, onChangeInlineEdit, onSaveInlineEdit, onCancelEdit, next, steerBlockedReason, editBlockedReason }: {
  item: HostQueueItem
  total: number
  actions?: HostQueueActions
  onRelease?: (runId: string) => void
  releasingRunId?: string | null
  editing: boolean
  inlineEditText: string | null
  onStartInlineEdit: (runId: string, text: string) => void
  onChangeInlineEdit: (text: string) => void
  onSaveInlineEdit: (runId: string, text: string) => Promise<void>
  onCancelEdit?: () => void
  next: boolean
  steerBlockedReason: string | null
  editBlockedReason: string | null
}) {
  const unknown = item.steerState === 'unknown'
  const pending = item.steerState === 'pending'
  const rejected = item.steerEvidence?.status === 'rejected'
  const busy = actions?.busyRunId === item.runId
  // An in-flight steer owns the entry until it answers. Once the host has recorded an outcome the
  // user may delete it: the delete refuses to retract or resend, and the panel says so on the button.
  const removeDisabled = busy || pending
  const steerReason = steerBlockedReason ?? (item.attachmentCount > 0 ? HOST_QUEUE_COPY.steerAttachmentsUnsupported : null)
  const steerDisabled = busy || pending || steerReason !== null || editing
  // The receipt and the hold are separate lines: an entry can be both held and unanswered, and
  // showing one of them would hide the other.
  // The state, not the Provider's wording, is what tells the user the entry is held; the host's own
  // message travels beside it instead of replacing it.
  const receipt = unknown
    ? [HOST_QUEUE_COPY.steerUnknown, item.steerEvidence?.message].filter(Boolean).join(' · ')
    : rejected
      ? HOST_QUEUE_COPY.steerRejected(item.steerEvidence?.message ?? '')
      : null
  const classes = [
    'queue-item',
    unknown ? 'is-steer-unknown' : '',
    pending ? 'is-steer-pending' : '',
    rejected ? 'is-steer-rejected' : '',
    editing ? 'is-editing' : '',
    next ? 'is-next' : ''
  ].filter(Boolean).join(' ')
  return (
    <div className={classes} role="listitem" aria-label={item.positionLabel} data-motion-key={item.runId}>
      <span className="queue-index" aria-hidden="true">{item.position}</span>
      <span className="queue-text" title={item.promptText ?? item.text}>
        {item.text || HOST_QUEUE_COPY.imagesOnly(item.attachmentCount)}
        {pending && <small className="queue-steer-reason">{HOST_QUEUE_COPY.steerPending}</small>}
        {receipt !== null && <small className="queue-steer-reason">{receipt}</small>}
        {item.note !== null && <small className="queue-steer-reason">{item.note}</small>}
      </span>
      {item.attachmentCount > 0 && (
        <span className="queue-attach" title={HOST_QUEUE_COPY.attachmentsTitle(item.attachmentCount)}>
          {HOST_QUEUE_COPY.imagesOnly(item.attachmentCount)}
        </span>
      )}
      <span className="queue-actions">
        {editing && (
          <Button size="sm" variant="quiet" className="queue-edit-cancel" onClick={onCancelEdit}>
            {HOST_QUEUE_COPY.cancelEdit}
          </Button>
        )}
        {!editing && !pending && onRelease && item.held && (
          <Button size="sm" variant="quiet" aria-label={HOST_QUEUE_COPY.releaseLabel(item.position)}
            disabled={releasingRunId === item.runId} onClick={() => onRelease(item.runId)}>
            {releasingRunId === item.runId ? HOST_QUEUE_COPY.releasing : HOST_QUEUE_COPY.release}
          </Button>
        )}
        {!editing && unknown && actions && (
          <Button size="sm" variant="quiet" className="queue-requeue"
            aria-label={HOST_QUEUE_COPY.requeueLabel(item.position)}
            disabled={busy} onClick={() => actions.requeue(item.runId)}>
            {HOST_QUEUE_COPY.requeue}
          </Button>
        )}
        {!editing && !unknown && actions && (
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
              disabled={busy || pending || editBlockedReason !== null}
              title={pending
                ? HOST_QUEUE_COPY.editPending
                : editBlockedReason ?? (actions.entryText(item.runId) === null ? HOST_QUEUE_COPY.editNeedsBody : undefined)}
              onClick={() => {
                if (actions.saveEdit) {
                  const text = actions.entryText(item.runId)
                  if (text !== null) {
                    onStartInlineEdit(item.runId, text)
                    return
                  }
                }
                actions.edit(item.runId)
              }}>{HOST_QUEUE_COPY.edit}</Button>
            <Button size="sm" variant="quiet" className="queue-steer"
              aria-label={HOST_QUEUE_COPY.steerLabel(item.position)}
              disabled={steerDisabled}
              title={steerReason ?? undefined}
              onClick={() => actions.steer(item.runId)}>{HOST_QUEUE_COPY.steerLabelShort}</Button>
          </>
        )}
        {!editing && actions && (
          <Button size="sm" variant="quiet" className="queue-remove"
            aria-label={unknown ? HOST_QUEUE_COPY.removeUnknownLabel(item.position) : HOST_QUEUE_COPY.removeLabel(item.position)}
            disabled={removeDisabled}
            title={unknown ? HOST_QUEUE_COPY.removeUnknown : pending ? HOST_QUEUE_COPY.removePending : undefined}
            onClick={() => actions.remove(item.runId)}>
            {busy ? HOST_QUEUE_COPY.removing : HOST_QUEUE_COPY.remove}
          </Button>
        )}
      </span>
      {inlineEditText !== null && (
        <div className="queue-inline-editor">
          <textarea
            className="queue-inline-textarea"
            rows={2}
            value={inlineEditText}
            aria-label={HOST_QUEUE_COPY.editLabel(item.position)}
            onChange={(event) => onChangeInlineEdit(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                onCancelEdit?.()
              } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault()
                void onSaveInlineEdit(item.runId, inlineEditText)
              }
            }}
          />
          <div className="queue-inline-foot">
            <span className="queue-inline-hint">{HOST_QUEUE_COPY.inlineEditHint}</span>
            <div className="queue-inline-actions">
              <Button size="sm" variant="quiet" onClick={onCancelEdit}>{HOST_QUEUE_COPY.cancelEdit}</Button>
              <Button size="sm" variant="primary" disabled={busy || !inlineEditText.trim()}
                onClick={() => { void onSaveInlineEdit(item.runId, inlineEditText) }}>
                {busy ? HOST_QUEUE_COPY.saving : HOST_QUEUE_COPY.saveInlineEdit}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
