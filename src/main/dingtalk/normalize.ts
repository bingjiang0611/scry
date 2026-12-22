import type {
  DingTalkAttachment,
  DingTalkConversation,
  DingTalkConversationPage,
  DingTalkMessage,
  DingTalkMessagePage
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

function extensionFromUrl(value: string | undefined): string | undefined {
  if (!value) return undefined
  try {
    const match = /\.([A-Za-z0-9]{1,8})$/.exec(new URL(value).pathname)
    return match ? match[1]!.toLowerCase() : undefined
  } catch {
    return undefined
  }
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

function attachmentTypeOf(record: Record<string, unknown>, fallbackType: string | undefined): string | undefined {
  const explicit = textOf(pick(record, ['resourceType', 'msgType', 'messageType', 'attachmentType', 'kind']))
  if (explicit) return explicit
  const generic = textOf(record.type)
  if (generic && !/^(mediaId|resourceId)$/i.test(generic)) return generic
  return fallbackType
}

function normalizeAttachmentRecord(input: {
  record: Record<string, unknown>
  messageId: string
  index: number
  fallbackType?: string
  fallbackName?: string
}): DingTalkAttachment | null {
  const { record, messageId, index, fallbackType, fallbackName } = input
  const type = attachmentTypeOf(record, fallbackType)
  const mediaId = textOf(pick(record, ['mediaId', 'resourceId', 'downloadMediaId'])) ?? undefined
  const rawName = textOf(pick(record, ['fileName', 'name', 'title', 'fileTitle'])) ?? fallbackName
  const isImage = isImageType(type) || (!isFileType(type) && Boolean(rawName && /\.(png|jpe?g|gif|webp|bmp)$/i.test(rawName)))
  const size = numberOf(pick(record, ['fileSize', 'size', 'bytes']))
  if (isImage) {
    const fromUrl = extensionFromUrl(textOf(pick(record, ['url', 'downloadUrl', 'resourceUrl', 'fileUrl'])))
    const extension = fromUrl && /^(png|jpe?g|gif|webp|bmp)$/.test(fromUrl) ? fromUrl : 'png'
    const name = rawName || `图片${index + 1}.${extension}`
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

const DWS_MEDIA_PLACEHOLDER = /^\[[^\]]*消息\]\(mediaId=[^)]*\)(?:\s*注意[：:]\s*如需下载使用\s*dws chat message download-media\s*命令下载)?\s*$/

function messageText(record: Record<string, unknown>): string {
  const value = pick(record, ['text', 'content', 'msgContent', 'plainText', 'message'])
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (DWS_MEDIA_PLACEHOLDER.test(trimmed)) return ''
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
  const rawList = pick(record, ['attachments', 'mediaList', 'resources', 'resourceRefs', 'files'])
  if (Array.isArray(rawList)) {
    rawList.forEach((item, index) => {
      const itemRecord = recordOf(item)
      if (!itemRecord) return
      const normalized = normalizeAttachmentRecord({ record: itemRecord, messageId, index, fallbackType: msgType })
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
    const kind: DingTalkConversation['kind'] = ['1', 'single', 'direct', 'p2p', 'private'].includes(kindText) ? 'direct' : 'group'
    const lastMessage = pick(record, ['lastMessage', 'lastMsg', 'lastMessageSummary', 'preview', 'lastText', 'summary'])
    let preview = typeof lastMessage === 'string' ? lastMessage.trim() : textFromObject(lastMessage) ?? ''
    if (!preview) preview = textOf(pick(record, ['lastMessageText', 'lastContent'])) ?? ''
    const timeValue = pick(record, ['lastMessageTime', 'lastTime', 'gmtModified', 'updateTime', 'modifiedTime', 'lastMessageCreateTime', 'createTime'])
    const unread = numberOf(pick(record, ['unreadCount', 'unread', 'unreadNum', 'unreadMessageCount'])) ?? 0
    const mention = booleanOf(pick(record, ['mention', 'atMe', 'hasAtMe', 'atMeFlag'])) || (numberOf(pick(record, ['atMeCount', 'mentionCount'])) ?? 0) > 0
    items.push({ id, name, kind, preview, time: normalizeShortTime(timeValue, now), unread: Math.max(0, Math.trunc(unread)), mention })
  }
  if (rawItems.length > 0 && items.length === 0) throw new InvalidDwsOutput('会话列表没有可识别的会话')
  const container = envelope.container
  const nextCursorRaw = container ? pick(container, ['nextCursor', 'cursor']) : undefined
  const nextCursor = numberOf(nextCursorRaw)
  return { items, nextCursor: nextCursor !== undefined ? nextCursor : null }
}

export function normalizeMessageList(
  payload: unknown,
  input: { conversationId: string; currentUserId?: string; currentUserName?: string; currentUserOpenId?: string }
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
    const senderRecord = recordOf(record.sender)
    const senderName = textOf(pick(record, ['senderName', 'senderNick', 'sender', 'nick', 'creatorName'])) ??
      (senderRecord ? textOf(pick(senderRecord, ['name', 'nick', 'senderName'])) : undefined) ?? '未知发送人'
    const senderOpenId = textOf(pick(record, ['senderOpenDingTalkId', 'openDingTalkId'])) ??
      (senderRecord ? textOf(pick(senderRecord, ['senderOpenDingTalkId', 'openDingTalkId'])) : undefined) ?? ''
    const senderUserId = textOf(pick(record, ['senderUserId', 'userId'])) ??
      (senderRecord ? textOf(pick(senderRecord, ['senderUserId', 'userId'])) : undefined) ?? ''
    const senderIdValue = textOf(pick(record, ['senderId'])) ??
      (senderRecord ? textOf(pick(senderRecord, ['senderId', 'id'])) : undefined) ?? ''
    const senderId = senderOpenId || senderIdValue || senderUserId
    const atValue = pick(record, ['createTime', 'gmtCreate', 'sendTime', 'time', 'timestamp', 'createAt'])
    const mine = (senderOpenId !== '' && input.currentUserOpenId !== undefined && senderOpenId === input.currentUserOpenId) ||
      (senderUserId !== '' && input.currentUserId !== undefined && senderUserId === input.currentUserId) ||
      (senderIdValue !== '' && (
        (input.currentUserOpenId !== undefined && senderIdValue === input.currentUserOpenId) ||
        (input.currentUserId !== undefined && senderIdValue === input.currentUserId)
      )) ||
      (input.currentUserName !== undefined && senderName === input.currentUserName)
    items.push({
      id,
      conversationId: input.conversationId,
      senderId,
      senderName,
      at: normalizeDateTime(atValue),
      text: messageText(record),
      mine,
      attachments: normalizeMessageAttachments(record, id)
    })
  }
  if (rawItems.length > 0 && items.length === 0) throw new InvalidDwsOutput('消息列表没有可识别的消息')
  const container = envelope.container
  const hasMore = container ? booleanOf(pick(container, ['hasMore', 'has_more'])) : false
  return { items, hasMore }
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

export function normalizeSelfOpenDingTalkId(payload: unknown): string | undefined {
  const record = recordOf(payload)
  if (!record) return undefined
  const entries = Array.isArray(record.result)
    ? record.result
    : [record.result ?? record.data ?? record]
  for (const entry of entries) {
    const item = recordOf(entry)
    if (!item) continue
    const model = recordOf(item.orgEmployeeModel) ?? item
    const openDingTalkId = textOf(pick(model, ['openDingTalkId', 'openId']))
    if (openDingTalkId) return openDingTalkId
  }
  return undefined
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
