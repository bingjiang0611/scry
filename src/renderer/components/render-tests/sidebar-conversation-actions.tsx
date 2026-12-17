import * as shared from './shared'
import { SIDEBAR_VIEW_STORAGE_KEY } from '../../sidebar-view'
import { ConversationStatusNotice } from '../ConversationStatusNotice'
import { ConversationViewBody } from '../ConversationViewBody'
import type { ConversationSummary } from '@shared/conversation-api'
import type { ConversationHostChatProps } from '../../conversation-chat-props'
import type { ComposerDraftStore } from '../../composer-drafts'

const { describe, it, expect, renderToStaticMarkup, Sidebar, RUN_CONTROL_PROPS, createRef } = shared

const logical: ConversationSummary = { id: 'logical-conversation', cwd: '/repo', title: '逻辑对话', revision: 3, turnCount: 2 }
const project = { cwd: '/repo', name: 'repo', mtime: 1, sessions: [], conversations: [{ ...logical, activeRunId: 'run-live' }] }
const noop = (): void => {}
const conversationCallbacks = {
  onPickConversation: noop,
  onTogglePinConversation: async () => {},
  onArchiveConversation: async () => {},
  onRenameConversation: async () => {}
}
const renderSidebar = (extra: Record<string, unknown> = {}) => renderToStaticMarkup(
  <Sidebar projects={[project]} activeCwd={null} onNewChat={noop} onPick={noop} onTogglePin={noop} onArchive={noop}
    {...conversationCallbacks} {...extra} /> as never
)

const draftStore = { subscribe: () => () => {}, getSnapshot: () => new Map() } as unknown as ComposerDraftStore
const chatProps = {
  scrollRef: createRef<HTMLDivElement>(), textareaRef: createRef<HTMLTextAreaElement>(),
  cwd: '/repo', recent: [], agents: [], selectedAgentId: 'claude', ...RUN_CONTROL_PROPS,
  onSelect: noop, onInput: noop, onChooseFolder: noop, onPickRecent: noop, onRemoveRecent: noop,
  onRetrySlash: noop, onPickSlash: noop, onSlashSel: noop, onHideSlash: noop, onSend: noop, onStop: noop,
  onPasteImages: noop, onPasteClipboardImage: noop, onRemoveDraftAttachment: noop, onRemoveQueuedPrompt: noop,
  onSelectAgent: noop, onRescan: noop
} as unknown as ConversationHostChatProps
const renderBody = (page: ConversationSummary) => renderToStaticMarkup(
  <ConversationViewBody
    conversation={logical} draftKey="draft" page={{ summary: page, bindings: [], turns: [] }} input=""
    missing={[]} working={false} managing={false} onCheckPending={noop} onResendPending={noop} onContinuePending={noop}
    deleting={false} drafts={new Map()} live={undefined} forkableRunIds={new Set()} rewindRunIds={new Set()}
    notice={undefined} error={undefined} refreshButton={createRef<HTMLButtonElement>()} chatProps={chatProps}
    setError={noop} setNotice={noop} olderLoading={false} onLoadOlder={noop} updateMetadata={async () => {}}
    setDeleting={noop} send={async () => {}} fork={async () => {}} refresh={async () => undefined}
    onOpenConversation={noop} setReload={noop} mounted={createRef<boolean>() as never} changedRef={createRef<() => void>() as never}
    draftStore={draftStore} turns={[]} blockedReason={null} setInput={noop} addPastedImages={async () => {}}
    addClipboardImage={async () => {}} removeDraftAttachment={noop} forkUnsupported={false}
  /> as never
)

describe('受管对话侧栏操作', () => {
  it('项目视图的受管对话行提供置顶、存档与右键重命名入口', () => {
    const html = renderSidebar()
    expect(html).toContain('data-conversation-id="logical-conversation"')
    expect(html).toContain('aria-label="置顶对话：逻辑对话"')
    expect(html).toContain('aria-label="存档对话：逻辑对话"')
    expect(html).toContain('aria-label="对话操作：逻辑对话"')
    expect(html).toContain('class="sb-sess-acts"')
  })

  it('活动视图中的受管对话行同样提供这些操作', () => {
    const store = new Map([[SIDEBAR_VIEW_STORAGE_KEY, 'activity']])
    const scope = globalThis as { window?: unknown }
    const previous = scope.window
    scope.window = { localStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value) } }
    try {
      const html = renderSidebar()
      expect(html).toContain('class="sb-activity"')
      expect(html).toContain('aria-label="置顶对话：逻辑对话"')
      expect(html).toContain('aria-label="存档对话：逻辑对话"')
      expect(html).toContain('aria-label="对话操作：逻辑对话"')
    } finally { scope.window = previous }
  })

  it('正常聊天不再有顶部工具栏或「对话选项」', () => {
    const html = renderBody(logical)
    expect(html).toContain('class="unified-conversation conversation-chat"')
    expect(html).not.toContain('conversation-toolbar')
    expect(html).not.toContain('conversation-options')
    expect(html).not.toContain('对话选项')
    expect(html).not.toContain('刷新状态')
  })

  it('已存档对话在主面板提示状态，并可恢复或删除副本', () => {
    const html = renderToStaticMarkup(
      <ConversationStatusNotice summary={{ ...logical, archivedAt: 1 }} input="" busy={false}
        onRestore={noop} onDelete={noop} onCopyDraft={noop} onRefresh={noop} />
    )
    expect(html).toContain('notice info strip')
    expect(html).toContain('data-conversation-state="archived"')
    expect(html).toContain('对话已存档')
    expect(html).toContain('aria-label="恢复统一对话"')
    expect(html).toContain('aria-label="删除统一对话"')
    expect(html).toContain('删除副本…')
    expect(html).not.toContain('刷新状态')
  })

  it('删除未完成时提供继续清理与刷新状态', () => {
    const html = renderToStaticMarkup(
      <ConversationStatusNotice summary={{ ...logical, archivedAt: 1, deletion: { status: 'pending' } as never }} input="" busy={false}
        onRestore={noop} onDelete={noop} onCopyDraft={noop} onRefresh={noop} />
    )
    expect(html).toContain('删除未完成')
    expect(html).toContain('继续清理…')
    expect(html).toContain('刷新状态')
    expect(html).toContain('aria-label="删除统一对话"')
  })

  it('保留副本可核对，全部删除后只留刷新入口', () => {
    const retained = renderToStaticMarkup(
      <ConversationStatusNotice summary={{ ...logical, archivedAt: 1, deletion: { status: 'complete', retainedCopies: ['x'] } as never }} input="" busy={false}
        onRestore={noop} onDelete={noop} onCopyDraft={noop} onRefresh={noop} />
    )
    expect(retained).toContain('核对保留副本…')
    expect(retained).toContain('刷新状态')
    const gone = renderToStaticMarkup(
      <ConversationStatusNotice summary={{ ...logical, archivedAt: 1, deletion: { status: 'complete' } as never }} input="" busy={false}
        onRestore={noop} onDelete={noop} onCopyDraft={noop} onRefresh={noop} />
    )
    expect(gone).toContain('刷新状态')
    expect(gone).not.toContain('aria-label="删除统一对话"')
  })
})