import { lstat, realpath as realpathAsync } from 'node:fs/promises'
import { homedir } from 'node:os'
import type { ProviderRunRequest, ProviderRunResult } from './types'
import type { PiAgentProfile } from '../pi-agent-profiles'
import type { TraceEvent } from '../../shared/trace'
import { type AgentSteerResult } from '../../shared/runtime'
import { billingProviderForUpstream } from '../../shared/billing'
import { AgentRuntimeError } from '../run-outcome'
import { readPiCreditUsage } from '../pi-credit-projection'
import { shellEnv, shellEnvError } from '../claude-locate'
import { HistoricalInput } from './historical-input'
import { PiQuestionnaire } from './pi-questionnaire'
import { type JsonRecord } from './pi-shared'
import { PI_BOOTSTRAP_MAX_BYTES, PI_HISTORY_EXTENSION_SHA256, PI_RPC_MAX_FRAME_BYTES, fileDigest, piContinuationKey, piLauncherFingerprint, piRpcEnvironment } from './pi-runtime'
import { PiRpcProcess, PiRpcCommandError, PiRecorderError, RotomRpcPool, piEvent } from './pi-rpc'
import type { PiRunState } from './pi-types'
import { attachPiEventHandlers } from './pi-run-events'
import { attachPiNativeTurns, type PiNativeTurnHost } from './pi-native-turn'
import { runPiAgentSuccess } from './pi-run-success'
import { piRpcArgs } from './pi-catalog'
import { piExtensionEnv, piHistoryAuthority, piMayReuse } from './pi-history-authority'
import { PiBridgeChannel, piBridgeResource } from './pi-bridge'
import type { UsageAggregate } from './pi-usage'
import type { PiRunDiagnosticPhase } from './pi-run-diagnostics'

