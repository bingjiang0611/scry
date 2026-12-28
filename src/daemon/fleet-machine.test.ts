import { describe, expect, it } from 'vitest'
import type { HostMetricsSnapshot } from '../shared/host-metrics'
import type {
  MachineProviderAvailability,
  MachineProviderStatus,
  MachineStatus,
  MachineWorkspace,
  FleetModelPlan
} from '../shared/fleet'
import { PROVIDER_IDS, type ProviderId } from '../shared/provider'
import {
  FleetMachineError,
  createFleetMachines,
  machinePlatformForNode,
  normalizeFleetRepository,
  type FleetLocalMachineObservation,
  type FleetLocalMachineProbes,
  type FleetMachinePeerView,
  type FleetMachineTransport
} from './fleet-machine'

function metrics(options: { cpuPercent?: number | null; pressure?: HostMetricsSnapshot['memory']['pressure'] } = {}): HostMetricsSnapshot {
  return {
    sampledAt: 900,
    uptimeSec: 1_000,
    cpu: { percent: options.cpuPercent === undefined ? 12 : options.cpuPercent, cores: 8, load1: 1 },
    memory: {
      totalBytes: 16_000,
      usedBytes: 4_000,
      pressure: options.pressure === undefined ? 'low' : options.pressure,
      swapUsedBytes: 0,
      swapTotalBytes: 0
    },
    disks: [],
    scry: { daemon: { cpuPercent: 1, rssBytes: 1_000 }, providers: [] },
    runs: { active: 0, queued: 0 }
  }
}

function provider(
  providerId: ProviderId,
  availability: MachineProviderAvailability = 'ready',
  models: string[] | null = null
): MachineProviderStatus {
  return { providerId, availability, models }
}

function workspace(
  path: string,
  options: { repository?: string | null; branch?: string | null; available?: boolean } = {}
): MachineWorkspace {
  return {
    path,
    repository: options.repository === undefined ? null : options.repository,
    branch: options.branch === undefined ? null : options.branch,
    available: options.available === undefined ? true : options.available
  }
}

function localObservation(overrides: Partial<FleetLocalMachineObservation> = {}): FleetLocalMachineObservation {
  return {
    name: 'Mac One',
    platform: 'macos',
    metrics: metrics(),
    activeRunIds: [],
    workspaces: [],
    providers: [provider('claude', 'ready', ['claude-a']), provider('codex', 'ready', null)],
    ...overrides
  }
}

function remoteStatus(id: string, overrides: Partial<MachineStatus> = {}): MachineStatus {
  return {
    id,
    name: `host-${id}`,
    platform: 'linux',
    availability: 'available',
    paired: true,
    lastSeenAt: null,
    providers: [provider('claude', 'ready', ['claude-a']), provider('codex', 'ready', null)],
    workspaces: [],
    activeRunIds: [],
    observedAt: 500,
    ...overrides
  }
}

interface RequestCall {
  peerId: string
  request: Record<string, unknown>
}

interface FakeOptions {
  localId?: string
  peers?: { id: string; label: string; online: boolean }[]
  local?: FleetLocalMachineObservation | (() => FleetLocalMachineObservation | Promise<FleetLocalMachineObservation>)
  respond?: (call: RequestCall) => unknown | Promise<unknown>
  now?: () => number
  observationTtlMs?: number
}

function createFake(options: FakeOptions = {}) {
  const localId = options.localId ?? 'mac1'
  const peers = options.peers ?? []
  const calls: RequestCall[] = []
  let observeCount = 0
  const transport: FleetMachineTransport = {
    localId,
    peers: () => peers,
    call: async (peerId, request) => {
      const call = { peerId, request: request as Record<string, unknown> }
      calls.push(call)
      if (!options.respond) throw new Error('unexpected transport call')
      return await options.respond(call)
    }
  }
  const local: FleetLocalMachineProbes = {
    observe: async () => {
      observeCount += 1
      if (typeof options.local === 'function') return await options.local()
      return options.local ?? localObservation()
    }
  }
  const now = options.now ?? (() => 1_000)
  const machines = createFleetMachines({
    transport,
    local,
    now,
    ...(options.observationTtlMs === undefined ? {} : { observationTtlMs: options.observationTtlMs })
  })
  return { machines, calls, peers, observeCount: () => observeCount }
}

function statusResponder(statuses: Record<string, MachineStatus>) {
  return (call: RequestCall): unknown => {
    if (call.request.op !== 'machine.status') throw new Error(`unexpected op ${String(call.request.op)}`)
    const status = statuses[call.peerId]
    if (!status) throw Object.assign(new Error('fleet_unknown_peer'), { code: 'fleet_unknown_peer' })
    return { status }
  }
}

function codedError(code: string): Error {
  const error = new Error(code)
  Object.assign(error, { code })
  return error
}

