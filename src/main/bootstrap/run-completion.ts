import type { ActiveRun, TraceEvent } from '../../shared/trace'
import type { RuntimeProvider } from '../../shared/runtime'
import type { ProviderId } from '../../shared/provider'
import type { ProviderRunResult } from '../providers/types'
import type { ArchiveTraceTurnArgs } from './archive'
import type { AppRunStartOptions } from './run-frontdoor'
import type { RunRendererSink } from './trace-runtime'
import type { createSessionPublisher } from './run-session'
import type { AgentInputAttachment, NormalizedAgentStartRequest } from '../../shared/runtime'
import type { createAppSessionStore } from '../app-store'
import type { LiveTraceIngestion } from '../live-trace-ingestion'
import { PerformanceTrace } from '../performance-timing'
import { providerRecordingPolicy } from '../provider-recording-policy'
import { terminalOutcomeLabel } from '../run-outcome'
import { updateRunAttachmentOwner } from '../attachment-store'
import { archiveTraceTurn, persistTerminalProgress, observedTurnTiming } from './archive'
import { storageUserDataDir } from '../storage-paths'

type CompletionState = {
  terminalArchiveArgs?: ArchiveTraceTurnArgs
  terminalArchiveCommitted: boolean
  terminalStatus?: 'completed' | 'failed' | 'cancelled' | 'interrupted'
  remoteRecordingFailed: boolean
}
type CompletionRuns = { isFocused: (runId: string) => boolean }
export type RunCompletionContext = {
  state: CompletionState
  providerId: ProviderId
  agentProfileId?: string
  runtimeProvider: RuntimeProvider
  cwd: string | undefined
  catalogCwd: string
  runId: string
  request: NormalizedAgentStartRequest
  options: AppRunStartOptions
  displayPrompt: string
  attachments: AgentInputAttachment[]
  runState: ActiveRun
  canonicalLifecycle: boolean
  isRemoteRun: boolean
  recordingRecoveryHint: string
  recordingBlockedSessions: Map<string, string>
  scopedSessionKey: (sessionId: string) => string
  renderer: RunRendererSink
  emit: (event: TraceEvent) => void
  finishTurnWallTiming: () => TraceEvent
  finalizeTurnDiff: () => Promise<void>
  finalizeSessionDiff: () => Promise<void>
  persistLlmPerformance: (failed: boolean, sessionId: string, startedAt?: string) => Promise<void>
  observedProviderStartedAt: string | undefined
  getObservedSessionId: () => string | undefined
  getResume: () => string | undefined
  publishSessionId: ReturnType<typeof createSessionPublisher>
  appSessionStore: () => ReturnType<typeof createAppSessionStore>
  mirrorSessionTranscript: (providerId: ProviderId, cwd: string | undefined, sessionId: string | undefined) => Promise<void>
  ingestion: Pick<LiveTraceIngestion, 'idle' | 'liveIdle'>
  flushTraceSend: () => void
  persistRunData: (sessionId?: string) => void
  clearCheckpoint?: (ifSessionNot?: string) => Promise<void>
  settleManagedConversation: (status: 'completed' | 'failed' | 'cancelled' | 'interrupted', failureReason?: string) => Promise<void>
  finishRemote: (status: 'completed' | 'failed' | 'cancelled' | 'interrupted', error?: string) => void
  markTerminalAttention: (sessionId: string, needsAttention: boolean) => void
  firstTextPerf: PerformanceTrace
  runs: CompletionRuns
  captureCheckpoint?: (input: { runId: string; cwd: string }) => Promise<unknown>
}