export async function runPiAgent(
  profile: PiAgentProfile,
  request: ProviderRunRequest,
  state: PiRunState,
  maxFrameBytes = PI_RPC_MAX_FRAME_BYTES,
  rotomPool?: RotomRpcPool,
  history = new HistoricalInput(request),
  historyExtensionPath?: string,
  bridgeExtensionPath?: string,
  nativeHost?: () => PiNativeTurnHost | undefined
): Promise<ProviderRunResult> {
  const providerId: 'pi' | 'rotom' = state.providerId === 'rotom' ? 'rotom' : 'pi'
  const productLabel = providerId === 'rotom' ? 'Rotom' : 'Pi'
  if (request.permissionMode !== 'full_access') {
    throw new AgentRuntimeError(`${productLabel} 只支持显式选择“本机完全访问”后运行`, {
      provider: 'pi_rpc',
      stage: 'frontdoor',
      cwd: request.cwd,
      nextAction: `在权限选择器中选择“本机完全访问”；${productLabel} 没有可映射的内置沙箱或审批模式`
    })
  }
  if (state.stopped) return { stopped: true, status: 'interrupted' }
  state.diagnostics?.record(request.runId, 'environment')
  const baseEnv = shellEnv()
  const launchShellEnvError = shellEnvError()
  const launcher = request.expectedContinuationKey ? undefined : await piLauncherFingerprint(profile, providerId)
  const env = await piRpcEnvironment(profile, baseEnv, providerId)
  const continuationKey = request.expectedContinuationKey
    ? await piContinuationKey(profile, request.cwd, env, providerId) : undefined
  if (request.expectedContinuationKey && continuationKey !== request.expectedContinuationKey) {
    throw new Error(`${productLabel} 接续身份已变化，请重新预览`)
  }
  // Stop may arrive while resolving the profile or probing Node. Do not spawn after that stop.
  if (state.stopped) return { stopped: true, status: 'interrupted' }
  const args = piRpcArgs({ session: request.resume })
  const launchEnv = { ...env }
  // The Bridge is a Scry-owned extension. A missing or invalid file degrades the bridge, not the
  // run: standard RPC, questions and tool rendering keep working.
  const bridgeResource = bridgeExtensionPath ? await piBridgeResource(bridgeExtensionPath) : undefined
  if (bridgeResource) args.push('--extension', bridgeResource.path)
  const authority = piHistoryAuthority(request)
  if (authority) {
    if (!historyExtensionPath) throw new Error(`${productLabel} 历史检索扩展不可用，输入未投递`)
    const info = await lstat(historyExtensionPath)
    if (!info.isFile() || info.isSymbolicLink() || info.size > PI_BOOTSTRAP_MAX_BYTES ||
      await fileDigest(historyExtensionPath) !== PI_HISTORY_EXTENSION_SHA256) throw new Error(`${productLabel} 历史检索扩展身份不匹配，输入未投递`)
    if (request.resume && !request.orchestration) await rotomPool?.invalidate({ providerId, cwd: request.cwd, agentProfileId: profile.id, externalSessionId: request.resume })
    args.push('--extension', await realpathAsync(historyExtensionPath))
    Object.assign(launchEnv, piExtensionEnv(authority, request.orchestration))
  }
  const mayReuse = piMayReuse(request)
  state.diagnostics?.record(request.runId, 'pool_lookup')
  const resourceFingerprint = JSON.stringify([bridgeResource?.digest, launcher])
  const pooledRpc = mayReuse
    ? await rotomPool?.take(profile, request.cwd, request.resume, launchEnv, continuationKey, resourceFingerprint)
    : undefined
  if (state.stopped) {
    await pooledRpc?.close()
    return { stopped: true, status: 'interrupted' }
  }
  // A request directory exists only for a process this run actually spawns. A pool hit must not
  // leave an unused directory or nonce behind.
  const bridgeChannel = !pooledRpc && bridgeResource ? await PiBridgeChannel.create(request.resume) : undefined
  const rpc = pooledRpc ?? PiRpcProcess.start(
    profile, args, launchEnv, request.cwd, maxFrameBytes, undefined, bridgeChannel?.env, providerId)
  if (state.diagnostics) rpc.observer.attachUnlinkedNotificationSink(state.diagnostics)
  if (bridgeChannel) rpc.observer.attachBridge(bridgeChannel)
  state.rpc = rpc
  const nativeIdentity = {
    profileId: profile.id,
    providerId,
    cwd: request.cwd,
    sessionId: request.resume ?? '',
    ...(continuationKey ? { continuationKey } : {})
  }
  let retainRpc = false
  let historyReaderReady = false
  const usage: UsageAggregate = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    cost: 0,
    allCostKnown: true,
    allCacheUsageKnown: true,
    byModel: new Map()
  }
  const modelContextWindows = new Map<string, number>()
  const abortController = new AbortController()
  let stagedCustomAnswer: { value: string; inputTitles: string[] } | undefined
  const questionnaires = new Map<string, PiQuestionnaire>()
  const toolNames = new Map<string, string>()
  const toolStarts = new Map<string, number>()
  let streamedText = false
  let streamedThinking = false
  let assistantMessageSequence = 0
  let assistantMessageId: string | undefined
  let assistantFirstContentAtMs: number | undefined
  let assistantToolCallIds = new Set<string>()
  let toolTermination: TraceEvent['toolTermination']
  const nextAssistantMessageId = (message: JsonRecord): string => {
    const upstreamId = typeof message.id === 'string' && message.id.trim() ? message.id.trim() : undefined
    return upstreamId ? `pi:${upstreamId}` : `pi:${request.runId}:assistant-${++assistantMessageSequence}`
  }
  const currentAssistantMessageId = (message: JsonRecord = {}): string => {
    assistantMessageId ??= nextAssistantMessageId(message)
    return assistantMessageId
  }
  let agentStarted = false
  let extensionCommand: string | undefined
  let extensionCommandError: string | undefined
  let agentSettled = false
  let agentEnded = false
  /** The Provider reached native idle, so this run waits only for child evidence. */
  let nativeIdle = false
  /** C3: the run settled at the answer; the kept process still reports a child. */
  let backgroundPendingAtSettle = false
  const syncBackground = (sessionId: string): void => {
    if (!sessionId || !rotomPool) return
    const taskIds = [
      ...rpc.observer.backgroundPinIds(),
      ...rpc.observer.tasks.pendingDeliveries().map((delivery) => `delivery:${delivery.deliveryId}`)
    ]
    rotomPool.syncBackgroundTasks(profile, request.cwd, sessionId, continuationKey, taskIds)
  }
  rpc.installSessionMonitor(() => attachPiNativeTurns(rpc, nativeIdentity, nativeHost ?? (() => undefined), syncBackground))
  const bindObserverSession = (sessionId: string): void => {
    if (!sessionId) return
    nativeIdentity.sessionId = sessionId
    bridgeChannel?.bindSession(sessionId)
    rpc.bindObserver({
      sessionId,
      runId: request.runId,
      emit: (event) => request.emit(event),
      onTasks: (work) => {
        emitBackground(work)
        // Native/intercom/none results never call onWake, so the pin must follow every task
        // and delivery change instead of waiting for a host wake.
        syncBackground(sessionId)
      },
      onWake: (wake) => {
        // Only the reported runs are settled; deferred runs of the same settle keep polling.
        rpc.observer.clearTrackedWork(wake.taskIds)
        syncBackground(sessionId)
        request.onBackgroundWake?.({ taskIds: wake.taskIds, reason: wake.reason, sessionId, cwd: request.cwd })
      }
    })
  }
  let steerCapabilityEmitted = false
  let steerPending = false
  let resolveAgentCycleEnd!: () => void
  let agentCycleEnd = new Promise<void>(resolve => { resolveAgentCycleEnd = resolve })
  let settledResolve: (() => void) | undefined
  const settled = new Promise<void>((resolve) => { settledResolve = resolve })
  let rpcFailureReject: ((error: Error) => void) | undefined
  const rpcFailure = new Promise<never>((_resolve, reject) => { rpcFailureReject = reject })
  void rpcFailure.catch(() => undefined)
  const offFailure = rpc.onFailure((error) => rpcFailureReject?.(error))
  let diagnosticPhase: PiRunDiagnosticPhase = 'initial_state'
  let lastNativeLifecycle: 'agent_start' | 'agent_end' | 'agent_settled' | undefined
  let lastNativeLifecycleAt: string | undefined
  const diagnose = (phase = diagnosticPhase): void => {
    diagnosticPhase = phase
    state.diagnostics?.record(request.runId, phase, {
      rpcPid: rpc.child.pid, agentStarted, agentEnded, agentSettled, nativeIdle,
      backgroundPending: rpc.observer.tasks.pending, stopRequested: state.stopped,
      lastNativeLifecycle, lastNativeLifecycleAt
    })
  }
  let runFinalized = false
  const emitBackground = (work: ReturnType<typeof rpc.observer.backgroundWork>): void => {
    if (!work) return
    // A wake or a late failure after the run returned is a session fact, not a new run phase;
    // recording it would overwrite `provider_returned` with stale cleanup state.
    if (!runFinalized) diagnose()
    request.emit(piEvent(request.runId, {
      kind: 'harness', stage: 'runtime:background_work', backgroundWork: {
        ...work,
        ...(state.sessionId ? { sessionId: state.sessionId } : {}),
        agentProfileId: profile.id,
        ...(request.cwd ? { cwd: request.cwd } : {})
      },
      runtimeMetadata: { source: work.tasks.some(task => task.kind === 'command') ? 'pi_session_tasks' : 'pi_subagents_async_status_v1' }
    }))
  }
  // Bind after the trace sink exists: a pool hit may already carry task evidence.
  bindObserverSession(request.resume ?? '')
  const eventContext = {
    rpc,
    request,
    state,
    emitBackground,
    get agentEnded() { return agentEnded },
    set agentEnded(value: typeof agentEnded) { agentEnded = value },
    get agentSettled() { return agentSettled },
    set agentSettled(value: typeof agentSettled) { agentSettled = value },
    get agentCycleEnd() { return agentCycleEnd },
    set agentCycleEnd(value: typeof agentCycleEnd) { agentCycleEnd = value },
    get resolveAgentCycleEnd() { return resolveAgentCycleEnd },
    set resolveAgentCycleEnd(value: typeof resolveAgentCycleEnd) { resolveAgentCycleEnd = value },
    get settledResolve() { return settledResolve },
    set settledResolve(value: typeof settledResolve) { settledResolve = value },
    get nativeIdle() { return nativeIdle },
    set nativeIdle(value: typeof nativeIdle) { nativeIdle = value },
    get backgroundPendingAtSettle() { return backgroundPendingAtSettle },
    set backgroundPendingAtSettle(value: typeof backgroundPendingAtSettle) { backgroundPendingAtSettle = value },
    backgroundSettled: () => bindObserverSession(state.sessionId ?? request.resume ?? ''),
    get agentStarted() { return agentStarted },
    set agentStarted(value: typeof agentStarted) { agentStarted = value },
    get steerCapabilityEmitted() { return steerCapabilityEmitted },
    set steerCapabilityEmitted(value: typeof steerCapabilityEmitted) { steerCapabilityEmitted = value },
    get steerPending() { return steerPending },
    set steerPending(value: typeof steerPending) { steerPending = value },
    get streamedText() { return streamedText },
    set streamedText(value: typeof streamedText) { streamedText = value },
    get streamedThinking() { return streamedThinking },
    set streamedThinking(value: typeof streamedThinking) { streamedThinking = value },
    get assistantToolCallIds() { return assistantToolCallIds },
    set assistantToolCallIds(value: typeof assistantToolCallIds) { assistantToolCallIds = value },
    get toolTermination() { return toolTermination },
    set toolTermination(value: typeof toolTermination) { toolTermination = value },
    get assistantMessageId() { return assistantMessageId },
    set assistantMessageId(value: typeof assistantMessageId) { assistantMessageId = value },
    get assistantFirstContentAtMs() { return assistantFirstContentAtMs },
    set assistantFirstContentAtMs(value: typeof assistantFirstContentAtMs) { assistantFirstContentAtMs = value },
    get extensionCommand() { return extensionCommand },
    set extensionCommand(value: typeof extensionCommand) { extensionCommand = value },
    get extensionCommandError() { return extensionCommandError },
    set extensionCommandError(value: typeof extensionCommandError) { extensionCommandError = value },
    get historyReaderReady() { return historyReaderReady },
    set historyReaderReady(value: typeof historyReaderReady) { historyReaderReady = value },
    get stagedCustomAnswer() { return stagedCustomAnswer },
    set stagedCustomAnswer(value: typeof stagedCustomAnswer) { stagedCustomAnswer = value },
    nextAssistantMessageId,
    currentAssistantMessageId,
    usage,
    modelContextWindows,
    questionnaires,
    abortController,
    toolNames,
    toolStarts
  }
  const off = attachPiEventHandlers(eventContext)
  // Observe after canonical handlers so the snapshot includes their effective state.
  const offDiagnostic = rpc.onEvent(event => {
    if (event.type === 'agent_start' || event.type === 'agent_end' || event.type === 'agent_settled') {
      lastNativeLifecycle = event.type
      lastNativeLifecycleAt = new Date().toISOString()
      diagnose()
    }
  })
  const uncertainSteer = (message: string): AgentSteerResult => {
    state.steerAdmissionUncertain = true
    return { status: 'unknown', message }
  }
  state.steer = async (input) => {
    if (state.stopped) return { status: 'rejected', message: `${productLabel} run 已停止，steer 未发送` }
    if (agentSettled || agentEnded) return { status: 'rejected', message: `${productLabel} agent 已结束，steer 未发送` }
    if (!agentStarted) return { status: 'unavailable', message: `${productLabel} agent 尚未进入 active run` }
    const images = input.attachments.map((attachment) => ({
      type: 'image',
      data: attachment.dataBase64,
      mimeType: attachment.mimeType
    }))
    steerPending = true
    state.steerDispatched = true
    const cycleEnd = agentCycleEnd
    try {
      const outcome = await Promise.race([
        rpc.send({ type: 'steer', message: input.prompt, ...(images.length > 0 ? { images } : {}) })
          .then(() => 'ack' as const),
        cycleEnd.then(() => 'ended' as const)
      ])
      // Pi's RPC response has no turn guard. Once agent_end/settled wins the race, the
      // message may have been admitted to a future idle queue; never report it accepted.
      if (outcome === 'ended' || cycleEnd !== agentCycleEnd || agentEnded || agentSettled || state.stopped) {
        return uncertainSteer(`${productLabel} agent 在 steer 确认前结束，消息归属未知`)
      }
      return { status: 'accepted', providerTurnId: state.providerTurnId }
    } catch (error) {
      if (cycleEnd !== agentCycleEnd || agentEnded || agentSettled || state.stopped) {
        return uncertainSteer(`${productLabel} agent 在 steer 确认前结束，消息归属未知`)
      }
      if (error instanceof PiRpcCommandError) {
        return { status: 'rejected', message: `${productLabel} steer 被 Provider 拒绝：${error.message}` }
      }
      // Timeout, process exit and stdin write failures do not prove whether Pi admitted it.
      return uncertainSteer(`${productLabel} steer admission 未知：${(error as Error).message}`)
    } finally {
      steerPending = false
    }
  }
  const startedAt = Date.now()
  let resultEmitted = false
  const emitUsageResult = (fields: Partial<Pick<TraceEvent, 'text' | 'isError' | 'terminationReason' | 'providerStopReason' | 'toolTermination'>>, partial = false): void => {
    resultEmitted = true
    request.emit(piEvent(request.runId, {
      kind: 'harness', stage: 'result',
      tokensIn: usage.input, tokensOut: usage.output,
      cacheReadTokens: usage.allCacheUsageKnown ? usage.cacheRead : undefined,
      cacheCreationTokens: usage.allCacheUsageKnown ? usage.cacheWrite : undefined,
      reasoningTokens: usage.reasoning,
      contextTokens: usage.lastContextTokens, contextModel: usage.lastContextModel,
      contextProvider: usage.lastContextProvider,
      contextUsageSource: usage.contextUsageSource, contextUsageQuality: usage.contextUsageQuality,
      costUsd: usage.allCostKnown && usage.byModel.size > 0 ? usage.cost : undefined,
      costSource: usage.allCostKnown && usage.byModel.size > 0 ? 'price_table' : undefined,
      costConfidence: usage.allCostKnown && usage.byModel.size > 0 ? 'estimated' : undefined,
      costUnit: usage.allCostKnown && usage.byModel.size > 0 ? 'usd' : undefined,
      billingProvider: billingProviderForUpstream(usage.upstreamProvider),
      modelUsage: [...usage.byModel.values()], upstreamProvider: usage.upstreamProvider,
      providerId, usageSource: 'pi_rpc', durationMs: Date.now() - startedAt,
      runtimeMetadata: {
        agentProfileId: profile.id, sessionFile: state.sessionFile ?? null,
        model: usage.model ?? null, provider: usage.upstreamProvider ?? null,
        stderrTail: rpc.stderrTail() || null, transportError: usage.lastTransportError ?? null,
        shellEnvError: launchShellEnvError ?? null,
        ...(partial ? { usageCoverage: 'partial' } : {})
      },
      ...fields
    }))
  }
  rpc.beginForegroundTurn()
  try {
    const result = await runPiAgentSuccess({
      profile,
      request,
      state,
      rpc,
      diagnose,
      usage,
      get launchShellEnvError() { return launchShellEnvError },
      get agentSettled() { return agentSettled },
      env,
      get retainRpc() { return retainRpc },
      set retainRpc(value: boolean) { retainRpc = value },
      emitUsageResult,
      modelContextWindows,
      get extensionCommand() { return extensionCommand },
      set extensionCommand(value: string | undefined) { extensionCommand = value },
      get extensionCommandError() { return extensionCommandError },
      get historyReaderReady() { return historyReaderReady },
      set historyReaderReady(value: boolean) { historyReaderReady = value },
      history,
      startedAt,
      get toolTermination() { return toolTermination },
      get agentStarted() { return agentStarted },
      toolNames,
      settled,
      rpcFailure,
      mayReuse,
      bindObserverSession
    })
    if (rpc.observer.nativeContinuationAt) {
      backgroundPendingAtSettle = false
      rpc.observer.clearTrackedWork()
    }
    return result
  } catch (error) {
    // Transport failure/stop can bypass agent_settled after completed requests
    // already supplied metering. Keep that observed lower bound, once, without
    // claiming a successful run or inventing unobserved in-flight usage.
    if (!resultEmitted && usage.byModel.size > 0) emitUsageResult({
      isError: !state.stopped, text: state.stopped ? `${productLabel} interrupted; observed usage only` : String((error as Error).message)
    }, true)
    if (state.stopped && !(error instanceof PiRecorderError)) return {
      externalSessionId: state.persistedSessionId,
      providerTurnId: state.providerTurnId,
      stopped: true,
      status: 'interrupted',
      ...(state.recordingFailure ? { recordingFailure: state.recordingFailure } : {})
    }
    if (error instanceof AgentRuntimeError) throw error
    const recorderFailure = error instanceof PiRecorderError
    throw new AgentRuntimeError(String((error as Error).message), {
      provider: 'pi_rpc',
      stage: recorderFailure ? 'ledger' : 'runtime',
      cwd: request.cwd,
      nextAction: recorderFailure
        ? '运行 scry doctor 检查工作区记录；升级 Recorder 后重试'
        : `检查该轮 ${productLabel} Provider 结果、launcher 与 stderr 后重试`
    })
  } finally {
    rpc.endForegroundTurn()
    // Finish the observed Credit snapshot before main persists this run, including stop/failure.
    // No per-message full transcript reads and no additional RPC entry snapshots.
    if (state.persistedSessionId && state.providerTurnId && [...usage.byModel.values()].some((row) => row.upstreamProvider === 'qoder')) {
      const credits = await readPiCreditUsage({
        cwd: request.cwd || homedir(), sessionId: state.persistedSessionId, sessionFile: state.sessionFile, providerId,
        turns: [{ runId: request.runId, providerTurnId: state.providerTurnId }]
      })
      const creditUsage = credits.get(request.runId)
      // Do not create a billing row when no native request was observed. The
      // existing missing-evidence state stays unavailable, never a zero charge.
      if (creditUsage?.value?.amount != null || (creditUsage?.value?.missingRequests ?? 0) > 0) {
        request.emit(piEvent(request.runId, { kind: 'harness', stage: 'credit_usage', creditUsage }))
      }
    }
    diagnose('rpc_cleanup')
    // One final projection: a cleared/absent child stays visible as unconfirmed, never as success.
    emitBackground(rpc.observer.backgroundWork())
    runFinalized = true
    offDiagnostic()
    off()
    offFailure()
    abortController.abort()
    // C3: an answer that settled while the Provider still reported a child keeps the process instead of
    // holding the run open.
    const backgroundTaskIds = [
      ...rpc.observer.backgroundPinIds(),
      ...rpc.observer.tasks.pendingDeliveries().map((delivery) => `delivery:${delivery.deliveryId}`)
    ]
    const watchBackground = (backgroundPendingAtSettle || backgroundTaskIds.length > 0) && !state.stopped && rpc.reusable()
    if ((retainRpc || watchBackground) && state.sessionId && rotomPool) {
      rotomPool.keep(
        profile,
        request.cwd,
        state.sessionId,
        rpc,
        launchEnv,
        continuationKey,
        resourceFingerprint,
        request.orchestration?.releaseKey
      )
      if (watchBackground) rpc.observer.retainBackgroundControl()
      syncBackground(state.sessionId)
      if (watchBackground) emitBackground(rpc.observer.sessionWork())
    } else {
      // Nothing keeps the process, so nothing can report the child: the host is not told of a wake.
      await rpc.close()
    }
    if (state.rpc === rpc) state.rpc = undefined
  }
}
