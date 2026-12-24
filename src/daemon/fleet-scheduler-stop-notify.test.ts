import { describe, expect, it } from 'vitest'
import type { FleetNotification, Schedule, ScheduleRun } from '../shared/fleet'
import { createHarness, makeSchedule, type SchedulerHarness } from './fleet-scheduler-test-harness'

const NOW = 1_700_000_060_000
const LATER = NOW + 3_600_000

function dueSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return makeSchedule({ id: 'sched-1', nextRunAt: NOW, ...overrides })
}

function quietSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return makeSchedule({ id: 'sched-1', nextRunAt: LATER, ...overrides })
}

function runs(h: SchedulerHarness): ScheduleRun[] {
  return [...h.state.runs.values()]
}

function notifications(h: SchedulerHarness): FleetNotification[] {
  return [...h.state.notifications.values()]
}

function makeRun(overrides: Partial<ScheduleRun> & { id: string; scheduleId: string }): ScheduleRun {
  const base: Omit<ScheduleRun, 'id' | 'scheduleId' | 'origin'> = {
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
    clientRequestId: null
  }
  return {
    ...base,
    ...overrides,
    origin: overrides.origin ?? { kind: 'schedule', scheduleId: overrides.scheduleId, runId: overrides.id }
  }
}

describe('fleet scheduler stop', () => {
  it('stops a running run, notifies once, and is idempotent for terminal runs', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule({ notification: { policy: 'always', channels: ['center'] } })],
      recheckIntervalMs: 3_600_000
    })
    await h.core.tick()
    const run = runs(h)[0]
    h.advance(500)
    const stopped = await h.core.stopRun({ runId: run.id, reason: 'cancel please' })
    expect(stopped.status).toBe('stopped')
    expect(stopped.stopReason).toBe('user')
    expect(stopped.endedAt).toBe(NOW + 500)
    expect(stopped.error).toBeNull()
    expect(h.stopCalls).toHaveLength(1)
    expect(h.stopCalls[0].options).toEqual({ reason: 'cancel please' })
    expect(h.stopCalls[0].run.id).toBe(run.id)
    expect(notifications(h)).toHaveLength(1)
    expect(notifications(h)[0].severity).toBe('warning')
    expect(h.delivered).toHaveLength(1)

    const again = await h.core.stopRun({ runId: run.id })
    expect(again.status).toBe('stopped')
    expect(h.stopCalls).toHaveLength(1)
    expect(notifications(h)).toHaveLength(1)
    expect(h.delivered).toHaveLength(1)
  })

  it('stops a pending run without calling the launcher', async () => {
    const schedule = quietSchedule()
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [makeRun({ id: 'run-1', scheduleId: schedule.id, status: 'pending' })]
    })
    const stopped = await h.core.stopRun({ runId: 'run-1' })
    expect(stopped.status).toBe('stopped')
    expect(stopped.stopReason).toBe('user')
    expect(h.stopCalls).toHaveLength(0)
  })

  it('marks the run unknown when the stop outcome is unknown', async () => {
    const schedule = quietSchedule()
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [makeRun({ id: 'run-1', scheduleId: schedule.id, status: 'running', machineId: 'mac1' })],
      stop: () => ({ status: 'unknown', reason: 'rpc_timeout' })
    })
    const result = await h.core.stopRun({ runId: 'run-1' })
    expect(result.status).toBe('unknown')
    expect(result.error).toBe('stop_unknown:rpc_timeout')
    expect(notifications(h)).toHaveLength(1)
    expect(h.delivered[0].severity).toBe('failure')
  })

  it('adopts the rechecked terminal state when launch reports not_running', async () => {
    const schedule = quietSchedule()
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [makeRun({ id: 'run-1', scheduleId: schedule.id, status: 'running', machineId: 'mac1' })],
      stop: () => ({ status: 'not_running' }),
      recheck: () => ({ status: 'succeeded', endedAt: NOW - 10 })
    })
    const result = await h.core.stopRun({ runId: 'run-1' })
    expect(result.status).toBe('succeeded')
    expect(result.endedAt).toBe(NOW - 10)
  })

  it('rejects stopping an unknown run id', async () => {
    const h = createHarness({ now: NOW, schedules: [quietSchedule()] })
    await expect(h.core.stopRun({ runId: 'missing' })).rejects.toThrow('run_not_found')
  })

  it('stops every active run of a paused schedule with the schedule_paused reason', async () => {
    const schedule = quietSchedule({ state: 'paused', nextRunAt: null })
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [
        makeRun({ id: 'run-running', scheduleId: schedule.id, status: 'running', machineId: 'mac1' }),
        makeRun({ id: 'run-starting', scheduleId: schedule.id, status: 'starting', machineId: 'mac1' }),
        makeRun({ id: 'run-pending', scheduleId: schedule.id, status: 'pending', scheduledFor: NOW + 60_000, queuedFromRunId: 'run-running' })
      ],
      stop: () => ({ status: 'stopped' })
    })
    const stopped = await h.core.stopScheduleRuns('sched-1', 'schedule_paused', 'paused by user')
    expect(stopped.map((run) => run.id).sort()).toEqual(['run-pending', 'run-running', 'run-starting'])
    for (const run of runs(h)) {
      expect(run.status).toBe('stopped')
      expect(run.stopReason).toBe('schedule_paused')
    }
    expect(h.stopCalls.map((call) => call.run.id).sort()).toEqual(['run-running', 'run-starting'])
  })

  it('stops pending queued runs with schedule_deleted when the schedule is deleted', async () => {
    const schedule = quietSchedule({ state: 'paused', nextRunAt: null })
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [makeRun({ id: 'run-pending', scheduleId: schedule.id, status: 'pending' })]
    })
    h.state.deleted.add('sched-1')
    const stopped = await h.core.stopScheduleRuns('sched-1', 'schedule_deleted', 'deleted')
    expect(stopped[0].status).toBe('stopped')
    expect(stopped[0].stopReason).toBe('schedule_deleted')
    expect(h.stopCalls).toHaveLength(0)
  })
})

