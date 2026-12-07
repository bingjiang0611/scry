import type { OrchestrationCommand } from './orchestrator-commands'
import { acceptDecision, makeEvent, stickyReject, type DecisionResult, type OrchestratorReadView } from './orchestrator-handlers'
import { isTerminalRunLifecycle } from './run-transitions'
import type { PendingOrchestrationEvent, RunProjectionRow } from './types'

/**
 * G6: 倒回对话 discards the chosen turn and everything after it in the same session, so the
 * conversation the Provider is given next time no longer contains turns the user threw away.
 *
 * Each discarded run moves by what actually happened to it, and each move is a separate event:
 * - settled — the turn happened and is no longer part of the conversation: `run.rolled_back`;
 * - queued or recorded — it never reached the Provider, so there is nothing to roll back and leaving it
 *   queued would dispatch a message the user just discarded: `run.cancelled` (`reason: 'rewound'`);
 * - already failed, cancelled or interrupted — it ended on its own terms and its lifecycle is the record
 *   of that; a rewind does not rewrite it. The discarded ordinal still leaves the handoff cursor, which
 *   the host corrects from the boundary this command names.
 *
 * A live run refuses the whole rewind (`illegal_transition`): discarding turns under a Provider that is
 * still writing would produce turns no client can account for. The user stops first.
 */
/**
 * G6: the same refusal the host checks before it rewrites a worktree, so a restore never runs and then
 * discovers the conversation could not be discarded. Only a run the Provider is actually working on is
 * live: `recorded` and `queued` never reached it, so those entries are cancelled rather than refused.
 */
export function rewindRefusalOf(
  target: RunProjectionRow,
  discarded: readonly RunProjectionRow[]
): 'invalid_target' | 'illegal_transition' | undefined {
  if (!target.sessionKey) return 'invalid_target'
  if (!isTerminalRunLifecycle(target.lifecycle)) return 'illegal_transition'
  const live = discarded.some((run) => run.runId !== target.runId && (run.lifecycle === 'admitted' || run.lifecycle === 'dispatched'))
  return live ? 'illegal_transition' : undefined
}

export function decideRunRewind(cmd: Extract<OrchestrationCommand, { type: 'run.rewind' }>, view: OrchestratorReadView): DecisionResult {
  const target = view.getRun(cmd.payload.runId)
  if (!target?.sessionKey) return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
  const ordinal = view.getTurnByRunId?.(target.runId)?.ordinal
  const discarded = view.listSessionRunsAfter?.(target.sessionKey, target.intentSeq) ?? [target]
  const refusal = rewindRefusalOf(target, discarded)
  if (refusal) return stickyReject(cmd, refusal, { writeReceipt: true })
  const events: PendingOrchestrationEvent[] = []
  for (const run of discarded) {
    const fields = { stream: `run:${run.runId}`, sessionKey: run.sessionKey, runId: run.runId, cwd: run.cwd }
    // Already ended by its own outcome: the lifecycle is that record, and only the cursor moves.
    if (run.lifecycle !== 'settled' && isTerminalRunLifecycle(run.lifecycle)) continue
    // Never dispatched: the message itself is what the user discarded.
    if (!isTerminalRunLifecycle(run.lifecycle)) {
      events.push(makeEvent(cmd, events.length, {
        type: 'run.cancelled',
        ...fields,
        payload: {
          runId: run.runId,
          reason: 'rewound',
          settledAt: cmd.at,
          recoveredAt: null,
          outcome: {
            status: 'unavailable' as const,
            quality: 'unavailable' as const,
            source: ['host.rewind'] as const,
            omissionReason: 'discarded_by_rewind'
          }
        }
      }))
      continue
    }
    events.push(makeEvent(cmd, events.length, {
      type: 'run.rolled_back',
      ...fields,
      payload: {
        runId: run.runId,
        ...(run.checkpointRef ? { ref: run.checkpointRef } : {}),
        rolledBackAt: cmd.at,
        cause: 'rewind'
      }
    }))
  }
  return acceptDecision(cmd, events, [], {
    runId: target.runId,
    discarded: events.length,
    ...(ordinal === undefined ? {} : { discardedFromOrdinal: ordinal }),
    ...(target.lifecycle === 'settled' ? { lifecycle: 'rolled_back' as const } : {})
  })
}