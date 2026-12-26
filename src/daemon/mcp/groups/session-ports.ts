import type { SessionDelegateRequest, SessionDelegateResult } from '../../../shared/session-delegation'
import type {
  AgentCallerIdentity,
  SessionMessageErrorCode,
  SessionMessageRequest,
  SessionMessageResult
} from '../../../shared/session-messaging'
import type { DelegationReadResult, DelegationWaitResult } from '../../../shared/session-delegation-delivery'
import type { FleetPortForCaller } from './fleet'

export type SessionView = 'turns' | 'activity'
export type SessionScope = 'workspace' | 'all'
export type SessionWaitUntil = 'turn_settled' | 'session_idle'

export interface SessionListQuery {
  scope: SessionScope
  /** Caller session: its cwd and root session define what `workspace` means. */
  callerSessionKey: string
  provider?: string
  status: readonly string[]
  titleContains?: string
  cursor?: string
  limit: number
}

export interface SessionListRow {
  sessionKey: string
  title: string | null
  provider: string | null
  profile: string | null
  cwd: string | null
  activeRunId: string | null
  lastRunOutcome: string | null
  pendingQuestions: number
  revSeq: number
}

export interface SessionListPage {
  sessions: readonly SessionListRow[]
  nextCursor: string | null
  total: number
}

export interface SessionReadQuery {
  /** Caller session: its cwd and root session define the same workspace frame `list` uses. */
  callerSessionKey: string
  sessionKey: string
  view: SessionView
  afterSeq?: number
  beforeSeq?: number
  limit: number
  maxCharsPerItem: number
  itemId?: string
  textOffset?: number
}

export interface SessionItemQuery {
  /** Same caller frame as `readSession`: a target outside it reads as missing. */
  callerSessionKey: string
  sessionKey: string
  itemId: string
  limit: number
}

export interface SessionReadItemRow {
  sessionKey: string
  seq: number
  ordinal: number
  author: 'user' | 'agent' | 'system' | 'unavailable'
  origin: 'local' | 'remote' | 'system' | 'agent'
  delivery: string
  outcome: string | null
  text: string
}

export interface SessionReadItem extends Omit<SessionReadItemRow, 'sessionKey'> {
  itemId: string
  textTruncated: boolean
  nextTextOffset: number | null
}

export interface SessionReadSummary {
  sessionKey: string
  title: string | null
  provider: string | null
  profile: string | null
  cwd: string | null
  activeRunId: string | null
  status: string
}

export interface SessionReadPage {
  session: SessionReadSummary
  items: readonly SessionReadItemRow[]
  nextSeq: number | null
  hasMore: boolean
}

export interface SessionWaitState {
  sessionKey: string
  runId: string | null
  state: string
  lifecycle: string
  seq: number
  activeRunId: string | null
  pendingQuestions: number
}

/**
 * The read-side port. Every call is a snapshot of the orchestration database: the tools never read
 * the workspace filesystem, never await the provider and never poll.
 */
export interface SessionToolSource {
  listSessions(query: SessionListQuery): SessionListPage
  readSession(query: SessionReadQuery): SessionReadPage | undefined
  /** One item, resolved from a `read` response's own `itemId`. */
  readItem(query: SessionItemQuery): SessionReadItemRow | undefined
  readState(sessionKey: string, callerSessionKey?: string): SessionWaitState | undefined
  /** Monotonic orchestration commit sequence the next read observes. */
  commitSeq(): number
  /** Resolves on the next orchestration commit, or when the budget/abort fires. Never polls. */
  waitForChange(timeoutMs: number, signal?: AbortSignal): Promise<void>
}

export interface SessionInterruptOutcome {
  runId: string | null
  status: 'interrupt_requested' | 'no_active_run' | 'cancelled' | 'failed' | 'settled'
  seq: number
  cancelledRunIds?: readonly string[]
  wakeCancelled?: number
}

export type SessionInterruptReply =
  | { status: 'accepted'; result: SessionInterruptOutcome }
  | { status: 'rejected'; code: SessionMessageErrorCode; message: string }

export type SessionInterruptInput =
  | {
      caller: AgentCallerIdentity
      taskId: string
      scope: 'run'
    }
  | {
      caller: AgentCallerIdentity
      sessionKey: string
      runId?: string
      reason?: string
      scope: 'run' | 'session'
    }

/**
 * A's write interface. C calls it and reports what it answered: whether a target may be messaged,
 * and whether an agent actor may issue the command at all, is decided by the orchestration core.
 */
export interface SessionMessageCommands {
  delegate?(input: { caller: AgentCallerIdentity; request: SessionDelegateRequest; signal?: AbortSignal }): Promise<SessionDelegateResult>
  send(input: { caller: AgentCallerIdentity; request: SessionMessageRequest }): Promise<SessionMessageResult>
  interrupt(input: SessionInterruptInput): Promise<SessionInterruptReply>
  readTask?(input: {
    caller: AgentCallerIdentity
    taskId: string
    maxCharsPerItem: number
    textOffset?: number
    signal?: AbortSignal
  }): Promise<DelegationReadResult | { error: { code: SessionMessageErrorCode; message: string } }>
  waitTask?(input: {
    caller: AgentCallerIdentity
    taskId: string
    timeoutMs: number
    signal?: AbortSignal
  }): Promise<DelegationWaitResult | { error: { code: SessionMessageErrorCode; message: string } }>
}

export interface SessionGroupDeps {
  requests?: (caller: string, sessionKey?: string) => unknown[]
  source: SessionToolSource
  commands: SessionMessageCommands
  /** Session-key requests with a machineId require this port. Delegated task IDs are local. */
  fleetPortForCaller?: FleetPortForCaller
  now?: () => number
}
