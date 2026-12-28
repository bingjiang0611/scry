import { randomUUID } from 'node:crypto'
import { resolveConversationNativeSession } from '../host-runtime/orchestration/native-session-lookup'
import { nextHop } from '../host-runtime/orchestration/dispatch-mode'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import type { MessageApproval, OrchestrationCommand } from '../host-runtime/orchestration/orchestrator-commands'
import { LOCAL_USER_ACTOR } from '../host-runtime/orchestration/types'
import { defaultPermissionMode } from '../shared/permission-policy'
import type { AgentPermissionMode } from '../shared/runtime-types'
import type { AgentCallerIdentity, SessionMessageRequest } from '../shared/session-messaging'
import type { SessionMessageGrantDecisionInput, SessionMessageGrantDecisionResult, SessionMessageGrantsResult } from '../shared/session-messaging-ipc'
import { workspaceKeyForCwd } from './workspace-key'
import { withTrustedRun, type TrustedRunAuthority } from './trusted-run'

export function submitCommand(sink: EventSink, input: {
  runId: string
  identity: AgentCallerIdentity
  permissionMode: AgentPermissionMode
  request: SessionMessageRequest
  target: { provider: string | null; profile: string | null; cwd: string | null }
  targetWorkspaceKey: string
  callerWorkspaceKey: string
  /** The grant this hop is admitted by: the pair's active grant, read now, never the caller's word. */
  grantId: string
  at: number
}): Extract<OrchestrationCommand, { type: 'run.submit' }> {
  const hop = nextHop(input.identity.hop)
  const sessionKey = input.request.targetSessionKey
  const resume = resolveConversationNativeSession(sink, {
    sessionKey, runId: sink.getSession(sessionKey)?.lastRunId ?? sessionKey, provider: input.target.provider
  })?.nativeSessionId
  const detail = JSON.stringify({
    providerId: input.target.provider, cwd: input.target.cwd, prompt: input.request.message,
    agentProfileId: input.target.profile ?? undefined, permissionMode: input.permissionMode, resume
  })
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
    parentRunId: input.identity.runId,
    permissionMode: input.permissionMode,
    hop,
    grantId: input.grantId,
    workspaceKey: input.targetWorkspaceKey,
    body: sink.bodyStore.prepareBody(detail, Buffer.byteLength(JSON.stringify(detail)) > 12_000)
  }
  return {
    type: 'run.submit',
    commandId: `session-message:${input.identity.sessionKey}:${input.request.clientRequestId}`,
    actor: `agent:${input.identity.providerSessionKey}`,
    scope: 'system',
    at: input.at,
    payloadSha256: sha256Hex(canonicalJson(payload)),
    payload,
    agent: {
      sessionKey: input.identity.sessionKey,
      providerSessionKey: input.identity.providerSessionKey,
      runId: input.identity.runId,
      hop: input.identity.hop,
      grantId: input.grantId,
      permissionMode: input.permissionMode,
      workspaceKey: input.callerWorkspaceKey
    }
  } as Extract<OrchestrationCommand, { type: 'run.submit' }>
}


export function messagingEnabled(sink: EventSink, caller: string): boolean {
  return !sink.handle.db.prepare('SELECT caller FROM orch_p_messaging_disabled WHERE caller=?').get(caller)
}

function record(sink: EventSink, at: number, payload: MessageApproval): void {
  const host = payload.action === 'request' || (payload.action === 'resolve' && payload.status === 'expired')
  const result = sink.execute({
    type: 'session_message.approval', commandId: randomUUID(), at, scope: 'system',
    actor: host ? 'system' : LOCAL_USER_ACTOR, payload, payloadSha256: sha256Hex(canonicalJson(payload))
  })
  if (result.kind !== 'accepted') throw new Error(result.kind === 'rejected' ? result.reason : 'approval_conflict')
}

export function toggleMessaging(sink: EventSink, at: number, caller: string, enabled: boolean): void {
  if (messagingEnabled(sink, caller) !== enabled) record(sink, at, { action: 'toggle', caller, enabled })
}

function expire(sink: EventSink, caller: string, at: number): void {
  const rows = sink.handle.db.prepare(`SELECT request_id FROM orch_p_message_request
    WHERE caller=? AND status='awaiting_approval' AND expires_at<=?`).all(caller, at) as { request_id: string }[]
  for (const row of rows) record(sink, at, { action: 'resolve', caller, requestId: row.request_id, status: 'expired' })
}

