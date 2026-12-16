import type { TraceEvent } from '../../shared/trace'
import type { PiRunState } from './pi-types'
import type { PiRpcProcess } from './pi-rpc'
import { handlePiEvent, type PiEventHandlerContext } from './pi-run-events'
import type { ProviderRunRequest } from './types'
import type { UsageAggregate } from './pi-usage'
import type { JsonRecord } from './pi-shared'

export interface PiNativeTurnMeta {
  profileId: string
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
}

export function attachPiNativeTurns(
  rpc: PiRpcProcess,
  identity: Omit<PiNativeTurnMeta, 'startedAt'>,
  host: () => PiNativeTurnHost | undefined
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
    const binding = host()?.start({ ...identity, sessionId: identity.sessionId, startedAt: Date.now() }, () => {
      rpc.notify({ type: 'abort' })
    })
    if (!binding) return true
    native = { binding, ctx: createContext(rpc, binding) }
    handlePiEvent(native.ctx, event)
    return true
  })
  const finish = (status: PiNativeTurnResult['status'], error?: string): void => {
    const current = native
    if (!current) return
    native = undefined
    current.binding.finish({ status, externalSessionId: identity.sessionId, ...(error ? { error } : {}), backgroundWork: () => rpc.observer.refreshBackgroundWork?.() ?? Promise.resolve(undefined) })
  }
  const offFailure = rpc.onFailure((failure) => finish('failed', failure.message))
  return () => {
    offSession()
    offFailure()
    finish('interrupted', 'Pi 进程已关闭')
  }
}

function createContext(rpc: PiRpcProcess, binding: PiNativeTurnBinding): PiEventHandlerContext {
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
  const state: PiRunState = { stopped: false }
  return {
    rpc, request, state,
    emitBackground: binding.background ?? (() => undefined),
    agentEnded: false, agentSettled: false,
    agentCycleEnd: Promise.resolve(), resolveAgentCycleEnd: () => undefined,
    settledResolve: undefined, nativeIdle: false,
    backgroundPendingAtSettle: false, backgroundSettled: () => undefined,
    agentStarted: false, steerCapabilityEmitted: false, steerPending: false,
    streamedText: false, streamedThinking: false, assistantToolCallIds: new Set(),
    toolTermination: undefined, assistantMessageId: undefined, assistantFirstContentAtMs: undefined,
    nextAssistantMessageId: (message: JsonRecord) => {
      const id = typeof message.id === 'string' && message.id.trim() ? message.id.trim() : binding.runId
      return `pi:${id}`
    },
    currentAssistantMessageId: (message: JsonRecord = {}) => {
      const id = typeof message.id === 'string' && message.id.trim() ? message.id.trim() : binding.runId
      return `pi:${id}`
    },
    usage, modelContextWindows: new Map(), extensionCommand: undefined, extensionCommandError: undefined,
    historyReaderReady: false, questionnaires: new Map(), stagedCustomAnswer: undefined,
    abortController: new AbortController(), toolNames: new Map(), toolStarts: new Map()
  }
}
