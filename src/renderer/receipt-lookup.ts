import type { ConversationPage } from '@shared/conversation-api'

const MAX_RECEIPT_LOOKUP_PAGES = 10_000

export async function readReceiptTurns(
  read: (id: string, beforeOrdinal?: number) => Promise<ConversationPage>,
  conversationId: string,
  commandId: string
): Promise<ConversationPage['turns']> {
  const seenRunIds = new Set<string>()
  let beforeOrdinal: number | undefined
  let revision: number | undefined
  let pages = 0
  for (;;) {
    if (pages >= MAX_RECEIPT_LOOKUP_PAGES) throw new Error('回执核对页数超出上限')
    const page = await read(conversationId, beforeOrdinal)
    pages += 1
    if (!page || !page.summary || page.summary.id !== conversationId) {
      throw new Error('回执核对返回了其他对话的页')
    }
    if (page.projection && page.projection.sessionKey !== conversationId) {
      throw new Error('回执核对返回了其他会话投影的页')
    }
    if (revision === undefined) revision = page.summary.revision
    else if (page.summary.revision !== revision) {
      throw new Error('回执核对期间对话 revision 发生变化')
    }
    for (const turn of page.turns) {
      if (seenRunIds.has(turn.runId)) throw new Error('回执核对返回了重复轮次')
      seenRunIds.add(turn.runId)
      if (turn.commandId === commandId) {
        const { history: _history, ...receipt } = turn
        return [receipt]
      }
    }
    const cursor = page.nextBeforeOrdinal
    if (cursor === undefined) return []
    if (!Number.isSafeInteger(cursor) || cursor <= 0) throw new Error('回执核对返回了无效游标')
    if (beforeOrdinal !== undefined && cursor >= beforeOrdinal) throw new Error('回执核对游标未向更早页推进')
    if (page.turns.length === 0) throw new Error('回执核对返回了空页游标')
    beforeOrdinal = cursor
  }
}
