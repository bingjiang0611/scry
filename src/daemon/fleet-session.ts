import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import type { AgentSteerResult } from '../shared/runtime'
import type { ProviderRegistry } from '../main/providers/registry'
import { permissionEffectWithinCaller, supportedPermissionModes } from '../shared/permission-policy'
import { isProviderId, type ProviderId } from '../shared/provider'
import { isAgentPermissionMode, isPermissionModeWithin, type AgentPermissionMode } from '../shared/runtime-types'
import type { AgentCallerIdentity, SessionMessageErrorCode, SessionMessageResult } from '../shared/session-messaging'
import {
  FLEET_MAX_CLIENT_REQUEST_ID,
  FLEET_SESSION_MAX_INTERRUPT_REASON,
  type FleetModelChoice,
  type FleetOrigin,
  type FleetRequest,
  type FleetResult,
  type FleetSessionInterruptResult,
  type FleetSessionItem,
  type FleetSessionListPage,
  type FleetSessionReadPage,
  type FleetSessionSummary,
  type FleetSessionWaitState
} from '../shared/fleet'
import { parseFleetRequest } from '../shared/fleet'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import { withTrustedRun, type TrustedRunAuthority } from './trusted-run'
import type { OrchestrationCommand } from '../host-runtime/orchestration/orchestrator-commands'
import { buildSubmitCommandForAuthority } from '../host-runtime/orchestration/authority-dispatch'
import { normalizeRunSelection } from '../host-runtime/orchestration/run-metadata'
import { stopRunWithSink } from '../host-runtime/orchestration/authority-commands'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { deliveryGateReads } from '../host-runtime/orchestration/session-messaging-gate'
import { isTerminalRunLifecycle } from '../host-runtime/orchestration/run-transitions'
import {
  DEFAULT_PENDING_TTL_MS,
  INLINE_BODY_MAX_BYTES,
  LOCAL_USER_ACTOR,
  isPeerActor,
  type AgentCommandIdentity,
  type RunProjectionRow,
  type SessionProjectionRow
} from '../host-runtime/orchestration/types'
import { SESSION_MESSAGING_LIMITS, SESSION_MESSAGING_LIMIT_WINDOWS_MS } from '../shared/session-messaging-limits'
import { createSessionToolSource, decodeListCursor, encodeListCursor } from './mcp/groups/session-source'
import type {
  SessionInterruptReply,
  SessionReadItemRow,
  SessionToolSource,
  SessionWaitState,
  SessionWaitUntil
} from './mcp/groups/session-ports'
import { parseItemId, sessionItemId, sliceItemText } from './mcp/groups/session-text'
import { SESSION_READ_PAGE_CHARS, SESSION_WAIT_DEFAULT_TIMEOUT_MS } from './mcp/groups/session-tool-limits'
import { nextHop } from '../host-runtime/orchestration/dispatch-mode'
import { resolveConversationNativeSession } from '../host-runtime/orchestration/native-session-lookup'
import { messagingEnabled } from './message-approval'
import { sendSessionMessage, type SessionMessagingDeps } from './session-messaging'
import { workspaceKeyForCwd } from './workspace-key'

export class FleetSessionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'FleetSessionError'
  }
}

export interface FleetSessionCommitPort {
  commitSeq(): number
  waitForWake(timeoutMs: number, signal?: AbortSignal): Promise<void>
}

export interface FleetSessionLiveRun {
  steer(input: { messageId: string; prompt: string; attachments: [] }): Promise<AgentSteerResult>
  steerSupported(): boolean
}

export interface FleetSessionDeps extends TrustedRunAuthority {
  machineId: string
  commit: FleetSessionCommitPort
  /** Authorizes and canonicalizes an exact workspace for the call's scope. */
  authorizeWorkspace: (cwd: string, scope: 'local' | 'remote') => string
  resolveRepository?: (repository: string) => string | Promise<string>
  verifyBranch?: (cwd: string, branch: string) => boolean | Promise<boolean>
  runControls?: ProviderRegistry['runControls']
  now?: () => number
  pump?: () => void
  liveRun?: (runId: string) => FleetSessionLiveRun | undefined
  requestRunStop?: (runId: string) => boolean
  /** Project key for a cwd; defaults to the host's worktree-aware key. */
  workspaceKeyFor?: (cwd: string | null) => string
  source?: SessionToolSource
}

/**
 * The bounded identity the trusted daemon layer resolved from its authenticated upstream. None of
 * these fields may be read from the FleetRequest itself: a remote call naming the local user or a
 * wider tier is a refusal, not an identity to adopt.
 */
export interface FleetSessionCaller {
  actor: string
  scope: 'local' | 'remote'
  origin: FleetOrigin
  permissionMode: AgentPermissionMode
  callerProvider?: ProviderId
  /** Exact workspace this call is bound to; absent means the request must name an authorized one. */
  workspaceCwd?: string
  /** Original local agent run identity used by the existing session-messaging gates. */
  agent?: AgentCallerIdentity
  scheduleRunId?: string
}

interface FleetSessionOwnerRow {
  sessionKey: string
  machineId: string
  creatorActor: string
  creatorScope: 'local' | 'remote'
  creatorOriginJson: string
  creatorAgentSessionKey: string | null
  creatorAgentProviderSessionKey: string | null
  creatorPermissionMode: AgentPermissionMode
  createdAt: number
}

interface OwnerSchemaRow {
  session_key: string
  machine_id: string
  creator_actor: string
  creator_scope: 'local' | 'remote'
  creator_origin_json: string
  creator_agent_session_key: string | null
  creator_agent_provider_session_key: string | null
  creator_permission_mode: string
  created_at: number
}

export type FleetSessionCreateInspection =
  | { status: 'missing'; clientRequestId: string; sessionKey?: string }
  | { status: 'rejected'; clientRequestId: string; sessionKey?: string; reason: string }
  | { status: 'accepted'; clientRequestId: string; sessionKey: string; runId: string; acceptedAt: number; session: FleetSessionSummary }

export interface FleetSessionRunState {
  runId: string
  sessionKey: string | null
  lifecycle: string
  stopState: string | null
  active: boolean
  provider: string | null
  profile: string | null
  cwd: string | null
  permissionMode: AgentPermissionMode | null
  settledAt: number | null
  admittedAt?: number | null
  failureReason?: string
}

// The event detail and unrecognized reasons can include local paths and configuration values.
const PUBLIC_EXECUTION_FAILURES = new Set([
  'trust_gate_rejected', 'cwd_changed', 'workspace_not_authorized', 'grant_revoked', 'intent_body_unavailable',
  'caller_run_gone', 'caller_run_stopping', 'agent_credential_revoked', 'permission_ceiling_exceeded',
  'delegation_disabled', 'provider_exit', 'provider_failed'
])

export function fleetExecutionFailureReason(reason: unknown): string {
  return typeof reason === 'string' && PUBLIC_EXECUTION_FAILURES.has(reason) ? reason : 'execution_failed'
}

export interface FleetSession {
  request<R extends FleetRequest>(request: R, caller: FleetSessionCaller): Promise<FleetResult<R>>
  createReceipt(clientRequestId: string, caller: FleetSessionCaller): FleetSessionCreateInspection
  runState(runId: string): FleetSessionRunState | undefined
  stopRun(input: { runId: string; reason?: string; caller: FleetSessionCaller }): FleetSessionInterruptResult
}

interface CreateIdentity {
  requestKey: string
  sessionKey: string
  runId: string
  createCommandId: string
  runCommandId: string
}

function uuidFromSeed(seed: string): string {
  const hex = sha256Hex(seed)
  const variant = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function nonEmptyString(value: unknown, field: string, max = 512): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || value.includes('\0')) {
    throw new FleetSessionError('invalid_request', `${field} must be a non-empty string of at most ${max} characters`)
  }
  return value
}

function assertAgentIdentity(agent: AgentCallerIdentity | undefined, allowEmptyEnvelope = false): AgentCallerIdentity {
  if (!agent || typeof agent !== 'object') {
    throw new FleetSessionError('target_not_allowed', '该操作需要已认证的原 caller 运行身份')
  }
  nonEmptyString(agent.sessionKey, 'caller.sessionKey')
  nonEmptyString(agent.runId, 'caller.runId')
  if (allowEmptyEnvelope) {
    if (typeof agent.providerSessionKey !== 'string' || agent.providerSessionKey.length > 512 ||
        typeof agent.grantId !== 'string' || agent.grantId.length > 512) {
      throw new FleetSessionError('invalid_request', 'caller envelope is invalid')
    }
  } else {
    nonEmptyString(agent.providerSessionKey, 'caller.providerSessionKey')
    nonEmptyString(agent.grantId, 'caller.grantId')
  }
  if (!Number.isSafeInteger(agent.hop) || agent.hop < 0 || agent.hop > SESSION_MESSAGING_LIMITS.maxHop) {
    throw new FleetSessionError('invalid_request', 'caller.hop is not a valid envelope hop')
  }
  return agent
}

