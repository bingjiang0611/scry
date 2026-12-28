import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { FleetOrigin, ScheduleDraft } from '../shared/fleet'
import { createFleetStore, type FleetDatabase, type FleetStore } from './fleet-store'
import { createFleetSync } from './fleet-sync'
import { dependencyOccurrenceId } from './fleet-scheduler-run-helpers'
import type { FleetSync, FleetSyncPeer, FleetSyncTransport } from './fleet-sync-types'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

let now = 1_000
const originA: FleetOrigin = { kind: 'user', surface: 'desktop', machineId: 'mac-a' }
const originB: FleetOrigin = { kind: 'user', surface: 'iphone', machineId: 'mac-b' }
const originX: FleetOrigin = { kind: 'user', surface: 'desktop', machineId: 'mac-x' }

function dbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'scry-fleet-sync-'))
  dirs.push(dir)
  return join(dir, 'fleet.db')
}

function openStore(path: string, localId: string): { native: DatabaseSync; store: FleetStore; close: () => void } {
  const native = new DatabaseSync(path)
  const db: FleetDatabase = {
    prepare: (sql) => native.prepare(sql) as unknown as ReturnType<FleetDatabase['prepare']>,
    exec: (sql) => native.exec(sql)
  }
  const store = createFleetStore(db, localId, { clock: () => now })
  return { native, store, close: () => native.close() }
}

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

interface Node {
  id: string
  path: string
  store: FleetStore
  sync: FleetSync
  close: () => void
}

class Hub {
  readonly offline = new Set<string>()
  readonly nodes = new Map<string, Node>()
  readonly overrides = new Map<string, (peerId: string, request: unknown) => Promise<unknown>>()
  readonly allIds: string[]
  private readonly paths = new Map<string, string>()

  constructor(ids: string[]) {
    this.allIds = ids
    for (const id of ids) this.paths.set(id, dbPath())
  }

  start(): void {
    for (const id of this.allIds) {
      const opened = openStore(this.paths.get(id) as string, id)
      const transport: FleetSyncTransport = {
        localId: id,
        peers: (): readonly FleetSyncPeer[] =>
          this.allIds
            .filter((other) => other !== id)
            .map((other) => ({ id: other, label: other, online: !this.offline.has(other) })),
        call: async (peerId, request) => {
          if (this.offline.has(peerId)) throw new Error('peer_offline')
          const override = this.overrides.get(id)
          if (override) return override(peerId, request)
          const target = this.nodes.get(peerId)
          if (!target) throw new Error(`unknown_peer:${peerId}`)
          return target.sync.handle(id, request)
        }
      }
      const node: Node = {
        id,
        path: this.paths.get(id) as string,
        store: opened.store,
        sync: createFleetSync({ store: opened.store, transport, clock: () => now }),
        close: opened.close
      }
      this.nodes.set(id, node)
    }
    this.joinGroup('fleet')
  }

  joinGroup(groupId: string): void {
    for (const node of this.nodes.values()) {
      const otherMembers = this.allIds.filter((id) => id !== node.id)
      if (!node.store.getGroup(groupId)) {
        node.store.createGroup({
          id: groupId,
          label: 'Fleet',
          origin: { kind: 'user', surface: 'desktop', machineId: node.id },
          members: otherMembers
        })
      }
    }
  }

  node(id: string): Node {
    return this.nodes.get(id) as Node
  }

  reinstall(id: string): void {
    this.node(id).close()
    const path = this.paths.get(id) as string
    rmSync(path, { force: true })
    const opened = openStore(path, id)
    const transport: FleetSyncTransport = {
      localId: id,
      peers: (): readonly FleetSyncPeer[] =>
        this.allIds
          .filter((other) => other !== id)
          .map((other) => ({ id: other, label: other, online: !this.offline.has(other) })),
      call: async (peerId, request) => {
        if (this.offline.has(peerId)) throw new Error('peer_offline')
        const target = this.nodes.get(peerId)
        if (!target) throw new Error(`unknown_peer:${peerId}`)
        return target.sync.handle(id, request)
      }
    }
    const node: Node = {
      id,
      path,
      store: opened.store,
      sync: createFleetSync({ store: opened.store, transport, clock: () => now }),
      close: opened.close
    }
    node.store.createGroup({
      id: 'fleet',
      label: 'Fleet',
      origin: { kind: 'user', surface: 'desktop', machineId: id },
      members: this.allIds.filter((other) => other !== id)
    })
    this.nodes.set(id, node)
  }

