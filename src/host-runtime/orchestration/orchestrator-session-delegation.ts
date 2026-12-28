import { SESSION_MESSAGING_LIMITS, SESSION_MESSAGING_LIMIT_WINDOWS_MS } from '../../shared/session-messaging-limits'
import { isAgentPermissionMode, type AgentPermissionMode } from '../../shared/runtime-types'
import { permissionEffectWithinCaller } from '../../shared/permission-policy'
import { SESSION_DELEGATION_LIMITS } from '../../shared/session-delegation'
import { buildRunStartEffectPayload } from './run-start-effect'
import { sha256Hex } from './canonical-json'
import type { OrchestrationCommand, RunSubmitPayload } from './orchestrator-commands'
import {
  acceptDecision,
  makeEffect,
  makeEvent,
  retryableReject,
  stickyReject,
  type DecisionResult,
  type OrchestratorReadView
} from './orchestrator-handlers'
import type { AgentCommandIdentity, DelegationProjectionRow, PendingOrchestrationEvent, RunProjectionRow, SessionMessageLimitIncrement } from './types'
import { INLINE_BODY_MAX_BYTES, isAgentActor, isPeerActor, LOCAL_USER_ACTOR } from './types'
import { isProjectFollowup } from './run-metadata'
import { isTerminalRunLifecycle } from './run-transitions'
import { grantExplicitlyRevoked } from './event-sink-queries'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SHA256 = /^[a-f0-9]{64}$/
const PROVIDER_ID = /^[A-Za-z0-9._:-]{1,80}$/
const PROFILE_ID = /^[A-Za-z0-9._:-]{1,160}$/

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key))
}

function validBody(body: unknown): body is { storage: 'inline' | 'external'; sha256: string; bytes: number; inline?: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const candidate = body as Record<string, unknown>
  if (!hasOnlyKeys(candidate, ['storage', 'sha256', 'bytes', 'inline'])) return false
  if (candidate.storage !== 'inline' && candidate.storage !== 'external') return false
  if (typeof candidate.sha256 !== 'string' || !SHA256.test(candidate.sha256)) return false
  if (!Number.isSafeInteger(candidate.bytes) || Number(candidate.bytes) < 1) return false
  if (candidate.storage === 'inline' && typeof candidate.inline !== 'string') return false
  if (candidate.storage === 'external' && candidate.inline !== undefined) return false
  return true
}

function delegationCounters(cmd: OrchestrationCommand, identity: AgentCommandIdentity, targetSessionKey: string): SessionMessageLimitIncrement[] {
  const pairWindow = Math.floor(cmd.at / SESSION_MESSAGING_LIMIT_WINDOWS_MS.perPair) * SESSION_MESSAGING_LIMIT_WINDOWS_MS.perPair
  const workspaceWindow = Math.floor(cmd.at / SESSION_MESSAGING_LIMIT_WINDOWS_MS.perWorkspace) * SESSION_MESSAGING_LIMIT_WINDOWS_MS.perWorkspace
  return [
    {
      kind: 'per_pair_per_minute',
      scopeKey: `${identity.sessionKey}>${targetSessionKey}`,
      windowStart: pairWindow,
      limit: SESSION_MESSAGING_LIMITS.perPairPerMinute
    },
    { kind: 'per_caller_run', scopeKey: identity.runId, windowStart: 0, limit: SESSION_MESSAGING_LIMITS.perCallerRun },
    {
      kind: 'per_workspace_per_ten_minutes',
      scopeKey: identity.workspaceKey,
      windowStart: workspaceWindow,
      limit: SESSION_MESSAGING_LIMITS.perWorkspacePerTenMinutes
    }
  ]
}

function limitExceeded(view: OrchestratorReadView, counters: SessionMessageLimitIncrement[]): SessionMessageLimitIncrement | null {
  for (const counter of counters) {
    const observed = view.getLimitCount?.(counter.kind, counter.scopeKey, counter.windowStart) ?? 0
    if (observed + 1 > counter.limit) return counter
  }
  return null
}

function invalid(cmd: OrchestrationCommand, message: string): DecisionResult {
  return { kind: 'rejected', reason: 'invalid_target', sticky: true, writeReceipt: true, result: { commandId: cmd.commandId, code: 'invalid_request', message } }
}

function rejectFor(
  cmd: OrchestrationCommand,
  reason: Parameters<typeof stickyReject>[1],
  code: string,
  message: string,
  extra: Record<string, unknown> = {}
): DecisionResult {
  return { kind: 'rejected', reason, sticky: true, writeReceipt: true, result: { commandId: cmd.commandId, code, message, ...extra } }
}

