import type {
  FleetNotification,
  FleetOrigin,
  FleetScheduleRunPage,
  Schedule,
  ScheduleRun,
  ScheduleRunStatus,
  ScheduleRunStopReason
} from '../shared/fleet'
import { resolveDependencyTrigger, type FleetDependencyHistory } from './fleet-scheduler-dependencies'
import type { FleetRunStopRequest } from './fleet-store-types'
import type { FleetServiceManualRunInput } from './fleet-service'
import { FleetRouterError } from './fleet-router'
import type {
  FleetRunAuthority,
  FleetSchedulerClaimDecision,
  FleetSchedulerClaimPlan,
  FleetSchedulerClock,
  FleetSchedulerDeps,
  FleetSchedulerNotifySummary,
  FleetSchedulerOccurrence,
  FleetSchedulerRecheckResult,
  FleetSchedulerRunStatusUpdate,
  FleetSchedulerStore
} from './fleet-scheduler-ports'
import {
  ACTIVE_RUN_STATUSES,
  UNRESOLVED_RUN_STATUSES,
  agentNotifyAllowed,
  autoNotificationBody,
  autoNotificationTitle,
  dependencyOccurrenceId,
  isTerminalStatus,
  notificationSeverity,
  notificationIdFor,
  sessionWorkspaceForAttempt,
  shouldAutoNotify
} from './fleet-scheduler-run-helpers'
import { DEFAULT_LATE_TOLERANCE_MS, decideScheduleTick, nextRunAtFromNow } from './fleet-scheduler-tick'

type StopRunInput = FleetRunStopRequest | {
  runId: string
  reason?: string
  stopReason?: ScheduleRunStopReason
  clientRequestId?: never
}

export interface FleetSchedulerCore {
  /** Load persisted schedules/runs, recheck executions, dispatch pending runs. */
  recover(): Promise<void>
  /** One serialized scheduler pass: pending/recheck runs, due or missed occurrences, repair. */
  tick(): Promise<void>
  /** Force an execution-status recheck pass over non-terminal runs. */
  recheck(): Promise<void>
  start(): Promise<void>
  stop(): Promise<void>
  /** Client stops reserve a durable attempt. Internal lifecycle stops may omit the request key. */
  stopRun(input: StopRunInput): Promise<ScheduleRun>
  /** Stop all active runs of a schedule (pause/delete); pending queued runs are stopped too. */
  stopScheduleRuns(scheduleId: string, stopReason: ScheduleRunStopReason, reason?: string): Promise<ScheduleRun[]>
  /** Agent notification bound to one trusted run; exactly once per run, policy-gated. */
  notifyFromRun(runId: string, summary: FleetSchedulerNotifySummary): Promise<FleetNotification | null>
  /** Immediate manual run; request adapter passes trusted origin + clientRequestId. */
  triggerManualRun(input: FleetServiceManualRunInput): Promise<ScheduleRun>
}

interface ScheduleLookup {
  schedule: Schedule
  deleted: boolean
  voterIds: readonly string[]
}

interface ClaimAcquisition {
  status: 'owned' | 'retry' | 'not_owned' | 'failed'
  reason?: string
  /** The elected peer owns this occurrence; leaving the plan due lets its launch validate. */
  delegated?: boolean
  /** The claim is already started or its outcome is unknown: never dispatch locally. */
  terminal?: boolean
  /** The claim is unknown without proving a local start; record a visible unconfirmed state. */
  unconfirmed?: string
}

interface StrictQuorumView {
  mode?: unknown
  required?: unknown
  reachableVoterIds?: unknown
}

/** A strict claim can only fail fast when its fixed majority is not reachable at all. */
function strictQuorumUnavailable(decision: FleetSchedulerClaimDecision): boolean {
  if (decision.status !== 'pending') return false
  const quorum = (decision as { quorum?: StrictQuorumView }).quorum
  if (
    quorum &&
    quorum.mode === 'strict' &&
    typeof quorum.required === 'number' &&
    Array.isArray(quorum.reachableVoterIds)
  ) {
    return quorum.reachableVoterIds.length < quorum.required
  }
  return decision.reason === 'no_quorum'
}

interface FinalizeOutcome {
  status: ScheduleRunStatus
  endedAt?: number
  startedAt?: number | null
  sessionKey?: string | null
  executionRunId?: string | null
  stopReason?: ScheduleRunStopReason | null
  error?: string | null
}

const DEFAULT_RECHECK_INTERVAL_MS = 5_000
const DEFAULT_CLAIM_RETRY_DELAY_MS = 1_000
const MAX_DEPENDENCY_CLAIM_ATTEMPTS = 3
// beginStart refusals that leave no local start possible: the prepared grant was released
// or lacks a valid ballot, so retrying locally cannot recover it and it needs a visible result.
const UNCONFIRMED_START_REFUSALS: ReadonlySet<string> = new Set(['released', 'no_ballot'])
const PAGE_LIMIT = 100
const MAX_PAGES = 100

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function firstConfirmedString(...values: Array<string | null | undefined>): string | undefined {
  for (const value of values) {
    if (value !== undefined && value !== null) return value
  }
  return undefined
}

function scheduleOrigin(scheduleId: string, runId: string): FleetOrigin {
  return { kind: 'schedule', scheduleId, runId }
}

function sameTrigger(left: Schedule['trigger'], right: Schedule['trigger']): boolean {
  if (left.kind !== right.kind) return false
  if (left.kind === 'once' && right.kind === 'once') return left.at === right.at
  if (left.kind === 'interval' && right.kind === 'interval') {
    return left.everyMs === right.everyMs && left.anchorAt === right.anchorAt
  }
  if (left.kind === 'cron' && right.kind === 'cron') {
    return left.expression === right.expression && left.timezone === right.timezone
  }
  return false
}

function sameDependencies(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const sortedLeft = [...left].sort()
  const sortedRight = [...right].sort()
  return sortedLeft.every((id, index) => id === sortedRight[index])
}

type DependencyTriggerMode = 'completion' | 'resume'

interface ScheduleAdvance {
  /** Snapshot that produced `next`; conflicts retry only while scheduling inputs are unchanged. */
  snapshot: Pick<Schedule, 'trigger' | 'nextRunAt'>
  revision: number
  next: number | null
  recomputeNext: (fresh: Schedule) => number | null
  origin: FleetOrigin
}

interface DependencyRetry {
  occurrenceId: string
  attempts: number
  retryAt: number
}

interface RetryAfter {
  retryAt: number
  /** Schedule version and occurrence the backoff belongs to; edits or plan changes discard it. */
  revision: number
  nextRunAt: number | null
}

interface SchedulerLoop {
  startup?: Promise<void>
  timer?: unknown
}

function defaultTimer() {
  return {
    setTimeout(callback: () => void, delayMs: number): unknown {
      const handle = setTimeout(callback, delayMs)
      ;(handle as { unref?: () => void }).unref?.()
      return handle
    },
    clearTimeout(handle: unknown): void {
      clearTimeout(handle as ReturnType<typeof setTimeout>)
    }
  }
}