  restart(id: string): void {
    this.node(id).close()
    const opened = openStore(this.paths.get(id) as string, id)
    const existing = this.node(id)
    const transport: FleetSyncTransport = {
      localId: id,
      peers: (): readonly FleetSyncPeer[] =>
        this.allIds
          .filter((other) => other !== id)
          .map((other) => ({ id: other, label: other, online: !this.offline.has(other) })),
      call: async (peerId, request) => {
        if (this.offline.has(peerId)) throw new Error('peer_offline')
        const target = this.nodes.get(peerId)
        if (!target) throw new Error(`unknown_peer:${peerId}`)
        return target.sync.handle(id, request)
      }
    }
    this.nodes.set(id, {
      ...existing,
      store: opened.store,
      sync: createFleetSync({ store: opened.store, transport, clock: () => now }),
      close: opened.close
    })
  }
}

describe('fleet sync convergence', () => {
  it('converges plans bidirectionally and never shares plans with non-group peers', async () => {
    now = 10_000
    const hub = new Hub(['mac-a', 'mac-b'])
    hub.start()
    const a = hub.node('mac-a').store
    const b = hub.node('mac-b').store

    const created = a.createSchedule({
      draft: draft(),
      origin: originA,
      groupId: 'fleet',
      id: 'sched-1',
      clientRequestId: 'create-a'
    })
    // A private plan in the default local group must never reach B.
    a.createSchedule({ draft: draft('local only'), origin: originA, id: 'sched-local' })
    const first = await hub.node('mac-a').sync.sync()
    expect(first.peers[0]).toMatchObject({ peerId: 'mac-b', status: 'synced' })
    expect(b.getSchedule('sched-1')).toEqual(created.schedule)
    expect(b.getSchedule('sched-local')).toBeNull()
    expect(b.getScheduleRecord('sched-1')?.permission).toEqual({
      groupId: 'fleet',
      voterIds: ['mac-a', 'mac-b'],
      permissionCeiling: 'default'
    })

    now += 100
    const updated = b.updateSchedule({
      scheduleId: 'sched-1',
      expectedRevision: 1,
      patch: { name: 'Edited on B', state: 'paused', strict: true },
      origin: originB,
      clientRequestId: 'update-b'
    })
    await hub.node('mac-b').sync.sync()
    expect(a.getSchedule('sched-1')).toEqual(updated.schedule)
    expect(a.getScheduleRecord('sched-1')?.updatedByMachine).toBe('mac-b')
    expect(a.getScheduleRecord('sched-1')?.permission).toEqual(b.getScheduleRecord('sched-1')?.permission)

    const again = await hub.node('mac-a').sync.sync()
    expect(again.peers[0].status).toBe('synced')
    expect(a.getSchedule('sched-1')?.revision).toBe(2)
    expect(b.getSchedule('sched-1')?.revision).toBe(2)

    // An outsider cannot pull fleet plans and its push is rejected.
    const outsider = new Hub(['mac-x'])
    expect(b.isGroupMember('fleet', 'mac-x')).toBe(false)
    const pull = await hub.node('mac-a').sync.handle('mac-x', { op: 'sync.pull', version: 1, cursor: 0 })
    expect(pull).toEqual({ version: 1, epoch: a.syncEpoch(), changes: [], nextCursor: 0, hasMore: false })

    outsider.start()
    const x = outsider.node('mac-x').store
    x.createSchedule({ draft: draft('x'), origin: originX, groupId: 'fleet', id: 'sched-x' })
    const xChanges = x.listSyncChanges({ afterSeq: 0, limit: 10, allowedGroupIds: new Set(['fleet']) }).changes
    expect(xChanges.length).toBeGreaterThan(0)
    await expect(
      hub.node('mac-a').sync.handle('mac-x', {
        op: 'sync.push',
        version: 1,
        epoch: 'epoch-x',
        changes: xChanges
      })
    ).rejects.toMatchObject({ code: 'sync_unauthorized' })

    // B is a member of fleet, but not of A's default local group.
    const localChange = a.listSyncChanges({ afterSeq: 0, limit: 10, allowedGroupIds: new Set(['local']) }).changes[0]
    await expect(
      hub.node('mac-a').sync.handle('mac-b', {
        op: 'sync.push',
        version: 1,
        epoch: 'epoch-b',
        changes: [localChange]
      })
    ).rejects.toMatchObject({ code: 'sync_unauthorized' })
    for (const node of hub.nodes.values()) node.close()
    for (const node of outsider.nodes.values()) node.close()
  })
})

