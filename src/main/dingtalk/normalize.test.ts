import { describe, expect, it } from 'vitest'
import {
  normalizeAuthStatus,
  normalizeConversationList,
  normalizeMessageHits,
  normalizeMessageList,
  normalizeMessageSearchResult,
  normalizeProfileList,
  normalizeRecentConversations,
  normalizeUnreadConversations
} from './normalize'

describe('dws output normalization', () => {
  it('maps conversations with short times, unread and mention flags', () => {
    const now = new Date(2026, 11, 22, 12, 0, 0)
    const page = normalizeConversationList({
      conversations: [
        {
          openConversationId: 'cid-1',
          title: '发布群',
          conversationType: 2,
          lastMessage: { text: '今晚发版' },
          lastMessageTime: new Date(2026, 11, 22, 10, 32).getTime(),
          unreadCount: 3,
          atMe: true
        },
        {
          conversationId: 'cid-2',
          name: '张三',
          conversationType: 1,
          preview: '你好',
          lastTime: new Date(2026, 11, 20, 9, 0).getTime()
        }
      ],
      nextCursor: '7'
    }, now)
    expect(page.nextCursor).toBe(7)
    expect(page.items).toEqual([
      { id: 'cid-1', name: '发布群', kind: 'group', preview: '今晚发版', time: '10:32', unread: true, mention: true },
      { id: 'cid-2', name: '张三', kind: 'direct', preview: '你好', time: '12-20', unread: false, mention: false }
    ])
  })

  it('rejects payloads without a conversation list instead of returning an empty page', () => {
    expect(() => normalizeConversationList({ ok: true })).toThrow('会话列表缺少数组字段')
    expect(() => normalizeConversationList({ conversations: [{ title: '无 ID' }] })).toThrow('会话列表没有可识别的会话')
  })

  it('maps text content, attachments and sender identity', () => {
    const page = normalizeMessageList({
      messages: [
        {
          openMessageId: 'm1',
          senderNick: '鲍炳江',
          senderId: 'u1',
          createTime: '2026-12-22 10:30:00',
          msgType: 'picture',
          mediaId: 'media-image-1',
          fileTitle: '截图.png'
        },
        {
          openMessageId: 'm2',
          senderNick: '李四',
          senderId: 'u2',
          createTime: new Date(2026, 11, 22, 10, 31).getTime(),
          msgType: 'file',
          content: JSON.stringify({ text: '请看附件' }),
          fileName: '方案.pdf',
          fileSize: 2048,
          fileType: 'pdf',
          mediaId: 'media-file-1'
        },
        {
          openMessageId: 'm3',
          senderName: '王五',
          createTime: 1766370600000,
          text: '普通文本',
          attachments: [{ type: 'image', mediaId: 'media-image-2', name: 'a.jpg', fileSize: 100 }]
        }
      ],
      hasMore: true
    }, { conversationId: 'cid-1', currentUserId: 'u1', currentUserName: '鲍炳江' })
    expect(page.hasMore).toBe(true)
    expect(page.items.map((item) => item.id)).toEqual(['m1', 'm2', 'm3'])
    expect(page.items[0]).toMatchObject({ senderName: '鲍炳江', mine: true, text: '' })
    expect(page.items[0]!.attachments[0]).toMatchObject({ kind: 'image', name: '截图.png', mediaId: 'media-image-1', mimeType: 'image/png' })
    expect(page.items[1]).toMatchObject({ senderName: '李四', mine: false, text: '请看附件' })
    expect(page.items[1]!.attachments[0]).toMatchObject({ kind: 'file', name: '方案.pdf', ext: 'PDF', size: 2048, mediaId: 'media-file-1' })
    expect(page.items[2]!.attachments[0]).toMatchObject({ kind: 'image', name: 'a.jpg', mimeType: 'image/jpeg' })
    const unknown = normalizeMessageList({
      messages: [{ openMessageId: 'm4', senderName: '甲', createTime: 1766370600000, attachments: [{ type: 'image', name: 'shot.heic', mediaId: 'media-heic' }] }]
    }, { conversationId: 'cid-1', currentUserId: 'u1', currentUserName: '甲' })
    expect(unknown.items[0]!.attachments[0]).toMatchObject({ kind: 'image', name: 'shot.heic', mimeType: '' })
  })

  it('maps quoted context, reactions and resourceRefs from projected messages', () => {
    const page = normalizeMessageList({
      messages: [
        {
          messageId: 'm1',
          sender: '仰淽',
          createTime: '2026-12-23 18:15:06',
          text: '@方选豪(轩豪) 这里',
          quotedMessage: { sender: '仰淽', content: '@4183004186 奥格ID：1434497', createTime: '2026-12-22 22:27:22' },
          reactions: { counts: [{ emoji: 'OK', count: 1 }] }
        },
        {
          messageId: 'm2',
          sender: 'Xiao | 如晓',
          createTime: '2026-12-23 19:15:15',
          messageType: 'image',
          text: '[图片消息](mediaId=abc)',
          resourceRefs: [{ resourceId: 'res-1', type: 'mediaId' }]
        }
      ],
      hasMore: true,
      nextPage: { time: '2026-12-23 18:15:06' }
    }, { conversationId: 'cid-1', currentUserName: '鲍炳江' })
    expect(page.hasMore).toBe(true)
    expect(page.nextTime).toBe('2026-12-23 18:15:06')
    expect(page.items[0]).toMatchObject({
      id: 'm1', senderName: '仰淽', mine: false,
      quoted: { senderName: '仰淽', at: '2026-12-22 22:27', text: '@4183004186 奥格ID：1434497' },
      reactions: [{ emoji: 'OK', count: 1 }]
    })
    expect(page.items[1]!.attachments[0]).toMatchObject({ kind: 'image', mediaId: 'res-1', name: '图片1.png' })
  })

  it('drops non-positive reaction counts and defaults missing counts to one', () => {
    const page = normalizeMessageList({
      messages: [{
        messageId: 'm1', sender: '甲', createTime: '2026-12-23 10:00:00', text: 'hi',
        reactions: { counts: [{ emoji: 'OK', count: 0 }, { emoji: '+1', count: -2 }, { emoji: 'heart' }, { emoji: 'smile', count: 3 }] }
      }]
    }, { conversationId: 'cid-1' })
    expect(page.items[0]?.reactions).toEqual([{ emoji: 'heart', count: 1 }, { emoji: 'smile', count: 3 }])
  })

  it('maps the raw message list shape with a string sender and senderOpenDingTalkId', () => {
    const page = normalizeMessageList({
      result: {
        messages: [
          {
            openMessageId: 'm1',
            content: '@唐敏 看一下',
            createTime: '2026-12-17 15:44:10',
            messageType: 'text',
            sendType: 'user',
            sender: '风洛',
            senderOpenDingTalkId: 'Dsend-1'
          },
          {
            openMessageId: 'm2',
            content: '我也看下',
            createTime: '2026-12-17 15:45:00',
            messageType: 'text',
            sendType: 'user',
            sender: '鲍炳江',
            senderOpenDingTalkId: 'Dself'
          }
        ],
        hasMore: false
      }
    }, { conversationId: 'cid-1', currentUserId: '383448', currentUserName: '鲍炳江' })
    expect(page.items[0]).toMatchObject({ senderName: '风洛', senderId: 'Dsend-1', mine: false, text: '@唐敏 看一下' })
    expect(page.items[1]).toMatchObject({ senderName: '鲍炳江', senderId: 'Dself', mine: true })
  })

  it('maps recent activity grouped payloads to conversation summaries', () => {
    const now = new Date(2026, 11, 23, 20, 0, 0)
    const page = normalizeRecentConversations({
      result: {
        conversationMessagesList: [
          {
            title: '发布群',
            singleChat: false,
            openConversationId: 'cid-1',
            messages: [
              { sender: '李四', content: '昨晚发版了', createTime: '2026-12-22 10:00:00' },
              { sender: '张三', content: '今晚\n发版', createTime: '2026-12-23 10:32:00' }
            ]
          },
          {
            title: '喜胖',
            singleChat: true,
            openConversationId: 'cid-2',
            messages: [{ sender: '喜胖', content: '看下数据', createTime: '2026-12-23 15:52:00' }]
          }
        ],
        hasMore: true,
        nextCursor: 'cursor-1'
      }
    }, now)
    expect(page.nextCursor).toBe('cursor-1')
    expect(page.items).toEqual([
      { id: 'cid-1', name: '发布群', kind: 'group', preview: '今晚 发版', lastSender: '张三', time: '10:32', unread: false, mention: false },
      { id: 'cid-2', name: '喜胖', kind: 'direct', preview: '看下数据', lastSender: '喜胖', time: '15:52', unread: false, mention: false }
    ])
    expect(() => normalizeRecentConversations({ result: {} })).toThrow('最近消息缺少会话分组')
  })

  it('maps unread conversations, mentions and message search results', () => {
    expect(normalizeUnreadConversations({
      conversations: [
        { conversationId: 'cid-1', name: '发布群' },
        { conversationId: 'cid-2' }
      ]
    })).toEqual([
      { id: 'cid-1', name: '发布群' },
      { id: 'cid-2', name: 'cid-2' }
    ])
    expect(() => normalizeUnreadConversations({})).toThrow('未读会话缺少列表')

    expect(normalizeMessageHits({
      messages: [
        {
          conversation: '效能小群',
          conversationId: 'cid-1',
          messageId: 'm1',
          sender: '片玉',
          text: '@鲍炳江 看一下',
          time: '2026-12-23 12:11:59',
          quotedMessage: { sender: '甲', content: '原文' }
        }
      ]
    })).toEqual([
      {
        conversationId: 'cid-1',
        conversationName: '效能小群',
        messageId: 'm1',
        senderName: '片玉',
        at: '2026-12-23 12:11',
        text: '@鲍炳江 看一下'
      }
    ])
    expect(() => normalizeMessageHits({})).toThrow('@我 消息缺少列表')

    expect(normalizeMessageSearchResult({
      result: {
        conversationMessagesList: [
          {
            title: '评价日常发布群',
            openConversationId: 'cid-9',
            messages: [
              { openMessageId: 'm2', sender: '发布通知', content: '#### 发布通知\n\n应用已发布', createTime: '2026-12-23 19:11:17' }
            ]
          }
        ],
        hasMore: true
      }
    })).toEqual({
      items: [
        {
          conversationId: 'cid-9',
          conversationName: '评价日常发布群',
          messageId: 'm2',
          senderName: '发布通知',
          at: '2026-12-23 19:11',
          text: '#### 发布通知 应用已发布'
        }
      ],
      hasMore: true
    })
  })

  it('reads pagination metadata from nested wrapper payloads', () => {
    const conversations = normalizeConversationList({
      data: { conversations: [{ openConversationId: 'cid-1', title: '发布群' }], nextCursor: 100 }
    })
    expect(conversations.nextCursor).toBe(100)
    const messages = normalizeMessageList({
      result: { messages: [{ openMessageId: 'm1', senderName: '甲', createTime: 1766370600000, text: 'hi' }], hasMore: true }
    }, { conversationId: 'cid-1' })
    expect(messages.hasMore).toBe(true)
  })

  it('reads auth status and profile list variants', () => {
    expect(normalizeAuthStatus({ authenticated: true, corp_name: '阿里巴巴', user_name: '鲍炳江', user_id: '383448' }))
      .toEqual({ authenticated: true, corpName: '阿里巴巴', userName: '鲍炳江', userId: '383448' })
    expect(normalizeAuthStatus({ authenticated: false, message: 'token 过期' }))
      .toEqual({ authenticated: false, message: 'token 过期' })
    expect(normalizeAuthStatus({ authenticated: 'false' })).toMatchObject({ authenticated: false })
    expect(normalizeAuthStatus({ authenticated: 'true' })).toMatchObject({ authenticated: true })
    expect(normalizeProfileList({ currentProfile: 'corp:1' })).toBe('corp:1')
    expect(normalizeProfileList({ profiles: [{ corpId: 'corp', userId: '1' }] })).toBe('corp:1')
    expect(normalizeProfileList({ profiles: [] })).toBeUndefined()
  })
})
