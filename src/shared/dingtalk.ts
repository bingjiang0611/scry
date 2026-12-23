export type DingTalkErrorCode =
  | 'not_configured'
  | 'dws_missing'
  | 'profile_missing'
  | 'unauthenticated'
  | 'enterprise_unauthorized'
  | 'timeout'
  | 'command_failed'
  | 'invalid_output'
  | 'invalid_input'
  | 'too_large'
  | 'download_failed'

export interface DingTalkError {
  code: DingTalkErrorCode
  message: string
}

export type DingTalkResult<T> = { ok: true; value: T } | { ok: false; error: DingTalkError }

export type DingTalkStatus =
  | { state: 'ready'; profile: string; corpName: string; userName: string; userId: string; agentRead: boolean }
  | { state: 'unauthenticated'; profile: string; message: string }
  | { state: 'profile_missing'; message: string }
  | { state: 'dws_missing'; message: string }
  | { state: 'error'; message: string }

export interface DingTalkConversation {
  id: string
  name: string
  kind?: 'group' | 'direct'
  preview: string
  lastSender?: string
  time: string
  unread: boolean
  mention: boolean
}

export interface DingTalkConversationPage {
  items: DingTalkConversation[]
  nextCursor: number | null
}

export interface DingTalkRecentWindow {
  start: string
  end: string
}

export interface DingTalkRecentConversationPage {
  items: DingTalkConversation[]
  nextCursor: string | null
  window: DingTalkRecentWindow
}

export interface DingTalkUnreadConversation {
  id: string
  name: string
}

export interface DingTalkMessageHit {
  conversationId: string
  conversationName: string
  messageId: string
  senderName: string
  at: string
  text: string
}

export interface DingTalkMessageSearchPage {
  items: DingTalkMessageHit[]
  hasMore: boolean
}

export interface DingTalkConversationSearchPage {
  items: DingTalkUnreadConversation[]
  truncated: boolean
}

interface DingTalkAttachmentBase {
  id: string
  name: string
  mediaId?: string
  size?: number
}

export interface DingTalkImageAttachment extends DingTalkAttachmentBase {
  kind: 'image'
  mimeType: string
  width?: number
  height?: number
}

export interface DingTalkFileAttachment extends DingTalkAttachmentBase {
  kind: 'file'
  ext: string
}

export type DingTalkAttachment = DingTalkImageAttachment | DingTalkFileAttachment

export interface DingTalkQuotedMessage {
  senderName: string
  at: string
  text: string
}

export interface DingTalkReaction {
  emoji: string
  count: number
}

export interface DingTalkMessage {
  id: string
  conversationId: string
  senderId: string
  senderName: string
  at: string
  text: string
  mine: boolean
  attachments: DingTalkAttachment[]
  quoted?: DingTalkQuotedMessage
  reactions?: DingTalkReaction[]
}

export interface DingTalkMessagePage {
  items: DingTalkMessage[]
  hasMore: boolean
  nextTime: string | null
}

export interface DingTalkQuoteImage {
  attachmentId: string
  name: string
  mimeType: string
  dataBase64: string
  size: number
  width?: number
  height?: number
}

export interface DingTalkQuoteFailure {
  name: string
  message: string
}

export interface DingTalkQuote {
  text: string
  images: DingTalkQuoteImage[]
  failures: DingTalkQuoteFailure[]
}

export interface DingTalkQuoteMessageInput {
  id: string
  senderName: string
  at: string
  text: string
  attachments: DingTalkAttachment[]
}

export interface DingTalkQuoteRequest {
  conversationId: string
  conversationName: string
  messages: DingTalkQuoteMessageInput[]
}

export interface DingTalkImageRequest {
  conversationId: string
  messageId: string
  mediaId: string
  name: string
}

export interface DingTalkImagePreview {
  dataUrl: string
}

export interface DingTalkAttachmentRequest {
  conversationId: string
  messageId: string
  mediaId: string
  name: string
  kind: 'image' | 'file'
}

export interface DingTalkDownloadedAttachment {
  path: string
  size: number
}

export interface DingTalkApi {
  status: () => Promise<DingTalkStatus>
  setAgentRead: (enabled: boolean) => Promise<DingTalkResult<{ agentRead: boolean }>>
  conversations: (input?: { cursor?: number; limit?: number }) => Promise<DingTalkResult<DingTalkConversationPage>>
  recentConversations: (input?: { cursor?: string; limit?: number; start?: string; end?: string }) => Promise<DingTalkResult<DingTalkRecentConversationPage>>
  unreadConversations: (input?: { count?: number }) => Promise<DingTalkResult<{ items: DingTalkUnreadConversation[] }>>
  mentions: (input?: { days?: number; limit?: number }) => Promise<DingTalkResult<{ items: DingTalkMessageHit[] }>>
  searchConversations: (input: { query: string; limit?: number }) => Promise<DingTalkResult<DingTalkConversationSearchPage>>
  searchMessages: (input: { query: string; days?: number; limit?: number }) => Promise<DingTalkResult<DingTalkMessageSearchPage>>
  messages: (input: { conversationId: string; kind?: 'group' | 'direct'; limit?: number; before?: string }) => Promise<DingTalkResult<DingTalkMessagePage>>
  image: (input: DingTalkImageRequest) => Promise<DingTalkResult<DingTalkImagePreview>>
  downloadAttachment: (input: DingTalkAttachmentRequest) => Promise<DingTalkResult<DingTalkDownloadedAttachment>>
  quote: (input: DingTalkQuoteRequest) => Promise<DingTalkResult<DingTalkQuote>>
}

export const DINGTALK_LIMITS = {
  conversations: 100,
  messages: 100,
  quoteMessages: 20,
  quoteChars: 8000,
  quoteAttachments: 5,
  quoteBytes: 20 * 1024 * 1024,
  quoteImageBytes: 1536 * 1024,
  quoteImageTotalBytes: 2 * 1024 * 1024,
  previewBytes: 8 * 1024 * 1024,
  recent: 50,
  mentions: 50,
  unread: 50,
  searchMessages: 50,
  conversationScan: 500
} as const

export function formatDingTalkSize(bytes: number | undefined): string | undefined {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return undefined
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function dingTalkAttachmentSummary(attachments: readonly DingTalkAttachment[]): string {
  return attachments.map((attachment) => {
    if (attachment.kind === 'image') return `${attachment.name}（图片）`
    const size = formatDingTalkSize(attachment.size)
    return size ? `${attachment.name}（文件，${size}）` : `${attachment.name}（文件）`
  }).join('、')
}

export function formatDingTalkQuote(input: {
  conversationName: string
  messages: readonly DingTalkQuoteMessageInput[]
  downloadPathByAttachmentId: ReadonlyMap<string, string>
  notDownloadedByAttachmentId?: ReadonlyMap<string, string>
}): string {
  const header = `[钉钉消息] ${input.conversationName}`
  const blocks = input.messages.map((message) => {
    const lines = [`${message.at} ${message.senderName}：${message.text}`]
    if (message.attachments.length > 0) {
      lines.push(`  附件：${dingTalkAttachmentSummary(message.attachments)}`)
      for (const attachment of message.attachments) {
        const notDownloaded = input.notDownloadedByAttachmentId?.get(attachment.id)
        if (notDownloaded) {
          lines.push(`  未下载：${attachment.name}（${notDownloaded}）`)
          continue
        }
        if (attachment.kind !== 'file') continue
        const path = input.downloadPathByAttachmentId.get(attachment.id)
        if (path) lines.push(`  文件已下载：${path}`)
      }
    }
    return lines.join('\n')
  })
  return [header, ...blocks].join('\n')
}
