import type { RunRendererSink } from './trace-runtime'
import type { ActiveRun, TraceEvent } from '../../shared/trace'
import type { ProviderId } from '../../shared/provider'
import type { RuntimeProvider, NormalizedAgentStartRequest, AgentQuestionRequest, AgentPermissionMode, AgentIntervention } from '../../shared/runtime'
import type { RunControl } from './run-control'
import type { ProviderRunHandle } from '../providers/types'
import type { GitTurnDiffCapture } from '../git'
import type { ProviderRegistry } from '../providers/registry'
import type { PiRunDiagnostics } from '../providers/pi-run-diagnostics'
import type { ConversationStore, NativeSessionScope } from '../conversation-store'
import type { ManagedConversationStart } from '../conversation-service'
import type { PreparedAttachment } from '../attachment-store'
import type { McpExecutionSnapshot } from '../mcp-execution-trust'
import type { LiveTraceIngestion } from '../live-trace-ingestion'
import type { RunSteering } from '../run-steering'
import type { UserQuestionBroker } from '../user-question'
import type { AppRunStartOptions } from './run-frontdoor'
import type { PerformanceTrace } from '../performance-timing'
import { openProviderEventWriter } from '../provider-event-log'
import { createRunProvider } from './run-provider'
import type { SessionPermissionRuleAccess } from '../providers/types'
import { cancelGitTurnDiff } from '../git'
import { authorizedMcpExecution } from './trust'
import { storageUserDataDir } from '../storage-paths'

type StartRuns = { get: (runId: string) => { control: RunControl } | undefined; register: (state: ActiveRun, control: RunControl, options?: { focus?: boolean }) => void }
type StartSourceControl = { admitRun: (cwd: string | undefined, callback: () => void) => Promise<void> }
type StartHandle = { current: ProviderRunHandle | null }
export type { RunControl } from './run-control'
export type RunStartupDeps = {
  orchestration?: import('../providers/orchestration-injection').OrchestrationInjection
  piRunDiagnostics: PiRunDiagnostics
  options: AppRunStartOptions; providerId: ProviderId; runtimeProvider: RuntimeProvider; providerRegistry: ProviderRegistry
  adapter: ReturnType<ProviderRegistry['get']>; request: NormalizedAgentStartRequest; runtimePrompt: string
  managedConversation?: ManagedConversationStart; runId: string; cwd: string | undefined; agentProfileId?: string; resume?: string
  attachments: PreparedAttachment[]; codexHookTrust: Awaited<ReturnType<typeof import('./trust').resolveCodexHookTrust>>; openCodePluginTrust: Awaited<ReturnType<typeof import('./trust').resolveOpenCodePluginTrust>>
  managedInputTextHash?: string; displayPrompt: string; handle: StartHandle; steering: RunSteering
  userQuestionBroker: UserQuestionBroker; publishSessionId: (sessionId: string | undefined) => void; emit: (event: TraceEvent) => void
  runState: ActiveRun; ingestion: LiveTraceIngestion; firstTracePerf: PerformanceTrace; firstTextPerf: PerformanceTrace
  mainEventId: (prefix: string, runId: string) => string; isRemoteRun: boolean; appSemantics: boolean; permissionModeOverride?: AgentPermissionMode
  mcpExecutionSnapshot: McpExecutionSnapshot | null; conversationStore: () => ConversationStore; catalogCwd: string
  sessionPermissionRules?: SessionPermissionRuleAccess
  onBackgroundWake?: (wake: { taskIds: string[]; reason: 'continuation' | 'terminal' | 'cleared'; sessionId: string; cwd: string | undefined }) => void
  assertLegacyConversationWriteAllowed: (scope: NativeSessionScope) => Promise<void>
  publishQuestionOpened: (request: AgentQuestionRequest) => void
  publishQuestionClosed: (runId: string, questionId: string, intervention?: AgentIntervention) => void
  runs: StartRuns; requestRunStop: (runId: string) => void; contextKey: string
  setContextRevision: (value: number) => void; getObservedSessionId: () => string | undefined
  sessionByContext: Map<string, string>; sessionRevisionByContext: Map<string, number>; bumpSessionRevision: (key: string) => void
  cleanupProvisional: () => void; finalizeTurnDiff: () => Promise<void>; cancelTurnDiff: () => Promise<void>
  sourceControl: StartSourceControl; canonicalLifecycle: boolean; assertSessionNotArchived: (ids: readonly (string | null | undefined)[]) => void
  remoteRunIds: Set<string>; remoteRunLedgerIds: Map<string, string>
  deleteRunAttachments: (userDataDir: string, runId: string) => void; turnDiffCapture: Promise<GitTurnDiffCapture>; sessionBaselineReady: Promise<unknown>
  startPerf: PerformanceTrace; dockBadge: { view: (key: string, focused: boolean) => void }; scopedSessionKey: (id: string) => string
  renderer: RunRendererSink; windowCanReceive: boolean; boundedLiveRun: (run: ActiveRun) => ActiveRun
  releaseSessionBaseline?: () => void; interruptedState: { value: boolean }
}
/**
 * Where a Provider question is answered. The App's own run asks in its window, but a
 * daemon has no window: for a run it executes, the question travels through the ledger
 * and whoever submits the run answers it - even when the grant is the App's own local
 * one. The window stays the only option when no ledger seam exists at all.
 */
