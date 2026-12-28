import { readdir, unlink } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { ContextAdmission } from './context-admission'
import { hasUnresolvedDelivery } from './conversation-deletion'
import { conversationLedgerPath, readConversationLedger } from './conversation-ledger-read'
import { writeFileAtomicExclusive, writeJsonAtomic } from '../shared/turn-capture/io'
import type { ConversationMetadataChange } from '../shared/conversation-api'
import { sameConversationTarget, type Conversation, type ConversationBinding,
  type ConversationDelivery, type ConversationArchiveRef, type ConversationItemRef, type ConversationTarget,
  type ConversationDeletionResult } from '../shared/conversation'
import {
  MAX_CONVERSATION_BYTES,
  checkNativeOwners,
  decodeConversation,
  requireValue,
  type NativeSessionScope
} from './conversation-schema'
import type { HandoffBudgetInput } from './conversation-handoff-budget'
import type { NativeHandoffTarget } from './conversation-history'
import { isUnboundChatPath } from './unbound-chat'
import {
  beginConversationTurn,
  conversationTurnHistory,
  findConversationDispatch,
  prepareConversationHandoffTurn,
  recoverConversationTurns,
  settleConversationTurn,
  type BeginConversationTurn,
  type BeginConversationTurnResult
} from './conversation-turns'
import {
  beginDeletion,
  beginFork,
  createConversation,
  createSideChatConversation,
  findFork,
  findSideChatCommand,
  finishDeletion,
  finishFork,
  openProjectMain,
  retireConversationBinding,
  updateConversationMetadata,
  type ConversationSeed,
  type SideChatConversationSeed
} from './conversation-lifecycle'

export {
  MAX_SIDE_CHAT_SNAPSHOT_BYTES,
  MAX_SIDE_CHAT_SNAPSHOT_ITEMS,
  assertConversationItems,
  checkNativeOwners,
  conversationIdPattern,
  conversationIntentHash,
  decodeConversation,
  hashPattern,
  items,
  nativeOwnerKey,
  requireValue,
  sideChatSource,
  subset,
  target,
  text,
  type ConversationIntentInput,
  type NativeSessionScope
} from './conversation-schema'
export type { BeginConversationTurn, BeginConversationTurnResult } from './conversation-turns'
export type { ConversationSeed, SideChatConversationSeed } from './conversation-lifecycle'

export interface ConversationLedger {
  readonly userData: string
  readonly admission: ContextAdmission
  read(id: string): Promise<Conversation | null>
  required(id: string): Promise<Conversation>
  checked(value: Conversation): Conversation
  loadOwnership(): Promise<Map<string, Conversation>>
  persist(conversation: Conversation, exclusive?: boolean): Promise<void>
}

/** Single main-process owner. No Provider calls, workspace writes or automatic retry occur here. */
export class ConversationStore implements ConversationLedger {
  // Serialize ledger publication across conversations, not the lifetime of Provider runs.
  readonly admission = new ContextAdmission()
  private readonly directory: string
  /** Rebuildable projection of the canonical ledgers, never a second persisted authority. */
  private ownership: Map<string, Conversation> | undefined
  /**
   * One cold scan at a time, tagged with the invalidation it started under. `list` reads
   * outside the admission, so without this a slow scan that began before a publication
   * could finish after it and replace the cache with a map that lacks the new ledger.
   */
  private ownershipScan: { generation: number; promise: Promise<Map<string, Conversation>> } | undefined
  private ownershipGeneration = 0
  private recoveryFailure: Error | undefined
  private beforeTurnSettled?: (info: {
    conversationId: string
    runId: string
    ordinal: number
    conversation: Conversation
    delivery: Exclude<ConversationDelivery, { status: 'pending' }>
  }) => void
  private onTurnSettled?: (info: {
    conversationId: string
    runId: string
    conversation: Conversation
    delivery: Exclude<ConversationDelivery, { status: 'pending' }>
  }) => void

  setBeforeTurnSettledObserver(
    observer: ((info: {
      conversationId: string
      runId: string
      ordinal: number
      conversation: Conversation
      delivery: Exclude<ConversationDelivery, { status: 'pending' }>
    }) => void) | undefined
  ): void {
    this.beforeTurnSettled = observer
  }

