import { describe, expect, it, vi } from 'vitest'
import type { ConversationApi, ConversationSummary } from '@shared/conversation-api'
import type { PreparedWorkspace, WorkspaceStartSelection } from '@shared/workspace-selection'
import {
  createComposerDraftStore, composerDraftKey, readComposerDrafts, writeComposerDrafts,
  MAX_PENDING_DRAFTS, type ComposerDraftAttachment, type ComposerPendingSubmission,
  type ComposerUnknownReceipt
} from './composer-drafts'
import { DURABLE_WRITE_FAILED, PENDING_CAPACITY_FULL, settlePendingSubmission } from './composer-pending'
import {
  conversationDraftKey, conversationModelKey, prepareWorkspaceWithReceipt, runManagedFirstSend
} from './managed-first-send'
import { workspaceCopy } from './constants/workspace-copy'

const cwd = '/workspace'
const sourceKey = composerDraftKey({ providerId: 'codex', cwd, sessionId: null })
const target = {
  providerId: 'codex' as const,
  model: { id: 'model-a' },
  effort: 'high',
  permissionMode: 'default' as const
}
const attachment: ComposerDraftAttachment = {
  id: 'attachment-1', previewUrl: 'data:image/png;base64,AA',
  kind: 'image', name: 'design.png', mimeType: 'image/png', dataBase64: 'AA'
}
const workspace: WorkspaceStartSelection = {
  operationId: 'f4826a0a-ef56-4309-8d70-e3cd76f0181c',
  intent: { repositoryId: 'a'.repeat(64), expectedRevision: 'b'.repeat(64), kind: 'current' }
}

function fixture(options: {
  send?: () => Promise<Awaited<ReturnType<ConversationApi['send']>>>
  create?: (cwd: string) => Promise<ConversationSummary>
  discard?: () => Promise<boolean>
  flush?: boolean
} = {}) {
  const created = { id: 'conversation-1', cwd, title: '', revision: 0, turnCount: 0 }
  const api = {
    create: vi.fn(async (targetCwd: string) => options.create ? options.create(targetCwd) : { ...created, cwd: targetCwd }),
    preview: vi.fn(async (conversationId: string, request: typeof target) => ({
      conversationId,
      revision: 0,
      target: { providerId: request.providerId, continuationKey: `continuation:${request.providerId}` },
      continuation: { kind: 'fresh' as const, missingItems: [] },
      missingItems: []
    })),
    send: vi.fn(options.send ?? (async () => ({ status: 'accepted' as const, runId: 'run-1', disposition: 'created' as const }))),
    discardEmpty: vi.fn(options.discard ?? (async () => true))
  } as unknown as Pick<ConversationApi, 'create' | 'preview' | 'send' | 'discardEmpty'>
  const drafts = createComposerDraftStore(new Map([[sourceKey, {
    input: '请发布一个设计稿', attachments: [attachment], workspace
  }]]))
  drafts.attachPersistence(() => options.flush !== false)
  return { api, drafts, created: { ...created } }
}

