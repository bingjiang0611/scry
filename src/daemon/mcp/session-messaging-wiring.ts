import type { TrustedRunAuthority } from '../trusted-run'
import { randomUUID } from 'node:crypto'
import type { EventSink } from '../../host-runtime/orchestration/event-sink'
import type { SubscribeHub } from '../../host-runtime/orchestration/subscribe-hub'
import type { AgentPermissionMode, AgentSteerResult } from '../../shared/runtime'
import { messageHistory } from '../message-approval'
import { workspaceKeyForCwd } from '../workspace-key'
import { sendSessionMessage } from '../session-messaging'
import {
  acceptSessionDelegate,
  completeDelegation,
  delegationAcceptanceSeq,
  delegationReservation,
  type SessionDelegateDeps
} from '../session-delegation'
import { createCapabilitiesToolGroup } from './groups/capabilities'
import type { FleetPortForCaller } from './groups/fleet'
import { createSessionToolGroup } from './groups/session'
import type { SessionMessageCommands } from './groups/session-ports'
import { createSessionToolSource } from './groups/session-source'
import type { SessionInterruptReply } from './groups/session-ports'
import type { ToolGroupRegistry } from './tool-group'
import type { AgentCallerIdentity } from '../../shared/session-messaging'
import type { ConversationStore } from '../../main/conversation-store'
import { SESSION_MESSAGING_LIMITS } from '../../shared/session-messaging-limits'
import { deliveryGateReads } from '../../host-runtime/orchestration/session-messaging-gate'
import { stopRunWithSink } from '../../host-runtime/orchestration/authority-commands'
import type { AgentCommandIdentity } from '../../host-runtime/orchestration/types'
import { isTerminalRunLifecycle } from '../../host-runtime/orchestration/run-transitions'
import {
  awaitDelegation,
  interruptDelegationTask,
  readDelegationTask,
  releaseDelegationWaiter,
  reserveDelegationWaiter,
  syncDelegationDeliveriesForParent,
  waitDelegationTask
} from '../session-delegation-delivery'
import {
  SESSION_DELEGATE_WAIT_HEADROOM_MS,
  SESSION_GROUP_TIMEOUT_MS,
  SESSION_WAIT_DEFAULT_TIMEOUT_MS
} from './groups/session-tool-limits'

/**
 * W32-C: the session group only exists once the daemon has an orchestration authority, because
 * every read, every wake and every send goes through that sink. Registration is therefore a step
 * the injection service retries until the authority is there, not a construction-time constant.
 */
export interface SessionMessagingAuthority {
  pump?: () => void
  sink: EventSink
  subscribeHub: Pick<SubscribeHub, 'commitSeq' | 'waitForWake'>
  /**
   * The daemon's live run registry entry: the same object the user's own steer goes through
   * (`RunSteering.submit` behind `control.steer`). Absent means no live run is steerable.
   */
  liveRun?: (runId: string) => SessionRunSteerPort | undefined
  /** The daemon's own stop request, the one a user stop uses. */
  requestRunStop?: (runId: string) => boolean
  /** Scheme C: host conversation storage and Provider-catalog target resolver. */
  conversationStore?: () => ConversationStore
  resolveDelegateTarget?: SessionDelegateDeps['resolveTarget']
  /** Captures the repository MCP trust snapshot before a delegated first turn can dispatch. */
  prepareTrustGate?: TrustedRunAuthority['prepareTrustGate']
  /** Budget for `mode: 'wait'` before the accepted task turns into an asynchronous wake. */
  delegationWaitTimeoutMs?: number
}

/** What a live run can do about a message arriving mid-turn. */
export interface SessionRunSteerPort {
  steer(input: { messageId: string; prompt: string; attachments: [] }): Promise<AgentSteerResult>
  steerSupported(): boolean
}

/** The groups a Provider session needs before it can reach another session at all. */
export const SESSION_MESSAGING_GROUPS: readonly string[] = ['session', 'capabilities']