export async function handleRunCompletion(r: ProviderRunResult, ctx: RunCompletionContext): Promise<void> {
  const {
    providerId,
    agentProfileId,
    runtimeProvider,
    cwd,
    catalogCwd,
    runId,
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
    observedProviderStartedAt,
    publishSessionId,
    appSessionStore,
    mirrorSessionTranscript,
    ingestion,
    flushTraceSend,
    persistRunData,
    settleManagedConversation,
    finishRemote,
    markTerminalAttention
  } = ctx
  const terminalPerf = new PerformanceTrace('agent.terminal_finalize', { provider: providerId })
  terminalPerf.mark('provider_terminal')
  emit(finishTurnWallTiming())
  const turnDiffDone = finalizeTurnDiff()
  const observedTiming = observedTurnTiming(observedProviderStartedAt, new Date().toISOString())
  const nativeSessionId = r.externalSessionId ?? ctx.getObservedSessionId() ?? ctx.getResume()
  const storageSessionId = nativeSessionId ?? runId
  const completionStatus = r.status ?? (r.stopped ? 'interrupted' : 'completed')
  ctx.state.terminalStatus = completionStatus
  await persistLlmPerformance(completionStatus !== 'completed', storageSessionId, observedTiming?.startedAt)
  terminalPerf.mark('llm_performance_settled')
  const completionNeedsAttention = completionStatus === 'completed' || completionStatus === 'failed'
  const completionArchiveArgs: ArchiveTraceTurnArgs = {
    agentProfileId: agentProfileId ?? null,
    providerId,
    runtimeProvider,
    cwd,
    sessionId: storageSessionId,
    providerTurnId: r.providerTurnId,
    forkTurnId: r.forkTurnId ?? r.providerTurnId,
    runId,
    userText: displayPrompt,
    attachments,
    items: runState.items,
    done: true,
    status: completionStatus,
    observedTiming,
    beforePersist: () => ingestion.idle()
  }
  if (cwd) {
    try { updateRunAttachmentOwner(storageUserDataDir(), runId, { providerId, cwd, sessionId: storageSessionId }) } catch (error) {
      console.warn('[scry] terminal attachment ownership update failed:', runId, error)
    }
  }
  terminalPerf.mark('attachment_owner_settled')
  // Publish identity/baseline changes, but write the catalog once with the final outcome
  // below. Its failure must use the terminal catalog error path, not a deferred warning.
  publishSessionId(r.externalSessionId, { recordCatalog: false })
  const deferCatalogRecord = r.stopped || completionStatus === 'interrupted'
  const recordTerminalCatalog = (): void => {
    try {
      appSessionStore().record({
        lastRunOutcome: completionStatus,
        providerId,
        agentProfileId,
        runtimeProvider,
        runId,
        externalSessionId: storageSessionId,
        cwd: catalogCwd,
        prompt: displayPrompt
      })
    } catch (error) {
      console.warn('[scry] terminal catalog update failed:', runId, error)
      renderer.send('agent:error', {
        runId,
        message: `${terminalOutcomeLabel(completionStatus)}，但会话 catalog 更新失败：${String((error as Error).message)}`,
        category: 'catalog',
        hint: '保留 userData/app-sessions.json 与 .bak 后重试；本轮 trace 仍会继续归档'
      })
    }
    terminalPerf.mark('catalog_settled')
  }
  if (!deferCatalogRecord) recordTerminalCatalog()
  void mirrorSessionTranscript(providerId, cwd, nativeSessionId)
  const alreadyDone = runState.done
  runState.done = true
  await ingestion.liveIdle()
  terminalPerf.mark('live_ingestion_idle')
  flushTraceSend() // 先把模型/工具事件发完，再发 turnDone；turn_diff 可稍后增量到达
  const recordingPolicy = providerRecordingPolicy('completed', r.recordingFailure)
  if (!recordingPolicy.allowCanonicalCommit) {
    if (deferCatalogRecord) recordTerminalCatalog()
    await ctx.clearCheckpoint?.()
    if (isRemoteRun) ctx.state.remoteRecordingFailed = true
    const { message, category } = recordingPolicy.rendererError
    runState.error = message
    runState.errorHint = recordingRecoveryHint
    if (recordingPolicy.blockSession) {
      recordingBlockedSessions.set(scopedSessionKey(storageSessionId), runState.errorHint)
    }
    renderer.send('agent:error', {
      runId,
      message,
      category,
      hint: runState.errorHint
    })
    markTerminalAttention(storageSessionId, completionNeedsAttention)
    await turnDiffDone
    terminalPerf.mark('diff_complete')
    persistRunData(storageSessionId)
    terminalPerf.finish({ events: runState.items.length, committed: 0 }, 'error')
    finishRemote(completionStatus, message)
    return
  }
  ctx.state.terminalArchiveArgs = completionArchiveArgs
  try {
    await ctx.clearCheckpoint?.(storageSessionId)
    await persistTerminalProgress(completionArchiveArgs)
  } catch (error) {
    if (isRemoteRun) ctx.state.remoteRecordingFailed = true
    const message = `${terminalOutcomeLabel(completionStatus)}，但 Scry 精确记录快照失败：${String((error as Error).message)}`
    runState.error = message
    runState.errorHint = recordingRecoveryHint
    recordingBlockedSessions.set(scopedSessionKey(storageSessionId), runState.errorHint)
    renderer.send('agent:error', {
      runId,
      message,
      category: 'recording',
      hint: runState.errorHint
    })
  }
  terminalPerf.mark('terminal_progress_settled')
  if (!canonicalLifecycle && !alreadyDone) {
    renderer.send('agent:turnDone', {
      runId,
      sessionId: storageSessionId,
      externalSessionId: storageSessionId,
      providerId,
      agentProfileId,
      providerTurnId: r.providerTurnId,
      forkTurnId: r.forkTurnId ?? r.providerTurnId,
      stopped: r.stopped
    })
    markTerminalAttention(storageSessionId, completionNeedsAttention)
    terminalPerf.mark('renderer_terminal')
    if (deferCatalogRecord) recordTerminalCatalog()
  }
  await turnDiffDone
  terminalPerf.mark('turn_diff_joined')
  // D5: capture after the diff settles so the tree is the state this turn left behind. A capture
  // failure is not a run failure; the service reports it and the run still settles.
  if (!isRemoteRun && cwd && ctx.captureCheckpoint) await ctx.captureCheckpoint({ runId, cwd })
  await finalizeSessionDiff()
  terminalPerf.mark('diff_complete')
  try {
    await archiveTraceTurn(completionArchiveArgs)
    ctx.state.terminalArchiveCommitted = true
    recordingBlockedSessions.delete(scopedSessionKey(storageSessionId))
    terminalPerf.mark('archive_committed')
    await settleManagedConversation(completionStatus)
  } catch (error) {
    if (isRemoteRun) ctx.state.remoteRecordingFailed = true
    const message = `${terminalOutcomeLabel(completionStatus)}，但 Scry 精确记录提交失败：${String((error as Error).message)}`
    runState.error = message
    runState.errorHint = recordingRecoveryHint
    recordingBlockedSessions.set(scopedSessionKey(storageSessionId), runState.errorHint)
    renderer.send('agent:error', {
      runId,
      message,
      category: 'recording',
      hint: runState.errorHint
    })
    markTerminalAttention(storageSessionId, completionNeedsAttention)
    terminalPerf.finish({ events: runState.items.length, committed: 0 }, 'error')
    finishRemote(completionStatus, message)
    return
  }
  persistRunData(storageSessionId)
  terminalPerf.mark('database_projected')
  if (canonicalLifecycle && !alreadyDone) {
    renderer.send('agent:turnDone', {
      runId,
      sessionId: storageSessionId,
      externalSessionId: storageSessionId,
      providerId,
      agentProfileId,
      providerTurnId: r.providerTurnId,
      forkTurnId: r.forkTurnId ?? r.providerTurnId,
      stopped: r.stopped
    })
    markTerminalAttention(storageSessionId, completionNeedsAttention)
    terminalPerf.mark('renderer_terminal')
    if (deferCatalogRecord) recordTerminalCatalog()
  }
  terminalPerf.finish({ events: runState.items.length, committed: 1 })
  finishRemote(completionStatus)
}
