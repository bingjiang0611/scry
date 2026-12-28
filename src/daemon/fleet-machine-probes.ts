import { realpath, stat } from 'node:fs/promises'
import { QUOTA_PROVIDER_IDS, type AgentQuota, type QuotaProviderId, type QuotaWindow } from '../shared/agent-quota'
import { isExperimentalProviderEnabled } from '../shared/experimental-providers'
import { FLEET_PROVIDER_IDS, type MachineProviderAvailability } from '../shared/fleet'
import type { HostMetricsSnapshot } from '../shared/host-metrics'
import type { ProviderDescriptor, ProviderId } from '../shared/provider'
import {
  readGitRepositoryLocation,
  type GitRepositoryLocation
} from '../shared/turn-capture/git-repository-location'
import {
  machinePlatformForNode,
  normalizeFleetRepository,
  type FleetLocalMachineObservation,
  type FleetLocalMachineProbes,
  type FleetLocalProviderObservation,
  type FleetLocalWorkspaceObservation
} from './fleet-machine'

const WORKSPACE_GIT_DEADLINE_MS = 250
const WORKSPACE_READ_CONCURRENCY = 8

export interface FleetLocalProbeOptions {
  name: string
  platform: NodeJS.Platform
  /** Existing host metrics sampler read; failures are reported as an unknown snapshot. */
  metrics(): Promise<HostMetricsSnapshot | null> | HostMetricsSnapshot | null
  /** Run ids from the existing run registry (`activeStates()`), read-only. */
  activeRunIds(): readonly string[] | Promise<readonly string[]>
  /** Registered project directories (for example `workspace.knownProjectDirectories()`). */
  workspacePaths(): readonly string[] | Promise<readonly string[]>
  /** Existing provider discovery (`providerRegistry.describe()`), never a runtime start. */
  providerDescriptors(): Promise<readonly ProviderDescriptor[]>
  /** Optional provable account quota reader; only consulted for available providers. */
  quota?(providerId: QuotaProviderId): Promise<AgentQuota | null>
  /** Optional already-discovered model lists; null means not observed. */
  providerModels?(providerId: ProviderId): readonly string[] | null
  /** Read-only repository location override; defaults to file-only git config/HEAD reads. */
  readWorkspaceGit?(path: string): Promise<{ repository: string | null; branch: string | null } | null>
}

function hasWindowRemaining(window: QuotaWindow): boolean {
  if ('remainingPercent' in window && typeof window.remainingPercent === 'number') return window.remainingPercent > 0
  if ('remaining' in window && typeof window.remaining === 'number') return window.remaining > 0
  return true
}

/**
 * Only a quota result whose every observed window proves zero remaining is treatable as exhausted.
 * Unavailable quota reads, empty windows and partial windows never prove anything.
 */
export function quotaProvablyExhausted(
  quota: AgentQuota | null | undefined,
  providerId: ProviderId
): boolean {
  if (!quota || quota.providerId !== providerId) return false
  if (quota.status !== 'available' && quota.status !== 'partial') return false
  if (quota.windows.length === 0) return false
  return !quota.windows.some((window) => hasWindowRemaining(window))
}

/**
 * Maps existing discovery facts to the fleet provider availability. A missing descriptor stays
 * unknown; a descriptor without a path is unavailable; a provably exhausted quota is unavailable.
 * Discovery has no structured auth signal, so `auth_required` is never guessed from text.
 */
export function providerAvailabilityFromDescriptor(
  descriptor: ProviderDescriptor | undefined,
  quota: AgentQuota | null | undefined
): MachineProviderAvailability {
  if (!descriptor) return 'unknown'
  if (!descriptor.available) return 'unavailable'
  if (descriptor.health?.state === 'unavailable') return 'unavailable'
  if (quotaProvablyExhausted(quota, descriptor.id)) return 'unavailable'
  return 'ready'
}

async function defaultReadWorkspaceGit(
  path: string
): Promise<{ repository: string | null; branch: string | null } | null> {
  const evidence: GitRepositoryLocation = {}
  await readGitRepositoryLocation(path, Date.now() + WORKSPACE_GIT_DEADLINE_MS, true, (entry) => {
    Object.assign(evidence, entry)
  })
  return {
    repository: evidence.remote ? normalizeFleetRepository(evidence.remote) : null,
    branch: evidence.branch ?? null
  }
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let index = 0
  const runners = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    while (true) {
      const current = index
      index += 1
      if (current >= items.length) return
      results[current] = await worker(items[current])
    }
  })
  await Promise.all(runners)
  return results
}