export function decideSessionDelegate(
  cmd: Extract<OrchestrationCommand, { type: 'session.delegate' }>,
  view: OrchestratorReadView,
  identity: AgentCommandIdentity,
  callerRun: ReturnType<OrchestratorReadView['getRun']> & object,
  callerSession: ReturnType<OrchestratorReadView['getSession']> & object
): DecisionResult {
  const p = cmd.payload
  if (cmd.actor !== `agent:${identity.providerSessionKey}` || !isAgentActor(cmd.actor)) return invalid(cmd, '调用身份不匹配')
  if (!p || typeof p !== 'object') return invalid(cmd, '委派参数无效')
  if (p.parentSessionKey !== identity.sessionKey || p.parentRunId !== callerRun.runId || p.callerActor !== cmd.actor) {
    return invalid(cmd, '委派父身份不一致')
  }
  if (callerRun.sessionKey !== callerSession.sessionKey || callerSession.activeRunId !== callerRun.runId) {
    return rejectFor(cmd, 'invalid_target', 'caller_not_active', '发起运行已不在活动状态')
  }
  if (callerRun.stopState !== null || callerSession.archivedAt !== null) {
    return rejectFor(cmd, 'invalid_target', 'caller_not_active', '发起会话已停止或归档')
  }
  if (view.isMessagingEnabled && !view.isMessagingEnabled(callerSession.sessionKey)) {
    return rejectFor(cmd, 'session_message_not_granted', 'target_not_allowed', '会话消息已关闭')
  }
  // A child run's own admitting grant is the authority that keeps it in the collaboration.
  // Only a revocation the durable projection proves automatic leaves a live run collaborating;
  // explicit or unprovable revocations remove that authority.
  if (callerRun.grantId && view.getGrant) {
    const admitting = view.getGrant(callerRun.grantId)
    if (!admitting || grantExplicitlyRevoked(admitting)) {
      return rejectFor(cmd, 'session_message_not_granted', 'target_not_allowed', '发起会话的授权已撤销')
    }
  }
  if (typeof p.delegationId !== 'string' || !UUID.test(p.delegationId) ||
      typeof p.childSessionKey !== 'string' || !UUID.test(p.childSessionKey) ||
      typeof p.firstRunId !== 'string' || !UUID.test(p.firstRunId)) {
    return invalid(cmd, '预留身份无效')
  }
  if (typeof p.clientRequestId !== 'string' || p.clientRequestId.length === 0 ||
      p.clientRequestId.length > SESSION_DELEGATION_LIMITS.clientRequestIdChars) {
    return invalid(cmd, 'clientRequestId 无效')
  }
  if (typeof p.title !== 'string' || p.title.length === 0 || p.title.length > SESSION_DELEGATION_LIMITS.titleChars) {
    return invalid(cmd, '标题无效')
  }
  if (typeof p.intentSha256 !== 'string' || !SHA256.test(p.intentSha256) ||
      typeof p.taskSha256 !== 'string' || !SHA256.test(p.taskSha256)) {
    return invalid(cmd, '任务摘要无效')
  }
  if (!validBody(p.body) || p.body.bytes > SESSION_DELEGATION_LIMITS.taskBytes || p.body.sha256 !== p.taskSha256) {
    return invalid(cmd, '任务正文无效')
  }
  const target = p.target
  if (!target || typeof target !== 'object' || !hasOnlyKeys(target as unknown as Record<string, unknown>,
    ['providerId', 'agentProfileId', 'runtimeProvider', 'model', 'effort', 'permissionMode', 'cwd', 'workspaceKey'])) {
    return invalid(cmd, '目标配置无效')
  }
  if (typeof target.providerId !== 'string' || !PROVIDER_ID.test(target.providerId)) return invalid(cmd, '目标 Provider 无效')
  if (target.agentProfileId !== null && (typeof target.agentProfileId !== 'string' || !PROFILE_ID.test(target.agentProfileId))) {
    return invalid(cmd, '目标 Profile 无效')
  }
  if (target.runtimeProvider !== null && (typeof target.runtimeProvider !== 'string' || !PROVIDER_ID.test(target.runtimeProvider))) {
    return invalid(cmd, '目标运行通道无效')
  }
  if (target.model !== undefined) {
    const model = target.model as Record<string, unknown>
    if (!model || typeof model !== 'object' || !hasOnlyKeys(model, ['id', 'providerId']) ||
        typeof model.id !== 'string' || model.id.length === 0 || model.id.length > SESSION_DELEGATION_LIMITS.modelIdChars) {
      return invalid(cmd, '目标模型无效')
    }
    if (model.providerId !== undefined && (typeof model.providerId !== 'string' || model.providerId.length === 0 ||
        model.providerId.length > SESSION_DELEGATION_LIMITS.modelIdChars)) return invalid(cmd, '目标模型上游无效')
  }
  if (target.effort !== undefined && (typeof target.effort !== 'string' || target.effort.length === 0 ||
      target.effort.length > SESSION_DELEGATION_LIMITS.effortChars)) return invalid(cmd, '目标 effort 无效')
  if (!isAgentPermissionMode(target.permissionMode)) return invalid(cmd, '目标权限档位无效')
  if (typeof target.cwd !== 'string' || target.cwd.length === 0 || typeof target.workspaceKey !== 'string' || target.workspaceKey.length === 0) {
    return invalid(cmd, '目标工作区无效')
  }
  if (callerSession.cwd !== target.cwd || callerRun.cwd !== target.cwd) {
    return rejectFor(cmd, 'target_workspace_mismatch', 'target_workspace_mismatch', '委派目标必须在发起会话的工作区')
  }
  if (identity.workspaceKey !== target.workspaceKey) {
    return rejectFor(cmd, 'target_workspace_mismatch', 'target_workspace_mismatch', '委派目标工作区已变化')
  }
  const callerMode: AgentPermissionMode = isAgentPermissionMode(callerRun.permissionMode) ? callerRun.permissionMode : 'default'
  const callerProvider = callerRun.provider ?? callerSession.provider ?? null
  if (!permissionEffectWithinCaller(callerProvider, callerMode, target.providerId, target.permissionMode)) {
    return rejectFor(
      cmd,
      'permission_wider_than_caller',
      'permission_wider_than_caller',
      `目标权限档位 "${target.permissionMode}" 高于发起方 "${callerMode}"`,
      { callerMode, requestedMode: target.permissionMode }
    )
  }
  const hop = p.hop
  if (hop !== identity.hop + 1) return invalid(cmd, '跳数与调用身份不一致')
  if (hop > SESSION_MESSAGING_LIMITS.maxHop) {
    return rejectFor(cmd, 'hop_limit_exceeded', 'hop_limit_exceeded', `跳数 ${hop} 超过上限 ${SESSION_MESSAGING_LIMITS.maxHop}`, {
      hop, limit: SESSION_MESSAGING_LIMITS.maxHop
    })
  }
  if (p.parentRunId === p.firstRunId || p.parentSessionKey === p.childSessionKey) return invalid(cmd, '子身份与父身份冲突')
  const existing = view.getDelegationByClientRequest?.(p.parentSessionKey, p.clientRequestId)
  if (existing) {
    if (existing.intentSha256 !== p.intentSha256) {
      return rejectFor(cmd, 'command_payload_conflict', 'command_payload_conflict', '同一 clientRequestId 的委派内容不一致')
    }
    const original = view.getReceipt(cmd.commandId, existing.callerActor)
    if (original?.status === 'accepted') return { kind: 'duplicate', receipt: original }
    return rejectFor(cmd, 'duplicate_client_request_id', 'duplicate_client_request_id', '该委派请求已受理，请按原任务查询')
  }
  if (view.getSession(p.childSessionKey) || view.getRun(p.firstRunId) || view.getDelegation?.(p.delegationId)) {
    return rejectFor(cmd, 'invalid_target', 'duplicate_client_request_id', '预留身份已被占用')
  }
  const counters = delegationCounters(cmd, identity, p.childSessionKey)
  const exceeded = limitExceeded(view, counters)
  if (exceeded) {
    const observed = view.getLimitCount?.(exceeded.kind, exceeded.scopeKey, exceeded.windowStart) ?? 0
    return {
      kind: 'rejected', reason: 'rate_limited', sticky: false, writeReceipt: false,
      result: { commandId: cmd.commandId, code: 'rate_limited', message: `已达到 ${exceeded.kind} 上限（${observed}/${exceeded.limit}）`, kind: exceeded.kind, scopeKey: exceeded.scopeKey, observed, limit: exceeded.limit }
    }
  }
  const event = makeEvent(cmd, 0, {
    type: 'session.delegated',
    stream: `session:${p.childSessionKey}`,
    sessionKey: p.childSessionKey,
    cwd: target.cwd,
    payload: {
      delegationId: p.delegationId,
      parentSessionKey: p.parentSessionKey,
      parentRunId: p.parentRunId,
      callerActor: cmd.actor,
      clientRequestId: p.clientRequestId,
      intentSha256: p.intentSha256,
      childSessionKey: p.childSessionKey,
      firstRunId: p.firstRunId,
      title: p.title,
      taskSha256: p.taskSha256,
      body: p.body,
      target,
      callerPermissionMode: callerMode,
      hop,
      counters
    }
  })
  const effect = makeEffect(cmd, 0, {
    kind: 'session.delegate.create',
    payload: {
      delegationId: p.delegationId,
      parentSessionKey: p.parentSessionKey,
      parentRunId: p.parentRunId,
      childSessionKey: p.childSessionKey,
      firstRunId: p.firstRunId,
      clientRequestId: p.clientRequestId,
      providerId: target.providerId,
      agentProfileId: target.agentProfileId,
      cwd: target.cwd,
      intentSha256: p.intentSha256,
      taskSha256: p.taskSha256
    },
    state: 'pending',
    expiresAt: null,
    leaseOwner: null,
    claimedAt: null
  })
  return acceptDecision(cmd, [event], [effect], {
    status: 'accepted',
    taskId: p.firstRunId,
    parentRunId: p.parentRunId,
    sessionKey: p.childSessionKey,
    runId: p.firstRunId,
    stage: 'accepted',
    target,
    clientRequestId: p.clientRequestId
  })
}