describe('fleet repository and platform identity', () => {
  it('normalizes SSH and HTTPS remotes and strips credentials', () => {
    expect(normalizeFleetRepository('https://user:secret@github.com/acme/scry.git')).toBe('github.com/acme/scry')
    expect(normalizeFleetRepository('https://token@GitHub.com/acme/scry')).toBe('github.com/acme/scry')
    expect(normalizeFleetRepository('git@github.com:acme/scry.git')).toBe('github.com/acme/scry')
    expect(normalizeFleetRepository('ssh://git@github.com:22/acme/scry.git')).toBe('github.com/acme/scry')
    expect(normalizeFleetRepository('git://github.com/acme/scry')).toBe('github.com/acme/scry')
    expect(normalizeFleetRepository('github.com/acme/scry')).toBe('github.com/acme/scry')
    expect(normalizeFleetRepository('/tmp/local-repo')).toBeNull()
    expect(normalizeFleetRepository('not a repository')).toBeNull()
    expect(normalizeFleetRepository('')).toBeNull()
    expect(normalizeFleetRepository(null)).toBeNull()
  })

  it('maps node platforms without guessing unknown ones', () => {
    expect(machinePlatformForNode('darwin')).toBe('macos')
    expect(machinePlatformForNode('linux')).toBe('linux')
    expect(machinePlatformForNode('win32')).toBe('windows')
    expect(machinePlatformForNode('freebsd')).toBe('unknown')
  })
})

describe('machine.list and machine.status', () => {
  it('lists local and paired machines deterministically, probing only online peers', async () => {
    const peers: FleetMachinePeerView[] = [
      { id: 'mac3', label: 'Mac Three', online: false },
      { id: 'mac2', label: 'Mac Two', online: true }
    ]
    const { machines, calls, observeCount } = createFake({
      peers,
      local: localObservation({
        workspaces: [
          workspace('/repo/mac1', { repository: 'https://user:secret@github.com/acme/scry.git', branch: 'main' }),
          workspace('/gone', { available: false })
        ],
        activeRunIds: ['run-b', 'run-a', 'run-a'],
        providers: [provider('claude', 'ready', ['claude-a']), provider('codex', 'ready', null)]
      }),
      respond: statusResponder({ mac2: remoteStatus('mac2', { name: 'Mac Two Host', platform: 'linux' }) })
    })

    const listed = await machines.request({ op: 'machine.list' })
    expect(listed.machines.map((machine) => machine.id)).toEqual(['mac1', 'mac2', 'mac3'])
    expect(listed.machines[0]).toEqual({
      id: 'mac1',
      name: 'Mac One',
      platform: 'macos',
      availability: 'available',
      paired: true,
      lastSeenAt: 1_000
    })
    expect(listed.machines[1]).toMatchObject({
      id: 'mac2',
      name: 'Mac Two Host',
      platform: 'linux',
      availability: 'available',
      paired: true,
      lastSeenAt: 1_000
    })
    expect(listed.machines[2]).toEqual({
      id: 'mac3',
      name: 'Mac Three',
      platform: 'unknown',
      availability: 'offline',
      paired: true,
      lastSeenAt: null
    })
    expect(calls).toEqual([{ peerId: 'mac2', request: { op: 'machine.status', machineId: 'mac2' } }])
    expect(observeCount()).toBe(1)
  })

  it('reports full local status with sanitized repositories, ordered providers and sorted run ids', async () => {
    const { machines } = createFake({
      local: localObservation({
        workspaces: [
          workspace('/repo/mac1', { repository: 'https://user:secret@github.com/acme/scry.git', branch: 'main' }),
          workspace('/gone', { available: false })
        ],
        activeRunIds: ['run-b', 'run-a', 'run-a'],
        providers: [provider('claude', 'ready', ['claude-a']), provider('codex', 'ready', null)]
      })
    })

    const { status } = await machines.request({ op: 'machine.status', machineId: 'mac1' })
    expect(status).toEqual({
      id: 'mac1',
      name: 'Mac One',
      platform: 'macos',
      availability: 'available',
      paired: true,
      lastSeenAt: 1_000,
      providers: [
        { providerId: 'claude', availability: 'ready', models: ['claude-a'] },
        { providerId: 'codex', availability: 'ready', models: null },
        { providerId: 'qoder', availability: 'unknown', models: null },
        { providerId: 'opencode', availability: 'unknown', models: null },
        { providerId: 'pi', availability: 'unknown', models: null },
        { providerId: 'rotom', availability: 'unknown', models: null },
        { providerId: 'antigravity', availability: 'unknown', models: null }
      ],
      workspaces: [
        { path: '/gone', repository: null, branch: null, available: false },
        { path: '/repo/mac1', repository: 'github.com/acme/scry', branch: 'main', available: true }
      ],
      activeRunIds: ['run-a', 'run-b'],
      observedAt: 1_000
    })
    expect(JSON.stringify(status)).not.toContain('secret')
    expect(JSON.stringify(status)).not.toContain('user:')
  })

  it('returns peer status through the transport, strips credentials and keeps offline peers explicit', async () => {
    const peers: FleetMachinePeerView[] = [
      { id: 'mac2', label: 'Mac Two', online: true },
      { id: 'mac3', label: 'Mac Three', online: false }
    ]
    const { machines, calls } = createFake({
      peers,
      respond: statusResponder({
        mac2: remoteStatus('mac2', {
          workspaces: [workspace('/repo/mac2', { repository: 'https://bot:pw@github.com/acme/scry.git', branch: 'dev' })]
        })
      })
    })

    const remote = await machines.request({ op: 'machine.status', machineId: 'mac2' })
    expect(remote.status).toMatchObject({
      id: 'mac2',
      name: 'host-mac2',
      platform: 'linux',
      availability: 'available',
      paired: true,
      workspaces: [{ path: '/repo/mac2', repository: 'github.com/acme/scry', branch: 'dev', available: true }]
    })
    expect(JSON.stringify(remote.status)).not.toContain('pw')
    expect(JSON.stringify(remote.status)).not.toContain('bot:')

    const offline = await machines.request({ op: 'machine.status', machineId: 'mac3' })
    expect(offline.status).toMatchObject({
      id: 'mac3',
      name: 'Mac Three',
      platform: 'unknown',
      availability: 'offline',
      paired: true,
      lastSeenAt: null,
      providers: [],
      workspaces: [],
      activeRunIds: []
    })
    expect(calls).toHaveLength(1)
    await expect(machines.request({ op: 'machine.status', machineId: 'mac9' })).rejects.toMatchObject({ code: 'unpaired' })
  })

  it('maps transport and malformed peer failures to explicit availability instead of available', async () => {
    const peers: FleetMachinePeerView[] = [
      { id: 'mac2', label: 'Mac Two', online: true },
      { id: 'mac3', label: 'Mac Three', online: true },
      { id: 'mac4', label: 'Mac Four', online: true }
    ]
    const { machines } = createFake({
      peers,
      respond: (call) => {
        if (call.peerId === 'mac2') throw codedError('device_not_authorized')
        if (call.peerId === 'mac3') throw new Error('transport exploded')
        return { status: { id: 'mac4', name: 'broken' } }
      }
    })

    expect((await machines.request({ op: 'machine.status', machineId: 'mac2' })).status).toMatchObject({
      availability: 'unauthorized',
      paired: true
    })
    expect((await machines.request({ op: 'machine.status', machineId: 'mac3' })).status).toMatchObject({
      availability: 'unknown',
      paired: true
    })
    expect((await machines.request({ op: 'machine.status', machineId: 'mac4' })).status).toMatchObject({
      availability: 'unknown',
      paired: true,
      providers: [],
      workspaces: []
    })
    const listed = await machines.request({ op: 'machine.list' })
    expect(listed.machines.slice(1).map((machine) => [machine.id, machine.availability, machine.lastSeenAt])).toEqual([
      ['mac2', 'unauthorized', null],
      ['mac3', 'unknown', null],
      ['mac4', 'unknown', null]
    ])
  })

  it('reports a failed local observation as unknown and does not cache it', async () => {
    let fail = true
    const { machines, observeCount } = createFake({
      local: () => {
        if (fail) throw new Error('probe failed')
        return localObservation({ name: 'Recovered' })
      }
    })

    const failed = await machines.request({ op: 'machine.status', machineId: 'mac1' })
    expect(failed.status).toMatchObject({
      availability: 'unknown',
      paired: true,
      lastSeenAt: null,
      workspaces: [],
      activeRunIds: []
    })
    expect(failed.status.providers.map((entry) => entry.providerId)).toEqual(PROVIDER_IDS)
    expect(failed.status.providers.every((entry) => entry.availability === 'unknown' && entry.models === null)).toBe(true)
    expect((await machines.request({ op: 'machine.list' })).machines[0]).toMatchObject({
      availability: 'unknown',
      lastSeenAt: null,
      paired: true
    })
    await expect(machines.request({ op: 'machine.workspaces', machineId: 'mac1' })).rejects.toMatchObject({ code: 'unknown' })
    await expect(machines.request({ op: 'machine.providers', machineId: 'mac1' })).rejects.toMatchObject({ code: 'unknown' })

    fail = false
    const recovered = await machines.request({ op: 'machine.status', machineId: 'mac1' })
    expect(recovered.status).toMatchObject({ name: 'Recovered', availability: 'available' })
    expect(observeCount()).toBe(5)
  })

  it('caches the local observation briefly and refreshes only when asked', async () => {
    let clock = 1_000
    const { machines, observeCount } = createFake({
      now: () => clock,
      observationTtlMs: 5_000,
      local: localObservation({
        workspaces: [workspace('/repo/a', { repository: 'github.com/acme/a' })]
      })
    })

    await machines.request({ op: 'machine.status', machineId: 'mac1' })
    await machines.request({ op: 'machine.list' })
    expect(observeCount()).toBe(1)

    clock = 4_999
    await machines.request({ op: 'machine.workspaces', machineId: 'mac1', limit: 10 })
    expect(observeCount()).toBe(1)

    await machines.request({ op: 'machine.workspaces', machineId: 'mac1', refresh: true, limit: 10 })
    expect(observeCount()).toBe(2)

    clock = 10_000
    await machines.request({ op: 'machine.providers', machineId: 'mac1' })
    expect(observeCount()).toBe(3)
  })
})

