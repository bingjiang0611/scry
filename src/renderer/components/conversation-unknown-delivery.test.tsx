import { createRef } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ConversationPage, ConversationSummary } from '@shared/conversation-api'
import type { ConversationHostChatProps } from '../conversation-chat-props'
import type { ComposerDraftStore } from '../composer-drafts'
import { missingConversationTurns, projectConversationTurns } from '../conversation-turn-projection'
import type { Turn } from '../format'
import { ChatTranscriptTurns } from './ChatView'
import { ConversationViewBody } from './ConversationViewBody'

const noop = (): void => {}
const REASON = '已尝试投递，尚无可归属的原生接收回执'
const pageTurn = (runId: string, extra: Partial<ConversationPage['turns'][number]> = {}): ConversationPage['turns'][number] => ({
  ordinal: 1, runId, bindingId: 'binding', providerId: 'codex', commandId: `command-${runId}`,
  delivery: { status: 'pending' }, ...extra
}) as ConversationPage['turns'][number]

const conversation: ConversationSummary = {
  id: 'conversation-1', cwd: '/repo', title: '逻辑对话', revision: 1, turnCount: 1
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

function renderConversation(missing: ConversationPage['turns']): string {
  return renderToStaticMarkup(
    <ConversationViewBody
      conversation={conversation} draftKey="draft" page={{ summary: conversation, bindings: [], turns: missing }}
      input="" missing={missing} turns={[]} working={false} managing={false} onCheckPending={noop} onResendPending={noop}
      onContinuePending={noop} deleting={false} activeRunId={undefined} drafts={new Map()} live={undefined}
      forkableRunIds={new Set()} rewindRunIds={new Set()} notice={undefined} error={undefined}
      refreshButton={createRef<HTMLButtonElement>()} chatProps={chatProps} setError={noop} setNotice={noop}
      olderLoading={false} onLoadOlder={noop} updateMetadata={async () => {}} setDeleting={noop}
      send={async () => {}} fork={async () => {}} refresh={async () => undefined} onOpenConversation={noop}
      setReload={noop} mounted={createRef<boolean>() as never} changedRef={createRef<() => void>() as never}
      draftStore={draftStore} blockedReason={null} setInput={noop} addPastedImages={async () => {}}
      addClipboardImage={async () => {}} removeDraftAttachment={noop} forkUnsupported={false}
    /> as never
  )
}

describe('unknown delivery turns in conversation history', () => {
  it('keeps the authoritative unknown reason and submitted content when history exists', () => {
    const turns = [pageTurn('run-unknown', {
      delivery: { status: 'unknown', reason: REASON },
      history: {
        userText: 'host restart 前提交的原文',
        items: [{ id: 'partial-1', runId: 'run-unknown', ts: '', kind: 'model', stage: 'text', text: '部分输出' }],
        done: true
      }
    })]
    const projected = projectConversationTurns({ pageTurns: turns, activeRunId: undefined, live: undefined, cwd: '/repo' })
    expect(projected).toMatchObject([{ runId: 'run-unknown', userText: 'host restart 前提交的原文',
      delivery: { status: 'unknown', reason: REASON } }])
    expect(missingConversationTurns(turns, undefined, undefined)).toEqual([])
    const html = renderToStaticMarkup(<ChatTranscriptTurns turns={projected} selectedId={null} onSelect={noop} />)
    expect(html).toContain('conversation-history-notice')
    expect(html).toContain('投递未确认')
    expect(html).toContain(REASON)
    expect(html).toContain('host restart 前提交的原文')
    expect(html).toContain('部分输出')
  })

  it('marks an unknown turn without history as delivery unconfirmed instead of omitting the verdict', () => {
    const turns = [pageTurn('run-unknown-missing', {
      delivery: { status: 'unknown', reason: 'host_restarted' },
      unavailableReason: '历史正文需从其权威归档读取'
    })]
    expect(projectConversationTurns({ pageTurns: turns, activeRunId: undefined, live: undefined, cwd: '/repo' })).toEqual([])
    expect(missingConversationTurns(turns, undefined, undefined).map(turn => turn.runId)).toEqual(['run-unknown-missing'])
    const html = renderConversation(missingConversationTurns(turns, undefined, undefined))
    expect(html).toContain('conversation-history-notice')
    expect(html).toContain('投递未确认')
    expect(html).toContain('host_restarted')
    expect(html).toContain('历史正文需从其权威归档读取')
    expect(html).toContain('刷新状态')
  })

  it('marks imported uncertain turns as delivery unconfirmed while keeping their history content', () => {
    const turns = [pageTurn('run-imported-gap', {
      delivery: { status: 'imported' },
      uncertainReason: REASON,
      history: { userText: 'fork gap 导入的原文', items: [], done: true }
    })]
    const projected = projectConversationTurns({ pageTurns: turns, activeRunId: undefined, live: undefined, cwd: '/repo' })
    expect(projected).toMatchObject([{ runId: 'run-imported-gap', userText: 'fork gap 导入的原文',
      delivery: { status: 'unknown', reason: REASON } }])
    const html = renderToStaticMarkup(<ChatTranscriptTurns turns={projected} selectedId={null} onSelect={noop} />)
    expect(html).toContain('conversation-history-notice')
    expect(html).toContain('投递未确认')
    expect(html).toContain(REASON)
    expect(html).toContain('fork gap 导入的原文')
  })

  it('marks imported uncertain turns without history as delivery unconfirmed', () => {
    const turns = [pageTurn('run-imported-gap-missing', {
      delivery: { status: 'imported' },
      uncertainReason: 'host_restarted',
      unavailableReason: '历史正文需从其权威归档读取'
    })]
    expect(projectConversationTurns({ pageTurns: turns, activeRunId: undefined, live: undefined, cwd: '/repo' })).toEqual([])
    const html = renderConversation(missingConversationTurns(turns, undefined, undefined))
    expect(html).toContain('conversation-history-notice')
    expect(html).toContain('投递未确认')
    expect(html).toContain('host_restarted')
  })

  it('leaves ordinary imported turns without an unconfirmed-delivery notice', () => {
    const turns = [pageTurn('run-imported-ordinary', {
      delivery: { status: 'imported' },
      history: { userText: '普通导入历史', items: [], done: true }
    })]
    const projected = projectConversationTurns({ pageTurns: turns, activeRunId: undefined, live: undefined, cwd: '/repo' })
    expect(projected).toEqual([expect.objectContaining({ runId: 'run-imported-ordinary', userText: '普通导入历史' })])
    expect(projected[0]?.delivery).toBeUndefined()
    const html = renderToStaticMarkup(<ChatTranscriptTurns turns={projected} selectedId={null} onSelect={noop} />)
    expect(html).toContain('普通导入历史')
    expect(html).not.toContain('投递未确认')
  })

  it('leaves accepted history turns without an unconfirmed-delivery notice', () => {
    const turns = [pageTurn('run-accepted', {
      delivery: { status: 'accepted', nativeSessionId: 'native', outcome: 'completed', nativeItems: [] },
      history: { userText: '普通已完成问题', items: [], done: true }
    })]
    const projected = projectConversationTurns({ pageTurns: turns, activeRunId: undefined, live: undefined, cwd: '/repo' }) as Turn[]
    const html = renderToStaticMarkup(<ChatTranscriptTurns turns={projected} selectedId={null} onSelect={noop} />)
    expect(html).toContain('普通已完成问题')
    expect(html).not.toContain('投递未确认')
  })
})
