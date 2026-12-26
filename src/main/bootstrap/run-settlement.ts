import type { RunRendererSink } from './trace-runtime'
import type { ActiveRun } from '../../shared/trace'
import type { ProviderId } from '../../shared/provider'
import type { ManagedConversationStart } from '../conversation-service'
import type { ConversationTerminal } from '../conversation-service-deps'
import type { ProviderRunHandle, ProviderInputReceipt } from '../providers/types'
import type { PiRunDiagnostics } from '../providers/pi-run-diagnostics'
import { withResumeFailureCode } from '../providers/provider-resume-failure'
import type { PerformanceTrace } from '../performance-timing'
import { conversationItemsFromTrace } from '../conversation-history'
import { INPUT_NOT_ATTEMPTED_REASON } from '../providers/historical-input'
import { archiveTraceTurn, type ArchiveTraceTurnArgs } from './archive'
import { createRemoteRunState } from './run-remote-state'

type SettlementState = { terminalArchiveArgs?: ArchiveTraceTurnArgs; terminalArchiveCommitted: boolean; managedSettlementAttempted: boolean }

/**
 * C4: a run that failed before dispatching input has to settle with the Provider's own words. The
 * placeholder means "nothing was tried", which no caller can act on; a reason the adapter already
 * recorded is kept as it is. Doing it at this one seam keeps every Provider honest without asking
 * each adapter to know how its failure will be read.
 */
function withFailureReason(
  receipt: ProviderInputReceipt | undefined,
  failureReason: string | undefined
): ProviderInputReceipt | undefined {
  if (!receipt || receipt.status !== 'not_sent' || receipt.reason !== INPUT_NOT_ATTEMPTED_REASON) return receipt
  const text = failureReason?.trim()
  return text ? { ...receipt, reason: text } : receipt
}
export function createManagedConversationSettlement(deps: {
  state: SettlementState
  /** C4: which Provider ran, and whether this turn asked to continue a stored native session. */
  providerId: ProviderId
  resumed: boolean
  managedConversation?: ManagedConversationStart
  handle: { current: ProviderRunHandle | null }
  cwd: string | undefined
  runId: string
  displayPrompt: string
  runState: ActiveRun
  userDataDir: string
}) {
  const settleManagedConversation = async (
    status: 'completed' | 'failed' | 'cancelled' | 'interrupted',
    failureReason?: string
  ): Promise<void> => {
    if (!deps.managedConversation || deps.state.managedSettlementAttempted) return
    deps.state.managedSettlementAttempted = true
    const receipt = withFailureReason(deps.handle.current?.getInputReceipt?.(), failureReason)
    // The failure text is not acceptance evidence: the receipt stays whatever the Provider proved,
    // and this separate field is what the settlement records as the reason a turn was not sent.
    // C4: only a resumed turn can lose its native session, so only there does the seam add the code.
    const reportedText = failureReason?.trim()
    const reported = reportedText && deps.resumed && status === 'failed'
      ? withResumeFailureCode(deps.providerId, reportedText)
      : reportedText
    const terminal = (extra: { finalItems: ConversationTerminal['finalItems']; archive?: ConversationTerminal['archive'] }): ConversationTerminal => ({
      status,
      ...extra,
      receipt,
      ...(reported ? { failureReason: reported } : {})
    })
    try {
      if (deps.state.terminalArchiveCommitted && deps.state.terminalArchiveArgs?.sessionId && deps.cwd) {
        const finalItems = await conversationItemsFromTrace({
          userData: deps.userDataDir,
          conversation: { cwd: deps.cwd },
          runId: deps.runId,
          userText: deps.displayPrompt,
          items: deps.runState.items
        })
        await deps.managedConversation.onTerminal(terminal({
          finalItems,
          archive: {
            sessionId: deps.state.terminalArchiveArgs.sessionId,
            ...(deps.state.terminalArchiveArgs.providerTurnId ? { providerTurnId: deps.state.terminalArchiveArgs.providerTurnId } : {})
          }
        }))
      } else {
        // A Provider terminal without an authoritative archive is still an
        // attempted delivery. Settle it as unknown; never leave active state
        // or a pending ledger that could be mistaken for a live owner.
        await deps.managedConversation.onTerminal(terminal({ finalItems: [] }))
      }
    } catch (error) {
      // Even archive extraction/receipt validation failures need a durable
      // terminal outcome. Omit archive evidence so the service records unknown.
      try {
        await deps.managedConversation.onTerminal(terminal({ finalItems: [] }))
      } catch (fallbackError) {
        console.error('[scry] managed conversation settlement failed:', deps.runId, error, fallbackError)
      }
    }
  }
  return settleManagedConversation
}