describe('fleet scheduler notifications', () => {
  it('always policy notifies every terminal outcome once', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule({ notification: { policy: 'always', channels: ['center'] } })],
      recheckIntervalMs: 3_600_000
    })
    await h.core.tick()
    const run = runs(h)[0]
    h.setRecheck(() => ({ status: 'succeeded', endedAt: NOW }))
    await h.core.recheck()
    expect(notifications(h)).toHaveLength(1)
    const notification = notifications(h)[0]
    expect(notification.kind).toBe('schedule_run')
    expect(notification.severity).toBe('success')
    expect(notification.title).toBe('Schedule "test schedule" succeeded')
    expect(notification.scheduleId).toBe('sched-1')
    expect(notification.runId).toBe(run.id)
    expect(notification.channels).toEqual(['center'])
    expect(h.delivered).toEqual([notification])
    await h.core.recheck()
    expect(notifications(h)).toHaveLength(1)
    expect(h.delivered).toHaveLength(1)
  })

  it('failure policy stays silent on success and notifies on failure', async () => {
    const ok = createHarness({
      now: NOW,
      schedules: [dueSchedule({ notification: { policy: 'failure', channels: ['center'] } })],
      recheckIntervalMs: 3_600_000
    })
    await ok.core.tick()
    ok.setRecheck(() => ({ status: 'succeeded', endedAt: NOW }))
    await ok.core.recheck()
    expect(notifications(ok)).toHaveLength(0)
    expect(ok.delivered).toHaveLength(0)

    const failed = createHarness({
      now: NOW,
      schedules: [dueSchedule({ notification: { policy: 'failure', channels: ['center'] } })],
      attempts: []
    })
    failed.setMachinePlan(() => ({ selection: null, rejected: [], path: null, model: null, attempts: [] }))
    await failed.core.tick()
    expect(runs(failed)[0].status).toBe('failed')
    expect(notifications(failed)).toHaveLength(1)
    expect(failed.delivered[0].severity).toBe('failure')
  })

  it('agent policy sends only notifyFromRun, bound to the trusted run and once', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule({ notification: { policy: 'agent', channels: ['desktop', 'iphone'] } })],
      recheckIntervalMs: 3_600_000
    })
    await h.core.tick()
    const run = runs(h)[0]
    h.setRecheck(() => ({ status: 'succeeded', endedAt: NOW }))
    await h.core.recheck()
    expect(notifications(h)).toHaveLength(0)

    const first = await h.core.notifyFromRun(run.id, {
      title: 'Reviewed',
      body: 'All checks passed.',
      severity: 'success'
    })
    expect(first).not.toBeNull()
    expect(first?.kind).toBe('agent')
    expect(first?.severity).toBe('success')
    expect(first?.title).toBe('Reviewed')
    expect(first?.body).toBe('All checks passed.')
    expect(first?.scheduleId).toBe('sched-1')
    expect(first?.runId).toBe(run.id)
    expect(first?.sessionKey).toBe(run.sessionKey)
    expect(first?.channels).toEqual(['desktop', 'iphone'])
    expect(h.delivered).toHaveLength(1)

    const viaExecutionId = await h.core.notifyFromRun(run.runId as string, { body: 'second attempt' })
    expect(viaExecutionId?.id).toBe(first?.id)
    expect(viaExecutionId?.body).toBe('All checks passed.')
    expect(notifications(h)).toHaveLength(1)
    expect(h.delivered).toHaveLength(1)
  })

  it('never policy suppresses auto and agent notifications', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule({ notification: { policy: 'never', channels: [] } })],
      recheckIntervalMs: 3_600_000
    })
    await h.core.tick()
    h.setRecheck(() => ({ status: 'failed', endedAt: NOW, reason: 'boom' }))
    await h.core.recheck()
    const run = runs(h)[0]
    expect(notifications(h)).toHaveLength(0)
    expect(await h.core.notifyFromRun(run.id, { body: 'should not send' })).toBeNull()
    expect(h.delivered).toHaveLength(0)
  })

  it('failure policy suppresses agent notifications for a successful run', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule({ notification: { policy: 'failure', channels: ['center'] } })],
      recheckIntervalMs: 3_600_000
    })
    await h.core.tick()
    const run = runs(h)[0]
    h.setRecheck(() => ({ status: 'succeeded', endedAt: NOW }))
    await h.core.recheck()
    expect(await h.core.notifyFromRun(run.id, { body: 'note' })).toBeNull()
    expect(h.delivered).toHaveLength(0)
  })

  it('returns null for an unknown run id', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule({ notification: { policy: 'always', channels: ['center'] } })]
    })
    expect(await h.core.notifyFromRun('missing', { body: 'x' })).toBeNull()
  })
})

