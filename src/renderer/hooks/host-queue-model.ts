import type { HostQueueEntry, HostQueueRequest } from '../../shared/host-queue'
import { isAgentQueueEntry } from '../../shared/host-queue'
import { HOST_QUEUE_COPY } from '../constants/host-queue-copy'

export interface HostQueueItem {
  runId: string
  position: number
  positionLabel: string
  text: string
  /** D1: the exact text when the host still holds it inline; edit and steer need it. */
  promptText: string | null
  /** Why this entry is not moving on its own, or who queued it; null when neither applies. */
  note: string | null
  /** D1: `pending` / `unknown` while this entry is being steered. */
  steerState: 'pending' | 'unknown' | null
  attachmentCount: number
  /** Why a steer is refused for this row, or null when it can be steered. */
  steerBlocked: string | null
  /** The unknown-receipt row is the head: everything behind it waits for the user. */
  blocksLaterEntries: boolean
}

/**
 * The display projection of the host's queue. It keeps the host's order and position verbatim: the
 * renderer must not renumber what the host said, or two clients would disagree about "第几位".
 */
export function hostQueueItems(entries: readonly HostQueueEntry[]): HostQueueItem[] {
  return entries.map((entry) => {
    const notes = [
      ...(entry.held ? [entry.steerState === 'unknown' ? HOST_QUEUE_COPY.steerUnknown : HOST_QUEUE_COPY.held] : []),
      ...(isAgentQueueEntry(entry) ? [HOST_QUEUE_COPY.fromAgent] : [])
    ]
    const steerState = entry.steerState ?? null
    const attachmentCount = entry.attachmentCount ?? 0
    return {
      runId: entry.runId,
      position: entry.position,
      positionLabel: HOST_QUEUE_COPY.position(entry.position),
      text: entry.promptPreview ?? HOST_QUEUE_COPY.noPrompt,
      promptText: entry.promptText ?? null,
      note: notes.length > 0 ? notes.join(' · ') : null,
      steerState,
      attachmentCount,
      steerBlocked: attachmentCount > 0 ? HOST_QUEUE_COPY.steerNeedsBody : null,
      blocksLaterEntries: false
    }
  }).map((item, _index, all) => ({
    ...item,
    // D1: an unknown receipt sits at the head of its session queue, so every later message waits
    // with it. Saying that only on the row that causes it keeps the claim honest.
    blocksLaterEntries: item.steerState === 'unknown' && all.some((other) => other.position > item.position)
  }))
}

/** The request the panel sends: only the fields the session actually has, so a blank never travels. */
export function hostQueueRequestFor(session: { sessionId: string | null; providerId?: string | null; cwd?: string | null; agentProfileId?: string | null }): HostQueueRequest | null {
  if (!session.sessionId) return null
  return {
    sessionId: session.sessionId,
    ...(session.providerId ? { providerId: session.providerId } : {}),
    ...(session.cwd ? { cwd: session.cwd } : {}),
    ...(session.agentProfileId ? { agentProfileId: session.agentProfileId } : {})
  }
}
