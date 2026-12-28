import { createHash } from 'node:crypto'
import type { ConversationService } from '../main/conversation-service'
import { MAX_HISTORY_TEXT } from '../main/remote/remote-gateway-history-limits'
import { flattenTraceItems } from '../main/remote/trace-output'
import type { ConversationPage } from '../shared/conversation-api'
import type { ProjectChatHistoryQuery } from '../shared/project-chat'
import type { RemoteHistoryTurn, RemoteHistoryTurnsPage } from '../shared/remote-history-turns'
import { maskSecrets } from '../shared/secret-mask'
import { HISTORY_PAGE_BUDGET } from '../shared/session-history'
import type { TraceEvent } from '../shared/trace'

function mainReply(event: TraceEvent): boolean {
  return event.kind === 'model' && (event.stage === 'text' || event.stage === 'text_delta') &&
    event.agentId == null && event.parentToolUseId == null
}

function publicTurn(turn: ConversationPage['turns'][number]): { value: RemoteHistoryTurn; partial: boolean } {
  const { runId, history, delivery } = turn
  if (!runId || runId.length > 256 || runId.includes('\0')) throw new Error('invalid_history_response')
  if (!history || (history.runId !== undefined && history.runId !== runId)) {
    const prompt = delivery.status === 'pending' && !turn.delegationNotice ? turn.submittedPrompt : undefined
    return { value: { runId, userText: maskSecrets(prompt) ?? '', items: [] }, partial: true }
  }
  let partial = delivery.status !== 'accepted' || delivery.outcome !== 'completed' ||
    history.done === false || Boolean(history.error || history.attachments?.length || turn.unavailableReason)
  // A result-only Provider has no model text events. If one was suppressed,
  // its terminal echo cannot stand in for the missing or redacted body.
  const resultOnly = !history.items.some(mainReply)
  const visible = history.items.filter(event => {
    const result = resultOnly && event.kind === 'harness' && event.stage === 'result'
    if (!mainReply(event) && !result) {
      if (event.kind === 'tool' || event.stage === 'thinking' || event.steer) partial = true
      return false
    }
    const content = event.modelContent
    if (event.runId !== runId || event.agentId != null || event.parentToolUseId != null || event.toolUseId ||
        event.isError || event.intervention || event.steer || content?.storage === 'omitted' || content?.redaction === 'failed' ||
        (content && content.content !== event.text)) {
      partial = true
      return false
    }
    if (content && (content.storage !== 'complete' || content.sourceCompleteness !== 'complete' ||
        content.redaction === 'applied' || content.contentRef)) partial = true
    return true
  })
  const answer = flattenTraceItems(visible)[0]?.text ?? ''
  // A credential may span multiple adjacent streaming tokens.
  const text = maskSecrets(answer) ?? ''
  const userText = turn.delegationNotice ? '' : maskSecrets(history.userText) ?? ''
  return {
    value: { runId, userText, items: text ? [{ kind: 'output', text }] : [] },
    partial: partial || text !== answer || userText !== history.userText
  }
}

export async function readProjectChatHistory(
  service: ConversationService, query: ProjectChatHistoryQuery
): Promise<RemoteHistoryTurnsPage> {
  const { before, conversationId, rootId, cwd } = query
  if (before !== undefined && (!Number.isSafeInteger(before) || before <= 0)) throw new Error('invalid_history_cursor')
  const page = await service.read(conversationId, before)
  const { summary } = page
  if (summary.id !== conversationId || summary.cwd !== cwd || summary.deletion || summary.archivedAt) {
    throw new Error('invalid_project_chat_target')
  }
  const totalTurns = summary.turnCount
  const end = before ?? totalTurns
  if (end > totalTurns || (page.nextBeforeOrdinal ?? 0) + page.turns.length !== end) throw new Error('invalid_history_cursor')
  const snapshot = createHash('sha256').update(JSON.stringify([rootId, conversationId, summary.revision, totalTurns])).digest('hex')
  const turns: RemoteHistoryTurn[] = []
  let partial = Boolean(summary.activeRunId)
  const budget = HISTORY_PAGE_BUDGET.first
  let remaining = budget.bytes - 512 // JSON envelope, including the version stamp
  for (const turn of page.turns.slice(-budget.turns).reverse()) {
    const projected = publicTurn(turn)
    const bytes = Buffer.byteLength(JSON.stringify(projected.value)) + 1
    if (bytes > remaining) {
      if (turns.length) break
      // A single oversized turn must still advance the cursor. Two bounded
      // strings fit even when JSON escapes every code unit as six bytes.
      const prefix = (text: string) => text.slice(0, MAX_HISTORY_TEXT).replace(/[\uD800-\uDBFF]$/, '')
      projected.value.userText = prefix(projected.value.userText)
      for (const item of projected.value.items) item.text = prefix(item.text)
      turns.push(projected.value)
      partial = true
      break
    }
    turns.unshift(projected.value)
    remaining -= bytes
    partial ||= projected.partial
  }
  const offset = end - turns.length
  // Old clients require a partial window to stay partial. A newer reader
  // can join these windows only when each one proves that no content was lost.
  const windowed = turns.length < totalTurns
  return {
    turns, totalTurns, offset, hasOlder: offset > 0, snapshot, source: 'managed_conversation',
    completeness: partial || windowed ? 'partial' : 'complete',
    ...(windowed && !partial ? { pageComplete: true } : {})
  }
}
