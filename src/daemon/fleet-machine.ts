import { HOST_METRICS_DANGER_PERCENT, type HostMetricsSnapshot } from '../shared/host-metrics'
import type { ProviderId } from '../shared/provider'
import {
  FLEET_PROVIDER_IDS,
  FLEET_SCHEDULE_LIST_DEFAULT_LIMIT,
  parseFleetRequest,
  type FleetMachineRejection,
  type FleetMachineRejectionReason,
  type FleetMachineSelection,
  type FleetMachineSelectionReason,
  type FleetModelChoice,
  type FleetModelPlan,
  type FleetRequest,
  type FleetResult,
  type MachineAvailability,
  type MachinePlatform,
  type MachineProviderAvailability,
  type MachineProviderStatus,
  type MachineStatus,
  type MachineSummary,
  type MachineWorkspace,
  type SchedulePlacement,
  type ScheduleWorkspace
} from '../shared/fleet'
import { isRepositoryRemote } from '../shared/turn-repository-location'
import { normalizeGitOrigin } from '../shared/turn-capture/git-repository-location'

/** How long one local observation is reused before the probes run again. */
export const FLEET_MACHINE_OBSERVATION_TTL_MS = 5_000

const PLATFORMS: readonly MachinePlatform[] = ['macos', 'linux', 'windows', 'unknown']
const AVAILABILITIES: readonly MachineAvailability[] = ['available', 'busy', 'offline', 'unauthorized', 'unknown']
const PROVIDER_AVAILABILITIES: readonly MachineProviderAvailability[] = ['ready', 'auth_required', 'unavailable', 'unknown']
const MAX_MACHINE_NAME = 200
const MAX_WORKSPACE_PATH = 1024
const MAX_BRANCH = 240
const MAX_MODEL = 200
const MAX_RUN_ID = 128
const MAX_MACHINE_ID = 128
const SAFE_CODE = /^[a-z][a-z0-9_.:-]{0,63}$/

const OFFLINE_ERROR_CODES = new Set([
  'offline',
  'fleet_peer_offline',
  'fleet_peer_closed',
  'fleet_connect_failed',
  'fleet_connect_timeout',
  'fleet_closed'
])
const UNAUTHORIZED_ERROR_CODES = new Set(['unauthorized', 'device_not_authorized'])
const UNPAIRED_ERROR_CODES = new Set(['unpaired', 'fleet_unknown_peer'])
const BUSY_ERROR_CODES = new Set(['busy', 'fleet_busy'])

export type FleetMachineRequest = Extract<FleetRequest, { op: `machine.${string}` }>

/** One paired daemon peer as exposed by the fleet transport. */
export interface FleetMachinePeerView {
  readonly id: string
  readonly label: string
  readonly online: boolean
}

/**
 * The narrow fleet transport seam this module needs. `call` carries a fleet request to the
 * peer's `handle(peerId, request)`; it never exposes local provider runtimes or filesystem.
 */
export interface FleetMachineTransport {
  readonly localId: string
  peers(): readonly FleetMachinePeerView[]
  call(peerId: string, request: unknown): Promise<unknown>
}

export interface FleetLocalWorkspaceObservation {
  path: string
  repository: string | null
  branch: string | null
  available: boolean
}

export interface FleetLocalProviderObservation {
  providerId: ProviderId
  availability: MachineProviderAvailability
  models: readonly string[] | null
}

/** Read-only facts the local probes observed on this machine. */
export interface FleetLocalMachineObservation {
  name: string
  platform: MachinePlatform
  /** Existing host metrics snapshot; null when the metrics probe could not run. */
  metrics: HostMetricsSnapshot | null
  activeRunIds: readonly string[]
  workspaces: readonly FleetLocalWorkspaceObservation[]
  providers: readonly FleetLocalProviderObservation[]
}

export interface FleetLocalMachineProbes {
  observe(): Promise<FleetLocalMachineObservation>
}

export interface FleetMachinesOptions {
  transport: FleetMachineTransport
  local: FleetLocalMachineProbes
  now?: () => number
  observationTtlMs?: number
}

/** One ordered machine/model attempt a scheduler may start; `path` is an available workspace on that machine. */
export interface FleetTargetAttempt {
  machineId: string
  model: FleetModelChoice | null
  path: string | null
  reason: FleetMachineSelectionReason
}

export interface FleetSelectionPlan {
  selection: FleetMachineSelection | null
  rejected: FleetMachineRejection[]
  /** Available workspace path on the selected machine, resolved from the machine's own observation. */
  path: string | null
  /** Model of the first attempt, or null when the request supplied no model plan. */
  model: FleetModelChoice | null
  /**
   * Deterministic order: one model across candidate machines first, then fallback models in order.
   * Empty when no machine can serve the request.
   */
  attempts: FleetTargetAttempt[]
}

