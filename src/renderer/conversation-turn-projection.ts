import type { ConversationPage, ConversationSummary } from '@shared/conversation-api'
import type { ActiveRun } from '@shared/trace'
import type { Turn } from './format'

type ConversationOwner = Pick<ConversationSummary, 'id' | 'cwd'>

/** A promoted or delegated command carries the host's ledger ID. Only the
 * matching pending turn on this page can name its App trace and questions. */
export function conversationTraceRunId(page: ConversationPage | undefined, owner: ConversationOwner): string | undefined {
  if (!page || page.summary.id !== owner.id || page.summary.cwd !== owner.cwd ||
      (page.projection && page.projection.sessionKey !== owner.id) || page.summary.archivedAt || page.summary.deletion) return
  const active = page.summary.activeRunId
  if (!active) return
  const matches = page.turns.filter(turn => turn.delivery.status === 'pending' &&
    (turn.runId === active || turn.commandId === active))
  return matches.length === 1 ? matches[0].runId : undefined
}

export function conversationLiveRun(
  owner: ConversationOwner, traceRunId: string | undefined, run: ActiveRun | undefined
): ActiveRun | undefined {
  if (!traceRunId || !run || run.runId !== traceRunId || run.conversationId !== owner.id ||
      (run.cwd !== undefined && run.cwd !== owner.cwd)) return
  return run
}

export function canAnswerConversationQuestion(
  live: ActiveRun | undefined, response: { runId: string; questionId: string }
): boolean {
  return Boolean(live && !live.done && !live.providerSettled && live.runId === response.runId &&
    live.pendingQuestions?.some(question => question.runId === response.runId && question.questionId === response.questionId))
}

export function unconfirmedDeliveryReason(turn: ConversationPage['turns'][number]): string | undefined {
  if (turn.delivery.status === 'unknown') return turn.delivery.reason
  if (turn.delivery.status !== 'imported') return undefined
  return turn.uncertainReason
}

function submittedText(turn: ConversationPage['turns'][number], live?: ActiveRun, pending?: { commandId: string; prompt: string }): string {
  if (turn.delegationNotice) return ''
  if (live?.userText) return live.userText
  if (!live && turn.history) return turn.history.userText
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
      const userText = submittedText(turn, liveHistory, pending)
      return [{ ...history, userText, runId: turn.runId, ordinal: turn.ordinal, done: history.done === true,
        providerId: turn.providerId, cwd, ...(delivery ? { delivery } : {}) }]
    }
    if (!running) return []
    return [{ runId: turn.runId, ordinal: turn.ordinal, providerId: turn.providerId, cwd,
      userText: submittedText(turn, undefined, pending), items: [], done: false }]
  })
}

/** Turns whose record cannot be shown; the running turn is never one of them. */
export function missingConversationTurns(pageTurns: ConversationPage['turns'], activeRunId: string | undefined,
  live: ActiveRun | undefined): ConversationPage['turns'] {
  return pageTurns.filter(turn => !turn.history && live?.runId !== turn.runId && turn.runId !== activeRunId)
}
