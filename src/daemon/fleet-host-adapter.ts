import { createRequire } from 'node:module'
import { chmodSync, existsSync, mkdirSync, realpathSync } from 'node:fs'
import { hostname } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import type Database from 'better-sqlite3'
import type { AgentQuota, QuotaProviderId } from '../shared/agent-quota'
import type { FleetNotification } from '../shared/fleet'
import type { HostMetricsSnapshot } from '../shared/host-metrics'
import { isProviderId, type ProviderDescriptor, type ProviderId } from '../shared/provider'
import { isAgentPermissionMode, type AgentPermissionMode, type AgentSteerResult } from '../shared/runtime-types'
import type { AgentCallerIdentity } from '../shared/session-messaging'
import type { HostMetricsScope } from '../shared/host-metrics'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import { isTerminalRunLifecycle } from '../host-runtime/orchestration/run-transitions'
import { readGitRepositoryLocation } from '../shared/turn-capture/git-repository-location'
import { localOpCaller } from '../main/remote/host-local-ops'
import { normalizeFleetRepository } from './fleet-machine'
import {
  createFleetLocalProbes,
  type FleetLocalProbeOptions
} from './fleet-machine-probes'
import type { FleetLocalMachineProbes } from './fleet-machine'
import {
  createDesktopAuthority,
  createIphoneAuthority,
  createMcpAuthority,
  type FleetCallerAuthority,
  type FleetCallerWorkspace
} from './fleet-policy'
import {
  createFleetRuntime,
  type FleetRuntime,
  type FleetRuntimeCallers,
  type FleetRuntimeExecutionDeps,
  type FleetRuntimeOptions
} from './fleet-runtime'
import type { FleetTransport } from './fleet-router'
import { sessionAuthorityFrom } from './mcp/session-messaging-wiring'
import { workspaceKeyForCwd } from './workspace-key'
import {
  createFleetPushDeliveryQueue,
  emptyFleetPushDeliverySnapshot,
  type FleetPushDeliverySnapshot
} from './fleet-push-delivery'
import type { FleetPushNotifyOptions } from './fleet-push-types'

const MAX_MACHINE_ID = 128
const WORKSPACE_GIT_DEADLINE_MS = 250
const WORKSPACE_GIT_CONCURRENCY = 8

/** The narrow part of a live run the fleet session needs for steer. */
export interface FleetHostLiveRun {
  state: { readonly items: readonly unknown[] }
  control: {
    steer(input: { messageId: string; prompt: string; attachments: [] }): Promise<AgentSteerResult>
  }
}

/** The host run registry surface used for live runs and machine load. */
export interface FleetHostRunRegistry {
  get(runId: string): FleetHostLiveRun | undefined
  activeStates(): readonly { runId: string }[]
}

/** The host orchestration authority fields the fleet execution uses. */
export interface FleetHostOrchestration {
  sink: EventSink
  prepareTrustGate: FleetRuntimeExecutionDeps['prepareTrustGate']
  subscribeHub: {
    readonly commitSeq: number
    waitForWake(timeoutMs: number, signal?: AbortSignal): Promise<void>
  }
}

/** The host workspace authority surface the fleet execution uses. */
export interface FleetHostWorkspace {
  knownProjectDirectories(): Iterable<string>
  resolveKnownProjectDirectory(cwd: string): string
  resolveRemoteProjectDirectory(cwd: string): string
}

/** The host metrics sampler surface; always read with scope `local`. */
export interface FleetHostMetricsReader {
  read(scope: HostMetricsScope): Promise<HostMetricsSnapshot>
}

/** Discovery reads descriptors only. Authorized RPC model selection runs on the execution host. */
export interface FleetHostProviderRegistry {
  describe(): Promise<readonly ProviderDescriptor[]>
  runControls?: FleetRuntimeExecutionDeps['runControls']
}

export interface FleetHostDeviceGrant {
  deviceId: string
  certificateSHA256: string
  scope: 'local' | 'remote'
  revokedAt: number | null
  expiresAt: number
}

