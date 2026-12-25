import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConversationPage, ConversationSendRequest } from '@shared/conversation-api'
import {
  COMPOSER_DRAFT_SAVE_INTERVAL_MS, MAX_DRAFTS, MAX_PENDING_DRAFTS, MAX_UNKNOWN_RECEIPTS, NOT_SENT_REASON_LIMIT, createComposerDraftStore,
  persistComposerDraftStore, readComposerDrafts, updateComposerDraft, writeComposerDrafts, type ComposerDraft, type ComposerPendingSubmission,
  type ComposerUnknownReceipt
} from './composer-drafts'
import { conversationPendingBlocksSend } from './conversation-blocking'
import {
  DURABLE_WRITE_FAILED, PENDING_CAPACITY_FULL, clearPendingSubmission, continuePendingSubmission, pendingRecovery,
  reconcilePendingDrafts, resolvePendingSubmission, runSubmission, settlePendingSubmission
} from './composer-pending'

afterEach(() => vi.useRealTimers())

class MemoryStorage {
  value: string | null = null
  getItem(): string | null { return this.value }
  setItem(_key: string, value: string): void { this.value = value }
  removeItem(): void { this.value = null }
}

const image = (name: string) => ({
  id: `id-${name}`,
  previewUrl: `blob:${name}`,
  kind: 'image' as const,
  name,
  mimeType: 'image/png' as const,
  dataBase64: 'aGVsbG8=',
  size: 5
})

const request = (commandId: string): ConversationSendRequest => ({
  conversationId: 'child-1', expectedRevision: 3, expectedContinuationKey: 'identity:codex:default',
  commandId, prompt: 'question', selectedItems: [{ runId: 'side-chat:snapshot:0', itemId: 'user', contentHash: 'a'.repeat(64) }], providerId: 'codex', permissionMode: 'default'
})

function store(initial: ReadonlyMap<string, ComposerDraft>) {
  return createComposerDraftStore(initial)
}

const pendingReceipt = (commandId: string, attachments: ReturnType<typeof image>[] = []): ComposerPendingSubmission => ({
  commandId, conversationId: 'child-1', prompt: 'question', attachments,
  target: { providerId: 'codex', permissionMode: 'default' }, selectedItems: [], expectedRevision: 3,
  expectedContinuationKey: 'identity:codex:default', phase: 'unknown', submittedAt: 1
})

const acceptedTurn = (commandId: string) => ({
  ordinal: 1, runId: `run-${commandId}`, bindingId: 'binding', providerId: 'codex' as const, commandId,
  delivery: { status: 'accepted' as const, nativeSessionId: 'native', outcome: 'completed' as const, nativeItems: [] }
})

const pageWithTurns = (turns: ConversationPage['turns'], id = 'child-1'): ConversationPage => ({
  summary: { id, cwd: '/tmp', title: id, revision: 4, turnCount: turns.length },
  bindings: [], turns
})

