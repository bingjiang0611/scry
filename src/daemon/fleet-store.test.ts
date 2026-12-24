import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { FleetOrigin, ScheduleDraft } from '../shared/fleet'
import { createFleetStore, fleetOccurrenceId } from './fleet-store'
import type { FleetDatabase } from './fleet-store'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDbFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'scry-fleet-store-'))
  dirs.push(dir)
  return join(dir, 'fleet.db')
}

function open(path: string): { native: DatabaseSync; db: FleetDatabase; close: () => void } {
  const native = new DatabaseSync(path)
  const db: FleetDatabase = {
    prepare: (sql) => native.prepare(sql) as unknown as ReturnType<FleetDatabase['prepare']>,
    exec: (sql) => native.exec(sql)
  }
  return { native, db, close: () => native.close() }
}

const originA: FleetOrigin = { kind: 'user', surface: 'desktop', machineId: 'mac-a' }
const originB: FleetOrigin = { kind: 'user', surface: 'iphone', machineId: 'mac-b' }

function draft(name = 'Nightly tests'): ScheduleDraft {
  return {
    name,
    prompt: 'Run the test suite and report failures',
    trigger: { kind: 'interval', everyMs: 60_000, anchorAt: 1_000 },
    workspace: { kind: 'git_repo', repository: 'github.com/acme/repo', branch: 'main' },
    placement: { mode: 'auto' },
    strict: false,
    models: { preferred: { provider: 'codex', model: 'gpt-5' }, fallbacks: [] },
    notification: { policy: 'failure', channels: ['center'] },
    overlap: 'skip',
    dependsOn: []
  }
}

function storeAt(path: string, localId = 'mac-a') {
  const handle = open(path)
  const store = createFleetStore(handle.db, localId, { clock: () => clock })
  return { ...handle, store }
}

let clock = 10_000

