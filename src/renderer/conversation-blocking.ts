import type { ConversationPage, ConversationSummary } from '@shared/conversation-api'

/**
 * The refusals that stop a managed conversation from sending or queueing at all.
 *
 * A live turn's "still delivering" is deliberately not one of them: the host queue is
 * the place a message waits, so the Composer stays usable while `activeRunId` is set.
 */
export function conversationHardBlockedReason(
  conversation: ConversationSummary,
  page: ConversationPage | undefined,
  activeRunId: string | undefined
): string | null {
  if (!page) return '正在读取对话…'
  if (page.summary.deletion) return page.summary.blockedReason ?? '统一对话正在删除或已删除，不能执行'
  if (page.summary.archivedAt) return '对话已存档；恢复后可继续发送'
  if (page.summary.fork && page.summary.fork.status !== 'accepted') {
    return page.summary.blockedReason ?? '原生分支结果尚未确认；不会自动重建'
  }
  const runningDelivery = Boolean(activeRunId) && page.summary.blockedReason === '当前轮仍在投递'
  if (page.summary.blockedReason && !runningDelivery) return page.summary.blockedReason
  // `conversation` is read for its identity; the summary page is the authority once loaded.
  void conversation
  return null
}
