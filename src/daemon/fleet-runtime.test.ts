import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { LOCAL_USER_ACTOR } from '../host-runtime/orchestration/types'
import type { AgentCallerIdentity } from '../shared/session-messaging'
import type {
  FleetNotification,
  ScheduleRun
} from '../shared/fleet'
import { fleetOccurrenceId } from './fleet-store'
import { createIphoneAuthority, createMcpAuthority } from './fleet-policy'
import {
  createFleetRuntime,
  type FleetRuntime,
  type FleetRuntimeCallers
} from './fleet-runtime'
import type { FleetLocalMachineObservation } from './fleet-machine'
import type { FleetTransport, FleetTransportPeer } from './fleet-router'
import { workspaceKeyForCwd } from './workspace-key'

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const C = 'c'.repeat(64)

interface Endpoint {
  id: string
  label: string
  online: boolean
  handler?: (peerId: string, request: unknown) => Promise<unknown>
}

class TestNetwork {
  readonly endpoints = new Map<string, Endpoint>()
  private readonly dropReplyOps = new Set<string>()

  add(id: string, online = true): void {
    this.endpoints.set(id, { id, label: `machine-${id.slice(0, 4)}`, online })
  }

  dropNextReply(op: string): void {
    this.dropReplyOps.add(op)
  }

  setOnline(id: string, online: boolean): void {
    const endpoint = this.endpoints.get(id)
    if (endpoint) endpoint.online = online
  }

  transportFor(localId: string): FleetTransport {
    const self = this.endpoints.get(localId)!
    return {
      localId,
      peers: (): readonly FleetTransportPeer[] =>
        [...this.endpoints.values()]
          .filter((endpoint) => endpoint.id !== localId)
          .map((endpoint) => ({ id: endpoint.id, label: endpoint.label, online: endpoint.online })),
      call: async (peerId, request) => {
        const target = this.endpoints.get(peerId)
        if (!target || target.id === localId) {
          throw Object.assign(new Error('unknown fleet peer'), { code: 'fleet_unknown_peer' })
        }
        if (!target.online) throw Object.assign(new Error('fleet peer offline'), { code: 'fleet_peer_offline' })
        if (!target.handler) throw Object.assign(new Error('fleet peer closed'), { code: 'fleet_peer_closed' })
        const response = await target.handler(localId, request)
        const op = (request as { op?: unknown } | null)?.op
        if (typeof op === 'string' && this.dropReplyOps.delete(op)) {
          throw Object.assign(new Error('fleet reply lost after dispatch'), { code: 'fleet_reply_lost' })
        }
        return response
      },
      handle: (handler) => {
        self.handler = handler
      },
      close: () => {
        self.handler = undefined
      }
    }
  }

  inbound(id: string): (peerId: string, request: unknown) => Promise<unknown> {
    const handler = this.endpoints.get(id)?.handler
    if (!handler) throw new Error(`no inbound handler for ${id}`)
    return handler
  }
}

interface Clock {
  now: number
}

interface Instance {
  id: string
  runtime: FleetRuntime
  sink: EventSink
  db: Database.Database
  root: string
  workspace: string
  other: string
  notifications: FleetNotification[]
  iphonePaired: { revoked: boolean }
  activeAgents: Map<string, { workspaceCwd: string; permissionMode: 'default' | 'auto_accept_edits' | 'auto_review' | 'full_access' }>
}

const instances: Instance[] = []
const networks: TestNetwork[] = []
const tempRoots: string[] = []

afterEach(async () => {
  for (const instance of instances.splice(0).reverse()) {
    try {
      await instance.runtime.stop()
    } catch {
      // already stopped
    }
    try {
      instance.sink.close()
    } catch {
      // already closed
    }
    try {
      instance.db.close()
    } catch {
      // already closed
    }
  }
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
  networks.splice(0)
})

function makeNetwork(ids: readonly string[]): TestNetwork {
  const network = new TestNetwork()
  for (const id of ids) network.add(id)
  networks.push(network)
  return network
}

function observationFor(workspace: string): FleetLocalMachineObservation {
  return {
    name: 'test-machine',
    platform: 'macos',
    metrics: {
      sampledAt: 1_710_000_000_000,
      uptimeSec: 100,
      cpu: { percent: 5, cores: 8, load1: 0.1 },
      memory: { totalBytes: 8_000_000_000, usedBytes: 1_000_000_000, pressure: 'low', swapUsedBytes: 0, swapTotalBytes: 0 },
      disks: [],
      scry: { daemon: { cpuPercent: 1, rssBytes: 1000 }, providers: null },
      runs: { active: 0, queued: null }
    },
    activeRunIds: [],
    workspaces: [{ path: workspace, repository: null, branch: null, available: true }],
    providers: [{ providerId: 'claude', availability: 'ready', models: ['claude-sonnet-4'] }]
  }
}

