import { describe, expect, it } from 'vitest'
import {
  normalizeAuthStatus,
  normalizeConversationList,
  normalizeMessageList,
  normalizeProfileList,
  normalizeSelfOpenDingTalkId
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
      { id: 'cid-1', name: '发布群', kind: 'group', preview: '今晚发版', time: '10:32', unread: 3, mention: true },
      { id: 'cid-2', name: '张三', kind: 'direct', preview: '你好', time: '12-20', unread: 0, mention: false }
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

  it('maps dws sender fields and resource-backed image messages', () => {
    const page = normalizeMessageList({
      result: {
        messages: [
          {
            openMessageId: 'm1',
            sender: '喜胖',
            senderOpenDingTalkId: 'open-me',
            sendType: 'user',
            messageType: 'image',
            createTime: '2026-12-17 15:47:18',
            content: '[图片消息](mediaId=$iwEc) 注意：如需下载使用dws chat message download-media命令下载',
            resources: [{
              resourceId: '@lQDPJyIg',
              resourceIdType: 'mediaId',
              resourceType: 'image',
              url: 'http://example.com/lQDPJyIg_589_1280.jpg?x-oss-expires=1'
            }]
          },
          {
            openMessageId: 'm2',
            sender: '森启',
            senderOpenDingTalkId: 'open-other',
            messageType: 'text',
            createTime: '2026-12-17 15:48:00',
            content: '收到'
          }
        ],
        hasMore: false
      }
    }, {
      conversationId: 'cid-1',
      currentUserId: '383448',
      currentUserName: '鲍炳江',
      currentUserOpenId: 'open-me'
    })
    expect(page.items[0]).toMatchObject({ senderName: '喜胖', senderId: 'open-me', mine: true, text: '' })
    expect(page.items[0]!.attachments[0]).toMatchObject({
      kind: 'image',
      name: '图片1.jpg',
      mimeType: 'image/jpeg',
      mediaId: '@lQDPJyIg'
    })
    expect(page.items[1]).toMatchObject({ senderName: '森启', senderId: 'open-other', mine: false, text: '收到' })
  })

  it('keeps own-message detection when the open id is unavailable but sender userId is present', () => {
    const page = normalizeMessageList({
      messages: [{
        openMessageId: 'm1',
        sender: '喜胖',
        senderOpenDingTalkId: 'open-me',
        senderUserId: '383448',
        createTime: '2026-12-17 15:47:18',
        content: 'hi'
      }]
    }, { conversationId: 'cid-1', currentUserId: '383448', currentUserName: '鲍炳江' })
    expect(page.items[0]).toMatchObject({ senderName: '喜胖', senderId: 'open-me', mine: true })
  })

  it('maps direct chat resourceRefs image messages without a url', () => {
    const page = normalizeMessageList({
      complete: false,
      count: 1,
      hasMore: true,
      messages: [
        {
          conversationId: 'cid-direct',
          createTime: '2026-12-21 18:09:15',
          messageId: 'msg-direct-1',
          messageType: 'image',
          sender: '喜胖',
          text: '[图片消息](mediaId=$iwEd) 注意：如需下载使用dws chat message download-media命令下载',
          resourceRefs: [{
            resourceId: '$iwEd',
            type: 'mediaId',
            download: { ready: true, arguments: { 'resource-id': '$iwEd' } }
          }]
        }
      ]
    }, { conversationId: 'cid-direct' })
    expect(page.hasMore).toBe(true)
    expect(page.items[0]).toMatchObject({ senderName: '喜胖', text: '' })
    expect(page.items[0]!.attachments[0]).toMatchObject({
      kind: 'image',
      name: '图片1.png',
      mimeType: 'image/png',
      mediaId: '$iwEd'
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
    expect(normalizeSelfOpenDingTalkId({
      result: [{ orgEmployeeModel: { openDingTalkId: 'open-me', userId: '383448' } }],
      success: true
    })).toBe('open-me')
    expect(normalizeSelfOpenDingTalkId({ result: {} })).toBeUndefined()
  })
})
