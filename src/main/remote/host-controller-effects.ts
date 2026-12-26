import type { AgentQuestionResponse } from '../../shared/runtime'
import type { RemoteEffectExecutor } from './remote-dispatcher'
import { RemoteInteractionError } from './remote-interaction-broker'

/**
 * R7: the durable control effects (stop, answer) are executed by the daemon, not by the run executor.
 *
 * The queue payload is written by the orchestrator as `{ runId, questionId, answerId, answerPayload }`,
 * so reading a `response` field found nothing and every queued answer failed. A row whose answer the
 * Provider already received is `done`: the question is closed, and re-answering is not the effect's job.
 */
export function createControlEffectExecutor(deps: {
  stops: Map<string, AbortController>
  answer(runId: string, value: { answerId: string; response: AgentQuestionResponse }): unknown
  /**
   * G6: 倒回对话 must reach the Provider's own conversation, and that call is slow and fallible, so it
   * is the one control effect that answers asynchronously. Absent means this host cannot rewind
   * natively; the effect fails by name rather than pretending the discard happened.
   */
  rewindThread?(runId: string): Promise<'done' | 'retry' | 'failed'>
  /** Scheme C: delegated conversation creation and first-run completion. */
  delegateCreate?(effect: { effectId: string; payload: string; attempts: number; causationSeq?: number }): 'done' | 'retry' | 'defer' | 'failed' | Promise<'done' | 'retry' | 'defer' | 'failed'>
}): RemoteEffectExecutor {
  return (effect) => {
    if (effect.kind === 'provider.run.stop') {
      const controller = effect.runId ? deps.stops.get(effect.runId) : undefined
      controller?.abort()
      // A stop for a run that is no longer live already has its outcome; nothing to wait for.
      return 'done'
    }
    if (effect.kind === 'provider.thread.rollback') {
      if (!effect.runId || !deps.rewindThread) return 'failed'
      return deps.rewindThread(effect.runId)
    }
    if (effect.kind === 'session.delegate.create') {
      if (!deps.delegateCreate) return 'failed'
      return deps.delegateCreate(effect)
    }
    if (effect.kind !== 'question.respond') return 'failed'
    if (!effect.runId) return 'failed'
    let payload: { answerId?: unknown; answerPayload?: unknown }
    try {
      payload = JSON.parse(effect.payload) as { answerId?: unknown; answerPayload?: unknown }
    } catch {
      return 'failed'
    }
    if (typeof payload.answerId !== 'string' || !payload.answerPayload || typeof payload.answerPayload !== 'object') {
      // A payload without a usable answer cannot be retried into one.
      return 'failed'
    }
    try {
      deps.answer(effect.runId, {
        answerId: payload.answerId,
        response: payload.answerPayload as AgentQuestionResponse
      })
      return 'done'
    } catch (error) {
      // The live path, the Mac owner, or another answer already closed the question: the outcome the
      // user asked for is already true. Anything else is a real failure and must not look like success.
      if (error instanceof RemoteInteractionError && error.message === 'question_not_pending') return 'done'
      return 'failed'
    }
  }
}
