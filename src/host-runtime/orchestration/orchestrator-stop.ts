import type { OrchestrationCommand } from './orchestrator-commands'
import {
  acceptDecision,
  makeEffect,
  makeEvent,
  renumberedQueueEvents,
  stickyReject,
  type DecisionResult,
  type OrchestratorReadView
} from './orchestrator-handlers'
import { heldQueueEvents } from './orchestrator-queue'
import { isTerminalRunLifecycle } from './run-transitions'
import type { PendingOrchestrationEvent, PendingOutboxEffect, RunProjectionRow } from './types'

/** A queued stop only proves non-delivery when the entry was never handed to a live run by steer. */
function queuedStopDelivery(target: RunProjectionRow): 'unknown' | 'not_sent' {
  const evidence = target.queueSteerEvidence
  const steered = target.queueSteerState != null ||
    evidence?.status === 'pending' ||
    evidence?.status === 'pending_confirmation' ||
    evidence?.status === 'unknown'
  if (!steered) return 'not_sent'
  // Admission does not prove the Provider recorded the message; only that is unknown, never accepted.
  return 'unknown'
}

/**
 * R11: one stop command decides one run. A run that has never started is cancelled outright — there is
 * no process to stop and no reason to hold the session queue — while a live run gets a stop request, a
 * stop effect, and a hold on everything queued behind it.
 */
export function decideRunStop(cmd: Extract<OrchestrationCommand, { type: 'run.stop' }>, view: OrchestratorReadView): DecisionResult {
  const target = view.getRun(cmd.payload.runId)
  if (!target) return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
  if (isTerminalRunLifecycle(target.lifecycle)) {
    return acceptDecision(cmd, [], [], { runId: target.runId, lifecycle: target.lifecycle })
  }
  // R11: a run that never started has no process to stop. Cancelling it is the whole stop, and it
  // must not hold the session queue: the stop named one entry, not the queue behind it.
  const queuedStop = target.lifecycle === 'queued'
  const delegationTaskId = cmd.payload.delegationTaskId
  const stopEvent = (index: number): PendingOrchestrationEvent => makeEvent(cmd, index, {
    type: 'run.stop_requested',
    stream: `run:${target.runId}`,
    sessionKey: target.sessionKey,
    runId: target.runId,
    cwd: target.cwd,
    payload: {
      runId: target.runId,
      ...(cmd.payload.reason ? { reason: cmd.payload.reason } : {}),
      ...(delegationTaskId ? { delegationTaskId } : {})
    }
  })
  if (queuedStop) {
    const reason = cmd.payload.reason ?? 'stop_requested'
    const cancelled = makeEvent(cmd, 1, {
      type: 'run.cancelled',
      stream: `run:${target.runId}`,
      sessionKey: target.sessionKey,
      runId: target.runId,
      cwd: target.cwd,
      payload: {
        runId: target.runId,
        reason,
        ...(delegationTaskId ? { delegationTaskId } : {}),
        settledAt: cmd.at,
        recoveredAt: null,
        outcome: {
          status: 'unavailable' as const,
          quality: 'unavailable' as const,
          source: ['host.stop'] as const,
          omissionReason: 'stopped_before_dispatch'
        }
      }
    })
    const delivery = target.sessionKey
      ? [makeEvent(cmd, 2, {
          type: 'turn.delivery',
          stream: `session:${target.sessionKey}`,
          sessionKey: target.sessionKey,
          runId: target.runId,
          cwd: target.cwd,
          payload: { runId: target.runId, delivery: queuedStopDelivery(target), reason }
        })]
      : []
    return acceptDecision(cmd, [
      stopEvent(0),
      cancelled,
      ...delivery,
      ...renumberedQueueEvents(cmd, target.runId, target.sessionKey, view, 2 + delivery.length)
    ], [], {
      runId: target.runId,
      lifecycle: 'cancelled',
      cascadedCount: 0
    })
  }
  const memberOnly = cmd.payload.scope === 'collaboration_member'
  const events = memberOnly ? [] : heldQueueEvents(cmd, target, view)
  events.push(stopEvent(events.length))
  const shadowOnly = Boolean(cmd.payload.shadowOnly)
  const effects: PendingOutboxEffect[] = [
    makeEffect(cmd, 0, {
      kind: 'provider.run.stop',
      runId: target.runId,
      payload: { runId: target.runId, ...(shadowOnly ? { shadowOnly: true } : {}) },
      state: shadowOnly ? 'done' : 'pending',
      leaseOwner: shadowOnly ? 'shadow:no-dispatch' : null,
      claimedAt: shadowOnly ? cmd.at : null
    })
  ]
  if (memberOnly) return acceptDecision(cmd, events, effects, { runId: target.runId, cascadedCount: 0 })
  const excludeSessionMessage = cmd.payload.excludeSessionMessage === true
  const visited = new Set<string>([target.runId])
  const queue = [target.runId]
  while (queue.length > 0) {
    const parentId = queue.shift()!
    for (const child of view.listNonTerminalChildRuns(parentId)) {
      if (excludeSessionMessage && (child.intentCommandId ?? '').startsWith('session-message:')) continue
      if (visited.has(child.runId)) continue
      visited.add(child.runId)
      queue.push(child.runId)
      events.push(
        makeEvent(cmd, events.length, {
          type: 'run.stop_requested',
          stream: `run:${child.runId}`,
          sessionKey: child.sessionKey,
          runId: child.runId,
          cwd: child.cwd,
          payload: { runId: child.runId, cascadeRoot: target.runId, ...(delegationTaskId ? { delegationTaskId } : {}) }
        })
      )
      effects.push(
        makeEffect(cmd, effects.length, {
          kind: 'provider.run.stop',
          runId: child.runId,
          payload: { runId: child.runId, cascadeRoot: target.runId, ...(shadowOnly ? { shadowOnly: true } : {}) },
          state: shadowOnly ? 'done' : 'pending',
          leaseOwner: shadowOnly ? 'shadow:no-dispatch' : null,
          claimedAt: shadowOnly ? cmd.at : null
        })
      )
    }
  }
  return acceptDecision(cmd, events, effects, { runId: target.runId, cascadedCount: events.length - 1 })
}

/**
 * W32-A P2: the user's session-wide stop. It stops every non-terminal child run of the session, and
 * each stop names the chain it belongs to so the host can escalate it to that chain's root.
 */
export function decideSessionStopSubtasks(
  cmd: Extract<OrchestrationCommand, { type: 'session.stop_subtasks' }>,
  view: OrchestratorReadView
): DecisionResult {
  const children = view.listNonTerminalChildRunsBySession(cmd.payload.sessionKey)
  const events: PendingOrchestrationEvent[] = []
  const effects: PendingOutboxEffect[] = []
  for (const child of children) {
    events.push(
      makeEvent(cmd, events.length, {
        type: 'run.stop_requested',
        stream: `run:${child.runId}`,
        sessionKey: child.sessionKey,
        runId: child.runId,
        cwd: child.cwd,
        payload: { runId: child.runId, cascadeRoot: child.parentRunId ?? cmd.payload.sessionKey }
      })
    )
    effects.push(
      makeEffect(cmd, effects.length, {
        kind: 'provider.run.stop',
        runId: child.runId,
        payload: { runId: child.runId },
        state: 'pending'
      })
    )
  }
  return acceptDecision(cmd, events, effects, {
    sessionKey: cmd.payload.sessionKey,
    stoppedCount: events.length
  })
}
