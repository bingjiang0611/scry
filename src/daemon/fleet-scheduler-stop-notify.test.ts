import { describe, expect, it } from 'vitest'
import type { FleetNotification, Schedule, ScheduleRun } from '../shared/fleet'
import { createFleetSchedulerCore } from './fleet-scheduler-core'
import { notificationIdFor } from './fleet-scheduler-run-helpers'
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

function legacyNotificationFor(
  run: ScheduleRun,
  schedule: Schedule,
  status: 'unknown' | 'failed',
  displayName = schedule.name
): FleetNotification {
  return {
    id: notificationIdFor(run.id, 'schedule_run'),
    kind: 'schedule_run',
    severity: 'failure',
    title: `Schedule "${displayName}" ${status}`,
    body: `Schedule "${displayName}" (${schedule.id}) run ${run.id}; trigger=${run.trigger}; status=${status}; scheduledFor=${run.scheduledFor}`,
    scheduleId: schedule.id,
    runId: run.id,
    sessionKey: run.sessionKey,
    channels: ['center'],
    createdAt: NOW - 1_000,
    readAt: null
  }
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

  it.each(['not_running', 'not_found'] as const)(
    'marks the run unknown and holds queued work when stop reports %s and recheck throws',
    async (stopStatus) => {
      const schedule = quietSchedule()
      const h = createHarness({
        now: NOW,
        schedules: [schedule],
        runs: [
          makeRun({
            id: 'run-running',
            scheduleId: schedule.id,
            status: 'running',
            scheduledFor: NOW,
            machineId: 'mac1',
            startedAt: NOW - 100,
            sessionKey: 'sess-1',
            runId: 'exec-1'
          }),
          makeRun({
            id: 'run-queued',
            scheduleId: schedule.id,
            status: 'pending',
            scheduledFor: NOW + 1_000,
            queuedFromRunId: 'run-running'
          })
        ],
        recheckIntervalMs: 3_600_000,
        stop: () => ({ status: stopStatus, sessionKey: 'sess-1', executionRunId: 'exec-1' }),
        recheck: () => {
          throw new Error('peer unreachable')
        }
      })

      const result = await h.core.stopRun({ runId: 'run-running', reason: 'cancel please' })
      expect(result).toMatchObject({
        status: 'unknown',
        stopReason: null,
        startedAt: NOW - 100,
        sessionKey: 'sess-1',
        runId: 'exec-1',
        error: 'recheck_error:peer unreachable'
      })
      expect(result.endedAt).toBe(NOW)
      expect(h.state.runs.get('run-queued')?.status).toBe('pending')
      expect(h.startCalls).toHaveLength(0)
      expect(notifications(h)).toHaveLength(1)
      expect(notifications(h)[0]?.severity).toBe('failure')

      h.setRecheck(() => ({ status: 'succeeded', endedAt: NOW + 500 }))
      await h.core.recheck()
      expect(h.state.runs.get('run-running')).toMatchObject({
        status: 'succeeded',
        endedAt: NOW + 500,
        stopReason: null
      })
      expect(h.startCalls.map((call) => call.runId)).toEqual(['run-queued'])
      expect(h.state.runs.get('run-queued')?.status).toBe('running')
    }
  )

  it.each([
    ['not_running', 'not_started'],
    ['not_running', 'unknown'],
    ['not_found', 'not_started'],
    ['not_found', 'unknown']
  ] as const)(
    'marks the run unknown when stop reports %s and recheck reports %s',
    async (stopStatus, recheckStatus) => {
      const schedule = quietSchedule()
      const h = createHarness({
        now: NOW,
        schedules: [schedule],
        runs: [
          makeRun({
            id: 'run-running',
            scheduleId: schedule.id,
            status: 'running',
            scheduledFor: NOW,
            machineId: 'mac1',
            startedAt: NOW - 100
          }),
          makeRun({
            id: 'run-queued',
            scheduleId: schedule.id,
            status: 'pending',
            scheduledFor: NOW + 1_000,
            queuedFromRunId: 'run-running'
          })
        ],
        recheckIntervalMs: 3_600_000,
        stop: () => ({ status: stopStatus }),
        recheck: () =>
          recheckStatus === 'not_started'
            ? ({ status: 'not_started', reason: 'execution_not_recorded' } as const)
            : ({ status: 'unknown', reason: 'execution_unknown' } as const)
      })

      const result = await h.core.stopRun({ runId: 'run-running', reason: 'cancel please' })
      expect(result.status).toBe('unknown')
      expect(result.stopReason).toBeNull()
      expect(result.endedAt).toBe(NOW)
      expect(result.error).toBe(recheckStatus === 'not_started' ? 'execution_not_found' : 'execution_unknown')
      expect(h.state.runs.get('run-queued')?.status).toBe('pending')
      expect(h.startCalls).toHaveLength(0)

      h.setRecheck(() => ({ status: 'failed', endedAt: NOW + 500, reason: 'execution_failed' }))
      await h.core.recheck()
      expect(h.state.runs.get('run-running')).toMatchObject({
        status: 'failed',
        endedAt: NOW + 500,
        stopReason: null,
        error: 'execution_failed'
      })
      expect(h.startCalls.map((call) => call.runId)).toEqual(['run-queued'])
      expect(h.state.runs.get('run-queued')?.status).toBe('running')
    }
  )

  it.each([
    ['not_running', 'running'],
    ['not_running', 'started'],
    ['not_found', 'running'],
    ['not_found', 'started']
  ] as const)(
    'keeps execution active when stop reports %s and recheck confirms %s',
    async (stopStatus, recheckStatus) => {
      const schedule = quietSchedule()
      const h = createHarness({
        now: NOW,
        schedules: [schedule],
        runs: [
          makeRun({
            id: 'run-running',
            scheduleId: schedule.id,
            status: 'starting',
            scheduledFor: NOW,
            machineId: 'mac1'
          }),
          makeRun({
            id: 'run-queued',
            scheduleId: schedule.id,
            status: 'pending',
            scheduledFor: NOW + 1_000,
            queuedFromRunId: 'run-running'
          })
        ],
        recheckIntervalMs: 3_600_000,
        stop: () => ({ status: stopStatus }),
        recheck: () => ({
          status: recheckStatus,
          startedAt: NOW - 100,
          sessionKey: 'sess-confirmed',
          executionRunId: 'exec-confirmed'
        })
      })

      const result = await h.core.stopRun({ runId: 'run-running', reason: 'cancel please' })
      expect(result).toMatchObject({
        status: 'running',
        startedAt: NOW - 100,
        sessionKey: 'sess-confirmed',
        runId: 'exec-confirmed',
        stopReason: null,
        endedAt: null
      })
      expect(h.state.runs.get('run-queued')?.status).toBe('pending')
      expect(h.startCalls).toHaveLength(0)
      expect(notifications(h)).toHaveLength(0)
    }
  )

  it.each(['not_running', 'not_found'] as const)(
    'adopts confirmed terminal fields and stop reason when stop reports %s',
    async (stopStatus) => {
      const schedule = quietSchedule({ notification: { policy: 'always', channels: ['center'] } })
      const h = createHarness({
        now: NOW,
        schedules: [schedule],
        runs: [
          makeRun({
            id: 'run-running',
            scheduleId: schedule.id,
            status: 'running',
            scheduledFor: NOW,
            machineId: 'mac1',
            startedAt: NOW - 500,
            sessionKey: 'sess-old',
            runId: 'exec-old'
          }),
          makeRun({
            id: 'run-queued',
            scheduleId: schedule.id,
            status: 'pending',
            scheduledFor: NOW + 1_000,
            queuedFromRunId: 'run-running'
          })
        ],
        recheckIntervalMs: 3_600_000,
        stop: () => ({ status: stopStatus }),
        recheck: () => ({
          status: 'stopped',
          startedAt: NOW - 400,
          endedAt: NOW - 5,
          sessionKey: 'sess-recheck',
          executionRunId: 'exec-recheck'
        })
      })

      const result = await h.core.stopRun({ runId: 'run-running', reason: 'cancel please' })
      expect(result).toMatchObject({
        status: 'stopped',
        stopReason: 'user',
        startedAt: NOW - 400,
        endedAt: NOW - 5,
        sessionKey: 'sess-recheck',
        runId: 'exec-recheck',
        error: null
      })
      expect(notifications(h)).toHaveLength(1)
      expect(notifications(h)[0]?.severity).toBe('warning')
      expect(h.state.runs.get('run-queued')?.status).toBe('running')
      expect(h.startCalls.map((call) => call.runId)).toEqual(['run-queued'])
    }
  )

  it.each(['not_running', 'not_found'] as const)(
    'keeps stop-confirmed execution identity when recheck omits it after %s',
    async (stopStatus) => {
      const schedule = quietSchedule()
      const h = createHarness({
        now: NOW,
        schedules: [schedule],
        runs: [
          makeRun({
            id: 'run-running',
            scheduleId: schedule.id,
            status: 'running',
            scheduledFor: NOW,
            machineId: 'mac1',
            startedAt: NOW - 100
          })
        ],
        recheckIntervalMs: 3_600_000,
        stop: () => ({ status: stopStatus, sessionKey: 'sess-stop', executionRunId: 'exec-stop' }),
        recheck: () => ({ status: 'succeeded', endedAt: NOW + 5 })
      })

      const result = await h.core.stopRun({ runId: 'run-running', reason: 'cancel please' })
      expect(result).toMatchObject({
        status: 'succeeded',
        startedAt: NOW - 100,
        endedAt: NOW + 5,
        sessionKey: 'sess-stop',
        runId: 'exec-stop',
        stopReason: null,
        error: null
      })
    }
  )

  it.each(['not_running', 'not_found'] as const)(
    'marks unresolved runs unknown across a full schedule stop when stop reports %s',
    async (stopStatus) => {
      const schedule = quietSchedule({ state: 'paused', nextRunAt: null })
      const h = createHarness({
        now: NOW,
        schedules: [schedule],
        runs: [
          makeRun({
            id: 'run-running',
            scheduleId: schedule.id,
            status: 'running',
            scheduledFor: NOW,
            machineId: 'mac1'
          }),
          makeRun({
            id: 'run-starting',
            scheduleId: schedule.id,
            status: 'starting',
            scheduledFor: NOW + 1_000,
            machineId: 'mac1'
          }),
          makeRun({
            id: 'run-pending',
            scheduleId: schedule.id,
            status: 'pending',
            scheduledFor: NOW + 2_000,
            queuedFromRunId: 'run-running'
          })
        ],
        recheckIntervalMs: 3_600_000,
        stop: () => ({ status: stopStatus }),
        recheck: (run) =>
          run.id === 'run-running'
            ? ({ status: 'not_started', reason: 'execution_not_found' } as const)
            : ({ status: 'unknown', reason: 'execution_lost' } as const)
      })

      const stopped = await h.core.stopScheduleRuns('sched-1', 'schedule_paused', 'paused by user')
      expect(stopped.map((run) => run.id).sort()).toEqual(['run-pending', 'run-running', 'run-starting'])
      expect(h.state.runs.get('run-running')).toMatchObject({
        status: 'unknown',
        error: 'execution_not_found',
        stopReason: null
      })
      expect(h.state.runs.get('run-starting')).toMatchObject({
        status: 'unknown',
        error: 'execution_lost',
        stopReason: null
      })
      expect(h.state.runs.get('run-pending')).toMatchObject({ status: 'stopped', stopReason: 'schedule_paused' })
      expect(h.stopCalls.map((call) => call.run.id).sort()).toEqual(['run-running', 'run-starting'])
      expect(h.startCalls).toHaveLength(0)

      h.setRecheck((run) =>
        run.id === 'run-running'
          ? { status: 'succeeded', endedAt: NOW + 10 }
          : { status: 'stopped', endedAt: NOW + 20 }
      )
      await h.core.recheck()
      expect(h.state.runs.get('run-running')).toMatchObject({
        status: 'succeeded',
        endedAt: NOW + 10,
        stopReason: null
      })
      expect(h.state.runs.get('run-starting')).toMatchObject({
        status: 'stopped',
        endedAt: NOW + 20,
        stopReason: null
      })
    }
  )

  it('keeps the occurrence unresolved and skips overlap while the stopped run is unknown', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule({ overlap: 'skip' })],
      recheckIntervalMs: 3_600_000,
      stop: () => ({ status: 'not_running' }),
      recheck: () => ({ status: 'unknown', reason: 'execution_unknown' })
    })
    await h.core.tick()
    const first = runs(h)[0]
    expect(first.status).toBe('running')

    const result = await h.core.stopRun({ runId: first.id, reason: 'cancel please' })
    expect(result.status).toBe('unknown')

    h.advance(60_000)
    await h.core.tick()
    expect(h.startCalls).toHaveLength(1)
    expect(runs(h).filter((run) => run.scheduledFor === NOW)).toHaveLength(1)
    expect(h.state.runs.get(first.id)?.status).toBe('unknown')
    const overlap = runs(h).find((run) => run.scheduledFor === NOW + 60_000)
    expect(overlap?.status).toBe('skipped')
  })

  it('clears endedAt and error when an unknown run rechecks as running', async () => {
    const schedule = quietSchedule()
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [makeRun({ id: 'run-1', scheduleId: schedule.id, status: 'running', machineId: 'mac1', startedAt: NOW - 500 })],
      recheckIntervalMs: 3_600_000,
      recheck: () => ({ status: 'unknown', reason: 'execution_unknown' })
    })
    await h.core.recheck()
    expect(h.state.runs.get('run-1')).toMatchObject({
      status: 'unknown',
      startedAt: NOW - 500,
      endedAt: NOW,
      error: 'execution_unknown'
    })
    expect(notifications(h)).toHaveLength(1)

    h.setRecheck(() => ({ status: 'running', startedAt: NOW - 500 }))
    await h.core.recheck()
    expect(h.state.runs.get('run-1')).toMatchObject({
      status: 'running',
      startedAt: NOW - 500,
      endedAt: null,
      error: null
    })
    expect(notifications(h)).toHaveLength(1)
    expect(h.delivered).toHaveLength(1)
  })

  it('keeps known execution identity when recheck reports null or omitted identity', async () => {
    const schedule = quietSchedule()
    let calls = 0
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [
        makeRun({
          id: 'run-1',
          scheduleId: schedule.id,
          status: 'running',
          machineId: 'mac1',
          startedAt: NOW - 500,
          sessionKey: 'sess-1',
          runId: 'exec-1'
        })
      ],
      recheckIntervalMs: 3_600_000,
      recheck: () => {
        calls += 1
        return calls === 1
          ? { status: 'running', sessionKey: null, executionRunId: null }
          : { status: 'running' }
      }
    })
    await h.core.recheck()
    await h.core.recheck()
    expect(h.state.runs.get('run-1')).toMatchObject({
      status: 'running',
      startedAt: NOW - 500,
      endedAt: null,
      error: null,
      sessionKey: 'sess-1',
      runId: 'exec-1'
    })
    expect(h.state.updates).toHaveLength(0)
  })

  it.each(['unknown', 'not_started', 'throws'] as const)(
    'updates stop-confirmed identity on an unknown run when recheck reports %s',
    async (recheckCase) => {
      const schedule = quietSchedule()
      const h = createHarness({
        now: NOW,
        schedules: [schedule],
        runs: [
          makeRun({
            id: 'run-running',
            scheduleId: schedule.id,
            status: 'unknown',
            scheduledFor: NOW,
            machineId: 'mac1',
            startedAt: NOW - 500,
            endedAt: NOW - 100,
            error: 'execution_unknown',
            sessionKey: 'sess-old',
            runId: 'exec-old'
          }),
          makeRun({
            id: 'run-queued',
            scheduleId: schedule.id,
            status: 'pending',
            scheduledFor: NOW + 1_000,
            queuedFromRunId: 'run-running'
          })
        ],
        recheckIntervalMs: 3_600_000,
        stop: () => ({ status: 'not_running', sessionKey: 'sess-new', executionRunId: 'exec-new' }),
        recheck: () => {
          if (recheckCase === 'throws') throw new Error('peer unreachable')
          return recheckCase === 'not_started'
            ? { status: 'not_started' as const, reason: 'execution_not_found' }
            : { status: 'unknown' as const, reason: 'execution_lost' }
        }
      })

      const result = await h.core.stopRun({ runId: 'run-running', reason: 'cancel please' })
      expect(result).toMatchObject({
        status: 'unknown',
        startedAt: NOW - 500,
        endedAt: NOW - 100,
        sessionKey: 'sess-new',
        runId: 'exec-new',
        error: 'execution_unknown',
        stopReason: null
      })
      expect(h.state.runs.get('run-queued')?.status).toBe('pending')
      expect(h.startCalls).toHaveLength(0)
      expect(notifications(h)).toHaveLength(0)
      expect(h.delivered).toHaveLength(0)
      expect(h.state.updates).toHaveLength(1)

      h.setStop(() => ({ status: 'not_running', sessionKey: null, executionRunId: null }))
      const again = await h.core.stopRun({ runId: 'run-running', reason: 'cancel again' })
      expect(again).toMatchObject({
        status: 'unknown',
        sessionKey: 'sess-new',
        runId: 'exec-new',
        error: 'execution_unknown'
      })
      expect(h.state.updates).toHaveLength(1)
      expect(notifications(h)).toHaveLength(0)
    }
  )

  it('does not regress a terminal run when a recheck observes running during stop', async () => {
    const schedule = quietSchedule()
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [makeRun({ id: 'run-1', scheduleId: schedule.id, status: 'running', machineId: 'mac1', startedAt: NOW })],
      recheckIntervalMs: 3_600_000,
      recheck: () => ({ status: 'running', startedAt: NOW + 100 })
    })
    h.setStop(() => {
      const current = h.state.runs.get('run-1') as ScheduleRun
      h.state.runs.set('run-1', { ...current, status: 'succeeded', endedAt: NOW, error: null })
      return { status: 'not_running' }
    })

    const result = await h.core.stopRun({ runId: 'run-1' })
    expect(result).toMatchObject({ status: 'succeeded', endedAt: NOW, error: null })
    expect(h.state.updates).toHaveLength(0)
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

  it('keeps the run and queued successor active when launch.stop only accepts the request', async () => {
    const schedule = quietSchedule({ notification: { policy: 'always', channels: ['center'] } })
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [
        makeRun({
          id: 'run-running',
          scheduleId: schedule.id,
          status: 'running',
          scheduledFor: NOW,
          machineId: 'mac1',
          sessionKey: 'sess-1',
          runId: 'exec-1',
          startedAt: NOW
        }),
        makeRun({
          id: 'run-queued',
          scheduleId: schedule.id,
          status: 'pending',
          scheduledFor: NOW + 1_000,
          queuedFromRunId: 'run-running'
        })
      ],
      recheckIntervalMs: 3_600_000,
      stop: () => ({ status: 'accepted', reason: 'stop_requested', sessionKey: 'sess-1', executionRunId: 'exec-1' })
    })

    const result = await h.core.stopRun({ runId: 'run-running', reason: 'cancel please' })
    expect(result.status).toBe('running')
    expect(result.stopReason).toBe('user')
    expect(result.endedAt).toBeNull()
    expect(notifications(h)).toHaveLength(0)
    expect(h.delivered).toHaveLength(0)
    expect(h.state.runs.get('run-queued')?.status).toBe('pending')
    expect(h.startCalls).toHaveLength(0)

    h.setRecheck(() => ({ status: 'running' }))
    await h.core.recheck()
    expect(h.state.runs.get('run-running')?.status).toBe('running')
    expect(h.state.runs.get('run-running')?.stopReason).toBe('user')
    expect(h.state.runs.get('run-queued')?.status).toBe('pending')
    expect(notifications(h)).toHaveLength(0)
    expect(h.startCalls).toHaveLength(0)

    h.advance(500)
    h.setRecheck(() => ({ status: 'stopped', endedAt: NOW + 500 }))
    await h.core.recheck()
    expect(h.state.runs.get('run-running')).toMatchObject({ status: 'stopped', endedAt: NOW + 500, stopReason: 'user' })
    expect(notifications(h)).toHaveLength(1)
    expect(notifications(h)[0]?.severity).toBe('warning')
    expect(h.state.runs.get('run-queued')?.status).toBe('running')
    expect(h.startCalls).toHaveLength(1)
  })

  it('retains the accepted stop reason across a restart when recheck observes stopped', async () => {
    const schedule = quietSchedule()
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [makeRun({
        id: 'run-1',
        scheduleId: schedule.id,
        status: 'running',
        machineId: 'mac1',
        sessionKey: 'sess-1',
        runId: 'exec-1',
        startedAt: NOW
      })],
      recheckIntervalMs: 3_600_000,
      stop: () => ({ status: 'accepted', reason: 'stop_requested', sessionKey: 'sess-1', executionRunId: 'exec-1' })
    })
    await h.core.stopRun({ runId: 'run-1', reason: 'cancel please' })
    expect(h.state.runs.get('run-1')).toMatchObject({ status: 'running', stopReason: 'user', endedAt: null })

    h.advance(100)
    h.setRecheck(() => ({ status: 'stopped', endedAt: NOW + 100 }))
    const restarted = createFleetSchedulerCore(h.deps)
    await restarted.recover()
    expect(h.state.runs.get('run-1')).toMatchObject({
      status: 'stopped',
      stopReason: 'user',
      endedAt: NOW + 100
    })
  })

  it.each(['succeeded', 'failed'] as const)('does not keep an accepted stop reason when recheck resolves %s', async (status) => {
    const schedule = quietSchedule()
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [makeRun({
        id: 'run-1',
        scheduleId: schedule.id,
        status: 'running',
        machineId: 'mac1',
        sessionKey: 'sess-1',
        runId: 'exec-1',
        startedAt: NOW
      })],
      recheckIntervalMs: 3_600_000,
      stop: () => ({ status: 'accepted', reason: 'stop_requested', sessionKey: 'sess-1', executionRunId: 'exec-1' })
    })
    await h.core.stopRun({ runId: 'run-1', reason: 'cancel please' })
    expect(h.state.runs.get('run-1')?.stopReason).toBe('user')

    h.advance(200)
    h.setRecheck(() => ({ status, endedAt: NOW + 200, ...(status === 'failed' ? { reason: 'execution_failed' } : {}) }))
    const restarted = createFleetSchedulerCore(h.deps)
    await restarted.recover()
    expect(h.state.runs.get('run-1')).toMatchObject({ status, stopReason: null })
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

  it('always policy delivers the terminal outcome after an unknown alert once', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule({ notification: { policy: 'always', channels: ['center'] } })],
      recheckIntervalMs: 3_600_000
    })
    await h.core.tick()
    h.setRecheck(() => ({ status: 'unknown', reason: 'execution_unknown' }))
    await h.core.recheck()
    expect(notifications(h)).toHaveLength(1)
    expect(notifications(h)[0]).toMatchObject({
      severity: 'failure',
      title: 'Schedule "test schedule" unknown'
    })

    h.setRecheck(() => ({ status: 'succeeded', endedAt: NOW }))
    await h.core.recheck()
    expect(notifications(h)).toHaveLength(2)
    const finalNotification = notifications(h).find(
      (notification) => notification.title === 'Schedule "test schedule" succeeded'
    )
    expect(finalNotification?.severity).toBe('success')
    expect(finalNotification?.body).toContain('status=succeeded')
    expect(h.delivered).toHaveLength(2)
    expect(h.delivered[1]).toEqual(finalNotification)

    await h.core.recheck()
    expect(notifications(h)).toHaveLength(2)
    expect(h.delivered).toHaveLength(2)
  })

  it('failure policy delivers a success correction when an unknown run resolves to succeeded', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule({ notification: { policy: 'failure', channels: ['center'] } })],
      recheckIntervalMs: 3_600_000
    })
    await h.core.tick()
    h.setRecheck(() => ({ status: 'unknown', reason: 'execution_unknown' }))
    await h.core.recheck()
    expect(notifications(h)).toHaveLength(1)
    expect(notifications(h)[0].severity).toBe('failure')

    h.setRecheck(() => ({ status: 'succeeded', endedAt: NOW }))
    await h.core.recheck()
    expect(notifications(h)).toHaveLength(2)
    const finalNotification = notifications(h).find(
      (notification) => notification.title === 'Schedule "test schedule" succeeded'
    )
    expect(finalNotification?.severity).toBe('success')
    expect(finalNotification?.body).toContain('status=succeeded')
    expect(h.delivered).toHaveLength(2)
    expect(h.delivered[1]).toEqual(finalNotification)

    await h.core.recheck()
    expect(notifications(h)).toHaveLength(2)
    expect(h.delivered).toHaveLength(2)
  })

  it('failure policy corrects a prior unknown alert after an intermediate running recheck', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule({ notification: { policy: 'failure', channels: ['center'] } })],
      recheckIntervalMs: 3_600_000
    })
    await h.core.tick()
    const runId = runs(h)[0].id
    h.setRecheck(() => ({ status: 'unknown', reason: 'execution_unknown' }))
    await h.core.recheck()
    expect(notifications(h)).toHaveLength(1)
    expect(notifications(h)[0].title).toBe('Schedule "test schedule" unknown')

    h.setRecheck(() => ({ status: 'running', startedAt: NOW - 1_000 }))
    await h.core.recheck()
    expect((h.state.runs.get(runId) as ScheduleRun).status).toBe('running')
    expect(notifications(h)).toHaveLength(1)
    expect(h.delivered).toHaveLength(1)

    h.setRecheck(() => ({ status: 'succeeded', endedAt: NOW }))
    await h.core.recheck()
    expect(notifications(h)).toHaveLength(2)
    const finalNotification = notifications(h).find(
      (notification) => notification.title === 'Schedule "test schedule" succeeded'
    )
    expect(finalNotification?.severity).toBe('success')
    expect(finalNotification?.body).toContain('status=succeeded')
    expect(h.delivered).toHaveLength(2)
    expect(h.delivered[1]).toEqual(finalNotification)

    await h.core.recheck()
    expect(notifications(h)).toHaveLength(2)
    expect(h.delivered).toHaveLength(2)
  })

  it('failure policy corrects a persisted unknown alert after restart and an intermediate running recheck', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule({ notification: { policy: 'failure', channels: ['center'] } })],
      recheckIntervalMs: 3_600_000
    })
    await h.core.tick()
    const runId = runs(h)[0].id
    h.setRecheck(() => ({ status: 'unknown', reason: 'execution_unknown' }))
    await h.core.recheck()
    expect(notifications(h)).toHaveLength(1)

    const rebuilt = createFleetSchedulerCore(h.deps)
    h.setRecheck(() => ({ status: 'running', startedAt: NOW - 1_000 }))
    await rebuilt.recover()
    expect((h.state.runs.get(runId) as ScheduleRun).status).toBe('running')
    expect(notifications(h)).toHaveLength(1)

    h.setRecheck(() => ({ status: 'succeeded', endedAt: NOW }))
    await rebuilt.recheck()
    expect(notifications(h)).toHaveLength(2)
    const finalNotification = notifications(h).find(
      (notification) => notification.title === 'Schedule "test schedule" succeeded'
    )
    expect(finalNotification?.severity).toBe('success')
    expect(finalNotification?.body).toContain('status=succeeded')
    expect(h.delivered).toHaveLength(2)
    expect(h.delivered[1]).toEqual(finalNotification)

    await rebuilt.recheck()
    expect(notifications(h)).toHaveLength(2)
    expect(h.delivered).toHaveLength(2)
  })

  it('failure policy corrects a legacy unknown alert once even after the schedule was renamed', async () => {
    const schedule = quietSchedule({ name: 'renamed schedule', notification: { policy: 'failure', channels: ['center'] } })
    const run = makeRun({ id: 'run-legacy', scheduleId: schedule.id, status: 'unknown', error: 'execution_unknown' })
    const legacy = legacyNotificationFor(run, schedule, 'unknown', 'old schedule name')
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [run],
      recheckIntervalMs: 3_600_000
    })
    h.state.notifications.set(legacy.id, legacy)
    h.setRecheck(() => ({ status: 'succeeded', endedAt: NOW }))
    const rebuilt = createFleetSchedulerCore(h.deps)
    await rebuilt.recover()
    expect(notifications(h)).toHaveLength(2)
    const correction = notifications(h).find((notification) => notification.id === notificationIdFor(run.id, 'schedule_run', 'succeeded'))
    expect(correction?.severity).toBe('success')
    expect(correction?.title).toBe('Schedule "renamed schedule" succeeded')
    expect(correction?.body).toContain('status=succeeded')
    expect(h.delivered).toEqual([correction])

    await rebuilt.recover()
    expect(notifications(h)).toHaveLength(2)
    expect(h.delivered).toHaveLength(1)
  })

  it('failure policy does not resend a legacy unknown alert on restart', async () => {
    const schedule = quietSchedule({ notification: { policy: 'failure', channels: ['center'] } })
    const run = makeRun({ id: 'run-legacy-running', scheduleId: schedule.id, status: 'starting' })
    const legacy = legacyNotificationFor(run, schedule, 'unknown')
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [run],
      recheckIntervalMs: 3_600_000
    })
    h.state.notifications.set(legacy.id, legacy)
    h.setRecheck(() => ({ status: 'unknown', reason: 'execution_unknown' }))
    const rebuilt = createFleetSchedulerCore(h.deps)
    await rebuilt.recover()
    expect((h.state.runs.get(run.id) as ScheduleRun).status).toBe('unknown')
    expect(notifications(h)).toHaveLength(1)
    expect(notifications(h)[0].id).toBe(legacy.id)
    expect(h.state.notifications.has(notificationIdFor(run.id, 'schedule_run', 'unknown'))).toBe(false)
    expect(h.delivered).toHaveLength(0)

    await rebuilt.recover()
    expect(notifications(h)).toHaveLength(1)
    expect(h.delivered).toHaveLength(0)
  })

  it('failure policy does not treat a legacy failed alert as a prior unknown alert', async () => {
    const schedule = quietSchedule({ notification: { policy: 'failure', channels: ['center'] } })
    const run = makeRun({ id: 'run-legacy-failed', scheduleId: schedule.id, status: 'unknown', error: 'execution_unknown' })
    const legacy = legacyNotificationFor(run, schedule, 'failed')
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [run],
      recheckIntervalMs: 3_600_000
    })
    h.state.notifications.set(legacy.id, legacy)
    h.setRecheck(() => ({ status: 'succeeded', endedAt: NOW }))
    const rebuilt = createFleetSchedulerCore(h.deps)
    await rebuilt.recover()
    expect((h.state.runs.get(run.id) as ScheduleRun).status).toBe('succeeded')
    expect(notifications(h)).toHaveLength(1)
    expect(notifications(h)[0].id).toBe(legacy.id)
    expect(h.delivered).toHaveLength(0)
  })

  it('exact new unknown alert id takes priority over an unrelated legacy alert', async () => {
    const schedule = quietSchedule({ notification: { policy: 'failure', channels: ['center'] } })
    const run = makeRun({ id: 'run-priority', scheduleId: schedule.id, status: 'unknown', error: 'execution_unknown' })
    const legacyFailed = legacyNotificationFor(run, schedule, 'failed')
    const newUnknown: FleetNotification = {
      ...legacyNotificationFor(run, schedule, 'unknown'),
      id: notificationIdFor(run.id, 'schedule_run', 'unknown')
    }
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [run],
      recheckIntervalMs: 3_600_000
    })
    h.state.notifications.set(legacyFailed.id, legacyFailed)
    h.state.notifications.set(newUnknown.id, newUnknown)
    h.setRecheck(() => ({ status: 'succeeded', endedAt: NOW }))
    const rebuilt = createFleetSchedulerCore(h.deps)
    await rebuilt.recover()
    expect(notifications(h)).toHaveLength(3)
    const correction = notifications(h).find((notification) => notification.id === notificationIdFor(run.id, 'schedule_run', 'succeeded'))
    expect(correction?.severity).toBe('success')
    expect(h.delivered).toEqual([correction])
  })

  it('failure policy does not fabricate a correction when no unknown alert was persisted', async () => {
    const schedule = quietSchedule({ notification: { policy: 'failure', channels: ['center'] } })
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [makeRun({ id: 'run-1', scheduleId: schedule.id, status: 'unknown', error: 'execution_unknown' })],
      recheckIntervalMs: 3_600_000
    })
    h.setRecheck(() => ({ status: 'running', startedAt: NOW - 1_000 }))
    await h.core.recover()
    expect(notifications(h)).toHaveLength(0)

    h.setRecheck(() => ({ status: 'succeeded', endedAt: NOW }))
    await h.core.recheck()
    expect((h.state.runs.get('run-1') as ScheduleRun).status).toBe('succeeded')
    expect(notifications(h)).toHaveLength(0)
    expect(h.delivered).toHaveLength(0)
  })

  it('failure policy delivers the failed notification when an unknown run resolves to failed', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule({ notification: { policy: 'failure', channels: ['center'] } })],
      recheckIntervalMs: 3_600_000
    })
    await h.core.tick()
    h.setRecheck(() => ({ status: 'unknown', reason: 'execution_unknown' }))
    await h.core.recheck()
    expect(notifications(h)).toHaveLength(1)

    h.setRecheck(() => ({ status: 'failed', endedAt: NOW, reason: 'boom' }))
    await h.core.recheck()
    expect(notifications(h)).toHaveLength(2)
    const finalNotification = notifications(h).find(
      (notification) => notification.title === 'Schedule "test schedule" failed'
    )
    expect(finalNotification?.severity).toBe('failure')
    expect(finalNotification?.body).toContain('status=failed')
    expect(finalNotification?.body).toContain('error=boom')
    expect(h.delivered).toHaveLength(2)
    expect(h.delivered[1]).toEqual(finalNotification)
  })

  it('keeps agent and never policies unchanged when an unknown run resolves', async () => {
    const agent = createHarness({
      now: NOW,
      schedules: [dueSchedule({ notification: { policy: 'agent', channels: ['desktop'] } })],
      recheckIntervalMs: 3_600_000
    })
    await agent.core.tick()
    agent.setRecheck(() => ({ status: 'unknown', reason: 'execution_unknown' }))
    await agent.core.recheck()
    agent.setRecheck(() => ({ status: 'succeeded', endedAt: NOW }))
    await agent.core.recheck()
    expect(notifications(agent)).toHaveLength(0)
    expect(agent.delivered).toHaveLength(0)
    const run = runs(agent)[0]
    const first = await agent.core.notifyFromRun(run.id, { body: 'agent summary' })
    expect(first?.kind).toBe('agent')
    expect(agent.delivered).toHaveLength(1)
    const again = await agent.core.notifyFromRun(run.id, { body: 'second summary' })
    expect(again?.id).toBe(first?.id)
    expect(again?.body).toBe('agent summary')
    expect(agent.delivered).toHaveLength(1)

    const never = createHarness({
      now: NOW,
      schedules: [dueSchedule({ notification: { policy: 'never', channels: [] } })],
      recheckIntervalMs: 3_600_000
    })
    await never.core.tick()
    never.setRecheck(() => ({ status: 'unknown', reason: 'execution_unknown' }))
    await never.core.recheck()
    never.setRecheck(() => ({ status: 'succeeded', endedAt: NOW }))
    await never.core.recheck()
    expect(notifications(never)).toHaveLength(0)
    expect(never.delivered).toHaveLength(0)
    expect(await never.core.notifyFromRun(runs(never)[0].id, { body: 'hidden' })).toBeNull()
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

  it.each([
    ['always', 'running'],
    ['always', 'succeeded'],
    ['always', 'failed'],
    ['always', 'unknown'],
    ['failure', 'running'],
    ['failure', 'failed'],
    ['failure', 'unknown']
  ] as const)('%s policy rejects the agent notification for a %s run', async (policy, status) => {
    const schedule = quietSchedule({ notification: { policy, channels: ['center'] } })
    const run = makeRun({
      id: 'run-1',
      scheduleId: schedule.id,
      status,
      machineId: status === 'running' ? 'mac1' : null
    })
    const h = createHarness({ now: NOW, schedules: [schedule], runs: [run], recheckIntervalMs: 3_600_000 })
    const agentNotifications = notifications(h).filter((notification) => notification.kind === 'agent')
    expect(agentNotifications).toHaveLength(0)
    expect(await h.core.notifyFromRun(run.id, { body: 'hidden' })).toBeNull()
    expect(notifications(h).filter((notification) => notification.kind === 'agent')).toHaveLength(0)
    expect(h.delivered.filter((notification) => notification.kind === 'agent')).toHaveLength(0)
  })

  it.each(['running', 'succeeded', 'failed', 'unknown'] as const)('agent policy allows the agent notification for a %s run', async (status) => {
    const schedule = quietSchedule({ notification: { policy: 'agent', channels: ['desktop'] } })
    const run = makeRun({
      id: 'run-1',
      scheduleId: schedule.id,
      status,
      machineId: status === 'running' ? 'mac1' : null
    })
    const h = createHarness({ now: NOW, schedules: [schedule], runs: [run], recheckIntervalMs: 3_600_000 })
    expect(await h.core.notifyFromRun(run.id, { body: 'note' })).toMatchObject({ kind: 'agent' })
    expect(h.delivered).toHaveLength(1)
  })

  it('returns null for an unknown run id', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule({ notification: { policy: 'always', channels: ['center'] } })]
    })
    expect(await h.core.notifyFromRun('missing', { body: 'x' })).toBeNull()
  })

  it('finds an old execution by exact id beyond the first 1000 listed runs', async () => {
    const schedule = quietSchedule({ notification: { policy: 'agent', channels: ['desktop'] } })
    const target = makeRun({
      id: 'run-old',
      scheduleId: schedule.id,
      status: 'succeeded',
      scheduledFor: NOW,
      sessionKey: 'sess-old',
      runId: 'exec-old'
    })
    const newer = Array.from({ length: 1_000 }, (_, index) =>
      makeRun({
        id: `run-new-${index}`,
        scheduleId: schedule.id,
        status: 'succeeded',
        scheduledFor: NOW + 1_000 + index,
        createdAt: NOW + index
      })
    )
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [target, ...newer],
      recheckIntervalMs: 3_600_000
    })

    const notification = await h.core.notifyFromRun('exec-old', { body: 'old execution finished' })
    expect(notification).toMatchObject({
      kind: 'agent',
      runId: 'run-old',
      scheduleId: schedule.id,
      sessionKey: 'sess-old',
      body: 'old execution finished'
    })
    expect(notifications(h)).toHaveLength(1)
    expect(h.delivered).toHaveLength(1)
    expect(await h.core.notifyFromRun('exec-missing', { body: 'x' })).toBeNull()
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
