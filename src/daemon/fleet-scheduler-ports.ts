import type {
  FleetMachineRejection,
  FleetMachineSelection,
  FleetModelChoice,
  FleetModelPlan,
  FleetNotification,
  FleetNotificationSeverity,
  FleetOrigin,
  FleetRequest,
  FleetResult,
  FleetSchedulePage,
  FleetScheduleRunPage,
  FleetSessionWorkspace,
  Schedule,
  SchedulePlacement,
  ScheduleRun,
  ScheduleRunStatus,
  ScheduleRunTrigger,
  ScheduleState,
  ScheduleTrigger,
  ScheduleWorkspace
} from '../shared/fleet'
import type { FleetRunCreateInput, FleetRunStopRequest, FleetRunUpdateResult } from './fleet-store-types'

export type MaybePromise<T> = T | Promise<T>

export interface FleetSchedulerClock {
  now(): number
  nextOccurrence(trigger: ScheduleTrigger, afterMs: number): number | null
  previousOccurrence(trigger: ScheduleTrigger, atMs: number): number | null
  validateTrigger(trigger: ScheduleTrigger): void
}

export interface FleetSchedulerOccurrence {
  occurrenceId: string
  scheduleId: string
  trigger: ScheduleRunTrigger
  scheduledFor: number
  runId: string | null
  createdAt: number
  updatedAt: number
}

export type FleetSchedulerRunCreateInput = FleetRunCreateInput

export interface FleetSchedulerRunStatusUpdate {
  runId: string
  status: ScheduleRunStatus
  startedAt?: number | null
  endedAt?: number | null
  machineId?: string | null
  machineReason?: FleetMachineSelection['reason'] | null
  sessionKey?: string | null
  executionRunId?: string | null
  model?: FleetModelChoice | null
  stopReason?: ScheduleRun['stopReason']
  error?: string | null
  scheduledFor?: number
  queuedFromRunId?: string | null
  dependencyRunId?: string | null
  clientRequestId?: string
}

export interface FleetSchedulerNotificationCreateInput {
  id?: string
  kind: FleetNotification['kind']
  severity: FleetNotificationSeverity
  title: string
  body: string
  scheduleId?: string | null
  runId?: string | null
  sessionKey?: string | null
  channels: FleetNotification['channels']
  createdAt?: number
}

/** Narrow store seam: the subset of FleetStore the scheduler writes through. */
export interface FleetSchedulerStore {
  getSchedule(scheduleId: string): Schedule | null
  getScheduleRecord?(scheduleId: string): {
    schedule: Schedule
    permission: { voterIds: readonly string[] }
    deletedAt: number | null
  } | null
  listSchedules(query?: { state?: ScheduleState | 'all'; cursor?: string; limit?: number }): FleetSchedulePage
  completeSchedule(input: {
    scheduleId: string
    expectedRevision: number
    origin: FleetOrigin
    clientRequestId?: string
  }): { schedule: Schedule; replayed: boolean }
  setScheduleNextRun(
    scheduleId: string,
    nextRunAt: number | null,
    options?: { expectedRevision?: number; clientRequestId?: string; origin?: FleetOrigin }
  ): { schedule: Schedule; replayed: boolean }
  ensureOccurrence(input: {
    scheduleId: string
    trigger: ScheduleRunTrigger
    scheduledFor: number
    occurrenceId?: string
    origin: FleetOrigin
  }): { occurrence: FleetSchedulerOccurrence; created: boolean }
  getOccurrence(occurrenceId: string): FleetSchedulerOccurrence | null
  createRun(input: FleetSchedulerRunCreateInput): {
    run: ScheduleRun
    occurrence: FleetSchedulerOccurrence | null
    created: boolean
    replayed: boolean
  }
  getRun(runId: string): ScheduleRun | null
  hasNewerQueuedRun(run: ScheduleRun): boolean
  /** Exact-id lookup for an execution run id reported by a trusted agent caller. */
  getRunByExecutionRunId(executionRunId: string): ScheduleRun | null
  reserveRunStop(input: FleetRunStopRequest): FleetRunUpdateResult
  updateRunStatus(input: FleetSchedulerRunStatusUpdate): { run: ScheduleRun; replayed: boolean }
  listRuns(query?: {
    scheduleId?: string
    status?: ScheduleRunStatus[]
    from?: number
    to?: number
    cursor?: string
    limit?: number
  }): FleetScheduleRunPage
  addNotification(input: FleetSchedulerNotificationCreateInput): { notification: FleetNotification; created: boolean }
  /** Exact-id lookup for checking a prior persisted alert without scanning notifications. */
  getNotification(notificationId: string): FleetNotification | null
}

export interface FleetSchedulerTargetAttempt {
  machineId: string
  model: FleetModelChoice | null
  path: string | null
  reason: FleetMachineSelection['reason']
}

export interface FleetSchedulerMachineRequest {
  placement: SchedulePlacement
  workspace?: ScheduleWorkspace
  models?: FleetModelPlan
  excludeMachineIds?: readonly string[]
  atMs?: number
}

export interface FleetSchedulerMachinePlan {
  selection: FleetMachineSelection | null
  rejected: FleetMachineRejection[]
  path: string | null
  model: FleetModelChoice | null
  /** Same model across candidate machines first, then fallback models in order. */
  attempts: FleetSchedulerTargetAttempt[]
}

