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


function mapDelegationRow(row: Record<string, unknown>): import('./types').DelegationProjectionRow {
  const target = {
    providerId: String(row.target_provider ?? ''),
    agentProfileId: (row.target_profile as string | null) ?? null,
    runtimeProvider: (row.target_runtime_provider as string | null) ?? null,
    ...(typeof row.target_model_id === 'string'
      ? { model: { id: row.target_model_id, ...(typeof row.target_model_provider_id === 'string' ? { providerId: row.target_model_provider_id } : {}) } }
      : {}),
    ...(typeof row.target_effort === 'string' ? { effort: row.target_effort } : {}),
    permissionMode: (row.permission_mode as import('./types').DelegationProjectionRow['target']['permissionMode']) ?? 'default',
    cwd: String(row.target_cwd ?? ''),
    workspaceKey: String(row.workspace_key ?? '')
  }
  let body: import('./types').DelegationProjectionRow['body'] = { storage: 'inline', sha256: '', bytes: 0 }
  try {
    const parsed = JSON.parse(String(row.body ?? '{}')) as typeof body
    if (parsed && (parsed.storage === 'inline' || parsed.storage === 'external') && typeof parsed.sha256 === 'string') body = parsed
  } catch { /* malformed row is refused by the decision that reads it */ }
  return {
    delegationId: String(row.delegation_id),
    parentSessionKey: String(row.parent_session_key),
    parentRunId: String(row.parent_run_id),
    callerActor: String(row.caller_actor),
    clientRequestId: String(row.client_request_id),
    intentSha256: String(row.intent_sha256),
    childSessionKey: String(row.child_session_key),
    firstRunId: String(row.first_run_id),
    title: String(row.title),
    body,
    taskSha256: String(row.task_sha256),
    target,
    callerPermissionMode: (row.caller_permission_mode as import('./types').DelegationProjectionRow['callerPermissionMode']) ?? 'default',
    hop: Number(row.hop ?? 0),
    stage: (row.stage as import('./types').DelegationProjectionRow['stage']) ?? 'accepted',
    grantId: (row.grant_id as string | null) ?? null,
    acceptedAt: Number(row.accepted_at ?? 0),
    readyAt: (row.ready_at as number | null) ?? null,
    failureReason: (row.failure_reason as string | null) ?? null
  }
}

export function readDelegationRaw(db: import('better-sqlite3').Database, delegationId: string): import('./types').DelegationProjectionRow | undefined {
  const row = db.prepare('SELECT * FROM orch_p_delegation WHERE delegation_id=?').get(delegationId) as Record<string, unknown> | undefined
  return row ? mapDelegationRow(row) : undefined
}

export function readDelegationByClientRequestRaw(
  db: import('better-sqlite3').Database,
  parentSessionKey: string,
  clientRequestId: string
): import('./types').DelegationProjectionRow | undefined {
  const row = db.prepare('SELECT * FROM orch_p_delegation WHERE parent_session_key=? AND client_request_id=?')
    .get(parentSessionKey, clientRequestId) as Record<string, unknown> | undefined
  return row ? mapDelegationRow(row) : undefined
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
    getLimitCount: (kind, scopeKey, since) => readLimitCountRaw(stmts, kind, scopeKey, since),
    getDelegation: (delegationId) => readDelegationRaw(input.nativeSessionSource.handle.db, delegationId),
    getDelegationByClientRequest: (parentSessionKey, clientRequestId) =>
      readDelegationByClientRequestRaw(input.nativeSessionSource.handle.db, parentSessionKey, clientRequestId),
    isMessagingEnabled: (sessionKey) => !input.nativeSessionSource.handle.db
      .prepare('SELECT 1 FROM orch_p_messaging_disabled WHERE caller=?')
      .get(sessionKey)
  }
}
