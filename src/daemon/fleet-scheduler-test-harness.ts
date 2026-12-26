import type {
  FleetNotification,
  FleetOrigin,
  FleetModelPlan,
  FleetSessionWorkspace,
  Schedule,
  ScheduleRun,
  ScheduleWorkspace
} from '../shared/fleet'
import type {
  FleetSchedulerClaim,
  FleetSchedulerClaimDecision,
  FleetSchedulerClaimPlan,
  FleetSchedulerClaimStart,
  FleetSchedulerClaimStatusView,
  FleetSchedulerClock,
  FleetSchedulerDeps,
  FleetSchedulerLaunch,
  FleetSchedulerLaunchRequest,
  FleetSchedulerLaunchResult,
  FleetSchedulerMachinePlan,
  FleetSchedulerMachineRequest,
  FleetSchedulerMachines,
  FleetSchedulerRecheckResult,
  FleetSchedulerStopResult,
  FleetSchedulerTargetAttempt,
  FleetSchedulerTimer
} from './fleet-scheduler-ports'
import { createFleetSchedulerCore, type FleetSchedulerCore } from './fleet-scheduler-core'
import { createFakeStore, makeSchedule, type FakeStoreState } from './fleet-scheduler-test-helpers'

export interface SchedulerHarnessOptions {
  now?: number
  schedules?: Schedule[]
  runs?: ScheduleRun[]
  attempts?: FleetSchedulerTargetAttempt[]
  machinePlan?: (request: FleetSchedulerMachineRequest) => FleetSchedulerMachinePlan | Promise<FleetSchedulerMachinePlan>
  start?: (request: FleetSchedulerLaunchRequest) => FleetSchedulerLaunchResult | Promise<FleetSchedulerLaunchResult>
  recheck?: (run: ScheduleRun) => FleetSchedulerRecheckResult | Promise<FleetSchedulerRecheckResult>
  stop?: (run: ScheduleRun, options: { reason?: string }) => FleetSchedulerStopResult | Promise<FleetSchedulerStopResult>
  claim?: boolean
  claimLocalId?: string
  claimStatus?: (occurrenceId: string) => FleetSchedulerClaimStatusView | undefined
  voterIds?: string[]
  decide?: (plan: FleetSchedulerClaimPlan) => FleetSchedulerClaimDecision | Promise<FleetSchedulerClaimDecision>
  beginStart?: (occurrenceId: string) => FleetSchedulerClaimStart | Promise<FleetSchedulerClaimStart>
  lateToleranceMs?: number
  recheckIntervalMs?: number
  claimRetryDelayMs?: number
}

function nextOccurrenceFor(trigger: Schedule['trigger'], afterMs: number): number | null {
  if (trigger.kind === 'once') return trigger.at > afterMs ? trigger.at : null
  if (trigger.kind === 'interval') {
    if (afterMs < trigger.anchorAt) return trigger.anchorAt
    return trigger.anchorAt + (Math.floor((afterMs - trigger.anchorAt) / trigger.everyMs) + 1) * trigger.everyMs
  }
  throw new Error('cron triggers are not used by scheduler core tests')
}

function previousOccurrenceFor(trigger: Schedule['trigger'], atMs: number): number | null {
  if (trigger.kind === 'once') return trigger.at <= atMs ? trigger.at : null
  if (trigger.kind === 'interval') {
    if (atMs < trigger.anchorAt) return null
    return trigger.anchorAt + Math.floor((atMs - trigger.anchorAt) / trigger.everyMs) * trigger.everyMs
  }
  throw new Error('cron triggers are not used by scheduler core tests')
}

function pathFor(workspace: ScheduleWorkspace, machineId: string): string | null {
  if (workspace.kind === 'machine_paths') return workspace.paths[machineId] ?? null
  return workspace.paths?.[machineId] ?? null
}

