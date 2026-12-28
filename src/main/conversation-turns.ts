import { randomUUID } from 'node:crypto'
import { classifyTurnDelivery } from './conversation-delivery-verdict'
import { sideChatContextPositions } from './conversation-side-chat-snapshot'
import { conversationCoverage, conversationItemKey, sameConversationTarget,
  splitOmittedItems, sideChatOmittedRanges,
  sideChatSnapshotIndexOf, sideChatSnapshotMessageCount,
  SIDE_CHAT_DEFAULT_TITLE,
  type Conversation, type ConversationDelivery, type ConversationItemRef, type ConversationArchiveRef,
  projectedTurns, type ConversationTarget, type ConversationTurn, type DispatchedConversationTurn } from '../shared/conversation'
import { captureTitle } from './conversation-side-chat-source'
import { isCommandId } from '../shared/runtime'
import type { ProviderHistoricalContext } from './providers/types'
import { prepareConversationHandoff, prepareConversationHistory, loadConversationHistory } from './conversation-history'
import { planHistory } from './conversation-history-source'
import type { NativeHandoffTarget } from './conversation-history'
import type { HandoffBudgetInput } from './conversation-handoff-budget'
import { MAX_CONVERSATION_BYTES } from './conversation-schema'
import { conversationIntentHash, hashPattern, items, requireValue, subset, target, type ConversationLedger } from './conversation-store'

/**
 * Thrown when a failure happens at or after this attempt published its durable dispatch
 * intent. The atomic write may have succeeded before its acknowledgement was lost, so
 * neither "no turn exists" nor "the turn is exactly what we sent" can be proven: callers
 * must report an unknown outcome and must not retry or claim the input was not sent.
 */
export class ConversationTurnBeginUncertainError extends Error {
  constructor(readonly reason: string, cause?: unknown) {
    super(reason, { cause })
    this.name = 'ConversationTurnBeginUncertainError'
  }
}

export interface BeginConversationTurn {
  expectedRevision: number
  commandId: string
  runId: string
  target: ConversationTarget
  /** Hash of the frozen actual input, attachments and selected run settings. */
  payloadHash: string
  items: ConversationItemRef[]
  /** What this dispatch actually delivers; the budget may trim the requested selection. */
  selectedItems: ConversationItemRef[]
  /**
   * The caller's requested selection, when trimming means `selectedItems` alone no longer
   * describes the request. The intent hash binds what the caller asked for, so a retry can
   * prove it names the same selection instead of only the part that survived the budget.
   */
  requestedItems?: ConversationItemRef[]
  /**
   * C4: the native session this turn would continue is gone, so this dispatch opens a new one and
   * hands the conversation over. It is a host decision, not a caller preview, so the selection check
   * compares against the fresh plan instead of a resume plan that would cover everything already.
   */
  freshSession?: boolean
  /** Managed legacy Pi/Rotom binding this turn migrates to the requested Rotom identity. */
  legacyBindingId?: string
  syncedThroughOrdinal?: number | null
  /**
   * First user text of this dispatch. A conversation whose title is still unset takes
   * a truncated copy of it in this same transaction when it is a side chat or the first
   * turn of an ordinary conversation; an explicit rename or any earlier turn already
   * owns the title and is never overwritten.
   */
  firstQuestion?: string
  /** Already sealed against the same revision; validated before publishing the intent. */
  preparedHistory?: DispatchedConversationTurn['history']
}

export type BeginConversationTurnResult = {
  disposition: 'created' | 'duplicate'
  conversation: Conversation
  turn: DispatchedConversationTurn
}

/**
 * A side chat must never dispatch its first turn without the frozen snapshot as
 * context: an item can only be absent when the target binding already covers it.
 */
