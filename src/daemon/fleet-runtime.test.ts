import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { recordTerminalWithSink } from '../host-runtime/orchestration/authority-commands'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { LOCAL_USER_ACTOR } from '../host-runtime/orchestration/types'
import type { AgentCallerIdentity } from '../shared/session-messaging'
import { capabilityReady, type ProviderContext } from '../shared/provider'
import type {
  FleetNotification,
  ScheduleRun
} from '../shared/fleet'
import { fleetOccurrenceId } from './fleet-store'
import { createDesktopAuthority, createIphoneAuthority, createMcpAuthority } from './fleet-policy'
import {
  createFleetRuntime,
  type FleetRuntime,
  type FleetRuntimeExecutionDeps,
  type FleetRuntimeCallers
} from './fleet-runtime'
import type { FleetLocalMachineObservation } from './fleet-machine'
import type { FleetTransport, FleetTransportPeer } from './fleet-router'
import { workspaceKeyForCwd } from './workspace-key'

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const C = 'c'.repeat(64)
const D = 'd'.repeat(64)

interface Endpoint {
  id: string
  label: string
  online: boolean
  handler?: (peerId: string, request: unknown) => Promise<unknown>
}

class TestNetwork {
  readonly endpoints = new Map<string, Endpoint>()
  readonly connecting = new Set<string>()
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
      initialConnectionPending: (peerId: string) => this.connecting.has(peerId),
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
  voterIds: readonly string[] | (() => readonly string[]) = [A, B, C],
  options?: {
    resolveRepository?: (repository: string) => Promise<string>
    desktop?: FleetRuntimeCallers['desktop']
    providers?: FleetLocalMachineObservation['providers']
    runControls?: FleetRuntimeExecutionDeps['runControls']
    onPump?: (sink: EventSink) => void
    reopen?: string
    onError?: (error: unknown, context: string) => void
    sync?: { intervalMs?: number }
    /** Shared checkout path, for machines that mount the same canonical workspace directory. */
    workspacePath?: string
  }
): Instance {
  const root = options?.reopen ?? realpathSync(mkdtempSync(join(tmpdir(), `scry-fleet-runtime-${id.slice(0, 2)}-`)))
  if (!options?.reopen) tempRoots.push(root)
  const workspace = options?.workspacePath !== undefined ? realpathSync(options.workspacePath) : join(root, 'workspace')
  const other = join(root, 'other')
  const userData = join(root, 'user-data')
  if (!options?.reopen) {
    if (options?.workspacePath === undefined) mkdirSync(workspace)
    mkdirSync(other)
    mkdirSync(userData)
  }
  const db = new Database(join(root, 'fleet.sqlite'))
  const sink = EventSink.open({ userDataDir: userData })
  const notifications: FleetNotification[] = []
  const iphonePaired = { revoked: false }
  const activeAgents = new Map<string, { workspaceCwd: string; permissionMode: 'default' | 'auto_accept_edits' | 'auto_review' | 'full_access' }>()
  const callers: FleetRuntimeCallers = {
    ...(options?.desktop ? { desktop: options.desktop } : {}),
    iphone: ({ deviceId }) => {
      if (deviceId !== 'iphone-device-1' && deviceId !== 'iphone-device-2') return null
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
    voterIds: typeof voterIds === 'function' ? voterIds : () => voterIds,
    localProbes: { observe: async () => ({
      ...observationFor(workspace),
      ...(options?.providers ? { providers: options.providers } : {})
    }) },
    execution: {
      sink,
      ...(options?.runControls ? { runControls: options.runControls } : {}),
      prepareTrustGate: () => undefined,
      commit,
      authorizeWorkspace: (cwd) => {
        const canonical = realpathSync(cwd)
        if (canonical !== workspace && canonical !== other) throw new Error('workspace not authorized')
        return canonical
      },
      workspaceKeyFor: (cwd) => (cwd ? `dir:${realpathSync(cwd)}` : ''),
      ...(options?.resolveRepository ? { resolveRepository: options.resolveRepository } : {}),
      pump: () => options?.onPump?.(sink),
      requestRunStop: () => true
    },
    callers,
    deliverNotification: (notification) => {
      notifications.push(notification)
    },
    onError: options?.onError ?? (() => undefined),
    ...(options?.sync !== undefined ? { sync: options.sync } : {})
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
async function waitForCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('timed out waiting for condition')
}


describe('fleet runtime composition', () => {
  it.each(['desktop', 'iphone-device-1'])('replays a manual run after time and plan revision change, but rejects a different caller or schedule (%s)', async (source) => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const a = makeInstance(makeNetwork([A]), A, clock, [A])
    const port = source === 'desktop' ? a.runtime.desktopPort : a.runtime.iphonePort({ deviceId: source })
    const create = (key: string) => port.request({
      op: 'schedule.create',
      clientRequestId: key,
      draft: {
        name: 'manual retry',
        prompt: 'check the workspace',
        trigger: { kind: 'once', at: clock.now + 60_000 },
        workspace: { kind: 'machine_paths', paths: { [A]: a.workspace } },
        placement: { mode: 'auto' },
        models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
        notification: { policy: 'never', channels: [] },
        overlap: 'skip',
        dependsOn: []
      }
    })
    const { schedule } = await create('create-1')
    const request = { op: 'schedule.run', scheduleId: schedule.id, clientRequestId: 'manual-1' } as const
    const { run } = await port.request(request)
    expect(run.status).toBe('running')
    clock.now += 10
    await expect(port.request(request)).resolves.toEqual({ run })
    await port.request({
      op: 'schedule.update', scheduleId: schedule.id, revision: schedule.revision,
      patch: { name: 'renamed' }, clientRequestId: 'rename'
    })
    await expect(port.request(request)).resolves.toEqual({ run })
    const iphone = a.runtime.iphonePort({ deviceId: 'iphone-device-2' })
    await expect(iphone.request(request)).rejects.toMatchObject({ code: 'idempotency_conflict' })
    const other = await create('create-2')
    await expect(port.request({ ...request, scheduleId: other.schedule.id })).rejects.toMatchObject({ code: 'idempotency_conflict' })
    expect((await port.request({ op: 'schedule.history', scheduleId: schedule.id })).runs).toEqual([run])
    recordTerminalWithSink(a.sink, () => clock.now, {
      runId: run.runId!, step: 'failed', reason: 'provider_exit', evidence: ['provider:test']
    })
    clock.now += 6_000
    await a.runtime.tick()
    await expect(port.request(request)).resolves.toMatchObject({ run: { id: run.id, status: 'failed' } })
    expect(a.sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_session').get()).toEqual({ count: 1 })
  })

  it('never launches a replicated pending manual run while its issuer is choosing a machine', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const network = makeNetwork([A, B])
    const a = makeInstance(network, A, clock, [A, B])
    const b = makeInstance(network, B, clock, [A, B])
    const { schedule } = await a.runtime.desktopPort.request({
      op: 'schedule.create',
      clientRequestId: 'create-1',
      draft: {
        name: 'manual partition',
        prompt: 'check the workspace',
        trigger: { kind: 'once', at: clock.now + 60_000 },
        workspace: { kind: 'machine_paths', paths: { [A]: a.workspace, [B]: b.workspace } },
        placement: { mode: 'auto' },
        models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
        notification: { policy: 'failure', channels: ['desktop'] },
        overlap: 'skip',
        dependsOn: []
      }
    })
    const history = () => b.runtime.desktopPort.request({ op: 'schedule.history', scheduleId: schedule.id })
    const inbound = network.inbound(B)
    let selecting = false
    let resume!: () => void
    const waiting = new Promise<void>((resolve) => { resume = resolve })
    network.endpoints.get(B)!.handler = async (peer, message) => {
      if ((message as { op: string }).op === 'machine.status') {
        selecting = true
        await waiting
      }
      return inbound(peer, message)
    }
    const pending = a.runtime.desktopPort.request({
      op: 'schedule.run', scheduleId: schedule.id, clientRequestId: 'manual-1'
    })
    try {
      await waitForCondition(() => selecting)
      await b.runtime.sync()
      expect((await history()).runs).toMatchObject([{ trigger: 'manual', status: 'pending' }])
      network.setOnline(A, false)
      await b.runtime.tick()
    } finally {
      network.setOnline(A, true)
      resume()
    }
    const { run } = await pending
    expect(run).toMatchObject({ machineId: A, status: 'running' })
    expect(a.sink.getSession(run.sessionKey!)).toBeDefined()
    expect(b.sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_session').get()).toEqual({ count: 0 })
    await a.runtime.sync()
    clock.now += 6_000
    await b.runtime.tick()
    expect((await history()).runs).toEqual([run])
    expect(b.notifications).toEqual([])
  })

  it.each([
    ['pending', 'stop'], ['starting', 'stop'],
    ['pending', 'recheck'], ['starting', 'recheck'],
    ['pending', 'conflicting revision'], ['starting', 'conflicting session'],
    ['previous candidate', 'stop'], ['previous candidate', 'recheck'],
    ['previous candidate', 'conflicting execution'], ['previous candidate', 'conflicting session'],
    ['previous candidate', 'conflicting start'], ['previous candidate', 'conflicting issuer']
  ] as const)('uses local execution evidence after the issuer drops with a %s replica (%s)', async (phase, action) => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const voters = phase === 'previous candidate' ? [A, B, C] : [A, B]
    const network = makeNetwork(voters)
    const a = makeInstance(network, A, clock, voters)
    const b = makeInstance(network, B, clock, voters)
    const c = phase === 'previous candidate' ? makeInstance(network, C, clock, voters) : null
    const { schedule } = await a.runtime.desktopPort.request({
      op: 'schedule.create',
      clientRequestId: 'create-remote',
      draft: {
        name: 'remote handoff',
        prompt: 'check the workspace',
        trigger: { kind: 'once', at: clock.now + 60_000 },
        workspace: { kind: 'machine_paths', paths: { [B]: b.workspace, ...(c ? { [C]: c.workspace } : {}) } },
        placement: c ? { mode: 'prefer', machineIds: [C] } : { mode: 'fixed', machineIds: [B] },
        models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
        notification: { policy: 'failure', channels: ['desktop'] },
        overlap: 'skip',
        dependsOn: []
      }
    })
    await a.runtime.sync()
    const scheduleId = schedule.id
    if (c) {
      network.setOnline(C, false)
      await a.runtime.desktopPort.request({
        op: 'schedule.update', scheduleId, revision: schedule.revision,
        patch: { prompt: 'check the updated workspace' }, clientRequestId: 'replan'
      })
      await a.runtime.sync()
      network.setOnline(C, true)
    }
    const history = () => b.runtime.desktopPort.request({ op: 'schedule.history', scheduleId })
    const candidate = c ? C : B
    const inbound = network.inbound(candidate)
    const syncBefore = phase === 'pending' ? 'machine.status' : 'runtime.launch.start'
    let snapshot: ScheduleRun[] = []
    let refusal: unknown
    network.endpoints.get(candidate)!.handler = async (peer, message) => {
      if ((message as { op: string }).op !== syncBefore) return inbound(peer, message)
      // Let C reject the old plan before B's sync can supply the missing revision.
      if (c) refusal = await inbound(peer, message)
      await b.runtime.sync()
      snapshot = (await history()).runs
      return c ? refusal : inbound(peer, message)
    }
    const { run } = await a.runtime.desktopPort.request({ op: 'schedule.run', scheduleId, clientRequestId: 'manual' })
    expect(snapshot).toMatchObject([{
      id: run.id, status: c ? 'starting' : phase, machineId: phase === 'pending' ? null : candidate,
      sessionKey: null, runId: null, startedAt: null
    }])
    if (c) {
      expect(refusal).toMatchObject({ ok: false, error: { code: 'plan_revision_mismatch' } })
      expect(snapshot[0]?.machineReason).toBe('preferred')
      expect(run.machineReason).toBe('fallback')
      expect(c.sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_session').get()).toEqual({ count: 0 })
    }
    expect(run).toMatchObject({ machineId: B, status: 'running', runId: expect.any(String), sessionKey: expect.any(String) })
    network.setOnline(A, false)
    const execution = { id: run.id, machineId: B, sessionKey: run.sessionKey, runId: run.runId, startedAt: run.startedAt, model: run.model }
    const payload = { runId: run.runId!, step: 'admitted_and_dispatched' as const, evidence: ['test:dispatch'] }
    expect(b.sink.execute({
      type: 'run.effect_result', commandId: `effect:test-dispatch:${run.runId}`,
      actor: `effect:p4-${run.runId}`, scope: 'system', at: clock.now,
      payload, payloadSha256: sha256Hex(canonicalJson(payload))
    }).kind).toBe('accepted')
    clock.now += 6_000
    if (action !== 'stop' && action !== 'recheck') {
      if (action === 'conflicting revision') {
        b.db.prepare('UPDATE fleet_run SET schedule_revision = schedule_revision + 1 WHERE id = ?').run(run.id)
      } else if (action === 'conflicting execution') {
        b.db.prepare('UPDATE fleet_run SET execution_run_id = ? WHERE id = ?').run('another-execution', run.id)
      } else if (action === 'conflicting start') {
        b.db.prepare('UPDATE fleet_run SET started_at = ? WHERE id = ?').run(clock.now - 500, run.id)
      } else if (action === 'conflicting issuer') {
        b.db.prepare('UPDATE fleet_runtime_launch SET issuer_peer_id = ? WHERE run_id = ?').run(C, run.id)
      } else {
        b.db.prepare('UPDATE fleet_run SET session_key = ? WHERE id = ?').run('different-session', run.id)
      }
      const before = await history()
      await b.runtime.tick()
      await expect(b.runtime.desktopPort.request({
        op: 'schedule.stop', scheduleId, runId: run.id, clientRequestId: 'stop'
      })).rejects.toMatchObject({ code: 'issuer_not_authorized' })
      expect(await history()).toEqual(before)
      expect(b.sink.getRun(run.runId!)?.stopState).not.toBe('requested')
      return
    }
    if (action === 'stop') {
      const stop = { op: 'schedule.stop', scheduleId, runId: run.id, clientRequestId: 'stop' } as const
      const port = c ? b.runtime.iphonePort({ deviceId: 'iphone-device-1' }) : b.runtime.desktopPort
      if (c) {
        const stale = await c.runtime.desktopPort.request({ op: 'schedule.history', scheduleId })
        expect(stale.runs).toMatchObject([{ id: run.id, machineId: C, status: 'starting' }])
        await expect(c.runtime.desktopPort.request(stop)).rejects.toMatchObject({ code: 'issuer_not_authorized' })
        b.iphonePaired.revoked = true
        await expect(port.request(stop)).rejects.toMatchObject({ code: 'unauthorized' })
        b.iphonePaired.revoked = false
        expect(b.sink.getRun(run.runId!)?.stopState).not.toBe('requested')
      }
      const result = await port.request(stop)
      expect(result.run).toMatchObject({ ...execution, status: 'running', stopReason: 'user', endedAt: null })
      expect(b.sink.getRun(run.runId!)?.stopState).toBe('requested')
      await expect(port.request(stop)).resolves.toEqual(result)
    }
    recordTerminalWithSink(b.sink, () => clock.now, {
      runId: run.runId!, step: action === 'stop' ? 'interrupted' : 'failed',
      reason: action === 'stop' ? 'stop_requested' : 'provider_exit', evidence: ['provider:test']
    })
    clock.now += 6_000
    await b.runtime.tick()
    const final = { ...execution, status: action === 'stop' ? 'stopped' : 'failed' }
    expect((await history()).runs).toMatchObject([final])
    if (c) expect((await history()).runs[0]?.machineReason).toBeNull()
    expect(b.sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_session').get()).toEqual({ count: 1 })
    expect(b.notifications).toHaveLength(action === 'stop' ? 0 : 1)
    network.setOnline(A, true)
    await a.runtime.sync()
    expect((await a.runtime.desktopPort.request({ op: 'schedule.history', scheduleId })).runs).toMatchObject([final])
  })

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
    const iphoneResolved = await a.runtime.iphonePort({ deviceId: 'iphone-device-1' }).request({
      op: 'session.read',
      sessionKey: run.sessionKey,
      limit: 5
    } as never) as { session: { sessionKey: string; machineId: string | null }; items: unknown[] }
    expect(iphoneResolved.session).toMatchObject({ sessionKey: run.sessionKey, machineId: B })
    expect(Array.isArray(iphoneResolved.items)).toBe(true)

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

    const stopRequested = await a.runtime.desktopPort.request({
      op: 'schedule.stop',
      scheduleId: schedule.id,
      runId: run.id,
      reason: 'test stop',
      clientRequestId: 'stop-1'
    } as never) as { run: ScheduleRun }
    expect(stopRequested.run.status).toBe('running')
    expect(stopRequested.run.stopReason).toBe('user')
    expect(b.sink.getRun(run.runId!)?.stopState).toBe('requested')
    await a.runtime.sync()
    const pendingStopOnB = await b.runtime.desktopPort.request({ op: 'schedule.history', scheduleId: schedule.id } as never) as {
      runs: ScheduleRun[]
    }
    expect(pendingStopOnB.runs[0]?.status).toBe('running')

    const sessionKey = stopRequested.run.sessionKey ?? run.sessionKey!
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

  it('lists and marks read a local schedule notification whose run executed on a paired Mac', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const dueAt = clock.now + 10_000
    const shared = realpathSync(mkdtempSync(join(tmpdir(), 'scry-fleet-shared-')))
    tempRoots.push(shared)
    const network = makeNetwork([A, B])
    const a = makeInstance(network, A, clock, [A, B], { workspacePath: shared })
    const b = makeInstance(network, B, clock, [A, B], { workspacePath: shared })
    const draft = {
      name: 'remote-notify',
      prompt: 'run on the paired mac',
      trigger: { kind: 'once', at: dueAt },
      workspace: { kind: 'machine_paths', paths: { [A]: shared, [B]: shared } },
      placement: { mode: 'prefer', machineIds: [B] },
      strict: false,
      models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
      notification: { policy: 'agent', channels: ['desktop'] },
      overlap: 'skip',
      dependsOn: []
    }
    const created = await a.runtime.desktopPort.request({
      op: 'schedule.create',
      clientRequestId: 'remote-notify-create',
      draft
    } as never) as { schedule: { id: string } }
    const schedule = created.schedule
    await a.runtime.sync()
    clock.now = dueAt + 500
    await a.runtime.tick()
    const historyA = await a.runtime.desktopPort.request({
      op: 'schedule.history',
      scheduleId: schedule.id
    } as never) as { runs: ScheduleRun[] }
    const run = historyA.runs[0]!
    expect(run.status).toBe('running')
    expect(run.machineId).toBe(B)
    expect(run.sessionKey).toBeTruthy()
    expect(a.sink.getSession(run.sessionKey!)).toBeUndefined()
    expect(b.sink.getSession(run.sessionKey!)).toBeDefined()

    const caller: AgentCallerIdentity = {
      sessionKey: 'caller-session',
      providerSessionKey: 'psess-caller',
      runId: run.runId!,
      hop: 0,
      grantId: 'grant:caller'
    }
    a.activeAgents.set(`${caller.sessionKey}:${caller.runId}`, { workspaceCwd: shared, permissionMode: 'default' })
    const notification = await a.runtime.notifyFromRun(caller, { body: 'nightly done', title: 'Nightly' })
    expect(notification).toMatchObject({ scheduleId: schedule.id, runId: run.id, sessionKey: run.sessionKey, readAt: null })

    const mcp = a.runtime.mcpPort({ caller })
    const listed = await mcp.request({ op: 'notification.list', limit: 1 } as never) as {
      notifications: { id: string; sessionKey: string | null; readAt: number | null }[]
      nextCursor: string | null
      total: number
      unread: number
    }
    expect(listed).toMatchObject({
      notifications: [expect.objectContaining({ id: notification!.id, sessionKey: run.sessionKey, readAt: null })],
      nextCursor: null,
      total: 1,
      unread: 1
    })

    // A real iPhone caller opens the notified session from the notification's
    // sessionKey without naming a machine: the gateway infers B from the run
    // and reads B's transcript, not an empty local fallback.
    const iphone = a.runtime.iphonePort({ deviceId: 'iphone-device-1' })
    const iphoneListed = await iphone.request({ op: 'notification.list', limit: 1 } as never) as {
      notifications: { id: string; sessionKey: string | null; readAt: number | null }[]
      nextCursor: string | null
      total: number
      unread: number
    }
    expect(iphoneListed).toMatchObject({
      notifications: [expect.objectContaining({ id: notification!.id, sessionKey: run.sessionKey, readAt: null })],
      nextCursor: null,
      total: 1,
      unread: 1
    })
    const notifiedKey = iphoneListed.notifications[0]!.sessionKey!
    const iphoneTranscript = await iphone.request({
      op: 'session.read',
      sessionKey: notifiedKey,
      limit: 5
    } as never) as {
      session: { sessionKey: string; machineId: string | null; provider: string | null }
      items: { text: string; author: string }[]
    }
    expect(iphoneTranscript.session).toMatchObject({ sessionKey: run.sessionKey, machineId: B })
    expect(a.sink.getSession(run.sessionKey!)).toBeUndefined()
    expect(iphoneTranscript.items.length).toBeGreaterThan(0)
    expect(iphoneTranscript.items.map((item) => item.text).join('\n')).toContain('run on the paired mac')

    // Failure layering: an unknown key stays a local not-found, while a known
    // remote session whose machine is offline surfaces a transport failure.
    await expect(iphone.request({
      op: 'session.read',
      sessionKey: 'missing-notified-session',
      limit: 5
    } as never)).rejects.toMatchObject({ code: 'session_not_found' })
    network.setOnline(B, false)
    try {
      await expect(iphone.request({
        op: 'session.read',
        sessionKey: notifiedKey,
        limit: 5
      } as never)).rejects.toMatchObject({ code: 'machine_unavailable' })
    } finally {
      network.setOnline(B, true)
    }
    const read = await mcp.request({ op: 'notification.read', ids: [notification!.id] } as never) as {
      notifications: { id: string; sessionKey: string | null }[]
    }
    expect(read.notifications).toEqual([expect.objectContaining({ id: notification!.id, sessionKey: run.sessionKey })])
    await expect(mcp.request({ op: 'notification.list', limit: 1 } as never)).resolves.toMatchObject({
      notifications: [expect.objectContaining({ id: notification!.id, readAt: expect.any(Number) })],
      total: 1,
      unread: 0,
      nextCursor: null
    })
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
    expect(stopped).toMatchObject({ ok: true, result: { status: 'accepted' } })
  })

  it.each(['reply', 'lost reply', 'private reason', 'missing execution id'])(
    'reconciles an immediate remote rejection without another launch (%s)', async (scenario) => {
      const clock: Clock = { now: 1_710_000_000_000 }
      const network = makeNetwork([A, B])
      const a = makeInstance(network, A, clock, [A, B])
      const secret = '/private/fixture/secret-config'
      const reason = scenario === 'private reason' ? secret : 'trust_gate_rejected'
      let executionRunId: string | undefined
      const b = makeInstance(network, B, clock, [A, B], {
        onPump(sink) {
          const event = sink.listEvents().find((item) => item.type === 'run.intent_recorded')
          if (!event?.runId) throw new Error('missing execution')
          executionRunId = event.runId
          recordTerminalWithSink(sink, () => clock.now, {
            runId: event.runId, step: 'failed', reason, detail: secret, delivery: 'not_sent'
          })
        }
      })
      const port = a.runtime.desktopPort
      const { schedule } = await port.request({
        op: 'schedule.create', clientRequestId: 'early-failure',
        draft: {
          name: 'early rejection', prompt: 'check workspace',
          trigger: { kind: 'once', at: clock.now + 60_000 },
          workspace: { kind: 'machine_paths', paths: { [A]: a.workspace, [B]: b.workspace } },
          placement: { mode: 'prefer', machineIds: [B] },
          models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
          notification: { policy: 'failure', channels: ['desktop'] }, overlap: 'skip', dependsOn: []
        }
      })
      await a.runtime.sync()
      const inbound = network.inbound(B)
      let original: unknown
      network.endpoints.get(B)!.handler = async (peer, message) => {
        const reply = await inbound(peer, message)
        if ((message as { op?: string }).op === 'runtime.launch.start') {
          original = message
          if (scenario === 'missing execution id') {
            const frame = reply as { result: Record<string, unknown> }
            return { ...frame, result: { ...frame.result, executionRunId: undefined } }
          }
        }
        return reply
      }
      if (scenario === 'lost reply') network.dropNextReply('runtime.launch.start')
      const request = { op: 'schedule.run', scheduleId: schedule.id, clientRequestId: 'run-once' } as const
      const { run } = await port.request(request)
      expect(executionRunId).toEqual(expect.any(String))
      expect(b.sink.getRun(executionRunId!)?.lifecycle).toBe('failed')
      const expected = {
        id: run.id, runId: executionRunId, machineId: B, status: 'failed', startedAt: null,
        endedAt: clock.now, error: scenario === 'private reason' ? 'execution_failed' : reason
      }
      if (scenario === 'lost reply' || scenario === 'missing execution id') {
        expect(run.status).toBe('unknown')
        clock.now += 6_000
        await a.runtime.tick()
      } else {
        expect(run).toMatchObject(expected)
      }
      const page = await port.request({ op: 'schedule.history', scheduleId: schedule.id })
      expect(page.runs).toMatchObject([expected])
      expect((await port.request(request)).run).toEqual(page.runs[0])
      const retry = await inbound(A, original)
      expect(retry).toMatchObject({ ok: true, result: {
        status: 'failed', executionRunId, sessionKey: page.runs[0].sessionKey, reason: expected.error, startedAt: null
      } })
      expect(JSON.stringify({ retry, page, notifications: a.notifications })).not.toContain(secret)
      expect(a.sink.listEvents().filter((item) => item.type === 'run.intent_recorded')).toHaveLength(0)
      expect(b.sink.listEvents().filter((item) => item.type === 'run.intent_recorded')).toHaveLength(1)
    }
  )

  it('keeps a schedule run active after an accepted stop until recheck observes the terminal execution', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const dueAt = clock.now + 10_000
    const network = makeNetwork([A])
    const a = makeInstance(network, A, clock)
    const draft = {
      name: 'stop-accepted',
      prompt: 'stop after acceptance',
      trigger: { kind: 'once', at: dueAt },
      workspace: { kind: 'machine_paths', paths: { [A]: a.workspace } },
      placement: { mode: 'fixed', machineIds: [A] },
      strict: false,
      models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
      notification: { policy: 'always', channels: ['desktop'] },
      overlap: 'skip',
      dependsOn: []
    }
    const created = await a.runtime.desktopPort.request({
      op: 'schedule.create',
      clientRequestId: 'stop-accepted-create',
      draft
    } as never) as { schedule: { id: string } }
    clock.now = dueAt + 500
    await a.runtime.tick()
    const history = async () =>
      (await a.runtime.desktopPort.request({ op: 'schedule.history', scheduleId: created.schedule.id } as never) as {
        runs: ScheduleRun[]
      }).runs
    const run = (await history())[0]!
    expect(run.status).toBe('running')
    expect(run.runId).toBeTruthy()
    const dispatchPayload = { runId: run.runId!, step: 'admitted_and_dispatched' as const, evidence: ['test:dispatch'] }
    expect(a.sink.execute({
      type: 'run.effect_result',
      commandId: `effect:test-dispatch:${run.runId}`,
      actor: `effect:p4-${run.runId}`,
      scope: 'system',
      at: clock.now,
      payload: dispatchPayload,
      payloadSha256: sha256Hex(canonicalJson(dispatchPayload))
    }).kind).toBe('accepted')
    expect(a.sink.getRun(run.runId!)?.lifecycle).toBe('dispatched')

    const stopReply = await a.runtime.desktopPort.request({
      op: 'schedule.stop',
      scheduleId: created.schedule.id,
      runId: run.id,
      reason: 'user asked to stop',
      clientRequestId: 'stop-accepted-1'
    } as never) as { run: ScheduleRun }
    expect(stopReply.run.status).toBe('running')
    expect(stopReply.run.stopReason).toBe('user')
    expect(a.sink.getRun(run.runId!)?.stopState).toBe('requested')
    expect(a.notifications).toHaveLength(0)

    clock.now += 6_000
    await a.runtime.tick()
    expect((await history())[0]?.status).toBe('running')
    expect(a.notifications).toHaveLength(0)

    recordTerminalWithSink(a.sink, () => clock.now, {
      runId: run.runId!,
      step: 'interrupted',
      reason: 'stop_requested',
      evidence: ['provider:test']
    })
    expect(a.sink.getRun(run.runId!)?.lifecycle).toBe('interrupted')
    clock.now += 6_000
    await a.runtime.tick()
    expect((await history())[0]?.status).toBe('stopped')
    expect(a.notifications).toHaveLength(1)
    expect(a.notifications[0]).toMatchObject({ kind: 'schedule_run', severity: 'warning', runId: run.id })
    expect(a.notifications[0]?.body).toContain('status=stopped')
  })

  it('reports a failed scheduled session as idle with its real outcome instead of a fabricated succeeded status', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const dueAt = clock.now + 10_000
    const network = makeNetwork([A])
    const a = makeInstance(network, A, clock)
    const draft = {
      name: 'failed-session',
      prompt: 'fail once',
      trigger: { kind: 'once', at: dueAt },
      workspace: { kind: 'machine_paths', paths: { [A]: a.workspace } },
      placement: { mode: 'fixed', machineIds: [A] },
      strict: false,
      models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
      notification: { policy: 'never', channels: [] },
      overlap: 'skip',
      dependsOn: []
    }
    const created = await a.runtime.desktopPort.request({
      op: 'schedule.create',
      clientRequestId: 'failed-session-create',
      draft
    } as never) as { schedule: { id: string } }
    clock.now = dueAt + 500
    await a.runtime.tick()
    const history = async () =>
      (await a.runtime.desktopPort.request({ op: 'schedule.history', scheduleId: created.schedule.id } as never) as {
        runs: ScheduleRun[]
      }).runs
    const run = (await history())[0]!
    expect(run.status).toBe('running')
    expect(run.sessionKey).toBeTruthy()
    expect(run.runId).toBeTruthy()

    type ListedSession = {
      sessionKey: string
      activeRunId: string | null
      lastRunOutcome: string | null
    } & Record<string, unknown>
    const list = async (status?: string[]) =>
      await a.runtime.desktopPort.request({
        op: 'session.list',
        ...(status !== undefined ? { status } : {}),
        limit: 10
      } as never) as { sessions: ListedSession[]; total: number }

    expect((await list(['running'])).sessions.map((item) => item.sessionKey)).toEqual([run.sessionKey])
    expect((await list(['idle'])).total).toBe(0)
    expect((await list(['succeeded'])).total).toBe(0)

    recordTerminalWithSink(a.sink, () => clock.now, {
      runId: run.runId!,
      step: 'failed',
      reason: 'provider_exit',
      evidence: ['provider:test']
    })
    // The execution host already settled the session. The schedule catches up on its next tick.
    expect(a.sink.getSession(run.sessionKey!)?.activeRunId).toBeNull()
    expect((await history())[0]?.status).toBe('running')
    expect((await list(['running'])).total).toBe(0)
    expect((await list(['idle'])).sessions).toMatchObject([{ sessionKey: run.sessionKey, activeRunId: null }])
    clock.now += 6_000
    await a.runtime.tick()
    expect((await history())[0]?.status).toBe('failed')

    const failed = await list()
    expect(failed.sessions).toEqual([
      expect.objectContaining({ sessionKey: run.sessionKey, activeRunId: null, lastRunOutcome: 'failed' })
    ])
    expect('status' in failed.sessions[0]!).toBe(false)
    expect((await list(['idle'])).sessions.map((item) => item.sessionKey)).toEqual([run.sessionKey])
    expect((await list(['running'])).total).toBe(0)
    expect((await list(['succeeded'])).total).toBe(0)

    const read = await a.runtime.desktopPort.request({
      op: 'session.read',
      sessionKey: run.sessionKey,
      limit: 5
    } as never) as { session: { status: string; activeRunId: string | null } }
    expect(read.session).toMatchObject({ status: 'idle', activeRunId: null })
  })

  it.each([false, true])('uses only the selected machine catalog for scheduled Rotom (ambiguous=%s)', async (ambiguous) => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const network = makeNetwork([A, B])
    const probes: ProviderContext[] = []
    const a = makeInstance(network, A, clock, [A, B], {
      desktop: () => createDesktopAuthority({ machineId: A, permissionMode: 'full_access' }),
      runControls: async (context) => { probes.push(context); throw new Error('wrong machine') }
    })
    const b = makeInstance(network, B, clock, [A, B], {
      providers: [{ providerId: 'rotom', availability: 'ready', models: null }],
      runControls: async (context) => {
        probes.push(context)
        return capabilityReady(context, 'read', {
          models: ['upstream-b', ambiguous ? 'upstream-c' : 'upstream-b'].map((providerId) => ({
            model: { id: 'model', providerId }, label: 'Shared', efforts: []
          })),
          permissions: [{ id: 'full_access', label: 'Full', description: 'Full' }]
        })
      }
    })
    const { schedule } = await a.runtime.desktopPort.request({
      op: 'schedule.create', clientRequestId: 'remote-model',
      draft: {
        name: 'remote model', prompt: 'check the repository', trigger: { kind: 'once', at: clock.now + 10_000 },
        workspace: { kind: 'machine_paths', paths: { [B]: b.workspace } },
        placement: { mode: 'fixed', machineIds: [B] },
        models: { preferred: { provider: 'rotom', model: 'model' }, fallbacks: [] },
        notification: { policy: 'never', channels: [] }, overlap: 'skip', dependsOn: []
      }
    })
    await a.runtime.sync()
    expect(probes).toHaveLength(0)
    clock.now += 10_000
    await a.runtime.tick()
    await a.runtime.tick()
    const { runs } = await a.runtime.desktopPort.request({ op: 'schedule.history', scheduleId: schedule.id })
    expect(probes).toEqual([{ providerId: 'rotom', agentProfileId: 'rotom:default', cwd: b.workspace }])
    expect(a.sink.listEvents()).toHaveLength(0)
    if (ambiguous) {
      expect(runs).toMatchObject([{ status: 'failed', sessionKey: null, runId: null, error: 'model_selection_required' }])
      expect(b.sink.listEvents()).toHaveLength(0)
    } else {
      expect(runs).toMatchObject([{ status: 'running', machineId: B }])
      expect(b.sink.getRun(runs[0]!.runId!)).toMatchObject({ modelId: 'model', modelProviderId: 'upstream-b' })
    }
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
      notification: { policy: 'failure', channels: ['desktop'] },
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
    clock.now += 6_000
    await c.runtime.tick()
    const historyC = () => c.runtime.desktopPort.request({ op: 'schedule.history', scheduleId: created.schedule.id })
    expect((await historyC()).runs).toEqual([run])
    await expect(c.runtime.desktopPort.request({
      op: 'schedule.stop', scheduleId: created.schedule.id, runId: run.id, clientRequestId: 'observer-stop'
    })).rejects.toMatchObject({ code: 'issuer_not_authorized' })
    expect((await historyC()).runs).toEqual([run])
    expect(c.notifications).toEqual([])
    await c.runtime.sync()
    expect((await a.runtime.desktopPort.request({ op: 'schedule.history', scheduleId: created.schedule.id })).runs).toEqual([run])
    expect(b.sink.getRun(run.runId!)?.stopState).not.toBe('requested')

    network.setOnline(A, false)
    recordTerminalWithSink(b.sink, () => clock.now, {
      runId: run.runId!, step: 'failed', reason: 'provider_exit', evidence: ['provider:test']
    })
    await b.runtime.tick()
    await b.runtime.sync()
    await c.runtime.tick()
    expect((await historyC()).runs).toMatchObject([{ id: run.id, status: 'failed' }])
    expect(b.notifications).toMatchObject([{ runId: run.id, severity: 'failure' }])
    expect(c.notifications).toEqual([])
  })

  it('blocks a new synced plan whose voter snapshot contains an unauthorized voter', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const dueAt = clock.now + 10_000
    const network = makeNetwork([A, B])
    const a = makeInstance(network, A, clock, [A, B, C])
    const b = makeInstance(network, B, clock, [A, B])
    const created = await a.runtime.desktopPort.request({
      op: 'schedule.create',
      clientRequestId: 'untrusted-sync',
      draft: {
        name: 'untrusted-sync',
        prompt: 'untrusted plan voters',
        trigger: { kind: 'once', at: dueAt },
        workspace: { kind: 'machine_paths', paths: { [A]: a.workspace, [B]: b.workspace } },
        placement: { mode: 'prefer', machineIds: [B] },
        strict: true,
        models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
        notification: { policy: 'never', channels: [] },
        overlap: 'skip',
        dependsOn: []
      }
    } as never) as { schedule: { id: string } }
    await a.runtime.sync()
    await b.runtime.sync()
    const listed = await b.runtime.desktopPort.request({ op: 'schedule.list', limit: 10 } as never) as {
      schedules: { id: string }[]
    }
    expect(listed.schedules.map((schedule) => schedule.id)).not.toContain(created.schedule.id)
  })

  it('accepts an authorized voter snapshot subset after the receiver gains a new voter', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const dueAt = clock.now + 10_000
    const network = makeNetwork([A, B, C])
    let votersOnB: readonly string[] = [A, B]
    const a = makeInstance(network, A, clock, [A, B])
    const b = makeInstance(network, B, clock, () => votersOnB)
    const c = makeInstance(network, C, clock, [A, B, C])
    const created = await a.runtime.desktopPort.request({
      op: 'schedule.create',
      clientRequestId: 'trusted-sync-subset',
      draft: {
        name: 'trusted-sync-subset',
        prompt: 'authorized subset voters',
        trigger: { kind: 'once', at: dueAt },
        workspace: { kind: 'machine_paths', paths: { [A]: a.workspace, [B]: b.workspace, [C]: c.workspace } },
        placement: { mode: 'fixed', machineIds: [B] },
        strict: true,
        models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
        notification: { policy: 'never', channels: [] },
        overlap: 'skip',
        dependsOn: []
      }
    } as never) as { schedule: { id: string } }

    // B gains C before the fixed A,B snapshot is first synced; it remains an authorized subset.
    votersOnB = [A, B, C]
    await a.runtime.sync()
    await b.runtime.sync()
    await c.runtime.sync()
    for (const receiver of [b]) {
      const listed = await receiver.runtime.desktopPort.request({ op: 'schedule.list', limit: 10 } as never) as {
        schedules: { id: string }[]
      }
      expect(listed.schedules.map((schedule) => schedule.id)).toContain(created.schedule.id)
    }
    const storedVoters = (instance: Instance, scheduleId: string): string[] => {
      const row = instance.db.prepare('SELECT voter_ids_json FROM fleet_schedule WHERE id = ?').get(scheduleId) as
        | { voter_ids_json: string }
        | undefined
      return row ? JSON.parse(row.voter_ids_json) as string[] : []
    }
    const planVoters = (instance: Instance, occurrenceId: string): string[] | null => {
      const row = instance.db.prepare('SELECT voter_ids FROM fleet_claim_plan WHERE occurrence_id = ?').get(occurrenceId) as
        | { voter_ids: string }
        | undefined
      return row ? JSON.parse(row.voter_ids) as string[] : null
    }
    const occurrenceId = fleetOccurrenceId(created.schedule.id, dueAt)
    expect(storedVoters(b, created.schedule.id)).toEqual([A, B])
    expect(planVoters(b, occurrenceId)).toEqual([A, B])
    // C is an authorized group member but not in the plan snapshot, so it does not join quorum.
    expect(storedVoters(c, created.schedule.id)).toEqual([A, B])
    expect(planVoters(c, occurrenceId)).toEqual([A, B])
  })

  it('snapshots voters per occurrence while new schedules use the live approved pairing set', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const dueAt = clock.now + 10_000
    const dueAtNew = clock.now + 20_000
    const network = makeNetwork([A, B, C])
    let votersOnB: readonly string[] = [A, B, C]
    const a = makeInstance(network, A, clock, [A, B, C])
    const b = makeInstance(network, B, clock, () => votersOnB)
    const c = makeInstance(network, C, clock, [A, B, C])
    const draft = (name: string, at: number) => ({
      name,
      prompt: 'voter snapshot checks',
      trigger: { kind: 'once', at },
      workspace: { kind: 'machine_paths', paths: { [A]: a.workspace, [B]: b.workspace, [C]: c.workspace } },
      placement: { mode: 'fixed', machineIds: [B] },
      strict: true,
      models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
      notification: { policy: 'never', channels: [] },
      overlap: 'skip',
      dependsOn: []
    })
    const created = await a.runtime.desktopPort.request({
      op: 'schedule.create',
      clientRequestId: 'snapshot-first',
      draft: draft('snapshot-first', dueAt)
    } as never) as { schedule: { id: string } }
    await a.runtime.sync()
    await b.runtime.sync()
    const firstOccurrence = fleetOccurrenceId(created.schedule.id, dueAt)
    const planVoters = (instance: Instance, occurrenceId: string): string[] | null => {
      const row = instance.db.prepare('SELECT voter_ids FROM fleet_claim_plan WHERE occurrence_id = ?').get(occurrenceId) as
        | { voter_ids: string }
        | undefined
      return row ? JSON.parse(row.voter_ids) as string[] : null
    }
    const storedVoters = (instance: Instance, scheduleId: string): string[] => {
      const row = instance.db.prepare('SELECT voter_ids_json FROM fleet_schedule WHERE id = ?').get(scheduleId) as
        | { voter_ids_json: string }
        | undefined
      return row ? JSON.parse(row.voter_ids_json) as string[] : []
    }
    expect(planVoters(b, firstOccurrence)).toEqual([A, B, C])

    // The approved pairing set shrinks on B; its existing occurrence keeps the fixed snapshot.
    votersOnB = [A, B]
    await b.runtime.sync()
    expect(planVoters(b, firstOccurrence)).toEqual([A, B, C])

    const next = await b.runtime.desktopPort.request({
      op: 'schedule.create',
      clientRequestId: 'snapshot-next',
      draft: draft('snapshot-next', dueAtNew)
    } as never) as { schedule: { id: string } }
    expect(storedVoters(b, next.schedule.id)).toEqual([A, B])
    await b.runtime.sync()
    expect(planVoters(b, fleetOccurrenceId(next.schedule.id, dueAtNew))).toEqual([A, B])

    // The existing occurrence still runs with its original three-voter majority snapshot.
    network.setOnline(C, false)
    clock.now = dueAt + 500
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
    expect(planVoters(b, firstOccurrence)).toEqual([A, B, C])
  })

  it('aborts the first outbound sync when approved voter refresh fails and resumes after recovery', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const network = makeNetwork([A, B])
    let failVoters = false
    const errors: Array<{ error: unknown; context: string }> = []
    const a = makeInstance(network, A, clock, () => {
      if (failVoters) throw new Error('voter_source_unavailable')
      return [A, B]
    }, { onError: (error, context) => { errors.push({ error, context }) } })
    const b = makeInstance(network, B, clock)
    const created = await a.runtime.desktopPort.request({
      op: 'schedule.create',
      clientRequestId: 'voter-fail-outbound',
      draft: {
        name: 'voter-fail-outbound',
        prompt: 'outbound voter refresh failure',
        trigger: { kind: 'once', at: clock.now + 10_000 },
        workspace: { kind: 'machine_paths', paths: { [A]: a.workspace, [B]: b.workspace } },
        placement: { mode: 'prefer', machineIds: [B] },
        strict: true,
        models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
        notification: { policy: 'never', channels: [] },
        overlap: 'skip',
        dependsOn: []
      }
    } as never) as { schedule: { id: string } }
    const scheduleIdsOnB = async (): Promise<string[]> => {
      const listed = await b.runtime.desktopPort.request({ op: 'schedule.list', limit: 10 } as never) as {
        schedules: { id: string }[]
      }
      return listed.schedules.map((schedule) => schedule.id)
    }
    expect(await scheduleIdsOnB()).not.toContain(created.schedule.id)
    failVoters = true
    await expect(a.runtime.sync()).rejects.toThrow('voter_source_unavailable')
    expect(errors.some((entry) => entry.context === 'voters.refresh')).toBe(true)
    expect(await scheduleIdsOnB()).not.toContain(created.schedule.id)

    failVoters = false
    const recovered = await a.runtime.sync()
    expect(recovered.peers).toContainEqual(expect.objectContaining({ peerId: B, status: 'synced' }))
    expect(await scheduleIdsOnB()).toContain(created.schedule.id)
  })

  it('rejects the first inbound sync when approved voter refresh fails and resumes after recovery', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const network = makeNetwork([A, B])
    let failVoters = false
    const errors: Array<{ error: unknown; context: string }> = []
    const a = makeInstance(network, A, clock, () => {
      if (failVoters) throw new Error('voter_source_unavailable')
      return [A, B]
    }, { onError: (error, context) => { errors.push({ error, context }) } })
    const b = makeInstance(network, B, clock)
    const created = await a.runtime.desktopPort.request({
      op: 'schedule.create',
      clientRequestId: 'voter-fail-inbound',
      draft: {
        name: 'voter-fail-inbound',
        prompt: 'inbound voter refresh failure',
        trigger: { kind: 'once', at: clock.now + 10_000 },
        workspace: { kind: 'machine_paths', paths: { [A]: a.workspace, [B]: b.workspace } },
        placement: { mode: 'prefer', machineIds: [B] },
        strict: true,
        models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
        notification: { policy: 'never', channels: [] },
        overlap: 'skip',
        dependsOn: []
      }
    } as never) as { schedule: { id: string } }
    failVoters = true
    const failed = await network.inbound(A)(B, rpcEnvelope('sync-fail-in', 'sync.pull', {
      op: 'sync.pull',
      version: 1,
      cursor: 0
    }))
    expect(failed).toMatchObject({
      ok: false,
      error: { code: 'handler_failed', message: 'voter_source_unavailable' }
    })
    expect(errors.some((entry) => entry.context === 'voters.refresh')).toBe(true)

    failVoters = false
    const recovered = await b.runtime.sync()
    expect(recovered.peers).toContainEqual(expect.objectContaining({ peerId: A, status: 'synced' }))
    const listedOnB = await b.runtime.desktopPort.request({ op: 'schedule.list', limit: 10 } as never) as {
      schedules: { id: string }[]
    }
    expect(listedOnB.schedules.map((schedule) => schedule.id)).toContain(created.schedule.id)
  })

  it('keeps timer sync failures contained and resumes after voter refresh recovers', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const network = makeNetwork([A, B])
    let failVoters = false
    const errors: Array<{ error: unknown; context: string }> = []
    const a = makeInstance(network, A, clock, () => {
      if (failVoters) throw new Error('voter_source_unavailable')
      return [A, B]
    }, {
      onError: (error, context) => { errors.push({ error, context }) },
      sync: { intervalMs: 10 }
    })
    const b = makeInstance(network, B, clock)
    const created = await a.runtime.desktopPort.request({
      op: 'schedule.create',
      clientRequestId: 'voter-fail-timer',
      draft: {
        name: 'voter-fail-timer',
        prompt: 'timer voter refresh failure',
        trigger: { kind: 'once', at: clock.now + 10_000 },
        workspace: { kind: 'machine_paths', paths: { [A]: a.workspace, [B]: b.workspace } },
        placement: { mode: 'prefer', machineIds: [B] },
        strict: true,
        models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
        notification: { policy: 'never', channels: [] },
        overlap: 'skip',
        dependsOn: []
      }
    } as never) as { schedule: { id: string } }
    const scheduleIdsOnB = async (): Promise<string[]> => {
      const listed = await b.runtime.desktopPort.request({ op: 'schedule.list', limit: 10 } as never) as {
        schedules: { id: string }[]
      }
      return listed.schedules.map((schedule) => schedule.id)
    }
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    failVoters = true
    try {
      await a.runtime.start()
      // start() reports one sync failure; the timer must report at least one more without crashing.
      await waitForCondition(() => errors.filter((entry) => entry.context === 'sync').length >= 2)
      expect(errors.some((entry) => entry.context === 'voters.refresh')).toBe(true)

      failVoters = false
      await waitForCondition(async () => (await scheduleIdsOnB()).includes(created.schedule.id))
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
      await a.runtime.stop()
    }
  })

  it('does not lower strict quorum when the approved pairing set shrinks after the occurrence plan is stored', async () => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const dueAt = clock.now + 10_000
    const network = makeNetwork([A, B, C, D])
    const initial = [A, B, C, D]
    let votersOnA: readonly string[] = initial
    const a = makeInstance(network, A, clock, () => votersOnA)
    makeInstance(network, B, clock, initial)
    makeInstance(network, C, clock, initial)
    makeInstance(network, D, clock, initial)
    const created = await a.runtime.desktopPort.request({
      op: 'schedule.create',
      clientRequestId: 'quorum-shrink',
      draft: {
        name: 'quorum-shrink',
        prompt: 'strict quorum keeps its snapshot',
        trigger: { kind: 'once', at: dueAt },
        workspace: { kind: 'machine_paths', paths: { [A]: a.workspace } },
        placement: { mode: 'prefer', machineIds: [B] },
        strict: true,
        models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
        notification: { policy: 'never', channels: [] },
        overlap: 'skip',
        dependsOn: []
      }
    } as never) as { schedule: { id: string } }
    await a.runtime.sync()
    const occurrenceId = fleetOccurrenceId(created.schedule.id, dueAt)
    const planVoters = (): string[] => {
      const row = a.db.prepare('SELECT voter_ids FROM fleet_claim_plan WHERE occurrence_id = ?').get(occurrenceId) as
        | { voter_ids: string }
        | undefined
      return row ? JSON.parse(row.voter_ids) as string[] : []
    }
    expect(planVoters()).toEqual([A, B, C, D])

    votersOnA = [A, B, C]
    await a.runtime.sync()
    expect(planVoters()).toEqual([A, B, C, D])

    network.setOnline(C, false)
    network.setOnline(D, false)
    clock.now = dueAt + 500
    await a.runtime.tick()
    const history = await a.runtime.desktopPort.request({
      op: 'schedule.history',
      scheduleId: created.schedule.id
    } as never) as { runs: ScheduleRun[] }
    expect(history.runs).toHaveLength(1)
    expect(history.runs[0]).toMatchObject({ status: 'failed', error: 'quorum_unmet', machineId: null, sessionKey: null })
    expect(planVoters()).toEqual([A, B, C, D])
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

  it.each(['recheck', 'stop', 'missing receipt', 'foreign owner', 'wrong permission', 'wrong binding'])(
    'recovers the original execution after a crash between acceptance and launch receipt persistence (%s)', async (scenario) => {
      const clock: Clock = { now: 1_710_000_000_000 }
      const network = makeNetwork([A, B, C])
      const a = makeInstance(network, A, clock)
      const b = makeInstance(network, B, clock)
      const { schedule } = await a.runtime.desktopPort.request({
        op: 'schedule.create', clientRequestId: 'receipt-restart',
        draft: {
          name: 'recover accepted run', prompt: 'check exactly once',
          trigger: { kind: 'once', at: clock.now + 60_000 },
          workspace: { kind: 'machine_paths', paths: { [B]: b.workspace } },
          placement: { mode: 'fixed', machineIds: [B] },
          models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
          notification: { policy: 'failure', channels: ['desktop'] }, overlap: 'skip', dependsOn: []
        }
      })
      const scheduleId = schedule.id
      await a.runtime.sync()
      const inbound = network.inbound(B)
      let launch: unknown
      network.endpoints.get(B)!.handler = async (peer, message) => {
        if ((message as { op?: string }).op === 'runtime.launch.start') {
          launch = message
          await b.runtime.sync()
        }
        return inbound(peer, message)
      }
      b.db.exec(`CREATE TEMP TRIGGER lose_execution_binding BEFORE UPDATE ON fleet_runtime_launch
        ${scenario === 'stop' ? "WHEN NEW.status = 'started'" : ''}
        BEGIN SELECT RAISE(ABORT, 'launch receipt unavailable'); END`)
      network.dropNextReply('runtime.launch.start')
      const request = { op: 'schedule.run', scheduleId, clientRequestId: 'single-launch' } as const
      const { run } = await a.runtime.desktopPort.request(request)
      expect(run.status).toBe('unknown')
      expect(b.db.prepare('SELECT status, execution_run_id FROM fleet_runtime_launch WHERE run_id = ?').get(run.id))
        .toEqual({ status: scenario === 'stop' ? 'unknown' : 'starting', execution_run_id: null })
      b.db.exec('DROP TRIGGER lose_execution_binding')
      const event = b.sink.listEvents().find((entry) => entry.type === 'run.intent_recorded')!
      const executionRunId = event.runId!
      const sessionKey = event.sessionKey!
      const acceptedAt = b.sink.getReceipt(event.commandId!, event.actor)!.acceptedAt
      expect(b.sink.getRun(executionRunId)?.lifecycle).toBe('recorded')
      const payload = { runId: executionRunId, step: 'admitted_and_dispatched' as const, evidence: ['test:dispatch'] }
      expect(b.sink.execute({
        type: 'run.effect_result', commandId: `effect:recovery-dispatch:${executionRunId}`,
        actor: `effect:p4-${executionRunId}`, scope: 'system', at: clock.now,
        payload, payloadSha256: sha256Hex(canonicalJson(payload))
      }).kind).toBe('accepted')
      if (scenario === 'missing receipt') {
        b.sink.handle.db.prepare('DELETE FROM orch_command WHERE command_id = ?').run(event.commandId)
      } else if (scenario === 'foreign owner') {
        b.sink.handle.db.prepare("UPDATE fleet_session_owner SET creator_actor = 'system' WHERE session_key = ?").run(sessionKey)
      } else if (scenario === 'wrong permission') {
        b.sink.handle.db.prepare("UPDATE orch_p_run SET permission_mode = 'full_access' WHERE run_id = ?").run(executionRunId)
      } else if (scenario === 'wrong binding') {
        b.db.prepare("UPDATE fleet_runtime_launch SET idempotency_id = 'another-request' WHERE run_id = ?").run(run.id)
      }
      await b.runtime.stop()
      b.db.close()
      b.sink.close()
      clock.now += 6_000
      const reopened = makeInstance(network, B, clock, [A, B, C], { reopen: b.root })
      const peer = network.inbound(B)
      const lookup = rpcEnvelope('read', 'runtime.launch.recheck', { version: 1, runId: run.id, scheduleId })
      await expect(peer(C, lookup)).resolves.toMatchObject({ ok: false, error: { code: 'issuer_not_authorized' } })
      if (scenario === 'stop' || scenario === 'recheck') {
        if (scenario === 'stop') {
          network.setOnline(A, false)
          const { run: stopped } = await reopened.runtime.desktopPort.request({
            op: 'schedule.stop', scheduleId, runId: run.id, clientRequestId: 'recover-stop'
          })
          expect(stopped).toMatchObject({ status: 'running', runId: executionRunId, sessionKey, stopReason: 'user' })
          expect(reopened.sink.getRun(executionRunId)?.stopState).toBe('requested')
          network.setOnline(A, true)
        } else {
          await a.runtime.tick()
          const history = await a.runtime.desktopPort.request({ op: 'schedule.history', scheduleId })
          expect(history.runs).toMatchObject([{ id: run.id, status: 'running', runId: executionRunId, sessionKey }])
        }
        expect(reopened.db.prepare('SELECT execution_run_id, session_key, started_at FROM fleet_runtime_launch WHERE run_id = ?')
          .get(run.id)).toEqual({ execution_run_id: executionRunId, session_key: sessionKey, started_at: acceptedAt })
        await expect(peer(A, launch)).resolves.toMatchObject({ ok: true, result: { status: 'started', executionRunId, sessionKey } })
      } else {
        await expect(peer(A, lookup)).resolves.toMatchObject({ ok: true, result: { status: 'unknown' } })
        await expect(peer(A, rpcEnvelope('stop', 'runtime.launch.stop', { version: 1, runId: run.id, scheduleId })))
          .resolves.toMatchObject({ ok: true, result: { status: 'unknown' } })
        await a.runtime.tick()
        expect((await a.runtime.desktopPort.request(request)).run).toMatchObject({ id: run.id, status: 'unknown', runId: null })
        expect(reopened.sink.getRun(executionRunId)?.stopState).not.toBe('requested')
      }
      expect(reopened.sink.listEvents().filter((entry) => entry.type === 'run.intent_recorded')).toHaveLength(1)
    }
  )

  it('recovers a local scheduled failure by its first receipt even when the session now has another active turn', async () => {
    const clock = { now: 1_710_000_000_000 }
    const network = makeNetwork([A])
    const a = makeInstance(network, A, clock, [A], {
      onPump(sink) {
        const first = sink.listEvents().find((event) => event.type === 'run.intent_recorded')!
        recordTerminalWithSink(sink, () => clock.now, {
          runId: first.runId!, step: 'failed', reason: 'trust_gate_rejected', delivery: 'not_sent'
        })
      }
    })
    const { schedule } = await a.runtime.desktopPort.request({
      op: 'schedule.create', clientRequestId: 'local-restart',
      draft: {
        name: 'local recovery', prompt: 'first turn',
        trigger: { kind: 'once', at: clock.now + 10_000 },
        workspace: { kind: 'machine_paths', paths: { [A]: a.workspace } },
        placement: { mode: 'fixed', machineIds: [A] },
        models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
        notification: { policy: 'never', channels: [] }, overlap: 'skip', dependsOn: []
      }
    })
    a.db.exec(`CREATE TEMP TRIGGER lose_local_binding BEFORE UPDATE ON fleet_runtime_launch
      BEGIN SELECT RAISE(ABORT, 'launch receipt unavailable'); END`)
    clock.now += 10_000
    await a.runtime.tick()
    const scheduleId = schedule.id
    const { runs } = await a.runtime.desktopPort.request({ op: 'schedule.history', scheduleId })
    expect(runs).toMatchObject([{ status: 'unknown', trigger: 'scheduled', runId: null }])
    const first = a.sink.listEvents().find((event) => event.type === 'run.intent_recorded')!
    const payload = {
      runId: 'later-turn', sessionKey: first.sessionKey!, provider: 'claude', profile: null, cwd: a.workspace,
      claimMode: 'immediate' as const, permissionMode: 'default' as const
    }
    a.sink.authorizeActor(LOCAL_USER_ACTOR)
    expect(a.sink.execute({
      type: 'run.submit', commandId: 'later-turn-command', actor: LOCAL_USER_ACTOR, scope: 'local',
      at: clock.now + 1, payload, payloadSha256: sha256Hex(canonicalJson(payload))
    }).kind).toBe('accepted')
    expect(a.sink.getSession(payload.sessionKey)?.activeRunId).toBe(payload.runId)
    await a.runtime.stop()
    a.sink.close()
    a.db.close()
    clock.now += 6_000
    const reopened = makeInstance(network, A, clock, [A], { reopen: a.root })
    await reopened.runtime.start()
    const result = await reopened.runtime.desktopPort.request({ op: 'schedule.history', scheduleId })
    expect(result.runs).toMatchObject([{
      id: runs[0].id, status: 'failed', error: 'trust_gate_rejected', startedAt: null,
      runId: first.runId, sessionKey: payload.sessionKey
    }])
    expect(reopened.sink.getSession(payload.sessionKey)?.activeRunId).toBe(payload.runId)
    expect(reopened.sink.listEvents().filter((event) => event.type === 'run.intent_recorded')).toHaveLength(2)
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

  it.each(['interval', 'once', 'edited'] as const)('releases queue_once only across its own schedule advancement (%s)', async (scenario) => {
    const clock: Clock = { now: 1_710_000_000_000 }
    const a = makeInstance(makeNetwork([A]), A, clock, [A])
    const port = a.runtime.desktopPort
    const due = clock.now + 10_000
    const { schedule } = await port.request({
      op: 'schedule.create',
      clientRequestId: 'queued',
      draft: {
        name: 'queue once',
        prompt: 'inspect the project',
        trigger: scenario === 'once' ? { kind: 'once', at: due } : { kind: 'interval', everyMs: 60_000, anchorAt: due },
        workspace: { kind: 'machine_paths', paths: { [A]: a.workspace } },
        placement: { mode: 'auto' },
        models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
        notification: { policy: 'never', channels: [] },
        overlap: 'queue_once',
        dependsOn: []
      }
    })
    const scheduleId = schedule.id
    const { run: first } = await port.request({ op: 'schedule.run', clientRequestId: 'start', scheduleId })
    expect(first.status).toBe('running')
    clock.now = due
    await a.runtime.tick()
    const history = async () => (await port.request({ op: 'schedule.history', scheduleId })).runs
    const queued = (await history()).find((run) => run.queuedFromRunId === first.id)!
    expect(queued).toMatchObject({ status: 'pending', scheduledFor: due })
    if (scenario === 'edited') {
      const { schedule: latest } = await port.request({ op: 'schedule.get', scheduleId })
      await port.request({
        op: 'schedule.update', scheduleId, revision: latest.revision,
        patch: { prompt: 'a different task' }, clientRequestId: 'change'
      })
    }
    recordTerminalWithSink(a.sink, () => clock.now, {
      runId: first.runId!, step: 'failed', reason: 'provider_exit', evidence: ['provider:test']
    })
    clock.now += 6_000
    await a.runtime.tick()
    await a.runtime.tick()
    const released = (await history()).find((run) => run.id === queued.id)!
    if (scenario === 'edited') {
      expect(released).toMatchObject({ status: 'failed', error: 'plan_revision_mismatch', sessionKey: null })
    } else {
      expect(released).toMatchObject({ status: 'running', sessionKey: expect.any(String) })
      expect(released.sessionKey).not.toBe(first.sessionKey)
      expect(a.sink.getRun(released.runId!)).toBeDefined()
    }
    expect(a.sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_session').get())
      .toEqual({ count: scenario === 'edited' ? 1 : 2 })
  })

  it.each(['dial', 'replica', 'offline', 'late'] as const)('recovers a fixed remote run interrupted during selection (%s)', async scenario => {
    const clock = { now: 1_710_000_000_000 }
    const network = makeNetwork([A, B])
    const a = makeInstance(network, A, clock, [A, B])
    const b = makeInstance(network, B, clock, [A, B])
    const due = clock.now + 10_000
    const { schedule } = await a.runtime.desktopPort.request({
      op: 'schedule.create', clientRequestId: 'startup-peer',
      draft: {
        name: 'fixed host', prompt: 'once', trigger: { kind: 'once', at: due },
        workspace: { kind: 'machine_paths', paths: { [A]: a.workspace, [B]: b.workspace } },
        placement: { mode: 'fixed', machineIds: [B] }, strict: false,
        models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
        notification: { policy: 'never', channels: [] }, overlap: 'skip', dependsOn: []
      }
    })
    const scheduleId = schedule.id
    const history = (instance: Instance) => instance.runtime.desktopPort.request({ op: 'schedule.history', scheduleId })
    const plan = (instance: Instance) => instance.runtime.desktopPort.request({ op: 'schedule.get', scheduleId })
    const intents = (instance: Instance) => instance.sink.listEvents().filter(event => event.type === 'run.intent_recorded')
    await a.runtime.sync()
    const inbound = network.inbound(B)
    let selecting = false
    let resume!: () => void
    const selected = new Promise<void>(resolve => { resume = resolve })
    network.endpoints.get(B)!.handler = async (peer, message) => {
      if ((message as { op: string }).op === 'machine.status') {
        selecting = true
        await selected
      }
      return inbound(peer, message)
    }
    clock.now = due
    const startup = a.runtime.start()
    try {
      await waitForCondition(() => selecting)
      if (scenario === 'replica') await a.runtime.sync()
    } finally {
      const stopped = a.runtime.stop()
      resume()
      await Promise.all([startup, stopped])
      network.endpoints.get(B)!.handler = inbound
    }
    expect(intents(b)).toHaveLength(0)
    a.sink.close()
    a.db.close()
    const id = fleetOccurrenceId(scheduleId, due)
    if (scenario === 'replica') {
      expect((await history(b)).runs).toMatchObject([{ id, status: 'pending' }])
      await b.runtime.tick()
      expect((await plan(b)).schedule).toMatchObject({ state: 'active', revision: schedule.revision, nextRunAt: due })
    } else {
      network.setOnline(B, false)
      network.connecting.add(B)
    }
    const reopened = makeInstance(network, A, clock, [A, B], { reopen: a.root })
    await reopened.runtime.start()
    if (scenario !== 'replica') {
      expect((await history(reopened)).runs).toMatchObject([{ id, status: 'pending', machineId: null }])
      expect((await plan(reopened)).schedule).toMatchObject({ state: 'active', revision: schedule.revision, nextRunAt: due })
      network.connecting.delete(B)
      network.setOnline(B, scenario !== 'offline')
    }
    clock.now += scenario === 'late' ? 61_000 : 2_000
    await reopened.runtime.tick()
    await reopened.runtime.tick()
    const { runs } = await history(reopened)
    expect(intents(reopened)).toHaveLength(0)
    if (scenario === 'offline' || scenario === 'late') {
      const reason = scenario === 'late' ? 'missed_occurrence' : 'offline'
      expect(runs).toMatchObject([{ id, status: 'failed', error: expect.stringContaining(reason) }])
      expect(intents(b)).toHaveLength(0)
    } else {
      expect(runs).toMatchObject([{ id, status: 'running', machineId: B, sessionKey: expect.any(String) }])
      expect(intents(b)).toHaveLength(1)
      expect(intents(b)[0].sessionKey).toBe(runs[0].sessionKey)
    }
    expect((await plan(reopened)).schedule.state).toBe('completed')
  })

  it.each([false, true])('waits for the first connection before claiming an unstarted fixed run (strict=%s)', async strict => {
    const clock = { now: 1_710_000_000_000 }
    const network = makeNetwork([A, B])
    const a = makeInstance(network, A, clock, [A, B])
    const b = makeInstance(network, B, clock, [A, B])
    const due = clock.now + 10_000
    const { schedule } = await a.runtime.desktopPort.request({
      op: 'schedule.create', clientRequestId: 'unclaimed',
      draft: {
        name: 'fixed host', prompt: 'once', trigger: { kind: 'once', at: due },
        workspace: { kind: 'machine_paths', paths: { [A]: a.workspace, [B]: b.workspace } },
        placement: { mode: 'fixed', machineIds: [B] }, strict,
        models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
        notification: { policy: 'never', channels: [] }, overlap: 'skip', dependsOn: []
      }
    })
    await a.runtime.sync()
    await a.runtime.stop()
    a.sink.close()
    a.db.close()
    clock.now = due
    network.setOnline(B, false)
    network.connecting.add(B)
    const restarted = makeInstance(network, A, clock, [A, B], { reopen: a.root })
    const history = () => restarted.runtime.desktopPort.request({ op: 'schedule.history', scheduleId: schedule.id })
    await restarted.runtime.start()
    expect.soft((await history()).runs).toHaveLength(0)
    network.connecting.delete(B)
    network.setOnline(B, true)
    const receive = network.inbound(B)
    let replica: ScheduleRun[] = []
    network.endpoints.get(B)!.handler = async (peer, message) => {
      if ((message as { op: string }).op === 'runtime.launch.start') {
        await b.runtime.sync()
        replica = (await b.runtime.desktopPort.request({ op: 'schedule.history', scheduleId: schedule.id })).runs
        await b.runtime.tick()
      }
      return receive(peer, message)
    }
    clock.now += 2_000
    await restarted.runtime.tick()
    await restarted.runtime.tick()
    expect(replica).toMatchObject([{ status: 'starting', sessionKey: null }])
    expect((await history()).runs).toMatchObject([{
      id: fleetOccurrenceId(schedule.id, due), status: 'running', machineId: B, sessionKey: expect.any(String)
    }])
    expect(b.sink.listEvents().filter(event => event.type === 'run.intent_recorded')).toHaveLength(1)
  })

  it('keeps scheduling and peer sync alive after a failed startup read without a second start', async () => {
    const clock = { now: 1_710_000_000_000 }
    const network = makeNetwork([A, B])
    const a = makeInstance(network, A, clock, [A, B], { sync: { intervalMs: 250 } })
    const b = makeInstance(network, B, clock, [A, B])
    const { schedule } = await a.runtime.desktopPort.request({
      op: 'schedule.create', clientRequestId: 'startup-retry',
      draft: {
        name: 'startup recovery', prompt: 'once',
        trigger: { kind: 'once', at: clock.now + 1_000 },
        workspace: { kind: 'machine_paths', paths: { [A]: a.workspace } },
        placement: { mode: 'fixed', machineIds: [A] },
        models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
        notification: { policy: 'never', channels: [] }, overlap: 'skip', dependsOn: []
      }
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      a.db.exec('CREATE TEMP VIEW fleet_run AS SELECT * FROM temporarily_unavailable')
      await Promise.all([a.runtime.start(), a.runtime.start()].map((attempt) =>
        expect(attempt).rejects.toThrow('temporarily_unavailable')
      ))
      a.db.exec('DROP VIEW temp.fleet_run')
      const history = { op: 'schedule.history', scheduleId: schedule.id } as const
      expect((await a.runtime.desktopPort.request(history)).runs).toEqual([])
      clock.now += 1_000
      await vi.advanceTimersByTimeAsync(1_000)
      const result = await a.runtime.desktopPort.request(history)
      expect(result.runs).toMatchObject([{ status: 'running', machineId: A, runId: expect.any(String) }])
      clock.now += 5_000
      await vi.advanceTimersByTimeAsync(5_000)
      expect((await b.runtime.desktopPort.request(history)).runs).toEqual(result.runs)
      expect(a.sink.listEvents().filter((event) => event.type === 'run.intent_recorded')).toHaveLength(1)
    } finally {
      await a.runtime.stop()
      vi.useRealTimers()
    }
  })

  it('does not start a scheduler or peer sync after shutdown interrupts initialization', async () => {
    const clock = { now: 1_710_000_000_000 }
    const network = makeNetwork([A])
    const a = makeInstance(network, A, clock, [A])
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await Promise.all([a.runtime.start(), a.runtime.stop()])
      expect(network.endpoints.get(A)?.handler).toBeUndefined()
      await expect(a.runtime.start()).rejects.toThrow('fleet_runtime_closed')
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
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