describe('machine.workspaces and machine.providers', () => {
  it('slices local workspaces by limit and sanitizes repository identity', async () => {
    const { machines } = createFake({
      local: localObservation({
        workspaces: [
          workspace('/repo/b', { repository: 'git@github.com:acme/b.git', branch: 'main' }),
          workspace('/repo/a', { repository: 'https://user:pw@github.com/acme/a.git', branch: null })
        ]
      })
    })

    const limited = await machines.request({ op: 'machine.workspaces', machineId: 'mac1', limit: 1 })
    expect(limited).toEqual({
      workspaces: [{ path: '/repo/a', repository: 'github.com/acme/a', branch: null, available: true }],
      observedAt: 1_000
    })
    const all = await machines.request({ op: 'machine.workspaces', machineId: 'mac1' })
    expect(all.workspaces.map((entry) => entry.path)).toEqual(['/repo/a', '/repo/b'])
  })

  it('reads remote workspaces and providers through the transport and rejects bad shapes', async () => {
    const peers: FleetMachinePeerView[] = [
      { id: 'mac2', label: 'Mac Two', online: true },
      { id: 'mac3', label: 'Mac Three', online: false }
    ]
    const { machines, calls } = createFake({
      peers,
      respond: (call) => {
        if (call.request.op === 'machine.workspaces') {
          return {
            workspaces: [workspace('/repo/x', { repository: 'https://bot:pw@github.com/acme/x.git', branch: 'main' })],
            observedAt: 777
          }
        }
        return {
          providers: [
            provider('claude', 'ready', ['claude-a']),
            provider('qoder', 'auth_required', null)
          ],
          observedAt: 888
        }
      }
    })

    const workspaces = await machines.request({ op: 'machine.workspaces', machineId: 'mac2', limit: 5 })
    expect(workspaces).toEqual({
      workspaces: [{ path: '/repo/x', repository: 'github.com/acme/x', branch: 'main', available: true }],
      observedAt: 777
    })
    expect(calls[0]).toEqual({
      peerId: 'mac2',
      request: { op: 'machine.workspaces', machineId: 'mac2', limit: 5 }
    })

    const providers = await machines.request({ op: 'machine.providers', machineId: 'mac2', refresh: true })
    expect(providers.observedAt).toBe(888)
    expect(providers.providers[0]).toEqual({ providerId: 'claude', availability: 'ready', models: ['claude-a'] })
    expect(providers.providers[2]).toEqual({ providerId: 'qoder', availability: 'auth_required', models: null })
    expect(providers.providers[3]).toEqual({ providerId: 'opencode', availability: 'unknown', models: null })
    expect(calls[1]).toEqual({
      peerId: 'mac2',
      request: { op: 'machine.providers', machineId: 'mac2', refresh: true }
    })

    await expect(machines.request({ op: 'machine.workspaces', machineId: 'mac3' })).rejects.toMatchObject({ code: 'offline' })
    await expect(machines.request({ op: 'machine.providers', machineId: 'mac3' })).rejects.toMatchObject({ code: 'offline' })
    await expect(machines.request({ op: 'machine.workspaces', machineId: 'mac9' })).rejects.toMatchObject({ code: 'unpaired' })
    expect(calls).toHaveLength(2)
  })

  it('rejects malformed remote responses and maps transport errors', async () => {
    const peers: FleetMachinePeerView[] = [
      { id: 'mac2', label: 'Mac Two', online: true },
      { id: 'mac3', label: 'Mac Three', online: true }
    ]
    const { machines } = createFake({
      peers,
      respond: (call) => {
        if (call.peerId === 'mac2') return { workspaces: 'not-an-array', observedAt: 1 }
        throw codedError('device_not_authorized')
      }
    })
    await expect(machines.request({ op: 'machine.workspaces', machineId: 'mac2' })).rejects.toMatchObject({ code: 'unknown' })
    await expect(machines.request({ op: 'machine.providers', machineId: 'mac2' })).rejects.toMatchObject({ code: 'unknown' })
    await expect(machines.request({ op: 'machine.workspaces', machineId: 'mac3' })).rejects.toMatchObject({ code: 'unauthorized' })
    await expect(machines.request({ op: 'machine.providers', machineId: 'mac3' })).rejects.toMatchObject({ code: 'unauthorized' })
  })

  it('keeps local provider absence unknown and exposes auth_required when observed', async () => {
    const { machines } = createFake({
      local: localObservation({
        providers: [
          provider('claude', 'auth_required', null),
          provider('codex', 'unavailable', null),
          provider('pi', 'ready', ['pi-1'])
        ]
      })
    })
    const { providers, observedAt } = await machines.request({ op: 'machine.providers', machineId: 'mac1' })
    expect(observedAt).toBe(1_000)
    expect(providers).toEqual([
      { providerId: 'claude', availability: 'auth_required', models: null },
      { providerId: 'codex', availability: 'unavailable', models: null },
      { providerId: 'qoder', availability: 'unknown', models: null },
      { providerId: 'opencode', availability: 'unknown', models: null },
      { providerId: 'pi', availability: 'ready', models: ['pi-1'] },
      { providerId: 'rotom', availability: 'unknown', models: null },
      { providerId: 'antigravity', availability: 'unknown', models: null }
    ])
  })
})

