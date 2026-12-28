import { checkProjectThread, findProjectThread, followupCommandId, followupReceipt, projectFollowupCommand } from './project-followup'
import { dirname } from 'node:path'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { uuidFromSha256 } from '../shared/deterministic-uuid'
import type { OrchestrationCommand } from '../host-runtime/orchestration/orchestrator-commands'
import { OrchestrationStoreError, type PreparedBody } from '../host-runtime/orchestration/types'
import { isRetryableOrchestrationStoreError } from '../host-runtime/orchestration/store-fault'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { grantExplicitlyRevoked } from '../host-runtime/orchestration/event-sink-queries'
import { deliveryGateReads } from '../host-runtime/orchestration/session-messaging-gate'
import {
  readDelegationDraftCleanupsInDb,
  removeDelegationDraftCleanupsInDb,
  unlinkUnreferencedExternalBodyInDb,
  type DelegationDraftCleanupRecord
} from '../host-runtime/orchestration/event-sink-maintenance'
import { OUTBOX_MAX_ATTEMPTS } from '../host-runtime/orchestration/effect-outbox'
import { isTerminalRunLifecycle } from '../host-runtime/orchestration/run-transitions'
import { SESSION_MESSAGING_LIMITS } from '../shared/session-messaging-limits'
import { SESSION_DELEGATION_LIMITS, type SessionDelegateErrorCode, type SessionDelegateRequest, type SessionDelegateResult, type SessionDelegateTarget } from '../shared/session-delegation'
import { isAgentPermissionMode, type AgentPermissionMode } from '../shared/runtime-types'
import { permissionEscalationMessage, permissionWithinCaller, supportedPermissionModes } from '../shared/permission-policy'
import { isProviderId, type ProviderId } from '../shared/provider'
import { isPiAgentProfileId, isRotomAgentProfileId, providerIdForAgentId, runtimeProviderForProviderId } from '../shared/runtime-provider'
import { startsWithSlashCommand } from '../shared/conversation'
import type { AgentCallerIdentity } from '../shared/session-messaging'
import { ConversationStore, conversationIdPattern } from '../main/conversation-store'
import { createDelegatedConversation } from '../main/conversation-lifecycle'
import { workspaceKeyForCwd } from './workspace-key'
import { delegationDispatchBlocker } from '../host-runtime/orchestration/orchestrator-session-delegation'
import { commandReceiptAttempts, nextCommandAttempt } from './session-delegation-model'

export interface SessionDelegateTargetResolverInput {
  caller: AgentCallerIdentity
  callerRunId: string
  request: SessionDelegateRequest
  callerMode: AgentPermissionMode
  /** Supplied only from the host's original delegation, never from MCP arguments. */
  threadPermission?: AgentPermissionMode
  callerSession: { sessionKey: string; provider: string | null; profile: string | null; cwd: string | null }
  callerRun: { runId: string; provider: string | null; profile: string | null; cwd: string | null }
}

export interface DelegationTrustPrepareOptions {
  persist?: boolean
  capture?: boolean
  wakeParent?: { provider: string; cwd: string }
}

export type DelegationTrustPrepare = (
  runId: string,
  provider: string,
  cwd: string,
  options?: DelegationTrustPrepareOptions
) => void | (() => void)

export interface SessionDelegateDeps {
  sink: EventSink
  now: () => number
  pump?: () => void
  workspaceKeyFor?: (cwd: string | null) => string
  /** Real host resolver with Provider catalogs; absent uses the static permission table. */
  resolveTarget?: (input: SessionDelegateTargetResolverInput) => Promise<SessionDelegateTargetResolution> | SessionDelegateTargetResolution
  conversationStore?: () => ConversationStore
  /**
   * Captures the authorization-time MCP trust baseline as soon as the delegation is accepted.
   * A newly captured baseline returns a release used to roll back a deterministically rejected attempt.
   */
  prepareTrustGate?: DelegationTrustPrepare
}

export type SessionDelegateTargetResolution =
  | { ok: true; target: SessionDelegateTarget }
  | { ok: false; code: SessionDelegateErrorCode; message: string; availableModels?: readonly string[]; availablePermissionModes?: readonly AgentPermissionMode[] }

export function delegationReservation(parentSessionKey: string, clientRequestId: string): { delegationId: string; childSessionKey: string; firstRunId: string } {
  const key = `${parentSessionKey}\0${clientRequestId}`
  return {
    delegationId: uuidFromSha256(`scry:delegation:task\0${key}`),
    childSessionKey: uuidFromSha256(`scry:delegation:session\0${key}`),
    firstRunId: uuidFromSha256(`scry:delegation:run\0${key}`)
  }
}

export function delegationIntentDigest(request: SessionDelegateRequest): string {
  return sha256Hex(canonicalJson({
    version: 1,
    tool: 'scry_session_delegate',
    ...(request.continueThread ? { continueThread: request.continueThread } : {}),
    taskSha256: sha256Hex(request.task),
    title: request.title ?? null,
    providerId: request.providerId ?? null,
    agentProfileId: request.agentProfileId ?? null,
    model: request.model ?? null,
    effort: request.effort ?? null,
    mode: request.mode ?? 'async'
  }))
}

export function delegationCommandId(parentSessionKey: string, clientRequestId: string): string {
  return `session-delegation:${sha256Hex(`${parentSessionKey}\0${clientRequestId}`).slice(0, 48)}`
}

function rejected(code: SessionDelegateErrorCode, message: string, extra: Record<string, unknown> = {}): SessionDelegateResult {
  return { status: 'rejected', code, message, ...extra } as SessionDelegateResult
}

function requestProblem(request: SessionDelegateRequest): string | null {
  if (!request || typeof request !== 'object') return '委派参数无效'
  if (typeof request.clientRequestId !== 'string' || request.clientRequestId.length === 0 || request.clientRequestId.length > SESSION_DELEGATION_LIMITS.clientRequestIdChars) return 'clientRequestId 无效'
  if (typeof request.task !== 'string' || request.task.trim().length === 0) return '任务正文必填'
  if (startsWithSlashCommand(request.task)) return '请用普通文字开始委派任务，文件路径放在说明之后'
  if (Buffer.byteLength(request.task, 'utf8') > SESSION_DELEGATION_LIMITS.taskBytes) return '任务正文超过 16 KiB 上限'
  if (request.title !== undefined && (typeof request.title !== 'string' || request.title.trim().length === 0 || request.title.trim().length > SESSION_DELEGATION_LIMITS.titleChars)) return '标题无效'
  if (request.providerId !== undefined && (typeof request.providerId !== 'string' || request.providerId.length === 0 || request.providerId.length > 80)) return '目标 Provider 无效'
  if (request.agentProfileId !== undefined && (typeof request.agentProfileId !== 'string' || request.agentProfileId.length === 0 || request.agentProfileId.length > SESSION_DELEGATION_LIMITS.profileChars)) return '目标 Profile 无效'
  if (request.model !== undefined) {
    if (!request.model || typeof request.model !== 'object' || typeof request.model.id !== 'string' || request.model.id.length === 0 || request.model.id.length > SESSION_DELEGATION_LIMITS.modelIdChars) return '目标模型无效'
    if (request.model.providerId !== undefined && (typeof request.model.providerId !== 'string' || request.model.providerId.length === 0 || request.model.providerId.length > SESSION_DELEGATION_LIMITS.modelIdChars)) return '目标模型上游无效'
  }
  if (request.effort !== undefined && (typeof request.effort !== 'string' || request.effort.length === 0 || request.effort.length > SESSION_DELEGATION_LIMITS.effortChars)) return '目标 effort 无效'
  if (request.continueThread !== undefined) {
    if (typeof request.continueThread !== 'string' || !/^[a-f0-9]{32}$/.test(request.continueThread)) return '续派引用无效'
    if (request.providerId || request.agentProfileId || request.model || request.effort) return '续派必须使用原线程的执行配置'
  }
  if (request.mode !== undefined && request.mode !== 'async' && request.mode !== 'wait') return 'mode 必须是 async 或 wait'
  return null
}

