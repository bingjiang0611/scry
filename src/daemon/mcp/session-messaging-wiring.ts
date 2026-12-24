import { randomUUID } from 'node:crypto'
import type { EventSink } from '../../host-runtime/orchestration/event-sink'
import type { SubscribeHub } from '../../host-runtime/orchestration/subscribe-hub'
import type { AgentPermissionMode, AgentSteerResult } from '../../shared/runtime'
import { messageHistory } from '../message-approval'
import { workspaceKeyForCwd } from '../workspace-key'
import { sendSessionMessage } from '../session-messaging'
import { createCapabilitiesToolGroup } from './groups/capabilities'
import type { FleetPortForCaller } from './groups/fleet'
import { createSessionToolGroup } from './groups/session'
import type { SessionMessageCommands } from './groups/session-ports'
import { createSessionToolSource } from './groups/session-source'
import type { SessionInterruptReply } from './groups/session-ports'
import type { ToolGroupRegistry } from './tool-group'
import type { AgentCallerIdentity } from '../../shared/session-messaging'
import { SESSION_MESSAGING_LIMITS } from '../../shared/session-messaging-limits'
import { deliveryGateReads } from '../../host-runtime/orchestration/session-messaging-gate'
import { stopRunWithSink } from '../../host-runtime/orchestration/authority-commands'
import type { AgentCommandIdentity } from '../../host-runtime/orchestration/types'
import { isTerminalRunLifecycle } from '../../host-runtime/orchestration/run-transitions'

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
    send: ({ caller, request }) =>
      sendSessionMessage(
        { caller, request },
        {
          sink: sinkOf(),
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
      ),
    interrupt: async (input) => interruptWithRunControl(live(), input)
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
  orchestration: () => { sink: EventSink; subscribeHub: Pick<SubscribeHub, 'commitSeq' | 'waitForWake'> } | undefined
  runs: () => {
    get(runId: string): {
      state: { items: readonly unknown[] }
      control: { steer(input: { messageId: string; prompt: string; attachments: [] }): Promise<AgentSteerResult> }
    } | undefined
  }
  requestRunStop: (runId: string) => boolean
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
      requestRunStop: (runId) => source.requestRunStop(liveId(runId))
    }
  }
}
