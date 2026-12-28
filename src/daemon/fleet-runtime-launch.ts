import type Database from 'better-sqlite3'
import { LOCAL_USER_ACTOR } from '../host-runtime/orchestration/types'
import { sha256Hex } from '../host-runtime/orchestration/canonical-json'
import {
  FLEET_PROVIDER_IDS,
  type FleetModelChoice,
  type FleetOrigin,
  type FleetRequest,
  type FleetSessionWorkspace,
  type Schedule,
  type ScheduleRun,
  type ScheduleRunTrigger,
  type ScheduleWorkspace
} from '../shared/fleet'
import { isAgentPermissionMode, type AgentPermissionMode } from '../shared/runtime-types'
import type { ProviderId } from '../shared/provider'
import type { FleetClaimStatusView } from './fleet-claim'
import type { FleetLocalMachineProbes } from './fleet-machine'
import { normalizeFleetRepository } from './fleet-machine'
import type { FleetScheduleRecord, FleetStore } from './fleet-store'
import type { FleetSession } from './fleet-session'
import { FleetSessionError, fleetExecutionFailureReason } from './fleet-session'
import { FleetRouterError, isFleetOutcomeUnknown, type FleetPeerCallRequest, type FleetPeerIdentity } from './fleet-router'
import type {
  FleetSchedulerLaunchRequest,
  FleetSchedulerLaunchResult,
  FleetSchedulerRecheckResult,
  FleetSchedulerStopResult
} from './fleet-scheduler-ports'

const LAUNCH_VERSION = 1
const MAX_ID = 128
const MAX_PATH = 1024
const MAX_BRANCH = 240
const MAX_MODEL = 200
const MAX_EFFORT = 64
const MAX_REASON = 500
const MAX_CLIENT = 200
const TERMINAL_LIFECYCLES = new Set(['settled', 'failed', 'cancelled', 'interrupted', 'rolled_back'])

export interface FleetRuntimeLaunchReceipt {
  runId: string
  scheduleId: string
  scheduleRevision: number | null
  fingerprint: string
  issuerPeerId: string
  idempotencyId: string
  permissionMode: AgentPermissionMode
  workspace: FleetSessionWorkspace
  model: FleetModelChoice
  origin: FleetOrigin
  trigger: ScheduleRunTrigger
  sessionKey: string | null
  executionRunId: string | null
  startedAt: number | null
  status: 'starting' | 'started' | 'unknown'
  createdAt: number
  updatedAt: number
}

export interface FleetLaunchControllerDeps {
  localId: string
  db: Database.Database
  clock: () => number
  store: FleetStore
  session: FleetSession
  localProbes: FleetLocalMachineProbes
  authorizeWorkspace: (cwd: string, scope: 'local' | 'remote') => string
  verifyBranch?: (cwd: string, branch: string) => boolean | Promise<boolean>
  groupId: string
  callPeer: (peerId: string, request: FleetPeerCallRequest) => Promise<unknown>
  /** Local persisted claim view for one occurrence; proves the issuer's elected authorization. */
  claimStatus?: (occurrenceId: string) => FleetClaimStatusView | undefined
  onError?: (error: unknown, context: string) => void
}

export interface FleetLaunchController {
  start(request: FleetSchedulerLaunchRequest): Promise<FleetSchedulerLaunchResult>
  recheck(run: ScheduleRun): Promise<FleetSchedulerRecheckResult>
  stop(run: ScheduleRun, options: { reason?: string }): Promise<FleetSchedulerStopResult>
  handlePeer(peer: FleetPeerIdentity, op: string, payload: unknown): Promise<unknown>
  findReceipt(runId: string): FleetRuntimeLaunchReceipt | null
  findReceiptByExecutionRunId(executionRunId: string): FleetRuntimeLaunchReceipt | null
  receipts(): FleetRuntimeLaunchReceipt[]
}

interface LaunchClaimProof {
  term: number
  voterIds: string[]
}

interface LaunchBinding {
  runId: string
  scheduleId: string
  scheduleRevision: number
  permissionMode: AgentPermissionMode
  model: FleetModelChoice
  workspace: FleetSessionWorkspace
  origin: FleetOrigin
  trigger: ScheduleRunTrigger
  idempotencyId: string
  /** Claim ballot proof for scheduled/dependency launches; not part of the idempotency fingerprint. */
  claimProof?: LaunchClaimProof
}

