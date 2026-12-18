import { describe, expect, it, vi } from 'vitest'
import type { ConversationApi, ConversationSummary } from '@shared/conversation-api'
import type { PreparedWorkspace, WorkspaceStartSelection } from '@shared/workspace-selection'
import { createComposerDraftStore, composerDraftKey, type ComposerDraftAttachment } from './composer-drafts'
import { DURABLE_WRITE_FAILED } from './composer-pending'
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
    expect(drafts.getSnapshot().get(key)?.pending).toBeUndefined()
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

  it('restores the draft to the conversation and does not resend when the send outcome is unknown', async () => {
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
    const draft = drafts.getSnapshot().get(conversationDraftKey(created))
    expect(draft?.pending).toBeUndefined()
    expect(draft?.input).toBe('design')
    expect(draft?.attachments).toEqual([attachment])
  })

  it('restores the draft on the conversation when rollback cannot prove the empty file is gone', async () => {
    const { api, drafts, created } = fixture({
      send: async () => ({ status: 'not_sent', reason: 'refused' }),
      discard: async () => false
    })
    const outcome = await runManagedFirstSend({
      api, draftStore: drafts, sourceDraftKey: sourceKey, cwd,
      target, prompt: 'design', attachments: [], draftAttachments: []
    })
    expect(outcome).toMatchObject({ status: 'unknown', conversation: created, reason: 'refused' })
    const draft = drafts.getSnapshot().get(conversationDraftKey(created))
    expect(draft?.pending).toBeUndefined()
    expect(draft?.input).toBe('design')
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
