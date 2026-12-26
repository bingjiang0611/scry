import type Database from 'better-sqlite3'
import { mapEventRow, mapOutboxRow, type EventSinkStatements } from './event-sink-statements'
import { mapInteractionRow, mapReceiptRow, mapRunRow, mapSessionRow, mapTurnRow } from './projection'
import type {
  CommandReceiptRow,
  GrantRevocationSource,
  InteractionProjectionRow,
  OrchestrationEventRow,
  OutboxEffectRow,
  RunProjectionRow,
  SessionMessageGrantRow,
  SessionProjectionRow,
  TurnProjectionRow
} from './types'

export function readReceiptRaw(stmts: EventSinkStatements, commandId: string, actor: string): CommandReceiptRow | undefined {
  const row = stmts.readReceipt.get(commandId, actor) as Record<string, unknown> | undefined
  return row ? mapReceiptRow(row) : undefined
}

export function readRunRaw(stmts: EventSinkStatements, runId: string): RunProjectionRow | undefined {
  const row = stmts.readRun.get(runId) as Record<string, unknown> | undefined
  return row ? mapRunRow(row) : undefined
}

export function readSessionRaw(stmts: EventSinkStatements, sessionKey: string): SessionProjectionRow | undefined {
  const row = stmts.readSession.get(sessionKey) as Record<string, unknown> | undefined
  return row ? mapSessionRow(row) : undefined
}

/** The newest session of a conversation; a conversation may open more than one native session. */
export function readSessionByConversation(stmts: EventSinkStatements, conversationId: string): SessionProjectionRow | undefined {
  const row = stmts.readSessionByConversation.get(conversationId) as Record<string, unknown> | undefined
  return row ? mapSessionRow(row) : undefined
}

export function readTurnRaw(db: Database.Database, sessionKey: string, ordinal: number): TurnProjectionRow | undefined {
  const row = db
    .prepare('SELECT * FROM orch_p_turn WHERE session_key = ? AND ordinal = ?')
    .get(sessionKey, ordinal) as Record<string, unknown> | undefined
  return row ? mapTurnRow(row) : undefined
}

export function readTurnByRunIdRaw(stmts: EventSinkStatements, runId: string): TurnProjectionRow | undefined {
  const row = stmts.readTurnByRunId.get(runId) as Record<string, unknown> | undefined
  return row ? mapTurnRow(row) : undefined
}

export function readTurnByOrdinalRaw(
  stmts: EventSinkStatements,
  sessionKey: string,
  ordinal: number
): TurnProjectionRow | undefined {
  const row = stmts.readTurnByOrdinal.get(sessionKey, ordinal) as Record<string, unknown> | undefined
  return row ? mapTurnRow(row) : undefined
}

export function readNextTurnOrdinalRaw(stmts: EventSinkStatements, sessionKey: string): number {
  const row = stmts.nextOrdinal.get(sessionKey) as { next_ordinal: number }
  return Number(row.next_ordinal)
}

export function readInteractionRaw(
  stmts: EventSinkStatements,
  runId: string,
  questionId: string
): InteractionProjectionRow | undefined {
  const row = stmts.readInteraction.get(runId, questionId) as Record<string, unknown> | undefined
  return row ? mapInteractionRow(row) : undefined
}

export function listNonTerminalChildRunsRaw(stmts: EventSinkStatements, parentRunId: string): RunProjectionRow[] {
  const rows = stmts.listNonTerminalChildRuns.all(parentRunId) as Array<Record<string, unknown>>
  return rows.map(mapRunRow)
}

export function listNonTerminalChildRunsBySessionRaw(stmts: EventSinkStatements, sessionKey: string): RunProjectionRow[] {
  const rows = stmts.listNonTerminalChildRunsBySession.all(sessionKey) as Array<Record<string, unknown>>
  return rows.map(mapRunRow)
}

export function listAllEventsRaw(db: Database.Database): OrchestrationEventRow[] {
  const rows = db.prepare('SELECT * FROM orch_event ORDER BY seq ASC').all() as Array<Record<string, unknown>>
  return rows.map(mapEventRow)
}

export function listAllOutboxRaw(db: Database.Database): OutboxEffectRow[] {
  const rows = db
    .prepare('SELECT * FROM orch_outbox ORDER BY causation_seq ASC, effect_id ASC')
    .all() as Array<Record<string, unknown>>
  return rows.map(mapOutboxRow)
}

/** G6: the runs a rewind discards: this session from the target's intent sequence on. */
export function listSessionRunsAfterRaw(stmts: EventSinkStatements, sessionKey: string, intentSeq: number): RunProjectionRow[] {
  const rows = stmts.listSessionRunsAfter.all(sessionKey, intentSeq) as Array<Record<string, unknown>>
  return rows.map(mapRunRow)
}

/** D1: the session's queued runs in release order: held ones last, then by position. */
export function listQueuedRunsRaw(stmts: EventSinkStatements, sessionKey: string): RunProjectionRow[] {
  const rows = stmts.listQueuedRuns.all(sessionKey) as Array<Record<string, unknown>>
  return rows.map(mapRunRow)
}

function mapGrantRow(row: Record<string, unknown>): SessionMessageGrantRow {
  const source = row.revocation_source
  return {
    grantId: String(row.grant_id),
    callerSessionKey: String(row.caller_session_key),
    targetSessionKey: String(row.target_session_key),
    createdAt: Number(row.created_at),
    revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at),
    revocationSource: source === 'explicit' || source === 'automatic' || source === 'unknown'
      ? source as GrantRevocationSource
      : null,
    blockRequests: row.block_requests === null || row.block_requests === undefined ? 0 : Number(row.block_requests)
  }
}

export function readGrantRaw(stmts: EventSinkStatements, grantId: string): SessionMessageGrantRow | undefined {
  const row = stmts.readGrant.get(grantId) as Record<string, unknown> | undefined
  return row ? mapGrantRow(row) : undefined
}

/**
 * Only a revocation that the durable projection proves automatic lifts the delegation block.
 * Missing rows, unprovable legacy rows, and explicit revocations all fail closed.
 */
export function grantExplicitlyRevoked(
  grant: Pick<SessionMessageGrantRow, 'revokedAt' | 'revocationSource'> | undefined
): boolean {
  return Boolean(grant && grant.revokedAt !== null && grant.revocationSource !== 'automatic')
}

export function findActiveGrantRaw(
  stmts: EventSinkStatements,
  callerSessionKey: string,
  targetSessionKey: string
): SessionMessageGrantRow | undefined {
  const row = stmts.findActiveGrant.get(callerSessionKey, targetSessionKey) as Record<string, unknown> | undefined
  return row ? mapGrantRow(row) : undefined
}

export function readLimitCountRaw(stmts: EventSinkStatements, kind: string, scopeKey: string, since: number): number {
  const row = stmts.readLimitCount.get(kind, scopeKey, since) as { count?: number } | undefined
  return Number(row?.count ?? 0)
}
