import { describe, expect, it, vi } from 'vitest'
import { createToolGroupRegistry } from '../tool-group'
import { createDingTalkGroup, DINGTALK_GROUP, type DingTalkReadTools } from './dingtalk'
import { toolError } from './tool-result'

function fakeTools(overrides: Partial<DingTalkReadTools> = {}): DingTalkReadTools {
  return {
    recentConversations: vi.fn(async () => ({ ok: true as const, value: { items: [], nextCursor: null, window: { start: '', end: '' } } })),
    conversations: vi.fn(async () => ({
      ok: true as const,
      value: {
        items: [
          { id: 'c1', name: '发布群', kind: 'group' as const, preview: '今晚发版', time: '10:00', unread: true, mention: false },
          { id: 'c2', name: '张三', kind: 'direct' as const, preview: '你好', time: '09:00', unread: false, mention: false }
        ],
        nextCursor: null
      }
    })),
    messages: vi.fn(async () => ({
      ok: true as const,
      value: {
        items: [
          {
            id: 'm1', conversationId: 'c1', senderId: 'u1', senderName: '李四',
            at: '2026-12-22 10:00', text: 'hi', mine: false, attachments: []
          }
        ],
        hasMore: false,
        nextTime: null
      }
    })),
    downloadAttachment: vi.fn(async () => ({ ok: true as const, value: { path: '/data/dingtalk-media/a.pdf', size: 12 } })),
    ...overrides
  }
}

describe('dingtalk read tool group', () => {
  it('registers three read-only scry_ tools under a bounded group', () => {
    const registry = createToolGroupRegistry()
    registry.register(createDingTalkGroup('/data', fakeTools()))
    const group = registry.get(DINGTALK_GROUP)!
    expect(group.access).toBe('read')
    expect(group.tools.map((tool) => tool.name)).toEqual([
      'scry_dingtalk_search_conversations',
      'scry_dingtalk_read_messages',
      'scry_dingtalk_download_attachment'
    ])
    expect(group.tools.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true)
  })

  it('filters conversations and reports truncation', async () => {
    const tools = fakeTools()
    const group = createDingTalkGroup('/data', tools)
    const result = await group.handle({
      caller: { runId: 'r', sessionKey: 's', providerId: 'codex' } as never,
      group: DINGTALK_GROUP,
      tool: 'scry_dingtalk_search_conversations',
      args: { query: '发布', limit: 1 },
      seq: 1
    })
    const payload = JSON.parse(result.content[0]!.text)
    expect(payload).toMatchObject({ total: 1, truncated: false, conversations: [{ id: 'c1' }] })
    expect(tools.conversations).toHaveBeenCalledWith({ limit: 100 })
  })

  it('paginates and reports an incomplete scan instead of claiming truncation is false', async () => {
    const conversations = vi.fn()
      .mockResolvedValueOnce({
        ok: true as const,
        value: {
          items: [{ id: 'c1', name: '发布群', kind: 'group' as const, preview: '', time: '', unread: false, mention: false }],
          nextCursor: 2
        }
      })
      .mockResolvedValue({
        ok: true as const,
        value: {
          items: [{ id: 'c2', name: '发布二群', kind: 'group' as const, preview: '', time: '', unread: false, mention: false }],
          nextCursor: null
        }
      })
    const group = createDingTalkGroup('/data', fakeTools({ conversations }))
    const result = await group.handle({
      caller: {} as never, group: DINGTALK_GROUP, tool: 'scry_dingtalk_search_conversations',
      args: { query: '发布', limit: 1 }, seq: 1
    })
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ total: 2, truncated: true, conversations: [{ id: 'c1' }] })
    expect(conversations).toHaveBeenNthCalledWith(1, { limit: 100 })
    expect(conversations).toHaveBeenNthCalledWith(2, { limit: 100, cursor: 2 })
  })

  it('marks search results as degraded when recent activity fails but the name scan succeeds', async () => {
    const tools = fakeTools({
      recentConversations: vi.fn(async () => ({ ok: false as const, error: { code: 'timeout' as const, message: 'timed out' } })),
      conversations: vi.fn(async () => ({ ok: true as const, value: { items: [], nextCursor: null } }))
    })
    const group = createDingTalkGroup('/data', tools)
    const result = await group.handle({
      caller: {} as never, group: DINGTALK_GROUP, tool: 'scry_dingtalk_search_conversations',
      args: { query: '不存在' }, seq: 1
    })
    expect(result.isError).not.toBe(true)
    expect(JSON.parse(result.content[0]!.text)).toEqual({
      conversations: [], total: 0, truncated: true, recentUnavailable: true
    })
  })

  it('reports truncation when recent activity is paginated', async () => {
    const tools = fakeTools({
      recentConversations: vi.fn(async () => ({ ok: true as const, value: { items: [], nextCursor: 'next', window: { start: '', end: '' } } })),
      conversations: vi.fn(async () => ({ ok: true as const, value: { items: [], nextCursor: null } }))
    })
    const group = createDingTalkGroup('/data', tools)
    const result = await group.handle({
      caller: {} as never, group: DINGTALK_GROUP, tool: 'scry_dingtalk_search_conversations',
      args: { query: '不存在' }, seq: 1
    })
    expect(JSON.parse(result.content[0]!.text)).toEqual({
      conversations: [], total: 0, truncated: true, recentUnavailable: false
    })
  })

  it('reads messages and downloads attachments through the shared client contract', async () => {
    const tools = fakeTools()
    const group = createDingTalkGroup('/data', tools)
    const messages = await group.handle({
      caller: {} as never, group: DINGTALK_GROUP, tool: 'scry_dingtalk_read_messages',
      args: { conversationId: 'c1', kind: 'group', limit: 5 }, seq: 1
    })
    expect(JSON.parse(messages.content[0]!.text)).toMatchObject({ conversationId: 'c1', hasMore: false })
    expect(tools.messages).toHaveBeenCalledWith({ conversationId: 'c1', kind: 'group', limit: 5 })

    const downloaded = await group.handle({
      caller: {} as never, group: DINGTALK_GROUP, tool: 'scry_dingtalk_download_attachment',
      args: { conversationId: 'c1', messageId: 'm1', mediaId: 'md1', name: '方案.pdf', kind: 'file' }, seq: 2
    })
    expect(JSON.parse(downloaded.content[0]!.text)).toEqual({ path: '/data/dingtalk-media/a.pdf', size: 12 })
    expect(tools.downloadAttachment).toHaveBeenCalledWith({
      conversationId: 'c1', messageId: 'm1', mediaId: 'md1', name: '方案.pdf', kind: 'file'
    })
  })

  it('rejects invalid arguments and turns client failures into tool errors', async () => {
    const failing = fakeTools({
      conversations: vi.fn(async () => ({ ok: false as const, error: { code: 'unauthenticated' as const, message: 'not logged in' } }))
    })
    const group = createDingTalkGroup('/data', failing)
    const bad = await group.handle({
      caller: {} as never, group: DINGTALK_GROUP, tool: 'scry_dingtalk_read_messages', args: { conversationId: 'c1', kind: 'nope' }, seq: 1
    })
    expect(bad.isError).toBe(true)
    expect(JSON.parse(bad.content[0]!.text)).toMatchObject({ code: 'invalid_input' })

    const failed = await group.handle({
      caller: {} as never, group: DINGTALK_GROUP, tool: 'scry_dingtalk_search_conversations', args: {}, seq: 2
    })
    expect(JSON.parse(failed.content[0]!.text)).toEqual({ code: 'unauthenticated', message: 'not logged in' })
    expect(toolError('x', 'y').isError).toBe(true)
  })
})
