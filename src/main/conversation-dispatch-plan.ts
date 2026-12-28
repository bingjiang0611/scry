import { randomUUID } from 'node:crypto'
import { conversationItemKey } from '../shared/conversation'
import type {
  Conversation, ConversationContinuation, ConversationDelivery, ConversationTarget
} from '../shared/conversation'
import type { ConversationSendRequest, ConversationSendResult } from '../shared/conversation-api'
import type { ProviderHistoricalContext } from './providers/types'
import type { ConversationServiceDeps } from './conversation-service-deps'
import { dispatchPayloadHash, targetRequest } from './conversation-summary'
import { historyCursor, planHistory } from './conversation-history-source'
import { findResumeFallbackTurn } from './conversation-fallback-chain'

const reasonOf = (error: unknown): string => String((error as Error)?.message ?? error)

export interface PreparedDispatch {
  begun: Awaited<ReturnType<ConversationServiceDeps['store']['begin']>>
  prepared: Awaited<ReturnType<ConversationServiceDeps['store']['prepareHandoff']>>
  context: ProviderHistoricalContext | undefined
  target: ConversationTarget
  payload: string
  /** Verified legacy Pi profile that this dispatch migrates to Rotom. */
  legacyRotomFrom?: string
}

export type DispatchPlan =
  | { kind: 'duplicate'; runId: string; delivery?: ConversationDelivery;
      fallback?: { runId: string; delivery: ConversationDelivery } }
  | ({ kind: 'ready' } & PreparedDispatch)

/**
 * A retry reports the durable outcome of the original attempt, and nothing more.
 *
 * Only an `accepted` delivery may be replayed as accepted; a `not_sent` delivery stays a
 * refusal. A `pending` or `unknown` attempt is not evidence of anything, so it can neither
 * be upgraded to accepted nor be replayed as a new dispatch: the caller gets an unknown
 * outcome and the command is never re-executed.
 */
export function duplicateResult(
  runId: string,
  delivery?: ConversationDelivery,
  fallback?: { runId: string; delivery: ConversationDelivery }
): ConversationSendResult {
  if (delivery?.status === 'accepted') return { status: 'accepted', runId, disposition: 'duplicate' }
  if (delivery?.status === 'not_sent') {
    if (fallback?.delivery.status === 'accepted') {
      return { status: 'accepted', runId: fallback.runId, disposition: 'duplicate' }
    }
    if (fallback && fallback.delivery.status !== 'not_sent') {
      throw new Error('该命令的投递结果尚未确认；不会自动重发')
    }
    return { status: 'not_sent', reason: delivery.reason }
  }
  throw new Error('该命令的投递结果尚未确认；不会自动重发')
}

/**
 * Settles a durable turn that exists but provably never reached the Provider.
 *
 * Returning a typed refusal while a pending intent stays behind would make the next read
 * ambiguous, so the durable record is closed first. If that settlement fails the outcome
 * is unknown and the caller must not claim the input was undelivered.
 */
async function settleNotSentBeforeReturn(
  deps: ConversationServiceDeps, conversationId: string, runId: string, reason: string
): Promise<void> {
  try {
    await deps.store.settle(conversationId, runId, { status: 'not_sent', reason }, [])
  } catch (error) {
    throw new ConversationSettlementUncertainError(`统一对话未能记录未投递结果：${reasonOf(error)}`, error)
  }
}

/**
 * The durable record of this attempt could not be closed either way. A refusal is no
 * longer provable, so the caller must report an unknown outcome instead.
 */
export class ConversationSettlementUncertainError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause })
    this.name = 'ConversationSettlementUncertainError'
  }
}

/**
 * Freezes the dispatch plan. Every await here runs before the Provider transport is
 * dispatched, so whatever throws is a host-proven `not_sent` refusal rather than an
 * unknown outcome.
 */
