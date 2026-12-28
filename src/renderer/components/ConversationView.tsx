import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ConversationForkRequest, ConversationMetadataChange, ConversationPage, ConversationSummary } from '@shared/conversation-api'
import { composerDraftKey, type ComposerDraftAttachment, type ComposerDraftStore } from '../composer-drafts'
import type { OpenProjectChat } from '../project-chat'
import { forkableRunIdsOf, rewindRunIdsOf } from '../conversation-view-availability'
export { forkableRunIdsOf, rewindRunIdsOf } from '../conversation-view-availability'
import type { ConversationHostChatProps } from '../conversation-chat-props'
import { createScopedComposerHandlers } from '../composer-attachments'
import { CONVERSATION_COPY } from '../constants/conversation-copy'
import { chatBottomStickinessAfterScroll, observeChatBottomLayout, scrollChatToBottomIfNeeded } from '../chat-scroll'
import type { SideChatViewPosition } from '../side-chat-view-state'
import { applyViewRestore, type PendingViewRestore } from '../conversation-view-restore'
import { mergeLatestConversationPage, mergeOlderConversationPage } from '../conversation-history-paging'
import { conversationTarget, prepareConversationSend, selectedAgentProfileId } from '../conversation-handoff'
import { uiProviderLabel } from '../constants/provider-copy'
import { usesPiRpcTransport } from '../rotom-provider'
import type { Turn } from '../format'
import { resendContent, useConversationSubmission } from '../hooks/useConversationSubmission'
import { useConversationHostQueue } from '../hooks/useConversationHostQueue'
import { inputAttachments } from '../composer-drafts'
import { conversationHardBlockedReason, conversationPendingBlocksSend } from '../conversation-blocking'
import { conversationQueueRequest } from '../conversation-queue-request'
import { dispatchConversationQueue, editConversationQueueEntry } from '../conversation-queue-actions'
import { shouldQueuePrompt } from '../app-model'
import { latestSteerCapability } from '../steer'
import { pendingRecovery } from '../composer-pending'
import { runStructuralTransition } from '../structural-motion'
import { useRunTraceStream } from '../hooks/useRunTraceStream'
import { conversationLiveRun, conversationTraceRunId, missingConversationTurns, projectConversationTurns } from '../conversation-turn-projection'


import '../conversation.css'
import { ConversationViewBody } from './ConversationViewBody'
import { ipcErrorMessage } from '../constants/ipc-error-copy'
import { useConversationSessionsViewed } from '../conversation-viewed-sessions'

const message = ipcErrorMessage
export interface ConversationProjection { conversationId: string; turns: Turn[]; busy: boolean; atNewest: boolean }

