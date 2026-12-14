import type { AgentSteerResult } from '../../shared/runtime'

/**
 * D2: one entry point chooses how a message reaches the session. The modes build on what already
 * exists — the durable queue (D1), the live steer control (C2) and the stop path — so a caller
 * states an intent instead of re-implementing the delivery rules.
 *
 * - `auto`: the agent-send default. Idle target starts now, a running target that can steer is
 *   steered, everything else queues. `immediate`/`queue`/`steer`/`restart` stay explicit.
 * - `immediate`: try to dispatch now; the authority requeues when the session is busy.
 * - `queue`: wait behind the live run and dispatch when it settles.
 * - `steer`: deliver into the run that is already streaming (native steer only).
 * - `restart`: stop the live run, then queue the message behind its terminal state.
 */
export type DispatchMode = 'auto' | 'immediate' | 'queue' | 'steer' | 'restart'

export const DISPATCH_MODES: ReadonlySet<DispatchMode> = new Set(['auto', 'immediate', 'queue', 'steer', 'restart'])

export type ClaimMode = 'immediate' | 'queued'

/**
 * W32-A: a send carries the envelope hop it will hand to the target run: a user-started message is
 * 0 and each agent forward adds 1. The submit closure owns the payload, so the count travels with
 * the message instead of being re-derived at the destination.
 */
export function nextHop(hop: number): number {
  return Number.isSafeInteger(hop) && hop >= 0 ? hop + 1 : 1
}

/**
 * D2: the claim mode a send states. `undefined` keeps the caller's default, and an unknown value is
 * `invalid` rather than a guess: a queue claim is a promise about dispatch order.
 */
export function claimModeOf(mode: unknown): ClaimMode | 'invalid' | undefined {
  if (mode === undefined) return undefined
  return mode === 'queue' ? 'queued' : mode === 'immediate' ? 'immediate' : 'invalid'
}

export function isDispatchMode(value: unknown): value is DispatchMode {
  return typeof value === 'string' && DISPATCH_MODES.has(value as DispatchMode)
}

/** The receipt a submit returns; `runId` is the only field every caller has. */
export interface DispatchSubmitReceipt {
  runId: string
}

export interface DispatchDeps<T extends DispatchSubmitReceipt = DispatchSubmitReceipt> {
  /** Submits with the D1 claim mode; returns the receipt the host recorded. */
  submit: (claimMode: 'immediate' | 'queued') => Promise<T>
  /** The live run this message is aimed at, when the caller named one. */
  liveRunId: () => string | undefined
  steer: (runId: string) => Promise<AgentSteerResult>
  /** Requests the stop of the live run; true when a stop was registered. */
  stop: (runId: string) => boolean
  /**
   * A's P2: whether this caller may stop that run at all. `restart` shares the rule with
   * `scry_session_interrupt`; without it a granted send would be a second door to stop authority.
   */
  canStop?: (runId: string) => boolean
  /** `auto` only: the target session has no live run, so the message can start now. */
  targetIdle?: () => boolean
  /** `auto` only: the live run accepts native steer instead of waiting in the queue. */
  steerSupported?: () => boolean
}

export type DispatchResult<T extends DispatchSubmitReceipt = DispatchSubmitReceipt> =
  /** `receipt` is the submit's own answer, so the caller keeps its status, seq and binding. */
  | { status: 'submitted'; runId: string; mode: DispatchMode; receipt: T }
  /** The live run's own steer evidence travels back unchanged; the caller reports it verbatim. */
  | { status: 'steered'; steer: AgentSteerResult }
  | { status: 'stopped_and_queued'; runId: string; stoppedRunId: string }
  | { status: 'rejected'; reason: string; message: string }

export async function dispatchMessage<T extends DispatchSubmitReceipt>(
  mode: DispatchMode,
  deps: DispatchDeps<T>
): Promise<DispatchResult<T>> {
  // W32-A: `auto` is the only mode that asks the target first. An idle target starts immediately;
  // a busy target is steered only when the Provider can take it, and queues otherwise. Ordering
  // matters: asking `liveRunId` first would queue a message into a session that is actually idle.
  if (mode === 'auto') {
    if (deps.targetIdle?.() ?? false) {
      const receipt = await deps.submit('immediate')
      return { status: 'submitted', runId: receipt.runId, mode, receipt }
    }
    const runId = deps.liveRunId()
    if (runId && (deps.steerSupported?.() ?? false)) {
      const steer = await deps.steer(runId)
      // `unavailable` means the text never reached the run, so the queue is still open and the
      // message waits there instead of failing the send.
      if (steer.status !== 'unavailable') return { status: 'steered', steer }
    }
    const receipt = await deps.submit('queued')
    return { status: 'submitted', runId: receipt.runId, mode, receipt }
  }
  if (mode === 'immediate') {
    const receipt = await deps.submit('immediate')
    return { status: 'submitted', runId: receipt.runId, mode, receipt }
  }
  if (mode === 'queue') {
    const receipt = await deps.submit('queued')
    return { status: 'submitted', runId: receipt.runId, mode, receipt }
  }
  if (mode === 'steer') {
    const runId = deps.liveRunId()
    if (!runId) return { status: 'rejected', reason: 'no_live_run', message: '当前没有可插话的运行' }
    // C2/D2: the live run's own answer travels back unchanged. Dispatch only refuses when there is no
    // run to steer: `restarted` still waits for the next turn, and `unknown` may already have been
    // delivered, so neither may be reported as a rejection that invites a resend.
    return { status: 'steered', steer: await deps.steer(runId) }
  }
  const stoppedRunId = deps.liveRunId()
  if (!stoppedRunId) return { status: 'rejected', reason: 'no_live_run', message: '当前没有可重启的运行' }
  const mayStop = deps.canStop ? deps.canStop(stoppedRunId) : true
  if (mayStop && !deps.stop(stoppedRunId)) return { status: 'rejected', reason: 'stop_rejected', message: '停止请求被拒绝，未重启' }
  // The queued submit is released by the terminal transition, so the message cannot overtake
  // the run it replaces.
  const receipt = await deps.submit('queued')
  // A restart that may not stop the live run degrades to a plain queue: the text still arrives
  // after that turn, and the reply must not claim a stop that never happened.
  if (!mayStop) return { status: 'submitted', runId: receipt.runId, mode, receipt }
  return { status: 'stopped_and_queued', runId: receipt.runId, stoppedRunId }
}
