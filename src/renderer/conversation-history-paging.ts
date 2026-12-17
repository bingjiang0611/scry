import type { ConversationPage } from '@shared/conversation-api'

const ordered = (turns: ConversationPage['turns']): ConversationPage['turns'] =>
  [...turns].sort((a, b) => a.ordinal - b.ordinal)

function withCursor(page: ConversationPage, turns: ConversationPage['turns'], cursor: number | undefined): ConversationPage {
  const { nextBeforeOrdinal: _discard, ...rest } = page
  return { ...rest, turns, ...(cursor !== undefined ? { nextBeforeOrdinal: cursor } : {}) }
}

/** Keeps loaded older pages when the newest page refreshes. */
export function mergeLatestConversationPage(previous: ConversationPage | undefined, latest: ConversationPage): ConversationPage {
  if (!previous) return latest
  if (latest.summary.deletion || latest.turns.length === 0) return latest
  const first = latest.turns[0].ordinal
  const seen = new Set(latest.turns.map(turn => turn.runId))
  const retained = previous.turns.filter(turn => !seen.has(turn.runId) && turn.ordinal < first)
  // The cursor counts readable turns, not ordinal values: discarded turns keep their ordinal
  // but take no room. Keep the server's cursor instead of deriving one from an ordinal.
  const cursor = retained.length > 0 ? previous.nextBeforeOrdinal : latest.nextBeforeOrdinal
  return withCursor(latest, ordered([...retained, ...latest.turns]), cursor)
}

/** Prepends one older page to the turns already loaded. */
export function mergeOlderConversationPage(page: ConversationPage, older: ConversationPage): ConversationPage {
  const seen = new Set(page.turns.map(turn => turn.runId))
  const prepended = older.turns.filter(turn => !seen.has(turn.runId))
  return withCursor(page, ordered([...prepended, ...page.turns]), older.nextBeforeOrdinal)
}
