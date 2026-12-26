import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { nextOccurrence } from '../shared/fleet-clock'
import {
  type FleetNotification,
  type FleetOrigin,
  type Schedule,
  type ScheduleDraft
} from '../shared/fleet'
import { createFleetStore, FleetStoreError, type FleetDatabase, type FleetStore } from './fleet-store'
import {
  createFleetService,
  FleetServiceError,
  type FleetServiceCaller,
  type FleetServiceManualRunInput,
  type FleetServiceScheduler,
  type FleetServiceStopRunInput
} from './fleet-service'

const dirs: string[] = []
const closers: Array<() => void> = []
let now = 1_000_000

afterEach(() => {
  for (const close of closers.splice(0)) close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const origin: FleetOrigin = { kind: 'user', surface: 'desktop', machineId: 'mac-a' }
const defaultCaller: FleetServiceCaller = { origin, permissionCeiling: 'default' }
const fullCaller: FleetServiceCaller = { origin: { kind: 'user', surface: 'desktop', machineId: 'mac-a' }, permissionCeiling: 'full_access' }

function draft(overrides: Partial<ScheduleDraft> = {}): ScheduleDraft {
  return {
    name: 'Nightly check',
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

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'scry-fleet-service-'))
  dirs.push(dir)
  const native = new DatabaseSync(join(dir, 'fleet.db'))
  const db: FleetDatabase = {
    prepare: (sql) => native.prepare(sql) as unknown as ReturnType<FleetDatabase['prepare']>,
    exec: (sql) => native.exec(sql)
  }
  closers.push(() => native.close())
  const store: FleetStore = createFleetStore(db, 'mac-a', { clock: () => now })
  const calls = {
    run: [] as FleetServiceManualRunInput[],
    stop: [] as FleetServiceStopRunInput[]
  }
  const scheduler: FleetServiceScheduler = {
    async triggerManualRun(input) {
      const { validateModels, ...request } = input
      calls.run.push(request)
      const schedule = store.getSchedule(input.scheduleId)
      const created = store.createRun({
        scheduleId: input.scheduleId,
        ...(validateModels ? { validateModels } : {}),
        ...(schedule ? { scheduleRevision: schedule.revision } : {}),
        trigger: 'manual',
        scheduledFor: now,
        origin: input.origin,
        clientRequestId: input.clientRequestId
      })
      return created.run
    },
    async stopRun(input) {
      calls.stop.push(input)
      const updated = store.updateRunStatus({
        runId: input.runId,
        status: 'stopped',
        stopReason: input.stopReason ?? 'user',
        ...(input.reason === undefined ? {} : { error: input.reason })
      })
      return updated.run
    }
  }
  const service = createFleetService({
    store,
    clock: { now: () => now },
    scheduler
  })
  return { store, service, calls, db }
}

async function create(service: ReturnType<typeof setup>['service'], name = 'Nightly check', caller = defaultCaller) {
  const result = await service.request(
    { op: 'schedule.create', clientRequestId: `create-${name}`, draft: draft({ name }) },
    caller
  )
  return result.schedule
}

function countChanges(db: FleetDatabase, scheduleId: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS count FROM fleet_change WHERE entity_kind = ? AND entity_id = ?')
    .get('schedule', scheduleId) as { count?: number } | undefined
  return Number(row?.count ?? 0)
}

function countReceipts(db: FleetDatabase, clientRequestId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS count FROM fleet_idempotency WHERE client_request_id LIKE '%|' || ?")
    .get(clientRequestId) as { count?: number } | undefined
  return Number(row?.count ?? 0)
}

describe('fleet service schedule lifecycle', () => {
  it('creates schedules with computed nextRunAt, caller permission ceiling and idempotent replay', async () => {
    const { store, service } = setup()
    const request = {
      op: 'schedule.create' as const,
      clientRequestId: 'create-1',
      draft: draft({ name: 'Hourly' })
    }
    const created = await service.request(request, defaultCaller)
    expect(created.schedule.nextRunAt).toBe(nextOccurrence(request.draft.trigger, created.schedule.createdAt))
    expect(created.schedule).toMatchObject({ id: expect.any(String), revision: 1, state: 'active' })
    expect(store.getScheduleRecord(created.schedule.id)?.permission.permissionCeiling).toBe('default')

    const replay = await service.request(request, defaultCaller)
    expect(replay.schedule).toEqual(created.schedule)
    expect(store.listSchedules().total).toBe(1)

    const privileged = await service.request(
      { op: 'schedule.create', clientRequestId: 'create-full', draft: draft({ name: 'Full access' }) },
      fullCaller
    )
    expect(store.getScheduleRecord(privileged.schedule.id)?.permission.permissionCeiling).toBe('full_access')
  })

  it('completes a once trigger without a future occurrence instead of catching up', async () => {
    const { store, service } = setup()
    const result = await service.request(
      {
        op: 'schedule.create',
        clientRequestId: 'once-past',
        draft: draft({ name: 'Past once', trigger: { kind: 'once', at: now - 5_000 } })
      },
      defaultCaller
    )
    expect(result.schedule).toMatchObject({ state: 'completed', nextRunAt: null, revision: 1 })
    expect(store.listRuns({ scheduleId: result.schedule.id }).runs).toHaveLength(0)

    const replay = await service.request(
      {
        op: 'schedule.create',
        clientRequestId: 'once-past',
        draft: draft({ name: 'Past once', trigger: { kind: 'once', at: now - 5_000 } })
      },
      defaultCaller
    )
    expect(replay.schedule).toMatchObject({ id: result.schedule.id, state: 'completed', revision: 1 })
  })

  it('recomputes nextRunAt on trigger edit, pause and resume with revision and idempotency checks', async () => {
    const { service } = setup()
    now = 1_700_000_000_000
    const created = await create(service)
    const cron = { kind: 'cron' as const, expression: '0 3 * * *', timezone: 'UTC' }
    const edited = await service.request(
      {
        op: 'schedule.update',
        scheduleId: created.id,
        revision: created.revision,
        patch: { trigger: cron },
        clientRequestId: 'edit-trigger'
      },
      defaultCaller
    )
    expect(edited.schedule.revision).toBe(created.revision + 1)
    expect(edited.schedule.trigger).toEqual(cron)
    expect(edited.schedule.nextRunAt).toBe(nextOccurrence(cron, edited.schedule.updatedAt))

    const replay = await service.request(
      {
        op: 'schedule.update',
        scheduleId: created.id,
        revision: created.revision,
        patch: { trigger: cron },
        clientRequestId: 'edit-trigger'
      },
      defaultCaller
    )
    expect(replay.schedule).toEqual(edited.schedule)

    const paused = await service.request(
      {
        op: 'schedule.update',
        scheduleId: created.id,
        revision: edited.schedule.revision,
        patch: { state: 'paused' },
        clientRequestId: 'pause'
      },
      defaultCaller
    )
    expect(paused.schedule).toMatchObject({ state: 'paused', nextRunAt: null, revision: edited.schedule.revision + 1 })

    const renamed = await service.request(
      {
        op: 'schedule.update',
        scheduleId: created.id,
        revision: paused.schedule.revision,
        patch: { name: 'Renamed while paused' },
        clientRequestId: 'rename'
      },
      defaultCaller
    )
    expect(renamed.schedule).toMatchObject({ state: 'paused', nextRunAt: null, revision: paused.schedule.revision + 1 })

    now += 3_600_000
    const resumed = await service.request(
      {
        op: 'schedule.update',
        scheduleId: created.id,
        revision: renamed.schedule.revision,
        patch: { state: 'active' },
        clientRequestId: 'resume'
      },
      defaultCaller
    )
    expect(resumed.schedule.state).toBe('active')
    expect(resumed.schedule.revision).toBe(renamed.schedule.revision + 1)
    expect(resumed.schedule.nextRunAt).toBe(nextOccurrence(cron, resumed.schedule.updatedAt))

    await expect(
      service.request(
        {
          op: 'schedule.update',
          scheduleId: created.id,
          revision: renamed.schedule.revision,
          patch: { name: 'Stale' },
          clientRequestId: 'stale'
        },
        defaultCaller
      )
    ).rejects.toMatchObject({ code: 'revision_conflict' })
  })

  it('keeps the due nextRunAt when iOS resends an unchanged full draft', async () => {
    const { store, service } = setup()
    now = 1_000_000
    const created = await create(service)
    expect(created.nextRunAt).toBe(1_020_000)
    now = 1_021_000
    const edited = await service.request(
      {
        op: 'schedule.update',
        scheduleId: created.id,
        revision: created.revision,
        patch: draft({ name: 'Renamed on iPhone', prompt: 'Edited prompt' }),
        clientRequestId: 'ios-full-draft'
      },
      { origin: { kind: 'user', surface: 'iphone', machineId: 'mac-1' }, permissionCeiling: 'default' }
    )
    expect(edited.schedule).toMatchObject({
      state: 'active',
      revision: 2,
      name: 'Renamed on iPhone',
      prompt: 'Edited prompt',
      nextRunAt: 1_020_000
    })
    expect(store.getSchedule(created.id)?.nextRunAt).toBe(1_020_000)
  })

  it('completes a resumed once trigger whose time elapsed while paused without running it', async () => {
    const { store, service } = setup()
    const created = await service.request(
      {
        op: 'schedule.create',
        clientRequestId: 'once-future',
        draft: draft({ name: 'Future once', trigger: { kind: 'once', at: now + 10_000 } })
      },
      defaultCaller
    )
    expect(created.schedule.nextRunAt).toBe(now + 10_000)
    const paused = await service.request(
      {
        op: 'schedule.update',
        scheduleId: created.schedule.id,
        revision: created.schedule.revision,
        patch: { state: 'paused' },
        clientRequestId: 'pause-once'
      },
      defaultCaller
    )
    now += 20_000
    const resumed = await service.request(
      {
        op: 'schedule.update',
        scheduleId: created.schedule.id,
        revision: paused.schedule.revision,
        patch: { state: 'active' },
        clientRequestId: 'resume-once'
      },
      defaultCaller
    )
    expect(resumed.schedule).toMatchObject({ state: 'completed', nextRunAt: null })
    expect(store.listRuns({ scheduleId: created.schedule.id }).runs).toHaveLength(0)
  })

  it('lists schedules by state with pagination', async () => {
    const { service } = setup()
    const first = await create(service, 'One')
    await create(service, 'Two')
    await service.request(
      {
        op: 'schedule.update',
        scheduleId: first.id,
        revision: first.revision,
        patch: { state: 'paused' },
        clientRequestId: 'pause-one'
      },
      defaultCaller
    )
    const all = await service.request({ op: 'schedule.list', state: 'all', limit: 1 }, defaultCaller)
    expect(all.total).toBe(2)
    expect(all.schedules).toHaveLength(1)
    expect(all.nextCursor).not.toBeNull()
    const next = await service.request(
      { op: 'schedule.list', state: 'all', limit: 1, cursor: all.nextCursor as string },
      defaultCaller
    )
    expect(next.schedules).toHaveLength(1)
    expect(next.nextCursor).toBeNull()
    const paused = await service.request({ op: 'schedule.list', state: 'paused' }, defaultCaller)
    expect(paused.schedules.map((schedule: Schedule) => schedule.id)).toEqual([first.id])
    const got = await service.request({ op: 'schedule.get', scheduleId: first.id }, defaultCaller)
    expect(got.schedule.id).toBe(first.id)
    await expect(service.request({ op: 'schedule.get', scheduleId: 'missing' }, defaultCaller)).rejects.toMatchObject({
      code: 'schedule_not_found'
    })
  })
})

describe('fleet service dependencies', () => {
  it('accepts acyclic chains and rejects unknown or cyclic dependencies', async () => {
    const { service } = setup()
    const a = await create(service, 'A')
    const b = (
      await service.request(
        { op: 'schedule.create', clientRequestId: 'create-B', draft: draft({ name: 'B', dependsOn: [a.id] }) },
        defaultCaller
      )
    ).schedule
    const c = (
      await service.request(
        { op: 'schedule.create', clientRequestId: 'create-C', draft: draft({ name: 'C', dependsOn: [b.id] }) },
        defaultCaller
      )
    ).schedule
    await expect(
      service.request(
        { op: 'schedule.create', clientRequestId: 'create-D', draft: draft({ name: 'D', dependsOn: ['missing'] }) },
        defaultCaller
      )
    ).rejects.toMatchObject({ code: 'unknown_dependency' })

    await expect(
      service.request(
        {
          op: 'schedule.update',
          scheduleId: a.id,
          revision: a.revision,
          patch: { dependsOn: [c.id] },
          clientRequestId: 'cycle-1'
        },
        defaultCaller
      )
    ).rejects.toMatchObject({ code: 'dependency_cycle' })
    await expect(
      service.request(
        {
          op: 'schedule.update',
          scheduleId: a.id,
          revision: a.revision,
          patch: { dependsOn: [a.id] },
          clientRequestId: 'cycle-self'
        },
        defaultCaller
      )
    ).rejects.toMatchObject({ code: 'dependency_cycle' })
    await expect(
      service.request(
        {
          op: 'schedule.update',
          scheduleId: a.id,
          revision: a.revision,
          patch: { dependsOn: ['missing'] },
          clientRequestId: 'missing-dep'
        },
        defaultCaller
      )
    ).rejects.toMatchObject({ code: 'unknown_dependency' })

    const detached = await service.request(
      {
        op: 'schedule.update',
        scheduleId: b.id,
        revision: b.revision,
        patch: { dependsOn: [] },
        clientRequestId: 'detach-b'
      },
      defaultCaller
    )
    expect(detached.schedule.dependsOn).toEqual([])
    const linked = await service.request(
      {
        op: 'schedule.update',
        scheduleId: a.id,
        revision: a.revision,
        patch: { dependsOn: [c.id] },
        clientRequestId: 'link-a-c'
      },
      defaultCaller
    )
    expect(linked.schedule.dependsOn).toEqual([c.id])
  })
})

describe('fleet service dependency receipts', () => {
  it('replays create and update after their dependency is deleted without rewriting', async () => {
    const { db, store, service } = setup()
    const prerequisite = await create(service, 'Prerequisite')
    const dependent = await create(service, 'Dependent')
    const linkRequest = {
      op: 'schedule.update' as const,
      scheduleId: dependent.id,
      revision: dependent.revision,
      patch: { dependsOn: [prerequisite.id] },
      clientRequestId: 'link-dependent'
    }
    const linked = await service.request(linkRequest, defaultCaller)
    expect(linked.schedule).toMatchObject({ revision: 2, dependsOn: [prerequisite.id] })
    const dependentChanges = countChanges(db, dependent.id)

    await service.request(
      {
        op: 'schedule.delete',
        scheduleId: prerequisite.id,
        revision: prerequisite.revision,
        clientRequestId: 'delete-prerequisite'
      },
      defaultCaller
    )
    const replayedUpdate = await service.request(linkRequest, defaultCaller)
    expect(replayedUpdate.schedule).toEqual(linked.schedule)
    expect(store.getSchedule(dependent.id)).toEqual(linked.schedule)
    expect(countChanges(db, dependent.id)).toBe(dependentChanges)
    expect(countReceipts(db, 'link-dependent')).toBe(1)

    const childRequest = {
      op: 'schedule.create' as const,
      clientRequestId: 'create-child',
      draft: draft({ name: 'Child', dependsOn: [dependent.id] })
    }
    const child = await service.request(childRequest, defaultCaller)
    const childChanges = countChanges(db, child.schedule.id)
    await service.request(
      {
        op: 'schedule.delete',
        scheduleId: dependent.id,
        revision: linked.schedule.revision,
        clientRequestId: 'delete-dependent'
      },
      defaultCaller
    )
    const replayedCreate = await service.request(childRequest, defaultCaller)
    expect(replayedCreate.schedule).toEqual(child.schedule)
    expect(store.getSchedule(child.schedule.id)).toEqual(child.schedule)
    expect(countChanges(db, child.schedule.id)).toBe(childChanges)
    expect(countReceipts(db, 'create-child')).toBe(1)
    expect(store.listSchedules({ state: 'all' }).total).toBe(1)
    expect(store.getSchedule(dependent.id)).toBeNull()
  })

  it('rejects conflicting retries after dependency deletion and new invalid graphs without writing', async () => {
    const { db, store, service } = setup()
    const prerequisite = await create(service, 'Prerequisite')
    const dependent = await create(service, 'Dependent')
    const linkRequest = {
      op: 'schedule.update' as const,
      scheduleId: dependent.id,
      revision: dependent.revision,
      patch: { dependsOn: [prerequisite.id] },
      clientRequestId: 'link-dependent'
    }
    const linked = await service.request(linkRequest, defaultCaller)
    await service.request(
      {
        op: 'schedule.delete',
        scheduleId: prerequisite.id,
        revision: prerequisite.revision,
        clientRequestId: 'delete-prerequisite'
      },
      defaultCaller
    )
    await expect(
      service.request({ ...linkRequest, patch: { dependsOn: [prerequisite.id], name: 'Changed' } }, defaultCaller)
    ).rejects.toMatchObject({ code: 'idempotency_conflict' })

    const childRequest = {
      op: 'schedule.create' as const,
      clientRequestId: 'create-child',
      draft: draft({ name: 'Child', dependsOn: [dependent.id] })
    }
    const child = await service.request(childRequest, defaultCaller)
    await service.request(
      {
        op: 'schedule.delete',
        scheduleId: dependent.id,
        revision: linked.schedule.revision,
        clientRequestId: 'delete-dependent'
      },
      defaultCaller
    )
    await expect(
      service.request({ ...childRequest, draft: draft({ name: 'Changed child', dependsOn: [dependent.id] }) }, defaultCaller)
    ).rejects.toMatchObject({ code: 'idempotency_conflict' })

    const beforeInvalid = countChanges(db, child.schedule.id)
    await expect(
      service.request(
        {
          op: 'schedule.create',
          clientRequestId: 'new-missing-dependency',
          draft: draft({ name: 'Missing', dependsOn: ['missing'] })
        },
        defaultCaller
      )
    ).rejects.toMatchObject({ code: 'unknown_dependency' })
    await expect(
      service.request(
        {
          op: 'schedule.update',
          scheduleId: child.schedule.id,
          revision: child.schedule.revision,
          patch: { dependsOn: ['missing'] },
          clientRequestId: 'new-update-missing-dependency'
        },
        defaultCaller
      )
    ).rejects.toMatchObject({ code: 'unknown_dependency' })
    expect(store.getSchedule(child.schedule.id)).toEqual(child.schedule)
    expect(countChanges(db, child.schedule.id)).toBe(beforeInvalid)
    expect(countReceipts(db, 'new-missing-dependency')).toBe(0)
    expect(countReceipts(db, 'new-update-missing-dependency')).toBe(0)

    const first = await create(service, 'Cycle first')
    const second = (
      await service.request(
        {
          op: 'schedule.create',
          clientRequestId: 'cycle-second',
          draft: draft({ name: 'Cycle second', dependsOn: [first.id] })
        },
        defaultCaller
      )
    ).schedule
    await expect(
      service.request(
        {
          op: 'schedule.update',
          scheduleId: first.id,
          revision: first.revision,
          patch: { dependsOn: [second.id] },
          clientRequestId: 'cycle-close'
        },
        defaultCaller
      )
    ).rejects.toMatchObject({ code: 'dependency_cycle' })
    await expect(
      service.request(
        {
          op: 'schedule.update',
          scheduleId: first.id,
          revision: first.revision,
          patch: { dependsOn: [first.id] },
          clientRequestId: 'cycle-self'
        },
        defaultCaller
      )
    ).rejects.toMatchObject({ code: 'dependency_cycle' })
    expect(store.getSchedule(first.id)).toEqual(first)
    expect(store.getSchedule(child.schedule.id)).toEqual(child.schedule)
    expect(store.getSchedule(dependent.id)).toBeNull()
    expect(countReceipts(db, 'cycle-close')).toBe(0)
  })

  it('rejects replays when the caller permission ceiling is lowered', async () => {
    const { db, store, service } = setup()
    const createRequest = {
      op: 'schedule.create' as const,
      clientRequestId: 'create-privileged',
      draft: draft({ name: 'Privileged' })
    }
    const privileged = await service.request(createRequest, fullCaller)
    const updateRequest = {
      op: 'schedule.update' as const,
      scheduleId: privileged.schedule.id,
      revision: privileged.schedule.revision,
      patch: { name: 'Privileged update' },
      clientRequestId: 'update-privileged'
    }
    const updated = await service.request(updateRequest, fullCaller)
    const changes = countChanges(db, privileged.schedule.id)

    await expect(service.request(updateRequest, defaultCaller)).rejects.toMatchObject({
      code: 'permission_ceiling_exceeded'
    })
    expect(store.getSchedule(privileged.schedule.id)).toEqual(updated.schedule)
    expect(countChanges(db, privileged.schedule.id)).toBe(changes)
    await expect(service.request(createRequest, defaultCaller)).rejects.toMatchObject({
      code: 'idempotency_conflict'
    })
    expect(store.listSchedules({ state: 'all' }).total).toBe(1)
  })
})

describe('fleet service manual run, stop and delete', () => {
  it('delegates manual run and stop to the scheduler and keeps history after delete', async () => {
    const { store, service, calls } = setup()
    const created = await create(service)
    const runResult = await service.request(
      { op: 'schedule.run', scheduleId: created.id, clientRequestId: 'run-1' },
      defaultCaller
    )
    expect(runResult.run).toMatchObject({ scheduleId: created.id, trigger: 'manual', status: 'pending' })
    expect(calls.run).toEqual([{ scheduleId: created.id, origin, clientRequestId: 'run-1' }])

    const stopped = await service.request(
      {
        op: 'schedule.stop',
        scheduleId: created.id,
        runId: runResult.run.id,
        reason: 'user cancelled',
        clientRequestId: 'stop-1'
      },
      defaultCaller
    )
    expect(stopped.run).toMatchObject({ id: runResult.run.id, status: 'stopped', stopReason: 'user' })
    expect(calls.stop).toEqual([{
      scheduleId: created.id, runId: runResult.run.id, reason: 'user cancelled', stopReason: 'user',
      origin, clientRequestId: 'stop-1', callerPermissionCeiling: 'default'
    }])

    const deleted = await service.request(
      { op: 'schedule.delete', scheduleId: created.id, revision: created.revision, clientRequestId: 'delete-1' },
      defaultCaller
    )
    expect(deleted).toEqual({ deleted: true, scheduleId: created.id })
    const replay = await service.request(
      { op: 'schedule.delete', scheduleId: created.id, revision: created.revision, clientRequestId: 'delete-1' },
      defaultCaller
    )
    expect(replay).toEqual({ deleted: true, scheduleId: created.id })
    await expect(service.request({ op: 'schedule.get', scheduleId: created.id }, defaultCaller)).rejects.toMatchObject({
      code: 'schedule_not_found'
    })
    expect(
      (await service.request({ op: 'schedule.list', state: 'all' }, defaultCaller)).schedules.map((s: Schedule) => s.id)
    ).not.toContain(created.id)
    const history = await service.request({ op: 'schedule.history', scheduleId: created.id }, defaultCaller)
    expect(history.runs.map((run) => run.id)).toEqual([runResult.run.id])
    expect(history.runs[0].status).toBe('stopped')
    expect(store.getRunRecord(runResult.run.id)).not.toBeNull()
    const other = await create(service, 'Other')
    await expect(
      service.request(
        { op: 'schedule.stop', scheduleId: other.id, runId: runResult.run.id, clientRequestId: 'stop-wrong' },
        defaultCaller
      )
    ).rejects.toMatchObject({ code: 'run_not_found' })

    await expect(
      service.request(
        { op: 'schedule.update', scheduleId: created.id, revision: 1, patch: { name: 'Gone' }, clientRequestId: 'u' },
        defaultCaller
      )
    ).rejects.toMatchObject({ code: 'schedule_not_found' })
  })

  it('enforces the caller permission ceiling for mutations and manual runs', async () => {
    const { service, calls } = setup()
    const privileged = await create(service, 'Privileged', fullCaller)
    await expect(
      service.request(
        {
          op: 'schedule.update',
          scheduleId: privileged.id,
          revision: privileged.revision,
          patch: { name: 'Lowered' },
          clientRequestId: 'lower-edit'
        },
        defaultCaller
      )
    ).rejects.toBeInstanceOf(FleetServiceError)
    await expect(
      service.request(
        { op: 'schedule.run', scheduleId: privileged.id, clientRequestId: 'lower-run' },
        defaultCaller
      )
    ).rejects.toMatchObject({ code: 'permission_ceiling_exceeded' })
    expect(calls.run).toHaveLength(0)
    await expect(
      service.request(
        { op: 'schedule.delete', scheduleId: privileged.id, revision: privileged.revision, clientRequestId: 'lower-del' },
        defaultCaller
      )
    ).rejects.toMatchObject({ code: 'permission_ceiling_exceeded' })

    const edited = await service.request(
      {
        op: 'schedule.update',
        scheduleId: privileged.id,
        revision: privileged.revision,
        patch: { name: 'Higher caller' },
        clientRequestId: 'full-edit'
      },
      fullCaller
    )
    expect(edited.schedule.name).toBe('Higher caller')
    const ran = await service.request(
      { op: 'schedule.run', scheduleId: privileged.id, clientRequestId: 'full-run' },
      fullCaller
    )
    expect(ran.run.scheduleId).toBe(privileged.id)

    await expect(
      service.request({ op: 'schedule.run', scheduleId: 'missing', clientRequestId: 'run-missing' }, defaultCaller)
    ).rejects.toMatchObject({ code: 'schedule_not_found' })
  })

  it('keeps create and update idempotent when retries cross an occurrence boundary', async () => {
    const { store, service } = setup()
    now = 1_000_000
    const createRequest = {
      op: 'schedule.create' as const,
      clientRequestId: 'boundary-create',
      draft: draft({ name: 'Boundary', trigger: { kind: 'interval' as const, everyMs: 60_000, anchorAt: 0 } })
    }
    const created = await service.request(createRequest, defaultCaller)
    expect(created.schedule.nextRunAt).toBe(1_020_000)

    now = 1_500_000
    const retriedCreate = await service.request(createRequest, defaultCaller)
    expect(retriedCreate.schedule).toEqual(created.schedule)
    expect(retriedCreate.schedule.nextRunAt).toBe(1_020_000)
    expect(store.listSchedules({ state: 'all' }).total).toBe(1)

    now = 1_700_000_000_000
    const cron = { kind: 'cron' as const, expression: '0 3 * * *', timezone: 'UTC' }
    const editRequest = {
      op: 'schedule.update' as const,
      scheduleId: created.schedule.id,
      revision: created.schedule.revision,
      patch: { trigger: cron },
      clientRequestId: 'boundary-edit'
    }
    const edited = await service.request(editRequest, defaultCaller)
    expect(edited.schedule.nextRunAt).toBe(nextOccurrence(cron, edited.schedule.updatedAt))

    now += 3 * 24 * 60 * 60 * 1000
    const retriedEdit = await service.request(editRequest, defaultCaller)
    expect(retriedEdit.schedule).toEqual(edited.schedule)
    expect(store.getSchedule(created.schedule.id)).toEqual(edited.schedule)
  })

  it('does not stop started runs on pause or delete; only an explicit stop stops them', async () => {
    const { store, service, calls } = setup()
    const created = await create(service)
    const runResult = await service.request(
      { op: 'schedule.run', scheduleId: created.id, clientRequestId: 'run-explicit' },
      defaultCaller
    )
    store.updateRunStatus({ runId: runResult.run.id, status: 'running' })
    expect(calls.run).toHaveLength(1)

    const paused = await service.request(
      {
        op: 'schedule.update',
        scheduleId: created.id,
        revision: created.revision,
        patch: { state: 'paused' },
        clientRequestId: 'pause-explicit'
      },
      defaultCaller
    )
    expect(paused.schedule.state).toBe('paused')
    expect(store.getRun(runResult.run.id)?.status).toBe('running')
    expect(calls.stop).toHaveLength(0)

    const deleted = await service.request(
      {
        op: 'schedule.delete',
        scheduleId: created.id,
        revision: paused.schedule.revision,
        clientRequestId: 'delete-explicit'
      },
      defaultCaller
    )
    expect(deleted).toEqual({ deleted: true, scheduleId: created.id })
    expect(store.getRun(runResult.run.id)?.status).toBe('running')
    expect(calls.stop).toHaveLength(0)

    const stopped = await service.request(
      {
        op: 'schedule.stop',
        scheduleId: created.id,
        runId: runResult.run.id,
        clientRequestId: 'stop-explicit'
      },
      defaultCaller
    )
    expect(stopped.run).toMatchObject({ id: runResult.run.id, status: 'stopped', stopReason: 'user' })
    expect(calls.stop).toEqual([{
      scheduleId: created.id, runId: runResult.run.id, stopReason: 'user',
      origin, clientRequestId: 'stop-explicit', callerPermissionCeiling: 'default'
    }])
  })

  it('rejects invalid callers and unsupported ops at the request boundary', async () => {
    const { service } = setup()
    await expect(
      service.request({ op: 'machine.list' }, defaultCaller)
    ).rejects.toMatchObject({ code: 'unsupported_op' })
    await expect(
      service.request({ op: 'schedule.list' }, {} as FleetServiceCaller)
    ).rejects.toMatchObject({ code: 'invalid_caller' })
    await expect(
      service.request({ op: 'schedule.list' }, { origin, permissionCeiling: 'root' as never })
    ).rejects.toMatchObject({ code: 'invalid_caller' })
    await expect(
      service.createSchedule(
        {
          draft: draft({ name: 'Bad trigger', trigger: { kind: 'cron', expression: '0 3 * * * *', timezone: 'UTC' } }),
          clientRequestId: 'bad-trigger'
        },
        defaultCaller
      )
    ).rejects.toThrow('exactly 5 fields')
    await expect(
      service.updateSchedule(
        { scheduleId: 'missing', revision: 1, patch: { name: 'x' }, clientRequestId: 'u' },
        defaultCaller
      )
    ).rejects.toMatchObject({ code: 'schedule_not_found' })
  })
})

describe('fleet service notification center', () => {
  it('lists notifications with unread counts and marks them read idempotently', async () => {
    const { store, service } = setup()
    const first = store.addNotification({
      kind: 'schedule_run',
      severity: 'failure',
      title: 'Run failed',
      body: 'Nightly check failed',
      scheduleId: 'sched-1',
      runId: 'run-1',
      channels: ['desktop', 'center']
    }).notification
    const second = store.addNotification({
      kind: 'agent',
      severity: 'info',
      title: 'Agent note',
      body: 'FYI',
      sessionKey: 'sess-1',
      channels: ['iphone']
    }).notification
    const listed = await service.request({ op: 'notification.list' }, defaultCaller)
    expect(listed.total).toBe(2)
    expect(listed.unread).toBe(2)
    expect(listed.notifications.map((item: FleetNotification) => item.id).sort()).toEqual([first.id, second.id].sort())

    now = 2_000_000
    const read = await service.request({ op: 'notification.read', ids: [first.id] }, defaultCaller)
    expect(read.notifications).toHaveLength(1)
    expect(read.notifications[0]).toMatchObject({ id: first.id, readAt: 2_000_000 })

    const again = await service.request({ op: 'notification.read', ids: [first.id] }, defaultCaller)
    expect(again.notifications[0].readAt).toBe(2_000_000)

    const unread = await service.request({ op: 'notification.list', unreadOnly: true }, defaultCaller)
    expect(unread.notifications.map((item: FleetNotification) => item.id)).toEqual([second.id])
    expect(unread.unread).toBe(1)
    const missing = await service.request({ op: 'notification.read', ids: ['unknown-id'] }, defaultCaller)
    expect(missing.notifications).toEqual([])
    expect(() => store.listNotifications({ limit: 0 })).toThrow(FleetStoreError)
  })
})