describe('fleet sync peer authorization', () => {
  it('does not let authorizePeer grant a non-member inbound or outbound access', async () => {
    now = 70_000
    const hub = new Hub(['mac-a', 'mac-b'])
    hub.start()
    const a = hub.node('mac-a')
    a.store.createSchedule({ draft: draft('Shared'), origin: originA, groupId: 'fleet', id: 'sched-auth-grant' })
    const fleetChange = a.store
      .listSyncChanges({ afterSeq: 0, limit: 10, allowedGroupIds: new Set(['fleet']) })
      .changes[0]
    expect(fleetChange).toBeDefined()

    const grantSync = createFleetSync({
      store: a.store,
      transport: { localId: 'mac-a', peers: () => [], call: async () => { throw new Error('unused') } },
      authorizePeer: () => true,
      clock: () => now
    })
    const pull = await grantSync.handle('mac-x', { op: 'sync.pull', version: 1, cursor: 0 })
    expect(pull).toEqual({ version: 1, epoch: a.store.syncEpoch(), changes: [], nextCursor: 0, hasMore: false })
    await expect(
      grantSync.handle('mac-x', { op: 'sync.push', version: 1, epoch: a.store.syncEpoch(), changes: [fleetChange] })
    ).rejects.toMatchObject({ code: 'sync_unauthorized' })

    let outboundCalls = 0
    const outbound = createFleetSync({
      store: a.store,
      transport: {
        localId: 'mac-a',
        peers: () => [{ id: 'mac-x', label: 'mac-x', online: true }],
        call: async () => {
          outboundCalls += 1
          return {}
        }
      },
      authorizePeer: () => true,
      clock: () => now
    })
    const synced = await outbound.sync('mac-x')
    expect(synced.peers[0]).toMatchObject({ peerId: 'mac-x', status: 'skipped', pushed: 0, pulled: 0 })
    expect(outboundCalls).toBe(0)
    for (const node of hub.nodes.values()) node.close()
  })

  it('honors an explicit authorizePeer denial for a member in both directions', async () => {
    now = 75_000
    const hub = new Hub(['mac-a', 'mac-b'])
    hub.start()
    const a = hub.node('mac-a')
    a.store.createSchedule({ draft: draft('Shared'), origin: originA, groupId: 'fleet', id: 'sched-auth-deny' })
    const fleetChange = a.store
      .listSyncChanges({ afterSeq: 0, limit: 10, allowedGroupIds: new Set(['fleet']) })
      .changes[0]
    expect(fleetChange).toBeDefined()

    const denySync = createFleetSync({
      store: a.store,
      transport: { localId: 'mac-a', peers: () => [], call: async () => { throw new Error('unused') } },
      authorizePeer: () => false,
      clock: () => now
    })
    const pull = await denySync.handle('mac-b', { op: 'sync.pull', version: 1, cursor: 0 })
    expect(pull).toEqual({ version: 1, epoch: a.store.syncEpoch(), changes: [], nextCursor: 0, hasMore: false })
    await expect(
      denySync.handle('mac-b', { op: 'sync.push', version: 1, epoch: a.store.syncEpoch(), changes: [fleetChange] })
    ).rejects.toMatchObject({ code: 'sync_unauthorized' })

    let outboundCalls = 0
    const outbound = createFleetSync({
      store: a.store,
      transport: {
        localId: 'mac-a',
        peers: () => [{ id: 'mac-b', label: 'mac-b', online: true }],
        call: async () => {
          outboundCalls += 1
          return {}
        }
      },
      authorizePeer: () => false,
      clock: () => now
    })
    const synced = await outbound.sync('mac-b')
    expect(synced.peers[0]).toMatchObject({ peerId: 'mac-b', status: 'skipped', pushed: 0, pulled: 0 })
    expect(outboundCalls).toBe(0)
    for (const node of hub.nodes.values()) node.close()
  })

  it('keeps member sync working with an allowing callback and without one', async () => {
    now = 80_000
    const hub = new Hub(['mac-a', 'mac-b'])
    hub.start()
    const a = hub.node('mac-a')
    const b = hub.node('mac-b')
    a.store.createSchedule({ draft: draft('Shared'), origin: originA, groupId: 'fleet', id: 'sched-auth-allow' })
    const fleetChange = a.store
      .listSyncChanges({ afterSeq: 0, limit: 10, allowedGroupIds: new Set(['fleet']) })
      .changes[0]
    expect(fleetChange).toBeDefined()

    const allowSync = createFleetSync({
      store: a.store,
      transport: {
        localId: 'mac-a',
        peers: () => [{ id: 'mac-b', label: 'mac-b', online: true }],
        call: async (_peerId, request) => b.sync.handle('mac-a', request)
      },
      authorizePeer: () => true,
      clock: () => now
    })
    const pull = await allowSync.handle('mac-b', { op: 'sync.pull', version: 1, cursor: 0 })
    expect((pull as { changes: unknown[] }).changes).toHaveLength(1)
    const push = await allowSync.handle('mac-b', {
      op: 'sync.push',
      version: 1,
      epoch: a.store.syncEpoch(),
      changes: [fleetChange]
    })
    expect(push).toMatchObject({ result: { received: 1, deduped: 1 } })
    const outbound = await allowSync.sync('mac-b')
    expect(outbound.peers[0]).toMatchObject({ peerId: 'mac-b', status: 'synced', pushed: 1 })
    expect(b.store.getSchedule('sched-auth-allow')).not.toBeNull()
    for (const node of hub.nodes.values()) node.close()
  })
})

