import { createHash, randomUUID } from 'node:crypto'
import { requestHash } from './fleet-store-receipts'
import type {
  FleetNotification,
  FleetOrigin,
  FleetSchedulePage,
  FleetScheduleRunPage,
  Schedule,
  ScheduleRun,
  ScheduleRunStatus,
  ScheduleRunTrigger
} from '../shared/fleet'
import type {
  FleetSchedulerNotificationCreateInput,
  FleetSchedulerOccurrence,
  FleetSchedulerRunCreateInput,
  FleetSchedulerRunStatusUpdate,
  FleetSchedulerStore
} from './fleet-scheduler-ports'

export class FakeStoreError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code)
    this.name = 'FakeStoreError'
  }
}

const TERMINAL: readonly ScheduleRunStatus[] = ['succeeded', 'failed', 'stopped', 'skipped']
const TRANSITIONS: Record<ScheduleRunStatus, readonly ScheduleRunStatus[]> = {
  pending: ['pending', 'starting', 'running', 'succeeded', 'failed', 'stopped', 'skipped', 'unknown'],
  starting: ['starting', 'running', 'succeeded', 'failed', 'stopped', 'skipped', 'unknown'],
  running: ['running', 'succeeded', 'failed', 'stopped', 'skipped', 'unknown'],
  unknown: ['unknown', 'starting', 'running', 'succeeded', 'failed', 'stopped', 'skipped'],
  succeeded: ['succeeded'],
  failed: ['failed'],
  stopped: ['stopped'],
  skipped: ['skipped']
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32)
}

