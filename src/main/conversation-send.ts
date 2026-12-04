import { createHash, randomUUID } from 'node:crypto'
import { historicalInputBytes, historicalInputPrefix } from './providers/historical-input'
import { openConversationHistoryReader } from './conversation-history-reader'
import { providerAttachmentPrompt } from './attachment-store'
import { conversationItemKey, planConversationContinuation } from '../shared/conversation'
import type {
  Conversation, ConversationContinuation, ConversationDelivery, ConversationTarget
} from '../shared/conversation'
import type { ConversationSendRequest, ConversationSendResult } from '../shared/conversation-api'
import type { ProviderHistoricalContext } from './providers/types'
import type { ConversationServiceDeps, ConversationTerminal } from './conversation-service-deps'
import { handoffBudget } from './conversation-handoff-budget'
import { conversationIntentHash } from './conversation-store'
import { dispatchPayloadHash, targetRequest } from './conversation-summary'
import { parseSend } from './conversation-request'
import { ConversationTurnBeginUncertainError } from './conversation-turns'
import { sideChatPlanRefs } from './conversation-side-chat-snapshot'
import { sideChatAttentionKey } from './conversation-side-chat-attention'

const hash = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex')
const reasonOf = (error: unknown): string => String((error as Error)?.message ?? error)

export interface ConversationSendContext {
  deps: ConversationServiceDeps
  /** Runs the host is actually managing; the UI's live status reads this set. */
  active: Set<string>
  /**
   * The turn's record settled, so its run leaves `active` and observers may say so
   * (ConversationService announces it as `onTurnSettled`). Absent: only leave the set.
   */
  settled?: (conversationId: string, runId: string) => void
}

interface PreparedDispatch {
  begun: Awaited<ReturnType<ConversationServiceDeps['store']['begin']>>
  prepared: Awaited<ReturnType<ConversationServiceDeps['store']['prepareHandoff']>>
  context: ProviderHistoricalContext | undefined
  target: ConversationTarget
  payload: string
}

type DispatchPlan =
  | { kind: 'duplicate'; runId: string; delivery?: ConversationDelivery }
  | ({ kind: 'ready' } & PreparedDispatch)

/**
 * A retry reports the durable outcome of the original attempt, and nothing more.
 *
 * Only an `accepted` delivery may be replayed as accepted; a `not_sent` delivery stays a
 * refusal. A `pending` or `unknown` attempt is not evidence of anything, so it can neither
 * be upgraded to accepted nor be replayed as a new dispatch: the caller gets an unknown
 * outcome and the command is never re-executed.
 */
