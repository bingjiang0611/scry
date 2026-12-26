import type { Evidence } from '../shared/turn-record-contracts'
import { writeBackConversationRun, type RecorderTerminalEvidence } from '../host-runtime/orchestration/recovery'
import { recordHandoffSynced } from '../host-runtime/orchestration/provider-session-records'
import { resolveConversationNativeSession } from '../host-runtime/orchestration/native-session-lookup'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import { syncDelegationDeliveriesForRun } from './session-delegation-delivery'

export interface TerminalSettlementWrites {
  /** `run.provider_settled`: the Provider process ended; recorder evidence may not exist yet. */
  providerSettled: () => void
  /** `run.finalized`: the trace archive is durable; carries the recorder-derived evidence. */
  finalized: (evidence: RecorderTerminalEvidence) => void
  /** The terminal lifecycle event, written immediately from the Provider exit. */
  terminal: () => void
}

export interface TerminalSettlementOptions {
  writes: TerminalSettlementWrites
  /** Recorder evidence lookup; returns undefined until the archive or span is committed. */
  findEvidence: () => RecorderTerminalEvidence | undefined
  /** Bounded wait for the archive; the terminal event is written even when it never appears. */
  deadlineMs: number
  intervalMs: number
  schedule: (fn: () => void, ms: number) => void
}

/** Production wait budget: the App commits the trace archive right after the Provider exits. */
export const TERMINAL_EVIDENCE_DEADLINE_MS = 1_500
export const TERMINAL_EVIDENCE_INTERVAL_MS = 150

/**
 * A3: live runs used to record only a terminal event sourced from `provider`, which left
 * `last_run_outcome` without recorder evidence. The sequence is now
 * `provider_settled` -> terminal (inferred from the Provider exit) -> `finalized` (recorder
 * evidence), so the session outcome is upgraded to `exact` once the archive is durable.
 *
 * Settlement stays synchronous: the terminal event is never delayed waiting for the App's
 * archive. `finalized` is written once, at most, when recorder evidence becomes available.
 */
export function settleRunTerminal(options: TerminalSettlementOptions): void {
  const { writes } = options
  writes.providerSettled()
  writes.terminal()
  const deadlineAt = Date.now() + options.deadlineMs
  const attempt = (): void => {
    const evidence = options.findEvidence()
    if (evidence) {
      writes.finalized(evidence)
      return
    }
    if (Date.now() >= deadlineAt) return
    options.schedule(attempt, options.intervalMs)
  }
  const found = options.findEvidence()
  if (found) {
    writes.finalized(found)
    return
  }
  options.schedule(attempt, options.intervalMs)
}

type TerminalStep = 'settled' | 'failed' | 'cancelled'

export interface ProgressWrite {
  runId: string
  step: 'provider_settled' | 'finalized'
  commandSuffix: string
  reason?: string
  isError?: boolean
  outputSeq?: number
  contentRef?: string
  evidence?: string[]
}

export interface TerminalWrite {
  runId: string
  appRunId?: string
  step: TerminalStep
  reason?: string
  evidence?: string[]
  outcome?: Evidence<string>
}

export interface AuthorityTerminalHandlerDeps {
  engine: {
    recordProgress(input: ProgressWrite): void
    recordTerminal(input: TerminalWrite): void
  }
  liveRunMeta(runId: string): { admitted?: boolean; scryRunId?: string } | undefined
  resolveCanonical(runId: string): string
  findRecorderEvidence?: (runId: string) => RecorderTerminalEvidence | undefined
  schedule: (fn: () => void, ms: number) => void
  evidenceFor: (step: TerminalStep) => string[]
  releaseRun: (canonicalRunId: string, dispatchRunId: string) => void
  /**
   * C4: a failed run may have failed on a Provider quota. The handler reports the failure text and
   * lets the caller decide what it means; it never interprets Provider wording itself.
   */
  onProviderFailure?: (input: { runId: string; detail: string | undefined }) => void
  /**
   * B1/D4: the conversation turn this run belongs to is concluded here instead of at the next restart.
   * Called once the terminal is recorded, so it never concludes a run that was not really over.
   */
  onTerminalRecorded?: (runId: string) => void
}