describe('fleet sync conflict and dedupe rules', () => {
  it('does not let a reply from the old membership undo a pending history replay', async () => {
    const hub = new Hub(['mac-a', 'mac-b'])
    hub.start()
    const a = hub.node('mac-a')
    const b = hub.node('mac-b')
    try {
      a.store.createSchedule({ draft: draft(), origin: originA, groupId: 'fleet', id: 'before-change' })
      await b.sync.sync()
      expect(b.store.getSyncPeerState(a.id).pullCursor).toBeGreaterThan(0)
      hub.overrides.set(b.id, async (_peer, request) => {
        const reply = await a.sync.handle(b.id, request)
        b.store.setGroupMember('fleet', 'mac-c', true, { origin: originB })
        return reply
      })
      await b.sync.sync()
      expect(b.store.getSyncPeerState(a.id).pullCursor).toBe(0)
      hub.overrides.clear()
      await b.sync.sync()
      const cursor = b.store.getSyncPeerState(a.id).pullCursor
      expect(cursor).toBeGreaterThan(0)
      b.store.setGroupMember('fleet', 'mac-c', true, { origin: originB })
      expect(b.store.getSyncPeerState(a.id).pullCursor).toBe(cursor)
      expect((await b.sync.sync()).peers[0]).toMatchObject({ status: 'synced', pulled: 0, pushed: 0 })
    } finally {
      for (const node of hub.nodes.values()) node.close()
    }
  })

  it.each(['mac-a', 'mac-b'] as const)('replays an earlier plan and its finished run when %s syncs after voter approval', async initiator => {
    now = 21_000
    const hub = new Hub(['mac-a', 'mac-b', 'mac-c'])
    hub.offline.add('mac-c')
    hub.start()
    const a = hub.node('mac-a').store
    const b = hub.node('mac-b').store
    try {
      b.setGroupMember('fleet', 'mac-c', false, { origin: originB })
      const scheduleId = 'pending-voter'
      a.createSchedule({ draft: draft(), origin: originA, groupId: 'fleet', id: scheduleId })
      const { run } = a.createRun({ scheduleId, trigger: 'manual', scheduledFor: now, origin: originA })
      a.updateRunStatus({ runId: run.id, status: 'running', machineId: 'mac-a' })
      a.updateRunStatus({ runId: run.id, status: 'succeeded', endedAt: now + 20 })
      await hub.node('mac-a').sync.sync()
      await hub.node('mac-b').sync.sync()
      expect(b.getSchedule(scheduleId)).toBeNull()
      expect(b.getRun(run.id)).toBeNull()
      expect(a.getSyncPeerState('mac-b').pushCursor).toBeGreaterThan(0)
      expect(b.getSyncPeerState('mac-a').pullCursor).toBeGreaterThan(0)

      b.setGroupMember('fleet', 'mac-c', true, { origin: originB })
      await hub.node(initiator).sync.sync()
      expect(b.getSchedule(scheduleId)?.name).toBe(draft().name)
      expect(b.listRuns({ scheduleId }).runs).toMatchObject([{ id: run.id, status: 'succeeded' }])
      await hub.node(initiator).sync.sync()
      expect(b.listRuns({ scheduleId }).runs).toHaveLength(1)
    } finally {
      for (const node of hub.nodes.values()) node.close()
    }
  })

  it('ignores a run until its group owns the replicated plan, then accepts the same change', () => {
    now = 25_000
    const hub = new Hub(['mac-a', 'mac-b'])
    hub.start()
    const a = hub.node('mac-a').store
    const b = hub.node('mac-b').store
    try {
      const scheduleId = 'sched-ordered'
      a.createSchedule({ draft: draft(), origin: originA, groupId: 'fleet', id: scheduleId })
      const { run } = a.createRun({ scheduleId, trigger: 'scheduled', scheduledFor: 61_000, origin: originA })
      const { changes } = a.listSyncChanges({ afterSeq: 0, limit: 10, allowedGroupIds: new Set(['fleet']) })
      const plan = changes.find(change => change.entity === 'schedule')!
      const execution = changes.find(change => change.entity === 'run')!
      expect(b.applySyncChange(execution, 'mac-a')).toBe('blocked')
      expect(b.getRun(run.id)).toBeNull()
      expect(b.listOccurrences(scheduleId)).toEqual([])
      expect(b.applySyncChange(plan, 'mac-a')).toBe('applied')
      expect(b.applySyncChange(execution, 'mac-a')).toBe('applied')
      expect(b.applySyncChange(execution, 'mac-a')).toBe('deduped')
      if (execution.entity !== 'run') throw new Error('expected a run')
      expect(b.applySyncChange({
        ...execution, changeId: 'different-slot', record: { ...execution.record, scheduledFor: 61_001 }
      }, 'mac-a')).toBe('blocked')
      expect(b.listRuns({ scheduleId }).runs.map(item => item.id)).toEqual([run.id])
      expect(b.listOccurrences(scheduleId)).toMatchObject([{ runId: run.id }])
    } finally {
      for (const node of hub.nodes.values()) node.close()
    }
  })

  it.each(['id', 'occurrenceId'] as const)('keeps another group’s run and occurrence intact when %s is reused', (field) => {
    now = 25_000
    const hub = new Hub(['mac-a', 'mac-b'])
    hub.start()
    const a = hub.node('mac-a').store
    const b = hub.node('mac-b').store
    try {
      a.createSchedule({ draft: draft(), origin: originA, groupId: 'fleet', id: 'shared' })
      const [plan] = a.listSyncChanges({ afterSeq: 0, limit: 10, allowedGroupIds: new Set(['fleet']) }).changes
      expect(b.applySyncChange(plan, 'mac-a')).toBe('applied')
      b.createSchedule({ draft: draft(), origin: originB, groupId: 'local', id: 'local-plan' })
      const local = b.createRun({ scheduleId: 'local-plan', trigger: 'scheduled', scheduledFor: 61_000, origin: originB })
      const { run } = a.createRun({ scheduleId: 'shared', trigger: 'scheduled', scheduledFor: 61_000, origin: originA })
      const record = a.getRunRecord(run.id)!
      expect(b.applySyncChange({
        entity: 'run', changeId: 'replica-run', groupId: 'fleet',
        record: { ...record, [field]: field === 'id' ? local.run.id : local.occurrence!.occurrenceId }
      }, 'mac-a')).toBe('blocked')
      expect(b.getRun(local.run.id)).toEqual(local.run)
      expect(b.getOccurrence(local.occurrence!.occurrenceId)?.runId).toBe(local.run.id)
      expect(b.listRuns({ scheduleId: 'shared' }).runs).toEqual([])
    } finally {
      for (const node of hub.nodes.values()) node.close()
    }
  })

  it('propagates tombstones, rejects stale resurrection and revives only on a newer revision', async () => {
    now = 20_000
    const hub = new Hub(['mac-a', 'mac-b'])
    hub.start()
    const a = hub.node('mac-a').store
    const b = hub.node('mac-b').store
    a.createSchedule({ draft: draft(), origin: originA, groupId: 'fleet', id: 'sched-del' })
    const rev1Change = a.listSyncChanges({ afterSeq: 0, limit: 10, allowedGroupIds: new Set(['fleet']) }).changes[0]
    await hub.node('mac-a').sync.sync()
    expect(b.getSchedule('sched-del')?.revision).toBe(1)

    now += 10
    a.deleteSchedule({ scheduleId: 'sched-del', expectedRevision: 1, origin: originA })
    await hub.node('mac-a').sync.sync()
    expect(b.getSchedule('sched-del')).toBeNull()
    const tombstone = b.getScheduleRecord('sched-del')
    expect(tombstone?.deletedAt).toBe(now)

    const staleActive = JSON.parse(JSON.stringify(rev1Change)) as typeof rev1Change
    staleActive.changeId = 'mac-a:9001'
    expect(b.applySyncChange(staleActive, 'mac-a')).toBe('stale')
    const sameRevisionUpdate = JSON.parse(JSON.stringify(rev1Change)) as typeof rev1Change
    sameRevisionUpdate.changeId = 'mac-a:9002'
    if (sameRevisionUpdate.entity === 'schedule') {
      sameRevisionUpdate.record = {
        ...sameRevisionUpdate.record,
        revision: 2,
        name: 'stale concurrent update',
        updatedAt: now + 5_000
      }
      sameRevisionUpdate.record = sameRevisionUpdate.record
    }
    expect(b.applySyncChange(sameRevisionUpdate, 'mac-a')).toBe('stale')
    expect(b.getSchedule('sched-del')).toBeNull()

    now += 10
    const restored = a.restoreSchedule({ scheduleId: 'sched-del', expectedRevision: 2, origin: originA })
    expect(restored.schedule).toMatchObject({ revision: 3, state: 'active' })
    await hub.node('mac-a').sync.sync()
    expect(b.getSchedule('sched-del')).toEqual(restored.schedule)
    for (const node of hub.nodes.values()) node.close()
  })

  it('links the same upstream success observed at different times and accepts its final outcome', () => {
    now = 26_000
    const hub = new Hub(['mac-a', 'mac-b'])
    hub.start()
    const a = hub.node('mac-a').store
    const b = hub.node('mac-b').store
    try {
      const scheduleId = 'downstream'
      const dependencyRunId = 'upstream-success'
      const occurrenceId = dependencyOccurrenceId(scheduleId, [dependencyRunId])
      const changePage = () => a.listSyncChanges({ afterSeq: 0, limit: 10, allowedGroupIds: new Set(['fleet']) }).changes
      a.createSchedule({ draft: draft(), origin: originA, groupId: 'fleet', id: scheduleId })
      expect(b.applySyncChange(changePage()[0], 'mac-a')).toBe('applied')
      const trigger = 'dependency'
      b.ensureOccurrence({ scheduleId, occurrenceId, trigger, scheduledFor: now + 1, origin: originB })
      const { run } = a.createRun({ scheduleId, occurrenceId, trigger, scheduledFor: now, dependencyRunId, origin: originA })
      const first = changePage().at(-1)!
      expect(b.applySyncChange(first, 'mac-a')).toBe('applied')
      expect(b.getOccurrence(occurrenceId)?.runId).toBe(run.id)
      a.updateRunStatus({ runId: run.id, status: 'running', machineId: 'mac-a' })
      a.updateRunStatus({ runId: run.id, status: 'succeeded', endedAt: now + 30 })
      expect(b.applySyncChange(changePage().at(-1)!, 'mac-a')).toBe('applied')
      expect(b.listRuns({ scheduleId }).runs).toMatchObject([{ id: run.id, status: 'succeeded' }])
    } finally {
      for (const node of hub.nodes.values()) node.close()
    }
  })

  it('blocks stale terminal overwrites and dedupes scheduled and manual occurrences', async () => {
    now = 30_000
    const hub = new Hub(['mac-a', 'mac-b'])
    hub.start()
    const a = hub.node('mac-a').store
    const b = hub.node('mac-b').store
    a.createSchedule({ draft: draft(), origin: originA, groupId: 'fleet', id: 'sched-run' })
    await hub.node('mac-a').sync.sync()

    const manual = a.createRun({
      scheduleId: 'sched-run',
      trigger: 'manual',
      scheduledFor: 40_000,
      origin: originA,
      id: 'run-1'
    })
    now += 10
    a.updateRunStatus({ runId: manual.run.id, status: 'running', machineId: 'mac-a' })
    const runningChange = a
      .listSyncChanges({ afterSeq: 0, limit: 50, allowedGroupIds: new Set(['fleet']) })
      .changes.find((change) => change.entity === 'run' && change.record.status === 'running')
    expect(runningChange).toBeDefined()
    now += 10
    a.updateRunStatus({ runId: manual.run.id, status: 'succeeded', endedAt: now })
    await hub.node('mac-a').sync.sync()
    expect(b.getRun('run-1')?.status).toBe('succeeded')

    const staleRunning = JSON.parse(JSON.stringify(runningChange)) as NonNullable<typeof runningChange>
    staleRunning.changeId = 'mac-a:9100'
    expect(b.applySyncChange(staleRunning, 'mac-a')).toBe('stale')
    expect(b.getRun('run-1')?.status).toBe('succeeded')
    expect(() => b.updateRunStatus({ runId: 'run-1', status: 'running' }))
      .toThrowError(expect.objectContaining({ code: 'terminal_run_immutable' }))

    // Two machines independently schedule the same occurrence offline.
    const scheduledFor = 60_000
    const onA = a.createRun({ scheduleId: 'sched-run', trigger: 'scheduled', scheduledFor, origin: originA })
    const onB = b.createRun({ scheduleId: 'sched-run', trigger: 'scheduled', scheduledFor, origin: originB })
    expect(onA.run.id).toBe(onB.run.id)
    await hub.node('mac-a').sync.sync()
    await hub.node('mac-b').sync.sync()
    const aOccurrences = a.listRuns({ scheduleId: 'sched-run' }).runs.filter((run) => run.scheduledFor === scheduledFor)
    const bOccurrences = b.listRuns({ scheduleId: 'sched-run' }).runs.filter((run) => run.scheduledFor === scheduledFor)
    expect(aOccurrences).toHaveLength(1)
    expect(bOccurrences).toHaveLength(1)
    expect(aOccurrences[0].id).toBe(onA.run.id)
    expect(bOccurrences[0].id).toBe(onA.run.id)

    // Different explicit ids for one occurrence converge to a single canonical run.
    const occA = a.createRun({
      scheduleId: 'sched-run',
      trigger: 'manual',
      scheduledFor: 70_000,
      occurrenceId: 'occ-shared',
      id: 'run-a-occ',
      origin: originA
    })
    const occB = b.createRun({
      scheduleId: 'sched-run',
      trigger: 'manual',
      scheduledFor: 70_000,
      occurrenceId: 'occ-shared',
      id: 'run-b-occ',
      origin: originB
    })
    expect(occA.created && occB.created).toBe(true)
    await hub.node('mac-a').sync.sync()
    await hub.node('mac-b').sync.sync()
    const aShared = a.listRuns({ scheduleId: 'sched-run' }).runs.filter((run) => run.scheduledFor === 70_000)
    const bShared = b.listRuns({ scheduleId: 'sched-run' }).runs.filter((run) => run.scheduledFor === 70_000)
    expect(aShared.map((run) => run.id)).toEqual(['run-a-occ'])
    expect(bShared.map((run) => run.id)).toEqual(['run-a-occ'])
    expect(b.getRun('run-b-occ')?.id).toBe('run-a-occ')
    expect(a.getRun('run-b-occ')?.id).toBe('run-a-occ')
    expect(a.getOccurrence('occ-shared')?.runId).toBe('run-a-occ')
    expect(b.getOccurrence('occ-shared')?.runId).toBe('run-a-occ')
    for (const node of hub.nodes.values()) node.close()
  })

  it('blocks sync attempts to change voter snapshot or raise the permission ceiling', async () => {
    now = 35_000
    const hub = new Hub(['mac-a', 'mac-b'])
    hub.start()
    const a = hub.node('mac-a').store
    a.createSchedule({
      draft: draft(),
      origin: originA,
      groupId: 'fleet',
      id: 'sched-perm',
      permissionCeiling: 'default'
    })
    await hub.node('mac-a').sync.sync()
    const b = hub.node('mac-b').store
    const original = b.listSyncChanges({ afterSeq: 0, limit: 10, allowedGroupIds: new Set(['fleet']) }).changes[0]
    expect(original.entity).toBe('schedule')
    if (original.entity !== 'schedule') throw new Error('expected schedule change')

    const escalated = JSON.parse(JSON.stringify(original)) as typeof original
    escalated.changeId = 'mac-b:9901'
    escalated.record = {
      ...escalated.record,
      revision: 9,
      updatedAt: now + 100,
      updatedByMachine: 'mac-b',
      updatedByOrigin: originB,
      permission: { ...escalated.record.permission, permissionCeiling: 'full_access' }
    }
    const reply = (await hub.node('mac-a').sync.handle('mac-b', {
      op: 'sync.push',
      version: 1,
      epoch: b.syncEpoch(),
      changes: [escalated]
    })) as { result: { blocked: number; applied: number } }
    expect(reply.result).toMatchObject({ received: 1, applied: 0, blocked: 1 })
    expect(a.getScheduleRecord('sched-perm')?.permission.permissionCeiling).toBe('default')
    expect(a.getSchedule('sched-perm')?.revision).toBe(1)

    const voterChange = JSON.parse(JSON.stringify(original)) as typeof original
    voterChange.changeId = 'mac-b:9902'
    voterChange.record = {
      ...voterChange.record,
      revision: 10,
      updatedAt: now + 200,
      updatedByMachine: 'mac-b',
      updatedByOrigin: originB,
      permission: { ...voterChange.record.permission, voterIds: ['mac-b'] }
    }
    const voterReply = (await hub.node('mac-a').sync.handle('mac-b', {
      op: 'sync.push',
      version: 1,
      epoch: b.syncEpoch(),
      changes: [voterChange]
    })) as { result: { blocked: number; applied: number } }
    expect(voterReply.result).toMatchObject({ applied: 0, blocked: 1 })
    expect(a.getScheduleRecord('sched-perm')?.permission.voterIds).toEqual(['mac-a', 'mac-b'])
    for (const node of hub.nodes.values()) node.close()
  })
})

