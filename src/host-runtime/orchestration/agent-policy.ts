import {
  SESSION_MESSAGING_LIMITS,
  SESSION_MESSAGING_LIMIT_WINDOWS_MS,
  type SessionMessageLimitKind
} from '../../shared/session-messaging-limits'
import { isAgentPermissionMode, type AgentPermissionMode } from '../../shared/runtime-types'
import { defaultPermissionMode, permissionEffectWithinCaller } from '../../shared/permission-policy'
import { conversationAttentionKey } from '../../shared/session-attention'
import { sha256Hex } from './canonical-json'
import type { OrchestrationCommand } from './orchestrator-commands'
import { decideSessionDelegate } from './orchestrator-session-delegation'
import {
  acceptDecision,
  makeEffect,
  makeEvent,
  retryableReject,
  stickyReject,
  type DecisionResult,
  type OrchestratorReadView
} from './orchestrator-handlers'
import { isTerminalRunLifecycle } from './run-transitions'
import {
  isAgentActor,
  LOCAL_USER_ACTOR,
  type AgentCommandIdentity,
  type PendingOrchestrationEvent,
  type PendingOutboxEffect,
  type RunProjectionRow,
  type SessionMessageLimitIncrement
} from './types'

export interface AgentSendPlan {
  caller: AgentCommandIdentity
  hop: number
  counters: SessionMessageLimitIncrement[]
}

export function decideArtifactAuthorization(
  cmd: Extract<OrchestrationCommand, { type: 'artifact.authorize_publish' }>,
  view: OrchestratorReadView
): DecisionResult {
  const p = cmd.payload
  const session = view.getSession(p.sessionKey)
  const run = session?.activeRunId ? view.getRun(session.activeRunId) : undefined
  if (!p.providerSessionKey || cmd.actor !== `agent:${sha256Hex(p.providerSessionKey)}` ||
    !session || session.archivedAt !== null || session.sessionKey !== p.sessionKey ||
    (session.conversationId !== null && session.conversationId !== p.sessionKey) ||
    p.appSessionKey !== conversationAttentionKey(p.sessionKey) ||
    !run || run.sessionKey !== p.sessionKey || isTerminalRunLifecycle(run.lifecycle) ||
    (run.appRunId ?? run.runId) !== p.appRunId || run.provider !== p.providerId) {
    return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
  }
  if (!p.cwd || run.cwd !== p.cwd || session.cwd !== p.cwd) {
    return stickyReject(cmd, 'target_workspace_mismatch', { writeReceipt: true })
  }
  return acceptDecision(cmd, [], [], { sessionKey: p.sessionKey, runId: p.appRunId })
}

/** The accepted send's ceiling rows, emitted as one event so the projection writes them together. */
export function agentSentEvent(
  cmd: OrchestrationCommand,
  index: number,
  payload: { runId: string; sessionKey: string | null },
  plan: AgentSendPlan
): PendingOrchestrationEvent {
  return makeEvent(cmd, index, {
    type: 'session_message.sent',
    stream: `session_message:${plan.caller.sessionKey}`,
    sessionKey: payload.sessionKey,
    runId: payload.runId,
    payload: {
      runId: payload.runId,
      targetSessionKey: payload.sessionKey,
      hop: plan.hop,
      callerRunId: plan.caller.runId,
      ...(cmd.type === 'session_message.sent' ? { delivery: cmd.payload.delivery ?? 'unknown' } : {}),
      grantId: plan.caller.grantId,
      counters: plan.counters
    }
  })
}

export type AgentDecision =
  | { kind: 'none' }
  | { kind: 'decide'; result: DecisionResult }
  | { kind: 'allow'; send?: AgentSendPlan }

const IDENTITY_FIELDS = ['sessionKey', 'providerSessionKey', 'runId', 'grantId', 'workspaceKey'] as const

/** A rejected agent command keeps a receipt, so the reason and the observed count stay auditable. */
function agentReject(
  cmd: OrchestrationCommand,
  reason: 'agent_identity_incomplete' | 'target_workspace_mismatch' | 'permission_wider_than_caller' | 'cross_provider_permission_unsupported' | 'session_message_not_granted' | 'hop_limit_exceeded' | 'invalid_target' | 'agent_run_not_active' | 'rate_limited' | 'queue_full' | 'agent_commands_unsupported',
  code: string,
  message: string,
  sticky: boolean,
  extra: Record<string, unknown> = {}
): AgentDecision {
  return {
    kind: 'decide',
    result: {
      kind: 'rejected',
      reason,
      sticky,
      writeReceipt: true,
      result: { commandId: cmd.commandId, code, message, ...extra }
    }
  }
}