function defaultPlan(request: FleetSchedulerMachineRequest): FleetSchedulerMachinePlan {
  const placement = request.placement
  const machines =
    placement.mode === 'auto' ? ['mac1'] : placement.mode === 'prefer' ? placement.machineIds : placement.machineIds
  const models: FleetModelPlan = request.models ?? {
    preferred: { provider: 'claude', model: 'sonnet' },
    fallbacks: []
  }
  const ordered = [models.preferred, ...models.fallbacks]
  const attempts: FleetSchedulerTargetAttempt[] = []
  for (const model of ordered) {
    for (const machineId of machines) {
      attempts.push({
        machineId,
        model,
        path: request.workspace ? pathFor(request.workspace, machineId) : '/work',
        reason: placement.mode === 'prefer' && placement.machineIds[0] === machineId ? 'preferred' : placement.mode === 'fixed' ? 'manual' : 'auto'
      })
    }
  }
  const first = attempts[0]
  return {
    selection: first
      ? {
          machineId: first.machineId,
          reason: first.reason,
          placementMode: placement.mode,
          candidates: machines,
          selectedAt: Date.now()
        }
      : null,
    rejected: [],
    path: first?.path ?? null,
    model: first?.model ?? null,
    attempts
  }
}

export interface SchedulerHarness {
  core: FleetSchedulerCore
  deps: FleetSchedulerDeps
  state: FakeStoreState
  clock: FleetSchedulerClock
  now: () => number
  advance(ms: number): void
  setNow(value: number): void
  machineRequests: FleetSchedulerMachineRequest[]
  setMachinePlan(plan: FleetSchedulerMachinePlan | ((request: FleetSchedulerMachineRequest) => FleetSchedulerMachinePlan | Promise<FleetSchedulerMachinePlan>)): void
  startCalls: FleetSchedulerLaunchRequest[]
  recheckCalls: ScheduleRun[]
  stopCalls: Array<{ run: ScheduleRun; options: { reason?: string } }>
  setStart(handler: NonNullable<SchedulerHarnessOptions['start']>): void
  setRecheck(handler: NonNullable<SchedulerHarnessOptions['recheck']>): void
  setStop(handler: NonNullable<SchedulerHarnessOptions['stop']>): void
  claimCalls: {
    registered: FleetSchedulerClaimPlan[]
    decide: FleetSchedulerClaimPlan[]
    beginStart: string[]
    started: Array<{ occurrenceId: string; runRef?: string }>
    completed: string[]
    released: string[]
  }
  setDecide(handler: NonNullable<SchedulerHarnessOptions['decide']>): void
  setBeginStart(handler: NonNullable<SchedulerHarnessOptions['beginStart']>): void
  delivered: FleetNotification[]
  errors: Array<{ context: string; error: unknown }>
  timers: Array<{ callback: () => void; delayMs: number; cleared: boolean }>
  fireTimer(): Promise<void>
}

