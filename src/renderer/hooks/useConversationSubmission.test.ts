import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConversationPage } from '@shared/conversation-api'

const hooks = vi.hoisted(() => ({
  index: 0,
  refIndex: 0,
  state: [] as unknown[],
  refs: [] as Array<{ current: unknown }>
}))

vi.mock('react', () => ({
  useCallback: (fn: unknown) => fn,
  useRef: (initial: unknown) => {
    const index = hooks.refIndex++
    if (!hooks.refs[index]) hooks.refs[index] = { current: initial }
    return hooks.refs[index]
  },
  useState: (initial: unknown) => {
    const index = hooks.index++
    if (!(index in hooks.state)) hooks.state[index] = initial
    return [hooks.state[index], (value: unknown) => {
      hooks.state[index] = typeof value === 'function' ? (value as (current: unknown) => unknown)(hooks.state[index]) : value
    }]
  }
}))

import { createComposerDraftStore, type ComposerDraft, type ComposerPendingSubmission } from '../composer-drafts'
import { useConversationSubmission } from './useConversationSubmission'

const receipt: ComposerPendingSubmission = {
  commandId: 'command-1', conversationId: 'conversation-1', prompt: 'question', attachments: [],
  target: { providerId: 'codex', permissionMode: 'default' }, selectedItems: [],
  expectedRevision: 3, expectedContinuationKey: 'identity:codex:default', phase: 'unknown', submittedAt: 1
}

const emptyPage: ConversationPage = {
  summary: { id: 'conversation-1', cwd: '/tmp', title: 'conversation', revision: 4, turnCount: 0 },
  bindings: [], turns: []
}

afterEach(() => {
  hooks.index = 0; hooks.refIndex = 0; hooks.state = []; hooks.refs = []
})

describe('useConversationSubmission checkPending', () => {
  it('clears a previous absent verdict when the lookup read fails', async () => {
    const draftStore = createComposerDraftStore(new Map<string, ComposerDraft>([
      ['draft', { input: '', attachments: [], pending: receipt }]
    ]))
    const read = vi.fn()
      .mockResolvedValueOnce(emptyPage)
      .mockRejectedValueOnce(new Error('read failed'))
    const send = vi.fn()
    const onError = vi.fn()
    const render = () => {
      hooks.index = 0; hooks.refIndex = 0
      return useConversationSubmission({
        api: { read, send } as never,
        draftStore, draftKey: 'draft',
        prepare: vi.fn(),
        mounted: { current: true },
        onError, onNotice: vi.fn(), onSubmitted: vi.fn()
      })
    }
    expect(await render().checkPending()).toEqual({ kind: 'absent' })
    expect(render().pendingHealth).toEqual({ kind: 'absent' })
    expect(await render().checkPending()).toBeUndefined()
    expect(render().pendingHealth).toBeUndefined()
    await render().continuePending()
    expect(send).not.toHaveBeenCalled()
    expect(onError).toHaveBeenLastCalledWith(expect.stringContaining('read failed'))
  })

  it('keeps an active pending submission healthy when an older receipt settles', () => {
    const draftStore = createComposerDraftStore(new Map<string, ComposerDraft>([
      ['draft', {
        input: '', attachments: [],
        pending: { ...receipt, commandId: 'command-active', phase: 'dispatched' },
        receipts: [{
          commandId: 'command-1', conversationId: 'conversation-1', prompt: 'question', attachments: [],
          reason: '', submittedAt: 1
        }]
      }]
    ]))
    const turns = [{
      ordinal: 1, runId: 'run-1', bindingId: 'binding', providerId: 'codex' as const, commandId: 'command-1',
      delivery: { status: 'unknown' as const, reason: 'host_restarted' }
    }]
    const render = () => {
      hooks.index = 0; hooks.refIndex = 0
      return useConversationSubmission({
        api: { read: vi.fn(), send: vi.fn() } as never,
        draftStore, draftKey: 'draft', prepare: vi.fn(), mounted: { current: true },
        onError: vi.fn(), onNotice: vi.fn(), onSubmitted: vi.fn()
      })
    }
    render().settlePending('command-1', turns)
    expect(render().pendingHealth).toBeUndefined()
    expect(draftStore.getSnapshot().get('draft')?.pending?.commandId).toBe('command-active')
  })
})