function makeInstance(
  network: TestNetwork,
  id: string,
  clock: Clock,
  voterIds: readonly string[] = [A, B, C],
  options?: { resolveRepository?: (repository: string) => Promise<string> }
): Instance {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `scry-fleet-runtime-${id.slice(0, 2)}-`)))
  tempRoots.push(root)
  const workspace = join(root, 'workspace')
  const other = join(root, 'other')
  const userData = join(root, 'user-data')
  mkdirSync(workspace)
  mkdirSync(other)
  mkdirSync(userData)
  const db = new Database(join(root, 'fleet.sqlite'))
  const sink = EventSink.open({ userDataDir: userData })
  const notifications: FleetNotification[] = []
  const iphonePaired = { revoked: false }
  const activeAgents = new Map<string, { workspaceCwd: string; permissionMode: 'default' | 'auto_accept_edits' | 'auto_review' | 'full_access' }>()
  const callers: FleetRuntimeCallers = {
    iphone: ({ deviceId }) => {
      if (deviceId !== 'iphone-device-1') return null
      return createIphoneAuthority({
        deviceId,
        paired: true,
        revoked: iphonePaired.revoked,
        machineId: id,
        now: clock.now
      })
    },
    mcp: ({ caller }) => {
      const active = activeAgents.get(`${caller.sessionKey}:${caller.runId}`)
      if (!active) return null
      return createMcpAuthority({
        caller,
        workspace: { key: workspaceKeyForCwd(active.workspaceCwd), cwd: active.workspaceCwd },
        machineId: id,
        permissionMode: active.permissionMode
      })
    }
  }
  const commit = {
    commitSeq: () => Number(
      (sink.handle.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM orch_event').get() as { seq: number }).seq
    ),
    waitForWake: async (timeoutMs: number) => {
      await new Promise((resolve) => setTimeout(resolve, Math.min(timeoutMs, 2)))
    }
  }
  const runtime = createFleetRuntime({
    localId: id,
    db,
    transport: network.transportFor(id),
    clock: () => clock.now,
    voterIds,
    localProbes: { observe: async () => observationFor(workspace) },
    execution: {
      sink,
      commit,
      authorizeWorkspace: (cwd) => {
        const canonical = realpathSync(cwd)
        if (canonical !== workspace && canonical !== other) throw new Error('workspace not authorized')
        return canonical
      },
      workspaceKeyFor: (cwd) => (cwd ? `dir:${realpathSync(cwd)}` : ''),
      ...(options?.resolveRepository ? { resolveRepository: options.resolveRepository } : {}),
      pump: () => undefined,
      requestRunStop: () => true
    },
    callers,
    deliverNotification: (notification) => {
      notifications.push(notification)
    },
    onError: () => undefined
  })
  const instance: Instance = {
    id,
    runtime,
    sink,
    db,
    root,
    workspace,
    other,
    notifications,
    iphonePaired,
    activeAgents
  }
  instances.push(instance)
  return instance
}

