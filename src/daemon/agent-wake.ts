import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import type { OrchestrationCommand } from '../host-runtime/orchestration/orchestrator-commands'
import { DELEGATION_WAKE_COMMAND_PREFIX, normalizeDelegationWakeRefs } from '../host-runtime/orchestration/run-metadata'
import { resolveBoundNativeSession } from '../host-runtime/orchestration/provider-session-records'
import type { RunProjectionRow } from '../host-runtime/orchestration/types'
import type { RemoteIntentRouting } from '../main/remote/host-controller'
import { parseRouting } from '../main/remote/host-controller-routing'
import { permissionEffect } from '../shared/permission-policy'
import { nextCommandAttempt, readWakeRoute } from './session-delegation-model'

/**
 * C3: when work the model left running finishes, the host wakes the session with a run of its own
 * instead of leaving the reply stranded in the transcript. The wake is a normal queued submit, so
 * it waits behind anything live (D1) and the App shows it as an agent turn, not the user's.
 *
 * The command id is derived from the answered run and its background task, so one run that reports
 * completion twice wakes once, while another run's report is a distinct wake.
 */
export interface AgentWakeInput {
  taskId: string
  /** Stable key for the wake generation; defaults to `taskId`, keeping existing wakes idempotent. */
  wakeKey?: string
  /** The run whose result caused this wake, so continuation runs stay in its task subtree. */
  parentRunId?: string
  /** Managed delegation wakes only: the structural ref keys this wake delivers. */
  delegationRefs?: string[]
  sessionKey: string
  provider: string
  profile: string | null
  cwd: string
  prompt: string
  /** Inline intent body stays small: the wake prompt describes the finished task, not its output. */
  promptPreview?: string
}

export interface AgentWakeResult {
  status: 'recorded' | 'duplicate' | 'unavailable'
  runId?: string
  reason?: string
}

