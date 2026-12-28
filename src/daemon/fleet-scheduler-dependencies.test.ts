import { describe, expect, it } from 'vitest'
import type { FleetOrigin, Schedule, ScheduleRun } from '../shared/fleet'
import { createFleetSchedulerCore } from './fleet-scheduler-core'
import type { FleetSchedulerOccurrence } from './fleet-scheduler-ports'
import { createHarness, makeSchedule, type SchedulerHarness } from './fleet-scheduler-test-harness'
import { dependencyOccurrenceId } from './fleet-scheduler-run-helpers'
import { resolveDependencyTrigger } from './fleet-scheduler-dependencies'

const NOW = 1_700_000_060_000
const LATER = NOW + 3_600_000
const USER: FleetOrigin = { kind: 'user', surface: 'desktop' }

function quiet(id: string, overrides: Partial<Schedule> = {}): Schedule {
  return makeSchedule({ id, nextRunAt: LATER, dependsOn: [], ...overrides })
}

function runsOf(h: SchedulerHarness, scheduleId: string): ScheduleRun[] {
  return [...h.state.runs.values()].filter((run) => run.scheduleId === scheduleId)
}

function finishedRun(
  id: string,
  scheduleId: string,
  status: ScheduleRun['status'],
  endedAt: number,
  createdAt = endedAt
): ScheduleRun {
  return {
    id,
    scheduleId,
    trigger: 'scheduled',
    status,
    scheduledFor: createdAt,
    queuedFromRunId: null,
    dependencyRunId: null,
    createdAt,
    startedAt: createdAt,
    endedAt,
    machineId: null,
    machineReason: null,
    sessionKey: null,
    runId: null,
    model: null,
    stopReason: null,
    error: null,
    clientRequestId: null,
    origin: { kind: 'schedule', scheduleId, runId: id }
  }
}

function bOccurrences(h: SchedulerHarness): FleetSchedulerOccurrence[] {
  return [...h.state.occurrences.values()].filter((occurrence) => occurrence.scheduleId === 'b')
}

describe('resolveDependencyTrigger', () => {
  const base = quiet('dependent', { dependsOn: ['a', 'b'] })

  function run(id: string, scheduleId: string, status: ScheduleRun['status'], endedAt: number | null, createdAt = endedAt ?? 0): ScheduleRun {
    return {
      id,
      scheduleId,
      trigger: 'scheduled',
      status,
      scheduledFor: createdAt,
      queuedFromRunId: null,
      dependencyRunId: null,
      createdAt,
      startedAt: createdAt,
      endedAt,
      machineId: null,
      machineReason: null,
      sessionKey: null,
      runId: null,
      model: null,
      stopReason: null,
      error: null,
      clientRequestId: null,
      origin: { kind: 'schedule', scheduleId, runId: id }
    }
  }

  it('requires every dependency to have succeeded after the baseline', () => {
    const createdAfterB = quiet('dependent', { dependsOn: ['a', 'b'], createdAt: NOW - 5_000 })
    const history = {
      runsFor: (scheduleId: string) => {
        if (scheduleId === 'a') return [run('a1', 'a', 'succeeded', NOW)]
        if (scheduleId === 'b') return [run('b1', 'b', 'succeeded', NOW - 10_000)]
        return []
      }
    }
    expect(resolveDependencyTrigger(createdAfterB, history)).toBeNull()
  })

  it('returns the success that completed the set as lastRunId', () => {
    const history = {
      runsFor: (scheduleId: string) => {
        if (scheduleId === 'a') return [run('a1', 'a', 'succeeded', NOW - 100)]
        if (scheduleId === 'b') return [run('b1', 'b', 'succeeded', NOW)]
        return []
      }
    }
    expect(resolveDependencyTrigger(base, history)).toEqual({
      dependencyRunIds: ['b1', 'a1'],
      lastRunId: 'b1'
    })
  })

  it('does not reuse successes consumed by an earlier dependency run', () => {
    const earlier = run('dep1', 'dependent', 'succeeded', NOW, NOW)
    earlier.trigger = 'dependency'
    earlier.dependencyRunId = 'b1'
    const history = {
      runsFor: (scheduleId: string) => {
        if (scheduleId === 'a') return [run('a2', 'a', 'succeeded', NOW + 500), run('a1', 'a', 'succeeded', NOW)]
        if (scheduleId === 'b') return [run('b1', 'b', 'succeeded', NOW)]
        if (scheduleId === 'dependent') return [earlier]
        return []
      }
    }
    expect(resolveDependencyTrigger(base, history)).toBeNull()
  })
})

