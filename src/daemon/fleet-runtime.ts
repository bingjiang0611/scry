import type Database from 'better-sqlite3'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import { LOCAL_USER_ACTOR } from '../host-runtime/orchestration/types'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { nextOccurrence, previousOccurrence, validateTrigger } from '../shared/fleet-clock'
import {
  type FleetNotification,
  type FleetNotificationSeverity,
  type FleetOrigin,
  type FleetPort,
  type FleetRequest,
  type FleetSchedulePage,
  type FleetScheduleRunPage,
  type Schedule,
  type ScheduleRun
} from '../shared/fleet'
import type { AgentCallerIdentity } from '../shared/session-messaging'
import {
  createDesktopAuthority,
  workspaceRefsForSchedule,
  type FleetCallerAuthority,
  type FleetCallerWorkspace,
  type FleetScheduleTarget,
  type FleetSessionTarget
} from './fleet-policy'
import { FleetMachineError, createFleetMachines, type FleetLocalMachineProbes, type FleetMachineRequest } from './fleet-machine'
import { createFleetClaims, type FleetClaims } from './fleet-claim'
import { createFleetStore, fleetOccurrenceId, FLEET_DEFAULT_GROUP_ID, type FleetStore } from './fleet-store'
import { hasLocalRunReceipt } from './fleet-store-receipts'
import { createFleetSync } from './fleet-sync'
import type { FleetSyncRunResult } from './fleet-sync-types'
import {
  createFleetSession,
  FleetSessionError,
  type FleetSession,
  type FleetSessionCaller,
  type FleetSessionCommitPort,
  type FleetSessionLiveRun
} from './fleet-session'
import {
  createFleetSchedulerCore,
  type FleetSchedulerCore
} from './fleet-scheduler-core'
import {
  createFleetService,
  type FleetService,
  type FleetServiceCaller,
  type FleetServiceStore
} from './fleet-service'
import {
  createFleetRouter,
  FleetRouterError,
  type FleetCallContext,
  type FleetRouter,
  type FleetSyncedPlan,
  type FleetTransport
} from './fleet-router'
import {
  createFleetLaunchController,
  type FleetLaunchController
} from './fleet-runtime-launch'
import {
  listFleetScheduleSessions,
  readFleetScheduleSession,
  type FleetScheduleSessionEntry
} from './fleet-runtime-sessions'
import type {
  FleetSchedulerClock,
  FleetSchedulerNotifySummary,
  FleetSchedulerTimer
} from './fleet-scheduler-ports'
import { workspaceKeyForCwd } from './workspace-key'

export interface FleetRuntimeExecutionDeps {
  sink: EventSink
  commit: FleetSessionCommitPort
  authorizeWorkspace: (cwd: string, scope: 'local' | 'remote') => string
  resolveRepository?: (repository: string) => string | Promise<string>
  verifyBranch?: (cwd: string, branch: string) => boolean | Promise<boolean>
  liveRun?: (runId: string) => FleetSessionLiveRun | undefined
  requestRunStop?: (runId: string) => boolean
  pump?: () => void
  workspaceKeyFor?: (cwd: string | null) => string
}

export interface FleetRuntimeCallers {
  desktop?: (input: { localId: string }) => Promise<FleetCallerAuthority | null> | FleetCallerAuthority | null
  iphone?: (input: { deviceId: string }) => Promise<FleetCallerAuthority | null> | FleetCallerAuthority | null
  mcp?: (input: { caller: AgentCallerIdentity }) => Promise<FleetCallerAuthority | null> | FleetCallerAuthority | null
}

export interface FleetRuntimeOptions {
  localId: string
  db: Database.Database
  transport: FleetTransport
  clock?: () => number
  groupId?: string
  /** Current approved stable voters (local plus paired); re-read for each new plan and group refresh. */
  voterIds: () => readonly string[]
  localProbes: FleetLocalMachineProbes
  execution: FleetRuntimeExecutionDeps
  callers?: FleetRuntimeCallers
  deliverNotification?: (notification: FleetNotification) => Promise<void> | void
  trustPeer?: (peerId: string) => { id: string; label: string | null } | null
  sync?: {
    intervalMs?: number
    batchSize?: number
    authorizePeer?: (peerId: string, groupId: string) => boolean
  }
  scheduler?: {
    timer?: FleetSchedulerTimer
    recheckIntervalMs?: number
    lateToleranceMs?: number
    claimRetryDelayMs?: number
  }
  claim?: { callTimeoutMs?: number }
  onError?: (error: unknown, context: string) => void
}