export function registerSessionMessagingGroups(
  groups: ToolGroupRegistry,
  authority: () => SessionMessagingAuthority | undefined,
  fleetPortForCaller?: FleetPortForCaller
): boolean {
  const live = authority()
  if (!live) return false
  const source = createSessionToolSource({
    db: live.sink.handle.db,
    commit: {
      commitSeq: () => live.subscribeHub.commitSeq,
      waitForWake: (timeoutMs, signal) => live.subscribeHub.waitForWake(timeoutMs, signal)
    },
    bodies: { readBody: (ref) => live.sink.bodyStore.readBody(ref) }
  })
  groups.register(createSessionToolGroup({ source, commands: sessionMessageCommands(authority),
    requests: (caller, key) => messageHistory(live.sink, caller, key),
    ...(fleetPortForCaller ? { fleetPortForCaller } : {}) }))
  groups.register(
    createCapabilitiesToolGroup({
      orchestration: () => ({ available: true }),
      groups: () => groups.list()
    })
  )
  return true
}

/**
 * Steering and interrupting a live turn go through the daemon's own run-control: the same
 * `control.steer` a user's insert reaches, and the same `stopRunWithSink` a user's stop reaches.
 * Nothing here invents a success: no live run, a Provider without native steer, or a run outside
 * the caller's own chain each answer with a readable refusal.
 */
