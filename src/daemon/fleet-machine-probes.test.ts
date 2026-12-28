import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentQuota } from '../shared/agent-quota'
import type { HostMetricsSnapshot } from '../shared/host-metrics'
import type { ProviderDescriptor } from '../shared/provider'
import { createFleetMachines, type FleetMachineTransport } from './fleet-machine'
import {
  createFleetLocalProbes,
  providerAvailabilityFromDescriptor,
  quotaProvablyExhausted
} from './fleet-machine-probes'

const tempDirs: string[] = []
let gitHome: string | undefined

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  gitHome = undefined
})

function git(cwd: string, args: string[]): string {
  gitHome ??= tempDir('scry-fleet-git-home-')
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: gitHome,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Fleet Test',
      GIT_AUTHOR_EMAIL: 'fleet-test@example.invalid',
      GIT_COMMITTER_NAME: 'Fleet Test',
      GIT_COMMITTER_EMAIL: 'fleet-test@example.invalid'
    },
    stdio: 'pipe'
  })
}

function sampleMetrics(): HostMetricsSnapshot {
  return {
    sampledAt: 1_000,
    uptimeSec: 5_000,
    cpu: { percent: 20, cores: 10, load1: 1.5 },
    memory: {
      totalBytes: 16 * 1024 ** 3,
      usedBytes: 8 * 1024 ** 3,
      pressure: 'low',
      swapUsedBytes: 0,
      swapTotalBytes: 0
    },
    disks: [],
    scry: { daemon: { cpuPercent: 2, rssBytes: 200 * 1024 ** 2 }, providers: null },
    runs: { active: 1, queued: null }
  }
}

function descriptor(overrides: Partial<ProviderDescriptor> & Pick<ProviderDescriptor, 'id' | 'runtimeProvider'>): ProviderDescriptor {
  return {
    label: overrides.id,
    transport: 'fixture',
    available: true,
    capabilities: { skills: 'read', mcp: 'none', commands: 'read', account: 'none' },
    ...overrides
  }
}

function treeSnapshot(dir: string): Record<string, string> {
  const result: Record<string, string> = {}
  const visit = (current: string, prefix: string): void => {
    for (const name of readdirSync(current).sort()) {
      const full = join(current, name)
      const info = statSync(full)
      if (info.isDirectory()) visit(full, `${prefix}${name}/`)
      else result[`${prefix}${name}`] = readFileSync(full, 'utf8')
    }
  }
  visit(dir, '')
  return result
}