describe('fleet scheduler timer lifecycle', () => {
  it('arms for the next occurrence, dispatches on timer fire, and clears timers on stop', async () => {
    const dueLater = NOW + 3_000
    const h = createHarness({
      now: NOW,
      recheckIntervalMs: 10_000,
      schedules: [makeSchedule({ id: 'sched-1', trigger: { kind: 'once', at: dueLater }, nextRunAt: dueLater })]
    })
    await h.core.start()
    expect(h.startCalls).toHaveLength(0)
    expect(h.timers).toHaveLength(1)
    expect(h.timers[0].delayMs).toBe(3_000)
    expect(h.timers[0].cleared).toBe(false)

    h.advance(3_000)
    await h.fireTimer()
    expect(h.startCalls).toHaveLength(1)
    expect(runs(h)[0].status).toBe('running')
    const schedule = h.state.schedules.get('sched-1') as Schedule
    expect(schedule.state).toBe('completed')
    expect(h.timers).toHaveLength(2)
    expect(h.timers[1].cleared).toBe(false)

    await h.core.stop()
    expect(h.timers[1].cleared).toBe(true)
    await h.fireTimer()
    expect(h.startCalls).toHaveLength(1)
  })

  it('recovers and dispatches due work when started', async () => {
    const h = createHarness({
      now: NOW,
      recheckIntervalMs: 3_600_000,
      schedules: [dueSchedule()]
    })
    await h.core.start()
    expect(h.startCalls).toHaveLength(1)
    expect(runs(h)[0].status).toBe('running')
    await h.core.stop()
  })
})
