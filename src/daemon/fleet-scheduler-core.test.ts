import { describe, expect, it, vi } from 'vitest'
import type { FleetNotification, Schedule, ScheduleRun } from '../shared/fleet'
import { nextOccurrence, previousOccurrence } from '../shared/fleet-clock'
import { createFleetSchedulerCore } from './fleet-scheduler-core'
import { createHarness, makeSchedule, type SchedulerHarness } from './fleet-scheduler-test-harness'

const NOW = 1_700_000_060_000
const NEXT = 1_700_000_120_000

function dueSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return makeSchedule({ id: 'sched-1', nextRunAt: NOW, ...overrides })
}

function runs(h: SchedulerHarness): ScheduleRun[] {
  return [...h.state.runs.values()]
}

function notifications(h: SchedulerHarness): FleetNotification[] {
  return [...h.state.notifications.values()]
}

describe('fleet scheduler startup and timer recovery', () => {
  it.each(['listRuns', 'listSchedules'] as const)('reports a failed %s startup and allows one immediate retry', async (method) => {
    const h = createHarness({ now: NOW, schedules: [dueSchedule()] })
    vi.spyOn(h.deps.store, method).mockImplementationOnce(() => { throw new Error('busy') })
    const starts = await Promise.allSettled([h.core.start(), h.core.start()])
    expect(starts.map((entry) => entry.status)).toEqual(['rejected', 'rejected'])
    expect(h.startCalls).toHaveLength(0)
    const [retry] = h.timers.filter((entry) => !entry.cleared)
    expect(retry.delayMs).toBeGreaterThan(0)
    await h.core.start()
    expect(h.startCalls).toHaveLength(1)
    expect(retry.cleared).toBe(true)
    expect(h.timers.filter((entry) => !entry.cleared)).toHaveLength(1)
    await h.core.stop()
  })

  it('cancels a pending start and a scheduled recovery before either can dispatch', async () => {
    const h = createHarness({ now: NOW, schedules: [dueSchedule()] })
    await Promise.all([h.core.start(), h.core.stop()])
    expect(h.startCalls).toHaveLength(0)
    expect(h.timers.filter((entry) => !entry.cleared)).toHaveLength(0)
    vi.spyOn(h.deps.store, 'listRuns').mockImplementationOnce(() => { throw new Error('busy') })
    await expect(h.core.start()).rejects.toThrow('busy')
    await h.core.stop()
    await h.fireTimer()
    expect(h.startCalls).toHaveLength(0)
    expect(h.timers.filter((entry) => !entry.cleared)).toHaveLength(0)
  })

  it.each(['ready', 'offline'] as const)('keeps the pending occurrence when shutdown interrupts %s machine selection', async outcome => {
    const first = dueSchedule({ trigger: { kind: 'once', at: NOW } })
    const second = dueSchedule({ id: 'sched-2' })
    const h = createHarness({ now: NOW, schedules: [first, second] })
    vi.spyOn(h.deps.store, 'listRuns').mockImplementationOnce(() => { throw new Error('busy') })
    await expect(h.core.start()).rejects.toThrow('busy')
    const select = h.deps.machines.select
    let resume!: () => void
    const gate = new Promise<void>(resolve => { resume = resolve })
    vi.spyOn(h.deps.machines, 'select').mockImplementationOnce(async request => {
      await gate
      if (outcome === 'offline') throw new Error('offline')
      return select(request)
    })
    await h.fireTimer()
    expect(h.deps.machines.select).toHaveBeenCalledTimes(1)
    const stopped = h.core.stop()
    resume()
    await stopped
    expect(h.startCalls).toHaveLength(0)
    expect(h.deps.machines.select).toHaveBeenCalledTimes(1)
    expect(runs(h)).toEqual([expect.objectContaining({ scheduleId: first.id, status: 'pending' })])
    expect(h.state.schedules.get(first.id)).toEqual(first)
    expect(h.state.schedules.get(second.id)).toEqual(second)
    expect(h.timers.filter(entry => !entry.cleared)).toHaveLength(0)
    const [pending] = runs(h)
    const restarted = createFleetSchedulerCore(h.deps)
    await restarted.start()
    expect(h.startCalls.map(call => call.scheduleId).sort()).toEqual([first.id, second.id])
    expect(h.startCalls[0]).toMatchObject({ runId: pending.id, scheduleRevision: first.revision })
    expect(h.state.schedules.get(first.id)?.state).toBe('completed')
    await restarted.stop()
  })

  it.each(['not_started', 'started', 'unknown'] as const)('retains the %s receipt without starting a fallback on shutdown', async status => {
    const h = createHarness({
      now: NOW, schedules: [dueSchedule()],
      attempts: ['mac1', 'mac2'].map(machineId => ({
        machineId, model: { provider: 'claude', model: 'sonnet' }, path: '/work', reason: 'auto'
      }))
    })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let entered!: () => void
    const attempted = new Promise<void>(resolve => { entered = resolve })
    h.setStart(async () => {
      entered()
      await gate
      return status === 'started' ? { status, sessionKey: 'live', executionRunId: 'native' } : { status, reason: 'offline' }
    })
    const starting = h.core.start()
    await attempted
    const stopped = h.core.stop()
    release()
    await Promise.all([starting, stopped])
    expect(h.startCalls.map(call => call.machineId)).toEqual(['mac1'])
    expect(runs(h)[0]).toMatchObject(status === 'started'
      ? { status: 'running', sessionKey: 'live', runId: 'native' }
      : { status: status === 'not_started' ? 'failed' : 'unknown', error: 'offline' })
    expect(h.timers.filter(entry => !entry.cleared)).toHaveLength(0)
  })

  it('persists a success received during shutdown but waits until restart to launch its dependent', async () => {
    const h = createHarness({ now: NOW, schedules: [
      dueSchedule({ id: 'parent' }),
      dueSchedule({ id: 'child', dependsOn: ['parent'], nextRunAt: NEXT })
    ] })
    let stopped: Promise<void> | undefined
    h.setStart(({ scheduleId }) => {
      if (scheduleId === 'parent') stopped = h.core.stop()
      return { status: 'succeeded', endedAt: NOW }
    })
    await h.core.start()
    await stopped
    expect(h.startCalls.map(call => call.scheduleId)).toEqual(['parent'])
    expect(runs(h)[0].status).toBe('succeeded')
    const restarted = createFleetSchedulerCore(h.deps)
    await restarted.start()
    await restarted.tick()
    expect(h.startCalls.map(call => call.scheduleId)).toEqual(['parent', 'child'])
    expect(h.startCalls[1].trigger).toBe('dependency')
    await restarted.stop()
  })

  it('backs off when rearming fails after dispatch and never sends the same occurrence twice', async () => {
    const h = createHarness({
      now: NOW, claimRetryDelayMs: 700, recheckIntervalMs: 5_000,
      schedules: [dueSchedule({ nextRunAt: NEXT })]
    })
    h.setStart(({ runId, scheduledFor }) => {
      if (scheduledFor === NEXT) {
        vi.spyOn(h.deps.store, 'listSchedules').mockImplementationOnce(() => { throw new Error('busy') })
      }
      return { status: 'started', sessionKey: `sess-${runId}`, executionRunId: `exec-${runId}` }
    })
    await h.core.start()
    h.setNow(NEXT)
    await h.fireTimer()
    expect(h.startCalls).toHaveLength(1)
    expect(h.errors.map(({ error }) => error)).toContainEqual(new Error('busy'))
    expect(h.timers.filter((entry) => !entry.cleared).map((entry) => entry.delayMs)).toEqual([700])
    h.advance(700)
    await h.fireTimer()
    expect(h.startCalls).toHaveLength(1)
    expect(h.timers.filter((entry) => !entry.cleared)).toHaveLength(1)
    h.setNow(NEXT + 60_000)
    h.setRecheck(() => ({ status: 'succeeded' }))
    await h.fireTimer()
    expect(h.startCalls.map((call) => call.scheduledFor)).toEqual([NEXT, NEXT + 60_000])
    expect(h.errors).toHaveLength(1)
    await h.core.stop()
  })
})