  setTurnSettledObserver(
    observer: ((info: {
      conversationId: string
      runId: string
      conversation: Conversation
      delivery: Exclude<ConversationDelivery, { status: 'pending' }>
    }) => void) | undefined
  ): void {
    this.onTurnSettled = observer
  }

  constructor(readonly userData: string, private readonly projectMetadata?: (conversation: Conversation) => void) {
    requireValue(isAbsolute(userData), 'userData 必须是绝对路径')
    this.directory = join(userData, 'conversations')
  }

  private path(id: string): string {
    return conversationLedgerPath(this.directory, id)
  }

  async read(id: string): Promise<Conversation | null> {
    return readConversationLedger(this.directory, id)
  }

  checked(value: Conversation): Conversation {
    const decoded = decodeConversation(value)
    requireValue(Buffer.byteLength(JSON.stringify(decoded)) + 1 <= MAX_CONVERSATION_BYTES, '对话索引超过 16 MiB 上限')
    return decoded
  }

  async required(id: string): Promise<Conversation> {
    const conversation = await this.read(id)
    requireValue(conversation !== null, '找不到对话，不会自动创建空历史')
    return conversation
  }

  async loadOwnership(): Promise<Map<string, Conversation>> {
    if (this.ownership) return this.ownership
    const generation = this.ownershipGeneration
    if (this.ownershipScan?.generation === generation) return this.ownershipScan.promise
    const promise = this.scanOwnership().then((conversations) => {
      if (generation === this.ownershipGeneration && !this.ownership) this.ownership = conversations
      return conversations
    }).finally(() => { if (this.ownershipScan?.promise === promise) this.ownershipScan = undefined })
    this.ownershipScan = { generation, promise }
    return promise
  }

