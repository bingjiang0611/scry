import type { OrchestrationCommand, RunSubmitPayload } from './orchestrator-commands'
import { isTerminalRunLifecycle } from './run-transitions'
import { truncatePreview } from './canonical-json'
import { PROMPT_PREVIEW_MAX_CHARS, USER_TEXT_PREVIEW_MAX_CHARS } from './types'

import type { PendingOrchestrationEvent } from './types'
import { acceptDecision, makeEvent, stickyReject, type DecisionResult, type OrchestratorReadView } from './orchestrator-handlers'
import { isManagedDelegationWake, normalizeDelegationWakeRefs } from './run-metadata'

/**
 * D1: a session runs one live run at a time. An explicit queue request waits behind it; anything
 * else keeps the old `session_run_active` rejection so a double send still surfaces to the user.
 */
export function decideSubmitQueue(
  view: OrchestratorReadView,
  payload: RunSubmitPayload
): 'immediate' | 'queued' | 'reject' {
  if (!payload.sessionKey || payload.historicalBackfill) return 'immediate'
  if (!view.hasActiveRunForSession(payload.sessionKey)) return 'immediate'
  return payload.claimMode === 'queued' ? 'queued' : 'reject'
}

/** The `run.queued` event states the slot the user sees, not an internal counter. */
export function queuedRunEvent(
  cmd: OrchestrationCommand,
  index: number,
  payload: RunSubmitPayload,
  view: OrchestratorReadView
): PendingOrchestrationEvent {
  return makeEvent(cmd, index, {
    type: 'run.queued',
    stream: `run:${payload.runId}`,
    sessionKey: payload.sessionKey,
    runId: payload.runId,
    cwd: payload.cwd,
    payload: { runId: payload.runId, queuePosition: view.nextQueuePosition?.(payload.sessionKey ?? '') ?? 1 }
  })
}

/**
 * D1: stopping a session holds every queued run behind it. The stop cannot silently let the queue
 * keep firing; only an explicit release resumes it.
 */
export function heldQueueEvents(
  cmd: OrchestrationCommand,
  target: { runId: string; sessionKey: string | null },
  view: OrchestratorReadView
): PendingOrchestrationEvent[] {
  if (!target.sessionKey) return []
  return (view.listQueuedRuns?.(target.sessionKey) ?? []).map((queued) =>
    makeEvent(cmd, 0, {
      type: 'run.queue_held',
      stream: `run:${queued.runId}`,
      sessionKey: queued.sessionKey,
      runId: queued.runId,
      cwd: queued.cwd,
      payload: { runId: queued.runId, heldBy: target.runId }
    })
  )
}


/**
 * D1: releasing a held entry is its own decision, not a side effect of anything else. It only touches
 * a run that is actually queued and held; anything else is refused instead of silently clearing flags.
 */
export function decideQueueRelease(
  cmd: OrchestrationCommand,
  view: OrchestratorReadView
): DecisionResult {
  const payload = cmd.payload as { runId: string; reason?: string; clearSteer?: boolean }
  const run = view.getRun(payload.runId)
  if (!run) return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
  if (run.lifecycle !== 'queued' || run.queueSteerState === 'pending') {
    return stickyReject(cmd, 'illegal_transition', { writeReceipt: true })
  }
  const steerUnknown = run.queueSteerState === 'unknown' && payload.clearSteer === true
  if (run.queueHeld !== true && !steerUnknown) return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
  return acceptDecision(cmd, [makeEvent(cmd, 0, {
    type: 'run.queue_released',
    stream: `run:${run.runId}`,
    sessionKey: run.sessionKey,
    runId: run.runId,
    cwd: run.cwd,
    payload: { runId: run.runId, ...(payload.reason ? { reason: payload.reason } : {}), ...(payload.clearSteer ? { clearSteer: true } : {}) }
  })], [], null)
}

/**
 * D1: reordering is the user's whole list, not a swap. Accepting a list that is not exactly the
 * session's queued set would silently drop or invent entries, so it is refused instead.
 */
export function decideQueueReorder(
  cmd: OrchestrationCommand,
  view: OrchestratorReadView
): DecisionResult {
  const payload = cmd.payload as { sessionKey: string; order: string[] }
  const queued = view.listQueuedRuns?.(payload.sessionKey) ?? []
  const current = queued.map((run) => run.runId)
  const sameSet = payload.order.length === current.length &&
    new Set(payload.order).size === payload.order.length &&
    payload.order.every((runId) => current.includes(runId))
  if (!sameSet) return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
  const events = payload.order.map((runId, index) => {
    const run = queued.find((row) => row.runId === runId)!
    return makeEvent(cmd, index, {
      type: 'run.queued',
      stream: `run:${runId}`,
      sessionKey: payload.sessionKey,
      runId,
      cwd: run.cwd,
      payload: { runId, queuePosition: index + 1, reordered: true }
    })
  })
  return acceptDecision(cmd, events, [], { sessionKey: payload.sessionKey, order: payload.order })
}

/**
 * D1: editing a queued message replaces what will be dispatched. A run that already left the queue
 * is not editable — its prompt was sent — and the command is refused rather than half-applied.
 */
