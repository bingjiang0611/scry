import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { FleetOrigin, ScheduleDraft } from '../shared/fleet'
import { nextOccurrence } from '../shared/fleet-clock'
import { createFleetStore, type FleetDatabase, type FleetStore } from './fleet-store'
import {
  createFleetService,
  type FleetServiceCaller,
  type FleetServiceScheduler
} from './fleet-service'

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

function setup(db: FleetDatabase): {
  store: FleetStore
  service: ReturnType<typeof createFleetService>
} {
  const store = createFleetStore(db, 'mac-a', { clock: () => now })
  const scheduler: FleetServiceScheduler = {
    async triggerManualRun() {
      throw new Error('manual run is not used in atomic tests')
    },
    async stopRun() {
      throw new Error('stop is not used in atomic tests')
    }
  }
  const service = createFleetService({ store, clock: { now: () => now }, scheduler })
  return { store, service }
}

function openTemp(): { native: DatabaseSync; flaky: FlakyDatabase; store: FleetStore; service: ReturnType<typeof createFleetService> } {
  const dir = mkdtempSync(join(tmpdir(), 'scry-fleet-atomic-'))
  dirs.push(dir)
  const native = new DatabaseSync(join(dir, 'fleet.db'))
  closers.push(() => native.close())
  const flaky = flakyDatabase(native)
  const { store, service } = setup(flaky.db)
  return { native, flaky, store, service }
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
