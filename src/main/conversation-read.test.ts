import { describe, expect, it } from 'vitest'
import { readConversationPage } from './conversation-read'
import { conversationSummary } from './conversation-summary'
import { HISTORY_PAGE_BUDGET } from '../shared/session-history'
import type { Conversation, DispatchedConversationTurn, ImportedConversationTurn } from '../shared/conversation'
import { visibleConversationTurns } from '../shared/conversation'

/**
 * D6/G7: the unified conversation follows the same baseline budget as every other reader — the
 * first page is the newest 10 user turns, an older page carries 40 — so Mac, desktop remote and the
 * device never disagree about how much history one page holds.
 */
function conversationOf(count: number): Conversation {
  const binding = { id: 'binding-1', providerId: 'codex' as const, cwd: '/tmp/ws', continuationKey: 'identity-a' }
  const turns: DispatchedConversationTurn[] = Array.from({ length: count }, (_unused, index) => ({
    ordinal: index + 1,
    origin: 'dispatch',
    runId: `run-${index + 1}`,
    bindingId: binding.id,
    commandId: `command-${index + 1}`,
    intentHash: 'hash',
    resumeSessionId: null,
    importedItems: [],
    omittedItems: [],
    items: [],
    archive: { sessionId: 'archive-1' },
    delivery: { status: 'accepted', nativeSessionId: 'native-1', outcome: 'completed', nativeItems: [] }
  }))
  return { version: 1, id: 'conversation-1', cwd: '/tmp/ws', revision: 1, bindings: [binding], turns }
}

function depsOf(conversation: Conversation, bodyText?: string) {
  return {
    store: { read: async (id: string) => (id === conversation.id ? conversation : undefined) },
    loadTurns: async () => new Map(conversation.turns.map((turn) => [turn.runId, {
      runId: turn.runId, userText: bodyText ?? 'hello', items: [], done: true
    }])),
    readProjection: undefined
  }
}