describe('pending submission receipts', () => {
  it('moves the submitted text and images into one durable receipt before dispatching', async () => {
    const storage = new MemoryStorage()
    const drafts = store(new Map([['draft', { input: 'question', attachments: [image('shot.png')] }]]))
    const persistence = persistComposerDraftStore(drafts, list => writeComposerDrafts(storage, list))
    let durableAtSend: string | undefined
    const result = await runSubmission({
      draftStore: drafts, draftKey: 'draft',
      prepare: async (_prompt, _attachments, commandId) => ({ ...request(commandId), expectedRevision: 9 }),
      send: async () => {
        // The durable copy must already exist at the moment the send IPC starts.
        durableAtSend = storage.value ?? undefined
        return { status: 'accepted' as const, runId: 'run-test', disposition: 'created' as const }
      },
      input: { prompt: 'question', attachments: [image('shot.png')] }
    })
    expect(result.status).toBe('sent')
    // The durable copy already existed before the send IPC ran.
    expect(durableAtSend).toContain('"commandId"')
    const persisted = readComposerDrafts(storage).get('draft')!
    expect(persisted.input).toBe('')
    expect(persisted.attachments).toEqual([])
    expect(persisted.pending?.prompt).toBe('question')
    expect(persisted.pending?.expectedRevision).toBe(9)
    expect(persisted.pending?.attachments[0].dataBase64).toBe('aGVsbG8=')
    // One image payload, not a copy in the draft and another in the receipt.
    expect((durableAtSend!.match(/aGVsbG8=/g) ?? []).length).toBe(1)
    persistence.dispose()
  })

  it('refuses to dispatch when no persistence owner can prove the receipt is durable', async () => {
    const drafts = store(new Map([['draft', { input: 'question', attachments: [] }]]))
    const send = vi.fn(async () => ({ status: 'accepted' as const, runId: 'run-test', disposition: 'created' as const }))
    const result = await runSubmission({
      draftStore: drafts, draftKey: 'draft',
      prepare: async (_prompt, _attachments, commandId) => request(commandId),
      send, input: { prompt: 'question', attachments: [] }
    })
    expect(result).toEqual({ status: 'refused', error: DURABLE_WRITE_FAILED })
    expect(send).not.toHaveBeenCalled()
    expect(drafts.getSnapshot().get('draft')).toMatchObject({ input: 'question' })
  })

  it('keeps an unresolved command after a lost reply and never resends it by itself', async () => {
    const drafts = store(new Map([['draft', { input: 'question', attachments: [image('shot.png')] }]]))
    const persistence = persistComposerDraftStore(drafts, () => true)
    const send = vi.fn(async () => { throw new Error('ipc reply lost') })
    const result = await runSubmission({
      draftStore: drafts, draftKey: 'draft',
      prepare: async (_prompt, _attachments, commandId) => request(commandId),
      send, input: { prompt: 'question', attachments: [image('shot.png')] }
    })
    expect(result.status).toBe('unknown')
    const pending = drafts.getSnapshot().get('draft')!.pending!
    expect(pending.phase).toBe('unknown')
    expect(send).toHaveBeenCalledTimes(1)
    // Recovery is a read, and an absent record stays unresolved instead of "not sent".
    expect(resolvePendingSubmission(pending, [])).toEqual({ kind: 'absent' })
    expect(pendingRecovery(pending, { kind: 'absent' })).toEqual({ state: 'unresolved' })
    expect(pendingRecovery(pending, { kind: 'not_sent' })).toEqual({ state: 'not_sent' })
    expect(send).toHaveBeenCalledTimes(1)
    persistence.dispose()
  })

  it('turns a host-confirmed pre-dispatch refusal into a durable known-not-sent receipt', async () => {
    const storage = new MemoryStorage()
    const drafts = store(new Map([['draft', { input: 'question', attachments: [image('shot.png')] }]]))
    const persistence = persistComposerDraftStore(drafts, list => writeComposerDrafts(storage, list))
    const send = vi.fn(async () => ({ status: 'not_sent' as const, reason: '对话已变化，请重新预览' }))
    const result = await runSubmission({
      draftStore: drafts, draftKey: 'draft',
      prepare: async (_prompt, _attachments, commandId) => request(commandId),
      send, input: { prompt: 'question', attachments: [image('shot.png')] }
    })
    expect(result).toEqual({ status: 'not-sent', commandId: expect.stringMatching(/^[0-9a-f-]{36}$/), error: '对话已变化，请重新预览' })
    const pending = drafts.getSnapshot().get('draft')!.pending!
    expect(pending.notSent).toEqual({ reason: '对话已变化，请重新预览' })
    // The refusal survives a restart as the same known-not-sent state, and an absent
    // record does not relabel it as unresolved.
    persistence.dispose()
    const reopened = store(readComposerDrafts(storage)).getSnapshot().get('draft')!.pending!
    expect(reopened.notSent).toEqual({ reason: '对话已变化，请重新预览' })
    expect(pendingRecovery(reopened, undefined)).toEqual({ state: 'not_sent', reason: '对话已变化，请重新预览' })
    expect(pendingRecovery(reopened, { kind: 'absent' })).toEqual({ state: 'not_sent', reason: '对话已变化，请重新预览' })
    // The authoritative page still wins when it reports the same refusal.
    expect(pendingRecovery(reopened, { kind: 'not_sent' })).toEqual({ state: 'not_sent' })
    // A newer edit keeps its place while the receipt stays resentable.
    const edited = updateComposerDraft(new Map([['draft', drafts.getSnapshot().get('draft')!]]), 'draft',
      draft => ({ ...draft, input: 'newer question' })).drafts.get('draft')!
    expect(edited.pending?.commandId).toBe(pending.commandId)
  })

  it('caps a long refusal reason so the receipt survives a restart', async () => {
    const storage = new MemoryStorage()
    const drafts = store(new Map([['draft', { input: 'question', attachments: [] }]]))
    const persistence = persistComposerDraftStore(drafts, list => writeComposerDrafts(storage, list))
    const longReason = `Provider 拒绝了本次请求：${'x'.repeat(5000)}`
    const send = vi.fn(async () => ({ status: 'not_sent' as const, reason: longReason }))
    await runSubmission({
      draftStore: drafts, draftKey: 'draft',
      prepare: async (_prompt, _attachments, commandId) => request(commandId),
      send, input: { prompt: 'question', attachments: [] }
    })
    persistence.dispose()
    // The persisted receipt keeps a bounded explanation; an unbounded one would exceed the
    // validator on reload and silently drop the proof that this input was never sent.
    const reopened = store(readComposerDrafts(storage)).getSnapshot().get('draft')!
    expect(reopened.pending?.notSent?.reason.length).toBe(NOT_SENT_REASON_LIMIT)
    expect(longReason.startsWith(reopened.pending!.notSent!.reason)).toBe(true)
    expect(pendingRecovery(reopened.pending!, undefined)).toEqual({ state: 'not_sent', reason: reopened.pending!.notSent!.reason })
  })

  it('keeps a lost reply unknown even when no page record exists', async () => {
    const drafts = store(new Map([['draft', { input: 'question', attachments: [] }]]))
    const persistence = persistComposerDraftStore(drafts, () => true)
    const send = vi.fn(async () => { throw new Error('ipc reply lost') })
    const result = await runSubmission({
      draftStore: drafts, draftKey: 'draft',
      prepare: async (_prompt, _attachments, commandId) => request(commandId),
      send, input: { prompt: 'question', attachments: [] }
    })
    expect(result.status).toBe('unknown')
    const pending = drafts.getSnapshot().get('draft')!.pending!
    expect(pending.notSent).toBeUndefined()
    expect(pendingRecovery(pending, { kind: 'absent' })).toEqual({ state: 'unresolved' })
    persistence.dispose()
  })

  it('shows recovery only for the receipt that lost its reply while the host still holds it', () => {
    // The host still reports the attempt pending; a dispatched receipt is simply in flight,
    // so no dialog is owed. Once this surface lost the reply and marked itself unknown, the
    // user needs the inspect/check affordance in this very process.
    expect(pendingRecovery({ phase: 'dispatched' }, { kind: 'pending' })).toBeUndefined()
    expect(pendingRecovery({ phase: 'unknown' }, { kind: 'pending' })).toEqual({ state: 'unresolved' })
    // An accepted or known-refused receipt never turns into a recovery block either.
    expect(pendingRecovery({ phase: 'dispatched', notSent: { reason: '已停止' } }, { kind: 'pending' }))
      .toEqual({ state: 'not_sent', reason: '已停止' })
  })

  it('survives closing and reopening the surface with the exact original content', async () => {
    const storage = new MemoryStorage()
    const first = store(new Map([['draft', { input: 'original question', attachments: [image('shot.png')] }]]))
    const persistence = persistComposerDraftStore(first, list => writeComposerDrafts(storage, list))
    await runSubmission({
      draftStore: first, draftKey: 'draft',
      prepare: async (_prompt, _attachments, commandId) => request(commandId),
      send: async () => { throw new Error('lost') },
      input: { prompt: 'original question', attachments: [image('shot.png')] }
    })
    persistence.dispose()
    const reopened = store(readComposerDrafts(storage))
    const pending = reopened.getSnapshot().get('draft')!.pending!
    expect(pending.prompt).toBe('original question')
    expect(pending.attachments[0]).toMatchObject({ name: 'shot.png', dataBase64: 'aGVsbG8=' })
    expect(pending.commandId).toMatch(/^[0-9a-f-]{36}$/)
    // The authoritative record still decides; only an accepted turn clears the receipt.
    expect(resolvePendingSubmission(pending, [{ ordinal: 1, runId: 'run-1', bindingId: 'b', providerId: 'codex',
      commandId: pending.commandId, delivery: { status: 'not_sent', reason: '在调用 Provider 前已停止' } }])).toEqual({ kind: 'not_sent' })
    const cleared = clearPendingSubmission(reopened.getSnapshot().get('draft')!, pending.commandId)
    expect(cleared.pending).toBeUndefined()
    const edited = { ...reopened.getSnapshot().get('draft')!, input: 'next question' }
    expect(clearPendingSubmission(edited, pending.commandId).input).toBe('next question')
  })

  it('refuses the send and restores the live draft when the durable write fails', async () => {
    const drafts = store(new Map([['draft', { input: 'keep me', attachments: [image('shot.png')] }]]))
    const persistence = persistComposerDraftStore(drafts, () => false)
    const send = vi.fn(async () => ({ status: 'accepted' as const, runId: 'run-test', disposition: 'created' as const }))
    const result = await runSubmission({
      draftStore: drafts, draftKey: 'draft',
      prepare: async (_prompt, _attachments, commandId) => request(commandId),
      send, input: { prompt: 'keep me', attachments: [image('shot.png')] }
    })
    expect(result).toEqual({ status: 'refused', error: DURABLE_WRITE_FAILED })
    expect(send).not.toHaveBeenCalled()
    vi.useFakeTimers()
    vi.advanceTimersByTime(COMPOSER_DRAFT_SAVE_INTERVAL_MS)
    expect(drafts.getSnapshot().get('draft')).toMatchObject({ input: 'keep me' })
    expect(drafts.getSnapshot().get('draft')?.pending).toBeUndefined()
    persistence.dispose()
  })

  it('keeps an unresolved receipt when ordinary drafts are evicted', async () => {
    const pending: ComposerPendingSubmission = {
      commandId: 'command-0001', conversationId: 'child-1', prompt: 'question', attachments: [image('shot.png')],
      target: { providerId: 'codex', permissionMode: 'default' }, selectedItems: [], expectedRevision: 3,
      expectedContinuationKey: 'identity:codex:default', phase: 'unknown', submittedAt: 1
    }
    let drafts: ReadonlyMap<string, ComposerDraft> = new Map([['holding', { input: '', attachments: [], pending }]])
    for (let index = 0; index < 40; index++) {
      drafts = updateComposerDraft(drafts, `k${index}`, () => ({ input: `v${index}`, attachments: [] })).drafts
    }
    expect(drafts.get('holding')?.pending?.commandId).toBe('command-0001')
    expect(drafts.size).toBe(32)
    expect(drafts.has('k0')).toBe(false)
    const storage = new MemoryStorage()
    expect(writeComposerDrafts(storage, drafts)).toBe(true)
    expect(readComposerDrafts(storage).get('holding')?.pending?.prompt).toBe('question')
  })
})

