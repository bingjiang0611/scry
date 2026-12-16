import type { MutableRefObject } from 'react'
import type { ConversationSummary } from '@shared/conversation-api'
import { CONVERSATION_COPY as copy } from '../constants/conversation-copy'
import { Button } from './primitives/Button'
import { Notice } from './primitives/Notice'

/**
 * Archived or deleting conversations leave the sidebar but may stay open here: the strip
 * carries the state and the only actions that still make sense (restore, clean up, verify).
 */
export function ConversationStatusNotice({
  summary, input, busy, activeRunId, refreshRef, onRestore, onDelete, onCopyDraft, onRefresh
}: {
  summary: ConversationSummary
  input: string
  busy: boolean
  activeRunId?: string
  refreshRef?: MutableRefObject<HTMLButtonElement | null>
  onRestore: () => void
  onDelete: () => void
  onCopyDraft: () => void
  onRefresh: () => void
}) {
  const deletion = summary.deletion
  if (!summary.archivedAt && !deletion) return null
  const text = !deletion ? copy.archived
    : deletion.status !== 'complete' ? copy.deleting
      : deletion.retainedCopies ? copy.deletedRetained : copy.deleted
  const deleteLabel = !deletion ? copy.deleteCopies
    : deletion.status !== 'complete' ? copy.continueCleanup : copy.verifyRetained
  // Nothing left to reclaim once the copies are gone; the receipt stays readable.
  const canDelete = Boolean(summary.archivedAt) && (!deletion || deletion.status !== 'complete' || Boolean(deletion.retainedCopies))
  return <Notice tone={deletion ? 'warn' : 'info'} layout="strip" className="conversation-history-notice" role="status"
    data-conversation-state={deletion ? deletion.status : 'archived'}>
    {text}
    {input && <Button size="sm" onClick={onCopyDraft}>{copy.copyDraft}</Button>}
    {deletion && <Button size="sm" ref={refreshRef} onClick={onRefresh}>{copy.refresh}</Button>}
    {summary.archivedAt && !deletion && <Button size="sm" aria-label="恢复统一对话" disabled={busy} onClick={onRestore}>{copy.restore}</Button>}
    {canDelete && <Button size="sm" aria-label="删除统一对话" disabled={busy || Boolean(activeRunId)} onClick={onDelete}>{deleteLabel}</Button>}
    {deletion?.result && <details><summary>{copy.deletionScope}</summary>
      <ul>{deletion.result.retained.map(item => <li key={item}>{item}</li>)}</ul>
      {deletion.result.failed.map((failure, index) => <p key={index}>{failure.store}: {failure.error}</p>)}
    </details>}
  </Notice>
}
