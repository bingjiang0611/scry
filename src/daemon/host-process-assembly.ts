import { isAgentPermissionMode, type AgentStartRequest, type AgentDataUpdated } from '../shared/runtime'
import { createProviderDiscovery } from '../main/remote/provider-discovery'
import { listRemoteDirectories, resolveCanonicalRemoteProjectDirectory } from '../main/remote/remote-directory-browser'
import { createHistoryRuntime } from '../main/bootstrap/history-runtime'
import { createForkOperations } from '../main/bootstrap/run-fork'
import { createSessionState } from '../main/bootstrap/session-state'
import { createDaemonTerminalService } from './terminal-service'
import type { AppHint } from './orchestration-authority-subscribe'
import type { DaemonOrchestrationAuthority } from './orchestration-authority'
import type { DaemonHostProcessOptions } from './host-process-types'
import type { createWorkspaceRuntime } from '../main/bootstrap/workspace-runtime'
import type { createSessionCatalog } from '../main/bootstrap/session-catalog'
import type { createPiProfileRuntime } from '../main/bootstrap/pi-profiles'
import type { createProviderRuntime } from '../main/bootstrap/provider-runtime'
import type { createRunPipeline } from '../host-runtime/create-run-pipeline'
import type { RemoteHostRuntime } from '../host-runtime/host-runtime-types'
import type { RemoteHostService } from '../main/remote/remote-host-service'
import type { DesktopRemoteTargetAPI } from '../shared/desktop-remote'
import type { SourceControlService } from '../main/source-control/service'
import type { SessionLineageRecord } from '../main/remote/orchestration-seam'
import type { DaemonSessionLinks } from './local-ops/deps'
import type { ReadProjectedHistorySession } from '../main/bootstrap/history-catalog'
import type { BridgedShellOps } from './app-execution-target-bridge'

const unavailable = (capability: string): never => {
  throw new Error(`daemon_capability_unavailable:${capability}`)
}

/**
 * The App hint channel and the session state it feeds. Both read the authority late, because the
 * daemon publishes hints before it has one and must not fail then.
 */
export function createDaemonHintChannel(authority: () => DaemonOrchestrationAuthority | undefined): {
  publishHint: (hint: AppHint) => void
  publishData: (event: AgentDataUpdated) => void
  session: ReturnType<typeof createSessionState>
} {
  const publishHint = (hint: AppHint): void => authority()?.publishHint(hint)
  const publishData = (event: AgentDataUpdated): void => publishHint({ kind: 'data', event })
  const session = createSessionState({
    setBadgeCount: () => true,
    publishUnreadSessions: (snapshot) => publishHint({ kind: 'attention', snapshot })
  })
  return { publishHint, publishData, session }
}

/** The terminal service, assembled from the daemon's directories and hint channel. */
export function createDaemonTerminalFrom(
  options: DaemonHostProcessOptions,
  workspace: ReturnType<typeof createWorkspaceRuntime>,
  rest: { notify: () => void; idleMs: () => number; log: (line: string) => void }
): ReturnType<typeof createDaemonTerminalService> {
  return createDaemonTerminalService({
    userDataDir: options.userDataDir,
    homeDir: workspace.homeDir,
    // This module sits beside host-process, so the worker resolves to the same file as before.
    recordingWorkerUrl: new URL('./terminal-recording-worker.js', import.meta.url),
    resolveKnownProjectDirectory: workspace.resolveKnownProjectDirectory,
    notify: rest.notify,
    idleMs: rest.idleMs,
    log: rest.log,
    ...options.terminal
  })
}

