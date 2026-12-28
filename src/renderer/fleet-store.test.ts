import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type {
  FleetNotification,
  FleetRequest,
  FleetSessionListRow,
  FleetSessionReadPage,
  MachineSummary,
  Schedule,
  ScheduleDraft,
  ScheduleRun
} from '@shared/fleet'
import { pickFleetCopy } from './constants/fleet-copy'
import {
  closeFleetSession,
  consumeFleetEntry,
  createFleetSchedule,
  deleteFleetSchedule,
  ensureFleetHistory,
  ensureFleetLoaded,
  fleetSnapshot,
  loadMoreFleetHistory,
  loadMoreFleetNotifications,
  loadMoreFleetSchedules,
  loadMoreFleetSessions,
  markAllFleetNotificationsRead,
  markFleetNotificationRead,
  openFleetSession,
  refreshFleetHistory,
  refreshFleetMachines,
  refreshFleetNotifications,
  refreshFleetSchedules,
  refreshFleetSessions,
  refreshFleetUnreadBadge,
  releaseFleetSchedulePage,
  requestFleetEntry,
  resetFleetStore,
  runFleetScheduleNow,
  setFleetLocale,
  setFleetNotificationsUnreadOnly,
  setFleetScheduleFilter,
  setFleetScheduleState,
  stopFleetRun,
  updateFleetSchedule,
  loadOlderFleetSession
} from './fleet-store'

const request = vi.fn<(req: FleetRequest) => Promise<unknown>>()
const storage = new Map<string, string>()

function installWindow(withFleet = true): void {
  vi.stubGlobal('window', {
    scry: withFleet ? { fleet: { request } } : {},
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) }
    }
  })
}

const flush = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0) })

function deferred<T = unknown>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: Error) => void
} {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const ops = (): string[] => request.mock.calls.map(([payload]) => payload.op)
const payloads = <T extends FleetRequest['op']>(op: T): Extract<FleetRequest, { op: T }>[] =>
  request.mock.calls.map(([payload]) => payload).filter((payload) => payload.op === op) as Extract<FleetRequest, { op: T }>[]

function scheduleFixture(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'sch_1',
    name: 'Nightly',
    prompt: 'Review the repository',
    state: 'active',
    revision: 3,
    strict: false,
    trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Shanghai' },
    workspace: { kind: 'git_repo', repository: 'github.com/acme/scry' },
    placement: { mode: 'auto' },
    models: { preferred: { provider: 'claude', model: 'sonnet' }, fallbacks: [] },
    notification: { policy: 'failure', channels: ['center'] },
    overlap: 'skip',
    dependsOn: [],
    origin: { kind: 'user', surface: 'desktop' },
    createdAt: 1_000,
    updatedAt: 2_000,
    nextRunAt: 5_000,
    ...overrides
  }
}

function runFixture(overrides: Partial<ScheduleRun> = {}): ScheduleRun {
  return {
    id: 'run_1',
    scheduleId: 'sch_1',
    trigger: 'scheduled',
    status: 'succeeded',
    scheduledFor: 4_000,
    queuedFromRunId: null,
    dependencyRunId: null,
    createdAt: 4_000,
    startedAt: 4_100,
    endedAt: 4_500,
    machineId: 'mac1',
    machineReason: 'auto',
    sessionKey: 'native:abc',
    runId: 'scry_run_1',
    model: { provider: 'claude', model: 'sonnet' },
    stopReason: null,
    error: null,
    clientRequestId: 'run-1',
    origin: { kind: 'schedule', scheduleId: 'sch_1', runId: 'run_1' },
    ...overrides
  }
}

function notificationFixture(overrides: Partial<FleetNotification> = {}): FleetNotification {
  return {
    id: 'n1',
    kind: 'schedule_run',
    severity: 'failure',
    title: 'Nightly failed',
    body: 'Machine offline',
    scheduleId: 'sch_1',
    runId: 'run_1',
    sessionKey: 'native:abc',
    channels: ['center'],
    createdAt: 10_000,
    readAt: null,
    ...overrides
  }
}

function sessionRowFixture(overrides: Partial<FleetSessionListRow> = {}): FleetSessionListRow {
  return {
    sessionKey: 'native:abc',
    title: 'Nightly session',
    provider: 'claude',
    profile: null,
    cwd: '/srv/scry',
    activeRunId: null,
    lastRunOutcome: 'completed',
    pendingQuestions: 0,
    revSeq: 12,
    machineId: 'mac1',
    ...overrides
  }
}

function machineFixture(overrides: Partial<MachineSummary> = {}): MachineSummary {
  return {
    id: 'mac1',
    name: 'Mac 1',
    platform: 'macos',
    availability: 'available',
    paired: true,
    lastSeenAt: 9_000,
    ...overrides
  }
}

const draftFixture = (): ScheduleDraft => ({
  name: 'Nightly',
  prompt: 'Review the repository',
  trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Shanghai' },
  workspace: { kind: 'git_repo', repository: 'github.com/acme/scry' },
  placement: { mode: 'auto' },
  strict: false,
  models: { preferred: { provider: 'claude', model: 'sonnet' }, fallbacks: [] },
  notification: { policy: 'failure', channels: ['center'] },
  overlap: 'skip',
  dependsOn: []
})

beforeEach(() => {
  storage.clear()
  request.mockReset()
  installWindow()
  resetFleetStore()
})

afterEach(() => {
  vi.unstubAllGlobals()
  resetFleetStore()
})

describe('fleet store availability and loading', () => {
  it('reports unavailable without a fleet port and never fakes data', async () => {
    installWindow(false)
    resetFleetStore()
    ensureFleetLoaded()
    expect(fleetSnapshot().availability).toBe('unavailable')
    const result = await refreshFleetSchedules()
    expect(result).toEqual({ ok: false, error: '' })
    expect(fleetSnapshot().schedules.status).toBe('error')
    expect(fleetSnapshot().schedules.items).toEqual([])
    expect(request).not.toHaveBeenCalled()
  })

  it('loads schedules, machines, notifications and unread badge on open', async () => {
    request.mockImplementation(async (payload) => {
      switch (payload.op) {
        case 'schedule.list':
          return { schedules: [scheduleFixture()], nextCursor: null, total: 1 }
        case 'machine.list':
          return { machines: [machineFixture()] }
        case 'notification.list':
          if (payload.unreadOnly && payload.limit === 1) {
            return { notifications: [], nextCursor: null, total: 2, unread: 2 }
          }
          return { notifications: [notificationFixture()], nextCursor: null, total: 1, unread: 2 }
        default:
          throw new Error(`unexpected ${payload.op}`)
      }
    })
    ensureFleetLoaded()
    await flush()
    expect(fleetSnapshot().availability).toBe('available')
    expect(ops().sort()).toEqual(['machine.list', 'notification.list', 'notification.list', 'schedule.list'])
    expect(fleetSnapshot().schedules.items.map((item) => item.id)).toEqual(['sch_1'])
    expect(fleetSnapshot().machines.items.map((item) => item.id)).toEqual(['mac1'])
    expect(fleetSnapshot().unreadBadge).toBe(2)
    expect(fleetSnapshot().notifications.unread).toBe(2)
  })
})

