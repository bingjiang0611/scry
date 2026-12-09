import type { Database } from 'better-sqlite3'
import { historyPageBudget } from '../../shared/session-history'
import type { SubscribeHistoryPage } from '../../shared/orchestration-subscribe'

/**
 * D6: the detail snapshot used to read every turn of a session. A long session therefore produced
 * one enormous reply that grew with the conversation, and the renderer had to parse all of it
 * before showing anything. One page now carries at most `DETAIL_PAGE_TURNS` turns and
 * `DETAIL_PAGE_BYTES` of serialized rows; `nextCursor` continues towards older turns.
 *
 * The cursor is an exclusive `ordinal` bound, not an offset: turns are appended, so an offset would
 * shift under a live session and repeat or skip turns.
 */
export const DETAIL_PAGE_TURNS = historyPageBudget(false).turns
export const DETAIL_PAGE_BYTES = historyPageBudget(false).bytes

export interface DetailPage {
  rows: Array<Record<string, unknown>>
  nextCursor?: string
  truncated?: true
}

const CURSOR_PREFIX = 'd6:'
const HISTORY_MARK = 'h'

/** The projection window's cursor: continue below this turn ordinal. */
export function encodeDetailCursor(beforeOrdinal: number): string {
  return `${CURSOR_PREFIX}${beforeOrdinal}`
}

/** The history window's cursor: continue below this offset in the host's own turn list. */
export function encodeHistoryDetailCursor(before: number): string {
  return `${CURSOR_PREFIX}${HISTORY_MARK}${before}`
}

/** A cursor that does not parse is a client bug: serve the first page instead of guessing. */
export function decodeDetailCursor(cursor: string | undefined): number | undefined {
  const value = readCursorNumber(cursor)
  return value
}

/**
 * D6/G7: the two windows number their turns differently — `orch_p_turn` holds only orchestrated runs,
 * while the host's history list also holds native and archived turns. Counting one list to continue
 * the other repeats or skips turns, so a history page carries the offset the host itself served.
 */
export function decodeHistoryDetailCursor(cursor: string | undefined): number | undefined {
  const prefix = `${CURSOR_PREFIX}${HISTORY_MARK}`
  if (!cursor || !cursor.startsWith(prefix)) return undefined
  const tail = cursor.slice(prefix.length)
  if (!/^[0-9]{1,12}$/.test(tail)) return undefined
  const value = Number(tail)
  return Number.isSafeInteger(value) ? value : undefined
}

function readCursorNumber(cursor: string | undefined): number | undefined {
  if (!cursor || !cursor.startsWith(CURSOR_PREFIX)) return undefined
  const tail = cursor.slice(CURSOR_PREFIX.length)
  if (!/^[0-9]{1,12}$/.test(tail)) return undefined
  const value = Number(tail)
  return Number.isSafeInteger(value) ? value : undefined
}

export function readDetailPage(
  db: Database,
  sessionKey: string,
  cursor?: string
): DetailPage {
  const before = decodeDetailCursor(cursor)
  // D6/G7: the position decides the budget. The first page is the newest 10 turns / 1 MiB so a long
  // session answers quickly; a page below it carries 40 turns / 2 MiB. `rawTurns` bounds the rows one
  // read scans, so walking to the first user message costs a bounded number of rows per step.
  const budget = historyPageBudget(before !== undefined)
  const scanned = budget.rawTurns + 1
  // G6: a discarded turn keeps its ordinal and leaves the window, so the `d6:` cursor counts only
  // turns a reader may see — the same rule the Mac list and the archive pages follow.
  const rows = (before === undefined
    ? db.prepare('SELECT * FROM orch_p_turn WHERE session_key = ? AND discarded_at IS NULL ORDER BY ordinal DESC LIMIT ?')
      .all(sessionKey, scanned)
    : db.prepare('SELECT * FROM orch_p_turn WHERE session_key = ? AND discarded_at IS NULL AND ordinal < ? ORDER BY ordinal DESC LIMIT ?')
      .all(sessionKey, before, scanned)) as Array<Record<string, unknown>>

  const kept: Array<Record<string, unknown>> = []
  let bytes = 0
  let cutByBytes = false
  for (const row of rows.slice(0, budget.turns)) {
    const size = Buffer.byteLength(JSON.stringify(row), 'utf8')
    if (kept.length > 0 && bytes + size > budget.bytes) {
      cutByBytes = true
      break
    }
    kept.push(row)
    bytes += size
  }
  const hasMore = cutByBytes || rows.length > kept.length || rows.length > budget.turns
  // Newest page first, ascending for the client, which renders in reading order.
  kept.reverse()
  const oldest = kept[0]?.ordinal
  return {
    rows: kept,
    ...(hasMore && typeof oldest === 'number' ? { nextCursor: encodeDetailCursor(oldest) } : {}),
    ...(cutByBytes ? { truncated: true as const } : {})
  }
}