export function questionsGoToWindow(input: { appSemantics: boolean; windowCanReceive: boolean; hasLedgerInput: boolean }): boolean {
  if (!input.appSemantics) return false
  return input.windowCanReceive || !input.hasLedgerInput
}

export function startProviderAfterBaseline<T>(deps: { turnDiffCapture: Promise<unknown>; sessionBaselineReady: Promise<unknown>; markReady: () => void; runProvider: () => Promise<T> }): Promise<T> {
  return Promise.all([deps.turnDiffCapture, deps.sessionBaselineReady]).then(() => {
    deps.markReady()
    return deps.runProvider()
  })
}

export async function startRunProviderAndRegister(deps: RunStartupDeps) {
  const {
    options,
    providerId,
    runtimeProvider,
    providerRegistry,
    piRunDiagnostics,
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
    managedInputTextHash,
    displayPrompt,
    handle,
    steering,
    userQuestionBroker,
    publishSessionId,
    emit,
    runState,
    ingestion,
    firstTracePerf,
    firstTextPerf,
    windowCanReceive,
    mainEventId,
    isRemoteRun,
    mcpExecutionSnapshot,
    conversationStore,
    sessionPermissionRules,
    catalogCwd,
    publishQuestionOpened,
    publishQuestionClosed,
    runs,
    requestRunStop,
    contextKey,
    setContextRevision,
    getObservedSessionId,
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
    boundedLiveRun,
    releaseSessionBaseline,
    interruptedState,
    canonicalLifecycle,
    assertLegacyConversationWriteAllowed,
    appSemantics
  } = deps
  let interrupted = interruptedState.value
  const eventLog = openProviderEventWriter(`${providerId}-${runId}`)
  const stopLatch = new AbortController()
  const requestStop = (): void => {
    interrupted = true
    if (!stopLatch.signal.aborted) stopLatch.abort()
    handle.current?.interrupt()
  }
  const requestRemoteStop = (): void => {
    if (runs.get(runId)) requestRunStop(runId)
    else requestStop()
  }
  if (options.stopSignal && !options.stopSignal.aborted) options.stopSignal.addEventListener('abort', requestRemoteStop)
  let observedProviderStartedAt: string | undefined
  const runProvider = createRunProvider({
    restartNote: options.restartNote,
    ...(deps.orchestration ? { orchestration: deps.orchestration } : {}),
    providerId, runtimeProvider, providerRegistry, piRunDiagnostics, adapter, request, runtimePrompt, managedConversation, runId, cwd, agentProfileId, resume, attachments, codexHookTrust, openCodePluginTrust, managedInputTextHash, displayPrompt, eventLog, handle, steering, interrupted: () => interrupted, requestStop, stopLatch, stopSignal: options.stopSignal, requestUserInput: options.requestUserInput ?? (async (request, signal) => userQuestionBroker.request(request, signal)), ...(sessionPermissionRules ? { sessionPermissionRules } : {}), ...(deps.onBackgroundWake ? { onBackgroundWake: deps.onBackgroundWake } : {}), askWindow: questionsGoToWindow({ appSemantics, windowCanReceive, hasLedgerInput: Boolean(options.requestUserInput) }), publishSessionId, emit, runState, ingestion, firstTracePerf, firstTextPerf, mainEventId, userQuestionBroker, permissionModeOverride: options.permissionModeOverride, mcpExecutionSnapshot, conversationStore: conversationStore(), catalogCwd, assertLegacyConversationWriteAllowed: (scope) => assertLegacyConversationWriteAllowed(scope as NativeSessionScope), authorizeMcpExecution: (snapshot) => authorizedMcpExecution(snapshot as McpExecutionSnapshot | null), publishQuestionOpened, publishQuestionClosed, setProviderStartedAt: (value) => { observedProviderStartedAt = value }
  })

  let resolveSettled: (() => void) | undefined
  const settled = new Promise<void>((resolve) => { resolveSettled = resolve })
  const control: RunControl = {
    runId,
    providerId,
    interrupt: requestStop,
    forceKill: () => {
      requestStop()
      handle.current?.forceKill()
    },
    forceKillScope: () => handle.current?.forceKillScope,
    exclusiveKillAvailable: () => handle.current?.exclusiveKillAvailable?.() === true,
    stopBackgroundTask: (taskId, options) => handle.current?.stopBackgroundTask?.(taskId, options) ?? Promise.resolve({ status: 'unavailable', message: '当前 Provider 不支持单任务停止。' }),
    inspectBackgroundTask: (taskId, options) => handle.current?.inspectBackgroundTask?.(taskId, options) ?? Promise.resolve({ status: 'unavailable', message: '当前 Provider 不支持任务详情。' }),
    // A managed turn uses the same native steer as any other run: the Provider's own capability
    // decides whether the text is delivered live, and its accepted order is projected by settlement.
    steer: (input) => steering.submit(input),
    cwd,
    resume,
    getExternalSessionId: () => handle.current?.getExternalSessionId(),
    getProviderTurnId: () => handle.current?.getProviderTurnId?.(),
    canonicalLifecycle,
    runtimeProvider,
    runState,
    adoptSession: () => {
      if (managedConversation) throw new Error('统一对话不能由旧会话入口接管，请打开其稳定对话条目')
      if (!contextKey) return
      bumpSessionRevision(contextKey)
      setContextRevision(sessionRevisionByContext.get(contextKey) ?? 0)
      const observed = getObservedSessionId()
      if (observed) sessionByContext.set(contextKey, observed)
      else sessionByContext.delete(contextKey)
    },
    cleanupProvisional,
    finalizeTurnDiff,
    cancelTurnDiff,
    settled
  }
  if (providerId === 'pi' || providerId === 'rotom') piRunDiagnostics.record(runId, 'main_registration')
  try {
    if (isRemoteRun) {
      remoteRunIds.add(runId)
      if (options.ledgerRunId) remoteRunLedgerIds.set(runId, options.ledgerRunId)
    }
    const register = () => {
      assertSessionNotArchived([request.expectedExternalSessionId, resume, runId])
      runs.register(runState, control, isRemoteRun || managedConversation || options.workspaceAdmission ? { focus: false } : undefined)
    }
    if (options.workspaceAdmission) {
      // The commonDir reservation stays held through trust and both baseline outcomes.
      await Promise.all([turnDiffCapture, sessionBaselineReady])
      await options.workspaceAdmission.admit(register)
    } else await sourceControl.admitRun(cwd, register)
    if (providerId === 'pi' || providerId === 'rotom') piRunDiagnostics.record(runId, 'main_registered')
  } catch (error) {
    if (isRemoteRun) {
      remoteRunIds.delete(runId)
      remoteRunLedgerIds.delete(runId)
    }
    releaseSessionBaseline?.()
    try { cleanupProvisional() } catch { /* preserve the original registration error */ }
    deleteRunAttachments(storageUserDataDir(), runId)
    try { await cancelGitTurnDiff(await turnDiffCapture) } catch { /* preserve the original registration error */ }
    throw error
  }
  startPerf.mark('run_registered')
  firstTextPerf.mark('run_registered')
  if (!isRemoteRun && !managedConversation && !options.workspaceAdmission) dockBadge.view(scopedSessionKey(resume ?? runId), renderer.isFocused())
  if (!isRemoteRun && !managedConversation && !options.workspaceAdmission) {
    try {
      renderer.send('agent:focusedRun', boundedLiveRun(runState))
    } catch (error) {
      console.warn('[scry] focused run renderer notification failed:', runId, error)
    }
  }
  return { runProvider, requestStop, requestRemoteStop, eventLog, getInterrupted: () => interrupted, getObservedProviderStartedAt: () => observedProviderStartedAt, control, settled, resolveSettled }
}
