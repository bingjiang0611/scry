import type { AgentSteerResult } from '../shared/runtime'
import { isTerminalRunLifecycle } from '../host-runtime/orchestration/run-transitions'
import { randomUUID } from 'node:crypto'
import { isPermissionModeWithin, type AgentPermissionMode } from '../shared/runtime-types'
import type { SessionMessageErrorCode, SessionMessageRequest, SessionMessageResult } from '../shared/session-messaging'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { dispatchMessage, nextHop } from '../host-runtime/orchestration/dispatch-mode'
import { deliveryGateReads } from '../host-runtime/orchestration/session-messaging-gate'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import type { OrchestrationCommand } from '../host-runtime/orchestration/orchestrator-commands'
import type { AgentCallerIdentity } from '../shared/session-messaging'
import { SESSION_MESSAGING_LIMITS, SESSION_MESSAGING_LIMIT_WINDOWS_MS } from '../shared/session-messaging-limits'
import { messagingEnabled, submitCommand } from './message-approval'
import { workspaceKeyForCwd } from './workspace-key'

export interface SessionMessagingDeps {
  sink: EventSink
  now: () => number
  newRunId: () => string
  pump?: () => void
  /** The caller run's own tier, resolved by the daemon from the run it started. */
  callerPermissionMode: (runId: string) => AgentPermissionMode
  /** Project key for a cwd: canonical path, and the git common dir for a managed worktree. */
  workspaceKeyFor?: (cwd: string | null) => string
  /** The target session's own configured tier, read from its settings by the host. */
  targetPermissionMode?: (sessionKey: string) => AgentPermissionMode | null
  steer: (runId: string, prompt: string) => Promise<AgentSteerResult>
  steerSupported: (runId: string) => boolean
  stop: (runId: string) => boolean
  /** A's P2: `restart` may only stop a run this caller's chain reaches, exactly like interrupt. */
  canStop?: (runId: string) => boolean
}

function workspaceKey(deps: SessionMessagingDeps, cwd: string | null): string {
  return (deps.workspaceKeyFor ?? workspaceKeyForCwd)(cwd)
}

const REASON_CODES: Readonly<Record<string, SessionMessageErrorCode>> = {
  agent_identity_incomplete: 'invalid_request',
  agent_run_not_active: 'invalid_request',
  target_workspace_mismatch: 'target_workspace_mismatch',
  permission_wider_than_caller: 'permission_wider_than_caller',
  cross_provider_permission_unsupported: 'cross_provider_permission_unsupported',
  session_message_not_granted: 'target_not_allowed',
  hop_limit_exceeded: 'hop_limit_exceeded',
  rate_limited: 'rate_limited',
  queue_full: 'queue_full',
  invalid_target: 'session_not_found',
  agent_commands_unsupported: 'orchestration_unavailable'
}

function rejected(reason: string, result: Record<string, unknown> | null | undefined): SessionMessageResult {
  const code = REASON_CODES[reason] ?? 'orchestration_unavailable'
  const message = typeof result?.message === 'string' ? result.message : reason
  return { status: 'rejected', code, message }
}

function agentActor(identity: AgentCallerIdentity): string {
  return `agent:${identity.providerSessionKey}`
}

/**
 * W32-A: the daemon's send entry. It resolves the caller's run and workspace itself, then hands the
 * decision to `dispatchMessage('auto')`: an idle target starts, a steerable live run gets the text,
 * everything else queues. The envelope hop travels with the command, not with the caller's word.
 */
type SendInput = { caller: AgentCallerIdentity; request: SessionMessageRequest }
const pendingSends = new WeakMap<EventSink, Map<string, Promise<SessionMessageResult>>>()

export async function sendSessionMessage(input: SendInput, deps: SessionMessagingDeps): Promise<SessionMessageResult> {
  const workspace = workspaceKey(deps, deps.sink.getSession(input.caller.sessionKey)?.cwd ?? null)
  let lanes = pendingSends.get(deps.sink)
  if (!lanes) pendingSends.set(deps.sink, lanes = new Map())
  // Steer awaits a Provider reply before it can record delivery. Later sends in the workspace
  // must wait for that write before reading the shared ceilings and either run's hop.
  const prior = lanes.get(workspace)
  const next = prior ? prior.then(() => send(input, deps), () => send(input, deps)) : send(input, deps)
  lanes.set(workspace, next)
  try {
    return await next
  } finally {
    if (lanes.get(workspace) === next) lanes.delete(workspace)
  }
}