export interface FleetSchedulerMachines {
  select(request: FleetSchedulerMachineRequest): MaybePromise<FleetSchedulerMachinePlan>
}

export interface FleetSchedulerClaimPlan {
  occurrenceId: string
  mode?: 'available' | 'strict'
  voterIds: readonly string[]
}

export type FleetSchedulerClaimDecision =
  | { status: 'execute'; occurrenceId?: string; executorId?: string; reason?: undefined }
  | {
      status: 'delegated' | 'pending' | 'already_started' | 'unknown'
      occurrenceId?: string
      phase?: string
      executorId?: string | null
      reason?: string
    }

export type FleetSchedulerClaimStart =
  | { status: 'authorized'; occurrenceId?: string; executorId?: string }
  | {
      status: 'already_started' | 'not_authorized'
      occurrenceId?: string
      phase?: string
      reason?: string
      executorId?: string | null
    }

export interface FleetSchedulerClaimStatusView {
  state?: { phase?: string; executorId?: string | null }
}

export interface FleetSchedulerClaim {
  /** Local claim owner id when the claim implementation exposes it (quorum FleetClaims does). */
  readonly localId?: string
  /** Optional persisted claim view used to refuse dispatching a pending run synced from another executor. */
  status?(occurrenceId: string): FleetSchedulerClaimStatusView | undefined
  /** Registers the occurrence plan before deciding; quorum FleetClaims requires this. */
  registerPlan?(plan: FleetSchedulerClaimPlan): MaybePromise<void>
  decide(plan: FleetSchedulerClaimPlan): MaybePromise<FleetSchedulerClaimDecision>
  beginStart(occurrenceId: string): MaybePromise<FleetSchedulerClaimStart>
  recordStarted?(occurrenceId: string, runRef?: string): MaybePromise<boolean>
  recordCompleted?(occurrenceId: string): MaybePromise<boolean>
  releasePrepared?(occurrenceId: string): MaybePromise<unknown>
}

export interface FleetSchedulerLaunchRequest {
  runId: string
  scheduleId: string
  scheduleRevision?: number
  trigger: ScheduleRunTrigger
  scheduledFor: number
  machineId: string
  workspace: FleetSessionWorkspace
  prompt: string
  model: FleetModelChoice
  origin: FleetOrigin
}

export type FleetSchedulerExecutionStatus =
  | 'started'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'stopped'
  | 'not_started'
  | 'unknown'

export interface FleetSchedulerLaunchResult {
  status: FleetSchedulerExecutionStatus
  sessionKey?: string | null
  executionRunId?: string | null
  reason?: string | null
  startedAt?: number | null
  endedAt?: number | null
}

export interface FleetSchedulerRecheckResult extends FleetSchedulerLaunchResult {}

export interface FleetSchedulerStopResult {
  /** `accepted` acknowledges an asynchronous stop request, not a terminal execution state. */
  status: 'stopped' | 'accepted' | 'not_running' | 'not_found' | 'unknown'
  reason?: string | null
  sessionKey?: string | null
  executionRunId?: string | null
}

export interface FleetSchedulerLaunch {
  start(request: FleetSchedulerLaunchRequest): MaybePromise<FleetSchedulerLaunchResult>
  recheck(run: ScheduleRun): MaybePromise<FleetSchedulerRecheckResult>
  stop(run: ScheduleRun, options: { reason?: string }): MaybePromise<FleetSchedulerStopResult>
}

export interface FleetSchedulerTimer {
  setTimeout(callback: () => void, delayMs: number): unknown
  clearTimeout(handle: unknown): void
}

export interface FleetSchedulerRequestContext {
  origin?: FleetOrigin
}

export interface FleetSchedulerNotifySummary {
  body: string
  title?: string
  severity?: FleetNotificationSeverity
}

export type FleetRunAuthority =
  | { kind: 'observer' }
  | { kind: 'issuer' }
  | {
      kind: 'executor'
      machineId: string
      model: FleetModelChoice
      executionRunId: string
      sessionKey: string
      startedAt: number
    }

export interface FleetSchedulerDeps {
  store: FleetSchedulerStore
  clock: FleetSchedulerClock
  machines: FleetSchedulerMachines
  initialConnectionPending?(peerId: string): boolean
  launch: FleetSchedulerLaunch
  /** Replicated history alone does not authorize dispatch, stop, or reconciliation. */
  runAuthority(run: ScheduleRun): FleetRunAuthority
  claim?: FleetSchedulerClaim
  timer?: FleetSchedulerTimer
  /** Trusted origin of the caller bound to this port; never inferred from request fields. */
  resolveOrigin?: () => FleetOrigin | undefined
  deliverNotification?: (notification: FleetNotification) => MaybePromise<void>
  /** Delay after scheduledFor still treated as on-time dispatch; later occurrences fail without catch-up. */
  lateToleranceMs?: number
  /** Interval for rechecking non-terminal / unknown runs. */
  recheckIntervalMs?: number
  /** Backoff before retrying a claim decision that returned `pending`. */
  claimRetryDelayMs?: number
  onError?: (error: unknown, context: string) => void
}

export interface FleetScheduler {
  request<R extends FleetRequest>(request: R, context?: FleetSchedulerRequestContext): Promise<FleetResult<R>>
  start(): Promise<void>
  stop(): Promise<void>
  tick(): Promise<void>
  notifyFromRun(runId: string, summary: FleetSchedulerNotifySummary): Promise<FleetNotification | null>
}