export interface DaemonRemoteAssemblyDeps {
  userDataDir: string
  workspace: ReturnType<typeof createWorkspaceRuntime>
  pi: ReturnType<typeof createPiProfileRuntime>
  providers: ReturnType<typeof createProviderRuntime>
  session: ReturnType<typeof createSessionState>
  catalog: ReturnType<typeof createSessionCatalog>
  readProjectedHistory: ReadProjectedHistorySession
  pipeline: ReturnType<typeof createRunPipeline>
  sourceControl: SourceControlService
  remoteRunIds: Set<string>
  requestRunStop: (runId: string) => boolean
  getRemoteHostService: () => RemoteHostService | null
  setRemoteHostService: (value: RemoteHostService | null) => void
  getCurrentCwd: () => string | undefined
  getStartupManagedRecovery: () => Promise<void>
  isShuttingDown: () => boolean
  desktopRemoteClient?: () => DesktopRemoteTargetAPI
  sessionLinks: DaemonSessionLinks
  /** D3: the orchestration authority is created after this assembly, so it is read lazily. */
  getOrchestrationAuthority?: () => {
    recordSessionLineage?: (input: SessionLineageRecord) => unknown
    sink?: { authorizeActor(actor: string): void }
  } | undefined
  shellOps?: BridgedShellOps
  log: (line: string) => void
}

