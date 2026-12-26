import { randomUUID } from 'node:crypto'
import type { RunRegistry, RunRegistryControl, RunRegistryState } from '../../main/run-registry'
import { canonicalJson, sha256Hex } from './canonical-json'
import type { EventSink } from './event-sink'
import type { Evidence } from '../../shared/turn-record-contracts'
import { LOCAL_USER_ACTOR, OrchestrationStoreError, type AgentCommandIdentity } from './types'

export function resolveIntentWithSink(options: {
  sink: EventSink
  actor: string
  clock: () => number
  checkLegacySystemReceipt: (commandId: string, actor: string) => { runId: string; seq: number } | undefined
  input: { grantScope: 'local' | 'remote'; commandId: string }
}): { runId: string; state: 'recorded' | 'dispatched' | 'settled' | 'failed' | 'cancelled' } {
  const { sink, actor, clock, checkLegacySystemReceipt, input } = options
  if (sink.isWriteIndeterminate()) {
    throw new OrchestrationStoreError('orchestration_write_indeterminate')
  }
  const mapLifecycle = (lifecycle: string | undefined) =>
    lifecycle === 'interrupted'
      ? ('cancelled' as const)
      : lifecycle === 'admitted'
        ? ('dispatched' as const)
        : ((lifecycle as 'recorded' | 'dispatched' | 'settled' | 'failed' | 'cancelled') ?? 'cancelled')

  const legacy = checkLegacySystemReceipt(input.commandId, actor)
  if (legacy) {
    return { runId: legacy.runId, state: mapLifecycle(sink.getRun(legacy.runId)?.lifecycle) }
  }
  const tombstoneRunId = randomUUID()
  const payload = { targetCommandId: input.commandId, tombstoneRunId }
  const res = sink.execute({
    type: 'run.resolve_intent',
    commandId: `resolve:${input.commandId}`,
    actor,
    scope: input.grantScope,
    at: clock(),
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  })
  if (res.kind === 'duplicate') {
    const runId = typeof res.receipt.result?.runId === 'string' ? res.receipt.result.runId : tombstoneRunId
    if (res.receipt.status === 'rejected' && res.receipt.reason === 'resolved_absent') {
      return { runId, state: 'cancelled' }
    }
    return { runId, state: mapLifecycle(sink.getRun(runId)?.lifecycle) }
  }
  return { runId: tombstoneRunId, state: 'cancelled' }
}

export function stopRunWithSink<State extends RunRegistryState, Control extends RunRegistryControl>(options: {
  sink: EventSink
  actor: string
  clock: () => number
  input: {
    grantScope: 'local' | 'remote'
    runId: string
    registry?: RunRegistry<State, Control>
    stopControl?: (control: Control) => void
    abortLive?: () => boolean
    reason?: string
    agent?: AgentCommandIdentity
    excludeSessionMessage?: boolean
    delegationTaskId?: string
    /**
     * Resolves a retry-safe command id from the final payload digest. Delegation cancels use this
     * after a recorded rejection; every other stop keeps the deterministic `stop:<runId>` id.
     */
    resolveCommandId?: (payloadSha256: string) => string
  }
}): { status: 'requested' | 'already_requested' | 'not_running' } {
  const { sink, actor, clock, input } = options
  const abort = (): boolean => {
    const stoppedIds =
      input.registry && input.stopControl
        ? sink.stopRunBypassingFence(input.runId, input.registry, input.stopControl)
        : []
    const liveAborted = input.abortLive?.() ?? false
    return stoppedIds.length > 0 || liveAborted
  }
  if (sink.isWriteIndeterminate()) return { status: abort() ? 'requested' : 'not_running' }
  const existing = sink.getRun(input.runId)
  if (existing?.stopState === 'requested') return { status: 'already_requested' }
  const payload = {
    runId: input.runId,
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.excludeSessionMessage ? { excludeSessionMessage: true } : {}),
    ...(input.delegationTaskId ? { delegationTaskId: input.delegationTaskId } : {})
  }
  const payloadSha256 = sha256Hex(canonicalJson(payload))
  const res = sink.execute({
    type: 'run.stop',
    commandId: input.resolveCommandId?.(payloadSha256) ?? `stop:${input.runId}`,
    actor,
    scope: input.grantScope,
    at: clock(),
    payload,
    payloadSha256,
    ...(input.agent ? { agent: input.agent } : {})
  })
  if (res.kind === 'accepted') {
    if (existing?.lifecycle !== 'queued' && res.events.length > 0) abort()
    return { status: res.events.length > 0 ? 'requested' : 'not_running' }
  }
  if (sink.isWriteIndeterminate()) return { status: abort() ? 'requested' : 'not_running' }
  return { status: res.kind === 'duplicate' && res.receipt.status === 'accepted' ? 'already_requested' : 'not_running' }
}

