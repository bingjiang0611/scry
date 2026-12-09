/**
 * G6: Codex keeps its own conversation. Discarding a turn in the App without reverting the thread
 * leaves the next turn answering from turns the user threw away — the provider-native counterpart of
 * hiding a row in the list. `thread/revert` is that counterpart: it replaces the durable history with
 * the prefix before one turn, and every later turn goes with it.
 *
 * Two ways to name the boundary, both retry-safe:
 * - by the native id of the turn that stays: walk the thread's turn list backwards until it appears,
 *   and revert from the oldest turn above it. A second call finds nothing above the kept turn and
 *   reverts nothing.
 * - by count, only when the kept turn has no native id (the first turn is being discarded): count
 *   back from the newest turn and revert the oldest discarded one.
 */

export interface CodexRewindClient {
  request<T = unknown>(method: string, params: Record<string, unknown>): Promise<T>
}

/**
 * Reverting changes the persisted history and nothing else, so it asks for the sandbox a read-only
 * request would get rather than repeating the discarded run's access.
 */

interface CodexTurnSummary {
  id?: unknown
}

interface CodexTurnPage {
  data?: CodexTurnSummary[]
  nextCursor?: unknown
}

interface CodexThreadRead {
  thread?: { historyMode?: unknown; status?: unknown }
}

export interface CodexRewindRequest {
  threadId: string
  keptNativeTurnId?: string
  discardedTurns: number
}

export type CodexRewindOutcome =
  | { status: 'rewound' }
  /** Nothing above the boundary: the thread already holds the kept conversation. */
  | { status: 'already' }
  /** The conversation is not paginated history; Codex cannot revert it. */
  | { status: 'unsupported'; reason: string }

const MAX_PAGES = 40
const MAX_TURNS = 200

async function readHistoryMode(client: CodexRewindClient, threadId: string, access: Record<string, unknown>): Promise<string> {
  const read = () => client.request<CodexThreadRead>('thread/read', { threadId, includeTurns: false })
  let response = await read()
  const status = response.thread?.status
  const loaded = typeof status === 'object' && status !== null && (status as { type?: unknown }).type !== 'notLoaded'
  // A thread this process has not opened yet still has to be reverted: resuming it loads the same
  // durable history without starting a turn, and only then can it be read or reverted.
  if (!loaded) {
    await client.request('thread/resume', { threadId, excludeTurns: true, ...access })
    response = await read()
  }
  return typeof response.thread?.historyMode === 'string' ? response.thread.historyMode : 'legacy'
}

/**
 * The oldest turn that must go: everything newer than the kept turn, or the last `discardedTurns`
 * when nothing is kept. Returns `null` when the kept turn is already the newest.
 */
async function firstTurnToRevert(
  client: CodexRewindClient,
  threadId: string,
  keptNativeTurnId: string | undefined,
  discardedTurns: number
): Promise<string | null> {
  let cursor: string | null = null
  let oldestDiscarded: string | null = null
  let remaining = keptNativeTurnId === undefined ? Math.max(0, discardedTurns) : Number.MAX_SAFE_INTEGER
  let seen = 0
  for (let page = 0; page < MAX_PAGES && remaining > 0; page += 1) {
    const response: CodexTurnPage = await client.request<CodexTurnPage>('thread/turns/list', {
      threadId,
      ...(cursor === null ? {} : { cursor }),
      limit: 100,
      sortDirection: 'desc',
      itemsView: 'summary'
    })
    for (const turn of response.data ?? []) {
      const id = typeof turn.id === 'string' ? turn.id : undefined
      if (!id) continue
      seen += 1
      if (seen > MAX_TURNS) break
      if (id === keptNativeTurnId) return oldestDiscarded
      oldestDiscarded = id
      remaining -= 1
      if (remaining === 0) return oldestDiscarded
    }
    cursor = typeof response.nextCursor === 'string' ? response.nextCursor : null
    if (cursor === null) break
  }
  // A boundary that never appeared means the provider thread and the App disagree; reverting a count
  // would remove turns nobody named, so the caller gets an explicit refusal instead.
  if (keptNativeTurnId !== undefined) {
    throw new Error(`Codex 线程 ${threadId} 中找不到保留的轮次 ${keptNativeTurnId}，不能倒回`)
  }
  // The same disagreement in the count path is not "nothing to revert": it means the thread holds fewer
  // turns than the App discarded, so a revert would claim a rewind the Provider never performed.
  if (remaining > 0) {
    throw new Error(`Codex 线程 ${threadId} 只有 ${seen} 轮，少于要倒回的 ${discardedTurns} 轮，不能倒回`)
  }
  return oldestDiscarded
}

export async function rewindCodexThread(
  client: CodexRewindClient,
  request: CodexRewindRequest & { access?: Record<string, unknown> }
): Promise<CodexRewindOutcome> {
  const mode = await readHistoryMode(client, request.threadId, request.access ?? {})
  if (mode !== 'paginated') {
    return { status: 'unsupported', reason: 'codex_legacy_history' }
  }
  const beforeTurnId = await firstTurnToRevert(client, request.threadId, request.keptNativeTurnId, request.discardedTurns)
  if (beforeTurnId === null) return { status: 'already' }
  await client.request('thread/revert', { threadId: request.threadId, beforeTurnId })
  return { status: 'rewound' }
}