/** The active grant lookup from the host pairing authority. */
export interface FleetHostDeviceAuthority {
  authorizesCertificate(certificateSHA256: string, transport?: 'local' | 'network'): boolean
  grantScope?(certificateSHA256: string): 'local' | 'remote' | undefined
  inspectLocal(): { grants: readonly FleetHostDeviceGrant[] }
}

export interface FleetHostPeerStatus {
  readonly id: string
  readonly label: string
  readonly online: boolean
  readonly state: 'pending' | 'paired' | 'unpaired'
}

/** Transport already opened by the host; the adapter only reads stable pairing state. */
export interface FleetHostTransport extends FleetTransport {
  status?(): { readonly peers: readonly FleetHostPeerStatus[] }
}

export interface FleetHostPush {
  notify(kind: 'attention' | 'run_completed' | 'run_failed', options?: FleetPushNotifyOptions): Promise<unknown> | unknown
}

export interface FleetHostAdapterInput {
  /** Existing daemon state directory (`DaemonHostProcessOptions.daemonStateDirectory`). */
  daemonStateDirectory: string
  transport: FleetHostTransport
  /** Stable local machine id; defaults to `transport.localId`. */
  localId?: string
  /** Display name in `machine.list`; defaults to the host name. */
  localName?: string
  platform?: NodeJS.Platform
  groupId?: string
  orchestration: FleetHostOrchestration
  runs: FleetHostRunRegistry
  requestRunStop: (runId: string) => boolean
  pump?: () => void
  hostMetrics: FleetHostMetricsReader
  providerRegistry: FleetHostProviderRegistry
  withProviderOperation?: <T>(providerId: ProviderId, operation: () => T | Promise<T>, agentProfileId?: string) => Promise<T>
  workspace: FleetHostWorkspace
  /** Lazy getter for the host pairing authority; revoked/expired grants are re-checked per call. */
  deviceAuthority: FleetHostDeviceAuthority | (() => FleetHostDeviceAuthority | undefined)
  /** Verified local endpoint certificate; defaults to the local-ops caller fingerprint. */
  localPeerCertificate?: () => string | undefined
  /** Optional quota reader; omitted means quota is unknown, never invented. */
  quota?: (providerId: QuotaProviderId) => Promise<AgentQuota | null>
  /** Optional already-discovered model lists; null means not observed. */
  providerModels?: (providerId: ProviderId) => readonly string[] | null
  /** Publish a `fleetNotification` hint for the desktop surface. */
  publishHint?: (hint: { kind: 'fleetNotification'; notification: FleetNotification }) => void
  /** Existing push service; called only for notifications with the `iphone` channel. */
  fleetPush?: FleetHostPush
  /** Optional policy overrides; defaults keep the service ceiling (`default`) / remote env. */
  desktopPermissionMode?: AgentPermissionMode
  remotePermissionMode?: AgentPermissionMode
  now?: () => number
  onError?: (error: unknown, context: string) => void
  /** Runtime factory seam; defaults to the real `createFleetRuntime`. */
  createRuntime?: (options: FleetRuntimeOptions) => FleetRuntime
}

export interface FleetHostAdapter {
  readonly runtime: FleetRuntime
  readonly deps: FleetRuntimeOptions
  readonly db: Database.Database
  readonly localProbes: FleetLocalMachineProbes
  readonly stateDirectory: string
  /** Observable counters for background iPhone notification delivery. */
  pushDeliveryStatus(): FleetPushDeliverySnapshot
  start(): Promise<void>
  stop(): Promise<void>
  dispose(): Promise<void>
}

function requiredText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_MACHINE_ID || value.includes('\0')) {
    throw new Error(`fleet_host_invalid_${label}`)
  }
  return value
}