describe('fleet store plans', () => {
  it('creates, updates, deletes with revision, receipts and restart persistence', () => {
    const path = tempDbFile()
    clock = 10_000
    const first = storeAt(path)
    const created = first.store.createSchedule({
      draft: draft(),
      origin: originA,
      clientRequestId: 'create-1',
      id: 'sched-1'
    })
    expect(created.replayed).toBe(false)
    expect(created.schedule).toMatchObject({ id: 'sched-1', revision: 1, state: 'active', strict: false })
    expect(created.schedule.origin).toEqual(originA)

    const replay = first.store.createSchedule({
      draft: draft(),
      origin: originA,
      clientRequestId: 'create-1',
      id: 'sched-1'
    })
    expect(replay.replayed).toBe(true)
    expect(replay.schedule).toEqual(created.schedule)

    expect(() =>
      first.store.createSchedule({ draft: draft('changed'), origin: originA, clientRequestId: 'create-1', id: 'sched-9' })
    ).toThrowError(expect.objectContaining({ code: 'idempotency_conflict' }))

    expect(() =>
      first.store.updateSchedule({
        scheduleId: 'sched-1',
        expectedRevision: 7,
        patch: { name: 'stale' },
        origin: originA
      })
    ).toThrowError(expect.objectContaining({ code: 'revision_conflict' }))

    clock += 10
    const updated = first.store.updateSchedule({
      scheduleId: 'sched-1',
      expectedRevision: 1,
      patch: { name: 'Updated', state: 'paused', strict: true },
      origin: originB,
      clientRequestId: 'update-1',
      nextRunAt: 20_000
    })
    expect(updated.schedule).toMatchObject({
      revision: 2,
      name: 'Updated',
      state: 'paused',
      strict: true,
      nextRunAt: 20_000
    })
    expect(first.store.getScheduleRecord('sched-1')?.updatedByOrigin).toEqual(originB)

    const updateReplay = first.store.updateSchedule({
      scheduleId: 'sched-1',
      expectedRevision: 1,
      patch: { name: 'Updated', state: 'paused', strict: true },
      origin: originB,
      clientRequestId: 'update-1',
      nextRunAt: 20_000
    })
    expect(updateReplay.replayed).toBe(true)
    expect(updateReplay.schedule).toEqual(updated.schedule)

    expect(() =>
      first.store.updateSchedule({
        scheduleId: 'sched-1',
        expectedRevision: 2,
        patch: { state: 'completed' as never },
        origin: originA
      })
    ).toThrowError(expect.objectContaining({ code: 'schedule_completed' }))

    first.close()
    const reopened = storeAt(path)
    expect(reopened.store.getSchedule('sched-1')).toEqual(updated.schedule)
    const updateReplayAfterRestart = reopened.store.updateSchedule({
      scheduleId: 'sched-1',
      expectedRevision: 1,
      patch: { name: 'Updated', state: 'paused', strict: true },
      origin: originB,
      clientRequestId: 'update-1',
      nextRunAt: 20_000
    })
    expect(updateReplayAfterRestart.replayed).toBe(true)

    const completed = reopened.store.completeSchedule({ scheduleId: 'sched-1', expectedRevision: 2, origin: originA })
    expect(completed.schedule).toMatchObject({ revision: 3, state: 'completed', nextRunAt: null })
    expect(() =>
      reopened.store.updateSchedule({ scheduleId: 'sched-1', expectedRevision: 3, patch: { name: 'x' }, origin: originA })
    ).toThrowError(expect.objectContaining({ code: 'schedule_completed' }))

    const deleted = reopened.store.deleteSchedule({ scheduleId: 'sched-1', expectedRevision: 3, origin: originA, clientRequestId: 'del-1' })
    expect(deleted).toEqual({ deleted: true, scheduleId: 'sched-1', replayed: false })
    expect(reopened.store.getSchedule('sched-1')).toBeNull()
    expect(reopened.store.getScheduleRecord('sched-1')?.deletedAt).toBe(clock)
    expect(reopened.store.deleteSchedule({ scheduleId: 'sched-1', expectedRevision: 3, origin: originA, clientRequestId: 'del-1' }))
      .toEqual({ deleted: true, scheduleId: 'sched-1', replayed: true })

    const restored = reopened.store.restoreSchedule({ scheduleId: 'sched-1', expectedRevision: 4, origin: originA })
    expect(restored.schedule).toMatchObject({ state: 'active', revision: 5 })
    reopened.close()
  })

  it('replays a legacy explicit-voter receipt after the group voter snapshot changes', () => {
    const path = tempDbFile()
    clock = 10_000
    const handle = storeAt(path)
    handle.store.setGroupMember('local', 'mac-b', true, { origin: originA })
    const created = handle.store.createSchedule({
      draft: draft(),
      origin: originA,
      clientRequestId: 'legacy-receipt',
      voterIds: ['mac-a', 'mac-b']
    })
    expect(handle.store.getScheduleRecord(created.schedule.id)?.permission.voterIds).toEqual(['mac-a', 'mac-b'])

    handle.store.setGroupMember('local', 'mac-b', false, { origin: originA })
    handle.store.setGroupMember('local', 'mac-c', true, { origin: originA })
    const replay = handle.store.createSchedule({
      draft: draft(),
      origin: originA,
      clientRequestId: 'legacy-receipt'
    })
    expect(replay.replayed).toBe(true)
    expect(replay.schedule.id).toBe(created.schedule.id)
    expect(handle.store.getScheduleRecord(created.schedule.id)?.permission.voterIds).toEqual(['mac-a', 'mac-b'])
    handle.close()
  })

  it('retains immutable voter snapshot and permission ceiling, validates group membership', () => {
    const path = tempDbFile()
    const handle = storeAt(path)
    handle.store.createGroup({ id: 'fleet', label: 'Fleet', origin: originA, members: ['mac-b'] })
    expect(handle.store.isGroupMember('fleet', 'mac-b')).toBe(true)

    expect(() =>
      handle.store.createSchedule({
        draft: draft(),
        origin: originA,
        groupId: 'fleet',
        voterIds: ['mac-c']
      })
    ).toThrowError(expect.objectContaining({ code: 'unauthorized_group_member' }))

    handle.store.createSchedule({
      draft: draft(),
      origin: originA,
      groupId: 'fleet',
      permissionCeiling: 'auto_review',
      id: 'sched-fleet'
    })
    const record = handle.store.getScheduleRecord('sched-fleet')
    expect(record?.permission).toEqual({
      groupId: 'fleet',
      voterIds: ['mac-a', 'mac-b'],
      permissionCeiling: 'auto_review'
    })
    expect(() =>
      handle.store.updateSchedule({
        scheduleId: 'sched-fleet',
        expectedRevision: 1,
        patch: { voterIds: ['mac-c'] } as never,
        origin: originA
      })
    ).toThrowError(expect.objectContaining({ code: 'invalid_store_input' }))
    expect(handle.store.getScheduleRecord('sched-fleet')?.permission.voterIds).toEqual(['mac-a', 'mac-b'])

    handle.store.setGroupMember('fleet', 'mac-b', false, { origin: originA })
    expect(handle.store.getScheduleRecord('sched-fleet')?.permission.voterIds).toEqual(['mac-a', 'mac-b'])
    expect(handle.store.authorizedGroupIds('mac-b')).toEqual([])
    handle.close()
  })

  it('lists schedules with state/group filters and cursor pagination', () => {
    const path = tempDbFile()
    const handle = storeAt(path)
    clock = 100
    for (const id of ['s1', 's2', 's3']) {
      handle.store.createSchedule({ draft: draft(id), origin: originA, id })
      clock += 1
    }
    handle.store.deleteSchedule({ scheduleId: 's3', expectedRevision: 1, origin: originA })
    const all = handle.store.listSchedules({ limit: 2 })
    expect(all.total).toBe(2)
    expect(all.schedules.map((s) => s.id)).toEqual(['s2', 's1'])
    expect(all.nextCursor).toBeNull()
    const page1 = handle.store.listSchedules({ limit: 1 })
    expect(page1.schedules.map((s) => s.id)).toEqual(['s2'])
    expect(page1.nextCursor).not.toBeNull()
    const page2 = handle.store.listSchedules({ limit: 1, cursor: page1.nextCursor ?? undefined })
    expect(page2.schedules.map((s) => s.id)).toEqual(['s1'])
    handle.store.setScheduleState({ scheduleId: 's1', state: 'paused', expectedRevision: 1, origin: originA })
    expect(handle.store.listSchedules({ state: 'paused' }).schedules.map((s) => s.id)).toEqual(['s1'])
    handle.close()
  })
})

