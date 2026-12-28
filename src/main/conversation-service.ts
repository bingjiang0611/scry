import { adoptingConversationOf } from './conversation-side-chat'
import type { Conversation, ConversationContinuation, ConversationTarget } from '../shared/conversation'
import { conversationItemKey, projectedTurns, sideChatSnapshotIndexOf } from '../shared/conversation'
import type {
  ConversationPage,
  ConversationPreview,
  ConversationSendResult,
  ConversationSummary,
  ConversationTargetRequest,
  SideChatSnapshotBodyPage
} from '../shared/conversation-api'
import type { ConversationServiceDeps } from './conversation-service-deps'
import { sendConversationMessage } from './conversation-send'
import { ConversationStore } from './conversation-store'
import { assertConversationItems } from './conversation-schema'
import { conversationSummary, missingDetails, targetRequest } from './conversation-summary'
import { parseConversationFork, parseConversationTarget, requestObject, targetFields } from './conversation-request'
import { forkConversation } from './conversation-fork'
import { createSideChat, findSideChatCommand, listSideChats, previewSideChat } from './conversation-side-chat'
import { deriveSteerItems, historyCursor, planHistory } from './conversation-history-source'
import { readConversationPage } from './conversation-read'
import {
  belongsToSideChatSnapshot, readSideChatSnapshotBodyPage, readSideChatSnapshotMessage
} from './conversation-side-chat-snapshot'

export type { ConversationServiceDeps, ConversationTerminal, ManagedConversationStart } from './conversation-service-deps'
export { parseConversationTarget }

export interface ConversationCatalog {
  conversations: ConversationSummary[]
  ownedNativeAliases: Set<string>
  ownedRunIds: Set<string>
}

export class ConversationService {
  private readonly active = new Set<string>()
  /**
   * Side-chat create commands this host is executing right now, counted, so a second
   * concurrent submission of the same id cannot clear the first one's in-flight mark.
   */
  private readonly creatingSideChats = new Map<string, number>()

  constructor(private readonly deps: ConversationServiceDeps) {}

  /** The turn's record settled first, then its run left the active set; only now say so. */
  private settled(conversationId: string, runId: string): void {
    this.active.delete(runId)
    try { this.deps.onTurnSettled?.(conversationId) } catch (error) {
      console.warn('[scry] conversation settle notice failed:', conversationId, error)
    }
  }

  private async target(cwd: string, request: ConversationTargetRequest): Promise<ConversationTarget> {
    const continuationKey = await this.deps.resolveContinuationKey({
      providerId: request.providerId,
      cwd,
      ...(request.agentProfileId ? { agentProfileId: request.agentProfileId } : {})
    })
    return targetRequest(request, continuationKey)
  }

  async create(cwd: string): Promise<ConversationSummary> {
    return conversationSummary(await this.deps.store.create(cwd), this.active)
  }

  async openProjectMain(cwd: string): Promise<ConversationSummary> {
    const conversation = await this.deps.store.openProjectMain(cwd)
    const projection = this.deps.readProjection?.(conversation)
    if (projection === null) throw new Error('找不到对话投影')
    const summary = conversationSummary(conversation, this.active, projection)
    if (summary.archivedAt) throw new Error('对话已存档，请先恢复')
    return summary
  }

  async discardEmpty(id: string): Promise<boolean> {
    return this.deps.store.discardEmpty(id)
  }

  async fork(input: unknown): Promise<ConversationSummary> {
    return forkConversation(this.deps, this.active, parseConversationFork(input))
  }

  async list(cwd: string): Promise<ConversationSummary[]> {
    return (await this.listCatalog(cwd)).conversations.filter(row => !row.projectMain || row.archivedAt !== undefined)
  }

  async listArchived(): Promise<ConversationSummary[]> {
    return this.catalogProjection(await this.deps.store.list()).conversations
      .filter((conversation) => conversation.archivedAt !== undefined && !conversation.sideChat && !conversation.delegation && !conversation.deletion)
  }

  async nativeSessionAliases(cwd: string): Promise<Set<string>> {
    return (await this.listCatalog(cwd)).ownedNativeAliases
  }

  /**
   * The project catalog seam: one store read answers both what the sidebar shows and
   * which native sessions an owned conversation already represents.
   *
   * Sidebar rows and the alias filter must agree, so they are derived from the same list
   * instead of two independent reads of the same store file.
   */
  async listCatalog(cwd: string): Promise<ConversationCatalog> {
    return this.catalogProjection(await this.deps.store.list(cwd))
  }

