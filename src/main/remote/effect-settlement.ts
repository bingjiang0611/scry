export type RemoteEffectOutcome = 'done' | 'retry' | 'defer' | 'failed'

/** Delay before a recoverable effect whose store is unavailable may be claimed again. */
export const RECOVERABLE_EFFECT_DEFER_MS = 5_000

/** The outbox transitions one control effect's answer needs, stated structurally to avoid a cycle. */
export interface EffectOutboxTransitions {
  succeed(effectId: string, leaseOwner: string, at: number): void
  retry(effectId: string, leaseOwner: string, at: number, reason: string): { delayMs?: number }
  defer(effectId: string, leaseOwner: string, reason: string, at: number, delayMs: number): boolean
  fail(effectId: string, leaseOwner: string, at: number, reason: string): void
}

/**
 * One control effect's answer becomes an outbox transition. Kept beside the dispatcher because a retry
 * carries its own delay: the row stays claimed until the backoff runs, and nothing else may pick it up.
 */
export function settleEffectRow(
  outbox: EffectOutboxTransitions,
  effect: { effectId: string; kind: string },
  outcome: RemoteEffectOutcome,
  options: { leaseOwner: string; hasExecutor: boolean; scheduleRetry: (delayMs: number) => void }
): void {
  const now = Date.now()
  if (outcome === 'done') {
    outbox.succeed(effect.effectId, options.leaseOwner, now)
    return
  }
  if (outcome === 'retry') {
    const retried = outbox.retry(effect.effectId, options.leaseOwner, now, 'effect_retry')
    if (retried.delayMs !== undefined) options.scheduleRetry(retried.delayMs)
    return
  }
  if (outcome === 'defer') {
    // A deferred recoverable state keeps its attempt budget: it waits for the fenced store to heal
    // instead of burning retries or blocking its queue with a busy loop.
    const deferred = outbox.defer(effect.effectId, options.leaseOwner, 'effect_recoverable', now, RECOVERABLE_EFFECT_DEFER_MS)
    if (deferred) options.scheduleRetry(RECOVERABLE_EFFECT_DEFER_MS)
    return
  }
  outbox.fail(
    effect.effectId,
    options.leaseOwner,
    now,
    options.hasExecutor ? 'effect_failed' : `unhandled_effect_kind:${effect.kind}`
  )
}
