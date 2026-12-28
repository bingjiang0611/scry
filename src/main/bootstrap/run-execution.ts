import type { AgentStartRequest } from '../../shared/runtime'
import type { ProviderRunHandle } from '../providers/types'
import { admitRun } from '../context-admission'
import { appendCoalescedTrace } from '../live-trace'
import { RunSteering } from '../run-steering'
import { prepareRunAttachments, deleteRunAttachments } from '../attachment-store'
import type { RemoteRunCompletion } from '../remote/remote-run-binding'
import { prepareRunFrontdoor, type AppRunStartOptions } from './run-frontdoor'
import { prepareRunAdmission } from './run-admission'
import { createLiveRunState } from './run-live-state'
import { createRunDiffLifecycle, createRunDiffPreviewer } from './run-diff'
import { createSessionPublisher } from './run-session'
import { startRunProviderAndRegister, startProviderAfterBaseline } from './run-startup'
import { SessionPermissionRuleStore } from '../providers/session-permission-rules'
import { providerSteersNatively } from '../providers/session-capabilities'
import { createRemoteRunState } from './run-remote-state'
import { attachRunSettlement, createManagedConversationSettlement, type RunSettlementDeps } from './run-settlement'
import { handleRunCompletion } from './run-completion'
import { handleRunFailure } from './run-failure'
import { storageUserDataDir } from '../storage-paths'
import { createPiProfileRuntime } from './pi-profiles'
import { isLegacyRotomReadProfile } from '../legacy-rotom-binding'
import type { RunHost } from './run-host'
import { orchestrationFor, adoptProviderSessionInjection } from '../../daemon/mcp/injection-service'
import { conversationAttentionKey } from '../../shared/session-attention'


