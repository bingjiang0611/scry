import { useCallback, useEffect, useState } from 'react'
import { REWIND_COPY } from '../constants/rollback-copy'

export interface RewindContext {
  /** The turn to discard, or null when nothing is focused. */
  runId: string | null
  /** The Provider declares a native fork boundary, which is what makes this turn a rewind target. */
  boundary: boolean
  /** The host can serve the op at all. */
  available: boolean
  busy: boolean
}

export type RewindDecision = { allowed: true } | { allowed: false; reason: string }

/**
 * G6: 倒回对话 rewrites what the conversation is. It is offered only for a finished turn on a Provider
 * that can fork the native thread at that turn, and never while a run is still going: the refusal names
 * the reason, because a silently missing entry reads as a broken feature.
 */
export function rewindDecision(context: RewindContext): RewindDecision {
  if (!context.available) return { allowed: false, reason: REWIND_COPY.unsupported }
  if (!context.runId) return { allowed: false, reason: REWIND_COPY.noRun }
  if (!context.boundary) return { allowed: false, reason: REWIND_COPY.noBoundary }
  if (context.busy) return { allowed: false, reason: REWIND_COPY.busy }
  return { allowed: true }
}

export type RewindOutcome =
  | { status: 'done' }
  | { status: 'refused'; message: string }
  /** The answer may or may not have reached the host: never retried blindly. */
  | { status: 'unknown'; message: string }

/** The host's own answer: `{ status: 'rewound' }` or `{ status: 'unavailable', reason }`. */
export function rewindOutcome(answer: unknown): RewindOutcome {
  const value = (answer ?? {}) as { status?: unknown; reason?: unknown }
  if (value.status === 'rewound') return { status: 'done' }
  if (value.status === 'unavailable') {
    const reason = typeof value.reason === 'string' && value.reason.length > 0 ? value.reason : 'unknown'
    return { status: 'refused', message: REWIND_COPY.refused(reason) }
  }
  return { status: 'unknown', message: REWIND_COPY.unknown }
}

export type RewindRunState =
  | { phase: 'idle' }
  | { phase: 'confirm'; runId: string }
  | { phase: 'working'; runId: string }
  | { phase: 'done'; runId: string }
  | { phase: 'refused'; runId: string; message: string }
  | { phase: 'unknown'; runId: string; message: string }

export interface RewindRunActions {
  state: RewindRunState
  decision: RewindDecision
  ask: () => void
  cancel: () => void
  confirm: () => void
}

/**
 * The confirm always names the run whose button was pressed. Clicking another turn while the dialog is
 * open must not move the rewind to it: the user agreed to discard one specific turn.
 */
export function useRewindRun(context: RewindContext): RewindRunActions {
  const [stored, setStored] = useState<RewindRunState>({ phase: 'idle' })
  const runId = context.runId
  useEffect(() => {
    setStored((current) => (current.phase === 'idle' || current.runId === runId ? current : { phase: 'idle' }))
  }, [runId])
  const decision = rewindDecision(context)
  const ask = useCallback(() => { if (runId) setStored({ phase: 'confirm', runId }) }, [runId])
  const cancel = useCallback(() => setStored({ phase: 'idle' }), [])
  const confirm = useCallback(() => {
    if (stored.phase !== 'confirm') return
    const target = stored.runId
    setStored({ phase: 'working', runId: target })
    void window.scry.rewindRun(target).then(
      (answer) => {
        const outcome = rewindOutcome(answer)
        setStored(outcome.status === 'done'
          ? { phase: 'done', runId: target }
          : outcome.status === 'refused'
            ? { phase: 'refused', runId: target, message: outcome.message }
            : { phase: 'unknown', runId: target, message: outcome.message })
      },
      () => setStored({ phase: 'unknown', runId: target, message: REWIND_COPY.unknown })
    )
  }, [stored])
  const state = stored.phase === 'idle' || stored.runId === runId ? stored : { phase: 'idle' as const }
  return { state, decision, ask, cancel, confirm }
}