import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConversationSummary } from '@shared/conversation-api'
import { createConversationActions } from './app-conversation-actions'

const conversation = (overrides: Partial<ConversationSummary> = {}): ConversationSummary => ({
  id: 'conversation-1',
  cwd: '/repo',
  title: '徒步',
  revision: 2,
  turnCount: 1,
  ...overrides
})

const update = vi.fn()

beforeEach(() => {
  update.mockReset()
  vi.stubGlobal('window', { scry: { conversations: { update } } })
})

describe('conversation sidebar actions', () => {
  it('applies the acknowledged archive immediately and leaves the archived active view', async () => {
    const archived = conversation({ archivedAt: 10, revision: 3 })
    update.mockResolvedValue(archived)
    const applySummary = vi.fn()
    const onArchived = vi.fn(async () => undefined)
    const actions = createConversationActions({ applySummary, onArchived })

    await actions.archiveConversation(conversation())

    expect(update).toHaveBeenCalledWith('conversation-1', 2, { kind: 'archive', archived: true })
    expect(applySummary).toHaveBeenCalledWith(archived)
    expect(applySummary.mock.calls[0]![0]).toMatchObject({ id: 'conversation-1', archivedAt: expect.any(Number) })
    expect(onArchived).toHaveBeenCalledWith(archived)
    expect(applySummary.mock.invocationCallOrder[0]).toBeLessThan(onArchived.mock.invocationCallOrder[0])
  })

  it('does not leave a view when restoring an archived conversation', async () => {
    const restored = conversation({ revision: 4 })
    update.mockResolvedValue(restored)
    const applySummary = vi.fn()
    const onArchived = vi.fn()
    const actions = createConversationActions({ applySummary, onArchived })

    await actions.archiveConversation(conversation({ archivedAt: 10 }))

    expect(update).toHaveBeenCalledWith('conversation-1', 2, { kind: 'archive', archived: false })
    expect(applySummary).toHaveBeenCalledWith(restored)
    expect(applySummary.mock.calls[0]![0].archivedAt).toBeUndefined()
    expect(onArchived).not.toHaveBeenCalled()
  })

  it('rolls back the optimistic archive when the host rejects the write', async () => {
    update.mockRejectedValue(new Error('对话仍有运行或证据保存未收敛'))
    const applySummary = vi.fn()
    const onArchived = vi.fn()
    const actions = createConversationActions({ applySummary, onArchived })

    await expect(actions.archiveConversation(conversation())).rejects.toThrow('对话仍有运行')
    expect(applySummary).toHaveBeenCalledTimes(2)
    expect(applySummary.mock.calls[0]![0]).toMatchObject({ id: 'conversation-1', archivedAt: expect.any(Number) })
    expect(applySummary.mock.calls[1]![0]).toEqual(conversation())
    expect(onArchived).not.toHaveBeenCalled()
  })
})
