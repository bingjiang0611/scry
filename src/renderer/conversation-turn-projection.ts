import type { ConversationPage } from '@shared/conversation-api'
import type { ActiveRun } from '@shared/trace'
import type { Turn } from './format'

export function unconfirmedDeliveryReason(turn: ConversationPage['turns'][number]): string | undefined {
  if (turn.delivery.status === 'unknown') return turn.delivery.reason
  if (turn.delivery.status !== 'imported') return undefined
  return turn.uncertainReason
}

function submittedText(turn: ConversationPage['turns'][number], pending?: { commandId: string; prompt: string }): string {
  if (turn.submittedPrompt) return turn.submittedPrompt
  if (pending && pending.commandId === turn.commandId) return pending.prompt
  return ''
}

/**
 * Timeline turns of one conversation page.
 *
 * A settled turn shows its archived history. The running turn shows its live stream. The
 * running turn whose live stream has not answered yet (still connecting, or paused because
 * the window is hidden) is still a running turn: it is shown as one, with the prompt stored
 * on the turn, or the local receipt if the page has not caught up. It is never treated as a
 * missing record. Treating it as missing made a side chat's first send read as "send result
 * not confirmed" for the whole run.
 */
export function projectConversationTurns({ pageTurns, activeRunId, live, cwd, pending }: {
  pageTurns: ConversationPage['turns']
  activeRunId: string | undefined
  live: ActiveRun | undefined
  cwd: string
  /** Local receipt, used only until the page carries the turn's own submitted prompt. */
  pending?: { commandId: string; prompt: string }
}): Turn[] {
  return pageTurns.flatMap((turn): Turn[] => {
    const running = activeRunId === turn.runId
    const liveHistory = running && live?.runId === turn.runId ? live : undefined
    const history = liveHistory ?? turn.history
    if (history) {
      const reason = unconfirmedDeliveryReason(turn)
      const delivery = reason === undefined ? undefined : { status: 'unknown' as const, reason }
      const userText = liveHistory && !liveHistory.userText
        ? submittedText(turn, pending) || liveHistory.userText
        : history.userText
      return [{ ...history, userText, runId: turn.runId, ordinal: turn.ordinal, done: history.done === true,
        providerId: turn.providerId, cwd, ...(delivery ? { delivery } : {}) }]
    }
    if (!running) return []
    return [{ runId: turn.runId, ordinal: turn.ordinal, providerId: turn.providerId, cwd,
      userText: submittedText(turn, pending), items: [], done: false }]
  })
}

/** Turns whose record cannot be shown; the running turn is never one of them. */
export function missingConversationTurns(pageTurns: ConversationPage['turns'], activeRunId: string | undefined,
  live: ActiveRun | undefined): ConversationPage['turns'] {
  return pageTurns.filter(turn => !turn.history && live?.runId !== turn.runId && turn.runId !== activeRunId)
}