export function createHarness(options: SchedulerHarnessOptions = {}): SchedulerHarness {
  let current = options.now ?? 1_700_000_060_000
  let machinePlanHandler: ((request: FleetSchedulerMachineRequest) => FleetSchedulerMachinePlan | Promise<FleetSchedulerMachinePlan>) | null =
    options.attempts
      ? (request) => ({
          ...defaultPlan(request),
          attempts: options.attempts !== undefined && options.attempts.length > 0 ? options.attempts : defaultPlan(request).attempts,
          selection: null,
          rejected: []
        })
      : options.machinePlan ?? null
  let startHandler = options.start ?? ((request: FleetSchedulerLaunchRequest): FleetSchedulerLaunchResult => ({
    status: 'started',
    sessionKey: `sess-${request.runId}`,
    executionRunId: `exec-${request.runId}`
  }))
  let recheckHandler = options.recheck ?? ((): FleetSchedulerRecheckResult => ({ status: 'running' }))
  let stopHandler = options.stop ?? ((): FleetSchedulerStopResult => ({ status: 'stopped' }))
  let decideHandler = options.decide ?? ((): FleetSchedulerClaimDecision => ({ status: 'execute' }))
  let beginStartHandler = options.beginStart ?? ((): FleetSchedulerClaimStart => ({ status: 'authorized' }))

  const clock: FleetSchedulerClock = {
    now: () => current,
    nextOccurrence: nextOccurrenceFor,
    previousOccurrence: previousOccurrenceFor,
    validateTrigger() {}
  }
  const { store, state } = createFakeStore(() => current, {
    ...(options.schedules !== undefined ? { schedules: options.schedules } : {}),
    ...(options.runs !== undefined ? { runs: options.runs } : {}),
    ...(options.voterIds !== undefined ? { voterIds: options.voterIds } : {})
  })
  const machineRequests: FleetSchedulerMachineRequest[] = []
  const machines: FleetSchedulerMachines = {
    async select(request) {
      machineRequests.push(request)
      if (machinePlanHandler) return machinePlanHandler(request)
      return defaultPlan(request)
    }
  }
  const startCalls: FleetSchedulerLaunchRequest[] = []
  const recheckCalls: ScheduleRun[] = []
  const stopCalls: Array<{ run: ScheduleRun; options: { reason?: string } }> = []
  const launch: FleetSchedulerLaunch = {
    async start(request) {
      startCalls.push(request)
      return startHandler(request)
    },
    async recheck(run) {
      recheckCalls.push(run)
      return recheckHandler(run)
    },
    async stop(run, stopOptions) {
      stopCalls.push({ run, options: stopOptions })
      return stopHandler(run, stopOptions)
    }
  }
  const claimCalls: SchedulerHarness['claimCalls'] = {
    registered: [],
    decide: [],
    beginStart: [],
    started: [],
    completed: [],
    released: []
  }
  const claim: FleetSchedulerClaim | undefined =
    options.claim === true
      ? {
          ...(options.claimLocalId !== undefined ? { localId: options.claimLocalId } : {}),
          ...(options.claimStatus !== undefined ? { status: options.claimStatus } : {}),
          registerPlan(plan) {
            claimCalls.registered.push(plan)
          },
          async decide(plan) {
            claimCalls.decide.push(plan)
            return decideHandler(plan)
          },
          async beginStart(occurrenceId) {
            claimCalls.beginStart.push(occurrenceId)
            return beginStartHandler(occurrenceId)
          },
          async recordStarted(occurrenceId, runRef) {
            claimCalls.started.push({ occurrenceId, ...(runRef !== undefined ? { runRef } : {}) })
            return true
          },
          async recordCompleted(occurrenceId) {
            claimCalls.completed.push(occurrenceId)
            return true
          },
          async releasePrepared(occurrenceId) {
            claimCalls.released.push(occurrenceId)
            return null
          }
        }
      : undefined
  const delivered: FleetNotification[] = []
  const errors: Array<{ context: string; error: unknown }> = []
  const timers: Array<{ callback: () => void; delayMs: number; cleared: boolean }> = []
  const timer: FleetSchedulerTimer = {
    setTimeout(callback, delayMs) {
      const entry = { callback, delayMs, cleared: false }
      timers.push(entry)
      return entry
    },
    clearTimeout(handle) {
      const entry = handle as { cleared?: boolean }
      if (entry) entry.cleared = true
    }
  }
  const deps: FleetSchedulerDeps = {
    store,
    clock,
    machines,
    launch,
    runAuthority: () => ({ kind: 'issuer' }),
    ...(claim !== undefined ? { claim } : {}),
    timer,
    async deliverNotification(notification) {
      delivered.push(notification)
    },
    ...(options.lateToleranceMs !== undefined ? { lateToleranceMs: options.lateToleranceMs } : {}),
    ...(options.recheckIntervalMs !== undefined ? { recheckIntervalMs: options.recheckIntervalMs } : {}),
    ...(options.claimRetryDelayMs !== undefined ? { claimRetryDelayMs: options.claimRetryDelayMs } : {}),
    onError(error, context) {
      errors.push({ error, context })
    }
  }
  const core = createFleetSchedulerCore(deps)
  return {
    core,
    deps,
    state,
    clock,
    now: () => current,
    advance(ms) {
      current += ms
    },
    setNow(value) {
      current = value
    },
    machineRequests,
    setMachinePlan(plan) {
      machinePlanHandler = typeof plan === 'function' ? plan : () => plan
    },
    startCalls,
    recheckCalls,
    stopCalls,
    setStart(handler) {
      startHandler = handler
    },
    setRecheck(handler) {
      recheckHandler = handler
    },
    setStop(handler) {
      stopHandler = handler
    },
    claimCalls,
    setDecide(handler) {
      decideHandler = handler
    },
    setBeginStart(handler) {
      beginStartHandler = handler
    },
    delivered,
    errors,
    timers,
    async fireTimer() {
      const active = timers.find((entry) => !entry.cleared)
      if (!active) return
      active.cleared = true
      active.callback()
      await new Promise((resolve) => setTimeout(resolve, 10))
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }
}

export { makeSchedule }
export type { FleetSessionWorkspace, FleetOrigin }