function assertSideChatContextIntact(
  conversation: Conversation,
  bindingId: string | undefined,
  missing: ConversationItemRef[],
  positions?: { covered: readonly number[]; omitted: readonly number[] }
): void {
  if (!conversation.sideChat) return
  const snapshot = conversation.sideChat.snapshot
  const coveredRefs = bindingId === undefined ? [] : conversationCoverage(conversation, bindingId)
  if (snapshot.format === 4) {
    // Format 4 has no enumerable item list in the record, so the same invariant is
    // checked by position: covered, inline and omitted positions must partition the
    // snapshot exactly once, without a gap or an overlap.
    requireValue(positions !== undefined, '侧聊冻结快照缺少位置校验，输入未投递')
    const seen = new Set<number>()
    // The child's own run items are not frozen positions: only refs this snapshot owns
    // take part in the partition, and every one of them must sit inside the manifest.
    const selected = missing.map(ref => sideChatSnapshotIndexOf(snapshot, ref)).filter(index => index >= 0)
    for (const index of [...positions.covered, ...positions.omitted, ...selected]) {
      requireValue(index < sideChatSnapshotMessageCount(snapshot), '侧聊冻结快照上下文缺失，输入未投递')
      requireValue(!seen.has(index), '侧聊冻结快照上下文重复，输入未投递')
      seen.add(index)
    }
    requireValue(seen.size === sideChatSnapshotMessageCount(snapshot), '侧聊冻结快照上下文缺失，输入未投递')
    return
  }
  const covered = new Set(coveredRefs.map(conversationItemKey))
  const missingKeys = new Set(missing.map(conversationItemKey))
  const lost = snapshot.items
    .filter(item => !covered.has(conversationItemKey(item.ref)) && !missingKeys.has(conversationItemKey(item.ref)))
  requireValue(lost.length === 0, '侧聊冻结快照上下文缺失，输入未投递')
}

/** Drop the prompt rather than fail the send if the index cannot hold it. */
function attachSubmittedPrompt(conversation: Conversation, turn: DispatchedConversationTurn, prompt: string | undefined): void {
  if (!prompt) return
  turn.submittedPrompt = prompt
  if (Buffer.byteLength(JSON.stringify(conversation)) + 1 > MAX_CONVERSATION_BYTES) delete turn.submittedPrompt
}

