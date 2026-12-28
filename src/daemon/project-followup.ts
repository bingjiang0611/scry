import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import type { OrchestrationCommand } from '../host-runtime/orchestration/orchestrator-commands'
import type { PreparedBody } from '../host-runtime/orchestration/types'
import type { ConversationStore } from '../main/conversation-store'
import { isProviderId } from '../shared/provider'
import type { SessionDelegateRequest, SessionDelegateResult, SessionDelegateTarget } from '../shared/session-delegation'
import { projectChatTasks } from './project-chat-tasks'
import { coordinatingRun, projectThreadHint } from './project-routing'

function originalTarget(sink: EventSink, key: string) {
  const row = sink.handle.db.prepare('SELECT delegation_id AS id FROM orch_p_delegation WHERE child_session_key=?')
    .get(key) as { id: string } | undefined
  return row && sink.getDelegation(row.id)
}

export function followupCommandId(taskId: string, intent: string): string {
  return 'project-followup:' + sha256Hex(taskId + ':' + intent)
}

export function followupReceipt(sink: EventSink, taskId: string, commandId: string, clientRequestId: string,
  rootId: string, parentRunId: string): SessionDelegateResult | undefined {
  const run = sink.getRun(taskId)
  if (!run) return
  if (run.intentCommandId !== commandId || run.origin !== 'agent' || !run.sessionKey) {
    return { status: 'rejected', code: 'command_payload_conflict', message: '同一 clientRequestId 的委派内容不一致' }
  }
  const original = originalTarget(sink, run.sessionKey)
  if (!original || original.parentSessionKey !== rootId || run.parentRunId !== parentRunId ||
      original.grantId !== run.grantId || !isProviderId(original.target.providerId)) {
    return { status: 'rejected', code: 'target_not_allowed', message: '无法核对此次续派的归属' }
  }
  return {
    status: 'accepted', taskId, runId: taskId, sessionKey: run.sessionKey, parentRunId,
    stage: 'ready', clientRequestId, seq: run.intentSeq,
    target: { ...original.target, providerId: original.target.providerId }
  }
}

export function findProjectThread(sink: EventSink, rootId: string, cwd: string, runId: string, token: string) {
  if (!coordinatingRun(sink, rootId, cwd, runId)) return
  for (const task of projectChatTasks(sink, rootId, cwd).tasks) {
    const hint = projectThreadHint(sink, rootId, cwd, runId, task)
    if (hint?.token !== token) continue
    const source = originalTarget(sink, hint.key)
    if (!source || source.parentSessionKey !== rootId || source.firstRunId !== task.taskId ||
        source.grantId !== hint.grantId || !isProviderId(source.target.providerId)) return
    return { ...hint, source, target: { ...source.target, providerId: source.target.providerId } }
  }
}

type Thread = NonNullable<ReturnType<typeof findProjectThread>>

export async function checkProjectThread(store: ConversationStore, thread: Thread, target: SessionDelegateTarget) {
  if (canonicalJson(target) !== canonicalJson(thread.target)) return false
  const { key, source, resume, previous } = thread
  const [root, child] = await Promise.all([store.read(source.parentSessionKey), store.read(key)])
  if (!root?.projectMain || root.id !== source.parentSessionKey || root.deletion || root.archivedAt !== undefined ||
      root.cwd !== target.cwd || !child || child.id !== key || child.deletion || child.archivedAt !== undefined ||
      child.cwd !== target.cwd || child.delegation?.taskId !== source.firstRunId ||
      child.delegation.parentSessionKey !== root.id || child.delegation.parentRunId !== source.parentRunId) return false
  const last = child.turns.at(-1)
  if (!last || last.origin !== 'dispatch' || last.commandId !== previous.runId || last.discardedAt !== undefined ||
      last.delivery.status !== 'accepted' || last.delivery.outcome !== 'completed' || last.delivery.nativeSessionId !== resume) return false
  const binding = child.bindings.find(b => b.id === last.bindingId)
  return !!binding && !binding.retiredReason && !binding.historyOnly && binding.nativeSessionId === resume &&
    binding.providerId === target.providerId && (binding.agentProfileId ?? null) === target.agentProfileId
}

export function projectFollowupCommand(thread: Thread, commandId: string, taskId: string, request: SessionDelegateRequest,
  envelope: Required<Pick<OrchestrationCommand, 'at' | 'agent' | 'actor'>>, prepare: (text: string) => PreparedBody) {
  const { target, grantId, resume, key } = thread
  const { providerId: provider, agentProfileId: profile, permissionMode, cwd, workspaceKey } = target
  const selection = {
    ...(target.model ? { modelId: target.model.id, modelProviderId: target.model.providerId } : {}),
    ...(target.effort ? { effort: target.effort } : {})
  }
  const body = prepare(JSON.stringify({
    providerId: provider, agentProfileId: profile ?? undefined, runtimeProvider: target.runtimeProvider ?? undefined,
    ...selection, cwd, permissionMode, resume, prompt: request.task
  }))
  const agent = { ...envelope.agent, grantId }
  const payload = {
    runId: taskId, sessionKey: key, provider, profile, cwd, workspaceKey, permissionMode, ...selection,
    claimMode: 'immediate' as const, origin: 'agent' as const, parentRunId: agent.runId, grantId, hop: agent.hop + 1,
    promptPreview: request.task.slice(0, 200), userTextPreview: request.task.slice(0, 512), body
  }
  return {
    type: 'run.submit', actor: envelope.actor, scope: 'system', commandId, at: envelope.at,
    payload, payloadSha256: sha256Hex(canonicalJson(payload)), agent
  } satisfies OrchestrationCommand
}