export function createDaemonRemoteAssembly(deps: DaemonRemoteAssemblyDeps) {
  const { workspace, pi, providers, session, catalog, pipeline, sourceControl } = deps
  const configuredRemotePermissionMode = () => {
    const raw = process.env.SCRY_REMOTE_PERMISSION_MODE
    return isAgentPermissionMode(raw) ? raw : undefined
  }
  const providerDiscovery = createProviderDiscovery({
    descriptors: () => providers.providerRegistry.describe(),
    profiles: pi.listPiProfiles,
    resolveProfile: pi.resolvePiProfile,
    rotomProfiles: pi.listRotomProfiles,
    resolveRotomProfile: pi.resolveRotomProfile,
    authorizeWorkspace: workspace.resolveRemoteProjectDirectory,
    controls: (context) => session.withProviderOperation(
      context.providerId,
      () => providers.providerRegistry.runControls(context),
      context.agentProfileId
    ),
    defaultWorkspace: () => workspace.remoteProjectRoots()[0],
    permissionOverride: configuredRemotePermissionMode,
    supportsForkSession: (providerId) => providers.providerRegistry.get(providerId).forkSession !== undefined,
    onError: (error) => deps.log(`daemon.provider-discovery-failed ${(error as Error)?.message ?? String(error)}`)
  })
  const refreshRemoteProviderSnapshot = () => providerDiscovery.refreshMetadata()

  const historyChannels: Record<string, (event: unknown, ...args: never[]) => unknown> = {}
  const history = createHistoryRuntime()
  history.register({
    handleTrusted: (channel, listener) => { historyChannels[channel] = listener as unknown as (event: unknown, ...args: never[]) => unknown },
    appSessionStore: catalog.appSessionStore,
    providerContextKey: session.providerContextKey,
    resolveKnownProjectDirectory: workspace.resolveKnownProjectDirectory,
    providerRegistry: providers.providerRegistry,
    getRuns: () => pipeline.runs,
    readProjectedSession: deps.readProjectedHistory,
    boundedActiveRun: pipeline.boundedLiveRun,
    rememberProject: workspace.rememberProject,
    homeDir: workspace.homeDir,
    userDataDir: deps.userDataDir,
    isShuttingDown: deps.isShuttingDown,
    applySelection: () => undefined,
    reportSelection: true
  })

  const forkOperations = createForkOperations({
    resolveKnownProjectDirectory: workspace.resolveKnownProjectDirectory,
    configuredRemotePermissionMode,
    providerRegistry: providers.providerRegistry,
    providerOperationGate: session.providerOperationGate,
    contextAdmission: session.contextAdmission,
    providerContextKey: session.providerContextKey,
    unsettledRuns: () => pipeline.runs.unsettledStates(),
    getCurrentCwd: () => undefined,
    getStartupManagedRecovery: deps.getStartupManagedRecovery,
    assertLegacyConversationWriteAllowed: catalog.assertLegacyConversationWriteAllowed,
    resetSessionContext: session.resetSessionContext,
    sessionByContext: session.sessionByContext,
    invalidateSessionHistoryLoad: history.invalidateSessionHistoryLoad,
    appSessionStore: catalog.appSessionStore,
    rememberProject: workspace.rememberProject,
    // D3: forks record their lineage once the native session exists.
    recordSessionLineage: (input) => deps.getOrchestrationAuthority?.()?.recordSessionLineage?.(input) ??
      { status: 'unavailable', reason: 'orchestration_unavailable' }
  })

  const runtime: RemoteHostRuntime = {
    get remoteHostService() { return deps.getRemoteHostService() },
    set remoteHostService(value) { deps.setRemoteHostService(value) },
    getRemoteProviderDiscovery: () => providerDiscovery,
    refreshRemoteProviderSnapshot,
    configuredRemotePermissionMode,
    startAppRun: (payload: AgentStartRequest, startOptions) => pipeline.startAppRun(payload, startOptions),
    sourceControl,
    providerOperationGate: session.providerOperationGate,
    providerRegistry: providers.providerRegistry,
    runs: pipeline.runs,
    requestRunStop: deps.requestRunStop,
    sessionRefFromRequest: (value) => deps.sessionLinks.sessionRefFromRequest ? deps.sessionLinks.sessionRefFromRequest(value) : null,
    changeLegacySessionMetadata: (ref, change, meta) => {
      if (!deps.sessionLinks.changeLegacySessionMetadata) throw new Error('daemon_capability_unavailable:session-metadata')
      return deps.sessionLinks.changeLegacySessionMetadata(ref, change, meta)
    },
    deleteOneSession: (request, options) => {
      if (!deps.sessionLinks.deleteOneSession) throw new Error('daemon_capability_unavailable:session-delete')
      return deps.sessionLinks.deleteOneSession(request as unknown as Record<string, unknown>, options as unknown as Record<string, unknown>)
    },
    authorizeOrchestrationActor: (actor) => {
      const sink = deps.getOrchestrationAuthority?.()?.sink
      if (!sink) throw new Error('daemon_capability_unavailable:orchestration-authorize-actor')
      sink.authorizeActor(actor)
    },
    forkSessionWithAuthority: (request, authorize) => forkOperations.forkSessionWithAuthority(request, authorize),
    appSessionStore: catalog.appSessionStore,
    projectStore: workspace.projectStore,
    recentStore: workspace.recentStore,
    isPreparedWorktree: workspace.isPreparedWorktree,
    projectRemovedAt: workspace.projectRemovedAt,
    knownProjectDirectories: workspace.knownProjectDirectories,
    remoteProjectRoots: workspace.remoteProjectRoots,
    resolveRemoteProjectDirectory: workspace.resolveRemoteProjectDirectory,
    resolveCanonicalRemoteProjectDirectory,
    listRemoteDirectories,
    rememberProject: workspace.rememberProject,
    remoteRunIds: deps.remoteRunIds,
    userQuestionBroker: pipeline.userQuestionBroker,
    withProviderOperation: session.withProviderOperation,
    providerContextKey: session.providerContextKey,
    boundedLiveRun: pipeline.boundedLiveRun,
    getCurrentCwd: deps.getCurrentCwd,
    homeDir: workspace.homeDir,
    openLocalPath: deps.shellOps ? (path) => deps.shellOps!.openPath(path) : async () => unavailable('open-path'),
    ...(deps.desktopRemoteClient ? { desktopRemoteClient: deps.desktopRemoteClient } : {}),
    get isShuttingDown() { return deps.isShuttingDown() }
  }

  return { providerDiscovery, refreshRemoteProviderSnapshot, runtime, history, historyChannels, forkOperations }
}

export function bridgedWorkbenchShellInputs(shellOps: BridgedShellOps) {
  return {
    openPath: shellOps.openPath,
    trashItem: shellOps.trashItem,
    hasOpenPath: shellOps.isAvailable,
    hasTrashItem: shellOps.isAvailable
  }
}
