import { localOpHandlersFor, type LocalEndpointHandlers } from '../main/remote/host-local-ops'
import { adoptRegisteredRun } from '../main/remote/host-run-control'
import { steerObservedRun } from '../main/run-steering'
import { dispatchMessage } from '../host-runtime/orchestration/dispatch-mode'
import { stopObservedBackgroundTask } from '../main/background-task-control'
import type { DaemonLocalEndpointDeps } from './local-ops/deps'
import { catalogLocalOps } from './local-ops/catalog'
import { conversationLocalOps } from './local-ops/conversation'
import { sessionLifecycleLocalOps } from './local-ops/session-lifecycle'
import { queryLocalOps } from './local-ops/queries'
import { workbenchLocalOps } from './local-ops/workbench'
import { projectLocalOps } from './local-ops/project'
import { mcpLocalOps } from './local-ops/mcp'
import { billingLocalOps } from './local-ops/billing'
import { pairingLocalOps } from './local-ops/pairing'
import { backgroundServiceLocalOps } from './local-ops/background-service'
import { checkpointLocalOps } from './local-ops/checkpoints'
import { handoffCursorLocalOps, hostQueueLocalOps, queueEditLocalOps, queueReleaseLocalOps } from './local-ops/host-queue'
import { restartNoteLocalOps } from './local-ops/restart-note'
import { hostMetricsLocalOps } from './local-ops/host-metrics'

export type { DaemonLocalEndpointDeps } from './local-ops/deps'


/** The run a steer payload names, so the dispatch decision can ask for it before validating details. */
function steerTargetId(payload: unknown): string | undefined {
  const value = (payload ?? {}) as { runId?: unknown }
  return typeof value.runId === 'string' && value.runId.length > 0 ? value.runId : undefined
}

/**
 * D2: the steer goes through the dispatch decision, but the answer the caller gets is the live run's
 * own. `restarted`, `unavailable` and `unknown` are not failures: folding them into `rejected` would
 * report a message that waits for the next turn as lost, and an unknown delivery as safe to retry.
 */
export function createSteerHandler(deps: DaemonLocalEndpointDeps) {
  return async (payload: unknown) => {
    const target = steerTargetId(payload)
    const dispatched = await dispatchMessage('steer', {
      submit: async () => {
        throw new Error('steer_never_submits')
      },
      liveRunId: () => target,
      steer: (runId) => steerObservedRun(
        { ...(payload as Record<string, unknown>), runId },
        (id) => deps.runs().get(id),
        { restart: (id) => deps.requestRunStop(id) }
      ),
      stop: () => false
    })
    return dispatched.status === 'steered'
      ? dispatched.steer
      : { status: 'rejected' as const, message: dispatched.status === 'rejected' ? dispatched.message : 'Steer 未发送' }
  }
}

export function daemonLocalEndpoint(endpointDeps: DaemonLocalEndpointDeps): LocalEndpointHandlers {
  const deps = { ...endpointDeps, links: endpointDeps.links ?? {} }
  return {
    runControl: {
      // C2/D2: steer is one dispatch mode, so it goes through the same decision entry as a send.
      steer: createSteerHandler(deps),
      stopBackgroundTask: (payload: unknown) => stopObservedBackgroundTask(payload, (runId) => deps.runs().get(runId)),
      // The run's own control refuses a unified conversation's run, as it did in process.
      adopt: (runId: string) => adoptRegisteredRun(deps.runs().get(runId))
    },
    localOps: localOpHandlersFor({
      ...catalogLocalOps(deps),
      ...conversationLocalOps(deps),
      ...sessionLifecycleLocalOps(deps),
      ...queryLocalOps(deps),
      ...workbenchLocalOps(deps),
      ...projectLocalOps(deps),
      ...mcpLocalOps(deps),
      ...billingLocalOps(deps),
      ...pairingLocalOps(deps),
      ...backgroundServiceLocalOps(deps),
      ...checkpointLocalOps(deps),
      ...hostQueueLocalOps(deps),
      ...queueReleaseLocalOps(deps),
      ...queueEditLocalOps(deps),
      ...handoffCursorLocalOps(deps),
      ...restartNoteLocalOps(deps),
      ...hostMetricsLocalOps(deps),
      ...deps.terminal.localOps
    }),
    ...(deps.subscribe ? { subscribe: deps.subscribe } : {}),
    terminal: deps.terminal.feed,
    ...(deps.executionTargetBridge ? { executionTargetBridge: deps.executionTargetBridge } : {}),
    attention: { viewed: (sessionKey) => deps.session.dockBadge.remove(sessionKey) }
  }
}