async function observeWorkspaces(options: FleetLocalProbeOptions): Promise<FleetLocalWorkspaceObservation[]> {
  const rawPaths = await options.workspacePaths()
  const registered: string[] = []
  const seen = new Set<string>()
  for (const path of rawPaths) {
    if (typeof path !== 'string' || path.length === 0 || path.length > 1024 || path.includes('\0')) continue
    if (seen.has(path)) continue
    seen.add(path)
    registered.push(path)
  }
  const readGit = options.readWorkspaceGit ?? defaultReadWorkspaceGit
  const observed = await mapConcurrent(registered, WORKSPACE_READ_CONCURRENCY, async (registeredPath) => {
    let available = false
    let canonical = registeredPath
    try {
      const info = await stat(registeredPath)
      available = info.isDirectory()
      if (available) {
        try { canonical = await realpath(registeredPath) } catch { canonical = registeredPath }
      }
    } catch {
      available = false
    }
    if (!available) {
      return { path: canonical, repository: null, branch: null, available: false }
    }
    let git: { repository: string | null; branch: string | null } | null = null
    try {
      git = await readGit(canonical)
    } catch {
      git = null
    }
    return {
      path: canonical,
      repository: git?.repository ? normalizeFleetRepository(git.repository) : null,
      branch: git?.branch ?? null,
      available: true
    }
  })
  const byPath = new Map<string, FleetLocalWorkspaceObservation>()
  for (const workspace of observed) {
    if (!byPath.has(workspace.path)) byPath.set(workspace.path, workspace)
  }
  return [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

async function observeProviders(options: FleetLocalProbeOptions): Promise<FleetLocalProviderObservation[]> {
  const descriptors = await options.providerDescriptors()
  const byId = new Map<ProviderId, ProviderDescriptor>()
  for (const descriptor of descriptors) {
    if (descriptor && typeof descriptor.id === 'string') byId.set(descriptor.id, descriptor)
  }
  const result: FleetLocalProviderObservation[] = []
  for (const providerId of FLEET_PROVIDER_IDS) {
    if (!isExperimentalProviderEnabled(providerId)) {
      result.push({ providerId, availability: 'unavailable', models: null })
      continue
    }
    const descriptor = byId.get(providerId)
    if (!descriptor) {
      result.push({ providerId, availability: 'unknown', models: null })
      continue
    }
    let quota: AgentQuota | null = null
    const quotaProvider = QUOTA_PROVIDER_IDS.find((id) => id === providerId)
    if (options.quota && quotaProvider && descriptor.available) {
      try {
        quota = await options.quota(quotaProvider)
      } catch {
        quota = null
      }
    }
    let models: string[] | null = null
    try {
      const values = options.providerModels?.(providerId) ?? null
      models = values === null ? null : [...values]
    } catch {
      models = null
    }
    result.push({
      providerId,
      availability: providerAvailabilityFromDescriptor(descriptor, quota),
      models
    })
  }
  return result
}

async function readMetrics(options: FleetLocalProbeOptions): Promise<HostMetricsSnapshot | null> {
  try {
    return await options.metrics()
  } catch {
    return null
  }
}

/**
 * The real local probe set. Dependencies are the daemon's existing read-only sources:
 * HostMetricsSampler, the run registry, registered project roots, provider discovery and (when
 * supplied) a provable quota reader. No provider runtime or selected-context control is touched.
 */
export function createFleetLocalProbes(options: FleetLocalProbeOptions): FleetLocalMachineProbes {
  return {
    async observe(): Promise<FleetLocalMachineObservation> {
      const [metrics, activeRunIds, workspaces, providers] = await Promise.all([
        readMetrics(options),
        Promise.resolve().then(() => options.activeRunIds()),
        observeWorkspaces(options),
        observeProviders(options)
      ])
      return {
        name: options.name,
        platform: machinePlatformForNode(options.platform),
        metrics,
        activeRunIds,
        workspaces,
        providers
      }
    }
  }
}