describe('fleet sync reconnect, notifications and strict protocol', () => {
  it('resumes incrementally after offline peers, restarts and peer reinstall', async () => {
    now = 40_000
    const hub = new Hub(['mac-a', 'mac-b'])
    hub.start()
    const a = hub.node('mac-a').store
    const b = hub.node('mac-b').store
    hub.offline.add('mac-b')
    a.createSchedule({ draft: draft(), origin: originA, groupId: 'fleet', id: 'sched-off' })
    now += 10
    a.updateSchedule({
      scheduleId: 'sched-off',
      expectedRevision: 1,
      patch: { name: 'Offline edit' },
      origin: originA
    })
    const offline = await hub.node('mac-a').sync.sync()
    expect(offline.peers[0]).toMatchObject({ peerId: 'mac-b', status: 'offline' })
    expect(b.getSchedule('sched-off')).toBeNull()

    hub.offline.delete('mac-b')
    const online = await hub.node('mac-a').sync.sync()
    expect(online.peers[0]).toMatchObject({ peerId: 'mac-b', status: 'synced' })
    expect(b.getSchedule('sched-off')).toMatchObject({ revision: 2, name: 'Offline edit' })

    hub.restart('mac-a')
    hub.restart('mac-b')
    now += 10
    hub.node('mac-b').store.updateSchedule({
      scheduleId: 'sched-off',
      expectedRevision: 2,
      patch: { state: 'paused' },
      origin: originB
    })
    await hub.node('mac-b').sync.sync()
    expect(hub.node('mac-a').store.getSchedule('sched-off')).toMatchObject({ revision: 3, state: 'paused' })

    // Reinstalled peer has a new epoch and an empty database; A must resend everything.
    hub.reinstall('mac-b')
    expect(hub.node('mac-b').store.getSchedule('sched-off')).toBeNull()
    const repaired = await hub.node('mac-a').sync.sync()
    expect(repaired.peers[0]).toMatchObject({ peerId: 'mac-b', status: 'synced' })
    expect(hub.node('mac-b').store.getSchedule('sched-off')).toMatchObject({ revision: 3, state: 'paused' })
    for (const node of hub.nodes.values()) node.close()
  })

  it('syncs notifications and keeps the earliest read timestamp', async () => {
    now = 50_000
    const hub = new Hub(['mac-a', 'mac-b'])
    hub.start()
    const a = hub.node('mac-a').store
    const b = hub.node('mac-b').store
    a.createSchedule({ draft: draft(), origin: originA, groupId: 'fleet', id: 'sched-notify' })
    const added = a.addNotification({
      kind: 'schedule_run',
      severity: 'success',
      title: 'Run finished',
      body: 'All good',
      scheduleId: 'sched-notify',
      channels: ['desktop']
    })
    await hub.node('mac-a').sync.sync()
    const mirrored = b.getNotification(added.notification.id)
    expect(mirrored).toEqual(added.notification)

    now += 5
    a.markNotificationsRead([added.notification.id])
    now += 20
    b.markNotificationsRead([added.notification.id])
    await hub.node('mac-b').sync.sync()
    await hub.node('mac-a').sync.sync()
    expect(a.getNotification(added.notification.id)?.readAt).toBe(50_005)
    expect(b.getNotification(added.notification.id)?.readAt).toBe(50_005)
    expect(b.unreadNotificationCount()).toBe(0)
    for (const node of hub.nodes.values()) node.close()
  })

  it('strictly rejects malformed, unknown and oversized sync payloads', async () => {
    now = 60_000
    const hub = new Hub(['mac-a', 'mac-b'])
    hub.start()
    const a = hub.node('mac-a')
    expect(() =>
      createFleetSync({
        store: a.store,
        transport: { localId: 'other', peers: () => [], call: async () => ({}) }
      })
    ).toThrowError(expect.objectContaining({ code: 'sync_invalid_transport' }))
    await expect(a.sync.handle('mac-b', null)).rejects.toMatchObject({ code: 'sync_invalid_request' })
    await expect(a.sync.handle('mac-b', { op: 'schedule.list' })).rejects.toMatchObject({ code: 'sync_unsupported_op' })
    await expect(a.sync.handle('mac-b', { op: 'sync.ping', version: 1 })).rejects.toMatchObject({
      code: 'sync_unsupported_op'
    })
    await expect(a.sync.handle('mac-b', { op: 'sync.pull', version: 2 })).rejects.toMatchObject({
      code: 'sync_invalid_request'
    })
    await expect(a.sync.handle('mac-b', { op: 'sync.pull', version: 1, extra: true })).rejects.toMatchObject({
      code: 'sync_invalid_request'
    })
    await expect(
      a.sync.handle('mac-b', { op: 'sync.push', version: 1, epoch: 'e', changes: [{ changeId: 'x:1' }] })
    ).rejects.toMatchObject({ code: 'sync_invalid_request' })
    await expect(a.sync.handle('mac-b', { op: 'sync.pull', version: 1, limit: 501 })).rejects.toMatchObject({
      code: 'sync_invalid_request'
    })

    a.store.createSchedule({ draft: draft(), origin: originA, groupId: 'fleet', id: 'sched-valid' })
    const change = a.store.listSyncChanges({ afterSeq: 0, limit: 10, allowedGroupIds: new Set(['fleet']) }).changes[0]
    const withSecret = { ...change, secret: 'token' }
    await expect(
      a.sync.handle('mac-b', { op: 'sync.push', version: 1, epoch: 'e', changes: [withSecret] })
    ).rejects.toMatchObject({ code: 'sync_invalid_request' })
    const badRecord = JSON.parse(JSON.stringify(change)) as Record<string, unknown>
    badRecord.record = { ...(badRecord.record as Record<string, unknown>), leakedSession: { turns: [] } }
    await expect(
      a.sync.handle('mac-b', { op: 'sync.push', version: 1, epoch: 'e', changes: [badRecord] })
    ).rejects.toMatchObject({ code: 'sync_invalid_request' })

    hub.overrides.set('mac-a', async () => ({
      version: 1,
      epoch: 'remote',
      changes: [],
      nextCursor: 0,
      hasMore: false,
      extra: 'bad'
    }))
    const failed = await a.sync.sync()
    expect(failed.peers[0]).toMatchObject({ peerId: 'mac-b', status: 'failed' })
    expect(failed.peers[0].error).toContain('sync_invalid_response')
    expect(a.store.getSyncPeerState('mac-b').lastError).toContain('sync_invalid_response')
    for (const node of hub.nodes.values()) node.close()
  })
})