describe('fleet store runs and occurrences', () => {
  it('rejects reusing an explicit run id for another plan or occurrence and replays the same occurrence', () => {
    const path = tempDbFile()
    const handle = storeAt(path)
    clock = 5_000
    handle.store.createSchedule({ draft: draft(), origin: originA, id: 'sched-a' })
    handle.store.createSchedule({ draft: draft('Other'), origin: originA, id: 'sched-b' })
    const first = handle.store.createRun({
      id: 'run-explicit',
      scheduleId: 'sched-a',
      trigger: 'scheduled',
      scheduledFor: 60_000,
      origin: originA
    })
    expect(first.created).toBe(true)
    const occurrenceId = fleetOccurrenceId('sched-a', 60_000)
    expect(first.occurrence?.occurrenceId).toBe(occurrenceId)

    const same = handle.store.createRun({
      id: 'run-explicit',
      scheduleId: 'sched-a',
      trigger: 'scheduled',
      scheduledFor: 60_000,
      origin: originA
    })
    expect(same).toMatchObject({ created: false, replayed: false })
    expect(same.run.id).toBe('run-explicit')
    expect(same.occurrence?.runId).toBe('run-explicit')

    expect(() =>
      handle.store.createRun({
        id: 'run-explicit',
        scheduleId: 'sched-a',
        trigger: 'scheduled',
        scheduledFor: 120_000,
        origin: originA
      })
    ).toThrowError(expect.objectContaining({ code: 'invalid_store_input', message: 'run_exists' }))
    expect(handle.store.getRunRecord(fleetOccurrenceId('sched-a', 120_000))).toBeNull()

    expect(() =>
      handle.store.createRun({
        id: 'run-explicit',
        scheduleId: 'sched-b',
        trigger: 'manual',
        scheduledFor: 60_000,
        occurrenceId,
        origin: originA
      })
    ).toThrowError(expect.objectContaining({ code: 'invalid_store_input', message: 'run_exists' }))
    expect(handle.store.getOccurrence(occurrenceId)?.scheduleId).toBe('sched-a')
    expect(handle.store.listRuns({ scheduleId: 'sched-b' }).total).toBe(0)

    const canonical = handle.store.getRunRecord('run-explicit')
    if (!canonical) throw new Error('expected canonical run')
    const alias = {
      ...canonical,
      id: 'run-alias',
      createdAt: canonical.createdAt + 1_000,
      updatedAt: canonical.updatedAt + 1_000,
      updatedByMachine: 'mac-b',
      machineId: 'mac-b'
    }
    expect(
      handle.store.applySyncChange(
        { changeId: 'alias:run-alias', entity: 'run', groupId: canonical.groupId, record: alias },
        'mac-a'
      )
    ).toBe('applied')
    expect(handle.store.getRunRecord('run-alias')?.id).toBe('run-explicit')

    const aliasReplay = handle.store.createRun({
      id: 'run-alias',
      scheduleId: 'sched-a',
      trigger: 'scheduled',
      scheduledFor: 60_000,
      origin: originA
    })
    expect(aliasReplay).toMatchObject({ created: false, replayed: false })
    expect(aliasReplay.run.id).toBe('run-explicit')
    expect(aliasReplay.occurrence?.runId).toBe('run-explicit')

    expect(() =>
      handle.store.createRun({
        id: 'run-alias',
        scheduleId: 'sched-a',
        trigger: 'scheduled',
        scheduledFor: 120_000,
        origin: originA
      })
    ).toThrowError(expect.objectContaining({ code: 'invalid_store_input', message: 'run_exists' }))
    expect(handle.store.listRuns({ scheduleId: 'sched-a' }).runs.map((run) => run.id)).toEqual(['run-explicit'])
    handle.close()
  })

  it('dedupes scheduled occurrences with a stable global id and guards terminal transitions', () => {
    const path = tempDbFile()
    const handle = storeAt(path)
    clock = 1_000
    handle.store.createSchedule({ draft: draft(), origin: originA, id: 'sched-runs' })
    const scheduledFor = 50_000
    const expectedOccurrence = fleetOccurrenceId('sched-runs', scheduledFor)

    const ensured = handle.store.ensureOccurrence({ scheduleId: 'sched-runs', trigger: 'scheduled', scheduledFor, origin: originA })
    expect(ensured.created).toBe(true)
    expect(ensured.occurrence.occurrenceId).toBe(expectedOccurrence)
    const ensuredAgain = handle.store.ensureOccurrence({ scheduleId: 'sched-runs', trigger: 'scheduled', scheduledFor, origin: originA })
    expect(ensuredAgain.created).toBe(false)

    const run = handle.store.createRun({
      scheduleId: 'sched-runs',
      trigger: 'scheduled',
      scheduledFor,
      origin: originA,
      clientRequestId: 'run-1'
    })
    expect(run.created).toBe(true)
    expect(run.run.id).toBe(expectedOccurrence)
    expect(run.run.status).toBe('pending')
    expect(run.occurrence?.runId).toBe(expectedOccurrence)

    const duplicate = handle.store.createRun({
      scheduleId: 'sched-runs',
      trigger: 'scheduled',
      scheduledFor,
      origin: originA
    })
    expect(duplicate.created).toBe(false)
    expect(duplicate.run.id).toBe(expectedOccurrence)

    clock += 10
    const running = handle.store.updateRunStatus({ runId: expectedOccurrence, status: 'running', machineId: 'mac-a' })
    expect(running.run).toMatchObject({ status: 'running', machineId: 'mac-a' })
    expect(() => handle.store.updateRunStatus({ runId: expectedOccurrence, status: 'pending' }))
      .toThrowError(expect.objectContaining({ code: 'invalid_run_transition' }))
    clock += 10
    const terminal = handle.store.updateRunStatus({
      runId: expectedOccurrence,
      status: 'succeeded',
      endedAt: clock,
      executionRunId: 'exec-1'
    })
    expect(terminal.run).toMatchObject({ status: 'succeeded', endedAt: clock, runId: 'exec-1' })
    expect(handle.store.getRunByExecutionRunId('exec-1')?.id).toBe(expectedOccurrence)
    expect(handle.store.getRunByExecutionRunId('exec-missing')).toBeNull()
    expect(() => handle.store.updateRunStatus({ runId: expectedOccurrence, status: 'failed' }))
      .toThrowError(expect.objectContaining({ code: 'terminal_run_immutable' }))
    expect(() => handle.store.updateRunStatus({ runId: expectedOccurrence, status: 'succeeded', error: 'late' }))
      .toThrowError(expect.objectContaining({ code: 'terminal_run_immutable' }))
    const same = handle.store.updateRunStatus({ runId: expectedOccurrence, status: 'succeeded' })
    expect(same.replayed).toBe(true)

    const manual = handle.store.createRun({
      scheduleId: 'sched-runs',
      trigger: 'manual',
      scheduledFor: 51_000,
      origin: originA,
      id: 'run-manual-1',
      clientRequestId: 'manual-1'
    })
    expect(manual.created).toBe(true)
    const manualReplay = handle.store.createRun({
      scheduleId: 'sched-runs',
      trigger: 'manual',
      scheduledFor: 51_000,
      origin: originA,
      id: 'run-manual-1',
      clientRequestId: 'manual-1'
    })
    expect(manualReplay.replayed).toBe(true)
    expect(manualReplay.run.id).toBe('run-manual-1')

    const history = handle.store.listRuns({ scheduleId: 'sched-runs', limit: 1 })
    expect(history.total).toBe(2)
    expect(history.runs.map((item) => item.id)).toEqual(['run-manual-1'])
    expect(history.nextCursor).not.toBeNull()
    const page2 = handle.store.listRuns({ scheduleId: 'sched-runs', limit: 1, cursor: history.nextCursor ?? undefined })
    expect(page2.runs.map((item) => item.id)).toEqual([expectedOccurrence])
    expect(handle.store.listRuns({ scheduleId: 'sched-runs', status: ['succeeded'] }).total).toBe(1)

    handle.close()
    const reopened = storeAt(path)
    expect(reopened.store.getRun(expectedOccurrence)?.status).toBe('succeeded')
    expect(reopened.store.getOccurrence(expectedOccurrence)?.runId).toBe(expectedOccurrence)
    reopened.close()
  })

  it('looks up an execution run id exactly beyond the first 1000 listed runs', () => {
    const path = tempDbFile()
    const handle = storeAt(path)
    clock = 1_000
    handle.store.createSchedule({ draft: draft(), origin: originA, id: 'sched-paged' })
    handle.store.createRun({
      id: 'run-old',
      scheduleId: 'sched-paged',
      trigger: 'manual',
      scheduledFor: 1,
      origin: originA
    })
    handle.store.updateRunStatus({ runId: 'run-old', status: 'running', executionRunId: 'exec-old' })
    for (let index = 0; index < 1_000; index++) {
      handle.store.createRun({
        id: `run-new-${index}`,
        scheduleId: 'sched-paged',
        trigger: 'manual',
        scheduledFor: 10_000 + index,
        origin: originA
      })
    }
    const firstPage = handle.store.listRuns({ limit: 100 })
    expect(firstPage.runs.some((run) => run.id === 'run-old')).toBe(false)
    let cursor = firstPage.nextCursor
    for (let page = 0; page < 9 && cursor !== null; page++) {
      const listed = handle.store.listRuns({ limit: 100, cursor })
      expect(listed.runs.some((run) => run.id === 'run-old')).toBe(false)
      cursor = listed.nextCursor
    }
    expect(handle.store.getRunByExecutionRunId('exec-old')?.id).toBe('run-old')
    expect(handle.store.getRunByExecutionRunId('exec-missing')).toBeNull()
    handle.close()
  })
})