export function pendingMessages(sink: EventSink, caller: string, at: number): SessionMessageGrantsResult['requests'] {
  expire(sink, caller, at)
  return sink.handle.db.prepare(`SELECT r.request_id AS requestId, r.caller AS callerSessionKey, r.target AS targetSessionKey,
    x.title AS callerTitle, y.title AS targetTitle, r.message, r.expires_at AS expiresAt
    FROM orch_p_message_request r JOIN orch_p_session x ON x.session_key=r.caller
    JOIN orch_p_session y ON y.session_key=r.target WHERE r.caller=? AND r.status='awaiting_approval'
    ORDER BY r.expires_at, r.rowid`).all(caller) as SessionMessageGrantsResult['requests']
}

export function messageHistory(sink: EventSink, caller: string, sessionKey?: string) {
  const at = Date.now()
  expire(sink, caller, at)
  return sink.handle.db.prepare(`SELECT request_id AS requestId, target AS targetSessionKey, status, expires_at AS expiresAt
    FROM orch_p_message_request WHERE caller=? AND (? IS NULL OR ?=caller OR ?=target)
    ORDER BY expires_at DESC, rowid DESC LIMIT 32`).all(caller, sessionKey ?? null, sessionKey ?? null, sessionKey ?? null)
}

export function answerMessage(authority: TrustedRunAuthority, input: SessionMessageGrantDecisionInput, at: number): SessionMessageGrantDecisionResult {
  const { sink } = authority
  const { callerSessionKey: caller, targetSessionKey: target, choice, requestId } = input
  if (!requestId) return { granted: false, reason: 'invalid_request' }
  expire(sink, caller, at)
  const row = sink.handle.db.prepare(`SELECT status,run_id,provider_key,client_id,message,mode FROM orch_p_message_request
    WHERE request_id=? AND caller=? AND target=?`).get(requestId, caller, target) as
    { status: string; run_id: string; provider_key: string; client_id: string; message: string; mode: string } | undefined
  if (!row || row.status !== 'awaiting_approval') return { granted: false, reason: row?.status === 'expired' ? 'expired' : 'invalid_request' }
  const resolve = (status: 'denied' | 'delivered') => record(sink, at, { action: 'resolve', caller, requestId, status })
  if (choice === 'deny') {
    resolve('denied')
    return { granted: false, reason: 'denied_by_user' }
  }
  const x = sink.getSession(caller)
  const y = sink.getSession(target)
  const run = sink.getRun(row.run_id)
  if (!x?.cwd || x.archivedAt !== null || !y || !run || !messagingEnabled(sink, caller) || !messagingEnabled(sink, target) ||
      (choice !== 'once' && choice !== 'session')) return { granted: false, reason: 'invalid_target' }
  const grantCommandId = choice === 'once' ? 'once:' + requestId : requestId
  const grantId = 'grant:' + grantCommandId
  const tier = y.lastRunId ? sink.getRun(y.lastRunId)?.permissionMode : null
  const permissionMode: AgentPermissionMode = tier ?? defaultPermissionMode(y.provider) ?? 'default'
  const command = submitCommand(sink, {
    runId: randomUUID(), identity: { runId: run.runId, sessionKey: caller, providerSessionKey: row.provider_key,
      hop: run.hop ?? 0, grantId }, permissionMode,
    request: { targetSessionKey: target, message: row.message, clientRequestId: row.client_id },
    target: y, targetWorkspaceKey: workspaceKeyForCwd(y.cwd), callerWorkspaceKey: workspaceKeyForCwd(x.cwd), grantId, at
  })
  if (y.activeRunId || row.mode === 'queue') command.payload.claimMode = 'queued'
  const grant = { grantId, callerSessionKey: caller, targetSessionKey: target }
  const revoke = { grantId, automatic: true }
  return withTrustedRun(authority, submit => {
    const result = sink.execute({ type: 'session_message.grant', actor: LOCAL_USER_ACTOR, scope: 'system', commandId: grantCommandId,
      at, payload: grant, payloadSha256: sha256Hex(canonicalJson(grant)) })
    if (result.kind !== 'accepted') return { granted: false, reason: result.kind === 'rejected' ? result.reason : 'invalid_request' }
    const sent = submit({ ...command, actor: LOCAL_USER_ACTOR,
      commandId: `session-message:approval:${encodeURIComponent(requestId)}:send`,
      payloadSha256: sha256Hex(canonicalJson(command.payload)) })
    if (choice === 'once' || sent.kind !== 'accepted') {
      const revoked = sink.execute({ type: 'session_message.revoke', actor: LOCAL_USER_ACTOR, scope: 'system', at,
        commandId: requestId + ':revoke', payload: revoke, payloadSha256: sha256Hex(canonicalJson(revoke)) })
      if (revoked.kind !== 'accepted') throw new Error('approval_revoke_failed')
    }
    if (sent.kind !== 'accepted') {
      resolve('denied')
      return { granted: false, reason: sent.kind === 'rejected' ? sent.reason : 'invalid_request' }
    }
    resolve('delivered')
    return { granted: true, grantId }
  })
}
