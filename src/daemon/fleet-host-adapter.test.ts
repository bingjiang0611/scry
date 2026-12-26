import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { LOCAL_USER_ACTOR } from '../host-runtime/orchestration/types'
import { createWorkspaceRuntime } from '../main/bootstrap/workspace-runtime'
import { createSessionState } from '../main/bootstrap/session-state'
import { providerOperationKey } from '../main/provider-operation-gate'
import { createPiAdapter, createRotomAdapter } from '../main/providers/pi'
import { withFixture, withRotomFixture } from '../main/providers/pi-test-fixture'
import { ProviderRegistry } from '../main/providers/registry'
import { parseRouting } from '../main/remote/host-controller-routing'
import { createRemoteRunBinding } from '../main/remote/remote-run-binding'
import type { FleetNotification, ScheduleDraft } from '../shared/fleet'
import type { HostMetricsSnapshot } from '../shared/host-metrics'
import type { ProviderDescriptor } from '../shared/provider'
import type { AgentCallerIdentity } from '../shared/session-messaging'
import type { AgentSteerResult } from '../shared/runtime-types'
import {
  createFleetHostAdapter,
  fleetPushKindForNotification,
  type FleetHostAdapter,
  type FleetHostAdapterInput,
  type FleetHostDeviceAuthority,
  type FleetHostDeviceGrant,
  type FleetHostLiveRun,
  type FleetHostPeerStatus,
  type FleetHostTransport
} from './fleet-host-adapter'
import type { FleetRuntime, FleetRuntimeOptions } from './fleet-runtime'
import { workspaceKeyForCwd } from './workspace-key'
import { createFleetPushDeliveryQueue } from './fleet-push-delivery'

const NOW = 1_710_000_000_000
const LOCAL_ID = 'mac-local'
const PEER_ID = 'mac-paired-offline'
const LOCAL_CERT = 'a'.repeat(64)
const IPHONE_CERT = 'b'.repeat(64)
const EXPIRED_CERT = 'c'.repeat(64)
const REVOKED_CERT = 'd'.repeat(64)

const prepared: PreparedHost[] = []

async function flush(): Promise<void> {
  for (let index = 0; index < 6; index++) await Promise.resolve()
}

afterEach(async () => {
  for (const host of prepared.splice(0).reverse()) {
    if (host.adapter) {
      try { await host.adapter.dispose() } catch { /* already disposed */ }
    }
    try { host.sink.close() } catch { /* already closed */ }
    rmSync(host.root, { recursive: true, force: true })
  }
})

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', ...args], { cwd, stdio: 'ignore' })
}

function metricsSnapshot(now: number): HostMetricsSnapshot {
  return {
    sampledAt: now,
    uptimeSec: 100,
    cpu: { percent: 5, cores: 8, load1: 0.1 },
    memory: { totalBytes: 8_000_000_000, usedBytes: 1_000_000_000, pressure: 'low', swapUsedBytes: 0, swapTotalBytes: 0 },
    disks: [],
    scry: { daemon: { cpuPercent: 1, rssBytes: 1000 }, providers: null },
    runs: { active: 0, queued: null }
  }
}

const CLAUDE_DESCRIPTOR: ProviderDescriptor = {
  id: 'claude',
  label: 'Claude Code',
  runtimeProvider: 'claude_sdk',
  transport: 'test',
  available: true,
  path: '/usr/bin/claude',
  capabilities: {} as ProviderDescriptor['capabilities']
}

class FakeTransport implements FleetHostTransport {
  readonly localId: string
  readonly peerStatuses: FleetHostPeerStatus[]
  closeCalls = 0
  handler: ((peerId: string, request: unknown) => Promise<unknown>) | undefined

  constructor(localId: string, peerStatuses: FleetHostPeerStatus[]) {
    this.localId = localId
    this.peerStatuses = peerStatuses
  }

  peers() {
    // Only the paired peer is visible to machine.list; pending/unpaired pairing views stay out.
    return this.peerStatuses
      .filter((peer) => peer.state === 'paired')
      .map((peer) => ({ id: peer.id, label: peer.label, online: peer.online }))
  }

  async call(): Promise<unknown> {
    throw Object.assign(new Error('offline'), { code: 'fleet_peer_offline' })
  }

  handle(handler: (peerId: string, request: unknown) => Promise<unknown>): void {
    this.handler = handler
  }

  close(): void {
    this.closeCalls += 1
    this.handler = undefined
  }

  status() {
    return { peers: this.peerStatuses }
  }
}

interface HostOptions {
  publishHint?: (hint: { kind: 'fleetNotification'; notification: FleetNotification }) => void
  fleetPush?: NonNullable<FleetHostAdapterInput['fleetPush']>
  createRuntime?: (options: FleetRuntimeOptions) => FleetRuntime
  localId?: string
  localPeerCertificate?: () => string | undefined
  desktopPermissionMode?: FleetHostAdapterInput['desktopPermissionMode']
  remotePermissionMode?: FleetHostAdapterInput['remotePermissionMode']
  hostMetrics?: FleetHostAdapterInput['hostMetrics']
  providerRegistry?: FleetHostAdapterInput['providerRegistry']
  groupId?: string
  onError?: FleetHostAdapterInput['onError']
}

interface PreparedHost {
  root: string
  repoDir: string
  outsideDir: string
  daemonStateDirectory: string
  userData: string
  sink: EventSink
  transport: FakeTransport
  workspace: ReturnType<typeof createWorkspaceRuntime>
  grants: FleetHostDeviceGrant[]
  authority: FleetHostDeviceAuthority
  clock: { now: number }
  input: FleetHostAdapterInput
  adapter?: FleetHostAdapter
  hints: { kind: string; notification: FleetNotification }[]
  pushes: string[]
  stopRequests: string[]
  activeStates: { runId: string }[]
  liveRuns: Map<string, FleetHostLiveRun>
  metricReads: string[]
  providerDescribeCalls: number
  pumpCalls: number
}