function callerPermission(run: NonNullable<ReturnType<EventSink['getRun']>>): AgentPermissionMode {
  return isAgentPermissionMode(run.permissionMode) ? run.permissionMode : 'default'
}

function readRunDetail(sink: EventSink, runId: string, body: PreparedBody): string | undefined {
  const read = (candidate: PreparedBody): string | undefined => {
    try { return sink.bodyStore.readBody(candidate).toString('utf8') } catch { return undefined }
  }
  const direct = read(body)
  if (direct !== undefined) return direct
  // Legacy runs recorded before structured selection existed may only have the inline copy in the start effect.
  const row = sink.handle.db.prepare(
    "SELECT payload FROM orch_outbox WHERE run_id = ? AND kind = 'provider.run.start' ORDER BY causation_seq DESC LIMIT 1"
  ).get(runId) as { payload?: string } | undefined
  if (!row?.payload) return undefined
  try {
    const payload = JSON.parse(row.payload) as { body?: PreparedBody }
    return payload.body ? read(payload.body) : undefined
  } catch {
    return undefined
  }
}

function structuralSelection(run: NonNullable<ReturnType<EventSink['getRun']>>): { model?: { id: string; providerId?: string }; effort?: string } | undefined {
  const modelId = typeof run.modelId === 'string' && run.modelId.length > 0 ? run.modelId : undefined
  const providerId = typeof run.modelProviderId === 'string' && run.modelProviderId.length > 0 ? run.modelProviderId : undefined
  const effort = typeof run.effort === 'string' && run.effort.length > 0 ? run.effort : undefined
  if (!modelId && !providerId && !effort) return undefined
  return {
    ...(modelId ? { model: { id: modelId, ...(providerId ? { providerId } : {}) } } : {}),
    ...(effort ? { effort } : {})
  }
}

export function parentSelection(sink: EventSink, runId: string): { model?: { id: string; providerId?: string }; effort?: string } {
  const run = sink.getRun(runId)
  if (!run) return {}
  // The structured selection survives retention clearing the detail body.
  const structured = structuralSelection(run)
  if (structured) return structured
  if (!run.body) return {}
  try {
    const raw = readRunDetail(sink, runId, run.body)
    if (raw === undefined) return {}
    const detail = JSON.parse(raw) as { modelId?: unknown; modelProviderId?: unknown; effort?: unknown }
    return {
      ...(typeof detail.modelId === 'string' && detail.modelId.length > 0
        ? { model: { id: detail.modelId, ...(typeof detail.modelProviderId === 'string' && detail.modelProviderId.length > 0 ? { providerId: detail.modelProviderId } : {}) } }
        : {}),
      ...(typeof detail.effort === 'string' && detail.effort.length > 0 ? { effort: detail.effort } : {})
    }
  } catch {
    return {}
  }
}

export function resolveDelegationIdentity(
  request: SessionDelegateRequest,
  callerProvider: string | null,
  callerProfile: string | null
): { ok: true; providerId: ProviderId; profile: string | null; sameProfile: boolean } |
  { ok: false; code: 'provider_unavailable'; message: string } {
  const profileHint = request.agentProfileId ? providerIdForAgentId(request.agentProfileId) : undefined
  const providerId = request.providerId ?? profileHint ?? callerProvider
  if (!isProviderId(providerId)) return { ok: false, code: 'provider_unavailable', message: '无法确定目标 Provider' }
  const source = callerProfile ?? (callerProvider === 'rotom' ? 'rotom:default' : null)
  const profile = request.agentProfileId ?? (providerId === callerProvider ? source : null) ??
    (providerId === 'rotom' ? 'rotom:default' : null)
  if (providerId === 'pi') {
    if (!isPiAgentProfileId(profile)) {
      return { ok: false, code: 'provider_unavailable', message: 'Pi 目标必须指定已登记的 Agent Profile' }
    }
  } else if (providerId === 'rotom') {
    if (!isRotomAgentProfileId(profile)) {
      return { ok: false, code: 'provider_unavailable', message: 'Rotom 目标必须指定已登记或 rotom:default 的 Agent Profile' }
    }
  } else if (request.agentProfileId !== undefined) {
    return { ok: false, code: 'provider_unavailable', message: '该 Provider 仅支持默认配置，不能指定 Profile' }
  }
  const target = providerId === 'pi' || providerId === 'rotom' ? profile : null
  return { ok: true, providerId, profile: target, sameProfile: providerId === callerProvider && target === source }
}

export function availableTargetModes(supported: readonly AgentPermissionMode[], pinned?: AgentPermissionMode) {
  return pinned ? supported.filter(mode => mode === pinned) : supported
}

export function resolveDelegateTargetFallback(input: {
  sink: EventSink
  caller: AgentCallerIdentity
  callerRun: NonNullable<ReturnType<EventSink['getRun']>>
  callerSession: NonNullable<ReturnType<EventSink['getSession']>>
  request: SessionDelegateRequest
  threadPermission?: AgentPermissionMode
  workspaceKeyFor?: (cwd: string | null) => string
}): SessionDelegateTargetResolution {
  const { sink, callerRun, callerSession, request } = input
  const callerMode = callerPermission(callerRun)
  const callerProvider = callerRun.provider ?? callerSession.provider ?? null
  const callerProfile = callerRun.profile !== undefined ? callerRun.profile : callerSession.profile ?? null
  const identity = resolveDelegationIdentity(request, callerProvider, callerProfile)
  if (!identity.ok) return identity
  const { providerId, profile, sameProfile } = identity
  const supported = availableTargetModes(supportedPermissionModes(providerId), input.threadPermission)
  const permission = permissionWithinCaller(callerMode, supported, { callerProvider, targetProvider: providerId })
  if (!permission.ok) {
    return {
      ok: false, code: 'permission_mode_escalation_denied',
      message: permissionEscalationMessage(callerMode, permission.supported),
      availablePermissionModes: permission.supported
    }
  }
  const inherited = sameProfile && !input.threadPermission ? parentSelection(sink, callerRun.runId) : {}
  const model = request.model ?? inherited.model
  const effort = request.effort ?? inherited.effort
  const cwd = callerSession.cwd
  if (!cwd || callerRun.cwd !== cwd) {
    return { ok: false, code: 'target_workspace_mismatch', message: '发起会话工作区已变化' }
  }
  const workspaceKey = (input.workspaceKeyFor ?? workspaceKeyForCwd)(cwd)
  if (!workspaceKey) return { ok: false, code: 'invalid_request', message: '无法确认发起会话工作区' }
  const runtimeProvider = runtimeProviderForProviderId(providerId)
  return {
    ok: true,
    target: {
      providerId,
      agentProfileId: profile,
      runtimeProvider,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      permissionMode: permission.mode,
      cwd,
      workspaceKey
    }
  }
}

function prepareAcceptanceBody(sink: EventSink, task: string): { storage: 'inline' | 'external'; sha256: string; bytes: number; inline?: string } {
  const bytes = Buffer.byteLength(task, 'utf8')
  if (bytes <= 12_000) {
    const inline = sink.bodyStore.prepareBody(task, false)
    if (Buffer.byteLength(canonicalJson(inline), 'utf8') <= 8_000) return inline
  }
  return sink.bodyStore.prepareBody(task, true)
}

/**
 * A rejected, duplicate-rejected or failed write leaves a freshly materialized external body
 * unreferenced. The shared erasure check keeps pinned bytes, another delegation/run's copy, and
 * active outbox payloads. An indeterminate write may still commit, so its body is left in place
 * instead of being erased on a guess.
 */
function discardUnreferencedExternalBody(sink: EventSink, body: PreparedBody, reason?: string | null): void {
  if (body.storage !== 'external') return
  if (sink.isWriteIndeterminate() || reason === 'orchestration_write_indeterminate') return
  try {
    unlinkUnreferencedExternalBodyInDb(sink.handle.db, sink.bodyStore, body.sha256)
  } catch {
    // An unreadable ledger cannot prove the body is unreferenced; leave it in place.
  }
}