export function decideQueueEdit(
  cmd: OrchestrationCommand,
  view: OrchestratorReadView
): DecisionResult {
  const payload = cmd.payload as {
    runId: string
    promptPreview?: string
    userTextPreview?: string
    body?: { storage: 'inline' | 'external'; sha256: string; bytes: number; inline?: string }
    delegationRefs?: unknown
    intentDetailSha256?: string
  }
  const run = view.getRun(payload.runId)
  if (!run) return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
  if (run.lifecycle !== 'queued' || run.queueSteerState) return stickyReject(cmd, 'illegal_transition', { writeReceipt: true })
  if (!payload.body && payload.promptPreview === undefined) return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
  const managedWake = isManagedDelegationWake(cmd.actor, run.intentCommandId ?? '')
  let delegationRefs: string[] | undefined
  if (managedWake || payload.delegationRefs !== undefined) {
    if (!managedWake || payload.delegationRefs === undefined) return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
    const normalized = normalizeDelegationWakeRefs(payload.delegationRefs)
    if (!normalized) return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
    delegationRefs = normalized
  }
  return acceptDecision(cmd, [makeEvent(cmd, 0, {
    type: 'run.queue_edited',
    stream: `run:${run.runId}`,
    sessionKey: run.sessionKey,
    runId: run.runId,
    cwd: run.cwd,
    payload: {
      runId: run.runId,
      ...(payload.promptPreview !== undefined ? { promptPreview: truncatePreview(payload.promptPreview, PROMPT_PREVIEW_MAX_CHARS) } : {}),
      ...(payload.userTextPreview !== undefined ? { userTextPreview: truncatePreview(payload.userTextPreview, USER_TEXT_PREVIEW_MAX_CHARS) } : {}),
      ...(payload.body ? { body: payload.body } : {}),
      ...(delegationRefs ? { delegationRefs } : {}),
      ...(payload.intentDetailSha256 !== undefined ? { intentDetailSha256: payload.intentDetailSha256 } : {})
    }
  })], [], { runId: run.runId })
}

/**
 * D1 step 1: a queued entry that is being steered is held, not cancelled. The hold keeps the
 * dispatcher away from it while the live run decides, so a steer the Provider rejects leaves the
 * message where it was instead of losing it.
 */
export function decideQueueSteer(
  cmd: OrchestrationCommand,
  view: OrchestratorReadView
): DecisionResult {
  const payload = cmd.payload as { runId: string; liveRunId: string; messageId: string; promptDigest: string }
  const queued = view.getRun(payload.runId)
  const live = view.getRun(payload.liveRunId)
  if (!queued || !live) return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
  if (queued.lifecycle !== 'queued' || queued.queueSteerState) return stickyReject(cmd, 'illegal_transition', { writeReceipt: true })
  if (isTerminalRunLifecycle(live.lifecycle) || !live.sessionKey || live.sessionKey !== queued.sessionKey) {
    return stickyReject(cmd, 'illegal_transition', { writeReceipt: true })
  }
  return acceptDecision(cmd, [
    makeEvent(cmd, 0, {
      type: 'run.queue_steering',
      stream: `run:${queued.runId}`,
      sessionKey: queued.sessionKey,
      runId: queued.runId,
      cwd: queued.cwd,
      payload: {
        runId: queued.runId,
        liveRunId: payload.liveRunId,
        messageId: payload.messageId,
        promptDigest: payload.promptDigest
      }
    })
  ], [], { runId: queued.runId, liveRunId: payload.liveRunId, state: 'pending' })
}

/**
 * G2 step 2: native acceptance only proves admission. The entry stays held until `consumed` proves
 * the Provider recorded the user message. Rejection restores the original slot; unknown remains held
 * until the live run ends or the user explicitly resolves it.
 */
export function decideQueueSteerResult(
  cmd: OrchestrationCommand,
  view: OrchestratorReadView
): DecisionResult {
  const payload = cmd.payload as { runId: string; messageId: string; liveRunId?: string; outcome: 'accepted' | 'consumed' | 'rejected' | 'unknown'; reason?: string }
  const queued = view.getRun(payload.runId)
  if (!queued) return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
  if (queued.lifecycle !== 'queued' || !queued.queueSteerState ||
      (queued.queueSteerEvidence?.messageId && queued.queueSteerEvidence.messageId !== payload.messageId)) {
    return stickyReject(cmd, 'illegal_transition', { writeReceipt: true })
  }
  const liveRunId = payload.liveRunId
  const base = { stream: `run:${queued.runId}`, sessionKey: queued.sessionKey, runId: queued.runId, cwd: queued.cwd }
  if (payload.outcome === 'consumed') {
    return acceptDecision(cmd, [makeEvent(cmd, 0, {
      ...base,
      type: 'run.cancelled',
      payload: {
        runId: queued.runId,
        reason: 'steered_to_live_run',
        messageId: payload.messageId,
        settledAt: cmd.at,
        recoveredAt: null,
        outcome: { status: 'unavailable', quality: 'unavailable', source: ['host.steer'], omissionReason: 'steered_before_dispatch' }
      }
    })], [], { runId: queued.runId, state: 'cancelled' })
  }
  const type = payload.outcome === 'accepted'
    ? 'run.queue_steer_accepted'
    : payload.outcome === 'rejected' ? 'run.queue_steer_restored' : 'run.queue_steer_unknown'
  return acceptDecision(cmd, [makeEvent(cmd, 0, {
    ...base,
    type,
    payload: {
      runId: queued.runId,
      messageId: payload.messageId,
      ...(liveRunId ? { liveRunId } : {}),
      ...(payload.reason ? { reason: payload.reason } : {})
    }
  })], [], {
    runId: queued.runId,
    state: payload.outcome === 'accepted' ? 'pending_confirmation' : payload.outcome === 'rejected' ? 'queued' : 'unknown'
  })
}