  /**
   * All unbound chats in one read: the empty-cwd group must show a conversation even
   * when no mirror row exists, and must not cost one catalog read per dedicated directory.
   */
  async listUnboundCatalog(): Promise<ConversationCatalog> {
    return this.catalogProjection(await this.deps.store.listUnbound())
  }

  private catalogProjection(stored: Conversation[]): ConversationCatalog {
    const ownedNativeAliases = new Set(stored.flatMap((conversation) => conversation.bindings.flatMap((binding) =>
      binding.nativeSessionId
        ? [`${binding.providerId}\0${binding.agentProfileId ?? ''}\0${conversation.cwd}\0${binding.nativeSessionId}`]
        : [])))
    // A conversation's own run is catalogued under that run id before its binding learns
    // the native session id: a first turn that is still running, or one that never got a
    // receipt. Without this, a side chat's running turn showed up as a Provider row.
    const ownedRunIds = new Set(stored.flatMap((conversation) => conversation.turns.flatMap((turn) => {
      const binding = conversation.bindings.find((candidate) => candidate.id === turn.bindingId)
      return binding ? [`${binding.providerId}\0${conversation.cwd}\0${turn.runId}`] : []
    })))
    const conversations = stored
      .filter(conversation => !conversation.delegation)
      .filter(conversation => conversation.deletion?.status !== 'complete' || conversation.deletion.retainedCopies)
      .flatMap((conversation) => {
        const projection = this.deps.readProjection?.(conversation)
        if (projection === null && !conversation.deletion) return []
        const summary = conversationSummary(conversation, this.active, projection)
        // Activity needs the real project run. The project list hides its duplicate row.
        if (summary.projectMain && !summary.archivedAt && !summary.activeRunId && summary.turnCount === 0) return []
        // A side chat of an adopted Provider session belongs to the adopting conversation's row.
        const adopted = summary.sideChat && adoptingConversationOf(summary.sideChat.source, stored)
        return [adopted && summary.sideChat ? { ...summary, sideChat: { ...summary.sideChat, parentConversationId: adopted.id } } : summary]
      })
    return { conversations, ownedNativeAliases, ownedRunIds }
  }

  async read(id: string, beforeOrdinal?: number): Promise<ConversationPage> {
    return readConversationPage(this.deps, this.active, id, beforeOrdinal)
  }

  async update(id: string, expectedRevision: number, input: unknown,
    options?: { stoppingRunIds?: ReadonlySet<string> }): Promise<ConversationSummary> {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error('对话 revision 无效')
    const value = requestObject(input, ['kind', 'title', 'pinned', 'archived'])
    let change: Parameters<ConversationStore['updateMetadata']>[2]
    if (value.kind === 'rename') {
      requestObject(value, ['kind', 'title'])
      if (typeof value.title !== 'string') throw new Error('对话名称无效')
      change = { kind: 'rename', title: value.title }
    } else if (value.kind === 'pin' && typeof value.pinned === 'boolean') {
      requestObject(value, ['kind', 'pinned'])
      change = { kind: 'pin', pinned: value.pinned }
    } else if (value.kind === 'archive' && typeof value.archived === 'boolean') {
      requestObject(value, ['kind', 'archived'])
      change = { kind: 'archive', archived: value.archived }
    } else throw new Error('对话管理操作无效')
    return conversationSummary(await this.deps.store.updateMetadata(id, expectedRevision, change, options), this.active)
  }

  async readItem(id: string, input: unknown): Promise<string> {
    requestObject(input, ['runId', 'itemId', 'contentHash'])
    const refs = [input]
    assertConversationItems(refs)
    const ref = refs[0]
    const conversation = await this.deps.store.read(id)
    if (conversation?.deletion) throw new Error('统一对话正在删除或已删除，正文不可用')
    if (!conversation) throw new Error('正文引用不属于当前对话')
    const frozen = conversation.sideChat !== undefined &&
      sideChatSnapshotIndexOf(conversation.sideChat.snapshot, ref) >= 0
    if (!frozen) await deriveSteerItems(this.deps.store.userData, conversation, [ref])
    if (!frozen && !projectedTurns(conversation).some(turn => turn.items.some(item => conversationItemKey(item) === conversationItemKey(ref)))) {
      throw new Error('正文引用不属于当前对话')
    }
    // A frozen ref resolves only inside this child's snapshot; a source ref never does.
    if (frozen || belongsToSideChatSnapshot(conversation, ref)) {
      return (await readSideChatSnapshotMessage(this.deps.store.userData, conversation, ref)).text
    }
    if (!this.deps.loadItemText) throw new Error('完整正文读取不可用')
    return this.deps.loadItemText(conversation, ref)
  }