export async function beginConversationTurn(
  ledger: ConversationLedger,
  id: string,
  input: BeginConversationTurn
): Promise<BeginConversationTurnResult> {
  // Freeze caller-owned objects before waiting in the queue.
  const request = structuredClone(input)
  return ledger.admission.run('ownership', async () => {
    target(request.target)
    requireValue(typeof request.payloadHash === 'string' && hashPattern.test(request.payloadHash), '输入指纹无效')
    requireValue(isCommandId(request.commandId), '对话命令 ID 无效')
    items(request.items)
    requireValue(request.items.every((item) => item.runId === request.runId), '轮次包含其他 run 的内容')
    items(request.selectedItems)
    if (request.requestedItems) items(request.requestedItems)
    const intentSelection = request.requestedItems ?? request.selectedItems
    const intentHash = conversationIntentHash({
      commandId: request.commandId,
      target: request.target,
      payloadHash: request.payloadHash,
      items: request.items,
      selectedItems: intentSelection
    })
    const conversation = await ledger.required(id)
    requireValue(!conversation.deletion, '统一对话正在删除或已删除，不能执行')
    const existing = conversation.turns.find((turn) => turn.origin === 'dispatch' && turn.commandId === request.commandId)
    if (existing?.origin === 'dispatch') {
      requireValue(existing.intentHash === intentHash, '同一命令 ID 不能替换请求内容或目标')
      await loadConversationHistory(ledger.userData, conversation, existing)
      return { disposition: 'duplicate', conversation, turn: existing }
    }
    requireValue(!conversation.archivedAt, '对话已存档，请先恢复')
    requireValue(conversation.revision === request.expectedRevision, '对话已变化，请重新预览')
    const plan = await planHistory(ledger.userData, conversation, request.target, request.syncedThroughOrdinal,
      request.freshSession, request.legacyBindingId)
    if (plan.kind === 'blocked') throw new Error(plan.reason)
    const bindingId = plan.kind === 'resume' ? plan.bindingId : undefined
    const snapshot = conversation.sideChat?.snapshot
    // A v4 child's positions come from its manifest, not from an enumerated ref list: the
    // plan only carries the inline window, so covered and omitted positions are derived.
    const positions = snapshot?.format === 4 ? sideChatContextPositions(conversation, bindingId) : undefined
    const selectedPositions = snapshot === undefined ? [] : request.selectedItems
      .map(ref => sideChatSnapshotIndexOf(snapshot, ref)).filter(index => index >= 0)
    const omittedPositions = positions?.missing.filter(index => !selectedPositions.includes(index))
    // For a v4 child the partition is checked by position; the inline selection is the
    // only ref list that may overlap the omitted ranges, and it is the request's own.
    assertSideChatContextIntact(conversation, bindingId,
      snapshot?.format === 4 ? request.selectedItems : plan.missingItems,
      positions === undefined || omittedPositions === undefined ? undefined : { covered: positions.covered, omitted: omittedPositions })
    // A v4 child's selection is ordered by manifest position: the inline set may reach
    // past the plan's candidate window, and the encoded index is its own authority.
    const order = snapshot?.format === 4 ? undefined
      : new Map(plan.missingItems.map((item, index) => [conversationItemKey(item), index]))
    let previous = -1
    for (const item of request.selectedItems) {
      const frozen = order === undefined && snapshot !== undefined ? sideChatSnapshotIndexOf(snapshot, item) : undefined
      // The child's own run items travel beside the snapshot and hold no frozen position.
      if (frozen !== undefined && frozen < 0) continue
      const position = order === undefined ? frozen : order.get(conversationItemKey(item))
      requireValue(position !== undefined && position >= 0 && position > previous,
        conversation.steerProjections?.some(refs => refs[0].runId === item.runId)
          ? 'Steer 交接条目已拆分，请重新预览' : '交接选择不属于当前缺失历史，或顺序已变化')
      previous = position
    }
    // Publish the exact body first. Failure leaves no dispatch intent and cannot start a Provider.
    const importedItems = request.selectedItems
    const selected = new Set(importedItems.map(conversationItemKey))
    // A frozen snapshot contributes compact ranges instead of one record reference per
    // omitted message, so a large child's conversation record stays small. A v4 child's
    // ranges cover the whole manifest outside the covered and inline positions.
    // A terminal unknown turn has no auditable body: it is reported in the handoff coverage
    // note but never added to the omission ledger whose items are expected to be readable.
    const uncertainRuns = new Set(projectedTurns(conversation)
      .filter(turn => turn.origin === 'dispatch' && turn.delivery.status === 'unknown').map(turn => turn.runId))
    const readableMissing = plan.missingItems.filter(item => !uncertainRuns.has(item.runId))
    const omitted = snapshot?.format === 4 && omittedPositions !== undefined
      ? {
          items: readableMissing.filter(item => sideChatSnapshotIndexOf(snapshot, item) < 0 && !selected.has(conversationItemKey(item))),
          ranges: sideChatOmittedRanges(snapshot, omittedPositions)
        }
      : splitOmittedItems(conversation,
        readableMissing.filter((item) => !selected.has(conversationItemKey(item))))
    // A sealed artifact exists exactly when something is handed off or a content gap must be named.
    const handoff = importedItems.length > 0 || omitted.items.length > 0 || omitted.ranges.length > 0 || uncertainRuns.size > 0
    const history = request.preparedHistory ?? (handoff
      ? await prepareConversationHistory(ledger.userData, conversation, importedItems, omitted.items, omitted.ranges)
      : undefined)
    let boundId = bindingId
    if (plan.kind === 'resume' && request.legacyBindingId !== undefined) {
      requireValue(plan.bindingId === request.legacyBindingId, '旧绑定迁移计划已变化，请重新预览')
      const legacy = conversation.bindings.find((candidate) => candidate.id === request.legacyBindingId)
      requireValue(legacy?.nativeSessionId !== undefined && legacy.retiredReason === undefined && legacy.providerId === 'pi',
        '旧绑定已变化，请重新预览')
      const occupied = conversation.bindings.find((candidate) => !candidate.retiredReason &&
        candidate.providerId === request.target.providerId && candidate.agentProfileId === request.target.agentProfileId)
      requireValue(occupied === undefined, '旧绑定迁移目标已被占用，未合并')
      const migratedId = randomUUID()
      legacy.retiredReason = '已迁移至 Rotom 新身份；历史保持只读'
      conversation.bindings.push({
        ...request.target, id: migratedId, nativeSessionId: legacy.nativeSessionId, migratedFrom: legacy.id
      })
      boundId = migratedId
    }
    boundId ??= randomUUID()
    if (plan.kind === 'fresh') conversation.bindings.push({ ...request.target, id: boundId })
    const turn: DispatchedConversationTurn = {
      origin: 'dispatch', ordinal: conversation.turns.length + 1, runId: request.runId, bindingId: boundId,
      items: request.items, commandId: request.commandId, intentHash,
      resumeSessionId: plan.kind === 'resume' ? plan.nativeSessionId : null,
      importedItems,
      historyPolicy: 'retrievable-v1',
      ...(history ? { history } : {}),
      omittedItems: omitted.items,
      ...(omitted.ranges.length ? { omittedRanges: omitted.ranges } : {}),
      delivery: { status: 'pending' }
    }
    // From here on this attempt owns a durable dispatch intent: the atomic publish may
    // succeed before its acknowledgement is lost, so every failure is reported as unknown.
    conversation.turns.push(turn)
    try {
      if (conversation.title === undefined && request.firstQuestion?.trim()
        && (conversation.sideChat || conversation.turns.length === 1)) {
        conversation.title = captureTitle(request.firstQuestion, conversation.sideChat ? SIDE_CHAT_DEFAULT_TITLE : `对话 ${conversation.id.slice(0, 8)}`)
      }
      conversation.revision++
      attachSubmittedPrompt(conversation, turn, request.firstQuestion)
      const checked = ledger.checked(conversation)
      await loadConversationHistory(ledger.userData, checked, turn)
      await ledger.persist(checked)
      return { disposition: 'created', conversation: checked, turn: structuredClone(turn) }
    } catch (error) {
      throw new ConversationTurnBeginUncertainError(
        `统一对话投递意图可能已经写入：${String((error as Error)?.message ?? error)}`, error)
    }
  })
}

