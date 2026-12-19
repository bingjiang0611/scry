import { useRef, useState } from 'react'
import type { RemoteQueuedPrompt } from '../../remote-prompt-queue'
import { useFlipList } from '../../hooks/useFlipList'
import { Icon } from '../primitives/Icon'
import { Button } from '../primitives/Button'
import { QUEUE_COPY } from '../../constants/queue-copy'

/**
 * The desktop-remote client's own outbox queue. Unlike the Mac App's queue this one is not the host's:
 * each entry is an intent this window still owes another machine, so it stays here and is displayed,
 * not acted on. Nothing about steering lives in it — a steer is a decision the host owns.
 */
export function QueueList({ prompts, editingMessageId, movedMessageId = null, onEdit, onSaveEdit, onCancelEdit, onRemove }: {
  prompts: readonly RemoteQueuedPrompt[]
  editingMessageId: string | null
  /** The entry an edit just moved to the tail; the move is a behaviour change worth naming. */
  movedMessageId?: string | null
  onEdit?: (messageId: string) => void
  /** P2: inline save right inside the queue row without touching the main composer draft. */
  onSaveEdit?: (messageId: string, text: string) => void
  onCancelEdit?: () => void
  onRemove?: (messageId: string) => void
}) {
  const queueListRef = useRef<HTMLDivElement>(null)
  const [inlineEditing, setInlineEditing] = useState<{ messageId: string; text: string } | null>(null)
  useFlipList(queueListRef, prompts)
  if (prompts.length === 0) return null
  const activeEditingId = inlineEditing?.messageId ?? editingMessageId
  const next = prompts.find((prompt) => prompt.messageId !== activeEditingId)?.messageId ?? null
  return (
    <div className="prompt-queue" aria-label={QUEUE_COPY.listLabel(prompts.length)}>
      <div className="queue-title">
        <span className="queue-title-main">
          <Icon name="clock" />
          <span>{QUEUE_COPY.title}</span>
          <span className="queue-count">{prompts.length}</span>
        </span>
        <span className="queue-hint">{QUEUE_COPY.hint}</span>
      </div>
      <div className="queue-list" role="list" ref={queueListRef}>
        {prompts.map((prompt, index) => {
          const editing = activeEditingId === prompt.messageId
          const inlineText = inlineEditing?.messageId === prompt.messageId ? inlineEditing.text : null
          return (
            <div
              className={`queue-item${next === prompt.messageId ? ' is-next' : ''}${editing ? ' is-editing' : ''}`}
              role="listitem"
              data-motion-key={prompt.messageId}
              key={prompt.messageId}
            >
              <span className="queue-index" aria-hidden="true">{index + 1}</span>
              <span className="queue-text" title={prompt.text}>
                {prompt.text || QUEUE_COPY.imagesOnly(prompt.attachments.length)}
                {movedMessageId === prompt.messageId && <small className="queue-moved">{QUEUE_COPY.editedMoved}</small>}
              </span>
              {prompt.attachments.length > 0 && (
                <span className="queue-attach" title={QUEUE_COPY.attachmentsTitle(prompt.attachments.map((a) => a.name))}>
                  <Icon name="image" /> {prompt.attachments.length}
                </span>
              )}
              {editing ? (
                <button
                  type="button"
                  className="queue-edit-cancel"
                  onClick={() => {
                    if (inlineText !== null) setInlineEditing(null)
                    else onCancelEdit?.()
                  }}
                  aria-label={`${QUEUE_COPY.cancelEdit}：队列第 ${index + 1} 条消息`}
                  title={QUEUE_COPY.cancelEdit}
                >
                  {QUEUE_COPY.cancelEdit}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="queue-edit"
                    onClick={() => {
                      if (onSaveEdit) {
                        setInlineEditing({ messageId: prompt.messageId, text: prompt.text })
                        return
                      }
                      onEdit?.(prompt.messageId)
                    }}
                    disabled={!onSaveEdit && !onEdit}
                    title={QUEUE_COPY.editTitle}
                    aria-label={QUEUE_COPY.editLabel(index + 1)}
                  >
                    <Icon name="edit" />
                  </button>
                  {onRemove && (
                    <button
                      type="button"
                      className="queue-remove"
                      onClick={() => onRemove(prompt.messageId)}
                      title={QUEUE_COPY.remove}
                      aria-label={QUEUE_COPY.removeLabel(index + 1)}
                    >
                      <Icon name="x" />
                    </button>
                  )}
                </>
              )}
              {inlineText !== null && onSaveEdit && (
                <div className="queue-inline-editor">
                  <textarea
                    className="queue-inline-textarea"
                    rows={2}
                    value={inlineText}
                    aria-label={QUEUE_COPY.editLabel(index + 1)}
                    onChange={(event) => setInlineEditing({ messageId: prompt.messageId, text: event.target.value })}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') {
                        event.preventDefault()
                        setInlineEditing(null)
                      } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                        event.preventDefault()
                        if (inlineText.trim()) {
                          onSaveEdit(prompt.messageId, inlineText.trim())
                          setInlineEditing(null)
                        }
                      }
                    }}
                  />
                  <div className="queue-inline-foot">
                    <span className="queue-inline-hint">{QUEUE_COPY.inlineEditHint}</span>
                    <div className="queue-inline-actions">
                      <Button size="sm" variant="quiet" onClick={() => setInlineEditing(null)}>{QUEUE_COPY.cancelEdit}</Button>
                      <Button size="sm" variant="primary" disabled={!inlineText.trim()}
                        onClick={() => {
                          if (!inlineText.trim()) return
                          onSaveEdit(prompt.messageId, inlineText.trim())
                          setInlineEditing(null)
                        }}>
                        {QUEUE_COPY.saveInlineEdit}
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}