describe('runManagedFirstSend', () => {
  it('creates one managed conversation and sends the first turn with the selected controls', async () => {
    const { api, drafts, created } = fixture()
    const outcome = await runManagedFirstSend({
      api, draftStore: drafts, sourceDraftKey: sourceKey, cwd,
      target, prompt: 'design a page',
      attachments: [{ kind: 'image', name: 'design.png', mimeType: 'image/png', dataBase64: 'AA' }],
      draftAttachments: [attachment]
    })
    expect(outcome).toEqual({ status: 'sent', conversation: created })
    expect(api.create).toHaveBeenCalledExactlyOnceWith(cwd)
    expect(api.send).toHaveBeenCalledTimes(1)
    const request = (api.send as ReturnType<typeof vi.fn>).mock.calls[0][0]
    expect(request).toMatchObject({
      conversationId: created.id, providerId: 'codex', model: { id: 'model-a' }, effort: 'high',
      permissionMode: 'default', prompt: 'design a page', expectedRevision: 0,
      expectedContinuationKey: 'continuation:codex'
    })
    expect(request.attachments).toEqual([{ kind: 'image', name: 'design.png', mimeType: 'image/png', dataBase64: 'AA' }])
    expect(request.selectedItems).toEqual([])
    const key = conversationDraftKey(created)
    expect(drafts.getSnapshot().has(sourceKey)).toBe(false)
    expect(drafts.getSnapshot().get(key)?.pending?.phase).toBe('dispatched')
  })

  it('prepares the selected worktree cwd before creating the conversation there', async () => {
    const prepared: PreparedWorkspace = {
      operationId: workspace.operationId, repositoryId: workspace.intent.repositoryId,
      cwd: '/worktrees/feature', worktreeId: 'c'.repeat(24), branchRef: 'refs/heads/feature', head: 'd'.repeat(40)
    }
    const prepareWorkspace = vi.fn(async () => prepared)
    const { api, drafts } = fixture()
    const outcome = await runManagedFirstSend({
      api, draftStore: drafts, sourceDraftKey: sourceKey, cwd, workspace, prepareWorkspace,
      target, prompt: 'design', attachments: [], draftAttachments: []
    })
    expect(prepareWorkspace).toHaveBeenCalledExactlyOnceWith(workspace, cwd)
    expect(api.create).toHaveBeenCalledExactlyOnceWith('/worktrees/feature')
    expect(outcome).toMatchObject({ status: 'sent', preparedWorkspace: prepared, conversation: { cwd: '/worktrees/feature' } })
  })

  it('keeps the draft and never creates a conversation when workspace preparation fails', async () => {
    const { api, drafts } = fixture()
    const before = drafts.getSnapshot()
    const outcome = await runManagedFirstSend({
      api, draftStore: drafts, sourceDraftKey: sourceKey, cwd, workspace,
      prepareWorkspace: async () => { throw new Error('trust rejected') },
      target, prompt: 'design', attachments: [], draftAttachments: []
    })
    expect(outcome).toEqual({ status: 'not-prepared', reason: 'trust rejected' })
    expect(api.create).not.toHaveBeenCalled()
    expect(api.send).not.toHaveBeenCalled()
    expect(drafts.getSnapshot()).toBe(before)
  })

  it('discards the fresh conversation and keeps the draft when preview refuses the target', async () => {
    const { api, drafts } = fixture()
    ;(api.preview as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('profile not registered'))
    const before = drafts.getSnapshot()
    const outcome = await runManagedFirstSend({
      api, draftStore: drafts, sourceDraftKey: sourceKey, cwd,
      target, prompt: 'design', attachments: [], draftAttachments: []
    })
    expect(outcome).toEqual({ status: 'not-prepared', reason: 'profile not registered' })
    expect(api.discardEmpty).toHaveBeenCalledExactlyOnceWith('conversation-1')
    expect(api.send).not.toHaveBeenCalled()
    expect(drafts.getSnapshot()).toBe(before)
  })

  it('rolls the empty conversation back and restores the exact draft after a proven not_sent', async () => {
    const { api, drafts, created } = fixture({
      send: async () => ({ status: 'not_sent', reason: 'permission denied' })
    })
    const before = drafts.getSnapshot().get(sourceKey)
    const outcome = await runManagedFirstSend({
      api, draftStore: drafts, sourceDraftKey: sourceKey, cwd,
      target, prompt: 'design', attachments: [attachment], draftAttachments: [attachment]
    })
    expect(outcome).toEqual({ status: 'not-sent', reason: 'permission denied' })
    expect(api.discardEmpty).toHaveBeenCalledExactlyOnceWith(created.id)
    expect(drafts.getSnapshot().has(conversationDraftKey(created))).toBe(false)
    expect(drafts.getSnapshot().get(sourceKey)).toBe(before)
  })

  it('keeps the durable pending receipt and does not resend when the send outcome is unknown', async () => {
    const { api, drafts, created } = fixture({
      send: async () => { throw new Error('ipc disconnected') }
    })
    const outcome = await runManagedFirstSend({
      api, draftStore: drafts, sourceDraftKey: sourceKey, cwd,
      target, prompt: 'design', attachments: [attachment], draftAttachments: [attachment]
    })
    expect(outcome).toEqual({ status: 'unknown', conversation: created, reason: 'ipc disconnected' })
    expect(api.send).toHaveBeenCalledTimes(1)
    expect(api.discardEmpty).not.toHaveBeenCalled()
    expect(drafts.getSnapshot().has(sourceKey)).toBe(false)
    const pending = drafts.getSnapshot().get(conversationDraftKey(created))?.pending
    expect(pending).toMatchObject({ conversationId: created.id, prompt: 'design', phase: 'unknown' })
  })

  it('keeps a not_sent receipt on the conversation when rollback cannot prove the empty file is gone', async () => {
    const { api, drafts, created } = fixture({
      send: async () => ({ status: 'not_sent', reason: 'refused' }),
      discard: async () => false
    })
    const outcome = await runManagedFirstSend({
      api, draftStore: drafts, sourceDraftKey: sourceKey, cwd,
      target, prompt: 'design', attachments: [], draftAttachments: []
    })
    expect(outcome).toMatchObject({ status: 'unknown', conversation: created, reason: 'refused' })
    expect(drafts.getSnapshot().get(conversationDraftKey(created))?.pending?.notSent).toEqual({ reason: 'refused' })
  })

  it('refuses to send when the pending receipt cannot be made durable', async () => {
    const { api, drafts } = fixture({ flush: false })
    const before = drafts.getSnapshot()
    const outcome = await runManagedFirstSend({
      api, draftStore: drafts, sourceDraftKey: sourceKey, cwd,
      target, prompt: 'design', attachments: [], draftAttachments: []
    })
    expect(outcome).toEqual({ status: 'not-prepared', reason: DURABLE_WRITE_FAILED })
    expect(api.send).not.toHaveBeenCalled()
    expect(api.discardEmpty).toHaveBeenCalledExactlyOnceWith('conversation-1')
    expect(drafts.getSnapshot()).toBe(before)
  })
})