describe('explicit continuation of an unknown send', () => {
  it('uses the frozen command and images, not the newer editable draft', async () => {
    const original = pendingReceipt(crypto.randomUUID(), [image('original.png')])
    const drafts = store(new Map([['draft', { input: 'new question', attachments: [image('new.png')], pending: original }]]))
    const persistence = persistComposerDraftStore(drafts, () => true)
    const send = vi.fn(async () => ({ status: 'accepted' as const, runId: 'run', disposition: 'duplicate' as const }))
    const result = await continuePendingSubmission({ draftStore: drafts, draftKey: 'draft', send })
    expect(result).toMatchObject({ status: 'sent', commandId: original.commandId, duplicate: true })
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      commandId: original.commandId, conversationId: original.conversationId, prompt: original.prompt,
      expectedRevision: original.expectedRevision, expectedContinuationKey: original.expectedContinuationKey,
      attachments: [expect.objectContaining({ name: 'original.png', dataBase64: 'aGVsbG8=' })]
    }))
    expect(drafts.getSnapshot().get('draft')).toMatchObject({ input: 'new question', pending: { phase: 'dispatched' } })
    persistence.dispose()
  })

  it('does not turn a retry refusal into proof that the original request was never sent', async () => {
    const original = pendingReceipt(crypto.randomUUID())
    const drafts = store(new Map([['draft', { input: '', attachments: [], pending: original }]]))
    const persistence = persistComposerDraftStore(drafts, () => true)
    const send = vi.fn(async () => ({ status: 'not_sent' as const, reason: 'revision changed' }))
    expect(await continuePendingSubmission({ draftStore: drafts, draftKey: 'draft', send })).toMatchObject({ status: 'unknown' })
    expect(drafts.getSnapshot().get('draft')?.pending).toEqual(original)
    persistence.dispose()
  })
})