type SettlementRemote = ReturnType<typeof createRemoteRunState>

/**
 * Everything the local finalization of one settled run still needs. All of it is stable
 * for the run's lifetime, so a single object can be built before the Provider settles.
 */
export type RunSettlementDeps = {
  /** Provider transport settled; recorded before any local finalization work starts. */
  onProviderSettled: () => void
  finalizeTurnDiff: () => Promise<void>
  runState: ActiveRun
  runId: string
  providerId: ProviderId
  isRemoteRun: boolean
  remote: SettlementRemote
  settleManagedConversation: (status: 'completed' | 'failed' | 'cancelled' | 'interrupted', failureReason?: string) => Promise<void>
  interrupted: () => boolean
  flushTraceSend: () => void
  // The run's renderer sink (main: its window; the daemon: the App event feed).
  renderer: Pick<RunRendererSink, 'send'>
  recordingBlockedSessions: Map<string, string>
  scopedSessionKey: (sessionId: string) => string
  recordingRecoveryHint: string
  getObservedSessionId: () => string | undefined
  /** Publish this run's catalog row; idempotent, and called before the run stops being unsettled. */
  recordCatalogRow: () => void
  resume: string | undefined
  piRunDiagnostics: PiRunDiagnostics
  lifecycle: {
    runStopLifecycle: { settle: (runId: string) => void }
    userQuestionBroker: { cancelRun: (runId: string) => void }
    runTraces: { settle: (runId: string) => void }
    runs: { remove: (runId: string) => void }
    forgetBoundedRun: (runId: string) => void
    releaseSessionBaseline: (() => void) | undefined
    resolveSettled: (() => void) | undefined
    clearDiffPreviewDemand: () => void
    closeEventLog: () => void
  }
  firstTracePerf: PerformanceTrace
  firstTextPerf: PerformanceTrace
  stopSignal: AbortSignal | undefined
  requestRemoteStop: () => void
  remoteRunIds: Set<string>
  remoteRunLedgerIds: Map<string, string>
}

/**
 * The Provider settle is recorded first, before this handler's own local finalization.
 *
 * The completion handler still owns the run: it reads the turn diff, commits the archive
 * and settles managed delivery, so the registry entry must stay and admission must keep
 * blocking this context. What cannot wait for that is stop control — once the transport
 * is settled there is nothing left to interrupt, so the escalation windows are cancelled
 * here instead of firing against an already-ended Provider.
 */
export function attachRunSettlement<T>(
  runtimePromise: Promise<T>,
  onCompleted: (result: T) => Promise<void>,
  onFailed: (error: unknown) => Promise<void>,
  deps: RunSettlementDeps
): void {
  // Recording the settle is the first step of the same handled chain: a throwing
  // `onProviderSettled` becomes a rejected handler instead of an unhandled rejection that
  // would leave this run's finalization unreported.
  runtimePromise
    .then(
      (result) => { deps.onProviderSettled(); return onCompleted(result) },
      (error: unknown) => { deps.onProviderSettled(); return onFailed(error) }
    )
    .catch((error: unknown) => finalizeSettlementFailure(error, deps))
    .catch((error: unknown) => {
      if (deps.isRemoteRun && !deps.remote.state.remoteCompletion) {
        deps.remote.state.remoteRecordingFailed = true
        deps.remote.finishRemote(deps.interrupted() ? 'interrupted' : 'failed', String((error as Error).message ?? error))
      }
    })
    .finally(() => finalizeSettledRun(deps))
}

/**
 * The completion or failure handler itself threw. The turn may still have authoritative
 * archive arguments, so they get one commit attempt; everything else is reported as a
 * recording failure rather than silently leaving the run looking complete.
 */
