import type { ConversationPage } from '@shared/conversation-api'
import { MAX_RESTORE_PAGES, type SideChatViewPosition } from './side-chat-view-state'

export interface PendingViewRestore {
  conversationId: string
  position: SideChatViewPosition
  attempts: number
}

export interface ViewRestoreRequest {
  restore: PendingViewRestore
  conversationId: string
  page: ConversationPage
  element: HTMLElement
  /** Loads the next older page into the accumulated transcript. */
  requestOlder: () => void
  loadingOlder: boolean
  /** Once the restore commits, the transcript follows the latest turn again. */
  follow: (atBottom: boolean) => void
  clear: () => void
}

/**
 * One step of a remembered-view restore against the turns loaded so far.
 *
 * Older pages are appended by the scroll autoload; the restore may request a bounded
 * number of them when its anchor is still missing. Returns whether the restore handled
 * this commit: `false` leaves the ordinary "stay on the newest window" path in charge.
 */
export function applyViewRestore({ restore, conversationId, page, element, requestOlder, loadingOlder, follow, clear }: ViewRestoreRequest): boolean {
  if (restore.conversationId !== conversationId) return false
  follow(restore.position.atBottom)
  if (restore.position.atBottom) {
    // "Was at the bottom" stays pinned to the bottom, whatever arrived meanwhile.
    clear()
    element.scrollTop = element.scrollHeight
    return true
  }
  const anchor = restore.position.anchorRunId
    ? element.querySelector<HTMLElement>(`[data-run-id="${CSS.escape(restore.position.anchorRunId)}"]`)
    : null
  if (anchor) {
    // The anchor is a turn, not an offset: the browser positions that turn relative to the
    // same top edge, so a longer or shorter newest window cannot move the reader.
    clear()
    const bounds = element.getBoundingClientRect()
    element.scrollTop += anchor.getBoundingClientRect().top - bounds.top - restore.position.anchorOffset
    // The reader is inside this turn on purpose, part-way above the edge. Its own growth
    // must not be compensated, or the reader leaves the turn this restore just anchored;
    // transcript.tsx consumes this marker on the row's next measurement.
    anchor.dataset.restoreAnchor = 'true'
    return true
  }
  if (loadingOlder) return true
  if (page.nextBeforeOrdinal !== undefined && restore.attempts < MAX_RESTORE_PAGES) {
    // No anchor yet: walk bounded older pages while the transcript accumulates them.
    restore.attempts += 1
    requestOlder()
    return true
  }
  // Not found in any window this view will read: land on the oldest loaded turn instead of
  // presenting a remembered offset as exact.
  clear()
  element.scrollTop = 0
  return true
}