describe('fleet scheduler tick', () => {
  it('dispatches a due occurrence on time and advances nextRunAt', async () => {
    const h = createHarness({ now: NOW, schedules: [dueSchedule()] })
    await h.core.tick()
    const all = runs(h)
    expect(all).toHaveLength(1)
    const run = all[0]
    expect(run.id.startsWith('occ_')).toBe(true)
    expect(run.trigger).toBe('scheduled')
    expect(run.status).toBe('running')
    expect(run.scheduledFor).toBe(NOW)
    expect(run.machineId).toBe('mac1')
    expect(run.machineReason).toBe('auto')
    expect(run.model).toEqual({ provider: 'claude', model: 'sonnet' })
    expect(run.sessionKey).toBe(`sess-${run.id}`)
    expect(run.runId).toBe(`exec-${run.id}`)
    expect(run.startedAt).toBe(NOW)
    expect(h.startCalls).toHaveLength(1)
    expect(h.startCalls[0].runId).toBe(run.id)
    expect(h.startCalls[0].origin).toEqual({ kind: 'schedule', scheduleId: 'sched-1', runId: run.id })
    const schedule = h.state.schedules.get('sched-1') as Schedule
    expect(schedule.nextRunAt).toBe(NEXT)
    expect(schedule.state).toBe('active')
  })

  it('does nothing before nextRunAt', async () => {
    const h = createHarness({ now: NOW - 1, schedules: [dueSchedule()] })
    await h.core.tick()
    expect(runs(h)).toHaveLength(0)
    expect(h.startCalls).toHaveLength(0)
  })

  it('completes a once schedule after its occurrence is dispatched', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule({ trigger: { kind: 'once', at: NOW } })]
    })
    await h.core.tick()
    const schedule = h.state.schedules.get('sched-1') as Schedule
    expect(schedule.state).toBe('completed')
    expect(schedule.nextRunAt).toBeNull()
    expect(runs(h)[0].status).toBe('running')
  })

  it('fails a missed occurrence without catch-up and advances past now', async () => {
    const lateNow = NOW + 5_000
    const h = createHarness({ now: lateNow, lateToleranceMs: 1_000, schedules: [dueSchedule()] })
    await h.core.tick()
    expect(h.startCalls).toHaveLength(0)
    const run = runs(h)[0]
    expect(run.status).toBe('failed')
    expect(run.scheduledFor).toBe(NOW)
    expect(run.error).toBe('missed_occurrence:5000ms_late')
    expect(run.endedAt).toBe(lateNow)
    expect(run.startedAt).toBeNull()
    const schedule = h.state.schedules.get('sched-1') as Schedule
    expect(schedule.nextRunAt).toBe(NEXT)
    expect(schedule.state).toBe('active')
    expect(notifications(h)).toHaveLength(1)
    expect(h.delivered).toHaveLength(1)
    expect(h.delivered[0].kind).toBe('schedule_run')
    expect(h.delivered[0].severity).toBe('failure')
  })

  it.each(['interval', 'cron'] as const)('preserves the %s slot due exactly on wake, without replaying expired slots', async (kind) => {
    const first = Date.UTC(2026, 11, 27, 8)
    const wake = first + 3_600_000
    const trigger: Schedule['trigger'] = kind === 'cron'
      ? { kind, expression: '* * * * *', timezone: 'UTC' }
      : { kind, everyMs: 60_000, anchorAt: first }
    const h = createHarness({ now: wake, schedules: [dueSchedule({ trigger, nextRunAt: first })] })
    Object.assign(h.clock, { nextOccurrence, previousOccurrence })
    await h.core.tick()
    expect(runs(h)).toMatchObject([{ scheduledFor: first, status: 'failed' }])
    expect(h.state.schedules.get('sched-1')?.nextRunAt).toBe(wake)

    await h.core.tick()
    await h.core.tick()
    expect(runs(h)).toMatchObject([{ scheduledFor: first }, { scheduledFor: wake, status: 'running' }])
    expect(h.startCalls).toHaveLength(1)
    expect(h.state.schedules.get('sched-1')?.nextRunAt).toBe(wake + 60_000)
  })

  it('completes a missed once schedule and records the failure', async () => {
    const lateNow = NOW + 5_000
    const h = createHarness({
      now: lateNow,
      lateToleranceMs: 1_000,
      schedules: [dueSchedule({ trigger: { kind: 'once', at: NOW } })]
    })
    await h.core.tick()
    expect(runs(h)[0].status).toBe('failed')
    const schedule = h.state.schedules.get('sched-1') as Schedule
    expect(schedule.state).toBe('completed')
    expect(schedule.nextRunAt).toBeNull()
  })

  it('preserves a trigger edit made while a due occurrence is starting', async () => {
    const h = createHarness({ now: NOW, schedules: [dueSchedule()] })
    const editedNext = NOW + 3_600_000
    h.setStart((request) => {
      const current = h.state.schedules.get('sched-1') as Schedule
      h.state.schedules.set('sched-1', {
        ...current,
        revision: current.revision + 1,
        trigger: { kind: 'interval', everyMs: 3_600_000, anchorAt: current.createdAt },
        nextRunAt: editedNext,
        updatedAt: NOW
      })
      return { status: 'started', sessionKey: `sess-${request.runId}`, executionRunId: `exec-${request.runId}` }
    })
    await h.core.tick()
    expect(runs(h)[0].status).toBe('running')
    const schedule = h.state.schedules.get('sched-1') as Schedule
    expect(schedule.nextRunAt).toBe(editedNext)
    expect(schedule.revision).toBe(2)
  })

  it('does not complete a once schedule re-enabled while its occurrence is starting', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule({ trigger: { kind: 'once', at: NOW } })]
    })
    const resumedNext = NOW + 60_000
    h.setStart((request) => {
      const current = h.state.schedules.get('sched-1') as Schedule
      h.state.schedules.set('sched-1', {
        ...current,
        revision: current.revision + 2,
        state: 'active',
        trigger: { kind: 'interval', everyMs: 60_000, anchorAt: current.createdAt },
        nextRunAt: resumedNext,
        updatedAt: NOW
      })
      return { status: 'started', sessionKey: `sess-${request.runId}`, executionRunId: `exec-${request.runId}` }
    })
    await h.core.tick()
    expect(runs(h)[0].status).toBe('running')
    const schedule = h.state.schedules.get('sched-1') as Schedule
    expect(schedule.state).toBe('active')
    expect(schedule.nextRunAt).toBe(resumedNext)
    expect(schedule.revision).toBe(3)
  })

  it('retries with the fresh revision after an unrelated edit during start', async () => {
    const h = createHarness({ now: NOW, schedules: [dueSchedule()] })
    h.setStart((request) => {
      const current = h.state.schedules.get('sched-1') as Schedule
      h.state.schedules.set('sched-1', { ...current, revision: current.revision + 1, name: 'renamed' })
      return { status: 'started', sessionKey: `sess-${request.runId}`, executionRunId: `exec-${request.runId}` }
    })
    await h.core.tick()
    const schedule = h.state.schedules.get('sched-1') as Schedule
    expect(schedule.name).toBe('renamed')
    expect(schedule.nextRunAt).toBe(NEXT)
    expect(schedule.revision).toBe(3)
  })
})

