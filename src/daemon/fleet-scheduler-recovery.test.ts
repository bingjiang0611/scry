import { describe, expect, it } from 'vitest'
import type { FleetNotification, Schedule, ScheduleRun } from '../shared/fleet'
import { createHarness, makeSchedule, type SchedulerHarness } from './fleet-scheduler-test-harness'

const NOW = 1_700_000_060_000
const NEXT = 1_700_000_120_000

function makeRun(overrides: Partial<ScheduleRun> & { id: string; scheduleId: string }): ScheduleRun {
  const base: ScheduleRun = {
    id: overrides.id,
    scheduleId: overrides.scheduleId,
    trigger: 'scheduled',
    status: 'pending',
    scheduledFor: NOW,
    queuedFromRunId: null,
    dependencyRunId: null,
    createdAt: NOW,
    startedAt: null,
    endedAt: null,
    machineId: null,
    machineReason: null,
    sessionKey: null,
    runId: null,
    model: null,
    stopReason: null,
    error: null,
    clientRequestId: null,
    origin: { kind: 'schedule', scheduleId: overrides.scheduleId, runId: overrides.id }
  }
  return { ...base, ...overrides }
}

function quietSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return makeSchedule({ id: 'sched-1', nextRunAt: NOW + 3_600_000, ...overrides })
}

function runs(h: SchedulerHarness): ScheduleRun[] {
  return [...h.state.runs.values()]
}

function notifications(h: SchedulerHarness): FleetNotification[] {
  return [...h.state.notifications.values()]
}

