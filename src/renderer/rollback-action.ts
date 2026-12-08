import { ROLLBACK_COPY } from './constants/rollback-copy'

export interface RollbackContext {
  /** The run to roll back, or null when nothing is focused. */
  runId: string | null
  /**
   * Whether the host has a checkpoint. `unknown` is allowed on purpose: the App does not always have
   * the projection row, and the host refuses with `checkpoint_missing` — a reason beats a dead button.
   */
  hasCheckpoint: boolean | 'unknown'
  /** The host can serve the op at all (the App is talking to a daemon that knows it). */
  available: boolean
  busy: boolean
}

export type RollbackDecision =
  | { allowed: true }
  | { allowed: false; reason: string }

/**
 * D5: rolling back rewrites the worktree, so the entry only offers what the host can actually do.
 * A missing checkpoint is refused here with the reason the user needs, not silently disabled.
 */
export function rollbackDecision(context: RollbackContext): RollbackDecision {
  if (!context.available) return { allowed: false, reason: ROLLBACK_COPY.unavailable }
  if (!context.runId) return { allowed: false, reason: ROLLBACK_COPY.noRun }
  if (context.hasCheckpoint === false) return { allowed: false, reason: ROLLBACK_COPY.noCheckpoint }
  if (context.busy) return { allowed: false, reason: ROLLBACK_COPY.busy }
  return { allowed: true }
}

/**
 * D5: what the host's `agent:runCheckpoint` answer means for the entry. Only the two reasons that
 * describe this run's own checkpoint become "no checkpoint"; every other reason (unmanaged worktree,
 * host unavailable, unknown run) stays `unknown`, so the entry keeps working and the host's refusal
 * on press carries the reason instead of a dead button.
 */
export function checkpointSupport(answer: unknown): boolean | 'unknown' {
  const value = (answer ?? {}) as { available?: unknown; reason?: unknown }
  if (value.available === true) return true
  if (value.available !== false) return 'unknown'
  return value.reason === 'checkpoint_missing' || value.reason === 'checkpoint_already_rolled_back'
    ? false
    : 'unknown'
}

export type RollbackOutcome =
  | { status: 'done' }
  | { status: 'refused'; message: string }
  /** The send failed in a way that may or may not have reached the host: never retried blindly. */
  | { status: 'unknown'; message: string }

/**
 * What to tell the user after the host answered, or after the call failed without a clear answer.
 * The host's own restore result is `{ status: 'restored' }` or `{ status: 'unavailable', reason }`;
 * anything else means we do not know whether the worktree was rewritten, and must say so.
 */
export function rollbackOutcome(answer: unknown): RollbackOutcome {
  const value = (answer ?? {}) as { status?: unknown; reason?: unknown }
  if (value.status === 'restored') return { status: 'done' }
  if (value.status === 'unavailable') {
    const reason = typeof value.reason === 'string' && value.reason.length > 0 ? value.reason : 'unknown'
    return { status: 'refused', message: ROLLBACK_COPY.refused(reason) }
  }
  return { status: 'unknown', message: ROLLBACK_COPY.unknown }
}
