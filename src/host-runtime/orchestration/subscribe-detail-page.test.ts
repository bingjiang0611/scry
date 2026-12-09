import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventSink } from './event-sink'
import { DETAIL_PAGE_BYTES, DETAIL_PAGE_TURNS, decodeDetailCursor, encodeDetailCursor, readDetailPage } from './subscribe-detail-page'
import { HISTORY_PAGE_BUDGET } from '../../shared/session-history'

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

function dbWithTurns(count: number, size = 16): { db: EventSink['handle']['db']; close: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'scry-d6-'))
  dirs.push(dir)
  const sink = EventSink.open({ userDataDir: dir })
  for (let index = 1; index <= count; index += 1) {
    sink.handle.db.prepare(
      `INSERT INTO orch_p_turn (session_key, ordinal, run_id, ordinal_origin, user_text_preview, delivery, rev_seq)
       VALUES (?, ?, ?, 'native', ?, 'sent', ?)`
    ).run('s1', index, `run-${index}`, 'x'.repeat(size), index)
  }
  return { db: sink.handle.db, close: () => sink.close() }
}

// D6: the detail snapshot grew with the conversation. A page must be bounded by turns and bytes,
// and continuing it must never repeat or skip a turn.

describe('D6: detail snapshot paging', () => {
  it('returns the newest page and a cursor for the older turns', () => {
    const { db, close } = dbWithTurns(DETAIL_PAGE_TURNS + 5)
    try {
      const page = readDetailPage(db, 's1')
      expect(page.rows).toHaveLength(DETAIL_PAGE_TURNS)
      expect(page.rows.at(-1)?.ordinal).toBe(DETAIL_PAGE_TURNS + 5)
      expect(page.rows[0]?.ordinal).toBe(6)
      expect(page.nextCursor).toBeDefined()
      expect(decodeDetailCursor(page.nextCursor)).toBe(6)
    } finally { close() }
  })

  it('continues without repeating or skipping and ends without a cursor', () => {
    const { db, close } = dbWithTurns(DETAIL_PAGE_TURNS + 5)
    try {
      const seen: number[] = []
      let cursor: string | undefined
      for (let guard = 0; guard < 10; guard += 1) {
        const page = readDetailPage(db, 's1', cursor)
        seen.unshift(...page.rows.map(row => Number(row.ordinal)))
        cursor = page.nextCursor
        if (!cursor) break
      }
      expect(seen).toEqual(Array.from({ length: DETAIL_PAGE_TURNS + 5 }, (_, index) => index + 1))
    } finally { close() }
  })

  it('cuts a page short on the byte budget and still continues from the oldest kept turn', () => {
    const { db, close } = dbWithTurns(DETAIL_PAGE_TURNS, DETAIL_PAGE_BYTES)
    try {
      const page = readDetailPage(db, 's1')
      expect(page.rows).toHaveLength(1)
      expect(page.truncated).toBe(true)
      expect(decodeDetailCursor(page.nextCursor)).toBe(DETAIL_PAGE_TURNS)
    } finally { close() }
  })

  it('serves the first page for a cursor it cannot parse', () => {
    const { db, close } = dbWithTurns(3)
    try {
      expect(readDetailPage(db, 's1', 'nonsense').rows).toHaveLength(3)
      expect(readDetailPage(db, 's1', 'd6:-4').rows).toHaveLength(3)
    } finally { close() }
  })

  // D6/G7: the first page is the baseline's 10 turns; an older page carries 40. 基准里「原始 300 轮」限的是
  // 一次读取扫描的行数，Scry 一行一轮，所以它只会宽于页轮数，不会成为瓶颈。
  it('第一页 10 轮，更早的页 40 轮，预算表与基准参数一致', () => {
    expect(HISTORY_PAGE_BUDGET.first).toMatchObject({ turns: 10, itemsWithoutTurn: 75, turnItems: 500, bytes: 1024 * 1024 })
    expect(HISTORY_PAGE_BUDGET.older).toMatchObject({ turns: 40, itemsWithoutTurn: 150, turnItems: 1_000, rawTurns: 300, bytes: 2 * 1024 * 1024 })
    // 原始轮次上限宽于一页：它不会把一页挤成半页。
    for (const budget of [HISTORY_PAGE_BUDGET.first, HISTORY_PAGE_BUDGET.older]) {
      expect(budget.rawTurns).toBeGreaterThanOrEqual(budget.turns)
    }
    const { db, close } = dbWithTurns(HISTORY_PAGE_BUDGET.older.rawTurns + 120)
    try {
      const first = readDetailPage(db, 's1')
      expect(first.rows).toHaveLength(HISTORY_PAGE_BUDGET.first.turns)
      const older = readDetailPage(db, 's1', encodeDetailCursor(Number(first.rows[0]?.ordinal)))
      expect(older.rows).toHaveLength(HISTORY_PAGE_BUDGET.older.turns)
      expect(older.rows.at(-1)?.ordinal).toBe(Number(first.rows[0]?.ordinal) - 1)
      expect(decodeDetailCursor(older.nextCursor)).toBe(Number(older.rows[0]?.ordinal))
    } finally { close() }
  })

  it('更早的页按 2 MiB 切页，比第一页装得多', () => {
    const rowBytes = Math.ceil(HISTORY_PAGE_BUDGET.first.bytes / 4)
    const { db, close } = dbWithTurns(HISTORY_PAGE_BUDGET.older.turns * 2, rowBytes)
    try {
      const first = readDetailPage(db, 's1')
      const older = readDetailPage(db, 's1', encodeDetailCursor(Number(first.rows[0]?.ordinal)))
      expect(first.rows.length).toBeLessThan(HISTORY_PAGE_BUDGET.first.turns)
      expect(first.truncated).toBe(true)
      expect(older.rows.length).toBeGreaterThan(first.rows.length)
    } finally { close() }
  })
})