function rowRunDetail(row: DelegationProjectionRow, task: string): string {
  const target = row.target
  return JSON.stringify({
    providerId: target.providerId,
    cwd: target.cwd,
    prompt: task,
    ...(target.agentProfileId ? { agentProfileId: target.agentProfileId } : {}),
    ...(target.runtimeProvider ? { runtimeProvider: target.runtimeProvider } : {}),
    ...(target.model ? { modelId: target.model.id } : {}),
    ...(target.model?.providerId ? { modelProviderId: target.model.providerId } : {}),
    ...(target.effort ? { effort: target.effort } : {}),
    permissionMode: target.permissionMode
  })
}

function preparedRunBody(row: DelegationProjectionRow, provided: unknown): { body: { storage: 'inline' | 'external'; sha256: string; bytes: number; inline?: string }; detailSha256: string } | null {
  if (validBody(provided)) return { body: provided, detailSha256: provided.sha256 }
  if (row.body.storage !== 'inline' || typeof row.body.inline !== 'string') return null
  const detail = rowRunDetail(row, row.body.inline)
  const bytes = Buffer.byteLength(detail, 'utf8')
  if (bytes > INLINE_BODY_MAX_BYTES) return null
  const sha256 = sha256Hex(detail)
  return { body: { storage: 'inline', sha256, bytes, inline: detail }, detailSha256: sha256 }
}

