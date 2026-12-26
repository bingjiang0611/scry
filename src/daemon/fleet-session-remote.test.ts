import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { LOCAL_USER_ACTOR } from '../host-runtime/orchestration/types'
import type { AgentCallerIdentity } from '../shared/session-messaging'
import type { FleetSessionSummary } from '../shared/fleet'
import { isProviderId } from '../shared/provider'
import type { SessionLedger } from '../main/remote/session-ledger'
import { RemoteDispatcher } from '../main/remote/remote-dispatcher'
import { createMcpAuthority } from './fleet-policy'
import { createFleetRuntime, type FleetRuntime } from './fleet-runtime'
import type { FleetTransport, FleetTransportPeer } from './fleet-router'
import { createOutboxGate } from './orchestration-outbox-gate'
import { recordTerminalWithSink } from '../host-runtime/orchestration/authority-commands'
import { workspaceKeyForCwd } from './workspace-key'

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const REPO = 'github.com/example/fleet-session-remote'

interface Endpoint { id: string; online: boolean; handler?: (peerId: string, request: unknown) => Promise<unknown> }

class TestNetwork {
  endpoints = new Map<string, Endpoint>()
  add(id: string): void { this.endpoints.set(id, { id, online: true }) }
  transportFor(localId: string): FleetTransport {
    const self = this.endpoints.get(localId)!
    return {
      localId,
      peers: (): readonly FleetTransportPeer[] =>
        [...this.endpoints.values()].filter((e) => e.id !== localId).map((e) => ({ id: e.id, label: e.id.slice(0, 4), online: e.online })),
      call: async (peerId, request) => {
        const target = this.endpoints.get(peerId)
        if (!target || !target.handler) throw Object.assign(new Error('peer unavailable'), { code: 'fleet_peer_offline' })
        return await target.handler(localId, request)
      },
      handle: (handler) => { self.handler = handler },
      close: () => { self.handler = undefined }
    }
  }
}

interface ActiveAgent { workspaceCwd: string; permissionMode: 'default' | 'auto_accept_edits' | 'auto_review' | 'full_access' }
interface Instance {
  id: string
  runtime: FleetRuntime
  sink: EventSink
  workspace: string
  other: string
  active: Map<string, ActiveAgent>
}

