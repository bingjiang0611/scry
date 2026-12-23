import type {
  DingTalkAttachment,
  DingTalkConversation,
  DingTalkConversationPage,
  DingTalkMessage,
  DingTalkMessageHit,
  DingTalkMessagePage,
  DingTalkMessageSearchPage,
  DingTalkQuotedMessage,
  DingTalkReaction,
  DingTalkRecentConversationPage,
  DingTalkUnreadConversation
} from '../../shared/dingtalk'

export class InvalidDwsOutput extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidDwsOutput'
  }
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function pick(record: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    const value = record[key]
    if (value !== undefined && value !== null) return value
  }
  return undefined
}

function textOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

function numberOf(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function booleanOf(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value > 0
  if (typeof value === 'string') return /^(1|true|yes)$/i.test(value.trim())
  return false
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

function localDateTime(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function parseTime(value: unknown): Date | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value < 1e12 ? value * 1000 : value)
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (/^\d{10,13}$/.test(trimmed)) {
    const n = Number(trimmed)
    return new Date(n < 1e12 ? n * 1000 : n)
  }
  const normalized = trimmed.replace('T', ' ').replace(/\.\d+(Z|[+-]\d{2}:?\d{2})?$/, '')
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(normalized)) {
    const parsed = new Date(trimmed)
    return Number.isNaN(parsed.getTime()) ? undefined : parsed
  }
  const parsed = new Date(trimmed)
  return Number.isNaN(parsed.getTime()) ? undefined : parsed
}

export function normalizeDateTime(value: unknown): string {
  const date = parseTime(value)
  if (date) return localDateTime(date)
  const text = textOf(value)
  return text ? text.slice(0, 16) : ''
}