export function answerQuestionWithSink(options: {
  sink: EventSink
  actor: string
  clock: () => number
  input: {
    grantScope: 'local' | 'remote'
    runId: string
    questionId: string
    answerId: string
    answerSha256: string
    /** R7: the answer itself. Every caller must supply it or the queued effect has nothing to deliver. */
    answerPayload: Record<string, unknown>
  }
}) {
  const { sink, actor, clock, input } = options
  const payload = {
    runId: input.runId,
    questionId: input.questionId,
    answerId: input.answerId,
    answerSha256: input.answerSha256,
    // R13: the local user answered it, so the receipt names them instead of 'unavailable'.
    answeredBy: actor.startsWith('peer:') || actor === LOCAL_USER_ACTOR ? actor : 'unavailable',
    answerPayload: input.answerPayload
  }
  return sink.execute({
    type: 'question.answer',
    commandId: `answer:${input.runId}:${input.questionId}:${input.answerId}`,
    actor,
    scope: input.grantScope,
    at: clock(),
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  })
}

export function recordProgressWithSink(
  sink: EventSink,
  clock: () => number,
  input: {
    runId: string
    step: 'session_bound' | 'question_opened' | 'question_closed' | 'content_gap' | 'provider_settled' | 'finalized'
    commandSuffix: string
    nativeSessionId?: string
    attachNative?: true
    legacyRotomFrom?: string
    catalogRunId?: string
    questionId?: string
    questionKind?: string
    reason?: string
    outputSeq?: number
    contentRef?: string
    isError?: boolean
    evidence?: string[]
  }
): void {
  if (sink.isWriteIndeterminate()) return
  const payload = {
    runId: input.runId,
    step: input.step,
    ...(input.nativeSessionId ? { nativeSessionId: input.nativeSessionId } : {}),
    ...(input.attachNative ? { attachNative: true as const } : {}),
    ...(input.legacyRotomFrom ? { legacyRotomFrom: input.legacyRotomFrom } : {}),
    ...(input.catalogRunId ? { catalogRunId: input.catalogRunId } : {}),
    ...(input.questionId ? { questionId: input.questionId } : {}),
    ...(input.questionKind ? { questionKind: input.questionKind } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.outputSeq !== undefined ? { outputSeq: input.outputSeq } : {}),
    ...(input.contentRef ? { contentRef: input.contentRef } : {}),
    ...(input.isError !== undefined ? { isError: input.isError } : {}),
    ...(input.evidence ? { evidence: input.evidence } : {})
  }
  sink.execute({
    type: 'run.effect_result',
    commandId: `effect:p4-${input.runId}:${input.step}:${input.commandSuffix}`,
    actor: `effect:p4-${input.runId}`,
    scope: 'system',
    at: clock(),
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  })
}

export function recordTerminalWithSink(
  sink: EventSink,
  clock: () => number,
  input: {
    runId: string
    appRunId?: string
    step: 'settled' | 'failed' | 'cancelled' | 'interrupted'
    reason?: string
    detail?: string
    delivery?: 'accepted' | 'not_sent' | 'unknown'
    evidence?: string[]
    /** A3: recorder-derived outcome (`exact`); absent falls back to an inferred outcome. */
    outcome?: Evidence<string>
  }
): void {
  if (sink.isWriteIndeterminate()) return
  const at = clock()
  const outcome =
    input.outcome
      ? input.outcome
      : input.step === 'interrupted'
        ? {
            status: 'unavailable' as const,
            quality: 'unavailable' as const,
            source: input.evidence ?? ['host.recovery'],
            omissionReason: input.reason ?? 'host_restarted'
          }
        : {
            // The Provider's own exit is real evidence of how the run ended, but no recorder
            // archive confirms it: label it `inferred` instead of fabricating `exact`.
            status: 'available' as const,
            quality: 'inferred' as const,
            source: input.evidence ?? ['provider'],
            value: input.step
          }
  const payload = {
    runId: input.runId,
    step: input.step,
    ...(input.appRunId ? { catalogRunId: input.appRunId } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.detail ? { detail: input.detail } : {}),
    ...(input.delivery ? { delivery: input.delivery } : {}),
    settledAt: input.step === 'interrupted' ? null : at,
    recoveredAt: input.step === 'interrupted' ? at : null,
    outcome,
    ...(input.evidence ? { evidence: input.evidence } : {})
  }
  sink.execute({
    type: 'run.effect_result',
    commandId: `effect:p4-${input.runId}:${input.step}`,
    actor: `effect:p4-${input.runId}`,
    scope: 'system',
    at,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  })
}