export interface DelegationDispatchBlocker {
  reason: 'invalid_target' | 'target_workspace_mismatch' | 'session_message_not_granted'
  code: 'caller_not_active' | 'target_not_allowed' | 'target_workspace_mismatch'
  message: string
}

/**
 * Re-evaluates the parent before completion commits the reserved child or before that child's
 * first dispatch. A naturally finished parent (`settled` / `failed` with no stop request, or an
 * `interrupted` run without a stop request such as a daemon restart) keeps its accepted intent;
 * an explicit stop, deletion, archive, workspace change, or a new user run taking over the parent
 * session withholds the first dispatch. A waiting queue entry or a host wake is not a takeover.
 * Authorization is rechecked at completion and again before the first dispatch: only an explicit
 * (or unprovable) revocation withdraws the parent admission, while an automatic revocation from
 * a naturally finished parent keeps its accepted intent.
 */
export function delegationDispatchBlocker(
  view: OrchestratorReadView,
  row: Pick<DelegationProjectionRow, 'parentSessionKey' | 'parentRunId'> & { target: { cwd: string } }
): DelegationDispatchBlocker | undefined {
  const parentSession = view.getSession(row.parentSessionKey)
  if (!parentSession) return { reason: 'invalid_target', code: 'caller_not_active', message: '发起会话已删除' }
  if (parentSession.archivedAt !== null) return { reason: 'invalid_target', code: 'caller_not_active', message: '发起会话已归档' }
  if (view.isMessagingEnabled && !view.isMessagingEnabled(row.parentSessionKey)) {
    return { reason: 'session_message_not_granted', code: 'target_not_allowed', message: '发起会话消息已关闭' }
  }
  const parentRun = view.getRun(row.parentRunId)
  if (!parentRun) return { reason: 'invalid_target', code: 'caller_not_active', message: '发起运行不存在' }
  // An interrupted run without a stop request only lost its parent call (for example a daemon
  // restart), which does not withdraw the accepted first dispatch.
  if (parentRun.stopState === 'requested' ||
      parentRun.lifecycle === 'cancelled' || parentRun.lifecycle === 'rolled_back') {
    return { reason: 'invalid_target', code: 'caller_not_active', message: '发起运行已显式停止' }
  }
  const activeRunId = parentSession.activeRunId
  if (activeRunId && activeRunId !== row.parentRunId) {
    const activeRun = view.getRun(activeRunId)
    if (activeRun && activeRun.sessionKey === row.parentSessionKey &&
        !isTerminalRunLifecycle(activeRun.lifecycle) && activeRun.lifecycle !== 'queued' &&
        activeRun.ownerActor !== 'system') {
      return { reason: 'invalid_target', code: 'caller_not_active', message: '发起会话已被用户接管' }
    }
  }
  if ((parentSession.cwd ?? null) !== row.target.cwd || (parentRun.cwd ?? null) !== row.target.cwd) {
    return { reason: 'target_workspace_mismatch', code: 'target_workspace_mismatch', message: '发起会话上下文已变化' }
  }
  const grantId = parentRun.grantId ?? null
  if (grantId) {
    const grant = view.getGrant?.(grantId)
    // An automatic revocation (for example messaging toggled on another session) keeps a naturally
    // finished parent's accepted intent, matching parentClosed. Only a revocation the durable
    // projection proves automatic is exempt; explicit, unprovable, and missing grants all block.
    if (!grant || grantExplicitlyRevoked(grant)) {
      return { reason: 'session_message_not_granted', code: 'target_not_allowed', message: '发起会话的授权已撤销' }
    }
  }
  return undefined
}

