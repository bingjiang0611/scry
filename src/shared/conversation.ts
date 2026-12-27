import type { DeleteSessionResult, ProviderId } from './provider'
import type { AgentStartRequest } from './runtime'
import type { AgentPermissionMode } from './runtime-types'
import type { AgentTurnRecord } from './turn-record'
import type { ContentRef } from './tool-content'
import type { ManifestRef } from './content-manifest'

export function startsWithSlashCommand(prompt: string): boolean {
  return prompt.trimStart().startsWith('/')
}

export interface ConversationArchiveRef {
  sessionId: string
  providerTurnId?: string
}

export interface ConversationTarget {
  providerId: ProviderId
  agentProfileId?: string
  continuationKey: string
}

export interface ConversationBinding extends ConversationTarget {
  id: string
  nativeSessionId?: string
  historyOnly?: true
  retiredReason?: string
  migratedFrom?: string
}

export interface ConversationItemRef {
  runId: string
  itemId: string
  contentHash: string
}

export const SIDE_CHAT_DEFAULT_TITLE = '侧边会话'

export type SideChatSource =
  | { kind: 'conversation'; conversationId: string }
  | { kind: 'native-session'; providerId: ProviderId; agentProfileId?: string; cwd: string; nativeSessionId: string }

export interface SideChatSnapshotItem {
  ref: ConversationItemRef
  sourceOrdinal: number
  providerId: ProviderId
  role: 'user' | 'assistant'
}

interface SideChatSnapshotBase {
  id: string
  prefixFingerprint: string
  throughOrdinal: number
  throughRunId: string
  capturedAt: number
}

export interface SideChatSnapshotArtifact extends SideChatSnapshotBase {
  format?: 3
  content: ContentRef
  items: SideChatSnapshotItem[]
}

export interface SideChatSnapshotManifest extends SideChatSnapshotBase {
  format: 4
  messageCount: number
  bodyBytes: number
  items: ManifestRef
}

export type SideChatSnapshot = SideChatSnapshotArtifact | SideChatSnapshotManifest

export type SideChatInitialTarget = Pick<AgentStartRequest, 'model' | 'effort' | 'permissionMode'> & {
  providerId: ProviderId
  agentProfileId?: string
}

export interface SideChatOrigin {
  source: SideChatSource
  parentTitleAtCapture: string
  initialTarget: SideChatInitialTarget
  snapshot: SideChatSnapshot
  commandId: string
  intentHash: string
}

export type ConversationDelivery =
  | { status: 'pending' }
  | { status: 'unknown'; reason: string }
  | { status: 'not_sent'; reason: string }
  | {
      status: 'accepted'
      nativeSessionId: string
      outcome: AgentTurnRecord['status']
      nativeItems: ConversationItemRef[]
    }

interface ConversationTurnBase {
  ordinal: number
  runId: string
  bindingId: string
  items: ConversationItemRef[]
  archive?: ConversationArchiveRef
  discardedAt?: number
}

export interface ImportedConversationTurn extends ConversationTurnBase {
  origin: 'imported'
  nativeItems: ConversationItemRef[]
  uncertainReason?: string
}

export interface DispatchedConversationTurn extends ConversationTurnBase {
  origin: 'dispatch'
  commandId: string
  intentHash: string
  resumeSessionId: string | null
  importedItems: ConversationItemRef[]
  omittedItems: ConversationItemRef[]
  omittedRanges?: OmittedItemRange[]
  historyPolicy?: 'retrievable-v1'
  history?: ContentRef
  delivery: ConversationDelivery
  submittedPrompt?: string
}

export interface OmittedItemRange {
  snapshotId: string
  from: number
  to: number
}

export type ConversationTurn = ImportedConversationTurn | DispatchedConversationTurn

export function visibleConversationTurns(conversation: Pick<Conversation, 'turns'>): ConversationTurn[] {
  return conversation.turns.filter((turn) => turn.discardedAt === undefined)
}

