import { createHash } from 'node:crypto'
import { historicalInputBytes, historicalInputPrefix, withRestartNote } from './providers/historical-input'
import { classifyTurnDelivery } from './conversation-delivery-verdict'
import { openConversationHistoryReader } from './conversation-history-reader'
import { providerAttachmentPrompt } from './attachment-store'
import { startsWithSlashCommand, type ConversationDelivery, type ConversationTarget } from '../shared/conversation'
import type { ConversationSendResult } from '../shared/conversation-api'
import type { ConversationServiceDeps, ConversationTerminal } from './conversation-service-deps'
import { handoffBudget } from './conversation-handoff-budget'
import { conversationIntentHash } from './conversation-store'
import { dispatchPayloadHash } from './conversation-summary'
import { parseSend } from './conversation-request'
import { ConversationTurnBeginUncertainError } from './conversation-turns'
import { sideChatAttentionKey } from './conversation-side-chat-attention'
import { decideResumeFallback, RESUME_FALLBACK_RETIRED, resumeFallbackCommandId } from './conversation-resume-fallback'
import { findResumeFallbackTurn } from './conversation-fallback-chain'
import {
  ConversationSettlementUncertainError, duplicateResult, prepareDispatch, type DispatchPlan
} from './conversation-dispatch-plan'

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

/**
 * One managed send: resolve an existing command, freeze the plan, then dispatch.
 *
 * A command id that already has a dispatch returns that attempt instead of a second
 * Provider call. Once the plan is frozen the run is dispatched through the managed
 * runner, and the receipt decides the durable delivery: accepted, not sent, or unknown.
 */