function duplicateResult(runId: string, delivery?: ConversationDelivery): ConversationSendResult {
  if (delivery?.status === 'accepted') return { status: 'accepted', runId, disposition: 'duplicate' }
  if (delivery?.status === 'not_sent') return { status: 'not_sent', reason: delivery.reason }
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
class ConversationSettlementUncertainError extends Error {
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
async function prepareDispatch(
  deps: ConversationServiceDeps,
  conversation: Conversation,
  request: ConversationSendRequest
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
  // F: a session that already holds part of this conversation only needs the delta. The cursor is a
  // host fact; a reader that cannot answer it is treated as "no cursor", never as "everything sent".
  const boundSessionId = [...conversation.bindings].reverse()
    .find((candidate) => candidate.retiredReason === undefined && candidate.nativeSessionId !== undefined &&
      candidate.providerId === request.providerId &&
      (candidate.agentProfileId ?? null) === (request.agentProfileId ?? null))?.nativeSessionId
  const syncedThroughOrdinal = (await deps.handoffCursor?.({
    conversationId: conversation.id,
    providerId: request.providerId,
    ...(request.agentProfileId ? { agentProfileId: request.agentProfileId } : {}),
    cwd: conversation.cwd,
    ...(boundSessionId ? { nativeSessionId: boundSessionId } : {})
  })) ?? null
  const continuation: ConversationContinuation = planConversationContinuation(conversation, target,
    conversation.sideChat ? await sideChatPlanRefs(deps.store.userData, conversation) : undefined,
    syncedThroughOrdinal)
  if (continuation.kind === 'blocked') throw new Error(continuation.reason)
  if (continuation.kind === 'fresh' && !request.confirmFresh) throw new Error('创建新的原生上下文需要明确确认')
  if (JSON.stringify(request.selectedItems.map(conversationItemKey)) !== JSON.stringify(continuation.missingItems.map(conversationItemKey))) {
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
    selectedItems,
    // The budget may hand over only part of the request; the intent still binds all of it.
    requestedItems: request.selectedItems,
    firstQuestion: request.prompt,
    preparedHistory: prepared.history
  })
  if (begun.disposition === 'duplicate') {
    return { kind: 'duplicate', runId: begun.turn.runId, delivery: begun.turn.delivery }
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
  return { kind: 'ready', begun, prepared, context, target, payload }
}

/**
 * One managed send: resolve an existing command, freeze the plan, then dispatch.
 *
 * A command id that already has a dispatch returns that attempt instead of a second
 * Provider call. Once the plan is frozen the run is dispatched through the managed
 * runner, and the receipt decides the durable delivery: accepted, not sent, or unknown.
 */
export async function sendConversationMessage(
  { deps, active, settled: onSettled }: ConversationSendContext,
  input: unknown
): Promise<ConversationSendResult> {
  const request = parseSend(input)
  const leaveActive = (runId: string): void => {
    if (onSettled) onSettled(request.conversationId, runId)
    else active.delete(runId)
  }
  const prompt = request.prompt
  if (!prompt.trim() && !request.attachments?.length) throw new Error('对话请求不能为空')
  if (/^\s*\//.test(prompt)) throw new Error('统一对话仅支持普通文本，不支持 slash 命令')
  const conversation = await deps.store.read(request.conversationId)
  if (!conversation) throw new Error('找不到对话，不会自动创建空历史')
  // Resolve an existing command from its immutable binding before checking current
  // continuation state or deletion: a retry replays the durable outcome of that attempt
  // instead of being answered by whatever state the conversation is in now.
  const existing = await deps.store.findDispatch(request.conversationId, request.commandId)
  if (existing) {
    const binding = conversation.bindings.find((candidate) => candidate.id === existing.bindingId)
    if (!binding) throw new Error('重复命令引用了未知原生绑定')
    if (request.providerId !== binding.providerId || request.agentProfileId !== (binding.agentProfileId ?? undefined) ||
      request.expectedContinuationKey !== binding.continuationKey) {
      throw new Error('同一命令 ID 不能替换请求内容或目标')
    }
    const duplicateTarget: ConversationTarget = {
      providerId: binding.providerId,
      ...(binding.agentProfileId ? { agentProfileId: binding.agentProfileId } : {}),
      continuationKey: binding.continuationKey
    }
    const duplicatePayloadHash = dispatchPayloadHash({
      prompt, attachments: request.attachments, target: duplicateTarget, cwd: conversation.cwd,
      resumeSessionId: existing.resumeSessionId,
      model: request.model, effort: request.effort,
      permissionMode: request.permissionMode, selectedItems: existing.importedItems
    })
    // The selection is an intent input, so the hash is recomputed from the caller's own
    // ordered selection: a reused command id that names different history or a different
    // side-chat position is a different request, and must not replay this one. The frozen
    // intent of this seam carries no caller items; the stored turn's items are the derived
    // transcript refs, so comparing those would reject every legitimate retry.
    const intentHash = conversationIntentHash({
      commandId: request.commandId,
      target: duplicateTarget,
      payloadHash: duplicatePayloadHash,
      items: [],
      selectedItems: request.selectedItems
    })
    if (intentHash !== existing.intentHash) throw new Error('同一命令 ID 不能替换请求内容或目标')
    return duplicateResult(existing.runId, existing.delivery)
  }
  if (conversation.deletion) return { status: 'not_sent', reason: '统一对话正在删除或已删除，不能发送' }
  // Resolved before any durable intent and before the run registers, so its first question
  // already lands on the right row. A side chat whose owner row cannot be read is refused
  // here, while nothing has been written: guessing the native row could park its attention
  // on a row that adoption has already hidden, leaving a Dock badge nothing can clear.
  let attentionKey: string | undefined
  try {
    attentionKey = await sideChatAttentionKey(conversation, cwd => deps.store.list(cwd))
  } catch (error) {
    return { status: 'not_sent', reason: `侧边会话的来源归属读取失败，未发送：${reasonOf(error)}` }
  }
  let plan: DispatchPlan
  try {
    plan = await prepareDispatch(deps, conversation, request)
  } catch (error) {
    // A refusal proven before any durable dispatch intent is a known-not-sent answer. An
    // attempt whose intent may already be published is unknown and must throw through.
    if (error instanceof ConversationTurnBeginUncertainError ||
      error instanceof ConversationSettlementUncertainError) throw error
    return { status: 'not_sent', reason: reasonOf(error) }
  }
  if (plan.kind === 'duplicate') return duplicateResult(plan.runId, plan.delivery)
  const { begun, prepared, context, target, payload } = plan
  const runId = begun.turn.runId
  const requestHash = hash(JSON.stringify({
    scope: 'plain-text-local-managed-v1', payloadHash: payload,
    historyHash: context?.contentHash ?? null
  }))
  active.add(runId)
  let dispatched = false
  /** The runner answered, so this request is no longer provably undelivered. */
  let providerStartReturned = false
  let inputTextHash = hash(context ? historicalInputPrefix(context) + prompt : prompt)
  let reader: Awaited<ReturnType<typeof openConversationHistoryReader>> | undefined
  let inputPrepared = false
  const settle = async (terminal: ConversationTerminal): Promise<void> => {
    if (terminal.receipt?.status === 'accepted' && terminal.archive) {
      if (terminal.receipt.contextHash !== (context?.contentHash ?? null)) throw new Error('Provider 回执的历史 hash 不匹配')
      if (terminal.receipt.textHash !== inputTextHash) throw new Error('Provider 回执的输入正文 hash 不匹配')
      if (begun.turn.resumeSessionId && terminal.receipt.nativeSessionId !== begun.turn.resumeSessionId) {
        throw new Error('Provider 回执的原生 session 与冻结目标不一致')
      }
      const delivery: ConversationDelivery = {
        status: 'accepted',
        nativeSessionId: terminal.receipt.nativeSessionId,
        outcome: terminal.status,
        nativeItems: terminal.finalItems
      }
      await deps.store.settle(request.conversationId, runId, delivery, terminal.finalItems, terminal.archive)
      return
    }
    const notSent = terminal.receipt?.status === 'not_sent' || (!terminal.receipt && !dispatched)
    const delivery: ConversationDelivery = notSent
      ? { status: 'not_sent', reason: terminal.receipt?.status === 'not_sent' ? terminal.receipt.reason : '在调用 Provider 前已停止，输入未投递' }
      : { status: 'unknown', reason: terminal.receipt?.status === 'unknown'
        ? terminal.receipt.reason
        : 'Provider 终态缺少可归属的接收回执或权威归档；不会自动重发' }
    await deps.store.settle(request.conversationId, runId, delivery, [], terminal.archive)
  }
  try {
    if (prepared.reader) reader = await openConversationHistoryReader(prepared.reader)
    const started = await deps.startAppRun({
      prompt,
      attachments: request.attachments,
      cwd: conversation.cwd,
      providerId: request.providerId,
      agentProfileId: request.agentProfileId,
      expectedExternalSessionId: begun.turn.resumeSessionId,
      model: request.model,
      effort: request.effort,
      permissionMode: request.permissionMode
    }, { managedConversation: {
      conversationId: request.conversationId,
      ordinal: begun.turn.ordinal,
      ...(attentionKey ? { attentionKey } : {}),
      runId,
      target,
      resumeSessionId: begun.turn.resumeSessionId,
      ...(context ? { historicalContext: context } : {}),
      historyReader: reader?.connection,
      historyBudget: { contextUsage: prepared.budget.contextUsage, modelContextWindow: prepared.budget.modelContextWindow },
      prepareInput: attachments => {
        const preparedPrompt = providerAttachmentPrompt(request.providerId, prompt, attachments)
        if (context && historicalInputBytes(context.text) > handoffBudget({ ...prepared.budget, userText: preparedPrompt })) {
          throw new Error('最终输入（含附件提示与历史包装）超出交接预算，输入未投递')
        }
        inputTextHash = hash(context ? historicalInputPrefix(context) + preparedPrompt : preparedPrompt)
        inputPrepared = true
        return { prompt: preparedPrompt, inputTextHash }
      },
      requestHash,
      inputTextHash,
      payloadHash: payload,
      onProviderDispatchAttempt: () => {
        if (request.attachments?.length && !inputPrepared) throw new Error('当前附件尚未准备，输入未投递')
        dispatched = true
      },
      onTerminal: async (terminal) => {
        try {
          await settle(terminal)
        } catch (error) {
          // Receipt/archive mismatches are evidence gaps, not a reason to leave the
          // durable attempt pending or make it retryable.
          try {
            await deps.store.settle(request.conversationId, runId, {
              status: 'unknown', reason: `统一对话终态证据不完整：${reasonOf(error)}`
            }, [], terminal.archive)
          } catch (settlementError) {
            console.error('[scry] failed to record unknown managed outcome:', settlementError)
          }
          throw error
        } finally { leaveActive(runId); await reader?.close() }
      }
    }})
    providerStartReturned = true
    if (started.runId !== runId) throw new Error('统一对话 runner 返回了不同的 runId')
    return { status: 'accepted', runId: started.runId, disposition: 'created' }
  } catch (error) {
    const reason = reasonOf(error)
    // A dispatch attempt, or a runner that answered at all, means this request is no longer
    // provably undelivered — including a runner that answered with a different runId. The
    // durable receipt and this reply must agree on the same unknown outcome.
    const intendedNotSent = !dispatched && !providerStartReturned
    let settled = false
    try {
      await settle({
        status: 'failed',
        finalItems: [],
        receipt: {
          contextHash: context?.contentHash ?? null, status: intendedNotSent ? 'not_sent' : 'unknown',
          textHash: hash(prompt), reason
        }
      })
      settled = true
    } catch (settlementError) {
      console.error('[scry] failed to record conversation send outcome:', settlementError)
    } finally {
      leaveActive(runId)
      await reader?.close()
    }
    // A typed refusal needs both a pre-dispatch refusal and a durable record of it. A
    // settlement failure leaves the attempt unproven, so it throws instead of claiming
    // the input was never delivered.
    if (intendedNotSent && settled) return { status: 'not_sent', reason }
    throw error
  }
}