export function unarchivedAcceptedTurns(conversation: Pick<Conversation, 'turns'>, beforeOrdinal?: number): number[] {
  return visibleConversationTurns(conversation)
    .filter((turn) => turn.origin === 'dispatch' && turn.delivery.status === 'accepted' && turn.archive === undefined &&
      (beforeOrdinal === undefined || turn.ordinal < beforeOrdinal))
    .map((turn) => turn.ordinal)
}

export function isUncertainTurn(turn: ConversationTurn): boolean {
  return turn.origin === 'dispatch' ? turn.delivery.status === 'unknown' : turn.uncertainReason !== undefined
}

export function uncertainDeliveryTurns(conversation: Pick<Conversation, 'turns'>, beforeOrdinal?: number): number[] {
  return visibleConversationTurns(conversation)
    .filter((turn) => isUncertainTurn(turn) &&
      (beforeOrdinal === undefined || turn.ordinal < beforeOrdinal))
    .map((turn) => turn.ordinal)
}

export interface ConversationDeletionResult extends Omit<DeleteSessionResult, 'deleted'> {
  deleted: string[]
  failed: Array<DeleteSessionResult['failed'][number] & { reason?: DeleteSessionResult['reason'] }>
}

export interface ConversationFork {
  commandId: string
  intentHash: string
  sourceConversationId: string
  sourceRevision: number
  sourceRunId: string
  sourceBindingId: string
  bindingId: string
  status: 'pending' | 'accepted' | 'unknown' | 'not_sent'
  reason?: string
  inheritedItems: ConversationItemRef[]
}

export interface ConversationDelegation {
  taskId: string
  parentSessionKey: string
  parentRunId: string
  commandId: string
  intentHash: string
  providerId: ProviderId
  agentProfileId: string | null
  permissionMode: AgentPermissionMode
}

export interface Conversation {
  version: 1
  id: string
  cwd: string
  projectMain?: true
  revision: number
  title?: string
  sideChat?: SideChatOrigin
  pinnedAt?: number
  archivedAt?: number
  steerProjections?: ConversationItemRef[][]
  adoptionFingerprint?: string
  deletion?: { status: 'pending' | 'complete'; fingerprint: string; result?: ConversationDeletionResult; retainedCopies?: boolean }
  fork?: ConversationFork
  delegation?: ConversationDelegation
  bindings: ConversationBinding[]
  turns: ConversationTurn[]
}

export type ConversationContinuation =
  | { kind: 'blocked'; runId?: string; reason: string }
  | { kind: 'fresh'; missingItems: ConversationItemRef[] }
  | { kind: 'resume'; bindingId: string; nativeSessionId: string; missingItems: ConversationItemRef[] }

export function omittedItemCount(turn: Pick<DispatchedConversationTurn, 'omittedItems' | 'omittedRanges'>): number {
  const ranged = (turn.omittedRanges ?? []).reduce((sum, range) => sum + (range.to - range.from + 1), 0)
  return turn.omittedItems.length + ranged
}

export function splitOmittedItems(
  conversation: Pick<Conversation, 'sideChat'>,
  omitted: readonly ConversationItemRef[]
): { items: ConversationItemRef[]; ranges: OmittedItemRange[] } {
  const snapshot = conversation.sideChat?.snapshot
  const positions: number[] = []
  const items: ConversationItemRef[] = []
  for (const item of omitted) {
    const index = snapshot ? sideChatSnapshotIndexOf(snapshot, item) : -1
    if (index < 0) items.push(item)
    else positions.push(index)
  }
  positions.sort((left, right) => left - right)
  const ranges: OmittedItemRange[] = []
  if (snapshot) {
    for (const index of positions) {
      const last = ranges.at(-1)
      if (last && last.snapshotId === snapshot.id && last.to === index - 1) last.to = index
      else ranges.push({ snapshotId: snapshot.id, from: index, to: index })
    }
  }
  return { items, ranges }
}

export function sideChatOmittedRanges(snapshot: SideChatSnapshot, positions: readonly number[]): OmittedItemRange[] {
  const ranges: OmittedItemRange[] = []
  for (const index of positions) {
    const last = ranges.at(-1)
    if (last && last.snapshotId === snapshot.id && last.to === index - 1) last.to = index
    else ranges.push({ snapshotId: snapshot.id, from: index, to: index })
  }
  return ranges
}