export async function settleConversationTurn(
  ledger: ConversationLedger,
  id: string,
  runId: string,
  result: Exclude<ConversationDelivery, { status: 'pending' }>,
  finalItems: ConversationItemRef[],
  archive?: ConversationArchiveRef,
  beforePersist?: (info: {
    conversationId: string
    runId: string
    ordinal: number
    conversation: Conversation
    delivery: Exclude<ConversationDelivery, { status: 'pending' }>
  }) => void
): Promise<Conversation> {
  const delivery = structuredClone(result)
  const final = structuredClone(finalItems)
  const archiveRef = archive ? structuredClone(archive) : undefined
  return ledger.admission.run('ownership', async () => {
    const conversation = await ledger.required(id)
    const turn = conversation.turns.find((candidate) => candidate.runId === runId)
    requireValue(turn?.origin === 'dispatch', '找不到该投递尝试')
    if (JSON.stringify(turn.delivery) === JSON.stringify(delivery) && JSON.stringify(turn.items) === JSON.stringify(final) &&
      (archiveRef === undefined || JSON.stringify(turn.archive) === JSON.stringify(archiveRef))) {
      return conversation
    }
    requireValue(turn.delivery.status === 'pending' || turn.delivery.status === 'unknown', '不能改写已经确认的投递结果')
    // Once the user moved on with a newer turn, an unknown attempt stays unknown: rewriting it
    // afterwards would either duplicate history or invalidate the newer turn's sealed coverage.
    if (turn.delivery.status === 'unknown') {
      requireValue(!conversation.turns.some(candidate => candidate.runId !== runId && candidate.ordinal > turn.ordinal),
        '未收敛投递之后已有新轮次，不能再改写旧投递')
    }
    items(final)
    requireValue(subset(turn.items, final), '不能改写已冻结的本轮输入引用')
    if (delivery.status === 'accepted') {
      await loadConversationHistory(ledger.userData, conversation, turn)
      const binding = conversation.bindings.find((candidate) => candidate.id === turn.bindingId)!
      const frozenSource = conversation.sideChat?.source
      // A side chat starts its own session; the frozen source is never resumed or forked.
      requireValue(frozenSource?.kind !== 'native-session' || frozenSource.nativeSessionId !== delivery.nativeSessionId,
        'Provider 复用了冻结来源的原生会话身份，不能标记为新建上下文')
      requireValue(binding.nativeSessionId === undefined || binding.nativeSessionId === delivery.nativeSessionId, 'Provider 返回了不同的原生会话；拒绝沿用旧覆盖')
      if (turn.resumeSessionId === null) {
        const reused = conversation.bindings.some((candidate) => candidate.id !== binding.id &&
          sameConversationTarget(candidate, binding) && candidate.nativeSessionId === delivery.nativeSessionId)
        requireValue(!reused, 'Provider 复用了旧原生身份，不能标记为新建上下文')
      }
      binding.nativeSessionId = delivery.nativeSessionId
    }
    turn.items = final
    turn.delivery = delivery
    if (archiveRef) turn.archive = archiveRef
    // Settlement is terminal. The running display no longer needs this copy, and a
    // no-archive outcome must not keep the raw prompt in the index.
    delete turn.submittedPrompt
    conversation.revision++
    const checked = ledger.checked(conversation)
    beforePersist?.({ conversationId: id, runId, ordinal: turn.ordinal, conversation: checked, delivery })
    await ledger.persist(checked)
    return checked
  })
}

