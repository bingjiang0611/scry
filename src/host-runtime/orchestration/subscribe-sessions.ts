import type { SubscribeSessionRow, SubscribeSnapshot } from '../../shared/orchestration-subscribe'
import type { EventSink } from './event-sink'
import { deviceSessionOutcome, visibleCatalog } from './subscribe-device-fields'
import { mapSessionRow } from './projection-mappers'
import type { SessionProjectionRow } from './types'

export function projectSubscribeSession(
  mapped: SessionProjectionRow,
  canReadCwd: (cwd: string | null) => boolean,
  scope: 'remote' | 'local',
  pending?: ReadonlySet<string>
): SubscribeSessionRow {
  return {
    sessionKey: mapped.sessionKey,
    conversationId: mapped.conversationId,
    provider: mapped.provider,
    profile: mapped.profile,
    cwd: mapped.cwd,
    title: mapped.title,
    ts: mapped.ts,
    pinnedAt: mapped.pinnedAt,
    archivedAt: mapped.archivedAt,
    lastRunId: mapped.lastRunId,
    lastRunOutcome: scope === 'remote' ? deviceSessionOutcome(mapped.lastRunOutcome) : mapped.lastRunOutcome,
    activeRunId: mapped.activeRunId,
    pendingQuestions: mapped.pendingQuestions,
    ...(pending?.has(mapped.sessionKey) ? { needsDesktopApproval: true } : {}),
    legacy: mapped.legacy,
    revSeq: mapped.revSeq,
    ...(mapped.catalog ? { catalog: visibleCatalog(mapped.catalog, canReadCwd) } : {})
  }
}

interface SessionsKeysetCursor {
  archivedAt: number | null
  ts: number
  sessionKey: string
}

export function annotateProjectMains(db: EventSink['handle']['db'], rows: SubscribeSessionRow[]): void {
  const keys = rows.flatMap(row => row.conversationId === row.sessionKey ? [`conversation_catalog:${row.sessionKey}`] : [])
  if (!keys.length) return
  const entries = db.prepare(
    "SELECT key FROM orch_meta WHERE key IN (SELECT value FROM json_each(?)) AND CASE WHEN json_valid(value) THEN json_type(value, '$.projectMain') = 'true' END"
  ).all(JSON.stringify(keys)) as Array<{ key: string }>
  const mains = new Set(entries.map(row => row.key))
  for (const row of rows) if (mains.has(`conversation_catalog:${row.sessionKey}`)) row.projectMain = true
}

function encodeSessionsCursor(cursor: SessionsKeysetCursor): string {
  return Buffer.from(JSON.stringify([cursor.archivedAt, cursor.ts, cursor.sessionKey]), 'utf8').toString('base64url')
}

function decodeSessionsCursor(raw: string): SessionsKeysetCursor | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown
    if (!Array.isArray(parsed) || parsed.length !== 3) return undefined
    const [archivedAt, ts, sessionKey] = parsed
    if ((archivedAt !== null && !Number.isSafeInteger(archivedAt)) || !Number.isSafeInteger(ts) || typeof sessionKey !== 'string') {
      return undefined
    }
    return { archivedAt: archivedAt as number | null, ts: ts as number, sessionKey }
  } catch {
    return undefined
  }
}

export function pendingDesktopApprovals(db: EventSink['handle']['db']): Set<string> {
  const rows = db.prepare("SELECT DISTINCT caller FROM orch_p_message_request WHERE status='awaiting_approval' AND expires_at>?")
    .all(Date.now()) as { caller: string }[]
  return new Set(rows.map(row => row.caller))
}

export function readSessionsSnapshot(
  db: EventSink['handle']['db'],
  canReadCwd: (cwd: string | null) => boolean,
  scope: 'local' | 'remote',
  pageSize: number,
  cursorToken?: string
): NonNullable<SubscribeSnapshot['sessions']> {
  const cursor = cursorToken ? decodeSessionsCursor(cursorToken) : undefined
  const allRows = (
    cursor
      ? cursor.archivedAt === null
        ? db
            .prepare(
              `SELECT * FROM orch_p_session
               WHERE (archived_at IS NULL AND (ts < ? OR (ts = ? AND session_key > ?)))
                  OR archived_at IS NOT NULL
               ORDER BY archived_at ASC, ts DESC, session_key ASC`
            )
            .iterate(cursor.ts, cursor.ts, cursor.sessionKey)
        : db
            .prepare(
              `SELECT * FROM orch_p_session
               WHERE archived_at > ?
                  OR (archived_at = ? AND (ts < ? OR (ts = ? AND session_key > ?)))
               ORDER BY archived_at ASC, ts DESC, session_key ASC`
            )
            .iterate(cursor.archivedAt, cursor.archivedAt, cursor.ts, cursor.ts, cursor.sessionKey)
      : scope === 'local'
        ? db
            .prepare('SELECT * FROM orch_p_session ORDER BY archived_at ASC, ts DESC, session_key ASC LIMIT ?')
            .iterate(pageSize + 1)
        : db
            .prepare('SELECT * FROM orch_p_session ORDER BY archived_at ASC, ts DESC, session_key ASC')
            .iterate()
  ) as Iterable<Record<string, unknown>>

  const pending = scope === 'remote' ? pendingDesktopApprovals(db) : undefined
  const visible: SubscribeSessionRow[] = []
  let hasMore = false
  for (const raw of allRows) {
    if (!canReadCwd(raw.cwd as string | null)) continue
    if (visible.length >= pageSize) {
      hasMore = true
      break
    }
    visible.push(projectSubscribeSession(mapSessionRow(raw), canReadCwd, scope, pending))
  }

  annotateProjectMains(db, visible)
  let total: number | 'unavailable' = 'unavailable'
  if (scope === 'local') {
    total = Number((db.prepare('SELECT COUNT(*) AS c FROM orch_p_session').get() as { c: number }).c)
  } else {
    const cwds = db.prepare('SELECT cwd FROM orch_p_session').iterate() as Iterable<{ cwd: string | null }>
    total = 0
    for (const row of cwds) if (canReadCwd(row.cwd)) total++
  }

  const last = visible[visible.length - 1]
  const nextCursor =
    hasMore && last
      ? encodeSessionsCursor({ archivedAt: last.archivedAt, ts: last.ts, sessionKey: last.sessionKey })
      : undefined
  return { rows: visible, total, ...(nextCursor ? { nextCursor } : {}) }
}