function sessionMessageCommands(authority: () => SessionMessagingAuthority | undefined): SessionMessageCommands {
  const live = (): SessionMessagingAuthority => {
    const current = authority()
    if (!current) throw new Error('orchestration_unavailable')
    return current
  }
  const sinkOf = (): EventSink => live().sink
  const permissionModeOf = (runId: string): AgentPermissionMode =>
    sinkOf().getRun(runId)?.permissionMode ?? 'default'
  return {
    delegate: async ({ caller, request, signal }) => {
      const startedAt = Date.now()
      if (signal?.aborted) {
        return { status: 'rejected', code: 'invalid_request', message: '调用已中断，未接受委派' }
      }
      const current = live()
      const prepareTrustGate = current.prepareTrustGate
      if (!prepareTrustGate) {
        return { status: 'rejected', code: 'orchestration_unavailable', message: 'MCP 可信快照准备不可用，已拒绝委派' }
      }
      const accepted = await acceptSessionDelegate({ caller, request, ...(signal ? { signal } : {}) }, {
        sink: current.sink,
        now: () => Date.now(),
        pump: () => current.pump?.(),
        workspaceKeyFor: workspaceKeyForCwd,
        prepareTrustGate,
        ...(current.resolveDelegateTarget ? { resolveTarget: current.resolveDelegateTarget } : {}),
        ...(current.conversationStore ? { conversationStore: current.conversationStore } : {})
      })
      if (accepted.status !== 'accepted') return accepted
      const waitMode = request.mode === 'wait'
      let reservation: ReturnType<typeof reserveDelegationWaiter> | undefined
      const releaseReservation = (): void => {
        if (!reservation) return
        releaseDelegationWaiter(current.sink, reservation)
        reservation = undefined
      }
      const syncDeliveriesSafely = (): void => {
        try {
          syncDelegationDeliveriesForParent(current.sink, accepted.parentRunId, {
            ...(current.pump ? { pump: current.pump } : {})
          })
        } catch { /* the committed outbox still retries delivery */ }
      }
      let response = accepted
      try {
        // Reserve before the creation pump can settle a fast child: a wait caller must receive the
        // result directly instead of racing an asynchronous wake into existence.
        if (waitMode) {
          reservation = reserveDelegationWaiter(current.sink, accepted.taskId, accepted.parentRunId, accepted.parentRunId)
        }
        if (request.continueThread) {
          // The resumed thread already exists and its next run was committed atomically.
          current.pump?.()
          if (!waitMode) return response
        } else {
          const { delegationId } = delegationReservation(caller.sessionKey, request.clientRequestId)
          let completed: Awaited<ReturnType<typeof completeDelegation>> | undefined
          let completionError: unknown
          try {
            completed = await completeDelegation(current.sink, delegationId, {
              expectedAcceptanceSeq: accepted.seq,
              pump: () => current.pump?.(),
              workspaceKeyFor: workspaceKeyForCwd,
              prepareTrustGate,
              ...(current.conversationStore ? { conversationStore: current.conversationStore } : {})
            })
          } catch (error) {
            completionError = error
          }
          // Deleting and re-accepting the same request reuses its task ID. Only the acceptance
          // sequence identifies which creation and eventual wake this caller is waiting for.
          const expired = () => ({ ...accepted, stage: 'failed' as const, failureReason: '原委派记录已失效，无法继续跟踪此任务' })
          if (completed?.outcome === 'failed' && !completed.delegation) return expired()
          let delegation = completed?.delegation
          try {
            const latest = current.sink.getDelegation(delegationId)
            if (!latest || delegationAcceptanceSeq(current.sink, latest) !== accepted.seq) return expired()
            delegation = latest
          } catch { /* a temporary read error cannot invalidate the last confirmed stage */ }
          if (delegation && delegation.stage !== 'accepted') {
            response = {
              ...accepted,
              stage: delegation.stage,
              ...(delegation.failureReason ? { failureReason: delegation.failureReason } : {})
            }
          }
          if (!waitMode || response.stage === 'failed') return response
          if (response.stage === 'accepted') {
            // A transient creation retry leaves the accepted task without a run to wait on. Release
            // the reserved waiter before handing off to async delivery so a recovered child's
            // result still queues a wake instead of being suppressed by a stale waiter.
            releaseReservation()
            syncDeliveriesSafely()
            return {
              ...response,
              wait: { stage: 'accepted', timedOut: false, next: 'async', reason: 'creation_pending' }
            }
          }
          if (completionError) {
            releaseReservation()
            syncDeliveriesSafely()
            return {
              ...response,
              waitError: {
                code: 'orchestration_unavailable',
                message: completionError instanceof Error ? completionError.message : 'delegation_completion_unavailable'
              }
            }
          }
        }
        // The wait lane registers its own waiter synchronously before its first await, so release
        // this reservation first: a timeout or abort sync can then queue the wake instead of
        // having it suppressed by a reservation that is dropped only after the wait returns.
        releaseReservation()
        const configuredTimeoutMs = current.delegationWaitTimeoutMs ?? SESSION_WAIT_DEFAULT_TIMEOUT_MS
        const remainingTimeoutMs = SESSION_GROUP_TIMEOUT_MS - (Date.now() - startedAt) - SESSION_DELEGATE_WAIT_HEADROOM_MS
        const timeoutMs = Math.max(1, Math.min(configuredTimeoutMs, remainingTimeoutMs))
        let waited: Awaited<ReturnType<typeof awaitDelegation>>
        try {
          waited = await awaitDelegation(current.sink, {
            caller,
            taskId: accepted.taskId,
            timeoutMs,
            ...(signal ? { signal } : {}),
            waitForChange: (budget, abort) => current.subscribeHub.waitForWake(budget, abort),
            ...(current.pump ? { pump: current.pump } : {})
          })
        } catch (error) {
          return {
            ...response,
            waitError: {
              code: 'orchestration_unavailable',
              message: error instanceof Error ? error.message : 'delegation_wait_unavailable'
            }
          }
        }
        if ('error' in waited) return { ...response, waitError: waited.error }
        return { ...response, wait: waited }
      } catch (error) {
        return {
          ...response,
          ...(waitMode
            ? {
                waitError: {
                  code: 'orchestration_unavailable',
                  message: error instanceof Error ? error.message : 'delegation_post_accept_failed'
                }
              }
            : {})
        }
      } finally {
        releaseReservation()
      }
    },
    send: async ({ caller, request }) => {
      const current = live()
      if (!current.prepareTrustGate) {
        return { status: 'rejected', code: 'orchestration_unavailable', message: '无法核对会话的运行授权' }
      }
      return sendSessionMessage(
        { caller, request },
        {
          sink: current.sink,
          prepareTrustGate: current.prepareTrustGate,
          now: () => Date.now(),
          newRunId: () => randomUUID(),
          pump: () => live().pump?.(),
          callerPermissionMode: permissionModeOf,
          steer: async (runId, prompt) => {
            const port = live().liveRun?.(runId)
            // The dispatch already asked `steerSupported`; reaching here without a port means the
            // run ended in between, and a readable failure beats a silent queue.
            if (!port) throw new Error('no_live_run')
            return port.steer({ messageId: randomUUID(), prompt, attachments: [] })
          },
          steerSupported: (runId) => live().liveRun?.(runId)?.steerSupported() ?? false,
          stop: (runId) => live().requestRunStop?.(runId) ?? false,
          canStop: (runId) => startsChainThatReaches(sinkOf(), runId, caller.runId)
        }
      )
    },
    readTask: async ({ caller, taskId, maxCharsPerItem, textOffset, signal }) => {
      const current = live()
      return readDelegationTask(current.sink, {
        caller,
        taskId,
        maxCharsPerItem,
        ...(textOffset !== undefined ? { textOffset } : {}),
        ...(signal ? { signal } : {}),
        ...(current.pump ? { pump: current.pump } : {})
      })
    },
    waitTask: async ({ caller, taskId, timeoutMs, signal }) => {
      const current = live()
      return waitDelegationTask(current.sink, {
        caller,
        taskId,
        timeoutMs,
        ...(signal ? { signal } : {}),
        waitForChange: (budget, abort) => current.subscribeHub.waitForWake(budget, abort),
        ...(current.pump ? { pump: current.pump } : {})
      })
    },
    interrupt: async (input) => {
      if ('taskId' in input) {
        const current = live()
        const reply = interruptDelegationTask(current.sink, {
          caller: input.caller,
          taskId: input.taskId,
          requestRunStop: (runId) => current.requestRunStop?.(runId) ?? false,
          ...(current.pump ? { pump: current.pump } : {})
        })
        if (!reply.ok) return { status: 'rejected', code: reply.code, message: reply.message }
        return {
          status: 'accepted',
          result: {
            runId: reply.outcome.runId,
            status: reply.outcome.status,
            seq: reply.outcome.seq,
            ...(reply.outcome.cancelledRunIds ? { cancelledRunIds: reply.outcome.cancelledRunIds } : {}),
            ...(reply.outcome.wakeCancelled ? { wakeCancelled: reply.outcome.wakeCancelled } : {})
          }
        }
      }
      return interruptWithRunControl(live(), input)
    }
  }
}

