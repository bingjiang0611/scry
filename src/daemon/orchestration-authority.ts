import type { BackgroundServiceOrchestrationStatus } from '../shared/background-service'
import { maybeStartOrchestrationMaintenance } from './orchestration-maintenance'
import { createOutboxGate } from './orchestration-outbox-gate'
import { recordSessionLineage } from './orchestration-lineage'
import { runDeferredLegacyImport } from './orchestration-deferred-import'
import { recordSessionMetadata } from './orchestration-session-metadata'
import { executeDelegationCreateEffect } from './session-delegation'
import { createTransportHandlers } from './orchestration-transport-handlers'
import { observeAuthorityNativeTranscript } from './orchestration-native-transcript'
import type { ConversationStore } from '../main/conversation-store'
import type { NativeTranscriptRun } from '../main/bootstrap/run-host'
import type { Evidence } from '../shared/turn-record'
import type { OrchestrationAuthorityHooks } from '../main/remote/orchestration-seam'
import { RemoteInteractionError } from '../main/remote/remote-interaction-broker'
import type { RunRegistry, RunRegistryControl, RunRegistryState } from '../main/run-registry'
import { recordOrchestrationCommitTiming } from '../main/run-stage-timing'
import { AuthorityEngine } from '../host-runtime/orchestration/authority-engine'
import { createConversationOrdinalResolver } from '../host-runtime/orchestration/conversation-ordinal-lookup'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { lookupBoundSessionKey } from '../host-runtime/orchestration/native-session-bindings'
import { readBoundNativeSession } from '../host-runtime/orchestration/provider-session-records'
import { sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { isProjectFollowup } from '../host-runtime/orchestration/run-metadata'
import { observePiTaskStatus } from '../main/pi-task-status-store'
import { isPeerActor, OrchestrationStoreError } from '../host-runtime/orchestration/types'
import type { LegacyLedgerPlan } from '../host-runtime/orchestration/legacy-import'
import { createAuthorityLedgerStore } from './orchestration-authority-ledger'
import { runAuthorityStartupSequence } from './orchestration-authority-startup'
import {
  buildAuthorityStatus,
  createAuthoritySubscribeHub,
  handleAuthorityRunProgress,
  type AppHint,
  type AuthoritySubscribeRuntimeDeps
} from './orchestration-authority-subscribe'
import { AuthorityMcpTrustGate, isTrustGatedProvider, type AuthorityTrustBaselineLoad, type AuthorityTrustBaselineStore, type TrustPreparation } from './orchestration-trust-gate'
import { createRunTranscriptWrites, observeNativeRunTranscript } from './orchestration-run-transcript'
import { createAuthorityRunTerminalHandler, terminalRecordedSequence } from './orchestration-run-terminal'
import { createQuotaFailureHook } from './usage-limit-capture'
import { restartNoteForRun } from './restart-background-note'
import type { UsageLimitScheduler } from './usage-limit-scheduler'
import type { ProviderId } from '../shared/provider'
import type { SubscribeHub } from '../host-runtime/orchestration/subscribe-hub'
import type { SessionAttentionSnapshot } from '../shared/session-attention'
import type { SubscribeResponse, SubscribeRequest } from '../shared/orchestration-subscribe'
import {
  parseOrchestrationFullfsync,
  parsePendingTtlMs
} from '../host-runtime/orchestration/mode'
import type { RecoverOrchestrationSummary } from '../host-runtime/orchestration/recovery'
import { parseIntentRouting } from '../host-runtime/orchestration/intent-routing'
import { createRecorderEvidenceFinder } from '../host-runtime/orchestration/recorder-evidence'
import { ledgerLifecycleFor } from './orchestration-intent-status'
import { isTerminalRunLifecycle } from '../host-runtime/orchestration/run-transitions'
import {
  recheckDelegationWakeBeforeDispatch,
  syncDelegationDeliveries,
  syncDelegationDeliveriesForRun
} from './session-delegation-delivery'
import { TERMINAL_RUN_LIFECYCLES } from '../host-runtime/orchestration/run-transitions'
import { DELEGATION_WAKE_PREFIX, parseRefKey } from './session-delegation-model'
import { isAgentWake, verifiedWakePrompt } from './agent-wake'
import { sessionQueueBlocksDispatch } from './orchestration-dispatch-queue'
import { recheckDelegatedRunBeforeDispatch } from '../host-runtime/orchestration/orchestrator-session-delegation'
import { createRunIdMappings } from './orchestration-canonical-run-ids'
import { warmShellEnv } from '../main/claude-locate'

const DEFAULT_DEFERRED_IMPORT_THRESHOLD = 2_000

/** Progress details are JSON markers; only exact question events affect delegation delivery. */
function questionProgressDetail(detail: string): { event: string; questionId: string } | undefined {
  try {
    const { event, questionId } = JSON.parse(detail) as { event?: unknown; questionId?: unknown }
    if ((event === 'question_opened' || event === 'question_answered' || event === 'question_closed') &&
        typeof questionId === 'string') return { event, questionId }
  } catch {
    return undefined
  }
}

export interface DaemonOrchestrationAuthority {
  readonly fullfsync: boolean
  readonly checkpointFullfsync: boolean
  readonly sink: EventSink
  readonly engine: AuthorityEngine
  readonly hooks: OrchestrationAuthorityHooks
  readonly recovery: RecoverOrchestrationSummary
  readonly importComplete: Promise<void>
  readonly subscribeHub: SubscribeHub
  createSubscribeHandler(deps: AuthoritySubscribeRuntimeDeps): (peer: string, request: SubscribeRequest, signal?: AbortSignal) => Promise<SubscribeResponse>
  recordSessionLineage(input: Parameters<NonNullable<OrchestrationAuthorityHooks['recordSessionLineage']>>[0]): { status: 'recorded' | 'unavailable'; reason?: string }
  recordSessionMetadata(input: Parameters<NonNullable<OrchestrationAuthorityHooks['recordSessionMetadata']>>[0]): { status: 'recorded' | 'unavailable'; reason?: string }
  prepareTrustGate(
    runId: string,
    provider: string | null | undefined,
    cwd: string | null | undefined,
    options?: TrustPreparation & {
      wakeParent?: { provider: string; cwd: string }
      authorizationRunId?: string
    }
  ): void | (() => void)
  publishHint(event: AppHint): void
  observeNativeTranscript(homeDir: string, run: NativeTranscriptRun): ReturnType<typeof observeNativeRunTranscript> | undefined
  startImport(): void
  status(): BackgroundServiceOrchestrationStatus
  close(): Promise<void>
}

export interface AttachDaemonOrchestrationAuthorityOptions<
  State extends RunRegistryState = RunRegistryState,
  Control extends RunRegistryControl = RunRegistryControl
> {
  userDataDir: string
  env: NodeJS.ProcessEnv
  conversationStore: () => ConversationStore
  runs: RunRegistry<State, Control>
  requestRunStop: (runId: string) => boolean
  log: (line: string) => void
  beforeCommitHook?: () => void
  deferredImportThreshold?: number
  pauseDeferredImport?: Promise<void>
  attentionSnapshot?: () => SessionAttentionSnapshot
  /** Retention timer; `null` disables it. */ maintenanceIntervalMs?: number | null
  /** C4: quotas and restart notes are recorded only when set. */ usageLimits?: UsageLimitScheduler
  /** D1: a session's queued entries drain through the dispatcher, so a terminal head wakes it. */
  pumpDispatcher?: () => void
}

export async function attachDaemonOrchestrationAuthority<
  State extends RunRegistryState,
  Control extends RunRegistryControl
>(
  options: AttachDaemonOrchestrationAuthorityOptions<State, Control>
): Promise<DaemonOrchestrationAuthority> {

  // Authorization and execution must compare the same effective environment: the run boundary
  // awaits `warmShellEnv()` before snapshotting, so the trust baseline must do the same before any
  // run can be authorized.
  await warmShellEnv()
  // Maintainer decision (2026-11-20): macOS defaults both fullfsync flags ON.
  const fullfsync = parseOrchestrationFullfsync(options.env) ?? true
  const checkpointFullfsync = true
  const pendingTtlMs = parsePendingTtlMs(options.env)
  const deferredThreshold = options.deferredImportThreshold ?? DEFAULT_DEFERRED_IMPORT_THRESHOLD
  const leaseOwner = `daemon:${process.pid}`
  const resolveTurnOrdinal = createConversationOrdinalResolver(options.userDataDir)

  const sink = EventSink.open({
    userDataDir: options.userDataDir,
    fullfsync,
    checkpointFullfsync,
    maxActiveRuns: 1024,
    ...(options.beforeCommitHook ? { beforeCommitHook: options.beforeCommitHook } : {})
  })

  try {
    let deferredStarted = false
    let cancelDeferred: (() => void) | undefined
    const startup = await runAuthorityStartupSequence({
      sink,
      userDataDir: options.userDataDir,
      leaseOwner,
      pendingTtlMs,
      deferredThreshold,
      conversationStore: options.conversationStore,
      resolveTurnOrdinal,
      log: options.log
    })

    return buildAuthorityRuntime({
      options,
      fullfsync,
      checkpointFullfsync,
      pendingTtlMs,
      leaseOwner,
      resolveTurnOrdinal,
      sink,
      recovery: startup.recovery,
      deferredPlan: startup.deferredPlan,
      importComplete: startup.importComplete,
      resolveImportComplete: startup.resolveImportComplete,
      setDeferredControl: (cancel) => { cancelDeferred = cancel },
      getDeferredControl: () => ({ deferredStarted, cancelDeferred, setStarted: () => { deferredStarted = true } })
    })
  } catch (error) {
    try { options.conversationStore().setBeforeTurnSettledObserver(undefined) } catch { }
    sink.close()
    throw error
  }
}

function buildAuthorityRuntime<
  State extends RunRegistryState,
  Control extends RunRegistryControl
>(ctx: {
  options: AttachDaemonOrchestrationAuthorityOptions<State, Control>
  fullfsync: boolean
  checkpointFullfsync: boolean
  pendingTtlMs: number
  leaseOwner: string
  resolveTurnOrdinal: ReturnType<typeof createConversationOrdinalResolver>
  sink: EventSink
  recovery: RecoverOrchestrationSummary
  deferredPlan: LegacyLedgerPlan | undefined
  importComplete: Promise<void>
  resolveImportComplete: (() => void) | undefined
  setDeferredControl: (cancel: (() => void) | undefined) => void
  getDeferredControl: () => { deferredStarted: boolean; cancelDeferred: (() => void) | undefined; setStarted: () => void }
}): DaemonOrchestrationAuthority {
  const { options, fullfsync, checkpointFullfsync, pendingTtlMs, leaseOwner, resolveTurnOrdinal, sink, recovery } = ctx
  let deferredPlan = ctx.deferredPlan
  const { importComplete, resolveImportComplete } = ctx
  const findRecorderEvidence = createRecorderEvidenceFinder(options.userDataDir, sink)
  const db = sink.handle.db

  const engine = new AuthorityEngine({
    sink,
    leaseOwner,
    pendingTtlMs,
    resolveTurnOrdinal,
    onCommitTiming: (sample) => {
      recordOrchestrationCommitTiming({ ...sample, fullfsync })
    }
  })

  const ledgerToCanonical = new Map<string, string>()
  const pendingTranscripts = new Map<string, Promise<Evidence<string>>>()
  const transcriptWrites = createRunTranscriptWrites(sink, options.log)
  // Delegation baselines stay process-local and fail closed after a restart: every delegation
  // accepted before this process started — including an `accepted` reservation whose creation
  // effect had not finished — cannot prove its original baseline, so never capture a fresh
  // snapshot and present it as the authorization-time value. Ordinary runs persist their
  // authorization-time snapshot and keep it after settlement for background wakes, so they
  // survive a restart without accepting drift.
  const lostDelegationBaselines = new Set(
    (db.prepare('SELECT first_run_id AS runId FROM orch_p_delegation')
      .all() as Array<{ runId: string }>).map((row) => row.runId)
  )
  const wakeBaselineKey = (taskId: string): string => `delegation-wake:${taskId}`
  // Follow-ups keep the original child lineage. Their own durable command identifies the
  // process-local baseline even when the parent session and its reservation have been deleted.
  const isDelegatedTaskRun = (runId: string): boolean => {
    const run = db.prepare('SELECT session_key AS sessionKey, intent_command_id AS commandId FROM orch_p_run WHERE run_id = ?')
      .get(runId) as { sessionKey: string | null; commandId: string | null } | undefined
    if (!run) return false
    if (isProjectFollowup(run.commandId) || (run.commandId ?? '').startsWith('session-delegation-complete:')) return true
    if (!run.sessionKey) return false
    const session = db.prepare('SELECT lineage FROM orch_p_session WHERE session_key = ?')
      .get(run.sessionKey) as { lineage: string | null } | undefined
    if (!session?.lineage) return false
    try {
      const lineage = JSON.parse(session.lineage) as { kind?: unknown; taskId?: unknown }
      return lineage.kind === 'delegated' && lineage.taskId === runId
    } catch {
      return false
    }
  }
  const trustBaselinePrefix = 'mcp-trust-baseline:'
  const persistedBaselineSessions = new Map<string, string>()
  const pendingPersistedBaselines = new Set<string>()
  const associatePersistedBaseline = (runId: string, sessionKey?: string | null): void => {
    let key = sessionKey ?? null
    if (!key) {
      const row = db.prepare('SELECT session_key AS sessionKey FROM orch_p_run WHERE run_id = ?')
        .get(runId) as { sessionKey: string | null } | undefined
      key = row?.sessionKey ?? null
    }
    if (!key) return
    pendingPersistedBaselines.delete(runId)
    persistedBaselineSessions.set(runId, key)
  }
  const isPersistableTrustBaseline = (runId: string): boolean => {
    if (runId.startsWith('delegation-wake:') || lostDelegationBaselines.has(runId)) return false
    if (db.prepare('SELECT 1 FROM orch_p_delegation WHERE first_run_id = ?').get(runId)) return false
    return !isDelegatedTaskRun(runId)
  }
  const trustBaselineStore: AuthorityTrustBaselineStore = {
    load: (runId): AuthorityTrustBaselineLoad => {
      let raw: string | undefined
      try { raw = sink.getMeta(`${trustBaselinePrefix}${runId}`) } catch { return { state: 'corrupt' } }
      if (raw === undefined) return { state: 'missing' }
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>
        if (typeof parsed.providerId !== 'string' || typeof parsed.cwd !== 'string') return { state: 'corrupt' }
        if (parsed.available === true) {
          if (typeof parsed.fingerprint !== 'string') return { state: 'corrupt' }
          return {
            state: 'found',
            record: {
              available: true,
              providerId: parsed.providerId as ProviderId,
              cwd: parsed.cwd,
              fingerprint: parsed.fingerprint
            }
          }
        }
        if (parsed.available === false) {
          return {
            state: 'found',
            record: {
              available: false,
              providerId: parsed.providerId as ProviderId,
              cwd: parsed.cwd
            }
          }
        }
        return { state: 'corrupt' }
      } catch {
        return { state: 'corrupt' }
      }
    },
    save: (runId, record) => {
      if (!isPersistableTrustBaseline(runId)) return false
      // The first authorization-time snapshot wins; a retried prepare must never overwrite it.
      db.prepare('INSERT OR IGNORE INTO orch_meta (key, value) VALUES (?, ?)')
        .run(`${trustBaselinePrefix}${runId}`, JSON.stringify(record))
      const row = db.prepare('SELECT session_key AS sessionKey FROM orch_p_run WHERE run_id = ?')
        .get(runId) as { sessionKey: string | null } | undefined
      if (row?.sessionKey) {
        pendingPersistedBaselines.delete(runId)
        persistedBaselineSessions.set(runId, row.sessionKey)
      } else {
        pendingPersistedBaselines.add(runId)
      }
      return true
    },
    delete: (runId) => {
      persistedBaselineSessions.delete(runId)
      pendingPersistedBaselines.delete(runId)
      db.prepare('DELETE FROM orch_meta WHERE key = ?').run(`${trustBaselinePrefix}${runId}`)
    }
  }
  const localBaselineSessions = new Map<string, Set<string>>()
  const localRunSession = new Map<string, string>()
  const trackLocalBaseline = (runId: string, present: boolean): void => {
    const previous = localRunSession.get(runId)
    if (!present) {
      if (previous) {
        const keys = localBaselineSessions.get(previous)
        keys?.delete(runId)
        if (keys && keys.size === 0) localBaselineSessions.delete(previous)
        localRunSession.delete(runId)
      }
      return
    }
    if (runId.startsWith('delegation-wake:')) return
    if (previous) return
    const row = db.prepare('SELECT session_key AS sessionKey FROM orch_p_run WHERE run_id = ?')
      .get(runId) as { sessionKey: string | null } | undefined
    if (!row?.sessionKey) return
    localRunSession.set(runId, row.sessionKey)
    let keys = localBaselineSessions.get(row.sessionKey)
    if (!keys) {
      keys = new Set<string>()
      localBaselineSessions.set(row.sessionKey, keys)
    }
    keys.add(runId)
  }
  const trustGate = new AuthorityMcpTrustGate({ baselineStore: trustBaselineStore, onLocalBaseline: trackLocalBaseline })
  const pruneStoredTrustBaselines = (): void => {
    const rows = db.prepare('SELECT key FROM orch_meta WHERE key LIKE ?')
      .all(`${trustBaselinePrefix}%`) as Array<{ key: string }>
    for (const { key } of rows) {
      const runId = key.slice(trustBaselinePrefix.length)
      const run = db.prepare('SELECT session_key AS sessionKey FROM orch_p_run WHERE run_id = ?')
        .get(runId) as { sessionKey: string | null } | undefined
      // A settled run's baseline stays provable for a background wake reported after the answer,
      // including across restart. Only baselines whose run row is gone are pruned here; a live
      // session deletion removes only baselines mapped to that session.
      if (!run) trustGate.delete(runId)
      else if (run.sessionKey) persistedBaselineSessions.set(runId, run.sessionKey)
    }
  }
  pruneStoredTrustBaselines()
  // A background wake committed before its baseline copy reached durable storage must inherit the
  // answered run's stored authorization baseline on restart, never a fresh snapshot of current config.
  {
    const pendingWakes = db.prepare(
      `SELECT run_id AS runId, parent_run_id AS parentRunId, provider, cwd, lifecycle
         FROM orch_p_run
        WHERE intent_command_id LIKE 'agent-wake:background:%'
          AND parent_run_id IS NOT NULL`
    ).all() as Array<{
      runId: string
      parentRunId: string
      provider: string | null
      cwd: string | null
      lifecycle: string
    }>
    for (const wake of pendingWakes) {
      if (isTerminalRunLifecycle(wake.lifecycle as Parameters<typeof isTerminalRunLifecycle>[0])) continue
      try {
        trustGate.copyAuthorizationBaseline(wake.parentRunId, wake.runId, wake.provider, wake.cwd)
      } catch {
        // Dispatch still fails closed without a provable baseline; the next startup retries.
      }
    }
  }
  const parentDelegationIds = (parentRunId: string): string[] => {
    const first = db.prepare('SELECT first_run_id AS runId FROM orch_p_delegation WHERE parent_run_id = ?')
      .all(parentRunId) as Array<{ runId: string }>
    const children = db.prepare("SELECT run_id AS runId, intent_command_id AS commandId FROM orch_p_run WHERE parent_run_id = ? AND origin = 'agent'")
      .all(parentRunId) as Array<{ runId: string; commandId: string | null }>
    return [...first, ...children.filter(row => isProjectFollowup(row.commandId))].map(row => row.runId)
  }
  // Managed wakes deliver delegation results to the parent session. Their authorization-time
  // baseline was captured for that parent identity when each referenced delegation was accepted,
  // so a wake must prove every referenced delegation's baseline rather than capture a fresh one.
  const delegationWakeBaselineRunIds = (runId: string): string[] | undefined => {
    const row = db.prepare(
      `SELECT intent_command_id AS commandId, delegation_refs AS delegationRefs, parent_run_id AS parentRunId
         FROM orch_p_run WHERE run_id = ?`
    ).get(runId) as { commandId: string | null; delegationRefs: string | null; parentRunId: string | null } | undefined
    if (!row || !(row.commandId ?? '').startsWith(DELEGATION_WAKE_PREFIX)) return undefined
    const taskIds: string[] = []
    const add = (taskId: string): void => {
      if (taskId && !taskIds.includes(taskId)) taskIds.push(taskId)
    }
    if (row.delegationRefs) {
      try {
        const refs = JSON.parse(row.delegationRefs) as unknown
        if (Array.isArray(refs)) {
          for (const ref of refs) {
            if (typeof ref !== 'string') continue
            const parsed = parseRefKey(ref)
            if (parsed) add(parsed.taskId)
          }
        }
      } catch {
        // Fall through to the parent's delegation rows below.
      }
    }
    if (taskIds.length === 0 && row.parentRunId) {
      for (const id of parentDelegationIds(row.parentRunId)) add(id)
    }
    return taskIds
  }
  const prepareTrustBaseline: DaemonOrchestrationAuthority['prepareTrustGate'] = (runId, provider, cwd, options) => {
    if (options?.authorizationRunId) {
      if (isDelegatedTaskRun(runId)) return
      return trustGate.copyAuthorizationBaseline(options.authorizationRunId, runId, provider, cwd)
    }
    const delegation = db.prepare('SELECT parent_run_id AS parentRunId FROM orch_p_delegation WHERE first_run_id = ?')
      .get(runId) as { parentRunId: string } | undefined
    // A delegation row deleted before its baseline was captured (e.g. the parent session was
    // deleted) must never mint a fresh snapshot as the authorization-time baseline.
    if (!delegation && isDelegatedTaskRun(runId)) return
    if (lostDelegationBaselines.has(runId)) {
      // The startup marker covers the delegation instance that predates this process. A fresh
      // acceptance (capture enabled) after that delegation and its child run were deleted reuses
      // the deterministic first_run_id for a new instance and must capture its own baseline.
      if (options?.capture === false || delegation) return undefined
      if (db.prepare('SELECT 1 AS present FROM orch_p_run WHERE run_id = ?').get(runId)) return undefined
      lostDelegationBaselines.delete(runId)
    }
    const releases: Array<() => void> = []
    const rollback = (): void => {
      for (const release of releases.reverse()) {
        try { release() } catch { /* rollback keeps the original failure */ }
      }
      releases.length = 0
    }
    try {
      const runRelease = trustGate.prepareIfAbsent(runId, provider, cwd, options)
      if (typeof runRelease === 'function') releases.push(runRelease)
      let wakeParent = options?.wakeParent
      if (!wakeParent && delegation) {
        const parent = db.prepare('SELECT provider, cwd FROM orch_p_run WHERE run_id = ?')
          .get(delegation.parentRunId) as { provider: string | null; cwd: string | null } | undefined
        if (parent?.provider && parent.cwd) wakeParent = { provider: parent.provider, cwd: parent.cwd }
      }
      if (wakeParent?.provider && wakeParent.cwd) {
        const wakeRelease = trustGate.prepareIfAbsent(wakeBaselineKey(runId), wakeParent.provider, wakeParent.cwd, options)
        if (typeof wakeRelease === 'function') releases.push(wakeRelease)
      }
    } catch (error) {
      rollback()
      throw error
    }
    if (releases.length === 0) return
    return rollback
  }
  interface TrackedDelegationBaseline {
    taskId: string
    parentSessionKey: string
    childSessionKey: string
    parentRunId: string
    resultConsumed: boolean
    firstPending: boolean
    wakePending: boolean
  }
  const trackedDelegations = new Map<string, TrackedDelegationBaseline>()
  const trackedBySession = new Map<string, Set<string>>()
  const trackedByParentRun = new Map<string, Set<string>>()
  const wakeTaskRefs = new Map<string, Set<string>>()
  const indexTrackedSession = (sessionKey: string, taskId: string): void => {
    if (!sessionKey) return
    let tasks = trackedBySession.get(sessionKey)
    if (!tasks) {
      tasks = new Set<string>()
      trackedBySession.set(sessionKey, tasks)
    }
    tasks.add(taskId)
  }
  const indexTrackedParentRun = (parentRunId: string, taskId: string): void => {
    if (!parentRunId) return
    let tasks = trackedByParentRun.get(parentRunId)
    if (!tasks) {
      tasks = new Set<string>()
      trackedByParentRun.set(parentRunId, tasks)
    }
    tasks.add(taskId)
  }
  const removeTrackedDelegation = (state: TrackedDelegationBaseline): void => {
    trackedDelegations.delete(state.taskId)
    for (const sessionKey of [state.parentSessionKey, state.childSessionKey]) {
      const tasks = trackedBySession.get(sessionKey)
      tasks?.delete(state.taskId)
      if (tasks && tasks.size === 0) trackedBySession.delete(sessionKey)
    }
    if (state.parentRunId) {
      const tasks = trackedByParentRun.get(state.parentRunId)
      tasks?.delete(state.taskId)
      if (tasks && tasks.size === 0) trackedByParentRun.delete(state.parentRunId)
    }
  }
  const wakeTaskIds = (value: unknown): string[] | undefined => {
    if (!Array.isArray(value)) return undefined
    const ids: string[] = []
    for (const item of value) {
      if (typeof item !== 'string') continue
      const parsed = parseRefKey(item)
      if (parsed && !ids.includes(parsed.taskId)) ids.push(parsed.taskId)
    }
    return ids
  }
  const hasLiveWakeReferencing = (state: TrackedDelegationBaseline): boolean => {
    if (!state.parentRunId) return true
    const rows = db.prepare(
      `SELECT lifecycle, delegation_refs AS delegationRefs
         FROM orch_p_run
        WHERE parent_run_id = ? AND origin = 'agent' AND intent_command_id LIKE ?`
    ).all(state.parentRunId, `${DELEGATION_WAKE_PREFIX}%`) as Array<{ lifecycle: string; delegationRefs: string | null }>
    for (const row of rows) {
      if (isTerminalRunLifecycle(row.lifecycle as Parameters<typeof isTerminalRunLifecycle>[0])) continue
      let refs: unknown = undefined
      if (row.delegationRefs) {
        try { refs = JSON.parse(row.delegationRefs) as unknown } catch { refs = undefined }
      }
      const parsed = wakeTaskIds(refs)
      // A managed wake without structural refs falls back to every delegation of its parent run.
      if (!parsed || parsed.length === 0 || parsed.includes(state.taskId)) return true
    }
    return false
  }
  const canReclaimFirstRunBaseline = (state: TrackedDelegationBaseline): boolean => {
    const delegation = db.prepare('SELECT stage FROM orch_p_delegation WHERE first_run_id = ?')
      .get(state.taskId) as { stage: string } | undefined
    if (delegation?.stage === 'failed') return true
    if (delegation) return false
    // The delegation row is gone (parent/child session deletion or withdrawal). The child first run
    // row must also be gone: a still-pending first run keeps its original authorization baseline for
    // dispatch, and a terminal run keeps it for a late background wake.
    const run = db.prepare('SELECT 1 AS present FROM orch_p_run WHERE run_id = ?').get(state.taskId)
    return run === undefined
  }
  const canReclaimWakeBaseline = (state: TrackedDelegationBaseline): boolean => {
    // A follow-up owns its result, but the original reservation owns the thread.
    const delegation = db.prepare('SELECT stage FROM orch_p_delegation WHERE child_session_key = ? AND parent_session_key = ?')
      .get(state.childSessionKey, state.parentSessionKey) as { stage: string } | undefined
    if (!delegation || delegation.stage === 'failed') return !hasLiveWakeReferencing(state)
    if (state.resultConsumed) return !hasLiveWakeReferencing(state)
    return false
  }
  const maybeReclaimDelegationBaseline = (taskId: string): void => {
    const state = trackedDelegations.get(taskId)
    if (!state) return
    if (state.firstPending && canReclaimFirstRunBaseline(state)) {
      trustGate.delete(state.taskId)
      state.firstPending = false
    }
    if (state.wakePending && canReclaimWakeBaseline(state)) {
      trustGate.delete(wakeBaselineKey(state.taskId))
      state.wakePending = false
    }
    if (!state.firstPending && !state.wakePending) removeTrackedDelegation(state)
  }
  const observeCommittedLifecycle = (maxSeq: number): void => {
    if (maxSeq <= lastObservedSeq) return
    const rows = db.prepare(
      `SELECT seq, type, run_id AS runId, session_key AS sessionKey, command_id AS commandId, payload
         FROM orch_event
        WHERE seq > ? AND seq <= ?
          AND type IN (
            'session.delegated', 'session.delegation_failed', 'session.deleted', 'session.withdrawn',
            'delegation.consumed', 'run.intent_recorded', 'run.queue_edited',
            'run.settled', 'run.failed', 'run.cancelled', 'run.interrupted', 'run.rolled_back'
          )
        ORDER BY seq ASC`
    ).all(lastObservedSeq, maxSeq) as Array<{
      seq: number
      type: string
      runId: string | null
      sessionKey: string | null
      commandId: string | null
      payload: string
    }>
    for (const row of rows) {
      let payload: Record<string, unknown>
      try {
        const parsed = JSON.parse(row.payload) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        payload = parsed as Record<string, unknown>
      } catch {
        continue
      }
      if (payload.redacted === true) continue
      switch (row.type) {
        case 'run.intent_recorded':
        case 'session.delegated': {
          const followup = row.type === 'run.intent_recorded'
          if (followup) {
            const runId = row.runId
            if (!runId) break
            if (pendingPersistedBaselines.has(runId)) associatePersistedBaseline(runId, row.sessionKey)
            if (gateLocal(runId) && row.sessionKey) trackLocalBaseline(runId, true)
            if ((row.commandId ?? '').startsWith(DELEGATION_WAKE_PREFIX)) {
              const tasks = wakeTaskIds(payload.delegationRefs)
              const fallback = !tasks?.length && typeof payload.parentRunId === 'string'
                ? parentDelegationIds(payload.parentRunId) : []
              wakeTaskRefs.set(runId, new Set(tasks?.length ? tasks : fallback))
            }
            if (!isProjectFollowup(row.commandId) || payload.origin !== 'agent') break
          }
          const taskId = followup ? row.runId : payload.firstRunId
          const childSessionKey = followup ? row.sessionKey : payload.childSessionKey
          const parentRunId = payload.parentRunId
          const target = payload.target as { providerId?: unknown } | undefined
          const providerId = followup ? payload.provider : target?.providerId
          if (typeof taskId !== 'string' || typeof childSessionKey !== 'string' || typeof parentRunId !== 'string') break
          const parent = db.prepare(
            `SELECT r.session_key AS sessionKey, COALESCE(r.provider, s.provider) AS provider
               FROM orch_p_run r LEFT JOIN orch_p_session s ON s.session_key = r.session_key
              WHERE r.run_id = ?`
          ).get(parentRunId) as { sessionKey: string | null; provider: string | null } | undefined
          const parentSessionKey = followup ? parent?.sessionKey : payload.parentSessionKey
          if (typeof parentSessionKey !== 'string') break
          const firstPending = typeof providerId === 'string' && isTrustGatedProvider(providerId)
          const wakePending = parent?.provider ? isTrustGatedProvider(parent.provider) : true
          const previousState = trackedDelegations.get(taskId)
          if (!firstPending && !wakePending && !previousState) break
          if (previousState) removeTrackedDelegation(previousState)
          const state: TrackedDelegationBaseline = {
            taskId,
            parentSessionKey,
            childSessionKey,
            parentRunId,
            resultConsumed: false,
            firstPending: firstPending || previousState?.firstPending === true,
            wakePending: wakePending || previousState?.wakePending === true
          }
          trackedDelegations.set(taskId, state)
          indexTrackedSession(parentSessionKey, taskId)
          indexTrackedSession(childSessionKey, taskId)
          indexTrackedParentRun(parentRunId, taskId)
          break
        }
        case 'session.delegation_failed': {
          const delegationId = payload.delegationId
          if (typeof delegationId !== 'string') break
          const delegation = db.prepare('SELECT first_run_id AS firstRunId FROM orch_p_delegation WHERE delegation_id = ?')
            .get(delegationId) as { firstRunId: string } | undefined
          if (delegation) maybeReclaimDelegationBaseline(delegation.firstRunId)
          break
        }
        case 'session.deleted':
        case 'session.withdrawn': {
          const sessionKey = typeof row.sessionKey === 'string'
            ? row.sessionKey
            : typeof payload.sessionKey === 'string' ? payload.sessionKey : undefined
          if (!sessionKey) break
          for (const taskId of [...(trackedBySession.get(sessionKey) ?? [])]) {
            maybeReclaimDelegationBaseline(taskId)
          }
          if (row.type === 'session.deleted') {
            const baselineRuns = new Set<string>(localBaselineSessions.get(sessionKey) ?? [])
            for (const [runId, baselineSessionKey] of persistedBaselineSessions) {
              if (baselineSessionKey === sessionKey) baselineRuns.add(runId)
            }
            for (const runId of baselineRuns) {
              if (trackedDelegations.has(runId) || runId.startsWith('delegation-wake:')) continue
              trustGate.delete(runId)
            }
          }
          break
        }
        case 'delegation.consumed': {
          const refKey = payload.refKey
          if (typeof refKey !== 'string') break
          const parsed = parseRefKey(refKey)
          if (!parsed || parsed.kind !== 'result') break
          const state = trackedDelegations.get(parsed.taskId)
          if (!state) break
          state.resultConsumed = true
          maybeReclaimDelegationBaseline(parsed.taskId)
          break
        }
        case 'run.queue_edited': {
          const runId = row.runId
          if (!runId) break
          const next = wakeTaskIds(payload.delegationRefs)
          if (next === undefined) break
          const previous = wakeTaskRefs.get(runId) ?? new Set<string>()
          const current = new Set(next)
          wakeTaskRefs.set(runId, current)
          for (const taskId of previous) {
            if (!current.has(taskId)) maybeReclaimDelegationBaseline(taskId)
          }
          break
        }
        case 'run.settled':
        case 'run.failed':
        case 'run.cancelled':
        case 'run.interrupted':
        case 'run.rolled_back': {
          const runId = row.runId
          if (!runId) break
          if (trackedDelegations.has(runId)) maybeReclaimDelegationBaseline(runId)
          const tasksToRecheck = new Set<string>()
          const refs = wakeTaskRefs.get(runId)
          if (refs) {
            wakeTaskRefs.delete(runId)
            for (const taskId of refs) tasksToRecheck.add(taskId)
          }
          const runInfo = db.prepare(
            `SELECT intent_command_id AS commandId, parent_run_id AS parentRunId, delegation_refs AS delegationRefs
               FROM orch_p_run WHERE run_id = ?`
          ).get(runId) as { commandId: string | null; parentRunId: string | null; delegationRefs: string | null } | undefined
          if (tasksToRecheck.size === 0 && (runInfo?.commandId ?? '').startsWith(DELEGATION_WAKE_PREFIX)) {
            let parsedRefs: string[] | undefined
            if (runInfo?.delegationRefs) {
              try { parsedRefs = wakeTaskIds(JSON.parse(runInfo.delegationRefs) as unknown) } catch { parsedRefs = undefined }
            }
            if (parsedRefs && parsedRefs.length > 0) {
              for (const taskId of parsedRefs) tasksToRecheck.add(taskId)
            } else if (runInfo?.parentRunId) {
              for (const taskId of trackedByParentRun.get(runInfo.parentRunId) ?? []) tasksToRecheck.add(taskId)
            }
          }
          for (const taskId of tasksToRecheck) maybeReclaimDelegationBaseline(taskId)
          break
        }
      }
    }
    lastObservedSeq = maxSeq
  }
  const gateLocal = (runId: string): boolean => trustGate.hasLocalBaseline(runId)
  let lastObservedSeq = Number((db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM orch_event')
    .get() as { seq: number }).seq)
  const subscribeHub = createAuthoritySubscribeHub(
    sink,
    options.attentionSnapshot ? () => [{ kind: 'attention', snapshot: options.attentionSnapshot!() }] : undefined
  )
  sink.setCommitObserver((seq) => {
    try { subscribeHub.notifyCommit(seq) } catch { /* subscribers must not block lifecycle cleanup */ }
    try { observeCommittedLifecycle(seq) } catch { /* baseline cleanup must never break a committed command */ }
  })
  let progressCounter = 0

  const canonicalIds = createRunIdMappings(sink, ledgerToCanonical)
  const { resolveCanonical, resolvePersistedCanonical, ledgerIdForSubmit, ledgerIdForCanonical } = canonicalIds

  const readSubmitReceipt = (peer: string, commandId: string) => {
    if (sink.isWriteIndeterminate()) throw new Error('orchestration_write_indeterminate')
    const receipt = sink.getReceipt(commandId, `peer:${peer}`) ?? sink.getReceipt(commandId, 'system')
    return receipt?.type === 'run.submit' && receipt.status === 'accepted' ? receipt : undefined
  }
  // Post-commit delivery work must never fail the committed question answer or stop response.
  const syncDelegationDeliveriesForRunSafely = (runId: string): void => {
    try {
      syncDelegationDeliveriesForRun(sink, runId, {
        now: Date.now(),
        ...(options.pumpDispatcher ? { pump: options.pumpDispatcher } : {})
      })
    } catch (error) {
      options.log(`daemon.delegation-sync-failed run=${runId} ${error instanceof Error ? error.message : 'unknown'}`)
    }
  }

  const updateSessionMetadata: DaemonOrchestrationAuthority['recordSessionMetadata'] = (input) =>
    recordSessionMetadata(sink, input, Date.now(), {
      log: options.log,
      ...(options.pumpDispatcher ? { pump: options.pumpDispatcher } : {})
    })
  const hooks: OrchestrationAuthorityHooks = {
    outbox: () => createOutboxGate(() => db),
    readBody: (descriptor) => {
      try { return sink.bodyStore.readBody(descriptor).toString('utf8') } catch { return undefined }
    },
    recordSessionLineage: (input) => recordSessionLineage(sink, input, Date.now()),
    restartNoteForRun: (runId) => restartNoteForRun(db, resolveCanonical(runId)),
    recordSessionMetadata: updateSessionMetadata,
    currentLogId: () => sink.getMeta('log_id'),
    createLedgerStore: () => createAuthorityLedgerStore(sink),
    ledgerIdForRun: ledgerIdForCanonical,
    createDelegation: async (input) => {
      try {
        return await executeDelegationCreateEffect(sink, JSON.parse(input.payload), {
          conversationStore: options.conversationStore,
          prepareTrustGate: prepareTrustBaseline,
          attempts: input.attempts,
          ...(input.causationSeq !== undefined ? { expectedAcceptanceSeq: input.causationSeq } : {}),
          ...(options.pumpDispatcher ? { pump: options.pumpDispatcher } : {})
        })
      } catch {
        return 'retry'
      }
    },

    submitAsync: async (input, indexCommittedIntent) => {
      const immediateDispatch = input.immediateDispatch
        ? {
            ...input.immediateDispatch,
            verifyTrustGate: (provider: string, cwd: string | null, runId: string) =>
              trustGate.prepareAndVerify(runId, provider, cwd, {
                // A replayed submit for an existing run must prove its original baseline instead of
                // capturing the post-restart snapshot as if it were the authorization value.
                requireBaseline: sink.getRun(runId) !== undefined
              }).ok
          }
        : undefined
      const res = await engine.submitAsync({
        peerCertSHA256: input.peerCertSHA256,
        grantScope: input.grantScope,
        commandId: input.scopedIntentId,
        detail: input.detail,
        ...(input.claimMode ? { claimMode: input.claimMode } : {}),
        ...(immediateDispatch ? { immediateDispatch } : {})
      }, ({ runId }) => {
        indexCommittedIntent(ledgerIdForSubmit(runId, false))
        // A not-yet-dispatched entry (queued, held behind a live run, or requeued by the immediate
        // pre-check) must receive its authorization-time baseline now: the dispatch-time verify
        // will compare against it, and a persisted ordinary-run baseline must predate any restart.
        const route = parseIntentRouting(runId, input.detail)
        trustGate.prepare(runId, route.provider, route.cwd || sink.getRun(runId)?.cwd)
      })
      if (res.kind === 'rejected') throw new Error(res.reason)
      const duplicate = res.kind === 'duplicate'
      return { runId: ledgerIdForSubmit(res.runId, duplicate), status: duplicate ? 'duplicate' : 'recorded', seq: res.seq }
    },

    submitSync: (input) => {
      const immediateDispatch = input.immediateDispatch
        ? {
            ...input.immediateDispatch,
            verifyTrustGate: (provider: string, cwd: string | null, runId: string) =>
              trustGate.prepareAndVerify(runId, provider, cwd, {
                // See submitAsync: an existing run at a replayed submit cannot mint a fresh baseline.
                requireBaseline: sink.getRun(runId) !== undefined
              }).ok
          }
        : undefined
      const res = engine.submitSync({
        peerCertSHA256: input.peerCertSHA256,
        grantScope: input.grantScope,
        commandId: input.scopedIntentId,
        detail: input.detail,
        ...(input.claimMode ? { claimMode: input.claimMode } : {}),
        ...(immediateDispatch ? { immediateDispatch } : {})
      })
      if (res.kind === 'rejected') throw new Error(res.reason)
      if (res.kind !== 'duplicate') {
        // See submitAsync: every accepted run that did not already verify an immediate dispatch
        // captures (and, for ordinary runs, persists) its authorization-time baseline here.
        const routing = parseIntentRouting(res.runId, input.detail)
        trustGate.prepare(res.runId, routing.provider, routing.cwd || sink.getRun(res.runId)?.cwd)
      }
      const ledgerRunId = ledgerIdForSubmit(res.runId, res.kind === 'duplicate')
      return { runId: ledgerRunId, status: res.kind === 'duplicate' ? 'duplicate' : 'recorded', seq: res.seq }
    },

    hasSubmitReceipt: (peer, commandId) => readSubmitReceipt(peer, commandId) !== undefined,

    intentStatus: (peer, commandId) => {
      const receipt = readSubmitReceipt(peer, commandId)
      const runId = receipt?.result?.runId
      const run = typeof runId === 'string' ? sink.getRun(runId) : undefined
      if (!run) throw new Error('unknown_intent')
      return { runId: ledgerIdForSubmit(run.runId, true), state: ledgerLifecycleFor(run.lifecycle) }
    },

    compensateSubmitFailure: (runId, reason) => {
      const canonicalRunId = resolveCanonical(runId)
      engine.compensateSubmitFailure(canonicalRunId, reason)
      trustGate.delete(canonicalRunId)
      ledgerToCanonical.delete(runId)
    },

    recoveredRunLifecycle: (runId) => {
      const run = sink.getRun(resolvePersistedCanonical(runId))
      if (!run) return undefined
      // `rolled_back` is terminal for the log but has no H1 lifecycle: the ledger still says cancelled.
      if (run.lifecycle !== 'rolled_back' && TERMINAL_RUN_LIFECYCLES.has(run.lifecycle)) {
        return run.lifecycle as 'settled' | 'failed' | 'cancelled' | 'interrupted'
      }
      return undefined
    },

    resolveIntent: (input) =>
      engine.resolveIntent({
        peerCertSHA256: input.peerCertSHA256,
        grantScope: input.grantScope,
        commandId: input.scopedIntentId
      }),

    beforeDispatch: (input) => {
      // Write-indeterminate must win over the session queue and delegation pre-dispatch checks:
      // the dispatcher defers a throwing admission check, while a `fail` result would permanently
      // fail the effect and ledger while no terminal state could be written.
      if (sink.isWriteIndeterminate()) throw new OrchestrationStoreError('orchestration_write_indeterminate')
      const canonicalRunId = resolveCanonical(input.runId)
      // D1: a queued run waits for the session's live run instead of running beside it. The gate
      // defers (no attempt spent) rather than failing, so the queue drains when the head finishes.
      if (sessionQueueBlocksDispatch(sink, canonicalRunId)) {
        return { ok: false as const, action: 'requeue' as const, reason: 'session_run_active', retryAfterMs: 1_000 }
      }
      const routing = parseIntentRouting(canonicalRunId, input.detail)
      const dispatchTarget = () => {
        const run = sink.getRun(canonicalRunId)
        return {
          run,
          provider: routing.provider && routing.provider !== 'unknown' ? routing.provider : run?.provider,
          cwd: routing.cwd || run?.cwd
        }
      }
      const recheckTarget = dispatchTarget()
      const recheck = recheckDelegationWakeBeforeDispatch(sink, canonicalRunId, Date.now(), {
        canProveBaseline: (taskId) =>
          trustGate.hasAuthorizationBaseline(wakeBaselineKey(taskId), recheckTarget.provider, recheckTarget.cwd)
      })
      if (!recheck.ok) {
        // A queued wake whose refs could not be trimmed stays deliverable after a retry. Failing it
        // here would cancel the wake and suppress every still-valid ref it carries.
        if (recheck.reason === 'delegation_wake_recheck_failed' && recheck.lifecycle === 'queued') {
          return { ok: false as const, action: 'requeue' as const, reason: 'delegation_wake_recheck_failed', retryAfterMs: 1_000 }
        }
        const current = sink.getRun(canonicalRunId)
        if (current && !isTerminalRunLifecycle(current.lifecycle)) {
          engine.recordTerminal({
            runId: canonicalRunId,
            step: 'cancelled',
            reason: recheck.reason ?? 'delegation_revoked',
            delivery: 'not_sent',
            evidence: ['delegation.pre_dispatch_recheck']
          })
        }
        trustGate.delete(canonicalRunId)
        ledgerToCanonical.delete(input.runId)
        syncDelegationDeliveriesForRunSafely(canonicalRunId)
        return { ok: false as const, action: 'fail' as const, reason: recheck.reason ?? 'delegation_revoked' }
      }
      const candidate = recheck.edited ? sink.getRun(canonicalRunId) : recheckTarget.run
      if (candidate && (candidate.lifecycle === 'recorded' || candidate.lifecycle === 'queued') &&
          isAgentWake(candidate) && input.detail !== undefined && !verifiedWakePrompt(sink, candidate, input.detail)) {
        engine.recordTerminal({
          runId: canonicalRunId, step: 'failed', reason: 'invalid_wake_target',
          delivery: 'not_sent', evidence: ['wake.pre_dispatch_recheck']
        })
        trustGate.delete(canonicalRunId)
        ledgerToCanonical.delete(input.runId)
        return { ok: false, action: 'fail', reason: 'invalid_wake_target' }
      }
      const delegatedBlocker = recheckDelegatedRunBeforeDispatch(sink.readView(), canonicalRunId, (run, parent) => {
        if (isPeerActor(parent.ownerActor) && !input.isPeerAuthorized(parent.ownerActor.slice(5))) return false
        const bound = run.sessionKey ? readBoundNativeSession(db, run.sessionKey) : undefined
        return !!bound && !routing.isConversationRun && !!input.detail && run.body?.sha256 === sha256Hex(input.detail) &&
          routing.provider === run.provider && routing.profile === run.profile && routing.cwd === run.cwd &&
          routing.permissionMode === run.permissionMode && routing.sessionKey === bound.nativeSessionId &&
          bound.provider === run.provider && bound.profile === (run.profile ?? '') && bound.cwd === run.cwd
      })
      if (delegatedBlocker) {
        const current = sink.getRun(canonicalRunId)
        if (current && !isTerminalRunLifecycle(current.lifecycle)) {
          engine.recordTerminal({
            runId: canonicalRunId,
            step: 'cancelled',
            reason: delegatedBlocker.code,
            detail: delegatedBlocker.message,
            delivery: 'not_sent',
            evidence: ['delegation.pre_dispatch_recheck']
          })
        }
        trustGate.delete(canonicalRunId)
        ledgerToCanonical.delete(input.runId)
        syncDelegationDeliveriesForRunSafely(canonicalRunId)
        return {
          ok: false as const,
          action: 'fail' as const,
          reason: delegatedBlocker.code,
          detail: delegatedBlocker.message
        }
      }
      const actor = input.peerCertSHA256 ? `peer:${input.peerCertSHA256}` : 'system'
      let trustGateDetail: string | undefined
      const res = engine.beforeDispatch({
        runId: canonicalRunId,
        intentBodyMissing: input.detail === undefined,
        cwd: routing.cwd,
        provider: routing.provider,
        profile: routing.profile,
        actor,
        authorizeWorkspace: input.authorizeWorkspace,
        isPeerAuthorized: input.isPeerAuthorized,
        isProviderAuthenticating: input.isProviderAuthenticating,
        verifyTrustGate: () => {
          const target = dispatchTarget()
          const wakeTaskIds = delegationWakeBaselineRunIds(canonicalRunId)
          if (wakeTaskIds !== undefined) {
            const scopeIds = wakeTaskIds.length > 0 ? wakeTaskIds : [canonicalRunId]
            for (const scopeId of scopeIds) {
              const key = wakeTaskIds.length > 0 ? wakeBaselineKey(scopeId) : scopeId
              const checked = trustGate.verify(key, target.provider, target.cwd, { requireBaseline: true })
              if (!checked.ok) {
                trustGateDetail = checked.detail
                return checked
              }
            }
            return true
          }
          // Any gated pending run must prove its authorization-time baseline. A missing baseline
          // after restart cannot be replaced by a fresh snapshot of the post-restart config.
          const checked = trustGate.verify(canonicalRunId, target.provider, target.cwd, {
            requireBaseline: true
          })
          if (!checked.ok) {
            trustGateDetail = checked.detail
            return checked
          }
          return true
        }
      })
      if (!res.ok && res.action === 'fail') {
        trustGate.delete(canonicalRunId)
        ledgerToCanonical.delete(input.runId)
        return trustGateDetail ? { ...res, detail: trustGateDetail } : res
      }
      return res
    },

    onRunProgress: (runId, detail) => {
      if (!detail) return
      const question = questionProgressDetail(detail)
      if (sink.isWriteIndeterminate()) {
        if (question?.event === 'question_opened') throw new RemoteInteractionError('orchestration_write_indeterminate')
        return
      }
      const canonicalRunId = resolveCanonical(runId)
      handleAuthorityRunProgress(engine, subscribeHub, canonicalRunId, detail, String(++progressCounter))
      // A Provider waiting for input needs a question that the owner can
      // actually see. A rolled-back progress marker is not such a question.
      if (question?.event === 'question_opened' && sink.getInteraction(canonicalRunId, question.questionId)?.state !== 'open') {
        throw new RemoteInteractionError('question_open_failed')
      }
      if (question) syncDelegationDeliveriesForRunSafely(canonicalRunId)
    },

    onQuestionAnswer: (input) => {
      if (sink.isWriteIndeterminate()) throw new RemoteInteractionError('orchestration_write_indeterminate')
      const canonicalRunId = resolvePersistedCanonical(input.runId)
      const res = engine.answerQuestion({
        peerCertSHA256: input.peerCertSHA256,
        grantScope: input.grantScope,
        runId: canonicalRunId,
        questionId: input.questionId,
        answerId: input.answerId,
        answerSha256: input.answerSha256,
        answerPayload: input.response
      })
      if (res.kind === 'rejected') {
        throw new RemoteInteractionError(res.reason)
      }
      if (res.kind === 'duplicate') {
        // A deleted task can be accepted again under its deterministic id.
        // A peer receipt survives deletion, but cannot answer the new opening.
        const current = sink.getInteraction(canonicalRunId, input.questionId)
        if (res.receipt.status !== 'accepted' || current?.state !== 'answered' ||
            current.answerId !== input.answerId || current.answerSha256 !== input.answerSha256 ||
            current.answeredBy !== res.receipt.actor || (res.receipt.resultSeq ?? 0) <= current.openedSeq) {
          throw new RemoteInteractionError('answer_payload_conflict')
        }
      }
      syncDelegationDeliveriesForRunSafely(canonicalRunId)
    },

    onRunStop: (input) => {
      const canonicalRunId = resolveCanonical(input.runId)
      const result = engine.stopRun({
        peerCertSHA256: input.peerCertSHA256,
        grantScope: input.grantScope,
        runId: canonicalRunId,
        registry: options.runs,
        stopControl: (control) => {
          options.requestRunStop(control.runId)
        },
        abortLive: input.abortLive
      })
      syncDelegationDeliveriesForRunSafely(canonicalRunId)
      return result
    },

    onRunTerminal: createAuthorityRunTerminalHandler({
      engine,
      onProviderFailure: createQuotaFailureHook(() => sink, () => options.usageLimits),
      liveRunMeta: (runId) => subscribeHub.liveRunMeta(runId),
      resolveCanonical,
      findRecorderEvidence,
      schedule: (fn, ms) => {
        const timer = setTimeout(fn, ms)
        timer.unref?.()
      },
      evidenceFor: (step) => [step === 'cancelled' ? 'host.run_completion' : 'provider'],
      onTerminalRecorded: terminalRecordedSequence({
        sink: () => sink,
        conversationStore: options.conversationStore,
        log: options.log,
        ...(options.pumpDispatcher ? { pumpDispatcher: options.pumpDispatcher } : {})
      }),
      releaseRun: (canonicalRunId, dispatchRunId) => {
        const transcript = pendingTranscripts.get(canonicalRunId)
        pendingTranscripts.delete(canonicalRunId)
        if (transcript) transcriptWrites.enqueue(canonicalRunId, transcript)
        subscribeHub.noteRunTerminal(canonicalRunId)
        // Keep the authorization baseline after settlement: a background wake reported after the
        // answered run ends must prove that authorization instead of capturing a fresh snapshot.
        ledgerToCanonical.delete(dispatchRunId)
      }
    }),

    isWriteIndeterminate: () => sink.isWriteIndeterminate()
  }

  let closed = false
  const pausedImport = options.pauseDeferredImport
  const startImport = (): void => {
    const plan = deferredPlan
    if (!plan) {
      resolveImportComplete?.()
      return
    }
    const began = runDeferredLegacyImport({
      sink, plan, closed, pendingTtlMs, userDataDir: options.userDataDir, resolveTurnOrdinal,
      control: ctx.getDeferredControl(), log: options.log, resolveImportComplete
    })
    if (began) deferredPlan = undefined
  }

  options.log(`daemon.orchestration-on-ready fullfsync=${fullfsync} checkpointFullfsync=${checkpointFullfsync} recoveredInterrupted=${recovery.interruptedDispatched} closedQuestions=${recovery.closedOpenQuestions}`)

  const maintenance = maybeStartOrchestrationMaintenance({
    sink, userDataDir: options.userDataDir, log: options.log,
    maintenanceIntervalMs: options.maintenanceIntervalMs
  })

  try {
    syncDelegationDeliveries(sink, {
      now: Date.now(),
      ...(options.pumpDispatcher ? { pump: options.pumpDispatcher } : {})
    })
  } catch (error) {
    options.log(`daemon.delegation-startup-sync-failed ${error instanceof Error ? error.message : 'unknown'}`)
  }

  const stopObservingTaskStatus = observePiTaskStatus(options.userDataDir, (identity, changed) => {
    if (closed || sink.isWriteIndeterminate()) return
    try {
      const sessionKey = lookupBoundSessionKey(sink, {
        provider: identity.providerId, profile: identity.agentProfileId ?? null, cwd: identity.cwd, sessionId: identity.sessionId
      })
      if (!sessionKey) return
      // The Provider knows the App run id. Only a terminal agent run on this
      // binding can make a waiting parent eligible for a delivery recheck.
      const tasks = sink.handle.db.prepare(
        `SELECT run_id FROM orch_p_run WHERE session_key = ? AND origin = 'agent' AND parent_run_id IS NOT NULL
           AND provider = ? AND COALESCE(profile, '') = ? AND cwd = ?
           AND lifecycle IN ('settled', 'failed')
           AND COALESCE(app_run_id, run_id) IN (SELECT value FROM json_each(?))`
      ).pluck().all(sessionKey, identity.providerId, identity.agentProfileId ?? '', identity.cwd, JSON.stringify(changed)) as string[]
      for (const taskId of tasks) syncDelegationDeliveriesForRunSafely(taskId)
      if (tasks.length > 0) subscribeHub.notifyTaskStatusChange()
    } catch {
      options.log('daemon.delegation-status-sync-failed')
    }
  })

  return {
    fullfsync, checkpointFullfsync, sink, engine, hooks, recovery, importComplete, subscribeHub,
    recordSessionLineage: (input) => recordSessionLineage(sink, input, Date.now()),
    recordSessionMetadata: updateSessionMetadata,
    prepareTrustGate: prepareTrustBaseline,
    ...createTransportHandlers({ sink, subscribeHub, resolveCanonical }),
    observeNativeTranscript: (homeDir, run) =>
      observeAuthorityNativeTranscript({ sink, resolveCanonical, pendingTranscripts, log: options.log }, homeDir, run),
    startImport: pausedImport ? () => { void pausedImport.then(startImport) } : startImport,
    status: () => buildAuthorityStatus(sink),
    close: async () => {
      if (closed) return
      closed = true
      stopObservingTaskStatus()
      maintenance?.stop()
      subscribeHub.close()
      sink.setCommitObserver(undefined)
      ctx.getDeferredControl().cancelDeferred?.()
      resolveImportComplete?.()
      options.conversationStore().setBeforeTurnSettledObserver(undefined)
      await transcriptWrites.drain()
      sink.close()
    }
  }
}
