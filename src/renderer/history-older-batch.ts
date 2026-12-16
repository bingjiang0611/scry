import type { SessionHistoryPage } from '@shared/session-history'

// 连续上翻时把几页合并成一次 prepend，减少 commit/布局次数。每页仍走原来的分页预算，
// 这里只限制一次合并的页数与体积，不改变单页数据和 IPC 格式。
export const OLDER_PAGE_LIMIT = 140

export const OLDER_BATCH_LIMITS = {
  rapidWindowMs: 300,
  maxPages: 12,
  maxItems: 1000,
  maxChars: 1_200_000,
  maxElapsedMs: 120
} as const

const olderPageItems = (page: SessionHistoryPage): number =>
  page.turns.reduce((total, turn) => total + turn.items.length, 0)

// 页对象没有字节字段；用文本长度做保守估计，只用于决定“这一页已经够大，不再追加”。
const olderPageChars = (page: SessionHistoryPage): number =>
  page.turns.reduce(
    (total, turn) => total + turn.userText.length + turn.items.reduce((sum, item) => sum + (item.text ?? '').length, 0),
    0
  )

const olderPageHasAttachments = (page: SessionHistoryPage): boolean =>
  page.turns.some((turn) => (turn.attachments?.length ?? 0) > 0)

export function withinOlderRapidWindow(settledAt: number | null, now: number): boolean {
  return settledAt !== null && now - settledAt <= OLDER_BATCH_LIMITS.rapidWindowMs
}

export interface OlderBatchInput {
  before: number
  rapid: boolean
  loadPage: (before: number) => Promise<SessionHistoryPage | null>
  superseded: () => boolean
}

/**
 * 非连续上翻只取一页，和原来的行为一致；连续上翻最多合并 maxPages 页。
 * 页与请求游标不连续、会话轮数不一致，或会话已切换时停止；已有页照常返回，
 * 但会话已切换时不返回任何页，交给调用方按原会话校验拒绝。
 */
export async function loadOlderPages(input: OlderBatchInput): Promise<SessionHistoryPage | null> {
  const pages: SessionHistoryPage[] = []
  const limit = input.rapid ? OLDER_BATCH_LIMITS.maxPages : 1
  const startedAt = Date.now()
  let cursor = input.before
  let items = 0
  let chars = 0

  while (pages.length < limit) {
    if (pages.length > 0 && Date.now() - startedAt > OLDER_BATCH_LIMITS.maxElapsedMs) break
    const expected = cursor
    const page = await Promise.resolve()
      .then(() => input.loadPage(cursor))
      .catch(() => null)
    if (!page || page.workspaceMissing || page.turns.length === 0) break
    if (pages.length > 0 && page.totalTurns !== pages[0].totalTurns) break
    if (page.offset + page.turns.length !== expected) break
    pages.push(page)
    cursor = page.offset
    items += olderPageItems(page)
    chars += olderPageChars(page)
    if (input.superseded() || !page.hasOlder) break
    if (items >= OLDER_BATCH_LIMITS.maxItems || chars >= OLDER_BATCH_LIMITS.maxChars) break
    if (olderPageHasAttachments(page)) break
  }

  if (pages.length === 0 || input.superseded()) return null
  const oldest = pages[pages.length - 1]
  if (pages.length === 1) return oldest
  return { ...oldest, turns: pages.reverse().flatMap(page => page.turns) }
}