function prepareHost(options: HostOptions = {}): PreparedHost {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-fleet-host-')))
  const repoDir = join(root, 'project')
  const outsideDir = join(root, 'outside')
  const daemonStateDirectory = join(root, 'daemon-state')
  const userData = join(root, 'user-data')
  mkdirSync(repoDir, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  mkdirSync(userData, { recursive: true })
  git(repoDir, 'init', '-q')
  git(repoDir, 'checkout', '-q', '-b', 'feature/fleet')
  writeFileSync(join(repoDir, 'README.md'), '# fleet\n')
  git(repoDir, 'add', 'README.md')
  git(repoDir, 'commit', '-qm', 'init')
  git(repoDir, 'remote', 'add', 'origin', 'https://github.com/Acme/Fleet.git')

  const clock = { now: NOW }
  const grants: FleetHostDeviceGrant[] = [
    { deviceId: 'desktop-device', certificateSHA256: LOCAL_CERT, scope: 'local', revokedAt: null, expiresAt: NOW + 3_600_000 },
    { deviceId: 'iphone-1', certificateSHA256: IPHONE_CERT, scope: 'remote', revokedAt: null, expiresAt: NOW + 3_600_000 },
    { deviceId: 'iphone-expired', certificateSHA256: EXPIRED_CERT, scope: 'remote', revokedAt: null, expiresAt: NOW - 1 },
    { deviceId: 'iphone-revoked', certificateSHA256: REVOKED_CERT, scope: 'remote', revokedAt: NOW - 10, expiresAt: NOW + 3_600_000 }
  ]
  const activeGrant = (certificate: string): FleetHostDeviceGrant | undefined =>
    grants.find((grant) => grant.certificateSHA256 === certificate &&
      grant.revokedAt === null && grant.expiresAt > clock.now)
  const authority: FleetHostDeviceAuthority = {
    authorizesCertificate: (certificate, transport) => {
      const grant = activeGrant(certificate)
      if (!grant) return false
      if (transport === 'local') return grant.scope === 'local'
      if (transport === 'network') return grant.scope === 'remote'
      return true
    },
    grantScope: (certificate) => activeGrant(certificate)?.scope,
    inspectLocal: () => ({ grants: grants.map((grant) => ({ ...grant })) })
  }

  const sink = EventSink.open({ userDataDir: userData })
  const subscribeHub = { commitSeq: 0, waitForWake: async () => undefined }
  const transport = new FakeTransport(LOCAL_ID, [
    { id: PEER_ID, label: 'Paired Mac (offline)', online: false, state: 'paired' },
    { id: 'mac-pending-online', label: 'Pending Mac', online: true, state: 'pending' },
    { id: 'mac-unpaired-online', label: 'Unpaired Mac', online: true, state: 'unpaired' }
  ])
  const workspace = createWorkspaceRuntime({
    appUserDataDir: userData,
    loadSessions: () => [{ cwd: repoDir }],
    isPreparedWorktree: () => false
  })
  const hints: PreparedHost['hints'] = []
  const pushes: string[] = []
  const stopRequests: string[] = []
  const activeStates: PreparedHost['activeStates'] = []
  const liveRuns = new Map<string, FleetHostLiveRun>()
  const metricReads: string[] = []
  const host: PreparedHost = {
    root,
    repoDir,
    outsideDir,
    daemonStateDirectory,
    userData,
    sink,
    transport,
    workspace,
    grants,
    authority,
    clock,
    hints,
    pushes,
    stopRequests,
    activeStates,
    liveRuns,
    metricReads,
    providerDescribeCalls: 0,
    pumpCalls: 0,
    input: undefined as unknown as FleetHostAdapterInput
  }
  host.input = {
    daemonStateDirectory,
    transport,
    localId: options.localId ?? LOCAL_ID,
    localName: 'Host Local',
    platform: 'darwin',
    groupId: options.groupId ?? 'local',
    orchestration: { sink, subscribeHub, prepareTrustGate: () => undefined },
    runs: {
      get: (runId) => liveRuns.get(runId),
      activeStates: () => activeStates
    },
    requestRunStop: (runId) => {
      stopRequests.push(runId)
      return true
    },
    pump: () => { host.pumpCalls += 1 },
    hostMetrics: options.hostMetrics ?? {
      read: async (scope) => {
        metricReads.push(scope)
        return metricsSnapshot(clock.now)
      }
    },
    providerRegistry: options.providerRegistry ?? {
      describe: async () => {
        host.providerDescribeCalls += 1
        return [CLAUDE_DESCRIPTOR]
      }
    },
    workspace,
    deviceAuthority: authority,
    localPeerCertificate: options.localPeerCertificate ?? (() => LOCAL_CERT),
    providerModels: (providerId) => providerId === 'claude' ? ['claude-sonnet-4'] : null,
    publishHint: options.publishHint ?? ((hint) => { hints.push(hint) }),
    fleetPush: options.fleetPush ?? { notify: (kind) => { pushes.push(kind); return { ok: true } } },
    now: () => clock.now,
    ...(options.desktopPermissionMode !== undefined ? { desktopPermissionMode: options.desktopPermissionMode } : {}),
    ...(options.remotePermissionMode !== undefined ? { remotePermissionMode: options.remotePermissionMode } : {}),
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
    ...(options.createRuntime !== undefined ? { createRuntime: options.createRuntime } : {})
  }
  prepared.push(host)
  return host
}

function adapterFor(host: PreparedHost): FleetHostAdapter {
  host.adapter = createFleetHostAdapter(host.input)
  return host.adapter
}

type Command = Omit<Parameters<EventSink['execute']>[0], 'payloadSha256' | 'at'> & { payload: Record<string, unknown>; at?: number }

function execute(sink: EventSink, command: Command): void {
  sink.authorizeActor(LOCAL_USER_ACTOR)
  const result = sink.execute({
    ...command,
    at: command.at ?? NOW,
    payloadSha256: sha256Hex(canonicalJson(command.payload))
  } as never)
  expect(result.kind).toBe('accepted')
}

function seedSession(sink: EventSink, sessionKey: string, cwd: string, title: string, provider = 'claude'): void {
  execute(sink, {
    type: 'session.create',
    commandId: `seed-session:${sessionKey}`,
    actor: LOCAL_USER_ACTOR,
    scope: 'local',
    payload: { sessionKey, provider, profile: null, cwd, title }
  })
}

function seedRun(sink: EventSink, sessionKey: string, runId: string, cwd: string, provider = 'claude', permissionMode = 'auto_accept_edits'): void {
  execute(sink, {
    type: 'run.submit',
    commandId: `seed-run:${runId}`,
    actor: LOCAL_USER_ACTOR,
    scope: 'local',
    payload: {
      runId,
      sessionKey,
      provider,
      profile: null,
      cwd,
      claimMode: 'immediate',
      dispatchImmediately: true,
      leaseOwner: 'daemon-1',
      permissionMode,
      hop: 2,
      grantId: 'grant:seed'
    }
  })
}

function notification(overrides: Partial<FleetNotification> = {}): FleetNotification {
  return {
    id: 'note-1',
    kind: 'schedule_run',
    severity: 'success',
    title: 'Nightly checks',
    body: 'run finished',
    scheduleId: 'sched-1',
    runId: 'run-1',
    sessionKey: 'fleet-session-1',
    channels: ['desktop'],
    createdAt: NOW,
    readAt: null,
    ...overrides
  }
}

describe('fleet host adapter', () => {
  it('wires real local probes, stable pairing, owner-only state, and lifecycle through the real runtime', async () => {
    const host = prepareHost()
    const adapter = adapterFor(host)

    expect(adapter.stateDirectory).toBe(join(host.daemonStateDirectory, 'fleet-runtime'))
    expect(statSync(adapter.stateDirectory).mode & 0o777).toBe(0o700)
    const dbFile = join(adapter.stateDirectory, 'fleet.sqlite')
    expect(statSync(dbFile).mode & 0o777).toBe(0o600)
    const databaseList = adapter.db.pragma('database_list') as { file: string }[]
    expect(databaseList[0]?.file).toBe(dbFile)
    expect(dbFile).not.toContain('orch')
    // Voters are the approved stable pairing set: local + paired (even offline), never pending/unpaired.
    expect(adapter.deps.voterIds()).toEqual([LOCAL_ID, PEER_ID])
    expect(adapter.deps.trustPeer?.(PEER_ID)).toEqual({ id: PEER_ID, label: 'Paired Mac (offline)' })
    expect(adapter.deps.trustPeer?.('mac-pending-online')).toBeNull()
    expect(adapter.deps.trustPeer?.('mac-unpaired-online')).toBeNull()
    expect(adapter.deps.trustPeer?.('missing')).toBeNull()

    host.activeStates.push({ runId: 'run-active' })
    await adapter.start()

    const listed = await adapter.runtime.desktopPort.request({ op: 'machine.list' }) as {
      machines: { id: string; paired: boolean; availability: string }[]
    }
    expect(listed.machines.find((machine) => machine.id === LOCAL_ID)).toMatchObject({
      id: LOCAL_ID,
      paired: true,
      availability: 'available'
    })
    expect(listed.machines.map((machine) => machine.id)).not.toContain('mac-pending-online')

    const statusResult = await adapter.runtime.desktopPort.request({ op: 'machine.status', machineId: LOCAL_ID }) as {
      status: {
        id: string
        name: string
        platform: string
        availability: string
        activeRunIds: string[]
        workspaces: { path: string; repository: string | null; branch: string | null; available: boolean }[]
        providers: { providerId: string; availability: string; models: string[] | null }[]
      }
    }
    const status = statusResult.status
    expect(status).toMatchObject({ id: LOCAL_ID, name: 'Host Local', platform: 'macos', availability: 'available' })
    expect(status.activeRunIds).toEqual(['run-active'])
    expect(status.workspaces).toContainEqual({
      path: host.repoDir,
      repository: 'github.com/Acme/Fleet',
      branch: 'feature/fleet',
      available: true
    })
    expect(status.providers.find((provider) => provider.providerId === 'claude')).toEqual({
      providerId: 'claude',
      availability: 'ready',
      models: ['claude-sonnet-4']
    })
    expect(status.providers.find((provider) => provider.providerId === 'codex')).toEqual({
      providerId: 'codex',
      availability: 'unknown',
      models: null
    })
    expect(host.metricReads).toEqual(['local'])
    expect(host.providerDescribeCalls).toBeGreaterThanOrEqual(1)

    await adapter.dispose()
    await adapter.dispose()
    expect(host.transport.closeCalls).toBe(1)
    expect(() => adapter.db.prepare('SELECT 1')).toThrow()
  })

  it.each(['pi', 'rotom'] as const)('binds the scheduled %s model to its execution-side upstream through RPC', async (provider) => {
    const fixture = provider === 'pi' ? withFixture : withRotomFixture
    await fixture(async (candidate) => {
      const profile = { ...candidate, id: `${provider}:default` }
      const createAdapter = provider === 'pi' ? createPiAdapter : createRotomAdapter
      const product = createAdapter({
        listProfiles: async () => [profile],
        resolveProfile: async (id) => id === profile.id ? profile : undefined
      })
      const registry = new ProviderRegistry([product])
      const state = createSessionState({ setBadgeCount: () => true, publishUnreadSessions: () => {} })
      const host = prepareHost({ providerRegistry: registry, desktopPermissionMode: 'full_access' })
      host.input.withProviderOperation = state.withProviderOperation
      host.input.providerModels = () => ['test-model']
      const adapter = adapterFor(host)
      const port = adapter.runtime.desktopPort
      const prompt = 'Read the project inventory'
      const commandsPath = join(host.repoDir, 'fixture-commands')
      try {
        const { schedule } = await port.request({
          op: 'schedule.create', clientRequestId: 'create-model',
          draft: {
            name: 'Model check', prompt, trigger: { kind: 'once', at: NOW + 60_000 },
            workspace: { kind: 'machine_paths', paths: { [LOCAL_ID]: host.repoDir } },
            placement: { mode: 'fixed', machineIds: [LOCAL_ID] },
            models: { preferred: { provider, model: 'test-model' }, fallbacks: [] },
            notification: { policy: 'never', channels: [] }, overlap: 'skip', dependsOn: []
          }
        })
        expect(existsSync(commandsPath)).toBe(false)
        host.clock.now += 60_000
        await adapter.runtime.tick()
        const { runs } = await port.request({ op: 'schedule.history', scheduleId: schedule.id })
        expect(runs).toMatchObject([{ status: 'running', runId: expect.any(String) }])
        const runId = runs[0]!.runId!
        const row = host.sink.handle.db.prepare(
          "SELECT payload FROM orch_outbox WHERE run_id = ? AND kind = 'provider.run.start'"
        ).get(runId) as { payload: string }
        const routing = parseRouting(JSON.parse(row.payload).body.inline, 'local')
        const start = createRemoteRunBinding({
          run: (id, request) => {
            expect(id).toBe(provider)
            return registry.run(provider, request)
          }
        })
        await start({ runId, routing, progress: () => {}, output: () => {} })
        const commands = readFileSync(commandsPath, 'utf8').trim().split('\n')
          .map((line) => JSON.parse(line) as { type: string })
        expect(commands.filter(({ type }) => type === 'set_model')).toMatchObject([
          { provider: 'openai-codex', modelId: 'test-model' }
        ])
        expect(commands.filter(({ type }) => type === 'prompt')).toMatchObject([{ message: prompt }])
        expect(host.sink.getRun(runId)).toMatchObject({ provider, profile: profile.id, modelProviderId: 'openai-codex' })
      } finally {
        await product.dispose?.()
      }
    })
  }, 15_000)

  it('does not probe or create a Rotom session while its Profile is authenticating', async () => {
    const state = createSessionState({ setBadgeCount: () => true, publishUnreadSessions: () => {} })
    const operation = state.providerOperationGate.acquireAuthentication(providerOperationKey('rotom', 'rotom:default'))
    if (!operation.ok) throw new Error('could not acquire fixture lease')
    const controls = vi.fn().mockRejectedValue(new Error('unauthorized probe'))
    const host = prepareHost({
      desktopPermissionMode: 'full_access',
      providerRegistry: { describe: async () => [], runControls: controls }
    })
    host.input.withProviderOperation = state.withProviderOperation
    const adapter = adapterFor(host)
    try {
      await expect(adapter.runtime.desktopPort.request({
        op: 'session.create', clientRequestId: 'during-auth', machineId: LOCAL_ID, prompt: 'must not run',
        workspace: { kind: 'path', path: host.repoDir }, model: { provider: 'rotom', model: 'test-model' }
      })).rejects.toMatchObject({ code: 'provider_unavailable' })
      expect(controls).not.toHaveBeenCalled()
      expect(host.sink.listEvents()).toHaveLength(0)
    } finally {
      operation.release()
    }
  })

  it('refreshes approved voters for new schedules and group sync when pairing changes at runtime', async () => {
    const host = prepareHost()
    const adapter = adapterFor(host)
    const draft = (name: string) => ({
      name,
      prompt: 'voter snapshot check',
      trigger: { kind: 'once', at: NOW + 60_000 },
      workspace: { kind: 'machine_paths', paths: { [LOCAL_ID]: host.repoDir } },
      placement: { mode: 'prefer', machineIds: [LOCAL_ID] },
      strict: true,
      models: { preferred: { provider: 'claude', model: 'claude-sonnet-4' }, fallbacks: [] },
      notification: { policy: 'never', channels: [] },
      overlap: 'skip',
      dependsOn: []
    })
    const storedVoters = (scheduleId: string): string[] => {
      const row = adapter.db.prepare('SELECT voter_ids_json FROM fleet_schedule WHERE id = ?').get(scheduleId) as
        | { voter_ids_json: string }
        | undefined
      return row ? JSON.parse(row.voter_ids_json) as string[] : []
    }
    const members = (): { machine_id: string; authorized: number }[] =>
      adapter.db.prepare('SELECT machine_id, authorized FROM fleet_group_member WHERE group_id = ? ORDER BY machine_id')
        .all('local') as { machine_id: string; authorized: number }[]

    const first = await adapter.runtime.desktopPort.request({
      op: 'schedule.create',
      clientRequestId: 'voters-before',
      draft: draft('before pairing change')
    } as never) as { schedule: { id: string } }
    expect(storedVoters(first.schedule.id)).toEqual([LOCAL_ID, PEER_ID])

    // Runtime pairing change: forget the old peer and approve a new offline peer.
    host.transport.peerStatuses.splice(0, host.transport.peerStatuses.length,
      { id: PEER_ID, label: 'Forgotten Mac', online: true, state: 'unpaired' },
      { id: 'mac-new-paired-offline', label: 'New Paired Mac', online: false, state: 'paired' },
      { id: 'mac-pending-online', label: 'Pending Mac', online: true, state: 'pending' }
    )
    expect(adapter.deps.voterIds()).toEqual([LOCAL_ID, 'mac-new-paired-offline'])
    expect(adapter.deps.trustPeer?.(PEER_ID)).toBeNull()
    expect(adapter.deps.trustPeer?.('mac-new-paired-offline')).toEqual({
      id: 'mac-new-paired-offline',
      label: 'New Paired Mac'
    })
    expect(adapter.deps.trustPeer?.('mac-pending-online')).toBeNull()
    await expect(host.transport.handler?.(PEER_ID, {})).resolves.toMatchObject({
      ok: false,
      error: { code: 'peer_unauthorized' }
    })

    await adapter.runtime.sync()
    expect(members().find((member) => member.machine_id === 'mac-new-paired-offline')?.authorized).toBe(1)
    expect(members().find((member) => member.machine_id === PEER_ID)?.authorized).toBe(0)
    expect(members().find((member) => member.machine_id === 'mac-pending-online')).toBeUndefined()

    // Retrying the same clientRequestId after membership changes replays the original receipt.
    const replayed = await adapter.runtime.desktopPort.request({
      op: 'schedule.create',
      clientRequestId: 'voters-before',
      draft: draft('before pairing change')
    } as never) as { schedule: { id: string } }
    expect(replayed.schedule.id).toBe(first.schedule.id)
    expect(storedVoters(first.schedule.id)).toEqual([LOCAL_ID, PEER_ID])

    const second = await adapter.runtime.desktopPort.request({
      op: 'schedule.create',
      clientRequestId: 'voters-after',
      draft: draft('after pairing change')
    } as never) as { schedule: { id: string } }
    expect(storedVoters(second.schedule.id)).toEqual([LOCAL_ID, 'mac-new-paired-offline'])
    // Existing plans keep their fixed occurrence snapshot; forgetting a voter never lowers quorum.
    expect(storedVoters(first.schedule.id)).toEqual([LOCAL_ID, PEER_ID])
  })

  it('bounds MCP plan creation, edits and manual runs by the active provider, including all fallbacks', async () => {
    const host = prepareHost()
    seedSession(host.sink, 'source', host.repoDir, 'MCP caller', 'opencode')
    seedRun(host.sink, 'source', 'source-run', host.repoDir, 'opencode', 'default')
    const caller = {
      sessionKey: 'source', providerSessionKey: 'source-provider', runId: 'source-run', hop: 0, grantId: '',
      callerProvider: 'codex', permissionMode: 'full_access'
    }
    const adapter = adapterFor(host)
    const mcp = adapter.runtime.mcpPort({ caller })
    const codex = { provider: 'codex', model: 'codex-test' } as const
    const compatible = { provider: 'qoder', model: 'qoder-test' } as const
    const draft: ScheduleDraft = {
      name: 'Bounded task', prompt: 'Run the requested check', trigger: { kind: 'once', at: NOW + 60_000 },
      workspace: { kind: 'machine_paths', paths: { [LOCAL_ID]: host.repoDir } },
      placement: { mode: 'auto' }, models: { preferred: compatible, fallbacks: [] },
      notification: { policy: 'never', channels: [] }, overlap: 'skip', dependsOn: []
    }
    const wider = { ...draft, models: { preferred: codex, fallbacks: [] } }
    const fallback = { ...draft, models: { preferred: compatible, fallbacks: [compatible, codex] } }
    for (const candidate of [wider, fallback]) {
      await expect(mcp.request({ op: 'schedule.create', clientRequestId: 'create', draft: candidate }))
        .rejects.toMatchObject({ code: 'permission_wider_than_caller' })
    }
    expect((await adapter.runtime.desktopPort.request({ op: 'schedule.list' })).total).toBe(0)
    const { schedule } = await mcp.request({ op: 'schedule.create', clientRequestId: 'create', draft })
    expect(schedule.models).toEqual(draft.models)
    await expect(mcp.request({
      op: 'schedule.update', scheduleId: schedule.id, revision: schedule.revision,
      patch: { models: fallback.models }, clientRequestId: 'edit-fallback'
    })).rejects.toMatchObject({ code: 'permission_wider_than_caller' })
    await expect(mcp.request({ op: 'schedule.get', scheduleId: schedule.id })).resolves.toEqual({ schedule })

    const desktop = await adapter.runtime.desktopPort.request({ op: 'schedule.create', clientRequestId: 'desktop', draft: wider })
    const scheduleId = desktop.schedule.id
    await expect(mcp.request({
      op: 'schedule.update', scheduleId, revision: desktop.schedule.revision,
      patch: { prompt: 'Different task' }, clientRequestId: 'edit-prompt'
    })).rejects.toMatchObject({ code: 'permission_wider_than_caller' })
    await expect(mcp.request({ op: 'schedule.run', scheduleId, clientRequestId: 'run' }))
      .rejects.toMatchObject({ code: 'permission_wider_than_caller' })
    await expect(adapter.runtime.desktopPort.request({ op: 'schedule.history', scheduleId }))
      .resolves.toMatchObject({ runs: [] })
    for (const machineId of [LOCAL_ID, PEER_ID]) {
      await expect(mcp.request({
        op: 'session.create', clientRequestId: 'session', machineId, model: codex,
        workspace: { kind: 'path', path: host.repoDir }, prompt: 'Different task'
      })).rejects.toMatchObject({ code: 'permission_wider_than_caller' })
    }
    expect(host.sink.handle.db.prepare('SELECT count(*) AS n FROM orch_p_session').get()).toEqual({ n: 1 })
  })

  it('resolves desktop, iPhone, and MCP authority per request from verified endpoint and live run identity', async () => {
    const host = prepareHost({ desktopPermissionMode: 'auto_accept_edits', remotePermissionMode: 'auto_review' })
    seedSession(host.sink, 'caller-session', host.repoDir, 'MCP caller')
    seedRun(host.sink, 'caller-session', 'caller-run', host.repoDir)
    const runRow = host.sink.getRun('caller-run')
    expect(runRow).toBeDefined()
    const callerRunId = runRow?.appRunId ?? 'caller-run'
    const caller: AgentCallerIdentity = {
      sessionKey: 'caller-session',
      providerSessionKey: 'provider-session-1',
      runId: callerRunId,
      hop: 9,
      grantId: 'grant:unverified-caller'
    }
    const adapter = adapterFor(host)

    // Desktop: verified local certificate, resolved fresh for each call.
    const desktop = await adapter.deps.callers?.desktop?.({ localId: LOCAL_ID })
    expect(desktop).toMatchObject({ surface: 'desktop', machineId: LOCAL_ID, permissionMode: 'auto_accept_edits' })
    expect(await adapter.deps.callers?.desktop?.({ localId: 'other' })).toBeNull()
    const savedLocal = host.input.localPeerCertificate
    host.input.localPeerCertificate = () => 'e'.repeat(64)
    expect(await adapter.deps.callers?.desktop?.({ localId: LOCAL_ID })).toBeNull()
    await expect(adapter.runtime.desktopPort.request({ op: 'machine.list' })).rejects.toMatchObject({ code: 'unauthorized' })
    host.input.localPeerCertificate = savedLocal
    await expect(adapter.runtime.desktopPort.request({ op: 'machine.list' })).resolves.toBeDefined()

    // iPhone: active remote grant, re-checked after revocation on the same port.
    const iphone = await adapter.deps.callers?.iphone?.({ deviceId: 'iphone-1' })
    expect(iphone).toMatchObject({ surface: 'iphone', deviceId: 'iphone-1', machineId: LOCAL_ID, permissionMode: 'auto_review' })
    expect(await adapter.deps.callers?.iphone?.({ deviceId: IPHONE_CERT })).toMatchObject({ surface: 'iphone', deviceId: 'iphone-1' })
    expect(await adapter.deps.callers?.iphone?.({ deviceId: 'iphone-expired' })).toBeNull()
    expect(await adapter.deps.callers?.iphone?.({ deviceId: 'iphone-revoked' })).toBeNull()
    expect(await adapter.deps.callers?.iphone?.({ deviceId: 'unknown-device' })).toBeNull()
    // The host route passes the verified certificate fingerprint, not the stored device id.
    const iphonePort = adapter.runtime.iphonePort({ deviceId: IPHONE_CERT })
    await expect(iphonePort.request({ op: 'machine.list' })).resolves.toBeDefined()
    host.grants.find((grant) => grant.deviceId === 'iphone-1')!.revokedAt = host.clock.now
    await expect(iphonePort.request({ op: 'machine.list' })).rejects.toMatchObject({ code: 'unauthorized' })

    // MCP: envelope and ceiling come from the active run row, never the caller-supplied hop/grant.
    const mcp = await adapter.deps.callers?.mcp?.({ caller })
    expect(mcp).toMatchObject({
      surface: 'mcp',
      machineId: LOCAL_ID,
      permissionMode: 'auto_accept_edits',
      agent: {
        sessionKey: 'caller-session',
        runId: callerRunId,
        hop: 2,
        grantId: 'grant:seed'
      },
      workspace: {
        cwd: host.repoDir,
        key: workspaceKeyForCwd(host.repoDir),
        repository: 'github.com/Acme/Fleet'
      }
    })
    expect(await adapter.deps.callers?.mcp?.({
      caller: { ...caller, runId: 'not-the-active-run' }
    })).toBeNull()
    expect(await adapter.deps.callers?.mcp?.({
      caller: { ...caller, sessionKey: 'missing-session' }
    })).toBeNull()
    const mcpPort = adapter.runtime.mcpPort({ caller })
    const mcpList = await mcpPort.request({ op: 'session.list', scope: 'workspace', limit: 20 }) as {
      sessions: { sessionKey: string }[]
    }
    expect(mcpList.sessions.map((session) => session.sessionKey)).toContain('caller-session')
  })

  it('binds execution repository, branch, workspace authorization, live steer, stop, and pump to existing host seams', async () => {
    const host = prepareHost({ groupId: 'team-1' })
    seedSession(host.sink, 'caller-session', host.repoDir, 'MCP caller')
    seedRun(host.sink, 'caller-session', 'caller-run', host.repoDir)
    const runRow = host.sink.getRun('caller-run')
    const liveId = runRow?.appRunId ?? 'caller-run'
    const steerSpy = { messageId: '', prompt: '' }
    const steerResult = { accepted: true } as unknown as AgentSteerResult
    host.liveRuns.set(liveId, {
      state: { items: [{ steerCapability: { status: 'available' } }] },
      control: {
        steer: async (input) => {
          steerSpy.messageId = input.messageId
          steerSpy.prompt = input.prompt
          return steerResult
        }
      }
    })
    const adapter = adapterFor(host)
    const execution = adapter.deps.execution

    expect(await execution.resolveRepository?.('git@github.com:Acme/Fleet.git')).toBe(host.repoDir)
    expect(await execution.resolveRepository?.('https://github.com/Acme/Fleet.git')).toBe(host.repoDir)
    await expect(execution.resolveRepository?.('git@github.com:Acme/Unknown.git')).rejects.toThrow('workspace_not_resolved')
    expect(await execution.resolveRepository?.(host.repoDir)).toBe(host.repoDir)
    await expect(execution.resolveRepository?.(host.outsideDir)).rejects.toThrow('workspace_not_authorized')

    expect(execution.authorizeWorkspace(host.repoDir, 'local')).toBe(host.repoDir)
    expect(execution.authorizeWorkspace(host.repoDir, 'remote')).toBe(host.repoDir)
    expect(() => execution.authorizeWorkspace(host.outsideDir, 'local')).toThrow()
    expect(() => execution.authorizeWorkspace(host.outsideDir, 'remote')).toThrow()
    expect(await execution.verifyBranch?.(host.repoDir, 'feature/fleet')).toBe(true)
    expect(await execution.verifyBranch?.(host.repoDir, 'main')).toBe(false)

    const live = execution.liveRun?.(liveId)
    expect(live?.steerSupported()).toBe(true)
    await expect(live?.steer({ messageId: 'm-1', prompt: 'continue', attachments: [] })).resolves.toBe(steerResult)
    expect(steerSpy).toEqual({ messageId: 'm-1', prompt: 'continue' })
    expect(execution.requestRunStop?.(liveId)).toBe(true)
    expect(host.stopRequests).toEqual([liveId])
    execution.pump?.()
    expect(host.pumpCalls).toBe(1)

    // A run without a declared steer capability queues instead of advertising steer.
    host.liveRuns.set(liveId, {
      state: { items: [{ steerCapability: { status: 'unavailable' } }] },
      control: { steer: async () => steerResult }
    })
    expect(execution.liveRun?.(liveId)?.steerSupported()).toBe(false)
    expect(execution.liveRun?.('missing-run')).toBeUndefined()
    expect(adapter.deps.groupId).toBe('team-1')
  })

  it('publishes the full notification hint locally and only fixed APNs summaries for iPhone notifications', async () => {
    const host = prepareHost()
    const adapter = adapterFor(host)
    const deliver = adapter.deps.deliverNotification
    expect(deliver).toBeDefined()

    const failed = notification({ id: 'n-failure', severity: 'failure', channels: ['desktop', 'iphone'] })
    await deliver!(failed)
    expect(host.hints).toEqual([{ kind: 'fleetNotification', notification: failed }])
    await flush()
    expect(host.pushes).toEqual(['run_failed'])

    await deliver!(notification({ id: 'n-complete', severity: 'success', channels: ['iphone'] }))
    await flush()
    expect(host.pushes).toEqual(['run_failed', 'run_completed'])

    await deliver!(notification({ id: 'n-agent', kind: 'agent', severity: 'info', channels: ['iphone'] }))
    await flush()
    expect(host.pushes).toEqual(['run_failed', 'run_completed', 'attention'])

    const desktopOnly = notification({ id: 'n-desktop', kind: 'system', severity: 'warning', channels: ['desktop'] })
    await deliver!(desktopOnly)
    await flush()
    // Hints still reach the desktop stream for the notification center; push is channel-gated.
    expect(host.hints).toHaveLength(4)
    expect(host.pushes).toHaveLength(3)

    expect(fleetPushKindForNotification(notification({ kind: 'system', severity: 'info' }))).toBe('attention')
    expect(fleetPushKindForNotification(notification({ kind: 'schedule_run', severity: 'failure' }))).toBe('run_failed')
    expect(fleetPushKindForNotification(notification({ kind: 'schedule_run', severity: 'success' }))).toBe('run_completed')
  })

  it('publishes hints immediately and delivers iPhone pushes in the background with observable status', async () => {
    let release: (() => void) | undefined
    const pushes: string[] = []
    const host = prepareHost({
      fleetPush: {
        notify: (kind) => {
          pushes.push(kind)
          return new Promise((resolve) => {
            release = () => resolve({ status: 'accepted', accepted: 1, failed: 0, rejected: 0, skipped: 0 })
          })
        }
      }
    })
    const adapter = adapterFor(host)
    const note = notification({ id: 'n-slow', channels: ['desktop', 'iphone'], severity: 'failure' })
    await adapter.deps.deliverNotification!(note)
    expect(host.hints).toEqual([{ kind: 'fleetNotification', notification: note }])
    expect(adapter.pushDeliveryStatus()).toMatchObject({ queued: 0, inFlight: 1, completed: 0 })
    await flush()
    expect(pushes).toEqual(['run_failed'])
    release?.()
    await flush()
    expect(adapter.pushDeliveryStatus()).toMatchObject({ queued: 0, inFlight: 0, completed: 1 })
  })

  it('reports background push failures through onError without unhandled rejection', async () => {
    const token = 'ab'.repeat(32)
    const errors: Array<{ error: unknown; context: string }> = []
    const host = prepareHost({
      fleetPush: { notify: async () => { throw new Error(`leaked ${token}`) } },
      onError: (error, context) => { errors.push({ error, context }) }
    })
    const adapter = adapterFor(host)
    await expect(adapter.deps.deliverNotification!(notification({ channels: ['iphone'] }))).resolves.toBeUndefined()
    await flush()
    expect(adapter.pushDeliveryStatus()).toMatchObject({ completed: 0, failed: 1, inFlight: 0 })
    expect(errors).toHaveLength(1)
    expect(errors[0]?.context).toBe('fleetPush.delivery')
    expect((errors[0]?.error as Error).message).toBe('fleet_push_delivery_failed')
    expect(JSON.stringify(errors)).not.toContain(token)

    const resultErrors: Array<{ error: unknown; context: string }> = []
    const failedResult = prepareHost({
      fleetPush: {
        notify: () => ({ status: 'failed', accepted: 0, failed: 1, rejected: 0, skipped: 0 })
      },
      onError: (error, context) => { resultErrors.push({ error, context }) }
    })
    const failedAdapter = adapterFor(failedResult)
    await failedAdapter.deps.deliverNotification!(notification({ channels: ['iphone'] }))
    await flush()
    expect(failedAdapter.pushDeliveryStatus()).toMatchObject({ completed: 0, failed: 1 })
    expect(resultErrors).toHaveLength(1)
    expect(resultErrors[0]?.context).toBe('fleetPush.delivery')
    expect((resultErrors[0]?.error as Error).message).toBe('fleet_push_delivery_failed')
  })

  it('logs only controlled error codes when a background push fails without onError', async () => {
    const token = 'cd'.repeat(32)
    const warnings: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    })
    try {
      const host = prepareHost({
        fleetPush: { notify: async () => { throw new Error(`leaked ${token}`) } }
      })
      const adapter = adapterFor(host)
      await adapter.deps.deliverNotification!(notification({ channels: ['iphone'] }))
      await flush()
    } finally {
      spy.mockRestore()
    }
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('fleet_push_delivery_failed')
    expect(warnings.join('\n')).not.toContain(token)
  })

  it('bounds background delivery concurrency, queue depth, and total time', async () => {
    const calls: string[] = []
    const contexts: Array<{ signal: AbortSignal; deadlineAt: number }> = []
    const errors: Array<{ error: unknown; context: string }> = []
    const queue = createFleetPushDeliveryQueue({
      notify: (kind, context) => {
        calls.push(kind)
        contexts.push(context)
        return new Promise(() => { /* never settles */ })
      },
      onError: (error, context) => { errors.push({ error, context }) },
      maxConcurrent: 2,
      maxPending: 2,
      timeoutMs: 40,
      now: () => NOW
    })
    expect(queue.enqueue('attention')).toBe(true)
    expect(queue.enqueue('run_completed')).toBe(true)
    expect(queue.enqueue('run_failed')).toBe(true)
    expect(queue.enqueue('attention')).toBe(true)
    expect(queue.enqueue('run_failed')).toBe(false)
    expect(queue.status()).toMatchObject({ queued: 2, inFlight: 2, dropped: 1 })
    await flush()
    expect(calls).toEqual(['attention', 'run_completed'])
    expect(contexts).toHaveLength(2)
    expect(contexts.every((context) => Number.isFinite(context.deadlineAt))).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(queue.status()).toMatchObject({ queued: 0, inFlight: 0, failed: 4, timedOut: 4, dropped: 1 })
    expect(contexts.every((context) => context.signal.aborted)).toBe(true)
    expect(errors.filter((entry) => entry.context === 'fleetPush.delivery')).toHaveLength(4)
    expect(errors.some((entry) => entry.context === 'fleetPush.dropped')).toBe(true)
    expect(calls).toEqual(['attention', 'run_completed'])
    queue.close()
  })

  it('does not start expired queued deliveries when the outer timeout fires before Date.now reaches the deadline', async () => {
    vi.useFakeTimers()
    try {
      const calls: string[] = []
      const queue = createFleetPushDeliveryQueue({
        notify: (kind) => {
          calls.push(kind)
          return new Promise(() => { /* never settles */ })
        },
        onError: () => undefined,
        maxConcurrent: 1,
        maxPending: 4,
        timeoutMs: 40,
        now: () => 1_000
      })
      expect(queue.enqueue('attention')).toBe(true)
      expect(queue.enqueue('run_completed')).toBe(true)
      await flush()
      expect(calls).toEqual(['attention'])
      vi.advanceTimersByTime(40)
      await flush()
      expect(calls).toEqual(['attention'])
      expect(queue.status()).toMatchObject({ queued: 0, inFlight: 0, failed: 2, timedOut: 2 })
      queue.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not invoke notify when the start microtask crosses the delivery deadline', async () => {
    const calls: string[] = []
    let clock = 1_000
    const queue = createFleetPushDeliveryQueue({
      notify: (kind) => {
        calls.push(kind)
        return new Promise(() => { /* never settles */ })
      },
      onError: () => undefined,
      timeoutMs: 40,
      now: () => clock
    })
    expect(queue.enqueue('attention')).toBe(true)
    clock = 1_040
    await flush()
    expect(calls).toEqual([])
    expect(queue.status()).toMatchObject({ queued: 0, inFlight: 0, failed: 1, timedOut: 1 })
    queue.close()
  })

  it('keeps a newer delivery with a later deadline and continues after a normal release', async () => {
    vi.useFakeTimers()
    try {
      const calls: string[] = []
      const resolvers = new Map<string, () => void>()
      let clock = 1_000
      const queue = createFleetPushDeliveryQueue({
        notify: (kind) => {
          calls.push(kind)
          return new Promise<void>((resolve) => { resolvers.set(kind, resolve) })
        },
        onError: () => undefined,
        maxConcurrent: 1,
        maxPending: 4,
        timeoutMs: 40,
        now: () => clock
      })
      expect(queue.enqueue('attention')).toBe(true)
      clock = 1_020
      expect(queue.enqueue('run_completed')).toBe(true)
      await flush()
      expect(calls).toEqual(['attention'])
      clock = 1_040
      vi.advanceTimersByTime(40)
      await flush()
      expect(calls).toEqual(['attention', 'run_completed'])
      resolvers.get('run_completed')?.()
      await flush()
      clock = 1_050
      expect(queue.enqueue('run_failed')).toBe(true)
      await flush()
      expect(calls).toEqual(['attention', 'run_completed', 'run_failed'])
      resolvers.get('run_failed')?.()
      await flush()
      expect(queue.status()).toMatchObject({ queued: 0, inFlight: 0, completed: 2, failed: 1, timedOut: 1 })
      queue.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not invoke notify when the queue closes before the start microtask', async () => {
    const calls: string[] = []
    const queue = createFleetPushDeliveryQueue({
      notify: (kind) => {
        calls.push(kind)
        return new Promise(() => { /* never settles */ })
      },
      onError: () => undefined,
      timeoutMs: 10_000
    })
    expect(queue.enqueue('attention')).toBe(true)
    queue.close()
    await flush()
    expect(calls).toEqual([])
    expect(queue.status()).toMatchObject({ queued: 0, inFlight: 0, failed: 1 })
  })

  it('does not let a slow push block adapter stop and closes background work', async () => {
    const errors: Array<{ error: unknown; context: string }> = []
    let pushSignal: AbortSignal | undefined
    const host = prepareHost({
      fleetPush: {
        notify: (_kind, options) => {
          pushSignal = options?.signal
          return new Promise(() => { /* never settles */ })
        }
      },
      onError: (error, context) => { errors.push({ error, context }) }
    })
    const adapter = adapterFor(host)
    await adapter.deps.deliverNotification!(notification({ channels: ['iphone'] }))
    await flush()
    expect(adapter.pushDeliveryStatus()).toMatchObject({ inFlight: 1 })
    expect(pushSignal?.aborted).toBe(false)
    const started = Date.now()
    await adapter.dispose()
    expect(Date.now() - started).toBeLessThan(500)
    expect(adapter.pushDeliveryStatus()).toMatchObject({ inFlight: 0, queued: 0, failed: 1 })
    expect(pushSignal?.aborted).toBe(true)
    expect(errors[0]?.context).toBe('fleetPush.delivery')
    expect((errors[0]?.error as Error).message).toBe('fleet_push_delivery_closed')
  })

  it('rejects invalid host identity, closes its database on factory failure, and honors the injected runtime lifecycle', async () => {
    const invalid = prepareHost()
    expect(() => createFleetHostAdapter({ ...invalid.input, localId: 'other-machine' })).toThrow('fleet_host_local_id_mismatch')
    expect(() => createFleetHostAdapter({ ...invalid.input, desktopPermissionMode: 'not-a-mode' as never })).toThrow(
      'fleet_host_invalid_desktop_permission_mode'
    )
    expect(() => createFleetHostAdapter({ ...invalid.input, deviceAuthority: undefined as never })).toThrow(
      'fleet_host_missing_device_authority'
    )

    let factoryDeps: FleetRuntimeOptions | undefined
    const failing = prepareHost({
      createRuntime: () => {
        throw new Error('runtime_factory_failed')
      }
    })
    expect(() => createFleetHostAdapter(failing.input)).toThrow('runtime_factory_failed')
    const failedDbPath = join(failing.daemonStateDirectory, 'fleet-runtime', 'fleet.sqlite')
    const reopened = new Database(failedDbPath)
    try {
      expect(reopened.prepare('SELECT 1 AS ok').get()).toEqual({ ok: 1 })
    } finally {
      reopened.close()
    }

    let starts = 0
    let stops = 0
    const fakeRuntime = {
      localId: LOCAL_ID,
      groupId: 'local',
      desktopPort: { request: async () => { throw new Error('not used') } },
      iphonePort: () => ({ request: async () => { throw new Error('not used') } }),
      mcpPort: () => ({ request: async () => { throw new Error('not used') } }),
      notifyFromRun: async () => null,
      start: async () => { starts += 1 },
      stop: async () => { stops += 1 },
      sync: async () => { throw new Error('not used') },
      tick: async () => { throw new Error('not used') }
    } as unknown as FleetRuntime
    const injected = prepareHost({
      createRuntime: (deps) => {
        factoryDeps = deps
        return fakeRuntime
      }
    })
    const adapter = adapterFor(injected)
    expect(factoryDeps?.db).toBe(adapter.db)
    expect(factoryDeps?.localId).toBe(LOCAL_ID)
    expect(factoryDeps?.voterIds()).toEqual([LOCAL_ID, PEER_ID])
    expect(factoryDeps?.trustPeer?.(PEER_ID)).toEqual({ id: PEER_ID, label: 'Paired Mac (offline)' })
    await adapter.start()
    expect(starts).toBe(1)
    await adapter.stop()
    await adapter.stop()
    expect(stops).toBe(1)
    expect(injected.transport.closeCalls).toBe(0)
    expect(() => adapter.db.prepare('SELECT 1')).toThrow()
  })
})