function callerContext(deps: SessionDelegateDeps, caller: AgentCallerIdentity): {
  session: NonNullable<ReturnType<EventSink['getSession']>>
  run: NonNullable<ReturnType<EventSink['getRun']>>
  callerRunId: string
  workspaceKey: string
  mode: AgentPermissionMode
} | SessionDelegateResult {
  const { sink } = deps
  const session = sink.getSession(caller.sessionKey)
  if (!session) return rejected('session_not_found', '发起会话不存在')
  if (session.archivedAt !== null) return rejected('caller_not_active', '发起会话已归档')
  const activeId = session.activeRunId
  const active = activeId ? sink.getRun(activeId) : undefined
  if (!active || (active.runId !== caller.runId && active.appRunId !== caller.runId) || isTerminalRunLifecycle(active.lifecycle) || active.stopState !== null) {
    return rejected('caller_not_active', '发起运行已结束或已停止')
  }
  if (sink.handle.db.prepare('SELECT 1 FROM orch_p_messaging_disabled WHERE caller=?').get(caller.sessionKey)) {
    return rejected('target_not_allowed', '会话消息已关闭')
  }
  if (active.grantId) {
    const grant = deliveryGateReads(sink.handle).getGrant(active.grantId)
    if (!grant || grantExplicitlyRevoked(grant)) return rejected('target_not_allowed', '发起会话的授权已撤销')
  }
  const cwd = session.cwd
  const workspaceKey = (deps.workspaceKeyFor ?? workspaceKeyForCwd)(cwd)
  if (!cwd || !workspaceKey) return rejected('workspace_not_authorized', '发起会话没有工作区')
  return { session, run: active, callerRunId: active.runId, workspaceKey, mode: callerPermission(active) }
}

function rowResult(sink: EventSink, delegationId: string, seq: number): SessionDelegateResult | undefined {
  const row = sink.getDelegation(delegationId)
  if (!row) return undefined
  if (!isProviderId(row.target.providerId)) {
    return rejected('invalid_request', '委派记录的目标 Provider 无效')
  }
  const stage = row.stage === 'failed' ? 'failed' : row.stage
  const target: SessionDelegateTarget = {
    providerId: row.target.providerId,
    agentProfileId: row.target.agentProfileId,
    runtimeProvider: row.target.runtimeProvider,
    ...(row.target.model ? { model: row.target.model } : {}),
    ...(row.target.effort ? { effort: row.target.effort } : {}),
    permissionMode: row.target.permissionMode,
    cwd: row.target.cwd,
    workspaceKey: row.target.workspaceKey
  }
  return {
    status: 'accepted',
    taskId: row.firstRunId,
    parentRunId: row.parentRunId,
    sessionKey: row.childSessionKey,
    runId: row.firstRunId,
    stage: stage as 'accepted' | 'ready' | 'dispatching' | 'failed',
    target,
    clientRequestId: row.clientRequestId,
    seq,
    ...(row.stage === 'failed' ? { failureReason: row.failureReason ?? undefined } : {})
  } as SessionDelegateResult
}

/**
 * Host acceptance entry. The pure decision owns validation and atomic intent/effect commit; this
 * wrapper resolves the frozen target and feeds the command. It never writes the child session row
 * itself — the host creation step advances the accepted task.
 */
