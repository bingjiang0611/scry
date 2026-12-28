import type { TraceEvent } from '../../shared/trace'
import type { PiRunState } from './pi-types'
import type { PiRpcProcess } from './pi-rpc'
import { handlePiEvent, type PiEventHandlerContext } from './pi-run-events'
import type { ProviderRunRequest } from './types'
import type { UsageAggregate } from './pi-usage'
import type { JsonRecord } from './pi-shared'
import { billingProviderForUpstream } from '../../shared/billing'
import { piEvent } from './pi-rpc'

export interface PiNativeTurnMeta {
  profileId: string
  providerId?: import('../../shared/provider').ProviderId
  cwd: string | undefined
  sessionId: string
  continuationKey?: string
  startedAt: number
}

export interface PiNativeTurnResult {
  status: 'completed' | 'failed' | 'interrupted'
  error?: string
  externalSessionId?: string
  backgroundWork?: () => Promise<import('../../shared/background-work').BackgroundWork | undefined>
}

export interface PiNativeTurnBinding {
  runId: string
  emit: (event: TraceEvent) => void
  finish: (result: PiNativeTurnResult) => void
  background?: (work: import('../../shared/background-work').BackgroundWork) => void
}

export interface PiNativeTurnHost {
  start: (meta: PiNativeTurnMeta, abort: () => void) => PiNativeTurnBinding | undefined
}

interface NativeState {
  ctx: PiEventHandlerContext
  binding: PiNativeTurnBinding
  meta: PiNativeTurnMeta
}

export function attachPiNativeTurns(
  rpc: PiRpcProcess,
  identity: Omit<PiNativeTurnMeta, 'startedAt'>,
  host: () => PiNativeTurnHost | undefined,
  syncBackground?: (sessionId: string) => void
): () => void {
  let native: NativeState | undefined
  const offSession = rpc.onSessionEvent((event, foreground) => {
    if (native) {
      handlePiEvent(native.ctx, event)
      native.binding.background?.(rpc.observer.backgroundWork())
      if (event.type === 'agent_settled') finish(event.aborted === true ? 'interrupted' : 'completed')
      return true
    }
    if (event.type !== 'agent_start' || foreground) return false
    const meta = { ...identity, sessionId: identity.sessionId, startedAt: Date.now() }
    const binding = host()?.start(meta, () => {
      rpc.notify({ type: 'abort' })
    })
    if (!binding) return true
    native = { binding, ctx: createContext(rpc, binding, meta), meta }
    rpc.bindObserver?.({
      sessionId: identity.sessionId,
      runId: binding.runId,
      emit: binding.emit,
      onTasks: (work) => {
        binding.background?.(work)
        syncBackground?.(identity.sessionId)
      }
    })
    handlePiEvent(native.ctx, event)
    return true
  })
  const finish = (status: PiNativeTurnResult['status'], error?: string): void => {
    const current = native
    if (!current) return
    native = undefined
    emitNativeUsageResult(current.ctx, current.meta, status)
    current.binding.finish({ status, externalSessionId: identity.sessionId, ...(error ? { error } : {}), backgroundWork: () => rpc.observer.refreshBackgroundWork?.() ?? Promise.resolve(undefined) })
  }
  const offFailure = rpc.onFailure((failure) => finish('failed', failure.message))
  return () => {
    offSession()
    offFailure()
    finish('interrupted', 'Pi 进程已关闭')
  }
}

function emitNativeUsageResult(
  ctx: PiEventHandlerContext,
  meta: PiNativeTurnMeta,
  status: PiNativeTurnResult['status']
): void {
  const usage = ctx.usage
  const hasCost = usage.allCostKnown && usage.byModel.size > 0
  ctx.request.emit(piEvent(ctx.request.runId, {
    kind: 'harness', stage: 'result', providerId: meta.providerId ?? 'pi',
    tokensIn: usage.input, tokensOut: usage.output,
    cacheReadTokens: usage.allCacheUsageKnown ? usage.cacheRead : undefined,
    cacheCreationTokens: usage.allCacheUsageKnown ? usage.cacheWrite : undefined,
    reasoningTokens: usage.reasoning,
    contextTokens: usage.lastContextTokens,
    contextModel: usage.lastContextModel,
    contextProvider: usage.lastContextProvider,
    contextUsageSource: usage.contextUsageSource,
    contextUsageQuality: usage.contextUsageQuality,
    costUsd: hasCost ? usage.cost : undefined,
    costSource: hasCost ? 'price_table' : undefined,
    costConfidence: hasCost ? 'estimated' : undefined,
    costUnit: hasCost ? 'usd' : undefined,
    billingProvider: billingProviderForUpstream(usage.upstreamProvider),
    modelUsage: [...usage.byModel.values()],
    upstreamProvider: usage.upstreamProvider,
    usageSource: 'pi_rpc',
    durationMs: Date.now() - meta.startedAt,
    ...(status !== 'completed' ? { isError: status === 'failed' } : {}),
    runtimeMetadata: {
      agentProfileId: meta.profileId,
      model: usage.model ?? null,
      provider: usage.upstreamProvider ?? null,
      ...(status !== 'completed' ? { usageCoverage: 'partial' } : {})
    }
  }))
}

function createContext(rpc: PiRpcProcess, binding: PiNativeTurnBinding, meta: PiNativeTurnMeta): PiEventHandlerContext {
  const usage: UsageAggregate = {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0,
    allCostKnown: true, allCacheUsageKnown: true, byModel: new Map()
  }
  const request: ProviderRunRequest = {
    runId: binding.runId,
    prompt: '',
    attachments: [],
    emit: binding.emit,
    requestUserInput: async (input) => ({
      runId: input.runId, questionId: input.questionId, behavior: 'cancelled'
    })
  }
  const state: PiRunState = { stopped: false, providerId: meta.providerId ?? 'pi' }
  let assistantMessageSequence = 0
  let assistantMessageId: string | undefined
  const nextAssistantMessageId = (message: JsonRecord): string => {
    const upstreamId = typeof message.id === 'string' && message.id.trim() ? message.id.trim() : undefined
    return upstreamId ? `pi:${upstreamId}` : `pi:${binding.runId}:assistant-${++assistantMessageSequence}`
  }
  const currentAssistantMessageId = (message: JsonRecord = {}): string => {
    assistantMessageId ??= nextAssistantMessageId(message)
    return assistantMessageId
  }
  return {
    rpc, request, state,
    emitBackground: binding.background ?? (() => undefined),
    agentEnded: false, agentSettled: false,
    agentCycleEnd: Promise.resolve(), resolveAgentCycleEnd: () => undefined,
    settledResolve: undefined, nativeIdle: false,
    backgroundPendingAtSettle: false, backgroundSettled: () => undefined,
    agentStarted: false, steerCapabilityEmitted: false, steerPending: false,
    streamedText: false, streamedThinking: false, assistantToolCallIds: new Set(),
    toolTermination: undefined, assistantFirstContentAtMs: undefined,
    get assistantMessageId() { return assistantMessageId },
    set assistantMessageId(value: typeof assistantMessageId) { assistantMessageId = value },
    nextAssistantMessageId,
    currentAssistantMessageId,
    usage, modelContextWindows: new Map(), extensionCommand: undefined, extensionCommandError: undefined,
    historyReaderReady: false, questionnaires: new Map(), stagedCustomAnswer: undefined,
    abortController: new AbortController(), toolNames: new Map(), toolStarts: new Map()
  }
}