export function conversationItemRole(itemId: string): 'user' | 'assistant' | undefined {
  if (itemId === 'user' || /^steer:[1-9]\d*$/.test(itemId)) return 'user'
  if (itemId === 'assistant' || /^assistant:[1-9]\d*$/.test(itemId)) return 'assistant'
  return undefined
}

export const conversationItemKey = (item: ConversationItemRef): string =>
  JSON.stringify([item.runId, item.itemId, item.contentHash])

export const sideChatSnapshotRunId = (snapshotId: string, index: number): string =>
  `side-chat:${snapshotId}:${index}`

export function projectedTurns(conversation: Pick<Conversation, 'turns' | 'steerProjections'>): ConversationTurn[] {
  const turns = visibleConversationTurns(conversation)
  if (!conversation.steerProjections?.length) return turns
  const byRun = new Map(conversation.steerProjections.map(items => [items[0].runId, items]))
  return turns.map(turn => {
    const items = byRun.get(turn.runId)
    return items ? { ...turn, items } : turn
  })
}

export function conversationContextItems(
  conversation: Pick<Conversation, 'turns' | 'sideChat' | 'steerProjections'>,
  snapshotRefs?: readonly ConversationItemRef[]
): ConversationItemRef[] {
  const snapshot = conversation.sideChat?.snapshot
  return [
    ...(snapshot === undefined ? [] : frozenRefs(snapshot, snapshotRefs)),
    ...projectedTurns(conversation).flatMap(turn =>
      turn.origin === 'imported' && turn.uncertainReason !== undefined ? [] : turn.items)
  ]
}

function frozenRefs(
  snapshot: SideChatSnapshot,
  snapshotRefs: readonly ConversationItemRef[] | undefined
): readonly ConversationItemRef[] {
  if (snapshot.format !== 4) return snapshot.items.map(item => item.ref)
  if (snapshotRefs === undefined) throw new Error('侧聊冻结快照引用需要从清单读取，不能假定为空')
  return snapshotRefs
}

export function sideChatSnapshotItems(conversation: Pick<Conversation, 'sideChat'>): SideChatSnapshotItem[] {
  const snapshot = conversation.sideChat?.snapshot
  return snapshot === undefined || snapshot.format === 4 ? [] : snapshot.items
}

export function sideChatSnapshotMessageCount(snapshot: SideChatSnapshot): number {
  return snapshot.format === 4 ? snapshot.messageCount : snapshot.items.length
}

export function sideChatSnapshotIndexOf(snapshot: SideChatSnapshot, ref: ConversationItemRef): number {
  const prefix = `side-chat:${snapshot.id}:`
  if (!ref.runId.startsWith(prefix)) return -1
  const index = Number(ref.runId.slice(prefix.length))
  const count = sideChatSnapshotMessageCount(snapshot)
  return Number.isSafeInteger(index) && index >= 0 && index < count && String(index) === ref.runId.slice(prefix.length)
    ? index : -1
}

export function sameConversationTarget(a: ConversationTarget, b: ConversationTarget): boolean {
  return a.providerId === b.providerId && a.agentProfileId === b.agentProfileId &&
    a.continuationKey === b.continuationKey
}

