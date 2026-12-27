import { createHash } from 'node:crypto'
import {
  conversationCoverage, conversationItemKey, conversationItemRole, planConversationContinuation, projectedTurns,
  sameConversationTarget, type ConversationTarget, type Conversation, type ConversationItemRef
} from '../shared/conversation'
import type { TraceEvent } from '../shared/trace'
import { contextUsageEvidence } from '../shared/trace'
import type { HandoffBudgetInput } from './conversation-handoff-budget'
import { stripAttachmentMetadata } from './session-history'
import { readTraceArchiveTurnForHistory, type TraceArchiveTurn } from './transcript-archive'
import { findHistoryArchiveTurn } from './transcript-archive-read'
import type { ConversationServiceDeps } from './conversation-service-deps'
import type { HistoryMessage } from './conversation-history-content'
import {
  MAX_CONVERSATION_HISTORY_SOURCE_BYTES,
  MAX_CONVERSATION_HISTORY_TURNS
} from './conversation-history-limits'
import { belongsToSideChatSnapshot, readSideChatSnapshotMessage, sideChatPlanRefs } from './conversation-side-chat-snapshot'
import type { NativeHandoffTarget } from './conversation-history'
import { chargeText, historyReadBudget, turnAssistantText, turnMessageProjection, type HistoryReadBudget } from './conversation-history-text'

const hash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

export type { HistoryMessage } from './conversation-history-content'

export async function conversationItemsFromTrace(input: {
  userData: string
  conversation: Pick<Conversation, 'cwd'>
  runId: string
  userText: string
  items: TraceEvent[]
}): Promise<ConversationItemRef[]> {
  return (await project(input.userData, input.conversation, input, historyReadBudget())).map(message => message.ref)
}

/** Assistant-only refs for a native continuation archive (there is no user item). */
export async function nativeAssistantItemsFromTrace(input: {
  userData: string
  conversation: Pick<Conversation, 'cwd'>
  runId: string
  items: TraceEvent[]
}): Promise<ConversationItemRef[]> {
  return (await project(input.userData, input.conversation, { ...input, userText: '' }, historyReadBudget()))
    .filter(message => message.role === 'assistant').map(message => message.ref)
}

async function project(userData: string, conversation: Pick<Conversation, 'cwd'>,
  turn: Pick<TraceArchiveTurn, 'runId' | 'userText' | 'items'>, budget: HistoryReadBudget) {
  const messages = await turnMessageProjection(userData, conversation, turn, budget, 'handoff')
  return messages.map(({ text, role }, index) => {
    const itemId = !turn.userText
      ? role === 'assistant'
        ? index === 0 ? 'assistant' : `assistant:${index}`
        : index === 0 ? 'user' : `steer:${index}`
      : !index ? 'user' : messages.length === 2 && role === 'assistant' ? 'assistant'
        : `${role === 'user' ? 'steer' : 'assistant'}:${index}`
    return { ref: { runId: turn.runId, itemId, contentHash: hash(text) }, role, text }
  })
}

export async function historyCursor(deps: ConversationServiceDeps, conversation: Conversation, target: ConversationTarget,
  legacyBindingId?: string) {
  const binding = legacyBindingId !== undefined
    ? conversation.bindings.find(candidate => candidate.id === legacyBindingId && !candidate.retiredReason && candidate.nativeSessionId)
    : conversation.bindings.findLast(candidate => !candidate.retiredReason && candidate.nativeSessionId &&
      sameConversationTarget(candidate, target))
  if (!binding) return null
  const cursor = await deps.handoffCursor?.({
    conversationId: conversation.id, cwd: conversation.cwd,
    providerId: legacyBindingId !== undefined ? binding.providerId : target.providerId,
    agentProfileId: legacyBindingId !== undefined ? binding.agentProfileId : target.agentProfileId,
    nativeSessionId: binding.nativeSessionId
  }) ?? null
  if (cursor === null || !deps.readProjection) return cursor
  // A cancelled wake occupies a ledger ordinal without adding a conversation
  // turn. Only skip history through a matching, delivered turn of this binding.
  const last = conversation.turns.findLast(turn => turn.bindingId === binding.id &&
    turn.discardedAt === undefined && turn.origin === 'dispatch' && turn.delivery.status === 'accepted')
  if (!last) return null
  const projected = deps.readProjection(conversation)?.turnOrdinals([last.runId])
  return projected?.get(last.runId) === cursor ? last.ordinal : null
}