export async function sendConversationMessage(
  sendContext: ConversationSendContext,
  input: unknown,
  options: {
    /** C4: the previous native session could not be resumed, so this attempt opens a new one. */
    freshSession?: boolean
    /** C4: the session that could not be resumed, recorded on the fallback run. */
    fallbackFrom?: string
  } = {}
): Promise<ConversationSendResult> {
  const { deps, active, settled: onSettled } = sendContext
  const request = parseSend(input)
  const leaveActive = (runId: string): void => {
    if (onSettled) onSettled(request.conversationId, runId)
    else active.delete(runId)
  }
  const prompt = request.prompt
  if (!prompt.trim() && !request.attachments?.length) throw new Error('对话请求不能为空')
  if (startsWithSlashCommand(prompt)) throw new Error('统一对话仅支持普通文本，不支持 slash 命令')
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
    const fallback = findResumeFallbackTurn(conversation, existing)
    return duplicateResult(existing.runId, existing.delivery,
      fallback ? { runId: fallback.runId, delivery: fallback.delivery } : undefined)
  }
  if (options.freshSession !== true && conversation.turns.some(turn =>
    turn.origin === 'dispatch' && resumeFallbackCommandId(turn.commandId) === request.commandId)) {
    throw new Error('resume fallback 命令只能由宿主创建，输入未投递')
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
  const previousNativeSessionId = options.freshSession === true ? options.fallbackFrom : undefined
  let plan: DispatchPlan
  try {
    plan = await prepareDispatch(deps, conversation, request, options.freshSession === true)
  } catch (error) {
    // A refusal proven before any durable dispatch intent is a known-not-sent answer. An
    // attempt whose intent may already be published is unknown and must throw through.
    if (error instanceof ConversationTurnBeginUncertainError ||
      error instanceof ConversationSettlementUncertainError) throw error
    return { status: 'not_sent', reason: reasonOf(error) }
  }
  if (plan.kind === 'duplicate') return duplicateResult(plan.runId, plan.delivery, plan.fallback)
  const { begun, prepared, context, target, payload, legacyRotomFrom } = plan
  const runId = begun.turn.runId
  const requestHash = hash(JSON.stringify({
    scope: 'plain-text-local-managed-v1', payloadHash: payload,
    historyHash: context?.contentHash ?? null
  }))
  active.add(runId)
  let dispatched = false
  /** The runner answered, so this request is no longer provably undelivered. */
  let providerStartReturned = false
  const prefix = context ? historicalInputPrefix(context) : ''
  let inputTextHash = hash(prefix + prompt)
  let reader: Awaited<ReturnType<typeof openConversationHistoryReader>> | undefined
  let preparedPrompt: string | undefined
  const coordinator = conversation.projectMain && request.providerId !== 'claude' ? deps.projectCoordinator : undefined
  const settle = async (terminal: ConversationTerminal): Promise<void> => {
    const verdict = classifyTurnDelivery({
      runLifecycle: terminal.status === 'completed' || terminal.status === 'failed' ? 'settled'
        : terminal.status === 'cancelled' ? 'cancelled' : 'failed',
      provenNotSent: terminal.receipt?.status === 'not_sent' || (!terminal.receipt && !dispatched),
      ...(terminal.receipt ? { receipt: terminal.receipt } : {}),
      archive: terminal.archive !== undefined,
      nativeSessionId: terminal.receipt?.status === 'accepted'
        ? terminal.receipt.nativeSessionId : begun.turn.resumeSessionId,
      outcome: terminal.status,
      reason: terminal.receipt?.status === 'unknown' ? terminal.receipt.reason
        : terminal.failureReason ?? 'Provider 终态缺少可归属的接收回执或权威归档；不会自动重发'
    })
    // A receipt that names the input and an archive that proves the body get the strict hash checks;
    // plan B still accepts a normal end without them, but records the missing body instead of
    // pretending the text was read.
    if (terminal.receipt?.status === 'accepted' && terminal.archive) {
      if (terminal.receipt.contextHash !== (context?.contentHash ?? null)) throw new Error('Provider 回执的历史 hash 不匹配')
      if (terminal.receipt.textHash !== inputTextHash) throw new Error('Provider 回执的输入正文 hash 不匹配')
      if (begun.turn.resumeSessionId && terminal.receipt.nativeSessionId !== begun.turn.resumeSessionId) {
        throw new Error('Provider 回执的原生 session 与冻结目标不一致')
      }
    }
    if (verdict.status === 'accepted') {
      const delivery: ConversationDelivery = {
        status: 'accepted',
        nativeSessionId: verdict.nativeSessionId,
        outcome: terminal.status,
        nativeItems: terminal.finalItems
      }
      await deps.store.settle(request.conversationId, runId, delivery, terminal.finalItems, terminal.archive)
      return
    }
    const delivery: ConversationDelivery = verdict.status === 'not_sent'
      ? { status: 'not_sent', reason: verdict.reason }
      : { status: 'unknown', reason: verdict.status === 'unknown' ? verdict.reason : 'Provider 终态尚未收敛' }
    await deps.store.settle(request.conversationId, runId, delivery, [], terminal.archive)
  }
  /** C4: one retry, and only for a resume the classifier names, so the same message is never sent twice. */
  const retryWithFreshSession = async (terminal: ConversationTerminal): Promise<void> => {
    // Only a turn the settlement recorded as not sent may be retried, and only for a reason the
    // classifier names as a resume failure. A Provider that throws before it can claim or refuse
    // the input leaves no receipt at all, so its own failure text is what carries the reason here.
    const notSent = terminal.receipt?.status === 'not_sent' || (!terminal.receipt && !dispatched)
    // A real adapter refuses in its own words, so the receipt carries raw text; the settlement puts
    // the fixed code on `failureReason`. Read the coded text first or the decision never sees it.
    const detail = notSent
      ? terminal.failureReason ??
        (terminal.receipt?.status === 'not_sent' ? terminal.receipt.reason : undefined)
      : undefined
    const decision = decideResumeFallback({
      providerId: request.providerId,
      resumeSessionId: begun.turn.resumeSessionId,
      alreadyFallback: options.freshSession === true,
      detail
    })
    if (!decision.fallback) return
    try {
      // The failed attempt advanced the revision; the retry freezes its own plan on the current one.
      const current = await deps.store.read(request.conversationId)
      if (!current) return
      // The dead session must not be offered again: retiring its binding is what makes the new
      // one the conversation's only live native context.
      const dead = current.bindings.find((candidate) =>
        candidate.retiredReason === undefined && candidate.nativeSessionId !== undefined &&
        candidate.nativeSessionId === begun.turn.resumeSessionId)
      if (!dead) return
      const retired = await deps.store.retireBinding(current.id, current.revision, dead.id, RESUME_FALLBACK_RETIRED)
      // The failed turn holds the session slot until this terminal callback returns, so the retry
      // starts right after that instead of being awaited here: awaiting it would have the retry wait
      // for the slot this very callback has to free.
      const retry = (): void => {
        void sendConversationMessage(sendContext, {
          ...request,
          expectedRevision: retired.revision,
          commandId: resumeFallbackCommandId(request.commandId)
        }, { freshSession: true, fallbackFrom: begun.turn.resumeSessionId ?? undefined })
          .catch((error: unknown) => {
            // The failed attempt is already recorded as not sent, so this is a reported recovery
            // gap, never a second copy of the user's message.
            console.error('[scry] resume fallback could not start:', error)
          })
      }
      setImmediate(retry)
    } catch (error) {
      // The failed attempt is already recorded as not sent, so this is a reported recovery gap,
      // never a second copy of the user's message.
      console.error('[scry] resume fallback could not start:', error)
    }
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
      permissionMode: request.permissionMode,
      ...(request.runtimeProvider ? { runtimeProvider: request.runtimeProvider } : {})
    }, { managedConversation: {
      conversationId: request.conversationId,
      ordinal: begun.turn.ordinal,
      ...(attentionKey ? { attentionKey } : {}),
      runId,
      target,
      resumeSessionId: begun.turn.resumeSessionId,
      ...(legacyRotomFrom ? { legacyRotomFrom } : {}),
      ...(options.freshSession === true
        ? {
            resumeFallback: {
              fromNativeSessionId: previousNativeSessionId ?? '',
              handedItems: prepared.selectedItems.length,
              coveredThroughOrdinal: conversation.turns.reduce((max, turn) => Math.max(max, turn.ordinal), 0)
            }
          }
        : {}),
      ...(context ? { historicalContext: context } : {}),
      historyReader: reader?.connection,
      ...(reader && (prepared.historyItems
        ? { historyItems: prepared.historyItems, historySnapshotId: reader.connection.snapshotId }
        : { liveHistory: reader.live })),
      historyBudget: { contextUsage: prepared.budget.contextUsage, modelContextWindow: prepared.budget.modelContextWindow },
      prepareInput: (attachments, restartNote) => {
        const nativePrompt = providerAttachmentPrompt(request.providerId, prompt, attachments)
        const outgoing = withRestartNote(nativePrompt, restartNote)
        if (context && historicalInputBytes(context.text) > handoffBudget({ ...prepared.budget, userText: outgoing })) {
          throw new Error('最终输入（含附件提示与历史包装）超出交接预算，输入未投递')
        }
        inputTextHash = hash(prefix + outgoing)
        preparedPrompt = nativePrompt
        return { prompt: preparedPrompt, inputTextHash }
      },
      ...(coordinator ? {
        projectInput: (ledgerRunId: string) => {
          if (preparedPrompt === undefined || dispatched) return
          let text: string | undefined
          try { text = coordinator(conversation.id, conversation.cwd, ledgerRunId, prompt) }
          catch { return } // An unavailable status view cannot block ordinary input or supply a partial note.
          if (!text) return
          const outgoing = withRestartNote(preparedPrompt, text)
          const remaining = handoffBudget({ ...prepared.budget, userText: outgoing })
          if (remaining === 0 || (context && historicalInputBytes(context.text) > remaining)) return
          inputTextHash = hash(prefix + outgoing)
          return { text, inputTextHash }
        }
      } : {}),
      requestHash,
      inputTextHash,
      payloadHash: payload,
      onProviderDispatchAttempt: () => {
        if (request.attachments?.length && preparedPrompt === undefined) throw new Error('当前附件尚未准备，输入未投递')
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
        // C4: the native session could not be continued and nothing was delivered. One fresh
        // session, with the conversation handed over, continues the same message instead of asking
        // the user to confirm a preview.
        await retryWithFreshSession(terminal)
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