describe('bounded pending capacity', () => {
  it('refuses a ninth unresolved receipt before dispatch and keeps the content editable', async () => {
    const occupied: Array<[string, ComposerDraft]> = []
    for (let index = 0; index < MAX_PENDING_DRAFTS; index++) {
      occupied.push([`child-${index}`, { input: '', attachments: [], pending: pendingReceipt(`command-000${index}`) }])
    }
    const drafts = store(new Map([['draft', { input: 'question', attachments: [image('shot.png')] }], ...occupied]))
    const persistence = persistComposerDraftStore(drafts, () => true)
    const send = vi.fn(async () => ({ status: 'accepted' as const, runId: 'run-test', disposition: 'created' as const }))
    const result = await runSubmission({
      draftStore: drafts, draftKey: 'draft',
      prepare: async (_prompt, _attachments, commandId) => request(commandId),
      send, input: { prompt: 'question', attachments: [image('shot.png')] }
    })
    expect(result).toEqual({ status: 'refused', error: PENDING_CAPACITY_FULL })
    expect(send).not.toHaveBeenCalled()
    expect(drafts.getSnapshot().get('draft')).toMatchObject({ input: 'question', attachments: [image('shot.png')] })
    for (let index = 0; index < MAX_PENDING_DRAFTS; index++) {
      expect(drafts.getSnapshot().get(`child-${index}`)?.pending?.commandId).toBe(`command-000${index}`)
    }
    persistence.dispose()
  })

  it('replaces its own receipt without counting as a new one', () => {
    const drafts = new Map<string, ComposerDraft>([['draft', { input: '', attachments: [], pending: pendingReceipt('command-a') }]])
    const replaced = updateComposerDraft(drafts, 'draft', draft => ({
      ...clearPendingSubmission(draft, 'command-a'), pending: pendingReceipt('command-b')
    }))
    expect(replaced.refused).toBeUndefined()
    expect(replaced.drafts.get('draft')?.pending?.commandId).toBe('command-b')
  })

  it('reads back every pending receipt inside the bounded capacity', () => {
    const rows: Array<[string, unknown]> = []
    // Three unresolved receipts older than every ordinary draft.
    for (let index = 0; index < 3; index++) {
      rows.push([`child-${index}`, {
        input: '', attachments: [],
        pending: { ...pendingReceipt(`command-000${index}`), attachments: [] }
      }])
    }
    for (let index = 0; index < 40; index++) rows.push([`k${index}`, { input: `v${index}`, attachments: [] }])
    const storage = new MemoryStorage()
    storage.setItem('unused', JSON.stringify(rows))
    const drafts = readComposerDrafts(storage)
    expect(drafts.size).toBe(MAX_DRAFTS)
    for (let index = 0; index < 3; index++) expect(drafts.get(`child-${index}`)?.pending?.commandId).toBe(`command-000${index}`)
    expect(drafts.has('k0')).toBe(false)
    expect(drafts.has('k39')).toBe(true)
  })

  it('bounds a corrupt file that claims too many unresolved receipts', () => {
    const rows = Array.from({ length: 20 }, (_, index) => [`child-${index}`, {
      input: '', attachments: [], pending: pendingReceipt(`command-${String(index).padStart(4, '0')}`)
    }])
    const storage = new MemoryStorage()
    storage.setItem('unused', JSON.stringify(rows))
    expect(readComposerDrafts(storage).size).toBe(MAX_PENDING_DRAFTS)
  })
})