export async function acceptSessionDelegate(
  input: { caller: AgentCallerIdentity; request: SessionDelegateRequest; signal?: AbortSignal },
  deps: SessionDelegateDeps
): Promise<SessionDelegateResult> {
  const { sink } = deps
  const problem = requestProblem(input.request)
  if (problem) return rejected('invalid_request', problem)
  if (input.signal?.aborted) return rejected('invalid_request', '调用已中断，未接受委派')
  const context = callerContext(deps, input.caller)
  if ('status' in context) return context
  const title = input.request.title?.trim() || '委派任务'
  const normalized: SessionDelegateRequest = { ...input.request, task: input.request.task, title }
  const intentSha256 = delegationIntentDigest(normalized)
  const existing = sink.getDelegationByClientRequest(context.session.sessionKey, normalized.clientRequestId)
  if (existing) {
    if (existing.intentSha256 !== intentSha256) return rejected('command_payload_conflict', '同一 clientRequestId 的委派内容不一致')
    if (existing.stage !== 'failed' && isProviderId(existing.target.providerId)) {
      // The baseline was captured before the original acceptance commit; prepareIfAbsent keeps it
      // unchanged on retry and never mints a fresh snapshot for a baseline lost across restart.
      try {
        deps.prepareTrustGate?.(existing.firstRunId, existing.target.providerId, existing.target.cwd, {
          persist: false,
          capture: false
        })
      } catch { /* the accepted row stays readable; completion re-verifies reuse */ }
    }
    return rowResult(sink, existing.delegationId, delegationAcceptanceSeq(sink, existing) ?? 0) ?? rejected('invalid_request', '委派记录不可用')
  }
  const root = context.session.sessionKey
  const reservation = delegationReservation(root, normalized.clientRequestId)
  const followupId = followupCommandId(reservation.firstRunId, intentSha256)
  const replay = () => followupReceipt(sink, reservation.firstRunId, followupId, normalized.clientRequestId, root, context.callerRunId)
  const prior = replay()
  if (prior) return prior
  const token = normalized.continueThread
  const lookup = () => token && context.run.cwd ? findProjectThread(sink, root, context.run.cwd, context.callerRunId, token) : undefined
  const thread = lookup()
  const unavailable = () => rejected('target_not_allowed', '原线程不可续派，请核对进度与授权。未创建新线程。')
  if (token && (!thread || !deps.conversationStore || !deps.prepareTrustGate)) return unavailable()
  const selection = thread ? {
    ...normalized, providerId: thread.target.providerId, agentProfileId: thread.target.agentProfileId ?? undefined,
    model: thread.target.model, effort: thread.target.effort
  } : normalized
  const threadPermission = thread?.target.permissionMode
  let verifiedThread = false
  let resolution: SessionDelegateTargetResolution
  try {
    resolution = deps.resolveTarget
      ? await deps.resolveTarget({
          caller: input.caller, callerRunId: context.callerRunId, request: selection, callerMode: context.mode,
          callerSession: context.session, callerRun: context.run, threadPermission
        })
      : resolveDelegateTargetFallback({
          sink, caller: input.caller, callerRun: context.run, callerSession: context.session,
          request: selection, workspaceKeyFor: deps.workspaceKeyFor, threadPermission
        })
    if (thread && deps.conversationStore && resolution.ok) {
      verifiedThread = await checkProjectThread(deps.conversationStore(), thread, resolution.target)
    }
  } catch (error) {
    if (thread) return replay() ?? unavailable()
    return rejected('provider_unavailable', error instanceof Error ? error.message : '目标 Provider 不可用')
  }
  // A faster retry may have committed and advanced the child while either
  // asynchronous read was in progress. Its receipt wins over stale validation.
  if (thread) {
    const winner = replay()
    if (winner) return winner
  }
  if (!resolution.ok) {
    return rejected(resolution.code, resolution.message, {
      ...(resolution.availableModels ? { availableModels: resolution.availableModels } : {}),
      ...(resolution.availablePermissionModes ? { availablePermissionModes: resolution.availablePermissionModes } : {})
    })
  }
  if (input.signal?.aborted) return rejected('invalid_request', '调用已中断，未接受委派')
  const target = resolution.target
  if (target.cwd !== context.session.cwd || target.cwd !== context.run.cwd || target.workspaceKey !== context.workspaceKey) {
    return rejected('target_workspace_mismatch', '委派目标必须在发起会话的同一工作区')
  }
  const callerHop = context.run.hop ?? input.caller.hop
  const hop = callerHop + 1
  if (hop > SESSION_MESSAGING_LIMITS.maxHop) {
    return rejected('hop_limit_exceeded', `跳数 ${hop} 超过上限 ${SESSION_MESSAGING_LIMITS.maxHop}`)
  }
  const actor = `agent:${input.caller.providerSessionKey}` as const
  const agent = {
    sessionKey: root, providerSessionKey: input.caller.providerSessionKey, runId: context.callerRunId,
    hop: callerHop, grantId: context.run.grantId ?? '', permissionMode: context.mode, workspaceKey: context.workspaceKey
  }
  let command: OrchestrationCommand
  let body: PreparedBody
  if (thread) {
    if (!verifiedThread || sink.getDelegationByClientRequest(root, normalized.clientRequestId) || !lookup()) return unavailable()
    const followup = projectFollowupCommand(thread, followupId, reservation.firstRunId, normalized,
      { actor, agent, at: deps.now() }, text => prepareAcceptanceBody(sink, text))
    command = followup
    body = followup.payload.body
  } else {
    const at = deps.now()
    body = prepareAcceptanceBody(sink, normalized.task)
    const taskSha256 = body.sha256
    const payload = {
      delegationId: reservation.delegationId,
      parentSessionKey: context.session.sessionKey,
      parentRunId: context.callerRunId,
      callerActor: actor,
      clientRequestId: normalized.clientRequestId,
      intentSha256,
      childSessionKey: reservation.childSessionKey,
      firstRunId: reservation.firstRunId,
      title,
      taskSha256,
      body,
      target,
      callerPermissionMode: context.mode,
      hop
    }
    const payloadSha256 = sha256Hex(canonicalJson(payload))
    const baseCommandId = delegationCommandId(context.session.sessionKey, normalized.clientRequestId)
    let commandId: string
    try {
      // Another request may have won during target resolution, possibly under a rotated actor.
      const winner = deps.resolveTarget ? sink.getDelegationByClientRequest(payload.parentSessionKey, payload.clientRequestId) : undefined
      const receiptActor = winner?.callerActor ?? payload.callerActor
      commandId = sink.getReceipt(baseCommandId, receiptActor)?.status === 'rejected'
        ? nextCommandAttempt(sink, baseCommandId, payloadSha256, receiptActor).commandId
        : baseCommandId
    } catch {
      discardUnreferencedExternalBody(sink, body)
      return rejected('orchestration_unavailable', '委派受理回执不可读')
    }
    command = {
      type: 'session.delegate',
      commandId,
      actor: payload.callerActor,
      scope: 'system',
      at,
      payload,
      payloadSha256,
      agent
    } as OrchestrationCommand
  }
  // Capture the acceptance-time baseline before the commit so an indeterminate write followed by an
  // idempotent retry cannot defer capture until later configuration drift. Delegation baselines
  // stay process-local (persist: false) and never survive a restart as a forged snapshot.
  const parentProvider = context.run.provider ?? context.session.provider
  let releasePreparedTrust: void | (() => void)
  try {
    releasePreparedTrust = deps.prepareTrustGate?.(reservation.firstRunId, target.providerId, target.cwd, {
      persist: false,
      ...(parentProvider ? { wakeParent: { provider: parentProvider, cwd: context.run.cwd ?? target.cwd } } : {})
    })
  } catch {
    discardUnreferencedExternalBody(sink, body, 'trust_gate_unavailable')
    return rejected('orchestration_unavailable', 'MCP 可信快照准备不可用，已拒绝委派')
  }
  let decision: ReturnType<EventSink['execute']>
  try {
    decision = thread ? sink.execute(command, { requireExternalBodyDurable: true }) : sink.execute(command)
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code) : undefined
    // A retryable or explicitly classified store error proves the commit rolled back. Unknown
    // errors and write-indeterminate failures may still have committed, so keep their baseline
    // and any prepared body bytes.
    const definitelyRolledBack = !sink.isWriteIndeterminate() && code !== 'orchestration_write_indeterminate' &&
      (isRetryableOrchestrationStoreError(error) ||
        (error instanceof OrchestrationStoreError && error.code !== 'orchestration_write_indeterminate'))
    if (definitelyRolledBack && typeof releasePreparedTrust === 'function') releasePreparedTrust()
    if (definitelyRolledBack) discardUnreferencedExternalBody(sink, body, code)
    return rejected('orchestration_unavailable', error instanceof Error ? error.message : '编排写入结果未知')
  }
  if (decision.kind === 'rejected' || (decision.kind === 'duplicate' && decision.receipt.status !== 'accepted')) {
    const result = decision.kind === 'rejected' ? decision.result ?? {} : decision.receipt.result ?? {}
    const reason = decision.kind === 'rejected' ? decision.reason : decision.receipt.reason ?? 'orchestration_unavailable'
    // Deterministic rejection commits nothing: release only a baseline this attempt captured, so a
    // concurrent winner or a prior indeterminate write keeps its authorization-time baseline.
    if (reason !== 'orchestration_write_indeterminate' && typeof releasePreparedTrust === 'function') {
      releasePreparedTrust()
    }
    discardUnreferencedExternalBody(sink, body, reason)
    const code = typeof result.code === 'string' ? result.code : reason
    const mapped = code === 'permission_wider_than_caller' ? 'permission_mode_escalation_denied' : code === 'caller_not_active' || code === 'provider_unavailable' || code === 'permission_wider_than_caller' || code === 'permission_mode_escalation_denied' || code === 'workspace_not_authorized' ||
      code === 'target_not_allowed' || code === 'target_workspace_mismatch' || code === 'rate_limited' ||
      code === 'hop_limit_exceeded' || code === 'queue_full' || code === 'command_payload_conflict' ||
      code === 'duplicate_client_request_id' || code === 'orchestration_unavailable' || code === 'invalid_request'
      ? code : 'orchestration_unavailable'
    return rejected(mapped as SessionDelegateErrorCode, typeof result.message === 'string' ? result.message : reason)
  }
  const seq = decision.receipt.resultSeq ?? 0
  if (thread) return replay() ?? rejected('orchestration_unavailable', '续派已受理，回执不可读，请勿重复派发')
  const accepted = rowResult(sink, reservation.delegationId, seq)
  if (accepted) {
    // Acceptance already captured the target's MCP baseline; completion may only reuse it.
    try {
      deps.prepareTrustGate?.(reservation.firstRunId, target.providerId, target.cwd, {
        persist: false,
        capture: false
      })
    } catch { /* the acceptance commit is durable; completion re-verifies reuse */ }
    return accepted
  }
  if (decision.kind === 'duplicate') discardUnreferencedExternalBody(sink, body, decision.receipt.reason)
  return rejected('orchestration_unavailable', '委派受理回执不可读')
}

export interface DelegationDraftOrigin {
  childSessionKey: string
  taskId: string
  commandId: string
}

export interface CompleteDelegationOptions {
  conversationStore?: () => ConversationStore
  workspaceKeyFor?: (cwd: string | null) => string
  pump?: () => void
  /** Reuses the acceptance-time MCP trust baseline; completion never captures a fresh snapshot. */
  prepareTrustGate: DelegationTrustPrepare
  /** Durable outbox attempt count for `session.delegate.create`; absent for direct calls. */
  attempts?: number
  /** Reserved child identity from the create effect when the delegation row may already be gone. */
  draftOrigin?: DelegationDraftOrigin
  /** Acceptance generation captured before awaiting the create effect. */
  expectedGeneration?: DelegationGeneration
  /** Causation sequence of the claimed outbox effect, equal to its accept receipt sequence. */
  expectedAcceptanceSeq?: number
  /** Original outbox payload, when called from the durable create effect. */
  effectPayload?: unknown
}

function fallbackConversationStore(sink: EventSink): ConversationStore {
  return new ConversationStore(dirname(sink.handle.orchestrationDir))
}

/** Draft cleanup must not depend on one store factory; the configured factory and host default are both best-effort. */
function recoveryConversationStore(
  sink: EventSink,
  options: { conversationStore?: () => ConversationStore }
): ConversationStore | undefined {
  const factories = [options.conversationStore, () => fallbackConversationStore(sink)]
  for (const factory of factories) {
    if (!factory) continue
    try { return factory() } catch { /* try the next candidate */ }
  }
  return undefined
}

function readTaskBody(sink: EventSink, body: { storage: 'inline' | 'external'; sha256: string; bytes: number; inline?: string }): string {
  const content = body.storage === 'inline' && typeof body.inline === 'string'
    ? body.inline
    : sink.bodyStore.readBody(body).toString('utf8')
  if (sha256Hex(content) !== body.sha256) throw new Error('delegation_task_body_corrupt')
  return content
}

