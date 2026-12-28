import { useCallback, useMemo, type Dispatch, type MutableRefObject, type SetStateAction, useState } from 'react'
import type { ActiveRun } from '@shared/trace'
import { providerIdForAgentId, type AgentQuestionResponse } from '@shared/runtime'
import type { OpenProjectChat } from '../project-chat'
import { LocalProjectChatSummary } from './LocalProjectChatSummary'
import { PROJECT_CHAT_COPY } from '../constants/project-chat-copy'
import type { ConversationForkRequest, ConversationMetadataChange, ConversationPage, ConversationSummary } from '@shared/conversation-api'
import type { ComposerDraft, ComposerDraftStore, ComposerPendingSubmission, ComposerUnknownReceipt } from '../composer-drafts'
import { pendingRecovery, type PendingResolution } from '../composer-pending'
import { conversationPendingBlocksSend } from '../conversation-blocking'
import { CONVERSATION_COPY } from '../constants/conversation-copy'
import { canAnswerConversationQuestion, unconfirmedDeliveryReason } from '../conversation-turn-projection'
import { useEventCallback } from '../hooks/useEventCallback'
import { COMPOSER_ATTENTION_COPY } from '../constants/composer-attention-copy'
import { SIDE_CHAT_COPY } from '../constants/side-chat-copy'
import type { ComposerAttentionItem } from './chat-view/composer-attention'
import type { Turn } from '../format'
import type { TraceLiveHealth } from '../hooks/useAgentSession-helpers'
import type { ConversationHostChatProps } from '../conversation-chat-props'
import { SessionChatView } from './ChatView'
import { ConversationDeleteDialog } from './ConversationDeleteDialog'
import { ConversationStatusNotice } from './ConversationStatusNotice'
import { PendingSubmissionDialog } from './PendingSubmissionDialog'
import { ipcErrorMessage } from '../constants/ipc-error-copy'
import { Button } from './primitives/Button'
import { Notice } from './primitives/Notice'

const message = ipcErrorMessage