export interface FleetMachinePlanInput {
  placement: SchedulePlacement
  workspace?: ScheduleWorkspace
  models?: FleetModelPlan
  /** Machines the caller already ruled out (for example rotation); omitted from candidates and rejections. */
  excludeMachineIds?: readonly string[]
  /** Timestamp recorded on `selection.selectedAt`; defaults to the injected clock. */
  atMs?: number
}

export interface FleetMachines {
  /** Machine operations for the local FleetPort/router. */
  request<R extends FleetMachineRequest>(request: R): Promise<FleetResult<R>>
  /** Server side for the fleet transport inbound seam: local machine only, never recursive. */
  handle(peerId: string, request: unknown): Promise<unknown>
  /**
   * Scheduler-facing decision (matches the scheduler `FleetSchedulerMachines.select` port):
   * `selection`/`rejected` in contract shape plus ordered attempts, the chosen model and the
   * selected machine's resolved available path.
   */
  select(input: FleetMachinePlanInput): Promise<FleetSelectionPlan>
}

export class FleetMachineError extends Error {
  readonly code: string

  constructor(code: string, message?: string) {
    super(message ?? code)
    this.name = 'FleetMachineError'
    this.code = code
  }
}

function fleetError(code: string, message?: string): FleetMachineError {
  return new FleetMachineError(code, message)
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function machinePlatformForNode(platform: NodeJS.Platform): MachinePlatform {
  return platform === 'darwin' ? 'macos' : platform === 'linux' ? 'linux' : platform === 'win32' ? 'windows' : 'unknown'
}

/**
 * Same-repository identity: userinfo is dropped and SSH/HTTPS forms collapse to `host/path`.
 * Already-normalized `host/path` values are kept; anything unparsable is not guessed.
 */
export function normalizeFleetRepository(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length === 0) return null
  const origin = normalizeGitOrigin(trimmed)
  if (origin) return origin
  const canonical = trimmed.replace(/\/+$/, '').replace(/\.git$/i, '')
  return isRepositoryRemote(canonical) ? canonical : null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function boundedText(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || value.includes('\0')) return null
  return value
}