  async preview(id: string, input: unknown): Promise<ConversationPreview> {
    const request = parseConversationTarget(requestObject(input, targetFields))
    const conversation = await this.deps.store.read(id)
    if (!conversation) throw new Error('找不到对话，不会自动创建空历史')
    if (conversation.archivedAt) throw new Error('对话已存档，请先恢复')
    const target = await this.target(conversation.cwd, request)
    const legacy = await this.deps.legacyRotomBinding?.({
      conversation, providerId: request.providerId, agentProfileId: request.agentProfileId
    }) ?? { status: 'none' as const }
    if (legacy.status === 'blocked') throw new Error(legacy.reason)
    const legacyBindingId = legacy.status === 'migrate' ? legacy.bindingId : undefined
    const continuation: ConversationContinuation = await planHistory(this.deps.store.userData, conversation, target,
      await historyCursor(this.deps, conversation, target, legacyBindingId), false, legacyBindingId)
    if (continuation.kind === 'blocked') throw new Error(continuation.reason)
    return {
      conversationId: id,
      revision: conversation.revision,
      target,
      continuation,
      missingItems: await missingDetails(this.deps.store.userData, conversation, continuation)
    }
  }

  previewSideChat(input: unknown, options?: unknown) {
    return previewSideChat(this.deps, input, options)
  }

  /**
   * Marks one create command as in flight for the whole of `run`, so a read-back from a
   * reloaded renderer can tell "still creating" from "created nothing" instead of guessing.
   * Callers that authorize or wait before creating wrap that work too.
   */
  async trackSideChatCreate<T>(commandId: string | undefined, run: () => Promise<T>): Promise<T> {
    if (commandId) this.creatingSideChats.set(commandId, (this.creatingSideChats.get(commandId) ?? 0) + 1)
    try {
      return await run()
    } finally {
      if (commandId) {
        const left = (this.creatingSideChats.get(commandId) ?? 1) - 1
        if (left > 0) this.creatingSideChats.set(commandId, left)
        else this.creatingSideChats.delete(commandId)
      }
    }
  }

  createSideChat(input: unknown) {
    const commandId = typeof input === 'object' && input !== null && typeof (input as { commandId?: unknown }).commandId === 'string'
      ? (input as { commandId: string }).commandId : undefined
    return this.trackSideChatCreate(commandId, () => createSideChat(this.deps, this.active, input))
  }

  listSideChats(input: unknown) {
    return listSideChats(this.deps, this.active, input)
  }

  /** Read-only receipt lookup; never creates, adopts or starts a Provider. */
  findSideChatCommand(source: unknown, commandId: unknown) {
    return findSideChatCommand(this.deps, this.active, source, commandId, this.creatingSideChats)
  }

  /** Bounded real bodies of this child's own frozen snapshot; a source is never read. */
  async readSideChatSnapshot(id: string, cursor?: unknown): Promise<SideChatSnapshotBodyPage> {
    if (typeof id !== 'string' || !id.trim()) throw new Error('统一对话 ID 无效')
    if (cursor !== undefined && typeof cursor !== 'string') throw new Error('侧聊正文游标无效')
    const conversation = await this.deps.store.read(id)
    if (conversation?.deletion) throw new Error('统一对话正在删除或已删除，正文不可用')
    if (!conversation?.sideChat) throw new Error('该对话没有冻结的侧聊快照')
    return readSideChatSnapshotBodyPage(this.deps.store.userData, conversation, cursor)
  }

  /** Typed answer of one send: accepted, host-proven not sent, or a thrown unknown. */
  async send(input: unknown): Promise<ConversationSendResult> {
    return sendConversationMessage({ deps: this.deps, active: this.active, settled: (conversationId, runId) => this.settled(conversationId, runId) }, input)
  }
}