const agentActor = (caller: { providerSessionKey: string }): string => `agent:${caller.providerSessionKey}`

/**
 * A's P2: an agent may only stop the chain it started. The walk is bounded by the hop ceiling, so a
 * corrupt parent link costs a fixed number of reads instead of a loop.
 */
function startsChainThatReaches(sink: EventSink, runId: string, callerRunId: string): boolean {
  let current: string | null = runId
  for (let depth = 0; depth <= SESSION_MESSAGING_LIMITS.maxHop && current; depth += 1) {
    const row = sink.getRun(current)
    // The caller is named by the App/trace id, the walk by the ledger id, so match either.
    if (current === callerRunId || row?.appRunId === callerRunId) return true
    current = row?.parentRunId ?? null
  }
  return false
}

function interruptWithRunControl(
  authority: SessionMessagingAuthority,
  input: {
    caller: AgentCallerIdentity
    sessionKey: string
    runId?: string
    reason?: string
    scope: 'run' | 'session'
  }
): SessionInterruptReply {
  const { sink } = authority
  const target = sink.getSession(input.sessionKey)
  if (!target) return { status: 'rejected', code: 'session_not_found', message: '目标会话不存在' }
  const callerSession = sink.getSession(input.caller.sessionKey)
  const callerRun = callerSession?.activeRunId ? sink.getRun(callerSession.activeRunId) : undefined
  const workspaceKey = workspaceKeyForCwd(callerSession?.cwd ?? null)
  if (!callerRun || callerRun.sessionKey !== input.caller.sessionKey ||
      (callerRun.runId !== input.caller.runId && callerRun.appRunId !== input.caller.runId) ||
      isTerminalRunLifecycle(callerRun.lifecycle) || !workspaceKey || workspaceKey !== workspaceKeyForCwd(target.cwd)) {
    return { status: 'rejected', code: 'target_not_allowed', message: '无法确认发起运行或目标工作区' }
  }
  // The same pair gate as a send: a session that may not message the target may not stop it either.
  const grant = deliveryGateReads(sink.handle).findActiveGrant(input.caller.sessionKey, input.sessionKey)
  if (!grant || grant.revokedAt !== null) {
    return { status: 'rejected', code: 'target_not_allowed', message: '没有到目标会话的有效授权' }
  }
  // Run level stops one run: the named one, or whatever the target is running now. Session level
  // stops every run of that session this caller's chain started.
  const resolved = input.runId ?? target.activeRunId ?? null
  const candidates = input.scope === 'session'
    ? sink.listSessionRunsAfter(input.sessionKey, 0).filter((row) => !isTerminalRunLifecycle(row.lifecycle))
    : resolved
      ? [sink.getRun(resolved)].filter((row): row is NonNullable<typeof row> => Boolean(row))
      : []
  if (candidates.length === 0) {
    return { status: 'accepted', result: { runId: null, status: 'no_active_run', seq: authority.subscribeHub.commitSeq } }
  }
  const owned = candidates.filter(
    (row) => row.sessionKey === input.sessionKey && startsChainThatReaches(sink, row.runId, callerRun.runId)
  )
  if (owned.length === 0) {
    const named = candidates.map((row) => row.runId).join(', ')
    return { status: 'rejected', code: 'target_not_allowed', message: `运行 ${named} 不是这次调用发起的那条链，未停止` }
  }
  const agent = {
    sessionKey: input.caller.sessionKey,
    providerSessionKey: input.caller.providerSessionKey,
    runId: callerRun.runId,
    hop: callerRun.hop ?? 0,
    grantId: grant.grantId,
    permissionMode: callerRun.permissionMode ?? 'default',
    workspaceKey
  } satisfies AgentCommandIdentity
  const cancelledRunIds: string[] = []
  let interruptedLive = false
  for (const row of owned) {
    let aborted = false
    const stopped = stopRunWithSink({
      sink,
      actor: agentActor(input.caller),
      clock: () => Date.now(),
      input: {
        // An agent actor on this host writes under the local grant, exactly like a user stop.
        grantScope: 'local',
        agent,
        runId: row.runId,
        ...(input.reason ? { reason: input.reason } : {}),
        abortLive: () => {
          aborted = authority.requestRunStop?.(row.runId) ?? false
          return aborted
        }
      }
    })
    if (aborted) interruptedLive = true
    const cancelled = row.lifecycle === 'queued' && stopped.status === 'requested' &&
      !sink.isWriteIndeterminate() && sink.getRun(row.runId)?.lifecycle === 'cancelled'
    if (aborted || cancelled) cancelledRunIds.push(row.runId)
  }
  if (cancelledRunIds.length === 0) {
    return {
      status: 'rejected',
      code: 'invalid_request',
      message: `运行 ${owned.map((row) => row.runId).join(', ')} 没有真正停止：活跃运行里没有它`
    }
  }
  return {
    status: 'accepted',
    result: {
      runId: cancelledRunIds[0]!,
      status: interruptedLive ? 'interrupt_requested' : 'cancelled',
      seq: authority.subscribeHub.commitSeq,
      ...(input.scope === 'session' ? { cancelledRunIds } : {})
    }
  }
}