export async function planHistory(userData: string, conversation: Conversation, target: ConversationTarget,
  syncedThroughOrdinal?: number | null, freshSession = false, legacyBindingId?: string) {
  const snapshot = conversation.sideChat ? await sideChatPlanRefs(userData, conversation) : undefined
  const plan = () => planConversationContinuation(conversation, target, snapshot, syncedThroughOrdinal,
    { freshSession, ...(legacyBindingId !== undefined ? { legacyBindingId } : {}) })
  const initial = plan()
  if (initial.kind === 'blocked' || !initial.missingItems.length) return initial
  const before = conversation.steerProjections?.length
  await deriveSteerItems(userData, conversation, initial.missingItems)
  return before === conversation.steerProjections?.length ? initial : plan()
}

export async function deriveSteerItems(userData: string, conversation: Conversation, missing: readonly ConversationItemRef[]) {
  const runs = new Set(missing.map(ref => ref.runId))
  const budget = historyReadBudget()
  let bytes = 0
  let count = 0
  for (const owner of projectedTurns(conversation)) {
    if (!runs.has(owner.runId) || !owner.archive || owner.items.some(item => item.itemId.startsWith('steer:'))) continue
    const binding = conversation.bindings.find(candidate => candidate.id === owner.bindingId)
    if (!binding) throw new Error('Steer 来源缺少原生绑定')
    if (++count > MAX_CONVERSATION_HISTORY_TURNS) throw new Error('交接源超过 2000 轮读取预算')
    const archived = await findHistoryArchiveTurn({
      userDataDir: userData, cwd: conversation.cwd, sessionId: owner.archive.sessionId, runId: owner.runId,
      providerId: binding.providerId, providerTurnId: owner.archive.providerTurnId,
      maxBytes: MAX_CONVERSATION_HISTORY_SOURCE_BYTES - bytes
    })
    if (!archived) continue
    const { turn, bytesRead } = archived
    bytes += bytesRead
    if (!turn.items.some(event => event.steer?.status === 'accepted')) continue
    if (!turn.done) throw new Error('Steer 来源轮次尚未收敛')
    const previous = owner.items
    const [user, assistant] = previous
    const body = await turnAssistantText(userData, conversation, turn, budget)
    if (previous.length !== (body ? 2 : 1) || user.itemId !== 'user' ||
      (hash(turn.userText) !== user.contentHash && hash(stripAttachmentMetadata(turn.userText)) !== user.contentHash) ||
      (body && (assistant.itemId !== 'assistant' || hash(body) !== assistant.contentHash))) throw new Error('Steer 旧账本与归档 hash 不一致，无法推导顺序')
    const projected = await project(userData, conversation, turn, historyReadBudget())
    if (!projected.some(message => message.ref.itemId.startsWith('steer:'))) throw new Error('Steer 事件缺少可验证的顺序')
    const refs = [user, ...projected.slice(1).map(message => message.ref)]
    conversation.steerProjections ??= []
    conversation.steerProjections.push(refs)
  }
}

