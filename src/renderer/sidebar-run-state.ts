import type { BackgroundWork } from '@shared/background-work'
import type { SessionMeta } from './env'
import { backgroundWorkStatus } from './background-work-status'
import { SIDEBAR_CONVERSATION_COPY, SIDEBAR_RUN_COPY, SIDEBAR_SESSION_COPY } from './constants/sidebar-copy'

/**
 * The sidebar only claims a run phase when a durable signal names it. There is no
 * thinking or compaction signal in the catalog, so those never appear here.
 */
export type SidebarRunState = 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'interrupted'

export interface SidebarRunPresentation {
  /** The row earns a second line: a run in flight, a just-finished run, or an unread result. */
  live: boolean
  state?: SidebarRunState
  label?: string
  hint?: string
  /** The plain-language result of a settled non-success, for the single line. */
  outcome?: string
  /** True only while the run is visibly advancing; a still waiting row never drifts. */
  motion?: boolean
}

type RunOutcome = NonNullable<SessionMeta['lastRunOutcome']>

export function isTerminalRunState(state: SidebarRunState | undefined): boolean {
  return state === 'failed' || state === 'cancelled' || state === 'interrupted'
}

function outcomePresentation(outcome: RunOutcome | undefined, unread: boolean): SidebarRunPresentation {
  if (outcome === 'failed' || outcome === 'cancelled' || outcome === 'interrupted') {
    return { live: false, state: outcome, outcome: SIDEBAR_RUN_COPY.outcomes[outcome] }
  }
  if (outcome !== 'completed') return { live: false }
  // Unread is evidence that a result needs review, never evidence of success on its own.
  return unread
    ? { live: true, state: 'completed', label: SIDEBAR_RUN_COPY.completed }
    : { live: false, state: 'completed' }
}

export function sessionRunPresentation({
  running,
  waitingForAnswer,
  backgroundWork,
  lastRunOutcome,
  unread = false
}: {
  running: boolean
  waitingForAnswer: boolean
  backgroundWork?: BackgroundWork
  lastRunOutcome?: RunOutcome
  unread?: boolean
}): SidebarRunPresentation {
  // Waiting on the reader outranks liveness: the turn cannot advance on its own, so it
  // keeps the compact history row instead of a second line with drifting effects.
  if (waitingForAnswer) return { live: false, state: 'waiting' }
  if (running) {
    const background = backgroundWorkStatus(backgroundWork)
    if (background?.waiting) {
      return { live: true, state: 'waiting', label: background.label, hint: background.hint }
    }
    if (background) {
      return { live: true, state: 'running', label: background.label, hint: background.hint, motion: true }
    }
    return { live: true, state: 'running', label: SIDEBAR_SESSION_COPY.running, motion: true }
  }
  return outcomePresentation(lastRunOutcome, unread)
}

export function conversationRunPresentation({
  activeRun,
  waitingForAnswer,
  backgroundWork,
  lastRunOutcome,
  unread = false,
  blocked = false
}: {
  activeRun: boolean
  waitingForAnswer: boolean
  backgroundWork?: BackgroundWork
  lastRunOutcome?: RunOutcome
  unread?: boolean
  /** Deletion, an unaccepted fork, or an unresolved delivery that no live run can settle. */
  blocked?: boolean
}): SidebarRunPresentation {
  // A durable block outranks liveness, exactly as the activity list groups it. The row
  // keeps its own attention text; no green result and no motion may be invented here.
  if (blocked) return { live: false }
  if (waitingForAnswer) return { live: false, state: 'waiting' }
  if (activeRun) {
    return { live: true, state: 'running', label: SIDEBAR_CONVERSATION_COPY.running, motion: true }
  }
  // A foreground turn can settle while Pi keeps its background command running; the
  // conversation still owns live work until the task result arrives.
  const background = backgroundWorkStatus(backgroundWork)
  if (background?.waiting) {
    return { live: true, state: 'waiting', label: background.label, hint: background.hint }
  }
  if (background) {
    return { live: true, state: 'running', label: background.label, hint: background.hint, motion: true }
  }
  return outcomePresentation(lastRunOutcome, unread)
}

export type RunSettlePhase = 'idle' | 'awaiting' | 'settling'
export type RunKey = string | number

export interface RunSettleInput {
  /** A run this row showed as advancing; waiting or paused work never counts. */
  running: boolean
  completed: boolean
  terminal: boolean
  /** A durable wait or block: the row must stay still and must not hold a run shape. */
  paused: boolean
  runKey?: RunKey
}

export interface RunSettleMemory {
  phase: RunSettlePhase
  observedRunning: boolean
  observedKey?: RunKey
}

/** One short shape hold covers a run ending and its result arriving in separate updates. */
export const RUN_SETTLE_MS = 1400

function idle(input: RunSettleInput): RunSettleMemory {
  return { phase: 'idle', observedRunning: false, observedKey: input.runKey }
}

/**
 * Projects only an observed running -> completed transition of the same turn. A mount
 * that is already completed never replays, a stale result from another turn never
 * projects, and a failure or re-run drops any success that was still on screen.
 */
export function settleRunStep(memory: RunSettleMemory, input: RunSettleInput): RunSettleMemory {
  if (input.paused || input.terminal) return idle(input)
  if (input.running) return { phase: 'idle', observedRunning: true, observedKey: input.runKey }
  const sameTurn = memory.observedRunning && memory.observedKey === input.runKey
  // The result lags the run end: keep the row's shape until it arrives.
  if (!input.completed) {
    return sameTurn
      ? { phase: 'awaiting', observedRunning: true, observedKey: input.runKey }
      : idle(input)
  }
  return sameTurn
    ? { phase: 'settling', observedRunning: false, observedKey: input.runKey }
    : idle(input)
}