/** Missing or digest-mismatched body files never heal on retry; other read errors may. */
function isPermanentBodyFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  if (message === 'delegation_task_body_corrupt') return true
  const code = (error as { code?: unknown } | null)?.code
  return code === 'orchestration_body_corrupt' || code === 'ENOENT'
}

function runBodyFor(sink: EventSink, task: string, target: {
  providerId: string
  agentProfileId: string | null
  runtimeProvider: string | null
  model?: { id: string; providerId?: string }
  effort?: string
  permissionMode: AgentPermissionMode
  cwd: string
}): { storage: 'inline' | 'external'; sha256: string; bytes: number; inline?: string } {
  const detail = JSON.stringify({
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
  const escaped = Buffer.byteLength(JSON.stringify(detail), 'utf8')
  return sink.bodyStore.prepareBody(detail, escaped > 8_000)
}

function execSystem(sink: EventSink, at: number, type: string, commandId: string, payload: Record<string, unknown>) {
  return sink.execute({
    type,
    commandId,
    actor: 'system',
    scope: 'system',
    at,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as OrchestrationCommand)
}

type DelegationRow = NonNullable<ReturnType<EventSink['getDelegation']>>

/**
 * On a retry, only a store that cannot confirm the write may defer the outbox row past the attempt
 * budget. Ordinary deterministic failures settle the effect as failed instead of deferring forever.
 */
type DelegationRetryCause = 'store_unavailable' | 'deterministic'

type FailureRecording = 'recorded' | 'retry' | 'rejected'

const DELEGATION_FAIL_COMMAND_PREFIX = 'session-delegation-fail:'
const RETRYABLE_FAILURE_REASONS: ReadonlySet<string> = new Set(['orchestration_write_indeterminate', 'capacity_exceeded'])
const PERMANENT_CREATE_ERROR_CODES = new Set(['ENOENT', 'EACCES', 'ENOTDIR', 'ELOOP', 'EPERM'])
const MAX_FRESH_COMMAND_ATTEMPTS = 3

/** Event sequence of this delegation instance's acceptance, scoping system receipts to its generation. */
export function delegationAcceptanceSeq(
  sink: EventSink,
  row: Pick<DelegationRow, 'parentSessionKey' | 'clientRequestId' | 'callerActor'>
): number | undefined {
  // A rollback consumes a receipt id, but the draft and reservation keep their stable identity.
  const base = delegationCommandId(row.parentSessionKey, row.clientRequestId)
  const receipt = sink.getReceipt(base, row.callerActor)
  if (receipt?.status === 'accepted') return receipt.resultSeq ?? undefined
  if (!receipt) return undefined
  return commandReceiptAttempts(sink, base, row.callerActor)
    .find((attempt) => attempt.status === 'accepted' && attempt.type === 'session.delegate')?.resultSeq ?? undefined
}

interface DelegationGeneration {
  delegationId: string
  acceptanceSeq: number | undefined
  intentSha256: string
  taskSha256: string
  childSessionKey: string
  firstRunId: string
  parentSessionKey: string
  parentRunId: string
  clientRequestId: string
  callerActor: string
  providerId: string
  agentProfileId: string | null
  cwd: string
}

function delegationGeneration(sink: EventSink, row: DelegationRow): DelegationGeneration {
  return {
    delegationId: row.delegationId,
    acceptanceSeq: delegationAcceptanceSeq(sink, row),
    intentSha256: row.intentSha256,
    taskSha256: row.taskSha256,
    childSessionKey: row.childSessionKey,
    firstRunId: row.firstRunId,
    parentSessionKey: row.parentSessionKey,
    parentRunId: row.parentRunId,
    clientRequestId: row.clientRequestId,
    callerActor: row.callerActor,
    providerId: row.target.providerId,
    agentProfileId: row.target.agentProfileId,
    cwd: row.target.cwd
  }
}

function isSameDelegationGeneration(
  sink: EventSink,
  current: DelegationRow | undefined,
  expected: DelegationGeneration
): current is DelegationRow {
  if (!current || expected.acceptanceSeq === undefined) return false
  return current.delegationId === expected.delegationId &&
    delegationAcceptanceSeq(sink, current) === expected.acceptanceSeq
}

function effectPayloadMatchesRow(payload: unknown, row: DelegationRow): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false
  const p = payload as Record<string, unknown>
  const same = (key: string, actual: unknown): boolean => p[key] === undefined || p[key] === actual
  return same('delegationId', row.delegationId) &&
    same('parentSessionKey', row.parentSessionKey) &&
    same('parentRunId', row.parentRunId) &&
    same('childSessionKey', row.childSessionKey) &&
    same('firstRunId', row.firstRunId) &&
    same('clientRequestId', row.clientRequestId) &&
    same('intentSha256', row.intentSha256) &&
    same('taskSha256', row.taskSha256) &&
    same('providerId', row.target.providerId) &&
    same('agentProfileId', row.target.agentProfileId) &&
    same('cwd', row.target.cwd)
}

type FailedDraftOutcome = { outcome: 'failed' } | { outcome: 'retry'; retryCause: 'store_unavailable' }

async function discardStaleGenerationDraft(
  sink: EventSink,
  store: ConversationStore | undefined,
  reservation: DelegationGeneration,
  staleIntent = reservation.intentSha256
): Promise<FailedDraftOutcome> {
  const { delegationId } = reservation
  // Check identity under the store's ownership lock. A newer generation may have published its
  // own draft between the original create and this cleanup.
  const canDiscard = draftCleanupGuard(sink, delegationId)
  return settleFailedDraft(
    sink, store, draftOriginFromFields(reservation), draftCleanupRecordFor(sink, delegationId),
    (draft) => draft.delegation?.intentHash === staleIntent && canDiscard(draft)
  )
}

function isFinalDelegationAttempt(attempts: number | undefined): boolean {
  return attempts !== undefined && attempts >= OUTBOX_MAX_ATTEMPTS
}

function isPermanentCreateFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  if (/冲突|不一致|占用|替换|delegation_conflict/i.test(message)) return true
  if (/委派对话 ID 无效|对话工作区不是目录/.test(message)) return true
  const code = (error as NodeJS.ErrnoException | null)?.code
  return typeof code === 'string' && PERMANENT_CREATE_ERROR_CODES.has(code)
}

async function markFailed(
  sink: EventSink,
  at: number,
  row: DelegationRow,
  reason: string,
  acceptanceSeq: number | undefined = delegationAcceptanceSeq(sink, row)
): Promise<FailureRecording> {
  const delegationId = row.delegationId
  const baseCommandId = `${DELEGATION_FAIL_COMMAND_PREFIX}${delegationId}`
  const payload = {
    delegationId,
    reason: reason.slice(0, 2000) || 'delegation_failed'
  }
  const payloadSha256 = sha256Hex(canonicalJson(payload))
  let commandId: string
  try {
    // A recorded rejection is not an applied failure: step past rejected command ids instead of
    // replaying one that can only return the same rejection again.
    const attempt = nextCommandAttempt(sink, baseCommandId, payloadSha256, 'system', acceptanceSeq)
    if (attempt.accepted) return 'recorded'
    commandId = attempt.commandId
  } catch {
    return 'retry'
  }
  // A rolled-back commit leaves a rejected receipt under this command id. Try fresh command ids
  // within a bounded budget so repeated races converge, while an unresolved rejection stays
  // retryable instead of looping forever or stranding the accepted task.
  let freshAttempts = 0
  while (true) {
    let decision: ReturnType<EventSink['execute']>
    try {
      decision = execSystem(sink, at, 'session.delegation.fail', commandId, payload)
    } catch {
      return 'retry'
    }
    if (decision.kind === 'accepted') return 'recorded'
    if (decision.kind === 'duplicate' && decision.receipt.status === 'accepted') return 'recorded'
    const rejectedReason = decision.kind === 'duplicate'
      ? decision.receipt.reason
      : decision.kind === 'rejected' ? decision.reason : undefined
    const rejectedReceipt = decision.kind === 'duplicate'
      ? decision.receipt.status === 'rejected'
      : decision.kind === 'rejected' && decision.receipt?.status === 'rejected'
    // A fenced or capacity-bound store did not record the failure, so the accepted task is not terminal yet.
    // Database lock contention throws from execute and is handled by the catch above as a retry.
    if (typeof rejectedReason === 'string' && RETRYABLE_FAILURE_REASONS.has(rejectedReason)) return 'retry'
    if (rejectedReceipt && freshAttempts < MAX_FRESH_COMMAND_ATTEMPTS) {
      freshAttempts += 1
      try {
        const retryAttempt = nextCommandAttempt(sink, baseCommandId, payloadSha256, 'system', acceptanceSeq)
        if (retryAttempt.accepted) return 'recorded'
        if (retryAttempt.commandId !== commandId) {
          commandId = retryAttempt.commandId
          continue
        }
      } catch {
        return 'retry'
      }
    }
    return 'rejected'
  }
}

function draftOriginFromFields(fields: {
  childSessionKey: string
  firstRunId: string
  parentSessionKey: string
  clientRequestId: string
}): DelegationDraftOrigin {
  return {
    childSessionKey: fields.childSessionKey,
    taskId: fields.firstRunId,
    commandId: delegationCommandId(fields.parentSessionKey, fields.clientRequestId)
  }
}

function draftOriginFromRow(row: Pick<DelegationRow, 'childSessionKey' | 'firstRunId' | 'parentSessionKey' | 'clientRequestId'>): DelegationDraftOrigin {
  return draftOriginFromFields(row)
}

function draftOriginFromCleanupRecord(record: DelegationDraftCleanupRecord): DelegationDraftOrigin {
  return draftOriginFromFields({
    childSessionKey: record.childSessionKey,
    firstRunId: record.taskId,
    parentSessionKey: record.parentSessionKey,
    clientRequestId: record.clientRequestId
  })
}

function draftOriginFromEffectPayload(payload: unknown): DelegationDraftOrigin | undefined {
  if (!payload || typeof payload !== 'object') return undefined
  const p = payload as Record<string, unknown>
  if (typeof p.childSessionKey !== 'string' || p.childSessionKey.length === 0 ||
    typeof p.firstRunId !== 'string' || p.firstRunId.length === 0 ||
    typeof p.parentSessionKey !== 'string' || p.parentSessionKey.length === 0 ||
    typeof p.clientRequestId !== 'string' || p.clientRequestId.length === 0) return undefined
  return draftOriginFromFields({
    childSessionKey: p.childSessionKey,
    firstRunId: p.firstRunId,
    parentSessionKey: p.parentSessionKey,
    clientRequestId: p.clientRequestId
  })
}

function draftCleanupRecordFor(sink: EventSink, delegationId: string): DelegationDraftCleanupRecord | undefined {
  return readDelegationDraftCleanupsInDb(sink.handle.db).find((record) => record.delegationId === delegationId)
}

function clearDraftCleanupRecord(sink: EventSink, record: DelegationDraftCleanupRecord | undefined): void {
  if (!record) return
  try { removeDelegationDraftCleanupsInDb(sink.handle.db, [record]) } catch { /* best effort; the row itself remains authoritative */ }
}

type DraftGuard = NonNullable<Parameters<ConversationStore['discardDelegationDraft']>[2]>

function draftCleanupGuard(
  sink: EventSink,
  delegationId: string,
  generation?: DelegationGeneration
): DraftGuard {
  return (draft) => {
    if (!draft.delegation || (generation && draft.delegation.intentHash !== generation.intentSha256)) return false
    const current = sink.getDelegation(delegationId)
    // Removing a parent removes the delegation row but can leave its completed child alive.
    if (!current) return !sink.getSession(draft.id) && !sink.getRun(draft.delegation.taskId)
    if (current.stage === 'ready' || current.stage === 'dispatching') return false
    if (generation !== undefined && isSameDelegationGeneration(sink, current, generation)) return true
    // The task can be identical while the parent run or resolved target has changed.
    const origin = draft.delegation
    return origin.intentHash !== current.intentSha256 || origin.parentRunId !== current.parentRunId ||
      origin.providerId !== current.target.providerId || origin.agentProfileId !== current.target.agentProfileId ||
      origin.permissionMode !== current.target.permissionMode
  }
}

async function discardDelegationDraft(
  store: ConversationStore,
  origin: DelegationDraftOrigin,
  guard?: DraftGuard
): Promise<'removed' | 'kept' | 'unavailable'> {
  if (!conversationIdPattern.test(origin.childSessionKey)) return 'kept'
  try {
    return await store.discardDelegationDraft(origin.childSessionKey, {
      taskId: origin.taskId,
      commandId: origin.commandId
    }, guard) ? 'removed' : 'kept'
  } catch {
    return 'unavailable'
  }
}

async function settleFailedDraft(
  sink: EventSink,
  store: ConversationStore | undefined,
  origin: DelegationDraftOrigin,
  record?: DelegationDraftCleanupRecord,
  guard?: DraftGuard
): Promise<FailedDraftOutcome> {
  if (!store || await discardDelegationDraft(store, origin, guard) === 'unavailable') {
    return { outcome: 'retry', retryCause: 'store_unavailable' }
  }
  clearDraftCleanupRecord(sink, record)
  return { outcome: 'failed' }
}

async function failDelegation(
  sink: EventSink,
  at: number,
  row: DelegationRow,
  reason: string,
  store?: ConversationStore,
  generation?: DelegationGeneration
): Promise<{ outcome: 'done' | 'failed' | 'retry'; delegation?: ReturnType<EventSink['getDelegation']>; retryCause?: DelegationRetryCause }> {
  if (generation) {
    const current = sink.getDelegation(row.delegationId)
    if (!isSameDelegationGeneration(sink, current, generation)) {
      return discardStaleGenerationDraft(sink, store ?? recoveryConversationStore(sink, {}), generation)
    }
  }
  const expectedGeneration = generation ?? delegationGeneration(sink, row)
  await markFailed(sink, at, row, reason, expectedGeneration.acceptanceSeq)
  const current = sink.getDelegation(row.delegationId)
  if (current && !isSameDelegationGeneration(sink, current, expectedGeneration)) {
    return discardStaleGenerationDraft(sink, store ?? recoveryConversationStore(sink, {}), expectedGeneration)
  }
  // Another executor may have committed completion while this attempt failed; never discard a
  // delegated child conversation unless the failure is durable on this same delegation row.
  if (current && (current.stage === 'ready' || current.stage === 'dispatching')) {
    clearDraftCleanupRecord(sink, draftCleanupRecordFor(sink, row.delegationId))
    return { outcome: 'done', delegation: current }
  }
  if (current?.stage === 'failed') {
    const record = draftCleanupRecordFor(sink, row.delegationId)
    const result = await settleFailedDraft(
      sink, store ?? recoveryConversationStore(sink, {}), draftOriginFromRow(current), record,
      draftCleanupGuard(sink, row.delegationId, expectedGeneration)
    )
    return { ...result, delegation: current }
  }
  if (!current) {
    // The parent or child deletion removed the delegation row, so the failure cannot be recorded
    // on it. Discard only the untouched draft reserved by this row snapshot before settling failed.
    const record = draftCleanupRecordFor(sink, row.delegationId)
    const origin = record ? draftOriginFromCleanupRecord(record) : draftOriginFromRow(row)
    return settleFailedDraft(
      sink, store ?? recoveryConversationStore(sink, {}), origin, record,
      draftCleanupGuard(sink, row.delegationId, expectedGeneration)
    )
  }
  clearDraftCleanupRecord(sink, draftCleanupRecordFor(sink, row.delegationId))
  // The failure was not durably recorded on the row, so the accepted task stays recoverable
  // through a deferred effect instead of being stranded without a runnable effect.
  return {
    outcome: 'retry',
    delegation: current,
    retryCause: 'store_unavailable'
  }
}

/**
 * Host creation step: confirm the reserved child conversation exists (idempotently), then record
 * lineage, the automatic parent→child grant, the agent first turn and the dispatch effect in one
 * completion command. Permanent conflicts and deterministic filesystem errors record a terminal
 * delegation failure; transient storage failures retry until the outbox attempt budget is spent.
 */
export async function completeDelegation(
  sink: EventSink,
  delegationId: string,
  options: CompleteDelegationOptions
): Promise<{ outcome: 'done' | 'retry' | 'failed'; delegation?: ReturnType<EventSink['getDelegation']>; retryCause?: DelegationRetryCause }> {
  const now = Date.now()
  const finalAttempt = isFinalDelegationAttempt(options.attempts)
  let row = sink.getDelegation(delegationId)
  if (!row) {
    const record = draftCleanupRecordFor(sink, delegationId)
    const origin = record ? draftOriginFromCleanupRecord(record) : options.draftOrigin
    if (origin) {
      return settleFailedDraft(
        sink,
        recoveryConversationStore(sink, options),
        origin,
        record,
        draftCleanupGuard(sink, delegationId)
      )
    }
    return { outcome: 'failed' }
  }
  const generation = options.expectedGeneration ?? delegationGeneration(sink, row)
  if (options.effectPayload !== undefined && !effectPayloadMatchesRow(options.effectPayload, row)) {
    const old = options.effectPayload as Partial<DelegationGeneration> | null
    if (row.stage === 'accepted' && old?.delegationId === delegationId && typeof old.intentSha256 === 'string' &&
        old.parentSessionKey === row.parentSessionKey && old.clientRequestId === row.clientRequestId &&
        old.firstRunId === row.firstRunId && old.childSessionKey === row.childSessionKey &&
        options.expectedAcceptanceSeq !== undefined && generation.acceptanceSeq !== undefined &&
        options.expectedAcceptanceSeq < generation.acceptanceSeq) {
      return discardStaleGenerationDraft(sink, recoveryConversationStore(sink, options), generation, old.intentSha256)
    }
    return { outcome: 'failed' }
  }
  if (options.expectedAcceptanceSeq !== undefined && options.expectedAcceptanceSeq !== generation.acceptanceSeq) {
    return { outcome: 'failed' }
  }
  if (!isSameDelegationGeneration(sink, row, generation)) return { outcome: 'failed' }
  const cleanup = draftCleanupRecordFor(sink, delegationId)
  if (cleanup && row.stage === 'accepted') {
    // A newer effect can be claimed before the old one's backoff expires. Retire only a deleted
    // generation's untouched draft before trying to create this generation at the reserved id.
    const result = await settleFailedDraft(
      sink, recoveryConversationStore(sink, options), draftOriginFromCleanupRecord(cleanup), cleanup,
      draftCleanupGuard(sink, delegationId)
    )
    row = sink.getDelegation(delegationId)
    if (!isSameDelegationGeneration(sink, row, generation)) return { outcome: 'failed' }
    if (result.outcome === 'retry') return { ...result, delegation: row }
  }
  if (row.stage === 'failed') {
    const store = recoveryConversationStore(sink, options)
    const result = await settleFailedDraft(
      sink, store, draftOriginFromRow(row), cleanup,
      draftCleanupGuard(sink, row.delegationId, generation)
    )
    return { ...result, delegation: row }
  }
  if (row.stage !== 'accepted') clearDraftCleanupRecord(sink, cleanup)
  if (typeof options.prepareTrustGate !== 'function') {
    if (row.stage !== 'accepted') return { outcome: 'retry', delegation: row, retryCause: 'deterministic' }
    return failDelegation(sink, now, row, 'MCP 可信快照准备不可用', recoveryConversationStore(sink, options), generation)
  }
  const prepareFirstRunTrust = (delegation: DelegationRow): void => {
    const run = sink.getRun(delegation.firstRunId)
    if (run && isTerminalRunLifecycle(run.lifecycle)) return
    options.prepareTrustGate(delegation.firstRunId, delegation.target.providerId, delegation.target.cwd, {
      persist: false,
      capture: false
    })
  }
  const settled = (current = sink.getDelegation(delegationId)): { outcome: 'done'; delegation: typeof current } => {
    if (current) prepareFirstRunTrust(current)
    try { options.pump?.() } catch { /* the committed outbox effect retries the dispatch */ }
    return { outcome: 'done', delegation: current }
  }
  if (row.stage === 'ready' || row.stage === 'dispatching') return settled(row)
  let store: ConversationStore
  try {
    store = (options.conversationStore ?? (() => fallbackConversationStore(sink)))()
  } catch (error) {
    if (!finalAttempt) return { outcome: 'retry', delegation: row, retryCause: 'deterministic' }
    return failDelegation(sink, now, row, error instanceof Error ? error.message : 'conversation_store_unavailable', recoveryConversationStore(sink, options), generation)
  }
  const parentBlocker = delegationDispatchBlocker(sink.readView(), row)
  if (parentBlocker) {
    return failDelegation(sink, now, row, parentBlocker.message, store, generation)
  }
  if (!isProviderId(row.target.providerId)) {
    return failDelegation(sink, now, row, '委派目标 Provider 无效', store, generation)
  }
  try {
    await createDelegatedConversation(store, {
      id: row.childSessionKey,
      cwd: row.target.cwd,
      title: row.title,
      delegation: {
        taskId: row.firstRunId,
        parentSessionKey: row.parentSessionKey,
        parentRunId: row.parentRunId,
        commandId: delegationCommandId(row.parentSessionKey, row.clientRequestId),
        intentHash: row.intentSha256,
        providerId: row.target.providerId,
        agentProfileId: row.target.agentProfileId,
        permissionMode: row.target.permissionMode
      }
    })
  } catch (error) {
    const current = sink.getDelegation(delegationId)
    if (!isSameDelegationGeneration(sink, current, generation)) {
      return discardStaleGenerationDraft(sink, store, generation)
    }
    const message = error instanceof Error ? error.message : String(error)
    if (isPermanentCreateFailure(error) || finalAttempt) {
      return failDelegation(sink, now, row, message, store, generation)
    }
    return { outcome: 'retry', delegation: row, retryCause: 'deterministic' }
  }
  // Session deletion or a re-accepted generation removes or replaces the delegation row while
  // creation is pending; only the captured acceptance generation may advance this delegation.
  const current = sink.getDelegation(delegationId)
  if (!isSameDelegationGeneration(sink, current, generation)) {
    return discardStaleGenerationDraft(sink, store, generation)
  }
  let task: string
  try {
    task = readTaskBody(sink, row.body)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'task_body_unreadable'
    if (!isPermanentBodyFailure(error) && !finalAttempt) return { outcome: 'retry', delegation: row, retryCause: 'deterministic' }
    return failDelegation(sink, now, row, message, store, generation)
  }
  let runBody: ReturnType<typeof runBodyFor>
  try {
    runBody = runBodyFor(sink, task, row.target)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'delegation_run_body_unavailable'
    if (!finalAttempt) return { outcome: 'retry', delegation: row, retryCause: 'deterministic' }
    return failDelegation(sink, now, row, message, store, generation)
  }
  const grantId = `grant:auto:${delegationId}`
  const payload = { delegationId, grantId, runBody }
  const baseCommandId = `session-delegation-complete:${delegationId}`
  const payloadSha256 = sha256Hex(canonicalJson(payload))
  let commandId: string
  try {
    // A recorded rejection is not an applied completion: step past replayed command ids so a
    // rolled-back commit does not permanently fail an accepted delegation.
    const attempt = nextCommandAttempt(sink, baseCommandId, payloadSha256, 'system', generation.acceptanceSeq)
    if (attempt.accepted) return settled()
    commandId = attempt.commandId
  } catch {
    discardUnreferencedExternalBody(sink, runBody)
    return { outcome: 'retry', delegation: row, retryCause: 'store_unavailable' }
  }
  // A rolled-back completion commit leaves a rejected receipt under this command id. Try fresh
  // command ids within a bounded budget so repeated races converge without stepping forever.
  let freshAttempts = 0
  while (true) {
    let decision: ReturnType<EventSink['execute']>
    try {
      decision = execSystem(sink, now, 'session.delegation.complete', commandId, payload)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'delegation_complete_unavailable'
      const code = error && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code) : undefined
      discardUnreferencedExternalBody(sink, runBody, code)
      if (isRetryableOrchestrationStoreError(error)) return { outcome: 'retry', delegation: row, retryCause: 'store_unavailable' }
      if (!finalAttempt) return { outcome: 'retry', delegation: row, retryCause: 'deterministic' }
      return failDelegation(sink, now, row, message, store, generation)
    }
    if (decision.kind === 'accepted') return settled()
    if (decision.kind === 'duplicate' && decision.receipt.status === 'accepted') return settled()
    const rejectedReceipt = decision.kind === 'duplicate'
      ? decision.receipt.status === 'rejected'
      : decision.kind === 'rejected' && decision.receipt?.status === 'rejected'
    if (rejectedReceipt && freshAttempts < MAX_FRESH_COMMAND_ATTEMPTS) {
      freshAttempts += 1
      try {
        const retryAttempt = nextCommandAttempt(sink, baseCommandId, payloadSha256, 'system', generation.acceptanceSeq)
        if (retryAttempt.accepted) return settled()
        if (retryAttempt.commandId !== commandId) {
          commandId = retryAttempt.commandId
          continue
        }
      } catch {
        discardUnreferencedExternalBody(sink, runBody)
        return { outcome: 'retry', delegation: row, retryCause: 'store_unavailable' }
      }
    }
    const reason = decision.kind === 'duplicate' ? decision.receipt.reason : decision.reason
    const message = decision.kind === 'duplicate'
      ? typeof decision.receipt.result?.message === 'string' ? decision.receipt.result.message : decision.receipt.reason ?? 'delegation_complete_rejected'
      : typeof decision.result?.message === 'string' ? decision.result.message : decision.reason
    discardUnreferencedExternalBody(sink, runBody, reason)
    if (typeof reason === 'string' && RETRYABLE_FAILURE_REASONS.has(reason)) {
      if (!finalAttempt) return { outcome: 'retry', delegation: row, retryCause: 'store_unavailable' }
      return failDelegation(sink, now, row, message, store, generation)
    }
    return failDelegation(sink, now, row, message, store, generation)
  }
}