function ensureRuntimeLaunchSchema(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS fleet_runtime_launch (
    run_id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL,
    schedule_revision INTEGER,
    fingerprint TEXT NOT NULL,
    issuer_peer_id TEXT NOT NULL,
    idempotency_id TEXT NOT NULL,
    permission_mode TEXT NOT NULL,
    workspace_json TEXT NOT NULL,
    model_json TEXT NOT NULL,
    origin_json TEXT NOT NULL,
    trigger TEXT NOT NULL,
    session_key TEXT,
    execution_run_id TEXT,
    started_at INTEGER,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function safeText(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0') ? value : null
}

function onlyKeys(input: Record<string, unknown>, allowed: readonly string[]): boolean {
  const set = new Set(allowed)
  return Object.keys(input).every((key) => set.has(key))
}

function parsePermission(value: unknown): AgentPermissionMode | null {
  return isAgentPermissionMode(value) ? value : null
}

function parseModel(value: unknown): FleetModelChoice | null {
  if (!isRecord(value) || !onlyKeys(value, ['provider', 'model', 'effort'])) return null
  const provider = safeText(value.provider, 64)
  if (!provider || !(FLEET_PROVIDER_IDS as readonly string[]).includes(provider)) return null
  const model = safeText(value.model, MAX_MODEL)
  if (!model) return null
  if (value.effort !== undefined) {
    const effort = safeText(value.effort, MAX_EFFORT)
    if (!effort) return null
    return { provider: provider as ProviderId, model, effort }
  }
  return { provider: provider as ProviderId, model }
}

function parseSessionWorkspace(value: unknown): FleetSessionWorkspace | null {
  if (!isRecord(value)) return null
  if (value.kind === 'path') {
    if (!onlyKeys(value, ['kind', 'path', 'branch'])) return null
    const path = safeText(value.path, MAX_PATH)
    if (!path || !path.startsWith('/')) return null
    if (value.branch !== undefined) {
      const branch = safeText(value.branch, MAX_BRANCH)
      if (!branch) return null
      return { kind: 'path', path, branch }
    }
    return { kind: 'path', path }
  }
  if (value.kind === 'git_repo') {
    if (!onlyKeys(value, ['kind', 'repository', 'branch'])) return null
    const repository = safeText(value.repository, MAX_PATH)
    if (!repository) return null
    if (value.branch !== undefined) {
      const branch = safeText(value.branch, MAX_BRANCH)
      if (!branch) return null
      return { kind: 'git_repo', repository, branch }
    }
    return { kind: 'git_repo', repository }
  }
  return null
}

function parseOrigin(value: unknown): FleetOrigin | null {
  if (!isRecord(value)) return null
  if (value.kind === 'user') {
    if (!onlyKeys(value, ['kind', 'surface', 'machineId'])) return null
    if (value.surface !== 'desktop' && value.surface !== 'iphone') return null
    if (value.machineId !== undefined && !safeText(value.machineId, MAX_ID)) return null
    return {
      kind: 'user',
      surface: value.surface,
      ...(value.machineId !== undefined ? { machineId: value.machineId as string } : {})
    }
  }
  if (value.kind === 'agent') {
    if (!onlyKeys(value, ['kind', 'sessionKey'])) return null
    const sessionKey = safeText(value.sessionKey, 512)
    return sessionKey ? { kind: 'agent', sessionKey } : null
  }
  if (value.kind === 'schedule') {
    if (!onlyKeys(value, ['kind', 'scheduleId', 'runId'])) return null
    const scheduleId = safeText(value.scheduleId, MAX_ID)
    const runId = safeText(value.runId, MAX_ID)
    return scheduleId && runId ? { kind: 'schedule', scheduleId, runId } : null
  }
  return null
}

function parseTrigger(value: unknown): ScheduleRunTrigger | null {
  return value === 'scheduled' || value === 'manual' || value === 'dependency' ? value : null
}

function sameModel(left: FleetModelChoice, right: FleetModelChoice): boolean {
  return left.provider === right.provider &&
    left.model === right.model &&
    (left.effort ?? null) === (right.effort ?? null)
}

function scheduleAllowsModel(
  models: { preferred: FleetModelChoice; fallbacks: FleetModelChoice[] },
  choice: FleetModelChoice
): boolean {
  return sameModel(models.preferred, choice) || models.fallbacks.some((item) => sameModel(item, choice))
}

function sameVoterSet(actual: readonly string[], expected: readonly string[]): boolean {
  if (actual.length !== expected.length) return false
  const left = [...actual].sort()
  const right = [...expected].sort()
  return left.every((id, index) => id === right[index])
}

function receiptFromRow(row: Record<string, unknown>): FleetRuntimeLaunchReceipt {
  return {
    runId: String(row.run_id),
    scheduleId: String(row.schedule_id),
    scheduleRevision: row.schedule_revision === null || row.schedule_revision === undefined ? null : Number(row.schedule_revision),
    fingerprint: String(row.fingerprint),
    issuerPeerId: String(row.issuer_peer_id),
    idempotencyId: String(row.idempotency_id),
    permissionMode: String(row.permission_mode) as AgentPermissionMode,
    workspace: JSON.parse(String(row.workspace_json)) as FleetSessionWorkspace,
    model: JSON.parse(String(row.model_json)) as FleetModelChoice,
    origin: JSON.parse(String(row.origin_json)) as FleetOrigin,
    trigger: String(row.trigger) as ScheduleRunTrigger,
    sessionKey: row.session_key === null || row.session_key === undefined ? null : String(row.session_key),
    executionRunId: row.execution_run_id === null || row.execution_run_id === undefined ? null : String(row.execution_run_id),
    startedAt: row.started_at === null || row.started_at === undefined ? null : Number(row.started_at),
    status: String(row.status) as FleetRuntimeLaunchReceipt['status'],
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  }
}

function readReceipt(db: Database.Database, runId: string): FleetRuntimeLaunchReceipt | null {
  const row = db.prepare('SELECT * FROM fleet_runtime_launch WHERE run_id = ?').get(runId) as Record<string, unknown> | undefined
  return row ? receiptFromRow(row) : null
}

function readReceiptByExecutionRunId(db: Database.Database, executionRunId: string): FleetRuntimeLaunchReceipt | null {
  const row = db.prepare('SELECT * FROM fleet_runtime_launch WHERE execution_run_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(executionRunId) as Record<string, unknown> | undefined
  return row ? receiptFromRow(row) : null
}

function listReceipts(db: Database.Database): FleetRuntimeLaunchReceipt[] {
  const rows = db.prepare('SELECT * FROM fleet_runtime_launch ORDER BY created_at ASC, run_id ASC').all() as Record<string, unknown>[]
  return rows.map(receiptFromRow)
}

function insertReceipt(db: Database.Database, receipt: FleetRuntimeLaunchReceipt): boolean {
  const result = db.prepare(
    `INSERT OR IGNORE INTO fleet_runtime_launch
     (run_id, schedule_id, schedule_revision, fingerprint, issuer_peer_id, idempotency_id, permission_mode,
      workspace_json, model_json, origin_json, trigger, session_key, execution_run_id, started_at, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    receipt.runId,
    receipt.scheduleId,
    receipt.scheduleRevision,
    receipt.fingerprint,
    receipt.issuerPeerId,
    receipt.idempotencyId,
    receipt.permissionMode,
    JSON.stringify(receipt.workspace),
    JSON.stringify(receipt.model),
    JSON.stringify(receipt.origin),
    receipt.trigger,
    receipt.sessionKey,
    receipt.executionRunId,
    receipt.startedAt,
    receipt.status,
    receipt.createdAt,
    receipt.updatedAt
  )
  return result.changes === 1
}

function updateReceipt(
  db: Database.Database,
  runId: string,
  patch: Partial<Pick<FleetRuntimeLaunchReceipt, 'status' | 'sessionKey' | 'executionRunId' | 'startedAt' | 'updatedAt'>>
): void {
  const current = readReceipt(db, runId)
  if (!current) throw new Error('launch_receipt_unavailable')
  const updated = db.prepare(
    `UPDATE fleet_runtime_launch SET status = ?, session_key = ?, execution_run_id = ?, started_at = ?, updated_at = ? WHERE run_id = ?`
  ).run(
    patch.status ?? current.status,
    patch.sessionKey !== undefined ? patch.sessionKey : current.sessionKey,
    patch.executionRunId !== undefined ? patch.executionRunId : current.executionRunId,
    patch.startedAt !== undefined ? patch.startedAt : current.startedAt,
    patch.updatedAt ?? current.updatedAt,
    runId
  )
  if (updated.changes !== 1) throw new Error('launch_receipt_unavailable')
}

function bindingFingerprint(issuerPeerId: string, binding: LaunchBinding): string {
  return sha256Hex(JSON.stringify({
    version: LAUNCH_VERSION,
    issuerPeerId,
    runId: binding.runId,
    scheduleId: binding.scheduleId,
    scheduleRevision: binding.scheduleRevision,
    permissionMode: binding.permissionMode,
    model: binding.model,
    workspace: binding.workspace,
    origin: binding.origin,
    trigger: binding.trigger,
    idempotencyId: binding.idempotencyId
  }))
}

interface LaunchEnvelopePayload {
  version: typeof LAUNCH_VERSION
  runId: string
  scheduleId: string
  scheduleRevision: number
  permissionMode: AgentPermissionMode
  model: FleetModelChoice
  workspace: FleetSessionWorkspace
  origin: FleetOrigin
  trigger: ScheduleRunTrigger
  idempotencyId: string
  claimProof?: LaunchClaimProof
}

function parseClaimProof(value: unknown): LaunchClaimProof | null {
  if (!isRecord(value) || !onlyKeys(value, ['term', 'voterIds'])) return null
  if (!Number.isSafeInteger(value.term) || (value.term as number) < 1) return null
  if (!Array.isArray(value.voterIds) || value.voterIds.length === 0 || value.voterIds.length > 64) return null
  const voterIds: string[] = []
  for (const id of value.voterIds) {
    const safe = safeText(id, MAX_ID)
    if (!safe || voterIds.includes(safe)) return null
    voterIds.push(safe)
  }
  return { term: value.term as number, voterIds: voterIds.sort() }
}

function parseLaunchStartPayload(payload: unknown): LaunchEnvelopePayload {
  if (!isRecord(payload)) throw new FleetRouterError('invalid_request', 'runtime launch payload must be an object')
  if (!onlyKeys(payload, ['version', 'runId', 'scheduleId', 'scheduleRevision', 'permissionMode', 'model', 'workspace', 'origin', 'trigger', 'idempotencyId', 'claimProof'])) {
    throw new FleetRouterError('invalid_request', 'runtime launch payload has unexpected fields')
  }
  if (payload.version !== LAUNCH_VERSION) throw new FleetRouterError('invalid_request', 'runtime launch version is unsupported')
  const runId = safeText(payload.runId, MAX_ID)
  const scheduleId = safeText(payload.scheduleId, MAX_ID)
  if (!runId || !scheduleId) throw new FleetRouterError('invalid_request', 'runtime launch identifiers are invalid')
  if (!Number.isSafeInteger(payload.scheduleRevision) || (payload.scheduleRevision as number) < 0) {
    throw new FleetRouterError('invalid_request', 'runtime launch scheduleRevision is invalid')
  }
  const permissionMode = parsePermission(payload.permissionMode)
  const model = parseModel(payload.model)
  const workspace = parseSessionWorkspace(payload.workspace)
  const origin = parseOrigin(payload.origin)
  const trigger = parseTrigger(payload.trigger)
  const idempotencyId = safeText(payload.idempotencyId, MAX_CLIENT)
  if (!permissionMode || !model || !workspace || !origin || !trigger || !idempotencyId) {
    throw new FleetRouterError('invalid_request', 'runtime launch payload is malformed')
  }
  const claimProof = payload.claimProof === undefined ? undefined : parseClaimProof(payload.claimProof)
  if (payload.claimProof !== undefined && !claimProof) {
    throw new FleetRouterError('invalid_request', 'runtime launch claim proof is malformed')
  }
  return {
    version: LAUNCH_VERSION,
    runId,
    scheduleId,
    scheduleRevision: payload.scheduleRevision as number,
    permissionMode,
    model,
    workspace,
    origin,
    trigger,
    idempotencyId,
    ...(claimProof ? { claimProof } : {})
  }
}

interface RecheckPayload {
  runId: string
  scheduleId: string
  executionRunId?: string
  sessionKey?: string
}

function parseRecheckPayload(payload: unknown): RecheckPayload {
  if (!isRecord(payload) || !onlyKeys(payload, ['version', 'runId', 'scheduleId', 'scheduleRevision', 'executionRunId', 'sessionKey'])) {
    throw new FleetRouterError('invalid_request', 'runtime recheck payload is malformed')
  }
  if (payload.version !== LAUNCH_VERSION) throw new FleetRouterError('invalid_request', 'runtime recheck version is unsupported')
  const runId = safeText(payload.runId, MAX_ID)
  const scheduleId = safeText(payload.scheduleId, MAX_ID)
  if (!runId || !scheduleId) throw new FleetRouterError('invalid_request', 'runtime recheck identifiers are invalid')
  if (payload.scheduleRevision !== undefined && (!Number.isSafeInteger(payload.scheduleRevision) || (payload.scheduleRevision as number) < 0)) {
    throw new FleetRouterError('invalid_request', 'runtime recheck scheduleRevision is invalid')
  }
  const executionRunId = payload.executionRunId === undefined ? undefined : safeText(payload.executionRunId, MAX_ID)
  if (payload.executionRunId !== undefined && !executionRunId) throw new FleetRouterError('invalid_request', 'runtime recheck executionRunId is invalid')
  const sessionKey = payload.sessionKey === undefined ? undefined : safeText(payload.sessionKey, MAX_ID)
  if (payload.sessionKey !== undefined && !sessionKey) throw new FleetRouterError('invalid_request', 'runtime recheck sessionKey is invalid')
  return {
    runId,
    scheduleId,
    ...(executionRunId ? { executionRunId } : {}),
    ...(sessionKey ? { sessionKey } : {})
  }
}

interface StopPayload {
  runId: string
  scheduleId: string
  executionRunId?: string
  sessionKey?: string
  reason?: string
}

function parseStopPayload(payload: unknown): StopPayload {
  if (!isRecord(payload) || !onlyKeys(payload, ['version', 'runId', 'scheduleId', 'executionRunId', 'sessionKey', 'reason'])) {
    throw new FleetRouterError('invalid_request', 'runtime stop payload is malformed')
  }
  if (payload.version !== LAUNCH_VERSION) throw new FleetRouterError('invalid_request', 'runtime stop version is unsupported')
  const runId = safeText(payload.runId, MAX_ID)
  const scheduleId = safeText(payload.scheduleId, MAX_ID)
  if (!runId || !scheduleId) throw new FleetRouterError('invalid_request', 'runtime stop identifiers are invalid')
  const executionRunId = payload.executionRunId === undefined ? undefined : safeText(payload.executionRunId, MAX_ID)
  if (payload.executionRunId !== undefined && !executionRunId) throw new FleetRouterError('invalid_request', 'runtime stop executionRunId is invalid')
  const sessionKey = payload.sessionKey === undefined ? undefined : safeText(payload.sessionKey, MAX_ID)
  if (payload.sessionKey !== undefined && !sessionKey) throw new FleetRouterError('invalid_request', 'runtime stop sessionKey is invalid')
  const reason = payload.reason === undefined ? undefined : safeText(payload.reason, MAX_REASON)
  if (payload.reason !== undefined && !reason) throw new FleetRouterError('invalid_request', 'runtime stop reason is invalid')
  return {
    runId,
    scheduleId,
    ...(executionRunId ? { executionRunId } : {}),
    ...(sessionKey ? { sessionKey } : {}),
    ...(reason ? { reason } : {})
  }
}

function actorForLaunch(trigger: ScheduleRunTrigger, origin: FleetOrigin): string {
  if (trigger === 'manual' && origin.kind === 'user') return LOCAL_USER_ACTOR
  return 'system'
}

function launchRequestId(runId: string): string {
  return `fleet-schedule:${runId}`.slice(0, MAX_CLIENT)
}

function launchCaller(binding: Pick<LaunchBinding, 'trigger' | 'origin' | 'permissionMode' | 'runId'>) {
  return {
    actor: actorForLaunch(binding.trigger, binding.origin),
    scope: 'local' as const,
    origin: binding.origin,
    permissionMode: binding.permissionMode,
    scheduleRunId: binding.runId
  }
}

function statusForLifecycle(lifecycle: string): FleetSchedulerRecheckResult['status'] {
  if (lifecycle === 'failed') return 'failed'
  if (lifecycle === 'cancelled' || lifecycle === 'interrupted') return 'stopped'
  if (lifecycle === 'settled' || lifecycle === 'rolled_back') return 'succeeded'
  if (lifecycle === 'recorded' || lifecycle === 'queued' || lifecycle === 'admitted' || lifecycle === 'dispatched') return 'running'
  return 'unknown'
}

// Launch, recheck, and stop control for cross-machine schedule execution. The caller identity is
// always the authenticated peer; the target uses only its locally synced plan for prompt,
// revision, permission ceiling, model allow-list, and workspace binding.
export function createFleetLaunchController(deps: FleetLaunchControllerDeps): FleetLaunchController {
  const { db, store, session, localId, clock } = deps
  ensureRuntimeLaunchSchema(db)

  function originValidForLaunch(trigger: ScheduleRunTrigger, origin: FleetOrigin, runId: string, scheduleId: string): boolean {
    if (trigger === 'scheduled' || trigger === 'dependency') {
      return origin.kind === 'schedule' && origin.scheduleId === scheduleId && origin.runId === runId
    }
    return origin.kind === 'user' || origin.kind === 'agent'
  }

  async function workspaceAllowed(
    scheduleWorkspace: ScheduleWorkspace,
    target: FleetSessionWorkspace
  ): Promise<boolean> {
    if (target.kind === 'git_repo') {
      if (scheduleWorkspace.kind !== 'git_repo') return false
      if (normalizeFleetRepository(target.repository) !== normalizeFleetRepository(scheduleWorkspace.repository)) return false
      return (target.branch ?? null) === (scheduleWorkspace.branch ?? null)
    }
    if (scheduleWorkspace.kind === 'machine_paths') {
      const configured = scheduleWorkspace.paths[localId]
      if (!configured) return false
      if ((target.branch ?? null) !== (scheduleWorkspace.branch ?? null)) return false
      try {
        const left = deps.authorizeWorkspace(target.path, 'local')
        const right = deps.authorizeWorkspace(configured, 'local')
        return left === right
      } catch {
        return false
      }
    }
    if ((target.branch ?? null) !== (scheduleWorkspace.branch ?? null)) return false
    let canonical: string
    try {
      canonical = deps.authorizeWorkspace(target.path, 'local')
    } catch {
      return false
    }
    let observation
    try {
      observation = await deps.localProbes.observe()
    } catch {
      return false
    }
    const normalized = normalizeFleetRepository(scheduleWorkspace.repository)
    for (const workspace of observation.workspaces) {
      if (!workspace.available) continue
      if (normalizeFleetRepository(workspace.repository) !== normalized) continue
      try {
        if (deps.authorizeWorkspace(workspace.path, 'local') === canonical) return true
      } catch {
        // try the next observed workspace
      }
    }
    return false
  }

  function localClaimProof(occurrenceId: string): LaunchClaimProof | null {
    const status = deps.claimStatus?.(occurrenceId)
    const ballot = status?.ballot
    if (!status || !ballot || ballot.occurrenceId !== occurrenceId || ballot.executorId !== localId) return null
    if (status.state.phase !== 'starting' && status.state.phase !== 'started') return null
    if (status.state.executorId !== localId) return null
    return { term: ballot.term, voterIds: [...ballot.voterIds].sort() }
  }

  function checkClaimAuthorization(
    binding: LaunchBinding,
    schedule: Schedule,
    expectedVoterIds: readonly string[],
    issuerPeerId: string
  ): void {
    if (binding.trigger === 'manual') return
    const proof = binding.claimProof
    if (!proof) {
      throw new FleetRouterError('issuer_not_authorized', 'scheduled launch requires claim authorization proof')
    }
    const status = deps.claimStatus?.(binding.runId)
    if (!status?.plan) {
      throw new FleetRouterError('issuer_not_authorized', 'local claim plan is missing for this occurrence')
    }
    const plan = status.plan
    const expectedMode = schedule.strict ? 'strict' : 'available'
    if (plan.occurrenceId !== binding.runId || plan.mode !== expectedMode || !sameVoterSet(plan.voterIds, expectedVoterIds)) {
      throw new FleetRouterError('issuer_not_authorized', 'claim plan does not match the local schedule occurrence')
    }
    if (
      !proof.voterIds.includes(localId) ||
      !proof.voterIds.includes(issuerPeerId) ||
      !proof.voterIds.every((id) => plan.voterIds.includes(id)) ||
      new Set(proof.voterIds).size !== proof.voterIds.length
    ) {
      throw new FleetRouterError('issuer_not_authorized', 'claim proof voters do not match this target and plan')
    }
    const required = plan.mode === 'strict' ? Math.floor(plan.voterIds.length / 2) + 1 : 1
    if (proof.voterIds.length < required) {
      throw new FleetRouterError('issuer_not_authorized', 'claim proof does not meet the plan quorum')
    }
    const voter = status.vote
    if (!voter || voter.voterId !== localId || voter.executorId !== issuerPeerId || voter.term !== proof.term) {
      throw new FleetRouterError('issuer_not_authorized', 'claim proof is not backed by this target vote')
    }
    if (status.releases.some((release) => release.executorId === issuerPeerId)) {
      throw new FleetRouterError('issuer_not_authorized', 'claim proof executor was released')
    }
  }

  function isQueuedAdvancement(
    record: FleetScheduleRecord,
    binding: LaunchBinding,
    issuerPeerId: string
  ): boolean {
    const { schedule, updatedByOrigin: origin } = record
    if (
      binding.trigger !== 'scheduled' || schedule.overlap !== 'queue_once' ||
      schedule.revision !== binding.scheduleRevision + 1 || record.updatedByMachine !== issuerPeerId ||
      origin.kind !== 'schedule' || origin.scheduleId !== schedule.id || origin.runId !== binding.runId
    ) return false
    const queued = store.getRun(binding.runId)
    return queued !== null && queued.scheduleId === schedule.id && queued.trigger === 'scheduled' &&
      queued.queuedFromRunId !== null && queued.scheduleRevision === binding.scheduleRevision &&
      (queued.status === 'pending' || queued.status === 'starting')
  }

  async function checkBinding(
    binding: LaunchBinding,
    issuerPeerId: string
  ): Promise<{ prompt: string; title: string; permissionMode: AgentPermissionMode }> {
    const record = store.getScheduleRecord(binding.scheduleId)
    if (!record || record.deletedAt !== null) {
      throw new FleetRouterError('plan_missing', 'local synced schedule plan is missing or deleted')
    }
    const schedule = record.schedule
    const advanced = isQueuedAdvancement(record, binding, issuerPeerId)
    if (schedule.revision !== binding.scheduleRevision && !advanced) {
      throw new FleetRouterError('plan_revision_mismatch', 'launch binding does not match the local plan revision')
    }
    if (binding.trigger !== 'manual' && schedule.state !== 'active' && !(advanced && schedule.state === 'completed')) {
      throw new FleetRouterError('schedule_inactive', 'launch binding targets an inactive schedule')
    }
    if (schedule.placement.mode === 'fixed' && !schedule.placement.machineIds.includes(localId)) {
      throw new FleetRouterError('target_not_allowed', 'fixed schedule placement does not include this machine')
    }
    if (record.permission.groupId !== deps.groupId || !record.permission.voterIds.includes(localId)) {
      throw new FleetRouterError('plan_permission_mismatch', 'local plan group or voters do not authorize this machine')
    }
    if (!record.permission.voterIds.includes(issuerPeerId)) {
      throw new FleetRouterError('issuer_not_authorized', 'launch issuer is not a voter in the local plan')
    }
    if (record.permission.permissionCeiling !== binding.permissionMode) {
      throw new FleetRouterError('permission_ceiling_mismatch', 'launch permission does not match the local plan ceiling')
    }
    if (!scheduleAllowsModel(schedule.models, binding.model)) {
      throw new FleetRouterError('model_not_allowed', 'launch model is outside the local plan model path')
    }
    if (!originValidForLaunch(binding.trigger, binding.origin, binding.runId, binding.scheduleId)) {
      throw new FleetRouterError('origin_invalid', 'launch origin is not valid for the run trigger')
    }
    if (!(await workspaceAllowed(schedule.workspace, binding.workspace))) {
      throw new FleetRouterError('workspace_not_allowed', 'launch workspace is outside the local plan workspace binding')
    }
    checkClaimAuthorization(binding, schedule, record.permission.voterIds, issuerPeerId)
    return {
      prompt: schedule.prompt,
      title: schedule.name,
      permissionMode: record.permission.permissionCeiling
    }
  }

  // The orchestration and Fleet databases commit separately. Recover only an accepted
  // first turn for this exact launch. Reading the current session head could adopt a follow-up.
  function recoverReceipt(receipt: FleetRuntimeLaunchReceipt): FleetRuntimeLaunchReceipt {
    if (receipt.executionRunId !== null || receipt.scheduleRevision === null) return receipt
    const clientRequestId = launchRequestId(receipt.runId)
    if (receipt.idempotencyId !== clientRequestId ||
        bindingFingerprint(receipt.issuerPeerId, { ...receipt, scheduleRevision: receipt.scheduleRevision }) !== receipt.fingerprint) {
      return receipt
    }
    try {
      const accepted = session.createReceipt(clientRequestId, launchCaller(receipt))
      if (accepted.status !== 'accepted' || accepted.session.provider !== receipt.model.provider ||
          (receipt.sessionKey !== null && receipt.sessionKey !== accepted.sessionKey)) return receipt
      const patch = {
        status: 'started' as const, sessionKey: accepted.sessionKey, executionRunId: accepted.runId,
        startedAt: accepted.acceptedAt, updatedAt: clock()
      }
      updateReceipt(db, receipt.runId, patch)
      return { ...receipt, ...patch }
    } catch {
      // A transient storage error cannot prove non-execution. The next lookup can try again.
      return receipt
    }
  }

  function findReceipt(runId: string): FleetRuntimeLaunchReceipt | null {
    const receipt = readReceipt(db, runId)
    return receipt && recoverReceipt(receipt)
  }

  async function performLaunch(
    binding: LaunchBinding,
    issuerPeerId: string
  ): Promise<FleetSchedulerLaunchResult> {
    const fingerprint = bindingFingerprint(issuerPeerId, binding)
    function replay(receipt: FleetRuntimeLaunchReceipt): FleetSchedulerLaunchResult {
      if (receipt.issuerPeerId !== issuerPeerId || receipt.fingerprint !== fingerprint ||
          receipt.idempotencyId !== binding.idempotencyId) {
        throw new FleetRouterError('idempotency_conflict', 'run id was already used with a different launch binding')
      }
      const existing = recoverReceipt(receipt)
      if (existing.status === 'started' && existing.sessionKey && existing.executionRunId) {
        return observeExecution(existing.executionRunId, existing.sessionKey, existing.startedAt)
      }
      return { status: 'unknown', reason: existing.status === 'starting' ? 'launch_in_progress' : 'launch_outcome_unknown' }
    }
    const existing = readReceipt(db, binding.runId)
    if (existing) return replay(existing)
    const checked = await checkBinding(binding, issuerPeerId)
    const at = clock()
    const receipt: FleetRuntimeLaunchReceipt = {
      runId: binding.runId,
      scheduleId: binding.scheduleId,
      scheduleRevision: binding.scheduleRevision,
      fingerprint,
      issuerPeerId,
      idempotencyId: binding.idempotencyId,
      permissionMode: checked.permissionMode,
      workspace: binding.workspace,
      model: binding.model,
      origin: binding.origin,
      trigger: binding.trigger,
      sessionKey: null,
      executionRunId: null,
      startedAt: null,
      status: 'starting',
      createdAt: at,
      updatedAt: at
    }
    if (!insertReceipt(db, receipt)) {
      const raced = readReceipt(db, binding.runId)
      if (raced) return replay(raced)
      throw new FleetRouterError('idempotency_conflict', 'run id is already launching')
    }
    const createRequest: Extract<FleetRequest, { op: 'session.create' }> = {
      op: 'session.create',
      clientRequestId: launchRequestId(binding.runId),
      machineId: localId,
      workspace: binding.workspace,
      model: binding.model,
      prompt: checked.prompt,
      title: checked.title
    }
    const caller = launchCaller(receipt)
    try {
      const created = await session.request(createRequest, caller)
      // The provider may already have settled or failed synchronously during the initial pump.
      const accepted = session.createReceipt(createRequest.clientRequestId, caller)
      if (accepted.status !== 'accepted' || accepted.sessionKey !== created.session.sessionKey || !accepted.runId) {
        throw new FleetSessionError('execution_not_recorded', 'Missing accepted first-run receipt')
      }
      const acceptedAt = accepted.acceptedAt
      updateReceipt(db, binding.runId, {
        status: 'started',
        sessionKey: created.session.sessionKey,
        executionRunId: accepted.runId,
        startedAt: acceptedAt,
        updatedAt: clock()
      })
      return observeExecution(accepted.runId, created.session.sessionKey, acceptedAt)
    } catch (error) {
      if (error instanceof FleetSessionError) {
        const modelRefusal = ['provider_unavailable', 'model_unavailable', 'model_selection_required'].includes(error.code)
        const definite = modelRefusal || [
          'invalid_request', 'machine_mismatch', 'workspace_not_authorized', 'workspace_not_resolved',
          'target_workspace_mismatch', 'workspace_branch_mismatch', 'branch_not_supported', 'permission_wider_than_caller'
        ].includes(error.code)
        if (definite) {
          db.prepare('DELETE FROM fleet_runtime_launch WHERE run_id = ?').run(binding.runId)
          throw new FleetRouterError(modelRefusal ? error.code : 'launch_rejected', `target rejected launch: ${error.code}`, { outcomeUnknown: false })
        }
      }
      try { updateReceipt(db, binding.runId, { status: 'unknown', updatedAt: clock() }) }
      catch { /* The durable starting receipt still prevents redispatch. */ }
      const reason = error instanceof FleetSessionError ? error.code : 'launch_failed'
      throw new FleetRouterError('launch_unknown', `launch outcome is unknown: ${reason}`, { outcomeUnknown: true })
    }
  }

  function localLaunchRequestToBinding(request: FleetSchedulerLaunchRequest): LaunchBinding {
    const scheduleRevision = request.scheduleRevision
    if (typeof scheduleRevision !== 'number' || !Number.isSafeInteger(scheduleRevision) || scheduleRevision < 0) {
      throw new FleetRouterError('invalid_request', 'local launch request is missing scheduleRevision')
    }
    return {
      runId: request.runId,
      scheduleId: request.scheduleId,
      scheduleRevision,
      permissionMode: 'default',
      model: request.model,
      workspace: request.workspace,
      origin: request.origin,
      trigger: request.trigger,
      idempotencyId: launchRequestId(request.runId)
    }
  }

  async function localStart(request: FleetSchedulerLaunchRequest): Promise<FleetSchedulerLaunchResult> {
    const record = store.getScheduleRecord(request.scheduleId)
    if (!record || record.deletedAt !== null) {
      return { status: 'not_started', reason: 'plan_missing' }
    }
    if (request.prompt !== record.schedule.prompt) {
      return { status: 'not_started', reason: 'prompt_mismatch' }
    }
    const proof = request.trigger === 'manual' ? undefined : localClaimProof(request.runId)
    const binding: LaunchBinding = {
      ...localLaunchRequestToBinding(request),
      permissionMode: record.permission.permissionCeiling,
      ...(proof ? { claimProof: proof } : {})
    }
    if (request.machineId !== localId) return { status: 'not_started', reason: 'machine_mismatch' }
    try {
      return await performLaunch(binding, localId)
    } catch (error) {
      if (error instanceof FleetRouterError) {
        if (error.outcomeUnknown) return { status: 'unknown', reason: error.code }
        return { status: 'not_started', reason: error.code }
      }
      return { status: 'unknown', reason: 'launch_failed' }
    }
  }

  async function remoteStart(request: FleetSchedulerLaunchRequest): Promise<FleetSchedulerLaunchResult> {
    if (request.scheduleRevision === undefined) return { status: 'not_started', reason: 'schedule_revision_missing' }
    const record = store.getScheduleRecord(request.scheduleId)
    if (!record || record.deletedAt !== null) return { status: 'not_started', reason: 'plan_missing' }
    if (request.prompt !== record.schedule.prompt) return { status: 'not_started', reason: 'prompt_mismatch' }
    const proof = request.trigger === 'manual' ? undefined : localClaimProof(request.runId)
    if (proof === null) return { status: 'not_started', reason: 'claim_proof_missing' }
    const binding: LaunchBinding = {
      runId: request.runId,
      scheduleId: request.scheduleId,
      scheduleRevision: request.scheduleRevision,
      permissionMode: record.permission.permissionCeiling,
      model: request.model,
      workspace: request.workspace,
      origin: request.origin,
      trigger: request.trigger,
      idempotencyId: launchRequestId(request.runId),
      ...(proof ? { claimProof: proof } : {})
    }
    if (record.schedule.revision !== binding.scheduleRevision && !isQueuedAdvancement(record, binding, localId)) {
      return { status: 'not_started', reason: 'plan_revision_mismatch' }
    }
    const payload: LaunchEnvelopePayload = {
      version: LAUNCH_VERSION,
      runId: binding.runId,
      scheduleId: binding.scheduleId,
      scheduleRevision: binding.scheduleRevision,
      permissionMode: binding.permissionMode,
      model: binding.model,
      workspace: binding.workspace,
      origin: binding.origin,
      trigger: binding.trigger,
      idempotencyId: binding.idempotencyId,
      ...(binding.claimProof !== undefined ? { claimProof: binding.claimProof } : {})
    }
    try {
      const raw = await deps.callPeer(request.machineId, {
        op: 'runtime.launch.start',
        payload,
        unknownOnFailure: true,
        idempotencyKey: `launch:${request.runId}`
      })
      return parseExecutionResult(raw, 'launch')
    } catch (error) {
      if (isFleetOutcomeUnknown(error)) return { status: 'unknown', reason: 'launch_outcome_unknown' }
      if (error instanceof FleetRouterError) return { status: 'not_started', reason: error.code }
      return { status: 'unknown', reason: 'launch_call_failed' }
    }
  }

  return {
    start: async (request) => request.machineId === localId ? await localStart(request) : await remoteStart(request),
    recheck: async (run) => await recheckRun(run),
    stop: async (run, options) => await stopRun(run, options),
    handlePeer: async (peer, op, payload) => await handlePeerOp(peer, op, payload),
    findReceipt,
    findReceiptByExecutionRunId: (executionRunId) => readReceiptByExecutionRunId(db, executionRunId),
    receipts: () => listReceipts(db).map(recoverReceipt)
  }

  // A receipt proves acceptance and preserves the first execution id. Only the ledger
  // can say whether that execution already ended or was refused before admission.
  function observeExecution(
    executionRunId: string, sessionKey: string | null, acceptedAt?: number | null
  ): FleetSchedulerLaunchResult {
    const binding = { executionRunId, sessionKey }
    let state
    try { state = session.runState(executionRunId) } catch {
      return { ...binding, status: 'unknown', reason: 'execution_state_unavailable' }
    }
    if (!state) return { ...binding, status: 'unknown', reason: 'execution_not_found' }
    if (state.runId !== executionRunId || (sessionKey && state.sessionKey && sessionKey !== state.sessionKey)) {
      return { ...binding, status: 'unknown', reason: 'binding_conflict' }
    }
    const status = statusForLifecycle(state.lifecycle)
    const identity = { executionRunId, sessionKey: state.sessionKey ?? sessionKey }
    if (status === 'unknown') return { ...identity, status, reason: 'execution_unknown' }
    if (status === 'running') {
      return acceptedAt === undefined ? { ...identity, status } : { ...identity, status: 'started', startedAt: acceptedAt }
    }
    return {
      ...identity,
      status,
      startedAt: state.admittedAt ?? null,
      ...(status === 'failed' ? { reason: fleetExecutionFailureReason(state.failureReason) } : {}),
      ...(state.settledAt !== null ? { endedAt: state.settledAt } : {})
    }
  }

  function recheckReceipt(receipt: FleetRuntimeLaunchReceipt): FleetSchedulerRecheckResult {
    if (!receipt.executionRunId) {
      return { status: 'unknown', reason: 'execution_not_recorded' }
    }
    return observeExecution(receipt.executionRunId, receipt.sessionKey)
  }

  async function recheckRun(run: ScheduleRun): Promise<FleetSchedulerRecheckResult> {
    const machineId = run.machineId
    if (machineId !== null && machineId !== localId) {
      const payload: Record<string, unknown> = {
        version: LAUNCH_VERSION,
        runId: run.id,
        scheduleId: run.scheduleId
      }
      if (run.scheduleRevision !== undefined) payload.scheduleRevision = run.scheduleRevision
      if (run.runId) payload.executionRunId = run.runId
      if (run.sessionKey) payload.sessionKey = run.sessionKey
      try {
        const raw = await deps.callPeer(machineId, { op: 'runtime.launch.recheck', payload })
        return parseExecutionResult(raw, 'recheck', run)
      } catch (error) {
        const code = error instanceof FleetRouterError ? error.code : 'recheck_failed'
        return { status: 'unknown', reason: `recheck_remote:${code}` }
      }
    }
    const receipt = findReceipt(run.id)
    if (receipt) return recheckReceipt(receipt)
    if (!run.runId) return { status: 'not_started', reason: 'execution_not_recorded' }
    return observeExecution(run.runId, run.sessionKey)
  }

  function stopOutcomeAfterRequest(
    executionRunId: string,
    sessionKey: string | null
  ): FleetSchedulerStopResult {
    const state = session.runState(executionRunId)
    const keyField = sessionKey !== null && sessionKey.length > 0 ? { sessionKey } : {}
    if (!state) {
      return { status: 'unknown', reason: 'execution_not_found', ...keyField, executionRunId }
    }
    const resolvedKey = state.sessionKey ?? sessionKey
    const resolvedKeyField = resolvedKey !== null && resolvedKey.length > 0 ? { sessionKey: resolvedKey } : {}
    if (!TERMINAL_LIFECYCLES.has(state.lifecycle)) {
      return {
        status: 'accepted',
        reason: state.stopState === 'requested' ? 'stop_requested' : 'stop_accepted',
        ...resolvedKeyField,
        executionRunId
      }
    }
    // Only a cancelled/interrupted execution is a confirmed stop. A run that completed or failed
    // naturally keeps its own terminal classification and is reconciled by recheck instead.
    if (state.lifecycle === 'cancelled' || state.lifecycle === 'interrupted') {
      return { status: 'stopped', ...resolvedKeyField, executionRunId }
    }
    return { status: 'not_running', reason: `execution_${state.lifecycle}`, ...resolvedKeyField, executionRunId }
  }

  async function stopReceipt(receipt: FleetRuntimeLaunchReceipt, reason?: string): Promise<FleetSchedulerStopResult> {
    if (!receipt.executionRunId) {
      return { status: 'unknown', reason: 'execution_not_recorded' }
    }
    const caller = launchCaller(receipt)
    try {
      const result = session.stopRun({
        runId: receipt.executionRunId,
        ...(reason !== undefined ? { reason } : {}),
        caller
      })
      const executionRunId = result.runId ?? receipt.executionRunId
      return stopOutcomeAfterRequest(executionRunId, result.sessionKey ?? receipt.sessionKey)
    } catch (error) {
      if (error instanceof FleetSessionError) {
        if (error.code === 'session_not_found') return { status: 'not_found', reason: error.code, sessionKey: receipt.sessionKey }
        if (error.code === 'invalid_request') return { status: 'not_running', reason: error.message, sessionKey: receipt.sessionKey }
        return { status: 'unknown', reason: error.code, sessionKey: receipt.sessionKey }
      }
      return { status: 'unknown', reason: 'stop_failed', sessionKey: receipt.sessionKey }
    }
  }

  async function stopRun(run: ScheduleRun, options: { reason?: string }): Promise<FleetSchedulerStopResult> {
    const machineId = run.machineId
    if (machineId !== null && machineId !== localId) {
      const payload: Record<string, unknown> = {
        version: LAUNCH_VERSION,
        runId: run.id,
        scheduleId: run.scheduleId
      }
      if (run.runId) payload.executionRunId = run.runId
      if (run.sessionKey) payload.sessionKey = run.sessionKey
      if (options.reason !== undefined) payload.reason = options.reason
      try {
        const raw = await deps.callPeer(machineId, { op: 'runtime.launch.stop', payload, unknownOnFailure: true })
        return parseStopResult(raw)
      } catch (error) {
        if (isFleetOutcomeUnknown(error)) return { status: 'unknown', reason: 'stop_outcome_unknown' }
        const code = error instanceof FleetRouterError ? error.code : 'stop_failed'
        if (code === 'run_not_found') return { status: 'not_found', reason: code }
        return { status: 'unknown', reason: `stop_remote:${code}` }
      }
    }
    const receipt = findReceipt(run.id)
    if (receipt) return await stopReceipt(receipt, options.reason)
    if (!run.runId) return { status: 'not_found', reason: 'execution_not_recorded' }
    const record = store.getScheduleRecord(run.scheduleId)
    const caller = {
      actor: actorForLaunch(run.trigger, run.origin),
      scope: 'local' as const,
      origin: run.origin,
      permissionMode: record?.permission.permissionCeiling ?? 'default',
      scheduleRunId: run.id
    }
    try {
      const result = session.stopRun({
        runId: run.runId,
        ...(options.reason !== undefined ? { reason: options.reason } : {}),
        caller
      })
      const executionRunId = result.runId ?? run.runId
      return stopOutcomeAfterRequest(executionRunId, result.sessionKey ?? run.sessionKey)
    } catch (error) {
      if (error instanceof FleetSessionError) {
        if (error.code === 'session_not_found') return { status: 'not_found', reason: error.code }
        if (error.code === 'invalid_request') return { status: 'not_running', reason: error.message }
        return { status: 'unknown', reason: error.code }
      }
      return { status: 'unknown', reason: 'stop_failed' }
    }
  }

  function requireReceiptForPeer(peer: FleetPeerIdentity, runId: string, scheduleId: string): FleetRuntimeLaunchReceipt {
    const receipt = readReceipt(db, runId)
    if (!receipt) throw new FleetRouterError('run_not_found', 'no local launch receipt for this run')
    if (receipt.issuerPeerId !== peer.id) {
      throw new FleetRouterError('issuer_not_authorized', 'run receipt belongs to another issuer')
    }
    if (receipt.scheduleId !== scheduleId) {
      throw new FleetRouterError('plan_missing', 'run receipt does not match the schedule')
    }
    return recoverReceipt(receipt)
  }

  async function handlePeerOp(peer: FleetPeerIdentity, op: string, payload: unknown): Promise<unknown> {
    if (op === 'runtime.launch.start') {
      const parsed = parseLaunchStartPayload(payload)
      const binding: LaunchBinding = {
        runId: parsed.runId,
        scheduleId: parsed.scheduleId,
        scheduleRevision: parsed.scheduleRevision,
        permissionMode: parsed.permissionMode,
        model: parsed.model,
        workspace: parsed.workspace,
        origin: parsed.origin,
        trigger: parsed.trigger,
        idempotencyId: parsed.idempotencyId,
        ...(parsed.claimProof ? { claimProof: parsed.claimProof } : {})
      }
      return await performLaunch(binding, peer.id)
    }
    if (op === 'runtime.launch.recheck') {
      const parsed = parseRecheckPayload(payload)
      const receipt = requireReceiptForPeer(peer, parsed.runId, parsed.scheduleId)
      if (parsed.executionRunId !== undefined && receipt.executionRunId !== null && receipt.executionRunId !== parsed.executionRunId) {
        throw new FleetRouterError('binding_conflict', 'recheck executionRunId does not match the launch receipt')
      }
      if (parsed.sessionKey !== undefined && receipt.sessionKey !== null && receipt.sessionKey !== parsed.sessionKey) {
        throw new FleetRouterError('binding_conflict', 'recheck sessionKey does not match the launch receipt')
      }
      return recheckReceipt(receipt)
    }
    if (op === 'runtime.launch.stop') {
      const parsed = parseStopPayload(payload)
      const receipt = requireReceiptForPeer(peer, parsed.runId, parsed.scheduleId)
      if (parsed.executionRunId !== undefined && receipt.executionRunId !== null && receipt.executionRunId !== parsed.executionRunId) {
        throw new FleetRouterError('binding_conflict', 'stop executionRunId does not match the launch receipt')
      }
      if (parsed.sessionKey !== undefined && receipt.sessionKey !== null && receipt.sessionKey !== parsed.sessionKey) {
        throw new FleetRouterError('binding_conflict', 'stop sessionKey does not match the launch receipt')
      }
      return await stopReceipt(receipt, parsed.reason)
    }
    throw new FleetRouterError('unknown_op', `unknown fleet runtime op: ${op}`)
  }
}

function parseExecutionResult(
  raw: unknown, operation: 'launch' | 'recheck', expected?: ScheduleRun
): FleetSchedulerLaunchResult {
  if (!isRecord(raw)) return { status: 'unknown', reason: `${operation}_reply_malformed` }
  const status = raw.status
  const sessionKey = safeText(raw.sessionKey, 512)
  const executionRunId = safeText(raw.executionRunId, 512)
  if ((expected?.sessionKey && sessionKey && expected.sessionKey !== sessionKey) ||
      (expected?.runId && executionRunId && expected.runId !== executionRunId)) {
    return { status: 'unknown', reason: 'binding_conflict' }
  }
  if (status === 'unknown' || (operation === 'recheck' && status === 'not_started')) {
    return {
      status,
      reason: status === 'not_started' ? 'execution_not_recorded' : `${operation}_unknown`,
      ...(sessionKey ? { sessionKey } : {}),
      ...(executionRunId ? { executionRunId } : {})
    }
  }
  if (status !== 'started' && status !== 'running' && status !== 'succeeded' && status !== 'failed' && status !== 'stopped') {
    return { status: 'unknown', reason: `${operation}_reply_unrecognized` }
  }
  if (!sessionKey || !executionRunId) return { status: 'unknown', reason: `${operation}_reply_malformed` }
  return {
    status,
    sessionKey,
    executionRunId,
    ...(typeof raw.startedAt === 'number' || raw.startedAt === null ? { startedAt: raw.startedAt } : {}),
    ...(typeof raw.endedAt === 'number' ? { endedAt: raw.endedAt } : {}),
    ...(status === 'failed' ? { reason: fleetExecutionFailureReason(raw.reason) } : {})
  }
}

function parseStopResult(raw: unknown): FleetSchedulerStopResult {
  if (!isRecord(raw)) return { status: 'unknown', reason: 'stop_reply_malformed' }
  const status = raw.status
  if (status !== 'stopped' && status !== 'accepted' && status !== 'not_running' && status !== 'not_found' && status !== 'unknown') {
    return { status: 'unknown', reason: 'stop_reply_unrecognized' }
  }
  return {
    status,
    ...(typeof raw.sessionKey === 'string' ? { sessionKey: raw.sessionKey } : {}),
    ...(typeof raw.executionRunId === 'string' ? { executionRunId: raw.executionRunId } : {}),
    ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {})
  }
}