function followupBlocker(
  view: OrchestratorReadView,
  run: RunProjectionRow,
  verifyBinding: (task: RunProjectionRow, parent: RunProjectionRow) => boolean
): DelegationDispatchBlocker | undefined {
  const invalid = { reason: 'invalid_target', code: 'target_not_allowed', message: '续派目标已变化' } as const
  const child = run.sessionKey ? view.getSession(run.sessionKey) : undefined
  const parent = run.parentRunId ? view.getRun(run.parentRunId) : undefined
  const root = parent?.sessionKey ? view.getSession(parent.sessionKey) : undefined
  if (!root || root.conversationId !== root.sessionKey || root.parentSessionKey || root.lineage ||
      !parent || parent.parentRunId || parent.grantId || parent.intentSeq >= run.intentSeq ||
      (parent.origin !== 'local' && parent.origin !== 'remote') ||
      (parent.ownerActor !== LOCAL_USER_ACTOR && !isPeerActor(parent.ownerActor))) return invalid
  const blocker = delegationDispatchBlocker(view, {
    parentSessionKey: root.sessionKey, parentRunId: parent.runId, target: { cwd: run.cwd ?? '' }
  })
  if (blocker) return blocker
  if (!child || child.conversationId !== child.sessionKey || child.archivedAt !== null ||
      child.parentSessionKey !== root.sessionKey || child.lineage?.kind !== 'delegated' ||
      typeof child.lineage.taskId !== 'string' || child.lineage.source?.sessionKey !== root.sessionKey ||
      typeof child.lineage.source.runId !== 'string' || child.cwd !== run.cwd ||
      child.provider !== run.provider || child.profile !== run.profile ||
      (child.activeRunId && child.activeRunId !== run.runId) || run.stopState ||
      run.origin !== 'agent' || !isAgentActor(run.ownerActor)) return invalid
  const first = view.getRun(child.lineage.taskId)
  if (!first || first.sessionKey !== child.sessionKey || first.origin !== 'agent' ||
      first.parentRunId !== child.lineage.source.runId || first.lifecycle !== 'settled' ||
      view.getRun(child.lineage.source.runId)?.sessionKey !== root.sessionKey ||
      first.intentSeq >= run.intentSeq || first.cwd !== run.cwd || first.provider !== run.provider ||
      first.profile !== run.profile || first.permissionMode !== run.permissionMode ||
      !run.permissionMode || !parent.permissionMode ||
      !permissionEffectWithinCaller(parent.provider, parent.permissionMode, run.provider, run.permissionMode)) return invalid
  const grant = run.grantId ? view.getGrant?.(run.grantId) : undefined
  if (!grant || grant.grantId !== first.grantId || grant.revokedAt !== null ||
      grant.callerSessionKey !== root.sessionKey || grant.targetSessionKey !== child.sessionKey ||
      !view.isMessagingEnabled?.(child.sessionKey) || !view.isMessagingEnabled(root.sessionKey)) {
    return { reason: 'session_message_not_granted', code: 'target_not_allowed', message: '续派授权已失效' }
  }
  // A completed user turn still owns the conversation, even after its active pointer cleared.
  if (!view.listSessionRunsAfter || view.listSessionRunsAfter(root.sessionKey, parent.intentSeq + 1)
    .some(row => row.lifecycle !== 'queued' && (row.origin === 'local' || row.origin === 'remote'))) {
    return { reason: 'invalid_target', code: 'caller_not_active', message: '发起会话已被用户接管' }
  }
  for (const row of view.listSessionRunsAfter(child.sessionKey, first.intentSeq + 1)) {
    if (row.runId === run.runId) continue
    if (!isProjectFollowup(row.intentCommandId) || row.origin !== 'agent' || row.lifecycle !== 'settled' ||
        row.grantId !== grant.grantId || row.intentSeq > run.intentSeq) return invalid
  }
  return verifyBinding(run, parent) ? undefined : invalid
}