export async function startRun(
  payload: AgentStartRequest,
  options: AppRunStartOptions,
  host: RunHost
): Promise<{ runId: string } | RemoteRunCompletion> {
  const {
    providerRegistry, isShuttingDown, getCurrentCwd, renderer, appSessionStore,
    resolveRemoteProjectDirectory, resolveKnownProjectDirectory, providerOperationGate,
    providerContextKey, providerSessionKey, contextAdmission, getStartupManagedRecovery,
    resetSessionContext, sessionRevisionByContext, sessionByContext, sessionAliasesByContext,
    runs, deletingSessions, conversationStore, assertLegacyConversationWriteAllowed,
    recordingBlockedSessions, homeDir, nextRunSequence, llmNetworkConfiguration,
    sessionDiffBaselines, publishTrace, rendererCanReceive, mainEventId, LIVE_TOOL_CONTENT_POLICY,
    recordingRecoveryHint, sessionBaselineKey, dockBadge, userQuestionBroker,
    publishQuestionOpened, publishQuestionClosed, requestRunStop, bumpSessionRevision,
    sourceControl, remoteRunIds, remoteRunLedgerIds, boundedLiveRun, forgetBoundedRun, mirrorSessionTranscript,
    flushTraceSend, runStopLifecycle, runTraces
  } = host
  const frontdoor = prepareRunFrontdoor(payload, options, {
    providerRegistry, isShuttingDown: isShuttingDown(), currentCwd: getCurrentCwd(), appSessionStore, resolveRemoteProjectDirectory,
    resolveKnownProjectDirectory, providerOperationGate, providerContextKey
  })
  const { isRemoteRun, appSemantics, request, providerId, agentProfileId, startPerf, firstTracePerf,
    firstTextPerf, adapter, runtimeProvider, cwd, catalogCwd, startLease, managedConversation,
    admissionKeys, assertSessionNotArchived } = frontdoor
  let remoteResult: Promise<RemoteRunCompletion> | undefined
  try {
    const started = await admitRun(contextAdmission, admissionKeys, async () => {
      const admitted = await prepareRunAdmission(frontdoor, options, {
        providerRegistry, getStartupManagedRecovery,
        isShuttingDown,
        providerContextKey, providerSessionKey, resetSessionContext, sessionRevisionByContext,
        sessionByContext, sessionAliasesByContext, runs, appSessionStore, deletingSessions,
        conversationStore, assertLegacyConversationWriteAllowed, recordingBlockedSessions
      })
      const { contextKey, scopedSessionKey, resume, editSourceSessionId,
        canonicalLifecycle, codexHookTrust, openCodePluginTrust, mcpExecutionSnapshot } = admitted
      let { contextRevision } = admitted
      const liveRunState = await createLiveRunState({
        options, providerId, runtimeProvider, request, managedConversation, cwd, catalogCwd, resume, contextKey,
        agentProfileId, codexHookTrust, openCodePluginTrust, homeDir,
        createRunId: (managed, runOptions) => managed?.runId ?? runOptions.runId ?? `run-${Date.now().toString(36)}-${nextRunSequence()}`,
        llmNetworkConfiguration, sessionDiffBaselines, appSessionStore, recordingBlockedSessions, renderer, publishTrace,
        rendererCanReceive, mainEventId, LIVE_TOOL_CONTENT_POLICY, recordingRecoveryHint, userDataDir: storageUserDataDir(),
        scopedSessionKey, isRemoteRun, editSourceSessionId, deleteRunAttachments, sessionBaselineKey
      })
      let { runId, diffContextKey, finishTurnWallTiming, turnChangeJournal, attachments, managedInputTextHash,
        displayPrompt, runtimePrompt, runState, persistRunData, cleanupProvisional, notifyDiffChangeRef,
        ingestion, emit, persistLlmPerformance, turnDiffCapture,
        sessionBaselineReady, sessionBaselineOrigin, sessionBaselineCapture, releaseSessionBaseline } = liveRunState
      if (providerId === 'pi' || providerId === 'rotom') host.piRunDiagnostics.record(runId, 'main_preparing', { mainDone: false, mainSettled: false })
      const diffPreviewer = createRunDiffPreviewer({
        runId, providerId, runtimeProvider, cwd, turnCapture: turnDiffCapture,
        sessionCapture: sessionBaselineCapture, sessionBaselineOrigin, turnChangeJournal,
        runState, publishTrace
      })
      notifyDiffChangeRef.current = () => void diffPreviewer.notifyChange()
      const diffLifecycle = createRunDiffLifecycle({ appSemantics, diffPreviewer, turnDiffCapture, turnChangeJournal, cwd, contextKey, runId, providerId, runtimeProvider, runState, sessionDiffBaselines, getDiffContextKey: () => diffContextKey, getObservedSessionId: () => liveRunState.observedSessionId, getResume: () => resume, getContextRevision: () => contextRevision, mainEventId, appendCoalescedTrace, publishTrace })
      const { setDiffPreviewDemand, finalizeTurnDiff, cancelTurnDiff, finalizeSessionDiff } = diffLifecycle
      // The catalog row is the only record a migrated or suspended session leaves behind, so it
      // must exist before this run stops being unsettled: otherwise an observer that waits for the
      // run to converge reads "not a registered App session" for a session that just ran.
      const recordCatalogRow = (): void => {
        const sessionId = liveRunState.observedSessionId
        if (!sessionId) return
        try {
          appSessionStore().record({
            providerId, agentProfileId, runtimeProvider, runId,
            externalSessionId: sessionId, cwd: catalogCwd, prompt: displayPrompt
          }, 'settlement')
        } catch (error) {
          console.warn('[scry] native session catalog update deferred:', runId, error)
        }
      }
      // W32-B: a Provider names its own session mid-run, after the endpoint was already asked for
      // an injection under the provisional name (a fresh run has no native id yet). Adoption
      // moves that injection onto the name the Provider chose, so the next turn computes the same
      // scope and reuses this app-server instead of opening a second one that would collide with
      // the thread's writer lock.
      let adoptInjection: ((nativeSessionId: string) => void) | undefined
      const publishSessionId = createSessionPublisher({
        runState,
        providerId,
        agentProfileId,
        runtimeProvider,
        runId,
        cwd,
        catalogCwd,
        displayPrompt,
        contextKey,
        editSourceSessionId,
        managedConversation,
        isRemoteRun,
        onSession: options.onSession,
        getContextRevision: () => contextRevision,
        getDiffContextKey: () => diffContextKey,
        setDiffContextKey: (value) => { diffContextKey = value },
        setObservedSessionId: (value) => {
          liveRunState.observedSessionId = value
          adoptInjection?.(value)
        },
        sessionBaselineKey,
        sessionDiffBaselines,
        sessionByContext,
        sessionAliasesByContext,
        scopedSessionKey,
        dockBadge,
        appSessionStore,
        runs,
        renderer,
        initialSessionId: resume,
        sessionRevisionByContext
      })
      const handle = { current: null as ProviderRunHandle | null }
      const steering = new RunSteering(
        runState,
        // C2: the capability table decides whether this Provider admits input into a live turn. A
        // handle that offers steer without the declaration is not a claim the App can show.
        () => providerSteersNatively(providerId) ? handle.current?.steer : undefined,
        (input) => prepareRunAttachments(storageUserDataDir(), runId, input.attachments,
          cwd ? { providerId, cwd, sessionId: runState.externalSessionId } : undefined, input.messageId),
        emit
      )
      const interruptedState = { value: options.stopSignal?.aborted === true }
      // W32-B: the endpoint hands this Provider session its tools. Absent means the endpoint is
      // off, which never blocks the run.
      //
      // Attribution needs the key the orchestrator filed the session under, which is not always
      // the endpoint's own session key: a managed conversation is filed under the bare
      // conversation id, a fresh run under the App run id, and a resumed session under a native
      // digest. The first two are named here; the digest is resolved from the Provider identity.
      const projectionKeys = managedConversation?.conversationId
        ? [managedConversation.conversationId]
        : [...new Set([runId, ...(options.ledgerRunId ? [options.ledgerRunId] : [])])]
      const sessionScope = (sessionId: string) => ({
        sessionKey: managedConversation?.conversationId
          ? conversationAttentionKey(managedConversation.conversationId)
          : scopedSessionKey(sessionId),
        providerSessionKey: providerSessionKey(providerId, cwd ?? '', sessionId, agentProfileId),
        identity: {
          sessionId,
          provider: providerId,
          profile: agentProfileId ?? null,
          cwd: cwd ?? undefined
        }
      })
      const provisionalScope = sessionScope(resume ?? runId)
      const orchestration = providerId === 'claude' ? undefined : await orchestrationFor({
        ...provisionalScope,
        providerId,
        projectionKeys,
        ...(managedConversation?.liveHistory && { liveHistory: { ...managedConversation.liveHistory, runId } }),
        ...(managedConversation?.historyItems?.length && managedConversation.historySnapshotId
          ? {
              history: {
                runId,
                snapshotId: managedConversation.historySnapshotId,
                items: managedConversation.historyItems
              }
            }
          : {})
      }).catch(() => undefined)
      if (orchestration) {
        adoptInjection = (nativeSessionId) => {
          adoptInjection = undefined
          if (nativeSessionId === provisionalScope.identity.sessionId) return
          adoptProviderSessionInjection(provisionalScope, sessionScope(nativeSessionId))
        }
      }
      // Session tools may be unavailable even when the history endpoint is running.
      // Keep an already-reserved restart note and its single-use receipt intact.
      const projectInput = orchestration?.sessionTools && adapter.historicalContext && options.ledgerRunId && !options.restartNote
        ? managedConversation?.projectInput?.(options.ledgerRunId) : undefined
      const runtimeStartup = await startRunProviderAndRegister({
        ...(orchestration ? { orchestration } : {}),
        options: projectInput ? { ...options, restartNote: { text: projectInput.text } } : options,
        providerId,
        runtimeProvider,
        providerRegistry,
        piRunDiagnostics: host.piRunDiagnostics,
        adapter,
        request,
        runtimePrompt,
        managedConversation,
        runId,
        cwd,
        agentProfileId,
        resume,
        attachments,
        codexHookTrust,
        openCodePluginTrust,
        managedInputTextHash: projectInput?.inputTextHash ?? managedInputTextHash,
        displayPrompt,
        handle,
        steering,
        userQuestionBroker,
        ...(options.onBackgroundWake ? { onBackgroundWake: options.onBackgroundWake } : {}),
        publishSessionId,
        emit,
        runState,
        ingestion,
        firstTracePerf,
        firstTextPerf,
        mainEventId,
        isRemoteRun,
        appSemantics,
        mcpExecutionSnapshot,
        conversationStore,
        // A2：本会话已接受的规则按 sessionKey 保存在 userData 下，重开 Provider 进程时重新带上；
        // 同一个原生 id 换到别的 Provider／cwd／profile 下不会继承这次授权的规则。
        sessionPermissionRules: SessionPermissionRuleStore.inUserData(storageUserDataDir()).scopedBy(scopedSessionKey),
        catalogCwd,
        publishQuestionOpened,
        publishQuestionClosed,
        runs,
        requestRunStop,
        contextKey,
        setContextRevision: (value) => { contextRevision = value },
        getObservedSessionId: () => liveRunState.observedSessionId,
        sessionByContext,
        sessionRevisionByContext,
        bumpSessionRevision,
        cleanupProvisional,
        finalizeTurnDiff,
        cancelTurnDiff,
        sourceControl,
        assertSessionNotArchived,
        remoteRunIds,
        remoteRunLedgerIds,
        deleteRunAttachments,
        turnDiffCapture,
        sessionBaselineReady,
        startPerf,
        dockBadge,
        scopedSessionKey,
        renderer,
        windowCanReceive: rendererCanReceive(),
        boundedLiveRun,
        releaseSessionBaseline,
        interruptedState,
        canonicalLifecycle,
        assertLegacyConversationWriteAllowed
      })
      runtimeStartup.control.setDiffPreviewDemand = setDiffPreviewDemand
      setDiffPreviewDemand?.(runTraces.hasDemand(runId))
      liveRunState.armCheckpoint(liveRunState.observedSessionId)
      const { runProvider, requestRemoteStop, eventLog, getObservedProviderStartedAt, resolveSettled } = runtimeStartup
      const remoteState = createRemoteRunState({ isRemoteRun, runId, providerId, runtimeProvider, runState, getObservedSessionId: () => liveRunState.observedSessionId, isWindowFocused: () => renderer.isFocused(), dockBadge, scopedSessionKey, runs })
      const runTerminalState = remoteState.state
      remoteResult = remoteState.remoteResult
      const { finishRemote, markTerminalAttention } = remoteState
      const settleManagedConversation = createManagedConversationSettlement({ state: runTerminalState, providerId, resumed: Boolean(resume), managedConversation, handle, cwd, runId, displayPrompt, runState, userDataDir: storageUserDataDir() })
      const runtimePromise = startProviderAfterBaseline({
        turnDiffCapture, sessionBaselineReady, markReady: () => firstTextPerf.mark('git_baseline_ready'),
        runProvider: async () => {
          if (!host.observeNativeTranscript || !cwd) return runProvider()
          const legacyRotomProfiles = createPiProfileRuntime({ userDataDir: storageUserDataDir() })
          const legacyRotom = providerId === 'pi' && await isLegacyRotomReadProfile(agentProfileId, async (id) => {
            const profile = await legacyRotomProfiles.resolveLegacyRotomProfile(id)
            return profile ? { id: profile.id } : undefined
          })
          const finish = await host.observeNativeTranscript({
            runId, ledgerRunId: options.ledgerRunId, providerId, cwd, resume,
            ...(legacyRotom ? { legacyRotom: true } : {})
          })
          let sessionId: string | undefined
          try {
            const result = await runProvider()
            sessionId = result.externalSessionId
            return result
          } finally {
            await finish?.(sessionId ?? liveRunState.observedSessionId)
          }
        }
      })
      const completionContext = () => ({
        state: runTerminalState,
        providerId,
        agentProfileId,
        runtimeProvider,
        cwd,
        catalogCwd,
        runId,
        request,
        options,
        displayPrompt,
        attachments,
        runState,
        canonicalLifecycle,
        isRemoteRun,
        recordingRecoveryHint,
        recordingBlockedSessions,
        scopedSessionKey,
        renderer,
        emit,
        finishTurnWallTiming,
        finalizeTurnDiff,
        finalizeSessionDiff,
        persistLlmPerformance,
        observedProviderStartedAt: getObservedProviderStartedAt(),
        getObservedSessionId: () => liveRunState.observedSessionId,
        getResume: () => resume,
        publishSessionId,
        appSessionStore,
        mirrorSessionTranscript,
        ingestion,
        flushTraceSend,
        persistRunData,
        clearCheckpoint: liveRunState.clearCheckpoint,
        settleManagedConversation,
        finishRemote,
        markTerminalAttention,
        firstTextPerf,
        runs
      })
      // Provider settle, completion handling and local finalization are one ordered chain:
      // settlement is recorded first, finalization owns the registry entry last.
      const settlement: RunSettlementDeps = {
        onProviderSettled: () => {
          void liveRunState.stopCheckpoint()
          runState.providerSettled = true
          runState.localFinalizing = true
          runStopLifecycle.settle(runId)
        },
        finalizeTurnDiff,
        runState,
        runId,
        providerId,
        isRemoteRun,
        remote: remoteState,
        settleManagedConversation,
        interrupted: runtimeStartup.getInterrupted,
        flushTraceSend,
        renderer,
        recordingBlockedSessions,
        scopedSessionKey,
        recordingRecoveryHint,
        getObservedSessionId: () => liveRunState.observedSessionId,
        recordCatalogRow,
        resume,
        piRunDiagnostics: host.piRunDiagnostics,
        lifecycle: {
          runStopLifecycle, userQuestionBroker, runTraces, runs, forgetBoundedRun,
          releaseSessionBaseline, resolveSettled,
          clearDiffPreviewDemand: () => { runtimeStartup.control.setDiffPreviewDemand = undefined },
          closeEventLog: () => void eventLog?.close()
        },
        firstTracePerf, firstTextPerf,
        stopSignal: options.stopSignal,
        requestRemoteStop,
        remoteRunIds, remoteRunLedgerIds,
        ...(host.captureCheckpoint ? { captureCheckpoint: host.captureCheckpoint } : {})
      }
      attachRunSettlement(
        runtimePromise,
        (result) => handleRunCompletion(result, completionContext()),
        (error) => handleRunFailure(error, {
          ...completionContext(), handle, interrupted: runtimeStartup.getInterrupted(), publishTrace, mainEventId
        }),
        settlement
      )
      startPerf.finish({ attachments: attachments.length })
      return { runId, ...(runState.externalSessionId ? { externalSessionId: runState.externalSessionId } : {}) }
    })
    // Registration first: a run that starts outside its submitted directory (a prepared
    // worktree) is re-announced there, and that must precede `admitted`, so whoever waits
    // for admission already addresses the run where it really runs.
    options.onRegistered?.(started)
    options.onStarted?.(started.runId)
    return isRemoteRun ? await remoteResult! : started
  } catch (error) {
    startPerf.finish(undefined, 'error')
    firstTracePerf.finish(undefined, 'error')
    firstTextPerf.finish(undefined, 'error')
    throw error
  } finally {
    startLease?.release()
  }
}