function identityProblem(identity: AgentCommandIdentity | undefined, options: { allowEmptyGrantId?: boolean } = {}): string | null {
  if (!identity) return 'no_identity'
  for (const field of IDENTITY_FIELDS) {
    const value = identity[field]
    if (options.allowEmptyGrantId && field === 'grantId' && value === '') continue
    if (typeof value !== 'string' || value.length === 0) return `missing_${field}`
  }
  if (!Number.isSafeInteger(identity.hop) || identity.hop < 0) return 'invalid_hop'
  return null
}

function runPermissionMode(run: RunProjectionRow | undefined): AgentPermissionMode {
  return isAgentPermissionMode(run?.permissionMode) ? run.permissionMode : 'default'
}

function isDescendantOf(view: OrchestratorReadView, ancestorRunId: string, candidateRunId: string): boolean {
  let current = view.getRun(candidateRunId)
  for (let depth = 0; current && depth < 32; depth += 1) {
    if (current.runId === ancestorRunId) return true
    if (!current.parentRunId) return false
    current = view.getRun(current.parentRunId)
  }
  return false
}

/** The grant is the only authority an agent has, and it is checked on every command. */
function grantProblem(
  view: OrchestratorReadView,
  identity: AgentCommandIdentity,
  targetSessionKey: string | null
): 'not_granted' | null {
  const grant = view.getGrant?.(identity.grantId) ?? (targetSessionKey ? view.findActiveGrant?.(identity.sessionKey, targetSessionKey) : undefined)
  if (!grant || grant.revokedAt !== null) return 'not_granted'
  if (grant.grantId !== identity.grantId) return 'not_granted'
  if (grant.callerSessionKey !== identity.sessionKey) return 'not_granted'
  if (targetSessionKey && grant.targetSessionKey !== targetSessionKey) return 'not_granted'
  return null
}

function limitCheck(
  view: OrchestratorReadView,
  cmd: OrchestrationCommand,
  kind: SessionMessageLimitKind,
  scopeKey: string,
  windowStart: number,
  limit: number
): AgentDecision | null {
  const observed = view.getLimitCount?.(kind, scopeKey, windowStart) ?? 0
  if (observed + 1 > limit) {
    return agentReject(cmd, 'rate_limited', 'rate_limited', `已达到 ${kind} 上限（${observed}/${limit}）`, false, {
      kind,
      scopeKey,
      observed,
      limit
    })
  }
  return null
}

/** W32-A: the three ceilings a delivery consumes, built in one place for every delivery kind. */
function ceilingCounters(
  cmd: OrchestrationCommand,
  identity: AgentCommandIdentity,
  targetSessionKey: string
): SessionMessageLimitIncrement[] {
  const pairWindow = Math.floor(cmd.at / SESSION_MESSAGING_LIMIT_WINDOWS_MS.perPair) * SESSION_MESSAGING_LIMIT_WINDOWS_MS.perPair
  const workspaceWindow =
    Math.floor(cmd.at / SESSION_MESSAGING_LIMIT_WINDOWS_MS.perWorkspace) * SESSION_MESSAGING_LIMIT_WINDOWS_MS.perWorkspace
  return [
    {
      kind: 'per_pair_per_minute',
      scopeKey: `${identity.sessionKey}>${targetSessionKey}`,
      windowStart: pairWindow,
      limit: SESSION_MESSAGING_LIMITS.perPairPerMinute
    },
    {
      kind: 'per_caller_run',
      scopeKey: identity.runId,
      windowStart: 0,
      limit: SESSION_MESSAGING_LIMITS.perCallerRun
    },
    {
      kind: 'per_workspace_per_ten_minutes',
      scopeKey: identity.workspaceKey,
      windowStart: workspaceWindow,
      limit: SESSION_MESSAGING_LIMITS.perWorkspacePerTenMinutes
    }
  ]
}

function ceilingProblem(
  view: OrchestratorReadView,
  cmd: OrchestrationCommand,
  counters: SessionMessageLimitIncrement[]
): AgentDecision | null {
  for (const counter of counters) {
    const decision = limitCheck(view, cmd, counter.kind, counter.scopeKey, counter.windowStart, counter.limit)
    if (decision) return decision
  }
  return null
}

