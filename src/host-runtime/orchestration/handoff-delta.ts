import { DEFAULT_HANDOFF_TOKEN_CAP, MAX_HANDOFF_BYTES, handoffBudget } from '../../main/conversation-handoff-budget'

/**
 * F: incremental handoff. A Provider session records the highest conversation ordinal it has already
 * been given; when the session is replaced (another Provider, or a native resume that failed) only the
 * turns after that cursor are handed over. Without the cursor the whole visible history is sent —
 * which is the old behaviour, and still correct, just larger.
 *
 * The planner is pure: it decides what would be handed over and what the new cursor would be. Reading
 * the cursor and writing it back are the caller's job, so the decision is testable without a store.
 */
export interface HandoffTurn {
  ordinal: number
  /** The bytes this turn costs in the handoff wire form, measured by the caller. */
  bytes: number
}

export interface HandoffDeltaInput {
  /** Highest ordinal the target session already holds, or null when it holds nothing. */
  syncedThrough: number | null
  /** Visible turns in conversation order. */
  turns: readonly HandoffTurn[]
  /** Bytes the handoff envelope adds (coverage note, separators). */
  envelopeBytes: number
  /** Budget when the caller has a real one; defaults to the shared handoff budget. */
  budgetBytes?: number
}

export interface HandoffDelta {
  /** Turns to inject, in order. */
  selected: HandoffTurn[]
  /** Turns in range that the budget could not hold. */
  omitted: HandoffTurn[]
  /** The cursor to record once the handoff is committed, or null when nothing was sent. */
  nextSyncedThrough: number | null
  /** Why the range was cut short, for the event that records the coverage. */
  truncation: 'none' | 'budget'
  /** The ordinal the delta starts after; 0 means "from the beginning". */
  fromOrdinal: number
}

export function planHandoffDelta(input: HandoffDeltaInput): HandoffDelta {
  const synced = input.syncedThrough === null ? 0 : Math.max(0, input.syncedThrough)
  const inRange = input.turns.filter((turn) => turn.ordinal > synced).sort((left, right) => left.ordinal - right.ordinal)
  const budget = input.budgetBytes ?? Math.min(DEFAULT_HANDOFF_TOKEN_CAP, MAX_HANDOFF_BYTES)
  const available = Math.max(0, budget - input.envelopeBytes)
  const selected: HandoffTurn[] = []
  let used = 0
  for (const turn of inRange) {
    if (used + turn.bytes > available) break
    selected.push(turn)
    used += turn.bytes
  }
  // Newest-first ordering is not used here on purpose: an incremental handoff must stay in order, so
  // the cut is at the first turn that does not fit and everything after it is reported as omitted.
  const selectedIds = new Set(selected.map((turn) => turn.ordinal))
  const omitted = inRange.filter((turn) => !selectedIds.has(turn.ordinal))
  return {
    selected,
    omitted,
    nextSyncedThrough: selected.length > 0 ? selected[selected.length - 1]!.ordinal : input.syncedThrough,
    truncation: omitted.length > 0 ? 'budget' : 'none',
    fromOrdinal: synced
  }
}

/** The event payload that records what a handoff covered, so a reader can tell exact from partial. */
export function handoffCoverageRecord(input: {
  sessionKey: string
  delta: HandoffDelta
  wholeHistory: boolean
}): Record<string, unknown> {
  return {
    sessionKey: input.sessionKey,
    fromOrdinal: input.delta.fromOrdinal,
    throughOrdinal: input.delta.nextSyncedThrough,
    selectedTurns: input.delta.selected.length,
    omittedTurns: input.delta.omitted.length,
    truncation: input.delta.truncation,
    wholeHistory: input.wholeHistory
  }
}

/** Budget for one handoff, from the same accounting the existing history handoff uses. */
export function handoffDeltaBudget(userText: string): number {
  return handoffBudget({ userText, attachments: [] })
}