describe('D6/G7: unified conversation page budget', () => {
  it('recognizes a pending queued command only when the projected active run matches this turn', () => {
    const conversation = conversationOf(1)
    const turn = conversation.turns[0] as DispatchedConversationTurn
    turn.delivery = { status: 'pending' }
    delete turn.archive
    const summary = (activeRunId: string | null) => conversationSummary(conversation, new Set(), {
      activeRunId, revSeq: 1, legacy: false, title: null, archivedAt: null, pinnedAt: null, turnOrdinals: () => new Map()
    })
    expect(summary(turn.commandId).blockedReason).toBe('当前轮仍在投递')
    expect(summary(turn.runId).blockedReason).toBe('当前轮仍在投递')
    expect(summary('unrelated').blockedReason).toContain('没有可关联的运行')
    expect(summary(null).blockedReason).toContain('没有可关联的运行')
  })

  it('serves the newest 10 turns on the first page', async () => {
    const conversation = conversationOf(60)
    const page = await readConversationPage(depsOf(conversation) as never, new Set(), conversation.id)
    expect(page.turns).toHaveLength(HISTORY_PAGE_BUDGET.first.turns)
    expect(page.turns.at(-1)?.ordinal).toBe(60)
    expect(page.turns[0]?.ordinal).toBe(51)
    expect(page.nextBeforeOrdinal).toBe(50)
  })

  it('serves up to 40 turns on an older page and reaches the first turn', async () => {
    const conversation = conversationOf(200)
    const seen: number[] = []
    let before: number | undefined
    for (let guard = 0; guard < 20; guard += 1) {
      const page = await readConversationPage(depsOf(conversation) as never, new Set(), conversation.id, before)
      seen.unshift(...page.turns.map((turn) => turn.ordinal))
      before = page.nextBeforeOrdinal
      if (before === undefined) break
    }
    expect(seen).toEqual(Array.from({ length: 200 }, (_unused, index) => index + 1))
    // 200 = 10 (first page) + 40 + 40 + 40 + 40 + 30
    expect(seen[0]).toBe(1)
  })

  it('cuts an older page by bytes from the oldest side and keeps the cursor aligned', async () => {
    const conversation = conversationOf(80)
    const older = await readConversationPage(depsOf(conversation, 'x'.repeat(120 * 1024)) as never, new Set(), conversation.id, 79)
    expect(older.turns.length).toBeLessThan(HISTORY_PAGE_BUDGET.older.turns)
    expect(older.turns.length).toBeGreaterThan(0)
    expect(older.turns.at(-1)?.ordinal).toBe(79)
    expect(older.nextBeforeOrdinal).toBe(older.turns[0].ordinal - 1)
  })

  it('cuts the first page by the smaller first-page byte budget', async () => {
    const conversation = conversationOf(80)
    const first = await readConversationPage(depsOf(conversation, 'x'.repeat(120 * 1024)) as never, new Set(), conversation.id)
    expect(first.turns.length).toBeLessThan(HISTORY_PAGE_BUDGET.first.turns)
    expect(first.turns.at(-1)?.ordinal).toBe(80)
    expect(first.nextBeforeOrdinal).toBe((first.turns[0]?.ordinal ?? 1) - 1)
  })
})
describe('uncertain imported page turns', () => {
  const UNCERTAIN = '已尝试投递，尚无可归属的原生接收回执'

  it('passes uncertainReason through only for uncertain imported turns on every page', async () => {
    const conversation = conversationOf(40)
    const gap: ImportedConversationTurn = {
      ordinal: 1, origin: 'imported', runId: 'run-1', bindingId: 'binding-1', items: [],
      nativeItems: [], uncertainReason: UNCERTAIN
    }
    const ordinary: ImportedConversationTurn = {
      ordinal: 2, origin: 'imported', runId: 'run-2', bindingId: 'binding-1', items: [], nativeItems: []
    }
    conversation.turns[0] = gap
    conversation.turns[1] = ordinary

    const first = await readConversationPage(depsOf(conversation) as never, new Set(), conversation.id)
    expect(first.turns.every((turn) => !('uncertainReason' in turn))).toBe(true)

    const older = await readConversationPage(depsOf(conversation) as never, new Set(), conversation.id, first.nextBeforeOrdinal)
    expect(older.turns[0]).toMatchObject({ ordinal: 1, delivery: { status: 'imported' }, uncertainReason: UNCERTAIN })
    expect(older.turns[1]).toMatchObject({ ordinal: 2, delivery: { status: 'imported' } })
    expect('uncertainReason' in older.turns[1]).toBe(false)
  })

  it('exposes the submitted prompt while the running turn has no archive', async () => {
    const conversation = conversationOf(1)
    const turn = conversation.turns[0] as DispatchedConversationTurn
    delete turn.archive
    turn.delivery = { status: 'pending' }
    turn.submittedPrompt = 'why is the icon like this'
    const page = await readConversationPage(depsOf(conversation) as never, new Set([turn.runId]), conversation.id)
    expect(page.turns[0]?.submittedPrompt).toBe('why is the icon like this')
    expect(page.turns[0]?.history).toBeUndefined()
  })
})

describe('G6: a discarded turn leaves every reader', () => {
  it('identifies the provider of the latest visible turn without guessing a missing binding', () => {
    const conversation = conversationOf(2)
    conversation.bindings.push({ id: 'other', providerId: 'pi', continuationKey: 'identity-b' })
    conversation.turns[1].bindingId = 'other'
    const latest = () => conversationSummary(conversation, new Set()).lastTurn
    expect(latest()).toEqual({ runId: 'run-2', providerId: 'pi' })
    conversation.turns[1].discardedAt = 50
    expect(latest()).toEqual({ runId: 'run-1', providerId: 'codex' })
    conversation.bindings.shift()
    expect(latest()).toBeUndefined()
  })

  // The defect this fixes: after 倒回对话 the turn stayed visible in the Mac list, the device pages and
  // the transcript archive, so the user saw a turn the Provider had already forgotten.
  it('drops a discarded turn from the page and keeps its neighbours', async () => {
    const conversation = {
      id: 'c1',
      revision: 3,
      turns: [
        { turnId: 't1', runId: 'run-1', ordinal: 1, userText: 'keep', assistantText: 'a1', state: 'done' },
        { turnId: 't2', runId: 'run-2', ordinal: 2, userText: 'discard', assistantText: 'a2', state: 'done', discardedAt: 50 },
        { turnId: 't3', runId: 'run-3', ordinal: 3, userText: 'also discarded', state: 'running', discardedAt: 50 }
      ]
    } as unknown as Conversation
    expect(visibleConversationTurns(conversation).map((turn) => turn.runId)).toEqual(['run-1'])
  })
})
