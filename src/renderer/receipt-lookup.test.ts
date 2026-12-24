import { describe, expect, it, vi } from 'vitest'
import type { ConversationPage, ConversationSummary } from '@shared/conversation-api'
import { createComposerDraftStore, type ComposerDraft, type ComposerPendingSubmission } from './composer-drafts'
import { reconcilePendingDrafts } from './composer-pending'
import { readReceiptTurns } from './receipt-lookup'

const summary = (id: string, revision = 5, turnCount = 20): ConversationSummary => ({
  id, cwd: '/tmp', title: id, revision, turnCount
})

const accepted = (commandId: string, ordinal: number): ConversationPage['turns'][number] => ({
  ordinal, runId: `run-${commandId}`, bindingId: 'binding', providerId: 'codex', commandId,
  delivery: { status: 'accepted', nativeSessionId: 'native', outcome: 'completed', nativeItems: [] }
})

const page = (id: string, turns: ConversationPage['turns'], nextBeforeOrdinal?: number, revision = 5): ConversationPage => ({
  summary: summary(id, revision, 20), bindings: [], turns,
  ...(nextBeforeOrdinal !== undefined ? { nextBeforeOrdinal } : {})
})

const pending = (conversationId: string, commandId: string): ComposerPendingSubmission => ({
  commandId, conversationId, prompt: 'question', attachments: [],
  target: { providerId: 'codex', permissionMode: 'default' }, selectedItems: [],
  expectedRevision: 3, expectedContinuationKey: 'identity:codex:default', phase: 'unknown', submittedAt: 1
})

const draftStore = (receipt: ComposerPendingSubmission) => createComposerDraftStore(new Map<string, ComposerDraft>([
  ['draft', { input: '', attachments: [], pending: receipt }]
]))

describe('readReceiptTurns', () => {
  it('follows the cursor through a byte-truncated page and stops when the receipt is found', async () => {
    const calls: Array<number | undefined> = []
    const target = { ...accepted('command-old', 1), history: { userText: 'original', items: [] } }
    const read = vi.fn(async (id: string, beforeOrdinal?: number) => {
      calls.push(beforeOrdinal)
      if (beforeOrdinal === undefined) return page(id, [accepted('command-new', 12)], 11)
      if (beforeOrdinal === 11) return page(id, [accepted('command-mid', 3)], 2)
      return page(id, [target])
    })
    const turns = await readReceiptTurns(read, 'conversation', 'command-old')
    expect(calls).toEqual([undefined, 11, 2])
    expect(turns).toEqual([accepted('command-old', 1)])
    expect('history' in turns[0]).toBe(false)
  })

  it('returns only after every page was checked when the receipt is absent', async () => {
    const calls: Array<number | undefined> = []
    const read = vi.fn(async (id: string, beforeOrdinal?: number) => {
      calls.push(beforeOrdinal)
      if (beforeOrdinal === undefined) return page(id, [accepted('command-new', 4)], 2)
      return page(id, [accepted('command-oldest', 1)])
    })
    const turns = await readReceiptTurns(read, 'conversation', 'command-missing')
    expect(calls).toEqual([undefined, 2])
    expect(turns).toEqual([])
  })

  it('propagates a failed page read instead of claiming absence', async () => {
    const read = vi.fn(async (id: string, beforeOrdinal?: number) => {
      if (beforeOrdinal === undefined) return page(id, [accepted('command-new', 2)], 1)
      throw new Error('read failed')
    })
    await expect(readReceiptTurns(read, 'conversation', 'command-missing')).rejects.toThrow('read failed')
  })

  it.each([0, -1, 1.5, Number.NaN])('rejects an invalid cursor %s', async cursor => {
    const read = vi.fn(async (id: string) => page(id, [accepted('command-new', 2)], cursor))
    await expect(readReceiptTurns(read, 'conversation', 'command-missing')).rejects.toThrow()
  })

  it('rejects a cursor that does not move older', async () => {
    const read = vi.fn(async (id: string, beforeOrdinal?: number) => {
      if (beforeOrdinal === undefined) return page(id, [accepted('command-new', 3)], 2)
      return page(id, [accepted('command-mid', 2)], 2)
    })
    await expect(readReceiptTurns(read, 'conversation', 'command-missing')).rejects.toThrow()
  })

  it('rejects an empty page that still offers an older cursor', async () => {
    const read = vi.fn(async (id: string) => page(id, [], 2))
    await expect(readReceiptTurns(read, 'conversation', 'command-missing')).rejects.toThrow()
  })

  it('rejects repeated turns from an overlapping stale page', async () => {
    const repeated = accepted('command-new', 3)
    const read = vi.fn(async (id: string, beforeOrdinal?: number) => beforeOrdinal === undefined
      ? page(id, [repeated], 2)
      : page(id, [repeated, accepted('command-mid', 2)]))
    await expect(readReceiptTurns(read, 'conversation', 'command-missing')).rejects.toThrow()
  })

  it('rejects a revision change between pages', async () => {
    const read = vi.fn(async (id: string, beforeOrdinal?: number) => beforeOrdinal === undefined
      ? page(id, [accepted('command-new', 3)], 2, 5)
      : page(id, [accepted('command-mid', 2)], undefined, 6))
    await expect(readReceiptTurns(read, 'conversation', 'command-missing')).rejects.toThrow()
  })

  it('rejects a page for another conversation', async () => {
    const read = vi.fn(async () => page('other-conversation', []))
    await expect(readReceiptTurns(read, 'conversation', 'command-missing')).rejects.toThrow()
  })

  it('stops a hostile sequence of decreasing cursors', async () => {
    let cursor = 100_000
    const read = vi.fn(async (id: string) => {
      const next = cursor
      cursor -= 1
      return page(id, [accepted(`command-${next}`, next)], next)
    })
    await expect(readReceiptTurns(read, 'conversation', 'command-missing')).rejects.toThrow()
    expect(read.mock.calls.length).toBeLessThanOrEqual(10_001)
  })
})

describe('reconcilePendingDrafts receipt lookup', () => {
  it('clears an accepted receipt beyond the newest page', async () => {
    const receipt = pending('conversation', 'command-old')
    const drafts = draftStore(receipt)
    const read = vi.fn(async (id: string, beforeOrdinal?: number) => beforeOrdinal === undefined
      ? page(id, [accepted('command-new', 12)], 11)
      : page(id, [accepted('command-old', 1)]))
    await reconcilePendingDrafts({ draftStore: drafts, read })
    expect(drafts.getSnapshot().get('draft')?.pending).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('keeps the receipt when an older read fails', async () => {
    const receipt = pending('conversation', 'command-old')
    const drafts = draftStore(receipt)
    const read = vi.fn(async (id: string, beforeOrdinal?: number) => {
      if (beforeOrdinal === undefined) return page(id, [accepted('command-new', 12)], 11)
      throw new Error('read failed')
    })
    await reconcilePendingDrafts({ draftStore: drafts, read })
    expect(drafts.getSnapshot().get('draft')?.pending).toEqual(receipt)
  })
})
