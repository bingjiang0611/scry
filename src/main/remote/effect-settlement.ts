export type RemoteEffectOutcome = 'done' | 'retry' | 'failed'

/** The outbox transitions one control effect's answer needs, stated structurally to avoid a cycle. */
export interface EffectOutboxTransitions {
  succeed(effectId: string, leaseOwner: string, at: number): void
  retry(effectId: string, leaseOwner: string, at: number, reason: string): { delayMs?: number }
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
  outbox.fail(
    effect.effectId,
    options.leaseOwner,
    now,
    options.hasExecutor ? 'effect_failed' : `unhandled_effect_kind:${effect.kind}`
  )
}
