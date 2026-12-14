import { describe, expect, it } from 'vitest'
import { HISTORY_PAGE_BUDGET } from '../shared/session-history'
import { sessionHistoryPage, type LoadedSessionTurn } from './session-history'

/**
 * D6/G7: the first page is the newest 10 user turns / 1 MiB and an older page 40 turns / 2 MiB, so a
 * long session opens fast and still reaches its oldest message. Kept in its own file so the budget
 * has one focused home next to the reader it governs.
 */
const history = (count: number): LoadedSessionTurn[] =>
  Array.from({ length: count }, (_unused, index) => ({
    runId: `run-${index}`,
    userText: `turn ${index}`,
    items: [{ id: `ev-${index}`, runId: `run-${index}`, ts: '', kind: 'model', stage: 'text', text: `t${index}` }],
    done: true
  }))

describe('D6/G7: session history page budget', () => {
// D6/G7: the baseline bounds the first page to 10 user turns and gives older pages 40.
it('第一页按基准取 10 轮，更早的页按基准取 40 轮', () => {
  const turns = history(100)
  expect(sessionHistoryPage(turns).turns).toHaveLength(HISTORY_PAGE_BUDGET.first.turns)
  expect(sessionHistoryPage(turns, { before: 90 }).turns).toHaveLength(HISTORY_PAGE_BUDGET.older.turns)
  expect(sessionHistoryPage(turns, { before: 90 }).offset).toBe(50)
})

// D6/G7: one oversized page of bodies is cut by bytes from the oldest side, and the cursor moves
// with it, so the next read neither repeats nor skips a turn.
it('第一页按 1 MiB 切页，游标跟着最老保留轮次走', () => {
  const turns = history(60).map((turn) => ({ ...turn, userText: 'x'.repeat(160 * 1024) }))
  const first = sessionHistoryPage(turns)
  expect(first.turns.length).toBeLessThan(HISTORY_PAGE_BUDGET.first.turns)
  expect(first.hasOlder).toBe(true)
  expect(first.offset + first.turns.length).toBe(turns.length)
  const older = sessionHistoryPage(turns, { before: first.offset })
  expect(older.offset + older.turns.length).toBe(first.offset)
  expect(older.turns.at(-1)?.runId).toBe(turns[first.offset - 1].runId)
  expect(older.hasOlder).toBe(true)
})

// D6/G7: an older page may carry twice the bytes, so the same history needs fewer round trips.
it('更早的页按 2 MiB 切页，比第一页装得多', () => {
  const turns = history(200).map((turn) => ({ ...turn, userText: 'x'.repeat(12 * 1024) }))
  const first = sessionHistoryPage(turns)
  const older = sessionHistoryPage(turns, { before: first.offset })
  expect(older.turns.length).toBeGreaterThan(first.turns.length)
  expect(older.turns.length).toBeLessThanOrEqual(HISTORY_PAGE_BUDGET.older.turns)
})

// D6/G7: a turn's trace is one unit in Scry and is never cut in half, so the item budget applies
// where the payload is item based (`readHistoryTurnsPage`), not to the trace bodies.
it('一轮的 trace 不会被切半，页只按轮次和字节切', () => {
  const turns = history(20).map((turn) => ({
    ...turn,
    items: Array.from({ length: 200 }, (_unused, index) => ({ ...turn.items[0], id: `ev-${turn.runId}-${index}` }))
  }))
  const first = sessionHistoryPage(turns)
  expect(first.turns.at(-1)?.runId).toBe('run-19')
  expect(first.turns.every((turn) => turn.items.length === 200)).toBe(true)
  expect(first.turns.length).toBe(HISTORY_PAGE_BUDGET.first.turns)
})

// D6/G7: the very last user message of a long session stays reachable.
it('一直往前翻能找到最后一条用户消息', () => {
  const turns = history(333)
  const collected: string[] = []
  let before: number | undefined
  for (let guard = 0; guard < 100; guard += 1) {
    const page = sessionHistoryPage(turns, { ...(before === undefined ? {} : { before }) })
    collected.unshift(...page.turns.map((turn) => String(turn.runId)))
    if (!page.hasOlder) break
    before = page.offset
  }
  expect(collected).toEqual(turns.map((turn) => `run-${turns.indexOf(turn)}`))
})

it('相邻页严格相邻且能一直回溯到第一轮，不丢任何轮次', () => {
  const turns = history(95)
  const collected: LoadedSessionTurn[] = []
  let before: number | undefined
  for (let guard = 0; guard < 10; guard++) {
    const page = sessionHistoryPage(turns, { before, limit: 40 })
    expect(page.offset + page.turns.length).toBe(before ?? turns.length)
    collected.unshift(...page.turns)
    if (!page.hasOlder) {
      expect(page.offset).toBe(0)
      break
    }
    before = page.offset
  }
  expect(collected.map((turn) => turn.runId)).toEqual(turns.map((turn) => turn.runId))
})
})