/** Recheck only pending direct delegations. Ordinary messages in the child retain their own policy. */
export function recheckDelegatedRunBeforeDispatch(
  view: OrchestratorReadView,
  runId: string,
  verifyFollowupBinding: (task: RunProjectionRow, parent: RunProjectionRow) => boolean
): DelegationDispatchBlocker | undefined {
  const run = view.getRun(runId)
  if (!run) return undefined
  if (run.lifecycle !== 'recorded' && run.lifecycle !== 'queued') return undefined
  if (isProjectFollowup(run.intentCommandId)) return followupBlocker(view, run, verifyFollowupBinding)
  const session = run.sessionKey ? view.getSession(run.sessionKey) : undefined
  const lineage = session?.lineage?.kind === 'delegated' && session.lineage.taskId === runId
    ? session.lineage
    : undefined
  if (!lineage && !(run.intentCommandId ?? '').startsWith('session-delegation-complete:')) return undefined
  const parentRunId = run.parentRunId ?? lineage?.source.runId ?? ''
  const parentRun = parentRunId ? view.getRun(parentRunId) : undefined
  const parentSessionKey = lineage?.source.sessionKey ?? parentRun?.sessionKey ?? session?.parentSessionKey ?? ''
  return delegationDispatchBlocker(view, {
    parentSessionKey,
    parentRunId,
    target: { cwd: run.cwd ?? '' }
  })
}

function completionContext(cmd: OrchestrationCommand, view: OrchestratorReadView, row: DelegationProjectionRow): DecisionResult | undefined {
  if (view.getSession(row.childSessionKey) || view.getRun(row.firstRunId)) {
    return rejectFor(cmd, 'invalid_target', 'invalid_request', '子会话身份已被占用')
  }
  const blocker = delegationDispatchBlocker(view, row)
  if (blocker) return rejectFor(cmd, blocker.reason, blocker.code, blocker.message)
  return undefined
}