export interface FleetRuntime {
  readonly localId: string
  readonly groupId: string
  readonly desktopPort: FleetPort
  iphonePort(input: { deviceId: string }): FleetPort
  mcpPort(input: { caller: AgentCallerIdentity }): FleetPort
  notifyFromRun(caller: AgentCallerIdentity, summary: FleetSchedulerNotifySummary): Promise<FleetNotification | null>
  start(): Promise<void>
  stop(): Promise<void>
  sync(): Promise<FleetSyncRunResult>
  tick(): Promise<void>
}

const MAX_PAGE_SCAN = 100
const MAX_ID = 128
const VALID_SEVERITIES: readonly FleetNotificationSeverity[] = ['info', 'success', 'failure', 'warning']

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID && !value.includes('\0')
}

function peerActorFor(peerId: string): string {
  return /^[0-9a-f]{64}$/.test(peerId) ? `peer:${peerId}` : `peer:${sha256Hex(peerId)}`
}

function normalizeVoterIds(voters: readonly string[]): string[] {
  if (!Array.isArray(voters) || voters.length === 0 || voters.length > 64) throw new Error('fleet_runtime_invalid_voter_ids')
  const seen = new Set<string>()
  for (const id of voters) {
    if (!validId(id) || seen.has(id)) throw new Error('fleet_runtime_invalid_voter_ids')
    seen.add(id)
  }
  return [...voters].sort()
}

function assertConfig(options: FleetRuntimeOptions): void {
  if (!options || typeof options !== 'object') throw new Error('fleet_runtime_options_required')
  if (!validId(options.localId)) throw new Error('fleet_runtime_invalid_local_id')
  if (options.transport.localId !== options.localId) throw new Error('fleet_runtime_transport_local_id_mismatch')
  if (!options.db || typeof options.db.prepare !== 'function') throw new Error('fleet_runtime_db_required')
  if (!options.localProbes || typeof options.localProbes.observe !== 'function') throw new Error('fleet_runtime_probes_required')
  if (!options.execution || typeof options.execution.authorizeWorkspace !== 'function' || !options.execution.sink || !options.execution.commit) {
    throw new Error('fleet_runtime_execution_required')
  }
  if (typeof options.voterIds !== 'function') throw new Error('fleet_runtime_invalid_voter_ids')
  const groupId = options.groupId ?? FLEET_DEFAULT_GROUP_ID
  if (!validId(groupId)) throw new Error('fleet_runtime_invalid_group_id')
}