describe('machine.select placement and workspace matching', () => {
  function scryFleet() {
    const peers: { id: string; label: string; online: boolean }[] = [
      { id: 'mac2', label: 'Mac Two', online: true },
      { id: 'mac3', label: 'Mac Three', online: true }
    ]
    const statuses: Record<string, MachineStatus> = {
      mac2: remoteStatus('mac2', {
        activeRunIds: ['run-1'],
        workspaces: [
          workspace('/w/mac2-scry', { repository: 'https://u:p@github.com/acme/scry.git', branch: 'main' }),
          workspace('/w/mac2-other', { repository: 'github.com/acme/other', branch: 'dev' })
        ],
        providers: [provider('claude', 'ready', ['claude-a']), provider('codex', 'ready', ['gpt-5-codex'])]
      }),
      mac3: remoteStatus('mac3', {
        workspaces: [workspace('/w/mac3-scry', { repository: 'github.com/acme/scry', branch: 'feature' })],
        providers: [provider('claude', 'auth_required', null), provider('codex', 'unavailable', null)]
      })
    }
    const fake = createFake({
      peers,
      local: localObservation({
        workspaces: [
          workspace('/w/mac1-scry', { repository: 'git@github.com:acme/scry.git', branch: 'main' }),
          workspace('/w/mac1-other', { repository: 'github.com/acme/other', branch: 'dev' })
        ],
        providers: [provider('claude', 'ready', ['claude-a']), provider('codex', 'ready', null)]
      }),
      respond: statusResponder(statuses)
    })
    return { ...fake, statuses, peers }
  }

  it('selects by load then id and matches SSH/HTTPS remotes across machines', async () => {
    const { machines } = scryFleet()
    const result = await machines.request({
      op: 'machine.select',
      placement: { mode: 'auto' },
      workspace: { kind: 'git_repo', repository: 'ssh://git@github.com/acme/scry.git' }
    })
    expect(Object.keys(result).sort()).toEqual(['rejected', 'selection'])
    expect(result.rejected).toEqual([])
    expect(result.selection).toEqual({
      machineId: 'mac1',
      reason: 'auto',
      placementMode: 'auto',
      candidates: ['mac1', 'mac3', 'mac2'],
      selectedAt: 1_000
    })

    const plan = await machines.select({
      placement: { mode: 'auto' },
      workspace: { kind: 'git_repo', repository: 'ssh://git@github.com/acme/scry.git' }
    })
    expect(plan.path).toBe('/w/mac1-scry')
    expect(plan.model).toBeNull()
    expect(plan.attempts).toEqual([
      { machineId: 'mac1', model: null, path: '/w/mac1-scry', reason: 'auto' },
      { machineId: 'mac3', model: null, path: '/w/mac3-scry', reason: 'auto' },
      { machineId: 'mac2', model: null, path: '/w/mac2-scry', reason: 'auto' }
    ])
  })

  it('omits excluded machines from candidates and rejections and honors atMs', async () => {
    const { machines } = scryFleet()
    const plan = await machines.select({
      placement: { mode: 'auto' },
      workspace: { kind: 'git_repo', repository: 'github.com/acme/scry' },
      excludeMachineIds: ['mac1', 'mac2', 'ghost'],
      atMs: 4_242
    })
    expect(plan.selection).toMatchObject({ machineId: 'mac3', candidates: ['mac3'], selectedAt: 4_242 })
    expect(plan.rejected).toEqual([])
    expect(plan.attempts.map((attempt) => attempt.machineId)).toEqual(['mac3'])

    const none = await machines.select({
      placement: { mode: 'fixed', machineIds: ['mac1'] },
      excludeMachineIds: ['mac1']
    })
    expect(none.selection).toBeNull()
    expect(none.rejected).toEqual([])
  })

  it('applies optional branch matching and rejects machines without the branch', async () => {
    const { machines } = scryFleet()
    const plan = await machines.select({
      placement: { mode: 'auto' },
      workspace: { kind: 'git_repo', repository: 'https://user:pass@github.com/acme/scry.git', branch: 'main' }
    })
    expect(plan.selection).toMatchObject({ machineId: 'mac1', candidates: ['mac1', 'mac2'] })
    expect(plan.rejected).toEqual([{ machineId: 'mac3', reason: 'workspace_missing' }])
    expect(plan.path).toBe('/w/mac1-scry')
  })

  it('returns workspace_missing when no registered workspace carries the repository', async () => {
    const { machines } = scryFleet()
    const plan = await machines.select({
      placement: { mode: 'auto' },
      workspace: { kind: 'git_repo', repository: 'github.com/acme/missing' }
    })
    expect(plan.selection).toBeNull()
    expect(plan.path).toBeNull()
    expect(plan.attempts).toEqual([])
    expect(plan.rejected).toEqual([
      { machineId: 'mac1', reason: 'workspace_missing' },
      { machineId: 'mac2', reason: 'workspace_missing' },
      { machineId: 'mac3', reason: 'workspace_missing' }
    ])
  })

  it('supports prefer placement with fallback and prefer-list ordering', async () => {
    const { machines } = scryFleet()
    const preferred = await machines.select({
      placement: { mode: 'prefer', machineIds: ['mac2', 'mac3'] },
      workspace: { kind: 'git_repo', repository: 'github.com/acme/scry', branch: 'main' }
    })
    expect(preferred.selection).toMatchObject({ machineId: 'mac2', reason: 'preferred', candidates: ['mac2', 'mac1'] })
    expect(preferred.path).toBe('/w/mac2-scry')
    expect(preferred.attempts.map((attempt) => [attempt.machineId, attempt.reason])).toEqual([
      ['mac2', 'preferred'],
      ['mac1', 'fallback']
    ])
    expect(preferred.rejected).toEqual([{ machineId: 'mac3', reason: 'workspace_missing' }])
  })

  it('falls back to other machines in prefer mode when preferred machines are unavailable', async () => {
    const { machines, peers, statuses } = scryFleet()
    peers[0].online = false
    const plan = await machines.select({
      placement: { mode: 'prefer', machineIds: ['mac2'] },
      workspace: { kind: 'git_repo', repository: 'github.com/acme/scry', branch: 'main' }
    })
    expect(plan.selection).toMatchObject({ machineId: 'mac1', reason: 'fallback', candidates: ['mac1'] })
    expect(plan.rejected).toEqual([
      { machineId: 'mac2', reason: 'offline' },
      { machineId: 'mac3', reason: 'workspace_missing' }
    ])
    peers[0].online = true
    expect(statuses.mac2.availability).toBe('available')
  })

  it('fixed placement only selects named machines and never falls back', async () => {
    const { machines, peers } = scryFleet()
    const fixed = await machines.select({
      placement: { mode: 'fixed', machineIds: ['mac2'] },
      workspace: { kind: 'git_repo', repository: 'github.com/acme/scry', branch: 'main' }
    })
    expect(fixed.selection).toMatchObject({ machineId: 'mac2', reason: 'manual', candidates: ['mac2'] })
    expect(fixed.rejected).toEqual([{ machineId: 'mac3', reason: 'workspace_missing' }])

    peers[0].online = false
    const offline = await machines.select({
      placement: { mode: 'fixed', machineIds: ['mac2'] },
      workspace: { kind: 'git_repo', repository: 'github.com/acme/scry', branch: 'main' }
    })
    expect(offline.selection).toBeNull()
    expect(offline.attempts).toEqual([])
    expect(offline.rejected).toContainEqual({ machineId: 'mac2', reason: 'offline' })
  })

  it('rejects unknown machine ids in placements as unpaired', async () => {
    const { machines } = scryFleet()
    const plan = await machines.select({ placement: { mode: 'fixed', machineIds: ['ghost'] } })
    expect(plan.selection).toBeNull()
    expect(plan.rejected).toEqual([{ machineId: 'ghost', reason: 'unpaired' }])
  })

  it('uses manual path mappings and machine_paths without bypassing registered workspaces', async () => {
    const { machines } = scryFleet()
    const mapped = await machines.select({
      placement: { mode: 'fixed', machineIds: ['mac2'] },
      workspace: {
        kind: 'git_repo',
        repository: 'github.com/acme/does-not-match',
        paths: { mac2: '/w/mac2-other/' }
      }
    })
    expect(mapped.selection).toMatchObject({ machineId: 'mac2', reason: 'manual' })
    expect(mapped.path).toBe('/w/mac2-other')

    const machinePaths = await machines.select({
      placement: { mode: 'auto' },
      workspace: {
        kind: 'machine_paths',
        paths: { mac1: '/w/mac1-scry', mac2: '/w/missing' },
        branch: 'main'
      }
    })
    expect(machinePaths.selection).toMatchObject({ machineId: 'mac1', candidates: ['mac1'] })
    expect(machinePaths.path).toBe('/w/mac1-scry')
    expect(machinePaths.rejected).toEqual([
      { machineId: 'mac2', reason: 'workspace_missing' },
      { machineId: 'mac3', reason: 'workspace_missing' }
    ])

    const unregistered = await machines.select({
      placement: { mode: 'fixed', machineIds: ['mac1'] },
      workspace: { kind: 'machine_paths', paths: { mac1: '/not/registered' } }
    })
    expect(unregistered.selection).toBeNull()
    expect(unregistered.rejected).toEqual([
      { machineId: 'mac1', reason: 'workspace_missing' },
      { machineId: 'mac2', reason: 'workspace_missing' },
      { machineId: 'mac3', reason: 'workspace_missing' }
    ])
  })

  it('rejects branch mismatches on manual paths', async () => {
    const { machines } = scryFleet()
    const plan = await machines.select({
      placement: { mode: 'auto' },
      workspace: { kind: 'machine_paths', paths: { mac2: '/w/mac2-other' }, branch: 'main' }
    })
    expect(plan.selection).toBeNull()
    expect(plan.rejected).toContainEqual({ machineId: 'mac2', reason: 'workspace_missing' })
  })
})