export function createFleetSchedulerCore(deps: FleetSchedulerDeps): FleetSchedulerCore {
  const store: FleetSchedulerStore = deps.store
  const clock: FleetSchedulerClock = deps.clock
  const timer = deps.timer ?? defaultTimer()
  const lateToleranceMs = deps.lateToleranceMs ?? DEFAULT_LATE_TOLERANCE_MS
  const recheckIntervalMs = Math.max(1, deps.recheckIntervalMs ?? DEFAULT_RECHECK_INTERVAL_MS)
  const claimRetryDelayMs = Math.max(1, deps.claimRetryDelayMs ?? DEFAULT_CLAIM_RETRY_DELAY_MS)
  const report = deps.onError ?? ((error: unknown, context: string) => console.warn(`[fleet-scheduler] ${context}: ${errorText(error)}`))
  const retryAfter = new Map<string, RetryAfter>()
  const dependencyRetries = new Map<string, DependencyRetry>()
  let loop: SchedulerLoop | undefined
  let lastRecheckAt = Number.NEGATIVE_INFINITY
  let tail: Promise<void> = Promise.resolve()
  // All timer work shares one serial lane, including dependent and queued launches.
  let activeCycle: SchedulerLoop | undefined

  function cycleCancelled(): boolean {
    return activeCycle !== undefined && activeCycle !== loop
  }

  function now(): number {
    return clock.now()
  }

  function serial<T>(task: () => T | Promise<T>): Promise<T> {
    const result = tail.then(task)
    tail = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  function listSchedulesPaged(state: 'active' | 'paused' | 'completed' | 'all' = 'all'): Schedule[] {
    const result: Schedule[] = []
    let cursor: string | undefined
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = cursor === undefined ? { state, limit: PAGE_LIMIT } : { state, limit: PAGE_LIMIT, cursor }
      const resultPage = store.listSchedules(query)
      result.push(...resultPage.schedules)
      if (resultPage.nextCursor === null) break
      cursor = resultPage.nextCursor
    }
    return result
  }

  function listRunsPaged(query: Parameters<FleetSchedulerStore['listRuns']>[0] = {}): ScheduleRun[] {
    const result: ScheduleRun[] = []
    let cursor = query?.cursor
    for (let page = 0; page < MAX_PAGES; page++) {
      const resultPage: FleetScheduleRunPage = store.listRuns(
        cursor === undefined ? { ...query, limit: PAGE_LIMIT } : { ...query, cursor, limit: PAGE_LIMIT }
      )
      result.push(...resultPage.runs)
      if (resultPage.nextCursor === null) break
      cursor = resultPage.nextCursor
    }
    return result
  }

  function lookupSchedule(scheduleId: string): ScheduleLookup | null {
    const record = store.getScheduleRecord?.(scheduleId)
    if (record) {
      return { schedule: record.schedule, deleted: record.deletedAt !== null, voterIds: record.permission.voterIds }
    }
    const schedule = store.getSchedule(scheduleId)
    return schedule ? { schedule, deleted: false, voterIds: [] } : null
  }

  function setRetryAfter(schedule: Schedule, retryAt: number): void {
    retryAfter.set(schedule.id, { retryAt, revision: schedule.revision, nextRunAt: schedule.nextRunAt })
  }

  function retryAfterFor(schedule: Schedule): RetryAfter | undefined {
    const retry = retryAfter.get(schedule.id)
    if (!retry) return undefined
    if (retry.revision !== schedule.revision || retry.nextRunAt !== schedule.nextRunAt) {
      retryAfter.delete(schedule.id)
      return undefined
    }
    return retry
  }

  function pruneRetryAfter(activeSchedules: readonly Schedule[]): void {
    const activeIds = new Set(activeSchedules.map((schedule) => schedule.id))
    for (const scheduleId of retryAfter.keys()) {
      if (!activeIds.has(scheduleId)) retryAfter.delete(scheduleId)
    }
  }

  function nextDelay(): number {
    const at = now()
    let earliest = at + recheckIntervalMs
    const activeSchedules = listSchedulesPaged('active')
    const activeIds = new Set(activeSchedules.map((schedule) => schedule.id))
    pruneRetryAfter(activeSchedules)
    for (const [scheduleId, retry] of dependencyRetries) {
      if (!activeIds.has(scheduleId)) {
        dependencyRetries.delete(scheduleId)
        continue
      }
      if (retry.retryAt < earliest) earliest = retry.retryAt
    }
    for (const schedule of activeSchedules) {
      if (schedule.nextRunAt === null) continue
      const retry = retryAfterFor(schedule)
      const target = schedule.nextRunAt <= at ? Math.max(schedule.nextRunAt, retry?.retryAt ?? 0) : schedule.nextRunAt
      if (target < earliest) earliest = target
    }
    return Math.max(0, Math.min(earliest - at, recheckIntervalMs))
  }

  function arm(owner: SchedulerLoop, delay: number): void {
    const handle = timer.setTimeout(() => {
      if (loop !== owner || owner.timer !== handle) return
      delete owner.timer
      const work = owner.startup ? serial(() => cycle(owner, false)) : start()
      void work.catch((error) => report(error, 'tick'))
    }, delay)
    owner.timer = handle
  }

  async function cycle(owner: SchedulerLoop, initial: boolean): Promise<void> {
    if (loop !== owner) return
    activeCycle = owner
    try {
      if (initial) await recoverInternal()
      if (loop !== owner) return
      await tickInternal()
      if (loop === owner) arm(owner, nextDelay())
    } catch (error) {
      if (loop === owner) {
        // Recovery and the next deadline both read SQLite. A retry must not need another successful read.
        if (initial) delete owner.startup
        arm(owner, Math.min(claimRetryDelayMs, recheckIntervalMs))
      }
      throw error
    } finally {
      activeCycle = undefined
    }
  }

  function start(): Promise<void> {
    const owner: SchedulerLoop = loop ??= {}
    if (owner.startup) return owner.startup
    if (owner.timer !== undefined) timer.clearTimeout(owner.timer)
    delete owner.timer
    owner.startup = serial(() => cycle(owner, true))
    return owner.startup
  }

  function stop(): Promise<void> {
    const current = loop
    loop = undefined
    if (current?.timer !== undefined) timer.clearTimeout(current.timer)
    return tail
  }

  function localClaimAllowsDispatch(run: ScheduleRun, authority = deps.runAuthority(run)): boolean {
    if (authority.kind !== 'issuer') return false
    const claim = deps.claim
    if (run.trigger === 'manual' || !claim?.status || claim.localId === undefined) return true
    const state = claim.status(run.id)?.state
    return state?.phase === 'starting' && state.executorId === claim.localId
  }

  // The first dial is bounded by the transport. Deciding before it finishes can
  // persist a vote set without the intended executor, even if it connects a moment later.
  function waitingForVoters(lookup: ScheduleLookup): boolean {
    return lookup.voterIds.some(id => deps.initialConnectionPending?.(id))
  }

  async function claimOccurrence(lookup: ScheduleLookup, occurrenceId: string): Promise<ClaimAcquisition> {
    const strict = lookup.schedule.strict === true
    const claim = deps.claim
    if (!claim) return strict ? { status: 'failed', reason: 'quorum_unmet' } : { status: 'owned' }
    if (lookup.voterIds.length === 0) {
      return strict ? { status: 'failed', reason: 'quorum_unmet' } : { status: 'owned' }
    }
    const plan: FleetSchedulerClaimPlan = {
      occurrenceId,
      mode: strict ? 'strict' : 'available',
      voterIds: lookup.voterIds
    }
    let decision
    try {
      await claim.registerPlan?.(plan)
      decision = await claim.decide(plan)
    } catch (error) {
      return { status: 'retry', reason: errorText(error) }
    }
    if (decision.status === 'pending') {
      if (strict && strictQuorumUnavailable(decision)) return { status: 'failed', reason: 'quorum_unmet' }
      return { status: 'retry', reason: decision.reason ?? 'claim_pending' }
    }
    if (decision.status !== 'execute') {
      const unconfirmed =
        decision.status === 'unknown' &&
        (decision.reason === 'revote_not_released' || decision.reason === 'vote_conflict')
          ? decision.reason
          : undefined
      return {
        status: 'not_owned',
        reason: decision.reason ?? decision.status,
        ...(decision.status === 'delegated' ? { delegated: true } : {}),
        ...(decision.status === 'delegated' ? {} : { terminal: true }),
        ...(unconfirmed !== undefined ? { unconfirmed } : {})
      }
    }
    let begun
    try {
      begun = await claim.beginStart(occurrenceId)
    } catch (error) {
      return { status: 'retry', reason: errorText(error) }
    }
    if (begun.status === 'authorized') return { status: 'owned' }
    if (begun.status === 'not_authorized' && begun.phase === 'prepared') {
      try {
        await claim.releasePrepared?.(occurrenceId)
      } catch (error) {
        report(error, 'claim.releasePrepared')
      }
    }
    const reason = begun.reason ?? begun.status
    if (begun.status === 'already_started') {
      return { status: 'not_owned', reason, terminal: true }
    }
    if (UNCONFIRMED_START_REFUSALS.has(reason)) {
      return { status: 'not_owned', reason, unconfirmed: reason }
    }
    return { status: 'retry', reason }
  }

  async function claimRecordStarted(run: ScheduleRun): Promise<void> {
    if (!deps.claim || run.trigger === 'manual') return
    try {
      await deps.claim.recordStarted?.(run.id, run.runId ?? run.id)
    } catch (error) {
      report(error, 'claim.recordStarted')
    }
  }

  async function claimRecordCompleted(run: ScheduleRun): Promise<void> {
    if (!deps.claim || run.trigger === 'manual') return
    try {
      await deps.claim.recordCompleted?.(run.id)
    } catch (error) {
      report(error, 'claim.recordCompleted')
    }
  }

  async function deliver(notification: FleetNotification): Promise<void> {
    if (!deps.deliverNotification) return
    try {
      await deps.deliverNotification(notification)
    } catch (error) {
      report(error, 'deliverNotification')
    }
  }

  function isLegacyUnknownAlert(notification: FleetNotification, run: ScheduleRun): boolean {
    if (
      notification.kind !== 'schedule_run' ||
      notification.runId !== run.id ||
      notification.scheduleId !== run.scheduleId ||
      notification.severity !== 'failure'
    ) return false
    if (!notification.title.startsWith('Schedule \"') || !notification.title.endsWith('\" unknown')) {
      return false
    }
    const parts = notification.body.split('; ')
    return parts.includes('status=unknown') &&
      parts.some((part) => part.startsWith('trigger=')) &&
      parts.some((part) => part.startsWith('scheduledFor='))
  }

  function priorUnknownAlert(run: ScheduleRun): FleetNotification | null {
    const exact = store.getNotification(notificationIdFor(run.id, 'schedule_run', 'unknown'))
    if (exact) return exact
    const legacy = store.getNotification(notificationIdFor(run.id, 'schedule_run'))
    return legacy && isLegacyUnknownAlert(legacy, run) ? legacy : null
  }

  async function notifyAuto(
    run: ScheduleRun,
    lookup?: ScheduleLookup | null
  ): Promise<FleetNotification | null> {
    const resolved = lookup ?? lookupSchedule(run.scheduleId)
    if (!resolved) return null
    const policy = resolved.schedule.notification.policy
    const needsCorrection =
      policy === 'failure' && isTerminalStatus(run.status) && run.status !== 'failed'
    const priorUnknown = needsCorrection || run.status === 'unknown' ? priorUnknownAlert(run) : null
    const hasUnknownAlert = priorUnknown !== null
    if (!shouldAutoNotify(policy, run.status, hasUnknownAlert)) return null
    const channels = resolved.schedule.notification.channels
    if (channels.length === 0) return null
    // A legacy unknown alert already notified this run; do not send a second unknown alert.
    if (run.status === 'unknown' && priorUnknown) return priorUnknown
    const added = store.addNotification({
      id: notificationIdFor(run.id, 'schedule_run', run.status),
      kind: 'schedule_run',
      severity: notificationSeverity(run.status),
      title: autoNotificationTitle(resolved.schedule, run.status),
      body: autoNotificationBody(run, resolved.schedule, run.status),
      scheduleId: run.scheduleId,
      runId: run.id,
      sessionKey: run.sessionKey,
      channels,
      createdAt: now()
    })
    if (added.created) await deliver(added.notification)
    return added.notification
  }

  async function recordUnconfirmedOccurrence(
    lookup: ScheduleLookup,
    input: {
      occurrenceId: string
      trigger: 'scheduled' | 'dependency'
      scheduledFor: number
      reason: string
      dependencyRunId?: string | null
    }
  ): Promise<void> {
    const schedule = lookup.schedule
    const channels = schedule.notification.channels
    const dependency =
      input.dependencyRunId !== undefined && input.dependencyRunId !== null
        ? `, dependencyRun=${input.dependencyRunId}`
        : ''
    const added = store.addNotification({
      id: notificationIdFor(`${input.occurrenceId}:unconfirmed`, 'schedule_run'),
      kind: 'schedule_run',
      severity: 'failure',
      title: `Schedule "${schedule.name}" unconfirmed`,
      body:
        `Schedule "${schedule.name}" (${schedule.id}) occurrence ${input.occurrenceId} ` +
        `(${input.trigger}, scheduledFor=${input.scheduledFor}${dependency}) has an unconfirmed claim outcome ` +
        `(${input.reason}); no local run was created to avoid duplicating or overwriting an existing run. ` +
        'Check other machines or reconcile before rerunning.',
      scheduleId: schedule.id,
      runId: null,
      sessionKey: null,
      channels: [...channels],
      createdAt: now()
    })
    if (added.created && channels.length > 0) await deliver(added.notification)
  }

  function findRunByTrustedId(runId: string): ScheduleRun | null {
    return store.getRun(runId) ?? store.getRunByExecutionRunId(runId)
  }

  async function notifyFromRunInternal(runId: string, summary: FleetSchedulerNotifySummary): Promise<FleetNotification | null> {
    const run = findRunByTrustedId(runId)
    if (!run) return null
    const lookup = lookupSchedule(run.scheduleId)
    if (!lookup) return null
    if (!agentNotifyAllowed(lookup.schedule.notification.policy)) return null
    const channels = lookup.schedule.notification.channels
    if (channels.length === 0) return null
    const title =
      summary.title !== undefined && summary.title.trim().length > 0
        ? summary.title.trim().slice(0, 500)
        : `Schedule "${lookup.schedule.name}"`
    const added = store.addNotification({
      id: notificationIdFor(run.id, 'agent'),
      kind: 'agent',
      severity: summary.severity ?? (run.status === 'failed' || run.status === 'unknown' ? 'failure' : 'info'),
      title,
      body: summary.body,
      scheduleId: run.scheduleId,
      runId: run.id,
      sessionKey: run.sessionKey,
      channels,
      createdAt: now()
    })
    if (added.created) await deliver(added.notification)
    return added.notification
  }

  async function applyRunOutcome(
    runId: string,
    outcome: FinalizeOutcome,
    options: { claim?: boolean } = {}
  ): Promise<ScheduleRun | null> {
    const current = store.getRun(runId)
    if (!current) return null
    if (isTerminalStatus(current.status)) return current
    // An accepted stop request is provisional until recheck confirms the outcome. A run that
    // finishes naturally (succeeded/failed/skipped) must not retain that stop reason.
    const stopReason = isTerminalStatus(outcome.status) && outcome.status !== 'stopped'
      ? null
      : outcome.stopReason
    const update: FleetSchedulerRunStatusUpdate = {
      runId,
      status: outcome.status,
      ...(outcome.startedAt !== undefined ? { startedAt: outcome.startedAt } : {}),
      ...(outcome.endedAt !== undefined ? { endedAt: outcome.endedAt } : {}),
      ...(outcome.sessionKey !== undefined ? { sessionKey: outcome.sessionKey } : {}),
      ...(outcome.executionRunId !== undefined ? { executionRunId: outcome.executionRunId } : {}),
      ...(stopReason !== undefined ? { stopReason } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {})
    }
    const updated = store.updateRunStatus(update).run
    return afterRunOutcome(updated, options)
  }

  async function afterRunOutcome(updated: ScheduleRun, options: { claim?: boolean } = {}): Promise<ScheduleRun> {
    const lookup = lookupSchedule(updated.scheduleId)
    if (options.claim !== false) await claimRecordCompleted(updated)
    if (isTerminalStatus(updated.status) || updated.status === 'unknown') {
      await notifyAuto(updated, lookup)
    }
    if (updated.status === 'succeeded') await triggerDependents(updated)
    if (isTerminalStatus(updated.status)) {
      await releaseQueued(updated.scheduleId)
    }
    return updated
  }

  async function markUnknownRun(
    runId: string,
    reason: string,
    extra: { endedAt?: number; startedAt?: number | null; sessionKey?: string | null; executionRunId?: string | null } = {},
    options: { claim?: boolean } = {}
  ): Promise<ScheduleRun | null> {
    const current = store.getRun(runId)
    if (!current) return null
    if (isTerminalStatus(current.status)) return current
    const startedAt = extra.startedAt ?? current.startedAt
    const sessionKey = firstConfirmedString(extra.sessionKey, current.sessionKey)
    const executionRunId = firstConfirmedString(extra.executionRunId, current.runId)
    if (current.status === 'unknown') {
      const nextReason = current.error ?? reason
      const changes: Omit<FleetSchedulerRunStatusUpdate, 'runId' | 'status'> = {}
      if (nextReason !== current.error) changes.error = nextReason
      if (startedAt !== null && startedAt !== current.startedAt) changes.startedAt = startedAt
      if (sessionKey !== undefined && sessionKey !== current.sessionKey) changes.sessionKey = sessionKey
      if (executionRunId !== undefined && executionRunId !== current.runId) changes.executionRunId = executionRunId
      if (Object.keys(changes).length === 0) return current
      // Evidence-only updates on an already unknown run stay silent: no second alert, queue
      // release, or claim completion; the run remains unresolved until a recheck resolves it.
      return store.updateRunStatus({ runId: current.id, status: 'unknown', ...changes }).run
    }
    return applyRunOutcome(
      runId,
      {
        status: 'unknown',
        endedAt: extra.endedAt ?? now(),
        ...(startedAt !== null ? { startedAt } : {}),
        ...(sessionKey !== undefined ? { sessionKey } : {}),
        ...(executionRunId !== undefined ? { executionRunId } : {}),
        error: reason
      },
      options
    )
  }

  function waitingInQueue(run: ScheduleRun): boolean {
    return run.status === 'pending' && run.trigger !== 'manual' && run.queuedFromRunId !== null
  }

  async function triggerDependents(succeededRun: ScheduleRun): Promise<void> {
    let schedules: Schedule[]
    try {
      schedules = listSchedulesPaged('active')
    } catch (error) {
      report(error, 'dependents.list')
      return
    }
    for (const dependent of schedules) {
      if (dependent.dependsOn.length === 0 || !dependent.dependsOn.includes(succeededRun.scheduleId)) continue
      try {
        await triggerDependentSchedule(dependent, 'completion')
      } catch (error) {
        report(error, `dependency:${dependent.id}`)
      }
    }
  }

  async function triggerDependentSchedule(dependent: Schedule, mode: DependencyTriggerMode): Promise<void> {
    const lookup = lookupSchedule(dependent.id)
    if (
      !lookup ||
      lookup.deleted ||
      lookup.schedule.state !== 'active' ||
      lookup.schedule.createdAt !== dependent.createdAt ||
      !sameDependencies(lookup.schedule.dependsOn, dependent.dependsOn)
    ) {
      dependencyRetries.delete(dependent.id)
      return
    }
    const current = lookup.schedule
    if (current.dependsOn.length === 0) {
      dependencyRetries.delete(current.id)
      return
    }
    const history: FleetDependencyHistory = {
      runsFor: (scheduleId, status) =>
        listRunsPaged(status === undefined ? { scheduleId } : { scheduleId, status })
    }
    const trigger = resolveDependencyTrigger(current, history)
    if (!trigger) {
      dependencyRetries.delete(current.id)
      return
    }
    const occurrenceId = dependencyOccurrenceId(current.id, trigger.dependencyRunIds)
    const at = now()
    const retry = dependencyRetries.get(current.id)
    if (retry && retry.occurrenceId === occurrenceId && at < retry.retryAt) return
    const priorAttempts = retry?.occurrenceId === occurrenceId ? retry.attempts : 0
    let occurrence: FleetSchedulerOccurrence
    if (mode === 'resume') {
      // Recovery and backoff only resume an occurrence already persisted by a real completion
      // event; never backfill a dependency success the scheduler did not witness.
      const existing = store.getOccurrence(occurrenceId)
      if (
        !existing ||
        existing.scheduleId !== current.id ||
        existing.trigger !== 'dependency' ||
        existing.runId !== null
      ) {
        dependencyRetries.delete(current.id)
        return
      }
      occurrence = existing
    } else {
      occurrence = store.ensureOccurrence({
        scheduleId: current.id,
        trigger: 'dependency',
        scheduledFor: at,
        occurrenceId,
        origin: scheduleOrigin(current.id, occurrenceId)
      }).occurrence
      if (
        occurrence.scheduleId !== current.id ||
        occurrence.trigger !== 'dependency' ||
        occurrence.runId !== null
      ) {
        dependencyRetries.delete(current.id)
        return
      }
    }
    // Persist a witnessed dependency before stopping. Recovery only resumes recorded occurrences.
    if (cycleCancelled()) return
    if (waitingForVoters(lookup)) {
      dependencyRetries.set(current.id, { occurrenceId, attempts: priorAttempts, retryAt: at + claimRetryDelayMs })
      return
    }
    const owned: OwnedOccurrence = {
      lookup,
      occurrenceId,
      trigger: 'dependency',
      scheduledFor: occurrence.scheduledFor,
      dependencyRunId: trigger.lastRunId
    }
    const claim = await claimOccurrence(lookup, occurrenceId)
    if (claim.status === 'owned') {
      dependencyRetries.delete(current.id)
      await startOwnedOccurrence(owned)
      return
    }
    if (claim.status === 'failed') {
      dependencyRetries.delete(current.id)
      await createFailedOccurrence(owned, claim.reason ?? 'quorum_unmet')
      return
    }
    if (
      claim.status === 'not_owned' &&
      (claim.delegated === true || claim.terminal === true || claim.unconfirmed !== undefined)
    ) {
      // A delegated owner, an already started/unknown claim, or a released/unconfirmed grant
      // is never launched locally and needs no local retry. Unknown outcomes without proof of
      // a local start leave a visible notification instead of a duplicate run.
      if (claim.unconfirmed !== undefined) {
        try {
          await recordUnconfirmedOccurrence(lookup, {
            occurrenceId,
            trigger: 'dependency',
            scheduledFor: occurrence.scheduledFor,
            reason: claim.unconfirmed,
            dependencyRunId: trigger.lastRunId
          })
        } catch (error) {
          report(error, `unconfirmed:${occurrenceId}`)
        }
      }
      dependencyRetries.set(current.id, {
        occurrenceId,
        attempts: MAX_DEPENDENCY_CLAIM_ATTEMPTS,
        retryAt: Number.POSITIVE_INFINITY
      })
      return
    }
    const attempts = priorAttempts + 1
    if (attempts >= MAX_DEPENDENCY_CLAIM_ATTEMPTS) {
      dependencyRetries.delete(current.id)
      await createUnknownOccurrence(owned, `dependency_claim_unresolved:${claim.reason ?? claim.status}`)
      return
    }
    dependencyRetries.set(current.id, { occurrenceId, attempts, retryAt: at + claimRetryDelayMs })
  }

  interface OwnedOccurrence {
    lookup: ScheduleLookup
    occurrenceId: string
    trigger: 'scheduled' | 'dependency'
    scheduledFor: number
    dependencyRunId?: string | null
  }

  function createOccurrenceRun(
    input: OwnedOccurrence,
    extra: { status?: ScheduleRunStatus; queuedFromRunId?: string | null; createdAt?: number } = {}
  ) {
    const schedule = input.lookup.schedule
    const origin = scheduleOrigin(schedule.id, input.occurrenceId)
    return store.createRun({
      id: input.occurrenceId,
      scheduleId: schedule.id,
      scheduleRevision: schedule.revision,
      trigger: input.trigger,
      scheduledFor: input.scheduledFor,
      occurrenceId: input.occurrenceId,
      dependencyRunId: input.dependencyRunId ?? null,
      queuedFromRunId: extra.queuedFromRunId ?? null,
      ...(extra.status !== undefined ? { status: extra.status } : {}),
      origin,
      createdAt: extra.createdAt ?? now()
    })
  }

  async function createSkippedOccurrence(input: OwnedOccurrence, queuedFromRunId: string | null = null): Promise<void> {
    const created = createOccurrenceRun(input, { status: 'pending', queuedFromRunId })
    if (isTerminalStatus(created.run.status)) return
    await applyRunOutcome(created.run.id, { status: 'skipped', endedAt: now(), error: null })
  }

  async function createFailedOccurrence(input: OwnedOccurrence, error: string): Promise<void> {
    const created = createOccurrenceRun(input, { status: 'pending' })
    if (isTerminalStatus(created.run.status)) return
    await applyRunOutcome(created.run.id, { status: 'failed', endedAt: now(), error }, { claim: false })
  }

  async function createUnknownOccurrence(input: OwnedOccurrence, error: string): Promise<void> {
    const created = createOccurrenceRun(input, { status: 'pending' })
    if (isTerminalStatus(created.run.status) || created.run.status === 'unknown') return
    await markUnknownRun(created.run.id, error, { endedAt: now() }, { claim: false })
  }

  async function startOwnedOccurrence(
    input: OwnedOccurrence,
    options: { acceptedAt?: number } = {}
  ): Promise<ScheduleRun | null> {
    const schedule = input.lookup.schedule
    const active = listRunsPaged({ scheduleId: schedule.id, status: [...UNRESOLVED_RUN_STATUSES] }).filter(
      (run) => run.id !== input.occurrenceId && run.scheduleId === schedule.id
    )
    if (active.length > 0 && schedule.overlap === 'skip') {
      await createSkippedOccurrence(input)
      return store.getRun(input.occurrenceId)
    }
    if (active.length > 0 && schedule.overlap === 'queue_once') {
      const anchor = active.find((run) => run.status !== 'pending') ?? active.find((run) => !waitingInQueue(run))
      const queuedFromRunId = anchor?.id ?? active[0].queuedFromRunId
      const created = createOccurrenceRun(input, { status: 'pending', queuedFromRunId })
      // Persist the replacement before retiring the prior queue entry, including after a crash.
      await releaseQueued(schedule.id)
      return store.getRun(created.run.id)
    }
    const created = createOccurrenceRun(input, { status: 'pending' })
    if (created.run.status === 'pending') {
      return dispatchPendingRun(
        created.run.id,
        created.created && options.acceptedAt !== undefined ? { acceptedAt: options.acceptedAt } : {}
      )
    }
    return created.run
  }

  async function dispatchPendingRun(runId: string, options: { acceptedAt?: number } = {}): Promise<ScheduleRun | null> {
    const current = store.getRun(runId)
    if (!current) return null
    if (current.status !== 'pending' || cycleCancelled()) return current
    const authority = deps.runAuthority(current)
    if (authority.kind === 'executor') return recheckRun(current, authority)
    if (!localClaimAllowsDispatch(current, authority)) return current
    const queued = waitingInQueue(current)
    if (queued && store.hasNewerQueuedRun(current)) {
      const skipped = store.updateRunStatus({
        runId: current.id, status: 'skipped', endedAt: now(), error: 'superseded_by_queued'
      }).run
      await claimRecordCompleted(skipped)
      return skipped
    }
    const lookup = lookupSchedule(current.scheduleId)
    if (!lookup || lookup.deleted) {
      return applyRunOutcome(current.id, {
        status: 'stopped',
        endedAt: now(),
        stopReason: 'schedule_deleted',
        error: null
      })
    }
    if (lookup.schedule.state === 'paused' && current.trigger !== 'manual') {
      return applyRunOutcome(current.id, {
        status: 'stopped',
        endedAt: now(),
        stopReason: 'schedule_paused',
        error: null
      })
    }
    if (queued) {
      const active = listRunsPaged({ scheduleId: current.scheduleId, status: [...UNRESOLVED_RUN_STATUSES] })
      if (active.some((run) => !waitingInQueue(run))) return current
    }
    const lateMs = (options.acceptedAt ?? now()) - current.scheduledFor
    if (current.trigger === 'scheduled' && current.queuedFromRunId === null && lateMs > lateToleranceMs) {
      // A fresh run accepted by a due tick uses its acceptance time, so a clock crossing during
      // an async claim does not turn it into missed. Recovered or reused pending runs omit
      // acceptedAt and remain overdue after the lateness window; the authorized executor records
      // the missed failure once.
      return applyRunOutcome(current.id, {
        status: 'failed',
        endedAt: now(),
        error: `missed_occurrence:${lateMs}ms_late`
      })
    }
    if (current.trigger !== 'manual' && waitingForVoters(lookup)) return current
    const schedule = lookup.schedule
    let plan
    try {
      plan = await deps.machines.select({
        placement: schedule.placement,
        workspace: schedule.workspace,
        models: schedule.models,
        atMs: now()
      })
    } catch (error) {
      if (cycleCancelled()) return current
      return applyRunOutcome(current.id, {
        status: 'failed',
        endedAt: now(),
        error: `machine_select_failed:${errorText(error)}`
      })
    }
    if (cycleCancelled()) return current
    const attempts = plan.attempts ?? []
    if (attempts.length === 0) {
      const rejected = (plan.rejected ?? [])
        .slice(0, 3)
        .map((item) => `${item.machineId}:${item.reason}`)
        .join(',')
      return applyRunOutcome(current.id, {
        status: 'failed',
        endedAt: now(),
        error: rejected.length > 0 ? `no_available_machine:${rejected}` : 'no_available_machine'
      })
    }
    let lastError = 'no_available_machine'
    let run = current
    for (const attempt of attempts) {
      const model = attempt.model
      if (!model) {
        lastError = 'no_model_available'
        continue
      }
      const workspace = sessionWorkspaceForAttempt(schedule.workspace, attempt.path)
      if (!workspace) {
        lastError = 'workspace_missing'
        continue
      }
      run = store.updateRunStatus({
        runId: run.id,
        status: 'starting',
        machineId: attempt.machineId,
        machineReason: attempt.reason,
        model
      }).run
      let outcome
      try {
        outcome = await deps.launch.start({
          runId: run.id,
          scheduleId: schedule.id,
          ...(run.scheduleRevision !== undefined ? { scheduleRevision: run.scheduleRevision } : {}),
          trigger: run.trigger,
          scheduledFor: run.scheduledFor,
          machineId: attempt.machineId,
          workspace,
          prompt: schedule.prompt,
          model,
          origin: run.origin
        })
      } catch (error) {
        outcome = { status: 'unknown', reason: `launch_error:${errorText(error)}` } as const
      }
      if (outcome.status === 'not_started') {
        lastError = outcome.reason ?? 'not_started'
        if (cycleCancelled()) break
        continue
      }
      if (outcome.status === 'started' || outcome.status === 'running') {
        const startedAt = outcome.startedAt ?? now()
        run = store.updateRunStatus({
          runId: run.id,
          status: 'running',
          startedAt,
          sessionKey: outcome.sessionKey ?? null,
          executionRunId: outcome.executionRunId ?? null
        }).run
        await claimRecordStarted(run)
        return run
      }
      if (outcome.status === 'succeeded' || outcome.status === 'failed' || outcome.status === 'stopped') {
        return applyRunOutcome(run.id, {
          status: outcome.status,
          startedAt: outcome.startedAt ?? null,
          endedAt: outcome.endedAt ?? now(),
          sessionKey: outcome.sessionKey ?? null,
          executionRunId: outcome.executionRunId ?? null,
          error: outcome.reason ?? null
        })
      }
      return markUnknownRun(run.id, outcome.reason ?? 'launch_unknown', {
        startedAt: outcome.startedAt ?? null,
        sessionKey: outcome.sessionKey ?? null,
        executionRunId: outcome.executionRunId ?? null
      })
    }
    return applyRunOutcome(run.id, { status: 'failed', endedAt: now(), error: lastError })
  }

  async function releaseQueued(scheduleId: string): Promise<void> {
    for (const run of listRunsPaged({ scheduleId, status: ['pending'] })) {
      if (waitingInQueue(run)) await dispatchPendingRun(run.id)
    }
  }

  async function safeRecheck(run: ScheduleRun): Promise<FleetSchedulerRecheckResult> {
    try {
      return await deps.launch.recheck(run)
    } catch (error) {
      return { status: 'unknown', reason: `recheck_error:${errorText(error)}` }
    }
  }

  async function applyRecheckOutcome(
    run: ScheduleRun,
    outcome: FleetSchedulerRecheckResult,
    options: {
      stopReason?: ScheduleRunStopReason
      confirmedSessionKey?: string | null
      confirmedExecutionRunId?: string | null
    } = {}
  ): Promise<ScheduleRun | null> {
    const current = store.getRun(run.id)
    if (!current) return null
    if (isTerminalStatus(current.status)) return current
    const sessionKey = firstConfirmedString(outcome.sessionKey, options.confirmedSessionKey, current.sessionKey)
    const executionRunId = firstConfirmedString(
      outcome.executionRunId,
      options.confirmedExecutionRunId,
      current.runId
    )
    const startedAt = outcome.startedAt === undefined ? current.startedAt : outcome.startedAt
    if (outcome.status === 'started' || outcome.status === 'running') {
      const changed =
        current.status !== 'running' ||
        current.startedAt !== startedAt ||
        current.endedAt !== null ||
        current.error !== null ||
        (sessionKey !== undefined && sessionKey !== current.sessionKey) ||
        (executionRunId !== undefined && executionRunId !== current.runId)
      if (!changed) return current
      const updated = store.updateRunStatus({
        runId: current.id,
        status: 'running',
        startedAt: startedAt ?? now(),
        endedAt: null,
        error: null,
        ...(sessionKey !== undefined && sessionKey !== current.sessionKey ? { sessionKey } : {}),
        ...(executionRunId !== undefined && executionRunId !== current.runId ? { executionRunId } : {})
      }).run
      await claimRecordStarted(updated)
      return updated
    }
    if (outcome.status === 'succeeded' || outcome.status === 'failed' || outcome.status === 'stopped') {
      return applyRunOutcome(current.id, {
        status: outcome.status,
        startedAt,
        endedAt: outcome.endedAt ?? now(),
        ...(sessionKey !== undefined ? { sessionKey } : {}),
        ...(executionRunId !== undefined ? { executionRunId } : {}),
        ...(outcome.status === 'stopped' && options.stopReason !== undefined
          ? { stopReason: options.stopReason }
          : {}),
        error: outcome.status === 'failed' ? (outcome.reason ?? 'execution_failed') : null
      })
    }
    const reason =
      outcome.status === 'not_started'
        ? current.status === 'running'
          ? 'execution_not_found'
          : 'start_interrupted'
        : (outcome.reason ?? 'execution_unknown')
    return markUnknownRun(current.id, reason, {
      ...(outcome.startedAt !== null && outcome.startedAt !== undefined ? { startedAt: outcome.startedAt } : {}),
      ...(sessionKey !== undefined ? { sessionKey } : {}),
      ...(executionRunId !== undefined ? { executionRunId } : {})
    })
  }

  function needsExecutionBinding(run: ScheduleRun): boolean {
    return run.status === 'pending' || run.status === 'starting' || run.machineId === null ||
      run.runId === null || run.sessionKey === null || run.startedAt === null || run.model === null
  }

  async function recheckRun(run: ScheduleRun, authority: FleetRunAuthority): Promise<ScheduleRun | null> {
    if (authority.kind === 'observer') return run
    if (authority.kind === 'executor' && needsExecutionBinding(run)) {
      // Fence dispatch and pending-only cancellation before checking the execution's current state.
      run = store.updateRunStatus({
        runId: run.id, status: run.status === 'pending' ? 'starting' : run.status,
        machineId: authority.machineId, model: authority.model,
        machineReason: run.machineId === authority.machineId ? run.machineReason : null,
        sessionKey: authority.sessionKey, executionRunId: authority.executionRunId, startedAt: authority.startedAt
      }).run
    }
    return applyRecheckOutcome(run, await safeRecheck(run))
  }

  async function processRuns(forceRecheck: boolean): Promise<void> {
    const pending = listRunsPaged({ status: ['pending'] }).filter((run) => run.status === 'pending')
    for (const run of pending) {
      if (cycleCancelled()) return
      try {
        await dispatchPendingRun(run.id)
      } catch (error) {
        report(error, `pending:${run.id}`)
      }
    }
    const at = now()
    if (!forceRecheck && at - lastRecheckAt < recheckIntervalMs) return
    lastRecheckAt = at
    const snapshots = listRunsPaged({ status: ['starting', 'running', 'unknown'] })
    for (const snapshot of snapshots) {
      if (cycleCancelled()) return
      const run = store.getRun(snapshot.id)
      if (!run) continue
      if (run.status !== 'starting' && run.status !== 'running' && run.status !== 'unknown') continue
      try {
        await recheckRun(run, deps.runAuthority(run))
      } catch (error) {
        report(error, `recheck:${run.id}`)
      }
    }
  }

  async function advanceScheduleRun(scheduleId: string, advance: ScheduleAdvance): Promise<void> {
    let revision = advance.revision
    let next = advance.next
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (next === null) store.completeSchedule({ scheduleId, expectedRevision: revision, origin: advance.origin })
        else store.setScheduleNextRun(scheduleId, next, { expectedRevision: revision, origin: advance.origin })
        return
      } catch (error) {
        const code = (error as { code?: string }).code
        if (code === 'revision_conflict' && attempt === 0) {
          const fresh = lookupSchedule(scheduleId)
          if (!fresh || fresh.deleted || fresh.schedule.state !== 'active') {
            // The user paused, completed, or deleted the schedule while this occurrence was handled.
            return
          }
          if (
            fresh.schedule.nextRunAt !== advance.snapshot.nextRunAt ||
            !sameTrigger(fresh.schedule.trigger, advance.snapshot.trigger)
          ) {
            // A user edit re-planned the trigger, or another writer already advanced the plan. Retrying
            // with the stale next/complete decision would overwrite the fresh schedule.
            return
          }
          revision = fresh.schedule.revision
          next = advance.recomputeNext(fresh.schedule)
          continue
        }
        report(error, `advance:${scheduleId}`)
        return
      }
    }
  }

  async function repairActiveSchedule(lookup: ScheduleLookup): Promise<void> {
    const schedule = lookup.schedule
    const at = now()
    await advanceScheduleRun(schedule.id, {
      snapshot: schedule,
      revision: schedule.revision,
      next: nextRunAtFromNow(clock, schedule, at),
      recomputeNext: (fresh) => nextRunAtFromNow(clock, fresh, at),
      origin: schedule.origin
    })
  }

  function waitForLaunchBinding(schedule: Schedule, occurrenceId: string): boolean {
    const run = store.getRun(occurrenceId)
    if (!run || (run.status !== 'pending' && run.status !== 'starting')) return false
    // Replication can precede the launch RPC. Only the issuer of an intentional queue
    // entry may advance the plan before binding the execution.
    if (waitingInQueue(run) && localClaimAllowsDispatch(run)) return false
    setRetryAfter(schedule, now() + claimRetryDelayMs)
    return true
  }

  async function handleDueOccurrence(
    schedule: Schedule,
    scheduledFor: number,
    at: number
  ): Promise<void> {
    const lookup = lookupSchedule(schedule.id)
    if (!lookup || lookup.deleted || lookup.schedule.state !== 'active') return
    const ensured = store.ensureOccurrence({
      scheduleId: schedule.id,
      trigger: 'scheduled',
      scheduledFor,
      origin: schedule.origin
    })
    const occurrenceId = ensured.occurrence.occurrenceId
    const origin = scheduleOrigin(schedule.id, occurrenceId)
    const advance = () => {
      if (waitForLaunchBinding(schedule, occurrenceId)) return
      // Skip intervening past slots, including time spent claiming or launching. Keep a distinct slot due exactly now.
      const after = Math.max(scheduledFor, Math.max(at, now()) - 1)
      return advanceScheduleRun(schedule.id, {
        snapshot: schedule,
        revision: schedule.revision,
        next: clock.nextOccurrence(schedule.trigger, after),
        recomputeNext: (fresh) => clock.nextOccurrence(fresh.trigger, after),
        origin
      })
    }
    if (ensured.occurrence.runId !== null) {
      const existing = store.getRun(ensured.occurrence.runId)
      if (existing && existing.status === 'pending') await dispatchPendingRun(existing.id)
      await advance()
      return
    }
    const claim = await claimOccurrence(lookup, occurrenceId)
    if (claim.status === 'retry') {
      setRetryAfter(schedule, at + claimRetryDelayMs)
      return
    }
    retryAfter.delete(schedule.id)
    if (claim.status === 'not_owned') {
      // A delegated non-owner must not advance its local plan revision: the elected owner's
      // launch is validated against the same due revision on this machine, and timer wakeups
      // wait for sync with the same bounded retry backoff as a pending claim.
      if (claim.delegated === true) {
        setRetryAfter(schedule, at + claimRetryDelayMs)
        return
      }
      if (claim.unconfirmed !== undefined) {
        try {
          await recordUnconfirmedOccurrence(lookup, {
            occurrenceId,
            trigger: 'scheduled',
            scheduledFor,
            reason: claim.unconfirmed
          })
        } catch (error) {
          report(error, `unconfirmed:${occurrenceId}`)
        }
      }
      await advance()
      return
    }
    const owned: OwnedOccurrence = { lookup, occurrenceId, trigger: 'scheduled', scheduledFor }
    if (claim.status === 'failed') {
      await createFailedOccurrence(owned, claim.reason ?? 'quorum_unmet')
      await advance()
      return
    }
    await startOwnedOccurrence(owned, { acceptedAt: at })
    await advance()
  }

  async function handleMissedOccurrence(
    schedule: Schedule,
    decision: { scheduledFor: number; lateMs: number; nextRunAt: number | null },
    at: number
  ): Promise<void> {
    const lookup = lookupSchedule(schedule.id)
    if (!lookup || lookup.deleted) return
    const ensured = store.ensureOccurrence({
      scheduleId: schedule.id,
      trigger: 'scheduled',
      scheduledFor: decision.scheduledFor,
      origin: schedule.origin
    })
    const occurrenceId = ensured.occurrence.occurrenceId
    const origin = scheduleOrigin(schedule.id, occurrenceId)
    const advance = () =>
      advanceScheduleRun(schedule.id, {
        snapshot: schedule,
        revision: schedule.revision,
        next: decision.nextRunAt,
        recomputeNext: (fresh) => clock.nextOccurrence(fresh.trigger, at),
        origin
      })
    retryAfter.delete(schedule.id)
    if (ensured.occurrence.runId !== null) {
      const existing = store.getRun(ensured.occurrence.runId)
      if (
        existing &&
        existing.status === 'pending' &&
        existing.queuedFromRunId === null &&
        localClaimAllowsDispatch(existing)
      ) {
        // A crash-restart leftover for an overdue occurrence must not start later.
        await applyRunOutcome(existing.id, {
          status: 'failed',
          endedAt: at,
          error: `missed_occurrence:${decision.lateMs}ms_late`
        })
      }
      if (waitForLaunchBinding(schedule, occurrenceId)) return
      await advance()
      return
    }
    const claim = await claimOccurrence(lookup, occurrenceId)
    if (claim.status === 'retry') {
      setRetryAfter(schedule, at + claimRetryDelayMs)
      return
    }
    retryAfter.delete(schedule.id)
    if (claim.status === 'not_owned') {
      // Without claim authority for this occurrence, never record a local missed failure: the
      // elected owner finalizes it and an already-started/uncertain claim may still execute.
      if (claim.delegated === true) {
        setRetryAfter(schedule, at + claimRetryDelayMs)
        return
      }
      if (claim.unconfirmed !== undefined) {
        try {
          await recordUnconfirmedOccurrence(lookup, {
            occurrenceId,
            trigger: 'scheduled',
            scheduledFor: decision.scheduledFor,
            reason: claim.unconfirmed
          })
        } catch (error) {
          report(error, `unconfirmed:${occurrenceId}`)
        }
      }
      await advance()
      return
    }
    const owned: OwnedOccurrence = { lookup, occurrenceId, trigger: 'scheduled', scheduledFor: decision.scheduledFor }
    if (claim.status === 'failed') {
      await createFailedOccurrence(owned, claim.reason ?? 'quorum_unmet')
      await advance()
      return
    }
    const created = createOccurrenceRun(owned, { status: 'pending', createdAt: at })
    if (!isTerminalStatus(created.run.status)) {
      await applyRunOutcome(created.run.id, {
        status: 'failed',
        endedAt: at,
        error: `missed_occurrence:${decision.lateMs}ms_late`
      })
    }
    await advance()
  }

  async function processScheduleTick(schedule: Schedule, at: number): Promise<void> {
    const lookup = lookupSchedule(schedule.id)
    if (!lookup || lookup.deleted) return
    const current = lookup.schedule
    if (current.state !== 'active') return
    if (current.nextRunAt === null) {
      await repairActiveSchedule(lookup)
      return
    }
    const decision = decideScheduleTick({ schedule: current, now: at, clock, lateToleranceMs })
    if (decision.kind === 'idle') return
    if (waitingForVoters(lookup)) {
      setRetryAfter(current, at + claimRetryDelayMs)
      return
    }
    if (decision.kind === 'missed') {
      await handleMissedOccurrence(current, decision, at)
      return
    }
    await handleDueOccurrence(current, decision.scheduledFor, at)
  }

  async function processSchedules(at: number): Promise<void> {
    if (cycleCancelled()) return
    const schedules = listSchedulesPaged('active')
    pruneRetryAfter(schedules)
    for (const schedule of schedules) {
      if (cycleCancelled()) return
      const retry = retryAfterFor(schedule)
      if (retry !== undefined && at < retry.retryAt) continue
      try {
        await processScheduleTick(schedule, at)
      } catch (error) {
        setRetryAfter(schedule, at + claimRetryDelayMs)
        report(error, `schedule:${schedule.id}`)
      }
    }
    for (const schedule of schedules) {
      if (cycleCancelled()) return
      if (schedule.dependsOn.length === 0) continue
      const retry = dependencyRetries.get(schedule.id)
      if (retry !== undefined && Number.isFinite(retry.retryAt) && at < retry.retryAt) continue
      try {
        await triggerDependentSchedule(schedule, 'resume')
      } catch (error) {
        const prior = dependencyRetries.get(schedule.id)
        if (prior) dependencyRetries.set(schedule.id, { ...prior, retryAt: at + claimRetryDelayMs })
        report(error, `dependency:${schedule.id}`)
      }
    }
    const activeIds = new Set(schedules.map((schedule) => schedule.id))
    for (const scheduleId of dependencyRetries.keys()) {
      if (!activeIds.has(scheduleId)) dependencyRetries.delete(scheduleId)
    }
  }

  async function tickInternal(): Promise<void> {
    await processRuns(false)
    await processSchedules(now())
  }

  async function recoverInternal(): Promise<void> {
    lastRecheckAt = Number.NEGATIVE_INFINITY
    await processRuns(true)
    await processSchedules(now())
  }

  async function stopRunInternal(input: StopRunInput): Promise<ScheduleRun> {
    let run = store.getRun(input.runId)
    if (!run) throw new Error(`run_not_found:${input.runId}`)
    if (!isTerminalStatus(run.status)) {
      const authority = deps.runAuthority(run)
      if (authority.kind === 'observer') {
        throw new FleetRouterError('issuer_not_authorized', 'Only the issuing or executing machine can stop this run')
      }
      if (authority.kind === 'executor' && needsExecutionBinding(run)) {
        run = await recheckRun(run, authority)
        if (!run || run.status === 'pending' || run.runId !== authority.executionRunId || run.sessionKey !== authority.sessionKey) {
          throw new FleetRouterError('outcome_unknown', 'Could not confirm execution', { outcomeUnknown: true })
        }
      }
    }
    if (input.clientRequestId !== undefined) {
      const reserved = store.reserveRunStop(input)
      if (reserved.replayed) {
        const current = reserved.run
        if (!isTerminalStatus(current.status) && current.status !== 'unknown' && current.stopReason !== input.stopReason) {
          throw new FleetRouterError('outcome_unknown', 'Stop was not confirmed. Check the run history before retrying.', {
            outcomeUnknown: true
          })
        }
        return current
      }
      if (run.status === 'pending') return afterRunOutcome(reserved.run)
    }
    if (isTerminalStatus(run.status)) return run
    const stopReason = input.stopReason ?? 'user'
    if (run.status === 'pending') {
      const stopped = await applyRunOutcome(run.id, {
        status: 'stopped',
        endedAt: now(),
        stopReason,
        error: null
      })
      return stopped ?? run
    }
    let result
    try {
      result = await deps.launch.stop(run, input.reason === undefined ? {} : { reason: input.reason })
    } catch (error) {
      result = { status: 'unknown', reason: errorText(error) } as const
    }
    if (result.status === 'stopped') {
      const stopped = await applyRunOutcome(run.id, {
        status: 'stopped',
        endedAt: now(),
        stopReason,
        error: null,
        ...(result.sessionKey !== undefined && result.sessionKey !== null ? { sessionKey: result.sessionKey } : {}),
        ...(result.executionRunId !== undefined && result.executionRunId !== null
          ? { executionRunId: result.executionRunId }
          : {})
      })
      return stopped ?? run
    }
    if (result.status === 'accepted') {
      // The launcher only accepted the stop request. Persist the requested reason for the later
      // terminal outcome, but keep the run unresolved so it retains the schedule slot and queued
      // work until a recheck observes the terminal execution state.
      const current = store.getRun(run.id) ?? run
      if (isTerminalStatus(current.status) || current.stopReason === stopReason) return current
      return store.updateRunStatus({
        runId: current.id,
        status: current.status,
        stopReason
      }).run
    }
    if (result.status === 'not_running' || result.status === 'not_found') {
      const updated = await applyRecheckOutcome(run, await safeRecheck(run), {
        stopReason,
        confirmedSessionKey: result.sessionKey ?? null,
        confirmedExecutionRunId: result.executionRunId ?? null
      })
      return updated ?? (store.getRun(run.id) ?? run)
    }
    const unknown = await markUnknownRun(run.id, `stop_unknown:${result.reason ?? 'unknown'}`)
    return unknown ?? run
  }

  async function stopScheduleRunsInternal(
    scheduleId: string,
    stopReason: ScheduleRunStopReason,
    reason?: string
  ): Promise<ScheduleRun[]> {
    const active = listRunsPaged({ scheduleId, status: [...ACTIVE_RUN_STATUSES] }).filter(
      (run) => run.scheduleId === scheduleId
    )
    const stopped: ScheduleRun[] = []
    for (const run of active) {
      try {
        stopped.push(
          await stopRunInternal({
            runId: run.id,
            stopReason,
            ...(reason !== undefined ? { reason } : {})
          })
        )
      } catch (error) {
        report(error, `stop:${run.id}`)
      }
    }
    return stopped
  }

  async function triggerManualRunInternal(input: FleetServiceManualRunInput): Promise<ScheduleRun> {
    const schedule = lookupSchedule(input.scheduleId)?.schedule
    if (!schedule) throw new Error(`schedule_not_found:${input.scheduleId}`)
    const created = store.createRun({
      ...input,
      scheduleRevision: schedule.revision,
      trigger: 'manual',
      scheduledFor: now()
    })
    if (created.replayed) {
      const current = store.getRun(created.run.id)
      if (!current) throw new FleetRouterError('run_not_found', 'The original manual run is no longer available')
      return current
    }
    if (created.run.status === 'pending') {
      return (await dispatchPendingRun(created.run.id)) ?? created.run
    }
    return created.run
  }

  return {
    recover: () => serial(recoverInternal),
    tick: () => serial(tickInternal),
    recheck: async () => {
      await serial(async () => {
        lastRecheckAt = Number.NEGATIVE_INFINITY
        await processRuns(true)
      })
    },
    start,
    stop,
    stopRun: (input) => serial(() => stopRunInternal(input)),
    stopScheduleRuns: (scheduleId, stopReason, reason) =>
      serial(() => stopScheduleRunsInternal(scheduleId, stopReason, reason)),
    notifyFromRun: (runId, summary) => serial(() => notifyFromRunInternal(runId, summary)),
    triggerManualRun: (input) => serial(() => triggerManualRunInternal(input))
  }
}
