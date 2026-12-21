import { createRef } from 'react'
import type { ConversationSummary } from '@shared/conversation-api'
import type { Turn } from '../format'
import type { ConversationHostChatProps } from '../conversation-chat-props'
import type { ComposerDraftStore } from '../composer-drafts'
import { defineFixture } from '../fixture-kit'
import { ConversationViewBody } from './ConversationViewBody'

const noop = (): void => {}

const conversation: ConversationSummary = {
  id: 'conversation-fixture',
  cwd: '/work/app',
  title: '检查渲染器改动',
  revision: 1,
  turnCount: 1
}

const turn: Turn = {
  runId: 'run-fixture',
  userText: '帮我检查当前改动，并说明验证结果。',
  done: true,
  items: [
    {
      id: 'm1',
      ts: '2026-12-22T00:00:01.000Z',
      runId: 'run-fixture',
      kind: 'model',
      stage: 'text',
      text: '已完成检查：**3 个文件**通过单测，真实 App 尚未验证。\n\n| 检查 | 结果 |\n| --- | --- |\n| renderer 单测 | 通过 |'
    },
    {
      id: 't1',
      ts: '2026-12-22T00:00:02.000Z',
      runId: 'run-fixture',
      kind: 'tool',
      stage: 'tool:Read',
      tool: 'Read',
      toolUseId: 'read-1',
      fileOp: 'read',
      filePath: 'src/renderer/App.tsx',
      input: { file_path: 'src/renderer/App.tsx' }
    },
    {
      id: 'r1',
      ts: '2026-12-22T00:00:03.000Z',
      runId: 'run-fixture',
      kind: 'tool',
      stage: 'tool_result',
      tool: 'Read',
      toolUseId: 'read-1',
      text: 'export function App() { return null }',
      output: 'export function App() { return null }'
    }
  ] as never
}

const emptyDrafts = new Map()
const draftStore = {
  subscribe: () => () => {},
  getSnapshot: () => emptyDrafts
} as unknown as ComposerDraftStore

const chatProps = {
  scrollRef: createRef<HTMLDivElement>(),
  textareaRef: createRef<HTMLTextAreaElement>(),
  cwd: '/work/app',
  recent: [],
  agents: [],
  selectedAgentId: 'codex',
  runControls: { permissionMode: 'default' },
  runControlCatalog: { models: [], permissions: [] },
  runControlsLoading: false,
  slashOpen: false,
  slashLoading: false,
  slashCmds: [],
  slashSel: 0,
  onSelect: noop,
  onInput: noop,
  onChooseFolder: noop,
  onPickRecent: noop,
  onRemoveRecent: noop,
  onRetrySlash: noop,
  onPickSlash: noop,
  onSlashSel: noop,
  onHideSlash: noop,
  onSend: noop,
  onStop: noop,
  onPasteImages: noop,
  onPasteClipboardImage: noop,
  onRemoveDraftAttachment: noop,
  onRemoveQueuedPrompt: noop,
  onSelectAgent: noop,
  onRescan: noop
} as unknown as ConversationHostChatProps

export const transcript = defineFixture({
  width: 760,
  render: () => (
    <ConversationViewBody
      conversation={conversation}
      draftKey="fixture-draft"
      page={{ summary: conversation, bindings: [], turns: [] }}
      turns={[turn]}
      input=""
      missing={[]}
      working={false}
      managing={false}
      deleting={false}
      submitting={false}
      drafts={new Map()}
      forkableRunIds={new Set()}
      rewindRunIds={new Set()}
      draftStore={draftStore}
      chatProps={chatProps}
      blockedReason={null}
      refreshButton={createRef<HTMLButtonElement>()}
      mounted={createRef<boolean>() as never}
      changedRef={createRef<() => void>() as never}
      setInput={noop}
      setError={noop}
      setNotice={noop}
      setDeleting={noop}
      setReload={noop}
      onCheckPending={noop}
      onResendPending={noop}
      onContinuePending={noop}
      addPastedImages={async () => {}}
      addClipboardImage={async () => {}}
      removeDraftAttachment={noop}
      updateMetadata={async () => {}}
      send={async () => {}}
      fork={async () => {}}
      refresh={async () => undefined}
      onOpenConversation={noop}
      forkUnsupported={false}
    />
  )
})
