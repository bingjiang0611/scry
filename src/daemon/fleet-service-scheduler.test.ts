import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { nextOccurrence, previousOccurrence, validateTrigger } from '../shared/fleet-clock'
import { dependencyOccurrenceId } from './fleet-scheduler-run-helpers'
import type { FleetOrigin, ScheduleDraft } from '../shared/fleet'
import { createFleetSchedulerCore } from './fleet-scheduler-core'
import type {
  FleetSchedulerClock,
  FleetSchedulerLaunch,
  FleetSchedulerLaunchRequest,
  FleetSchedulerMachines
} from './fleet-scheduler-ports'
import { createFleetStore, type FleetDatabase } from './fleet-store'
import { createFleetService, type FleetServiceCaller } from './fleet-service'

const dirs: string[] = []
const closers: Array<() => void> = []

afterEach(() => {
  for (const close of closers.splice(0)) close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const origin: FleetOrigin = { kind: 'user', surface: 'desktop', machineId: 'mac-a' }
const caller: FleetServiceCaller = { origin, permissionCeiling: 'default' }

function draft(overrides: Partial<ScheduleDraft> = {}): ScheduleDraft {
  return {
    name: 'Interval check',
    prompt: 'Run the tests and report failures.',
    trigger: { kind: 'interval', everyMs: 60_000, anchorAt: 0 },
    workspace: { kind: 'machine_paths', paths: { 'mac-a': '/work/scry' }, branch: 'main' },
    placement: { mode: 'auto' },
    strict: false,
    models: { preferred: { provider: 'codex', model: 'gpt-5-codex' }, fallbacks: [] },
    notification: { policy: 'never', channels: [] },
    overlap: 'skip',
    dependsOn: [],
    ...overrides
  }
}

function setup(initialNow = 1_000_000) {
  const dir = mkdtempSync(join(tmpdir(), 'scry-fleet-e2e-'))
  dirs.push(dir)
  const dbPath = join(dir, 'fleet.db')
  const clockState = { now: initialNow }
  const config = { machineAvailable: true, launch: 'succeeded' as 'succeeded' | 'running' }
  const launches: FleetSchedulerLaunchRequest[] = []
  const stops: Array<{ runId: string; reason?: string }> = []

  const clock: FleetSchedulerClock = {
    now: () => clockState.now,
    nextOccurrence,
    previousOccurrence,
    validateTrigger
  }
  const machines: FleetSchedulerMachines = {
    select: (request) => {
      if (!config.machineAvailable) {
        return {
          selection: null,
          rejected: [{ machineId: 'mac-a', reason: 'offline' as const }],
          path: null,
          model: null,
          attempts: []
        }
      }
      const model = request.models?.preferred ?? { provider: 'claude' as const, model: 'sonnet' }
      return {
        selection: {
          machineId: 'mac-a',
          reason: 'auto',
          placementMode: request.placement.mode,
          candidates: ['mac-a'],
          selectedAt: clockState.now
        },
        rejected: [],
        path: '/work/scry',
        model,
        attempts: [{ machineId: 'mac-a', model, path: '/work/scry', reason: 'auto' }]
      }
    }
  }
  const launch: FleetSchedulerLaunch = {
    start(request) {
      launches.push(request)
      const base = {
        sessionKey: `sess-${request.runId}`,
        executionRunId: `exec-${request.runId}`,
        startedAt: clockState.now
      }
      return config.launch === 'running'
        ? { status: 'started', ...base }
        : { status: 'succeeded', ...base, endedAt: clockState.now }
    },
    recheck(run) {
      return {
        status: 'running',
        ...(run.sessionKey !== null ? { sessionKey: run.sessionKey } : {}),
        ...(run.runId !== null ? { executionRunId: run.runId } : {})
      }
    },
    stop(run, options) {
      stops.push({ runId: run.id, ...(options.reason === undefined ? {} : { reason: options.reason }) })
      return {
        status: 'stopped',
        ...(run.sessionKey !== null ? { sessionKey: run.sessionKey } : {}),
        ...(run.runId !== null ? { executionRunId: run.runId } : {})
      }
    }
  }

  function openInstance() {
    const native = new DatabaseSync(dbPath)
    closers.push(() => native.close())
    const db: FleetDatabase = {
      prepare: (sql) => native.prepare(sql) as unknown as ReturnType<FleetDatabase['prepare']>,
      exec: (sql) => native.exec(sql)
    }
    const store = createFleetStore(db, 'mac-a', { clock: () => clockState.now })
    const core = createFleetSchedulerCore({ store, clock, machines, launch, runAuthority: () => ({ kind: 'issuer' }) })
    const service = createFleetService({ store, clock, scheduler: core })
    return { store, core, service }
  }

  return { ...openInstance(), clock: clockState, config, launches, stops, openInstance }
}

async function createSchedule(instance: ReturnType<typeof setup>, name = 'Interval check') {
  const result = await instance.service.request(
    { op: 'schedule.create', clientRequestId: `create-${name}`, draft: draft({ name }) },
    caller
  )
  return result.schedule
}

describe('fleet service with SQLite store, scheduler core and fleet clock', () => {
  it.each([0, 500])('skips elapsed intervals after a short sleep, preserving an occurrence exactly due now (+%i ms)', async (offset) => {
    const t = setup()
    const due = t.clock.now + 10_000
    const { schedule } = await t.service.request({
      op: 'schedule.create',
      clientRequestId: 'short-interval',
      draft: draft({ trigger: { kind: 'interval', everyMs: 10_000, anchorAt: due } })
    }, caller)
    t.clock.now = due + 30_000 + offset
    await t.core.tick()
    expect(t.store.getSchedule(schedule.id)?.nextRunAt).toBe(due + (offset === 0 ? 30_000 : 40_000))
    const restarted = t.openInstance()
    await restarted.core.recover()
    await restarted.core.tick()
    expect(t.launches.map((launch) => launch.scheduledFor)).toEqual(offset === 0 ? [due, due + 30_000] : [due])
    expect(t.store.getSchedule(schedule.id)?.nextRunAt).toBe(due + 40_000)
  })

  it('triggers a due schedule once, advances nextRunAt, and does not re-dispatch after restart', async () => {
    const t = setup(1_000_000)
    const created = await createSchedule(t)
    expect(created.nextRunAt).toBe(1_020_000)
    expect(created.revision).toBe(1)

    t.clock.now = 1_020_000
    await t.core.tick()
    const firstRuns = t.store.listRuns({ scheduleId: created.id }).runs
    expect(firstRuns).toHaveLength(1)
    expect(firstRuns[0]).toMatchObject({
      status: 'succeeded',
      trigger: 'scheduled',
      scheduledFor: 1_020_000,
      machineId: 'mac-a'
    })
    expect(t.launches).toHaveLength(1)
    expect(t.store.getSchedule(created.id)?.nextRunAt).toBe(1_080_000)

    await t.core.tick()
    expect(t.store.listRuns({ scheduleId: created.id }).runs).toHaveLength(1)
    expect(t.launches).toHaveLength(1)

    const restarted = t.openInstance()
    await restarted.core.recover()
    await restarted.core.tick()
    expect(restarted.store.listRuns({ scheduleId: created.id }).runs).toHaveLength(1)
    expect(t.launches).toHaveLength(1)

    t.clock.now = 1_080_000
    await restarted.core.tick()
    const secondRuns = restarted.store.listRuns({ scheduleId: created.id }).runs
    expect(secondRuns).toHaveLength(2)
    expect(t.launches).toHaveLength(2)
    expect(new Set(secondRuns.map((run) => run.id)).size).toBe(2)
    await restarted.core.tick()
    expect(restarted.store.listRuns({ scheduleId: created.id }).runs).toHaveLength(2)
  })

  it('does not backfill dependency runs after restart and resumes a persisted unbound occurrence', async () => {
    const t = setup(1_000_000)
    const prerequisite = await createSchedule(t, 'Prerequisite')
    const createdDependent = await t.service.request(
      {
        op: 'schedule.create',
        clientRequestId: 'create-dependent',
        draft: draft({ name: 'Dependent', dependsOn: [prerequisite.id] })
      },
      caller
    )
    const dependent = createdDependent.schedule
    const prerequisiteRun = t.store.createRun({
      id: 'prerequisite-success',
      scheduleId: prerequisite.id,
      trigger: 'scheduled',
      scheduledFor: 1_000_000,
      origin: { kind: 'schedule', scheduleId: prerequisite.id, runId: 'prerequisite-success' },
      createdAt: 1_000_000
    }).run
    t.store.updateRunStatus({
      runId: prerequisiteRun.id,
      status: 'succeeded',
      startedAt: 1_000_000,
      endedAt: 1_000_001
    })

    const restarted = t.openInstance()
    await restarted.core.recover()
    await restarted.core.tick()
    expect(restarted.store.listRuns({ scheduleId: dependent.id }).runs).toHaveLength(0)
    expect(t.launches).toHaveLength(0)
    expect(restarted.store.listOccurrences(dependent.id)).toHaveLength(0)

    const occurrenceId = dependencyOccurrenceId(dependent.id, [prerequisiteRun.id])
    restarted.store.ensureOccurrence({
      scheduleId: dependent.id,
      trigger: 'dependency',
      scheduledFor: 1_000_000,
      occurrenceId,
      origin: { kind: 'schedule', scheduleId: dependent.id, runId: occurrenceId }
    })
    const resumed = t.openInstance()
    await resumed.core.recover()

    const dependentRuns = resumed.store.listRuns({ scheduleId: dependent.id }).runs
    expect(dependentRuns).toHaveLength(1)
    expect(dependentRuns[0]).toMatchObject({
      id: occurrenceId,
      trigger: 'dependency',
      dependencyRunId: prerequisiteRun.id,
      scheduledFor: 1_000_000,
      status: 'succeeded'
    })
    expect(t.launches.filter((request) => request.scheduleId === dependent.id)).toHaveLength(1)
  })

  it('pause stops new occurrences but leaves a started run running until explicit stop', async () => {
    const t = setup(1_000_000)
    t.config.launch = 'running'
    const created = await createSchedule(t)

    t.clock.now = 1_020_000
    await t.core.tick()
    const run = t.store.listRuns({ scheduleId: created.id }).runs[0]
    expect(run.status).toBe('running')
    expect(t.launches).toHaveLength(1)

    const beforePause = t.store.getSchedule(created.id)
    expect(beforePause).not.toBeNull()
    const paused = await t.service.request(
      {
        op: 'schedule.update',
        scheduleId: created.id,
        revision: beforePause?.revision ?? 0,
        patch: { state: 'paused' },
        clientRequestId: 'pause'
      },
      caller
    )
    expect(paused.schedule).toMatchObject({ state: 'paused', nextRunAt: null })
    expect(t.stops).toHaveLength(0)
    expect(t.store.getRun(run.id)?.status).toBe('running')

    t.clock.now = 1_140_000
    await t.core.tick()
    expect(t.launches).toHaveLength(1)
    expect(t.store.listRuns({ scheduleId: created.id }).runs.filter((item) => item.scheduledFor === 1_080_000)).toHaveLength(0)

    const resumed = await t.service.request(
      {
        op: 'schedule.update',
        scheduleId: created.id,
        revision: paused.schedule.revision,
        patch: { state: 'active' },
        clientRequestId: 'resume'
      },
      caller
    )
    expect(resumed.schedule.nextRunAt).toBe(nextOccurrence(created.trigger, 1_140_000))

    t.clock.now = 1_200_000
    await t.core.tick()
    expect(t.launches).toHaveLength(1)
    expect(t.store.getRun(run.id)?.status).toBe('running')

    const stopped = await t.service.request(
      { op: 'schedule.stop', scheduleId: created.id, runId: run.id, clientRequestId: 'stop-run' },
      caller
    )
    expect(stopped.run).toMatchObject({ id: run.id, status: 'stopped', stopReason: 'user' })
    expect(t.stops).toEqual([{ runId: run.id }])
  })

  it('delete prevents new starts, keeps a started run running, and explicit stop still works', async () => {
    const t = setup(1_000_000)
    t.config.launch = 'running'
    const created = await createSchedule(t)
    t.clock.now = 1_020_000
    await t.core.tick()
    const run = t.store.listRuns({ scheduleId: created.id }).runs[0]
    expect(run.status).toBe('running')

    const current = t.store.getSchedule(created.id)
    expect(current).not.toBeNull()
    const deleted = await t.service.request(
      {
        op: 'schedule.delete',
        scheduleId: created.id,
        revision: current?.revision ?? 0,
        clientRequestId: 'delete'
      },
      caller
    )
    expect(deleted).toEqual({ deleted: true, scheduleId: created.id })
    expect(t.store.getRun(run.id)?.status).toBe('running')
    expect(t.stops).toHaveLength(0)

    t.clock.now = 1_080_000
    await t.core.tick()
    expect(t.launches).toHaveLength(1)
    expect(t.store.listRuns({ scheduleId: created.id }).runs).toHaveLength(1)
    expect(t.store.getRun(run.id)?.status).toBe('running')
    await expect(
      t.service.request({ op: 'schedule.run', scheduleId: created.id, clientRequestId: 'manual-after-delete' }, caller)
    ).rejects.toMatchObject({ code: 'schedule_not_found' })
    expect(t.launches).toHaveLength(1)

    const stopped = await t.service.request(
      { op: 'schedule.stop', scheduleId: created.id, runId: run.id, clientRequestId: 'stop-after-delete' },
      caller
    )
    expect(stopped.run.status).toBe('stopped')
    expect(t.stops).toHaveLength(1)
  })

  it.each([
    { wake: 1_500_000, next: 1_500_000, kept: 1 },
    { wake: 1_500_001, next: 1_560_000, kept: 0 }
  ])('records a missed occurrence without replaying past slots when a machine returns at $wake', async ({ wake, next, kept }) => {
    const t = setup(1_000_000)
    t.config.machineAvailable = false
    const created = await createSchedule(t)

    t.clock.now = 1_020_000
    await t.core.tick()
    const afterNoMachine = t.store.listRuns({ scheduleId: created.id }).runs
    expect(afterNoMachine).toHaveLength(1)
    expect(afterNoMachine[0]).toMatchObject({ status: 'failed', scheduledFor: 1_020_000 })
    expect(afterNoMachine[0].error).toContain('no_available_machine')
    expect(t.launches).toHaveLength(0)
    expect(t.store.getSchedule(created.id)?.nextRunAt).toBe(1_080_000)

    await t.core.tick()
    expect(t.store.listRuns({ scheduleId: created.id }).runs).toHaveLength(1)
    expect(t.launches).toHaveLength(0)

    t.config.machineAvailable = true
    t.clock.now = wake
    await t.core.tick()
    const afterMissed = t.store.listRuns({ scheduleId: created.id }).runs
    expect(afterMissed).toHaveLength(2)
    expect(afterMissed.filter((run) => run.error?.startsWith('missed_occurrence') ?? false)).toHaveLength(1)
    expect(afterMissed.filter((run) => run.status === 'failed')).toHaveLength(2)
    expect(t.launches).toHaveLength(0)
    expect(t.store.getSchedule(created.id)?.nextRunAt).toBe(next)
    await t.core.tick()
    await t.core.tick()
    expect(t.store.listRuns({ scheduleId: created.id }).runs).toHaveLength(2 + kept)
    expect(t.launches).toHaveLength(kept)
    expect(t.store.getSchedule(created.id)?.nextRunAt).toBe(1_560_000)

    t.clock.now = 1_560_000
    await t.core.tick()
    const afterRecovery = t.store.listRuns({ scheduleId: created.id }).runs
    expect(afterRecovery).toHaveLength(3 + kept)
    expect(afterRecovery.filter((run) => run.status === 'succeeded').map(run => run.scheduledFor).sort())
      .toEqual(kept ? [1_500_000, 1_560_000] : [1_560_000])
    expect(t.launches).toHaveLength(1 + kept)
    await t.core.tick()
    expect(t.store.listRuns({ scheduleId: created.id }).runs).toHaveLength(3 + kept)
    expect(t.launches).toHaveLength(1 + kept)
  })
})