/** Outbox executor entry for `session.delegate.create`. */
export async function executeDelegationCreateEffect(
  sink: EventSink,
  payload: unknown,
  options: CompleteDelegationOptions
): Promise<'done' | 'retry' | 'defer' | 'failed'> {
  const parsed = payload && typeof payload === 'object' ? payload as { delegationId?: unknown } : {}
  if (typeof parsed.delegationId !== 'string' || parsed.delegationId.length === 0) return 'failed'
  const initialRow = sink.getDelegation(parsed.delegationId)
  const initialGeneration = initialRow ? delegationGeneration(sink, initialRow) : undefined
  const finalAttempt = isFinalDelegationAttempt(options.attempts)
  const draftOrigin = draftOriginFromEffectPayload(payload)
  const delegationOptions: CompleteDelegationOptions = {
    ...options,
    ...(draftOrigin ? { draftOrigin } : {}),
    effectPayload: payload,
    ...(initialGeneration ? { expectedGeneration: initialGeneration } : {})
  }
  let outcome: 'done' | 'retry' | 'failed'
  let retryCause: DelegationRetryCause | undefined
  try {
    const completed = await completeDelegation(sink, parsed.delegationId, delegationOptions)
    outcome = completed.outcome
    retryCause = completed.retryCause
  } catch (error) {
    outcome = 'retry'
    retryCause = isRetryableOrchestrationStoreError(error) ? 'store_unavailable' : 'deterministic'
    if (finalAttempt && retryCause === 'deterministic') {
      try {
        const row = sink.getDelegation(parsed.delegationId)
        if (initialGeneration && row && !isSameDelegationGeneration(sink, row, initialGeneration)) {
          outcome = 'failed'
        } else if (row?.stage === 'accepted') {
          const result = await failDelegation(sink, Date.now(), row, error instanceof Error ? error.message : 'delegation_create_failed', recoveryConversationStore(sink, options), initialGeneration)
          outcome = result.outcome
          retryCause = result.retryCause
        } else if (!row) {
          const record = draftCleanupRecordFor(sink, parsed.delegationId)
          const origin = record ? draftOriginFromCleanupRecord(record) : draftOrigin
          if (origin) {
            const result = await settleFailedDraft(
              sink,
              recoveryConversationStore(sink, options),
              origin,
              record,
              draftCleanupGuard(sink, parsed.delegationId, initialGeneration)
            )
            outcome = result.outcome
            if (result.outcome === 'retry') retryCause = result.retryCause
          } else outcome = 'failed'
        }
      } catch { /* the failure itself could not be read or recorded; the store is still uncertain */ retryCause = 'store_unavailable' }
    }
  }
  // Only a store that cannot confirm the outcome defers past the attempt budget: the accepted task
  // stays recoverable for a later lease while the deferred state is settled through the normal
  // lease-fenced outbox path. Ordinary deterministic failures settle the effect as failed instead
  // of deferring (and keeping the outbox row pending) forever.
  if (outcome === 'retry' && finalAttempt) {
    return retryCause === 'store_unavailable' ? 'defer' : 'failed'
  }
  return outcome
}