async function send(input: SendInput, deps: SessionMessagingDeps): Promise<SessionMessageResult> {
  const { request } = input
  const active = deps.sink.getSession(input.caller.sessionKey)?.activeRunId
  const source = active ? deps.sink.getRun(active) : undefined
  const caller = source && (source.runId === input.caller.runId || source.appRunId === input.caller.runId)
    ? { ...input.caller, runId: source.runId, hop: Math.max(input.caller.hop, source.hop ?? 0) }
    : input.caller
  if (!request.message || !request.clientRequestId) {
    return { status: 'rejected', code: 'invalid_request', message: '消息与幂等键必填' }
  }
  const target = deps.sink.getSession(request.targetSessionKey)
  if (!target) return { status: 'rejected', code: 'session_not_found', message: '目标会话不存在' }
  const callerSession = deps.sink.getSession(caller.sessionKey)
  const actor = agentActor(caller)
  const commandId = `session-message:${caller.sessionKey}:${request.clientRequestId}`
  const existing = deps.sink.getReceipt(commandId, actor) ?? deps.sink.getReceipt(`${commandId}:sent`, actor)
  if (existing?.status === 'accepted') {
    return { status: 'rejected', code: 'duplicate_client_request_id', message: '该 clientRequestId 已发送' }
  }
  if (existing && existing.status === 'rejected') return rejected(String(existing.reason), existing.result)

  const crossProvider = Boolean(callerSession?.provider && target.provider && callerSession.provider !== target.provider)
  // The target session's own recorded tier is what the user configured there; the caller may not
  // ask for anything wider. A cross-Provider target may only be used at the lowest tier.
  const recorded = deps.targetPermissionMode?.(request.targetSessionKey) ?? (target.lastRunId ? deps.sink.getRun(target.lastRunId)?.permissionMode : null) ?? null
  if (crossProvider && recorded && recorded !== 'default') {
    return { status: 'rejected', code: 'cross_provider_permission_unsupported', message: '跨 Provider 发消息只能使用最低权限档位' }
  }
  const targetMode: AgentPermissionMode = recorded ?? 'default'

  const at = deps.now()
  const db = deps.sink.handle.db
  if (!messagingEnabled(deps.sink, caller.sessionKey) || !messagingEnabled(deps.sink, target.sessionKey)) {
    return { status: 'rejected', code: 'target_not_allowed', message: '会话消息已关闭' }
  }
  if (db.prepare('SELECT 1 FROM orch_p_message_request WHERE caller=? AND client_id=?').get(caller.sessionKey, request.clientRequestId)) {
    return { status: 'rejected', code: 'duplicate_client_request_id', message: '该 clientRequestId 已使用' }
  }
  if (!source || isTerminalRunLifecycle(source.lifecycle) || source.sessionKey !== caller.sessionKey || active !== caller.runId || callerSession?.archivedAt !== null ||
      caller.sessionKey === target.sessionKey || target.archivedAt !== null) {
    return { status: 'rejected', code: 'target_not_allowed', message: '会话不可用' }
  }
  const workspace = workspaceKey(deps, callerSession.cwd)
  if (!workspace) return { status: 'rejected', code: 'invalid_request', message: '发起会话没有工作区' }
  if (workspace !== workspaceKey(deps, target.cwd)) {
    return { status: 'rejected', code: 'target_workspace_mismatch', message: '目标会话不在同一工作区' }
  }
  const live = target.activeRunId ? deps.sink.getRun(target.activeRunId) : null
  if (target.activeRunId && (!live || live.sessionKey !== target.sessionKey)) {
    return { status: 'rejected', code: 'target_not_allowed', message: '无法确认目标会话权限' }
  }
  const tier = source.permissionMode ?? 'default'
  const mode = request.mode ?? 'auto'
  // A new run uses the target's own tier; only a steer writes into the live run's tier.
  const willSteer = mode === 'steer' ||
    (mode === 'auto' && Boolean(target.activeRunId) && deps.steerSupported(target.activeRunId as string))
  if (willSteer && crossProvider && live?.permissionMode && live.permissionMode !== 'default') {
    return { status: 'rejected', code: 'cross_provider_permission_unsupported', message: '跨 Provider 发消息只能使用最低权限档位' }
  }
  if (!isPermissionModeWithin(tier, targetMode) ||
      (willSteer && live && !isPermissionModeWithin(tier, live.permissionMode ?? 'default'))) {
    return { status: 'rejected', code: 'permission_wider_than_caller', message: '目标权限高于发起方' }
  }
  const gate = deliveryGate(deps, caller, request, workspace, at)
  if (gate) return gate
  if (!deliveryGateReads(deps.sink.handle).findActiveGrant(caller.sessionKey, target.sessionKey)) {
    if (db.prepare(`SELECT 1 FROM orch_p_session_message_grant WHERE caller_session_key=? AND target_session_key=?
      AND block_requests=1`).get(caller.sessionKey, target.sessionKey)) {
      return { status: 'rejected', code: 'target_not_allowed', message: '此会话对已撤销授权' }
    }
    const id = 'auto:' + randomUUID()
    const payload = { grantId: 'grant:' + id, callerSessionKey: caller.sessionKey, targetSessionKey: target.sessionKey, source: 'auto' as const }
    const grant = deps.sink.execute({
      type: 'session_message.grant', actor: 'system', scope: 'system', at, commandId: id,
      payload, payloadSha256: sha256Hex(canonicalJson(payload))
    })
    if (grant.kind !== 'accepted') return { status: 'rejected', code: 'target_not_allowed', message: '自动授权失败' }
  }
  // W32-C: every hop reports the grant that admitted it, resolved now — never the caller's echo.
  const hopGrantId = deliveryGateReads(deps.sink.handle).findActiveGrant(caller.sessionKey, target.sessionKey)?.grantId
  if (!hopGrantId) return { status: 'rejected', code: 'target_not_allowed', message: '会话授权不可用' }

  let result
  try {
    result = await dispatchMessage<{ runId: string }>(request.mode ?? 'auto', {
      targetIdle: () => !target.activeRunId,
      liveRunId: () => target.activeRunId ?? undefined,
      steerSupported: () => Boolean(target.activeRunId) && deps.steerSupported(target.activeRunId as string),
      ...(deps.canStop ? { canStop: deps.canStop } : {}),
      steer: (runId) => deps.steer(runId, request.message),
      stop: (runId) => deps.stop(runId),
      submit: async (claimMode) => {
        const runId = deps.newRunId()
        const command = submitCommand(deps.sink, {
          runId,
          identity: caller,
          permissionMode: targetMode,
          request,
          target: { provider: target.provider, profile: target.profile, cwd: target.cwd },
          targetWorkspaceKey: workspace,
          callerWorkspaceKey: workspace,
          grantId: hopGrantId,
          at
        })
        const claimed = { ...command, payload: { ...command.payload, claimMode } }
        const decision = deps.sink.execute({
          ...claimed,
          payloadSha256: sha256Hex(canonicalJson(claimed.payload))
        } as OrchestrationCommand)
        if (decision.kind === 'duplicate') return { runId }
        if (decision.kind === 'rejected') throw new SessionMessageRejection(decision.reason, decision.result ?? null)
        deps.pump?.()
        const accepted = decision.receipt.result as { runId?: string } | null
        return { runId: accepted?.runId ?? runId }
      }
    })
  } catch (error) {
    if (error instanceof SessionMessageRejection) return rejected(error.reason, error.detail)
    throw error
  }

  if (result.status === 'steered') {
    const steer = result.steer
    if (steer.status === 'rejected' || steer.status === 'unavailable' || steer.status === 'unknown') {
      const message = 'message' in steer && typeof steer.message === 'string' ? steer.message : '插话未送达'
      if (steer.status === 'unknown') {
        // It may already be in the turn. Recording it is what stops a retry from delivering twice.
        recordSteerDelivery(deps, caller, request, target.activeRunId ?? caller.runId, workspace, at, 'unknown')
      }
      return { status: 'rejected', code: 'orchestration_unavailable', message }
    }
    // A `restarted` steer waits for the next turn: the text is queued, not in the live turn.
    const delivery = steer.status === 'restarted' ? 'restarted' : 'steered'
    const runId = target.activeRunId ?? caller.runId
    const recorded = recordSteerDelivery(deps, caller, request, runId, workspace, at, delivery)
    if ('status' in recorded) return recorded
    const seq = recorded.seq
    return {
      status: 'accepted',
      runId,
      messageId: request.clientRequestId,
      delivery,
      hop: nextHop(caller.hop),
      grantId: hopGrantId,
      seq
    }
  }
  if (result.status === 'rejected') {
    return { status: 'rejected', code: 'invalid_request', message: result.message }
  }
  if (result.status === 'stopped_and_queued') {
    // The live run was stopped on the caller's behalf: say so instead of "queued", which reads as
    // "nothing else happened".
    const restarted = deps.sink.getRun(result.runId)
    return {
      status: 'accepted',
      runId: result.runId,
      messageId: request.clientRequestId,
      delivery: 'restarted',
      hop: nextHop(caller.hop),
      grantId: hopGrantId,
      seq: restarted?.intentSeq ?? 0
    }
  }
  const run = deps.sink.getRun(result.runId)
  return {
    status: 'accepted',
    runId: result.runId,
    messageId: request.clientRequestId,
    delivery: run?.lifecycle === 'queued' ? 'queued' : 'started',
    hop: nextHop(caller.hop),
    grantId: hopGrantId,
    seq: run?.intentSeq ?? 0,
    ...(run?.queuePosition ? { queuePosition: run.queuePosition } : {})
  }
}