const instances: Instance[] = []
const roots: string[] = []
afterEach(async () => {
  for (const instance of instances.splice(0).reverse()) {
    try { await instance.runtime.stop() } catch {}
    try { instance.sink.close() } catch {}
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function seedRun(instance: Instance, sessionKey: string, runId: string, permissionMode = 'auto_accept_edits'): void {
  instance.sink.authorizeActor(LOCAL_USER_ACTOR)
  const create = { sessionKey, provider: 'claude', profile: null, cwd: instance.workspace, title: 'active caller' }
  expect(instance.sink.execute({
    type: 'session.create', commandId: `seed:${sessionKey}`, actor: LOCAL_USER_ACTOR, scope: 'local', at: 1_700_000_000_000,
    payload: create, payloadSha256: sha256Hex(canonicalJson(create))
  } as never).kind).toBe('accepted')
  submitRun(instance, sessionKey, runId, permissionMode)
}

function submitRun(instance: Instance, sessionKey: string, runId: string, permissionMode: string): void {
  const submit = {
    runId, sessionKey, provider: 'claude', profile: null, cwd: instance.workspace,
    promptPreview: 'caller run', userTextPreview: 'caller run', claimMode: 'immediate', permissionMode
  }
  expect(instance.sink.execute({
    type: 'run.submit', commandId: `seed-run:${runId}`, actor: LOCAL_USER_ACTOR, scope: 'local', at: 1_700_000_000_001,
    payload: submit, payloadSha256: sha256Hex(canonicalJson(submit))
  } as never).kind).toBe('accepted')
}

function seedSession(instance: Instance, sessionKey: string, cwd: string, title: string): void {
  instance.sink.authorizeActor(LOCAL_USER_ACTOR)
  const create = { sessionKey, provider: 'claude', profile: null, cwd, title }
  expect(instance.sink.execute({
    type: 'session.create', commandId: `seed-session:${sessionKey}`, actor: LOCAL_USER_ACTOR, scope: 'local', at: 1_700_000_000_000,
    payload: create, payloadSha256: sha256Hex(canonicalJson(create))
  } as never).kind).toBe('accepted')
}

function makeInstance(network: TestNetwork, id: string, peerAuthorized: string): Instance {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `scry-fleet-remote-${id.slice(0, 1)}-`)))
  roots.push(root)
  const workspace = join(root, 'workspace')
  const other = join(root, 'other')
  const userData = join(root, 'user-data')
  mkdirSync(workspace); mkdirSync(other); mkdirSync(userData)
  const sink = EventSink.open({ userDataDir: userData, authorizedActors: [peerAuthorized] })
  const active = new Map<string, ActiveAgent>()
  const commit = {
    commitSeq: () => Number((sink.handle.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM orch_event').get() as { seq: number }).seq),
    waitForWake: async (timeoutMs: number) => { await new Promise((resolve) => setTimeout(resolve, Math.min(timeoutMs, 2))) }
  }
  const runtime = createFleetRuntime({
    localId: id,
    db: sink.handle.db,
    transport: network.transportFor(id),
    clock: () => 1_710_000_000_000,
    voterIds: () => [A, B],
    localProbes: { observe: async () => ({
      name: id, platform: 'macos' as const,
      metrics: {
        sampledAt: 1_710_000_000_000, uptimeSec: 100, cpu: { percent: 1, cores: 8, load1: 0.1 },
        memory: { totalBytes: 8e9, usedBytes: 1e9, pressure: 'low' as const, swapUsedBytes: 0, swapTotalBytes: 0 },
        disks: [], scry: { daemon: { cpuPercent: 1, rssBytes: 1000 }, providers: null }, runs: { active: 0, queued: null }
      },
      activeRunIds: [], workspaces: [{ path: workspace, repository: REPO, branch: null, available: true }],
      providers: [{ providerId: 'claude', availability: 'ready' as const, models: ['claude-sonnet-4'] }]
    }) },
    execution: {
      sink, commit,
      prepareTrustGate: () => undefined,
      authorizeWorkspace: (cwd) => {
        const canonical = realpathSync(cwd)
        if (canonical !== workspace && canonical !== other) throw new Error('workspace not authorized')
        return canonical
      },
      resolveRepository: async (repository) => {
        if (repository !== REPO) throw new Error('unknown repository')
        return workspace
      },
      workspaceKeyFor: (cwd) => (cwd ? `dir:${realpathSync(cwd)}` : ''),
      pump: () => undefined,
      requestRunStop: () => true
    },
    callers: {
      mcp: ({ caller }) => {
        const entry = active.get(`${caller.sessionKey}:${caller.runId}`)
        if (!entry) return null
        const provider = sink.getRun(caller.runId)?.provider
        if (!isProviderId(provider)) return null
        return createMcpAuthority({
          caller,
          callerProvider: provider,
          workspace: { key: workspaceKeyForCwd(entry.workspaceCwd), cwd: entry.workspaceCwd, repository: REPO },
          machineId: id,
          permissionMode: entry.permissionMode
        })
      }
    },
    onError: () => undefined
  })
  const instance: Instance = { id, runtime, sink, workspace, other, active }
  instances.push(instance)
  return instance
}

describe('fleet session cross-machine ownership through the real runtime', () => {
  it.each(['auto_accept_edits', 'default'] as const)('rechecks remote follow-up permissions for Qoder %s', async (initial) => {
    const network = new TestNetwork()
    network.add(A); network.add(B)
    const a = makeInstance(network, A, `peer:${B}`)
    const b = makeInstance(network, B, `peer:${A}`)
    const creator = {
      sessionKey: 'source', providerSessionKey: 'native-source', runId: 'first', hop: 0, grantId: 'grant'
    }
    seedRun(a, creator.sessionKey, creator.runId, initial)
    a.active.set('source:first', { workspaceCwd: a.workspace, permissionMode: initial })
    const { session } = await a.runtime.mcpPort({ caller: creator }).request({
      op: 'session.create', machineId: B, clientRequestId: 'create-owned',
      workspace: { kind: 'git_repo', repository: REPO },
      model: { provider: 'qoder', model: 'qoder-test' }, prompt: 'First task'
    })
    const sessionKey = session.sessionKey
    expect(b.sink.getRun(session.activeRunId!)).toMatchObject({ provider: 'qoder', permissionMode: initial })
    recordTerminalWithSink(a.sink, () => 1_700_000_000_002, { runId: 'first', step: 'cancelled', reason: 'finished' })
    a.active.delete('source:first')
    submitRun(a, creator.sessionKey, 'next', 'auto_review')
    a.active.set('source:next', { workspaceCwd: a.workspace, permissionMode: 'auto_review' })
    const current = a.runtime.mcpPort({ caller: { ...creator, runId: 'next' } })
    const result = await current.request({
      op: 'session.send', machineId: B, sessionKey, message: 'Second task', clientRequestId: 'follow-owned'
    })
    const runs = b.sink.listSessionRunsAfter(sessionKey, 0)
    if (initial === 'auto_accept_edits') {
      expect(result).toMatchObject({ status: 'rejected', code: 'permission_wider_than_caller' })
      expect(runs.map((run) => run.runId)).toEqual([session.activeRunId])
    } else {
      expect(result).toMatchObject({ status: 'accepted', delivery: 'queued' })
      expect(runs).toHaveLength(2)
      expect(runs.find((run) => run.parentRunId === 'next')).toMatchObject({ provider: 'qoder', permissionMode: 'default' })
    }
    await expect(current.request({ op: 'session.read', machineId: B, sessionKey }))
      .resolves.toMatchObject({ session: { sessionKey, machineId: B } })
    await expect(current.request({ op: 'session.interrupt', machineId: B, sessionKey, runId: session.activeRunId! }))
      .resolves.toMatchObject({ status: 'accepted' })
    expect(b.sink.getRun(session.activeRunId!)?.stopState).toBe('requested')
  })

  it('lets an active MCP caller create on another machine, then read/wait/send/interrupt its own session without a local caller', async () => {
    const network = new TestNetwork()
    network.add(A); network.add(B)
    const a = makeInstance(network, A, `peer:${B}`)
    const b = makeInstance(network, B, `peer:${A}`)
    const callerA: AgentCallerIdentity = {
      sessionKey: 'caller-a-session', providerSessionKey: 'psess-a', runId: 'caller-a-run', hop: 0, grantId: 'grant:a'
    }
    seedRun(a, callerA.sessionKey, callerA.runId, 'auto_accept_edits')
    a.active.set(`${callerA.sessionKey}:${callerA.runId}`, { workspaceCwd: a.workspace, permissionMode: 'auto_accept_edits' })
    const mcpA = a.runtime.mcpPort({ caller: callerA })

    const created = await mcpA.request({
      op: 'session.create', clientRequestId: 'remote-create-1', machineId: B,
      workspace: { kind: 'git_repo', repository: REPO },
      model: { provider: 'claude', model: 'claude-sonnet-4' },
      prompt: 'remote task on B', title: 'Cross-host task'
    }) as { session: FleetSessionSummary }
    const sessionKey = created.session.sessionKey
    const firstRunId = created.session.activeRunId!
    expect(created.session.cwd).toBe(b.workspace)
    expect(b.sink.getSession(sessionKey)?.cwd).toBe(b.workspace)
    expect(a.sink.getSession(sessionKey)).toBeUndefined()
    expect(b.sink.getSession(callerA.sessionKey)).toBeUndefined()

    const read = await mcpA.request({ op: 'session.read', machineId: B, sessionKey, limit: 5 }) as { session: FleetSessionSummary; items: unknown[] }
    expect(read.session).toMatchObject({ sessionKey, machineId: B, cwd: b.workspace, title: 'Cross-host task' })
    expect(Array.isArray(read.items)).toBe(true)

    seedSession(b, 'b-extra-session', b.workspace, 'Second B workspace session')
    seedSession(b, 'b-other-session', b.other, 'Other B workspace session')
    const pages: Array<{ sessions: Array<{ sessionKey: string; machineId: string | null; cwd: string | null }>; nextCursor: string | null; total: number }> = []
    let listCursor: string | undefined
    do {
      const page = await mcpA.request({
        op: 'session.list',
        machineId: B,
        ...(listCursor !== undefined ? { cursor: listCursor } : {}),
        limit: 1
      } as never) as { sessions: Array<{ sessionKey: string; machineId: string | null; cwd: string | null }>; nextCursor: string | null; total: number }
      pages.push(page)
      listCursor = page.nextCursor ?? undefined
    } while (listCursor !== undefined)
    expect(pages.length).toBeGreaterThanOrEqual(2)
    for (const page of pages) {
      expect(page.total).toBe(2)
      expect(page.sessions.length).toBeLessThanOrEqual(1)
      for (const row of page.sessions) {
        expect(row.machineId).toBe(B)
        expect(row.cwd).toBe(b.workspace)
      }
    }
    const listedKeys = pages.flatMap((page) => page.sessions.map((row) => row.sessionKey))
    expect(new Set(listedKeys)).toEqual(new Set([sessionKey, 'b-extra-session']))
    expect(listedKeys).not.toContain('b-other-session')

    const waited = await mcpA.request({ op: 'session.wait', machineId: B, sessionKey, sinceSeq: 0, timeoutMs: 50 }) as { sessionKey: string; timedOut: boolean }
    expect(waited).toMatchObject({ sessionKey, timedOut: false })

    const calls: unknown[] = []
    const ledger = {
      markDispatched: () => undefined,
      markSettled: () => undefined,
      markFailed: () => undefined
    } as unknown as SessionLedger
    const dispatcher = new RemoteDispatcher({
      ledger,
      outbox: createOutboxGate(() => b.sink.handle.db),
      executor: { execute: (input) => { calls.push(JSON.parse(input.detail ?? '{}')); input.accepted(); return Promise.resolve() } },
      readOutboxBody: (descriptor) => b.sink.bodyStore.readBody(descriptor).toString('utf8')
    })
    expect(dispatcher.pump()).toEqual([firstRunId])
    expect(calls).toEqual([expect.objectContaining({ providerId: 'claude', cwd: b.workspace, prompt: 'remote task on B' })])
    dispatcher.dispose()

    const sent = await mcpA.request({
      op: 'session.send', machineId: B, sessionKey, message: 'follow up on B', clientRequestId: 'remote-follow-1'
    }) as { status: string; runId: string; delivery: string; hop: number }
    expect(sent).toMatchObject({ status: 'accepted', delivery: 'queued', hop: 2 })
    expect(b.sink.getRun(sent.runId)).toMatchObject({
      sessionKey, origin: 'agent', parentRunId: callerA.runId, permissionMode: 'auto_accept_edits', hop: 2
    })
    const duplicate = await mcpA.request({
      op: 'session.send', machineId: B, sessionKey, message: 'follow up on B', clientRequestId: 'remote-follow-1'
    })
    expect(duplicate).toMatchObject({ status: 'rejected', code: 'duplicate_client_request_id' })
    const outboxRows = b.sink.handle.db.prepare(
      "SELECT COUNT(*) AS count FROM orch_outbox WHERE kind = 'provider.run.start' AND run_id IN (SELECT run_id FROM orch_p_run WHERE session_key = ?)"
    ).get(sessionKey) as { count: number }
    expect(outboxRows.count).toBe(2)

    const callerOther: AgentCallerIdentity = {
      sessionKey: 'other-a-session', providerSessionKey: 'psess-other', runId: 'other-a-run', hop: 0, grantId: 'grant:other'
    }
    seedRun(a, callerOther.sessionKey, callerOther.runId, 'auto_accept_edits')
    a.active.set(`${callerOther.sessionKey}:${callerOther.runId}`, { workspaceCwd: a.workspace, permissionMode: 'auto_accept_edits' })
    const mcpOther = a.runtime.mcpPort({ caller: callerOther })
    await expect(mcpOther.request({
      op: 'session.send', machineId: B, sessionKey, message: 'not mine', clientRequestId: 'remote-other-send'
    })).resolves.toMatchObject({ status: 'rejected', code: 'target_not_allowed' })
    await expect(mcpOther.request({
      op: 'session.interrupt', machineId: B, sessionKey, runId: firstRunId, reason: 'not mine'
    })).rejects.toMatchObject({ code: 'target_not_allowed' })

    a.active.set(`${callerA.sessionKey}:${callerA.runId}`, { workspaceCwd: a.workspace, permissionMode: 'default' })
    await expect(mcpA.request({
      op: 'session.send', machineId: B, sessionKey, message: 'too wide', clientRequestId: 'remote-lower-send'
    })).resolves.toMatchObject({ status: 'rejected', code: 'permission_wider_than_caller' })
    a.active.set(`${callerA.sessionKey}:${callerA.runId}`, { workspaceCwd: a.workspace, permissionMode: 'auto_accept_edits' })

    const stopped = await mcpA.request({
      op: 'session.interrupt', machineId: B, sessionKey, runId: firstRunId, reason: 'done'
    }) as { status: string; sessionKey: string; runId: string; scope: string }
    expect(stopped).toMatchObject({ status: 'accepted', sessionKey, runId: firstRunId, scope: 'run' })
    expect(b.sink.getRun(firstRunId)?.stopState).toBe('requested')
    const fakeCallerRuns = b.sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_run WHERE session_key = ?').get(callerA.sessionKey) as { count: number }
    expect(fakeCallerRuns.count).toBe(0)

    recordTerminalWithSink(b.sink, () => 1_710_000_000_002, { runId: firstRunId, step: 'cancelled', reason: 'done' })
    expect(b.sink.getRun(firstRunId)?.lifecycle).toBe('cancelled')
    const followCalls: unknown[] = []
    const followDispatcher = new RemoteDispatcher({
      ledger,
      outbox: createOutboxGate(() => b.sink.handle.db),
      executor: { execute: (input) => { followCalls.push(JSON.parse(input.detail ?? '{}')); input.accepted(); return Promise.resolve() } },
      readOutboxBody: (descriptor) => b.sink.bodyStore.readBody(descriptor).toString('utf8')
    })
    expect(followDispatcher.pump()).toEqual([sent.runId])
    expect(followCalls).toEqual([expect.objectContaining({
      providerId: 'claude', cwd: b.workspace, prompt: 'follow up on B', permissionMode: 'auto_accept_edits'
    })])
    followDispatcher.dispose()

    a.active.delete(`${callerA.sessionKey}:${callerA.runId}`)
    await expect(mcpA.request({
      op: 'session.send', machineId: B, sessionKey, message: 'inactive caller', clientRequestId: 'remote-inactive-send'
    })).rejects.toMatchObject({ code: 'unauthorized' })
  })
})