describe('machine.select model plans and machine load', () => {
  const models: FleetModelPlan = {
    preferred: { provider: 'codex', model: 'gpt-5-codex' },
    fallbacks: [{ provider: 'claude', model: 'claude-a' }]
  }

  function modelFleet() {
    const peers: FleetMachinePeerView[] = [
      { id: 'mac2', label: 'Mac Two', online: true },
      { id: 'mac3', label: 'Mac Three', online: true }
    ]
    const statuses: Record<string, MachineStatus> = {
      mac2: remoteStatus('mac2', {
        activeRunIds: [],
        providers: [provider('claude', 'ready', ['claude-a']), provider('codex', 'unavailable', null)]
      }),
      mac3: remoteStatus('mac3', {
        activeRunIds: [],
        providers: [provider('claude', 'ready', ['other-model']), provider('codex', 'ready', null)]
      })
    }
    const fake = createFake({
      peers,
      local: localObservation({
        activeRunIds: ['run-1'],
        providers: [provider('claude', 'ready', ['claude-a']), provider('codex', 'ready', ['gpt-5-codex'])]
      }),
      respond: statusResponder(statuses)
    })
    return { ...fake, statuses }
  }

  it('tries the same model across machines before walking fallback models in order', async () => {
    const { machines } = modelFleet()
    const plan = await machines.select({ placement: { mode: 'auto' }, models })
    expect(plan.attempts).toEqual([
      { machineId: 'mac3', model: models.preferred, path: null, reason: 'auto' },
      { machineId: 'mac1', model: models.preferred, path: null, reason: 'auto' },
      { machineId: 'mac2', model: models.fallbacks[0], path: null, reason: 'auto' },
      { machineId: 'mac1', model: models.fallbacks[0], path: null, reason: 'auto' }
    ])
    expect(plan.selection).toMatchObject({
      machineId: 'mac3',
      reason: 'auto',
      candidates: ['mac3', 'mac1', 'mac2']
    })
    expect(plan.model).toEqual(models.preferred)
    expect(plan.rejected).toEqual([])
  })

  it('moves to the fallback model only when no machine supports the preferred one', async () => {
    const { machines, statuses } = modelFleet()
    statuses.mac3.providers = [provider('claude', 'ready', ['other-model']), provider('codex', 'unavailable', null)]
    const plan = await machines.select({ placement: { mode: 'auto' }, models })
    expect(plan.attempts.map((attempt) => [attempt.machineId, attempt.model?.model])).toEqual([
      ['mac1', 'gpt-5-codex'],
      ['mac2', 'claude-a'],
      ['mac1', 'claude-a']
    ])
    expect(plan.selection).toMatchObject({ machineId: 'mac1', candidates: ['mac1', 'mac2'] })
    expect(plan.rejected).toEqual([{ machineId: 'mac3', reason: 'unknown' }])
  })

  it('maps provider auth failures to unauthorized and keeps unknown providers out', async () => {
    const { machines, statuses } = modelFleet()
    statuses.mac2.providers = [provider('claude', 'auth_required', null), provider('codex', 'unknown', null)]
    statuses.mac3.providers = [provider('claude', 'ready', ['other-model']), provider('codex', 'unknown', null)]
    const plan = await machines.select({ placement: { mode: 'auto' }, models })
    expect(plan.selection).toMatchObject({ machineId: 'mac1' })
    expect(plan.rejected).toEqual([
      { machineId: 'mac2', reason: 'unauthorized' },
      { machineId: 'mac3', reason: 'unknown' }
    ])
  })

  it('fails with explicit rejections when no machine can run any planned model', async () => {
    const peers: FleetMachinePeerView[] = [
      { id: 'mac2', label: 'Mac Two', online: true },
      { id: 'mac3', label: 'Mac Three', online: true }
    ]
    const { machines } = createFake({
      peers,
      local: localObservation({
        providers: [provider('claude', 'unavailable', null), provider('codex', 'unavailable', null)]
      }),
      respond: statusResponder({
        mac2: remoteStatus('mac2', {
          providers: [provider('claude', 'unavailable', null), provider('codex', 'unavailable', null)]
        }),
        mac3: remoteStatus('mac3', {
          providers: [provider('claude', 'unavailable', null), provider('codex', 'unavailable', null)]
        })
      })
    })
    const plan = await machines.select({
      placement: { mode: 'auto' },
      models
    })
    expect(plan.selection).toBeNull()
    expect(plan.attempts).toEqual([])
    expect(plan.path).toBeNull()
    expect(plan.rejected).toEqual([
      { machineId: 'mac1', reason: 'unknown' },
      { machineId: 'mac2', reason: 'unknown' },
      { machineId: 'mac3', reason: 'unknown' }
    ])
  })

  it('respects known model lists and treats null model lists as unknown, not as a fabricated list', async () => {
    const peers: FleetMachinePeerView[] = [
      { id: 'mac2', label: 'Mac Two', online: true },
      { id: 'mac3', label: 'Mac Three', online: true }
    ]
    const { machines } = createFake({
      peers,
      local: localObservation({
        activeRunIds: ['run-1'],
        providers: [provider('claude', 'ready', ['claude-a']), provider('codex', 'ready', null)]
      }),
      respond: statusResponder({
        mac2: remoteStatus('mac2', {
          providers: [provider('claude', 'ready', ['claude-a']), provider('codex', 'ready', ['only-this-codex'])]
        }),
        mac3: remoteStatus('mac3', {
          providers: [provider('claude', 'ready', []), provider('codex', 'ready', ['gpt-5-codex'])]
        })
      })
    })
    const plan = await machines.select({ placement: { mode: 'auto' }, models })
    // mac2 advertises a known list without the preferred model; mac3 advertises it; mac1 has unknown list.
    expect(plan.attempts.map((attempt) => [attempt.machineId, attempt.model?.model])).toEqual([
      ['mac3', 'gpt-5-codex'],
      ['mac1', 'gpt-5-codex'],
      ['mac2', 'claude-a'],
      ['mac1', 'claude-a']
    ])
    const { providers } = await machines.request({ op: 'machine.status', machineId: 'mac1' }).then((result) => result.status)
    expect(providers.find((entry) => entry.providerId === 'codex')).toEqual({
      providerId: 'codex',
      availability: 'ready',
      models: null
    })
  })

  it('orders models across preferred placement machines before other machines', async () => {
    const { machines } = modelFleet()
    const plan = await machines.select({
      placement: { mode: 'prefer', machineIds: ['mac1'] },
      models
    })
    expect(plan.attempts.map((attempt) => [attempt.machineId, attempt.model?.model, attempt.reason])).toEqual([
      ['mac1', 'gpt-5-codex', 'preferred'],
      ['mac3', 'gpt-5-codex', 'fallback'],
      ['mac1', 'claude-a', 'preferred'],
      ['mac2', 'claude-a', 'fallback']
    ])
    expect(plan.selection).toMatchObject({ machineId: 'mac1', reason: 'preferred' })
  })

  it('treats local saturation metrics as busy and a missing metrics snapshot as unknown', async () => {
    const saturated = createFake({
      local: localObservation({ metrics: metrics({ pressure: 'high' }) })
    })
    expect((await saturated.machines.request({ op: 'machine.status', machineId: 'mac1' })).status.availability).toBe('busy')
    const saturatedPlan = await saturated.machines.select({ placement: { mode: 'auto' } })
    expect(saturatedPlan.selection).toBeNull()
    expect(saturatedPlan.rejected).toEqual([{ machineId: 'mac1', reason: 'busy' }])

    const hotCpu = createFake({ local: localObservation({ metrics: metrics({ cpuPercent: 85 }) }) })
    expect((await hotCpu.machines.request({ op: 'machine.status', machineId: 'mac1' })).status.availability).toBe('busy')

    const unknownMetrics = createFake({ local: localObservation({ metrics: null }) })
    const unknownPlan = await unknownMetrics.machines.select({ placement: { mode: 'auto' } })
    expect(unknownPlan.selection).toBeNull()
    expect(unknownPlan.rejected).toEqual([{ machineId: 'mac1', reason: 'unknown' }])
  })

  it('rejects busy, offline, unauthorized and unreachable peers with their explicit reasons', async () => {
    const peers: FleetMachinePeerView[] = [
      { id: 'mac2', label: 'Mac Two', online: true },
      { id: 'mac3', label: 'Mac Three', online: false },
      { id: 'mac4', label: 'Mac Four', online: true },
      { id: 'mac5', label: 'Mac Five', online: true }
    ]
    const statuses: Record<string, MachineStatus> = {
      mac2: remoteStatus('mac2', { availability: 'busy' }),
      mac4: remoteStatus('mac4', { availability: 'unauthorized', paired: true })
    }
    const { machines } = createFake({
      peers,
      respond: (call) => {
        if (call.peerId === 'mac5') throw new Error('network down')
        return statusResponder(statuses)(call)
      }
    })
    const plan = await machines.select({ placement: { mode: 'auto' } })
    expect(plan.selection).toMatchObject({ machineId: 'mac1' })
    expect(plan.rejected).toEqual([
      { machineId: 'mac2', reason: 'busy' },
      { machineId: 'mac3', reason: 'offline' },
      { machineId: 'mac4', reason: 'unauthorized' },
      { machineId: 'mac5', reason: 'unknown' }
    ])
  })
})