export function ConversationViewBody({
  onOpenProjectChat,
  conversation, draftKey, page, input, missing, working, submitting = false, managing, pending, pendingHealth, receipts, onCheckPending, onResendPending, onContinuePending, onResendReceipt, onDismissReceipt, forkAttempt, deleting, activeRunId, firstHandoff, drafts, live, forkableRunIds, forkUnsupported, rewindRunIds, error, notice, refreshButton, chatProps, setError, setNotice, updateMetadata, setDeleting, send, fork, refresh, onOpenConversation, mounted, changedRef, setReload, draftStore, turns, blockedReason, setInput, addPastedImages, addClipboardImage, removeDraftAttachment, liveHealth,
  queueWhileBusy, hostQueue, hostQueueRelease, hostQueueActions, restartContinue, editingQueuedRunId, onCancelQueuedRunEdit, steerBlockedReason, olderLoading, onLoadOlder
}: {
  conversation: ConversationSummary; liveVisible?: boolean; draftKey: string; page?: ConversationPage; input: string
  onOpenProjectChat?: OpenProjectChat
  missing: ConversationPage['turns']; working: boolean; submitting?: boolean; managing: boolean
  pending?: ComposerPendingSubmission; pendingHealth?: PendingResolution; receipts?: ComposerUnknownReceipt[]
  onCheckPending: () => void; onResendPending: () => void; onContinuePending: () => void
  onResendReceipt?: (commandId: string) => void; onDismissReceipt?: (commandId: string) => void
  forkAttempt?: ConversationForkRequest; deleting: boolean
  activeRunId?: string; firstHandoff?: boolean
  drafts: ReadonlyMap<string, ComposerDraft>; draftStore: ComposerDraftStore; turns: Turn[]; blockedReason: string | null; setInput: (value: string) => void; live?: ActiveRun; forkableRunIds: ReadonlySet<string>; rewindRunIds?: ReadonlySet<string>
  addPastedImages: (files: File[]) => Promise<void>; addClipboardImage: () => Promise<void>; removeDraftAttachment: (id: string) => void
  /** Side chats have no native fork; the action is hidden instead of failing on click. */
  forkUnsupported: boolean
  error?: string; notice?: string; refreshButton: MutableRefObject<HTMLButtonElement | null>
  chatProps: ConversationHostChatProps; setError: Dispatch<SetStateAction<string | undefined>>
  setNotice: Dispatch<SetStateAction<string | undefined>>
  updateMetadata: (change: ConversationMetadataChange) => Promise<void>; setDeleting: (value: boolean) => void
  send: () => Promise<void>
  fork: (turn?: Turn, original?: ConversationForkRequest) => Promise<void>; refresh: () => Promise<ConversationPage | undefined>; onOpenConversation: (conversation: ConversationSummary) => void
  setReload: Dispatch<SetStateAction<number>>; mounted: MutableRefObject<boolean>; changedRef: MutableRefObject<() => void>
  /** 这个 run 自己的 live 流健康度：降级/缺口必须显示，不能把截断当完整。 */
  liveHealth?: TraceLiveHealth
  /** A running turn may join its host queue; only a hard refusal turns queueing off. */
  queueWhileBusy?: boolean
  hostQueue?: import('../hooks/useHostQueue').HostQueueState
  hostQueueRelease?: { releasingRunId: string | null; releaseError: string | null; release: (runId: string) => void }
  hostQueueActions?: import('./chat-view/HostQueuePanel').HostQueueActions
  restartContinue?: import('../hooks/useHostQueue').RestartContinueState
  editingQueuedRunId?: string | null; onCancelQueuedRunEdit?: () => void
  steerBlockedReason?: string | null
  olderLoading?: boolean
  onLoadOlder?: () => void
}) {
  // Recovery copy comes from the durable receipt, never from a local guess. While the send
  // IPC is still in flight, the receipt is intentionally unknown and is not a recovery state.
  const recoveryState = pending && !submitting ? pendingRecovery(pending, pendingHealth) : undefined
  const pendingBlocked = conversationPendingBlocksSend({
    pending,
    pendingHealth,
    activeRunId,
    queueDepth: hostQueue?.status === 'ready' ? hostQueue.items.length : 0,
    editingQueuedRunId,
    queueWhileBusy: queueWhileBusy ?? true
  })
  const [inspectingPending, setInspectingPending] = useState(false)
  const [inspectingReceiptId, setInspectingReceiptId] = useState<string>()
  const recovery = recoveryState ? {
    state: recoveryState.state,
    explanation: recoveryState.state === 'not_sent'
      ? `${SIDE_CHAT_COPY.pendingStates.notSent}${recoveryState.reason ? `（${CONVERSATION_COPY.sendRefusal(recoveryState.reason)}）` : ''}`
      : `${SIDE_CHAT_COPY.pendingStates.unresolved}${recoveryState.reason ? `（${CONVERSATION_COPY.sendRefusal(recoveryState.reason)}）` : ''}`
  } : undefined
  // A normal chat has no standing refresh: only a failed read, a block, missing turns or a
  // deletion receipt needs one, and each of those renders its own action.
  const recheck = (): void => { setError(undefined); setNotice(undefined); setReload(value => value + 1) }
  const pendingQuestions = useMemo(() => live && !live.done && !live.providerSettled
    ? live.pendingQuestions?.filter(question => question.runId === live.runId) ?? [] : [],
  [live?.pendingQuestions, live?.runId, live?.done, live?.providerSettled])
  const stopStates = useMemo(() => live?.stopState ? { [live.runId]: live.stopState } : {}, [live?.stopState, live?.runId])
  const handleFork = useCallback((turn?: Turn) => fork(turn), [fork])
  const handleAnswerQuestion = useEventCallback(async (response: AgentQuestionResponse) => {
    if (!mounted.current || !canAnswerConversationQuestion(live, response) || !await window.scry.answerQuestion(response)) {
      throw new Error('问题已关闭或不再属于本轮')
    }
    if (mounted.current) await refresh()
  })
  const recoveryAttentionItems: ComposerAttentionItem[] = []
  if (forkAttempt) {
    recoveryAttentionItems.push({
      key: 'conversation-recovery:fork',
      tone: 'warn',
      priority: 1,
      highRisk: true,
      role: 'status',
      title: COMPOSER_ATTENTION_COPY.forkRecoveryTitle,
      className: 'conversation-recovery',
      action: {
        label: COMPOSER_ATTENTION_COPY.forkRecoveryAction,
        disabled: working,
        onClick: () => { void fork(undefined, forkAttempt) }
      }
    })
  }
  if (recovery) {
    const isNotSent = recovery.state === 'not_sent'
    const canContinue = recovery.state === 'unresolved' && pendingHealth?.kind === 'absent'
    recoveryAttentionItems.push({
      key: `conversation-recovery:${recovery.state}`,
      tone: 'warn',
      priority: 1,
      highRisk: true,
      role: 'status',
      title: recovery.explanation,
      className: 'conversation-recovery',
      dataAttributes: { 'data-pending-state': recovery.state },
      defaultExpanded: true,
      detailNote: canContinue ? SIDE_CHAT_COPY.pendingContinueDetail : undefined,
      action: isNotSent
        ? { label: SIDE_CHAT_COPY.pendingResend, primary: true, disabled: working, onClick: onResendPending }
        : { label: SIDE_CHAT_COPY.pendingCheck, disabled: working, onClick: onCheckPending },
      secondaryActions: [
        {
          label: SIDE_CHAT_COPY.pendingInspect,
          onClick: () => setInspectingPending(true),
          dataAttributes: { 'data-pending-inspect': recovery.state }
        },
        ...(isNotSent ? [{ label: SIDE_CHAT_COPY.pendingCheck, disabled: working, onClick: onCheckPending }] : []),
        ...(canContinue ? [{ label: SIDE_CHAT_COPY.pendingContinue, primary: true, disabled: working, onClick: onContinuePending }] : [])
      ]
    })
  }
  for (const receipt of receipts ?? []) {
    recoveryAttentionItems.push({
      key: `conversation-unknown-receipt:${receipt.commandId}`,
      tone: 'warn',
      priority: 3,
      highRisk: true,
      role: 'status',
      title: SIDE_CHAT_COPY.unknownReceiptTitle(CONVERSATION_COPY.sendRefusal(receipt.reason)),
      detail: SIDE_CHAT_COPY.unknownReceiptDetail,
      className: 'conversation-recovery conversation-unknown-receipt',
      dataAttributes: { 'data-unknown-receipt': receipt.commandId },
      action: {
        label: SIDE_CHAT_COPY.pendingInspect,
        onClick: () => setInspectingReceiptId(receipt.commandId)
      }
    })
  }
  const inspectingReceipt = (receipts ?? []).find(receipt => receipt.commandId === inspectingReceiptId)
  const visibleBlockedReason = page ? blockedReason : null
  return <main className="unified-conversation conversation-chat" aria-label="对话" data-conversation-id={conversation.id}>
    {conversation.projectMain && onOpenProjectChat && !page?.summary.archivedAt && !page?.summary.deletion &&
      <LocalProjectChatSummary key={conversation.id} cwd={conversation.cwd} rootId={conversation.id}
        providerId={providerIdForAgentId(chatProps.selectedAgentId)} onOpen={onOpenProjectChat} />}
    <ConversationStatusNotice summary={page?.summary ?? conversation} input={input} busy={managing || working} activeRunId={activeRunId}
      refreshRef={refreshButton} onRefresh={recheck}
      onRestore={() => { void updateMetadata({ kind: 'archive', archived: false }).catch(error => setError(message(error))) }}
      onDelete={() => setDeleting(true)}
      onCopyDraft={() => { void window.scry.copyText(input).then(() => setNotice(CONVERSATION_COPY.copied)).catch(error => setError(message(error))) }} />
    {missing.map(turn => {
      const reason = unconfirmedDeliveryReason(turn)
      return <Notice layout="strip" className="conversation-history-notice" role="status" key={turn.runId}
        action={<Button size="sm" onClick={recheck}>{CONVERSATION_COPY.refresh}</Button>}>第 {turn.ordinal} 轮：{turn.unavailableReason ?? '正在等待运行记录'}{reason !== undefined ? `；${CONVERSATION_COPY.deliveryUnconfirmed(reason)}` : turn.delivery.status === 'not_sent' ? `；${CONVERSATION_COPY.sendRefusal(turn.delivery.reason)}` : ''}</Notice>
    })}
    {page?.summary.fork?.status === 'accepted' && !page.summary.deletion && <Notice layout="strip" className="conversation-history-notice" role="status">
      创建分支不会发送消息或回退文件。分支点之前的历史为共享只读副本。
      <Button size="sm" disabled={working} onClick={() => {
        void window.scry.conversations.read(page.summary.fork!.sourceConversationId).then(source => {
          if (mounted.current) onOpenConversation(source.summary)
        }).catch(error => { if (mounted.current) setError(message(error)) })
      }}>打开源对话</Button>
    </Notice>}
    <SessionChatView {...chatProps}
      draftStore={draftStore} draftKey={draftKey} turns={turns} cwd={conversation.cwd} workspaceRoots={[conversation.cwd]}
      agentLocked={!page || working || Boolean(pending || forkAttempt || blockedReason || activeRunId)} hasSelectedSession
      onInput={setInput} onSend={() => { void send() }} submitting={working} sessionLoading={!page} sessionCacheVisible={false} sessionEvidenceGap={null}
      busy={Boolean(activeRunId)} queueWhileBusy={queueWhileBusy ?? true}
      hostQueue={hostQueue} hostQueueRelease={hostQueueRelease} hostQueueActions={hostQueueActions}
      restartContinue={restartContinue} editingQueuedRunId={editingQueuedRunId ?? null} onCancelQueuedRunEdit={onCancelQueuedRunEdit}
      steerBlockedReason={steerBlockedReason ?? null}
      sendBlockedReason={visibleBlockedReason ?? (forkAttempt ? '请先核对原分支请求' : pendingBlocked ? SIDE_CHAT_COPY.pendingBlocksSend : chatProps.sendBlockedReason)} composerError={null}
      emptyState={conversation.sideChat
        ? pending
          // An unresolved first send is not a fresh, never-sent side chat: say so.
          ? { status: 'pending-first-send' as const, title: SIDE_CHAT_COPY.pendingFirstSendTitle,
            detail: SIDE_CHAT_COPY.pendingFirstSendDetail }
          : { status: 'new-side-chat' as const, title: SIDE_CHAT_COPY.emptyTitle, detail: SIDE_CHAT_COPY.emptyDetail }
        : page?.summary.projectMain && !page.summary.turnCount && !activeRunId && !pending && !page.summary.archivedAt &&
          !page.summary.deletion && !receipts?.length ? PROJECT_CHAT_COPY.empty : null}
      onPasteImages={files => { void addPastedImages(files) }} onPasteClipboardImage={() => { void addClipboardImage() }}
      onRemoveDraftAttachment={removeDraftAttachment}
      composerNotice={error ? { text: error, tone: 'error', action: { label: CONVERSATION_COPY.refresh, onClick: recheck } }
        : visibleBlockedReason && !activeRunId ? { text: visibleBlockedReason, tone: 'blocked', ...(page?.summary.blockedReason && !page.summary.deletion ? { action: { label: CONVERSATION_COPY.refresh, onClick: recheck } } : {}) }
        : notice ? {
            text: notice,
            tone: notice === CONVERSATION_COPY.stopUnknown ? 'blocked' : 'info',
            ...(notice === CONVERSATION_COPY.stopUnknown ? { action: { label: CONVERSATION_COPY.refresh, onClick: recheck } } : {})
          }
        : firstHandoff ? { text: '旧 Agent 的接续身份无法验证。文字历史已保留，将在新上下文继续。', tone: 'info' } : null}
      attentionItems={recoveryAttentionItems}
      draftAttachments={drafts.get(draftKey)?.attachments ?? []}
      slashOpen={false} slashCmds={[]} slashLoading={false} historyWindow={null}
      historyAutoload={{ hasOlder: page?.nextBeforeOrdinal !== undefined, loading: olderLoading ?? false, onLoadOlder }}
      pendingQuestions={pendingQuestions} stopStates={stopStates}
      traceHealth={liveHealth} forkableRunIds={forkableRunIds} rewindAvailable={!forkUnsupported} rewindRunIds={rewindRunIds} onForkTurn={!forkUnsupported && !working && !pending && !forkAttempt && !blockedReason ? handleFork : undefined} renderLocationPicker={chatProps.renderLocationPicker}
      agentScopeLabel={chatProps.agentScopeLabel ?? '切换只影响下一条消息；发送时自动补齐缺失历史'}
      onAnswerQuestion={handleAnswerQuestion}
      onStop={() => {
        if (activeRunId) void window.scry.stop(activeRunId).then(requested => setNotice(requested ? '已请求停止，等待本轮结束。' : CONVERSATION_COPY.stopUnknown)).catch(error => setError(message(error)))
      }}
    />
    {pending && recovery && inspectingPending && <PendingSubmissionDialog pending={pending} state={recovery.state}
      onClose={() => setInspectingPending(false)} />}
    {inspectingReceipt && <PendingSubmissionDialog pending={inspectingReceipt} state="unknown_receipt" working={working}
      onClose={() => setInspectingReceiptId(undefined)}
      onCheck={onCheckPending}
      onDismiss={onDismissReceipt ? () => {
        const commandId = inspectingReceipt.commandId
        setInspectingReceiptId(undefined)
        onDismissReceipt(commandId)
      } : undefined}
      onResend={onResendReceipt ? () => {
        const commandId = inspectingReceipt.commandId
        setInspectingReceiptId(undefined)
        onResendReceipt(commandId)
      } : undefined} />}
    {deleting && page && <ConversationDeleteDialog id={conversation.id} onChanged={() => { changedRef.current(); void refresh().catch(error => setError(message(error))) }} onClose={attempted => {
      setDeleting(false)
      if (attempted) requestAnimationFrame(() => refreshButton.current?.focus())
    }} />}
  </main>
}
