import type { AgentInputAttachment } from './runtime'
import type { ActiveRun, TraceEvent } from './trace'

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