describe('fleet scheduler restart recovery', () => {
  it('rechecks a starting run and marks interrupted startup unknown without re-dispatch', async () => {
    const schedule = quietSchedule({ notification: { policy: 'always', channels: ['center'] } })
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [makeRun({ id: 'run-1', scheduleId: schedule.id, status: 'starting', machineId: 'mac1' })],
      recheck: () => ({ status: 'not_started', reason: 'no_receipt' })
    })
    await h.core.recover()
    expect(h.startCalls).toHaveLength(0)
    const run = h.state.runs.get('run-1') as ScheduleRun
    expect(run.status).toBe('unknown')
    expect(run.error).toBe('start_interrupted')
    expect(notifications(h)).toHaveLength(1)
    expect(h.delivered).toHaveLength(1)

    h.setRecheck(() => ({ status: 'succeeded', endedAt: NOW + 5_000 }))
    await h.core.recheck()
    const resolved = h.state.runs.get('run-1') as ScheduleRun
    expect(resolved.status).toBe('succeeded')
    expect(resolved.endedAt).toBe(NOW + 5_000)
    expect(notifications(h)).toHaveLength(2)
    const finalNotification = notifications(h).find(
      (notification) => notification.title === 'Schedule "test schedule" succeeded'
    )
    expect(finalNotification?.severity).toBe('success')
    expect(finalNotification?.body).toContain('status=succeeded')
    expect(h.delivered).toHaveLength(2)
    expect(h.delivered[1]).toEqual(finalNotification)
  })

  it('adopts a running execution that finished while the daemon was down', async () => {
    const schedule = quietSchedule({ notification: { policy: 'always', channels: ['center'] } })
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [
        makeRun({
          id: 'run-1',
          scheduleId: schedule.id,
          status: 'running',
          startedAt: NOW - 10_000,
          machineId: 'mac1',
          sessionKey: 'sess-1',
          runId: 'exec-1'
        })
      ],
      recheck: () => ({ status: 'succeeded', endedAt: NOW - 1_000 })
    })
    await h.core.recover()
    const run = h.state.runs.get('run-1') as ScheduleRun
    expect(run.status).toBe('succeeded')
    expect(run.startedAt).toBe(NOW - 10_000)
    expect(run.endedAt).toBe(NOW - 1_000)
    expect(h.delivered[0].severity).toBe('success')
  })

  it('marks a lost running execution unknown and never re-launches it', async () => {
    const schedule = quietSchedule()
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [makeRun({ id: 'run-1', scheduleId: schedule.id, status: 'running', machineId: 'mac1' })],
      recheck() {
        throw new Error('peer unreachable')
      }
    })
    await h.core.recover()
    expect(h.startCalls).toHaveLength(0)
    const run = h.state.runs.get('run-1') as ScheduleRun
    expect(run.status).toBe('unknown')
    expect(run.error).toBe('recheck_error:peer unreachable')
    await h.core.recover()
    expect(h.startCalls).toHaveLength(0)
  })

  it('dispatches pending runs on recovery', async () => {
    const schedule = quietSchedule()
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [makeRun({ id: 'run-1', scheduleId: schedule.id, status: 'pending' })]
    })
    await h.core.recover()
    expect(h.startCalls.map((call) => call.runId)).toEqual(['run-1'])
    expect((h.state.runs.get('run-1') as ScheduleRun).status).toBe('running')
  })

  it('keeps a queued pending run waiting while the active run is live, then dispatches it', async () => {
    const schedule = quietSchedule()
    const active = makeRun({ id: 'run-1', scheduleId: schedule.id, status: 'running', machineId: 'mac1' })
    const queued = makeRun({
      id: 'run-2',
      scheduleId: schedule.id,
      status: 'pending',
      scheduledFor: NOW + 60_000,
      queuedFromRunId: 'run-1'
    })
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [active, queued],
      recheck: (run) => (run.id === 'run-1' ? { status: 'succeeded', endedAt: NOW } : { status: 'running' })
    })
    await h.core.recover()
    expect(h.startCalls.map((call) => call.runId)).toEqual(['run-2'])
    expect((h.state.runs.get('run-1') as ScheduleRun).status).toBe('succeeded')
    expect((h.state.runs.get('run-2') as ScheduleRun).status).toBe('running')
  })

  it('adopts a starting execution reported as running', async () => {
    const schedule = quietSchedule()
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [makeRun({ id: 'run-1', scheduleId: schedule.id, status: 'starting', machineId: 'mac1' })],
      recheck: () => ({ status: 'running', startedAt: NOW - 500, executionRunId: 'exec-9', sessionKey: 'sess-9' })
    })
    await h.core.recover()
    const run = h.state.runs.get('run-1') as ScheduleRun
    expect(run.status).toBe('running')
    expect(run.startedAt).toBe(NOW - 500)
    expect(run.runId).toBe('exec-9')
    expect(run.sessionKey).toBe('sess-9')
    expect(h.startCalls).toHaveLength(0)
  })

  it('repairs an active schedule left without nextRunAt', async () => {
    const interval = quietSchedule({ id: 'sched-interval', nextRunAt: null })
    const once = quietSchedule({ id: 'sched-once', trigger: { kind: 'once', at: NOW - 10_000 }, nextRunAt: null })
    const h = createHarness({ now: NOW, schedules: [interval, once] })
    await h.core.recover()
    const repaired = h.state.schedules.get('sched-interval') as Schedule
    expect(repaired.nextRunAt).toBe(1_700_000_060_000 + 60_000)
    const completed = h.state.schedules.get('sched-once') as Schedule
    expect(completed.state).toBe('completed')
    expect(completed.nextRunAt).toBeNull()
  })
})