describe('fleet schedule actions', () => {
  it('explains why a scheduled model needs a different permission without retrying', async () => {
    request.mockRejectedValue(new Error("Error invoking remote method 'fleet:request': Error: model_permission_unsupported"))
    await expect(createFleetSchedule(draftFixture())).resolves.toMatchObject({
      ok: false, error: expect.stringContaining('请更换首选模型或备用模型')
    })
    setFleetLocale('en')
    await expect(createFleetSchedule(draftFixture())).resolves.toMatchObject({
      ok: false, error: expect.stringContaining('preferred or fallback model')
    })
    expect(request).toHaveBeenCalledTimes(2)
    expect(fleetSnapshot().busy.create).toBeFalsy()
  })

  it('lists, filters and pages schedules with cursor de-duplication', async () => {
    const active = scheduleFixture({ id: 'sch_a', name: 'A' })
    const paused = scheduleFixture({ id: 'sch_p', name: 'P', state: 'paused' })
    const completed = scheduleFixture({ id: 'sch_c', name: 'C', state: 'completed' })
    request
      .mockResolvedValueOnce({ schedules: [active, paused], nextCursor: 'c1', total: 3 })
      .mockResolvedValueOnce({ schedules: [paused, completed], nextCursor: null, total: 3 })
    const first = await refreshFleetSchedules('active')
    expect(first.ok).toBe(true)
    expect(payloads('schedule.list')[0]).toEqual({ op: 'schedule.list', state: 'active', limit: 50 })
    expect(fleetSnapshot().schedules.filter).toBe('active')
    expect(fleetSnapshot().schedules.cursor).toBe('c1')
    expect(fleetSnapshot().schedules.total).toBe(3)

    const second = await loadMoreFleetSchedules()
    expect(second.ok).toBe(true)
    expect(payloads('schedule.list')[1]).toEqual({ op: 'schedule.list', state: 'active', cursor: 'c1', limit: 50 })
    expect(fleetSnapshot().schedules.items.map((item) => item.id)).toEqual(['sch_a', 'sch_p', 'sch_c'])
    expect(fleetSnapshot().schedules.cursor).toBeNull()
  })

  it('ignores a stale load-more failure after a refresh', async () => {
    let rejectMore!: (error: Error) => void
    request
      .mockResolvedValueOnce({ schedules: [scheduleFixture()], nextCursor: 'c1', total: 2 })
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectMore = reject }))
    await refreshFleetSchedules()
    const more = loadMoreFleetSchedules()
    await flush()
    request.mockResolvedValueOnce({ schedules: [scheduleFixture({ id: 'sch_2' })], nextCursor: null, total: 1 })
    await refreshFleetSchedules()
    rejectMore(new Error('stale page offline'))
    expect(await more).toEqual({ ok: false, error: 'stale page offline' })
    expect(fleetSnapshot().schedules.status).toBe('ready')
    expect(fleetSnapshot().schedules.error).toBeNull()
    expect(fleetSnapshot().schedules.loadingMore).toBe(false)
  })

  it('switches filters, preserves stale items on error and surfaces the reason', async () => {
    request
      .mockResolvedValueOnce({ schedules: [scheduleFixture()], nextCursor: null, total: 1 })
      .mockRejectedValueOnce(new Error("Error invoking remote method 'fleet': Error: daemon offline"))
    await refreshFleetSchedules()
    setFleetScheduleFilter('paused')
    await flush()
    expect(payloads('schedule.list')[1]).toMatchObject({ op: 'schedule.list', state: 'paused' })
    expect(fleetSnapshot().schedules.status).toBe('error')
    expect(fleetSnapshot().schedules.error).toBe('daemon offline')
    expect(fleetSnapshot().schedules.items.map((item) => item.id)).toEqual(['sch_1'])
  })

  it('creates a schedule through the port, resets a mismatched filter and reloads the list', async () => {
    const created = scheduleFixture({ id: 'sch_new', name: 'New' })
    let resolveCreate!: (value: unknown) => void
    const createPromise = new Promise((resolve) => { resolveCreate = resolve })
    request.mockImplementation(async (payload) => {
      if (payload.op === 'schedule.create') return createPromise
      if (payload.op === 'schedule.list') {
        return { schedules: payload.state === 'paused' ? [] : [created], nextCursor: null, total: 1 }
      }
      throw new Error(`unexpected ${payload.op}`)
    })
    await refreshFleetSchedules('paused')
    request.mockClear()
    const pending = createFleetSchedule(draftFixture())
    await flush()
    expect(fleetSnapshot().busy.create).toBe(true)
    resolveCreate({ schedule: created })
    const result = await pending
    expect(result).toEqual({ ok: true, value: created })
    expect(fleetSnapshot().busy.create).toBeUndefined()
    const createCall = payloads('schedule.create')[0]
    expect(createCall.draft).toEqual(draftFixture())
    expect(createCall.clientRequestId.startsWith('create-')).toBe(true)
    expect(createCall.clientRequestId.length).toBeLessThanOrEqual(200)
    expect(fleetSnapshot().schedules.filter).toBe('all')
    expect(fleetSnapshot().schedules.items.map((item) => item.id)).toEqual(['sch_new'])
  })

  it('keeps the filter when a created schedule matches it', async () => {
    const created = scheduleFixture({ id: 'sch_new', state: 'active' })
    request.mockImplementation(async (payload) => {
      if (payload.op === 'schedule.create') return { schedule: created }
      return { schedules: [created], nextCursor: null, total: 1 }
    })
    await refreshFleetSchedules('active')
    request.mockClear()
    await createFleetSchedule(draftFixture())
    expect(fleetSnapshot().schedules.filter).toBe('active')
    expect(payloads('schedule.list')[0]).toMatchObject({ state: 'active' })
  })

  it('updates with the current revision and drives pause and resume through the same patch', async () => {
    const schedule = scheduleFixture()
    const updated = { ...schedule, revision: 4, state: 'paused' as const }
    request.mockImplementation(async (payload) => {
      if (payload.op === 'schedule.update') return { schedule: updated }
      return { schedules: [updated], nextCursor: null, total: 1 }
    })
    const result = await setFleetScheduleState(schedule, 'paused')
    expect(result.ok).toBe(true)
    const updateCall = payloads('schedule.update')[0]
    expect(updateCall.scheduleId).toBe('sch_1')
    expect(updateCall.revision).toBe(3)
    expect(updateCall.patch).toEqual({ state: 'paused' })
    expect(updateCall.clientRequestId.startsWith('update-')).toBe(true)
    expect(ops()).toContain('schedule.list')

    request.mockClear()
    await updateFleetSchedule('sch_1', 4, { name: 'Renamed' })
    expect(payloads('schedule.update')[0].patch).toEqual({ name: 'Renamed' })
  })

  it('does not let an earlier refresh revive a deleted schedule or leave loading stuck', async () => {
    const schedule = scheduleFixture()
    const paused = scheduleFixture({ id: 'sch_p', state: 'paused' })
    let listCalls = 0
    let resolveFilter!: (value: unknown) => void
    request.mockImplementation(async (payload) => {
      switch (payload.op) {
        case 'schedule.list':
          listCalls += 1
          if (listCalls === 1) return { schedules: [schedule, paused], nextCursor: null, total: 2 }
          if (listCalls === 2) return new Promise((resolve) => { resolveFilter = resolve })
          return { schedules: [], nextCursor: null, total: 0 }
        case 'schedule.delete':
          return { deleted: true, scheduleId: schedule.id }
        default:
          throw new Error(`unexpected ${payload.op}`)
      }
    })
    await refreshFleetSchedules()
    setFleetScheduleFilter('active')
    await flush()
    expect(fleetSnapshot().schedules.status).toBe('loading')
    const deleted = await deleteFleetSchedule(schedule)
    expect(deleted).toEqual({ ok: true, value: true })
    expect(payloads('schedule.list').at(-1)).toMatchObject({ state: 'active' })
    expect(payloads('schedule.list').at(-1)?.cursor).toBeUndefined()
    expect(fleetSnapshot().schedules.items).toEqual([])
    expect(fleetSnapshot().schedules.total).toBe(0)
    expect(fleetSnapshot().schedules.filter).toBe('active')
    expect(fleetSnapshot().schedules.status).toBe('ready')
    expect(fleetSnapshot().schedules.loadingMore).toBe(false)
    resolveFilter({ schedules: [schedule], nextCursor: null, total: 1 })
    await flush()
    expect(fleetSnapshot().schedules.items).toEqual([])
    expect(fleetSnapshot().schedules.total).toBe(0)
    expect(fleetSnapshot().schedules.status).toBe('ready')
  })

  it('refills the current filter after deleting the last visible schedule with another page available', async () => {
    const first = Array.from({ length: 50 }, (_, i) => scheduleFixture({ id: 'plan-' + i, state: 'paused' }))
    const remaining = scheduleFixture({ id: 'remaining', state: 'paused' })
    request.mockResolvedValueOnce({ schedules: first, nextCursor: 'more', total: 51 })
    await refreshFleetSchedules('paused')
    for (const schedule of first) {
      request.mockResolvedValueOnce({ deleted: true, scheduleId: schedule.id })
      if (schedule === first.at(-1)) request.mockResolvedValueOnce({ schedules: [remaining], nextCursor: null, total: 1 })
      expect(await deleteFleetSchedule(schedule)).toEqual({ ok: true, value: true })
    }
    expect(fleetSnapshot().schedules).toMatchObject({
      filter: 'paused', status: 'ready', items: [remaining], total: 1, cursor: null, loadingMore: false
    })
    expect(payloads('schedule.list').at(-1)).toMatchObject({ state: 'paused' })
    expect(payloads('schedule.list').at(-1)?.cursor).toBeUndefined()
  })

  it('reports a failed refill without undoing the confirmed deletion or claiming the schedule list is empty', async () => {
    const first = scheduleFixture()
    const remaining = scheduleFixture({ id: 'sch_next' })
    request
      .mockResolvedValueOnce({ schedules: [first], nextCursor: 'more', total: 2 })
      .mockResolvedValueOnce({ deleted: true, scheduleId: first.id })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ schedules: [remaining], nextCursor: null, total: 1 })
    await refreshFleetSchedules()
    expect(await deleteFleetSchedule(first)).toEqual({ ok: true, value: true })
    expect(fleetSnapshot().schedules).toMatchObject({ status: 'error', error: 'offline', items: [], total: 1 })
    await refreshFleetSchedules()
    expect(fleetSnapshot().schedules).toMatchObject({ status: 'ready', items: [remaining], cursor: null })
  })

  it('does not let stale load-more or history replies resurrect a deleted schedule', async () => {
    const schedule = scheduleFixture()
    const extra = scheduleFixture({ id: 'sch_2', name: 'Second' })
    let resolveMore!: (value: unknown) => void
    let resolveHistory!: (value: unknown) => void
    let deleted = false
    request.mockImplementation(async (payload) => {
      switch (payload.op) {
        case 'schedule.list':
          if (payload.cursor === 'c1') return new Promise((resolve) => { resolveMore = resolve })
          if (deleted) return { schedules: [extra], nextCursor: null, total: 1 }
          return { schedules: [schedule], nextCursor: 'c1', total: 2 }
        case 'schedule.history':
          return new Promise((resolve) => { resolveHistory = resolve })
        case 'schedule.delete':
          deleted = true
          return { deleted: true, scheduleId: schedule.id }
        default:
          throw new Error(`unexpected ${payload.op}`)
      }
    })
    await refreshFleetSchedules()
    const more = loadMoreFleetSchedules()
    const history = refreshFleetHistory(schedule.id)
    await flush()
    await deleteFleetSchedule(schedule)
    resolveMore({ schedules: [extra, schedule], nextCursor: null, total: 2 })
    resolveHistory({ runs: [runFixture()], nextCursor: null, total: 1 })
    await Promise.all([more, history])
    expect(fleetSnapshot().schedules.items).toEqual([extra])
    expect(fleetSnapshot().schedules.total).toBe(1)
    expect(fleetSnapshot().schedules.loadingMore).toBe(false)
    expect(fleetSnapshot().histories[schedule.id]).toBeUndefined()
  })

  it('deletes with revision, removes the row and its history', async () => {
    const schedule = scheduleFixture()
    request.mockImplementation(async (payload) => {
      switch (payload.op) {
        case 'schedule.delete':
          return { deleted: true, scheduleId: schedule.id }
        case 'schedule.list':
          return { schedules: [schedule], nextCursor: null, total: 1 }
        case 'schedule.history':
          return { runs: [runFixture()], nextCursor: null, total: 1 }
        default:
          throw new Error(`unexpected ${payload.op}`)
      }
    })
    await refreshFleetSchedules()
    await refreshFleetHistory(schedule.id)
    request.mockClear()
    const result = await deleteFleetSchedule(schedule)
    expect(result).toEqual({ ok: true, value: true })
    const deleteCall = payloads('schedule.delete')[0]
    expect(deleteCall).toMatchObject({ scheduleId: 'sch_1', revision: 3 })
    expect(deleteCall.clientRequestId.startsWith('delete-')).toBe(true)
    expect(fleetSnapshot().schedules.items).toEqual([])
    expect(fleetSnapshot().schedules.total).toBe(0)
    expect(fleetSnapshot().histories.sch_1).toBeUndefined()
  })

  it('runs a schedule now and refreshes schedule list and open history', async () => {
    const schedule = scheduleFixture()
    let manualRun = runFixture({
      id: 'run_manual', trigger: 'manual', status: 'running', endedAt: null,
      origin: { kind: 'user', surface: 'desktop', machineId: 'mac1' }
    })
    request.mockImplementation(async (payload) => {
      switch (payload.op) {
        case 'schedule.list':
          return { schedules: [schedule], nextCursor: null, total: 1 }
        case 'schedule.history':
          return { runs: [manualRun], nextCursor: null, total: 1 }
        case 'schedule.run':
          manualRun = { ...manualRun, clientRequestId: payload.clientRequestId }
          return { run: manualRun }
        default:
          throw new Error(`unexpected ${payload.op}`)
      }
    })
    await refreshFleetSchedules()
    await refreshFleetHistory(schedule.id)
    request.mockClear()
    const result = await runFleetScheduleNow(schedule.id)
    expect(result.ok).toBe(true)
    expect(payloads('schedule.run')[0].scheduleId).toBe('sch_1')
    expect(payloads('schedule.run')[0].clientRequestId.startsWith('run-')).toBe(true)
    expect(ops()).toEqual(['schedule.run', 'schedule.list', 'schedule.history'])
    expect(fleetSnapshot().histories.sch_1.runs.map((run) => run.id)).toEqual(['run_manual'])
    expect(fleetSnapshot().busy['run:sch_1']).toBeUndefined()
  })

  it('stops a run and refreshes the loaded history', async () => {
    const schedule = scheduleFixture()
    const running = runFixture({ id: 'run_live', status: 'running', endedAt: null, stopReason: null })
    const stopped = runFixture({ id: 'run_live', status: 'stopped', stopReason: 'user' })
    request.mockImplementation(async (payload) => {
      switch (payload.op) {
        case 'schedule.history':
          return { runs: [stopped], nextCursor: null, total: 1 }
        case 'schedule.stop':
          return { run: stopped }
        default:
          throw new Error(`unexpected ${payload.op}`)
      }
    })
    await refreshFleetHistory(schedule.id)
    request.mockClear()
    const result = await stopFleetRun(schedule.id, running.id)
    expect(result).toEqual({ ok: true, value: stopped })
    expect(payloads('schedule.stop')[0]).toMatchObject({ scheduleId: 'sch_1', runId: 'run_live' })
    expect(ops()).toEqual(['schedule.stop', 'schedule.history'])
    expect(fleetSnapshot().histories.sch_1.runs[0].status).toBe('stopped')
  })

  async function recoverManualRun() {
    request.mockRejectedValueOnce(new Error('launch reply lost'))
    const { clientRequestId, scheduleId } = await runFleetScheduleNow('sch_1')
    const active = runFixture({
      id: 'manual-1', scheduleId, clientRequestId, trigger: 'manual', status: 'running', endedAt: null,
      origin: { kind: 'user', surface: 'desktop', machineId: 'issuer' }
    })
    request.mockResolvedValueOnce({ runs: [active], total: 1, nextCursor: null })
    await refreshFleetHistory(scheduleId)
    expect(fleetSnapshot().manualRun?.result).toEqual({ ok: true, value: active })
    return active
  }

  it.each(['running', 'unknown', 'stopped'] as const)('uses the actual %s stop reply when the history refresh fails', async (status) => {
    const active = await recoverManualRun()
    const reply = { ...active, status, stopReason: 'user', endedAt: status === 'stopped' ? 6000 : null }
    request.mockResolvedValueOnce({ run: reply }).mockRejectedValueOnce(new Error('history offline'))
    await stopFleetRun(active.scheduleId, active.id)
    const { manualRun, histories } = fleetSnapshot()
    expect(manualRun?.result).toEqual({ ok: true, value: reply })
    expect(histories.sch_1.manualRun).toEqual(manualRun)
    expect(histories.sch_1.status).toBe('error')
    expect(histories.sch_1.runs).toEqual([reply])
    expect(payloads('schedule.stop')[0].clientRequestId).not.toBe(active.clientRequestId)
  })

  it.each([
    ['plan', { scheduleId: 'other' }],
    ['run', { id: 'other' }],
    ['request', { clientRequestId: 'other' }],
    ['trigger', { trigger: 'scheduled' }],
    ['surface', { origin: { kind: 'user', surface: 'iphone', machineId: 'issuer' } }],
    ['issuer', { origin: { kind: 'user', surface: 'desktop', machineId: 'other' } }]
  ] as const)('does not use a stop reply with a different %s for the manual notice', async (_kind, changed) => {
    const active = await recoverManualRun()
    request.mockResolvedValueOnce({ run: { ...active, status: 'stopped', ...changed } })
      .mockResolvedValueOnce({ runs: [], total: 0, nextCursor: null })
    const result = await stopFleetRun(active.scheduleId, active.id)
    expect(result?.ok).toBe(false)
    expect(fleetSnapshot().manualRun?.result).toEqual({ ok: true, value: active })
  })

  it('does not adopt a stop receipt that matches the tracked run but not the requested target', async () => {
    const active = await recoverManualRun()
    request.mockResolvedValueOnce({ run: { ...active, status: 'stopped' } })
      .mockResolvedValueOnce({ runs: [], total: 0, nextCursor: null })
    await stopFleetRun(active.scheduleId, 'different-run')
    expect(fleetSnapshot().manualRun?.result).toEqual({ ok: true, value: active })
  })

  it('keeps an earlier terminal history observation when a delayed stop returns', async () => {
    const active = await recoverManualRun()
    const delayed = deferred()
    request.mockReturnValueOnce(delayed.promise)
    const stop = stopFleetRun(active.scheduleId, active.id)
    const done = { ...active, status: 'succeeded', endedAt: 6000 }
    request.mockResolvedValueOnce({ runs: [done], total: 1, nextCursor: null })
      .mockResolvedValueOnce({ runs: [active], total: 1, nextCursor: null })
    await refreshFleetHistory(active.scheduleId)
    delayed.resolve({ run: { ...active, status: 'stopped', endedAt: 7000 } })
    await stop
    expect(fleetSnapshot().manualRun?.result).toEqual({ ok: true, value: done })
    expect(fleetSnapshot().histories.sch_1.runs).toEqual([done])
  })

  it.each(['page', 'host'] as const)('ignores a stop from a previous %s without reading the replacement history', async (change) => {
    const active = await recoverManualRun()
    const delayed = deferred()
    request.mockReturnValueOnce(delayed.promise)
    const old = stopFleetRun(active.scheduleId, active.id)
    if (change === 'host') { installWindow(); resetFleetStore() }
    else releaseFleetSchedulePage()
    request.mockResolvedValueOnce({ runs: [], total: 0, nextCursor: null })
    await refreshFleetHistory(active.scheduleId)
    const newer = deferred()
    request.mockReturnValueOnce(newer.promise)
    const stop = stopFleetRun(active.scheduleId, active.id)
    delayed.resolve({ run: { ...active, status: 'stopped' } })
    expect(await old).toBeNull()
    expect(fleetSnapshot().manualRun).toBeNull()
    expect(fleetSnapshot().busy['stop:' + active.id]).toBe(true)
    expect(payloads('schedule.history')).toHaveLength(2)
    newer.reject(new Error('current stop failed'))
    expect(await stop).toEqual({ ok: false, error: 'current stop failed' })
    expect(fleetSnapshot().busy['stop:' + active.id]).toBeUndefined()
  })

  it('keeps an exact terminal observation when the launch reply and a stale snapshot arrive later', async () => {
    const delayed = deferred()
    request.mockReturnValueOnce(delayed.promise)
    const action = runFleetScheduleNow('sch_1')
    const { clientRequestId } = payloads('schedule.run')[0]
    const completed = runFixture({
      clientRequestId, trigger: 'manual', origin: { kind: 'user', surface: 'desktop', machineId: 'mac1' }
    })
    const starting = { ...completed, status: 'starting', endedAt: null }
    request.mockResolvedValueOnce({ runs: [completed], total: 1, nextCursor: null })
      .mockResolvedValueOnce({ schedules: [scheduleFixture()], total: 1, nextCursor: null })
      .mockResolvedValueOnce({ runs: [starting], total: 1, nextCursor: null })
    await refreshFleetHistory('sch_1')
    delayed.resolve({ run: starting })
    await action
    expect(fleetSnapshot().manualRun?.result).toEqual({ ok: true, value: completed })
    expect(fleetSnapshot().histories.sch_1.runs).toEqual([completed])
  })

  it('refreshes the first open history even when a different plan owns the notice', async () => {
    const older = deferred()
    request.mockResolvedValueOnce({ runs: [], total: 0, nextCursor: null })
    await refreshFleetHistory('sch_1')
    request.mockReturnValueOnce(older.promise)
    const first = runFleetScheduleNow('sch_1')
    const previous = payloads('schedule.run')[0]
    request.mockRejectedValueOnce(new Error('unconfirmed'))
    const latest = await runFleetScheduleNow('sch_2')
    const run = runFixture({
      trigger: 'manual', origin: { kind: 'user', surface: 'desktop' }, clientRequestId: previous.clientRequestId,
      status: 'running', endedAt: null
    })
    request.mockResolvedValueOnce({ runs: [run], total: 1, nextCursor: null })
    older.resolve({ run })
    await first
    expect(fleetSnapshot().manualRun).toEqual({
      scheduleId: 'sch_2', clientRequestId: latest.clientRequestId, result: { ok: false, error: 'unconfirmed' }
    })
    expect(fleetSnapshot().histories.sch_1.runs).toEqual([run])
    expect(payloads('schedule.history').map((query) => query.scheduleId)).toEqual(['sch_1', 'sch_1'])
  })

  it('preserves confirmed results per open plan when another plan is run and a replica is behind', async () => {
    const firstReply = deferred()
    const secondReply = deferred()
    request.mockResolvedValueOnce({ runs: [], total: 0, nextCursor: null })
      .mockResolvedValueOnce({ runs: [], total: 0, nextCursor: null })
      .mockReturnValueOnce(firstReply.promise)
      .mockReturnValueOnce(secondReply.promise)
    await refreshFleetHistory('sch_1')
    await refreshFleetHistory('sch_2')
    const first = runFleetScheduleNow('sch_1')
    const second = runFleetScheduleNow('sch_2')
    const [a, b] = payloads('schedule.run').map(({ scheduleId, clientRequestId }) => runFixture({
      id: 'run_' + scheduleId, scheduleId, clientRequestId, trigger: 'manual',
      origin: { kind: 'user', surface: 'desktop', machineId: 'mac1' }
    }))
    const stale = { ...a, status: 'starting', endedAt: null }
    request.mockResolvedValueOnce({ runs: [a], total: 1, nextCursor: null })
    await refreshFleetHistory('sch_1')
    request.mockImplementation(async (query) => {
      if (query.op === 'schedule.list') return { schedules: [scheduleFixture(), scheduleFixture({ id: 'sch_2' })], total: 2, nextCursor: null }
      if (query.op !== 'schedule.history') throw new Error(`unexpected ${query.op}`)
      return { runs: [query.scheduleId === 'sch_1' ? stale : b], total: 1, nextCursor: null }
    })
    firstReply.resolve({ run: stale })
    await first
    expect(fleetSnapshot().manualRun?.scheduleId).toBe('sch_2')
    expect(fleetSnapshot().histories.sch_1.runs).toEqual([a])
    secondReply.resolve({ run: b })
    await second
    await refreshFleetHistory('sch_1')
    expect(fleetSnapshot().histories.sch_1.runs).toEqual([a])
    expect(fleetSnapshot().histories.sch_2.runs).toEqual([b])
    expect(fleetSnapshot().manualRun?.result).toEqual({ ok: true, value: b })
  })

  it('rejects late history from a previous store when the new host reuses a schedule id', async () => {
    const oldRead = deferred()
    request.mockReturnValueOnce(oldRead.promise)
    const prior = refreshFleetHistory('sch_1')
    installWindow()
    resetFleetStore()
    request.mockResolvedValueOnce({ runs: [], total: 0, nextCursor: null })
    await refreshFleetHistory('sch_1')
    oldRead.resolve({ runs: [runFixture()], total: 1, nextCursor: null })
    await prior
    expect(fleetSnapshot().histories.sch_1.runs).toEqual([])
  })

  it('shares one launch receipt across overlapping actions on the same plan and admits a later retry', async () => {
    const inFlight = deferred()
    request.mockReturnValueOnce(inFlight.promise)
    const first = runFleetScheduleNow('sch_1')
    const second = runFleetScheduleNow('sch_1')
    const sent = payloads('schedule.run')
    const original = sent[0].clientRequestId
    expect(fleetSnapshot().busy['run:sch_1']).toBe(true)
    inFlight.reject(new Error('lost reply'))
    const [a, b] = await Promise.all([first, second])
    expect(sent).toHaveLength(1)
    expect(a).toMatchObject({ ok: false, clientRequestId: original, error: 'lost reply' })
    expect(b).toEqual(a)
    expect(fleetSnapshot().manualRun?.clientRequestId).toBe(original)
    expect(fleetSnapshot().busy['run:sch_1']).toBeUndefined()

    request.mockRejectedValueOnce(new Error('later attempt'))
    const later = await runFleetScheduleNow('sch_1')
    expect(later.clientRequestId).not.toBe(original)
    expect(payloads('schedule.run')).toHaveLength(2)
  })

  it('does not refresh a new host or release its busy button when an older launch settles', async () => {
    const previous = deferred()
    request.mockReturnValueOnce(previous.promise)
    const oldRun = runFleetScheduleNow('sch_1')
    const oldId = payloads('schedule.run')[0].clientRequestId
    installWindow()
    resetFleetStore()
    const next = deferred()
    request.mockResolvedValueOnce({ runs: [], total: 0, nextCursor: null })
      .mockReturnValueOnce(next.promise)
    await refreshFleetHistory('sch_1')
    const newRun = runFleetScheduleNow('sch_1')
    previous.resolve({ run: runFixture({
      trigger: 'manual', origin: { kind: 'user', surface: 'desktop' }, clientRequestId: oldId
    }) })
    await oldRun
    expect(fleetSnapshot().busy['run:sch_1']).toBe(true)
    expect(fleetSnapshot().histories.sch_1.runs).toEqual([])
    expect(payloads('schedule.history')).toHaveLength(1)
    next.reject(new Error('new host offline'))
    await newRun
    expect(fleetSnapshot().busy['run:sch_1']).toBeUndefined()
  })

  it('discards the previous page and ignores its pending launch and pagination after reopening', async () => {
    const more = deferred()
    const launch = deferred()
    request.mockResolvedValueOnce({ runs: [runFixture()], total: 2, nextCursor: 'more' })
      .mockReturnValueOnce(more.promise)
      .mockReturnValueOnce(launch.promise)
      .mockResolvedValueOnce({ runs: [], total: 0, nextCursor: null })
    await refreshFleetHistory('sch_1')
    const oldPage = loadMoreFleetHistory('sch_1')
    const oldRun = runFleetScheduleNow('sch_1')
    const { clientRequestId } = payloads('schedule.run')[0]
    releaseFleetSchedulePage()
    expect(fleetSnapshot().histories).toEqual({})
    expect(fleetSnapshot().manualRun).toBeNull()
    await refreshFleetHistory('sch_1')

    more.resolve({ runs: [runFixture({ id: 'older' })], total: 2, nextCursor: null })
    launch.resolve({ run: runFixture({ trigger: 'manual', origin: { kind: 'user', surface: 'desktop' }, clientRequestId }) })
    await Promise.all([oldPage, oldRun])
    expect(fleetSnapshot().histories.sch_1.runs).toEqual([])
    expect(fleetSnapshot().manualRun).toBeNull()
    expect(fleetSnapshot().busy['run:sch_1']).toBeUndefined()
    expect(ops()).toEqual(['schedule.history', 'schedule.history', 'schedule.run', 'schedule.history'])
  })

  it('checks an open history after an earlier run loses its reply without dispatching it twice', async () => {
    const delayed = deferred()
    request.mockResolvedValueOnce({ runs: [], total: 0, nextCursor: null })
      .mockReturnValueOnce(delayed.promise)
      .mockRejectedValueOnce(new Error('second reply lost'))
    await refreshFleetHistory('sch_1')
    const first = runFleetScheduleNow('sch_1')
    const second = await runFleetScheduleNow('sch_2')
    const match = runFixture({
      trigger: 'manual', origin: { kind: 'user', surface: 'desktop' }, clientRequestId: payloads('schedule.run')[0].clientRequestId
    })
    request.mockResolvedValueOnce({ runs: [match], total: 1, nextCursor: null })
    delayed.reject(new Error('first reply lost'))
    await first
    expect(fleetSnapshot().manualRun?.clientRequestId).toBe(second.clientRequestId)
    expect(fleetSnapshot().histories.sch_1.runs).toEqual([match])
    expect(ops()).toEqual(['schedule.history', 'schedule.run', 'schedule.run', 'schedule.history'])
  })

  it('ignores stale history responses and pages older runs', async () => {
    const runOld = runFixture({ id: 'run_old' })
    const runNew = runFixture({ id: 'run_new' })
    let resolveFirst!: (value: unknown) => void
    request
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
      .mockResolvedValueOnce({ runs: [runNew], nextCursor: 'older', total: 2 })
    const first = refreshFleetHistory('sch_1')
    const second = refreshFleetHistory('sch_1')
    await second
    resolveFirst({ runs: [runOld], nextCursor: null, total: 1 })
    await first
    expect(fleetSnapshot().histories.sch_1.runs.map((run) => run.id)).toEqual(['run_new'])

    request.mockResolvedValueOnce({ runs: [runNew, runOld], nextCursor: null, total: 2 })
    await loadMoreFleetHistory('sch_1')
    expect(payloads('schedule.history').at(-1)).toMatchObject({ cursor: 'older' })
    expect(fleetSnapshot().histories.sch_1.runs.map((run) => run.id)).toEqual(['run_new', 'run_old'])
  })

  it('keeps history errors visible without clearing loaded runs', async () => {
    const run = runFixture()
    request
      .mockResolvedValueOnce({ runs: [run], nextCursor: 'c', total: 2 })
      .mockRejectedValueOnce(new Error('history offline'))
    await refreshFleetHistory('sch_1')
    const result = await refreshFleetHistory('sch_1')
    expect(result).toEqual({ ok: false, error: 'history offline' })
    expect(fleetSnapshot().histories.sch_1.status).toBe('error')
    expect(fleetSnapshot().histories.sch_1.runs.map((item) => item.id)).toEqual(['run_1'])
    expect(fleetSnapshot().histories.sch_1.error).toBe('history offline')
  })

  it('rechecks a previously opened history without duplicating an in-flight read', async () => {
    const running = runFixture({ status: 'running', endedAt: null })
    const finished = runFixture({ status: 'succeeded' })
    const read = deferred()
    request.mockResolvedValueOnce({ runs: [running], nextCursor: null, total: 1 })
      .mockReturnValueOnce(read.promise)
    await refreshFleetHistory(running.scheduleId)

    ensureFleetHistory(running.scheduleId)
    ensureFleetHistory(running.scheduleId)
    expect(fleetSnapshot().histories[running.scheduleId]).toMatchObject({ status: 'loading', runs: [running] })
    expect(payloads('schedule.history')).toHaveLength(2)
    read.resolve({ runs: [finished], nextCursor: null, total: 1 })
    await flush()
    expect(fleetSnapshot().histories[running.scheduleId]).toMatchObject({ status: 'ready', runs: [finished] })
  })
})