function occurrenceIdFor(scheduleId: string, scheduledFor: number): string {
  return `occ_${digest(`${scheduleId}\u0000${String(scheduledFor)}`)}`
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

export interface FakeStoreState {
  schedules: Map<string, Schedule>
  voterIds: string[]
  deleted: Set<string>
  runs: Map<string, ScheduleRun>
  occurrences: Map<string, FleetSchedulerOccurrence>
  notifications: Map<string, FleetNotification>
  receipts: Map<string, ScheduleRun>
  runCreates: FleetSchedulerRunCreateInput[]
  updates: FleetSchedulerRunStatusUpdate[]
}

export function createFakeStore(
  now: () => number,
  initial?: { schedules?: Schedule[]; runs?: ScheduleRun[]; voterIds?: string[] }
): {
  store: FleetSchedulerStore
  state: FakeStoreState
} {
  const state: FakeStoreState = {
    schedules: new Map(),
    voterIds: [...(initial?.voterIds ?? ['mac1', 'mac2', 'mac3'])],
    deleted: new Set(),
    runs: new Map(),
    occurrences: new Map(),
    notifications: new Map(),
    receipts: new Map(),
    runCreates: [],
    updates: []
  }
  for (const schedule of initial?.schedules ?? []) state.schedules.set(schedule.id, clone(schedule))
  for (const run of initial?.runs ?? []) state.runs.set(run.id, clone(run))

  const stops = new Map<string, string>()
  const store: FleetSchedulerStore = {
    getSchedule(scheduleId) {
      if (state.deleted.has(scheduleId)) return null
      const schedule = state.schedules.get(scheduleId)
      return schedule ? clone(schedule) : null
    },
    getScheduleRecord(scheduleId) {
      const schedule = state.schedules.get(scheduleId)
      if (!schedule) return null
      return {
        schedule: clone(schedule),
        permission: { voterIds: [...state.voterIds] },
        deletedAt: state.deleted.has(scheduleId) ? now() : null
      }
    },
    listSchedules(query = {}) {
      const items = [...state.schedules.values()]
        .filter((schedule) => !state.deleted.has(schedule.id))
        .filter((schedule) => query.state === undefined || query.state === 'all' || schedule.state === query.state)
        .sort((a, b) => a.id.localeCompare(b.id))
      const limit = query.limit ?? 50
      const page: FleetSchedulePage = { schedules: clone(items.slice(0, limit)), nextCursor: null, total: items.length }
      return page
    },
    completeSchedule(input: { scheduleId: string; expectedRevision: number; origin: FleetOrigin; clientRequestId?: string }) {
      const current = state.schedules.get(input.scheduleId)
      if (!current || state.deleted.has(input.scheduleId)) throw new FakeStoreError('schedule_not_found')
      if (current.revision !== input.expectedRevision) throw new FakeStoreError('revision_conflict')
      const next: Schedule = { ...current, state: 'completed', nextRunAt: null, revision: current.revision + 1, updatedAt: now() }
      state.schedules.set(input.scheduleId, next)
      return { schedule: clone(next), replayed: false }
    },
    setScheduleNextRun(scheduleId, nextRunAt, options = {}) {
      const current = state.schedules.get(scheduleId)
      if (!current || state.deleted.has(scheduleId)) throw new FakeStoreError('schedule_not_found')
      if (options.expectedRevision !== undefined && current.revision !== options.expectedRevision) throw new FakeStoreError('revision_conflict')
      const next: Schedule = { ...current, nextRunAt, revision: current.revision + 1, updatedAt: now() }
      state.schedules.set(scheduleId, next)
      return { schedule: clone(next), replayed: false }
    },
    ensureOccurrence(input: { scheduleId: string; trigger: ScheduleRunTrigger; scheduledFor: number; occurrenceId?: string; origin: FleetOrigin }) {
      const occurrenceId = input.occurrenceId ?? (input.trigger === 'scheduled' ? occurrenceIdFor(input.scheduleId, input.scheduledFor) : null)
      if (occurrenceId === null) throw new FakeStoreError('invalid_store_input', 'occurrence_id_required')
      const existing = state.occurrences.get(occurrenceId)
      if (existing) return { occurrence: clone(existing), created: false }
      const occurrence: FleetSchedulerOccurrence = {
        occurrenceId,
        scheduleId: input.scheduleId,
        trigger: input.trigger,
        scheduledFor: input.scheduledFor,
        runId: null,
        createdAt: now(),
        updatedAt: now()
      }
      state.occurrences.set(occurrenceId, occurrence)
      return { occurrence: clone(occurrence), created: true }
    },
    getOccurrence(occurrenceId) {
      const occurrence = state.occurrences.get(occurrenceId)
      return occurrence ? clone(occurrence) : null
    },
    createRun(input: FleetSchedulerRunCreateInput) {
      state.runCreates.push(clone(input))
      if (input.clientRequestId !== undefined) {
        const receipt = state.receipts.get(input.clientRequestId)
        if (receipt) {
          const occurrence = state.occurrences.get(receipt.id) ?? null
          return { run: clone(receipt), occurrence: occurrence ? clone(occurrence) : null, created: false, replayed: true }
        }
      }
      const schedule = state.schedules.get(input.scheduleId)
      if (!schedule) throw new FakeStoreError('schedule_not_found')
      const occurrenceId =
        input.occurrenceId ?? (input.trigger === 'scheduled' ? occurrenceIdFor(input.scheduleId, input.scheduledFor) : null)
      const runId = input.id ?? (input.trigger === 'scheduled' && occurrenceId !== null ? occurrenceId : randomUUID())
      const existing = state.runs.get(runId)
      if (existing) {
        const occurrence = state.occurrences.get(existing.id) ?? null
        return { run: clone(existing), occurrence: occurrence ? clone(occurrence) : null, created: false, replayed: false }
      }
      if (occurrenceId !== null) {
        const ensured = store.ensureOccurrence({
          scheduleId: input.scheduleId,
          trigger: input.trigger,
          scheduledFor: input.scheduledFor,
          occurrenceId,
          origin: input.origin
        })
        if (ensured.occurrence.runId !== null) {
          const existingRun = state.runs.get(ensured.occurrence.runId)
          if (existingRun) return { run: clone(existingRun), occurrence: clone(ensured.occurrence), created: false, replayed: false }
        }
      }
      const createdAt = input.createdAt ?? now()
      const run: ScheduleRun = {
        id: runId,
        scheduleId: input.scheduleId,
        ...(input.scheduleRevision !== undefined ? { scheduleRevision: input.scheduleRevision } : {}),
        trigger: input.trigger,
        status: input.status ?? 'pending',
        scheduledFor: input.scheduledFor,
        queuedFromRunId: input.queuedFromRunId ?? null,
        dependencyRunId: input.dependencyRunId ?? null,
        createdAt,
        startedAt: null,
        endedAt: null,
        machineId: input.machineId ?? null,
        machineReason: input.machineReason ?? null,
        sessionKey: input.sessionKey ?? null,
        runId: input.executionRunId ?? null,
        model: input.model ?? null,
        stopReason: null,
        error: null,
        clientRequestId: input.clientRequestId ?? null,
        origin: input.origin
      }
      state.runs.set(runId, run)
      if (occurrenceId !== null) {
        const occurrence = state.occurrences.get(occurrenceId) as FleetSchedulerOccurrence
        occurrence.runId = runId
        occurrence.updatedAt = now()
      }
      if (input.clientRequestId !== undefined) state.receipts.set(input.clientRequestId, clone(run))
      return {
        run: clone(run),
        occurrence: occurrenceId === null ? null : clone(state.occurrences.get(occurrenceId) as FleetSchedulerOccurrence),
        created: true,
        replayed: false
      }
    },
    getRun(runId) {
      const run = state.runs.get(runId)
      return run ? clone(run) : null
    },
    hasNewerQueuedRun(run) {
      const latest = store.listRuns({ scheduleId: run.scheduleId, from: run.scheduledFor }).runs.find(
        (item) => item.queuedFromRunId !== null && item.trigger !== 'manual' &&
          (item.scheduleRevision ?? 0) >= (run.scheduleRevision ?? 0)
      )
      return latest !== undefined && latest.id !== run.id
    },
    getRunByExecutionRunId(executionRunId) {
      const matches = [...state.runs.values()]
        .filter((run) => run.runId === executionRunId)
        .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      return matches[0] ? clone(matches[0]) : null
    },
    reserveRunStop(input) {
      const run = store.getRun(input.runId)
      if (!run || run.scheduleId !== input.scheduleId) throw new FakeStoreError('run_not_found')
      const hash = requestHash(input)
      const prior = stops.get(input.clientRequestId)
      if (prior && prior !== hash) throw new FakeStoreError('idempotency_conflict')
      if (prior) return { run, replayed: true }
      stops.set(input.clientRequestId, hash)
      if (run.status !== 'pending') return { run, replayed: false }
      return store.updateRunStatus({
        runId: run.id, status: 'stopped', endedAt: now(), stopReason: input.stopReason, error: null
      })
    },
    updateRunStatus(input: FleetSchedulerRunStatusUpdate) {
      state.updates.push(clone(input))
      const run = state.runs.get(input.runId)
      if (!run) throw new FakeStoreError('run_not_found')
      const terminal = TERMINAL.includes(run.status)
      if (terminal) {
        if (input.status !== run.status) throw new FakeStoreError('terminal_run_immutable', `${run.status} cannot become ${input.status}`)
        return { run: clone(run), replayed: true }
      }
      if (!TRANSITIONS[run.status].includes(input.status)) {
        throw new FakeStoreError('invalid_run_transition', `${run.status} cannot become ${input.status}`)
      }
      const next: ScheduleRun = {
        ...run,
        status: input.status,
        startedAt: input.startedAt === undefined ? run.startedAt : input.startedAt,
        endedAt: input.endedAt === undefined ? run.endedAt : input.endedAt,
        machineId: input.machineId === undefined ? run.machineId : input.machineId,
        machineReason: input.machineReason === undefined ? run.machineReason : input.machineReason,
        sessionKey: input.sessionKey === undefined ? run.sessionKey : input.sessionKey,
        runId: input.executionRunId === undefined ? run.runId : input.executionRunId,
        model: input.model === undefined ? run.model : input.model,
        stopReason: input.stopReason === undefined ? run.stopReason : input.stopReason,
        error: input.error === undefined ? run.error : input.error,
        scheduledFor: input.scheduledFor === undefined ? run.scheduledFor : input.scheduledFor,
        queuedFromRunId: input.queuedFromRunId === undefined ? run.queuedFromRunId : input.queuedFromRunId,
        dependencyRunId: input.dependencyRunId === undefined ? run.dependencyRunId : input.dependencyRunId
      }
      state.runs.set(run.id, next)
      return { run: clone(next), replayed: false }
    },
    listRuns(query = {}) {
      const items = [...state.runs.values()]
        .filter((run) => query.scheduleId === undefined || run.scheduleId === query.scheduleId)
        .filter((run) => query.status === undefined || query.status.length === 0 || query.status.includes(run.status))
        .filter((run) => query.from === undefined || run.scheduledFor >= query.from)
        .filter((run) => query.to === undefined || run.scheduledFor <= query.to)
        .sort((a, b) => b.scheduledFor - a.scheduledFor || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      const limit = query.limit ?? 50
      const offset = query.cursor === undefined ? 0 : Number(query.cursor)
      const page: FleetScheduleRunPage = {
        runs: clone(items.slice(offset, offset + limit)),
        nextCursor: offset + limit < items.length ? String(offset + limit) : null,
        total: items.length
      }
      return page
    },
    addNotification(input: FleetSchedulerNotificationCreateInput) {
      const id = input.id ?? randomUUID()
      const existing = state.notifications.get(id)
      if (existing) return { notification: clone(existing), created: false }
      const notification: FleetNotification = {
        id,
        kind: input.kind,
        severity: input.severity,
        title: input.title,
        body: input.body,
        scheduleId: input.scheduleId ?? null,
        runId: input.runId ?? null,
        sessionKey: input.sessionKey ?? null,
        channels: [...input.channels],
        createdAt: input.createdAt ?? now(),
        readAt: null
      }
      state.notifications.set(id, notification)
      return { notification: clone(notification), created: true }
    },
    getNotification(notificationId) {
      const notification = state.notifications.get(notificationId)
      return notification ? clone(notification) : null
    }
  }
  return { store, state }
}

export function makeSchedule(overrides: Partial<Schedule> & { id: string }): Schedule {
  const at = 1_700_000_000_000
  return {
    name: 'test schedule',
    prompt: 'do the thing',
    trigger: { kind: 'interval', everyMs: 60_000, anchorAt: at },
    workspace: { kind: 'machine_paths', paths: { mac1: '/work', mac2: '/work', mac3: '/work' } },
    placement: { mode: 'auto' },
    strict: false,
    models: { preferred: { provider: 'claude', model: 'sonnet' }, fallbacks: [{ provider: 'codex', model: 'codex' }] },
    notification: { policy: 'failure', channels: ['center'] },
    overlap: 'skip',
    dependsOn: [],
    state: 'active',
    revision: 1,
    origin: { kind: 'user', surface: 'desktop' },
    createdAt: at,
    updatedAt: at,
    nextRunAt: at + 60_000,
    ...overrides
  }
}