function requiredFunction<T extends (...args: never[]) => unknown>(value: unknown, label: string): T {
  if (typeof value !== 'function') throw new Error(`fleet_host_missing_${label}`)
  return value as T
}

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${'/'}`) && !isAbsolute(rel))
}

function canonicalKnownRoots(workspace: FleetHostWorkspace): string[] {
  const roots = new Set<string>()
  for (const candidate of workspace.knownProjectDirectories()) {
    if (typeof candidate !== 'string' || candidate.length === 0) continue
    try {
      roots.add(realpathSync(candidate))
    } catch {
      // A stale project root cannot authorize or resolve anything.
    }
  }
  return [...roots].sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))
}

async function readWorkspaceGitIdentity(
  cwd: string,
  includeOrigin: boolean
): Promise<{ repository: string | null; branch: string | null }> {
  const evidence: { remote?: string; branch?: string | null } = {}
  try {
    await readGitRepositoryLocation(cwd, Date.now() + WORKSPACE_GIT_DEADLINE_MS, includeOrigin, (entry) => {
      if (entry.remote !== undefined) evidence.remote = entry.remote
      if (entry.branch !== undefined) evidence.branch = entry.branch
    })
  } catch {
    // Unreadable or non-git directories simply have no repository/branch facts.
  }
  return {
    repository: evidence.remote ? normalizeFleetRepository(evidence.remote) : null,
    branch: evidence.branch ?? null
  }
}

async function mapConcurrent<T, R>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let index = 0
  const runners = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    for (;;) {
      const current = index
      index += 1
      if (current >= items.length) return
      results[current] = await worker(items[current])
    }
  })
  await Promise.all(runners)
  return results
}

/**
 * Maps a fleet `git_repo` workspace back to a registered local project directory using a
 * read-only remote lookup. Manual absolute paths must already be inside a registered root.
 */
async function resolveRegisteredRepository(workspace: FleetHostWorkspace, repository: string): Promise<string> {
  if (typeof repository !== 'string' || repository.length === 0 || repository.length > 1024 || repository.includes('\0')) {
    throw new Error('workspace_not_resolved')
  }
  const roots = canonicalKnownRoots(workspace)
  if (isAbsolute(repository)) {
    let canonical: string
    try { canonical = realpathSync(repository) } catch { throw new Error('workspace_not_resolved') }
    if (!roots.some((root) => isWithin(root, canonical))) throw new Error('workspace_not_authorized')
    return canonical
  }
  const target = normalizeFleetRepository(repository)
  if (target === null) throw new Error('workspace_not_resolved')
  const matches = await mapConcurrent(roots, WORKSPACE_GIT_CONCURRENCY, async (root) => {
    const identity = await readWorkspaceGitIdentity(root, true)
    return identity.repository === target ? root : null
  })
  const found = matches.find((root): root is string => root !== null)
  if (!found) throw new Error('workspace_not_resolved')
  return found
}

async function verifyWorkspaceBranch(cwd: string, branch: string): Promise<boolean> {
  if (typeof branch !== 'string' || branch.length === 0 || branch.length > 240 || branch.includes('\0')) return false
  const identity = await readWorkspaceGitIdentity(cwd, false)
  return identity.branch === branch
}

function approvedStableMachineIds(transport: FleetHostTransport, localId: string): string[] {
  const ids = new Set<string>([localId])
  const status = typeof transport.status === 'function' ? transport.status() : undefined
  for (const peer of status?.peers ?? []) {
    // Stable approval only: pending/unpaired or merely online peers are never voters.
    if (peer.state === 'paired' && typeof peer.id === 'string' && peer.id.length > 0 && peer.id.length <= MAX_MACHINE_ID) {
      ids.add(peer.id)
    }
  }
  return [...ids].sort()
}

function stablePeerIdentity(
  transport: FleetHostTransport,
  peerId: string
): { id: string; label: string | null } | null {
  if (typeof peerId !== 'string' || peerId.length === 0 || peerId.length > MAX_MACHINE_ID) return null
  const status = typeof transport.status === 'function' ? transport.status() : undefined
  const peer = status?.peers.find((candidate) => candidate.id === peerId && candidate.state === 'paired')
  return peer ? { id: peer.id, label: peer.label } : null
}

function configuredRemotePermissionMode(input: FleetHostAdapterInput): AgentPermissionMode | undefined {
  if (input.remotePermissionMode !== undefined) return input.remotePermissionMode
  const raw = process.env.SCRY_REMOTE_PERMISSION_MODE
  return isAgentPermissionMode(raw) ? raw : undefined
}

/**
 * Maps a stored notification to the fixed APNs summary kind. Push payloads carry only these
 * summaries, never the notification body; `deliverNotification` publishes the full record to
 * the local desktop hint stream for the App's own notification center.
 */
export function fleetPushKindForNotification(notification: FleetNotification): 'attention' | 'run_completed' | 'run_failed' {
  if (notification.severity === 'failure') return 'run_failed'
  if (notification.kind === 'agent' || notification.kind === 'system') return 'attention'
  return 'run_completed'
}

function openFleetDatabase(stateDirectory: string): { db: Database.Database; filePath: string; close(): void } {
  mkdirSync(stateDirectory, { recursive: true, mode: 0o700 })
  chmodSync(stateDirectory, 0o700)
  const filePath = join(stateDirectory, 'fleet.sqlite')
  const require = createRequire(import.meta.url)
  const DatabaseCtor = require('better-sqlite3') as typeof import('better-sqlite3')
  const database = new DatabaseCtor(filePath)
  let closed = false
  try {
    chmodSync(filePath, 0o600)
    database.pragma('journal_mode = WAL')
    database.pragma('secure_delete = ON')
    for (const file of [filePath, `${filePath}-wal`, `${filePath}-shm`]) {
      if (existsSync(file)) chmodSync(file, 0o600)
    }
  } catch (error) {
    try { database.close() } catch { /* retain the original initialization error */ }
    throw error
  }
  return {
    db: database,
    filePath,
    close: () => {
      if (closed) return
      closed = true
      try {
        database.pragma('wal_checkpoint(TRUNCATE)')
      } catch {
        // A busy/failed checkpoint must not keep the connection open.
      }
      try { database.close() } catch { /* already closed */ }
      for (const file of [filePath, `${filePath}-wal`, `${filePath}-shm`]) {
        if (existsSync(file)) {
          try { chmodSync(file, 0o600) } catch { /* best effort after close */ }
        }
      }
    }
  }
}

function buildExecutionDeps(input: FleetHostAdapterInput): FleetRuntimeExecutionDeps {
  const { workspace } = input
  const authority = sessionAuthorityFrom({
    ...(input.pump !== undefined ? { pump: input.pump } : {}),
    orchestration: () => input.orchestration,
    runs: () => input.runs,
    requestRunStop: input.requestRunStop
  })()
  if (!authority) throw new Error('fleet_host_missing_orchestration')
  const execution: FleetRuntimeExecutionDeps = {
    sink: authority.sink,
    prepareTrustGate: input.orchestration.prepareTrustGate,
    commit: {
      commitSeq: () => authority.subscribeHub.commitSeq,
      waitForWake: (timeoutMs, signal) => authority.subscribeHub.waitForWake(timeoutMs, signal)
    },
    authorizeWorkspace: (cwd, scope) => {
      if (typeof cwd !== 'string' || cwd.length === 0 || cwd.length > 1024 || cwd.includes('\0') || !isAbsolute(cwd)) {
        throw new Error('workspace_not_authorized')
      }
      // Existing host policy: canonical existing directory inside registered projects only.
      return scope === 'local'
        ? workspace.resolveKnownProjectDirectory(cwd)
        : workspace.resolveRemoteProjectDirectory(cwd)
    },
    resolveRepository: (repository) => resolveRegisteredRepository(workspace, repository),
    verifyBranch: (cwd, branch) => verifyWorkspaceBranch(cwd, branch),
    ...(authority.liveRun !== undefined ? { liveRun: (runId) => authority.liveRun?.(runId) } : {}),
    ...(authority.requestRunStop !== undefined
      ? { requestRunStop: (runId) => authority.requestRunStop?.(runId) ?? false }
      : {}),
    ...(authority.pump !== undefined ? { pump: () => authority.pump?.() } : {}),
    workspaceKeyFor: (cwd) => workspaceKeyForCwd(cwd)
  }
  const { withProviderOperation, providerRegistry } = input
  const runControls = providerRegistry.runControls?.bind(providerRegistry)
  if (withProviderOperation && runControls) {
    execution.runControls = (context) =>
      withProviderOperation(context.providerId, () => runControls(context), context.agentProfileId)
  }
  return execution
}

function canonicalSessionWorkspace(
  workspace: FleetHostWorkspace,
  cwd: string
): { cwd: string; key: string } | null {
  if (typeof cwd !== 'string' || cwd.length === 0 || cwd.length > 1024 || cwd.includes('\0') || !isAbsolute(cwd)) return null
  let canonical: string
  try {
    canonical = workspace.resolveKnownProjectDirectory(cwd)
    canonical = realpathSync(canonical)
  } catch {
    return null
  }
  const key = workspaceKeyForCwd(canonical)
  return key.length > 0 ? { cwd: canonical, key } : null
}

async function resolveMcpCaller(
  input: FleetHostAdapterInput,
  localId: string,
  caller: AgentCallerIdentity
): Promise<FleetCallerAuthority | null> {
  if (!caller || typeof caller !== 'object') return null
  const { sink } = input.orchestration
  try {
    const session = sink.getSession(caller.sessionKey)
    if (!session?.activeRunId || session.archivedAt !== null) return null
    const bound = canonicalSessionWorkspace(input.workspace, session.cwd ?? '')
    if (!bound) return null
    const identity = await readWorkspaceGitIdentity(bound.cwd, true)
    const current = sink.getSession(session.sessionKey)
    if (!current || current.activeRunId !== session.activeRunId || current.archivedAt !== null || current.cwd !== session.cwd) return null
    const run = sink.getRun(session.activeRunId)
    if (!run || run.sessionKey !== session.sessionKey || isTerminalRunLifecycle(run.lifecycle)) return null
    if (caller.runId !== run.runId && caller.runId !== run.appRunId) return null
    const workspace: FleetCallerWorkspace = {
      key: bound.key,
      cwd: bound.cwd,
      ...(identity.repository !== null ? { repository: identity.repository } : {})
    }
    // Re-resolve the agent envelope from the live run row: callers cannot widen hop/grant.
    const trustedCaller: AgentCallerIdentity = {
      sessionKey: session.sessionKey,
      providerSessionKey: typeof caller.providerSessionKey === 'string' ? caller.providerSessionKey : '',
      runId: caller.runId,
      hop: typeof run.hop === 'number' && Number.isSafeInteger(run.hop) ? run.hop : 0,
      grantId: typeof run.grantId === 'string' ? run.grantId : ''
    }
    return createMcpAuthority({
      caller: trustedCaller,
      workspace,
      machineId: localId,
      ...(isProviderId(run.provider) ? { callerProvider: run.provider } : {}),
      ...(isAgentPermissionMode(run.permissionMode) ? { permissionMode: run.permissionMode } : {})
    })
  } catch {
    return null
  }
}

function resolveIphoneCaller(
  input: FleetHostAdapterInput,
  localId: string,
  now: () => number,
  deviceId: string
): FleetCallerAuthority | null {
  if (typeof deviceId !== 'string' || deviceId.length === 0 || deviceId.length > 128 || deviceId.includes('\0')) return null
  const authority = typeof input.deviceAuthority === 'function' ? input.deviceAuthority() : input.deviceAuthority
  if (!authority) return null
  const at = now()
  let grants: readonly FleetHostDeviceGrant[]
  try {
    grants = authority.inspectLocal().grants
  } catch {
    return null
  }
  // Accept either the device id or the verified endpoint certificate fingerprint.
  const grant = grants.find((candidate) =>
    candidate.scope === 'remote' &&
    candidate.revokedAt === null &&
    candidate.expiresAt > at &&
    (candidate.deviceId === deviceId || candidate.certificateSHA256 === deviceId)
  )
  if (!grant) return null
  try {
    if (!authority.authorizesCertificate(grant.certificateSHA256, 'network')) return null
    if (authority.grantScope && authority.grantScope(grant.certificateSHA256) !== 'remote') return null
  } catch {
    return null
  }
  const permissionMode = configuredRemotePermissionMode(input)
  return createIphoneAuthority({
    deviceId: grant.deviceId,
    paired: true,
    revoked: false,
    expiresAt: grant.expiresAt,
    now: at,
    machineId: localId,
    ...(permissionMode !== undefined ? { permissionMode } : {})
  })
}

function resolveDesktopCaller(
  input: FleetHostAdapterInput,
  localId: string
): FleetCallerAuthority | null {
  const authority = typeof input.deviceAuthority === 'function' ? input.deviceAuthority() : input.deviceAuthority
  if (!authority) return null
  const peer = (input.localPeerCertificate ?? localOpCaller)()
  if (typeof peer !== 'string' || peer.length === 0) return null
  try {
    if (authority.grantScope && authority.grantScope(peer) !== 'local') return null
    if (!authority.authorizesCertificate(peer, 'local')) return null
  } catch {
    return null
  }
  return createDesktopAuthority({
    machineId: localId,
    ...(input.desktopPermissionMode !== undefined ? { permissionMode: input.desktopPermissionMode } : {})
  })
}

/**
 * Builds the real daemon-side fleet runtime: an owner-only state directory with its own
 * SQLite database, local probes from host metrics / runs / registered workspaces / provider
 * discovery, session execution wired to the real EventSink and run controls, per-request
 * caller authority resolution from verified endpoint identities, and desktop hint + fixed
 * APNs summary delivery.
 *
 * Host wiring: call after the orchestration authority and fleet transport exist; keep the
 * host's existing transport start/close lifecycle, pass `runtime.desktopPort`,
 * `runtime.iphonePort`, `runtime.mcpPort` and `runtime.notifyFromRun` to the host routes, and
 * call `dispose()` during daemon shutdown. The runtime's router closes the transport on stop,
 * matching `FleetRuntime` ownership.
 */
export function createFleetHostAdapter(input: FleetHostAdapterInput): FleetHostAdapter {
  if (!input || typeof input !== 'object') throw new Error('fleet_host_input_required')
  const daemonStateDirectory = requiredText(input.daemonStateDirectory, 'daemon_state_directory')
  const transport = input.transport
  if (!transport || typeof transport !== 'object') throw new Error('fleet_host_missing_transport')
  const transportLocalId = requiredText(transport.localId, 'transport_local_id')
  const localId = input.localId === undefined ? transportLocalId : requiredText(input.localId, 'local_id')
  if (localId !== transportLocalId) throw new Error('fleet_host_local_id_mismatch')
  for (const method of ['peers', 'call', 'handle', 'close'] as const) {
    requiredFunction(transport[method], `transport_${method}`)
  }
  if (!input.orchestration || typeof input.orchestration !== 'object' ||
      !input.orchestration.sink || typeof input.orchestration.subscribeHub !== 'object') {
    throw new Error('fleet_host_missing_orchestration')
  }
  requiredFunction(input.runs?.get, 'runs_get')
  requiredFunction(input.runs?.activeStates, 'runs_active_states')
  requiredFunction(input.requestRunStop, 'request_run_stop')
  if (!input.hostMetrics || typeof input.hostMetrics.read !== 'function') throw new Error('fleet_host_missing_host_metrics')
  if (!input.providerRegistry || typeof input.providerRegistry.describe !== 'function') {
    throw new Error('fleet_host_missing_provider_registry')
  }
  const workspace = input.workspace
  if (!workspace || typeof workspace !== 'object') throw new Error('fleet_host_missing_workspace')
  for (const method of ['knownProjectDirectories', 'resolveKnownProjectDirectory', 'resolveRemoteProjectDirectory'] as const) {
    requiredFunction(workspace[method], `workspace_${method}`)
  }
  if (!input.deviceAuthority) throw new Error('fleet_host_missing_device_authority')
  if (input.publishHint !== undefined) requiredFunction(input.publishHint, 'publish_hint')
  if (input.fleetPush !== undefined) requiredFunction(input.fleetPush.notify, 'fleet_push_notify')
  if (input.localPeerCertificate !== undefined) requiredFunction(input.localPeerCertificate, 'local_peer_certificate')
  if (input.desktopPermissionMode !== undefined && !isAgentPermissionMode(input.desktopPermissionMode)) {
    throw new Error('fleet_host_invalid_desktop_permission_mode')
  }
  if (input.remotePermissionMode !== undefined && !isAgentPermissionMode(input.remotePermissionMode)) {
    throw new Error('fleet_host_invalid_remote_permission_mode')
  }
  const now = input.now ?? (() => Date.now())
  const platform = input.platform ?? process.platform
  const localName = typeof input.localName === 'string' && input.localName.length > 0 && input.localName.length <= 200
    ? input.localName
    : hostname() || localId
  const stateDirectory = join(daemonStateDirectory, 'fleet-runtime')

  const opened = openFleetDatabase(stateDirectory)
  try {
    const probeOptions: FleetLocalProbeOptions = {
      name: localName,
      platform,
      metrics: () => input.hostMetrics.read('local'),
      activeRunIds: () => input.runs.activeStates()
        .map((state) => state?.runId)
        .filter((runId): runId is string => typeof runId === 'string' && runId.length > 0),
      workspacePaths: () => [...workspace.knownProjectDirectories()],
      providerDescriptors: () => input.providerRegistry.describe(),
      ...(input.quota !== undefined ? { quota: input.quota } : {}),
      ...(input.providerModels !== undefined ? { providerModels: input.providerModels } : {})
    }
    const localProbes = createFleetLocalProbes(probeOptions)
    const execution = buildExecutionDeps(input)
    const reportPushError = input.onError ?? ((error: unknown, context: string) => {
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[fleet-push:${localId}] ${context}: ${message.slice(0, 120)}`)
    })
    const fleetPush = input.fleetPush
    const pushDelivery = fleetPush
      ? createFleetPushDeliveryQueue({
          notify: (kind, context) => fleetPush.notify(kind, context),
          onError: reportPushError
        })
      : undefined
    const callers: FleetRuntimeCallers = {
      desktop: async ({ localId: requestedLocalId }) => {
        if (requestedLocalId !== localId) return null
        return resolveDesktopCaller(input, localId)
      },
      iphone: async ({ deviceId }) => resolveIphoneCaller(input, localId, now, deviceId),
      mcp: async ({ caller }) => await resolveMcpCaller(input, localId, caller)
    }
    const deps: FleetRuntimeOptions = {
      localId,
      db: opened.db,
      transport,
      clock: now,
      ...(input.groupId !== undefined ? { groupId: input.groupId } : {}),
      voterIds: () => approvedStableMachineIds(transport, localId),
      localProbes,
      execution,
      callers,
      trustPeer: (peerId) => stablePeerIdentity(transport, peerId),
      deliverNotification: async (notification: FleetNotification) => {
        input.publishHint?.({ kind: 'fleetNotification', notification })
        if (pushDelivery && notification.channels.includes('iphone')) {
          // Hand the push to the bounded background queue: the scheduler awaits
          // deliverNotification inside its serial section, so a slow APNs
          // transport must not block tick, stop or run transitions.
          pushDelivery.enqueue(fleetPushKindForNotification(notification))
        }
      },
      ...(input.onError !== undefined ? { onError: input.onError } : {})
    }
    const runtime = (input.createRuntime ?? createFleetRuntime)(deps)
    let closed = false
    const dispose = async (): Promise<void> => {
      if (closed) return
      closed = true
      pushDelivery?.close()
      try {
        await runtime.stop()
      } finally {
        opened.close()
      }
    }
    return {
      runtime,
      deps,
      db: opened.db,
      localProbes,
      stateDirectory,
      pushDeliveryStatus: () => pushDelivery?.status() ?? emptyFleetPushDeliverySnapshot(),
      start: () => runtime.start(),
      stop: dispose,
      dispose
    }
  } catch (error) {
    opened.close()
    throw error
  }
}