function isEpoch(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function normalizeWorkspacePath(path: string): string {
  const trimmed = path.trim()
  if (trimmed.length <= 1) return trimmed
  return trimmed.replace(/[\\/]+$/, '')
}

function normalizeWorkspaceEntry(value: unknown): MachineWorkspace | null {
  const record = asRecord(value)
  if (!record) return null
  const path = boundedText(record.path, MAX_WORKSPACE_PATH)
  if (path === null) return null
  if (typeof record.available !== 'boolean') return null
  let repository: string | null
  if (record.repository === null) repository = null
  else if (typeof record.repository === 'string') repository = normalizeFleetRepository(record.repository)
  else return null
  let branch: string | null
  if (record.branch === null) branch = null
  else if (typeof record.branch === 'string') {
    branch = boundedText(record.branch, MAX_BRANCH)
    if (branch === null) return null
  } else return null
  return { path, repository, branch, available: record.available }
}

function sortWorkspaces(list: readonly MachineWorkspace[]): MachineWorkspace[] {
  return [...list].sort((a, b) => compareText(a.path, b.path))
}

function normalizeWorkspaces(value: unknown): MachineWorkspace[] | null {
  if (!Array.isArray(value)) return null
  const byPath = new Map<string, MachineWorkspace>()
  for (const item of value) {
    const workspace = normalizeWorkspaceEntry(item)
    if (!workspace) return null
    const key = normalizeWorkspacePath(workspace.path)
    if (!byPath.has(key)) byPath.set(key, workspace)
  }
  return sortWorkspaces([...byPath.values()])
}

function normalizeProviderAvailability(value: unknown): MachineProviderAvailability | null {
  return typeof value === 'string' && PROVIDER_AVAILABILITIES.includes(value as MachineProviderAvailability)
    ? value as MachineProviderAvailability
    : null
}

function normalizeProviderEntry(value: unknown): MachineProviderStatus | null {
  const record = asRecord(value)
  if (!record) return null
  const providerId = record.providerId
  if (typeof providerId !== 'string' || !(FLEET_PROVIDER_IDS as readonly string[]).includes(providerId)) return null
  const availability = normalizeProviderAvailability(record.availability)
  if (!availability) return null
  let models: string[] | null
  if (record.models === null) models = null
  else if (Array.isArray(record.models)) {
    const list: string[] = []
    for (const model of record.models) {
      const name = boundedText(model, MAX_MODEL)
      if (name === null) return null
      if (!list.includes(name)) list.push(name)
    }
    models = list
  } else return null
  return { providerId: providerId as ProviderId, availability, models }
}

/** Missing providers stay `unknown`: no discovery result is not "not installed". */
function normalizeProviders(value: unknown): MachineProviderStatus[] | null {
  if (!Array.isArray(value)) return null
  const byId = new Map<ProviderId, MachineProviderStatus>()
  for (const item of value) {
    const provider = normalizeProviderEntry(item)
    if (!provider) return null
    if (byId.has(provider.providerId)) return null
    byId.set(provider.providerId, provider)
  }
  return FLEET_PROVIDER_IDS.map((id) => byId.get(id) ?? {
    providerId: id,
    availability: 'unknown' as const,
    models: null
  })
}

function normalizeActiveRunIds(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const ids = new Set<string>()
  for (const item of value) {
    const runId = boundedText(item, MAX_RUN_ID)
    if (runId === null) return null
    ids.add(runId)
  }
  return [...ids].sort(compareText)
}

function cloneWorkspace(workspace: MachineWorkspace): MachineWorkspace {
  return { ...workspace }
}

function cloneProvider(provider: MachineProviderStatus): MachineProviderStatus {
  return {
    providerId: provider.providerId,
    availability: provider.availability,
    models: provider.models === null ? null : [...provider.models]
  }
}

function cloneStatus(status: MachineStatus): MachineStatus {
  return {
    ...status,
    providers: status.providers.map(cloneProvider),
    workspaces: status.workspaces.map(cloneWorkspace),
    activeRunIds: [...status.activeRunIds]
  }
}

function errorCode(error: unknown): string | null {
  if (typeof error === 'string') return SAFE_CODE.test(error) ? error : null
  if (!error || typeof error !== 'object') return null
  const code = (error as { code?: unknown }).code
  if (typeof code === 'string' && code.length > 0) return code
  const message = (error as { message?: unknown }).message
  return typeof message === 'string' && SAFE_CODE.test(message) ? message : null
}

/** Transport and peer errors collapse to the contract's explicit rejection reasons. */
export function rejectionReasonFromError(error: unknown): FleetMachineRejectionReason {
  const code = errorCode(error)
  if (code && UNAUTHORIZED_ERROR_CODES.has(code)) return 'unauthorized'
  if (code && UNPAIRED_ERROR_CODES.has(code)) return 'unpaired'
  if (code && OFFLINE_ERROR_CODES.has(code)) return 'offline'
  if (code && BUSY_ERROR_CODES.has(code)) return 'busy'
  if (code === 'workspace_missing') return 'workspace_missing'
  return 'unknown'
}

function availabilityFromReason(reason: FleetMachineRejectionReason): MachineAvailability {
  switch (reason) {
    case 'offline': return 'offline'
    case 'busy': return 'busy'
    case 'unauthorized': return 'unauthorized'
    default: return 'unknown'
  }
}

/**
 * A snapshot is saturated when the host sampler proves it: high memory pressure or CPU at the
 * existing danger threshold. Unknown metric fields are not saturation evidence, while a missing
 * metrics snapshot makes availability unknown instead of claiming the machine is free.
 */
function localMachineAvailability(metrics: HostMetricsSnapshot | null): MachineAvailability {
  if (metrics === null) return 'unknown'
  if (metrics.memory.pressure === 'high') return 'busy'
  const cpu = metrics.cpu.percent
  if (typeof cpu === 'number' && Number.isFinite(cpu) && cpu >= HOST_METRICS_DANGER_PERCENT) return 'busy'
  return 'available'
}

interface LocalSnapshot {
  observed: boolean
  observedAt: number
  name: string
  platform: MachinePlatform
  availability: MachineAvailability
  activeRunIds: string[]
  workspaces: MachineWorkspace[]
  providers: MachineProviderStatus[]
}

function normalizeLocalObservation(
  observation: FleetLocalMachineObservation,
  localId: string,
  observedAt: number
): LocalSnapshot {
  const name = boundedText(observation.name, MAX_MACHINE_NAME) ?? localId
  const platform = PLATFORMS.includes(observation.platform) ? observation.platform : 'unknown'
  const workspaces = normalizeWorkspaces(observation.workspaces)
  if (!workspaces) throw new Error('invalid_local_workspaces')
  const providers = normalizeProviders(observation.providers)
  if (!providers) throw new Error('invalid_local_providers')
  const activeRunIds = normalizeActiveRunIds(observation.activeRunIds)
  if (!activeRunIds) throw new Error('invalid_local_active_runs')
  return {
    observed: true,
    observedAt,
    name,
    platform,
    availability: localMachineAvailability(observation.metrics),
    activeRunIds,
    workspaces,
    providers
  }
}

function failedLocalSnapshot(localId: string, observedAt: number): LocalSnapshot {
  return {
    observed: false,
    observedAt,
    name: localId,
    platform: 'unknown',
    availability: 'unknown',
    activeRunIds: [],
    workspaces: [],
    providers: FLEET_PROVIDER_IDS.map((providerId) => ({
      providerId,
      availability: 'unknown' as const,
      models: null
    }))
  }
}

function parseWorkspacesResponse(
  raw: unknown,
  limit: number
): { workspaces: MachineWorkspace[]; observedAt: number } | null {
  const record = asRecord(raw)
  if (!record || !isEpoch(record.observedAt)) return null
  const workspaces = normalizeWorkspaces(record.workspaces)
  if (!workspaces) return null
  return { workspaces: workspaces.slice(0, limit).map(cloneWorkspace), observedAt: record.observedAt }
}

function parseProvidersResponse(
  raw: unknown
): { providers: MachineProviderStatus[]; observedAt: number } | null {
  const record = asRecord(raw)
  if (!record || !isEpoch(record.observedAt)) return null
  const providers = normalizeProviders(record.providers)
  if (!providers) return null
  return { providers, observedAt: record.observedAt }
}

function parseRemoteStatus(raw: unknown, expectedId: string): MachineStatus | null {
  const record = asRecord(raw)
  const status = record ? asRecord(record.status) : null
  if (!status || status.id !== expectedId) return null
  const name = boundedText(status.name, MAX_MACHINE_NAME)
  if (name === null) return null
  if (typeof status.platform !== 'string' || !PLATFORMS.includes(status.platform as MachinePlatform)) return null
  if (typeof status.availability !== 'string' || !AVAILABILITIES.includes(status.availability as MachineAvailability)) return null
  if (typeof status.paired !== 'boolean') return null
  if (status.lastSeenAt !== null && !isEpoch(status.lastSeenAt)) return null
  if (!isEpoch(status.observedAt)) return null
  const providers = normalizeProviders(status.providers)
  const workspaces = normalizeWorkspaces(status.workspaces)
  const activeRunIds = normalizeActiveRunIds(status.activeRunIds)
  if (!providers || !workspaces || !activeRunIds) return null
  return {
    id: expectedId,
    name,
    platform: status.platform as MachinePlatform,
    availability: status.availability as MachineAvailability,
    paired: status.paired,
    lastSeenAt: status.lastSeenAt as number | null,
    providers,
    workspaces,
    activeRunIds,
    observedAt: status.observedAt as number
  }
}

function machineRejectionFromStatus(status: MachineStatus): FleetMachineRejectionReason | null {
  if (!status.paired) return 'unpaired'
  switch (status.availability) {
    case 'available': return null
    case 'busy': return 'busy'
    case 'offline': return 'offline'
    case 'unauthorized': return 'unauthorized'
    default: return 'unknown'
  }
}

function workspaceMatch(
  workspace: MachineWorkspace
): ResolvedWorkspace {
  return { path: workspace.path, repository: workspace.repository, branch: workspace.branch }
}

interface ResolvedWorkspace {
  path: string
  repository: string | null
  branch: string | null
}

function findMappedWorkspace(
  status: MachineStatus,
  mappedPath: string,
  branch: string | undefined
): { match: ResolvedWorkspace } | { missing: true } {
  const target = normalizeWorkspacePath(mappedPath)
  const candidates = status.workspaces.filter((workspace) =>
    workspace.available &&
    normalizeWorkspacePath(workspace.path) === target &&
    (branch === undefined || workspace.branch === branch)
  )
  if (candidates.length === 0) return { missing: true }
  return { match: workspaceMatch(candidates[0]) }
}

/**
 * Resolves the workspace on one machine. Manual path mappings win over repository discovery;
 * every accepted path must be an available workspace registered on that machine.
 */
function resolveWorkspace(
  workspace: ScheduleWorkspace | undefined,
  machineId: string,
  status: MachineStatus
): { match: ResolvedWorkspace | null } | { missing: true } {
  if (!workspace) return { match: null }
  if (workspace.kind === 'machine_paths') {
    const mapped = workspace.paths[machineId]
    if (mapped === undefined) return { missing: true }
    return findMappedWorkspace(status, mapped, workspace.branch)
  }
  const mapped = workspace.paths?.[machineId]
  if (mapped !== undefined) return findMappedWorkspace(status, mapped, workspace.branch)
  const repository = normalizeFleetRepository(workspace.repository)
  if (repository === null) return { missing: true }
  const candidates = status.workspaces.filter((candidate) =>
    candidate.available &&
    candidate.repository !== null &&
    normalizeFleetRepository(candidate.repository) === repository &&
    (workspace.branch === undefined || candidate.branch === workspace.branch)
  )
  if (candidates.length === 0) return { missing: true }
  const sorted = sortWorkspaces(candidates)
  return { match: workspaceMatch(sorted[0]) }
}

function providerSupportsChoice(status: MachineStatus, choice: FleetModelChoice): boolean {
  const provider = status.providers.find((entry) => entry.providerId === choice.provider)
  if (!provider || provider.availability !== 'ready') return false
  // `models: null` means the model list was never observed. A ready provider stays attemptable,
  // but known lists are enforced instead of pretending an unknown model is advertised.
  return provider.models === null || provider.models.includes(choice.model)
}

function providerRejectionReason(status: MachineStatus, choices: readonly FleetModelChoice[]): FleetMachineRejectionReason {
  const providers = choices.map((choice) => status.providers.find((entry) => entry.providerId === choice.provider))
  if (providers.some((entry) => entry?.availability === 'auth_required')) return 'unauthorized'
  // The contract has no provider/model reason; auth is explicit, everything else stays `unknown`
  // rather than claiming the machine can run a model it does not advertise.
  return 'unknown'
}

function dedupeChoices(choices: readonly FleetModelChoice[]): FleetModelChoice[] {
  const seen = new Set<string>()
  const result: FleetModelChoice[] = []
  for (const choice of choices) {
    const key = `${choice.provider}\0${choice.model}\0${choice.effort ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(choice)
  }
  return result
}

interface MachineRecord {
  id: string
  paired: boolean
  status: MachineStatus | null
  rejection: FleetMachineRejectionReason | null
}

interface EligibleMachine {
  status: MachineStatus
  path: string | null
}

/**
 * Local machine state, machine/workspace selection, model plan ordering and peer probing for the
 * fleet machine contract. Local facts come from injected read-only probes (wire with
 * `createFleetLocalProbes` from `fleet-machine-probes.ts`); remote facts come only through the
 * fleet transport's `call` (never a provider runtime, never a transitive peer call).
 */
export function createFleetMachines(options: FleetMachinesOptions): FleetMachines {
  const transport = options.transport
  const localId = transport.localId
  const now = options.now ?? (() => Date.now())
  const ttlMs = Math.max(0, options.observationTtlMs ?? FLEET_MACHINE_OBSERVATION_TTL_MS)
  let cachedLocal: LocalSnapshot | undefined
  let pendingLocal: Promise<LocalSnapshot> | undefined
  let localRequestSeq = 0

  async function queryLocal(): Promise<{ snapshot: LocalSnapshot; cacheable: boolean }> {
    try {
      const observation = await options.local.observe()
      return { snapshot: normalizeLocalObservation(observation, localId, now()), cacheable: true }
    } catch {
      return { snapshot: failedLocalSnapshot(localId, now()), cacheable: false }
    }
  }

  async function localSnapshot(refresh = false): Promise<LocalSnapshot> {
    if (!refresh && cachedLocal && now() - cachedLocal.observedAt < ttlMs) return cachedLocal
    if (!refresh && pendingLocal) return pendingLocal
    const generation = ++localRequestSeq
    const request = queryLocal().then((result) => {
      if (result.cacheable && generation === localRequestSeq) cachedLocal = result.snapshot
      return result.snapshot
    }).finally(() => {
      if (pendingLocal === request) pendingLocal = undefined
    })
    pendingLocal = request
    return request
  }

  function localStatus(snapshot: LocalSnapshot): MachineStatus {
    return {
      id: localId,
      name: snapshot.name,
      platform: snapshot.platform,
      availability: snapshot.availability,
      paired: true,
      lastSeenAt: snapshot.observed ? snapshot.observedAt : null,
      providers: snapshot.providers.map(cloneProvider),
      workspaces: snapshot.workspaces.map(cloneWorkspace),
      activeRunIds: [...snapshot.activeRunIds],
      observedAt: snapshot.observedAt
    }
  }

  function peerViews(): FleetMachinePeerView[] {
    const seen = new Set<string>()
    const list: FleetMachinePeerView[] = []
    for (const peer of transport.peers()) {
      if (!peer || typeof peer.id !== 'string' || peer.id.length === 0 || peer.id.length > MAX_MACHINE_ID) continue
      if (peer.id === localId || seen.has(peer.id)) continue
      seen.add(peer.id)
      const label = boundedText(peer.label, MAX_MACHINE_NAME) ?? peer.id
      list.push({ id: peer.id, label, online: peer.online === true })
    }
    return list.sort((a, b) => compareText(a.id, b.id))
  }

  function findPeer(machineId: string): FleetMachinePeerView | undefined {
    return peerViews().find((peer) => peer.id === machineId)
  }

  async function readPeerStatus(
    peer: FleetMachinePeerView
  ): Promise<{ status: MachineStatus | null; reason: FleetMachineRejectionReason | null }> {
    if (!peer.online) return { status: null, reason: 'offline' }
    let raw: unknown
    try {
      raw = await transport.call(peer.id, { op: 'machine.status', machineId: peer.id })
    } catch (error) {
      return { status: null, reason: rejectionReasonFromError(error) }
    }
    const status = parseRemoteStatus(raw, peer.id)
    if (!status) return { status: null, reason: 'unknown' }
    if (!status.paired) return { status, reason: 'unpaired' }
    return { status, reason: null }
  }

  function placeholderPeerStatus(
    peer: FleetMachinePeerView,
    reason: FleetMachineRejectionReason,
    observedAt: number
  ): MachineStatus {
    return {
      id: peer.id,
      name: peer.label,
      platform: 'unknown',
      availability: availabilityFromReason(reason),
      paired: reason !== 'unpaired',
      lastSeenAt: null,
      providers: [],
      workspaces: [],
      activeRunIds: [],
      observedAt
    }
  }

  function summaryFromLocal(snapshot: LocalSnapshot): MachineSummary {
    return {
      id: localId,
      name: snapshot.name,
      platform: snapshot.platform,
      availability: snapshot.availability,
      paired: true,
      lastSeenAt: snapshot.observed ? snapshot.observedAt : null
    }
  }

  function summaryFromPeer(
    peer: FleetMachinePeerView,
    status: MachineStatus,
    reason: FleetMachineRejectionReason | null,
    seenAt: number
  ): MachineSummary {
    const paired = status.paired && reason !== 'unpaired'
    const availability = !paired && status.availability === 'available' ? 'unknown' : status.availability
    return {
      id: peer.id,
      name: status.name,
      platform: status.platform,
      availability,
      paired,
      lastSeenAt: seenAt
    }
  }

  async function listMachines(): Promise<{ machines: MachineSummary[] }> {
    const [local, peers] = await Promise.all([
      localSnapshot(false),
      Promise.all(peerViews().map(async (peer) => {
        if (!peer.online) return { peer, result: { status: null, reason: 'offline' as const } }
        return { peer, result: await readPeerStatus(peer) }
      }))
    ])
    const seenAt = now()
    const machines: MachineSummary[] = [summaryFromLocal(local)]
    for (const { peer, result } of peers) {
      if (!result.status) {
        const reason = result.reason ?? 'unknown'
        machines.push({
          id: peer.id,
          name: peer.label,
          platform: 'unknown',
          availability: availabilityFromReason(reason),
          paired: reason !== 'unpaired',
          lastSeenAt: null
        })
        continue
      }
      machines.push(summaryFromPeer(peer, result.status, result.reason, seenAt))
    }
    return { machines }
  }

  async function statusFor(machineId: string): Promise<{ status: MachineStatus }> {
    if (machineId === localId) return { status: localStatus(await localSnapshot(false)) }
    const peer = findPeer(machineId)
    if (!peer) throw fleetError('unpaired', 'unknown machine')
    if (!peer.online) return { status: placeholderPeerStatus(peer, 'offline', now()) }
    const result = await readPeerStatus(peer)
    if (result.status) {
      const status = cloneStatus(result.status)
      if (!status.paired && status.availability === 'available') status.availability = 'unknown'
      return { status }
    }
    return { status: placeholderPeerStatus(peer, result.reason ?? 'unknown', now()) }
  }

  async function workspacesFor(
    request: Extract<FleetMachineRequest, { op: 'machine.workspaces' }>
  ): Promise<{ workspaces: MachineWorkspace[]; observedAt: number }> {
    const limit = request.limit ?? FLEET_SCHEDULE_LIST_DEFAULT_LIMIT
    if (request.machineId === localId) {
      const snapshot = await localSnapshot(request.refresh === true)
      if (!snapshot.observed) throw fleetError('unknown', 'local machine observation failed')
      return { workspaces: snapshot.workspaces.slice(0, limit).map(cloneWorkspace), observedAt: snapshot.observedAt }
    }
    const peer = findPeer(request.machineId)
    if (!peer) throw fleetError('unpaired', 'unknown machine')
    if (!peer.online) throw fleetError('offline', 'machine is offline')
    let raw: unknown
    try {
      raw = await transport.call(peer.id, {
        op: 'machine.workspaces',
        machineId: peer.id,
        ...(request.refresh === undefined ? {} : { refresh: request.refresh }),
        limit
      })
    } catch (error) {
      throw fleetError(rejectionReasonFromError(error))
    }
    const parsed = parseWorkspacesResponse(raw, limit)
    if (!parsed) throw fleetError('unknown', 'invalid machine.workspaces response')
    return parsed
  }

  async function providersFor(
    request: Extract<FleetMachineRequest, { op: 'machine.providers' }>
  ): Promise<{ providers: MachineProviderStatus[]; observedAt: number }> {
    if (request.machineId === localId) {
      const snapshot = await localSnapshot(request.refresh === true)
      if (!snapshot.observed) throw fleetError('unknown', 'local machine observation failed')
      return { providers: snapshot.providers.map(cloneProvider), observedAt: snapshot.observedAt }
    }
    const peer = findPeer(request.machineId)
    if (!peer) throw fleetError('unpaired', 'unknown machine')
    if (!peer.online) throw fleetError('offline', 'machine is offline')
    let raw: unknown
    try {
      raw = await transport.call(peer.id, {
        op: 'machine.providers',
        machineId: peer.id,
        ...(request.refresh === undefined ? {} : { refresh: request.refresh })
      })
    } catch (error) {
      throw fleetError(rejectionReasonFromError(error))
    }
    const parsed = parseProvidersResponse(raw)
    if (!parsed) throw fleetError('unknown', 'invalid machine.providers response')
    return parsed
  }

  async function collectRecords(extraIds: readonly string[]): Promise<MachineRecord[]> {
    const peers = peerViews()
    const peerIds = new Set(peers.map((peer) => peer.id))
    const [local, peerResults] = await Promise.all([
      localSnapshot(false),
      Promise.all(peers.map(async (peer) => ({ peer, result: await readPeerStatus(peer) })))
    ])
    const localMachine = localStatus(local)
    const records: MachineRecord[] = [{
      id: localId,
      paired: true,
      status: localMachine,
      rejection: machineRejectionFromStatus(localMachine)
    }]
    for (const { peer, result } of peerResults) {
      if (!result.status) {
        records.push({
          id: peer.id,
          paired: result.reason !== 'unpaired',
          status: null,
          rejection: result.reason ?? 'unknown'
        })
        continue
      }
      records.push({
        id: peer.id,
        paired: result.status.paired,
        status: result.status,
        rejection: machineRejectionFromStatus(result.status) ?? (result.reason === 'unpaired' ? 'unpaired' : null)
      })
    }
    for (const id of extraIds) {
      if (id === localId || peerIds.has(id)) continue
      records.push({ id, paired: false, status: null, rejection: 'unpaired' })
    }
    return records
  }

  function orderedEligibleIds(
    eligible: ReadonlyMap<string, EligibleMachine>,
    placement: SchedulePlacement
  ): string[] {
    const all = [...eligible.keys()]
    const byLoad = (a: string, b: string): number => {
      const left = eligible.get(a)!.status.activeRunIds.length
      const right = eligible.get(b)!.status.activeRunIds.length
      return left - right || compareText(a, b)
    }
    if (placement.mode === 'auto') return all.sort(byLoad)
    const listed = placement.machineIds.filter((id) => eligible.has(id))
    const listedSet = new Set(listed)
    const rest = all.filter((id) => !listedSet.has(id)).sort(byLoad)
    return placement.mode === 'prefer' ? [...listed, ...rest] : listed
  }

  function selectionReason(placement: SchedulePlacement, machineId: string): FleetMachineSelectionReason {
    if (placement.mode === 'auto') return 'auto'
    if (placement.mode === 'prefer') return placement.machineIds.includes(machineId) ? 'preferred' : 'fallback'
    return 'manual'
  }

  async function computePlan(
    request: Extract<FleetRequest, { op: 'machine.select' }>,
    options: { excludeMachineIds?: readonly string[]; atMs?: number } = {}
  ): Promise<FleetSelectionPlan> {
    const placement = request.placement
    const workspace = request.workspace
    const excluded = new Set(options.excludeMachineIds ?? [])
    const extraIds = (placement.mode === 'auto' ? [] : placement.machineIds).filter((id) => !excluded.has(id))
    const records = await collectRecords(extraIds)
    const rejected: FleetMachineRejection[] = []
    const eligible = new Map<string, EligibleMachine>()

    for (const record of records) {
      if (excluded.has(record.id)) continue
      if (record.rejection) {
        rejected.push({ machineId: record.id, reason: record.rejection })
        continue
      }
      const status = record.status
      if (!status) {
        rejected.push({ machineId: record.id, reason: 'unknown' })
        continue
      }
      if (workspace) {
        const resolved = resolveWorkspace(workspace, record.id, status)
        if ('missing' in resolved) {
          rejected.push({ machineId: record.id, reason: 'workspace_missing' })
          continue
        }
        eligible.set(record.id, { status, path: resolved.match?.path ?? null })
      } else {
        eligible.set(record.id, { status, path: null })
      }
    }

    const choices = request.models
      ? dedupeChoices([request.models.preferred, ...request.models.fallbacks])
      : []
    const ordered = orderedEligibleIds(eligible, placement)
    const attempts: FleetTargetAttempt[] = []
    const attempted = new Set<string>()
    if (choices.length === 0) {
      for (const id of ordered) {
        const machine = eligible.get(id)!
        attempts.push({
          machineId: id,
          model: null,
          path: machine.path,
          reason: selectionReason(placement, id)
        })
        attempted.add(id)
      }
    } else {
      // Same model across machines first; only then the next fallback model in plan order.
      for (const choice of choices) {
        for (const id of ordered) {
          const machine = eligible.get(id)!
          if (!providerSupportsChoice(machine.status, choice)) continue
          attempts.push({
            machineId: id,
            model: choice,
            path: machine.path,
            reason: selectionReason(placement, id)
          })
          attempted.add(id)
        }
      }
      for (const id of ordered) {
        if (attempted.has(id)) continue
        const machine = eligible.get(id)!
        rejected.push({ machineId: id, reason: providerRejectionReason(machine.status, choices) })
      }
    }

    const first = attempts[0]
    const candidates: string[] = []
    for (const attempt of attempts) {
      if (!candidates.includes(attempt.machineId)) candidates.push(attempt.machineId)
    }
    const selection: FleetMachineSelection | null = first
      ? {
          machineId: first.machineId,
          reason: first.reason,
          placementMode: placement.mode,
          candidates,
          selectedAt: options.atMs ?? now()
        }
      : null
    return {
      selection,
      rejected: rejected.sort((a, b) => compareText(a.machineId, b.machineId)),
      path: first?.path ?? null,
      model: first?.model ?? null,
      attempts
    }
  }

  function parseMachineRequest(value: unknown): FleetMachineRequest {
    let parsed: FleetRequest
    try {
      parsed = parseFleetRequest(value)
    } catch (error) {
      throw fleetError('invalid_request', error instanceof Error ? error.message : 'invalid machine request')
    }
    if (!parsed.op.startsWith('machine.')) throw fleetError('machine_op_not_allowed', 'only machine.* requests are supported')
    return parsed as FleetMachineRequest
  }

  async function dispatch(request: FleetMachineRequest): Promise<unknown> {
    switch (request.op) {
      case 'machine.list': return listMachines()
      case 'machine.status': return statusFor(request.machineId)
      case 'machine.workspaces': return workspacesFor(request)
      case 'machine.providers': return providersFor(request)
      case 'machine.select': {
        const plan = await computePlan(request)
        return { selection: plan.selection, rejected: plan.rejected }
      }
    }
  }

  async function handle(peerId: string, request: unknown): Promise<unknown> {
    const peer = boundedText(peerId, MAX_MACHINE_ID)
    if (peer === null) throw fleetError('machine_unknown_peer', 'invalid peer id')
    if (peer !== localId && !peerViews().some((view) => view.id === peer)) {
      throw fleetError('machine_unknown_peer', 'peer is not paired')
    }
    const parsed = parseMachineRequest(request)
    switch (parsed.op) {
      case 'machine.list':
      case 'machine.select':
        // A peer endpoint answers for itself only; fleet-wide reads would recurse into other peers.
        throw fleetError('machine_fleet_op_not_local', 'fleet-wide machine operations are not served by a peer endpoint')
      case 'machine.status':
      case 'machine.workspaces':
      case 'machine.providers':
        if (parsed.machineId !== localId) {
          throw fleetError('machine_local_only', 'a peer endpoint only serves its local machine')
        }
        break
    }
    // Every branch below reads local probes only; `transport.call` is never reached from a handler.
    switch (parsed.op) {
      case 'machine.status': return { status: localStatus(await localSnapshot(false)) }
      case 'machine.workspaces': return workspacesFor(parsed)
      case 'machine.providers': return providersFor(parsed)
      default: throw fleetError('machine_op_not_allowed', 'only machine.* requests are supported')
    }
  }

  async function select(input: FleetMachinePlanInput): Promise<FleetSelectionPlan> {
    const parsed = parseFleetRequest({
      op: 'machine.select',
      placement: input.placement,
      ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
      ...(input.models === undefined ? {} : { models: input.models })
    })
    if (parsed.op !== 'machine.select') throw fleetError('invalid_request', 'expected machine.select')
    const excludeMachineIds = input.excludeMachineIds?.map((id) => {
      const text = boundedText(id, MAX_MACHINE_ID)
      if (text === null) throw fleetError('invalid_request', 'invalid excluded machine id')
      return text
    })
    const atMs = input.atMs !== undefined && isEpoch(input.atMs) ? input.atMs : undefined
    return computePlan(parsed, { excludeMachineIds, atMs })
  }

  const request = (async (value: unknown) => {
    const parsed = parseMachineRequest(value)
    return dispatch(parsed)
  }) as FleetMachines['request']

  return { request, handle, select }
}