export function conversationCoverage(conversation: Pick<Conversation, 'turns' | 'fork' | 'steerProjections' | 'bindings'>, bindingId: string): ConversationItemRef[] {
  const covered = new Map<string, ConversationItemRef>()
  const discarded = new Set(conversation.turns.filter(turn => turn.discardedAt !== undefined).map(turn => turn.runId))
  const projections = new Map(conversation.steerProjections?.map(refs => [refs[0].runId, refs]))
  const originals = new Map(conversation.turns.filter(turn => projections.has(turn.runId)).map(turn => [turn.runId, turn.items]))
  const bindingIds = new Set<string>()
  for (let currentId: string | undefined = bindingId; currentId && !bindingIds.has(currentId);) {
    bindingIds.add(currentId)
    currentId = conversation.bindings.find(binding => binding.id === currentId)?.migratedFrom
  }
  const native = (items: ConversationItemRef[]) => {
    const keys = projections.size ? new Set(items.map(conversationItemKey)) : undefined
    for (const item of items) {
      if (discarded.has(item.runId)) continue
      const projected = projections.get(item.runId)
      const original = originals.get(item.runId)
      if (projected && original?.every(ref => keys?.has(conversationItemKey(ref)))) {
        if (item.itemId === 'user') for (const ref of projected) covered.set(conversationItemKey(ref), ref)
      } else covered.set(conversationItemKey(item), item)
    }
  }
  if (conversation.fork?.status === 'accepted' && bindingIds.has(conversation.fork.bindingId)) {
    native(conversation.fork.inheritedItems)
  }
  for (const turn of conversation.turns) {
    if (turn.discardedAt !== undefined || !bindingIds.has(turn.bindingId)) continue
    if (turn.origin === 'imported') {
      if (turn.uncertainReason === undefined) native(turn.nativeItems)
    } else if (turn.delivery.status === 'accepted') {
      for (const item of turn.importedItems) {
        if (!discarded.has(item.runId)) covered.set(conversationItemKey(item), item)
      }
      native(turn.delivery.nativeItems)
    }
  }
  return [...covered.values()]
}

export function planConversationContinuation(
  conversation: Conversation,
  target: ConversationTarget,
  snapshotRefs?: readonly ConversationItemRef[],
  syncedThroughOrdinal?: number | null,
  options?: { freshSession?: boolean; legacyBindingId?: string }
): ConversationContinuation {
  if (conversation.deletion) return { kind: 'blocked', reason: '统一对话正在删除或已删除，不能恢复执行' }
  if (conversation.fork && conversation.fork.status !== 'accepted') return { kind: 'blocked', reason: conversation.fork.reason ?? '原生分支尚未确认，不能发送或重试创建' }
  const turns = visibleConversationTurns(conversation)
  const unsettled = turns.find((turn) => turn.origin === 'dispatch' && turn.delivery.status === 'pending')
  if (unsettled) return {
    kind: 'blocked', runId: unsettled.runId,
    reason: '当前对话存在未收敛的投递；先核查原尝试，不能自动重发或切换执行'
  }
  const binding = options?.freshSession === true
    ? undefined
    : options?.legacyBindingId !== undefined
      ? conversation.bindings.find((candidate) => candidate.id === options.legacyBindingId &&
        candidate.nativeSessionId !== undefined && candidate.retiredReason === undefined &&
        candidate.providerId === 'pi' && candidate.agentProfileId !== undefined)
      : [...conversation.bindings].reverse().find((candidate) =>
        candidate.nativeSessionId !== undefined && candidate.retiredReason === undefined &&
        sameConversationTarget(candidate, target))
  const covered = new Set(binding ? conversationCoverage(conversation, binding.id).map(conversationItemKey) : [])
  const coveredBindingIds = new Set<string>()
  for (let currentId: string | undefined = binding?.id; currentId && !coveredBindingIds.has(currentId);) {
    coveredBindingIds.add(currentId)
    currentId = conversation.bindings.find(candidate => candidate.id === currentId)?.migratedFrom
  }
  const omittedRuns = new Set(binding ? turns.flatMap(turn =>
    coveredBindingIds.has(turn.bindingId) && turn.origin === 'dispatch' && turn.delivery.status === 'accepted'
      ? turn.omittedItems.map(item => item.runId) : []) : [])
  const scoped = syncedThroughOrdinal === null || syncedThroughOrdinal === undefined
    ? conversation
    : { ...conversation, turns: turns.filter(turn => turn.ordinal > syncedThroughOrdinal || omittedRuns.has(turn.runId)) }
  const missingItems = conversationContextItems(scoped, snapshotRefs)
    .filter((item) => !covered.has(conversationItemKey(item)))
  return binding?.nativeSessionId !== undefined
    ? { kind: 'resume', bindingId: binding.id, nativeSessionId: binding.nativeSessionId, missingItems }
    : { kind: 'fresh', missingItems }
}
