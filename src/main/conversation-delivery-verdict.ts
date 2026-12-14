import type { AgentTurnRecord } from '../shared/turn-record'

/**
 * The one place a Scry turn's delivery state is decided.
 *
 * A completed run and an archived body are two facts, not one. Plan B (ADR 014) accepts a turn when
 * its run reached a normal end and the native session id is known, even if the archive never produced
 * an attributable input receipt. The turn then counts as `accepted` and keeps `archived: false`, so a
 * later handoff can name the content gap instead of pretending the text was read. A run that never
 * ended normally, or whose native session id is unknown, stays unresolved: it is never accepted and
 * is never retried automatically.
 *
 * Normal send, terminal writeback and startup recovery all call this function. None of them keeps its
 * own `if/else` about what the evidence proves.
 */
export type RunLifecycleEvidence = 'settled' | 'cancelled' | 'failed' | 'active' | 'absent'

export interface TurnDeliveryEvidence {
  /** The orchestration run's lifecycle, or `absent` when the host can no longer find the run. */
  runLifecycle: RunLifecycleEvidence
  /**
   * True only when the host can prove the input never reached the Provider runner. A missing receipt
   * is not proof: it may have been written before the evidence was lost.
   */
  provenNotSent?: boolean
  /** An attributable receipt the Provider adapter produced. */
  receipt?: {
    status: 'accepted' | 'not_sent' | 'unknown'
    reason?: string
    nativeSessionId?: string
  }
  /** Whether the authoritative archive (and therefore the body) exists for this turn. */
  archive: boolean
  /** The native id proven by the receipt, the run's bound session or the conversation binding. */
  nativeSessionId?: string | null
  /** The captured run outcome; `completed` is the default a settled run reports. */
  outcome?: AgentTurnRecord['status']
  /** Why an unresolved attempt is unresolved, when the run itself names a reason. */
  reason?: string
}

export type TurnDeliveryVerdict =
  | { status: 'pending' }
  | { status: 'not_sent'; reason: string }
  | { status: 'unknown'; reason: string }
  | {
      status: 'accepted'
      nativeSessionId: string
      /** False means accepted but not archived: the turn exists, its body does not. */
      archived: boolean
      outcome: AgentTurnRecord['status']
    }

export function classifyTurnDelivery(evidence: TurnDeliveryEvidence): TurnDeliveryVerdict {
  const receipt = evidence.receipt
  const accepted = (nativeSessionId: string): TurnDeliveryVerdict => ({
    status: 'accepted',
    nativeSessionId,
    archived: evidence.archive,
    outcome: evidence.outcome ?? 'completed'
  })
  if (receipt?.status === 'accepted') {
    const nativeSessionId = receipt.nativeSessionId ?? evidence.nativeSessionId ?? undefined
    // An acceptance claim without a session cannot be attributed; keep it unresolved.
    if (!nativeSessionId) return { status: 'unknown', reason: 'accepted_receipt_without_native_session' }
    return accepted(nativeSessionId)
  }
  if (receipt?.status === 'not_sent' || evidence.provenNotSent) {
    return { status: 'not_sent', reason: receipt?.reason ?? evidence.reason ?? 'not_sent' }
  }
  // An explicit "cannot attribute" is not a missing receipt: it is the adapter declining to claim
  // acceptance, so plan B's optimistic rule must not upgrade it.
  if (receipt?.status === 'unknown') {
    return { status: 'unknown', reason: receipt.reason ?? evidence.reason ?? 'input_receipt_unknown' }
  }
  if (evidence.runLifecycle === 'active') return { status: 'pending' }
  if (evidence.runLifecycle === 'settled') {
    // Plan B: a normal end plus a known native session id is acceptance. The body may be missing.
    if (!evidence.nativeSessionId) return { status: 'unknown', reason: 'native_session_id_unavailable' }
    return accepted(evidence.nativeSessionId)
  }
  return { status: 'unknown', reason: evidence.reason ?? 'host_restarted' }
}