export function decideSessionDelegationComplete(
  cmd: Extract<OrchestrationCommand, { type: 'session.delegation.complete' }>,
  view: OrchestratorReadView
): DecisionResult {
  if (cmd.actor !== 'system') return retryableReject('device_not_authorized')
  const p = cmd.payload
  if (!p || typeof p.delegationId !== 'string' || typeof p.grantId !== 'string' || p.grantId.length === 0 || p.grantId.length > 256) {
    return invalid(cmd, '完成参数无效')
  }
  const row = view.getDelegation?.(p.delegationId)
  if (!row) return rejectFor(cmd, 'invalid_target', 'task_not_found', '委派任务不存在')
  if (row.stage === 'failed') return rejectFor(cmd, 'illegal_transition', 'invalid_request', '委派已失败')
  if (row.stage !== 'accepted') return rejectFor(cmd, 'illegal_transition', 'invalid_request', '委派已完成建档')
  const contextProblem = completionContext(cmd, view, row)
  if (contextProblem) return contextProblem
  const prepared = preparedRunBody(row, (p as unknown as Record<string, unknown>).runBody)
  if (!prepared) return invalid(cmd, '缺少首轮任务正文')
  const role: AgentPermissionMode = isAgentPermissionMode(row.callerPermissionMode) ? row.callerPermissionMode : 'default'
  const parentSession = view.getSession(row.parentSessionKey)
  const callerProvider = view.getRun(row.parentRunId)?.provider ?? parentSession?.provider ?? null
  if (!permissionEffectWithinCaller(callerProvider, role, row.target.providerId, row.target.permissionMode)) {
    return rejectFor(cmd, 'permission_wider_than_caller', 'permission_wider_than_caller', '委派目标权限高于发起方或无法证明不超过发起方')
  }
  const target = row.target
  const bodyDescriptor = { storage: prepared.body.storage, sha256: prepared.body.sha256, bytes: prepared.body.bytes }
  const selection = {
    ...(target.model ? { modelId: target.model.id } : {}),
    ...(target.model?.providerId ? { modelProviderId: target.model.providerId } : {}),
    ...(target.effort ? { effort: target.effort } : {})
  }
  const runPayload: RunSubmitPayload = {
    runId: row.firstRunId,
    sessionKey: row.childSessionKey,
    provider: target.providerId,
    profile: target.agentProfileId,
    cwd: target.cwd,
    ...selection,
    body: prepared.body,
    claimMode: 'immediate',
    origin: 'agent',
    permissionMode: target.permissionMode,
    hop: row.hop,
    grantId: p.grantId,
    parentRunId: row.parentRunId,
    workspaceKey: target.workspaceKey,
    intentDetailSha256: prepared.detailSha256
  }
  // The task body stays on the managed body channel and lists use the public title, so the
  // delegated child run and first turn carry no prompt/user preview (plan §5.1, decision B).
  const events: PendingOrchestrationEvent[] = [
    makeEvent(cmd, 0, {
      type: 'session.created',
      stream: `session:${row.childSessionKey}`,
      sessionKey: row.childSessionKey,
      cwd: target.cwd,
      payload: {
        sessionKey: row.childSessionKey,
        conversationId: row.childSessionKey,
        provider: target.providerId,
        profile: target.agentProfileId,
        cwd: target.cwd,
        title: row.title,
        parentSessionKey: row.parentSessionKey,
        rootSessionKey: parentSession?.rootSessionKey ?? parentSession?.sessionKey ?? row.parentSessionKey,
        lineage: {
          kind: 'delegated',
          source: { sessionKey: row.parentSessionKey, runId: row.parentRunId },
          taskId: row.firstRunId
        },
        createdBy: row.callerActor
      }
    }),
    makeEvent(cmd, 1, {
      type: 'session_message.grant_recorded',
      stream: `session:${row.parentSessionKey}`,
      sessionKey: row.parentSessionKey,
      payload: {
        grantId: p.grantId,
        callerSessionKey: row.parentSessionKey,
        targetSessionKey: row.childSessionKey,
        createdAt: cmd.at,
        source: 'auto'
      }
    }),
    makeEvent(cmd, 2, {
      type: 'run.intent_recorded',
      stream: `run:${row.firstRunId}`,
      sessionKey: row.childSessionKey,
      runId: row.firstRunId,
      cwd: target.cwd,
      payload: {
        runId: row.firstRunId,
        sessionKey: row.childSessionKey,
        provider: target.providerId,
        profile: target.agentProfileId,
        cwd: target.cwd,
        ...selection,
        origin: 'agent',
        body: bodyDescriptor,
        claimMode: 'immediate',
        permissionMode: target.permissionMode,
        hop: row.hop,
        grantId: p.grantId,
        parentRunId: row.parentRunId,
        intentDetailSha256: prepared.detailSha256
      }
    }),
    makeEvent(cmd, 3, {
      type: 'turn.began',
      stream: `session:${row.childSessionKey}`,
      sessionKey: row.childSessionKey,
      runId: row.firstRunId,
      cwd: target.cwd,
      payload: {
        sessionKey: row.childSessionKey,
        runId: row.firstRunId,
        ordinal: 1,
        ordinalOrigin: 'native',
        author: 'agent'
      }
    }),
    makeEvent(cmd, 4, {
      type: 'session.delegation_ready',
      stream: `session:${row.parentSessionKey}`,
      sessionKey: row.parentSessionKey,
      // The parent detail view is authorized by the parent workspace; the child target cwd never grants it.
      cwd: parentSession?.cwd ?? null,
      payload: {
        delegationId: row.delegationId,
        sessionKey: row.childSessionKey,
        firstRunId: row.firstRunId,
        grantId: p.grantId,
        stage: 'ready'
      }
    })
  ]
  const effect = makeEffect(cmd, 0, {
    kind: 'provider.run.start',
    runId: row.firstRunId,
    payload: buildRunStartEffectPayload(runPayload),
    state: 'pending',
    expiresAt: null,
    leaseOwner: null,
    claimedAt: null
  })
  return acceptDecision(cmd, events, [effect], {
    status: 'accepted',
    taskId: row.firstRunId,
    parentRunId: row.parentRunId,
    sessionKey: row.childSessionKey,
    runId: row.firstRunId,
    stage: 'ready',
    target,
    grantId: p.grantId,
    clientRequestId: row.clientRequestId
  })
}