function normalizeShortTime(value: unknown, now: Date): string {
  const date = parseTime(value)
  if (!date) return textOf(value) ?? ''
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()
  return sameDay ? `${date.getHours()}:${pad(date.getMinutes())}` : `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

interface ListEnvelope {
  items: unknown[]
  container?: Record<string, unknown>
}

function unwrapResult(payload: unknown): unknown {
  let current = payload
  for (let depth = 0; depth < 3; depth += 1) {
    const record = recordOf(current)
    if (!record) return current
    const nested = recordOf(record.result) ?? recordOf(record.data)
    if (!nested) return current
    current = nested
  }
  return current
}

function listEnvelope(payload: unknown, keys: readonly string[]): ListEnvelope | null {
  if (Array.isArray(payload)) return { items: payload }
  const record = recordOf(payload)
  if (!record) return null
  for (const key of keys) {
    if (Array.isArray(record[key])) return { items: record[key] as unknown[], container: record }
  }
  const nested = recordOf(record.data) ?? recordOf(record.result)
  if (nested) return listEnvelope(nested, keys)
  return null
}

function groupedEnvelope(payload: unknown): { groups: unknown[]; container: Record<string, unknown> } | null {
  const record = recordOf(unwrapResult(payload))
  if (!record || !Array.isArray(record.conversationMessagesList)) return null
  return { groups: record.conversationMessagesList as unknown[], container: record }
}

function senderOf(record: Record<string, unknown>): { name?: string; id?: string } {
  const senderRecord = recordOf(record.sender)
  const name = textOf(pick(record, ['senderName', 'senderNick', 'nick', 'creatorName', 'sender'])) ??
    (senderRecord ? textOf(pick(senderRecord, ['name', 'nick', 'senderName'])) : undefined)
  const id = textOf(pick(record, ['senderId', 'senderOpenDingTalkId', 'openDingTalkId', 'senderUserId', 'userId'])) ??
    (senderRecord ? textOf(pick(senderRecord, ['senderId', 'senderOpenDingTalkId', 'openDingTalkId', 'userId', 'id'])) : undefined)
  return { ...(name ? { name } : {}), ...(id ? { id } : {}) }
}

function collapseText(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function isImageType(value: string | undefined): boolean {
  return Boolean(value && /picture|image|img/i.test(value))
}

function isFileType(value: string | undefined): boolean {
  return Boolean(value && /file|document|attachment/i.test(value))
}

function extensionOf(name: string): string {
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(name)
  return match ? match[1]!.toLowerCase() : ''
}

function imageMime(name: string): string {
  switch (extensionOf(name)) {
    case 'png': return 'image/png'
    case 'jpg':
    case 'jpeg': return 'image/jpeg'
    case 'gif': return 'image/gif'
    case 'webp': return 'image/webp'
    case 'bmp': return 'image/bmp'
    default: return ''
  }
}

function fileExtension(name: string, rawType: string | undefined): string {
  const fromName = extensionOf(name)
  if (fromName) return fromName.toUpperCase()
  const cleaned = (rawType ?? '').replace(/^\./, '').toLowerCase()
  return /^[a-z0-9]{1,8}$/.test(cleaned) ? cleaned.toUpperCase() : 'FILE'
}

function normalizeAttachmentRecord(input: {
  record: Record<string, unknown>
  messageId: string
  index: number
  fallbackType?: string
  fallbackName?: string
}): DingTalkAttachment | null {
  const { record, messageId, index, fallbackType, fallbackName } = input
  const type = textOf(pick(record, ['msgType', 'type', 'attachmentType', 'resourceType', 'kind'])) ?? fallbackType
  const mediaId = textOf(pick(record, ['mediaId', 'resourceId', 'downloadMediaId'])) ?? undefined
  const rawName = textOf(pick(record, ['fileName', 'name', 'title', 'fileTitle'])) ?? fallbackName
  const isImage = isImageType(type) || (!isFileType(type) && Boolean(rawName && /\.(png|jpe?g|gif|webp|bmp)$/i.test(rawName)))
  const size = numberOf(pick(record, ['fileSize', 'size', 'bytes']))
  if (isImage) {
    const name = rawName || `图片${index + 1}.png`
    return {
      kind: 'image',
      id: textOf(pick(record, ['id', 'attachmentId'])) ?? `${messageId}-image-${index}`,
      name,
      mimeType: imageMime(name),
      ...(mediaId ? { mediaId } : {}),
      ...(size !== undefined ? { size } : {})
    }
  }
  if (isFileType(type) || rawName || mediaId) {
    const name = rawName || `文件${index + 1}`
    return {
      kind: 'file',
      id: textOf(pick(record, ['id', 'attachmentId'])) ?? `${messageId}-file-${index}`,
      name,
      ext: fileExtension(name, textOf(pick(record, ['fileType', 'extension', 'ext']))),
      ...(mediaId ? { mediaId } : {}),
      ...(size !== undefined ? { size } : {})
    }
  }
  return null
}

function messageText(record: Record<string, unknown>): string {
  const value = pick(record, ['text', 'content', 'msgContent', 'plainText', 'message'])
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        const extracted = textFromObject(parsed)
        if (extracted !== undefined) return extracted
      } catch {
        // Not JSON; use the raw text.
      }
    }
    return value
  }
  return textFromObject(value) ?? ''
}

function textFromObject(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  const record = recordOf(value)
  if (record) {
    const direct = textOf(pick(record, ['text', 'content', 'title', 'summary']))
    if (direct !== undefined) return direct
    const parts = Array.isArray(record.parts) ? record.parts : Array.isArray(record.texts) ? record.texts : undefined
    if (parts) {
      const joined = parts.map((part) => textFromObject(part) ?? '').filter(Boolean).join('')
      if (joined) return joined
    }
    const nested = recordOf(record.text) ?? recordOf(record.content)
    if (nested) return textFromObject(nested)
  }
  if (Array.isArray(value)) {
    return value.map((item) => textFromObject(item) ?? '').filter(Boolean).join('') || undefined
  }
  return undefined
}

function normalizeMessageAttachments(record: Record<string, unknown>, messageId: string): DingTalkAttachment[] {
  const attachments: DingTalkAttachment[] = []
  const msgType = textOf(pick(record, ['msgType', 'messageType', 'type']))
  const rawList = pick(record, ['attachments', 'mediaList', 'resources', 'files'])
  if (Array.isArray(rawList)) {
    rawList.forEach((item, index) => {
      const itemRecord = recordOf(item)
      if (!itemRecord) return
      const normalized = normalizeAttachmentRecord({ record: itemRecord, messageId, index, fallbackType: msgType })
      if (normalized) attachments.push(normalized)
    })
    if (attachments.length > 0) return attachments
  }
  const refs = pick(record, ['resourceRefs'])
  if (Array.isArray(refs)) {
    refs.forEach((item, index) => {
      const itemRecord = recordOf(item)
      if (!itemRecord) return
      const normalized = normalizeAttachmentRecord({
        record: { ...itemRecord, type: msgType ?? itemRecord.type },
        messageId,
        index,
        fallbackType: msgType
      })
      if (normalized) attachments.push(normalized)
    })
    if (attachments.length > 0) return attachments
  }
  const topLevel = normalizeAttachmentRecord({
    record,
    messageId,
    index: 0,
    ...(msgType ? { fallbackType: msgType } : {}),
    ...(textOf(pick(record, ['fileName', 'fileTitle'])) ? { fallbackName: textOf(pick(record, ['fileName', 'fileTitle'])) } : {})
  })
  if (topLevel) attachments.push(topLevel)
  return attachments
}

export function normalizeConversationList(payload: unknown, now: Date = new Date()): DingTalkConversationPage {
  const envelope = listEnvelope(payload, ['conversations', 'items', 'list', 'data'])
  if (!envelope) throw new InvalidDwsOutput('会话列表缺少数组字段')
  const rawItems = envelope.items
  const items: DingTalkConversation[] = []
  for (const raw of rawItems) {
    const record = recordOf(raw)
    if (!record) continue
    const id = textOf(pick(record, ['openConversationId', 'conversationId', 'cid', 'id']))
    if (!id) continue
    const name = textOf(pick(record, ['title', 'name', 'conversationName', 'nick', 'nickname', 'displayName'])) ?? id
    const rawKind = pick(record, ['conversationType', 'type', 'conversationKind', 'kind'])
    const kindText = typeof rawKind === 'number' ? String(rawKind) : (textOf(rawKind) ?? '').toLowerCase()
    const kind: DingTalkConversation['kind'] = kindText === ''
      ? undefined
      : (['1', 'single', 'direct', 'p2p', 'private'].includes(kindText) ? 'direct' : 'group')
    const lastMessage = pick(record, ['lastMessage', 'lastMsg', 'lastMessageSummary', 'preview', 'lastText', 'summary'])
    let preview = typeof lastMessage === 'string' ? lastMessage.trim() : textFromObject(lastMessage) ?? ''
    if (!preview) preview = textOf(pick(record, ['lastMessageText', 'lastContent'])) ?? ''
    const timeValue = pick(record, ['lastMessageTime', 'lastTime', 'gmtModified', 'updateTime', 'modifiedTime', 'lastMessageCreateTime', 'createTime'])
    const unreadCount = numberOf(pick(record, ['unreadCount', 'unread', 'unreadNum', 'unreadMessageCount'])) ?? 0
    const unread = booleanOf(pick(record, ['unread'])) || unreadCount > 0
    const mention = booleanOf(pick(record, ['mention', 'atMe', 'hasAtMe', 'atMeFlag'])) ||
      booleanOf(pick(record, ['atMe'])) ||
      (numberOf(pick(record, ['atMeCount', 'mentionCount'])) ?? 0) > 0
    items.push({ id, name, ...(kind ? { kind } : {}), preview, time: normalizeShortTime(timeValue, now), unread, mention })
  }
  if (rawItems.length > 0 && items.length === 0) throw new InvalidDwsOutput('会话列表没有可识别的会话')
  const container = envelope.container
  const nextCursorRaw = container ? pick(container, ['nextCursor', 'cursor']) : undefined
  const nextCursor = numberOf(nextCursorRaw)
  return { items, nextCursor: nextCursor !== undefined ? nextCursor : null }
}

export function normalizeRecentConversations(
  payload: unknown,
  now: Date = new Date()
): Omit<DingTalkRecentConversationPage, 'window'> {
  const envelope = groupedEnvelope(payload)
  if (!envelope) throw new InvalidDwsOutput('最近消息缺少会话分组')
  const items: DingTalkConversation[] = []
  for (const raw of envelope.groups) {
    const group = recordOf(raw)
    if (!group) continue
    const id = textOf(pick(group, ['openConversationId', 'conversationId', 'id']))
    if (!id) continue
    const name = textOf(pick(group, ['title', 'conversationName', 'name'])) ?? id
    const single = group.singleChat
    const kind: DingTalkConversation['kind'] = typeof single === 'boolean' ? (single ? 'direct' : 'group') : undefined
    const rawMessages = Array.isArray(group.messages) ? group.messages : []
    let latest: Record<string, unknown> | undefined
    let latestTime = -Infinity
    for (const rawMessage of rawMessages) {
      const message = recordOf(rawMessage)
      if (!message) continue
      const parsed = parseTime(pick(message, ['createTime', 'gmtCreate', 'sendTime', 'time', 'timestamp', 'createAt']))
      const at = parsed?.getTime() ?? -Infinity
      if (!latest || at > latestTime) {
        latest = message
        latestTime = at
      }
    }
    const sender = latest ? senderOf(latest) : {}
    const preview = latest ? collapseText(messageText(latest)) : ''
    const timeValue = latest ? pick(latest, ['createTime', 'gmtCreate', 'sendTime', 'time', 'timestamp', 'createAt']) : undefined
    items.push({
      id,
      name,
      ...(kind ? { kind } : {}),
      preview,
      ...(sender.name ? { lastSender: sender.name } : {}),
      time: normalizeShortTime(timeValue, now),
      unread: false,
      mention: false
    })
  }
  if (envelope.groups.length > 0 && items.length === 0) throw new InvalidDwsOutput('最近消息没有可识别的会话')
  const nextCursor = booleanOf(envelope.container.hasMore) ? textOf(envelope.container.nextCursor) ?? null : null
  return { items, nextCursor }
}

export function normalizeUnreadConversations(payload: unknown): DingTalkUnreadConversation[] {
  const envelope = listEnvelope(unwrapResult(payload), ['conversations', 'items', 'list'])
  if (!envelope) throw new InvalidDwsOutput('未读会话缺少列表')
  const items: DingTalkUnreadConversation[] = []
  for (const raw of envelope.items) {
    const record = recordOf(raw)
    if (!record) continue
    const id = textOf(pick(record, ['conversationId', 'openConversationId', 'id']))
    if (!id) continue
    items.push({ id, name: textOf(pick(record, ['name', 'conversationName', 'title'])) ?? id })
  }
  return items
}

export function normalizeMessageHits(payload: unknown): DingTalkMessageHit[] {
  const envelope = listEnvelope(unwrapResult(payload), ['messages', 'items', 'list'])
  if (!envelope) throw new InvalidDwsOutput('@我 消息缺少列表')
  const items: DingTalkMessageHit[] = []
  for (const raw of envelope.items) {
    const record = recordOf(raw)
    if (!record) continue
    const conversationId = textOf(pick(record, ['conversationId', 'openConversationId'])) ?? ''
    const conversationName = textOf(pick(record, ['conversation', 'conversationName', 'title'])) ?? conversationId
    const messageId = textOf(pick(record, ['messageId', 'openMessageId', 'msgId', 'id']))
    if (!messageId) continue
    const sender = senderOf(record)
    items.push({
      conversationId,
      conversationName,
      messageId,
      senderName: sender.name ?? '未知发送人',
      at: normalizeDateTime(pick(record, ['time', 'createTime', 'sendTime', 'gmtCreate'])),
      text: collapseText(messageText(record))
    })
  }
  return items
}

export function normalizeMessageSearchResult(payload: unknown, maxItems = 50): DingTalkMessageSearchPage {
  const envelope = groupedEnvelope(payload)
  if (!envelope) throw new InvalidDwsOutput('消息搜索缺少会话分组')
  const items: DingTalkMessageHit[] = []
  for (const rawGroup of envelope.groups) {
    const group = recordOf(rawGroup)
    if (!group) continue
    const conversationId = textOf(pick(group, ['openConversationId', 'conversationId'])) ?? ''
    const conversationName = textOf(pick(group, ['title', 'conversationName'])) ?? conversationId
    const rawMessages = Array.isArray(group.messages) ? group.messages : []
    for (const rawMessage of rawMessages) {
      if (items.length >= maxItems) break
      const record = recordOf(rawMessage)
      if (!record) continue
      const messageId = textOf(pick(record, ['openMessageId', 'messageId', 'msgId', 'id']))
      if (!messageId) continue
      const sender = senderOf(record)
      items.push({
        conversationId,
        conversationName,
        messageId,
        senderName: sender.name ?? '未知发送人',
        at: normalizeDateTime(pick(record, ['createTime', 'sendTime', 'time'])),
        text: collapseText(messageText(record))
      })
    }
  }
  return { items, hasMore: booleanOf(envelope.container.hasMore) }
}

function normalizeQuotedMessage(record: Record<string, unknown>): DingTalkQuotedMessage | undefined {
  const quoted = recordOf(pick(record, ['quotedMessage', 'quoted']))
  if (!quoted) return undefined
  const sender = senderOf(quoted)
  const text = messageText(quoted)
  if (!sender.name && !text) return undefined
  return {
    senderName: sender.name ?? '未知发送人',
    at: normalizeDateTime(pick(quoted, ['createTime', 'sendTime', 'time', 'gmtCreate'])),
    text
  }
}

function normalizeReactions(record: Record<string, unknown>): DingTalkReaction[] {
  const raw = pick(record, ['reactions', 'reaction'])
  if (Array.isArray(raw)) {
    return raw.flatMap((item) => {
      const entry = recordOf(item)
      if (!entry) return []
      const emoji = textOf(pick(entry, ['emoji', 'name', 'text', 'code']))
      const count = numberOf(pick(entry, ['count', 'total']))
      return emoji ? [{ emoji, count: count && count > 0 ? Math.trunc(count) : 1 }] : []
    })
  }
  const container = recordOf(raw)
  const counts = container && Array.isArray(container.counts) ? container.counts : []
  return counts.flatMap((item) => {
    const entry = recordOf(item)
    if (!entry) return []
    const emoji = textOf(pick(entry, ['emoji', 'name', 'text', 'code']))
    const count = numberOf(pick(entry, ['count', 'total']))
    return emoji ? [{ emoji, count: count && count > 0 ? Math.trunc(count) : 1 }] : []
  })
}

export function normalizeMessageList(
  payload: unknown,
  input: { conversationId: string; currentUserId?: string; currentUserName?: string }
): DingTalkMessagePage {
  const envelope = listEnvelope(payload, ['messages', 'items', 'list', 'data'])
  if (!envelope) throw new InvalidDwsOutput('消息列表缺少数组字段')
  const rawItems = envelope.items
  const items: DingTalkMessage[] = []
  for (const raw of rawItems) {
    const record = recordOf(raw)
    if (!record) continue
    const id = textOf(pick(record, ['openMessageId', 'messageId', 'msgId', 'id']))
    if (!id) continue
    const sender = senderOf(record)
    const senderName = sender.name ?? '未知发送人'
    const senderId = sender.id ?? ''
    const atValue = pick(record, ['createTime', 'gmtCreate', 'sendTime', 'time', 'timestamp', 'createAt'])
    const mine = (input.currentUserId !== undefined && senderId !== '' && senderId === input.currentUserId) ||
      (input.currentUserName !== undefined && senderName === input.currentUserName)
    const quoted = normalizeQuotedMessage(record)
    const reactions = normalizeReactions(record)
    items.push({
      id,
      conversationId: input.conversationId,
      senderId,
      senderName,
      at: normalizeDateTime(atValue),
      text: messageText(record),
      mine,
      attachments: normalizeMessageAttachments(record, id),
      ...(quoted ? { quoted } : {}),
      ...(reactions.length > 0 ? { reactions } : {})
    })
  }
  if (rawItems.length > 0 && items.length === 0) throw new InvalidDwsOutput('消息列表没有可识别的消息')
  const container = envelope.container
  const hasMore = container ? booleanOf(pick(container, ['hasMore', 'has_more'])) : false
  const nextPage = container ? recordOf(container.nextPage) : undefined
  const nextTime = nextPage ? textOf(pick(nextPage, ['time'])) ?? null : null
  return { items, hasMore, nextTime }
}

export interface NormalizedAuthStatus {
  authenticated: boolean
  corpName?: string
  userName?: string
  userId?: string
  message?: string
}

export function normalizeAuthStatus(payload: unknown): NormalizedAuthStatus {
  const record = recordOf(payload)
  if (!record) throw new InvalidDwsOutput('auth status 输出不是对象')
  const authenticated = booleanOf(record.authenticated)
  if (authenticated) {
    return {
      authenticated: true,
      corpName: textOf(record.corp_name) ?? textOf(record.corpName) ?? '',
      userName: textOf(record.user_name) ?? textOf(record.userName) ?? '',
      userId: textOf(record.user_id) ?? textOf(record.userId) ?? ''
    }
  }
  return { authenticated: false, message: textOf(record.message) ?? '钉钉未登录' }
}

export function normalizeProfileList(payload: unknown): string | undefined {
  const record = recordOf(payload)
  if (!record) return undefined
  const current = textOf(record.currentProfile)
  if (current) return current
  const profiles = Array.isArray(record.profiles) ? record.profiles : []
  for (const item of profiles) {
    const profile = recordOf(item)
    if (!profile) continue
    const name = textOf(profile.profile) ?? (textOf(profile.corpId) && textOf(profile.userId) ? `${textOf(profile.corpId)}:${textOf(profile.userId)}` : undefined)
    if (name) return name
  }
  return undefined
}
