import { createRef } from 'react'
import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ConversationSummary } from '@shared/conversation-api'
import type { ConversationHostChatProps } from '../../conversation-chat-props'
import type { ComposerDraft, ComposerDraftStore, ComposerPendingSubmission, ComposerUnknownReceipt } from '../../composer-drafts'
import type { Turn } from '../../format'
import { hostQueueItems } from '../../hooks/host-queue-model'
import { SIDE_CHAT_COPY } from '../../constants/side-chat-copy'
import { ConversationViewBody } from '../ConversationViewBody'

const noop = (): void => {}
const conversation: ConversationSummary = {
  id: 'conversation-1', cwd: '/repo', title: '逻辑对话', revision: 3, turnCount: 1, activeRunId: 'run-live'
}
const draftStore = { subscribe: () => () => {}, getSnapshot: () => new Map() } as unknown as ComposerDraftStore
const chatProps = {
  scrollRef: createRef<HTMLDivElement>(), textareaRef: createRef<HTMLTextAreaElement>(),
  cwd: '/repo', recent: [], agents: [], selectedAgentId: 'codex',
  runControls: { model: undefined, effort: undefined, permissionMode: 'default' },
  runControlCatalog: { models: [], permissions: [] }, runControlsLoading: false,
  slashOpen: false, slashLoading: false, slashCmds: [], slashSel: 0,
  onSelect: noop, onInput: noop, onChooseFolder: noop, onPickRecent: noop, onRemoveRecent: noop,
  onRetrySlash: noop, onPickSlash: noop, onSlashSel: noop, onHideSlash: noop, onSend: noop, onStop: noop,
  onPasteImages: noop, onPasteClipboardImage: noop, onRemoveDraftAttachment: noop, onRemoveQueuedPrompt: noop,
  onSelectAgent: noop, onRescan: noop
} as unknown as ConversationHostChatProps
const runningTurn: Turn = {
  runId: 'run-live', userText: '正在执行', done: false, items: []
}

function render(extra: Record<string, unknown>): string {
  return renderToStaticMarkup(
    <ConversationViewBody
      conversation={conversation} draftKey="draft" page={{ summary: conversation, bindings: [], turns: [] }} input=""
      missing={[]} working={false} managing={false} onCheckPending={noop} onResendPending={noop} onContinuePending={noop}
      deleting={false} activeRunId="run-live" drafts={new Map()} live={undefined} forkableRunIds={new Set()} rewindRunIds={new Set()}
      notice={undefined} error={undefined} refreshButton={createRef<HTMLButtonElement>()} chatProps={chatProps}
      setError={noop} setNotice={noop} olderLoading={false} onLoadOlder={noop} updateMetadata={async () => {}}
      setDeleting={noop} send={async () => {}} fork={async () => {}} refresh={async () => undefined}
      onOpenConversation={noop} setReload={noop} mounted={createRef<boolean>() as never} changedRef={createRef<() => void>() as never}
      draftStore={draftStore} turns={[runningTurn]} blockedReason={null} setInput={noop} addPastedImages={async () => {}}
      addClipboardImage={async () => {}} removeDraftAttachment={noop} forkUnsupported={false}
      {...extra}
    /> as never
  )
}

const hostQueue = {
  status: 'ready' as const,
  items: hostQueueItems([{
    runId: 'queued-1', sessionKey: 'conversation-1', lifecycle: 'queued', queuePosition: 1,
    queueHeld: true, origin: 'local', intentSeq: 2, promptPreview: '排队消息', promptText: '排队消息',
    attachmentCount: 0, steerState: null, steerEvidence: null
  } as never])
}
const actions = {
  busyRunId: null, entryText: () => '排队消息', move: noop, edit: noop, steer: noop, remove: noop, requeue: noop
}

const pendingSubmission = (phase: ComposerPendingSubmission['phase']): ComposerPendingSubmission => ({
  commandId: 'command-live',
  conversationId: 'conversation-1',
  prompt: '可以 都准备好吧',
  attachments: [],
  target: { providerId: 'pi', agentProfileId: 'pi:test', permissionMode: 'full_access' },
  selectedItems: [],
  expectedRevision: 2,
  expectedContinuationKey: 'identity:pi:test',
  phase,
  submittedAt: 1
})
const draftStoreWith = (draft?: ComposerDraft): ComposerDraftStore => ({
  subscribe: () => () => {},
  getSnapshot: () => new Map(draft ? [['draft', draft]] : [])
}) as unknown as ComposerDraftStore