function pendingReceipt(commandId: string): ComposerPendingSubmission {
  return {
    commandId, conversationId: `conversation-${commandId}`, prompt: `question ${commandId}`, attachments: [],
    target: { providerId: 'codex', permissionMode: 'default' }, selectedItems: [], expectedRevision: 0,
    expectedContinuationKey: 'continuation:codex', phase: 'unknown', submittedAt: 1
  }
}

describe('runManagedFirstSend: durable receipts', () => {
  it('keeps the dispatched receipt with its original images after startup acceptance', async () => {
    const storage = { data: undefined as string | undefined,
      setItem: (_key: string, value: string) => { storage.data = value },
      getItem: () => storage.data ?? null,
      removeItem: () => { storage.data = undefined } }
    const { api, drafts, created } = fixture()
    drafts.attachPersistence(() => writeComposerDrafts(storage, drafts.getSnapshot()))
    const outcome = await runManagedFirstSend({
      api, draftStore: drafts, sourceDraftKey: sourceKey, cwd,
      target, prompt: 'design a page', attachments: [{ kind: 'image', name: 'design.png', mimeType: 'image/png', dataBase64: 'AA' }],
      draftAttachments: [attachment]
    })
    expect(outcome).toEqual({ status: 'sent', conversation: created })
    const key = conversationDraftKey(created)
    const pending = readComposerDrafts(storage).get(key)?.pending
    expect(pending).toMatchObject({
      conversationId: created.id, prompt: 'design a page', phase: 'dispatched'
    })
    expect(pending?.attachments).toEqual([expect.objectContaining({ name: 'design.png', dataBase64: 'AA' })])
    const resolution = settlePendingSubmission({ draftStore: drafts, draftKey: key, commandId: pending!.commandId,
      turns: [{ commandId: pending!.commandId, delivery: { status: 'unknown', reason: 'host_restarted' } }] as never })
    expect(resolution).toEqual({ kind: 'unknown', reason: 'host_restarted' })
    const restored = drafts.getSnapshot().get(key)
    expect(restored?.input).toBe('')
    expect(restored?.attachments).toEqual([])
    expect(restored?.pending).toBeUndefined()
    expect(restored?.receipts).toEqual([expect.objectContaining({
      commandId: pending!.commandId, prompt: 'design a page', reason: 'host_restarted',
      attachments: [expect.objectContaining({ name: 'design.png', dataBase64: 'AA' })]
    })])
  })

  it('refuses to dispatch when eight history receipts fill unresolved capacity and preserves every receipt and draft', async () => {
    const { api, drafts } = fixture()
    const receipts: ComposerUnknownReceipt[] = Array.from({ length: MAX_PENDING_DRAFTS }, (_, index) => ({
      commandId: `command-old-${index}`, conversationId: `conversation-old-${index}`, prompt: `old-${index}`,
      attachments: [], reason: 'host_restarted', submittedAt: index + 1
    }))
    drafts.update(current => new Map([...current, ['history', { input: '', attachments: [], receipts }]]))
    const before = drafts.getSnapshot()
    const outcome = await runManagedFirstSend({
      api, draftStore: drafts, sourceDraftKey: sourceKey, cwd,
      target, prompt: 'design a page',
      attachments: [{ kind: 'image', name: 'design.png', mimeType: 'image/png', dataBase64: 'AA' }],
      draftAttachments: [attachment]
    })
    expect(outcome).toEqual({ status: 'not-prepared', reason: PENDING_CAPACITY_FULL })
    expect(api.create).not.toHaveBeenCalled()
    expect(api.send).not.toHaveBeenCalled()
    expect(drafts.getSnapshot()).toBe(before)
    expect(drafts.getSnapshot().get('history')?.receipts?.map(receipt => receipt.commandId))
      .toEqual(receipts.map(receipt => receipt.commandId))
    expect(drafts.getSnapshot().get(sourceKey)).toMatchObject({ input: '请发布一个设计稿', attachments: [attachment] })
  })

  it('refuses a ninth first send when eight pending receipts fill capacity and keeps the oldest', async () => {
    const { api, drafts } = fixture()
    drafts.update(current => {
      const next = new Map(current)
      for (let index = 0; index < 8; index += 1) {
        const pending = pendingReceipt(`command-${index}`)
        next.set(`pending-${index}`, { input: '', attachments: [], pending })
      }
      return next
    })
    const before = drafts.getSnapshot()
    const outcome = await runManagedFirstSend({
      api, draftStore: drafts, sourceDraftKey: sourceKey, cwd,
      target, prompt: 'ninth', attachments: [], draftAttachments: []
    })
    expect(outcome).toEqual({ status: 'not-prepared', reason: PENDING_CAPACITY_FULL })
    expect(api.create).not.toHaveBeenCalled()
    expect(api.send).not.toHaveBeenCalled()
    expect(drafts.getSnapshot()).toBe(before)
    expect(drafts.getSnapshot().has('pending-0')).toBe(true)
  })

  it('checks pending capacity after the preparation await so a concurrent receipt refuses the send', async () => {
    const { api, drafts, created } = fixture()
    drafts.update(current => {
      const next = new Map(current)
      for (let index = 0; index < 7; index += 1) {
        const pending = pendingReceipt(`command-${index}`)
        next.set(`pending-${index}`, { input: '', attachments: [], pending })
      }
      return next
    })
    const preview = api.preview as ReturnType<typeof vi.fn>
    preview.mockImplementationOnce(async (conversationId: string, request: typeof target) => {
      drafts.update(current => {
        const next = new Map(current)
        next.set('pending-7', { input: '', attachments: [], pending: pendingReceipt('command-7') })
        return next
      })
      return {
        conversationId, revision: 0,
        target: { providerId: request.providerId, continuationKey: `continuation:${request.providerId}` },
        continuation: { kind: 'fresh' as const, missingItems: [] }, missingItems: []
      }
    })
    const outcome = await runManagedFirstSend({
      api, draftStore: drafts, sourceDraftKey: sourceKey, cwd,
      target, prompt: 'ninth', attachments: [], draftAttachments: []
    })
    expect(outcome).toEqual({ status: 'not-prepared', reason: PENDING_CAPACITY_FULL })
    expect(api.send).not.toHaveBeenCalled()
    expect(api.discardEmpty).toHaveBeenCalledExactlyOnceWith(created.id)
    expect(drafts.getSnapshot().get(sourceKey)?.input).toBe('请发布一个设计稿')
    expect([...drafts.getSnapshot().values()].filter(draft => draft.pending)).toHaveLength(8)
  })

  it('preserves a newer source draft and other receipts when the durable write fails', async () => {
    const { api, drafts, created } = fixture()
    const newerDraft = { input: 'typed while saving', attachments: [] }
    const other = pendingReceipt('other-command')
    drafts.attachPersistence(() => {
      drafts.update(current => {
        const next = new Map(current)
        next.set(sourceKey, newerDraft)
        next.set('other', { input: '', attachments: [], pending: other })
        return next
      })
      return false
    })
    const outcome = await runManagedFirstSend({
      api, draftStore: drafts, sourceDraftKey: sourceKey, cwd,
      target, prompt: 'design', attachments: [], draftAttachments: []
    })
    expect(outcome).toEqual({ status: 'not-prepared', reason: DURABLE_WRITE_FAILED })
    expect(api.send).not.toHaveBeenCalled()
    expect(drafts.getSnapshot().get(sourceKey)).toEqual(newerDraft)
    expect(drafts.getSnapshot().get('other')?.pending).toEqual(other)
    expect(drafts.getSnapshot().has(conversationDraftKey(created))).toBe(false)
  })

  it('keeps text and images added to the source draft while preparation is in flight', async () => {
    const { api, drafts, created } = fixture()
    const later: ComposerDraftAttachment = {
      id: 'attachment-2', previewUrl: 'data:image/png;base64,BB',
      kind: 'image', name: 'later.png', mimeType: 'image/png', dataBase64: 'BB'
    }
    const preview = api.preview as ReturnType<typeof vi.fn>
    preview.mockImplementationOnce(async (conversationId: string, request: typeof target) => {
      drafts.update(current => new Map(current).set(sourceKey, {
        input: 'typed while preparing', attachments: [attachment, later]
      }))
      return {
        conversationId, revision: 0,
        target: { providerId: request.providerId, continuationKey: `continuation:${request.providerId}` },
        continuation: { kind: 'fresh' as const, missingItems: [] }, missingItems: []
      }
    })
    const outcome = await runManagedFirstSend({
      api, draftStore: drafts, sourceDraftKey: sourceKey, cwd,
      target, prompt: 'design a page', attachments: [{ kind: 'image', name: 'design.png', mimeType: 'image/png', dataBase64: 'AA' }],
      draftAttachments: [attachment]
    })
    expect(outcome).toEqual({ status: 'sent', conversation: created })
    const key = conversationDraftKey(created)
    expect(drafts.getSnapshot().get(sourceKey)).toEqual({
      input: 'typed while preparing', attachments: [later]
    })
    expect(drafts.getSnapshot().get(key)?.pending).toMatchObject({
      commandId: expect.any(String), prompt: 'design a page', phase: 'dispatched', attachments: [attachment]
    })
  })

  it('preserves a newer source draft during a proven not_sent rollback', async () => {
    const { api, drafts, created } = fixture({
      send: async () => {
        drafts.update(current => new Map(current).set(sourceKey, { input: 'next question', attachments: [] }))
        return { status: 'not_sent', reason: 'permission denied' }
      }
    })
    const outcome = await runManagedFirstSend({
      api, draftStore: drafts, sourceDraftKey: sourceKey, cwd,
      target, prompt: 'design', attachments: [attachment], draftAttachments: [attachment]
    })
    expect(outcome).toEqual({ status: 'not-sent', reason: 'permission denied' })
    expect(drafts.getSnapshot().get(sourceKey)?.input).toBe('next question')
    expect(drafts.getSnapshot().has(conversationDraftKey(created))).toBe(false)
  })

  it('keeps a draft edited while preview is in flight when preparation refuses', async () => {
    const { api, drafts } = fixture()
    const edited = { input: 'new text', attachments: [] }
    ;(api.preview as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      drafts.update(current => new Map(current).set(sourceKey, edited))
      throw new Error('profile not registered')
    })
    const outcome = await runManagedFirstSend({
      api, draftStore: drafts, sourceDraftKey: sourceKey, cwd,
      target, prompt: 'design', attachments: [], draftAttachments: []
    })
    expect(outcome).toEqual({ status: 'not-prepared', reason: 'profile not registered' })
    expect(drafts.getSnapshot().get(sourceKey)).toEqual(edited)
  })
})

