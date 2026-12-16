import { useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { AgentSteerCapability } from '@shared/runtime'
import type { TraceEvent } from '@shared/trace'
import type { Turn } from '../../format'
import { createComposerDraftStore } from '../../composer-drafts'
import { SessionChatView } from '../ChatView'
import type { HostQueueState } from '../../hooks/useHostQueue'
import type { HostQueueItem } from '../../hooks/host-queue-model'
import type { HostQueueActions } from '../chat-view/HostQueuePanel'
import { HOST_QUEUE_COPY } from '../../constants/host-queue-copy'
import '../../styles.css'
import '../../codex-alignment.css'

// Test bridge for the renderer hooks that subscribe to run events and snapshots.
window.scry = {
  activeRuns: async () => [],
  onBackgroundWork: () => () => {},
  onTurnDone: () => () => {},
  onError: () => () => {}
} as unknown as typeof window.scry

/**
 * D1 fixture: the panel below is fed a host queue, not a window-local list. Everything the smoke
 * checks — the four steer states, the reason text, editing and what an explicit stop keeps — comes
 * out of this state, exactly as it would from a real host.
 */
const longText = `长文本附件操作 ${'保留原文/'.repeat(28)}`
const draftKey = 'steer-fixture'
const draftStore = createComposerDraftStore(new Map([[draftKey, { input: '键盘确认消息', attachments: [] }]]))

function item(over: Partial<HostQueueItem> & { runId: string; position: number }): HostQueueItem {
  return {
    positionLabel: HOST_QUEUE_COPY.position(over.position),
    text: '',
    promptText: null,
    note: null,
    held: false,
    steerState: null,
    steerEvidence: null,
    steerReason: null,
    attachmentCount: 0,
    blocksLaterEntries: false,
    ...over
  }
}

const initialItems: HostQueueItem[] = [
  item({ runId: 'head', position: 1, text: '队首消息保持不变', promptText: '队首消息保持不变' }),
  item({ runId: 'target', position: 2, text: '对当前任务补充：请检查第二条消息', promptText: '对当前任务补充：请检查第二条消息' }),
  item({ runId: 'unknown', position: 3, text: '结果未知的消息仍然保留', promptText: '结果未知的消息仍然保留',
    note: HOST_QUEUE_COPY.held, held: true, steerState: 'unknown', blocksLaterEntries: true,
    steerEvidence: { status: 'unknown', messageId: 'unknown', message: 'Provider 回执未知（fixture）' } }),
  item({ runId: 'attachment', position: 4, text: longText, promptText: longText, attachmentCount: 1 })
]

function event(id: string, patch: Partial<TraceEvent>): TraceEvent {
  return { id, ts: '2026-10-08T12:00:00.000Z', runId: 'steer-run', kind: 'harness', stage: 'runtime:steer', ...patch }
}

const supplement = '请先保留当前工作，核对迁移后的配置与日志，再继续执行下一步；这是一条完整的 Steer 补充，不能只显示成提示。'
const acceptedEvidence = {
  messageId: 'accepted-evidence', prompt: supplement, attachments: [], status: 'accepted' as const,
  message: 'Provider 已接收（fixture evidence）'
}
const capability: AgentSteerCapability = { status: 'available', attachments: true }

function Fixture() {
  const [items, setItems] = useState(initialItems)
  const [steerCapability, setSteerCapability] = useState<AgentSteerCapability>(capability)
  const [lastSteer, setLastSteer] = useState('')
  const [sends, setSends] = useState(0)
  const [busy, setBusy] = useState(true)
  const [editingRunId, setEditingRunId] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const turns = useMemo<Turn[]>(() => [{
    runId: 'steer-run', providerId: 'pi', cwd: '/synthetic/workspace', externalSessionId: 'fixture-session',
    userText: '原始任务（隔离 Steer fixture）', done: !busy, items: [
      event('capability', { stage: 'runtime:steer_capability', steerCapability }),
      event('model-text', { kind: 'model', stage: 'text', text: '正在处理当前任务，等待可检查的补充。' }),
      event('accepted', { kind: 'human', stage: 'steer', steer: acceptedEvidence })
    ]
  }], [busy, steerCapability])
  // The steer receipt lives in the transcript, which is the host's evidence path; the queue only says
  // which entry it belongs to.
  const writeDraft = (input: string): void => {
    draftStore.update((current) => new Map(current).set(draftKey, { input, attachments: [] }))
  }
  const actions: HostQueueActions = {
    busyRunId: null,
    entryText: (runId) => items.find((row) => row.runId === runId)?.promptText ?? null,
    move: () => undefined,
    edit: (runId) => {
      const text = items.find((row) => row.runId === runId)?.promptText
      if (text == null) return
      setEditingRunId(runId)
      writeDraft(text)
    },
    steer: (runId) => {
      setLastSteer(runId)
      setItems((current) => current.map((row) => row.runId === runId
        ? { ...row, steerState: 'pending', steerEvidence: { status: 'pending', messageId: runId } }
        : row))
    },
    remove: (runId) => setItems((current) => current.filter((row) => row.runId !== runId)),
    requeue: () => undefined
  }
  const state: HostQueueState = { status: 'ready', items }
  return (
    <div id="fixture" data-last-steer={lastSteer} data-sends={sends}>
      <nav aria-label="fixture controls">
        <button id="set-unavailable" type="button" onClick={() => setSteerCapability({ status: 'unavailable', reason: 'fixture 明确不支持 Steer' })}>unsupported capability</button>
      </nav>
      <SessionChatView
        draftStore={draftStore} draftKey={draftKey} turns={turns} selectedId={null}
        scrollRef={scrollRef} textareaRef={textareaRef} cwd="/synthetic/workspace" recent={[]}
        agents={[{ id: 'pi:default', name: 'Pi', bin: 'pi', path: '/synthetic/pi' }]} selectedAgentId="pi:default"
        hasSelectedSession runControls={{ permissionMode: 'default' }} runControlCatalog={{ models: [], permissions: [] }}
        busy={busy} draftAttachments={[]}
        hostQueue={state} hostQueueActions={actions}
        editingQueuedRunId={editingRunId}
        onCancelQueuedRunEdit={() => {
          setEditingRunId(null)
          writeDraft('')
        }}
        steerBlockedReason={steerCapability.status === 'unavailable' ? steerCapability.reason : null}
        slashOpen={false} slashLoading={false} slashCmds={[]} slashSel={0}
        onSelect={() => {}} onInput={writeDraft}
        onChooseFolder={() => {}} onPickRecent={() => {}} onRemoveRecent={() => {}}
        onRetrySlash={() => {}} onPickSlash={() => {}} onSlashSel={() => {}} onHideSlash={() => {}}
        onSend={() => {
          setSends((count) => count + 1)
          writeDraft('')
        }} onStop={() => {
          // D1: stopping the run holds the host's queue. Nothing is dropped — the entry the Provider
          // never answered keeps its payload and its receipt until the user deals with it.
          setItems((current) => current.map((row) => ({ ...row, note: HOST_QUEUE_COPY.held, held: true })))
          setBusy(false)
        }} onPasteImages={() => {}} onPasteClipboardImage={() => {}}
        onRemoveDraftAttachment={() => {}}
        onSelectAgent={() => {}} onRunModel={() => {}} onRunEffort={() => {}} onPermissionMode={() => {}} onRescan={() => {}}
      />
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<Fixture />)