  private async scanOwnership(): Promise<Map<string, Conversation>> {
    let entries: Dirent[]
    try {
      entries = await readdir(this.directory, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      entries = []
    }
    const conversations = new Map<string, Conversation>()
    for (const entry of entries) {
      if (!entry.name.endsWith('.json')) continue
      requireValue(entry.isFile(), '对话归属索引不是普通文件')
      const id = entry.name.slice(0, -5)
      conversations.set(id, await this.required(id))
    }
    checkNativeOwners(conversations.values())
    return conversations
  }

  /** Called under the shared store admission: a new binding cannot race another owner. */
  async persist(conversation: Conversation, exclusive = false): Promise<void> {
    if (this.recoveryFailure) throw this.recoveryFailure
    const owners = await this.loadOwnership()
    checkNativeOwners([...owners.values()].filter((owner) => owner.id !== conversation.id).concat(conversation))
    try {
      if (exclusive) {
        await writeFileAtomicExclusive(this.path(conversation.id), Buffer.from(`${JSON.stringify(conversation)}\n`))
      } else await writeJsonAtomic(this.path(conversation.id), conversation)
      owners.set(conversation.id, structuredClone(conversation))
    } catch (error) {
      // Atomic publication may have succeeded before its acknowledgement was lost.
      // The next check must read the ledgers, not trust the pre-write projection.
      this.ownership = undefined
      this.ownershipGeneration += 1
      throw error
    }
    this.projectMetadata?.(conversation)
  }

  /**
   * Removes a conversation that never received a turn, such as a first send refused
   * before dispatch. Anything with a turn, binding, side chat, fork, delegation,
   * steer projection or deletion is kept for the normal lifecycle instead of being
   * silently dropped.
   */
  async discardEmpty(id: string): Promise<boolean> {
    return this.discardEmptyDraft(id, (conversation) => !conversation.projectMain && conversation.delegation === undefined)
  }

  /** Failed delegated creation cleans only its own untouched draft, never a live child. */
  async discardDelegationDraft(
    id: string,
    origin: { taskId: string; commandId: string },
    guard?: (conversation: Conversation) => boolean
  ): Promise<boolean> {
    return this.discardEmptyDraft(id, (conversation) => conversation.delegation?.taskId === origin.taskId &&
      conversation.delegation.commandId === origin.commandId, guard)
  }

  private async discardEmptyDraft(
    id: string,
    allowed: (conversation: Conversation) => boolean,
    guard?: (conversation: Conversation) => boolean
  ): Promise<boolean> {
    return this.admission.run('ownership', async () => {
      if (this.recoveryFailure) throw this.recoveryFailure
      const conversation = await this.read(id)
      if (!conversation) return false
      if (!allowed(conversation) || conversation.revision !== 0 || conversation.turns.length > 0 ||
        conversation.bindings.length > 0 || conversation.sideChat !== undefined || conversation.fork !== undefined ||
        conversation.deletion !== undefined || (conversation.steerProjections?.length ?? 0) > 0) return false
      if (guard && !guard(conversation)) return false
      try {
        await unlink(this.path(id))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      this.ownership?.delete(id)
      this.ownershipGeneration += 1
      return true
    })
  }

  /** Main holds context admission and rechecks before effects. Deletion uses the
   * profile-independent physical scope; ownerId authorizes only pending cleanup. */
  async assertLegacyWriteAllowed(input: NativeSessionScope, deletion?: { ownerId?: string }): Promise<void> {
    const scope = { ...input }
    return this.admission.run('ownership', async () => {
      if (this.recoveryFailure) throw this.recoveryFailure
      const conversations = await this.loadOwnership()
      // A separate, explicitly fresh conversation does not resume the unknown writer.
      // Main separately fences live managed writers until runtime settlement.
      const deletionOwnerId = deletion?.ownerId
      const owner = deletionOwnerId === undefined ? undefined : conversations.get(deletionOwnerId)
      if (deletionOwnerId !== undefined) {
        requireValue(owner?.deletion?.status === 'pending' && owner.cwd === scope.cwd, '缺少持久化删除授权')
        const bindings = owner.bindings.filter(binding => binding.providerId === scope.providerId && binding.agentProfileId === scope.agentProfileId)
        requireValue(Boolean(scope.nativeSessionId) && (bindings.some(binding => binding.nativeSessionId === scope.nativeSessionId) ||
          owner.turns.some(turn => bindings.some(binding => binding.id === turn.bindingId) && (turn.runId === scope.nativeSessionId || turn.archive?.sessionId === scope.nativeSessionId))), '删除目标不属于该对话')
      }
      if (!scope.nativeSessionId) return
      const targetAliases = new Set<string>([scope.nativeSessionId])
      if (owner) for (const binding of owner.bindings) {
        if (binding.providerId !== scope.providerId) continue
        if (binding.nativeSessionId) targetAliases.add(binding.nativeSessionId)
        for (const turn of owner.turns) {
          if (turn.bindingId !== binding.id) continue
          targetAliases.add(turn.runId)
          if (turn.archive) targetAliases.add(turn.archive.sessionId)
        }
      }
      const unresolvedAliases = (turn: Conversation['turns'][number], binding: ConversationBinding | undefined): string[] =>
        [binding?.nativeSessionId, turn.runId, turn.archive?.sessionId].filter((alias): alias is string => alias !== undefined)
      for (const conversation of conversations.values()) {
        if (conversation.cwd !== scope.cwd || conversation.id === deletionOwnerId) continue
        if (deletionOwnerId && conversation.deletion?.status === 'complete') {
          if (conversation.deletion.retainedCopies && hasUnresolvedDelivery(conversation) && conversation.turns.some(turn => {
            if (turn.origin !== 'dispatch') return false
            if (turn.delivery.status !== 'pending' && turn.delivery.status !== 'unknown') return false
            const binding = conversation.bindings.find(candidate => candidate.id === turn.bindingId)
            if (binding?.providerId !== scope.providerId) return false
            if (turn.delivery.status === 'pending' && !binding.nativeSessionId) return true
            return unresolvedAliases(turn, binding).some(alias => targetAliases.has(alias))
          })) {
            throw new Error(`统一对话 ${conversation.id} 存在未确认投递，无法证明该原生会话可由旧入口写入或删除`)
          }
          continue
        }
        // Runtime identity is profile-scoped; physical App copies are not.
        const matches = (binding: ConversationBinding): boolean => binding.providerId === scope.providerId &&
          (deletion !== undefined || binding.agentProfileId === scope.agentProfileId)
        if (conversation.fork && ['pending', 'unknown'].includes(conversation.fork.status) &&
          conversation.bindings.some(binding => binding.id === conversation.fork!.bindingId && matches(binding))) {
          throw new Error('存在未确认的原生分支，无法证明该会话可由旧入口写入或删除')
        }
        if (conversation.bindings.some((binding) => matches(binding) && binding.nativeSessionId === scope.nativeSessionId)) {
          throw new Error(`原生会话已归属统一对话 ${conversation.id}，不能从旧入口写入或删除`)
        }
        for (const turn of conversation.turns) {
          const binding = conversation.bindings.find((candidate) => candidate.id === turn.bindingId)!
          // App archive/provisional aliases can address the same evidence through deletion.
          if (matches(binding) && (turn.runId === scope.nativeSessionId || turn.archive?.sessionId === scope.nativeSessionId)) {
            throw new Error(`会话归档已归属统一对话 ${conversation.id}，不能从旧入口写入或删除`)
          }
          if (turn.origin !== 'dispatch') continue
          if (!matches(binding)) continue
          const unresolved = turn.delivery.status === 'unknown' || (turn.delivery.status === 'pending' && !binding.nativeSessionId)
          if (deletion === undefined) {
            if (unresolved) throw new Error(`统一对话 ${conversation.id} 存在未确认投递，无法证明该原生会话可由旧入口写入或删除`)
            continue
          }
          if (turn.delivery.status === 'pending' && !binding.nativeSessionId) {
            throw new Error(`统一对话 ${conversation.id} 存在未确认投递，无法证明该原生会话可由旧入口写入或删除`)
          }
          if (turn.delivery.status === 'unknown' && unresolvedAliases(turn, binding).some(alias => targetAliases.has(alias))) {
            throw new Error(`统一对话 ${conversation.id} 存在未确认投递，无法证明该原生会话可由旧入口写入或删除`)
          }
        }
      }
    })
  }

  /** Startup barrier only. No new Provider registration may run concurrently with this recovery. */
  async recoverAll(liveRunIds: ReadonlySet<string>): Promise<void> {
    const live = new Set(liveRunIds)
    try {
      const ids = await this.admission.run('ownership', async () => {
        this.recoveryFailure = undefined
        return [...(await this.loadOwnership()).keys()]
      })
      for (const id of ids) await this.recover(id, live)
    } catch (error) {
      // A failed pending→unknown publication must not let a cached, known binding
      // disguise its orphan as a live run and allow another legacy writer through.
      this.recoveryFailure = error as Error
      throw error
    }
  }

  list(cwd?: string): Promise<Conversation[]> {
    return this.loadOwnership().then((conversations) => {
      const values = [...conversations.values()]
      return structuredClone(cwd === undefined ? values : values.filter((conversation) => conversation.cwd === cwd))
    })
  }

  /**
   * Every conversation inside a dedicated unbound-chat directory. The sidebar needs
   * these even when no mirror row exists, so this is one pass over the ownership
   * projection instead of one catalog read per dedicated directory.
   */
  listUnbound(): Promise<Conversation[]> {
    return this.loadOwnership().then((conversations) => structuredClone(
      [...conversations.values()].filter((conversation) => isUnboundChatPath(this.userData, conversation.cwd))))
  }

  async findDispatch(id: string, commandId: string) {
    return findConversationDispatch(this, id, commandId)
  }

  async assertManagedWriteAllowed(input: {
    conversationId: string
    cwd: string
    target: ConversationTarget
    nativeSessionId?: string
    runId?: string
  }): Promise<void> {
    await this.admission.run('ownership', async () => {
      if (this.recoveryFailure) throw this.recoveryFailure
      const conversation = await this.required(input.conversationId)
      requireValue(!conversation.deletion, '统一对话正在删除或已删除，不能执行')
      requireValue(conversation.cwd === input.cwd, '统一对话工作区不一致')
      requireValue(!conversation.fork || conversation.fork.status === 'accepted', '原生分支尚未确认，不能执行')
      const binding = conversation.bindings.find((candidate) =>
        sameConversationTarget(candidate, input.target) &&
        (input.nativeSessionId === undefined || candidate.nativeSessionId === input.nativeSessionId))
      requireValue(binding !== undefined, '统一对话原生绑定不匹配')
      const blocked = conversation.turns.find((turn) => turn.origin === 'dispatch' && turn.runId !== input.runId &&
        turn.delivery.status === 'pending')
      requireValue(blocked === undefined, '统一对话存在未收敛投递')
    })
  }

  history(id: string, runId: string) {
    return conversationTurnHistory(this, id, runId)
  }

  prepareHandoff(conversation: Conversation, missing: ConversationItemRef[], budget: HandoffBudgetInput, allowOmission: boolean, nativeTarget?: NativeHandoffTarget) {
    return prepareConversationHandoffTurn(this, conversation, missing, budget, allowOmission, nativeTarget)
  }

  create(cwd: string, seed?: ConversationSeed): Promise<Conversation> {
    return createConversation(this, cwd, seed)
  }

  openProjectMain(cwd: string): Promise<Conversation> {
    return openProjectMain(this, cwd)
  }

  createSideChat(seed: SideChatConversationSeed): Promise<{ conversation: Conversation; created: boolean }> {
    return createSideChatConversation(this, seed)
  }

  findSideChat(commandId: string): Promise<Conversation | undefined> {
    return findSideChatCommand(this, commandId)
  }

  begin(id: string, input: BeginConversationTurn): Promise<BeginConversationTurnResult> {
    return beginConversationTurn(this, id, input)
  }

  async settle(id: string, runId: string, result: Exclude<ConversationDelivery, { status: 'pending' }>, finalItems: ConversationItemRef[], archive?: ConversationArchiveRef): Promise<Conversation> {
    const settled = await settleConversationTurn(this, id, runId, result, finalItems, archive, this.beforeTurnSettled)
    try {
      this.onTurnSettled?.({ conversationId: id, runId, conversation: settled, delivery: result })
    } catch {
      // Shadow observation must never change conversation settle behavior.
    }
    return settled
  }

  findFork(sourceId: string, commandId: string): Promise<Conversation | undefined> {
    return findFork(this, sourceId, commandId)
  }

  beginFork(sourceId: string, input: { commandId: string; intentHash: string; expectedRevision: number; sourceRunId: string }) {
    return beginFork(this, sourceId, input)
  }

  finishFork(id: string, result: { status: 'accepted'; nativeSessionId: string } | { status: 'not_sent' | 'unknown'; reason: string }) {
    return finishFork(this, id, result)
  }

  beginDeletion(id: string, revision: number, fingerprint: string, reclaim = false, cascade = false) {
    return beginDeletion(this, id, revision, fingerprint, reclaim, cascade)
  }

  finishDeletion(id: string, fingerprint: string, result: ConversationDeletionResult, retainedCopies = false) {
    return finishDeletion(this, id, fingerprint, result, retainedCopies)
  }

  updateMetadata(id: string, expectedRevision: number, change: ConversationMetadataChange,
    options?: { stoppingRunIds?: ReadonlySet<string> }) {
    return updateConversationMetadata(this, id, expectedRevision, change, options)
  }

  retireBinding(id: string, expectedRevision: number, bindingId: string, reason: string) {
    return retireConversationBinding(this, id, expectedRevision, bindingId, reason)
  }

  /** Startup barrier only: new begin/Provider registration must wait until recovery completes. */
  async recover(id: string, liveRunIds: ReadonlySet<string>): Promise<Conversation> {
    const live = new Set(liveRunIds)
    return this.admission.run('ownership', async () => {
      const conversation = await this.required(id)
      let changed = false
      if (conversation.fork?.status === 'pending') {
        conversation.fork.status = 'unknown'
        conversation.fork.reason = '宿主重启后缺少原生分支回执；不会自动重建分支'
        changed = true
      }
      if (recoverConversationTurns(conversation, live)) changed = true
      if (!changed) return conversation
      conversation.revision++
      const checked = this.checked(conversation)
      await this.persist(checked)
      return checked
    })
  }
}