/**
 * D6/G7: the first page and the `d6:` cursor are two views of one window. A client that just read
 * the newest bodies must be able to continue with the same cursor family, so the cursor is derived
 * from the page it actually received — the oldest turn in it — instead of from a different window.
 */
export function readTurnOrdinalByRunId(
  db: Database,
  sessionKey: string,
  runId: string
): number | undefined {
  const row = db.prepare('SELECT ordinal FROM orch_p_turn WHERE session_key = ? AND run_id = ?')
    .get(sessionKey, runId) as { ordinal?: unknown } | undefined
  return typeof row?.ordinal === 'number' ? row.ordinal : undefined
}

/**
 * D6/G7: the `d6:` cursor for the page just served — the oldest position in it. The cursor is
 * exclusive, so continuing below it neither repeats the page nor skips a turn. A page whose turns
 * carry no projected identity and no host offset yields no cursor instead of a guess.
 */
export function detailCursorForPage(db: Database, sessionKey: string, page: SubscribeHistoryPage): string | undefined {
  // The history window continues from the offset it served, never from a projected turn count.
  if (isHistoryWindow(page)) {
    const before = historyWindowBefore(page)
    return before === undefined ? undefined : encodeHistoryDetailCursor(before)
  }
  const conversation = 'kind' in page
  const turns = conversation ? page.page.turns : page.turns
  const hasOlder = 'kind' in page ? page.page.nextBeforeOrdinal !== undefined : page.hasOlder
  if (!hasOlder) return undefined
  const ordinals: number[] = []
  for (const turn of turns) {
    const ordinal = 'runId' in turn && turn.runId ? readTurnOrdinalByRunId(db, sessionKey, turn.runId) : undefined
    if (ordinal !== undefined) ordinals.push(ordinal)
  }
  return ordinals.length > 0 ? encodeDetailCursor(Math.min(...ordinals)) : undefined
}

function isHistoryWindow(page: SubscribeHistoryPage): page is Extract<SubscribeHistoryPage, { kind: 'mobileHistory' | 'remoteHistory' }> {
  return 'kind' in page && (page.kind === 'mobileHistory' || page.kind === 'remoteHistory')
}

function historyWindowBefore(page: Extract<SubscribeHistoryPage, { kind: 'mobileHistory' | 'remoteHistory' }>): number | undefined {
  if (page.kind === 'mobileHistory') return page.page.hasOlder ? page.page.offset : undefined
  return page.history.hasOlder ? page.history.before : undefined
}

/**
 * D6/G7: the cursor belongs to the page the client just received, because the `d6:` cursor is
 * exclusive: continuing below the oldest turn of that page neither repeats nor skips one. A cursor
 * derived from any other window (the projection page, a guessed archive offset) would.
 */
export function applyServedPageCursor(
  detail: { nextCursor?: string },
  db: Database,
  sessionKey: string,
  page: SubscribeHistoryPage,
  remote: boolean
): void {
  const derived = detailCursorForPage(db, sessionKey, page)
  // The cursor describes `detail.turns`. A page trimmed by hydrated bodies can end at a different
  // turn, so it may only answer for a window it did not replace: a device page, or a detail page that
  // arrived without its own cursor.
  if (remote) {
    if (derived !== undefined) detail.nextCursor = derived
    else delete detail.nextCursor
    return
  }
  if (detail.nextCursor === undefined && derived !== undefined) detail.nextCursor = derived
}