/** A steered delivery has no run to submit, so its hop and ceilings are recorded by its own command. */
function decideSessionMessageSent(
  cmd: Extract<OrchestrationCommand, { type: 'session_message.sent' }>,
  view: OrchestratorReadView,
  identity: AgentCommandIdentity
): AgentDecision {
  const p = cmd.payload
  if (p.hop !== identity.hop + 1) {
    return agentReject(cmd, 'agent_identity_incomplete', 'invalid_request', '跳数与信封不一致', true)
  }
  if (p.hop > SESSION_MESSAGING_LIMITS.maxHop) {
    return agentReject(cmd, 'hop_limit_exceeded', 'hop_limit_exceeded', `跳数 ${p.hop} 超过上限 ${SESSION_MESSAGING_LIMITS.maxHop}`, true, {
      hop: p.hop,
      limit: SESSION_MESSAGING_LIMITS.maxHop
    })
  }
  const counters = ceilingCounters(cmd, identity, p.targetSessionKey)
  const exceeded = ceilingProblem(view, cmd, counters)
  if (exceeded) return exceeded
  return {
    kind: 'decide',
    result: acceptDecision(
      cmd,
      [agentSentEvent(cmd, 0, { runId: p.runId, sessionKey: p.targetSessionKey }, { caller: identity, hop: p.hop, counters })],
      [],
      { runId: p.runId, targetSessionKey: p.targetSessionKey, hop: p.hop }
    )
  }
}

function decideSend(
  cmd: Extract<OrchestrationCommand, { type: 'run.submit' }>,
  view: OrchestratorReadView,
  identity: AgentCommandIdentity,
  callerRun: RunProjectionRow
): AgentDecision {
  const p = cmd.payload
  const targetSessionKey = p.sessionKey
  if (!targetSessionKey) {
    return agentReject(cmd, 'invalid_target', 'session_not_found', '目标会话不存在', true)
  }
  const target = view.getSession(targetSessionKey)
  if (!target) {
    return agentReject(cmd, 'invalid_target', 'session_not_found', '目标会话不存在', true)
  }
  if (target.archivedAt !== null) {
    return agentReject(cmd, 'invalid_target', 'target_not_allowed', '目标会话已归档', true)
  }
  const targetWorkspaceKey = p.workspaceKey ?? target.cwd ?? ''
  const workspaceMatches =
    identity.workspaceKey.length > 0 && targetWorkspaceKey.length > 0
      ? identity.workspaceKey === targetWorkspaceKey
      : Boolean(callerRun.cwd) && callerRun.cwd === target.cwd
  if (!workspaceMatches) {
    return agentReject(cmd, 'target_workspace_mismatch', 'target_workspace_mismatch', '目标会话不在同一工作区', true)
  }

  const callerMode = runPermissionMode(callerRun)
  const callerProvider = callerRun.provider ?? view.getSession(identity.sessionKey)?.provider ?? null
  const requestedMode: AgentPermissionMode | null = p.permissionMode === undefined
    ? defaultPermissionMode(target.provider)
    : isAgentPermissionMode(p.permissionMode) ? p.permissionMode : 'default'
  if (!requestedMode || !permissionEffectWithinCaller(callerProvider, callerMode, target.provider ?? null, requestedMode)) {
    return agentReject(
      cmd,
      'permission_wider_than_caller',
      'permission_wider_than_caller',
      `目标权限档位 "${requestedMode ?? 'unknown'}" 高于发起方 "${callerMode}"`,
      true,
      { callerMode, requestedMode }
    )
  }
  const hop = p.hop ?? identity.hop + 1
  if (hop !== identity.hop + 1) {
    return agentReject(cmd, 'agent_identity_incomplete', 'invalid_request', '跳数与信封不一致', true)
  }
  if (hop > SESSION_MESSAGING_LIMITS.maxHop) {
    return agentReject(cmd, 'hop_limit_exceeded', 'hop_limit_exceeded', `跳数 ${hop} 超过上限 ${SESSION_MESSAGING_LIMITS.maxHop}`, true, {
      hop,
      limit: SESSION_MESSAGING_LIMITS.maxHop
    })
  }

  const counters = ceilingCounters(cmd, identity, targetSessionKey)
  const exceeded = ceilingProblem(view, cmd, counters)
  if (exceeded) return exceeded
  if (p.claimMode === 'queued') {
    const queued = view.listQueuedRuns?.(targetSessionKey).length ?? 0
    if (queued >= SESSION_MESSAGING_LIMITS.queuedPerTarget) {
      return agentReject(
        cmd,
        'queue_full',
        'queue_full',
        `目标会话排队已满（${queued}/${SESSION_MESSAGING_LIMITS.queuedPerTarget}）`,
        false,
        { observed: queued, limit: SESSION_MESSAGING_LIMITS.queuedPerTarget }
      )
    }
  }
  return { kind: 'allow', send: { caller: identity, hop, counters } }
}

function decideSessionStopSubtasks(
  cmd: Extract<OrchestrationCommand, { type: 'session.stop_subtasks' }>,
  view: OrchestratorReadView,
  identity: AgentCommandIdentity
): AgentDecision {
  if (cmd.payload.sessionKey !== identity.sessionKey) {
    return agentReject(cmd, 'invalid_target', 'target_not_allowed', '只能停止自己会话里的子任务', true)
  }
  const children = view
    .listNonTerminalChildRunsBySession(cmd.payload.sessionKey)
    .filter((child) => isDescendantOf(view, identity.runId, child.runId))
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
        payload: { runId: child.runId, cascadeRoot: child.parentRunId ?? identity.runId }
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
  return {
    kind: 'decide',
    result: acceptDecision(cmd, events, effects, {
      sessionKey: cmd.payload.sessionKey,
      stoppedCount: events.length
    })
  }
}