describe('fleet sessions', () => {
  it('keeps the new session list and detail when reads from before reset finish last', async () => {
    const list = deferred()
    const detail = deferred()
    request.mockReturnValueOnce(list.promise).mockReturnValueOnce(detail.promise)
    const pendingList = refreshFleetSessions()
    const pendingDetail = openFleetSession('native:before', 'mac1')
    requestFleetEntry('sessions')
    const previousEntry = fleetSnapshot().fleetEntry
    resetFleetStore()
    const row = sessionRowFixture({ sessionKey: 'native:after', title: 'Current session' })
    request.mockResolvedValueOnce({ sessions: [row], nextCursor: null, total: 1 })
      .mockResolvedValueOnce({ session: row, items: [], nextSeq: null, hasMore: false })
    await refreshFleetSessions()
    await openFleetSession(row.sessionKey, 'mac2')
    requestFleetEntry('sessions')
    list.resolve({ sessions: [], nextCursor: null, total: 0 })
    detail.reject(new Error('previous host disconnected'))
    await Promise.all([pendingList, pendingDetail])
    expect(fleetSnapshot().sessions.items).toEqual([row])
    expect(fleetSnapshot().sessionDetail).toMatchObject({ sessionKey: row.sessionKey, status: 'ready', error: null })
    expect(fleetSnapshot().fleetEntry?.seq).not.toBe(previousEntry?.seq)
  })

  it('lists scheduled sessions separately and pages with dedupe', async () => {
    const row = sessionRowFixture()
    const second = sessionRowFixture({ sessionKey: 'native:def', title: 'Second' })
    request
      .mockResolvedValueOnce({ sessions: [row], nextCursor: 'c1', total: 2 })
      .mockResolvedValueOnce({ sessions: [row, second], nextCursor: null, total: 2 })
    await refreshFleetSessions()
    expect(payloads('session.list')[0]).toEqual({ op: 'session.list', limit: 20 })
    await loadMoreFleetSessions()
    expect(payloads('session.list')[1]).toEqual({ op: 'session.list', cursor: 'c1', limit: 20 })
    expect(fleetSnapshot().sessions.items.map((item) => item.sessionKey)).toEqual(['native:abc', 'native:def'])
  })

  it('reads a session, pages older items and closes cleanly', async () => {
    const summary = {
      sessionKey: 'native:abc',
      title: 'Nightly session',
      provider: 'claude',
      profile: null,
      cwd: '/srv/scry',
      activeRunId: null,
      status: 'idle',
      machineId: 'mac2'
    }
    const item = (seq: number) => ({
      itemId: `native:abc:${seq}`,
      seq,
      ordinal: seq,
      author: 'agent' as const,
      origin: 'local' as const,
      delivery: 'recorded',
      outcome: null,
      text: `message ${seq}`,
      textTruncated: false,
      nextTextOffset: null
    })
    const firstPage: FleetSessionReadPage = { session: summary, items: [item(10), item(11)], nextSeq: null, hasMore: true }
    const olderPage: FleetSessionReadPage = { session: summary, items: [item(8), item(9), item(10)], nextSeq: null, hasMore: false }
    request
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce(olderPage)
    await openFleetSession('native:abc', 'mac2')
    expect(payloads('session.read')[0]).toEqual({
      op: 'session.read',
      sessionKey: 'native:abc',
      machineId: 'mac2',
      view: 'turns',
      limit: 20
    })
    expect(fleetSnapshot().sessionDetail?.status).toBe('ready')
    await loadOlderFleetSession()
    expect(payloads('session.read')[1]).toMatchObject({ beforeSeq: 10, sessionKey: 'native:abc', machineId: 'mac2' })
    const page = fleetSnapshot().sessionDetail?.page
    expect(page?.items.map((entry) => entry.seq)).toEqual([8, 9, 10, 11])
    expect(page?.hasMore).toBe(false)

    closeFleetSession()
    expect(fleetSnapshot().sessionDetail).toBeNull()
  })

  it('records session read errors on the detail without throwing', async () => {
    request.mockRejectedValueOnce(new Error('session not found'))
    const result = await openFleetSession('native:missing', null)
    expect(result).toEqual({ ok: false, error: 'session not found' })
    expect(fleetSnapshot().sessionDetail?.status).toBe('error')
    expect(fleetSnapshot().sessionDetail?.error).toBe('session not found')
    expect(payloads('session.read')[0]).toEqual({
      op: 'session.read',
      sessionKey: 'native:missing',
      view: 'turns',
      limit: 20
    })
  })

  it('loads machines and keeps the error reason when the list fails', async () => {
    request.mockResolvedValueOnce({ machines: [machineFixture()] })
    await refreshFleetMachines()
    expect(fleetSnapshot().machines.items).toHaveLength(1)
    request.mockRejectedValueOnce(new Error('machine list failed'))
    await refreshFleetMachines()
    expect(fleetSnapshot().machines.status).toBe('error')
    expect(fleetSnapshot().machines.error).toBe('machine list failed')
    expect(fleetSnapshot().machines.items).toHaveLength(1)
  })
})

