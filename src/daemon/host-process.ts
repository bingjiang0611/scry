import { messageLaunch, routeMessageStart } from './message-launch'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { AgentDataUpdated } from '../shared/runtime'
import { configureStorage, initDb } from '../main/db'
import { createMirrorSessionTranscript } from '../main/bootstrap/session-state'
import { createWorkspaceRuntime } from '../main/bootstrap/workspace-runtime'
import { createQueuedSteer } from './queued-steer'
import { createSessionCatalog } from '../main/bootstrap/session-catalog'
import { readHandoffSynced } from '../host-runtime/orchestration/provider-session-records'
import { createPiProfileRuntime } from '../main/bootstrap/pi-profiles'
import { createDaemonProviderRuntime } from './host-provider-runtime'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import { runStartupRecovery } from '../main/bootstrap/startup-recovery'
import { warmShellEnv } from '../main/claude-locate'
import { configureRunStageTiming } from '../main/run-stage-timing'
import { startRun } from '../main/bootstrap/run-execution'
import { createHostCheckpointService } from './checkpoint-service'
import { createHostRewind } from './rewind-host'
import { startWorkspaceRun } from '../main/bootstrap/workspace-start'
import { SourceControlService } from '../main/source-control/service'
import { createRemoteHistoryHandlers } from '../main/bootstrap/remote-history'
import { resolveRemoteRelay } from '../main/bootstrap/remote-relay'
import { createRunPipeline } from '../host-runtime/create-run-pipeline'
import { createHostRuntime } from '../host-runtime/host-runtime'
import { FleetTransport } from './fleet-transport'
import { FLEET_INBOUND_OP } from '../main/remote/fleet-inbound-seam'
import type { AuthenticatedRemoteRoute } from '../main/remote/authenticated-remote-route'
import { remoteLanConfig } from '../main/remote/remote-lan-config'
import type { RemoteHostService } from '../main/remote/remote-host-service'
import { RunOutputWorkerStore } from '../main/remote/run-output-worker'
import { createDaemonConversationSend } from './conversation-send'
import { daemonLocalEndpoint } from './local-endpoint'
import { SUBSCRIBE_RETAINED_WINDOW_NOTICES } from '../shared/orchestration-subscribe'
import type { createForkOperations } from '../main/bootstrap/run-fork'
import type { DaemonOrchestrationAuthority } from './orchestration-authority'
import { bridgedWorkbenchShellInputs, createDaemonHintChannel, createDaemonRemoteAssembly, createDaemonTerminalFrom } from './host-process-assembly'
import { authoritySubscribeDeps, createAuthorityDetailReader } from './orchestration-authority-subscribe'
import { createDaemonCatalogScans } from './orchestration-catalog-scan'
import { createOrchestrationCatalogAccess } from './orchestration-catalog-access'
import { resumeDelegationDraftCleanup } from './session-delegation'
import { attachHostProcessOrchestration, disposeProviderRegistryBounded } from './host-process-dispose'
import { createDaemonInjection } from './mcp/injection-service'
import { sessionAuthorityFrom } from './mcp/session-messaging-wiring'
import type { DaemonSessionLinks } from './local-ops/deps'
import { createAppExecutionTargetBridge } from './app-execution-target-bridge'
import { HostAdminStore } from './host-admin-store'
import { attachDaemonEndpoints } from './host-process-endpoints'
import { remoteHostEnabled, remoteNetworkEnv } from '../shared/remote-host-policy'
import { isHostCliExperimentalEnabled } from '../shared/experimental-host-cli'
import type { DaemonHostProcess, DaemonHostProcessOptions } from './host-process-types'
import { buildIdentity } from '../shared/build-identity'
import { HostMetricsSampler, createHostMetricsSources } from './host-metrics'
import { rememberPiCatalogPrices } from '../main/db-model-prices'
import { createSessionMessagingAdmin } from './session-messaging-admin'
import { createDaemonToolPanels } from './tool-panels'
import { createFleetRemoteRoute } from './fleet-remote'
import { createProjectChat } from './project-chat'
import { projectCoordinatorNote } from './project-chat-tasks'
import { createFleetPush } from './fleet-push'
import type { FleetHostContext, FleetHostRuntime, FleetHostRuntimeFactory } from './fleet-host'
import { createFleetHostAdapter, type FleetHostAdapter, type FleetHostTransport } from './fleet-host-adapter'
import type { FleetPortFactory } from '../shared/fleet-host'
import { createDelegateTargetResolver } from './delegate-target'

