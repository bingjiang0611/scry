import { createHash } from 'node:crypto'
import type { ProviderId } from '../shared/provider'
import type { TraceEvent } from '../shared/trace'
import { classifyError } from './error-classify'
import { hasProviderResumeFailureCode } from './providers/provider-resume-failure'

/**
 * C4: a conversation whose native session is gone cannot be resumed, and the user's message was
 * never delivered. Instead of asking for another confirmation, the host opens a fresh native
 * session and hands the conversation over once — the same message the user sent, delivered once.
 */
export const RESUME_FALLBACK_STAGE = 'runtime:provider_resume_fallback'

/** The App shows this next to the turn that re-opened the session. */
export const RESUME_FALLBACK_NOTE = '已用新会话继续：原生会话无法续接，历史已按增量交接。'

/** Why the binding that could not be resumed is retired: it must never be resumed again. */
export const RESUME_FALLBACK_RETIRED = '原生会话无法续接；已在新会话中按增量交接继续'

export interface ResumeFallbackDecision {
  fallback: boolean
  reason: string
}

/**
 * Only a failure the classifier names as a resume failure is retried. Auth, quota, network and CLI
 * failures would fail the same way in a new session, so they stay failures instead of consuming a
 * second session and a full handoff.
 */
export function decideResumeFallback(input: {
  providerId: ProviderId
  /** Null when the turn started fresh; there is nothing to fail to resume then. */
  resumeSessionId: string | null
  /** True when this turn is already the fallback; it retries at most once. */
  alreadyFallback: boolean
  detail: string | undefined
}): ResumeFallbackDecision {
  const reason = (input.detail ?? '').trim()
  if (!input.resumeSessionId || input.alreadyFallback || !reason) return { fallback: false, reason }
  // The Provider's fixed code is the decision. Classification still supplies the user-facing hint,
  // but prose that merely looks like a resume failure no longer buys a second session.
  const classified = classifyError(reason, input.providerId)
  return { fallback: hasProviderResumeFailureCode(reason) && classified.category === 'resume', reason }
}

/**
 * Derived from the original command, so a replay of the same failure submits one fallback. The id
 * stays inside the shared command-id charset and its 128-character limit.
 */
export function resumeFallbackCommandId(commandId: string): string {
  const digest = createHash('sha256').update(commandId).digest('hex').slice(0, 16)
  const suffix = `:resume-fallback:${digest}`
  return `${commandId.slice(0, Math.min(100, 128 - suffix.length))}${suffix}`
}

/**
 * The fact the App reads to say the conversation continued in a new session, with how much history
 * the new one was given. It is recorded on the run that carries the answer, not on the one that failed.
 */
export function resumeFallbackEvent(input: {
  id: string
  runId: string
  at: string
  fromNativeSessionId: string
  handedItems: number
  coveredThroughOrdinal: number
}): TraceEvent {
  return {
    id: input.id,
    runId: input.runId,
    ts: input.at,
    kind: 'harness',
    stage: RESUME_FALLBACK_STAGE,
    text: RESUME_FALLBACK_NOTE,
    runtimeMetadata: {
      fromNativeSessionId: input.fromNativeSessionId,
      handedItems: input.handedItems,
      coveredThroughOrdinal: input.coveredThroughOrdinal
    }
  }
}