describe('fleet scheduler overlap and manual runs', () => {
  const largeInterval = 3_600_000

  it('preserves a pending manual request when releasing the queued schedule run', async () => {
    const schedule = quietSchedule({ overlap: 'queue_once' })
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [
        makeRun({ id: 'active', scheduleId: schedule.id, status: 'running' }),
        makeRun({ id: 'manual', scheduleId: schedule.id, trigger: 'manual', scheduledFor: NOW - 1 }),
        makeRun({ id: 'queued', scheduleId: schedule.id, queuedFromRunId: 'active' })
      ]
    })
    await h.core.stopRun({ runId: 'active' })
    expect(h.state.runs.get('manual')?.status).toBe('pending')
    expect(h.state.runs.get('queued')?.status).toBe('pending')
    await h.core.recover()
    expect(h.startCalls.map((request) => request.runId)).toEqual(['manual'])
    await h.core.stopRun({ runId: 'manual' })
    expect(h.startCalls.map((request) => request.runId)).toEqual(['manual', 'queued'])
  })

  it('runs the newest queued occurrence without rewriting stale pending replicas owned by another issuer', async () => {
    const schedule = quietSchedule({ overlap: 'queue_once', nextRunAt: NOW })
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [
        makeRun({ id: 'active', scheduleId: schedule.id, status: 'running' }),
        makeRun({ id: 'replica', scheduleId: schedule.id, queuedFromRunId: 'active', scheduledFor: NOW - 1 })
      ],
      claim: true,
      claimLocalId: 'mac1',
      claimStatus: (id) => ({ state: { phase: 'starting', executorId: id === 'replica' ? 'mac2' : 'mac1' } })
    })
    await h.core.tick()
    const latest = runs(h).find((run) => run.scheduledFor === NOW && run.queuedFromRunId === 'active')!
    expect(latest.status).toBe('pending')
    await h.core.stopRun({ runId: 'active' })
    await h.core.recover()
    expect(h.state.runs.get('replica')?.status).toBe('pending')
    expect(h.startCalls.map((request) => request.runId)).toEqual([latest.id])
  })

  it.each(['pending', 'succeeded'] as const)('supersedes its own older queue after syncing a newer %s occurrence', async (status) => {
    const schedule = quietSchedule({ overlap: 'queue_once' })
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [
        makeRun({ id: 'old', scheduleId: schedule.id, queuedFromRunId: 'active', scheduledFor: NOW - 1 }),
        makeRun({ id: 'new', scheduleId: schedule.id, queuedFromRunId: 'active', status })
      ],
      claim: true,
      claimLocalId: 'mac1',
      claimStatus: (id) => ({ state: { phase: 'starting', executorId: id === 'old' ? 'mac1' : 'mac2' } })
    })
    await h.core.recover()
    expect(h.state.runs.get('old')).toMatchObject({ status: 'skipped', error: 'superseded_by_queued' })
    expect(h.state.runs.get('new')?.status).toBe(status)
    expect(h.startCalls).toEqual([])
  })

  it('skips a due occurrence while a run is active under skip policy', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [makeSchedule({ id: 'sched-1', nextRunAt: NOW, overlap: 'skip' })],
      recheckIntervalMs: largeInterval
    })
    await h.core.tick()
    h.advance(60_000)
    await h.core.tick()
    expect(h.startCalls).toHaveLength(1)
    const all = runs(h)
    expect(all).toHaveLength(2)
    const second = all.find((run) => run.scheduledFor === NEXT) as ScheduleRun
    expect(second.status).toBe('skipped')
    expect(second.scheduledFor).toBe(NEXT)
    const schedule = h.state.schedules.get('sched-1') as Schedule
    expect(schedule.nextRunAt).toBe(1_700_000_180_000)
  })

  it('queues only the latest occurrence under queue_once and dispatches it after the active run ends', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [makeSchedule({ id: 'sched-1', nextRunAt: NOW, overlap: 'queue_once' })],
      recheckIntervalMs: largeInterval,
      recheck: (run) => (run.id === firstId ? { status: 'succeeded', endedAt: NOW + 120_000 } : { status: 'running' })
    })
    await h.core.tick()
    const firstId = runs(h)[0].id
    h.advance(60_000)
    await h.core.tick()
    const queuedA = runs(h).find((run) => run.scheduledFor === NEXT) as ScheduleRun
    expect(queuedA.status).toBe('pending')
    expect(queuedA.queuedFromRunId).toBe(firstId)

    h.advance(60_000)
    await h.core.tick()
    const queuedA2 = h.state.runs.get(queuedA.id) as ScheduleRun
    expect(queuedA2.status).toBe('skipped')
    expect(queuedA2.error).toBe('superseded_by_queued')
    const queuedB = runs(h).find((run) => run.scheduledFor === 1_700_000_180_000) as ScheduleRun
    expect(queuedB.status).toBe('pending')
    expect(queuedB.queuedFromRunId).toBe(firstId)
    expect(h.startCalls).toHaveLength(1)

    await h.core.recheck()
    expect((h.state.runs.get(firstId) as ScheduleRun).status).toBe('succeeded')
    expect(h.startCalls.map((call) => call.runId)).toEqual([firstId, queuedB.id])
    expect((h.state.runs.get(queuedB.id) as ScheduleRun).status).toBe('running')
  })

  it('never launches or advances past an overdue pending leftover after a crash restart', async () => {
    const lateNow = NOW + 5_000
    const schedule = makeSchedule({ id: 'sched-1', nextRunAt: NOW })
    const h = createHarness({
      now: lateNow,
      lateToleranceMs: 1_000,
      schedules: [schedule],
      runs: [makeRun({ id: 'occ-crashed', scheduleId: schedule.id, status: 'pending', scheduledFor: NOW })],
      claim: true,
      claimLocalId: 'mac1',
      claimStatus: () => ({ state: { phase: 'starting', executorId: 'mac1' } }),
      decide: () => ({ status: 'unknown', reason: 'start_possible' })
    })
    await h.core.recover()
    expect(h.startCalls).toHaveLength(0)
    const run = h.state.runs.get('occ-crashed') as ScheduleRun
    expect(run.status).toBe('failed')
    expect(run.error?.startsWith('missed_occurrence:')).toBe(true)
    expect(run.startedAt).toBeNull()
    expect(h.delivered).toHaveLength(1)
    expect(runs(h)).toHaveLength(1)
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NEXT)
  })

  it('records a missed failure after sleep without catching up or dispatching', async () => {
    const sleepNow = NOW + 3_600_000
    const h = createHarness({
      now: sleepNow,
      schedules: [makeSchedule({ id: 'sched-1', trigger: { kind: 'once', at: NOW }, nextRunAt: NOW })]
    })
    await h.core.recover()
    expect(h.startCalls).toHaveLength(0)
    const runsList = runs(h)
    expect(runsList).toHaveLength(1)
    expect(runsList[0].status).toBe('failed')
    expect(runsList[0].error).toBe('missed_occurrence:3600000ms_late')
    expect(runsList[0].scheduledFor).toBe(NOW)
    expect(h.state.schedules.get('sched-1')?.state).toBe('completed')
    expect(h.delivered).toHaveLength(1)

    await h.core.recover()
    expect(runs(h)).toHaveLength(1)
    expect(h.delivered).toHaveLength(1)
  })

  it('skips a due occurrence while a previous run is unknown under skip policy', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [makeSchedule({ id: 'sched-1', nextRunAt: NOW, overlap: 'skip' })],
      recheckIntervalMs: largeInterval,
      start: () => ({ status: 'unknown', reason: 'channel_closed' })
    })
    await h.core.tick()
    expect(runs(h)[0].status).toBe('unknown')
    h.advance(60_000)
    await h.core.tick()
    expect(h.startCalls).toHaveLength(1)
    const second = runs(h).find((run) => run.scheduledFor === NEXT) as ScheduleRun
    expect(second.status).toBe('skipped')
  })

  it('queues under queue_once while the owner is unknown and releases after terminal reconciliation', async () => {
    let starts = 0
    const h = createHarness({
      now: NOW,
      schedules: [makeSchedule({ id: 'sched-1', nextRunAt: NOW, overlap: 'queue_once' })],
      recheckIntervalMs: largeInterval,
      start: (request) => {
        starts += 1
        return starts === 1
          ? { status: 'unknown', reason: 'channel_closed' }
          : { status: 'started', sessionKey: `sess-${request.runId}`, executionRunId: `exec-${request.runId}` }
      }
    })
    await h.core.tick()
    const firstId = runs(h)[0].id
    expect((h.state.runs.get(firstId) as ScheduleRun).status).toBe('unknown')

    h.advance(60_000)
    await h.core.tick()
    const queuedA = runs(h).find((run) => run.scheduledFor === NEXT) as ScheduleRun
    expect(queuedA.status).toBe('pending')
    expect(queuedA.queuedFromRunId).toBe(firstId)

    h.advance(60_000)
    await h.core.tick()
    expect((h.state.runs.get(queuedA.id) as ScheduleRun).status).toBe('skipped')
    const queuedB = runs(h).find((run) => run.scheduledFor === NEXT + 60_000) as ScheduleRun
    expect(queuedB.status).toBe('pending')
    expect(queuedB.queuedFromRunId).toBe(firstId)
    expect(h.startCalls).toHaveLength(1)

    h.setRecheck((run) =>
      run.id === firstId ? { status: 'succeeded', endedAt: NOW + 120_000 } : { status: 'running' }
    )
    await h.core.recheck()
    expect((h.state.runs.get(firstId) as ScheduleRun).status).toBe('succeeded')
    expect(h.startCalls.map((call) => call.runId)).toEqual([firstId, queuedB.id])
    expect((h.state.runs.get(queuedB.id) as ScheduleRun).status).toBe('running')
  })

  it('does not release a queued run while its owner is unknown and dispatches it after terminal reconciliation', async () => {
    const schedule = quietSchedule()
    const active = makeRun({ id: 'run-1', scheduleId: schedule.id, status: 'running', machineId: 'mac1' })
    const queued = makeRun({
      id: 'run-2',
      scheduleId: schedule.id,
      status: 'pending',
      scheduledFor: NOW + 60_000,
      queuedFromRunId: 'run-1'
    })
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [active, queued],
      recheckIntervalMs: largeInterval,
      recheck: () => ({ status: 'unknown', reason: 'execution_unknown' })
    })
    await h.core.recover()
    expect((h.state.runs.get('run-1') as ScheduleRun).status).toBe('unknown')
    expect((h.state.runs.get('run-2') as ScheduleRun).status).toBe('pending')
    expect(h.startCalls).toHaveLength(0)

    h.setRecheck((run) => (run.id === 'run-1' ? { status: 'succeeded', endedAt: NOW } : { status: 'running' }))
    await h.core.recheck()
    expect((h.state.runs.get('run-1') as ScheduleRun).status).toBe('succeeded')
    expect(h.startCalls.map((call) => call.runId)).toEqual(['run-2'])
    expect((h.state.runs.get('run-2') as ScheduleRun).status).toBe('running')
  })

  it('still runs manual triggers in parallel while a run is unknown', async () => {
    let starts = 0
    const h = createHarness({
      now: NOW,
      schedules: [makeSchedule({ id: 'sched-1', nextRunAt: NOW, overlap: 'skip' })],
      recheckIntervalMs: largeInterval,
      start: (request) => {
        starts += 1
        return starts === 1
          ? { status: 'unknown', reason: 'channel_closed' }
          : { status: 'started', sessionKey: `sess-${request.runId}`, executionRunId: `exec-${request.runId}` }
      }
    })
    await h.core.tick()
    expect(runs(h)[0].status).toBe('unknown')
    const manual = await h.core.triggerManualRun({
      scheduleId: 'sched-1',
      origin: { kind: 'user', surface: 'desktop' },
      clientRequestId: 'manual-unknown'
    })
    expect(manual.status).toBe('running')
    expect(h.startCalls).toHaveLength(2)
  })

  it('runs manual triggers immediately even while another run is active and is idempotent', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [makeSchedule({ id: 'sched-1', nextRunAt: NOW })],
      recheckIntervalMs: largeInterval
    })
    await h.core.tick()
    expect(h.startCalls).toHaveLength(1)
    const manual = await h.core.triggerManualRun({
      scheduleId: 'sched-1',
      origin: { kind: 'user', surface: 'desktop' },
      clientRequestId: 'manual-1'
    })
    expect(manual.trigger).toBe('manual')
    expect(manual.status).toBe('running')
    expect(manual.origin).toEqual({ kind: 'user', surface: 'desktop' })
    expect(h.startCalls).toHaveLength(2)
    const again = await h.core.triggerManualRun({
      scheduleId: 'sched-1',
      origin: { kind: 'user', surface: 'desktop' },
      clientRequestId: 'manual-1'
    })
    expect(again.id).toBe(manual.id)
    expect(h.startCalls).toHaveLength(2)
  })
})