async function finalizeSettlementFailure(error: unknown, deps: RunSettlementDeps): Promise<void> {
  console.error('[scry] run completion handler failed:', error)
  await deps.finalizeTurnDiff()
  const state = deps.remote.state
  if (state.terminalArchiveArgs && !state.terminalArchiveCommitted) {
    const sessionId = state.terminalArchiveArgs.sessionId
    try {
      await archiveTraceTurn(state.terminalArchiveArgs)
      state.terminalArchiveCommitted = true
      if (sessionId) deps.recordingBlockedSessions.delete(deps.scopedSessionKey(sessionId))
    } catch (archiveError) {
      if (sessionId) deps.recordingBlockedSessions.set(deps.scopedSessionKey(sessionId), deps.recordingRecoveryHint)
      console.error('[scry] fallback terminal archive failed:', archiveError)
    }
  }
  if (!deps.runState.done) deps.runState.done = true
  deps.flushTraceSend()
  deps.renderer.send('agent:error', {
    runId: deps.runId,
    message: `Scry 处理 Provider 终态失败：${String((error as Error).message)}`,
    category: 'recording',
    hint: '保留 userData 后重启 Scry 检查归档'
  })
  if (deps.isRemoteRun) state.remoteRecordingFailed = true
  deps.remote.markTerminalAttention(
    state.terminalArchiveArgs?.sessionId ?? deps.getObservedSessionId() ?? deps.resume ?? deps.runId,
    !deps.interrupted()
  )
  deps.remote.finishRemote(deps.interrupted() ? 'interrupted' : 'failed', String((error as Error).message ?? error))
}

/**
 * Local finalization: managed delivery settles, the terminal flush publishes before the
 * registry entry leaves, and only then does the run stop owning its conversation. The
 * registry entry is what makes the terminal diff and resync still readable.
 */
async function finalizeSettledRun(deps: RunSettlementDeps): Promise<void> {
  const { lifecycle, runState } = deps
  const interrupted = deps.interrupted()
  try {
    if (deps.providerId === 'pi' || deps.providerId === 'rotom') deps.piRunDiagnostics.record(deps.runId, 'main_settlement', { mainDone: runState.done })
    await deps.settleManagedConversation(deps.remote.state.terminalStatus ?? (interrupted ? 'interrupted' : 'failed'))
    deps.stopSignal?.removeEventListener('abort', deps.requestRemoteStop)
    if (!runState.providerSettled) deps.onProviderSettled()
    deps.firstTracePerf.finish(undefined, interrupted ? 'cancelled' : 'unavailable')
    deps.firstTextPerf.finish(undefined, interrupted ? 'cancelled' : 'unavailable')
    deps.recordCatalogRow()
    lifecycle.runStopLifecycle.settle(deps.runId)
    lifecycle.userQuestionBroker.cancelRun(deps.runId)
    lifecycle.clearDiffPreviewDemand()
    lifecycle.runTraces.settle(deps.runId)
    lifecycle.runs.remove(deps.runId)
    runState.localFinalizing = false
    lifecycle.forgetBoundedRun(deps.runId)
    lifecycle.releaseSessionBaseline?.()
    lifecycle.resolveSettled?.()
    if (deps.providerId === 'pi' || deps.providerId === 'rotom') deps.piRunDiagnostics.record(deps.runId, 'main_settled', { mainDone: runState.done, mainSettled: true })
    lifecycle.closeEventLog()
  } catch (error) {
    // A core step threw before the registry entry left, so ownership and
    // `localFinalizing` stay blocking on purpose. Report it here: the failure must not be
    // swallowed by the finally block, and rethrowing would only become an unhandled
    // rejection because this handler runs as a chain terminator.
    console.error('[scry] run local finalization failed:', deps.runId, error)
    if (deps.isRemoteRun) {
      const state = deps.remote.state
      state.remoteRecordingFailed = true
      // A Provider outcome already reported stays authoritative, but its evidence verdict
      // does not: the caller must not receive `committed` for a turn whose local
      // finalization failed, and the failure must not be reported as a Provider failure.
      if (state.remoteCompletion) {
        state.remoteCompletion = {
          ...state.remoteCompletion,
          recording: 'failed',
          error: state.remoteCompletion.error ?? `local_finalization_failed: ${String((error as Error).message ?? error)}`
        }
      }
    }
  } finally {
    if (deps.isRemoteRun) {
      const state = deps.remote.state
      if (!state.remoteCompletion) {
        state.remoteRecordingFailed = true
        deps.remote.finishRemote('failed', 'remote_run_terminal_unknown')
      }
      deps.remoteRunIds.delete(deps.runId)
      deps.remoteRunLedgerIds.delete(deps.runId)
      if (state.remoteCompletion) state.resolveRemoteCompletion?.(state.remoteCompletion)
    }
  }
}