/** Same chat/composer, separate durable ownership from each native session. */
export function ConversationView({ conversation, draftStore, chatProps, initialAgentId, onChanged, onProjection, onOpenConversation, onOpenProjectChat, initialViewPosition, embedded, liveVisible = true }: {
  conversation: ConversationSummary
  draftStore: ComposerDraftStore
  chatProps: ConversationHostChatProps
  initialAgentId?: string
  onChanged: () => void
  onProjection: (projection: ConversationProjection) => void
  onOpenConversation: (conversation: ConversationSummary) => void
  onOpenProjectChat?: OpenProjectChat
  /**
   * Remembered position of this exact view. It is applied once, in the same commit that
   * first shows authoritative turns, so the restore never races the asynchronous page.
   */
  initialViewPosition?: SideChatViewPosition
  /**
   * The host frame already shows this conversation's title and provenance. The toolbar
   * keeps its management controls but does not repeat the title a second time.
   */
  embedded?: boolean
  /** Mounted main pane may be hidden behind a maximized terminal. */
  liveVisible?: boolean
}) {
  const draftKey = composerDraftKey({ providerId: 'conversation', cwd: conversation.cwd, sessionId: conversation.id })
  const drafts = useSyncExternalStore(draftStore.subscribe, draftStore.getSnapshot)
  const input = drafts.get(draftKey)?.input ?? ''
  const [page, setPage] = useState<ConversationPage>()
  const pageRef = useRef(page)
  pageRef.current = page
  const [olderLoading, setOlderLoading] = useState(false)
  const olderLoadingRef = useRef(false)
  const conversationIdRef = useRef(conversation.id)
  conversationIdRef.current = conversation.id
  const [reload, setReload] = useState(0)
  const [latestRequest, setLatestRequest] = useState(0)
  const [forkAttempt, setForkAttempt] = useState<ConversationForkRequest>()
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const [working, setWorking] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [managing, setManaging] = useState(false)
  const [queueRefresh, setQueueRefresh] = useState(0)
  const managementPending = useRef(false)
  const followLatest = useRef(true)
  const openingLatest = useRef(true)
  const busyRef = useRef(false)
  const refreshButton = useRef<HTMLButtonElement>(null)
  const initialized = useRef(false)
  const refreshGeneration = useRef(0)
  const lastRevision = useRef<number>()
  const mounted = useRef(true)
  const changedRef = useRef(onChanged)
  changedRef.current = onChanged
  const selectAgentRef = useRef(chatProps.onSelectAgent)
  selectAgentRef.current = chatProps.onSelectAgent
  const scopedComposerHandlers = useRef<ReturnType<typeof createScopedComposerHandlers>>()
  /**
   * The remembered position still waiting to be applied. It survives the one bounded page
   * read a restore may request, so an anchor outside the loaded window is applied to the
   * window this restore asked for instead of to whichever page is on screen.
   */
  const pendingRestore = useRef<PendingViewRestore>()
  const restoreSeeded = useRef(false)
  if (!restoreSeeded.current) {
    restoreSeeded.current = true
    if (initialViewPosition) {
      pendingRestore.current = { conversationId: conversation.id, position: initialViewPosition, attempts: 0 }
    }
  }
  const historyRef = chatProps.scrollRef
  const navigation = chatProps.scrollNavigation

  // 权威分页是唯一的历史来源：live 输出走 run 级订阅，不再轮询所有 activeRuns。
  const refresh = useCallback(async (): Promise<ConversationPage | undefined> => {
    const generation = ++refreshGeneration.current
    const next = await window.scry.conversations.read(conversation.id)
    if (!mounted.current || generation !== refreshGeneration.current) return
    const commit = (): void => { setPage(previous => mergeLatestConversationPage(previous, next)) }
    if (!initialized.current && next.turns.some(turn => turn.history)) runStructuralTransition('session', commit)
    else commit()
    if (lastRevision.current !== next.summary.revision) {
      lastRevision.current = next.summary.revision
      changedRef.current()
    }
    if (!initialized.current) {
      initialized.current = true
      const binding = next.bindings.find(binding => binding.id === next.turns.at(-1)?.bindingId)
      const agentId = initialAgentId ?? (binding && (binding.agentProfileId ?? binding.providerId))
      if (agentId) selectAgentRef.current(agentId)
    }
    return next
  }, [conversation.id, initialAgentId])

  const loadOlder = useCallback(async (): Promise<void> => {
    const cursor = pageRef.current?.nextBeforeOrdinal
    if (cursor === undefined || olderLoadingRef.current) return
    const conversationId = conversation.id
    olderLoadingRef.current = true
    setOlderLoading(true)
    try {
      const older = await window.scry.conversations.read(conversationId, cursor)
      if (!mounted.current || conversationIdRef.current !== conversationId) return
      setPage(previous => previous ? mergeOlderConversationPage(previous, older) : previous)
    } catch (error) {
      if (mounted.current && conversationIdRef.current === conversationId) setError(`读取更早记录失败：${message(error)}`)
    } finally {
      olderLoadingRef.current = false
      if (mounted.current && conversationIdRef.current === conversationId) setOlderLoading(false)
    }
  }, [conversation.id])

  const activeRunId = page?.summary.activeRunId
  const traceRunId = useMemo(() => conversationTraceRunId(page, conversation), [page, conversation])
  // 只有正在看的这一个 run 走自己的有界流：没有可见流时读一次权威分页，不做定时轮询。
  const stream = useRunTraceStream(liveVisible ? traceRunId : undefined, () => {
    // 终态事件到达：先读回权威分页（含归档后的正式轮次），下一次渲染再让分页接管时间线。
    void refresh().catch(error => { if (mounted.current) setError(`读取本轮最终记录失败：${message(error)}`) })
  })
  const live = liveVisible && (stream.status === 'live' || stream.run?.done)
    ? conversationLiveRun(conversation, traceRunId, stream.run) : undefined
  useConversationSessionsViewed(conversation.id, !embedded, page)
  useEffect(() => {
    if (stream.status === 'limit') setNotice(CONVERSATION_COPY.liveStreamLimited)
  }, [stream.status, setNotice])
  useEffect(() => {
    mounted.current = true
    let disposed = false
    void refresh().catch(error => { if (!disposed) setError(message(error)) })
    const resume = (): void => { if (!document.hidden) void refresh().catch(() => undefined) }
    const resync = (): void => {
      setQueueRefresh(value => value + 1)
      void refresh().catch(error => { if (!disposed) setError(message(error)) })
    }
    const off = window.scry.onDataUpdated?.(event => {
      // A resynchronization means notices were lost, possibly about this conversation.
      if ((event?.kind === 'conversation_changed' && event.conversationId === conversation.id) || event?.kind === 'resynchronize') resync()
      // 终态可先清除 activeRunId，归档正文随后才可读。本页已结束的轮次仍需
      // 响应落库通知；不因一次缺失正文的分页快照而永久停留在旧时间线。
      if (event?.kind === 'turn_recorded' && (event.runId === traceRunId ||
        pageRef.current?.turns.some(turn => turn.runId === event.runId))) resync()
    })
    document.addEventListener('visibilitychange', resume)
    return () => {
      disposed = true; mounted.current = false; ++refreshGeneration.current
      off?.(); document.removeEventListener('visibilitychange', resume)
    }
  }, [refresh, reload, conversation.id, activeRunId, traceRunId])

  useEffect(() => {
    const history = historyRef.current
    if (!history) return
    const scroll = (): void => {
      if (navigation?.active.current) return
      followLatest.current = chatBottomStickinessAfterScroll(history, openingLatest.current)
    }
    history.addEventListener('scroll', scroll, { passive: true })
    const unobserve = observeChatBottomLayout(history, () => !navigation?.active.current && (openingLatest.current || followLatest.current))
    return () => { history.removeEventListener('scroll', scroll); unobserve?.() }
  }, [historyRef, navigation?.active])
  useLayoutEffect(() => {
    if (navigation?.active.current) {
      openingLatest.current = false
      followLatest.current = false
      return
    }
    const restore = pendingRestore.current
    const element = historyRef.current
    if (restore && element && page && applyViewRestore({
      restore, conversationId: conversation.id, page, element,
      requestOlder: () => { void loadOlder() }, loadingOlder: olderLoading,
      follow: atBottom => { followLatest.current = atBottom },
      clear: () => { pendingRestore.current = undefined }
    })) {
      openingLatest.current = false
      return
    }
    scrollChatToBottomIfNeeded(historyRef.current, openingLatest.current || followLatest.current)
    if (!page || !openingLatest.current) return
    const frame = requestAnimationFrame(() => {
      if (!openingLatest.current || navigation?.active.current) return
      scrollChatToBottomIfNeeded(historyRef.current, true)
      openingLatest.current = false
      followLatest.current = true
    })
    return () => cancelAnimationFrame(frame)
  }, [page, live, latestRequest, historyRef, chatProps.focusedTurnRunId, navigation?.active,
    initialViewPosition, conversation.id, olderLoading, loadOlder])


  const showLatest = (): void => {
    navigation?.cancel()
    openingLatest.current = true
    followLatest.current = true
    setLatestRequest(value => value + 1)
  }
  // Every mutation of this draft goes through one bounded, draft-scoped owner.
  const { setInput, addPastedImages, addClipboardImage, removeDraftAttachment, setAttachments, currentDraft } =
    scopedComposerHandlers.current ??= createScopedComposerHandlers(draftStore, draftKey)
  const queueTarget = useMemo(() => {
    try {
      const target = conversationTarget(chatProps.selectedAgentId, chatProps.runControls, chatProps.agents)
      return { ...target }
    } catch { return undefined }
  }, [chatProps.selectedAgentId, chatProps.runControls, chatProps.agents])
  const hostQueue = useConversationHostQueue({
    conversation, providerId: queueTarget?.providerId, agentProfileId: queueTarget?.agentProfileId,
    activeRunId, refreshKey: `${page?.summary.revision ?? ''}:${activeRunId ?? ''}:${queueRefresh}`,
    refresh: () => setQueueRefresh((value) => value + 1), setInput, setError: setError ? (value) => setError(value ?? undefined) : () => undefined
  })
  const updateMetadata = async (change: ConversationMetadataChange): Promise<void> => {
    if (!page || managementPending.current) return
    managementPending.current = true
    setManaging(true)
    try {
      await window.scry.conversations.update(conversation.id, page.summary.revision, change)
      changedRef.current()
      await refresh()
    } finally { managementPending.current = false; setManaging(false) }
  }
  // A live turn's "still delivering" is queue-able, not a wall. Every other refusal is.
  const blockedReason = conversationHardBlockedReason(conversation, page, activeRunId)
  const submission = useConversationSubmission({
    api: window.scry.conversations, draftStore, draftKey, mounted,
    prepare: (prompt, attachments, commandId) => prepareConversationSend(window.scry.conversations, conversation.id,
      conversationTarget(chatProps.selectedAgentId, chatProps.runControls, chatProps.agents), prompt, commandId, attachments),
    onError: setError, onNotice: setNotice,
    onSubmitted: () => {
      showLatest()
      changedRef.current()
      void refresh().catch(error => { if (mounted.current) setError(`请求已登记，但读取状态失败：${message(error)}`) })
    }
  })
  const { pending, pendingHealth, working: submitting, checkPending, continuePending, settlePending, dismissReceipt } = submission
  const receipts = drafts.get(draftKey)?.receipts
  const turns = useMemo<Turn[]>(() => projectConversationTurns({ pageTurns: page?.turns ?? [], activeRunId: traceRunId, live,
    cwd: conversation.cwd, ...(pending ? { pending: { commandId: pending.commandId, prompt: pending.prompt } } : {}) }),
  [page, live, traceRunId, conversation.cwd, pending])
  useEffect(() => { onProjection({ conversationId: conversation.id, turns, busy: Boolean(activeRunId), atNewest: true }) }, [conversation.id, turns, activeRunId, onProjection])
  useEffect(() => {
    if (!page || submitting) return
    if (pending && page.summary.revision > pending.expectedRevision) {
      if (page.nextBeforeOrdinal !== undefined && !page.turns.some(turn => turn.commandId === pending.commandId)) {
        void checkPending()
      } else {
        settlePending(pending.commandId, page.turns)
      }
    }
    for (const receipt of receipts ?? []) settlePending(receipt.commandId, page.turns)
  }, [page, pending, receipts, submitting, settlePending, checkPending])
  const pendingBlocked = conversationPendingBlocksSend({
    pending,
    pendingHealth,
    activeRunId,
    queueDepth: hostQueue.queueDepth,
    editingQueuedRunId: hostQueue.editingQueuedRunId,
    queueWhileBusy: !blockedReason
  })
  const sendBlocked = Boolean(blockedReason || forkAttempt || pendingBlocked || chatProps.sendBlockedReason)
  const steerBlockedReason = live ? latestSteerCapability(live.items) : undefined
  const editQueued = async (): Promise<void> => {
    const runId = hostQueue.editingQueuedRunId
    if (!runId) return
    if (await editConversationQueueEntry({ runId, text: input, getCurrentDraft: currentDraft, setInput, setError })) {
      hostQueue.cancelEdit()
      setQueueRefresh((value) => value + 1)
    }
  }
  const queueContent = async (
    text: string,
    attachments: ComposerDraftAttachment[],
    preserveDraft = false
  ): Promise<boolean> => {
    if (!queueTarget) { setError(CONVERSATION_COPY.piProfileNotRegistered('当前 Agent')); return false }
    const request = conversationQueueRequest({
      conversation, target: queueTarget, text,
      attachments: inputAttachments(attachments), activeRunId
    })
    if (!request) return false
    const queued = await dispatchConversationQueue({
      request, text, attachments, preserveDraft,
      getCurrentDraft: currentDraft, setInput, setAttachments, setError
    })
    if (queued) setQueueRefresh((value) => value + 1)
    return queued
  }
  const queuePrompt = async (): Promise<void> => {
    await queueContent(input, drafts.get(draftKey)?.attachments ?? [])
  }
  const send = async (): Promise<void> => {
    if (busyRef.current || sendBlocked) return
    busyRef.current = true
    try {
      if (hostQueue.editingQueuedRunId) { await editQueued(); return }
      if (shouldQueuePrompt(Boolean(activeRunId), hostQueue.queueDepth)) { await queuePrompt(); return }
      await submission.submit()
    } finally { busyRef.current = false }
  }
  const resend = async (): Promise<void> => {
    // A host-confirmed refusal is durable evidence even before (or without) a page read.
    if (busyRef.current || !pending || blockedReason) return
    if (pendingRecovery(pending, pendingHealth)?.state !== 'not_sent') return
    busyRef.current = true
    try { await submission.submit(resendContent(pending)) } finally { busyRef.current = false }
  }
  const resendReceipt = async (commandId: string): Promise<void> => {
    const receipt = draftStore.getSnapshot().get(draftKey)?.receipts?.find(item => item.commandId === commandId)
    if (busyRef.current || !receipt || blockedReason || pendingBlocked) return
    busyRef.current = true
    try {
      if (shouldQueuePrompt(Boolean(activeRunId), hostQueue.queueDepth)) {
        await queueContent(receipt.prompt, receipt.attachments, true)
        return
      }
      await submission.submit({
        content: { prompt: receipt.prompt, attachments: receipt.attachments },
        preserveDraft: true
      })
    } finally { busyRef.current = false }
  }
  const forkUnsupported = Boolean(conversation.sideChat)
  const forkableRunIds = useMemo(() => forkableRunIdsOf(conversation, page), [conversation, page])
  const rewindRunIds = useMemo(() => rewindRunIdsOf(page), [page])
  const fork = async (turn?: Turn, original?: ConversationForkRequest): Promise<void> => {
    if (!page || busyRef.current || managing || (!original && (blockedReason || pending || forkAttempt))) return
    let request = original
    if (!request) {
      const selected = page.turns.find(item => item.runId === turn?.runId)
      const binding = page.bindings.find(item => item.id === selected?.bindingId)
      if (!binding || !turn || !forkableRunIds.has(turn.runId)) throw new Error('该轮没有可执行的原生归属；共享历史请回到源对话操作')
      const sameAgent = selectedAgentProfileId(chatProps.selectedAgentId, chatProps.agents) ===
        (binding.agentProfileId ?? binding.providerId)
      if (usesPiRpcTransport(binding.providerId) && (!sameAgent || chatProps.runControls.permissionMode !== 'full_access')) {
        throw new Error(`请先选择该轮的 ${uiProviderLabel(binding.providerId)} Profile 并明确启用本机完全访问，再创建原生分支；不会发送消息`)
      }
      request = { conversationId: conversation.id, expectedRevision: page.summary.revision, sourceRunId: turn.runId,
        commandId: crypto.randomUUID(), permissionMode: sameAgent ? chatProps.runControls.permissionMode : 'default' }
    }
    busyRef.current = true
    setWorking(true)
    setForkAttempt(request)
    setError(undefined)
    try {
      const result = await window.scry.conversations.fork(request)
      changedRef.current()
      if (!mounted.current) return
      setForkAttempt(undefined)
      onOpenConversation(result)
    } catch (error) {
      if (mounted.current) setError(`分支结果尚未确认：${message(error)}。不会自动重建；核对 / 继续使用同一条请求，宿主若尚未收到则可能首次执行。`)
    } finally { busyRef.current = false; if (mounted.current) setWorking(false) }
  }
  const missing = missingConversationTurns(page?.turns ?? [], traceRunId, live)
  const inherited = page?.bindings.some(binding => binding.retiredReason && binding.continuationKey.startsWith('unverified-legacy:'))
  const firstHandoff = inherited && page?.turns.every(turn => turn.delivery.status === 'imported')
  return <ConversationViewBody
    onOpenProjectChat={onOpenProjectChat}
    conversation={conversation} liveVisible={liveVisible} draftKey={draftKey} page={page} input={input} missing={missing}
    olderLoading={olderLoading} onLoadOlder={() => { void loadOlder() }}
    working={working || submitting} submitting={submitting} managing={managing} forkAttempt={forkAttempt}
    pending={pending} pendingHealth={pendingHealth} receipts={receipts}
    onCheckPending={() => { void checkPending() }} onResendPending={() => { void resend() }} onContinuePending={() => { void continuePending() }}
    onResendReceipt={commandId => { void resendReceipt(commandId) }} onDismissReceipt={commandId => dismissReceipt(commandId)}
    deleting={deleting} activeRunId={activeRunId} firstHandoff={firstHandoff}
    drafts={drafts} live={live} forkableRunIds={forkableRunIds} forkUnsupported={forkUnsupported} rewindRunIds={rewindRunIds} error={error} notice={notice}
    refreshButton={refreshButton} chatProps={chatProps} setError={setError} setNotice={setNotice}
    updateMetadata={updateMetadata} setDeleting={setDeleting}
    send={send} fork={fork} refresh={refresh} onOpenConversation={onOpenConversation}
    liveHealth={stream.health}
    mounted={mounted} changedRef={changedRef} setReload={setReload} draftStore={draftStore} turns={turns} blockedReason={blockedReason}
    queueWhileBusy={!blockedReason}
    hostQueue={hostQueue.hostQueue} hostQueueRelease={hostQueue.hostQueueRelease} hostQueueActions={hostQueue.hostQueueActions}
    restartContinue={hostQueue.restartContinue} editingQueuedRunId={hostQueue.editingQueuedRunId} onCancelQueuedRunEdit={hostQueue.cancelEdit}
    steerBlockedReason={steerBlockedReason?.status === 'unavailable' ? steerBlockedReason.reason : null}
    setInput={setInput} addPastedImages={addPastedImages} addClipboardImage={addClipboardImage} removeDraftAttachment={removeDraftAttachment}
  />
}
