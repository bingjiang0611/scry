import type { ConversationLedger } from './conversation-store'
import { requireValue } from './conversation-store'
import type { Conversation } from '../shared/conversation'

/**
 * G6: 倒回对话 keeps the discarded turns as the audit record and marks them, so every reader — the
 * Mac list, the handoff and the device pages — skips them without each one knowing about rewind.
 *
 * The mark is written once per run and is idempotent: a retried rewind that already marked the turn
 * does not bump the revision again, which would wake every subscriber for nothing.
 */
export async function markConversationTurnsDiscarded(
  ledger: ConversationLedger,
  input: { id: string; runIds: ReadonlySet<string>; at: number }
): Promise<{ marked: number }> {
  return ledger.admission.run('ownership', async () => {
    const conversation = await ledger.required(input.id)
    let marked = 0
    for (const turn of conversation.turns) {
      if (!input.runIds.has(turn.runId) || turn.discardedAt !== undefined) continue
      turn.discardedAt = input.at
      marked += 1
    }
    if (marked === 0) return { marked: 0 }
    conversation.revision++
    const checked = ledger.checked(conversation)
    await ledger.persist(checked)
    return { marked }
  })
}

/** The discarded run ids, in the order the conversation holds them. */
export function discardedRunIdsOf(conversation: Conversation, ordinal: number): Set<string> {
  return new Set(conversation.turns.filter((turn) => turn.ordinal >= ordinal).map((turn) => turn.runId))
}

/** Imported turns have no run of their own; a rewind never names them. */
export function assertDiscardable(target: Conversation | null, runId: string): void {
  requireValue(target !== null, '找不到对话，无法倒回')
  requireValue(target.turns.some((turn) => turn.runId === runId), '倒回目标不属于该对话')
}