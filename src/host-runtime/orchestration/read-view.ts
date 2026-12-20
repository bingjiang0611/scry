import type { EventSinkStatements } from './event-sink-statements'
import {
  findActiveGrantRaw,
  listQueuedRunsRaw,
  listSessionRunsAfterRaw,
  listNonTerminalChildRunsBySessionRaw,
  listNonTerminalChildRunsRaw,
  readGrantRaw,
  readInteractionRaw,
  readLimitCountRaw,
  readNextTurnOrdinalRaw,
  readReceiptRaw,
  readRunRaw,
  readSessionRaw,
  readTurnByOrdinalRaw,
  readTurnByRunIdRaw
} from './event-sink-queries'
import { findNativeSession, isSessionKeyTombstoned } from './native-session-lookup'
import type { OrchestratorReadView } from './orchestrator-handlers'
import type { EventSink } from './event-sink'

export interface OrchestratorReadViewInput {
  stmts: EventSinkStatements
  authorizedActors: ReadonlySet<string>
  maxActiveRuns: number
  isProviderAuthenticating: (provider: string, profile: string | null) => boolean
  nativeSessionSource: EventSink
}

export function isSessionDeleted(db: EventSink['handle']['db'], sessionKey: string): boolean {
  return isSessionKeyTombstoned({ handle: { db } }, sessionKey) || Boolean(db.prepare(
    `SELECT 1 FROM orch_event WHERE session_key = ? AND type = 'session.deleted' LIMIT 1`
  ).get(sessionKey))
}

/** Builds the zero-I/O view the pure decision function reads (core §2.1). */
export function createOrchestratorReadView(input: OrchestratorReadViewInput): OrchestratorReadView {
  const { stmts } = input
  return {
    isActorAuthorized: (actor) => actor.startsWith('effect:') || input.authorizedActors.has(actor),
    getReceipt: (commandId, actor) => readReceiptRaw(stmts, commandId, actor),
    getRun: (runId) => readRunRaw(stmts, runId),
    pendingMessage: (requestId) => input.nativeSessionSource.handle.db.prepare(
      `SELECT caller, target, run_id AS runId, expires_at AS expiresAt, provider_key AS providerKey
       FROM orch_p_message_request WHERE request_id=? AND status='awaiting_approval'`
    ).get(requestId) as ReturnType<NonNullable<OrchestratorReadView['pendingMessage']>>,
    getSession: (sessionKey) => readSessionRaw(stmts, sessionKey),
    isSessionDeleted: (sessionKey) => isSessionDeleted(input.nativeSessionSource.handle.db, sessionKey),
    getNativeSession: (identity) => findNativeSession(input.nativeSessionSource, identity),
    getTurnByRunId: (runId) => readTurnByRunIdRaw(stmts, runId),
    getTurnByOrdinal: (sessionKey, ordinal) => readTurnByOrdinalRaw(stmts, sessionKey, ordinal),
    getNextTurnOrdinal: (sessionKey) => readNextTurnOrdinalRaw(stmts, sessionKey),
    getInteraction: (runId, questionId) => readInteractionRaw(stmts, runId, questionId),
    listNonTerminalChildRuns: (parentRunId) => listNonTerminalChildRunsRaw(stmts, parentRunId),
    listNonTerminalChildRunsBySession: (sessionKey) => listNonTerminalChildRunsBySessionRaw(stmts, sessionKey),
    hasActiveRunForSession: (sessionKey) => Boolean(stmts.hasActiveSessionRun.get(sessionKey)),
    nextQueuePosition: (sessionKey) =>
      Number((stmts.nextQueuePosition.get(sessionKey) as { next_position?: number } | undefined)?.next_position ?? 1),
    listQueuedRuns: (sessionKey) => listQueuedRunsRaw(stmts, sessionKey),
    listSessionRunsAfter: (sessionKey, intentSeq) => listSessionRunsAfterRaw(stmts, sessionKey, intentSeq),
    activeRunCount: () => (stmts.activeRunCount.get() as { count: number }).count,
    maxActiveRuns: () => input.maxActiveRuns,
    isProviderAuthenticating: (provider, profile) => input.isProviderAuthenticating(provider, profile),
    getGrant: (grantId) => readGrantRaw(stmts, grantId),
    findActiveGrant: (caller, target) => findActiveGrantRaw(stmts, caller, target),
    getLimitCount: (kind, scopeKey, since) => readLimitCountRaw(stmts, kind, scopeKey, since)
  }
}