describe('managed conversation host queue surface', () => {
  it('shows the host queue and native steer without a running-delivery block', () => {
    const html = render({ hostQueue, hostQueueActions: actions, queueWhileBusy: true, steerBlockedReason: null })
    expect(html).toContain('class="prompt-queue')
    expect(html).toContain('插话')
    expect(html).not.toContain('当前轮仍在投递')
    expect(html).toContain('可继续输入，新消息将加入队列')
  })

  it('keeps queueing enabled with a draft while a dispatched turn is running', () => {
    const pending = pendingSubmission('dispatched')
    const draftStoreWithInput = draftStoreWith({ input: '下一条消息', attachments: [], pending })
    const html = render({
      draftStore: draftStoreWithInput,
      input: '下一条消息',
      pending,
      pendingHealth: { kind: 'pending' },
      queueWhileBusy: true
    })
    expect(html).not.toContain('请先核对原发送状态')
    expect(html).toContain('可继续输入，新消息将加入队列')
    expect(html).toMatch(/<button[^>]*class="send is-queue"[^>]*title="加入队列"/)
    expect(html).not.toMatch(/<button[^>]*class="send is-queue"[^>]*disabled=""/)
  })

  it('still blocks queueing when the pending receipt needs recovery', () => {
    const pending = pendingSubmission('unknown')
    const draftStoreWithInput = draftStoreWith({ input: '下一条消息', attachments: [], pending })
    const html = render({
      draftStore: draftStoreWithInput,
      input: '下一条消息',
      pending,
      pendingHealth: { kind: 'pending' },
      queueWhileBusy: true
    })
    expect(html).toContain('请先核对原发送状态')
    expect(html).toContain('data-pending-state="unresolved"')
    expect(html).toMatch(/<button[^>]*class="send is-queue"[^>]*disabled=""/)
  })

  it('shows an authoritative unknown as a non-blocking history receipt beside a new draft', () => {
    const receipt: ComposerUnknownReceipt = {
      commandId: 'command-old', conversationId: 'conversation-1', prompt: '上一轮原文', attachments: [],
      reason: 'host_restarted', submittedAt: 1
    }
    const draftStoreWithReceipt = draftStoreWith({ input: '下一条消息', attachments: [], receipts: [receipt] })
    const html = render({
      draftStore: draftStoreWithReceipt,
      input: '下一条消息',
      receipts: [receipt],
      queueWhileBusy: true
    })
    expect(html).toContain(SIDE_CHAT_COPY.unknownReceiptTitle('host_restarted'))
    expect(html).toContain('data-unknown-receipt="command-old"')
    expect(html).not.toContain('请先核对原发送状态')
    expect(html).not.toContain('data-pending-state="unresolved"')
    expect(html).toMatch(/<button[^>]*class="send is-queue"[^>]*title="加入队列"/)
    expect(html).not.toMatch(/<button[^>]*class="send is-queue"[^>]*disabled=""/)
  })

  it('does not flash a recovery warning while the send is still in flight', () => {
    const pending = pendingSubmission('unknown')
    const draftStoreWithPending = draftStoreWith({ input: '', attachments: [], pending })
    const html = render({
      draftStore: draftStoreWithPending,
      pending,
      working: true,
      submitting: true
    })
    expect(html).not.toContain('data-pending-state="unresolved"')
    expect(html).not.toContain(SIDE_CHAT_COPY.pendingStates.unresolved)
  })

  it('does not show a blocked notice while the conversation page is loading', () => {
    const html = render({
      page: undefined,
      activeRunId: undefined,
      blockedReason: '正在读取对话…'
    })
    expect(html).not.toContain('正在读取对话…')
    expect(html).not.toContain('composer-attention-item')
  })

  it('states why the live run cannot be steered', () => {
    const html = render({ hostQueue, hostQueueActions: actions, queueWhileBusy: true, steerBlockedReason: 'fixture 不支持原生插话' })
    expect(html).toContain('当前运行不能插话：fixture 不支持原生插话')
  })

  it('does not promise a queue when the surface cannot queue', () => {
    const html = render({ hostQueue: undefined, queueWhileBusy: false })
    expect(html).not.toContain('可继续输入，新消息将加入队列')
  })
})