/** What the daemon must hand over for an agent to reach the same run-control a user does. */
export interface DaemonRunControlSource {
  pump?: () => void
  orchestration: () => {
    sink: EventSink
    subscribeHub: Pick<SubscribeHub, 'commitSeq' | 'waitForWake'>
    prepareTrustGate?: TrustedRunAuthority['prepareTrustGate']
  } | undefined
  runs: () => {
    get(runId: string): {
      state: { items: readonly unknown[] }
      control: { steer(input: { messageId: string; prompt: string; attachments: [] }): Promise<AgentSteerResult> }
    } | undefined
  }
  requestRunStop: (runId: string) => boolean
  /** Scheme C: delegated children are created in the host's own conversation storage. */
  conversationStore?: () => ConversationStore
  resolveDelegateTarget?: SessionDelegateDeps['resolveTarget']
}

/**
 * Binds the session group's authority to the daemon's own run registry. `runs` is a getter because
 * the pipeline is built after the endpoint starts; `steerSupported` reads the live run's own
 * declared capability, so a Provider without native steer queues instead of failing at the tool.
 */
export function sessionAuthorityFrom(source: DaemonRunControlSource): () => SessionMessagingAuthority | undefined {
  return () => {
    const orchestration = source.orchestration()
    if (!orchestration) return undefined
    /** The live pipeline keys runs by the App/trace id; a projection row carries it as `appRunId`. */
    const liveId = (runId: string): string => orchestration.sink.getRun(runId)?.appRunId ?? runId
    return {
      sink: orchestration.sink,
      subscribeHub: orchestration.subscribeHub,
      liveRun: (runId) => {
        const live = source.runs().get(runId) ?? source.runs().get(liveId(runId))
        if (!live) return undefined
        const capability = [...live.state.items]
          .reverse()
          .map((item) => (item as { steerCapability?: { status: string } }).steerCapability)
          .find(Boolean)
        return {
          steer: (input) => live.control.steer(input),
          steerSupported: () => capability?.status === 'available'
        }
      },
      pump: () => source.pump?.(),
      requestRunStop: (runId) => source.requestRunStop(liveId(runId)),
      ...(orchestration.prepareTrustGate ? { prepareTrustGate: orchestration.prepareTrustGate } : {}),
      ...(source.conversationStore ? { conversationStore: source.conversationStore } : {}),
      ...(source.resolveDelegateTarget ? { resolveDelegateTarget: source.resolveDelegateTarget } : {})
    }
  }
}