/**
 * W32-A: one gate for every delivery kind. `decide()` covers a submitted run, but a steered delivery
 * never becomes a run, so the grant, the hop ceiling and the three ceilings are checked here first.
 */
function deliveryGate(
  deps: SessionMessagingDeps,
  caller: AgentCallerIdentity,
  request: SessionMessageRequest,
  workspaceKey: string,
  at: number
): SessionMessageResult | null {
  const reads = deliveryGateReads(deps.sink.handle)
  const hop = nextHop(caller.hop)
  if (hop > SESSION_MESSAGING_LIMITS.maxHop) {
    return { status: 'rejected', code: 'hop_limit_exceeded', message: `跳数 ${hop} 超过上限 ${SESSION_MESSAGING_LIMITS.maxHop}` }
  }
  const counters = [
    {
      kind: 'per_pair_per_minute' as const,
      scopeKey: `${caller.sessionKey}>${request.targetSessionKey}`,
      windowStart: Math.floor(at / SESSION_MESSAGING_LIMIT_WINDOWS_MS.perPair) * SESSION_MESSAGING_LIMIT_WINDOWS_MS.perPair,
      limit: SESSION_MESSAGING_LIMITS.perPairPerMinute
    },
    { kind: 'per_caller_run' as const, scopeKey: caller.runId, windowStart: 0, limit: SESSION_MESSAGING_LIMITS.perCallerRun },
    {
      kind: 'per_workspace_per_ten_minutes' as const,
      scopeKey: workspaceKey,
      windowStart: Math.floor(at / SESSION_MESSAGING_LIMIT_WINDOWS_MS.perWorkspace) * SESSION_MESSAGING_LIMIT_WINDOWS_MS.perWorkspace,
      limit: SESSION_MESSAGING_LIMITS.perWorkspacePerTenMinutes
    }
  ]
  for (const counter of counters) {
    const observed = reads.getLimitCount(counter.kind, counter.scopeKey, counter.windowStart)
    if (observed + 1 > counter.limit) {
      return { status: 'rejected', code: 'rate_limited', message: `已达到 ${counter.kind} 上限（${observed}/${counter.limit}）`, retryAfterMs: 1000 }
    }
  }
  return null
}

