import { localOpHandlersFor, type LocalEndpointHandlers } from '../main/remote/host-local-ops'
import { adoptRegisteredRun } from '../main/remote/host-run-control'
import { steerObservedRun } from '../main/run-steering'
import { dispatchMessage } from '../host-runtime/orchestration/dispatch-mode'
import { normalizeAgentSteerRequest } from '../shared/runtime'
import { inspectObservedBackgroundTask, stopObservedBackgroundTask } from '../main/background-task-control'
import type { ProviderContext } from '../shared/provider'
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
import { sessionMessagingLocalOps } from './local-ops/session-messaging'
import { fleetLocalOps } from './local-ops/fleet'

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
        (id) => deps.runs().get(id)
      ),
      stop: () => false
    })
    if (dispatched.status !== 'steered') {
      return { status: 'rejected' as const, message: dispatched.status === 'rejected' ? dispatched.message : 'Steer 未发送' }
    }
    if (dispatched.steer.status !== 'unavailable') return dispatched.steer
    let request
    try { request = normalizeAgentSteerRequest(payload) } catch { return dispatched.steer }
    if (!request.restartWhenUnsupported) return dispatched.steer
    const authority = deps.getOrchestrationAuthority?.()
    if (!authority) return dispatched.steer
    const restarted = await dispatchMessage('restart', {
      liveRunId: () => request.runId,
      steer: async () => dispatched.steer,
      stop: (runId) => deps.requestRunStop(runId),
      submit: async () => {
        const detail = JSON.stringify({
          cwd: request.cwd,
          providerId: request.providerId,
          ...(request.agentProfileId ? { agentProfileId: request.agentProfileId } : {}),
          prompt: request.prompt,
          resume: request.expectedExternalSessionId,
          attachments: request.attachments
        })
        const receipt = authority.submitSync({
          grantScope: 'local',
          scopedIntentId: `local-restart:${request.messageId}`,
          detail,
          claimMode: 'queued'
        })
        deps.pumpOrchestration?.()
        return receipt
      }
    })
    return restarted.status === 'stopped_and_queued'
      ? { status: 'restarted' as const, message: '已中断当前轮；消息已进入本轮之后的队列' }
      : dispatched.steer
  }
}

/** A finished run's background tasks stay controllable only through the exact authorized session. */
function sessionBackgroundTarget(payload: unknown): { context: ProviderContext; task: { taskId: string; attemptId?: string; childId?: string; lines?: number } } | undefined {
  if (!payload || typeof payload !== 'object') return undefined
  const value = payload as Record<string, unknown>
  if (value.providerId !== 'pi' && value.providerId !== 'rotom') return undefined
  const { sessionId, cwd, agentProfileId, taskId, attemptId, childId, lines } = value
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256) return undefined
  if (typeof cwd !== 'string' || !cwd || cwd.length > 4096) return undefined
  if (typeof taskId !== 'string' || !taskId || taskId.length > 256) return undefined
  if (agentProfileId !== undefined && (typeof agentProfileId !== 'string' || !agentProfileId || agentProfileId.length > 256)) return undefined
  if (attemptId !== undefined && (typeof attemptId !== 'string' || !attemptId || attemptId.length > 256)) return undefined
  if (childId !== undefined && (typeof childId !== 'string' || !childId || childId.length > 256)) return undefined
  if (lines !== undefined && (typeof lines !== 'number' || !Number.isFinite(lines))) return undefined
  return {
    context: { providerId: value.providerId, cwd, externalSessionId: sessionId, ...(agentProfileId ? { agentProfileId } : {}) },
    task: { taskId, ...(attemptId ? { attemptId } : {}), ...(childId ? { childId } : {}), ...(lines ? { lines } : {}) }
  }
}

export function daemonLocalEndpoint(endpointDeps: DaemonLocalEndpointDeps): LocalEndpointHandlers {
  const deps = { ...endpointDeps, links: endpointDeps.links ?? {} }
  return {
    runControl: {
      // C2/D2: steer is one dispatch mode, so it goes through the same decision entry as a send.
      steer: createSteerHandler(deps),
      stopBackgroundTask: async (payload: unknown) => {
        const target = sessionBackgroundTarget(payload)
        const runId = payload && typeof payload === 'object' ? (payload as { runId?: unknown }).runId : undefined
        const run = typeof runId === 'string' ? deps.runs().get(runId) : undefined
        if (target && (!run || run.state.done) && deps.providers.providerRegistry.isRegistered(target.context.providerId)) {
          const facet = deps.providers.providerRegistry.get(target.context.providerId).backgroundSession
          if (facet) return facet.stop(target.context, target.task)
        }
        return stopObservedBackgroundTask(payload, (id) => deps.runs().get(id))
      },
      inspectBackgroundTask: async (payload: unknown) => {
        const target = sessionBackgroundTarget(payload)
        const runId = payload && typeof payload === 'object' ? (payload as { runId?: unknown }).runId : undefined
        const run = typeof runId === 'string' ? deps.runs().get(runId) : undefined
        if (target && (!run || run.state.done) && deps.providers.providerRegistry.isRegistered(target.context.providerId)) {
          const facet = deps.providers.providerRegistry.get(target.context.providerId).backgroundSession
          if (facet) return facet.inspect(target.context, target.task)
        }
        return inspectObservedBackgroundTask(payload, (id) => deps.runs().get(id))
      },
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
      ...sessionMessagingLocalOps(deps),
      ...fleetLocalOps(deps),
      ...deps.terminal.localOps
    }),
    ...(deps.subscribe ? { subscribe: deps.subscribe } : {}),
    terminal: deps.terminal.feed,
    ...(deps.executionTargetBridge ? { executionTargetBridge: deps.executionTargetBridge } : {}),
    attention: { viewed: (sessionKey) => deps.session.dockBadge.remove(sessionKey) }
  }
}