export function createFleetRuntime(options: FleetRuntimeOptions): FleetRuntime {
  assertConfig(options)
  const localId = options.localId
  const groupId = options.groupId ?? FLEET_DEFAULT_GROUP_ID
  const clock = options.clock ?? Date.now
  const report = options.onError ?? ((error: unknown, context: string) => {
    const message = error instanceof Error ? error.message : String(error)
    console.warn(`[fleet-runtime:${localId}] ${context}: ${message}`)
  })
  const db = options.db
  const transport = options.transport
  const execution = options.execution

  const store: FleetStore = createFleetStore(db, localId, { clock, defaultGroupId: groupId })

  function readApprovedVoterIds(): string[] {
    const voters = normalizeVoterIds(options.voterIds())
    if (!voters.includes(localId)) throw new Error('fleet_runtime_local_not_voter')
    return voters
  }

  function currentVoterIds(): string[] {
    const voters = readApprovedVoterIds()
    syncGroupVoters(store, groupId, voters, localId)
    return voters
  }
  currentVoterIds()

  function refreshVotersForSync(): void {
    try {
      currentVoterIds()
    } catch (error) {
      report(error, 'voters.refresh')
      throw error
    }
  }

  let router: FleetRouter | undefined
  const moduleTransport = {
    localId,
    peers: () => transport.peers(),
    call: (peerId: string, request: unknown): Promise<unknown> => {
      if (!router) return Promise.reject(new Error('fleet_runtime_router_not_ready'))
      const op = isRecord(request) && typeof request.op === 'string' ? request.op : null
      if (!op) return Promise.reject(new Error('fleet_module_op_missing'))
      return router.callPeer(peerId, { op, payload: request })
    }
  }

  const claims: FleetClaims = createFleetClaims({
    db,
    transport: moduleTransport,
    now: clock,
    ...(options.claim?.callTimeoutMs !== undefined ? { callTimeoutMs: options.claim.callTimeoutMs } : {})
  })
  const syncModule = createFleetSync({
    store,
    transport: moduleTransport,
    clock,
    ...(options.sync?.batchSize !== undefined ? { batchSize: options.sync.batchSize } : {}),
    ...(options.sync?.authorizePeer !== undefined ? { authorizePeer: options.sync.authorizePeer } : {})
  })
  const machines = createFleetMachines({
    transport: moduleTransport,
    local: options.localProbes,
    now: clock
  })
  const fleetSession: FleetSession = createFleetSession({
    sink: execution.sink,
    machineId: localId,
    commit: execution.commit,
    authorizeWorkspace: execution.authorizeWorkspace,
    ...(execution.resolveRepository !== undefined ? { resolveRepository: execution.resolveRepository } : {}),
    ...(execution.verifyBranch !== undefined ? { verifyBranch: execution.verifyBranch } : {}),
    ...(execution.liveRun !== undefined ? { liveRun: execution.liveRun } : {}),
    ...(execution.requestRunStop !== undefined ? { requestRunStop: execution.requestRunStop } : {}),
    ...(execution.pump !== undefined ? { pump: execution.pump } : {}),
    ...(execution.workspaceKeyFor !== undefined ? { workspaceKeyFor: execution.workspaceKeyFor } : {}),
    now: clock
  })

  const launchController: FleetLaunchController = createFleetLaunchController({
    localId,
    db,
    clock,
    store,
    session: fleetSession,
    localProbes: options.localProbes,
    authorizeWorkspace: execution.authorizeWorkspace,
    ...(execution.verifyBranch !== undefined ? { verifyBranch: execution.verifyBranch } : {}),
    groupId,
    callPeer: (peerId, request) => {
      if (!router) return Promise.reject(new FleetRouterError('transport_failed', 'fleet runtime is not ready'))
      return router.callPeer(peerId, request)
    },
    claimStatus: (occurrenceId) => claims.status(occurrenceId),
    onError: report
  })

  function makeSchedulerClock(): FleetSchedulerClock {
    return {
      now: clock,
      nextOccurrence: (trigger, afterMs) => nextOccurrence(trigger, afterMs),
      previousOccurrence: (trigger, atMs) => previousOccurrence(trigger, atMs),
      validateTrigger: (trigger) => validateTrigger(trigger)
    }
  }
  const schedulerClock = makeSchedulerClock()
  const schedulerCore: FleetSchedulerCore = createFleetSchedulerCore({
    store,
    clock: schedulerClock,
    machines: { select: (input) => machines.select(input) },
    launch: launchController,
    runAuthority(run) {
      // An unbound starting row names an attempt. A definite refusal can move that same run to another target.
      const candidateOnly = run.status === 'starting' && run.runId === null && run.sessionKey === null && run.startedAt === null
      const receipt = run.machineId === null || run.machineId === localId || candidateOnly
        ? launchController.findReceipt(run.id)
        : null
      if (receipt) {
        if (
          receipt.scheduleId !== run.scheduleId || receipt.scheduleRevision !== run.scheduleRevision ||
          receipt.trigger !== run.trigger || canonicalJson(receipt.origin) !== canonicalJson(run.origin) ||
          (run.origin.kind === 'user' && run.origin.machineId !== undefined && run.origin.machineId !== receipt.issuerPeerId) ||
          (candidateOnly && store.getRunRecord(run.id)?.updatedByMachine !== receipt.issuerPeerId) ||
          (run.runId !== null && run.runId !== receipt.executionRunId) ||
          (run.sessionKey !== null && run.sessionKey !== receipt.sessionKey)
        ) return { kind: 'observer' }
        if (receipt.status === 'started' && receipt.executionRunId && receipt.sessionKey && receipt.startedAt !== null) {
          return {
            kind: 'executor', machineId: localId, model: receipt.model,
            executionRunId: receipt.executionRunId, sessionKey: receipt.sessionKey, startedAt: receipt.startedAt
          }
        }
        if (run.status === 'pending') return { kind: 'observer' }
      }
      if (run.trigger === 'manual') {
        return hasLocalRunReceipt(db, run.clientRequestId, run.id) ? { kind: 'issuer' } : { kind: 'observer' }
      }
      const state = claims.status(run.id)?.state
      return state?.executorId === localId &&
        (state.phase === 'starting' || state.phase === 'started' || state.phase === 'completed')
        ? { kind: 'issuer' } : { kind: 'observer' }
    },
    claim: claims,
    ...(options.scheduler?.timer !== undefined ? { timer: options.scheduler.timer } : {}),
    ...(options.deliverNotification !== undefined ? { deliverNotification: options.deliverNotification } : {}),
    ...(options.scheduler?.recheckIntervalMs !== undefined ? { recheckIntervalMs: options.scheduler.recheckIntervalMs } : {}),
    ...(options.scheduler?.lateToleranceMs !== undefined ? { lateToleranceMs: options.scheduler.lateToleranceMs } : {}),
    ...(options.scheduler?.claimRetryDelayMs !== undefined ? { claimRetryDelayMs: options.scheduler.claimRetryDelayMs } : {}),
    onError: report
  })

  const serviceStore: FleetServiceStore = {
    getSchedule: (scheduleId) => store.getSchedule(scheduleId),
    getScheduleRecord: (scheduleId) => store.getScheduleRecord(scheduleId),
    listSchedules: (query) => store.listSchedules(query),
    createSchedule: (input) => {
      // Reconcile the group first; the store snapshots authorized members after the receipt check.
      currentVoterIds()
      return store.createSchedule({ ...input, groupId })
    },
    updateSchedule: (input) => store.updateSchedule(input),
    deleteSchedule: (input) => store.deleteSchedule(input),
    completeSchedule: (input) => store.completeSchedule(input),
    getRun: (runId) => store.getRun(runId),
    listRuns: (query) => store.listRuns(query),
    listNotifications: (query) => store.listNotifications(query),
    markNotificationsRead: (ids, readOptions) => store.markNotificationsRead(ids, readOptions)
  }
  const service: FleetService = createFleetService({
    store: serviceStore,
    clock: schedulerClock,
    scheduler: {
      triggerManualRun: (input) => schedulerCore.triggerManualRun(input),
      stopRun: (input) => schedulerCore.stopRun(input)
    }
  })

  function allRuns(): ScheduleRun[] {
    const runs: ScheduleRun[] = []
    let cursor: string | undefined
    for (let page = 0; page < MAX_PAGE_SCAN; page += 1) {
      const result: FleetScheduleRunPage = store.listRuns(cursor === undefined ? { limit: 100 } : { limit: 100, cursor })
      runs.push(...result.runs)
      if (result.nextCursor === null) break
      cursor = result.nextCursor
    }
    return runs
  }

  function allActiveSchedules(): Schedule[] {
    const schedules: Schedule[] = []
    let cursor: string | undefined
    for (let page = 0; page < MAX_PAGE_SCAN; page += 1) {
      const result: FleetSchedulePage = store.listSchedules(cursor === undefined ? { state: 'active', limit: 100 } : { state: 'active', limit: 100, cursor })
      schedules.push(...result.schedules)
      if (result.nextCursor === null) break
      cursor = result.nextCursor
    }
    return schedules
  }

  async function prepareClaimPlans(): Promise<void> {
    for (const schedule of allActiveSchedules()) {
      if (schedule.nextRunAt === null) continue
      const record = store.getScheduleRecord(schedule.id)
      if (!record || record.deletedAt !== null) continue
      if (record.permission.voterIds.length === 0) continue
      const occurrenceId = fleetOccurrenceId(schedule.id, schedule.nextRunAt)
      try {
        claims.registerPlan({
          occurrenceId,
          mode: schedule.strict ? 'strict' : 'available',
          voterIds: record.permission.voterIds
        })
      } catch (error) {
        report(error, `claim.prepare:${schedule.id}`)
      }
    }
  }

  function localPlan(scheduleId: string): FleetSyncedPlan | null {
    const record = store.getScheduleRecord(scheduleId)
    if (!record || record.deletedAt !== null) return null
    return {
      id: record.schedule.id,
      revision: record.schedule.revision,
      state: record.schedule.state,
      workspace: record.schedule.workspace,
      schedule: record.schedule,
      complete: true,
      syncedAt: record.schedule.updatedAt,
      sourceMachineId: record.sourceMachineId
    }
  }

  function lookupSchedule(scheduleId: string): FleetScheduleTarget | null {
    const record = store.getScheduleRecord(scheduleId)
    if (!record) return null
    return { workspaceRefs: workspaceRefsForSchedule(record.schedule.workspace) }
  }

  function lookupSession(sessionKey: string): FleetSessionTarget | null {
    const run = store.getRunBySessionKey(sessionKey)
    const receipt = run ? null : launchController.receipts().find((candidate) => candidate.sessionKey === sessionKey)
    const session = execution.sink.getSession(sessionKey)
    if (!run && !receipt && !session) return null
    const machineId = run ? (run.machineId ?? (session ? localId : null)) : localId
    const cwd = session?.cwd ?? null
    const keyFor = execution.workspaceKeyFor ?? workspaceKeyForCwd
    return {
      machineId,
      cwd,
      ...(cwd ? { workspaceKey: keyFor(cwd) } : {}),
      ...(run ? { scheduleId: run.scheduleId, runId: run.id } : receipt ? { scheduleId: receipt.scheduleId, runId: receipt.runId } : {})
    }
  }

  function lookupNotification(id: string): { scheduleId: string | null; runId: string | null; sessionKey: string | null } | null {
    const notification = store.getNotification(id)
    return notification
      ? { scheduleId: notification.scheduleId, runId: notification.runId, sessionKey: notification.sessionKey }
      : null
  }

  async function resolveSessionMachine(sessionKey: string): Promise<string | null> {
    const run = store.getRunBySessionKey(sessionKey)
    if (run) return run.machineId ?? localId
    const receipt = launchController.receipts().find((candidate) => candidate.sessionKey === sessionKey)
    if (receipt) return localId
    return execution.sink.getSession(sessionKey) ? localId : null
  }

  function scheduleSessionEntries(): FleetScheduleSessionEntry[] {
    const entries: FleetScheduleSessionEntry[] = []
    for (const run of allRuns()) {
      if (!run.sessionKey) continue
      const localSession = execution.sink.getSession(run.sessionKey)
      const schedule = store.getSchedule(run.scheduleId)
      const active = run.status === 'starting' || run.status === 'running'
      entries.push({
        sessionKey: run.sessionKey,
        scheduleId: run.scheduleId,
        runId: run.id,
        machineId: run.machineId ?? (localSession ? localId : null),
        activeRunId: localSession?.activeRunId ?? (active ? run.runId : null),
        title: localSession?.title ?? schedule?.name ?? null,
        provider: localSession?.provider ?? run.model?.provider ?? null,
        cwd: localSession?.cwd ?? null,
        lastRunOutcome: outcomeText(localSession?.lastRunOutcome),
        pendingQuestions: localSession?.pendingQuestions ?? 0,
        revSeq: localSession?.revSeq ?? 0,
        ts: Math.max(run.startedAt ?? 0, run.endedAt ?? 0, run.createdAt, run.scheduledFor)
      })
    }
    for (const receipt of launchController.receipts()) {
      if (!receipt.sessionKey || !receipt.executionRunId) continue
      const localSession = execution.sink.getSession(receipt.sessionKey)
      if (!localSession) continue
      const schedule = store.getSchedule(receipt.scheduleId)
      entries.push({
        sessionKey: receipt.sessionKey,
        scheduleId: receipt.scheduleId,
        runId: receipt.runId,
        machineId: localId,
        activeRunId: localSession.activeRunId,
        title: localSession.title ?? schedule?.name ?? null,
        provider: localSession.provider ?? receipt.model.provider,
        cwd: localSession.cwd,
        lastRunOutcome: outcomeText(localSession.lastRunOutcome),
        pendingQuestions: localSession.pendingQuestions,
        revSeq: localSession.revSeq,
        ts: Math.max(localSession.ts, receipt.startedAt ?? receipt.createdAt)
      })
    }
    return entries
  }

  function isScheduleSession(sessionKey: string): boolean {
    if (store.getRunBySessionKey(sessionKey) !== null) return true
    if (launchController.receipts().some((receipt) => receipt.sessionKey === sessionKey)) return true
    return false
  }

  async function resolveForwardedWorkspace(workspace: FleetCallerWorkspace): Promise<{ cwd: string; key: string } | null> {
    const keyFor = execution.workspaceKeyFor ?? workspaceKeyForCwd
    try {
      if (workspace.repository !== undefined) {
        if (execution.resolveRepository === undefined) return null
        const resolved = await execution.resolveRepository(workspace.repository)
        const cwd = execution.authorizeWorkspace(resolved, 'remote')
        return { cwd, key: keyFor(cwd) }
      }
      const cwd = execution.authorizeWorkspace(workspace.cwd, 'remote')
      return { cwd, key: keyFor(cwd) }
    } catch { return null }
  }

  async function mcpSessionCaller(authority: FleetCallerAuthority, context: FleetCallContext): Promise<FleetSessionCaller> {
    const agent = authority.agent
    if (!agent) throw new FleetSessionError('target_not_allowed', 'MCP caller identity is missing')
    const base = {
      origin: authority.origin,
      permissionMode: authority.permissionMode ?? 'default',
      agent,
      ...(authority.origin.kind === 'schedule' ? { scheduleRunId: authority.origin.runId } : {})
    } satisfies Partial<FleetSessionCaller>
    if (context.source === 'peer') {
      if (!context.peerId) throw new FleetSessionError('target_not_allowed', 'forwarded caller has no peer identity')
      if (!authority.workspace) throw new FleetSessionError('target_not_allowed', 'forwarded agent caller has no workspace')
      const resolved = await resolveForwardedWorkspace(authority.workspace)
      if (!resolved) {
        throw new FleetSessionError('target_workspace_mismatch', 'forwarded agent workspace is not available on this machine')
      }
      return {
        ...base,
        actor: peerActorFor(context.peerId),
        scope: 'remote',
        workspaceCwd: resolved.cwd
      }
    }
    return {
      ...base,
      actor: LOCAL_USER_ACTOR,
      scope: 'local',
      ...(authority.workspace ? { workspaceCwd: authority.workspace.cwd } : {})
    }
  }

  function userSessionCaller(authority: FleetCallerAuthority, context: FleetCallContext): FleetSessionCaller {
    const base = {
      origin: authority.origin,
      permissionMode: authority.permissionMode ?? 'default',
      ...(authority.workspace ? { workspaceCwd: authority.workspace.cwd } : {})
    }
    if (context.source === 'peer') {
      if (!context.peerId) throw new FleetSessionError('target_not_allowed', 'forwarded caller has no peer identity')
      return { ...base, actor: peerActorFor(context.peerId), scope: 'remote' }
    }
    return { ...base, actor: LOCAL_USER_ACTOR, scope: 'local' }
  }

  async function handleSessionRequest(request: FleetRequest, context: FleetCallContext): Promise<unknown> {
    const authority = context.authority
    if (authority.surface === 'mcp') {
      return await fleetSession.request(request, await mcpSessionCaller(authority, context))
    }
    if (request.op === 'session.list') {
      if (request.machineId !== undefined && request.machineId !== localId) {
        throw new FleetSessionError('machine_mismatch', '会话列表请求不属于当前机器')
      }
      const entries = scheduleSessionEntries().filter(
        (entry) => request.machineId === undefined || (entry.machineId ?? localId) === request.machineId
      )
      return listFleetScheduleSessions(request, entries, execution.sink, localId)
    }
    if (request.op === 'session.read') {
      if (request.machineId !== undefined && request.machineId !== localId) {
        throw new FleetSessionError('machine_mismatch', '会话读取请求不属于当前机器')
      }
      if (!isScheduleSession(request.sessionKey)) {
        throw new FleetSessionError('session_not_found', '目标会话不是定时任务关联会话')
      }
      if (!execution.sink.getSession(request.sessionKey)) {
        throw new FleetSessionError('session_not_found', '目标会话不在当前机器')
      }
      return readFleetScheduleSession(request, {
        machineId: localId,
        db: execution.sink.handle.db,
        sink: execution.sink,
        commit: execution.commit
      })
    }
    return await fleetSession.request(request, userSessionCaller(authority, context))
  }

  async function handleSchedulerRequest(request: FleetRequest, context: FleetCallContext): Promise<unknown> {
    if (context.source === 'peer' && request.op.startsWith('schedule.')) {
      throw new FleetRouterError('forbidden', 'remote schedule RPC is not supported; cross-machine execution uses the runtime launch RPC')
    }
    const caller: FleetServiceCaller = {
      origin: context.origin,
      ...(context.authority.deviceId === undefined ? {} : { deviceId: context.authority.deviceId }),
      permissionCeiling: context.authority.permissionMode ?? 'default'
    }
    return await service.request(request, caller)
  }

  function isMachineRequest(request: FleetRequest): request is FleetMachineRequest {
    return request.op.startsWith('machine.')
  }

  async function handleMachineRequest(request: FleetRequest): Promise<unknown> {
    if (!isMachineRequest(request)) throw new FleetMachineError('invalid_request', 'not a machine request')
    return await machines.request(request)
  }

  router = createFleetRouter({
    transport,
    machines: {
      handle: async (request) => await handleMachineRequest(request),
      handlePeer: async (peer, request) => await machines.handle(peer.id, request)
    },
    sync: {
      handlePeer: async (peer, request) => {
        refreshVotersForSync()
        const result = await syncModule.handle(peer.id, request)
        try {
          await prepareClaimPlans()
        } catch (error) {
          report(error, 'claim.prepare')
        }
        return result
      }
    },
    quorum: {
      handlePeer: async (peer, request) => {
        try {
          await prepareClaimPlans()
        } catch (error) {
          report(error, 'claim.prepare')
        }
        return await claims.handle(peer.id, request)
      },
      executionRight: async () => null
    },
    runtime: {
      handlePeer: async (peer, op, payload) => await launchController.handlePeer(peer, op, payload)
    },
    plans: { localPlan: async (scheduleId) => localPlan(scheduleId) },
    scheduler: { handle: async (request, context) => await handleSchedulerRequest(request, context) },
    executor: { handle: async (request, context) => await handleSessionRequest(request, context) },
    lookupSession: async (sessionKey) => lookupSession(sessionKey),
    lookupSchedule: async (scheduleId) => lookupSchedule(scheduleId),
    lookupNotification: async (id) => lookupNotification(id),
    resolveSessionMachine: async (sessionKey) => await resolveSessionMachine(sessionKey),
    mapForwardedWorkspace: async (workspace) => {
      const mapped = await resolveForwardedWorkspace(workspace)
      return mapped ? { ...workspace, cwd: mapped.cwd, key: mapped.key } : null
    },
    ...(options.trustPeer !== undefined ? { trustPeer: (peerId) => options.trustPeer!(peerId) } : {}),
    now: clock
  })
  const activeRouter: FleetRouter = router

  async function resolveDesktopAuthority(): Promise<FleetCallerAuthority | null> {
    if (options.callers?.desktop) return await options.callers.desktop({ localId })
    return createDesktopAuthority({ machineId: localId })
  }

  const desktopPort = activeRouter.portFor({ resolve: async () => await resolveDesktopAuthority() })

  function iphonePort(input: { deviceId: string }): FleetPort {
    const deviceId = typeof input?.deviceId === 'string' ? input.deviceId : ''
    return activeRouter.portFor({
      resolve: async () => {
        if (!validId(deviceId)) return null
        if (!options.callers?.iphone) return null
        const authority = await options.callers.iphone({ deviceId })
        return authority && authority.surface === 'iphone' ? authority : null
      }
    })
  }

  function mcpPort(input: { caller: AgentCallerIdentity }): FleetPort {
    const caller = input?.caller
    return activeRouter.portFor({
      resolve: async () => {
        if (!caller || !isRecord(caller)) return null
        if (!options.callers?.mcp) return null
        const authority = await options.callers.mcp({ caller })
        return authority && authority.surface === 'mcp' ? authority : null
      }
    })
  }

  async function notifyFromRun(
    caller: AgentCallerIdentity,
    summary: FleetSchedulerNotifySummary
  ): Promise<FleetNotification | null> {
    if (!caller || !isRecord(caller) || !validId(caller.sessionKey) || !validId(caller.runId)) {
      throw new FleetRouterError('invalid_request', 'trusted MCP caller identity is required')
    }
    if (!options.callers?.mcp) throw new FleetRouterError('unauthorized', 'MCP caller resolver is not configured')
    const authority = await options.callers.mcp({ caller })
    if (!authority || authority.surface !== 'mcp' || !authority.agent) {
      throw new FleetRouterError('unauthorized', 'MCP caller is not active')
    }
    if (authority.agent.sessionKey !== caller.sessionKey || authority.agent.runId !== caller.runId) {
      throw new FleetRouterError('forbidden', 'MCP caller identity does not match the resolved caller')
    }
    if (!isRecord(summary) || !onlySummaryKeys(summary)) {
      throw new FleetRouterError('invalid_request', 'notification summary is malformed')
    }
    if (typeof summary.body !== 'string' || summary.body.length === 0 || summary.body.length > 32_768 || summary.body.includes('\0')) {
      throw new FleetRouterError('invalid_request', 'notification body is invalid')
    }
    let title: string | undefined
    if (summary.title !== undefined) {
      if (typeof summary.title !== 'string' || summary.title.length === 0 || summary.title.length > 500 || summary.title.includes('\0')) {
        throw new FleetRouterError('invalid_request', 'notification title is invalid')
      }
      title = summary.title
    }
    let severity: FleetNotificationSeverity | undefined
    if (summary.severity !== undefined) {
      if (!VALID_SEVERITIES.includes(summary.severity)) throw new FleetRouterError('invalid_request', 'notification severity is invalid')
      severity = summary.severity
    }
    const request = {
      body: summary.body,
      ...(title !== undefined ? { title } : {}),
      ...(severity !== undefined ? { severity } : {})
    }
    const direct = await schedulerCore.notifyFromRun(caller.runId, request)
    if (direct !== null) return direct
    // A run launched here may precede the schedule row's replication: pull once, then let the
    // scheduler apply the same policy and idempotency checks against the synced run.
    const receipt = launchController.findReceiptByExecutionRunId(caller.runId)
    if (!receipt || receipt.sessionKey !== caller.sessionKey) return null
    // If the row is already here and bound to this execution run, the null above was a policy or
    // channel decision, not replication lag.
    if (store.getRun(receipt.runId)?.runId === caller.runId) return null
    try {
      await syncNow()
    } catch {
      return null
    }
    return await schedulerCore.notifyFromRun(caller.runId, request)
  }

  let running = false
  let syncTimer: ReturnType<typeof setTimeout> | undefined
  const syncIntervalMs = Math.max(10, options.sync?.intervalMs ?? 2000)

  async function syncNow(): Promise<FleetSyncRunResult> {
    refreshVotersForSync()
    const result = await syncModule.sync()
    try {
      await prepareClaimPlans()
    } catch (error) {
      report(error, 'claim.prepare')
    }
    return result
  }

  function armSync(): void {
    if (!running) return
    if (syncTimer !== undefined) clearTimeout(syncTimer)
    syncTimer = setTimeout(() => {
      syncTimer = undefined
      void (async () => {
        try {
          await syncNow()
        } catch (error) {
          report(error, 'sync')
        } finally {
          armSync()
        }
      })()
    }, syncIntervalMs)
    ;(syncTimer as { unref?: () => void }).unref?.()
  }

  async function start(): Promise<void> {
    if (running) return
    running = true
    try {
      await prepareClaimPlans()
    } catch (error) {
      report(error, 'claim.prepare')
    }
    await schedulerCore.start()
    try {
      await syncNow()
    } catch (error) {
      report(error, 'sync')
    }
    armSync()
  }

  async function stop(): Promise<void> {
    running = false
    if (syncTimer !== undefined) {
      clearTimeout(syncTimer)
      syncTimer = undefined
    }
    await schedulerCore.stop()
    try {
      activeRouter.close()
    } catch (error) {
      report(error, 'close')
    }
  }

  return {
    localId,
    groupId,
    desktopPort,
    iphonePort,
    mcpPort,
    notifyFromRun,
    start,
    stop,
    sync: (): Promise<FleetSyncRunResult> => syncNow(),
    tick: (): Promise<void> => schedulerCore.tick()
  }
}

function outcomeText(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  if (isRecord(value) && typeof value.value === 'string') return value.value
  return JSON.stringify(value)
}

function onlySummaryKeys(value: Record<string, unknown>): boolean {
  return Object.keys(value).every((key) => key === 'body' || key === 'title' || key === 'severity')
}

function syncGroupVoters(
  store: FleetStore,
  groupId: string,
  voterIds: readonly string[],
  localId: string
): void {
  const origin: FleetOrigin = { kind: 'user', surface: 'desktop', machineId: localId }
  const desired = new Set(voterIds)
  const existing = store.getGroup(groupId)
  if (!existing) {
    store.createGroup({ id: groupId, label: groupId, origin, members: [...voterIds] })
    return
  }
  for (const member of existing.members) {
    if (member.machineId === localId || !member.authorized || desired.has(member.machineId)) continue
    store.setGroupMember(groupId, member.machineId, false, { origin })
  }
  for (const machineId of voterIds) {
    if (store.isGroupMember(groupId, machineId)) continue
    store.setGroupMember(groupId, machineId, true, { origin })
  }
}
