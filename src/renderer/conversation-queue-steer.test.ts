import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentStartRequest } from '@shared/runtime'
import type { ConversationPage, ConversationSummary } from '@shared/conversation-api'
import { conversationHardBlockedReason, conversationPendingBlocksSend } from './conversation-blocking'
import { conversationQueueRequest } from './conversation-queue-request'
import { dispatchConversationQueue, editConversationQueueEntry } from './conversation-queue-actions'
import type { ComposerDraftAttachment } from './composer-drafts'
import { runStopStatus } from './run-stop-status'

afterEach(() => vi.unstubAllGlobals())

const conversation: ConversationSummary = { id: 'conversation-1', cwd: '/repo', title: 't', revision: 1, turnCount: 0 }
const page = (summary: Partial<ConversationPage['summary']> = {}): ConversationPage => ({
  summary: { ...conversation, ...summary },
  bindings: [],
  turns: []
})

describe('managed conversation hard blockers', () => {
  it('keeps a running turn queue-able instead of treating delivery as a wall', () => {
    expect(conversationHardBlockedReason(conversation,
      page({ activeRunId: 'run-1', blockedReason: '当前轮仍在投递' }), 'run-1')).toBeNull()
  })

  it.each([
    ['deletion', { deletion: { status: 'pending' as const, fingerprint: 'fp' }, blockedReason: '统一对话正在删除或已删除，不能执行' }],
    ['archive', { archivedAt: 1 }],
    ['unconfirmed fork', { fork: { sourceConversationId: 's', sourceRunId: 'r', bindingId: 'b', status: 'not_sent' as const }, blockedReason: '原生分支未创建' }],
    ['unknown delivery without a run', { blockedReason: '投递结果尚未确认，且没有可关联的运行；请重启核查' }]
  ])('blocks on %s', (_label, summary) => {
    expect(conversationHardBlockedReason(conversation, page(summary), undefined)).toBeTruthy()
  })
})

describe('managed conversation pending receipt blocking', () => {
  it('allows queueing behind a cleanly dispatched live turn', () => {
    expect(conversationPendingBlocksSend({
      pending: { phase: 'dispatched' }, pendingHealth: { kind: 'pending' }, activeRunId: 'run-live'
    })).toBe(false)
    expect(conversationPendingBlocksSend({
      pending: { phase: 'dispatched' }, pendingHealth: undefined, activeRunId: 'run-live'
    })).toBe(false)
  })

  it('allows queueing or editing when the host queue already owns follow-ups', () => {
    expect(conversationPendingBlocksSend({
      pending: { phase: 'dispatched' }, pendingHealth: { kind: 'pending' }, activeRunId: undefined, queueDepth: 1
    })).toBe(false)
    expect(conversationPendingBlocksSend({
      pending: { phase: 'dispatched' }, pendingHealth: { kind: 'pending' }, activeRunId: undefined, editingQueuedRunId: 'queued-1'
    })).toBe(false)
  })

  it('still blocks before a live run is known or when queueing is disabled', () => {
    expect(conversationPendingBlocksSend({
      pending: { phase: 'dispatched' }, pendingHealth: undefined, activeRunId: undefined, queueDepth: 0
    })).toBe(true)
    expect(conversationPendingBlocksSend({
      pending: { phase: 'dispatched' }, pendingHealth: { kind: 'pending' }, activeRunId: 'run-live', queueWhileBusy: false
    })).toBe(true)
  })

  it.each([
    ['unknown reply while host holds turn', { phase: 'unknown' as const }, { kind: 'pending' as const }],
    ['host reported not_sent', { phase: 'dispatched' as const }, { kind: 'not_sent' as const }],
    ['receipt marked notSent locally', { phase: 'dispatched' as const, notSent: { reason: '已停止' } }, { kind: 'pending' as const }],
    ['host reported unknown delivery', { phase: 'dispatched' as const }, { kind: 'unknown' as const, reason: 'lost receipt' }],
    ['turn absent after revision advanced', { phase: 'dispatched' as const }, { kind: 'absent' as const }]
  ])('keeps blocking when recovery is owed (%s)', (_label, pending, pendingHealth) => {
    expect(conversationPendingBlocksSend({
      pending, pendingHealth, activeRunId: 'run-live', queueDepth: 1
    })).toBe(true)
  })
})

describe('managed conversation queue claim', () => {
  const target = { providerId: 'codex' as const, permissionMode: 'default' as const }

  it('waits behind the live run by naming it', () => {
    const request = conversationQueueRequest({ conversation, target, text: 'next', attachments: [], activeRunId: 'run-live' })
    expect(request).toMatchObject({ dispatchMode: 'queue', queueBehindRunId: 'run-live', prompt: 'next' })
    expect(request?.expectedExternalSessionId).toBeUndefined()
  })

  it('names the conversation when a held queue has no live run', () => {
    const request = conversationQueueRequest({ conversation, target, text: 'held', attachments: [] })
    expect(request).toMatchObject({ dispatchMode: 'queue', expectedExternalSessionId: 'conversation-1' })
    expect(request?.queueBehindRunId).toBeUndefined()
  })
})