describe('fleet store notifications and audit', () => {
  it('persists notifications, read state and audit history across restart', () => {
    const path = tempDbFile()
    const handle = storeAt(path)
    clock = 2_000
    handle.store.createSchedule({ draft: draft(), origin: originA, id: 'sched-n' })
    const added = handle.store.addNotification({
      kind: 'schedule_run',
      severity: 'failure',
      title: 'Run failed',
      body: 'Provider exited with code 1',
      scheduleId: 'sched-n',
      runId: 'run-1',
      channels: ['desktop', 'center']
    })
    expect(added.created).toBe(true)
    const duplicate = handle.store.addNotification({
      id: added.notification.id,
      kind: 'schedule_run',
      severity: 'failure',
      title: 'Run failed',
      body: 'Provider exited with code 1',
      channels: ['desktop']
    })
    expect(duplicate.created).toBe(false)
    expect(handle.store.unreadNotificationCount()).toBe(1)
    expect(handle.store.listNotifications({ unreadOnly: true }).total).toBe(1)
    expect(handle.store.listNotifications().unread).toBe(1)

    clock += 5
    const read = handle.store.markNotificationsRead([added.notification.id])
    expect(read[0].readAt).toBe(clock)
    expect(handle.store.unreadNotificationCount()).toBe(0)
    clock += 5
    const readAgain = handle.store.markNotificationsRead([added.notification.id])
    expect(readAgain[0].readAt).toBe(read[0].readAt)
    expect(handle.store.listNotifications({ unreadOnly: true }).total).toBe(0)

    const audit = handle.store.listAudit({ entityId: 'sched-n' })
    expect(audit.some((entry) => entry.action === 'schedule.create' && entry.groupId === 'local')).toBe(true)
    const notificationAudit = handle.store.listAudit({ entityKind: 'notification' })
    expect(notificationAudit.map((entry) => entry.action)).toContain('notification.read')

    handle.close()
    const reopened = storeAt(path)
    expect(reopened.store.getNotification(added.notification.id)?.readAt).toBe(read[0].readAt)
    expect(reopened.store.listAudit({ entityKind: 'schedule' }).length).toBeGreaterThan(0)
    reopened.close()
  })
})
