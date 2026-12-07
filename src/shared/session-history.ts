import type { AgentInputAttachment } from './runtime'
import type { ActiveRun, TraceEvent } from './trace'

/**
 * D6/G7: one history page is bounded by the baseline budget, and the bound differs by position.
 * The first page is the newest 10 user turns / 75 items / 1 MiB so a long session opens fast; an
 * older page carries more (40 turns / 150 items / 2 MiB) because each one is a round trip, and it
 * never reads more than 300 raw turns. `itemsPerTurn` keeps one huge turn from spending the page.
 * Every reader uses this table instead of a local constant, so Mac, desktop remote and the device
 * page the same way.
 */
export const HISTORY_PAGE_BUDGET = {
  first: { turns: 10, items: 75, itemsPerTurn: 500, bytes: 1024 * 1024, rawTurns: 40 },
  older: { turns: 40, items: 150, itemsPerTurn: 1_000, bytes: 2 * 1024 * 1024, rawTurns: 300 }
} as const

export interface HistoryPageBudget {
  turns: number
  items: number
  itemsPerTurn: number
  bytes: number
  rawTurns: number
}

/** `older` means the page continues below a cursor, not that the caller reads the newest page. */
export function historyPageBudget(older: boolean): HistoryPageBudget {
  return older ? HISTORY_PAGE_BUDGET.older : HISTORY_PAGE_BUDGET.first
}

export interface LoadedSessionTurn {
  runId?: string
  providerTurnId?: string
  forkTurnId?: string
  userText: string
  attachments?: AgentInputAttachment[]
  items: TraceEvent[]
  done?: boolean
  stopReason?: string
  error?: string
  errorHint?: string
}

export interface SessionHistoryProjection {
  sessionKey: string
  legacyBefore?: true
  activeRun: ActiveRun | null
}

export interface SessionHistoryPage {
  workspaceMissing?: true
  turns: LoadedSessionTurn[]
  offset: number
  totalTurns: number
  hasOlder: boolean
  sourceComplete?: boolean
  completeness: 'complete' | 'partial'
  projection?: SessionHistoryProjection
}