describe('run status queue hint', () => {
  it('promises a queue only when the surface can queue', () => {
    expect(runStopStatus(undefined, false, undefined, true).hint).toContain('新消息将加入队列')
    expect(runStopStatus(undefined, false, undefined, false).hint).not.toContain('新消息将加入队列')
    expect(runStopStatus({ phase: 'settled', providerId: 'codex', window: { gracefulMs: 1000 } } as never, false, undefined, false).hint)
      .not.toContain('新消息将加入队列')
  })
})

const attachment = (id: string): ComposerDraftAttachment => ({
  id, kind: 'image', name: `${id}.png`, mimeType: 'image/png', dataBase64: '', size: 0,
  previewUrl: 'data:image/png;base64,'
})
type LiveDraft = { input: string; attachments: ComposerDraftAttachment[] }
const request = { providerId: 'codex', cwd: '/repo', prompt: 'queued text' } as AgentStartRequest

// A dispatch round trip is not a pause: the draft at commit time decides what is cleared.
function queuedDispatch(start: (draft: LiveDraft) => Promise<void>) {
  const draft: LiveDraft = { input: 'queued text', attachments: [attachment('a')] }
  vi.stubGlobal('window', { scry: { start: () => start(draft) } })
  return {
    draft,
    dispatch: () => dispatchConversationQueue({
      request, text: 'queued text', attachments: [attachment('a')],
      getCurrentDraft: () => draft,
      setInput: (input) => { draft.input = input },
      setAttachments: (attachments) => { draft.attachments = attachments },
      setError: () => undefined
    })
  }
}

describe('queued dispatch keeps the live draft', () => {
  it('keeps text and images added while the send was in flight', async () => {
    const { draft, dispatch } = queuedDispatch(async current => {
      current.input = 'queued text\nlater thought'
      current.attachments = [attachment('a'), attachment('b')]
    })
    expect(await dispatch()).toBe(true)
    expect(draft.input).toBe('later thought')
    expect(draft.attachments.map(item => item.id)).toEqual(['b'])
  })

  it('puts the message back when the host refuses the queued send', async () => {
    const { draft, dispatch } = queuedDispatch(async current => {
      current.input = 'queued text\nlater thought'
      current.attachments = [attachment('a'), attachment('b')]
      throw new Error('host refused')
    })
    expect(await dispatch()).toBe(false)
    expect(draft.input).toBe('queued text\nlater thought')
    expect(draft.attachments.map(item => item.id)).toEqual(['a', 'b'])
  })

  it('keeps the visible draft when a stored unknown receipt is queued', async () => {
    const draft: LiveDraft = { input: 'current draft', attachments: [attachment('b')] }
    const start = vi.fn(async () => undefined)
    vi.stubGlobal('window', { scry: { start } })
    expect(await dispatchConversationQueue({
      request, text: 'stored prompt', attachments: [attachment('a')], preserveDraft: true,
      getCurrentDraft: () => draft,
      setInput: (input) => { draft.input = input },
      setAttachments: (attachments) => { draft.attachments = attachments },
      setError: () => undefined
    })).toBe(true)
    expect(start).toHaveBeenCalledWith(request)
    expect(draft.input).toBe('current draft')
    expect(draft.attachments.map(item => item.id)).toEqual(['b'])
  })

  it('keeps the visible draft when a stored unknown receipt queue dispatch fails', async () => {
    const draft: LiveDraft = { input: 'current draft', attachments: [attachment('b')] }
    vi.stubGlobal('window', { scry: { start: async () => { throw new Error('host refused') } } })
    const error = vi.fn()
    expect(await dispatchConversationQueue({
      request, text: 'stored prompt', attachments: [attachment('a')], preserveDraft: true,
      getCurrentDraft: () => draft,
      setInput: (input) => { draft.input = input },
      setAttachments: (attachments) => { draft.attachments = attachments },
      setError: error
    })).toBe(false)
    expect(draft.input).toBe('current draft')
    expect(draft.attachments.map(item => item.id)).toEqual(['b'])
    expect(error).toHaveBeenLastCalledWith(expect.stringContaining('host refused'))
  })

  it('never sends an empty queued edit', async () => {
    const editQueuedRun = vi.fn()
    vi.stubGlobal('window', { scry: { editQueuedRun } })
    expect(await editConversationQueueEntry({
      runId: 'run-1', text: '   ', getCurrentDraft: () => ({ input: '   ', attachments: [] }),
      setInput: () => undefined, setError: () => undefined
    })).toBe(false)
    expect(editQueuedRun).not.toHaveBeenCalled()
  })
})