/**
 * D1: a session's queued entries wait for the head. When the head ends there is no other event that
 * drains them — a stop pumps before its own terminal is recorded — so the dispatcher is woken here.
 * The query is the projection's, so a session with nothing waiting costs one indexed read.
 */
export function pumpQueueAfterTerminal(
  sink: { getRun(runId: string): { sessionKey: string | null } | undefined; handle: { db: { prepare(sql: string): { get(...params: unknown[]): unknown } } } },
  runId: string,
  pump?: () => void
): boolean {
  const sessionKey = sink.getRun(runId)?.sessionKey
  const waiting = sessionKey
    ? sink.handle.db.prepare("SELECT 1 AS one FROM orch_p_run WHERE session_key = ? AND lifecycle = 'queued' LIMIT 1").get(sessionKey)
    : undefined
  if (!waiting) return false
  pump?.()
  return true
}

/**
 * The writes a recorded terminal owes: the conversation turn is concluded, the handoff cursor moves to
 * what the Provider session now holds, and a queue that was waiting behind the ended run is woken.
 */
export function restoreQueuedSteersAfterTerminal(sink: EventSink, liveRunId: string, at = Date.now()): number {
  const rows = sink.handle.db.prepare(
    `SELECT run_id AS runId, queue_steer_evidence AS evidence
     FROM orch_p_run
     WHERE lifecycle = 'queued' AND queue_steer_state = 'pending'
       AND json_extract(queue_steer_evidence, '$.liveRunId') = ?
     ORDER BY queue_position ASC, rev_seq ASC`
  ).all(liveRunId) as Array<{ runId: string; evidence: string | null }>
  let restored = 0
  for (const row of rows) {
    let messageId: string | undefined
    try {
      const evidence = row.evidence ? JSON.parse(row.evidence) as { messageId?: unknown } : undefined
      if (typeof evidence?.messageId === 'string') messageId = evidence.messageId
    } catch { }
    if (!messageId) continue
    const payload = {
      runId: row.runId,
      messageId,
      outcome: 'rejected' as const,
      reason: 'live_run_ended_before_provider_consumed'
    }
    const result = sink.execute({
      type: 'run.queue_steer_result',
      commandId: `queue-steer-terminal:${liveRunId}:${row.runId}:${messageId}`,
      actor: 'system',
      scope: 'system',
      at,
      payload,
      payloadSha256: sha256Hex(canonicalJson(payload))
    })
    if (result.kind !== 'rejected') restored += 1
  }
  return restored
}

export function terminalRecordedSequence(input: {
  sink: Parameters<typeof terminalHandoffCursor>[0]['sink']
  conversationStore: Parameters<typeof terminalConversationWriteback>[0]['conversationStore']
  pumpDispatcher?: () => void
  log?: (line: string) => void
}): (runId: string) => void {
  const writeback = terminalConversationWriteback({ sink: input.sink, conversationStore: input.conversationStore })
  const cursor = terminalHandoffCursor({ sink: input.sink })
  const log = input.log ?? ((line: string) => console.warn(`[scry] ${line}`))
  return (runId) => {
    writeback(runId)
    cursor(runId)
    const sink = input.sink()
    restoreQueuedSteersAfterTerminal(sink, runId)
    // Post-commit delivery work must never fail the terminal sequence or skip the queue pump.
    try {
      syncDelegationDeliveriesForRun(sink, runId, {
        now: Date.now(),
        ...(input.pumpDispatcher ? { pump: input.pumpDispatcher } : {})
      })
    } catch (error) {
      log(`daemon.delegation-sync-failed run=${runId} ${error instanceof Error ? error.message : 'unknown'}`)
    }
    try {
      pumpQueueAfterTerminal(sink, runId, input.pumpDispatcher)
    } catch (error) {
      log(`daemon.queue-pump-failed run=${runId} ${error instanceof Error ? error.message : 'unknown'}`)
    }
  }
}