function assertOrigin(origin: FleetOrigin): void {
  if (!origin || typeof origin !== 'object') throw new FleetSessionError('invalid_request', 'origin is required')
  if (origin.kind === 'user') {
    if ((origin.surface !== 'desktop' && origin.surface !== 'iphone') ||
        (origin.machineId !== undefined && (typeof origin.machineId !== 'string' || origin.machineId.length === 0 || origin.machineId.length > 128))) {
      throw new FleetSessionError('invalid_request', 'origin is not a valid user origin')
    }
    return
  }
  if (origin.kind === 'agent') {
    nonEmptyString(origin.sessionKey, 'origin.sessionKey')
    return
  }
  if (origin.kind === 'schedule') {
    nonEmptyString(origin.scheduleId, 'origin.scheduleId', 128)
    nonEmptyString(origin.runId, 'origin.runId', 128)
    return
  }
  throw new FleetSessionError('invalid_request', 'origin.kind is not supported')
}

function assertCaller(caller: FleetSessionCaller): void {
  if (!caller || typeof caller !== 'object') throw new FleetSessionError('invalid_request', 'caller is required')
  const actor = nonEmptyString(caller.actor, 'caller.actor', 256)
  if (caller.scope !== 'local' && caller.scope !== 'remote') {
    throw new FleetSessionError('invalid_request', 'caller.scope must be local or remote')
  }
  if (caller.scope === 'remote') {
    if (!isPeerActor(actor)) {
      throw new FleetSessionError('target_not_allowed', '远程调用必须携带已认证的 peer 身份，不能冒充本地用户')
    }
  } else if (actor !== LOCAL_USER_ACTOR && actor !== 'system' && !actor.startsWith('agent:')) {
    throw new FleetSessionError('target_not_allowed', '本地调用身份不受支持')
  }
  assertOrigin(caller.origin)
  if (caller.origin.kind === 'user' && actor === 'system') {
    throw new FleetSessionError('target_not_allowed', 'system 不能作为用户来源的身份')
  }
  if (caller.origin.kind === 'schedule' && actor === LOCAL_USER_ACTOR) {
    throw new FleetSessionError('target_not_allowed', '调度来源不能冒充本地用户')
  }
  if (caller.scope === 'remote' && caller.origin.kind === 'agent' && actor === LOCAL_USER_ACTOR) {
    throw new FleetSessionError('target_not_allowed', '远程代理来源不能冒充本地用户')
  }
  if (caller.origin.kind === 'agent' && caller.scope === 'remote' && !caller.agent) {
    throw new FleetSessionError('target_not_allowed', '远程代理调用缺少原始 caller 身份')
  }
  if (caller.scope === 'remote' && caller.agent && caller.workspaceCwd === undefined) {
    throw new FleetSessionError('target_not_allowed', '远程代理调用缺少工作区边界')
  }
  if (caller.agent && caller.origin.kind === 'agent' && caller.origin.sessionKey !== caller.agent.sessionKey) {
    throw new FleetSessionError('target_not_allowed', 'agent 来源与原始 caller 不一致')
  }
  if (caller.agent && actor.startsWith('agent:') && actor !== `agent:${caller.agent.providerSessionKey}`) {
    throw new FleetSessionError('target_not_allowed', 'agent 身份与调用方不一致')
  }
  if (!isAgentPermissionMode(caller.permissionMode)) {
    throw new FleetSessionError('invalid_request', 'caller.permissionMode is not a valid permission tier')
  }
  if (caller.workspaceCwd !== undefined) nonEmptyString(caller.workspaceCwd, 'caller.workspaceCwd', 1024)
  if (caller.scheduleRunId !== undefined) nonEmptyString(caller.scheduleRunId, 'caller.scheduleRunId', 128)
  if (caller.agent !== undefined) assertAgentIdentity(caller.agent, caller.scope === 'remote')
}

function assertClientRequestId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > FLEET_MAX_CLIENT_REQUEST_ID || value.includes('\0')) {
    throw new FleetSessionError('invalid_request', 'clientRequestId is invalid')
  }
  return value
}

const FLEET_SESSION_KEY_PREFIX = 'fleet-session-'
const FLEET_FIRST_RUN_PREFIX = 'fleet-session:run:'

function createIdentity(clientRequestId: string, caller: FleetSessionCaller, machineId: string): CreateIdentity {
  const requestKey = sha256Hex(canonicalJson({
    machineId,
    actor: caller.actor,
    scope: caller.scope,
    origin: caller.origin,
    scheduleRunId: caller.scheduleRunId ?? null,
    clientRequestId
  }))
  return fleetIdentityFromKey(requestKey)
}

function fleetIdentityFromKey(requestKey: string): CreateIdentity {
  return {
    requestKey,
    sessionKey: `${FLEET_SESSION_KEY_PREFIX}${requestKey.slice(0, 32)}`,
    runId: uuidFromSeed(`fleet-session-run\u0000${requestKey}`),
    createCommandId: `fleet-session:create:${requestKey}`,
    runCommandId: `${FLEET_FIRST_RUN_PREFIX}${requestKey}`
  }
}

export function fleetFirstRunPermission(sink: EventSink, run: NonNullable<ReturnType<EventSink['getRun']>>): AgentPermissionMode | undefined {
  if (!run.intentCommandId?.startsWith(FLEET_FIRST_RUN_PREFIX)) return undefined
  const key = run.intentCommandId.slice(FLEET_FIRST_RUN_PREFIX.length)
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('invalid_fleet_run')
  const expected = fleetIdentityFromKey(key)
  if (run.sessionKey !== expected.sessionKey || run.runId !== expected.runId || !isAgentPermissionMode(run.permissionMode)) {
    throw new Error('invalid_fleet_run')
  }
  const owner = sink.handle.db.prepare(
    'SELECT creator_actor, creator_scope, creator_permission_mode FROM fleet_session_owner WHERE session_key = ?'
  ).get(run.sessionKey) as Pick<OwnerSchemaRow, 'creator_actor' | 'creator_scope' | 'creator_permission_mode'> | undefined
  if (!owner || owner.creator_actor !== run.ownerActor || owner.creator_scope !== run.scope ||
      owner.creator_permission_mode !== run.permissionMode) throw new Error('invalid_fleet_owner')
  return run.permissionMode
}