describe('fleet scheduler launch failover', () => {
  it('switches machines only after not_started and falls back to the next model', async () => {
    const attempts = [
      { machineId: 'mac1', model: { provider: 'claude' as const, model: 'sonnet' }, path: '/work', reason: 'preferred' as const },
      { machineId: 'mac2', model: { provider: 'claude' as const, model: 'sonnet' }, path: '/work', reason: 'preferred' as const },
      { machineId: 'mac1', model: { provider: 'codex' as const, model: 'codex' }, path: '/work', reason: 'auto' as const }
    ]
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule()],
      attempts,
      start(request) {
        if (request.model.provider === 'claude') return { status: 'not_started', reason: 'machine_offline' }
        return { status: 'started', sessionKey: 'sess-codex', executionRunId: 'exec-codex' }
      }
    })
    await h.core.tick()
    expect(h.startCalls.map((call) => `${call.machineId}:${call.model.provider}`)).toEqual([
      'mac1:claude',
      'mac2:claude',
      'mac1:codex'
    ])
    const run = runs(h)[0]
    expect(run.status).toBe('running')
    expect(run.machineId).toBe('mac1')
    expect(run.model).toEqual({ provider: 'codex', model: 'codex' })
    expect(run.machineReason).toBe('auto')
    expect(run.startedAt).toBe(NOW)
  })

  it('fails without retry when every attempt is not_started', async () => {
    const attempts = [
      { machineId: 'mac1', model: { provider: 'claude' as const, model: 'sonnet' }, path: '/work', reason: 'auto' as const },
      { machineId: 'mac2', model: { provider: 'claude' as const, model: 'sonnet' }, path: '/work', reason: 'auto' as const }
    ]
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule()],
      attempts,
      start() {
        return { status: 'not_started', reason: 'workspace_unmountable' }
      }
    })
    await h.core.tick()
    expect(h.startCalls).toHaveLength(2)
    const run = runs(h)[0]
    expect(run.status).toBe('failed')
    expect(run.error).toBe('workspace_unmountable')
    expect(run.machineId).toBe('mac2')
    expect(run.endedAt).toBe(NOW)
    expect(h.delivered).toHaveLength(1)
    await h.core.tick()
    expect(h.startCalls).toHaveLength(2)
  })

  it('fails with no_available_machine when the machine plan has no attempts', async () => {
    const h = createHarness({ now: NOW, schedules: [dueSchedule()] })
    h.setMachinePlan(() => ({
      selection: null,
      rejected: [{ machineId: 'mac1', reason: 'offline' }],
      path: null,
      model: null,
      attempts: []
    }))
    await h.core.tick()
    expect(h.startCalls).toHaveLength(0)
    const run = runs(h)[0]
    expect(run.status).toBe('failed')
    expect(run.error).toBe('no_available_machine:mac1:offline')
    expect(h.delivered).toHaveLength(1)
  })

  it('marks launch uncertainty unknown and never switches machines or re-dispatches', async () => {
    const attempts = [
      { machineId: 'mac1', model: { provider: 'claude' as const, model: 'sonnet' }, path: '/work', reason: 'auto' as const },
      { machineId: 'mac2', model: { provider: 'claude' as const, model: 'sonnet' }, path: '/work', reason: 'auto' as const }
    ]
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule()],
      attempts,
      start() {
        return { status: 'unknown', reason: 'channel_closed' }
      }
    })
    await h.core.tick()
    expect(h.startCalls).toHaveLength(1)
    const run = runs(h)[0]
    expect(run.status).toBe('unknown')
    expect(run.error).toBe('channel_closed')
    expect(h.delivered).toHaveLength(1)
    await h.core.recover()
    expect(h.startCalls).toHaveLength(1)
  })

  it('treats a thrown start error as unknown', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule()],
      start() {
        throw new Error('socket reset')
      }
    })
    await h.core.tick()
    const run = runs(h)[0]
    expect(run.status).toBe('unknown')
    expect(run.error).toBe('launch_error:socket reset')
    expect(h.startCalls).toHaveLength(1)
  })
})
