import type { ProviderId } from './provider'
import type { AgentInputAttachment } from './runtime'
import type { ActiveRun, TraceEvent } from './trace'

export const HISTORY_PAGE_BUDGET = {
  first: { turns: 10, itemsWithoutTurn: 75, turnItems: 500, bytes: 1024 * 1024, rawTurns: 150 },
  older: { turns: 40, itemsWithoutTurn: 150, turnItems: 1_000, bytes: 2 * 1024 * 1024, rawTurns: 300 }
} as const

export interface HistoryPageBudget {
  turns: number
  itemsWithoutTurn: number
  turnItems: number
  bytes: number
  rawTurns: number
}

export function historyPageBudget(older: boolean): HistoryPageBudget {
  return older ? HISTORY_PAGE_BUDGET.older : HISTORY_PAGE_BUDGET.first
}

export interface LoadedSessionTurn {
  runId?: string
  /** Provider the record names for this turn; history items may carry no identity of their own. */
  providerId?: ProviderId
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