describe('peer handle boundary', () => {
  it('serves only local machine.* reads and never calls the transport recursively', async () => {
    const peers: FleetMachinePeerView[] = [{ id: 'mac2', label: 'Mac Two', online: true }]
    const { machines, calls, observeCount } = createFake({
      peers,
      local: localObservation({
        workspaces: [workspace('/repo/mac1', { repository: 'https://user:secret@github.com/acme/scry.git', branch: 'main' })]
      })
    })

    const status = await machines.handle('mac2', { op: 'machine.status', machineId: 'mac1' }) as { status: MachineStatus }
    expect(status.status).toMatchObject({ id: 'mac1', name: 'Mac One', availability: 'available', paired: true })
    expect(JSON.stringify(status)).not.toContain('secret')

    const workspaces = await machines.handle('mac2', { op: 'machine.workspaces', machineId: 'mac1', limit: 10 }) as {
      workspaces: MachineWorkspace[]
      observedAt: number
    }
    expect(workspaces.workspaces).toEqual([
      { path: '/repo/mac1', repository: 'github.com/acme/scry', branch: 'main', available: true }
    ])

    const providers = await machines.handle('mac2', { op: 'machine.providers', machineId: 'mac1', refresh: true }) as {
      providers: MachineProviderStatus[]
    }
    expect(providers.providers[0]).toEqual({ providerId: 'claude', availability: 'ready', models: ['claude-a'] })

    await expect(machines.handle('mac2', { op: 'machine.list' })).rejects.toMatchObject({ code: 'machine_fleet_op_not_local' })
    await expect(machines.handle('mac2', { op: 'machine.select', placement: { mode: 'auto' } }))
      .rejects.toMatchObject({ code: 'machine_fleet_op_not_local' })
    await expect(machines.handle('mac2', { op: 'machine.status', machineId: 'mac2' }))
      .rejects.toMatchObject({ code: 'machine_local_only' })
    await expect(machines.handle('mac2', { op: 'machine.workspaces', machineId: 'mac2' }))
      .rejects.toMatchObject({ code: 'machine_local_only' })
    await expect(machines.handle('stranger', { op: 'machine.status', machineId: 'mac1' }))
      .rejects.toMatchObject({ code: 'machine_unknown_peer' })
    await expect(machines.handle('mac2', { op: 'session.list' })).rejects.toMatchObject({ code: 'machine_op_not_allowed' })
    await expect(machines.handle('mac2', { op: 'machine.status', machineId: 'mac1', extra: true }))
      .rejects.toMatchObject({ code: 'invalid_request' })
    await expect(machines.handle('mac2', { op: 'machine.status' })).rejects.toMatchObject({ code: 'invalid_request' })

    expect(calls).toEqual([])
    expect(observeCount()).toBeGreaterThan(0)
    expect(new FleetMachineError('offline')).toMatchObject({ code: 'offline', message: 'offline' })
  })

  it('accepts local machine id as the caller identity for direct local invocations', async () => {
    const { machines, calls } = createFake()
    const result = await machines.handle('mac1', { op: 'machine.status', machineId: 'mac1' }) as { status: MachineStatus }
    expect(result.status.id).toBe('mac1')
    expect(calls).toEqual([])
  })
})