export async function findConversationDispatch(
  ledger: ConversationLedger,
  id: string,
  commandId: string
): Promise<DispatchedConversationTurn | undefined> {
  const conversation = await ledger.required(id)
  const turn = conversation.turns.find((candidate) => candidate.origin === 'dispatch' && candidate.commandId === commandId)
  return turn?.origin === 'dispatch' ? structuredClone(turn) : undefined
}

export interface PreparedConversationHandoff {
  selectedItems: ConversationItemRef[]
  history?: import('../shared/tool-content').ContentRef
  reader?: import('./conversation-history-reader').HistoryReaderSource
  budget: HandoffBudgetInput
  historyItems?: import('./conversation-history-reader').HistoryReaderItem[]
}

/** One bounded source read supplies selection, the sealed body, and the run's reader snapshot. */
export function prepareConversationHandoffTurn(
  ledger: ConversationLedger,
  conversation: Conversation,
  missing: ConversationItemRef[],
  budget: HandoffBudgetInput,
  allowOmission: boolean,
  nativeTarget?: NativeHandoffTarget
): Promise<PreparedConversationHandoff> {
  return prepareConversationHandoff(ledger.userData, conversation, missing, budget, allowOmission, nativeTarget)
}

export function conversationTurnHistory(
  ledger: ConversationLedger,
  id: string,
  runId: string
): Promise<ProviderHistoricalContext | undefined> {
  return ledger.required(id).then((conversation) => {
    const turn = conversation.turns.find((candidate) => candidate.runId === runId)
    requireValue(turn?.origin === 'dispatch', '找不到该投递尝试')
    return loadConversationHistory(ledger.userData, conversation, turn as DispatchedConversationTurn)
  })
}

/** Startup barrier: persisted intents without a live owner are unknown, never silently retried. */
export function recoverConversationTurns(conversation: Conversation, liveRunIds: ReadonlySet<string>): boolean {
  let changed = false
  for (const turn of conversation.turns) {
    if (turn.origin !== 'dispatch' || turn.delivery.status !== 'pending' || liveRunIds.has(turn.runId)) continue
    turn.delivery = (() => {
      const verdict = classifyTurnDelivery({
        runLifecycle: 'absent',
        archive: false,
        reason: '未找到活动 owner，且缺少原生投递确认；不会自动重发'
      })
      return verdict.status === 'unknown' || verdict.status === 'not_sent'
        ? { status: verdict.status, reason: verdict.reason }
        : { status: 'unknown', reason: '未找到活动 owner，且缺少原生投递确认；不会自动重发' }
    })()
    delete turn.submittedPrompt
    changed = true
  }
  return changed
}

export type { ConversationTurn }