describe('local fleet probes with real git fixtures', () => {
  it('reads workspaces read-only, sanitizes remote credentials and keeps unknown facts unknown', async () => {
    const root = tempDir('scry-fleet-probes-')
    const repo = join(root, 'repo')
    mkdirSync(repo)
    git(repo, ['init'])
    git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/feature'])
    git(repo, ['remote', 'add', 'origin', 'https://user:secret@github.com/Acme/Scry.git'])

    const plain = join(root, 'plain')
    mkdirSync(plain)
    const missing = join(root, 'missing')

    const detached = join(root, 'detached')
    mkdirSync(join(detached, '.git'), { recursive: true })
    writeFileSync(join(detached, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:Acme/Detached.git\n')
    writeFileSync(join(detached, '.git', 'HEAD'), `${'a'.repeat(40)}\n`)

    const repoBefore = treeSnapshot(join(repo, '.git'))
    const detachedBefore = treeSnapshot(join(detached, '.git'))

    const metrics = sampleMetrics()
    const quotaCalls: string[] = []
    const probes = createFleetLocalProbes({
      name: 'Mac One',
      platform: 'darwin',
      metrics: () => metrics,
      activeRunIds: () => ['run-1'],
      workspacePaths: () => [repo, plain, missing, detached],
      providerDescriptors: async () => [
        descriptor({ id: 'claude', runtimeProvider: 'claude_sdk' }),
        descriptor({
          id: 'codex',
          runtimeProvider: 'codex_cli',
          health: { state: 'unknown', transport: 'app-server' }
        }),
        descriptor({ id: 'qoder', runtimeProvider: 'qoder_cli', available: false, unavailableReason: '未安装' }),
        descriptor({ id: 'rotom', runtimeProvider: 'pi_rpc' }),
        descriptor({
          id: 'pi',
          runtimeProvider: 'pi_rpc',
          health: { state: 'ready', transport: 'JSONL RPC subprocess' }
        })
      ],
      quota: async (providerId) => {
        quotaCalls.push(providerId)
        if (providerId === 'claude') {
          return {
            providerId: 'claude',
            status: 'available',
            source: 'fixture',
            observedAt: 1_000,
            windows: [{ label: 'session', remainingPercent: 0 }]
          }
        }
        if (providerId === 'codex') {
          return {
            providerId: 'codex',
            status: 'available',
            source: 'fixture',
            observedAt: 1_000,
            windows: [{ label: 'weekly', remainingPercent: 80 }]
          }
        }
        return null
      },
      providerModels: (providerId) => {
        if (providerId === 'claude') return ['claude-a', 'claude-b']
        if (providerId === 'pi') return ['pi-1']
        if (providerId === 'rotom') return ['rotom-1']
        return null
      }
    })

    const observation = await probes.observe()
    expect(observation.name).toBe('Mac One')
    expect(observation.platform).toBe('macos')
    expect(observation.metrics).toBe(metrics)
    expect(observation.activeRunIds).toEqual(['run-1'])

    const byPath = new Map(observation.workspaces.map((workspace) => [workspace.path, workspace]))
    expect(byPath.get(realpathSync(repo))).toMatchObject({
      repository: 'github.com/Acme/Scry',
      branch: 'feature',
      available: true
    })
    expect(byPath.get(realpathSync(plain))).toMatchObject({ repository: null, branch: null, available: true })
    expect(byPath.get(missing)).toMatchObject({ repository: null, branch: null, available: false })
    expect(byPath.get(realpathSync(detached))).toMatchObject({
      repository: 'github.com/Acme/Detached',
      branch: null,
      available: true
    })
    expect(JSON.stringify(observation)).not.toContain('secret')
    expect(JSON.stringify(observation)).not.toContain('user:')
    // The file-only git location reads must not touch config, HEAD, index or hooks.
    expect(treeSnapshot(join(repo, '.git'))).toEqual(repoBefore)
    expect(treeSnapshot(join(detached, '.git'))).toEqual(detachedBefore)

    const providers = new Map(observation.providers.map((provider) => [provider.providerId, provider]))
    // A provably exhausted quota downgrades a discovered provider to unavailable.
    expect(providers.get('claude')).toEqual({ providerId: 'claude', availability: 'unavailable', models: ['claude-a', 'claude-b'] })
    // A provider whose runtime health is not yet connected stays ready when discovery found its CLI.
    expect(providers.get('codex')).toEqual({ providerId: 'codex', availability: 'ready', models: null })
    expect(providers.get('qoder')).toEqual({ providerId: 'qoder', availability: 'unavailable', models: null })
    expect(providers.get('pi')).toEqual({ providerId: 'pi', availability: 'ready', models: ['pi-1'] })
    expect(providers.get('rotom')).toEqual({ providerId: 'rotom', availability: 'ready', models: ['rotom-1'] })
    // Missing descriptors are unknown; experimental providers disabled by env are unavailable.
    expect(providers.get('opencode')).toEqual({ providerId: 'opencode', availability: 'unknown', models: null })
    expect(providers.get('antigravity')).toEqual({ providerId: 'antigravity', availability: 'unavailable', models: null })
    expect(quotaCalls.sort()).toEqual(['claude', 'codex'])
  })

  it('feeds real workspace identity into machine selection with an available target path', async () => {
    const root = tempDir('scry-fleet-select-')
    const repo = join(root, 'repo')
    mkdirSync(repo)
    git(repo, ['init'])
    git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
    git(repo, ['remote', 'add', 'origin', 'git@github.com:Acme/Scry.git'])

    const probes = createFleetLocalProbes({
      name: 'Mac One',
      platform: 'linux',
      metrics: () => sampleMetrics(),
      activeRunIds: () => [],
      workspacePaths: () => [repo],
      providerDescriptors: async () => [
        descriptor({ id: 'codex', runtimeProvider: 'codex_cli' })
      ]
    })
    const transport: FleetMachineTransport = {
      localId: 'mac1',
      peers: () => [],
      call: async () => {
        throw new Error('no peers expected')
      }
    }
    const machines = createFleetMachines({ transport, local: probes, now: () => 2_000 })
    const plan = await machines.select({
      placement: { mode: 'auto' },
      workspace: { kind: 'git_repo', repository: 'https://user:secret@github.com/Acme/Scry.git', branch: 'main' },
      models: { preferred: { provider: 'codex', model: 'gpt-5-codex' }, fallbacks: [] }
    })
    expect(plan.selection).toMatchObject({ machineId: 'mac1', reason: 'auto' })
    expect(plan.path).toBe(realpathSync(repo))
    expect(plan.model).toEqual({ provider: 'codex', model: 'gpt-5-codex' })
    expect(plan.attempts).toEqual([
      { machineId: 'mac1', model: { provider: 'codex', model: 'gpt-5-codex' }, path: realpathSync(repo), reason: 'auto' }
    ])
    expect(plan.rejected).toEqual([])

    const { workspaces } = await machines.request({ op: 'machine.workspaces', machineId: 'mac1', limit: 10 })
    expect(workspaces).toEqual([
      { path: realpathSync(repo), repository: 'github.com/Acme/Scry', branch: 'main', available: true }
    ])
  })

  it('reports metrics failures as unknown availability and provider probe failures as unknown machines', async () => {
    const root = tempDir('scry-fleet-metrics-')
    const probes = createFleetLocalProbes({
      name: 'Mac One',
      platform: 'linux',
      metrics: () => {
        throw new Error('metrics unavailable')
      },
      activeRunIds: () => [],
      workspacePaths: () => [],
      providerDescriptors: async () => []
    })
    const observation = await probes.observe()
    expect(observation.metrics).toBeNull()
    const machines = createFleetMachines({
      transport: { localId: 'mac1', peers: () => [], call: async () => { throw new Error('unused') } },
      local: probes,
      now: () => 5_000
    })
    const { status } = await machines.request({ op: 'machine.status', machineId: 'mac1' })
    expect(status.availability).toBe('unknown')
    expect(status.lastSeenAt).toBe(5_000)

    const failing = createFleetLocalProbes({
      name: 'Mac One',
      platform: 'linux',
      metrics: () => sampleMetrics(),
      activeRunIds: () => {
        throw new Error('run registry unavailable')
      },
      workspacePaths: () => [root],
      providerDescriptors: async () => []
    })
    await expect(failing.observe()).rejects.toThrow('run registry unavailable')
  })
})

describe('quota and provider availability mapping', () => {
  const exhausted: AgentQuota = {
    providerId: 'claude',
    status: 'available',
    source: 'fixture',
    observedAt: 1,
    windows: [{ label: 'session', remainingPercent: 0 }]
  }
  const partial: AgentQuota = {
    providerId: 'claude',
    status: 'partial',
    source: 'fixture',
    observedAt: 1,
    windows: [{ label: 'session', remainingPercent: 0 }, { label: 'weekly', remaining: 10, unit: 'credits' }]
  }
  const unavailable: AgentQuota = { providerId: 'claude', status: 'unavailable', reason: '网络不可用' }

  it('only treats quota as exhausted when every observed window proves zero remaining', () => {
    expect(quotaProvablyExhausted(exhausted, 'claude')).toBe(true)
    expect(quotaProvablyExhausted(partial, 'claude')).toBe(false)
    expect(quotaProvablyExhausted(unavailable, 'claude')).toBe(false)
    expect(quotaProvablyExhausted({ ...exhausted, windows: [] }, 'claude')).toBe(false)
    expect(quotaProvablyExhausted(exhausted, 'codex')).toBe(false)
    expect(quotaProvablyExhausted(null, 'claude')).toBe(false)
  })

  it('maps descriptor and quota facts without inventing auth requirements', () => {
    expect(providerAvailabilityFromDescriptor(undefined, null)).toBe('unknown')
    expect(providerAvailabilityFromDescriptor(descriptor({ id: 'claude', runtimeProvider: 'claude_sdk', available: false }), null))
      .toBe('unavailable')
    expect(providerAvailabilityFromDescriptor(descriptor({
      id: 'claude',
      runtimeProvider: 'claude_sdk',
      health: { state: 'unavailable', transport: 'fixture' }
    }), null)).toBe('unavailable')
    expect(providerAvailabilityFromDescriptor(descriptor({
      id: 'codex',
      runtimeProvider: 'codex_cli',
      health: { state: 'unknown', transport: 'app-server' }
    }), null)).toBe('ready')
    expect(providerAvailabilityFromDescriptor(descriptor({ id: 'claude', runtimeProvider: 'claude_sdk' }), exhausted))
      .toBe('unavailable')
    expect(providerAvailabilityFromDescriptor(descriptor({ id: 'claude', runtimeProvider: 'claude_sdk' }), partial))
      .toBe('ready')
    expect(providerAvailabilityFromDescriptor(descriptor({ id: 'claude', runtimeProvider: 'claude_sdk' }), unavailable))
      .toBe('ready')
  })
})