export async function prepareDispatch(
  deps: ConversationServiceDeps,
  conversation: Conversation,
  request: ConversationSendRequest,
  /** C4: the resume failed, so this attempt opens a new native session instead of continuing one. */
  freshSession = false
): Promise<DispatchPlan> {
  if (conversation.archivedAt) throw new Error('对话已存档，请先恢复')
  if (conversation.revision !== request.expectedRevision) throw new Error('对话已变化，请重新预览')
  if (!deps.supportsHistoricalInput(request.providerId)) throw new Error(`${request.providerId} 尚未提供可验证的历史输入交接`)
  const continuationKey = await deps.resolveContinuationKey({
    providerId: request.providerId,
    cwd: conversation.cwd,
    ...(request.agentProfileId ? { agentProfileId: request.agentProfileId } : {})
  })
  const target = targetRequest(request, continuationKey)
  if (target.continuationKey !== request.expectedContinuationKey) throw new Error('Provider 接续身份已变化，请重新预览')
  const legacy = await deps.legacyRotomBinding?.({
    conversation, providerId: request.providerId, agentProfileId: request.agentProfileId
  }) ?? { status: 'none' as const }
  if (legacy.status === 'blocked') throw new Error(legacy.reason)
  const legacyBindingId = legacy.status === 'migrate' && !freshSession ? legacy.bindingId : undefined
  const legacyRotomFrom = legacyBindingId === undefined ? undefined
    : conversation.bindings.find((candidate) => candidate.id === legacyBindingId)?.agentProfileId
  const syncedThroughOrdinal = freshSession ? null : await historyCursor(deps, conversation, target, legacyBindingId)
  const continuation: ConversationContinuation = await planHistory(deps.store.userData, conversation, target,
    syncedThroughOrdinal, freshSession, legacyBindingId)
  if (continuation.kind === 'blocked') throw new Error(continuation.reason)
  // C4: a fallback the host decided on has no user preview to match; the budgeted handoff is the
  // selection. A user send still has to match what it was shown, so nothing is handed over by surprise.
  if (!freshSession &&
    JSON.stringify(request.selectedItems.map(conversationItemKey)) !== JSON.stringify(continuation.missingItems.map(conversationItemKey))) {
    throw new Error('待交接历史与确认的预览不一致，请重新预览')
  }
  const prepared = await deps.store.prepareHandoff(conversation, continuation.missingItems,
    { userText: request.prompt, attachments: request.attachments ?? [] },
    deps.supportsHistoryReader?.(request.providerId) === true,
    continuation.kind === 'resume' ? { bindingId: continuation.bindingId, model: request.model } : undefined)
  const selectedItems = prepared.selectedItems
  const runId = randomUUID()
  const payload = dispatchPayloadHash({
    prompt: request.prompt, attachments: request.attachments, target, cwd: conversation.cwd,
    resumeSessionId: continuation.kind === 'resume' ? continuation.nativeSessionId : null,
    model: request.model, effort: request.effort,
    permissionMode: request.permissionMode, selectedItems
  })
  const begun = await deps.store.begin(request.conversationId, {
    expectedRevision: request.expectedRevision,
    commandId: request.commandId,
    runId,
    target,
    payloadHash: payload,
    items: [],
    selectedItems, syncedThroughOrdinal,
    ...(freshSession ? { freshSession: true } : {}),
    ...(legacyBindingId !== undefined ? { legacyBindingId } : {}),
    // The budget may hand over only part of the request; the intent still binds all of it.
    requestedItems: freshSession ? prepared.selectedItems : request.selectedItems,
    firstQuestion: request.prompt,
    preparedHistory: prepared.history
  })
  if (begun.disposition === 'duplicate') {
    const fallback = findResumeFallbackTurn(begun.conversation, begun.turn)
    return {
      kind: 'duplicate', runId: begun.turn.runId, delivery: begun.turn.delivery,
      ...(fallback ? { fallback: { runId: fallback.runId, delivery: fallback.delivery } } : {})
    }
  }
  let context: ProviderHistoricalContext | undefined
  try {
    context = await deps.store.history(request.conversationId, runId)
  } catch (error) {
    // The intent is durable but the Provider never ran, so the attempt is provably not
    // sent — only after the durable turn says so. A failed settlement stays unknown.
    await settleNotSentBeforeReturn(deps, request.conversationId, runId, reasonOf(error))
    throw error
  }
  return { kind: 'ready', begun, prepared, context, target, payload,
    ...(legacyRotomFrom ? { legacyRotomFrom } : {}) }
}
