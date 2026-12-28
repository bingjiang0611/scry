import type { HostQueueEntry, HostQueueRequest, HostSteerEvidence } from '../../shared/host-queue'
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
  /** D1: the host holds this entry. Read as a flag, not inferred from `note`, which also carries who queued it. */
  held: boolean
  /** D1: `pending` / `unknown` while this entry is being steered. */
  steerState: 'pending' | 'unknown' | null
  /** D1: the host's receipt for this entry's last steer attempt, exactly as it recorded it. */
  steerEvidence: HostSteerEvidence | null
  /** Why the host last refused this entry's steer; showing it is what makes a retry a real choice. */
  steerReason: string | null
  attachmentCount: number
  /** The unknown-receipt row is the head: everything behind it waits for the user. */
  blocksLaterEntries: boolean
}

/**
 * The display projection of the host's queue. It keeps the host's order and position verbatim: the
 * renderer must not renumber what the host said, or two clients would disagree about "第几位".
 */
export function hostQueueItems(entries: readonly HostQueueEntry[]): HostQueueItem[] {
  return entries.map((entry) => {
    const delegationNotice = entry.delegationNotice === true && isAgentQueueEntry(entry)
    // Two different facts, kept apart: why the entry is not moving on its own, and who queued it.
    // The steer receipt is neither — it is rendered from `steerEvidence` below.
    const notes = [
      ...(entry.held ? [HOST_QUEUE_COPY.held] : []),
      ...(isAgentQueueEntry(entry) ? [HOST_QUEUE_COPY.fromAgent] : [])
    ]
    const steerState = entry.steerState ?? null
    const attachmentCount = entry.attachmentCount ?? 0
    return {
      runId: entry.runId,
      position: entry.position,
      positionLabel: HOST_QUEUE_COPY.position(entry.position),
      text: delegationNotice ? HOST_QUEUE_COPY.delegationNotice : entry.promptPreview ?? HOST_QUEUE_COPY.noPrompt,
      promptText: delegationNotice ? null : entry.promptText ?? null,
      note: notes.length > 0 ? notes.join(' · ') : null,
      held: entry.held === true,
      steerState,
      steerEvidence: entry.steerEvidence ?? null,
      steerReason: entry.steerEvidence?.status === 'rejected' ? entry.steerEvidence.message ?? null : null,
      attachmentCount,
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
