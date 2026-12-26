import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { FleetOrigin, ScheduleDraft } from '../shared/fleet'
import { nextOccurrence } from '../shared/fleet-clock'
import { createFleetSchedulerCore } from './fleet-scheduler-core'
import { createHarness } from './fleet-scheduler-test-harness'
import { createFleetStore, type FleetDatabase, type FleetStore } from './fleet-store'
import { createFleetService, type FleetServiceCaller } from './fleet-service'

const dirs: string[] = []
const closers: Array<() => void> = []
let now = 1_000_000

afterEach(() => {
  for (const close of closers.splice(0)) close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const origin: FleetOrigin = { kind: 'user', surface: 'desktop', machineId: 'mac-a' }
const caller: FleetServiceCaller = { origin, permissionCeiling: 'default' }

function draft(overrides: Partial<ScheduleDraft> = {}): ScheduleDraft {
  return {
    name: 'Atomic check',
    prompt: 'Run the tests and report failures.',
    trigger: { kind: 'interval', everyMs: 60_000, anchorAt: 0 },
    workspace: { kind: 'git_repo', repository: 'github.com/acme/scry', branch: 'main' },
    placement: { mode: 'auto' },
    strict: false,
    models: { preferred: { provider: 'codex', model: 'gpt-5-codex' }, fallbacks: [] },
    notification: { policy: 'failure', channels: ['center'] },
    overlap: 'skip',
    dependsOn: [],
    ...overrides
  }
}

interface FlakyDatabase {
  db: FleetDatabase
  arm(match: string): void
}

/** Wraps the real SQLite handle and fails one prepared statement mid-transaction on demand. */
function flakyDatabase(native: DatabaseSync): FlakyDatabase {
  let failMatch: string | null = null
  const db: FleetDatabase = {
    prepare(sql) {
      if (failMatch !== null && sql.includes(failMatch)) {
        failMatch = null
        throw new Error(`injected failure: ${sql}`)
      }
      return native.prepare(sql) as unknown as ReturnType<FleetDatabase['prepare']>
    },
    exec(sql) {
      return native.exec(sql)
    }
  }
  return {
    db,
    arm(match) {
      failMatch = match
    }
  }
}

function openTemp() {
  const dir = mkdtempSync(join(tmpdir(), 'scry-fleet-atomic-'))
  dirs.push(dir)
  const h = createHarness({ now })
  const clock = { ...h.clock, now: () => now }
  function open() {
    const native = new DatabaseSync(join(dir, 'fleet.db'))
    closers.push(() => { if (native.isOpen) native.close() })
    const flaky = flakyDatabase(native)
    const store = createFleetStore(flaky.db, 'mac-a', { clock: clock.now })
    const scheduler = createFleetSchedulerCore({ ...h.deps, clock, store })
    const service = createFleetService({ store, scheduler, clock })
    return { native, flaky, store, service }
  }
  return { ...open(), h, open }
}

function changeCount(native: DatabaseSync, scheduleId: string): number {
  const row = native
    .prepare('SELECT COUNT(*) AS n FROM fleet_change WHERE entity_kind = ? AND entity_id = ?')
    .get('schedule', scheduleId) as { n: number } | undefined
  return Number(row?.n ?? 0)
}

function receiptCount(native: DatabaseSync, requestId: string): number {
  const row = native
    .prepare("SELECT COUNT(*) AS n FROM fleet_idempotency WHERE client_request_id LIKE '%|' || ?")
    .get(requestId) as { n: number } | undefined
  return Number(row?.n ?? 0)
}

describe('durable fleet stop requests', () => {
  function fixture() {
    const current = openTemp()
    const { schedule } = current.store.createSchedule({ draft: draft(), origin, permissionCeiling: 'full_access' })
    const privileged: FleetServiceCaller = { origin, permissionCeiling: 'full_access' }
    function stopRequest(status: 'running' | 'pending' = 'running') {
      const { run } = current.store.createRun({
        scheduleId: schedule.id, trigger: 'manual', scheduledFor: now, status, origin
      })
      return {
        op: 'schedule.stop' as const, scheduleId: schedule.id, runId: run.id,
        reason: 'cancel', clientRequestId: 'stop-once'
      }
    }
    return { ...current, privileged, stopRequest }
  }

  it.each(['accepted', 'unknown'] as const)('replays %s stops across retries and restart without stopping twice', async (status) => {
    const t = fixture()
    const request = t.stopRequest()
    t.h.setStop(() => ({ status }))
    const expected = status === 'accepted' ? { status: 'running', stopReason: 'user' } : { status: 'unknown' }
    const results = await Promise.all([t.service.request(request, t.privileged), t.service.request(request, t.privileged)])
    for (const result of results) expect(result.run).toMatchObject(expected)
    expect(t.h.stopCalls).toHaveLength(1)

    t.native.close()
    now += 1_000
    const { service } = t.open()
    await expect(service.request(request, t.privileged)).resolves.toMatchObject({ run: expected })
    await expect(service.request(request, caller)).rejects.toMatchObject({ code: 'permission_ceiling_exceeded' })
    await expect(service.request({ ...request, reason: 'other' }, t.privileged))
      .rejects.toMatchObject({ code: 'idempotency_conflict' })
    await expect(service.request(request, { ...t.privileged, origin: { kind: 'agent', sessionKey: 'another' } }))
      .rejects.toMatchObject({ code: 'idempotency_conflict' })
    expect(t.h.stopCalls).toHaveLength(1)

    t.h.setStop(() => ({ status: 'stopped' }))
    const confirmed = await service.request({ ...request, clientRequestId: 'new-stop' }, t.privileged)
    expect(confirmed.run.status).toBe('stopped')
    await expect(service.request(request, t.privileged)).resolves.toEqual(confirmed)
    await expect(service.request({ ...request, reason: 'other' }, t.privileged))
      .rejects.toMatchObject({ code: 'idempotency_conflict' })
    expect(t.h.stopCalls).toHaveLength(2)
  })

  it('never contacts the executor before the stop receipt is durable', async () => {
    const t = fixture()
    const request = t.stopRequest()
    t.flaky.arm('INSERT INTO fleet_idempotency')
    await expect(t.service.request(request, t.privileged)).rejects.toThrow('injected failure')
    expect(t.h.stopCalls).toHaveLength(0)
    await expect(t.service.request(request, t.privileged)).resolves.toMatchObject({ run: { status: 'stopped' } })
    expect(t.h.stopCalls).toHaveLength(1)
  })

  it('does not report acceptance or send a second stop if the outcome could not be persisted', async () => {
    const t = fixture()
    const request = t.stopRequest()
    t.flaky.arm('UPDATE fleet_run SET')
    await expect(t.service.request(request, t.privileged)).rejects.toThrow('injected failure')
    t.native.close()
    const { service } = t.open()
    await expect(service.request(request, t.privileged)).rejects.toMatchObject({ code: 'outcome_unknown' })
    expect(t.h.stopCalls).toHaveLength(1)
  })

  it('does not share a stop receipt across paired phones on the same host', async () => {
    const t = fixture()
    const request = t.stopRequest()
    const phone: FleetServiceCaller = {
      origin: { kind: 'user', surface: 'iphone', machineId: 'mac-a' },
      permissionCeiling: 'full_access', deviceId: 'one'
    }
    t.h.setStop(() => ({ status: 'accepted' }))
    await t.service.request(request, phone)
    await expect(t.service.request(request, { ...phone, deviceId: 'two' }))
      .rejects.toMatchObject({ code: 'idempotency_conflict' })
    expect(t.h.stopCalls).toHaveLength(1)
  })

  it('commits a pending cancellation and its receipt together and rejects reuse for a different run', async () => {
    const t = fixture()
    const request = t.stopRequest('pending')
    t.flaky.arm('UPDATE fleet_run SET')
    await expect(t.service.request(request, t.privileged)).rejects.toThrow('injected failure')
    expect(receiptCount(t.native, request.clientRequestId)).toBe(0)
    expect(t.store.getRun(request.runId)?.status).toBe('pending')
    await expect(t.service.request(request, t.privileged)).resolves.toMatchObject({ run: { status: 'stopped' } })
    const other = t.stopRequest('pending')
    await expect(t.service.request(other, t.privileged)).rejects.toMatchObject({ code: 'idempotency_conflict' })
    expect(t.store.getRun(other.runId)?.status).toBe('pending')
    expect(t.h.stopCalls).toHaveLength(0)
  })
})

describe('fleet service atomic schedule persistence', () => {
  it('writes plan, nextRunAt, receipt and change log in one transaction', async () => {
    const { native, service } = openTemp()
    const createRequest = { op: 'schedule.create' as const, clientRequestId: 'create-atomic', draft: draft() }
    const created = await service.request(createRequest, caller)

    expect(created.schedule).toMatchObject({ revision: 1, state: 'active', nextRunAt: nextOccurrence(draft().trigger, now) })
    expect(changeCount(native, created.schedule.id)).toBe(1)
    expect(receiptCount(native, 'create-atomic')).toBe(1)

    const cron = { kind: 'cron' as const, expression: '0 3 * * *', timezone: 'UTC' }
    const edited = await service.request(
      {
        op: 'schedule.update',
        scheduleId: created.schedule.id,
        revision: created.schedule.revision,
        patch: { trigger: cron },
        clientRequestId: 'edit-atomic'
      },
      caller
    )
    expect(edited.schedule).toMatchObject({ revision: 2, state: 'active', nextRunAt: nextOccurrence(cron, now) })
    expect(changeCount(native, created.schedule.id)).toBe(2)
    expect(receiptCount(native, 'edit-atomic')).toBe(1)

    const paused = await service.request(
      {
        op: 'schedule.update',
        scheduleId: created.schedule.id,
        revision: edited.schedule.revision,
        patch: { state: 'paused' },
        clientRequestId: 'pause-atomic'
      },
      caller
    )
    expect(paused.schedule).toMatchObject({ revision: 3, state: 'paused', nextRunAt: null })
    expect(changeCount(native, created.schedule.id)).toBe(3)

    now += 10_000_000
    const resumed = await service.request(
      {
        op: 'schedule.update',
        scheduleId: created.schedule.id,
        revision: paused.schedule.revision,
        patch: { state: 'active' },
        clientRequestId: 'resume-atomic'
      },
      caller
    )
    expect(resumed.schedule).toMatchObject({ revision: 4, state: 'active', nextRunAt: nextOccurrence(cron, now) })
    expect(changeCount(native, created.schedule.id)).toBe(4)
  })

  it('rolls back schedule, receipt and change log when create fails before commit', async () => {
    const { native, flaky, store, service } = openTemp()
    const request = { op: 'schedule.create' as const, clientRequestId: 'create-fail', draft: draft() }
    flaky.arm('fleet_change')
    await expect(service.request(request, caller)).rejects.toThrow(/injected failure/)

    expect(store.listSchedules().total).toBe(0)
    expect(receiptCount(native, 'create-fail')).toBe(0)
    expect(changeCount(native, 'anything')).toBe(0)

    const created = await service.request(request, caller)
    expect(created.schedule).toMatchObject({ revision: 1, state: 'active', nextRunAt: nextOccurrence(draft().trigger, now) })
    expect(changeCount(native, created.schedule.id)).toBe(1)
    expect(receiptCount(native, 'create-fail')).toBe(1)
  })

  it('rolls back schedule update and receipt when update fails before commit', async () => {
    const { native, flaky, store, service } = openTemp()
    const created = await service.request(
      { op: 'schedule.create', clientRequestId: 'create-base', draft: draft() },
      caller
    )
    const before = store.getScheduleRecord(created.schedule.id)
    const editRequest = {
      op: 'schedule.update' as const,
      scheduleId: created.schedule.id,
      revision: created.schedule.revision,
      patch: { trigger: { kind: 'cron' as const, expression: '0 3 * * *', timezone: 'UTC' } },
      clientRequestId: 'edit-fail'
    }
    flaky.arm('fleet_change')
    await expect(service.request(editRequest, caller)).rejects.toThrow(/injected failure/)

    expect(store.getScheduleRecord(created.schedule.id)).toEqual(before)
    expect(receiptCount(native, 'edit-fail')).toBe(0)
    expect(changeCount(native, created.schedule.id)).toBe(1)

    now += 5_000
    const edited = await service.request(editRequest, caller)
    expect(edited.schedule).toMatchObject({ revision: 2, state: 'active', nextRunAt: nextOccurrence({ kind: 'cron', expression: '0 3 * * *', timezone: 'UTC' }, now) })
    expect(changeCount(native, created.schedule.id)).toBe(2)
    expect(receiptCount(native, 'edit-fail')).toBe(1)
  })

  it('replays create and update across time without mutating progressed, paused or deleted plans', async () => {
    const { store, service } = openTemp()
    const createRequest = { op: 'schedule.create' as const, clientRequestId: 'create-replay', draft: draft() }
    const created = await service.request(createRequest, caller)
    now += 120_000
    const createReplay = await service.request(createRequest, caller)
    expect(createReplay.schedule).toEqual(created.schedule)
    expect(store.listSchedules().total).toBe(1)
    expect(store.getSchedule(created.schedule.id)).toEqual(created.schedule)

    const cron = { kind: 'cron' as const, expression: '0 3 * * *', timezone: 'UTC' }
    const updateRequest = {
      op: 'schedule.update' as const,
      scheduleId: created.schedule.id,
      revision: created.schedule.revision,
      patch: { trigger: cron },
      clientRequestId: 'update-replay'
    }
    const updated = await service.request(updateRequest, caller)
    // Scheduler advances nextRunAt after a due tick; replaying the old edit must not roll it back.
    now += 60_000
    const advancedNext = now + 3_600_000
    store.setScheduleNextRun(created.schedule.id, advancedNext, { expectedRevision: updated.schedule.revision })
    const advanced = store.getSchedule(created.schedule.id) as NonNullable<ReturnType<FleetStore['getSchedule']>>
    expect(advanced.nextRunAt).toBe(advancedNext)

    now += 6_600_000
    const replayAfterProgress = await service.request(updateRequest, caller)
    expect(replayAfterProgress.schedule).toEqual(updated.schedule)
    expect(store.getSchedule(created.schedule.id)).toEqual(advanced)

    const paused = await service.request(
      {
        op: 'schedule.update',
        scheduleId: created.schedule.id,
        revision: advanced.revision,
        patch: { state: 'paused' },
        clientRequestId: 'pause-replay'
      },
      caller
    )
    now += 7_200_000
    const replayAfterPause = await service.request(updateRequest, caller)
    expect(replayAfterPause.schedule).toEqual(updated.schedule)
    expect(store.getSchedule(created.schedule.id)).toEqual(paused.schedule)

    const deleteRequest = {
      op: 'schedule.delete' as const,
      scheduleId: created.schedule.id,
      revision: paused.schedule.revision,
      clientRequestId: 'delete-replay'
    }
    const deleted = await service.request(deleteRequest, caller)
    expect(deleted).toEqual({ deleted: true, scheduleId: created.schedule.id })
    const tombstone = store.getScheduleRecord(created.schedule.id)

    now += 1_800_000
    const replayAfterDelete = await service.request(updateRequest, caller)
    expect(replayAfterDelete.schedule).toEqual(updated.schedule)
    expect(store.getScheduleRecord(created.schedule.id)).toEqual(tombstone)
    expect(store.getSchedule(created.schedule.id)).toBeNull()

    const deleteReplay = await service.request(deleteRequest, caller)
    expect(deleteReplay).toEqual({ deleted: true, scheduleId: created.schedule.id })
    expect(store.getScheduleRecord(created.schedule.id)).toEqual(tombstone)
  })
})
