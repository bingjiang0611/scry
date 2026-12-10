import type { AgentSteerResult } from '../shared/runtime'
import type { AgentPermissionMode } from '../shared/runtime-types'
import type { SessionMessageErrorCode, SessionMessageRequest, SessionMessageResult } from '../shared/session-messaging'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { dispatchMessage, nextHop } from '../host-runtime/orchestration/dispatch-mode'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import type { OrchestrationCommand } from '../host-runtime/orchestration/orchestrator-commands'
import type { AgentCallerIdentity } from '../shared/session-messaging'
import { workspaceKeyForCwd } from './workspace-key'

export interface SessionMessagingDeps {
  sink: EventSink
  now: () => number
  newRunId: () => string
  /** The caller run's own tier, resolved by the daemon from the run it started. */
  callerPermissionMode: (runId: string) => AgentPermissionMode
  /** Project key for a cwd: canonical path, and the git common dir for a managed worktree. */
  workspaceKeyFor?: (cwd: string | null) => string
  /** The target session's own configured tier, read from its settings by the host. */
  targetPermissionMode?: (sessionKey: string) => AgentPermissionMode | null
  steer: (runId: string, prompt: string) => Promise<AgentSteerResult>
  steerSupported: (runId: string) => boolean
  stop: (runId: string) => boolean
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

function submitCommand(input: {
  runId: string
  identity: AgentCallerIdentity
  permissionMode: AgentPermissionMode
  request: SessionMessageRequest
  target: { provider: string | null; profile: string | null; cwd: string | null }
  targetWorkspaceKey: string
  callerWorkspaceKey: string
  at: number
}): Extract<OrchestrationCommand, { type: 'run.submit' }> {
  const hop = nextHop(input.identity.hop)
  const payload = {
    runId: input.runId,
    sessionKey: input.request.targetSessionKey,
    provider: input.target.provider ?? 'unknown',
    profile: input.target.profile,
    cwd: input.target.cwd ?? '',
    promptPreview: input.request.message.slice(0, 200),
    userTextPreview: input.request.message.slice(0, 512),
    claimMode: 'immediate' as const,
    origin: 'agent' as const,
    permissionMode: input.permissionMode,
    hop,
    workspaceKey: input.targetWorkspaceKey,
    body: {
      storage: 'inline' as const,
      sha256: sha256Hex(Buffer.from(input.request.message, 'utf8')),
      bytes: Buffer.byteLength(input.request.message, 'utf8'),
      inline: input.request.message
    }
  }
  return {
    type: 'run.submit',
    commandId: `session-message:${input.identity.sessionKey}:${input.request.clientRequestId}`,
    actor: agentActor(input.identity),
    scope: 'system',
    at: input.at,
    payloadSha256: sha256Hex(canonicalJson(payload)),
    payload,
    agent: {
      sessionKey: input.identity.sessionKey,
      providerSessionKey: input.identity.providerSessionKey,
      runId: input.identity.runId,
      hop: input.identity.hop,
      grantId: input.identity.grantId,
      permissionMode: input.permissionMode,
      workspaceKey: input.callerWorkspaceKey
    }
  } as Extract<OrchestrationCommand, { type: 'run.submit' }>
}

/**
 * W32-A: the daemon's send entry. It resolves the caller's run and workspace itself, then hands the
 * decision to `dispatchMessage('auto')`: an idle target starts, a steerable live run gets the text,
 * everything else queues. The envelope hop travels with the command, not with the caller's word.
 */
export async function sendSessionMessage(
  input: { caller: AgentCallerIdentity; request: SessionMessageRequest },
  deps: SessionMessagingDeps
): Promise<SessionMessageResult> {
  const { caller, request } = input
  if (!request.message || !request.clientRequestId) {
    return { status: 'rejected', code: 'invalid_request', message: '消息与幂等键必填' }
  }
  const target = deps.sink.getSession(request.targetSessionKey)
  if (!target) return { status: 'rejected', code: 'session_not_found', message: '目标会话不存在' }
  const callerSession = deps.sink.getSession(caller.sessionKey)
  const actor = agentActor(caller)
  const commandId = `session-message:${caller.sessionKey}:${request.clientRequestId}`
  const existing = deps.sink.getReceipt(commandId, actor)
  if (existing?.status === 'accepted') {
    return { status: 'rejected', code: 'duplicate_client_request_id', message: '该 clientRequestId 已发送' }
  }
  if (existing && existing.status === 'rejected') return rejected(String(existing.reason), existing.result)

  const callerMode = deps.callerPermissionMode(caller.runId)
  const crossProvider = Boolean(callerSession?.provider && target.provider && callerSession.provider !== target.provider)
  // The target session's own recorded tier is what the user configured there; the caller may not
  // ask for anything wider. A cross-Provider target may only be used at the lowest tier.
  const recorded = deps.targetPermissionMode?.(request.targetSessionKey) ?? (target.lastRunId ? deps.sink.getRun(target.lastRunId)?.permissionMode : null) ?? null
  if (crossProvider && recorded && recorded !== 'default') {
    return { status: 'rejected', code: 'cross_provider_permission_unsupported', message: '跨 Provider 发消息只能使用最低权限档位' }
  }
  const targetMode: AgentPermissionMode = crossProvider ? 'default' : (recorded ?? callerMode)

  let result
  try {
    result = await dispatchMessage<{ runId: string }>('auto', {
      targetIdle: () => !target.activeRunId,
      liveRunId: () => target.activeRunId ?? undefined,
      steerSupported: () => Boolean(target.activeRunId) && deps.steerSupported(target.activeRunId as string),
      steer: (runId) => deps.steer(runId, request.message),
      stop: (runId) => deps.stop(runId),
      submit: async (claimMode) => {
        const runId = deps.newRunId()
        const command = submitCommand({
          runId,
          identity: caller,
          permissionMode: targetMode,
          request,
          target: { provider: target.provider, profile: target.profile, cwd: target.cwd },
          targetWorkspaceKey: workspaceKey(deps, target.cwd),
          callerWorkspaceKey: workspaceKey(deps, callerSession?.cwd ?? null),
          at: deps.now()
        })
        const claimed = { ...command, payload: { ...command.payload, claimMode } }
        const decision = deps.sink.execute({
          ...claimed,
          payloadSha256: sha256Hex(canonicalJson(claimed.payload))
        } as OrchestrationCommand)
        if (decision.kind === 'duplicate') return { runId }
        if (decision.kind === 'rejected') throw new SessionMessageRejection(decision.reason, decision.result ?? null)
        const accepted = decision.receipt.result as { runId?: string } | null
        return { runId: accepted?.runId ?? runId }
      }
    })
  } catch (error) {
    if (error instanceof SessionMessageRejection) return rejected(error.reason, error.detail)
    throw error
  }

  if (result.status === 'steered') {
    return {
      status: 'accepted',
      runId: target.activeRunId ?? caller.runId,
      messageId: request.clientRequestId,
      delivery: 'steered',
      hop: nextHop(caller.hop),
      grantId: caller.grantId,
      seq: deps.sink.listEvents().length
    }
  }
  if (result.status === 'rejected') {
    return { status: 'rejected', code: 'invalid_request', message: result.message }
  }
  const run = deps.sink.getRun(result.runId)
  return {
    status: 'accepted',
    runId: result.runId,
    messageId: request.clientRequestId,
    delivery: run?.lifecycle === 'queued' ? 'queued' : 'started',
    hop: nextHop(caller.hop),
    grantId: caller.grantId,
    seq: run?.intentSeq ?? 0,
    ...(run?.queuePosition ? { queuePosition: run.queuePosition } : {})
  }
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