/**
 * W32-A P1: the only agent commands the orchestrator accepts, and the proof each one needs. Every
 * refusal carries a receipt, so an agent's rejected attempt is auditable instead of silent.
 */
export function decideAgentActor(cmd: OrchestrationCommand, view: OrchestratorReadView): AgentDecision {
  const approved = cmd.actor === LOCAL_USER_ACTOR && cmd.type === 'run.submit'
  if (!approved && !isAgentActor(cmd.actor)) return { kind: 'none' }
  const identity = cmd.agent
  // An agent command with no identity at all is the pre-W32-A shape: refuse it the same retryable
  // way as before. A command that claims an identity but omits a field is a distinct, sticky refusal.
  if (!identity) return { kind: 'decide', result: retryableReject('agent_commands_unsupported') }
  const problem = identityProblem(identity, { allowEmptyGrantId: cmd.type === 'session.delegate' })
  if (problem) {
    return agentReject(cmd, 'agent_identity_incomplete', 'invalid_request', `agent 身份不完整：${problem}`, true, {
      problem
    })
  }
  let callerRun = view.getRun(identity.runId)
  if (!callerRun) {
    const active = view.getSession(identity.sessionKey)?.activeRunId
    const row = active ? view.getRun(active) : undefined
    if (row?.appRunId === identity.runId) callerRun = row
  }
  if (approved) {
    const prefix = 'session-message:approval:'
    const suffix = ':send'
    let requestId = ''
    if (cmd.commandId.startsWith(prefix) && cmd.commandId.endsWith(suffix)) {
      try {
        requestId = decodeURIComponent(cmd.commandId.slice(prefix.length, -suffix.length))
      } catch {
        requestId = ''
      }
    }
    const canonical = requestId.length > 0 && cmd.commandId === `${prefix}${encodeURIComponent(requestId)}${suffix}`
    const row = canonical ? view.pendingMessage?.(requestId) : undefined
    if (!row || row.expiresAt <= cmd.at || row.caller !== identity.sessionKey ||
        row.target !== cmd.payload.sessionKey || row.runId !== identity.runId ||
        row.providerKey !== identity.providerSessionKey || identity.hop !== (callerRun?.hop ?? 0) ||
        ![`grant:${requestId}`, `grant:once:${requestId}`].includes(identity.grantId)) {
      return agentReject(cmd, 'invalid_target', 'target_not_allowed', '确认请求无效', true)
    }
  }
  if (!callerRun || callerRun.sessionKey !== identity.sessionKey || (!approved && isTerminalRunLifecycle(callerRun.lifecycle))) {
    return agentReject(cmd, 'agent_run_not_active', 'invalid_request', '发起 run 已结束或不属于该会话', false)
  }
  const stopTarget = cmd.type === 'run.stop' ? view.getRun(cmd.payload.runId) : undefined
  const targetSessionKey =
    cmd.type === 'run.submit' ? cmd.payload.sessionKey :
      cmd.type === 'session_message.sent' ? cmd.payload.targetSessionKey :
        stopTarget?.sessionKey !== identity.sessionKey ? stopTarget?.sessionKey ?? null : null
  if (cmd.type !== 'session.delegate' && grantProblem(view, identity, targetSessionKey)) {
    return agentReject(cmd, 'session_message_not_granted', 'target_not_allowed', '没有到目标会话的有效授权', true)
  }

  switch (cmd.type) {
    case 'run.submit':
      return decideSend(cmd, view, identity, callerRun)
    case 'session.delegate': {
      const callerSession = view.getSession(identity.sessionKey)
      if (!callerSession) {
        return agentReject(cmd, 'agent_run_not_active', 'caller_not_active', '发起会话不存在', false)
      }
      return { kind: 'decide', result: decideSessionDelegate(cmd, view, identity, callerRun, callerSession) }
    }
    case 'run.stop': {
      if (!isDescendantOf(view, identity.runId, cmd.payload.runId)) {
        return agentReject(cmd, 'invalid_target', 'target_not_allowed', '只能停止自己这条链上的 run', true)
      }
      return { kind: 'allow' }
    }
    case 'session_message.sent':
      return decideSessionMessageSent(cmd, view, identity)
    case 'session.stop_subtasks':
      return decideSessionStopSubtasks(cmd, view, identity)
    case 'turn.record_delivery':
      return { kind: 'allow' }
    default:
      return { kind: 'decide', result: retryableReject('agent_commands_unsupported') }
  }
}
