import type { ConversationPage } from '../shared/conversation-api'
import type { LoadedSessionTurn } from '../shared/session-history'
import type { ConversationServiceDeps } from './conversation-service-deps'
import type { Conversation } from '../shared/conversation'
import { historyPageBudget } from '../shared/session-history'
import { conversationSummary } from './conversation-summary'
import { visibleConversationTurns } from '../shared/conversation'
import { sideChatPage } from './conversation-side-chat'
import { findResumeFallbackTurn } from './conversation-fallback-chain'

/**
 * D6/G7: the first page is the newest 10 turns, an older page 40; both are bounded by the shared
 * baseline budget (1 MiB / 2 MiB), so this reader and the detail page agree on page width.
 */
export const CONVERSATION_PAGE_TURNS = historyPageBudget(false).turns

type ConversationTurn = Conversation['turns'][number]

/**
 * Read exactly one page and resolve each selected turn's archived history once.
 *
 * Turn projection is batched per binding/archive so a page never rereads one native
 * session per turn. `loadTurns` answers only the turns it could project: a turn with
 * no history entry stays explicitly unavailable instead of being shown as empty.
 */
export async function readConversationPage(
  deps: Pick<ConversationServiceDeps, 'store' | 'loadTurns' | 'readProjection'>,
  active: ReadonlySet<string>,
  id: string,
  beforeOrdinal?: number
): Promise<ConversationPage> {
  const conversation = await deps.store.read(id)
  if (!conversation) throw new Error('找不到对话，不会自动创建空历史')
  const frozen = sideChatPage(conversation)
  if (conversation.deletion) {
    return { summary: conversationSummary(conversation, active), bindings: structuredClone(conversation.bindings), turns: [] }
  }
  const projection = deps.readProjection?.(conversation)
  if (projection === null) throw new Error('找不到对话投影')
  // G6: the page walks the turns a reader may see; a discarded turn keeps its ordinal but takes no
  // room in a page, so the window and the cursor below it count the same list.
  const readable = visibleConversationTurns(conversation)
  const end = beforeOrdinal === undefined
    ? readable.length
    : Math.max(0, Math.min(beforeOrdinal, readable.length))
  const budget = historyPageBudget(beforeOrdinal !== undefined)
  const start = Math.max(0, end - budget.turns)
  const window = readable.slice(start, end)
  const bodies = await loadPageHistory(deps, conversation, window)
  // D6/G7: the byte budget trims whole turns from the oldest side and always keeps the newest one,
  // so the cursor that follows is the oldest kept turn and the next read neither repeats nor skips.
  let first = 0
  let bytes = 0
  for (let index = window.length - 1; index >= 0; index -= 1) {
    const turn = window[index]
    const size = Buffer.byteLength(JSON.stringify({ turn, history: bodies.get(turn.runId) ?? null }), 'utf8')
    if (index < window.length - 1 && bytes + size > budget.bytes) {
      first = index + 1
      break
    }
    bytes += size
  }
  const selected = window.slice(first)
  const ordinals = projection?.turnOrdinals(selected.map(turn => turn.runId))
  const history = bodies
  const current = deps.readProjection?.(conversation)
  if (current === null) throw new Error('找不到对话投影')
  const notices = current?.delegationNoticeIds?.(selected)
  const turns = selected.map((turn: ConversationTurn) => {
    const binding = conversation.bindings.find((candidate) => candidate.id === turn.bindingId)!
    const loaded = history.get(turn.runId)
    const notice = notices?.has(turn.runId)
    const fallback = findResumeFallbackTurn(conversation, turn)
    return {
      ordinal: ordinals?.get(turn.runId) ?? turn.ordinal,
      runId: turn.runId,
      bindingId: turn.bindingId,
      providerId: binding.providerId,
      ...(turn.origin === 'dispatch' ? { commandId: turn.commandId } : {}),
      ...(notice ? { delegationNotice: true as const }
        : turn.origin === 'dispatch' && turn.submittedPrompt ? { submittedPrompt: turn.submittedPrompt } : {}),
      delivery: turn.origin === 'imported' ? { status: 'imported' as const } : turn.delivery,
      ...(turn.origin === 'imported' && turn.uncertainReason !== undefined ? { uncertainReason: turn.uncertainReason } : {}),
      ...(fallback ? {
        fallback: {
          commandId: fallback.commandId,
          runId: fallback.runId,
          delivery: structuredClone(fallback.delivery)
        }
      } : {}),
      ...(loaded ? { history: notice ? { ...loaded, userText: '' } : loaded } : {}),
      ...(!loaded ? { unavailableReason: '历史正文需从其权威归档读取' } : {})
    }
  })
  return {
    summary: conversationSummary(conversation, active, projection),
    bindings: structuredClone(conversation.bindings),
    turns,
    ...(projection ? { projection: { sessionKey: conversation.id, revSeq: projection.revSeq, ...(projection.legacy ? { legacyBefore: true as const } : {}) } } : {}),
    ...(frozen ? { sideChat: frozen } : {}),
    ...(start + first > 0 ? { nextBeforeOrdinal: start + first } : {})
  }
}

/** Imported prefix turns have no archive of their own; only archived turns can project. */
async function loadPageHistory(
  deps: Pick<ConversationServiceDeps, 'loadTurns'>,
  conversation: Conversation,
  selected: readonly ConversationTurn[]
): Promise<ReadonlyMap<string, LoadedSessionTurn>> {
  if (!deps.loadTurns) return new Map()
  const archived = selected.filter((turn) => turn.archive)
  if (archived.length === 0) return new Map()
  return deps.loadTurns(conversation, archived)
}