function uuidFromTask(taskId: string, sessionKey: string): string {
  const hex = sha256Hex(`${sessionKey}\u0000${taskId}`)
  const variant = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function wakeTarget(
  sink: EventSink,
  input: Pick<AgentWakeInput, 'provider' | 'profile' | 'cwd' | 'sessionKey'>,
  parent: RunProjectionRow | undefined
) {
  const binding = resolveBoundNativeSession(sink.handle.db, input.sessionKey)
  const resume = binding?.provider === input.provider && binding.profile === (input.profile ?? '') &&
    binding.cwd === input.cwd ? binding.nativeSessionId : undefined
  return {
    providerId: input.provider,
    cwd: input.cwd,
    ...(input.profile ? { agentProfileId: input.profile } : {}),
    ...(resume ? { resume } : {}),
    permissionMode: parent?.permissionMode ?? 'default',
    ...(parent?.modelId ? { modelId: parent.modelId } : {}),
    ...(parent?.modelProviderId ? { modelProviderId: parent.modelProviderId } : {}),
    ...(parent?.effort ? { effort: parent.effort } : {})
  }
}

export function isAgentWake(run: RunProjectionRow): boolean {
  return run.intentCommandId?.startsWith('agent-wake:') === true || run.delegationRefs != null
}

/** Reuse the same binding check before recording dispatch and at the actual launch. */
export function verifiedWakePrompt(sink: EventSink, run: RunProjectionRow, routing: RemoteIntentRouting | string): string | undefined {
  if (typeof routing === 'string') {
    try { routing = parseRouting(routing) } catch { return undefined }
  }
  const delegated = run.intentCommandId?.startsWith(DELEGATION_WAKE_COMMAND_PREFIX)
  const refs = delegated ? normalizeDelegationWakeRefs(run.delegationRefs) : undefined
  const parent = run.parentRunId ? sink.getRun(run.parentRunId) : undefined
  if (run.ownerActor !== 'system' || run.scope !== 'system' || run.origin !== 'agent' || run.grantId ||
      !run.sessionKey || !run.provider || !run.cwd || !parent || sink.getSession(run.sessionKey)?.archivedAt !== null ||
      parent.sessionKey !== run.sessionKey || parent.provider !== run.provider || parent.profile !== run.profile ||
      parent.cwd !== run.cwd || !permissionEffect(run.provider, run.permissionMode) ||
      (delegated ? !refs : !run.intentCommandId?.startsWith('agent-wake:background:') || run.delegationRefs)) return undefined
  const target = wakeTarget(sink, {
    provider: run.provider, profile: run.profile, sessionKey: run.sessionKey, cwd: run.cwd
  }, parent)
  const { prompt: claimedPrompt, ...claimedTarget } = routing
  const stored = readWakeRoute(sink, run)
  const prompt = stored?.prompt
  if (!target.resume || target.resume !== target.resume.trim() || target.permissionMode !== run.permissionMode ||
      canonicalJson(claimedTarget) !== canonicalJson(target) || !claimedPrompt || !prompt?.trim() ||
      canonicalJson(stored) !== canonicalJson({ ...target, prompt, ...(refs ? { delegationRefs: refs } : {}) })) {
    return undefined
  }
  return prompt
}

export function submitAgentWake(sink: EventSink | undefined, input: AgentWakeInput, now: number): AgentWakeResult {
  if (!sink) return { status: 'unavailable', reason: 'orchestration_unavailable' }
  if (sink.isWriteIndeterminate()) return { status: 'unavailable', reason: 'orchestration_write_indeterminate' }
  if (!input.taskId || !input.sessionKey) return { status: 'unavailable', reason: 'agent_wake_missing_identity' }
  const wakeKey = input.wakeKey ?? input.taskId
  // Derived from the task, so a repeated completion is the same command with the same payload:
  // the receipt turns it into a duplicate instead of a second wake.
  const runId = uuidFromTask(wakeKey, input.sessionKey)
  const baseCommandId = `agent-wake:${wakeKey}`
  const delegated = input.delegationRefs !== undefined
  if (delegated &&
      (!baseCommandId.startsWith(DELEGATION_WAKE_COMMAND_PREFIX) || !input.parentRunId)) {
    return { status: 'unavailable', reason: 'agent_wake_delegation_refs_unmanaged' }
  }
  const parent = input.parentRunId ? sink.getRun(input.parentRunId) : undefined
  const target = wakeTarget(sink, input, parent)
  const payload = {
    runId,
    sessionKey: input.sessionKey,
    provider: input.provider,
    profile: input.profile,
    cwd: input.cwd,
    promptPreview: input.promptPreview ?? input.prompt,
    userTextPreview: input.prompt,
    claimMode: 'queued' as const,
    origin: 'agent' as const,
    permissionMode: target.permissionMode,
    ...(target.modelId ? { modelId: target.modelId } : {}),
    ...(target.modelProviderId ? { modelProviderId: target.modelProviderId } : {}),
    ...(target.effort ? { effort: target.effort } : {}),
    ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
    ...(input.delegationRefs ? { delegationRefs: input.delegationRefs } : {}),
    body: sink.bodyStore.prepareBody(canonicalJson({
      ...target, prompt: input.prompt, ...(input.delegationRefs ? { delegationRefs: input.delegationRefs } : {})
    }))
  }
  const payloadSha256 = sha256Hex(canonicalJson(payload))
  let commandId = baseCommandId
  if (delegated) {
    // A rolled-back replacement wake is not recorded; step past its rejected receipt so the
    // deterministic wake key can still deliver its refs instead of returning a rejected duplicate.
    const attempt = nextCommandAttempt(sink, baseCommandId, payloadSha256)
    if (attempt.accepted) return { status: 'duplicate', runId }
    commandId = attempt.commandId
  }
  const result = sink.execute({
    type: 'run.submit',
    commandId,
    actor: 'system',
    scope: 'system',
    at: now,
    cwd: input.cwd,
    payload,
    payloadSha256
  } as OrchestrationCommand)
  if (result.kind === 'rejected') return { status: 'unavailable', reason: result.reason }
  // The run id is derived from the task, so a duplicate names the same run without reading the
  // earlier receipt back. Only an accepted receipt proves the run was recorded.
  if (result.kind === 'duplicate') {
    if (result.receipt.status === 'accepted') return { status: 'duplicate', runId }
    return { status: 'unavailable', reason: result.receipt.reason ?? 'agent_wake_duplicate_rejected' }
  }
  return { status: 'recorded', runId }
}

/**
 * C3: the wake a finished Provider-native task earns. The run that carried the answer has ended, so
 * this reads the session the task was reported on rather than a live run, and the prompt says the
 * result must be read before it is trusted.
 */
export function wakeBackgroundSession(
  sink: EventSink | undefined,
  input: { runId: string; taskIds: string[]; reason: 'continuation' | 'terminal' | 'cleared' },
  pump?: () => void,
  now = Date.now(),
  prepareTrustGate?: (
    runId: string,
    provider: string,
    cwd: string,
    options?: { authorizationRunId?: string }
  ) => void | (() => void)
): AgentWakeResult {
  if (!sink) return { status: 'unavailable', reason: 'orchestration_unavailable' }
  const row = sink.handle.db.prepare(
    `SELECT r.session_key AS sessionKey, r.provider AS provider, r.profile AS profile, r.cwd AS cwd
       FROM orch_p_run r WHERE r.run_id = ?`
  ).get(input.runId) as { sessionKey: string | null; provider: string; profile: string | null; cwd: string | null } | undefined
  if (!row?.sessionKey || !row.cwd) return { status: 'unavailable', reason: 'background_wake_without_session' }
  const listed = input.taskIds.length > 0 ? input.taskIds.join('、') : '（编号未知）'
  const how = input.reason === 'terminal'
    ? '已返回结果'
    : input.reason === 'cleared'
      ? '不再由 Provider 报告，结果未知'
      : '回到这一轮继续，结果未知'
  const prompt = `（后台任务唤醒）之前留下的后台任务 ${listed} ${how}。先核验它的输出或文件，再接着做完；没有证据就当它没有完成，不要重试写入。`
  // One wake per completion report: the same run and task set wakes this session once. The
  // answered run belongs in the key because the payload carries it as parentRunId; reusing the
  // key across runs would be rejected as a sticky command_payload_conflict.
  const wakeKey = `background:${input.runId}:${[...input.taskIds].sort().join('+')}:${input.reason}`
  const wakeRunId = uuidFromTask(wakeKey, row.sessionKey)
  // The wake is not a new authorization: give it the answered run's baseline proof, never a
  // snapshot captured at wake time. Copy before the submit commit so a crash after the accepted
  // submit leaves a dispatchable wake; an accepted duplicate repairs a baseline missing from an
  // older process without replacing an existing one. A refused submit releases the copy it made.
  const releaseBaseline = sink.isWriteIndeterminate()
    ? undefined
    : prepareTrustGate?.(wakeRunId, row.provider, row.cwd, { authorizationRunId: input.runId })
  const result = submitAgentWake(sink, {
    taskId: wakeKey,
    // C2: keep the continuation in the answered run's task subtree; the native wake still belongs
    // to the same session and carries no grant of its own.
    parentRunId: input.runId,
    sessionKey: row.sessionKey,
    provider: row.provider,
    profile: row.profile,
    cwd: row.cwd,
    prompt,
    promptPreview: prompt
  }, now)
  if (result.status === 'unavailable') {
    if (typeof releaseBaseline === 'function') releaseBaseline()
    return result
  }
  if (result.status === 'recorded') pump?.()
  return result
}
