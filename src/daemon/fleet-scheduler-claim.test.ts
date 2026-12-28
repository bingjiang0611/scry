import { describe, expect, it } from 'vitest'
import type { Schedule, ScheduleRun } from '../shared/fleet'
import { createHarness, makeSchedule } from './fleet-scheduler-test-harness'

const NOW = 1_700_000_060_000
const NEXT = 1_700_000_120_000

function dueSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return makeSchedule({ id: 'sched-1', nextRunAt: NOW, ...overrides })
}

function runs(h: ReturnType<typeof createHarness>): ScheduleRun[] {
  return [...h.state.runs.values()]
}

function runFixture(overrides: Partial<ScheduleRun> & Pick<ScheduleRun, 'id' | 'scheduleId' | 'status'>): ScheduleRun {
  const { id, scheduleId, status, ...rest } = overrides
  return {
    id,
    scheduleId,
    trigger: 'scheduled',
    status,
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
    origin: { kind: 'schedule', scheduleId, runId: id },
    ...rest
  }
}

describe('fleet scheduler distributed claim', () => {
  it('decides and begins the occurrence claim before launch, then records started and completed', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule({ strict: true })],
      claim: true,
      recheckIntervalMs: 3_600_000
    })
    await h.core.tick()
    expect(h.claimCalls.registered).toHaveLength(1)
    expect(h.claimCalls.decide).toHaveLength(1)
    const plan = h.claimCalls.decide[0]
    expect(h.claimCalls.registered[0]).toEqual(plan)
    expect(plan.mode).toBe('strict')
    expect(plan.voterIds).toEqual(['mac1', 'mac2', 'mac3'])
    expect(plan.occurrenceId).toBe(runs(h)[0].id)
    expect(h.claimCalls.beginStart).toEqual([plan.occurrenceId])
    expect(h.startCalls).toHaveLength(1)
    expect(h.startCalls[0].runId).toBe(plan.occurrenceId)
    expect(h.claimCalls.started).toEqual([{ occurrenceId: plan.occurrenceId, runRef: `exec-${plan.occurrenceId}` }])
    expect(h.claimCalls.completed).toEqual([])

    h.setRecheck(() => ({ status: 'succeeded', endedAt: NOW }))
    await h.core.recheck()
    expect(h.claimCalls.completed).toEqual([plan.occurrenceId])
  })

  it('uses available mode for non-strict schedules', async () => {
    const h = createHarness({ now: NOW, schedules: [dueSchedule({ strict: false })], claim: true })
    await h.core.tick()
    expect(h.claimCalls.decide[0].mode).toBe('available')
    expect(h.startCalls).toHaveLength(1)
  })

  it('waits and retries when the claim decision is pending without creating a run', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule()],
      claim: true,
      claimRetryDelayMs: 1_000,
      decide: () => ({ status: 'pending', reason: 'no_candidate' })
    })
    await h.core.tick()
    expect(h.claimCalls.decide).toHaveLength(1)
    expect(runs(h)).toHaveLength(0)
    expect(h.startCalls).toHaveLength(0)
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NOW)

    await h.core.tick()
    expect(h.claimCalls.decide).toHaveLength(1)

    h.advance(1_000)
    h.setDecide(() => ({ status: 'execute' }))
    await h.core.tick()
    expect(h.claimCalls.decide).toHaveLength(2)
    expect(runs(h)).toHaveLength(1)
    expect(h.startCalls).toHaveLength(1)
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NEXT)
  })

  it('never launches or advances the plan when delegated to the elected owner', async () => {
    const decision = { status: 'delegated' as const }
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule()],
      claim: true,
      decide: () => decision
    })
    await h.core.tick()
    expect(h.claimCalls.decide).toHaveLength(1)
    expect(h.claimCalls.beginStart).toHaveLength(0)
    expect(h.startCalls).toHaveLength(0)
    expect(runs(h)).toHaveLength(0)
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NOW)
  })

  it.each([
    ['already_started', { status: 'already_started' as const, phase: 'starting' as const }],
    ['unknown', { status: 'unknown' as const, reason: 'previous_start_unknown' }],
    ['revote_not_released', { status: 'unknown' as const, reason: 'revote_not_released' }]
  ])('never launches or records a local run when the claim is %s', async (_label, decision) => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule()],
      claim: true,
      decide: () => decision
    })
    await h.core.tick()
    expect(h.claimCalls.decide).toHaveLength(1)
    expect(h.claimCalls.beginStart).toHaveLength(0)
    expect(h.startCalls).toHaveLength(0)
    expect(runs(h)).toHaveLength(0)
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NEXT)
  })

  it.each(['revote_not_released', 'vote_conflict'] as const)(
    'records a visible unconfirmed notification without creating a duplicate run when the claim is unknown (%s)',
    async (reason) => {
      const h = createHarness({
        now: NOW,
        schedules: [dueSchedule()],
        claim: true,
        decide: () => ({ status: 'unknown' as const, reason })
      })
      await h.core.tick()
      expect(h.claimCalls.decide).toHaveLength(1)
      expect(h.claimCalls.beginStart).toHaveLength(0)
      expect(h.startCalls).toHaveLength(0)
      expect(runs(h)).toHaveLength(0)
      expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NEXT)
      const occurrenceId = h.claimCalls.decide[0]!.occurrenceId
      expect(h.state.occurrences.get(occurrenceId)?.runId).toBeNull()
      const notifications = [...h.state.notifications.values()]
      expect(notifications).toHaveLength(1)
      expect(notifications[0]).toMatchObject({
        kind: 'schedule_run',
        severity: 'failure',
        scheduleId: 'sched-1',
        runId: null,
        title: 'Schedule "test schedule" unconfirmed'
      })
      expect(notifications[0]!.body).toContain(occurrenceId)
      expect(notifications[0]!.body).toContain(reason)
      expect(notifications[0]!.body).toContain('no local run was created')
      expect(h.delivered).toHaveLength(1)

      await h.core.tick()
      expect(h.claimCalls.decide).toHaveLength(1)
      expect(runs(h)).toHaveLength(0)
      expect(h.state.notifications.size).toBe(1)
    }
  )

  it.each([
    ['already_started', { status: 'already_started' as const, phase: 'starting' as const }],
    ['previous_start_unknown', { status: 'unknown' as const, reason: 'previous_start_unknown' }]
  ])('keeps the started/uncertain claim no-duplicate behavior without an unconfirmed notification (%s)', async (_label, decision) => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule()],
      claim: true,
      decide: () => decision
    })
    await h.core.tick()
    expect(h.claimCalls.decide).toHaveLength(1)
    expect(h.claimCalls.beginStart).toHaveLength(0)
    expect(h.startCalls).toHaveLength(0)
    expect(runs(h)).toHaveLength(0)
    expect(h.state.notifications.size).toBe(0)
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NEXT)
  })

  it('backs off delegated timer wakeups with claimRetryDelayMs instead of spinning at 0ms', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule()],
      claim: true,
      claimRetryDelayMs: 1_000,
      recheckIntervalMs: 3_600_000,
      decide: () => ({ status: 'delegated' })
    })
    await h.core.start()
    expect(h.claimCalls.decide).toHaveLength(1)
    expect(h.timers).toHaveLength(1)
    expect(h.timers[0]!.delayMs).toBe(1_000)
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NOW)

    h.advance(1_000)
    await h.fireTimer()
    expect(h.claimCalls.decide).toHaveLength(2)
    expect(h.timers).toHaveLength(2)
    expect(h.timers[1]!.delayMs).toBe(1_000)
    expect(h.timers.every((timer) => timer.delayMs > 0)).toBe(true)
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NOW)
    await h.core.stop()
  })

  it('backs off 0ms timer spin when a schedule tick throws', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule()],
      claim: true,
      claimRetryDelayMs: 700,
      recheckIntervalMs: 3_600_000
    })
    h.deps.store.ensureOccurrence = () => {
      throw new Error('store down')
    }
    await h.core.start()
    expect(h.errors.some((entry) => entry.context === 'schedule:sched-1')).toBe(true)
    expect(h.timers.length).toBeGreaterThan(0)
    expect(h.timers[h.timers.length - 1]!.delayMs).toBe(700)
    expect(h.timers.every((timer) => timer.delayMs > 0)).toBe(true)
    await h.core.stop()
  })

  it('fails a strict occurrence when the fixed majority is unreachable', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule({ strict: true })],
      claim: true,
      decide: () => ({ status: 'pending', reason: 'no_quorum' })
    })
    await h.core.tick()
    expect(h.startCalls).toHaveLength(0)
    expect(h.claimCalls.beginStart).toHaveLength(0)
    expect(runs(h)).toHaveLength(1)
    expect(runs(h)[0]).toMatchObject({ status: 'failed', error: 'quorum_unmet' })
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NEXT)
  })

  it('releases a prepared grant when beginStart is not authorized', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule()],
      claim: true,
      beginStart: (occurrenceId) => ({ status: 'not_authorized', phase: 'prepared', reason: 'released', occurrenceId })
    })
    await h.core.tick()
    expect(h.startCalls).toHaveLength(0)
    expect(runs(h)).toHaveLength(0)
    expect(h.claimCalls.released).toHaveLength(1)
    expect(h.claimCalls.released[0]).toBe(h.claimCalls.decide[0].occurrenceId)
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NEXT)
  })

  it('advances without release when beginStart reports already_started', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule()],
      claim: true,
      beginStart: () => ({ status: 'already_started', phase: 'started' })
    })
    await h.core.tick()
    expect(h.startCalls).toHaveLength(0)
    expect(runs(h)).toHaveLength(0)
    expect(h.claimCalls.released).toHaveLength(0)
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NEXT)
  })

  it('fails a strict occurrence with quorum_unmet when no claim capability is configured', async () => {
    const h = createHarness({ now: NOW, schedules: [dueSchedule({ strict: true })] })
    await h.core.tick()
    expect(h.startCalls).toHaveLength(0)
    const run = runs(h)[0]
    expect(run.status).toBe('failed')
    expect(run.error).toBe('quorum_unmet')
    expect(h.delivered).toHaveLength(1)
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NEXT)
  })

  it('does not dispatch a pending run whose persisted claim belongs to another executor', async () => {
    let executor: string | null = 'mac2'
    const schedule = makeSchedule({ id: 'sched-1', nextRunAt: NOW + 3_600_000 })
    const pendingRun: ScheduleRun = {
      id: 'occ-remote',
      scheduleId: schedule.id,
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
      origin: { kind: 'schedule', scheduleId: schedule.id, runId: 'occ-remote' }
    }
    const h = createHarness({
      now: NOW,
      schedules: [schedule],
      runs: [pendingRun],
      claim: true,
      claimLocalId: 'mac1',
      claimStatus: () => ({ state: { phase: 'starting', executorId: executor } })
    })
    await h.core.recover()
    expect(h.startCalls).toHaveLength(0)
    expect((h.state.runs.get('occ-remote') as ScheduleRun).status).toBe('pending')

    executor = 'mac1'
    await h.core.recover()
    expect(h.startCalls).toHaveLength(1)
    expect((h.state.runs.get('occ-remote') as ScheduleRun).status).toBe('running')
  })

  it('routes a missed occurrence through claim and only finalizes it when authorized, never launching', async () => {
    const lateNow = NOW + 5_000
    const h = createHarness({
      now: lateNow,
      lateToleranceMs: 1_000,
      schedules: [dueSchedule({ strict: true })],
      claim: true,
      claimRetryDelayMs: 1_000,
      decide: () => ({ status: 'pending', reason: 'no_candidate' })
    })
    await h.core.tick()
    expect(runs(h)).toHaveLength(0)
    expect(h.startCalls).toHaveLength(0)
    expect(h.delivered).toHaveLength(0)
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NOW)
    expect(h.claimCalls.decide).toHaveLength(1)
    expect(h.claimCalls.decide[0]).toMatchObject({ mode: 'strict', voterIds: ['mac1', 'mac2', 'mac3'] })

    // A pending missed claim must wait for claimRetryDelayMs instead of retrying on every tick.
    await h.core.tick()
    expect(h.claimCalls.decide).toHaveLength(1)
    expect(runs(h)).toHaveLength(0)
    expect(h.startCalls).toHaveLength(0)

    h.advance(1_000)
    h.setDecide(() => ({ status: 'execute' }))
    await h.core.tick()
    expect(h.claimCalls.beginStart).toEqual([h.claimCalls.decide[1]!.occurrenceId])
    expect(h.claimCalls.completed).toEqual([h.claimCalls.decide[1]!.occurrenceId])
    expect(h.startCalls).toHaveLength(0)
    const all = runs(h)
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ status: 'failed', scheduledFor: NOW })
    expect(all[0].error?.startsWith('missed_occurrence:')).toBe(true)
    expect(h.delivered).toHaveLength(1)
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NEXT)
  })

  it.each([
    ['delegated', { status: 'delegated' as const }],
    ['already_started', { status: 'already_started' as const, phase: 'started' as const }],
    ['unknown', { status: 'unknown' as const, reason: 'previous_start_unknown' }]
  ])('never finalizes a missed occurrence locally without claim authority (%s)', async (_label, decision) => {
    const lateNow = NOW + 5_000
    const h = createHarness({
      now: lateNow,
      lateToleranceMs: 1_000,
      schedules: [dueSchedule()],
      claim: true,
      claimRetryDelayMs: 1_000,
      decide: () => decision
    })
    await h.core.tick()
    expect(h.startCalls).toHaveLength(0)
    expect(runs(h)).toHaveLength(0)
    expect(h.delivered).toHaveLength(0)
    expect(h.claimCalls.beginStart).toHaveLength(0)
    const expectedNext = decision.status === 'delegated' ? NOW : NEXT
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(expectedNext)
  })

  it('drops a claim retry backoff when the schedule is edited before the backoff expires', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule()],
      claim: true,
      claimRetryDelayMs: 1_000,
      decide: () => ({ status: 'pending', reason: 'no_candidate' })
    })
    await h.core.tick()
    expect(h.claimCalls.decide).toHaveLength(1)
    expect(runs(h)).toHaveLength(0)

    h.advance(100)
    const current = h.state.schedules.get('sched-1') as Schedule
    h.state.schedules.set('sched-1', {
      ...current,
      revision: current.revision + 1,
      name: 'edited',
      updatedAt: NOW + 100
    })
    h.setDecide(() => ({ status: 'execute' }))
    await h.core.tick()

    expect(h.claimCalls.decide).toHaveLength(2)
    expect(runs(h)).toHaveLength(1)
    expect(h.startCalls).toHaveLength(1)
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NEXT)
  })

  it('does not delay a resumed schedule with the pre-pause backoff when the pause was never observed', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule()],
      claim: true,
      claimRetryDelayMs: 1_000,
      decide: () => ({ status: 'pending', reason: 'no_candidate' })
    })
    await h.core.tick()
    expect(h.claimCalls.decide).toHaveLength(1)

    h.advance(50)
    const paused: Schedule = {
      ...(h.state.schedules.get('sched-1') as Schedule),
      state: 'paused',
      nextRunAt: null,
      revision: 2,
      updatedAt: NOW + 50
    }
    h.state.schedules.set('sched-1', paused)
    h.state.schedules.set('sched-1', {
      ...paused,
      state: 'active',
      nextRunAt: NOW + 50,
      revision: 3,
      updatedAt: NOW + 50
    })
    h.setDecide(() => ({ status: 'execute' }))
    await h.core.tick()

    expect(h.claimCalls.decide).toHaveLength(2)
    expect(runs(h)).toHaveLength(1)
    expect(h.startCalls).toHaveLength(1)
  })

  it('discards a deleted schedule retry backoff so a re-created schedule with the same id is not delayed', async () => {
    const removed = dueSchedule()
    const h = createHarness({
      now: NOW,
      schedules: [removed],
      claim: true,
      claimRetryDelayMs: 1_000,
      decide: () => ({ status: 'pending', reason: 'no_candidate' })
    })
    await h.core.tick()
    expect(h.claimCalls.decide).toHaveLength(1)

    h.state.deleted.add('sched-1')
    h.advance(100)
    await h.core.tick()
    expect(runs(h)).toHaveLength(0)

    h.state.deleted.delete('sched-1')
    h.state.schedules.set('sched-1', { ...removed })
    h.setDecide(() => ({ status: 'execute' }))
    await h.core.tick()

    expect(h.claimCalls.decide).toHaveLength(2)
    expect(runs(h)).toHaveLength(1)
    expect(h.startCalls).toHaveLength(1)
  })

  it('does not let a retry backoff for one occurrence delay the next occurrence of the same revision', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule()],
      claim: true,
      claimRetryDelayMs: 1_000,
      decide: () => ({ status: 'pending', reason: 'no_candidate' })
    })
    await h.core.tick()
    expect(h.claimCalls.decide).toHaveLength(1)
    expect(runs(h)).toHaveLength(0)

    h.advance(100)
    const current = h.state.schedules.get('sched-1') as Schedule
    h.state.schedules.set('sched-1', { ...current, nextRunAt: NOW + 100 })
    h.setDecide(() => ({ status: 'execute' }))
    await h.core.tick()

    expect(h.claimCalls.decide).toHaveLength(2)
    expect(runs(h)).toHaveLength(1)
    expect(runs(h)[0]!.scheduledFor).toBe(NOW + 100)
  })

  it('backs off missed delegated claim retries until claimRetryDelayMs', async () => {
    const lateNow = NOW + 5_000
    const h = createHarness({
      now: lateNow,
      lateToleranceMs: 1_000,
      schedules: [dueSchedule()],
      claim: true,
      claimRetryDelayMs: 1_000,
      decide: () => ({ status: 'delegated' })
    })
    await h.core.tick()
    expect(h.claimCalls.decide).toHaveLength(1)
    expect(h.startCalls).toHaveLength(0)
    expect(runs(h)).toHaveLength(0)
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NOW)

    await h.core.tick()
    h.advance(999)
    await h.core.tick()
    expect(h.claimCalls.decide).toHaveLength(1)
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NOW)

    h.advance(1)
    await h.core.tick()
    expect(h.claimCalls.decide).toHaveLength(2)
    expect(h.startCalls).toHaveLength(0)
    expect(runs(h)).toHaveLength(0)
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NOW)
  })

  it.each(['revote_not_released', 'vote_conflict'] as const)(
    'records a visible unconfirmed notification on a missed claim without creating a run (%s)',
    async (reason) => {
      const lateNow = NOW + 5_000
      const h = createHarness({
        now: lateNow,
        lateToleranceMs: 1_000,
        schedules: [dueSchedule()],
        claim: true,
        decide: () => ({ status: 'unknown' as const, reason })
      })
      await h.core.tick()
      expect(h.claimCalls.decide).toHaveLength(1)
      expect(h.claimCalls.beginStart).toHaveLength(0)
      expect(h.startCalls).toHaveLength(0)
      expect(runs(h)).toHaveLength(0)
      expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NEXT)
      const occurrenceId = h.claimCalls.decide[0]!.occurrenceId
      expect(h.state.occurrences.get(occurrenceId)?.runId).toBeNull()
      const notifications = [...h.state.notifications.values()]
      expect(notifications).toHaveLength(1)
      expect(notifications[0]).toMatchObject({
        kind: 'schedule_run',
        severity: 'failure',
        scheduleId: 'sched-1',
        runId: null,
        title: 'Schedule "test schedule" unconfirmed'
      })
      expect(notifications[0]!.body).toContain(occurrenceId)
      expect(notifications[0]!.body).toContain(reason)
      expect(notifications[0]!.body).toContain('no local run was created')
      expect(h.delivered).toHaveLength(1)

      await h.core.tick()
      expect(h.claimCalls.decide).toHaveLength(1)
      expect(runs(h)).toHaveLength(0)
      expect(h.state.notifications.size).toBe(1)
    }
  )

  it.each(['released', 'no_ballot'] as const)(
    'records a visible unconfirmed missed notification after releasing a prepared grant (%s)',
    async (reason) => {
      const lateNow = NOW + 5_000
      const h = createHarness({
        now: lateNow,
        lateToleranceMs: 1_000,
        schedules: [dueSchedule()],
        claim: true,
        claimRetryDelayMs: 1_000,
        beginStart: (occurrenceId) => ({ status: 'not_authorized', phase: 'prepared', reason, occurrenceId })
      })
      await h.core.tick()
      expect(h.claimCalls.beginStart).toHaveLength(1)
      expect(h.claimCalls.released).toEqual([h.claimCalls.decide[0]!.occurrenceId])
      expect(h.startCalls).toHaveLength(0)
      expect(runs(h)).toHaveLength(0)
      expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NEXT)
      const occurrenceId = h.claimCalls.decide[0]!.occurrenceId
      expect(h.state.occurrences.get(occurrenceId)?.runId).toBeNull()
      const notifications = [...h.state.notifications.values()]
      expect(notifications).toHaveLength(1)
      expect(notifications[0]).toMatchObject({
        kind: 'schedule_run',
        severity: 'failure',
        scheduleId: 'sched-1',
        runId: null,
        title: 'Schedule "test schedule" unconfirmed'
      })
      expect(notifications[0]!.body).toContain(occurrenceId)
      expect(notifications[0]!.body).toContain(reason)
      expect(notifications[0]!.body).toContain('no local run was created')
      expect(h.delivered).toHaveLength(1)

      await h.core.tick()
      expect(h.claimCalls.decide).toHaveLength(1)
      expect(h.claimCalls.beginStart).toHaveLength(1)
      expect(runs(h)).toHaveLength(0)
      expect(h.state.notifications.size).toBe(1)
    }
  )

  it.each([
    ['not_prepared', 'idle'],
    ['not_executor', 'prepared'],
    ['missing_plan', 'idle']
  ] as const)('retries a missed claim when beginStart is not authorized for a retriable reason (%s)', async (reason, phase) => {
    const lateNow = NOW + 5_000
    let authorized = false
    const h = createHarness({
      now: lateNow,
      lateToleranceMs: 1_000,
      schedules: [dueSchedule()],
      claim: true,
      claimRetryDelayMs: 1_000,
      beginStart: (occurrenceId) =>
        authorized
          ? { status: 'authorized' as const, occurrenceId }
          : { status: 'not_authorized' as const, phase, reason, occurrenceId }
    })
    await h.core.tick()
    expect(h.claimCalls.beginStart).toHaveLength(1)
    expect(h.startCalls).toHaveLength(0)
    expect(runs(h)).toHaveLength(0)
    expect(h.delivered).toHaveLength(0)
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NOW)
    if (phase === 'prepared') expect(h.claimCalls.released).toHaveLength(1)
    else expect(h.claimCalls.released).toHaveLength(0)

    await h.core.tick()
    expect(h.claimCalls.decide).toHaveLength(1)
    expect(h.claimCalls.beginStart).toHaveLength(1)

    h.advance(1_000)
    authorized = true
    await h.core.tick()
    expect(h.claimCalls.decide).toHaveLength(2)
    expect(h.claimCalls.beginStart).toHaveLength(2)
    expect(h.claimCalls.completed).toEqual([h.claimCalls.decide[1]!.occurrenceId])
    expect(h.startCalls).toHaveLength(0)
    const all = runs(h)
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ status: 'failed', scheduledFor: NOW })
    expect(all[0].error?.startsWith('missed_occurrence:')).toBe(true)
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NEXT)
    expect(h.delivered).toHaveLength(1)
  })

  it('dispatches a fresh claim-authorized due occurrence after the clock crosses the lateness boundary', async () => {
    const h = createHarness({
      now: NOW + 500,
      lateToleranceMs: 1_000,
      schedules: [dueSchedule()],
      claim: true,
      claimLocalId: 'mac1',
      claimStatus: () => ({ state: { phase: 'starting', executorId: 'mac1' } }),
      recheckIntervalMs: 3_600_000
    })
    h.setDecide(async () => {
      h.advance(2_000)
      return { status: 'execute' }
    })
    await h.core.tick()
    expect(h.claimCalls.beginStart).toHaveLength(1)
    expect(h.startCalls).toHaveLength(1)
    expect(h.startCalls[0]!.runId).toBe(h.claimCalls.decide[0]!.occurrenceId)
    const run = h.state.runs.get(h.claimCalls.decide[0]!.occurrenceId) as ScheduleRun
    expect(run.status).toBe('running')
    expect(run.error).toBeNull()
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NEXT)
  })

  it('keeps the overdue timeout for a reused old pending occurrence run after an async claim', async () => {
    const schedule = dueSchedule()
    let phase: 'prepared' | 'starting' = 'prepared'
    const h = createHarness({
      now: NOW + 500,
      lateToleranceMs: 1_000,
      schedules: [schedule],
      claim: true,
      claimLocalId: 'mac1',
      claimStatus: () => ({ state: { phase, executorId: 'mac1' } }),
      recheckIntervalMs: 3_600_000
    })
    const occurrence = h.deps.store.ensureOccurrence({
      scheduleId: schedule.id,
      trigger: 'scheduled',
      scheduledFor: NOW,
      origin: schedule.origin
    }).occurrence
    const oldRun = runFixture({ id: occurrence.occurrenceId, scheduleId: schedule.id, status: 'pending' })
    h.state.runs.set(oldRun.id, oldRun)
    h.setDecide(async () => {
      phase = 'starting'
      h.advance(2_000)
      return { status: 'execute' }
    })
    await h.core.tick()
    expect(h.claimCalls.beginStart).toHaveLength(1)
    expect(h.startCalls).toHaveLength(0)
    const run = h.state.runs.get(oldRun.id) as ScheduleRun
    expect(run.status).toBe('failed')
    expect(run.error).toBe('missed_occurrence:2500ms_late')
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NEXT)
  })

  it('queues a fresh due occurrence across an async claim and releases it after the clock crosses', async () => {
    const active = runFixture({
      id: 'run-active',
      scheduleId: 'sched-1',
      status: 'running',
      trigger: 'manual',
      startedAt: NOW,
      origin: { kind: 'user', surface: 'desktop' }
    })
    const h = createHarness({
      now: NOW + 500,
      lateToleranceMs: 1_000,
      schedules: [dueSchedule({ overlap: 'queue_once' })],
      runs: [active],
      claim: true,
      claimLocalId: 'mac1',
      claimStatus: () => ({ state: { phase: 'starting', executorId: 'mac1' } }),
      recheckIntervalMs: 3_600_000
    })
    h.setDecide(async () => {
      h.advance(2_000)
      return { status: 'execute' }
    })
    await h.core.tick()
    const queued = runs(h).find((run) => run.queuedFromRunId === active.id) as ScheduleRun
    expect(queued.status).toBe('pending')
    expect(queued.scheduledFor).toBe(NOW)
    expect(h.startCalls).toHaveLength(0)
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NEXT)

    h.setRecheck((run) => (run.id === active.id ? { status: 'succeeded', endedAt: h.now() } : { status: 'running' }))
    await h.core.recheck()
    expect(h.startCalls.map((call) => call.runId)).toEqual([queued.id])
    expect((h.state.runs.get(queued.id) as ScheduleRun).status).toBe('running')
  })

  it('fails a missed strict occurrence with quorum_unmet when no quorum is reachable', async () => {
    const h = createHarness({
      now: NOW + 5_000,
      lateToleranceMs: 1_000,
      schedules: [dueSchedule({ strict: true })],
      claim: true,
      decide: () => ({ status: 'pending', reason: 'no_quorum' })
    })
    await h.core.tick()
    expect(h.startCalls).toHaveLength(0)
    const all = runs(h)
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ status: 'failed', error: 'quorum_unmet' })
    expect((h.state.schedules.get('sched-1') as Schedule).nextRunAt).toBe(NEXT)
  })

  it('fails a strict occurrence with quorum_unmet when the voter set is empty', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [dueSchedule({ strict: true })],
      claim: true,
      voterIds: []
    })
    await h.core.tick()
    expect(h.claimCalls.decide).toHaveLength(0)
    expect(h.startCalls).toHaveLength(0)
    const run = runs(h)[0]
    expect(run.status).toBe('failed')
    expect(run.error).toBe('quorum_unmet')
  })
})