export type { DaemonHostProcess, DaemonHostProcessOptions } from './host-process-types'

export async function createDaemonHostProcess(options: DaemonHostProcessOptions): Promise<DaemonHostProcess> {
  const log = options.log ?? ((line: string) => { process.stdout.write(`${line}\n`) })
  configureStorage({ userDataDir: options.userDataDir, appPath: options.appPath })
  configureRunStageTiming(options.userDataDir)
  initDb()

  let isShuttingDown = false
  let currentCwd: string | undefined
  let runSequence = 0
  let startupManagedRecovery: Promise<void> = Promise.resolve()
  let pipeline!: ReturnType<typeof createRunPipeline>
  let remoteHostService: RemoteHostService | null = null
  let fleetTransport: FleetTransport | undefined
  let fleetRuntime: FleetHostRuntime | undefined
  let fleetAdapter: FleetHostAdapter | undefined
  const networkEnv = remoteNetworkEnv(process.env)
  const enabled = remoteHostEnabled(networkEnv.SCRY_REMOTE_HOST, options.isPackaged)
  const remoteHost = () => enabled ? remoteHostService : null

  const mirrorSessionTranscript = createMirrorSessionTranscript(options.userDataDir)
  // New and resynchronizing Apps receive the full unread set (E1b).
  let orchestrationAuthority: DaemonOrchestrationAuthority | undefined
  const { publishHint, publishData, session } = createDaemonHintChannel(() => orchestrationAuthority)

  let loadSessions = (): Array<{ cwd?: string }> => []
  let isPreparedWorktree: (cwd: string) => boolean = () => false
  let isPreparedTarget: (cwd: string, after?: number) => boolean = () => false
  const workspace = createWorkspaceRuntime({
    appUserDataDir: options.userDataDir,
    loadSessions: () => loadSessions(),
    isPreparedWorktree: cwd => isPreparedWorktree(cwd),
    isPreparedTarget: (cwd, after) => isPreparedTarget(cwd, after)
  })
  // 启动时缓存本机 Pi 单价，供历史轮次估算费用。
  rememberPiCatalogPrices(workspace.homeDir)
  const catalogProjection = createOrchestrationCatalogAccess(() => orchestrationAuthority?.sink, log)
  const terminal = createDaemonTerminalFrom(options, workspace, {
    notify: () => publishHint({ kind: 'terminal' }),
    idleMs: () => orchestrationAuthority?.subscribeHub.idleMs() ?? 0,
    log
  })
  const pi = createPiProfileRuntime({ userDataDir: options.userDataDir })
  let userDataAuthority: EventSink | undefined
  // Delegate authorization stays exact: known project roots, the cwd of every cataloged session
  // (a remote run in a project descendant is already its own catalog row), and prepared worktrees.
  // resolveRemoteProjectDirectory would widen local sessions to arbitrary project descendants.
  const authorizeDelegateWorkspace = (cwd: string): string => workspace.resolveKnownProjectDirectory(cwd)
  const resolveDelegateTarget = createDelegateTargetResolver({
    sink: () => {
      if (!userDataAuthority) throw new Error('orchestration_unavailable')
      return userDataAuthority
    },
    registry: () => providers.providerRegistry,
    profiles: { resolve: pi.resolveDelegateProfile },
    controls: (context) => session.withProviderOperation(
      context.providerId,
      () => providers.providerRegistry.runControls(context),
      context.agentProfileId
    ),
    authorizeWorkspace: authorizeDelegateWorkspace
  })
  const injection = await createDaemonInjection(
    sessionAuthorityFrom({
      pump: () => remoteHostService?.controller.pump(),
      orchestration: () => orchestrationAuthority,
      runs: () => pipeline.runs,
      requestRunStop: (runId) => requestRunStop(runId),
      conversationStore: () => catalog.conversationStore(),
      resolveDelegateTarget
    }),
    options.userDataDir,
    log,
    {
      fleetPortForCaller: (caller) => fleetAdapter?.runtime.mcpPort({ caller }),
      notifyFromRun: async (runId, summary) => {
        if (!fleetAdapter) return null
        const caller = injection.resolveFleetCaller?.(runId)
        if (!caller) return null
        return await fleetAdapter.runtime.notifyFromRun(caller, {
          body: summary.body,
          ...(summary.title !== undefined ? { title: summary.title } : {}),
          ...(summary.severity !== undefined ? { severity: summary.severity } : {})
        })
      }
    }
  )
  const providers = createDaemonProviderRuntime({
    homeDir: workspace.homeDir,
    userDataDir: options.userDataDir,
    appPath: options.appPath,
    resourcesPath: options.resourcesPath,
    appVersion: options.appVersion,
    isPackaged: options.isPackaged,
    listPiProfiles: pi.listPiProfiles,
    resolvePiProfile: pi.resolvePiProfile,
    listRotomProfiles: pi.listRotomProfiles,
    resolveRotomProfile: pi.resolveRotomProfile,
    authority: () => userDataAuthority,
    injection
  })

  const conversationSend = createDaemonConversationSend({
    submit: (peer, input) => {
      if (!remoteHostService) throw new Error('daemon_host_not_ready')
      return remoteHostService.controller.submitIntent(peer, input)
    },
    liveLedgerRunId: (runId) => remoteRunLedgerIds.get(runId)
  })
  let forkOperations: ReturnType<typeof createForkOperations> | undefined
  const catalog = createSessionCatalog({
    recentStore: workspace.recentStore,
    projectStore: workspace.projectStore,
    userDataDir: options.userDataDir,
    publishDataUpdated: publishData,
    unsettledRuns: () => pipeline.runs.unsettledStates(),
    getProviderRegistry: () => providers.providerRegistry,
    forkManagedConversation: (input) => {
      if (!forkOperations) throw new Error('daemon_capability_unavailable:fork-session')
      return forkOperations.forkManagedConversation(input)
    },
    startAppRun: routeMessageStart((request, managedConversation) => conversationSend.startAppRun(request, { managedConversation })),
    projectCoordinator: (rootId, cwd, ledgerRunId, prompt) =>
      userDataAuthority ? projectCoordinatorNote(userDataAuthority, rootId, cwd, ledgerRunId, prompt) : undefined,
    homeDir: workspace.homeDir,
    resolveKnownProjectDirectory: workspace.resolveKnownProjectDirectory,
    projection: catalogProjection,
    // F: the handoff cursor is a host fact. The daemon holds the orchestration store, so it answers
    // directly; a session the store has never seen answers "no cursor", which hands over everything.
    handoffCursor: async (input) => {
      const sink = userDataAuthority
      if (!sink) return null
      return readHandoffSynced(sink.handle.db, {
        provider: input.providerId,
        profile: input.agentProfileId,
        cwd: input.cwd,
        nativeSessionId: input.nativeSessionId ?? null
      })
    }
  })
  loadSessions = () => catalog.appSessionStore().load()

  const sourceControl = new SourceControlService({
    userData: options.userDataDir,
    authorizeDirectory: workspace.resolveKnownProjectDirectory,
    unsettledDirectories: () => pipeline.runs.unsettledStates().map((run) => run.cwd),
    registeredWorkspaceRun: (runId, cwd) => pipeline.runs.get(runId)?.state.cwd === cwd
  })
  isPreparedWorktree = cwd => sourceControl.store.isPreparedWorktree(cwd)
  isPreparedTarget = (cwd, after) => sourceControl.store.isPreparedTarget(cwd, after)

  const rewind = createHostRewind({
    userDataDir: options.userDataDir,
    isPackaged: options.isPackaged,
    sink: () => userDataAuthority,
    conversations: () => catalog.conversationStore(),
    adapter: (provider) => {
      try { return providers.providerRegistry.get(provider as never) }
      catch { return undefined }
    },
    pump: () => remoteHostService?.controller.pump(),
    useOutbox: () => enabled,
    log
  })
  const checkpoints = createHostCheckpointService({
    sink: () => userDataAuthority,
    userDataDir: options.userDataDir,
    sourceControl,
    log,
    rewindNative: rewind.rewindNative
  })

  const remoteRunIds = new Set<string>()
  const remoteRunLedgerIds = new Map<string, string>()
  const requestRunStop = (runId: string): boolean => pipeline.requestRunStop(runId)
  pipeline = createRunPipeline({
    observeNativeTranscript: (run) => orchestrationAuthority?.observeNativeTranscript(workspace.homeDir, run),
    // Volatile notices travel on the App subscription; traces and questions reach it through its
    // own run reads, so they are not sent twice (W1).
    renderer: {
      send: (channel, payload) => {
        if (channel === 'agent:dataUpdated') publishData(payload as AgentDataUpdated)
        else if (SUBSCRIBE_RETAINED_WINDOW_NOTICES.has(channel)) publishHint({ kind: 'window', channel, payload })
      },
      isFocused: () => false,
      acceptsNotices: () => true
    },
    rendererCanReceive: () => false,
    activeRunSessionKey: session.activeRunSessionKey,
    dockBadge: session.dockBadge,
    mainEventId: (prefix, runId) => `${prefix}-${runId}-${randomUUID()}`,
    getCurrentCwd: () => currentCwd,
    getStartupManagedRecovery: () => startupManagedRecovery,
    isShuttingDown: () => isShuttingDown,
    nextRunSequence: () => runSequence++,
    sourceControl,
    captureCheckpoint: (input) => checkpoints.capture(input),
    providerRegistry: providers.providerRegistry,
    resolveKnownProjectDirectory: workspace.resolveKnownProjectDirectory,
    resolveRemoteProjectDirectory: workspace.resolveRemoteProjectDirectory,
    startWorkspaceRun,
    startRun,
    piRunDiagnostics: providers.piRunDiagnostics,
    appSessionStore: catalog.appSessionStore,
    providerOperationGate: session.providerOperationGate,
    providerContextKey: session.providerContextKey,
    providerSessionKey: session.providerSessionKey,
    contextAdmission: session.contextAdmission,
    resetSessionContext: session.resetSessionContext,
    sessionRevisionByContext: session.sessionRevisionByContext,
    sessionByContext: session.sessionByContext,
    sessionAliasesByContext: session.sessionAliasesByContext,
    deletingSessions: session.deletingSessions,
    conversationStore: catalog.conversationStore,
    assertLegacyConversationWriteAllowed: catalog.assertLegacyConversationWriteAllowed,
    recordingBlockedSessions: session.recordingBlockedSessions,
    homeDir: workspace.homeDir,
    sessionDiffBaselines: session.sessionDiffBaselines,
    recordingRecoveryHint: session.recordingRecoveryHint,
    sessionBaselineKey: session.sessionBaselineKey,
    requestRunStop,
    bumpSessionRevision: session.bumpSessionRevision,
    remoteRunIds,
    remoteRunLedgerIds,
    mirrorSessionTranscript
  })

  // Startup recovery owns unfinished recorder/outbox/conversation evidence and must finish
  // before local.sock opens, or a device starts a run mid-reconcile.
  startupManagedRecovery = runStartupRecovery({
    userDataDir: options.userDataDir,
    startupPerf: { mark: () => undefined, finish: () => null },
    conversationStore: catalog.conversationStore,
    runs: pipeline.runs,
    deferMs: 0,
    skipConversationRecovery: true
  })
  await startupManagedRecovery

  const sessionLinks: DaemonSessionLinks = {
    deleteNativeProjection: catalogProjection.deleteNative, deleteConversationProjection: catalogProjection.deleteConversation,
    resumeDelegationDraftCleanup: async () => {
      const sink = orchestrationAuthority?.sink
      if (!sink) return 0
      try {
        return (await resumeDelegationDraftCleanup(sink, { conversationStore: catalog.conversationStore })).cleaned
      } catch (error) {
        log(`daemon.delegation-draft-cleanup-failed ${error instanceof Error ? error.message : String(error)}`)
        return 0
      }
    }
  }
  const targetBridge = createAppExecutionTargetBridge({
    isPrimaryAppPeer: (fingerprint) => remoteHostService?.authority.isPrimaryAppLocalGrant(fingerprint) ?? false,
    ...(options.executionTargetCallTimeoutMs !== undefined ? { callTimeoutMs: options.executionTargetCallTimeoutMs } : {})
  })
  const { providerDiscovery, refreshRemoteProviderSnapshot, runtime, history, historyChannels, forkOperations: forks } =
    createDaemonRemoteAssembly({
      userDataDir: options.userDataDir, workspace, pi, providers, session, catalog, pipeline, sourceControl, remoteRunIds, requestRunStop,
      readProjectedHistory: catalogProjection.readDetail,
      getRemoteHostService: () => remoteHostService, setRemoteHostService: (value) => { remoteHostService = value },
      getCurrentCwd: () => currentCwd, getStartupManagedRecovery: () => startupManagedRecovery, isShuttingDown: () => isShuttingDown,
      desktopRemoteClient: () => targetBridge.client, sessionLinks, shellOps: targetBridge.shellOps, log,
      // The authority is attached further down, so the fork path reads it lazily.
      getOrchestrationAuthority: () => orchestrationAuthority
    })
  forkOperations = forks

  // Provider discovery probes CLIs and model environments. It decorates the remote
  // provider list; it must not hold the local socket and the first window behind it.
  void refreshRemoteProviderSnapshot()
  const remoteStateDirectory = join(options.userDataDir, 'remote')
  const authority = await attachHostProcessOrchestration({
    options,
    conversationStore: catalog.conversationStore,
    runs: pipeline.runs,
    requestRunStop,
    attentionSnapshot: () => session.dockBadge.snapshot(),
    log,
    // Created below; read lazily.
    pumpDispatcher: () => remoteHostService?.controller.pump()
  })
  orchestrationAuthority = authority
  userDataAuthority = authority.sink
  const hostAdmin = new HostAdminStore({
    stateDirectory: remoteStateDirectory,
    onNotice: (notice) => publishHint({ kind: 'hostNotice', notice })
  })
  const relay = enabled ? await resolveRemoteRelay(remoteStateDirectory, networkEnv) : {}
  // P8 §4: sampled only when asked. Providers stay 「其他」 until per-session roots exist.
  const hostMetrics = new HostMetricsSampler(createHostMetricsSources({
    platform: process.platform,
    userDataDir: options.userDataDir,
    workspaceRoots: () => workspace.remoteProjectRoots(),
    providerRoots: () => [],
    activeRuns: () => ({ active: pipeline.runs.activeStates().length, queued: null })
  }))
  const listHostAdminNotices = isHostCliExperimentalEnabled(process.env) ? () => hostAdmin.recentNotices() : undefined
  // The authority is attached below; every use reads it lazily. One push service
  // serves the remote routes, revocation cleanup and the injected fleet runtime.
  const authorizesDevice = (peer: string): boolean =>
    remoteHostService?.authority.authorizesCertificate(peer, 'network') === true
  const projectChat = createProjectChat({
    catalog, workspace, sink: authority.sink,
    userDataDir: options.userDataDir,
    authorize: peer => authorizesDevice(peer) && remoteHostService?.authority.grantScope(peer) === 'remote'
  })
  authority.hooks.assertProjectChatTarget = projectChat.assertTarget
  const fleetPush = createFleetPush({
    stateDirectory: remoteStateDirectory,
    authorizesDevice,
    log
  })
  const fleetPorts: FleetPortFactory = (caller) => fleetRuntime?.ports(caller)
  const fleetRoute = createFleetRemoteRoute({
    authorize: (peer) => {
      const pairing = remoteHostService?.authority
      if (!pairing || !pairing.authorizesCertificate(peer, 'network')) return undefined
      return pairing.grantScope(peer) === 'remote' ? 'remote' : undefined
    },
    fleet: fleetPorts
  })
  // Machine-to-machine fleetPeer op; distinct from the iPhone `fleet` op and `fleetPush`.
  const fleetPeerRoute: AuthenticatedRemoteRoute = {
    op: FLEET_INBOUND_OP,
    available: () => fleetTransport?.remoteRoute !== undefined,
    handle: async (peer, request) => {
      const route = fleetTransport?.remoteRoute
      return route ? await route.handle(peer, request) : { error: 'fleet_unavailable' }
    }
  }
  const remoteRoutes: AuthenticatedRemoteRoute[] = [fleetRoute, fleetPush.remoteRoute, fleetPeerRoute, ...projectChat.routes]
  const service = await createHostRuntime({
    runtime,
    stateDirectory: remoteStateDirectory,
    userDataDir: options.userDataDir,
    relay,
    gatewayLabel: options.gatewayLabel ?? 'Scry daemon',
    ...(enabled ? remoteLanConfig(networkEnv) : {}),
    shellEnvironment: warmShellEnv,
    ...bridgedWorkbenchShellInputs(targetBridge.shellOps),
    historyHandlers: createRemoteHistoryHandlers(runtime, options.userDataDir),
    toolPanels: createDaemonToolPanels({
      userDataDir: options.userDataDir,
      providerRegistry: providers.providerRegistry,
      withProviderOperation: session.withProviderOperation,
      profileIds: async (provider) =>
        (await (provider === 'pi' ? pi.listPiProfiles() : pi.listRotomProfiles())).map((profile) => profile.id),
      activeRuns: () => pipeline.runs.activeStates(),
      homeDir: workspace.homeDir,
      currentCwd: () => currentCwd,
      remoteProjectRoots: workspace.remoteProjectRoots
    }),
    managedLaunches: conversationSend.launches,
    messageLaunch: messageLaunch(authority.sink, catalog.conversationService,
      id => publishData({ kind: 'conversation_changed', conversationId: id })),
    onRunActivity: (runId) => publishHint({ kind: 'run', runId }),
    orchestration: authority.hooks,
    ...(listHostAdminNotices ? { listHostAdminNotices } : {}),
    readHostMetrics: () => hostMetrics.read('remote'),
    rewindThread: rewind.rewindThread,
    remoteRoutes,
    onPeerRevoked: async (peer) => {
      fleetPush.revokePeer(peer)
      await fleetRuntime?.onPeerRevoked?.(peer)
    },
    localEndpoint: daemonLocalEndpoint({
      catalog, workspace, providers, pi, session, history, historyChannels, conversationSend, publishHint, terminal,
      projectChat: projectChat.open,
      runs: () => pipeline.runs,
      requestRunStop,
      forkSessionWithAuthority: (request) => forkOperations!.forkSessionWithAuthority(request),
      remoteHost,
      attachmentController: () => remoteHostService?.controller,
      getOrchestrationAuthority: () => orchestrationAuthority ? {
        recordSessionMetadata: (input) => orchestrationAuthority!.recordSessionMetadata(input),
        submitSync: orchestrationAuthority.hooks.submitSync
      } : undefined,
      startupManagedRecovery: () => startupManagedRecovery,
      userDataDir: options.userDataDir,
      appVersion: options.appVersion,
      isPackaged: options.isPackaged,
      sourceControl, checkpoints, providerDiscovery,
      orchestrationReader: () => userDataAuthority,
      runAdmission: () => orchestrationAuthority,
      steerQueuedRun: createQueuedSteer({
        sink: () => userDataAuthority,
        // A steer has to find the live run through the intent id and the trace id.
        run: (runId) => pipeline.runs.get(runId) ?? (() => {
          const appRunId = userDataAuthority?.getRun?.(runId)?.appRunId
          return appRunId ? pipeline.runs.get(appRunId) : undefined
        })()
      }),
      pumpOrchestration: () => remoteHostService?.controller.pump(),
      executionTargetBridge: targetBridge.localHandlers,
      hostAdmin,
      links: sessionLinks,
      orchestrationStatus: () => authority.status(),
      hostMetrics: () => hostMetrics.read('local'),
      fleet: fleetPorts,
      sessionMessaging: createSessionMessagingAdmin({ authority: () => orchestrationAuthority, releaseSession: injection.releaseSession, log }),
      subscribe: authority.createSubscribeHandler({
        ...authoritySubscribeDeps(() => remoteHostService!, workspace.remoteProjectRoots),
        remoteHostNotices: listHostAdminNotices,
        runQuestions: (runId) => pipeline.runs.get(runId)?.state.pendingQuestions,
        readFirstPage: createAuthorityDetailReader(historyChannels, (id) => catalog.conversationService().read(id)),
        scans: createDaemonCatalogScans(authority.sink, options.userDataDir, workspace,
          catalog.appSessionStore, () => {
            void sessionLinks.reconcileSessionMetadata?.()
            publishData({ kind: 'catalog_recovered' })
          }, log)
      }),
      log
    }),
    createOutputStore: options.createOutputStore ?? ((directory) => RunOutputWorkerStore.create(
      directory,
      new URL('./run-output-file-worker.js', import.meta.url)
    ))
  })
  remoteHostService = service
  // Open the machine-to-machine transport after the authority exists; it stays
  // local (no sockets) until the host network listener is enabled and started.
  try {
    fleetTransport = await FleetTransport.open({
      stateDirectory: join(options.daemonStateDirectory, 'fleet'),
      localId: options.fleetMachineId ?? service.hostId,
      label: options.gatewayLabel ?? 'Scry daemon',
      host: { authority: service.authority, hostId: service.hostId, anchorSHA256: service.anchorSHA256 },
      log
    })
  } catch (error) {
    fleetTransport = undefined
    log(`fleet.unavailable reason=${String((error as Error).message ?? error).slice(0, 120)}`)
  }
  // The runtime owns scheduling, sessions and ports; the adapter binds it to the
  // host's existing registry, authority and push seams. Injected factories stay
  // available for tests and alternative hosts.
  function createDefaultFleetRuntime(context: FleetHostContext): FleetHostRuntime {
    const transport = fleetTransport
    if (!transport) throw new Error('fleet_transport_unavailable')
    const adapter = createFleetHostAdapter({
      daemonStateDirectory: options.daemonStateDirectory,
      transport: enabled ? transport : gateFleetTransport(transport),
      ...(options.fleetMachineId ? { localId: options.fleetMachineId } : {}),
      localName: options.gatewayLabel ?? 'Scry daemon',
      orchestration: authority,
      runs: pipeline.runs,
      requestRunStop: (runId) => requestRunStop(runId),
      pump: () => remoteHostService?.controller.pump(),
      hostMetrics,
      providerRegistry: providers.providerRegistry,
      withProviderOperation: session.withProviderOperation,
      workspace: {
        knownProjectDirectories: () => workspace.knownProjectDirectories(),
        resolveKnownProjectDirectory: (cwd) => workspace.resolveKnownProjectDirectory(cwd),
        resolveRemoteProjectDirectory: (cwd) => workspace.resolveRemoteProjectDirectory(cwd)
      },
      deviceAuthority: () => service.authority,
      publishHint: (hint) => publishHint(hint),
      fleetPush: context.fleetPush,
      onError: (error, contextLabel) => log(`fleet.runtime_error context=${contextLabel} error=${String((error as Error)?.message ?? error).slice(0, 120)}`)
    })
    fleetAdapter = adapter
    return {
      ports: (caller) => {
        if (caller.surface === 'desktop' && caller.scope === 'local') return adapter.runtime.desktopPort
        if (caller.surface === 'iphone' && caller.scope === 'remote' && caller.peer) {
          return adapter.runtime.iphonePort({ deviceId: caller.peer })
        }
        return undefined
      },
      start: () => adapter.start(),
      dispose: () => adapter.dispose()
    }
  }
  const fleetFactory: FleetHostRuntimeFactory | undefined = options.fleet ??
    (fleetTransport ? createDefaultFleetRuntime : undefined)
  if (fleetFactory) {
    try {
      fleetRuntime = fleetFactory({
        outlet: { publish: (notification) => publishHint({ kind: 'fleetNotification', notification }) },
        stateDirectory: join(options.daemonStateDirectory, 'fleet'),
        log,
        authorizesDevice,
        fleetPush
      })
      remoteRoutes.push(...(fleetRuntime?.remoteRoutes ?? []))
    } catch (error) {
      await service.dispose().catch(() => undefined)
      remoteHostService = null
      throw error
    }
  }
  // The local socket shares the controller. Only start() binds network
  // listeners, including SSH ports saved by a previously enabled host.
  if (enabled) await service.start()
  // Begin bounded peer dials before recovery inspects availability. Local-only hosts never dial.
  if (enabled && fleetTransport) {
    try { await fleetTransport.start() } catch (error) { log(`fleet.transport_start_failed reason=${String((error as Error)?.message ?? error).slice(0, 120)}`) }
  }
  if (fleetRuntime?.start) {
    try { await fleetRuntime.start() } catch (error) { log(`fleet.start_failed reason=${String((error as Error)?.message ?? error).slice(0, 120)}`) }
  }
  const identity = buildIdentity(options.appVersion)
  authority.startImport()
  void authority.importComplete.then(() => {
    if (!isShuttingDown) void sessionLinks.reconcileSessionMetadata?.()
  })
  const { channel, enrollSocket, adminSocket, localHost } = await attachDaemonEndpoints({
    daemonStateDirectory: options.daemonStateDirectory,
    appVersion: options.appVersion,
    isPackaged: options.isPackaged,
    identity,
    service,
    targetBridge,
    activeRuns: () => pipeline.runs.unsettledStates().length,
    hostAdmin,
    remoteHost,
    fleet: () => fleetTransport,
    orchestrationStatus: () => authority.status(),
    log
  })

  let disposed = false
  return {
    service,
    channel,
    enrollSocket,
    ...(adminSocket ? { adminSocket } : {}),
    hostAdmin,
    providerOperationGate: session.providerOperationGate,
    orchestrationAuthority: authority,
    fleetPush,
    ...(fleetTransport ? { fleet: fleetTransport } : {}),
    dispose: async () => {
      if (disposed) return
      disposed = true
      isShuttingDown = true
      startupManagedRecovery = Promise.resolve()
      authority.subscribeHub.close()
      targetBridge.close()
      await terminal.dispose()
      await adminSocket?.close()
      await enrollSocket.close()
      await channel.close()
      await localHost.close()
      try { await fleetRuntime?.dispose?.() } catch (error) { log(`fleet.dispose_failed error=${String((error as Error)?.message ?? error).slice(0, 120)}`) }
      try { fleetTransport?.close() } catch (error) { log(`fleet.transport_close_failed error=${String((error as Error)?.message ?? error).slice(0, 120)}`) }
      await service.dispose()
      await injection.shutdown()
      await authority.close()
      await providers.providerSessions.closeAll()
      await disposeProviderRegistryBounded(providers.providerRegistry, options.providerDisposeTimeoutMs ?? 5_000, log)
    }
  }
}

/** Keeps single-machine scheduling local when the remote host is disabled. */
function gateFleetTransport(transport: FleetTransport): FleetHostTransport {
  return {
    localId: transport.localId,
    peers: () => [],
    call: () => Promise.reject(Object.assign(new Error('remote_host_disabled'), { code: 'remote_host_disabled' })),
    handle: (handler) => transport.handle(handler),
    close: () => undefined,
    status: () => ({ peers: transport.status().peers })
  }
}