export function decideDelegationConsume(
  cmd: Extract<OrchestrationCommand, { type: 'delegation.consume' }>,
  view: OrchestratorReadView
): DecisionResult {
  if (cmd.actor !== 'system') {
    return rejectFor(cmd, 'invalid_target', 'invalid_request', '只有系统可以记录委派消费回执')
  }
  const p = cmd.payload
  if (!p || typeof p !== 'object' ||
      typeof p.parentRunId !== 'string' || p.parentRunId.length === 0 ||
      typeof p.refKey !== 'string' || p.refKey.length === 0 || p.refKey.length > 512 ||
      (p.resultRunId !== undefined && (typeof p.resultRunId !== 'string' || p.resultRunId.length === 0))) {
    return invalid(cmd, '消费回执参数无效')
  }
  const parent = view.getRun(p.parentRunId)
  if (!parent) return rejectFor(cmd, 'invalid_target', 'task_not_found', '父运行不存在')
  if (p.resultRunId !== undefined) {
    const result = view.getRun(p.resultRunId)
    if (!result || !isTerminalRunLifecycle(result.lifecycle)) {
      return rejectFor(cmd, 'illegal_transition', 'invalid_request', '结果消费必须锚定终态任务')
    }
  }
  return acceptDecision(cmd, [makeEvent(cmd, 0, {
    type: 'delegation.consumed',
    stream: `run:${parent.runId}`,
    sessionKey: parent.sessionKey,
    runId: parent.runId,
    cwd: parent.cwd,
    payload: {
      runId: parent.runId,
      refKey: p.refKey,
      ...(p.resultRunId !== undefined ? { resultRunId: p.resultRunId } : {})
    }
  })], [], {
    runId: parent.runId,
    refKey: p.refKey,
    ...(p.resultRunId !== undefined ? { resultRunId: p.resultRunId } : {})
  })
}

export function decideSessionDelegationFail(
  cmd: Extract<OrchestrationCommand, { type: 'session.delegation.fail' }>,
  view: OrchestratorReadView
): DecisionResult {
  if (cmd.actor !== 'system') return retryableReject('device_not_authorized')
  const p = cmd.payload
  if (!p || typeof p.delegationId !== 'string' || typeof p.reason !== 'string' || p.reason.length === 0 || p.reason.length > 2000) {
    return invalid(cmd, '失败记录无效')
  }
  const row = view.getDelegation?.(p.delegationId)
  if (!row) return rejectFor(cmd, 'invalid_target', 'task_not_found', '委派任务不存在')
  if (row.stage === 'failed') return acceptDecision(cmd, [], [], { delegationId: row.delegationId, stage: 'failed', reason: row.failureReason ?? p.reason })
  if (row.stage !== 'accepted') return rejectFor(cmd, 'illegal_transition', 'invalid_request', '委派已完成建档，不能标记失败')
  const parentSession = view.getSession(row.parentSessionKey)
  const event = makeEvent(cmd, 0, {
    type: 'session.delegation_failed',
    stream: `session:${row.parentSessionKey}`,
    sessionKey: row.parentSessionKey,
    // The parent detail view is authorized by the parent workspace; the child target cwd never grants it.
    cwd: parentSession?.cwd ?? null,
    payload: { delegationId: row.delegationId, parentRunId: row.parentRunId, reason: p.reason }
  })
  return acceptDecision(cmd, [event], [], { delegationId: row.delegationId, stage: 'failed', reason: p.reason })
}