/** Wires the live-run terminal sequence for the daemon authority hooks. */
export function createAuthorityRunTerminalHandler(
  deps: AuthorityTerminalHandlerDeps
): (runId: string, step: TerminalStep, detail?: string) => void {
  return (dispatchRunId, step, detail) => {
    const runId = deps.resolveCanonical(dispatchRunId)
    const binding = deps.liveRunMeta(runId)
    const appRunId = binding?.admitted && binding.scryRunId ? binding.scryRunId : undefined
    const baseEvidence = deps.evidenceFor(step)
    // Before release: the caller resolves the session from what the run left in the projection.
    if (step === 'failed') deps.onProviderFailure?.({ runId, detail })
    deps.releaseRun(runId, dispatchRunId)
    settleRunTerminal({
      findEvidence: () => deps.findRecorderEvidence?.(runId),
      deadlineMs: TERMINAL_EVIDENCE_DEADLINE_MS,
      intervalMs: TERMINAL_EVIDENCE_INTERVAL_MS,
      schedule: deps.schedule,
      writes: {
        providerSettled: () =>
          deps.engine.recordProgress({
            runId,
            step: 'provider_settled',
            commandSuffix: 'live',
            isError: step === 'failed',
            ...(detail ? { reason: detail } : {}),
            evidence: baseEvidence
          }),
        finalized: (evidence) =>
          deps.engine.recordProgress({
            runId,
            step: 'finalized',
            commandSuffix: 'live',
            ...(evidence.contentRef ? { contentRef: evidence.contentRef } : {}),
            ...(evidence.outputSeq !== undefined ? { outputSeq: evidence.outputSeq } : {}),
            evidence: evidence.evidence
          }),
        terminal: () => {
          deps.engine.recordTerminal({
            runId,
            step,
            ...(appRunId ? { appRunId } : {}),
            ...(detail ? { reason: detail } : {}),
            evidence: baseEvidence
          })
          deps.onTerminalRecorded?.(runId)
        }
      }
    })
  }
}

/**
 * D4/B1: concluding the conversation turn of a finished run. Exported as a factory so the authority's
 * terminal wiring stays one line and the failure handling lives with the write.
 */
/**
 * F: a successfully delivered and settled run is part of what its Provider session holds, so the handoff cursor moves to
 * that turn's ordinal. The identity is looked up through the binding table: the App owns the session
 * key, and a row whose catalog was never filled still has a bound native id.
 */
export function terminalHandoffCursor(input: {
  sink: () => Parameters<typeof writeBackConversationRun>[0]['sink']
}): (runId: string) => void {
  return (runId) => {
    try {
      const sink = input.sink()
      const run = sink.getRun(runId)
      const turn = sink.getTurnByRunId(runId)
      if (run?.lifecycle !== 'settled' || !run.sessionKey || !run.provider ||
          turn?.delivery !== 'accepted' || turn.discardedAt !== null) return
      const identity = resolveConversationNativeSession(sink, {
        runId,
        sessionKey: run.sessionKey,
        provider: run.provider
      })
      if (!identity) return
      recordHandoffSynced(sink.handle.db, {
        provider: run.provider,
        profile: identity.profile,
        cwd: identity.cwd,
        nativeSessionId: identity.nativeSessionId,
        sessionKey: identity.sessionKey,
        syncedThroughOrdinal: turn.ordinal
      })
    } catch (error) {
      // A cursor that did not move costs a larger handoff; it must never fail a terminal write.
      console.warn('[scry] handoff cursor update failed:', error)
    }
  }
}

export function terminalConversationWriteback(input: {
  sink: () => Parameters<typeof writeBackConversationRun>[0]['sink']
  conversationStore: () => Parameters<typeof writeBackConversationRun>[0]['conversationStore']
}): (runId: string) => void {
  return (runId) => {
    void writeBackConversationRun({ sink: input.sink(), conversationStore: input.conversationStore(), runId })
      .catch((error) => { console.warn('[scry] conversation writeback failed:', error) })
  }
}