/** The steered delivery's ceiling rows: one command, so the counters the gate read are the ones charged. */
function recordSteerDelivery(
  deps: SessionMessagingDeps,
  caller: AgentCallerIdentity,
  request: SessionMessageRequest,
  runId: string,
  callerWorkspaceKey: string,
  at: number,
  delivery: 'steered' | 'restarted' | 'unknown'
): { seq: number } | SessionMessageResult {
  const payload = { runId, delivery, targetSessionKey: request.targetSessionKey, hop: nextHop(caller.hop) }
  const hopGrantId =
    deliveryGateReads(deps.sink.handle).findActiveGrant(caller.sessionKey, request.targetSessionKey)?.grantId ?? ''
  const decision = deps.sink.execute({
    type: 'session_message.sent',
    commandId: `session-message:${caller.sessionKey}:${request.clientRequestId}:sent`,
    actor: agentActor(caller),
    scope: 'system',
    at,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload)),
    agent: {
      sessionKey: caller.sessionKey,
      providerSessionKey: caller.providerSessionKey,
      runId: caller.runId,
      hop: caller.hop,
      grantId: hopGrantId,
      permissionMode: deps.callerPermissionMode(caller.runId),
      workspaceKey: callerWorkspaceKey
    }
  } as OrchestrationCommand)
  if (decision.kind === 'accepted') return { seq: decision.receipt.resultSeq ?? 0 }
  if (decision.kind === 'duplicate') return { seq: decision.receipt.resultSeq ?? 0 }
  return rejected(String(decision.reason), decision.result ?? null)
}

class SessionMessageRejection extends Error {
  constructor(
    readonly reason: string,
    readonly detail: Record<string, unknown> | null
  ) {
    super(reason)
    this.name = 'SessionMessageRejection'
  }
}