describe('pending reconciliation outside the mounted view', () => {
  it('moves an authoritative unknown into a persisted non-blocking history receipt without restoring the draft', () => {
    const storage = new MemoryStorage()
    const drafts = store(new Map([['draft', {
      input: '', attachments: [],
      pending: { ...pendingReceipt('command-unknown', [image('shot.png')]), prompt: 'original question' }
    }]]))
    const persistence = persistComposerDraftStore(drafts, list => writeComposerDrafts(storage, list))
    const resolution = settlePendingSubmission({
      draftStore: drafts, draftKey: 'draft', commandId: 'command-unknown',
      turns: [{ ordinal: 1, runId: 'run-unknown', bindingId: 'binding', providerId: 'codex', commandId: 'command-unknown',
        delivery: { status: 'unknown', reason: 'host_restarted' } }]
    })
    expect(resolution).toEqual({ kind: 'unknown', reason: 'host_restarted' })
    const draft = drafts.getSnapshot().get('draft')!
    expect(draft.pending).toBeUndefined()
    expect(draft.input).toBe('')
    expect(draft.attachments).toEqual([])
    expect(draft.receipts).toEqual([expect.objectContaining({
      commandId: 'command-unknown', conversationId: 'child-1', prompt: 'original question', reason: 'host_restarted',
      attachments: [expect.objectContaining({ name: 'shot.png', dataBase64: 'aGVsbG8=' })]
    })])
    expect(conversationPendingBlocksSend({ pending: draft.pending, pendingHealth: resolution, activeRunId: undefined })).toBe(false)
    persistence.dispose()
    const reopened = readComposerDrafts(storage).get('draft')!
    expect(reopened.pending).toBeUndefined()
    expect(reopened.receipts?.[0]).toMatchObject({ commandId: 'command-unknown', prompt: 'original question', reason: 'host_restarted' })
    expect(reopened.receipts?.[0].attachments[0].previewUrl).toBe('data:image/png;base64,aGVsbG8=')
  })

  it('does not mix an unknown receipt with a newer draft', () => {
    const drafts = store(new Map([['draft', {
      input: 'new draft', attachments: [],
      pending: { ...pendingReceipt('command-unknown', [image('shot.png')]), prompt: 'original question' }
    }]]))
    settlePendingSubmission({
      draftStore: drafts, draftKey: 'draft', commandId: 'command-unknown',
      turns: [{ ordinal: 1, runId: 'run-unknown', bindingId: 'binding', providerId: 'codex', commandId: 'command-unknown',
        delivery: { status: 'unknown', reason: 'host_restarted' } }]
    })
    const draft = drafts.getSnapshot().get('draft')!
    expect(draft.pending).toBeUndefined()
    expect(draft.input).toBe('new draft')
    expect(draft.attachments).toEqual([])
    expect(draft.receipts).toEqual([expect.objectContaining({
      commandId: 'command-unknown', prompt: 'original question',
      attachments: [expect.objectContaining({ name: 'shot.png' })]
    })])
  })

  it('converges repeated unknown reads idempotently and keeps receipts on absent or pending pages', () => {
    const drafts = store(new Map([['draft', {
      input: 'new draft', attachments: [],
      pending: { ...pendingReceipt('command-unknown', [image('shot.png')]), prompt: 'original question' }
    }]]))
    const unknownTurns: ConversationPage['turns'] = [{ ordinal: 1, runId: 'run-unknown', bindingId: 'binding',
      providerId: 'codex', commandId: 'command-unknown', delivery: { status: 'unknown', reason: 'host_restarted' } }]
    settlePendingSubmission({ draftStore: drafts, draftKey: 'draft', commandId: 'command-unknown', turns: unknownTurns })
    settlePendingSubmission({ draftStore: drafts, draftKey: 'draft', commandId: 'command-unknown', turns: unknownTurns })
    settlePendingSubmission({ draftStore: drafts, draftKey: 'draft', commandId: 'command-unknown', turns: [] })
    settlePendingSubmission({ draftStore: drafts, draftKey: 'draft', commandId: 'command-unknown',
      turns: [{ ...unknownTurns[0], delivery: { status: 'pending' } }] })
    expect(drafts.getSnapshot().get('draft')?.receipts).toHaveLength(1)
    expect(drafts.getSnapshot().get('draft')?.input).toBe('new draft')
  })

  it('keeps the old history receipt after a new message and read back across reopen', async () => {
    const storage = new MemoryStorage()
    const drafts = store(new Map([['draft', {
      input: '', attachments: [],
      pending: { ...pendingReceipt('command-unknown', [image('original.png')]), prompt: 'original question' }
    }]]))
    const persistence = persistComposerDraftStore(drafts, list => writeComposerDrafts(storage, list))
    settlePendingSubmission({
      draftStore: drafts, draftKey: 'draft', commandId: 'command-unknown',
      turns: [{ ordinal: 1, runId: 'run-unknown', bindingId: 'binding', providerId: 'codex', commandId: 'command-unknown',
        delivery: { status: 'unknown', reason: 'host_restarted' } }]
    })
    drafts.update(current => updateComposerDraft(current, 'draft', draft => ({ ...draft, input: 'next question' })).drafts)
    const result = await runSubmission({
      draftStore: drafts, draftKey: 'draft',
      prepare: async (_prompt, _attachments, commandId) => request(commandId),
      send: async () => ({ status: 'accepted' as const, runId: 'run-next', disposition: 'created' as const }),
      input: { prompt: 'next question', attachments: [] }
    })
    expect(result.status).toBe('sent')
    const after = drafts.getSnapshot().get('draft')!
    expect(after.pending?.prompt).toBe('next question')
    expect(after.receipts).toEqual([expect.objectContaining({
      commandId: 'command-unknown', prompt: 'original question',
      attachments: [expect.objectContaining({ name: 'original.png' })]
    })])
    persistence.dispose()
    const reopened = readComposerDrafts(storage).get('draft')!
    expect(reopened.pending?.prompt).toBe('next question')
    expect(reopened.receipts?.[0]).toMatchObject({ commandId: 'command-unknown', prompt: 'original question' })
  })

  it('clears only the old history receipt on a late accepted read and keeps the newer draft and pending', () => {
    const receipt: ComposerUnknownReceipt = {
      commandId: 'command-old', conversationId: 'child-1', prompt: 'old question',
      attachments: [image('old.png')], reason: 'host_restarted', submittedAt: 1
    }
    const newer = { ...pendingReceipt('command-new'), prompt: 'newer original' }
    const drafts = store(new Map([['draft', {
      input: 'keep this draft', attachments: [image('keep.png')], pending: newer, receipts: [receipt]
    }]]))
    settlePendingSubmission({
      draftStore: drafts, draftKey: 'draft', commandId: 'command-old',
      turns: [acceptedTurn('command-old')]
    })
    const draft = drafts.getSnapshot().get('draft')!
    expect(draft.receipts).toBeUndefined()
    expect(draft.pending).toEqual(newer)
    expect(draft.input).toBe('keep this draft')
    expect(draft.attachments).toEqual([expect.objectContaining({ name: 'keep.png' })])
  })

  it('reconciliation clears a late accepted history receipt without clearing a newer pending receipt', async () => {
    const receipt: ComposerUnknownReceipt = {
      commandId: 'command-old', conversationId: 'child-1', prompt: 'old question',
      attachments: [image('old.png')], reason: 'host_restarted', submittedAt: 1
    }
    const newer = { ...pendingReceipt('command-new'), conversationId: 'child-1', prompt: 'newer original' }
    const drafts = store(new Map([['draft', {
      input: 'keep this draft', attachments: [], pending: newer, receipts: [receipt]
    }]]))
    const read = vi.fn(async () => pageWithTurns([acceptedTurn('command-old')]))
    await reconcilePendingDrafts({ draftStore: drafts, read })
    const draft = drafts.getSnapshot().get('draft')!
    expect(draft.receipts).toBeUndefined()
    expect(draft.pending).toEqual(newer)
    expect(draft.input).toBe('keep this draft')
    expect(read).toHaveBeenCalledWith('child-1', undefined)
  })

  it('does not relax pending, IPC-only unknown or absent drafts', () => {
    const drafts = store(new Map([['draft', {
      input: '', attachments: [], pending: pendingReceipt('command-ipc')
    }]]))
    expect(settlePendingSubmission({ draftStore: drafts, draftKey: 'draft', commandId: 'command-ipc', turns: [] }))
      .toEqual({ kind: 'absent' })
    expect(drafts.getSnapshot().get('draft')?.pending?.commandId).toBe('command-ipc')
    expect(drafts.getSnapshot().get('draft')?.receipts).toBeUndefined()
    expect(conversationPendingBlocksSend({
      pending: drafts.getSnapshot().get('draft')?.pending, pendingHealth: { kind: 'pending' }, activeRunId: undefined
    })).toBe(true)
    expect(settlePendingSubmission({ draftStore: drafts, draftKey: 'draft', commandId: 'command-ipc',
      turns: [{ ordinal: 1, runId: 'run', bindingId: 'b', providerId: 'codex', commandId: 'command-ipc',
        delivery: { status: 'pending' } }] })).toEqual({ kind: 'pending' })
    expect(drafts.getSnapshot().get('draft')?.pending?.commandId).toBe('command-ipc')
  })

  it('bounds history receipts and drops the oldest payload without touching the current draft', async () => {
    const receipts: ComposerUnknownReceipt[] = Array.from({ length: MAX_UNKNOWN_RECEIPTS + 2 }, (_, index) => ({
      commandId: `command-old-${index}`, conversationId: 'child-1', prompt: `old-${index}`,
      attachments: [image(`old-${index}.png`)], reason: 'host_restarted', submittedAt: index + 1
    }))
    const drafts = store(new Map([['draft', { input: 'current draft', attachments: [], receipts }]]))
    drafts.update(current => updateComposerDraft(current, 'other', () => ({ input: 'other', attachments: [] })).drafts)
    const kept = drafts.getSnapshot().get('draft')?.receipts ?? []
    expect(kept).toHaveLength(MAX_UNKNOWN_RECEIPTS)
    expect(kept.map(receipt => receipt.prompt)).toEqual(receipts.slice(2).map(receipt => receipt.prompt))
    expect(drafts.getSnapshot().get('draft')?.input).toBe('current draft')
  })

  it('refuses a new send when eight history receipts fill unresolved capacity and preserves every receipt and the draft', async () => {
    const receipts: ComposerUnknownReceipt[] = Array.from({ length: MAX_PENDING_DRAFTS }, (_, index) => ({
      commandId: `command-old-${index}`, conversationId: `conversation-old-${index}`, prompt: `old-${index}`,
      attachments: [image(`old-${index}.png`)], reason: 'host_restarted', submittedAt: index + 1
    }))
    const drafts = store(new Map([['draft', {
      input: 'new question', attachments: [image('new.png')], receipts
    }]]))
    const persistence = persistComposerDraftStore(drafts, () => true)
    const send = vi.fn(async () => ({ status: 'accepted' as const, runId: 'run-test', disposition: 'created' as const }))
    const result = await runSubmission({
      draftStore: drafts, draftKey: 'draft',
      prepare: async (_prompt, _attachments, commandId) => request(commandId),
      send, input: { prompt: 'new question', attachments: [image('new.png')] }
    })
    expect(result).toEqual({ status: 'refused', error: PENDING_CAPACITY_FULL })
    expect(send).not.toHaveBeenCalled()
    const draft = drafts.getSnapshot().get('draft')!
    expect(draft.pending).toBeUndefined()
    expect(draft.receipts).toHaveLength(MAX_PENDING_DRAFTS)
    expect(draft.receipts?.map(receipt => receipt.commandId)).toEqual(receipts.map(receipt => receipt.commandId))
    expect(draft.input).toBe('new question')
    expect(draft.attachments).toEqual([expect.objectContaining({ name: 'new.png' })])
    persistence.dispose()
  })

  it('converts a pending receipt at capacity without counting it as a new unresolved item', () => {
    const receipts: ComposerUnknownReceipt[] = Array.from({ length: MAX_PENDING_DRAFTS - 1 }, (_, index) => ({
      commandId: `command-old-${index}`, conversationId: 'child-1', prompt: `old-${index}`,
      attachments: [], reason: 'host_restarted', submittedAt: index + 1
    }))
    const last = { ...pendingReceipt('command-last'), prompt: 'last original' }
    const drafts = store(new Map([['draft', {
      input: 'kept draft', attachments: [], receipts, pending: last
    }]]))
    const resolution = settlePendingSubmission({
      draftStore: drafts, draftKey: 'draft', commandId: 'command-last',
      turns: [{ ordinal: 1, runId: 'run-last', bindingId: 'binding', providerId: 'codex',
        commandId: 'command-last', delivery: { status: 'unknown', reason: 'host_restarted' } }]
    })
    expect(resolution).toEqual({ kind: 'unknown', reason: 'host_restarted' })
    const draft = drafts.getSnapshot().get('draft')!
    expect(draft.pending).toBeUndefined()
    expect(draft.receipts).toHaveLength(MAX_PENDING_DRAFTS)
    expect(draft.receipts?.[0].commandId).toBe('command-old-0')
    expect(draft.receipts?.at(-1)).toMatchObject({ commandId: 'command-last', prompt: 'last original' })
    expect(draft.input).toBe('kept draft')
  })

  it('allows sending again after clearing one history receipt from capacity', async () => {
    const receipts: ComposerUnknownReceipt[] = Array.from({ length: MAX_PENDING_DRAFTS }, (_, index) => ({
      commandId: `command-old-${index}`, conversationId: 'child-1', prompt: `old-${index}`,
      attachments: [], reason: 'host_restarted', submittedAt: index + 1
    }))
    const drafts = store(new Map([['draft', { input: 'next question', attachments: [], receipts }]]))
    const persistence = persistComposerDraftStore(drafts, () => true)
    settlePendingSubmission({
      draftStore: drafts, draftKey: 'draft', commandId: 'command-old-0',
      turns: [acceptedTurn('command-old-0')]
    })
    expect(drafts.getSnapshot().get('draft')?.receipts).toHaveLength(MAX_PENDING_DRAFTS - 1)
    const send = vi.fn(async () => ({ status: 'accepted' as const, runId: 'run-test', disposition: 'created' as const }))
    const result = await runSubmission({
      draftStore: drafts, draftKey: 'draft',
      prepare: async (_prompt, _attachments, commandId) => request(commandId),
      send, input: { prompt: 'next question', attachments: [] }
    })
    expect(result.status).toBe('sent')
    expect(send).toHaveBeenCalledTimes(1)
    expect(drafts.getSnapshot().get('draft')?.receipts).toHaveLength(MAX_PENDING_DRAFTS - 1)
    persistence.dispose()
  })

  it('preserves an existing draft when an explicit receipt resend runs', async () => {
    const drafts = store(new Map([['draft', {
      input: 'new draft', attachments: [image('new.png')],
      receipts: [{ commandId: 'command-old', conversationId: 'child-1', prompt: 'old question',
        attachments: [image('old.png')], reason: 'host_restarted', submittedAt: 1 }]
    }]]))
    const persistence = persistComposerDraftStore(drafts, () => true)
    const result = await runSubmission({
      draftStore: drafts, draftKey: 'draft',
      prepare: async (_prompt, _attachments, commandId) => request(commandId),
      send: async () => ({ status: 'accepted' as const, runId: 'run-resend', disposition: 'created' as const }),
      input: { prompt: 'old question', attachments: [image('old.png')], preserveDraft: true }
    })
    expect(result.status).toBe('sent')
    const draft = drafts.getSnapshot().get('draft')!
    expect(draft.input).toBe('new draft')
    expect(draft.attachments).toEqual([expect.objectContaining({ name: 'new.png' })])
    expect(draft.pending?.prompt).toBe('old question')
    expect(draft.receipts?.[0].commandId).toBe('command-old')
    persistence.dispose()
  })

  it('clears only authoritative accepted receipts and keeps every unresolved original', async () => {

    const rows: Array<[string, ComposerDraft]> = []
    for (let index = 0; index < MAX_PENDING_DRAFTS; index++) {
      rows.push([`child-${index}`, {
        input: index === 0 ? 'next question' : '', attachments: [],
        pending: { ...pendingReceipt(`command-000${index}`), conversationId: `conversation-${index}`,
          prompt: `original-${index}`, attachments: [image(`original-${index}.png`)] }
      }])
    }
    rows.push(['other', { input: 'keep me', attachments: [image('keep.png')] }])
    const drafts = store(new Map(rows))
    const persistence = persistComposerDraftStore(drafts, () => true)
    const read = vi.fn(async (conversationId: string) => {
      const index = Number(conversationId.slice('conversation-'.length))
      if (index >= 5) {
        if (index === 5) return pageWithTurns([], conversationId)
        if (index === 6) return pageWithTurns([{ ...acceptedTurn(`command-000${index}`), delivery: { status: 'pending' } }], conversationId)
        throw new Error('read failed')
      }
      return pageWithTurns([acceptedTurn(`command-000${index}`)], conversationId)
    })
    await reconcilePendingDrafts({ draftStore: drafts, read })
    for (let index = 0; index < 5; index++) {
      expect(drafts.getSnapshot().get(`child-${index}`)?.pending).toBeUndefined()
    }
    expect(drafts.getSnapshot().get('child-0')?.input).toBe('next question')
    for (let index = 5; index < MAX_PENDING_DRAFTS; index++) {
      expect(drafts.getSnapshot().get(`child-${index}`)?.pending).toMatchObject({
        commandId: `command-000${index}`, prompt: `original-${index}`,
        attachments: [expect.objectContaining({ name: `original-${index}.png` })]
      })
    }
    expect(drafts.getSnapshot().get('other')).toMatchObject({ input: 'keep me', attachments: [expect.objectContaining({ name: 'keep.png' })] })

    // Unresolved receipts still occupy the cap; reconciliation never bypasses it.
    for (let index = 5; index < MAX_PENDING_DRAFTS + 5; index++) {
      const current = drafts.getSnapshot()
      drafts.update(() => new Map(current).set(`extra-${index}`, {
        input: '', attachments: [], pending: { ...pendingReceipt(`command-extra-${index}`), conversationId: `extra-${index}` }
      }))
    }
    const send = vi.fn(async () => ({ status: 'accepted' as const, runId: 'run-test', disposition: 'created' as const }))
    const result = await runSubmission({
      draftStore: drafts, draftKey: 'other',
      prepare: async (_prompt, _attachments, commandId) => request(commandId),
      send, input: { prompt: 'keep me', attachments: [image('keep.png')] }
    })
    expect(result).toEqual({ status: 'refused', error: PENDING_CAPACITY_FULL })
    expect(send).not.toHaveBeenCalled()
    expect(drafts.getSnapshot().get('other')).toMatchObject({ input: 'keep me', attachments: [expect.objectContaining({ name: 'keep.png' })] })
    persistence.dispose()
  })

  it('does not let a late accepted read clear a newer receipt in the same draft', async () => {
    const drafts = store(new Map([['draft', { input: '', attachments: [], pending: pendingReceipt('command-old') }]]))
    const newer = { ...pendingReceipt('command-new'), prompt: 'newer original' }
    let release: () => void = () => undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const read = vi.fn(async () => {
      await gate
      return pageWithTurns([acceptedTurn('command-old')])
    })
    const reconciliation = reconcilePendingDrafts({ draftStore: drafts, read })
    drafts.update(current => updateComposerDraft(current, 'draft', draft => ({ ...draft, pending: newer })).drafts)
    release()
    await reconciliation
    expect(drafts.getSnapshot().get('draft')?.pending).toEqual(newer)
  })
})