describe('prepareWorkspaceWithReceipt', () => {
  const prepared: PreparedWorkspace = {
    operationId: workspace.operationId, repositoryId: workspace.intent.repositoryId,
    cwd: '/worktrees/existing', worktreeId: 'c'.repeat(24), branchRef: null, head: 'd'.repeat(40)
  }

  it('reuses a prepared workspace recorded before a lost reply', async () => {
    const api = {
      prepare: vi.fn(async () => { throw new Error('connection lost') }),
      inspectStart: vi.fn(async () => ({
        status: 'available' as const,
        data: { operation: { id: workspace.operationId, repositoryId: workspace.intent.repositoryId, action: 'prepareWorkspace', status: 'succeeded' },
          phase: 'prepared' as const, workspace: prepared }
      }))
    }
    await expect(prepareWorkspaceWithReceipt(cwd, workspace, api as never)).resolves.toEqual(prepared)
  })

  it('never treats an in-flight Git prepare as prepared', async () => {
    const api = {
      prepare: vi.fn(async () => { throw new Error('connection lost') }),
      inspectStart: vi.fn(async () => ({
        status: 'available' as const,
        data: { operation: { id: workspace.operationId, repositoryId: workspace.intent.repositoryId, action: 'prepareWorkspace', status: 'unknown' },
          phase: 'git_requested' as const }
      }))
    }
    await expect(prepareWorkspaceWithReceipt(cwd, workspace, api as never)).rejects.toThrow(workspaceCopy.unknown)
  })
})

describe('conversationModelKey', () => {
  it('matches useIntegrations provider-scoped session model keys for managed conversations', () => {
    const conv = { id: 'conversation-1', cwd }
    expect(conversationModelKey(conv, { providerId: 'claude' })).toBe(
      composerDraftKey({ providerId: 'claude', cwd, sessionId: 'conversation-1' })
    )
    expect(conversationModelKey(conv, { providerId: 'pi', agentProfileId: 'pi:first' })).toBe(
      composerDraftKey({ providerId: 'pi', agentProfileId: 'pi:first', cwd, sessionId: 'conversation-1' })
    )
    expect(conversationModelKey(conv, { providerId: 'claude' })).not.toBe(conversationDraftKey(conv))
  })
})