export async function readConversationHistoryMessages(
  userData: string,
  conversation: Pick<Conversation, 'id' | 'cwd' | 'turns' | 'bindings' | 'fork' | 'sideChat' | 'steerProjections'>,
  selectedItems: ConversationItemRef[],
  nativeTarget?: NativeHandoffTarget
): Promise<{ messages: HistoryMessage[]; contextUsage?: HandoffBudgetInput['contextUsage'] }> {
  const turns = projectedTurns(conversation)
  type Source = { turn: TraceArchiveTurn; owner: Conversation['turns'][number]; binding: Conversation['bindings'][number] }
  let sourcesRead = 0
  let sourceBytes = 0
  const readSource = async (runId: string): Promise<Source> => {
    if (++sourcesRead > MAX_CONVERSATION_HISTORY_TURNS) throw new Error('交接源超过 2000 轮读取预算')
    const owner = turns.find(turn => turn.runId === runId)
    const binding = conversation.bindings.find(candidate => candidate.id === owner?.bindingId)
    if (!owner?.archive || !binding) throw new Error('交接源缺少明确的 App 归档位置，不能猜测原生 session')
    const result = await readTraceArchiveTurnForHistory({
      userDataDir: userData, cwd: conversation.cwd, sessionId: owner.archive.sessionId,
      providerTurnId: owner.archive.providerTurnId, providerId: binding.providerId, runId,
      maxBytes: MAX_CONVERSATION_HISTORY_SOURCE_BYTES - sourceBytes
    })
    sourceBytes += result.bytesRead
    return { turn: result.turn, owner, binding }
  }
  let contextUsage: HandoffBudgetInput['contextUsage']
  let prefetched: Source | undefined
  if (nativeTarget) {
    const latest = conversation.turns.findLast(turn => turn.bindingId === nativeTarget.bindingId && turn.archive &&
      (turn.origin === 'imported' || turn.delivery.status === 'accepted'))
    if (latest) {
      prefetched = await readSource(latest.runId)
      const events = prefetched.turn.items
      for (let index = events.length - 1; index >= 0; index--) {
        const evidence = contextUsageEvidence(events[index])
        if (!evidence) continue
        if (!nativeTarget.model || (nativeTarget.model.id === evidence.model &&
          (!nativeTarget.model.providerId || nativeTarget.model.providerId === evidence.provider))) {
          contextUsage = { usedTokens: evidence.used, maxTokens: evidence.window }
        }
        break
      }
    }
  }
  const nativeKeys = new Set(nativeTarget && !contextUsage
    ? conversationCoverage(conversation, nativeTarget.bindingId).map(conversationItemKey) : [])
  const requestedKeys = new Set(selectedItems.map(conversationItemKey))
  const refs = nativeKeys.size ? turns.flatMap(turn => turn.items)
    .filter(ref => nativeKeys.has(conversationItemKey(ref)) || requestedKeys.has(conversationItemKey(ref))) : selectedItems
  const groups = new Map<string, ConversationItemRef[]>()
  for (const ref of refs) {
    const group = groups.get(ref.runId)
    if (group) group.push(ref)
    else groups.set(ref.runId, [ref])
  }
  const budget = historyReadBudget()
  const snapshotMessage = async (ref: ConversationItemRef): Promise<HistoryMessage | undefined> => {
    if (!conversation.sideChat || !belongsToSideChatSnapshot(conversation, ref)) return undefined
    return readSideChatSnapshotMessage(userData, conversation, ref)
  }
  const messages: HistoryMessage[] = []
  for (const [runId, selected] of groups) {
    if (selected.some(item => !conversationItemRole(item.itemId))) throw new Error('交接仅支持用户和助手可见文字')
    const frozen = await snapshotMessage(selected[0])
    if (frozen) {
      if (selected.length !== 1 || !selected.every(item => conversationItemKey(item) === conversationItemKey(frozen.ref))) {
        throw new Error('侧聊快照消息被错误合并')
      }
      chargeText(budget, Buffer.byteLength(frozen.text, 'utf8'))
      messages.push({ ...frozen, ref: { ...frozen.ref } })
      continue
    }
    const source = prefetched?.owner.runId === runId ? prefetched : await readSource(runId)
    if (source === prefetched) prefetched = undefined
    const { turn, owner, binding } = source
    if (!turn.done) throw new Error('交接源轮次尚未收敛')
    const hasSteer = turn.items.some(event => event.steer?.status === 'accepted')
    const userOnly = !hasSteer && selected.every(item => item.itemId === 'user')
    const projected = await project(userData, conversation, userOnly ? { ...turn, items: [] } : turn, budget)
    const byId = new Map(projected.map(message => [message.ref.itemId, message]))
    if (hasSteer &&
      (owner.items.length !== projected.length || owner.items.some((item, i) => i > 0 &&
        conversationItemKey(item) !== conversationItemKey(projected[i].ref)))) {
      throw new Error('Steer 交接条目与归档顺序或 hash 不一致')
    }
    for (const ref of selected) {
      const message = byId.get(ref.itemId)
      if (!message) throw new Error('交接源正文与预览 hash 不一致，请重新预览')
      let text = message.text
      let contentHash = hash(text)
      if (ref.itemId === 'user' && contentHash !== ref.contentHash) {
        const legacy = stripAttachmentMetadata(text)
        if (legacy !== text) {
          text = legacy
          contentHash = hash(text)
        }
      }
      if (contentHash !== ref.contentHash) throw new Error('交接源正文与预览 hash 不一致，请重新预览')
      if (ref.itemId === 'user') chargeText(budget, Buffer.byteLength(text, 'utf8'))
      messages.push({ ref: { ...ref }, providerId: binding.providerId, nativeSessionId: binding.nativeSessionId,
        providerTurnId: owner.archive?.providerTurnId, ordinal: owner.ordinal,
        role: message.role, status: turn.status ?? 'unavailable',
        delivery: owner.origin === 'imported' ? 'imported' : owner.delivery.status, text })
    }
  }
  if (nativeTarget && !contextUsage) {
    contextUsage = { usedTokens: Buffer.byteLength(JSON.stringify(messages.filter(message => nativeKeys.has(conversationItemKey(message.ref))))) }
  }
  const requested = messages.filter(message => requestedKeys.has(conversationItemKey(message.ref)))
  if (JSON.stringify(requested.map(message => conversationItemKey(message.ref))) !== JSON.stringify(selectedItems.map(conversationItemKey))) {
    throw new Error('交接正文顺序与选择不一致')
  }
  return { messages: requested, contextUsage }
}
