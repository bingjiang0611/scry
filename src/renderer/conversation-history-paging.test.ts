import { describe, expect, it } from 'vitest'
import type { ConversationPage } from '@shared/conversation-api'
import { mergeLatestConversationPage, mergeOlderConversationPage } from './conversation-history-paging'

function page(ordinals: number[], nextBeforeOrdinal?: number, deletion = false): ConversationPage {
  return {
    summary: { deletion: deletion ? { id: 'c1' } : undefined },
    bindings: [],
    turns: ordinals.map(ordinal => ({ ordinal, runId: `run-${ordinal}` })),
    ...(nextBeforeOrdinal !== undefined ? { nextBeforeOrdinal } : {})
  } as unknown as ConversationPage
}

describe('conversation history paging', () => {
  it('keeps loaded older pages when the newest page refreshes', () => {
    const loaded = page([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    const latest = page([7, 8, 9, 10, 11, 12], 6)
    const merged = mergeLatestConversationPage(loaded, latest)
    expect(merged.turns.map(turn => turn.ordinal)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    expect(merged.nextBeforeOrdinal).toBeUndefined()
  })

  it('keeps the older cursor when only part of the history is loaded', () => {
    const loaded = page([41, 42, 43, 44, 45, 46, 47, 48, 49, 50], 40)
    const latest = page([43, 44, 45, 46, 47, 48, 49, 50, 51, 52], 42)
    const merged = mergeLatestConversationPage(loaded, latest)
    expect(merged.turns.map(turn => turn.ordinal)).toEqual([41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52])
    expect(merged.nextBeforeOrdinal).toBe(40)
  })

  it('prepends an older page and advances the cursor', () => {
    const current = page([41, 42, 43, 44, 45, 46, 47, 48, 49, 50], 40)
    const older = page([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    const merged = mergeOlderConversationPage(current, older)
    expect(merged.turns.map(turn => turn.ordinal)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50])
    expect(merged.nextBeforeOrdinal).toBeUndefined()
  })

  it('keeps the readable-turn cursor when discarded turns leave ordinal gaps', () => {
    const loaded = page([21, 23, 25], 17)
    const latest = page([25, 28, 30], 22)
    const merged = mergeLatestConversationPage(loaded, latest)
    expect(merged.turns.map(turn => turn.ordinal)).toEqual([21, 23, 25, 28, 30])
    expect(merged.nextBeforeOrdinal).toBe(17)
    const older = page([1, 3, 5, 7, 9], undefined)
    expect(mergeOlderConversationPage(merged, older).nextBeforeOrdinal).toBeUndefined()
  })

  it('drops a stale cursor after a rewind', () => {
    const loaded = page([41, 42, 43, 44, 45, 46, 47, 48, 49, 50], 40)
    const latest = page([26, 27, 28, 29, 30, 31, 32, 33, 34, 35], 25)
    const merged = mergeLatestConversationPage(loaded, latest)
    expect(merged.turns.map(turn => turn.ordinal)).toEqual([26, 27, 28, 29, 30, 31, 32, 33, 34, 35])
    expect(merged.nextBeforeOrdinal).toBe(25)
  })

  it('replaces everything when the conversation is deleted or emptied', () => {
    const loaded = page([41, 42], 40)
    const deleted = page([], undefined, true)
    expect(mergeLatestConversationPage(loaded, deleted).turns).toEqual([])
    const emptied = page([])
    expect(mergeLatestConversationPage(loaded, emptied).turns).toEqual([])
    expect(mergeLatestConversationPage(loaded, emptied).nextBeforeOrdinal).toBeUndefined()
  })
})