describe('fleet notification center', () => {
  it('loads notifications, switches to unread-only and pages', async () => {
    const unread = notificationFixture({ id: 'n1' })
    const read = notificationFixture({ id: 'n2', readAt: 9_999, title: 'Done' })
    const other = notificationFixture({ id: 'n3', title: 'Other' })
    request
      .mockResolvedValueOnce({ notifications: [unread, read], nextCursor: 'c1', total: 3, unread: 2 })
      .mockResolvedValueOnce({ notifications: [unread, read], nextCursor: 'c2', total: 2, unread: 2 })
    await refreshFleetNotifications()
    expect(payloads('notification.list')[0]).toEqual({ op: 'notification.list', limit: 100 })
    expect(fleetSnapshot().notifications.unread).toBe(2)
    expect(fleetSnapshot().unreadBadge).toBe(2)

    setFleetNotificationsUnreadOnly(true)
    await flush()
    expect(payloads('notification.list')[1]).toMatchObject({ unreadOnly: true, limit: 100 })
    expect(fleetSnapshot().notifications.unreadOnly).toBe(true)

    request.mockResolvedValueOnce({ notifications: [unread, other], nextCursor: null, total: 2, unread: 2 })
    await loadMoreFleetNotifications()
    expect(payloads('notification.list')[2]).toMatchObject({ unreadOnly: true, cursor: 'c2', limit: 100 })
    expect(fleetSnapshot().notifications.items.map((item) => item.id)).toEqual(['n1', 'n2', 'n3'])
  })

  it('marks one notification read and updates unread counts and the badge', async () => {
    const unread = notificationFixture({ id: 'n1' })
    const read = notificationFixture({ id: 'n2', readAt: 1 })
    request.mockImplementation(async (payload) => {
      if (payload.op === 'notification.list') {
        if (payload.unreadOnly && payload.limit === 1) {
          return { notifications: [], nextCursor: null, total: 2, unread: 1 }
        }
        return { notifications: [unread, read], nextCursor: null, total: 2, unread: 2 }
      }
      if (payload.op === 'notification.read') {
        return { notifications: [{ ...unread, readAt: 20_000 }] }
      }
      throw new Error(`unexpected ${payload.op}`)
    })
    await refreshFleetNotifications()
    request.mockClear()
    const result = await markFleetNotificationRead('n1')
    expect(result.ok).toBe(true)
    expect(payloads('notification.read')[0]).toEqual({ op: 'notification.read', ids: ['n1'] })
    expect(fleetSnapshot().notifications.items.find((item) => item.id === 'n1')?.readAt).toBe(20_000)
    expect(fleetSnapshot().notifications.unread).toBe(1)
    expect(fleetSnapshot().unreadBadge).toBe(1)
    expect(payloads('notification.list')[0]).toMatchObject({ unreadOnly: true, limit: 1 })
  })

  it('does not let an older notification refresh undo a confirmed read', async () => {
    const unread = notificationFixture({ id: 'n1' })
    const other = notificationFixture({ id: 'n2', title: 'Other' })
    let resolveList!: (value: unknown) => void
    let listCalls = 0
    request.mockImplementation(async (payload) => {
      if (payload.op === 'notification.list') {
        if (payload.unreadOnly && payload.limit === 1) {
          return { notifications: [], nextCursor: null, total: 2, unread: 1 }
        }
        listCalls += 1
        if (listCalls === 1) {
          return { notifications: [unread, other], nextCursor: null, total: 2, unread: 2 }
        }
        if (listCalls === 2) return new Promise((resolve) => { resolveList = resolve })
        return { notifications: [{ ...unread, readAt: 20_000 }, other], nextCursor: null, total: 2, unread: 1 }
      }
      if (payload.op === 'notification.read') {
        return { notifications: [{ ...unread, readAt: 20_000 }] }
      }
      throw new Error(`unexpected ${payload.op}`)
    })
    await refreshFleetNotifications()
    const stale = refreshFleetNotifications()
    await flush()
    const result = await markFleetNotificationRead('n1')
    expect(result.ok).toBe(true)
    resolveList({ notifications: [unread, other], nextCursor: null, total: 2, unread: 2 })
    await stale
    expect(fleetSnapshot().notifications.items.find((item) => item.id === 'n1')?.readAt).toBe(20_000)
    expect(fleetSnapshot().notifications.unread).toBe(1)
    expect(fleetSnapshot().unreadBadge).toBe(1)
    expect(fleetSnapshot().notifications.status).toBe('ready')
  })

  it('reloads the current all filter when mark-read interrupts a filter refresh', async () => {
    const unread = notificationFixture({ id: 'n1' })
    const read = notificationFixture({ id: 'n2', readAt: 5, title: 'Read earlier' })
    let allListCalls = 0
    let resolveAll!: (value: unknown) => void
    request.mockImplementation(async (payload) => {
      if (payload.op === 'notification.list') {
        if (payload.unreadOnly) {
          return { notifications: [unread], nextCursor: null, total: 1, unread: 1 }
        }
        allListCalls += 1
        if (allListCalls === 1) return new Promise((resolve) => { resolveAll = resolve })
        return { notifications: [{ ...unread, readAt: 20_000 }, read], nextCursor: null, total: 2, unread: 0 }
      }
      if (payload.op === 'notification.read') {
        return { notifications: [{ ...unread, readAt: 20_000 }] }
      }
      throw new Error(`unexpected ${payload.op}`)
    })
    setFleetNotificationsUnreadOnly(true)
    await flush()
    expect(fleetSnapshot().notifications.items.map((item) => item.id)).toEqual(['n1'])
    setFleetNotificationsUnreadOnly(false)
    await flush()
    expect(fleetSnapshot().notifications.status).toBe('loading')

    const result = await markFleetNotificationRead('n1')
    expect(result.ok).toBe(true)
    expect(fleetSnapshot().notifications.items.map((item) => item.id)).toEqual(['n1', 'n2'])
    expect(fleetSnapshot().notifications.items[0].readAt).toBe(20_000)
    expect(fleetSnapshot().notifications.total).toBe(2)
    expect(fleetSnapshot().notifications.unread).toBe(0)
    expect(fleetSnapshot().unreadBadge).toBe(0)
    expect(fleetSnapshot().notifications.status).toBe('ready')

    resolveAll({ notifications: [unread], nextCursor: null, total: 1, unread: 1 })
    await flush()
    expect(fleetSnapshot().notifications.items.map((item) => item.id)).toEqual(['n1', 'n2'])
    expect(fleetSnapshot().notifications.items[0].readAt).toBe(20_000)
    expect(fleetSnapshot().notifications.total).toBe(2)
    expect(fleetSnapshot().notifications.unread).toBe(0)
    expect(fleetSnapshot().notifications.status).toBe('ready')
  })

  it('removes a read notification from the unread-only list', async () => {
    const unread = notificationFixture({ id: 'n1' })
    const other = notificationFixture({ id: 'n3', title: 'Other' })
    request.mockResolvedValueOnce({ notifications: [unread, other], nextCursor: null, total: 2, unread: 2 })
    setFleetNotificationsUnreadOnly(true)
    await flush()
    request.mockReset()
    request.mockImplementation(async (payload) => {
      if (payload.op === 'notification.read') return { notifications: [{ ...unread, readAt: 5 }] }
      return { notifications: [other], nextCursor: null, total: 1, unread: 1 }
    })
    const result = await markFleetNotificationRead('n1')
    expect(result.ok).toBe(true)
    expect(ops()).toEqual(['notification.read', 'notification.list'])
    expect(payloads('notification.list')[0]).toMatchObject({ unreadOnly: true })
    expect(fleetSnapshot().notifications.items.map((item) => item.id)).toEqual(['n3'])
    expect(fleetSnapshot().notifications.unread).toBe(1)
  })

  it('keeps state truthful when marking read fails', async () => {
    const unread = notificationFixture({ id: 'n1' })
    request
      .mockResolvedValueOnce({ notifications: [unread], nextCursor: null, total: 1, unread: 1 })
      .mockRejectedValueOnce(new Error('read rejected'))
    await refreshFleetNotifications()
    const result = await markFleetNotificationRead('n1')
    expect(result).toEqual({ ok: false, error: 'read rejected' })
    expect(fleetSnapshot().notifications.items[0].readAt).toBeNull()
    expect(fleetSnapshot().notifications.unread).toBe(1)
    expect(fleetSnapshot().unreadBadge).toBe(1)
    expect(fleetSnapshot().busy['read:n1']).toBeUndefined()
    expect(fleetSnapshot().notifications.items[0].readAt).toBeNull()
  })

  it('marks all unread notifications across pages and chunks ids to the contract limit', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => notificationFixture({ id: `n${index}` }))
    const secondPage = Array.from({ length: 50 }, (_, index) => notificationFixture({ id: `n${100 + index}` }))
    request.mockImplementation(async (payload) => {
      if (payload.op === 'notification.list') {
        if (payload.unreadOnly && payload.limit === 1) {
          return { notifications: [], nextCursor: null, total: 0, unread: 0 }
        }
        if (payload.unreadOnly && payload.cursor === undefined) {
          return { notifications: firstPage, nextCursor: 'page2', total: 150, unread: 150 }
        }
        if (payload.unreadOnly && payload.cursor === 'page2') {
          return { notifications: secondPage, nextCursor: null, total: 150, unread: 150 }
        }
        return { notifications: [], nextCursor: null, total: 0, unread: 0 }
      }
      if (payload.op === 'notification.read') {
        return { notifications: payload.ids.map((id) => notificationFixture({ id, readAt: 1 })) }
      }
      throw new Error(`unexpected ${payload.op}`)
    })
    const result = await markAllFleetNotificationsRead()
    expect(result).toEqual({ ok: true, value: 150 })
    const reads = payloads('notification.read').map((payload) => payload.ids)
    expect(reads.map((ids) => ids.length)).toEqual([100, 50])
    expect(reads[0][0]).toBe('n0')
    expect(reads[1][49]).toBe('n149')
    expect(fleetSnapshot().unreadBadge).toBe(0)
    expect(fleetSnapshot().notifications.unread).toBe(0)
    expect(fleetSnapshot().busy.readAll).toBeUndefined()
  })

  it('keeps the last known badge when the unread refresh fails', async () => {
    request.mockResolvedValueOnce({ notifications: [], nextCursor: null, total: 0, unread: 4 })
    await refreshFleetUnreadBadge()
    expect(fleetSnapshot().unreadBadge).toBe(4)
    request.mockRejectedValueOnce(new Error('offline'))
    const result = await refreshFleetUnreadBadge()
    expect(result).toEqual({ ok: false, error: 'offline' })
    expect(fleetSnapshot().unreadBadge).toBe(4)
  })

  it('keeps a newer badge snapshot when an older list refresh arrives late', async () => {
    const unread = notificationFixture({ id: 'n1' })
    const listReply = deferred()
    request
      .mockImplementationOnce(() => listReply.promise)
      .mockResolvedValueOnce({ notifications: [], nextCursor: null, total: 3, unread: 1 })
    const refreshing = refreshFleetNotifications()
    await refreshFleetUnreadBadge()
    expect(fleetSnapshot().notifications.unread).toBe(1)
    expect(fleetSnapshot().unreadBadge).toBe(1)

    listReply.resolve({ notifications: [unread], nextCursor: null, total: 1, unread: 3 })
    await refreshing
    expect(fleetSnapshot().notifications.unread).toBe(1)
    expect(fleetSnapshot().unreadBadge).toBe(1)
    expect(fleetSnapshot().notifications.items.map((item) => item.id)).toEqual(['n1'])
    expect(fleetSnapshot().notifications.status).toBe('ready')
  })

  it('keeps a newer list snapshot when an older badge reply arrives late', async () => {
    const badgeReply = deferred()
    request
      .mockImplementationOnce(() => badgeReply.promise)
      .mockResolvedValueOnce({
        notifications: [notificationFixture({ id: 'n1' })],
        nextCursor: null,
        total: 1,
        unread: 2
      })
    const badge = refreshFleetUnreadBadge()
    await refreshFleetNotifications()
    expect(fleetSnapshot().notifications.unread).toBe(2)
    expect(fleetSnapshot().unreadBadge).toBe(2)

    badgeReply.resolve({ notifications: [], nextCursor: null, total: 5, unread: 5 })
    await badge
    expect(fleetSnapshot().notifications.unread).toBe(2)
    expect(fleetSnapshot().unreadBadge).toBe(2)
  })

  it('does not let a later-started failed read suppress an earlier successful snapshot', async () => {
    const listReply = deferred()
    request
      .mockImplementationOnce(() => listReply.promise)
      .mockRejectedValueOnce(new Error('badge offline'))
    const list = refreshFleetNotifications()
    const badge = refreshFleetUnreadBadge()
    expect(await badge).toEqual({ ok: false, error: 'badge offline' })
    listReply.resolve({ notifications: [], nextCursor: null, total: 4, unread: 4 })
    await list
    expect(fleetSnapshot().notifications.unread).toBe(4)
    expect(fleetSnapshot().unreadBadge).toBe(4)
    expect(fleetSnapshot().notifications.status).toBe('ready')

    const badgeReply = deferred()
    request
      .mockImplementationOnce(() => badgeReply.promise)
      .mockRejectedValueOnce(new Error('list offline'))
    const earlierBadge = refreshFleetUnreadBadge()
    const laterList = refreshFleetNotifications()
    expect(await laterList).toEqual({ ok: false, error: 'list offline' })
    badgeReply.resolve({ notifications: [], nextCursor: null, total: 4, unread: 4 })
    await earlierBadge
    expect(fleetSnapshot().notifications.unread).toBe(4)
    expect(fleetSnapshot().unreadBadge).toBe(4)
  })

  it('keeps notifications.unread and the badge on the same confirmed snapshot', async () => {
    request
      .mockResolvedValueOnce({
        notifications: [notificationFixture({ id: 'n1' })],
        nextCursor: null,
        total: 1,
        unread: 2
      })
      .mockResolvedValueOnce({ notifications: [], nextCursor: null, total: 2, unread: 0 })
    await refreshFleetNotifications()
    await refreshFleetUnreadBadge()
    expect(fleetSnapshot().notifications.unread).toBe(0)
    expect(fleetSnapshot().unreadBadge).toBe(0)
  })

  it('fences older reads when loadMore succeeds and when a newer badge succeeds first', async () => {
    request.mockResolvedValueOnce({
      notifications: [notificationFixture({ id: 'n1' })],
      nextCursor: 'c1',
      total: 2,
      unread: 2
    })
    await refreshFleetNotifications()

    const oldBadgeReply = deferred()
    request.mockImplementationOnce(() => oldBadgeReply.promise)
    const oldBadge = refreshFleetUnreadBadge()
    request.mockResolvedValueOnce({
      notifications: [notificationFixture({ id: 'n2' })],
      nextCursor: null,
      total: 2,
      unread: 1
    })
    await loadMoreFleetNotifications()
    expect(fleetSnapshot().notifications.items.map((item) => item.id)).toEqual(['n1', 'n2'])
    expect(fleetSnapshot().notifications.unread).toBe(1)
    expect(fleetSnapshot().unreadBadge).toBe(1)
    oldBadgeReply.resolve({ notifications: [], nextCursor: null, total: 4, unread: 4 })
    await oldBadge
    expect(fleetSnapshot().notifications.unread).toBe(1)
    expect(fleetSnapshot().unreadBadge).toBe(1)

    request.mockResolvedValueOnce({
      notifications: [notificationFixture({ id: 'n1' })],
      nextCursor: 'c1',
      total: 2,
      unread: 2
    })
    await refreshFleetNotifications()
    const moreReply = deferred()
    request.mockImplementationOnce(() => moreReply.promise)
    const more = loadMoreFleetNotifications()
    request.mockResolvedValueOnce({ notifications: [], nextCursor: null, total: 1, unread: 1 })
    await refreshFleetUnreadBadge()
    moreReply.resolve({
      notifications: [notificationFixture({ id: 'n2' })],
      nextCursor: null,
      total: 2,
      unread: 2
    })
    await more
    expect(fleetSnapshot().notifications.unread).toBe(1)
    expect(fleetSnapshot().unreadBadge).toBe(1)
  })

  it('fences in-flight notification reads across a store reset', async () => {
    const oldListReply = deferred()
    const oldBadgeReply = deferred()
    request
      .mockImplementationOnce(() => oldListReply.promise)
      .mockImplementationOnce(() => oldBadgeReply.promise)
    const staleList = refreshFleetNotifications()
    const staleBadge = refreshFleetUnreadBadge()
    resetFleetStore()
    request
      .mockResolvedValueOnce({
        notifications: [notificationFixture({ id: 'n_new' })],
        nextCursor: null,
        total: 1,
        unread: 2
      })
      .mockResolvedValueOnce({ notifications: [], nextCursor: null, total: 2, unread: 2 })
    await Promise.all([refreshFleetNotifications(), refreshFleetUnreadBadge()])
    expect(fleetSnapshot().notifications.items.map((item) => item.id)).toEqual(['n_new'])
    expect(fleetSnapshot().notifications.unread).toBe(2)
    expect(fleetSnapshot().unreadBadge).toBe(2)

    oldListReply.resolve({
      notifications: [notificationFixture({ id: 'n_old' })],
      nextCursor: null,
      total: 9,
      unread: 9
    })
    oldBadgeReply.resolve({ notifications: [], nextCursor: null, total: 9, unread: 9 })
    await Promise.all([staleList, staleBadge])
    expect(fleetSnapshot().notifications.items.map((item) => item.id)).toEqual(['n_new'])
    expect(fleetSnapshot().notifications.unread).toBe(2)
    expect(fleetSnapshot().unreadBadge).toBe(2)
  })

  it('does not show a guessed unread count when the post-read recount fails', async () => {
    const unread = notificationFixture({ id: 'n1' })
    request
      .mockResolvedValueOnce({ notifications: [unread], nextCursor: null, total: 1, unread: 1 })
      .mockResolvedValueOnce({ notifications: [{ ...unread, readAt: 20_000 }] })
      .mockRejectedValueOnce(new Error('recount offline'))
    await refreshFleetNotifications()
    const result = await markFleetNotificationRead('n1')
    expect(result.ok).toBe(true)
    expect(fleetSnapshot().notifications.items[0].readAt).toBe(20_000)
    expect(fleetSnapshot().notifications.unread).toBeNull()
    expect(fleetSnapshot().unreadBadge).toBeNull()
  })

  it('recounts from the host after a read without double-subtracting a concurrent read', async () => {
    const unread = notificationFixture({ id: 'n1' })
    const other = notificationFixture({ id: 'n2', title: 'Other' })
    const readReply = deferred()
    const recountReply = deferred()
    request
      .mockResolvedValueOnce({ notifications: [unread, other], nextCursor: null, total: 2, unread: 2 })
      .mockImplementationOnce(() => readReply.promise)
      .mockResolvedValueOnce({ notifications: [], nextCursor: null, total: 1, unread: 1 })
      .mockImplementationOnce(() => recountReply.promise)
    await refreshFleetNotifications()
    const marking = markFleetNotificationRead('n1')
    await flush()
    await refreshFleetUnreadBadge()
    expect(fleetSnapshot().notifications.unread).toBe(1)
    expect(fleetSnapshot().unreadBadge).toBe(1)

    readReply.resolve({ notifications: [{ ...unread, readAt: 20_000 }] })
    await flush()
    expect(fleetSnapshot().notifications.unread).toBeNull()
    expect(fleetSnapshot().unreadBadge).toBeNull()

    recountReply.resolve({ notifications: [], nextCursor: null, total: 1, unread: 1 })
    expect((await marking).ok).toBe(true)
    expect(fleetSnapshot().notifications.unread).toBe(1)
    expect(fleetSnapshot().unreadBadge).toBe(1)
  })

  it('keeps mark-all unread counts unknown when host recounts fail', async () => {
    const unread = notificationFixture({ id: 'n1' })
    request.mockResolvedValueOnce({ notifications: [unread], nextCursor: null, total: 1, unread: 1 })
    await refreshFleetNotifications()
    request
      .mockResolvedValueOnce({ notifications: [unread], nextCursor: null, total: 1, unread: 1 })
      .mockResolvedValueOnce({ notifications: [{ ...unread, readAt: 1 }] })
      .mockRejectedValueOnce(new Error('list offline'))
      .mockRejectedValueOnce(new Error('badge offline'))
    const result = await markAllFleetNotificationsRead()
    expect(result).toEqual({ ok: true, value: 1 })
    expect(fleetSnapshot().notifications.unread).toBeNull()
    expect(fleetSnapshot().unreadBadge).toBeNull()
  })

  it('fences each confirmed mark-all batch and ignores late snapshots after a partial failure', async () => {
    const batch = Array.from({ length: 100 }, (_, index) => notificationFixture({ id: `n${index}` }))
    const tail = notificationFixture({ id: 'n100' })
    request.mockResolvedValueOnce({
      notifications: [batch[0]],
      nextCursor: null,
      total: 101,
      unread: 101
    })
    await refreshFleetNotifications()
    const staleListReply = deferred()
    const staleBadgeReply = deferred()
    request
      .mockImplementationOnce(() => staleListReply.promise)
      .mockImplementationOnce(() => staleBadgeReply.promise)
    const staleList = refreshFleetNotifications()
    const staleBadge = refreshFleetUnreadBadge()
    request
      .mockResolvedValueOnce({ notifications: batch, nextCursor: 'page2', total: 101, unread: 101 })
      .mockResolvedValueOnce({ notifications: [tail], nextCursor: null, total: 101, unread: 101 })
      .mockResolvedValueOnce({ notifications: batch.map((item) => ({ ...item, readAt: 1 })) })
      .mockRejectedValueOnce(new Error('second batch offline'))
      .mockRejectedValueOnce(new Error('recount list offline'))
      .mockRejectedValueOnce(new Error('recount badge offline'))
    const result = await markAllFleetNotificationsRead()
    expect(result).toEqual({ ok: false, error: 'second batch offline' })
    const writes = payloads('notification.read').map((payload) => payload.ids)
    expect(writes.map((ids) => ids.length)).toEqual([100, 1])
    expect(writes.flat()).toHaveLength(101)
    expect(fleetSnapshot().notifications.unread).toBeNull()
    expect(fleetSnapshot().unreadBadge).toBeNull()
    expect(fleetSnapshot().notifications.status).toBe('error')

    staleListReply.resolve({
      notifications: [notificationFixture({ id: 'n_stale' })],
      nextCursor: null,
      total: 101,
      unread: 101
    })
    staleBadgeReply.resolve({ notifications: [], nextCursor: null, total: 101, unread: 101 })
    await Promise.all([staleList, staleBadge])
    expect(fleetSnapshot().notifications.items.map((item) => item.id)).toEqual(['n0'])
    expect(fleetSnapshot().notifications.unread).toBeNull()
    expect(fleetSnapshot().unreadBadge).toBeNull()
  })

  it('keeps the confirmed snapshot when mark-all fails before writing any batch', async () => {
    const unread = notificationFixture({ id: 'n1' })
    request.mockResolvedValueOnce({ notifications: [unread], nextCursor: null, total: 1, unread: 1 })
    await refreshFleetNotifications()
    request
      .mockResolvedValueOnce({ notifications: [unread], nextCursor: null, total: 1, unread: 1 })
      .mockRejectedValueOnce(new Error('first batch offline'))
      .mockRejectedValueOnce(new Error('recount list offline'))
      .mockRejectedValueOnce(new Error('recount badge offline'))
    const result = await markAllFleetNotificationsRead()
    expect(result).toEqual({ ok: false, error: 'first batch offline' })
    expect(payloads('notification.read').map((payload) => payload.ids)).toEqual([['n1']])
    expect(fleetSnapshot().notifications.unread).toBe(1)
    expect(fleetSnapshot().unreadBadge).toBe(1)
    expect(fleetSnapshot().notifications.status).toBe('error')
  })

  it('keeps the confirmed snapshot when mark-all has nothing to write and recounts fail', async () => {
    const unread = notificationFixture({ id: 'n1' })
    request.mockResolvedValueOnce({ notifications: [unread], nextCursor: null, total: 1, unread: 1 })
    await refreshFleetNotifications()
    request
      .mockResolvedValueOnce({ notifications: [], nextCursor: null, total: 0, unread: 0 })
      .mockRejectedValueOnce(new Error('recount list offline'))
      .mockRejectedValueOnce(new Error('recount badge offline'))
    const result = await markAllFleetNotificationsRead()
    expect(result).toEqual({ ok: true, value: 0 })
    expect(ops().filter((op) => op === 'notification.read')).toEqual([])
    expect(fleetSnapshot().notifications.unread).toBe(1)
    expect(fleetSnapshot().unreadBadge).toBe(1)
  })
})

describe('fleet locale and entry', () => {
  it('persists the locale and restores it after a reset', () => {
    setFleetLocale('en')
    expect(storage.get('scry.fleet.locale')).toBe('en')
    resetFleetStore()
    expect(fleetSnapshot().locale).toBe('en')
    setFleetLocale('zh')
    expect(storage.get('scry.fleet.locale')).toBe('zh')
    expect(pickFleetCopy(fleetSnapshot().locale).page.title).toBe('定时任务')
  })

  it('falls back to Chinese when stored locale is unknown', () => {
    storage.set('scry.fleet.locale', 'fr')
    resetFleetStore()
    expect(fleetSnapshot().locale).toBe('zh')
  })

  it('delivers a one-shot fleet tab entry', () => {
    expect(consumeFleetEntry()).toBeNull()
    requestFleetEntry('sessions')
    expect(fleetSnapshot().fleetEntry?.tab).toBe('sessions')
    expect(consumeFleetEntry()).toBe('sessions')
    expect(fleetSnapshot().fleetEntry).toBeNull()
    expect(consumeFleetEntry()).toBeNull()
  })
})