export interface DelegationDraftCleanupSummary {
  cleaned: number
  kept: number
  deferred: number
}

/**
 * Cleans drafts whose parent/child session was deleted after a create attempt persisted the file
 * but before completion recorded the child. Deletion records the reserved identity durably, so a
 * pruned pending effect or a restart still converges without resurrecting the session.
 */
export async function resumeDelegationDraftCleanup(
  sink: EventSink,
  options: { conversationStore?: () => ConversationStore } = {}
): Promise<DelegationDraftCleanupSummary> {
  const records = readDelegationDraftCleanupsInDb(sink.handle.db)
  const summary: DelegationDraftCleanupSummary = { cleaned: 0, kept: 0, deferred: 0 }
  if (records.length === 0) return summary
  if (sink.isWriteIndeterminate()) {
    summary.deferred = records.length
    return summary
  }
  let store: ConversationStore | undefined
  try { store = (options.conversationStore ?? (() => fallbackConversationStore(sink)))() }
  catch { store = undefined }
  const childLive = sink.handle.db.prepare(
    `SELECT 1 FROM orch_p_session WHERE session_key = ?
     UNION ALL SELECT 1 FROM orch_p_run WHERE run_id = ? LIMIT 1`
  )
  const activeEffect = sink.handle.db.prepare(
    `SELECT 1 FROM orch_outbox
     WHERE state IN ('pending', 'running') AND kind = 'session.delegate.create'
       AND json_valid(payload) AND json_extract(payload, '$.delegationId') = ? LIMIT 1`
  )
  const processed: DelegationDraftCleanupRecord[] = []
  for (const record of records) {
    const current = sink.getDelegation(record.delegationId)
    if (current?.stage === 'accepted') {
      summary.deferred += 1
      continue
    }
    if (current || childLive.get(record.childSessionKey, record.taskId)) {
      processed.push(record)
      continue
    }
    if (activeEffect.get(record.delegationId) || !store) {
      summary.deferred += 1
      continue
    }
    const result = await discardDelegationDraft(
      store,
      draftOriginFromCleanupRecord(record),
      () => !sink.getDelegation(record.delegationId) &&
        !childLive.get(record.childSessionKey, record.taskId) &&
        !activeEffect.get(record.delegationId)
    )
    if (result === 'unavailable') {
      summary.deferred += 1
      continue
    }
    processed.push(record)
    if (result === 'removed') summary.cleaned += 1
    else summary.kept += 1
  }
  if (processed.length > 0) clearDraftCleanupRecords(sink, processed)
  return summary
}

function clearDraftCleanupRecords(sink: EventSink, records: readonly DelegationDraftCleanupRecord[]): void {
  try { removeDelegationDraftCleanupsInDb(sink.handle.db, records) } catch { /* a later pass retries the durable record */ }
}