function seedSession(instance: Instance, sessionKey: string, cwd: string, title: string): void {
  instance.sink.authorizeActor(LOCAL_USER_ACTOR)
  const payload = { sessionKey, provider: 'claude', profile: null, cwd, title }
  const result = instance.sink.execute({
    type: 'session.create',
    commandId: `seed:${sessionKey}`,
    actor: LOCAL_USER_ACTOR,
    scope: 'local',
    at: 1_700_000_000_000,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
  expect(result.kind).toBe('accepted')
}

function rpcEnvelope(id: string, op: string, payload: unknown): Record<string, unknown> {
  return { kind: 'fleet.rpc', version: 1, id, op, payload }
}

describe('fleet runtime composition', () => {
  it('schedules through the public port, elects an issuer, runs on another machine, and exposes schedule-scoped session views', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const dueAt = clock.now + 10_000
    const network = makeNetwork([A, B])
    const a = makeInstance(network, A, clock)
    const b = makeInstance(network, B, clock)
    const draft = {
      name: 'nightly-checks',
      prompt: 'run the nightly checks',
      trigger: { kind: 'once', at: dueAt },
      workspace: { kind: 'machine_paths', paths: { [A]: a.workspace, [B]: b.workspace } },
      placement: { mode: 'prefer', machineIds: [B] },
      strict: false,
      models: { preferred: { provider: 'claude', model: 'claude-sonnet-4', effort: 'high' }, fallbacks: [] },
      notification: { policy: 'agent', channels: ['desktop'] },
      overlap: 'skip',
      dependsOn: []
    }

    const created = await a.runtime.desktopPort.request({
      op: 'schedule.create',
      clientRequestId: 'create-1',
      draft
    } as never)
    const schedule = (created as { schedule: { id: string; revision: number; nextRunAt: number } }).schedule
    expect(schedule.nextRunAt).toBe(dueAt)

    await a.runtime.sync()
    const onB = await b.runtime.desktopPort.request({ op: 'schedule.get', scheduleId: schedule.id } as never) as { schedule: { prompt: string } }
    expect(onB.schedule.prompt).toBe(draft.prompt)

    clock.now = dueAt + 500
    await a.runtime.tick()

    const historyA = await a.runtime.desktopPort.request({ op: 'schedule.history', scheduleId: schedule.id } as never) as {
      runs: ScheduleRun[]
    }
    expect(historyA.runs).toHaveLength(1)
    const run = historyA.runs[0]!
    expect(run.status).toBe('running')
    expect(run.machineId).toBe(B)
    expect(run.sessionKey).toMatch(/^fleet-session-/)
    expect(run.runId).toEqual(expect.any(String))
    expect(run.origin).toMatchObject({ kind: 'schedule', scheduleId: schedule.id, runId: run.id })

    const sessionOnB = b.sink.getSession(run.sessionKey!)
    expect(sessionOnB).toBeDefined()
    expect(sessionOnB?.cwd).toBe(b.workspace)
    expect(b.sink.getRun(run.runId!)).toBeDefined()

    await a.runtime.sync()
    const historyB = await b.runtime.desktopPort.request({ op: 'schedule.history', scheduleId: schedule.id } as never) as {
      runs: ScheduleRun[]
    }
    expect(historyB.runs.map((item) => item.id)).toContain(run.id)

    seedSession(a, 'ordinary-local', a.workspace, 'ordinary')
    const listA = await a.runtime.desktopPort.request({ op: 'session.list', limit: 10 } as never) as {
      sessions: { sessionKey: string; machineId: string | null; title: string | null }[]
    }
    expect(listA.sessions).toEqual([
      expect.objectContaining({ sessionKey: run.sessionKey, machineId: B, title: 'nightly-checks' })
    ])

    const readViaA = await a.runtime.desktopPort.request({
      op: 'session.read',
      sessionKey: run.sessionKey,
      machineId: B,
      limit: 5
    } as never) as { session: { sessionKey: string; machineId: string | null }; items: unknown[] }
    expect(readViaA.session).toMatchObject({ sessionKey: run.sessionKey, machineId: B })
    expect(Array.isArray(readViaA.items)).toBe(true)
    const iphoneRead = await a.runtime.iphonePort({ deviceId: 'iphone-device-1' }).request({
      op: 'session.read',
      sessionKey: run.sessionKey,
      machineId: B,
      limit: 5
    } as never) as { session: { sessionKey: string; machineId: string | null } }
    expect(iphoneRead.session).toMatchObject({ sessionKey: run.sessionKey, machineId: B })

    const readResolved = await a.runtime.desktopPort.request({
      op: 'session.read',
      sessionKey: run.sessionKey,
      limit: 5
    } as never) as { session: { sessionKey: string; machineId: string | null } }
    expect(readResolved.session).toMatchObject({ sessionKey: run.sessionKey, machineId: B })

    seedSession(b, 'ordinary-session', b.workspace, 'ordinary chat')
    const listB = await b.runtime.desktopPort.request({ op: 'session.list', limit: 10 } as never) as {
      sessions: { sessionKey: string }[]
    }
    expect(listB.sessions.map((item) => item.sessionKey)).toEqual([run.sessionKey])
    await expect(b.runtime.desktopPort.request({
      op: 'session.read',
      sessionKey: 'ordinary-session',
      limit: 5
    } as never)).rejects.toMatchObject({ code: 'session_not_found' })

    seedSession(b, 'caller-session', b.workspace, 'mcp caller')
    seedSession(b, 'outside-session', b.other, 'outside workspace')
    const caller: AgentCallerIdentity = {
      sessionKey: 'caller-session',
      providerSessionKey: 'psess-caller',
      runId: run.runId!,
      hop: 0,
      grantId: 'grant:caller'
    }
    b.activeAgents.set(`${caller.sessionKey}:${caller.runId}`, { workspaceCwd: b.workspace, permissionMode: 'default' })
    const mcp = b.runtime.mcpPort({ caller })
    const mcpList = await mcp.request({ op: 'session.list', scope: 'workspace', limit: 20 } as never) as {
      sessions: { sessionKey: string; cwd: string | null }[]
    }
    expect(mcpList.sessions.map((item) => item.sessionKey)).toContain('caller-session')
    expect(mcpList.sessions.map((item) => item.sessionKey)).not.toContain('outside-session')
    expect(mcpList.sessions.every((item) => item.cwd === b.workspace)).toBe(true)

    const notification = await b.runtime.notifyFromRun(caller, { body: 'nightly done', title: 'Nightly' })
    expect(notification).toMatchObject({ kind: 'agent', runId: run.id, scheduleId: schedule.id, sessionKey: run.sessionKey })
    expect(b.notifications.length).toBe(1)
    expect(b.activeAgents.delete(`${caller.sessionKey}:${caller.runId}`)).toBe(true)
    await expect(b.runtime.notifyFromRun(caller, { body: 'again' })).rejects.toMatchObject({ code: 'unauthorized' })
    await expect(b.runtime.notifyFromRun({ ...caller, runId: 'forged-run' }, { body: 'x' })).rejects.toMatchObject({ code: 'unauthorized' })

    clock.now = dueAt + 6000
    await a.runtime.tick()
    const rechecked = await a.runtime.desktopPort.request({ op: 'schedule.history', scheduleId: schedule.id } as never) as {
      runs: ScheduleRun[]
    }
    expect(rechecked.runs[0]?.status).toBe('running')

    const stopped = await a.runtime.desktopPort.request({
      op: 'schedule.stop',
      scheduleId: schedule.id,
      runId: run.id,
      reason: 'test stop',
      clientRequestId: 'stop-1'
    } as never) as { run: ScheduleRun }
    expect(stopped.run.status).toBe('stopped')
    expect(b.sink.getRun(run.runId!)?.stopState).toBe('requested')
    await a.runtime.sync()
    const stoppedOnB = await b.runtime.desktopPort.request({ op: 'schedule.history', scheduleId: schedule.id } as never) as {
      runs: ScheduleRun[]
    }
    expect(stoppedOnB.runs[0]?.status).toBe('stopped')

    const sessionKey = stopped.run.sessionKey ?? run.sessionKey!
    const listOnB = async () => {
      const page = await b.runtime.desktopPort.request({ op: 'session.list', limit: 10 } as never) as {
        sessions: { sessionKey: string }[]
      }
      return page.sessions.map((entry) => entry.sessionKey)
    }
    expect(await listOnB()).toEqual([sessionKey])

    const archivePayload = { sessionKey }
    const archived = b.sink.execute({
      type: 'session.archive',
      commandId: `archive:${sessionKey}`,
      actor: 'system',
      scope: 'system',
      at: clock.now,
      payload: archivePayload,
      payloadSha256: sha256Hex(canonicalJson(archivePayload))
    } as never)
    expect(archived.kind).toBe('accepted')
    expect(b.sink.getSession(sessionKey)?.archivedAt).not.toBeNull()
    expect(await listOnB()).toEqual([])

    const restorePayload = { sessionKey }
    const restored = b.sink.execute({
      type: 'session.restore',
      commandId: `restore:${sessionKey}`,
      actor: 'system',
      scope: 'system',
      at: clock.now,
      payload: restorePayload,
      payloadSha256: sha256Hex(canonicalJson(restorePayload))
    } as never)
    expect(restored.kind).toBe('accepted')
    expect(await listOnB()).toEqual([sessionKey])

    const deleted = b.sink.deleteSession({
      sessionKey,
      cwd: b.workspace,
      actor: 'system',
      scope: 'system',
      at: clock.now
    })
    expect(deleted.status).toBe('deleted')
    expect(b.sink.getSession(sessionKey)).toBeUndefined()
    expect(await listOnB()).toEqual([])

    expect(a.sink.getSession(sessionKey)).toBeUndefined()
    const listRemoteOnA = await a.runtime.desktopPort.request({ op: 'session.list', limit: 10 } as never) as {
      sessions: { sessionKey: string; machineId: string | null }[]
    }
    expect(listRemoteOnA.sessions).toEqual([
      expect.objectContaining({ sessionKey, machineId: B })
    ])
  })

  it('notifies from a remote scheduled run before its schedule row has replicated', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const dueAt = clock.now + 10_000
    const network = makeNetwork([A, B])
    const a = makeInstance(network, A, clock)
    const b = makeInstance(network, B, clock)
    const draft = {
      name: 'early-notify',
      prompt: 'run before replication',
      trigger: { kind: 'once', at: dueAt },
      workspace: { kind: 'machine_paths', paths: { [A]: a.workspace, [B]: b.workspace } },
      placement: { mode: 'prefer', machineIds: [B] },
      strict: false,
      models: { preferred: { provider: 'claude', model: 'claude-sonnet-4', effort: 'high' }, fallbacks: [] },
      notification: { policy: 'agent', channels: ['desktop'] },
      overlap: 'skip',
      dependsOn: []
    }
    const created = await a.runtime.desktopPort.request({
      op: 'schedule.create',
      clientRequestId: 'early-create',
      draft
    } as never)
    const schedule = (created as { schedule: { id: string } }).schedule
    await a.runtime.sync()

    clock.now = dueAt + 500
    await a.runtime.tick()
    const historyA = await a.runtime.desktopPort.request({ op: 'schedule.history', scheduleId: schedule.id } as never) as {
      runs: ScheduleRun[]
    }
    const run = historyA.runs[0]!
    expect(run.status).toBe('running')
    expect(run.sessionKey).toBeTruthy()
    expect(run.runId).toBeTruthy()

    // B owns the active execution but has not pulled the occurrence row yet.
    const beforeSync = await b.runtime.desktopPort.request({ op: 'schedule.history', scheduleId: schedule.id } as never) as {
      runs: ScheduleRun[]
    }
    expect(beforeSync.runs).toHaveLength(0)

    const caller: AgentCallerIdentity = {
      sessionKey: run.sessionKey!,
      providerSessionKey: 'psess-early',
      runId: run.runId!,
      hop: 0,
      grantId: 'grant:early'
    }
    b.activeAgents.set(`${caller.sessionKey}:${caller.runId}`, { workspaceCwd: b.workspace, permissionMode: 'default' })
    const notification = await b.runtime.notifyFromRun(caller, { body: 'early done' })
    expect(notification).toMatchObject({
      kind: 'agent',
      runId: run.id,
      scheduleId: schedule.id,
      sessionKey: run.sessionKey,
      body: 'early done'
    })
    expect(b.notifications).toHaveLength(1)
    const again = await b.runtime.notifyFromRun(caller, { body: 'again' })
    expect(again?.id).toBe(notification!.id)
    expect(b.notifications).toHaveLength(1)
  })

  it('binds the narrow launch RPC to trusted issuer, local revision, permission, model path, workspace and idempotency', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const dueAt = clock.now + 10_000
    const network = makeNetwork([A, B, C, C.replace(/^c/, 'd')])
    const a = makeInstance(network, A, clock)
    const b = makeInstance(network, B, clock)
    const draft = {
      name: 'strict-bind',
      prompt: 'local plan prompt',
      trigger: { kind: 'once', at: dueAt },
      workspace: { kind: 'machine_paths', paths: { [A]: a.workspace, [B]: b.workspace } },
      placement: { mode: 'fixed', machineIds: [B] },
      strict: false,
      models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
      notification: { policy: 'never', channels: [] },
      overlap: 'skip',
      dependsOn: []
    }
    const created = await a.runtime.desktopPort.request({ op: 'schedule.create', clientRequestId: 'bind-1', draft } as never) as {
      schedule: { id: string; revision: number }
    }
    await a.runtime.sync()
    const scheduleId = created.schedule.id
    const runId = fleetOccurrenceId(scheduleId, dueAt)
    const vote = await network.inbound(B)(A, rpcEnvelope('vote-1', 'claim.vote', {
      op: 'claim.vote',
      occurrenceId: runId,
      term: 1,
      executorId: A,
      mode: 'available'
    }))
    expect(vote).toMatchObject({ ok: true, result: { op: 'claim.vote_result', status: 'voted' } })
    const basePayload = {
      version: 1,
      runId,
      scheduleId,
      scheduleRevision: created.schedule.revision,
      permissionMode: 'default',
      model: { provider: 'claude', model: 'claude-sonnet-4' },
      workspace: { kind: 'path', path: b.workspace },
      origin: { kind: 'schedule', scheduleId, runId },
      trigger: 'scheduled',
      idempotencyId: `fleet-schedule:${runId}`,
      claimProof: { term: 1, voterIds: [A, B] }
    }
    const { claimProof: _proof, ...noProofPayload } = basePayload
    const inboundB = network.inbound(B)
    await expect(inboundB(A, rpcEnvelope('r1', 'runtime.launch.start', { ...basePayload, prompt: 'remote prompt' })))
      .resolves.toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    await expect(inboundB(A, rpcEnvelope('r2', 'runtime.launch.start', { ...basePayload, scheduleRevision: 99 })))
      .resolves.toMatchObject({ ok: false, error: { code: 'plan_revision_mismatch' } })
    await expect(inboundB(A, rpcEnvelope('r3', 'runtime.launch.start', { ...basePayload, permissionMode: 'full_access' })))
      .resolves.toMatchObject({ ok: false, error: { code: 'permission_ceiling_mismatch' } })
    await expect(inboundB(A, rpcEnvelope('r4', 'runtime.launch.start', { ...basePayload, model: { provider: 'claude', model: 'other-model' } })))
      .resolves.toMatchObject({ ok: false, error: { code: 'model_not_allowed' } })
    await expect(inboundB(A, rpcEnvelope('r5', 'runtime.launch.start', { ...basePayload, workspace: { kind: 'path', path: a.workspace } })))
      .resolves.toMatchObject({ ok: false, error: { code: 'workspace_not_allowed' } })
    const D = C.replace(/^c/, 'd')
    await expect(inboundB(D, rpcEnvelope('r6', 'runtime.launch.start', basePayload)))
      .resolves.toMatchObject({ ok: false, error: { code: 'issuer_not_authorized' } })
    await expect(inboundB(A, rpcEnvelope('r6a', 'runtime.launch.start', noProofPayload)))
      .resolves.toMatchObject({ ok: false, error: { code: 'issuer_not_authorized' } })
    await expect(inboundB(C, rpcEnvelope('r6b', 'runtime.launch.start', {
      ...basePayload,
      claimProof: { term: 1, voterIds: [A, C] }
    }))).resolves.toMatchObject({ ok: false, error: { code: 'issuer_not_authorized' } })

    const first = await inboundB(A, rpcEnvelope('r7', 'runtime.launch.start', basePayload))
    expect(first).toMatchObject({ ok: true, result: { status: 'started' } })
    const firstResult = (first as { result: { sessionKey: string; executionRunId: string } }).result
    const repeat = await inboundB(A, rpcEnvelope('r8', 'runtime.launch.start', basePayload))
    expect(repeat).toMatchObject({ ok: true, result: { status: 'started', sessionKey: firstResult.sessionKey, executionRunId: firstResult.executionRunId } })
    const conflict = await inboundB(A, rpcEnvelope('r9', 'runtime.launch.start', {
      ...basePayload,
      idempotencyId: 'other-id'
    }))
    expect(conflict).toMatchObject({ ok: false, error: { code: 'idempotency_conflict' } })
    expect(b.sink.getSession(firstResult.sessionKey)).toBeDefined()

    await expect(inboundB(A, rpcEnvelope('r10', 'runtime.launch.recheck', { version: 1, runId, scheduleId })))
      .resolves.toMatchObject({ ok: true, result: { status: 'running', sessionKey: firstResult.sessionKey } })
    await expect(inboundB(D, rpcEnvelope('r11', 'runtime.launch.recheck', { version: 1, runId, scheduleId })))
      .resolves.toMatchObject({ ok: false, error: { code: 'issuer_not_authorized' } })
    const stopped = await inboundB(A, rpcEnvelope('r12', 'runtime.launch.stop', { version: 1, runId, scheduleId, reason: 'user stop' }))
    expect(stopped).toMatchObject({ ok: true, result: { status: 'stopped' } })
  })

  it('elects a strict three-voter issuer and runs on another machine without the target winning the claim', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const dueAt = clock.now + 10_000
    const network = makeNetwork([A, B, C])
    const a = makeInstance(network, A, clock)
    const b = makeInstance(network, B, clock)
    const c = makeInstance(network, C, clock)
    const draft = {
      name: 'strict-checks',
      prompt: 'strict quorum checks',
      trigger: { kind: 'once', at: dueAt },
      workspace: { kind: 'machine_paths', paths: { [A]: a.workspace, [B]: b.workspace, [C]: c.workspace } },
      placement: { mode: 'prefer', machineIds: [B] },
      strict: true,
      models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
      notification: { policy: 'never', channels: [] },
      overlap: 'skip',
      dependsOn: []
    }
    const created = await a.runtime.desktopPort.request({ op: 'schedule.create', clientRequestId: 'strict-1', draft } as never) as {
      schedule: { id: string }
    }
    await a.runtime.sync()
    const onB = await b.runtime.desktopPort.request({ op: 'schedule.list', limit: 10 } as never) as { schedules: { id: string }[] }
    const onC = await c.runtime.desktopPort.request({ op: 'schedule.list', limit: 10 } as never) as { schedules: { id: string }[] }
    expect(onB.schedules.map((item) => item.id)).toContain(created.schedule.id)
    expect(onC.schedules.map((item) => item.id)).toContain(created.schedule.id)

    clock.now = dueAt + 500
    await a.runtime.tick()
    await b.runtime.tick()
    await c.runtime.tick()

    const history = await a.runtime.desktopPort.request({
      op: 'schedule.history',
      scheduleId: created.schedule.id
    } as never) as { runs: ScheduleRun[] }
    expect(history.runs).toHaveLength(1)
    const run = history.runs[0]!
    expect(run.status).toBe('running')
    expect(run.machineId).toBe(B)
    expect(run.sessionKey).toEqual(expect.any(String))
    expect(b.sink.getSession(run.sessionKey!)).toBeDefined()
    expect(c.sink.getSession(run.sessionKey!)).toBeUndefined()

    await a.runtime.sync()
    const historyB = await b.runtime.desktopPort.request({
      op: 'schedule.history',
      scheduleId: created.schedule.id
    } as never) as { runs: ScheduleRun[] }
    expect(historyB.runs.map((item) => item.id)).toEqual([run.id])
  })

  it('executes when a non-owner peer ticks before the owner', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const dueAt = clock.now + 10_000
    const network = makeNetwork([A, B])
    const a = makeInstance(network, A, clock)
    const b = makeInstance(network, B, clock)
    const draft = {
      name: 'reverse-order',
      prompt: 'reverse order checks',
      trigger: { kind: 'once', at: dueAt },
      workspace: { kind: 'machine_paths', paths: { [A]: a.workspace, [B]: b.workspace } },
      placement: { mode: 'fixed', machineIds: [B] },
      strict: false,
      models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
      notification: { policy: 'never', channels: [] },
      overlap: 'skip',
      dependsOn: []
    }
    const created = await a.runtime.desktopPort.request({ op: 'schedule.create', clientRequestId: 'rev-1', draft } as never) as {
      schedule: { id: string }
    }
    await a.runtime.sync()
    clock.now = dueAt + 500
    await b.runtime.tick()
    await a.runtime.tick()
    const history = await a.runtime.desktopPort.request({
      op: 'schedule.history',
      scheduleId: created.schedule.id
    } as never) as { runs: ScheduleRun[] }
    expect(history.runs).toHaveLength(1)
    const run = history.runs[0]!
    expect(run.status).toBe('running')
    expect(run.machineId).toBe(B)
    expect(b.sink.getSession(run.sessionKey!)).toBeDefined()
  })

  it('runs one occurrence when both machines tick concurrently', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const dueAt = clock.now + 10_000
    const network = makeNetwork([A, B])
    const a = makeInstance(network, A, clock)
    const b = makeInstance(network, B, clock)
    const draft = {
      name: 'concurrent',
      prompt: 'concurrent checks',
      trigger: { kind: 'once', at: dueAt },
      workspace: { kind: 'machine_paths', paths: { [A]: a.workspace, [B]: b.workspace } },
      placement: { mode: 'prefer', machineIds: [B] },
      strict: false,
      models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
      notification: { policy: 'never', channels: [] },
      overlap: 'skip',
      dependsOn: []
    }
    const created = await a.runtime.desktopPort.request({ op: 'schedule.create', clientRequestId: 'conc-1', draft } as never) as {
      schedule: { id: string }
    }
    await a.runtime.sync()
    clock.now = dueAt + 500
    await Promise.all([a.runtime.tick(), b.runtime.tick()])
    await a.runtime.sync()
    const history = await a.runtime.desktopPort.request({
      op: 'schedule.history',
      scheduleId: created.schedule.id
    } as never) as { runs: ScheduleRun[] }
    expect(history.runs).toHaveLength(1)
    const run = history.runs[0]!
    expect(run.status).toBe('running')
    expect(run.machineId).toBe(B)
    expect(b.sink.getSession(run.sessionKey!)).toBeDefined()
    const sessionsOnA = (a.sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_session').get() as { count: number }).count
    expect(sessionsOnA).toBe(0)
  })

  it('executes on the only eligible machine after the original issuer goes offline', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const dueAt = clock.now + 10_000
    const network = makeNetwork([A, B, C])
    const a = makeInstance(network, A, clock)
    const b = makeInstance(network, B, clock)
    const c = makeInstance(network, C, clock)
    const draft = {
      name: 'issuer-offline',
      prompt: 'issuer offline checks',
      trigger: { kind: 'once', at: dueAt },
      workspace: { kind: 'machine_paths', paths: { [A]: a.workspace, [B]: b.workspace } },
      placement: { mode: 'prefer', machineIds: [B] },
      strict: true,
      models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
      notification: { policy: 'never', channels: [] },
      overlap: 'skip',
      dependsOn: []
    }
    const created = await a.runtime.desktopPort.request({ op: 'schedule.create', clientRequestId: 'off-1', draft } as never) as {
      schedule: { id: string }
    }
    await a.runtime.sync()
    network.setOnline(A, false)
    clock.now = dueAt + 500
    await b.runtime.tick()
    const history = await b.runtime.desktopPort.request({
      op: 'schedule.history',
      scheduleId: created.schedule.id
    } as never) as { runs: ScheduleRun[] }
    expect(history.runs).toHaveLength(1)
    const run = history.runs[0]!
    expect(run.status).toBe('running')
    expect(run.machineId).toBe(B)
    expect(b.sink.getSession(run.sessionKey!)).toBeDefined()
    expect(c.sink.getSession(run.sessionKey!)).toBeUndefined()
  })

  it('succeeds on a single surviving machine in default available mode', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const dueAt = clock.now + 10_000
    const network = makeNetwork([A, B])
    const a = makeInstance(network, A, clock, [A, B])
    const b = makeInstance(network, B, clock, [A, B])
    const draft = {
      name: 'single-available',
      prompt: 'single surviving machine available',
      trigger: { kind: 'once', at: dueAt },
      workspace: { kind: 'machine_paths', paths: { [A]: a.workspace, [B]: b.workspace } },
      placement: { mode: 'prefer', machineIds: [B] },
      strict: false,
      models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
      notification: { policy: 'never', channels: [] },
      overlap: 'skip',
      dependsOn: []
    }
    const created = await a.runtime.desktopPort.request({ op: 'schedule.create', clientRequestId: 'solo-avail-1', draft } as never) as {
      schedule: { id: string }
    }
    await a.runtime.sync()
    network.setOnline(A, false)
    clock.now = dueAt + 500
    await b.runtime.tick()
    const history = await b.runtime.desktopPort.request({
      op: 'schedule.history',
      scheduleId: created.schedule.id
    } as never) as { runs: ScheduleRun[] }
    expect(history.runs).toHaveLength(1)
    const run = history.runs[0]!
    expect(run.status).toBe('running')
    expect(run.machineId).toBe(B)
    expect(run.sessionKey).toEqual(expect.any(String))
    expect(b.sink.getSession(run.sessionKey!)).toBeDefined()
    expect(run.error).toBeNull()
  })

  it('fails a single surviving strict occurrence without launching or resending unknown', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const dueAt = clock.now + 10_000
    const network = makeNetwork([A, B])
    const a = makeInstance(network, A, clock, [A, B])
    const b = makeInstance(network, B, clock, [A, B])
    const draft = {
      name: 'single-strict',
      prompt: 'single surviving machine strict',
      trigger: { kind: 'once', at: dueAt },
      workspace: { kind: 'machine_paths', paths: { [A]: a.workspace, [B]: b.workspace } },
      placement: { mode: 'prefer', machineIds: [B] },
      strict: true,
      models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
      notification: { policy: 'never', channels: [] },
      overlap: 'skip',
      dependsOn: []
    }
    const created = await a.runtime.desktopPort.request({ op: 'schedule.create', clientRequestId: 'solo-strict-1', draft } as never) as {
      schedule: { id: string }
    }
    await a.runtime.sync()
    network.setOnline(A, false)
    clock.now = dueAt + 500
    await b.runtime.tick()
    const history = await b.runtime.desktopPort.request({
      op: 'schedule.history',
      scheduleId: created.schedule.id
    } as never) as { runs: ScheduleRun[] }
    expect(history.runs).toHaveLength(1)
    const run = history.runs[0]!
    expect(run.status).toBe('failed')
    expect(run.error).toBe('quorum_unmet')
    expect(run.machineId).toBeNull()
    expect(run.sessionKey).toBeNull()
    expect(run.runId).toBeNull()
    const sessionsOnB = (b.sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_session').get() as { count: number }).count
    expect(sessionsOnB).toBe(0)
    const schedule = await b.runtime.desktopPort.request({ op: 'schedule.get', scheduleId: created.schedule.id } as never) as {
      schedule: { state: string; nextRunAt: number | null }
    }
    expect(schedule.schedule).toMatchObject({ state: 'completed', nextRunAt: null })
    await b.runtime.tick()
    const after = await b.runtime.desktopPort.request({
      op: 'schedule.history',
      scheduleId: created.schedule.id
    } as never) as { runs: ScheduleRun[] }
    expect(after.runs).toHaveLength(1)
    expect(after.runs[0]).toMatchObject({ id: run.id, status: 'failed', error: 'quorum_unmet' })
  })

  it('rejects fixed-placement mismatches and inactive plans before launch', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const dueAt = clock.now + 10_000
    const network = makeNetwork([A, B])
    const a = makeInstance(network, A, clock)
    const b = makeInstance(network, B, clock)
    const draft = {
      name: 'fixed-target',
      prompt: 'fixed target checks',
      trigger: { kind: 'once', at: dueAt },
      workspace: { kind: 'machine_paths', paths: { [A]: a.workspace, [B]: b.workspace } },
      placement: { mode: 'fixed', machineIds: [C] },
      strict: false,
      models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
      notification: { policy: 'never', channels: [] },
      overlap: 'skip',
      dependsOn: []
    }
    const created = await a.runtime.desktopPort.request({ op: 'schedule.create', clientRequestId: 'fixed-1', draft } as never) as {
      schedule: { id: string; revision: number }
    }
    await a.runtime.sync()
    const scheduleId = created.schedule.id
    const runId = fleetOccurrenceId(scheduleId, dueAt)
    const payload = {
      version: 1,
      runId,
      scheduleId,
      scheduleRevision: created.schedule.revision,
      permissionMode: 'default',
      model: { provider: 'claude', model: 'claude-sonnet-4' },
      workspace: { kind: 'path', path: b.workspace },
      origin: { kind: 'schedule', scheduleId, runId },
      trigger: 'scheduled',
      idempotencyId: `fleet-schedule:${runId}`
    }
    await expect(network.inbound(B)(A, rpcEnvelope('f1', 'runtime.launch.start', payload)))
      .resolves.toMatchObject({ ok: false, error: { code: 'target_not_allowed' } })

    const updated = await a.runtime.desktopPort.request({
      op: 'schedule.update',
      scheduleId,
      revision: created.schedule.revision,
      patch: { state: 'paused' },
      clientRequestId: 'pause-1'
    } as never) as { schedule: { revision: number } }
    await a.runtime.sync()
    await expect(network.inbound(B)(A, rpcEnvelope('f2', 'runtime.launch.start', {
      ...payload,
      scheduleRevision: updated.schedule.revision
    }))).resolves.toMatchObject({ ok: false, error: { code: 'schedule_inactive' } })
  })

  it('never switches machines when the launch reply is lost and reconciles the same run on recheck', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const dueAt = clock.now + 10_000
    const network = makeNetwork([A, B])
    const a = makeInstance(network, A, clock)
    const b = makeInstance(network, B, clock)
    const draft = {
      name: 'lost-reply',
      prompt: 'lost reply checks',
      trigger: { kind: 'once', at: dueAt },
      workspace: { kind: 'machine_paths', paths: { [A]: a.workspace, [B]: b.workspace } },
      placement: { mode: 'prefer', machineIds: [B] },
      strict: false,
      models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
      notification: { policy: 'never', channels: [] },
      overlap: 'skip',
      dependsOn: []
    }
    const created = await a.runtime.desktopPort.request({ op: 'schedule.create', clientRequestId: 'lost-1', draft } as never) as {
      schedule: { id: string }
    }
    await a.runtime.sync()
    clock.now = dueAt + 500
    network.dropNextReply('runtime.launch.start')
    await a.runtime.tick()
    const history = await a.runtime.desktopPort.request({
      op: 'schedule.history',
      scheduleId: created.schedule.id
    } as never) as { runs: ScheduleRun[] }
    expect(history.runs).toHaveLength(1)
    const unknownRun = history.runs[0]!
    expect(unknownRun.status).toBe('unknown')
    expect(unknownRun.machineId).toBe(B)
    expect(unknownRun.error).toBe('launch_outcome_unknown')
    const sessionsOnB = (b.sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_session').get() as { count: number }).count
    const sessionsOnA = (a.sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_session').get() as { count: number }).count
    expect(sessionsOnB).toBe(1)
    expect(sessionsOnA).toBe(0)

    clock.now = dueAt + 6000
    await a.runtime.tick()
    const reconciled = await a.runtime.desktopPort.request({
      op: 'schedule.history',
      scheduleId: created.schedule.id
    } as never) as { runs: ScheduleRun[] }
    expect(reconciled.runs).toHaveLength(1)
    expect(reconciled.runs[0]).toMatchObject({ id: unknownRun.id, status: 'running', machineId: B })
    expect(b.sink.getSession(reconciled.runs[0]!.sessionKey!)).toBeDefined()
    const sessionsOnAAfter = (a.sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_session').get() as { count: number }).count
    expect(sessionsOnAAfter).toBe(0)
  })

  it('maps a forwarded MCP workspace by repository and refuses a same-path different-repository project', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const network = makeNetwork([A, B])
    makeInstance(network, A, clock)
    const b = makeInstance(network, B, clock, [A, B, C], {
      resolveRepository: async (repository) => {
        if (repository === 'github.com/example/mine') return b.other
        throw new Error('workspace_not_resolved')
      }
    })
    seedSession(b, 'mine-session', b.other, 'mine')
    seedSession(b, 'same-path-other-project', b.workspace, 'other project')
    const proxy = (repository?: string) => ({
      surface: 'mcp',
      origin: { kind: 'agent', sessionKey: 'caller-session' },
      caps: ['session.read'],
      workspace: {
        key: workspaceKeyForCwd(b.workspace),
        cwd: b.workspace,
        ...(repository !== undefined ? { repository } : {})
      },
      agent: { sessionKey: 'caller-session', runId: 'run-1', hop: 0, grantId: 'grant:caller' },
      hops: 1
    })
    const inboundB = network.inbound(B)
    const read = (id: string, sessionKey: string, repository?: string) => ({
      kind: 'fleet.rpc',
      version: 1,
      id,
      op: 'session.read',
      payload: { op: 'session.read', sessionKey, limit: 5 },
      proxy: proxy(repository)
    })
    await expect(inboundB(A, read('map-1', 'mine-session', 'github.com/example/mine')))
      .resolves.toMatchObject({ ok: true })
    await expect(inboundB(A, read('map-2', 'same-path-other-project', 'github.com/example/mine')))
      .resolves.toMatchObject({ ok: false, error: { code: 'workspace_not_allowed' } })
    await expect(inboundB(A, read('map-3', 'mine-session', 'github.com/example/other')))
      .resolves.toMatchObject({ ok: false, error: { code: 'workspace_not_allowed' } })
  })

  it('starts and stops cleanly, closing the transport handler', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const network = makeNetwork([A, B])
    const a = makeInstance(network, A, clock)
    await a.runtime.start()
    await a.runtime.stop()
    await a.runtime.stop()
    expect(network.endpoints.get(A)?.handler).toBeUndefined()
  })

  it('re-resolves caller authorization on every call and refuses a revoked iPhone', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const network = makeNetwork([A, B])
    const b = makeInstance(network, B, clock)
    await b.runtime.desktopPort.request({
      op: 'schedule.create',
      clientRequestId: 'iphone-list-1',
      draft: {
        name: 'iphone-visible',
        prompt: 'visible from iphone',
        trigger: { kind: 'interval', everyMs: 60_000, anchorAt: clock.now + 60_000 },
        workspace: { kind: 'git_repo', repository: 'github.com/example/repo' },
        placement: { mode: 'auto' },
        strict: false,
        models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
        notification: { policy: 'never', channels: [] },
        overlap: 'skip',
        dependsOn: []
      }
    } as never)
    seedSession(b, 'ordinary-only', b.workspace, 'ordinary')
    const iphone = b.runtime.iphonePort({ deviceId: 'iphone-device-1' })
    const iphoneSchedules = await iphone.request({ op: 'schedule.list', limit: 10 } as never) as { schedules: { name: string }[] }
    expect(iphoneSchedules.schedules.map((item) => item.name)).toEqual(['iphone-visible'])
    const iphoneSessions = await iphone.request({ op: 'session.list', limit: 10 } as never) as { sessions: unknown[] }
    expect(iphoneSessions.sessions).toEqual([])
    b.iphonePaired.revoked = true
    await expect(iphone.request({ op: 'schedule.list', limit: 10 } as never)).rejects.toMatchObject({ code: 'unauthorized' })
    const unknown = b.runtime.iphonePort({ deviceId: 'other-device' })
    await expect(unknown.request({ op: 'schedule.list', limit: 10 } as never)).rejects.toMatchObject({ code: 'unauthorized' })
  })
})