describe('fleet scheduler dependency chaining', () => {
  it('starts a dependent schedule with trigger dependency after its prerequisite succeeds', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [
        makeSchedule({ id: 'a', nextRunAt: NOW }),
        quiet('b', { dependsOn: ['a'] })
      ],
      recheckIntervalMs: 3_600_000
    })
    await h.core.tick()
    const runA = runsOf(h, 'a')[0]
    expect(runA.status).toBe('running')
    const bBefore = h.state.schedules.get('b') as Schedule

    h.setRecheck(() => ({ status: 'succeeded', endedAt: NOW }))
    await h.core.recheck()

    expect((h.state.runs.get(runA.id) as ScheduleRun).status).toBe('succeeded')
    const bRuns = runsOf(h, 'b')
    expect(bRuns).toHaveLength(1)
    const depRun = bRuns[0]
    expect(depRun.trigger).toBe('dependency')
    expect(depRun.status).toBe('running')
    expect(depRun.dependencyRunId).toBe(runA.id)
    expect(depRun.dependencyRunId).not.toBeNull()
    expect(depRun.id.startsWith('occ_dep_')).toBe(true)
    expect(depRun.scheduledFor).toBe(NOW)
    expect(depRun.origin).toEqual({ kind: 'schedule', scheduleId: 'b', runId: depRun.id })
    const bAfter = h.state.schedules.get('b') as Schedule
    expect(bAfter.nextRunAt).toBe(bBefore.nextRunAt)
    expect(h.startCalls.map((call) => call.scheduleId)).toEqual(['a', 'b'])
  })

  it('runs a multi-dependency schedule only after all prerequisites succeed since its last dependency run', async () => {
    const states = new Map<string, { status: 'running' | 'succeeded'; endedAt?: number }>()
    const h = createHarness({
      now: NOW,
      schedules: [
        quiet('b'),
        quiet('c'),
        quiet('d', { dependsOn: ['b', 'c'] })
      ],
      recheckIntervalMs: 3_600_000,
      recheck: (run) => states.get(run.id) ?? { status: 'running' }
    })

    const b1 = await h.core.triggerManualRun({ scheduleId: 'b', origin: USER, clientRequestId: 'b1' })
    const c1 = await h.core.triggerManualRun({ scheduleId: 'c', origin: USER, clientRequestId: 'c1' })
    states.set(b1.id, { status: 'succeeded', endedAt: NOW - 500 })
    states.set(c1.id, { status: 'succeeded', endedAt: NOW })
    await h.core.recheck()
    const dRuns1 = runsOf(h, 'd')
    expect(dRuns1).toHaveLength(1)
    expect(dRuns1[0].trigger).toBe('dependency')
    expect(dRuns1[0].dependencyRunId).toBe(c1.id)

    h.advance(1_000)
    const b2 = await h.core.triggerManualRun({ scheduleId: 'b', origin: USER, clientRequestId: 'b2' })
    states.set(b2.id, { status: 'succeeded', endedAt: NOW + 1_000 })
    await h.core.recheck()
    expect(runsOf(h, 'd')).toHaveLength(1)

    const c2 = await h.core.triggerManualRun({ scheduleId: 'c', origin: USER, clientRequestId: 'c2' })
    states.set(c2.id, { status: 'succeeded', endedAt: NOW + 1_500 })
    await h.core.recheck()
    const dRuns2 = runsOf(h, 'd')
    expect(dRuns2).toHaveLength(2)
    const second = dRuns2.find((run) => run.id !== dRuns1[0].id) as ScheduleRun
    expect(second.dependencyRunId).toBe(c2.id)
  })

  it('does not start dependents when the prerequisite fails', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [makeSchedule({ id: 'a', nextRunAt: NOW }), quiet('b', { dependsOn: ['a'] })],
      recheckIntervalMs: 3_600_000
    })
    await h.core.tick()
    h.setRecheck(() => ({ status: 'failed', endedAt: NOW, reason: 'tests failed' }))
    await h.core.recheck()
    expect((runsOf(h, 'a')[0] as ScheduleRun).status).toBe('failed')
    expect(runsOf(h, 'b')).toHaveLength(0)
  })

  it('does not trigger a paused dependent schedule', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [makeSchedule({ id: 'a', nextRunAt: NOW }), quiet('b', { dependsOn: ['a'], state: 'paused' })],
      recheckIntervalMs: 3_600_000
    })
    await h.core.tick()
    h.setRecheck(() => ({ status: 'succeeded', endedAt: NOW }))
    await h.core.recheck()
    expect(runsOf(h, 'b')).toHaveLength(0)
  })

  it('retries a persisted dependency occurrence after backoff and across recovery', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [quiet('a'), quiet('b', { dependsOn: ['a'] })],
      claim: true,
      claimRetryDelayMs: 1_000,
      recheckIntervalMs: 3_600_000,
      decide: () => ({ status: 'pending' as const, reason: 'no_candidate' })
    })
    const a1 = await h.core.triggerManualRun({ scheduleId: 'a', origin: USER, clientRequestId: 'a1' })
    h.setRecheck((run) => (run.id === a1.id ? { status: 'succeeded', endedAt: NOW } : { status: 'running' }))
    await h.core.recheck()
    expect(runsOf(h, 'b')).toHaveLength(0)
    const occurrences = [...h.state.occurrences.values()].filter((occurrence) => occurrence.scheduleId === 'b')
    expect(occurrences).toHaveLength(1)
    expect(occurrences[0].runId).toBeNull()
    expect(h.claimCalls.decide).toHaveLength(1)

    await h.core.tick()
    expect(h.claimCalls.decide).toHaveLength(1)

    h.advance(1_000)
    h.setDecide(() => ({ status: 'execute' }))
    await h.core.recover()
    const bRuns = runsOf(h, 'b')
    expect(bRuns).toHaveLength(1)
    expect(bRuns[0].status).toBe('running')
    expect(bRuns[0].scheduledFor).toBe(occurrences[0].scheduledFor)
    expect(h.startCalls.filter((call) => call.scheduleId === 'b')).toHaveLength(1)
    expect(h.claimCalls.decide).toHaveLength(2)
  })

  it('waits for the initial voter dial without spending a dependency claim attempt', async () => {
    let connecting = true
    const h = createHarness({
      now: NOW, claim: true, schedules: [quiet('a'), quiet('b', { dependsOn: ['a'] })],
      claimRetryDelayMs: 1_000, recheckIntervalMs: 3_600_000
    })
    const core = createFleetSchedulerCore({ ...h.deps, initialConnectionPending: id => id === 'mac2' && connecting })
    const parent = await core.triggerManualRun({ scheduleId: 'a', origin: USER, clientRequestId: 'initial' })
    h.setRecheck(run => run.id === parent.id ? { status: 'succeeded', endedAt: NOW } : { status: 'running' })
    await core.recheck()
    for (let i = 0; i < 4; i++) {
      h.advance(1_000)
      await core.tick()
    }
    expect(h.claimCalls.decide).toHaveLength(0)
    expect(bOccurrences(h)).toMatchObject([{ scheduledFor: NOW, runId: null }])
    connecting = false
    h.advance(1_000)
    await core.tick()
    await core.tick()
    expect(h.claimCalls.decide).toHaveLength(1)
    expect(runsOf(h, 'b')).toMatchObject([{ status: 'running', scheduledFor: NOW }])
  })

  it('bounds pending dependency claim retries and records a visible unknown occurrence', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [quiet('a'), quiet('b', { dependsOn: ['a'] })],
      claim: true,
      claimRetryDelayMs: 1_000,
      recheckIntervalMs: 3_600_000,
      decide: () => ({ status: 'pending' as const, reason: 'no_candidate' })
    })
    const a1 = await h.core.triggerManualRun({ scheduleId: 'a', origin: USER, clientRequestId: 'a1' })
    h.setRecheck((run) => (run.id === a1.id ? { status: 'succeeded', endedAt: NOW } : { status: 'running' }))
    await h.core.recheck()
    expect(h.claimCalls.decide).toHaveLength(1)

    for (let step = 1; step <= 5; step++) {
      h.advance(1_000)
      await h.core.tick()
    }
    expect(h.claimCalls.decide).toHaveLength(3)
    const bRuns = runsOf(h, 'b')
    expect(bRuns).toHaveLength(1)
    expect(bRuns[0].status).toBe('unknown')
    expect(bRuns[0].error).toBe('dependency_claim_unresolved:no_candidate')
    expect(h.startCalls.filter((call) => call.scheduleId === 'b')).toHaveLength(0)
  })

  it('does not launch a superseded dependency occurrence after a newer prerequisite success', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [quiet('a'), quiet('b', { dependsOn: ['a'] })],
      claim: true,
      claimRetryDelayMs: 1_000,
      recheckIntervalMs: 3_600_000,
      decide: () => ({ status: 'pending' as const, reason: 'no_candidate' })
    })
    const a1 = await h.core.triggerManualRun({ scheduleId: 'a', origin: USER, clientRequestId: 'a1' })
    h.setRecheck((run) => (run.id === a1.id ? { status: 'succeeded', endedAt: NOW } : { status: 'running' }))
    await h.core.recheck()
    const oldOccurrence = [...h.state.occurrences.values()].find((occurrence) => occurrence.scheduleId === 'b')
    expect(oldOccurrence?.runId).toBeNull()

    h.advance(500)
    const a2 = await h.core.triggerManualRun({ scheduleId: 'a', origin: USER, clientRequestId: 'a2' })
    h.setRecheck((run) => (run.id === a2.id ? { status: 'succeeded', endedAt: NOW + 500 } : { status: 'running' }))
    await h.core.recheck()
    const occurrences = [...h.state.occurrences.values()].filter((occurrence) => occurrence.scheduleId === 'b')
    expect(occurrences).toHaveLength(2)
    expect(occurrences.find((occurrence) => occurrence.occurrenceId === oldOccurrence?.occurrenceId)?.runId).toBeNull()

    h.setDecide(() => ({ status: 'execute' }))
    h.advance(1_000)
    await h.core.recover()
    const bRuns = runsOf(h, 'b')
    expect(bRuns).toHaveLength(1)
    expect(bRuns[0].dependencyRunId).toBe(a2.id)
    expect(h.state.occurrences.get(oldOccurrence!.occurrenceId)?.runId).toBeNull()
  })

  it('does not re-dispatch a dependency occurrence that already has an uncertain run', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [quiet('a'), quiet('b', { dependsOn: ['a'] })],
      claim: true,
      recheckIntervalMs: 3_600_000
    })
    const a1 = await h.core.triggerManualRun({ scheduleId: 'a', origin: USER, clientRequestId: 'a1' })
    h.setRecheck((run) => (run.id === a1.id ? { status: 'succeeded', endedAt: NOW } : { status: 'running' }))
    await h.core.recheck()
    const depRun = runsOf(h, 'b')[0]
    expect(depRun.status).toBe('running')

    h.state.runs.set(depRun.id, { ...depRun, status: 'unknown', error: 'execution_unknown' })
    h.setRecheck(() => ({ status: 'unknown', reason: 'execution_unknown' }))
    await h.core.recover()
    await h.core.tick()
    expect(runsOf(h, 'b')).toHaveLength(1)
    expect(h.startCalls.filter((call) => call.scheduleId === 'b')).toHaveLength(1)
    expect(h.claimCalls.decide.filter((plan) => plan.occurrenceId === depRun.id)).toHaveLength(1)
  })

  it.each(['revote_not_released', 'vote_conflict'] as const)(
    'does not launch an unknown dependency claim and records a visible unconfirmed notification (%s)',
    async (reason) => {
      const h = createHarness({
        now: NOW,
        schedules: [quiet('a'), quiet('b', { dependsOn: ['a'] })],
        claim: true,
        claimRetryDelayMs: 1_000,
        recheckIntervalMs: 3_600_000,
        decide: () => ({ status: 'unknown' as const, reason })
      })
      const a1 = await h.core.triggerManualRun({ scheduleId: 'a', origin: USER, clientRequestId: 'a1' })
      h.setRecheck((run) => (run.id === a1.id ? { status: 'succeeded', endedAt: NOW } : { status: 'running' }))
      await h.core.recheck()
      expect(h.claimCalls.decide).toHaveLength(1)
      expect(runsOf(h, 'b')).toHaveLength(0)
      expect(h.startCalls.filter((call) => call.scheduleId === 'b')).toHaveLength(0)
      const occurrenceId = h.claimCalls.decide[0]!.occurrenceId
      expect(h.state.occurrences.get(occurrenceId)?.runId).toBeNull()
      const notifications = [...h.state.notifications.values()]
      expect(notifications).toHaveLength(1)
      expect(notifications[0]).toMatchObject({
        kind: 'schedule_run',
        severity: 'failure',
        scheduleId: 'b',
        runId: null,
        title: 'Schedule "test schedule" unconfirmed'
      })
      expect(notifications[0]!.body).toContain(occurrenceId)
      expect(notifications[0]!.body).toContain(reason)
      expect(notifications[0]!.body).toContain('no local run was created')
      expect(h.delivered).toHaveLength(1)

      h.advance(1_000)
      await h.core.tick()
      await h.core.recover()
      expect(h.claimCalls.decide).toHaveLength(1)
      expect(runsOf(h, 'b')).toHaveLength(0)
      expect(h.state.notifications.size).toBe(1)

      const rebuilt = createFleetSchedulerCore(h.deps)
      await rebuilt.recover()
      expect(h.claimCalls.decide).toHaveLength(2)
      expect(runsOf(h, 'b')).toHaveLength(0)
      expect(h.startCalls.filter((call) => call.scheduleId === 'b')).toHaveLength(0)
      expect(h.state.notifications.size).toBe(1)
    }
  )

  it('does not backfill a dependency success seen for the first time on scheduler recovery', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [quiet('b', { dependsOn: ['a'], createdAt: NOW - 1_000 })],
      runs: [finishedRun('a1', 'a', 'succeeded', NOW)],
      recheckIntervalMs: 3_600_000
    })

    const rebuilt = createFleetSchedulerCore(h.deps)
    await rebuilt.recover()
    await rebuilt.tick()

    expect(bOccurrences(h)).toHaveLength(0)
    expect(runsOf(h, 'b')).toHaveLength(0)
    expect(h.startCalls.filter((call) => call.scheduleId === 'b')).toHaveLength(0)
  })

  it('does not backfill a dependency success that happened while the dependent was paused', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [quiet('a'), quiet('b', { dependsOn: ['a'], state: 'paused' })],
      recheckIntervalMs: 3_600_000
    })
    const a1 = await h.core.triggerManualRun({ scheduleId: 'a', origin: USER, clientRequestId: 'a1' })
    h.setRecheck((run) => (run.id === a1.id ? { status: 'succeeded', endedAt: NOW } : { status: 'running' }))
    await h.core.recheck()
    expect(bOccurrences(h)).toHaveLength(0)

    const paused = h.state.schedules.get('b') as Schedule
    h.state.schedules.set('b', { ...paused, state: 'active' })
    await h.core.tick()
    await h.core.recover()
    expect(bOccurrences(h)).toHaveLength(0)
    expect(runsOf(h, 'b')).toHaveLength(0)
    expect(h.startCalls.filter((call) => call.scheduleId === 'b')).toHaveLength(0)
  })

  it('resumes an existing unbound dependency occurrence after the scheduler is rebuilt', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [quiet('a'), quiet('b', { dependsOn: ['a'] })],
      claim: true,
      claimRetryDelayMs: 1_000,
      recheckIntervalMs: 3_600_000,
      decide: () => ({ status: 'pending' as const, reason: 'no_candidate' })
    })
    const a1 = await h.core.triggerManualRun({ scheduleId: 'a', origin: USER, clientRequestId: 'a1' })
    h.setRecheck((run) => (run.id === a1.id ? { status: 'succeeded', endedAt: NOW } : { status: 'running' }))
    await h.core.recheck()
    const occurrence = bOccurrences(h)[0]
    expect(occurrence?.runId).toBeNull()
    expect(h.claimCalls.decide).toHaveLength(1)

    h.setDecide(() => ({ status: 'execute' }))
    h.advance(1_000)
    const rebuilt = createFleetSchedulerCore(h.deps)
    await rebuilt.recover()

    const bRuns = runsOf(h, 'b')
    expect(bRuns).toHaveLength(1)
    expect(bRuns[0]).toMatchObject({ status: 'running', scheduledFor: occurrence?.scheduledFor })
    expect(h.startCalls.filter((call) => call.scheduleId === 'b')).toHaveLength(1)
    expect(h.claimCalls.decide).toHaveLength(2)
  })

  it('does not resume or backfill an old dependency occurrence after dependsOn changed', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [quiet('a'), quiet('b', { dependsOn: ['a'] })],
      claim: true,
      claimRetryDelayMs: 1_000,
      recheckIntervalMs: 3_600_000,
      decide: () => ({ status: 'pending' as const, reason: 'no_candidate' })
    })
    const a1 = await h.core.triggerManualRun({ scheduleId: 'a', origin: USER, clientRequestId: 'a1' })
    h.setRecheck((run) => (run.id === a1.id ? { status: 'succeeded', endedAt: NOW } : { status: 'running' }))
    await h.core.recheck()
    const oldOccurrence = bOccurrences(h)[0]
    expect(oldOccurrence?.runId).toBeNull()

    h.state.runs.set('c1', finishedRun('c1', 'c', 'succeeded', NOW))
    const current = h.state.schedules.get('b') as Schedule
    h.state.schedules.set('b', { ...current, dependsOn: ['a', 'c'] })
    h.setDecide(() => ({ status: 'execute' }))
    h.advance(1_000)
    await h.core.recover()

    expect(bOccurrences(h)).toHaveLength(1)
    expect(h.state.occurrences.get(oldOccurrence!.occurrenceId)?.runId).toBeNull()
    expect(runsOf(h, 'b')).toHaveLength(0)
    expect(h.claimCalls.decide).toHaveLength(1)
  })

  it('ignores a stale schedule snapshot when recovery sees a changed dependsOn', async () => {
    const stale = quiet('b', { dependsOn: ['a'], createdAt: NOW - 1_000 })
    const h = createHarness({
      now: NOW,
      schedules: [stale],
      runs: [finishedRun('a1', 'a', 'succeeded', NOW)],
      recheckIntervalMs: 3_600_000
    })
    const occurrenceId = dependencyOccurrenceId('b', ['a1'])
    h.deps.store.ensureOccurrence({
      scheduleId: 'b',
      trigger: 'dependency',
      scheduledFor: NOW,
      occurrenceId,
      origin: { kind: 'schedule', scheduleId: 'b', runId: occurrenceId }
    })
    h.state.schedules.set('b', { ...stale, dependsOn: ['c'] })
    const listSchedules = h.deps.store.listSchedules.bind(h.deps.store)
    h.deps.store.listSchedules = (query = {}) =>
      query.state === 'active'
        ? { schedules: [stale], nextCursor: null, total: 1 }
        : listSchedules(query)

    await h.core.recover()
    expect(runsOf(h, 'b')).toHaveLength(0)
    expect(h.startCalls.filter((call) => call.scheduleId === 'b')).toHaveLength(0)
    expect(h.state.occurrences.get(occurrenceId)?.runId).toBeNull()
  })

  it('ignores a stale schedule snapshot when recovery sees the schedule paused', async () => {
    const stale = quiet('b', { dependsOn: ['a'], createdAt: NOW - 1_000 })
    const h = createHarness({
      now: NOW,
      schedules: [stale],
      runs: [finishedRun('a1', 'a', 'succeeded', NOW)],
      recheckIntervalMs: 3_600_000
    })
    const occurrenceId = dependencyOccurrenceId('b', ['a1'])
    h.deps.store.ensureOccurrence({
      scheduleId: 'b',
      trigger: 'dependency',
      scheduledFor: NOW,
      occurrenceId,
      origin: { kind: 'schedule', scheduleId: 'b', runId: occurrenceId }
    })
    h.state.schedules.set('b', { ...stale, state: 'paused', nextRunAt: null })
    const listSchedules = h.deps.store.listSchedules.bind(h.deps.store)
    h.deps.store.listSchedules = (query = {}) =>
      query.state === 'active'
        ? { schedules: [stale], nextCursor: null, total: 1 }
        : listSchedules(query)

    await h.core.recover()
    expect(runsOf(h, 'b')).toHaveLength(0)
    expect(h.startCalls.filter((call) => call.scheduleId === 'b')).toHaveLength(0)
    expect(h.state.occurrences.get(occurrenceId)?.runId).toBeNull()
  })

  it('does not resume an existing unbound dependency occurrence after pause or delete', async () => {
    const h = createHarness({
      now: NOW,
      schedules: [quiet('a'), quiet('b', { dependsOn: ['a'] })],
      claim: true,
      claimRetryDelayMs: 1_000,
      recheckIntervalMs: 3_600_000,
      decide: () => ({ status: 'pending' as const, reason: 'no_candidate' })
    })
    const a1 = await h.core.triggerManualRun({ scheduleId: 'a', origin: USER, clientRequestId: 'a1' })
    h.setRecheck((run) => (run.id === a1.id ? { status: 'succeeded', endedAt: NOW } : { status: 'running' }))
    await h.core.recheck()
    const occurrence = bOccurrences(h)[0]
    expect(occurrence?.runId).toBeNull()

    h.setDecide(() => ({ status: 'execute' }))
    const current = h.state.schedules.get('b') as Schedule
    h.state.schedules.set('b', { ...current, state: 'paused', nextRunAt: null })
    h.advance(1_000)
    await h.core.recover()
    expect(runsOf(h, 'b')).toHaveLength(0)
    expect(h.claimCalls.decide).toHaveLength(1)

    h.state.deleted.add('b')
    h.advance(1_000)
    await h.core.recover()
    expect(runsOf(h, 'b')).toHaveLength(0)
    expect(h.startCalls.filter((call) => call.scheduleId === 'b')).toHaveLength(0)
    expect(h.state.occurrences.get(occurrence!.occurrenceId)?.runId).toBeNull()
  })
})