export function createFleetSession(deps: FleetSessionDeps): FleetSession {
  if (!deps || typeof deps !== 'object') throw new FleetSessionError('invalid_request', 'deps are required')
  if (!deps.sink || !deps.commit) throw new FleetSessionError('invalid_request', 'sink and commit are required')
  nonEmptyString(deps.machineId, 'machineId', 128)
  if (typeof deps.authorizeWorkspace !== 'function') {
    throw new FleetSessionError('invalid_request', 'authorizeWorkspace is required')
  }
  if (typeof deps.prepareTrustGate !== 'function') {
    throw new FleetSessionError('invalid_request', 'prepareTrustGate is required')
  }
  const now = deps.now ?? (() => Date.now())
  const projectKey = (cwd: string | null): string => (deps.workspaceKeyFor ?? workspaceKeyForCwd)(cwd)
  const authorizeCallerActor = (actor: string): void => {
    if (!actor.startsWith('agent:')) deps.sink.authorizeActor(actor)
  }
  function workspaceWithin(inner: string, root: string): boolean {
    if (inner === root) return true
    const rel = relative(root, inner)
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  }

  const source = deps.source ?? createSessionToolSource({
    db: deps.sink.handle.db,
    commit: deps.commit,
    bodies: { readBody: (ref) => deps.sink.bodyStore.readBody(ref) }
  })

  const ownerDb = deps.sink.handle.db
  ownerDb.exec(`CREATE TABLE IF NOT EXISTS fleet_session_owner (
    session_key TEXT PRIMARY KEY,
    machine_id TEXT NOT NULL,
    creator_actor TEXT NOT NULL,
    creator_scope TEXT NOT NULL,
    creator_origin_json TEXT NOT NULL,
    creator_agent_session_key TEXT,
    creator_agent_provider_session_key TEXT,
    creator_permission_mode TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`)

  function readOwnerRow(sessionKey: string): FleetSessionOwnerRow | undefined {
    const row = ownerDb.prepare('SELECT * FROM fleet_session_owner WHERE session_key = ?').get(sessionKey) as OwnerSchemaRow | undefined
    if (!row) return undefined
    if (!isAgentPermissionMode(row.creator_permission_mode)) return undefined
    return {
      sessionKey: row.session_key,
      machineId: row.machine_id,
      creatorActor: row.creator_actor,
      creatorScope: row.creator_scope,
      creatorOriginJson: row.creator_origin_json,
      creatorAgentSessionKey: row.creator_agent_session_key,
      creatorAgentProviderSessionKey: row.creator_agent_provider_session_key,
      creatorPermissionMode: row.creator_permission_mode,
      createdAt: row.created_at
    }
  }

  function ownerMatchesCaller(owner: FleetSessionOwnerRow, caller: FleetSessionCaller): boolean {
    if (owner.machineId !== deps.machineId || owner.creatorActor !== caller.actor || owner.creatorScope !== caller.scope) {
      return false
    }
    if (owner.creatorOriginJson !== canonicalJson(caller.origin)) return false
    if (owner.creatorAgentSessionKey !== null) {
      return caller.agent !== undefined &&
        caller.agent.sessionKey === owner.creatorAgentSessionKey &&
        caller.agent.providerSessionKey === owner.creatorAgentProviderSessionKey
    }
    return caller.agent === undefined
  }

  function recordOwner(sessionKey: string, caller: FleetSessionCaller, at: number): FleetSessionOwnerRow {
    const existing = readOwnerRow(sessionKey)
    if (existing) {
      if (!ownerMatchesCaller(existing, caller)) {
        throw new FleetSessionError('target_not_allowed', '会话归属与调用方不一致')
      }
      return existing
    }
    ownerDb.prepare(`INSERT INTO fleet_session_owner
      (session_key, machine_id, creator_actor, creator_scope, creator_origin_json,
       creator_agent_session_key, creator_agent_provider_session_key, creator_permission_mode, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      sessionKey,
      deps.machineId,
      caller.actor,
      caller.scope,
      canonicalJson(caller.origin),
      caller.agent ? caller.agent.sessionKey : null,
      caller.agent ? caller.agent.providerSessionKey : null,
      caller.permissionMode,
      at
    )
    return readOwnerRow(sessionKey)!
  }

  function canonicalWorkspace(path: string, scope: 'local' | 'remote'): string {
    if (typeof path !== 'string' || path.length === 0 || path.length > 1024 || path.includes('\0') || !isAbsolute(path)) {
      throw new FleetSessionError('workspace_not_authorized', '工作区路径无效')
    }
    let authorized: string
    try {
      authorized = deps.authorizeWorkspace(path, scope)
    } catch {
      throw new FleetSessionError('workspace_not_authorized', '工作区未获授权')
    }
    if (typeof authorized !== 'string' || authorized.length === 0 || !isAbsolute(authorized)) {
      throw new FleetSessionError('workspace_not_authorized', '工作区未获授权')
    }
    try {
      return realpathSync(authorized)
    } catch {
      throw new FleetSessionError('workspace_not_authorized', '工作区不存在')
    }
  }

  function boundWorkspace(caller: FleetSessionCaller): string | undefined {
    return caller.workspaceCwd === undefined ? undefined : canonicalWorkspace(caller.workspaceCwd, caller.scope)
  }

  function assertMachine(value: string | undefined, required = false): void {
    if (value === undefined) {
      if (required) throw new FleetSessionError('invalid_request', 'machineId is required')
      return
    }
    if (value !== deps.machineId) {
      throw new FleetSessionError('machine_mismatch', '请求不属于当前执行机器')
    }
  }

  async function resolveCreateWorkspace(
    workspace: Extract<FleetRequest, { op: 'session.create' }>['workspace'],
    caller: FleetSessionCaller,
    bound: string | undefined
  ): Promise<string> {
    let candidate: string
    if (workspace.kind === 'path') {
      candidate = workspace.path
    } else {
      if (!deps.resolveRepository) {
        throw new FleetSessionError('workspace_not_resolved', '当前机器不能把仓库映射到精确工作区')
      }
      try {
        candidate = await deps.resolveRepository(workspace.repository)
      } catch {
        throw new FleetSessionError('workspace_not_resolved', '仓库无法映射到本地工作区')
      }
    }
    const canonical = canonicalWorkspace(candidate, caller.scope)
    if (bound !== undefined && !workspaceWithin(canonical, bound)) {
      throw new FleetSessionError('target_workspace_mismatch', '工作区与调用方绑定不一致')
    }
    if (workspace.branch !== undefined) {
      if (!deps.verifyBranch) {
        throw new FleetSessionError('branch_not_supported', '当前机器未提供分支校验')
      }
      let matches = false
      try {
        matches = await deps.verifyBranch(canonical, workspace.branch)
      } catch {
        matches = false
      }
      if (!matches) throw new FleetSessionError('workspace_branch_mismatch', '工作区当前分支与请求不一致')
    }
    return canonical
  }

  function summaryOf(sessionKey: string, fallbackCwd?: string, fallbackProvider?: string): FleetSessionSummary {
    const row = deps.sink.getSession(sessionKey)
    const activeRunId = row?.activeRunId ?? null
    return {
      sessionKey,
      title: row?.title ?? null,
      provider: row?.provider ?? fallbackProvider ?? null,
      profile: row?.profile ?? null,
      cwd: row?.cwd ?? fallbackCwd ?? null,
      activeRunId,
      status: activeRunId === null ? 'idle' : 'running',
      machineId: deps.machineId
    }
  }

  async function resolveModelUpstream(
    choice: FleetModelChoice, profile: string, cwd: string, permissionMode: AgentPermissionMode
  ): Promise<string> {
    const providerId = choice.provider
    const modelId = choice.model
    if (modelId.trim() !== modelId) {
      throw new FleetSessionError('invalid_request', '模型名称无法用于首轮请求')
    }
    let controls
    try {
      controls = await deps.runControls?.({ providerId, agentProfileId: profile, cwd })
    } catch {
      throw new FleetSessionError('provider_unavailable', '无法读取执行机的模型列表，请稍后重试')
    }
    if (!controls || controls.state !== 'ready' || !controls.data || controls.providerId !== providerId ||
        controls.agentProfileId !== profile || controls.cwd !== cwd) {
      throw new FleetSessionError('provider_unavailable', '执行机上的目标配置不可用，请检查 Provider 和工作区')
    }
    if (!controls.data.permissions.some((entry) => entry.id === permissionMode)) {
      throw new FleetSessionError('permission_wider_than_caller', '目标配置不支持当前权限，请检查执行机上的 Provider')
    }
    const matches = controls.data.models.filter((entry) => entry.model.id === modelId)
    const upstreams = new Set(matches.map((entry) => entry.model.providerId))
    if (upstreams.size > 1) {
      throw new FleetSessionError('model_selection_required', '执行机上有多个上游提供同名模型，请选择名称唯一的模型')
    }
    const [modelProviderId] = upstreams
    if (!modelProviderId || modelProviderId.trim() !== modelProviderId || modelProviderId.includes('\0') ||
        !normalizeRunSelection({ modelProviderId })) {
      throw new FleetSessionError('model_unavailable', '执行机无法确认模型上游，请检查模型名称')
    }
    return modelProviderId
  }

  async function createSession(
    request: Extract<FleetRequest, { op: 'session.create' }>,
    caller: FleetSessionCaller
  ): Promise<{ session: FleetSessionSummary }> {
    assertMachine(request.machineId, true)
    const bound = boundWorkspace(caller)
    const cwd = await resolveCreateWorkspace(request.workspace, caller, bound)
    const ids = createIdentity(request.clientRequestId, caller, deps.machineId)
    authorizeCallerActor(caller.actor)
    const provider = request.model.provider
    if (!supportedPermissionModes(provider).includes(caller.permissionMode)) {
      throw new FleetSessionError('permission_wider_than_caller', '所选 Provider 不支持当前权限，请更换 Provider 或核对宿主权限')
    }
    // A stored plan can exceed the launch limit. Allow an old command to replay
    // its receipt, but reject a new invalid selection before reserving a session.
    if (!normalizeRunSelection({ modelId: request.model.model }) && !deps.sink.getReceipt(ids.runCommandId, caller.actor)) {
      throw new FleetSessionError('model_unavailable', '模型 ID 超出执行通道支持的长度')
    }
    const profile = provider === 'rotom' || provider === 'pi' ? `${provider}:default` : null
    let modelProviderId: string | undefined
    if (profile) {
      // Rebuild the original intent on retries. Re-probing could bind a changed upstream to the same request.
      const prior = deps.sink.getRun(ids.runId)
      if (prior) modelProviderId = prior.modelProviderId ?? undefined
      else {
        modelProviderId = await resolveModelUpstream(request.model, profile, cwd, caller.permissionMode)
        if (await resolveCreateWorkspace(request.workspace, caller, boundWorkspace(caller)) !== cwd) {
          throw new FleetSessionError('target_workspace_mismatch', '读取模型期间工作区已改变，请重新核对工作区')
        }
      }
    }
    const at = now()
    const createPayload = {
      sessionKey: ids.sessionKey,
      provider,
      profile,
      cwd,
      ...(request.title !== undefined ? { title: request.title } : {})
    }
    const created = deps.sink.execute({
      type: 'session.create',
      commandId: ids.createCommandId,
      actor: caller.actor,
      scope: caller.scope,
      at,
      payload: createPayload,
      payloadSha256: sha256Hex(canonicalJson(createPayload))
    } as OrchestrationCommand)
    if (created.kind === 'rejected') {
      throw new FleetSessionError(created.reason, '会话创建被拒绝', { result: created.result ?? null })
    }
    if (created.kind === 'duplicate' && created.receipt.status !== 'accepted') {
      throw new FleetSessionError(created.receipt.reason ?? 'rejected', '会话创建未被接受')
    }
    recordOwner(ids.sessionKey, caller, at)
    const detail = JSON.stringify({
      providerId: provider,
      ...(profile ? { agentProfileId: profile } : {}),
      cwd,
      prompt: request.prompt,
      modelId: request.model.model,
      ...(modelProviderId ? { modelProviderId } : {}),
      ...(request.model.effort !== undefined ? { effort: request.model.effort } : {}),
      permissionMode: caller.permissionMode,
      fleet: {
        clientRequestId: request.clientRequestId,
        origin: caller.origin,
        ...(caller.scheduleRunId !== undefined ? { scheduleRunId: caller.scheduleRunId } : {})
      }
    })
    const detailBytes = Buffer.byteLength(detail, 'utf8')
    let unpinBody: (() => void) | undefined
    let submitted: ReturnType<EventSink['execute']>
    try {
      const preparedBody = detailBytes > INLINE_BODY_MAX_BYTES
        ? await (async () => {
            unpinBody = deps.sink.bodyStore.pin(sha256Hex(Buffer.from(detail, 'utf8')))
            return deps.sink.bodyStore.prepareBodyAsync(detail)
          })()
        : undefined
      const built = buildSubmitCommandForAuthority({
        sink: deps.sink,
        actor: caller.actor,
        leaseOwner: 'fleet-session',
        pendingTtlMs: DEFAULT_PENDING_TTL_MS,
        now: at,
        resolveTurnOrdinal: (sessionKey) => deps.sink.getNextTurnOrdinal(sessionKey),
        sessionKey: ids.sessionKey,
        input: {
          grantScope: caller.scope,
          commandId: ids.runCommandId,
          detail,
          runId: ids.runId,
          claimMode: 'immediate'
        },
        preparedBody
      })
      if (caller.origin.kind === 'agent') built.cmd.payload.origin = 'agent'
      else if (caller.origin.kind === 'schedule') built.cmd.payload.origin = 'system'
      built.cmd.payload.permissionMode = caller.permissionMode
      submitted = withTrustedRun(deps, submit => submit(built.cmd))
    } finally {
      unpinBody?.()
    }
    if (submitted.kind === 'rejected') {
      throw new FleetSessionError(submitted.reason, '首轮提交被拒绝', { result: submitted.result ?? null })
    }
    if (submitted.kind === 'duplicate' && submitted.receipt.status !== 'accepted') {
      throw new FleetSessionError(submitted.receipt.reason ?? 'rejected', '首轮提交未被接受')
    }
    if (submitted.kind === 'accepted' || submitted.receipt.status === 'accepted') deps.pump?.()
    return { session: summaryOf(ids.sessionKey, cwd, request.model.provider) }
  }

  function createReceipt(clientRequestId: string, caller: FleetSessionCaller): FleetSessionCreateInspection {
    assertCaller(caller)
    const id = assertClientRequestId(clientRequestId)
    const ids = createIdentity(id, caller, deps.machineId)
    const created = deps.sink.getReceipt(ids.createCommandId, caller.actor)
    if (!created) return { status: 'missing', clientRequestId: id }
    if (created.status !== 'accepted') {
      return { status: 'rejected', clientRequestId: id, reason: created.reason ?? 'rejected' }
    }
    const { sessionKey, runId } = ids
    if (created.type !== 'session.create' || created.result?.sessionKey !== sessionKey) {
      return { status: 'missing', clientRequestId: id }
    }
    const submitted = deps.sink.getReceipt(ids.runCommandId, caller.actor)
    if (!submitted) return { status: 'missing', clientRequestId: id, sessionKey }
    if (submitted.status !== 'accepted') {
      return { status: 'rejected', clientRequestId: id, sessionKey, reason: submitted.reason ?? 'rejected' }
    }
    const owner = readOwnerRow(sessionKey)
    const run = deps.sink.getRun(runId)
    if (submitted.type !== 'run.submit' || submitted.result?.runId !== runId ||
        !Number.isSafeInteger(submitted.acceptedAt) || submitted.acceptedAt < 0 ||
        !owner || !ownerMatchesCaller(owner, caller) || owner.creatorPermissionMode !== caller.permissionMode ||
        deps.sink.getSession(sessionKey)?.createdBy !== caller.actor ||
        run?.intentCommandId !== ids.runCommandId || run.sessionKey !== sessionKey ||
        run.ownerActor !== caller.actor || run.scope !== caller.scope || run.permissionMode !== caller.permissionMode) {
      return { status: 'missing', clientRequestId: id }
    }
    return {
      status: 'accepted', clientRequestId: id, sessionKey, runId,
      acceptedAt: submitted.acceptedAt, session: summaryOf(sessionKey)
    }
  }

  const terminalEvidence = ownerDb.prepare(`
    SELECT (SELECT at FROM orch_event WHERE run_id = ? AND type = 'run.admitted' ORDER BY seq LIMIT 1) AS admittedAt,
           (SELECT CASE WHEN json_valid(payload) THEN json_extract(payload, '$.reason') END
              FROM orch_event WHERE run_id = ? AND type = 'run.failed' ORDER BY seq DESC LIMIT 1) AS reason
  `)

  function runState(runId: string): FleetSessionRunState | undefined {
    const row = deps.sink.getRun(runId)
    if (!row) return undefined
    const terminal = isTerminalRunLifecycle(row.lifecycle)
    const evidence = terminal
      ? terminalEvidence.get(runId, runId) as { admittedAt: number | null; reason: unknown }
      : undefined
    return {
      runId: row.runId,
      sessionKey: row.sessionKey,
      lifecycle: row.lifecycle,
      stopState: row.stopState,
      active: !terminal,
      ...(evidence ? { admittedAt: evidence.admittedAt } : {}),
      ...(row.lifecycle === 'failed' ? { failureReason: fleetExecutionFailureReason(evidence?.reason) } : {}),
      provider: row.provider,
      profile: row.profile,
      cwd: row.cwd,
      permissionMode: isAgentPermissionMode(row.permissionMode) ? row.permissionMode : null,
      settledAt: row.settledAt
    }
  }

  function requireAgent(caller: FleetSessionCaller): AgentCallerIdentity {
    return assertAgentIdentity(caller.agent, caller.scope === 'remote')
  }

  function assertBoundSession(
    session: SessionProjectionRow | undefined,
    caller: FleetSessionCaller,
    bound: string | undefined,
    code: 'session_not_found' | 'target_not_allowed' | 'target_workspace_mismatch' = 'target_workspace_mismatch'
  ): void {
    if (!session || bound === undefined) return
    if (!session.cwd) throw new FleetSessionError(code, '目标会话没有精确工作区')
    const cwd = canonicalWorkspace(session.cwd, caller.scope)
    if (!workspaceWithin(cwd, bound)) throw new FleetSessionError(code, '目标会话不在绑定的工作区')
  }

  function pageItems(items: readonly SessionReadItemRow[], maxCharsPerItem: number): FleetSessionItem[] {
    let budget = SESSION_READ_PAGE_CHARS
    return items.map((item) => {
      const allowance = Math.max(0, Math.min(maxCharsPerItem, budget))
      const sliced = sliceItemText(item.text, 0, allowance)
      budget -= sliced.text.length
      return {
        itemId: sessionItemId(item.sessionKey, item.seq),
        seq: item.seq,
        ordinal: item.ordinal,
        author: item.author,
        origin: item.origin,
        delivery: item.delivery,
        outcome: item.outcome,
        text: sliced.text,
        textTruncated: sliced.nextTextOffset !== null,
        nextTextOffset: sliced.nextTextOffset
      }
    })
  }

  function listSessionsWithinBound(
    request: Extract<FleetRequest, { op: 'session.list' }>,
    caller: FleetSessionCaller,
    root: string
  ): FleetSessionListPage {
    const db = deps.sink.handle.db
    const params: Record<string, unknown> = {}
    let sql = 'FROM orch_p_session s WHERE s.archived_at IS NULL'
    if (request.provider !== undefined) {
      sql += ' AND s.provider = @provider'
      params.provider = request.provider
    }
    if (request.titleContains !== undefined) {
      sql += " AND s.title LIKE @title ESCAPE '\\'"
      params.title = `%${request.titleContains.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
    }
    const statuses = request.status ?? []
    if (statuses.length > 0) {
      const clauses: string[] = []
      statuses.forEach((status, index) => {
        if (status === 'idle') {
          clauses.push('s.active_run_id IS NULL')
          return
        }
        const key = `status${index}`
        clauses.push(`EXISTS (SELECT 1 FROM orch_p_run r WHERE r.run_id = s.active_run_id AND r.lifecycle = @${key})`)
        params[key] = status
      })
      sql += ` AND (${clauses.join(' OR ')})`
    }
    const rows = db.prepare(
      `SELECT s.session_key, s.title, s.provider, s.profile, s.cwd, s.active_run_id, s.last_run_outcome,
              s.pending_questions, s.rev_seq, s.ts ${sql} ORDER BY s.ts DESC, s.session_key ASC`
    ).all(params) as {
      session_key: string
      title: string | null
      provider: string | null
      profile: string | null
      cwd: string | null
      active_run_id: string | null
      last_run_outcome: string | null
      pending_questions: number
      rev_seq: number
      ts: number
    }[]
    const visible = rows.filter((row) => {
      if (!row.cwd) return false
      try {
        return workspaceWithin(canonicalWorkspace(row.cwd, caller.scope), root)
      } catch {
        return false
      }
    })
    const total = visible.length
    const cursor = request.cursor === undefined ? undefined : decodeListCursor(request.cursor)
    if (request.cursor !== undefined && !cursor) return { sessions: [], nextCursor: null, total }
    const start = cursor
      ? visible.findIndex((row) => row.ts < cursor.ts || (row.ts === cursor.ts && row.session_key > cursor.sessionKey))
      : 0
    const page = start === -1 ? [] : visible.slice(start, start + (request.limit ?? 20))
    const last = page[page.length - 1]
    const hasMore = start !== -1 && start + page.length < visible.length
    return {
      sessions: page.map((row) => ({
        sessionKey: row.session_key,
        title: row.title,
        provider: row.provider,
        profile: row.profile,
        cwd: row.cwd,
        activeRunId: row.active_run_id,
        lastRunOutcome: row.last_run_outcome,
        pendingQuestions: row.pending_questions,
        revSeq: row.rev_seq,
        machineId: deps.machineId
      })),
      nextCursor: hasMore && last ? encodeListCursor(last.ts, last.session_key) : null,
      total
    }
  }

  function listSessions(
    request: Extract<FleetRequest, { op: 'session.list' }>,
    caller: FleetSessionCaller,
    bound: string | undefined
  ): FleetSessionListPage {
    const agent = requireAgent(caller)
    const callerSession = deps.sink.getSession(agent.sessionKey)
    const remoteForwarded = (!callerSession || callerSession.archivedAt !== null) &&
      caller.scope === 'remote' && bound !== undefined
    if (caller.scope === 'remote' && request.scope === 'all') {
      throw new FleetSessionError('target_not_allowed', '远程调用不能列出整台机器的会话')
    }
    if (remoteForwarded) {
      let root = bound
      if (request.cwd !== undefined) {
        if (request.scope === 'all') {
          throw new FleetSessionError('invalid_request', 'cwd 不能与 all scope 同时使用')
        }
        const requested = canonicalWorkspace(request.cwd, caller.scope)
        if (!workspaceWithin(requested, bound)) {
          throw new FleetSessionError('target_workspace_mismatch', '查询工作区与调用方绑定不一致')
        }
        root = requested
      }
      return listSessionsWithinBound(request, caller, root)
    }
    if (!callerSession || callerSession.archivedAt !== null) {
      throw new FleetSessionError('target_not_allowed', '发起会话不存在')
    }
    if (bound !== undefined) {
      assertBoundSession(callerSession, caller, bound)
    }
    if (request.cwd !== undefined) {
      if (request.scope === 'all') {
        throw new FleetSessionError('invalid_request', 'cwd 不能与 all scope 同时使用')
      }
      const requested = canonicalWorkspace(request.cwd, caller.scope)
      if (bound !== undefined && !workspaceWithin(requested, bound)) {
        throw new FleetSessionError('target_workspace_mismatch', '查询工作区与调用方绑定不一致')
      }
      if (!callerSession.cwd) throw new FleetSessionError('target_workspace_mismatch', '发起会话没有精确工作区')
      if (!workspaceWithin(canonicalWorkspace(callerSession.cwd, caller.scope), requested)) {
        throw new FleetSessionError('target_workspace_mismatch', '发起会话不在查询工作区')
      }
    }
    const page = source.listSessions({
      scope: request.scope ?? 'workspace',
      callerSessionKey: agent.sessionKey,
      ...(request.provider !== undefined ? { provider: request.provider } : {}),
      status: request.status ?? [],
      ...(request.titleContains !== undefined ? { titleContains: request.titleContains } : {}),
      ...(request.cursor !== undefined ? { cursor: request.cursor } : {}),
      limit: request.limit ?? 20
    })
    return {
      sessions: page.sessions.map((row) => ({ ...row, machineId: deps.machineId })),
      nextCursor: page.nextCursor,
      total: page.total
    }
  }

  function readSession(
    request: Extract<FleetRequest, { op: 'session.read' }>,
    caller: FleetSessionCaller,
    bound: string | undefined
  ): FleetSessionReadPage {
    const agent = requireAgent(caller)
    const target = deps.sink.getSession(request.sessionKey)
    if (!target || target.archivedAt !== null) {
      throw new FleetSessionError('session_not_found', '目标会话不存在')
    }
    assertBoundSession(target, caller, bound, 'session_not_found')
    const callerSession = deps.sink.getSession(agent.sessionKey)
    const frameKey = (!callerSession || callerSession.archivedAt !== null) &&
      caller.scope === 'remote' && bound !== undefined ? request.sessionKey : agent.sessionKey
    const limit = request.limit ?? 20
    const maxCharsPerItem = request.maxCharsPerItem ?? 2000
    const summary = (): FleetSessionSummary => ({
      ...summaryOf(request.sessionKey),
      ...(target.title !== null ? { title: target.title } : {}),
      provider: target.provider,
      profile: target.profile,
      cwd: target.cwd,
      activeRunId: target.activeRunId
    })
    if (request.itemId !== undefined) {
      const seq = parseItemId(request.itemId, request.sessionKey)
      if (seq === undefined) throw new FleetSessionError('invalid_request', 'itemId 不属于该会话')
      const item = source.readItem({
        callerSessionKey: frameKey,
        sessionKey: request.sessionKey,
        itemId: request.itemId,
        limit: maxCharsPerItem
      })
      if (!item) throw new FleetSessionError('session_not_found', '该条目已不在快照中')
      const sliced = sliceItemText(item.text, request.textOffset ?? 0, maxCharsPerItem)
      return {
        session: summary(),
        items: [{
          itemId: request.itemId,
          seq: item.seq,
          ordinal: item.ordinal,
          author: item.author,
          origin: item.origin,
          delivery: item.delivery,
          outcome: item.outcome,
          text: sliced.text,
          textTruncated: sliced.nextTextOffset !== null,
          nextTextOffset: sliced.nextTextOffset
        }],
        nextSeq: seq,
        hasMore: sliced.nextTextOffset !== null
      }
    }
    const page = source.readSession({
      callerSessionKey: frameKey,
      sessionKey: request.sessionKey,
      view: request.view ?? 'turns',
      ...(request.afterSeq !== undefined ? { afterSeq: request.afterSeq } : {}),
      ...(request.beforeSeq !== undefined ? { beforeSeq: request.beforeSeq } : {}),
      limit,
      maxCharsPerItem
    })
    if (!page) throw new FleetSessionError('session_not_found', '目标会话不在当前工作区')
    return {
      session: { ...page.session, machineId: deps.machineId },
      items: pageItems(page.items, maxCharsPerItem),
      nextSeq: page.nextSeq,
      hasMore: page.hasMore
    }
  }

  function isLive(lifecycle: string): boolean {
    return lifecycle === 'dispatched' || lifecycle === 'recorded' || lifecycle === 'running'
  }

  function conditionMet(state: SessionWaitState, until: SessionWaitUntil | undefined, runId: string | undefined): boolean {
    if (until === 'session_idle') return state.activeRunId === null && state.pendingQuestions === 0
    if (until === 'turn_settled') {
      if (runId !== undefined) return state.runId !== runId || !isLive(state.lifecycle)
      return !isLive(state.lifecycle) && state.pendingQuestions === 0
    }
    return true
  }

  async function waitForSession(
    request: Extract<FleetRequest, { op: 'session.wait' }>,
    caller: FleetSessionCaller,
    bound: string | undefined
  ): Promise<FleetSessionWaitState> {
    const agent = requireAgent(caller)
    const target = deps.sink.getSession(request.sessionKey)
    if (!target || target.archivedAt !== null) {
      throw new FleetSessionError('session_not_found', '目标会话不存在')
    }
    assertBoundSession(target, caller, bound, 'session_not_found')
    const callerSession = deps.sink.getSession(agent.sessionKey)
    const frameKey = (!callerSession || callerSession.archivedAt !== null) &&
      caller.scope === 'remote' && bound !== undefined ? request.sessionKey : agent.sessionKey
    const startSeq = request.sinceSeq ?? source.commitSeq()
    const deadline = now() + (request.timeoutMs ?? SESSION_WAIT_DEFAULT_TIMEOUT_MS)
    for (;;) {
      const state = source.readState(request.sessionKey, frameKey)
      if (!state) throw new FleetSessionError('session_not_found', '目标会话不在当前工作区')
      if (state.seq > startSeq && conditionMet(state, request.until, request.runId)) {
        return { ...state, timedOut: false, next: 'end_turn' }
      }
      const remaining = deadline - now()
      if (remaining <= 0) return { ...state, timedOut: true, next: 'call_again' }
      await source.waitForChange(remaining)
    }
  }

  function sendDeps(agent: AgentCallerIdentity): SessionMessagingDeps {
    return {
      sink: deps.sink,
      prepareTrustGate: deps.prepareTrustGate,
      now,
      newRunId: () => randomUUID(),
      ...(deps.pump ? { pump: deps.pump } : {}),
      workspaceKeyFor: projectKey,
      callerPermissionMode: (runId) => deps.sink.getRun(runId)?.permissionMode ?? 'default',
      steer: async (runId, prompt) => {
        const port = deps.liveRun?.(runId)
        if (!port) throw new Error('no_live_run')
        return port.steer({ messageId: randomUUID(), prompt, attachments: [] })
      },
      steerSupported: (runId) => deps.liveRun?.(runId)?.steerSupported() ?? false,
      stop: (runId) => deps.requestRunStop?.(runId) ?? false,
      canStop: (runId) => startsChainThatReaches(deps.sink, runId, agent.runId)
    }
  }

  const REMOTE_MESSAGE_REASON_CODES: Readonly<Record<string, SessionMessageErrorCode>> = {
    target_workspace_mismatch: 'target_workspace_mismatch',
    permission_wider_than_caller: 'permission_wider_than_caller',
    cross_provider_permission_unsupported: 'cross_provider_permission_unsupported',
    session_message_not_granted: 'target_not_allowed',
    hop_limit_exceeded: 'hop_limit_exceeded',
    rate_limited: 'rate_limited',
    queue_full: 'queue_full',
    invalid_target: 'session_not_found',
    duplicate_client_request_id: 'duplicate_client_request_id',
    agent_commands_unsupported: 'orchestration_unavailable'
  }

  function remoteMessageReject(reason: string, message?: string, retryAfterMs?: number): SessionMessageResult {
    return {
      status: 'rejected',
      code: REMOTE_MESSAGE_REASON_CODES[reason] ?? 'orchestration_unavailable',
      message: message ?? reason,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {})
    }
  }

  function remoteMessageCounters(agent: AgentCallerIdentity, targetSessionKey: string, workspaceKey: string, at: number) {
    return [
      {
        kind: 'per_pair_per_minute',
        scopeKey: `${agent.sessionKey}>${targetSessionKey}`,
        windowStart: Math.floor(at / SESSION_MESSAGING_LIMIT_WINDOWS_MS.perPair) * SESSION_MESSAGING_LIMIT_WINDOWS_MS.perPair,
        limit: SESSION_MESSAGING_LIMITS.perPairPerMinute
      },
      {
        kind: 'per_caller_run',
        scopeKey: agent.runId,
        windowStart: 0,
        limit: SESSION_MESSAGING_LIMITS.perCallerRun
      },
      {
        kind: 'per_workspace_per_ten_minutes',
        scopeKey: workspaceKey,
        windowStart: Math.floor(at / SESSION_MESSAGING_LIMIT_WINDOWS_MS.perWorkspace) * SESSION_MESSAGING_LIMIT_WINDOWS_MS.perWorkspace,
        limit: SESSION_MESSAGING_LIMITS.perWorkspacePerTenMinutes
      }
    ] as const
  }

  async function sendOwnedRemoteSession(
    request: Extract<FleetRequest, { op: 'session.send' }>,
    caller: FleetSessionCaller,
    agent: AgentCallerIdentity,
    target: SessionProjectionRow,
    owner: FleetSessionOwnerRow,
    bound: string | undefined
  ): Promise<SessionMessageResult> {
    if (target.archivedAt !== null) return remoteMessageReject('invalid_target', '目标会话已归档')
    if (target.sessionKey === agent.sessionKey) return remoteMessageReject('invalid_target', '不能向发起会话自身发送')
    if (!target.cwd) return remoteMessageReject('target_workspace_mismatch', '目标会话没有工作区')
    let targetCwd: string
    try {
      targetCwd = canonicalWorkspace(target.cwd, caller.scope)
    } catch {
      return remoteMessageReject('target_workspace_mismatch', '目标会话工作区未获授权')
    }
    if (bound !== undefined && !workspaceWithin(targetCwd, bound)) {
      return remoteMessageReject('target_workspace_mismatch', '目标会话不在绑定的工作区')
    }
    if (!ownerMatchesCaller(owner, caller)) return remoteMessageReject('session_message_not_granted', '调用方不是该会话的创建者')
    const ceiling = owner.creatorPermissionMode
    if (!isPermissionModeWithin(caller.permissionMode, ceiling)) {
      return remoteMessageReject('permission_wider_than_caller', '当前权限低于会话创建时的权限档位')
    }
    const lastRun = target.lastRunId ? deps.sink.getRun(target.lastRunId) : undefined
    const liveRun = target.activeRunId ? deps.sink.getRun(target.activeRunId) : undefined
    if (!caller.callerProvider || !isProviderId(target.provider) ||
        (target.lastRunId && (!lastRun || lastRun.sessionKey !== target.sessionKey || !isAgentPermissionMode(lastRun.permissionMode))) ||
        (target.activeRunId && (!liveRun || liveRun.sessionKey !== target.sessionKey))) {
      return remoteMessageReject('cross_provider_permission_unsupported', '无法核对续发所需的 Provider 或权限')
    }
    const recorded = lastRun?.permissionMode ?? ceiling
    const tier = isPermissionModeWithin(ceiling, recorded) ? recorded : ceiling
    if (!isPermissionModeWithin(caller.permissionMode, tier) ||
        !permissionEffectWithinCaller(caller.callerProvider, caller.permissionMode, target.provider, tier)) {
      return remoteMessageReject('permission_wider_than_caller', '目标会话权限档位高于当前调用方')
    }
    if (liveRun && (!isAgentPermissionMode(liveRun.permissionMode) ||
        !isPermissionModeWithin(caller.permissionMode, liveRun.permissionMode) ||
        !permissionEffectWithinCaller(caller.callerProvider, caller.permissionMode, liveRun.provider, liveRun.permissionMode))) {
      return remoteMessageReject('permission_wider_than_caller', '目标运行权限档位高于当前调用方')
    }
    const hop = nextHop(agent.hop)
    if (hop > SESSION_MESSAGING_LIMITS.maxHop) {
      return remoteMessageReject('hop_limit_exceeded', `跳数 ${hop} 超过上限 ${SESSION_MESSAGING_LIMITS.maxHop}`)
    }
    if (!messagingEnabled(deps.sink, agent.sessionKey) || !messagingEnabled(deps.sink, target.sessionKey)) {
      return remoteMessageReject('invalid_target', '会话消息已关闭')
    }
    const at = now()
    const commandId = `fleet-remote-message:${sha256Hex(`${target.sessionKey}\u0000${agent.sessionKey}\u0000${request.clientRequestId}`)}`
    const existing = deps.sink.getReceipt(commandId, caller.actor)
    if (existing?.status === 'accepted') {
      return remoteMessageReject('duplicate_client_request_id', '该 clientRequestId 已发送')
    }
    if (existing?.status === 'rejected') return remoteMessageReject(String(existing.reason ?? 'rejected'), existing.reason ?? 'rejected')
    if (ownerDb.prepare('SELECT 1 FROM orch_p_message_request WHERE caller=? AND client_id=?').get(agent.sessionKey, request.clientRequestId)) {
      return remoteMessageReject('duplicate_client_request_id', '该 clientRequestId 已使用')
    }
    const mode = request.mode ?? 'auto'
    if (mode === 'steer' || mode === 'restart') {
      return remoteMessageReject('agent_commands_unsupported', '远程续发暂不支持 steer/restart')
    }
    const claimMode = mode === 'queue' ? 'queued' : mode === 'immediate' ? 'immediate' : target.activeRunId ? 'queued' : 'immediate'
    if (claimMode === 'queued') {
      const queued = ownerDb.prepare("SELECT COUNT(*) AS count FROM orch_p_run WHERE session_key = ? AND lifecycle = 'queued'").get(target.sessionKey) as { count: number }
      if (queued.count >= SESSION_MESSAGING_LIMITS.queuedPerTarget) {
        return remoteMessageReject('queue_full', `目标会话排队已满（${queued.count}/${SESSION_MESSAGING_LIMITS.queuedPerTarget}）`)
      }
    }
    const workspaceKey = projectKey(targetCwd)
    const counters = remoteMessageCounters(agent, target.sessionKey, workspaceKey, at)
    const reads = deliveryGateReads(deps.sink.handle)
    for (const counter of counters) {
      const observed = reads.getLimitCount(counter.kind, counter.scopeKey, counter.windowStart)
      if (observed + 1 > counter.limit) {
        return remoteMessageReject('rate_limited', `已达到 ${counter.kind} 上限（${observed}/${counter.limit}）`, 1000)
      }
    }
    const resume = resolveConversationNativeSession(deps.sink, {
      sessionKey: target.sessionKey,
      runId: target.lastRunId ?? target.sessionKey,
      provider: target.provider
    })?.nativeSessionId
    const detail = JSON.stringify({
      providerId: target.provider,
      cwd: targetCwd,
      prompt: request.message,
      agentProfileId: target.profile ?? undefined,
      permissionMode: tier,
      resume
    })
    const detailBytes = Buffer.byteLength(detail, 'utf8')
    const runId = randomUUID()
    let unpinBody: (() => void) | undefined
    try {
      const preparedBody = detailBytes > INLINE_BODY_MAX_BYTES
        ? await (async () => {
            unpinBody = deps.sink.bodyStore.pin(sha256Hex(Buffer.from(detail, 'utf8')))
            return deps.sink.bodyStore.prepareBodyAsync(detail)
          })()
        : undefined
      const built = buildSubmitCommandForAuthority({
        sink: deps.sink,
        actor: caller.actor,
        leaseOwner: 'fleet-session',
        pendingTtlMs: DEFAULT_PENDING_TTL_MS,
        now: at,
        resolveTurnOrdinal: (sessionKey) => deps.sink.getNextTurnOrdinal(sessionKey),
        sessionKey: target.sessionKey,
        input: {
          grantScope: 'remote',
          commandId,
          detail,
          runId,
          claimMode
        },
        preparedBody
      })
      built.cmd.payload.origin = 'agent'
      built.cmd.payload.permissionMode = tier
      built.cmd.payload.parentRunId = agent.runId
      built.cmd.payload.hop = hop
      built.cmd.payload.grantId = `fleet-owner:${target.sessionKey}`
      built.cmd.payload.workspaceKey = workspaceKey
      authorizeCallerActor(caller.actor)
      let decision: ReturnType<EventSink['execute']>
      try {
        decision = withTrustedRun(deps, submit => {
          const sent = submit({ ...built.cmd, payloadSha256: sha256Hex(canonicalJson(built.cmd.payload)) })
          if (sent.kind !== 'accepted') return sent
          const upsert = ownerDb.prepare(
            `INSERT INTO orch_p_session_message_counter (kind, scope_key, window_start, count)
             VALUES (?, ?, ?, 1)
             ON CONFLICT(kind, scope_key, window_start) DO UPDATE SET count = count + 1`
          )
          for (const counter of counters) upsert.run(counter.kind, counter.scopeKey, counter.windowStart)
          return sent
        })
      } catch (error) {
        if (error instanceof FleetSessionError) throw error
        return remoteMessageReject('orchestration_unavailable', error instanceof Error ? error.message : '提交失败')
      }
      if (decision.kind === 'rejected') return remoteMessageReject(decision.reason, decision.reason)
      if (decision.kind === 'duplicate' && decision.receipt.status !== 'accepted') {
        return remoteMessageReject(decision.receipt.reason ?? 'rejected', decision.receipt.reason ?? 'duplicate')
      }
      if (decision.kind === 'accepted' || decision.receipt.status === 'accepted') deps.pump?.()
      const run = deps.sink.getRun(runId)
      return {
        status: 'accepted',
        runId,
        messageId: request.clientRequestId,
        delivery: run?.lifecycle === 'queued' ? 'queued' : 'started',
        hop,
        grantId: `fleet-owner:${target.sessionKey}`,
        seq: run?.intentSeq ?? 0,
        ...(typeof run?.queuePosition === 'number' ? { queuePosition: run.queuePosition } : {})
      }
    } finally {
      unpinBody?.()
    }
  }

  async function sendToSession(
    request: Extract<FleetRequest, { op: 'session.send' }>,
    caller: FleetSessionCaller,
    bound: string | undefined
  ): Promise<SessionMessageResult> {
    const agent = requireAgent(caller)
    const target = deps.sink.getSession(request.sessionKey)
    if (bound !== undefined && target) {
      let targetCwd: string | null = null
      try {
        targetCwd = target.cwd ? canonicalWorkspace(target.cwd, caller.scope) : null
      } catch {
        targetCwd = null
      }
      if (targetCwd === null || !workspaceWithin(targetCwd, bound)) {
        return { status: 'rejected', code: 'target_workspace_mismatch', message: '目标会话不在绑定的工作区' }
      }
    }
    const owner = readOwnerRow(request.sessionKey)
    if (caller.scope === 'remote') {
      if (!target || target.archivedAt !== null) return remoteMessageReject('invalid_target', '目标会话不存在')
      if (!owner || !ownerMatchesCaller(owner, caller)) {
        return remoteMessageReject('session_message_not_granted', '没有到目标会话的有效授权')
      }
      return await sendOwnedRemoteSession(request, caller, agent, target, owner, bound)
    }
    return sendSessionMessage({
      caller: agent,
      request: {
        targetSessionKey: request.sessionKey,
        message: request.message,
        ...(request.mode !== undefined ? { mode: request.mode } : {}),
        clientRequestId: request.clientRequestId
      }
    }, sendDeps(agent))
  }

  function agentInterrupt(
    agent: AgentCallerIdentity,
    input: { sessionKey: string; runId?: string; reason?: string; scope: 'run' | 'session' }
  ): SessionInterruptReply {
    const { sink } = deps
    const target = sink.getSession(input.sessionKey)
    if (!target) return { status: 'rejected', code: 'session_not_found', message: '目标会话不存在' }
    const callerSession = sink.getSession(agent.sessionKey)
    const callerRun = callerSession?.activeRunId ? sink.getRun(callerSession.activeRunId) : undefined
    const workspaceKey = projectKey(callerSession?.cwd ?? null)
    if (!callerRun || callerRun.sessionKey !== agent.sessionKey ||
        (callerRun.runId !== agent.runId && callerRun.appRunId !== agent.runId) ||
        isTerminalRunLifecycle(callerRun.lifecycle) || !workspaceKey || workspaceKey !== projectKey(target.cwd)) {
      return { status: 'rejected', code: 'target_not_allowed', message: '无法确认发起运行或目标工作区' }
    }
    const grant = deliveryGateReads(sink.handle).findActiveGrant(agent.sessionKey, input.sessionKey)
    if (!grant || grant.revokedAt !== null) {
      return { status: 'rejected', code: 'target_not_allowed', message: '没有到目标会话的有效授权' }
    }
    const resolved = input.runId ?? target.activeRunId ?? null
    const candidates = input.scope === 'session'
      ? sink.listSessionRunsAfter(input.sessionKey, 0).filter((row) => !isTerminalRunLifecycle(row.lifecycle))
      : resolved
        ? [sink.getRun(resolved)].filter((row): row is NonNullable<typeof row> => Boolean(row))
        : []
    if (candidates.length === 0) {
      return { status: 'accepted', result: { runId: null, status: 'no_active_run', seq: deps.commit.commitSeq() } }
    }
    const owned = candidates.filter(
      (row) => row.sessionKey === input.sessionKey && startsChainThatReaches(sink, row.runId, callerRun.runId)
    )
    if (owned.length === 0) {
      const named = candidates.map((row) => row.runId).join(', ')
      return { status: 'rejected', code: 'target_not_allowed', message: `运行 ${named} 不是这次调用发起的那条链，未停止` }
    }
    const identity = {
      sessionKey: agent.sessionKey,
      providerSessionKey: agent.providerSessionKey,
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
        actor: `agent:${agent.providerSessionKey}`,
        clock: now,
        input: {
          grantScope: 'local',
          agent: identity,
          runId: row.runId,
          ...(input.reason ? { reason: input.reason } : {}),
          abortLive: () => {
            aborted = deps.requestRunStop?.(row.runId) ?? false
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
        seq: deps.commit.commitSeq(),
        ...(input.scope === 'session' ? { cancelledRunIds } : {})
      }
    }
  }

  function assertOwnerControl(target: SessionProjectionRow, run: RunProjectionRow | undefined, caller: FleetSessionCaller, bound: string | undefined): void {
    // Without the original caller's local run identity, only sessions this adapter created can be
    // controlled, and only by the exact verified caller identity that created them.
    const owner = readOwnerRow(target.sessionKey)
    if (target.createdBy !== caller.actor || !target.sessionKey.startsWith(FLEET_SESSION_KEY_PREFIX) ||
        !owner || !ownerMatchesCaller(owner, caller)) {
      throw new FleetSessionError('target_not_allowed', '只有创建者可以停止该会话')
    }
    if (!target.cwd) throw new FleetSessionError('target_workspace_mismatch', '目标会话没有工作区')
    const cwd = canonicalWorkspace(target.cwd, caller.scope)
    if (bound !== undefined && !workspaceWithin(cwd, bound)) {
      throw new FleetSessionError('target_workspace_mismatch', '目标会话不在绑定的工作区')
    }
    if (!isPermissionModeWithin(caller.permissionMode, owner.creatorPermissionMode)) {
      throw new FleetSessionError('permission_wider_than_caller', '当前权限低于会话创建时的权限档位')
    }
    if (run?.permissionMode && !isPermissionModeWithin(caller.permissionMode, run.permissionMode)) {
      throw new FleetSessionError('permission_wider_than_caller', '目标运行权限高于调用方')
    }
  }

  function ownerInterrupt(
    caller: FleetSessionCaller,
    input: { sessionKey: string; runId?: string; reason?: string; scope: 'run' | 'session' },
    bound: string | undefined
  ): FleetSessionInterruptResult {
    const target = deps.sink.getSession(input.sessionKey)
    if (!target || target.archivedAt !== null) {
      throw new FleetSessionError('session_not_found', '目标会话不存在')
    }
    let candidates: RunProjectionRow[] = []
    if (input.scope === 'session') {
      candidates = deps.sink.listSessionRunsAfter(input.sessionKey, 0).filter((row) => !isTerminalRunLifecycle(row.lifecycle))
    } else {
      const resolved = input.runId ?? target.activeRunId ?? null
      if (resolved !== null) {
        const row = deps.sink.getRun(resolved)
        if (!row || row.sessionKey !== input.sessionKey) {
          throw new FleetSessionError('target_not_allowed', '运行不属于目标会话')
        }
        candidates = [row]
      }
    }
    assertOwnerControl(target, candidates[0], caller, bound)
    if (candidates.length === 0) {
      return { status: 'accepted', sessionKey: input.sessionKey, runId: null, scope: input.scope, stoppedAt: now() }
    }
    for (const row of candidates) {
      if (row.permissionMode && !isPermissionModeWithin(caller.permissionMode, row.permissionMode)) {
        throw new FleetSessionError('permission_wider_than_caller', '目标运行权限高于调用方')
      }
    }
    const stopped: string[] = []
    for (const row of candidates) {
      const result = stopRunWithSink({
        sink: deps.sink,
        actor: caller.actor,
        clock: now,
        input: {
          grantScope: caller.scope,
          runId: row.runId,
          ...(input.reason ? { reason: input.reason } : {}),
          abortLive: () => deps.requestRunStop?.(row.runId) ?? false
        }
      })
      if (result.status !== 'not_running') stopped.push(row.runId)
    }
    if (stopped.length === 0) {
      throw new FleetSessionError('invalid_request', '运行没有真正停止')
    }
    deps.pump?.()
    return { status: 'accepted', sessionKey: input.sessionKey, runId: stopped[0]!, scope: input.scope, stoppedAt: now() }
  }

  function ownerInterruptIfCreated(
    caller: FleetSessionCaller,
    input: { sessionKey: string; runId?: string; reason?: string; scope: 'run' | 'session' },
    bound: string | undefined
  ): FleetSessionInterruptResult | undefined {
    const target = deps.sink.getSession(input.sessionKey)
    if (!target || target.archivedAt !== null || target.createdBy !== caller.actor ||
        !target.sessionKey.startsWith(FLEET_SESSION_KEY_PREFIX)) return undefined
    return ownerInterrupt(caller, input, bound)
  }

  function interruptSession(
    request: Extract<FleetRequest, { op: 'session.interrupt' }>,
    caller: FleetSessionCaller,
    bound: string | undefined
  ): FleetSessionInterruptResult {
    const scope = request.scope ?? 'run'
    if (caller.agent) {
      const target = deps.sink.getSession(request.sessionKey)
      if (!target || target.archivedAt !== null) throw new FleetSessionError('session_not_found', '目标会话不存在')
      assertBoundSession(target, caller, bound, 'target_not_allowed')
      const reply = agentInterrupt(caller.agent, {
        sessionKey: request.sessionKey,
        ...(request.runId !== undefined ? { runId: request.runId } : {}),
        ...(request.reason !== undefined ? { reason: request.reason } : {}),
        scope
      })
      if (reply.status === 'accepted') {
        if (reply.result.status === 'interrupt_requested' || reply.result.status === 'cancelled') deps.pump?.()
        return {
          status: 'accepted',
          sessionKey: request.sessionKey,
          runId: reply.result.runId,
          scope,
          stoppedAt: now()
        }
      }
      const owner = ownerInterruptIfCreated(caller, {
        sessionKey: request.sessionKey,
        ...(request.runId !== undefined ? { runId: request.runId } : {}),
        ...(request.reason !== undefined ? { reason: request.reason } : {}),
        scope
      }, bound)
      if (owner) return owner
      throw new FleetSessionError(reply.code, reply.message)
    }
    return ownerInterrupt(caller, {
      sessionKey: request.sessionKey,
      ...(request.runId !== undefined ? { runId: request.runId } : {}),
      ...(request.reason !== undefined ? { reason: request.reason } : {}),
      scope
    }, bound)
  }

  function stopRun(input: { runId: string; reason?: string; caller: FleetSessionCaller }): FleetSessionInterruptResult {
    assertCaller(input.caller)
    authorizeCallerActor(input.caller.actor)
    nonEmptyString(input.runId, 'runId')
    if (input.reason !== undefined) {
      if (typeof input.reason !== 'string' || input.reason.length === 0 || input.reason.length > FLEET_SESSION_MAX_INTERRUPT_REASON) {
        throw new FleetSessionError('invalid_request', 'reason is invalid')
      }
    }
    const row = deps.sink.getRun(input.runId)
    if (!row || !row.sessionKey) throw new FleetSessionError('session_not_found', '运行不存在')
    const bound = boundWorkspace(input.caller)
    if (input.caller.agent) {
      const target = deps.sink.getSession(row.sessionKey)
      if (!target || target.archivedAt !== null) throw new FleetSessionError('session_not_found', '目标会话不存在')
      assertBoundSession(target, input.caller, bound, 'target_not_allowed')
      const reply = agentInterrupt(input.caller.agent, {
        sessionKey: row.sessionKey,
        runId: input.runId,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        scope: 'run'
      })
      if (reply.status === 'accepted') {
        if (reply.result.status === 'interrupt_requested' || reply.result.status === 'cancelled') deps.pump?.()
        return { status: 'accepted', sessionKey: row.sessionKey, runId: reply.result.runId ?? input.runId, scope: 'run', stoppedAt: now() }
      }
      const owner = ownerInterruptIfCreated(input.caller, {
        sessionKey: row.sessionKey,
        runId: input.runId,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        scope: 'run'
      }, bound)
      if (owner) return owner
      throw new FleetSessionError(reply.code, reply.message)
    }
    return ownerInterrupt(input.caller, {
      sessionKey: row.sessionKey,
      runId: input.runId,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      scope: 'run'
    }, bound)
  }

  async function request<R extends FleetRequest>(raw: R, caller: FleetSessionCaller): Promise<FleetResult<R>> {
    assertCaller(caller)
    authorizeCallerActor(caller.actor)
    let parsed: R
    try {
      parsed = parseFleetRequest(raw) as R
    } catch (error) {
      throw new FleetSessionError('invalid_request', error instanceof Error ? error.message : '请求格式无效')
    }
    if (!parsed.op.startsWith('session.')) {
      throw new FleetSessionError('unsupported_fleet_op', '此适配器只处理 session.* 请求')
    }
    assertMachine('machineId' in parsed ? (parsed.machineId as string | undefined) : undefined, parsed.op === 'session.create')
    const bound = boundWorkspace(caller)
    switch (parsed.op) {
      case 'session.create':
        return await createSession(parsed, caller) as FleetResult<R>
      case 'session.list':
        return listSessions(parsed, caller, bound) as FleetResult<R>
      case 'session.read':
        return readSession(parsed, caller, bound) as FleetResult<R>
      case 'session.send':
        return await sendToSession(parsed, caller, bound) as FleetResult<R>
      case 'session.wait':
        return await waitForSession(parsed, caller, bound) as FleetResult<R>
      case 'session.interrupt':
        return interruptSession(parsed, caller, bound) as FleetResult<R>
      default:
        throw new FleetSessionError('unsupported_fleet_op', '此适配器只处理 session.* 请求')
    }
  }

  return { request, createReceipt, runState, stopRun }
}

function startsChainThatReaches(sink: EventSink, runId: string, callerRunId: string): boolean {
  let current: string | null = runId
  for (let depth = 0; depth <= SESSION_MESSAGING_LIMITS.maxHop && current; depth += 1) {
    const row = sink.getRun(current)
    if (current === callerRunId || row?.appRunId === callerRunId) return true
    current = row?.parentRunId ?? null
  }
  return false
}
