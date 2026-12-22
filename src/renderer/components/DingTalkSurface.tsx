import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  DingTalkAttachment,
  DingTalkConversation,
  DingTalkError,
  DingTalkFileAttachment,
  DingTalkImageAttachment,
  DingTalkMessage,
  DingTalkQuote,
  DingTalkStatus
} from '@shared/dingtalk'
import { DINGTALK_LIMITS, formatDingTalkSize } from '@shared/dingtalk'
import { useMeasuredNarrow } from '../hooks/useMeasuredNarrow'
import { Button } from './primitives/Button'
import { IconButton } from './primitives/IconButton'
import { Icon } from './primitives/Icon'
import { EmptyState } from './primitives/EmptyState'
import { Notice } from './primitives/Notice'
import { DelayedSkeletonRows } from './primitives/Skeleton'
import { OverlayPortal } from './OverlayPortal'
import './dingtalk.css'

const COPY = {
  loadingStatus: '正在读取钉钉状态',
  loadingConversations: '正在加载会话',
  loadingMessages: '正在加载消息',
  loadingImage: '正在加载图片',
  imageLoadFailed: '图片加载失败',
  openImageHint: '查看大图',
  refreshConversations: '刷新会话',
  refreshMessages: '刷新消息',
  backToList: '返回会话列表',
  closeImage: '关闭图片预览',
  emptyConversations: '没有会话',
  emptyConversationsDetail: '当前账号下没有可见的钉钉会话。',
  emptyMessages: '最近没有消息',
  emptyMessagesDetail: '这个会话在最近 30 天内没有新消息。',
  pickConversation: '选择一个钉钉会话',
  pickConversationDetail: '查看最近消息，勾选后引用到输入框。',
  quoteAction: '引用到输入框',
  quoting: '正在准备引用…',
  clearSelection: '取消选择',
  selectAll: '全选',
  noAttachmentMedia: '缺少可下载的媒体标识',
  fileDownloadHint: '点击下载',
  fileDownloading: '正在下载…',
  fileDownloaded: '已下载',
  fileDownloadFailed: '下载失败，点击重试',
  moreMessages: '还有更多消息，当前只显示最近 50 条。',
  agentRead: 'Agent 读取',
  agentReadSaving: '正在保存…',
  agentReadOnHint: 'Agent 读取已开启：新一轮 Agent 可读取当前钉钉账号的会话和消息；再次点击关闭。',
  agentReadOffHint: '默认关闭。开启后，新一轮 Agent 可读取当前钉钉账号的会话和消息。',
  agentReadFailed: '未能保存 Agent 读取开关'
} as const

function errorText(error: DingTalkError): string {
  switch (error.code) {
    case 'dws_missing': return '未找到 dws 可执行文件。请先安装 DingTalk Workspace CLI。'
    case 'profile_missing': return error.message
    case 'unauthenticated': return `${error.message}。请运行 dws auth login；如需指定 profile 或渠道，检查用户数据目录的 dingtalk.json。`
    case 'enterprise_unauthorized': return `${error.message}。当前 dws 被企业安全策略拦截，可安装 Codex CLI 后重试，或在用户数据目录的 dingtalk.json 设置 "bridge": "codex"。`
    default: return error.message
  }
}

interface ImagePreviewState {
  key: string
  name: string
  state: 'loading' | 'ready' | 'error'
  dataUrl?: string
  error?: string
}

interface AttachmentDownloadState {
  state: 'loading' | 'ready' | 'error'
  path?: string
  error?: string
}

function StatusView({ status, loading, onRetry }: {
  status: Exclude<DingTalkStatus, { state: 'ready' }>
  loading: boolean
  onRetry: () => void
}) {
  const info = status.state === 'dws_missing'
    ? { title: '未找到 dws', description: `${status.message} 安装钉钉 Workspace CLI 后重试。` }
    : status.state === 'profile_missing'
      ? { title: '尚未配置钉钉登录', description: `${status.message} 在终端运行 dws auth login；需要指定 profile 或渠道时，编辑用户数据目录的 dingtalk.json。` }
      : status.state === 'unauthenticated'
        ? { title: '钉钉未登录', description: `${status.message} 运行 dws auth login，或在用户数据目录的 dingtalk.json 配置 profile / channel 后重试。` }
        : { title: '钉钉不可用', description: status.message }
  return (
    <EmptyState
      size="page"
      picture="message"
      title={info.title}
      description={info.description}
      actions={[{ label: loading ? '正在检查…' : '重试', intent: 'secondary', busy: loading, onClick: onRetry }]}
    />
  )
}

function InlineImageAttachment({ message, attachment, onOpenImage }: {
  message: DingTalkMessage
  attachment: DingTalkImageAttachment
  onOpenImage: (message: DingTalkMessage, attachment: DingTalkImageAttachment, dataUrl?: string) => void
}) {
  const api = typeof window !== 'undefined' ? window.scry?.dingtalk : undefined
  const nodeRef = useRef<HTMLButtonElement>(null)
  const mediaId = attachment.mediaId
  const unavailable = !mediaId
  const [load, setLoad] = useState<{ state: 'idle' | 'loading' | 'ready' | 'error'; dataUrl?: string; error?: string }>(() => (
    unavailable ? { state: 'error', error: COPY.noAttachmentMedia } : { state: 'idle' }
  ))

  useEffect(() => {
    if (!api || !mediaId) return
    let cancelled = false
    let observer: IntersectionObserver | undefined
    const loadImage = (): void => {
      setLoad({ state: 'loading' })
      void api.image({
        conversationId: message.conversationId,
        messageId: message.id,
        mediaId,
        name: attachment.name
      }).then((result) => {
        if (cancelled) return
        setLoad(result.ok
          ? { state: 'ready', dataUrl: result.value.dataUrl }
          : { state: 'error', error: errorText(result.error) })
      }).catch((error) => {
        if (cancelled) return
        setLoad({ state: 'error', error: error instanceof Error ? error.message : COPY.imageLoadFailed })
      })
    }
    const node = nodeRef.current
    if (typeof IntersectionObserver === 'undefined' || !node) {
      loadImage()
    } else {
      observer = new IntersectionObserver((entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        observer?.disconnect()
        loadImage()
      }, { rootMargin: '200px' })
      observer.observe(node)
    }
    return () => {
      cancelled = true
      observer?.disconnect()
    }
  }, [api, message.conversationId, message.id, attachment.id, mediaId, attachment.name])

  const title = load.state === 'error'
    ? `${attachment.name}：${load.error ?? COPY.imageLoadFailed}`
    : unavailable
      ? COPY.noAttachmentMedia
      : `${COPY.openImageHint}：${attachment.name}`
  return (
    <button
      ref={nodeRef}
      type="button"
      className="dingtalk-inline-image"
      disabled={unavailable}
      title={title}
      onClick={() => onOpenImage(message, attachment, load.state === 'ready' ? load.dataUrl : undefined)}
    >
      {load.state === 'ready' && load.dataUrl ? (
        <img src={load.dataUrl} alt={attachment.name} />
      ) : (
        <span className="dingtalk-inline-image-placeholder">
          <Icon name="image" />
          <span className="dingtalk-attachment-name">{attachment.name}</span>
          <span className="dingtalk-attachment-meta">
            {load.state === 'error' ? (unavailable ? COPY.noAttachmentMedia : COPY.imageLoadFailed) : COPY.loadingImage}
          </span>
        </span>
      )}
    </button>
  )
}

function AttachmentView({ message, attachment, download, onOpenImage, onDownload }: {
  message: DingTalkMessage
  attachment: DingTalkAttachment
  download?: AttachmentDownloadState
  onOpenImage: (message: DingTalkMessage, attachment: DingTalkImageAttachment, dataUrl?: string) => void
  onDownload: (message: DingTalkMessage, attachment: DingTalkFileAttachment) => void
}) {
  if (attachment.kind === 'image') {
    return <InlineImageAttachment message={message} attachment={attachment} onOpenImage={onOpenImage} />
  }
  const size = formatDingTalkSize(attachment.size)
  const unavailable = !attachment.mediaId
  const status = unavailable
    ? COPY.noAttachmentMedia
    : download?.state === 'loading'
      ? COPY.fileDownloading
      : download?.state === 'ready'
        ? COPY.fileDownloaded
        : download?.state === 'error'
          ? COPY.fileDownloadFailed
          : COPY.fileDownloadHint
  return (
    <button
      type="button"
      className="dingtalk-attachment dingtalk-file-card"
      disabled={unavailable || download?.state === 'loading'}
      title={unavailable
        ? COPY.noAttachmentMedia
        : download?.state === 'ready' && download.path
          ? download.path
          : download?.state === 'error'
            ? download.error ?? COPY.fileDownloadFailed
            : `下载 ${attachment.name}`}
      onClick={() => onDownload(message, attachment)}
    >
      <Icon name="file" />
      <span className="dingtalk-file-info">
        <span className="dingtalk-attachment-name">{attachment.name}</span>
        <span className="dingtalk-attachment-meta">
          {[attachment.ext, size, status].filter(Boolean).join(' · ')}
        </span>
      </span>
    </button>
  )
}

export function DingTalkSurface({ onQuote }: { onQuote: (quote: DingTalkQuote) => void }) {
  const api = typeof window !== 'undefined' ? window.scry?.dingtalk : undefined
  const rootRef = useRef<HTMLDivElement>(null)
  const narrow = useMeasuredNarrow(rootRef, 540)

  const [status, setStatus] = useState<DingTalkStatus | null>(null)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [statusLoading, setStatusLoading] = useState(true)
  const [conversations, setConversations] = useState<DingTalkConversation[]>([])
  const [nextCursor, setNextCursor] = useState<number | null>(null)
  const [convLoading, setConvLoading] = useState(false)
  const [convError, setConvError] = useState<DingTalkError | null>(null)
  const [convLoaded, setConvLoaded] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [messages, setMessages] = useState<DingTalkMessage[]>([])
  const [msgState, setMsgState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [msgError, setMsgError] = useState<DingTalkError | null>(null)
  const [msgHasMore, setMsgHasMore] = useState(false)
  const [selectedMessageIds, setSelectedMessageIds] = useState<ReadonlySet<string>>(() => new Set())
  const [quoting, setQuoting] = useState(false)
  const [quoteNotice, setQuoteNotice] = useState<string | null>(null)
  const [quoteError, setQuoteError] = useState<string | null>(null)
  const [agentReadSaving, setAgentReadSaving] = useState(false)
  const [agentReadError, setAgentReadError] = useState<string | null>(null)
  const [imagePreview, setImagePreview] = useState<ImagePreviewState | null>(null)
  const [downloads, setDownloads] = useState<Record<string, AttachmentDownloadState>>({})
  const messageRequest = useRef(0)
  const quoteRequest = useRef(0)

  const loadStatus = useCallback(async (): Promise<void> => {
    if (!api) {
      setStatusError('当前 preload 没有提供钉钉接口；请重启应用或更新 preload。')
      setStatusLoading(false)
      return
    }
    setStatusLoading(true)
    setStatusError(null)
    try {
      setStatus(await api.status())
    } catch (error) {
      setStatusError(error instanceof Error ? error.message : '读取钉钉状态失败')
    } finally {
      setStatusLoading(false)
    }
  }, [api])

  useEffect(() => {
    void loadStatus()
  }, [loadStatus])

  const loadConversations = useCallback(async (cursor?: number): Promise<void> => {
    if (!api) return
    setConvLoading(true)
    setConvError(null)
    try {
      const result = await api.conversations({ limit: 50, ...(cursor !== undefined ? { cursor } : {}) })
      if (!result.ok) {
        setConvError(result.error)
        return
      }
      setConversations((current) => cursor === undefined
        ? result.value.items
        : [...current, ...result.value.items.filter((item) => !current.some((existing) => existing.id === item.id))])
      setNextCursor(result.value.nextCursor)
      setConvLoaded(true)
    } catch (error) {
      setConvError({ code: 'command_failed', message: error instanceof Error ? error.message : '加载会话失败' })
    } finally {
      setConvLoading(false)
    }
  }, [api])

  useEffect(() => {
    if (status?.state === 'ready' && !convLoaded && !convLoading && !convError) void loadConversations()
  }, [status, convLoaded, convLoading, convError, loadConversations])

  const selected = conversations.find((item) => item.id === selectedId) ?? null
  const selectedMessages = messages.filter((message) => selectedMessageIds.has(message.id))

  const loadMessages = useCallback(async (conversation: DingTalkConversation): Promise<void> => {
    if (!api) return
    const request = ++messageRequest.current
    setMsgState('loading')
    setMsgError(null)
    try {
      const result = await api.messages({ conversationId: conversation.id, kind: conversation.kind, limit: 50 })
      if (request !== messageRequest.current) return
      if (!result.ok) {
        setMessages([])
        setMsgError(result.error)
        setMsgState('error')
        return
      }
      setMessages(result.value.items)
      setMsgHasMore(result.value.hasMore)
      setMsgState('ready')
    } catch (error) {
      if (request !== messageRequest.current) return
      setMessages([])
      setMsgError({ code: 'command_failed', message: error instanceof Error ? error.message : '加载消息失败' })
      setMsgState('error')
    }
  }, [api])

  const openConversation = (conversation: DingTalkConversation): void => {
    quoteRequest.current += 1
    setQuoting(false)
    setSelectedId(conversation.id)
    setMessages([])
    setMsgState('loading')
    setMsgError(null)
    setMsgHasMore(false)
    setSelectedMessageIds(new Set())
    setQuoteNotice(null)
    setQuoteError(null)
    setImagePreview(null)
    setDownloads({})
    void loadMessages(conversation)
  }

  const selectionLimit = DINGTALK_LIMITS.quoteMessages

  const toggleMessage = (id: string): void => {
    setSelectedMessageIds((current) => {
      const next = new Set(current)
      if (next.has(id)) {
        next.delete(id)
      } else {
        if (current.size >= selectionLimit) return current
        next.add(id)
      }
      return next
    })
  }

  const selectAll = (): void => {
    setQuoteNotice(null)
    const allSelected = selectedMessageIds.size === messages.length && messages.every((message) => selectedMessageIds.has(message.id))
    if (allSelected) {
      setSelectedMessageIds(new Set())
      return
    }
    if (messages.length > selectionLimit) {
      setSelectedMessageIds(new Set(messages.slice(-selectionLimit).map((message) => message.id)))
      setQuoteNotice(`单次最多引用 ${selectionLimit} 条，已选择最近 ${selectionLimit} 条。`)
      return
    }
    setSelectedMessageIds(new Set(messages.map((message) => message.id)))
  }

  const quoteSelected = async (): Promise<void> => {
    if (!api || !selected || selectedMessages.length === 0) return
    const request = ++quoteRequest.current
    const conversation = selected
    const messagesToQuote = selectedMessages
    setQuoting(true)
    setQuoteNotice(null)
    setQuoteError(null)
    try {
      const result = await api.quote({
        conversationId: conversation.id,
        conversationName: conversation.name,
        messages: messagesToQuote.map(({ id, senderName, at, text, attachments }) => ({ id, senderName, at, text, attachments }))
      })
      if (request !== quoteRequest.current) return
      if (!result.ok) {
        setQuoteError(errorText(result.error))
        return
      }
      onQuote(result.value)
      const count = messagesToQuote.length
      setSelectedMessageIds(new Set())
      setQuoteNotice(result.value.failures.length > 0
        ? `已引用 ${count} 条消息。部分附件未下载：${result.value.failures.map((failure) => `${failure.name}（${failure.message}）`).join('；')}`
        : `已引用 ${count} 条消息到输入框。`)
    } catch (error) {
      if (request !== quoteRequest.current) return
      setQuoteError(error instanceof Error ? error.message : '引用失败')
    } finally {
      if (request === quoteRequest.current) setQuoting(false)
    }
  }

  const toggleAgentRead = async (): Promise<void> => {
    if (!api || status?.state !== 'ready' || agentReadSaving) return
    setAgentReadSaving(true)
    setAgentReadError(null)
    try {
      const result = await api.setAgentRead(!status.agentRead)
      if (!result.ok) {
        setAgentReadError(errorText(result.error))
        return
      }
      setStatus((current) => current?.state === 'ready'
        ? { ...current, agentRead: result.value.agentRead }
        : current)
    } catch (error) {
      setAgentReadError(error instanceof Error ? error.message : COPY.agentReadFailed)
    } finally {
      setAgentReadSaving(false)
    }
  }

  const openImage = async (message: DingTalkMessage, attachment: DingTalkImageAttachment, dataUrl?: string): Promise<void> => {
    const key = `${message.id}:${attachment.id}`
    if (dataUrl) {
      setImagePreview({ key, name: attachment.name, state: 'ready', dataUrl })
      return
    }
    if (!api || !selected || !attachment.mediaId) {
      setImagePreview({ key, name: attachment.name, state: 'error', error: COPY.noAttachmentMedia })
      return
    }
    setImagePreview({ key, name: attachment.name, state: 'loading' })
    try {
      const result = await api.image({
        conversationId: message.conversationId,
        messageId: message.id,
        mediaId: attachment.mediaId,
        name: attachment.name
      })
      setImagePreview((current) => current?.key !== key ? current : result.ok
        ? { key, name: attachment.name, state: 'ready', dataUrl: result.value.dataUrl }
        : { key, name: attachment.name, state: 'error', error: errorText(result.error) })
    } catch (error) {
      setImagePreview((current) => current?.key !== key ? current
        : { key, name: attachment.name, state: 'error', error: error instanceof Error ? error.message : '图片预览失败' })
    }
  }

  const downloadFile = async (message: DingTalkMessage, attachment: DingTalkFileAttachment): Promise<void> => {
    if (!api || !selected || !attachment.mediaId) return
    const key = `${message.id}:${attachment.id}`
    setDownloads((current) => ({ ...current, [key]: { state: 'loading' } }))
    try {
      const result = await api.downloadAttachment({
        conversationId: selected.id,
        messageId: message.id,
        mediaId: attachment.mediaId,
        name: attachment.name,
        kind: 'file'
      })
      setDownloads((current) => ({
        ...current,
        [key]: result.ok
          ? { state: 'ready', path: result.value.path }
          : { state: 'error', error: errorText(result.error) }
      }))
    } catch (error) {
      setDownloads((current) => ({
        ...current,
        [key]: { state: 'error', error: error instanceof Error ? error.message : '下载失败' }
      }))
    }
  }

  useEffect(() => {
    if (!imagePreview) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setImagePreview(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [imagePreview])

  if (!api || statusError) {
    return (
      <div ref={rootRef} className="dingtalk">
        <EmptyState
          size="page"
          picture="message"
          title="钉钉暂不可用"
          description={statusError ?? '当前 preload 没有提供钉钉接口。'}
          actions={[{ label: '重试', intent: 'secondary', onClick: () => void loadStatus() }]}
        />
      </div>
    )
  }

  if (status === null) {
    return (
      <div ref={rootRef} className="dingtalk">
        <DelayedSkeletonRows loading rows={4} label={COPY.loadingStatus} />
      </div>
    )
  }

  if (status.state !== 'ready') {
    return (
      <div ref={rootRef} className="dingtalk">
        <StatusView status={status} loading={statusLoading} onRetry={() => void loadStatus()} />
      </div>
    )
  }

  const showList = !narrow || selected === null
  const showDetail = !narrow || selected !== null

  return (
    <div ref={rootRef} className="dingtalk">
      <header className="dingtalk-header">
        <div className="dingtalk-identity" title={`profile: ${status.profile}`}>
          <Icon name="message" />
          <span className="dingtalk-name">{status.userName || '钉钉'}</span>
          {status.corpName && <span className="dingtalk-corp">{status.corpName}</span>}
        </div>
        <Button
          variant="quiet"
          size="sm"
          className="dingtalk-agent-read"
          aria-pressed={status.agentRead}
          disabled={agentReadSaving}
          title={status.agentRead ? COPY.agentReadOnHint : COPY.agentReadOffHint}
          onClick={() => void toggleAgentRead()}
        >
          {agentReadSaving ? COPY.agentReadSaving : COPY.agentRead}
        </Button>
        <IconButton
          label={COPY.refreshConversations}
          size="sm"
          disabled={convLoading}
          onClick={() => { setConvError(null); void loadConversations() }}
        >
          <Icon name="refresh" />
        </IconButton>
      </header>
      {agentReadError && (
        <Notice tone="bad" size="sm" role="alert">{`${COPY.agentReadFailed}：${agentReadError}`}</Notice>
      )}
      <div className="dingtalk-body" data-narrow={narrow ? 'true' : 'false'}>
        {showList && (
          <aside className="dingtalk-list" aria-label="钉钉会话">
            {convError && (
              <Notice
                tone="bad"
                size="sm"
                role="alert"
                action={<Button size="sm" variant="quiet" onClick={() => void loadConversations()}>重试</Button>}
              >
                {errorText(convError)}
              </Notice>
            )}
            {!convError && convLoading && conversations.length === 0 && (
              <DelayedSkeletonRows loading rows={5} label={COPY.loadingConversations} />
            )}
            {!convError && !convLoading && convLoaded && conversations.length === 0 && (
              <EmptyState size="row" picture="message" title={COPY.emptyConversations} description={COPY.emptyConversationsDetail} />
            )}
            {conversations.length > 0 && (
              <ul className="dingtalk-conversations">
                {conversations.map((conversation) => (
                  <li key={conversation.id}>
                    <button
                      type="button"
                      className={`dingtalk-conversation${conversation.id === selectedId ? ' active' : ''}`}
                      aria-current={conversation.id === selectedId ? 'true' : undefined}
                      onClick={() => openConversation(conversation)}
                    >
                      <span className="dingtalk-conversation-row">
                        <strong className="dingtalk-conversation-name">{conversation.name}</strong>
                        <span className="dingtalk-conversation-time">{conversation.time}</span>
                      </span>
                      <span className="dingtalk-conversation-row">
                        <span className="dingtalk-conversation-preview">{conversation.preview || '暂无消息摘要'}</span>
                        {conversation.mention && <span className="dingtalk-badge mention">@我</span>}
                        {conversation.unread > 0 && (
                          <span className="dingtalk-badge">{conversation.unread > 99 ? '99+' : conversation.unread}</span>
                        )}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {nextCursor !== null && (
              <Button variant="quiet" size="sm" className="dingtalk-load-more" disabled={convLoading} onClick={() => void loadConversations(nextCursor)}>
                {convLoading ? '正在加载…' : '加载更多会话'}
              </Button>
            )}
          </aside>
        )}
        {showDetail && (
          <section className="dingtalk-detail" aria-label="钉钉消息">
            {selected ? (
              <>
                <div className="dingtalk-conversation-head">
                  {narrow && (
                    <IconButton label={COPY.backToList} size="sm" onClick={() => setSelectedId(null)}>
                      <Icon name="arrowLeft" />
                    </IconButton>
                  )}
                  <div className="dingtalk-conversation-title">
                    <strong title={selected.name}>{selected.name}</strong>
                    <span>{selected.kind === 'group' ? '群聊' : '单聊'}</span>
                  </div>
                  {messages.length > 0 && (
                    <Button variant="quiet" size="sm" onClick={selectAll}>
                      {selectedMessageIds.size === messages.length
                        ? '取消全选'
                        : messages.length > selectionLimit ? `选择最近 ${selectionLimit} 条` : COPY.selectAll}
                    </Button>
                  )}
                  <IconButton
                    label={COPY.refreshMessages}
                    size="sm"
                    disabled={msgState === 'loading'}
                    onClick={() => void loadMessages(selected)}
                  >
                    <Icon name="refresh" />
                  </IconButton>
                </div>
                <div className="dingtalk-messages-region">
                  {msgState === 'loading' && messages.length === 0 && (
                    <DelayedSkeletonRows loading rows={5} label={COPY.loadingMessages} />
                  )}
                  {msgState === 'error' && msgError && (
                    <Notice
                      tone="bad"
                      role="alert"
                      action={<Button size="sm" variant="quiet" onClick={() => void loadMessages(selected)}>重试</Button>}
                    >
                      {errorText(msgError)}
                    </Notice>
                  )}
                  {msgState === 'ready' && messages.length === 0 && (
                    <EmptyState size="row" picture="message" title={COPY.emptyMessages} description={COPY.emptyMessagesDetail} />
                  )}
                  {messages.length > 0 && (
                    <ul className="dingtalk-messages">
                      {messages.map((message) => {
                        const checked = selectedMessageIds.has(message.id)
                        return (
                          <li key={message.id} className={`dingtalk-message${checked ? ' selected' : ''}`}>
                            <label className="dingtalk-message-check">
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={!checked && selectedMessageIds.size >= selectionLimit}
                                onChange={() => toggleMessage(message.id)}
                                aria-label={`选择 ${message.senderName} 的消息`}
                              />
                            </label>
                            <div className="dingtalk-message-body">
                              <div className="dingtalk-message-meta">
                                <span className="dingtalk-sender">{message.senderName}{message.mine ? '（我）' : ''}</span>
                                <span className="dingtalk-time">{message.at}</span>
                              </div>
                              {message.text && <p className="dingtalk-message-text">{message.text}</p>}
                              {message.attachments.length > 0 && (
                                <div className="dingtalk-attachments">
                                  {message.attachments.map((attachment) => (
                                    <AttachmentView
                                      key={attachment.id}
                                      message={message}
                                      attachment={attachment}
                                      download={downloads[`${message.id}:${attachment.id}`]}
                                      onOpenImage={(target, image, dataUrl) => void openImage(target, image, dataUrl)}
                                      onDownload={(target, file) => void downloadFile(target, file)}
                                    />
                                  ))}
                                </div>
                              )}
                            </div>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                  {msgState === 'ready' && msgHasMore && <p className="dingtalk-more-hint">{COPY.moreMessages}</p>}
                </div>
                {quoteError && <Notice tone="bad" role="alert">{quoteError}</Notice>}
                {quoteNotice && <Notice tone="info" role="status">{quoteNotice}</Notice>}
                {selectedMessages.length > 0 && (
                  <div className="dingtalk-quote-bar">
                    <span className="dingtalk-quote-count">已选 {selectedMessages.length} 条</span>
                    <Button variant="quiet" size="sm" onClick={() => setSelectedMessageIds(new Set())} disabled={quoting}>
                      {COPY.clearSelection}
                    </Button>
                    <Button variant="primary" size="sm" disabled={quoting} onClick={() => void quoteSelected()}>
                      {quoting ? COPY.quoting : COPY.quoteAction}
                    </Button>
                  </div>
                )}
              </>
            ) : (
              <EmptyState
                size="card"
                picture="message"
                title={COPY.pickConversation}
                description={COPY.pickConversationDetail}
              />
            )}
          </section>
        )}
      </div>
      {imagePreview && (
        <OverlayPortal>
          <div className="dingtalk-image-overlay" role="presentation" onClick={() => setImagePreview(null)}>
            <div
              className="dingtalk-image-dialog"
              role="dialog"
              aria-modal="true"
              aria-label={imagePreview.name}
              onClick={(event) => event.stopPropagation()}
            >
              <header className="dingtalk-image-head">
                <strong title={imagePreview.name}>{imagePreview.name}</strong>
                <IconButton label={COPY.closeImage} size="sm" onClick={() => setImagePreview(null)}>
                  <Icon name="x" />
                </IconButton>
              </header>
              <div className="dingtalk-image-stage">
                {imagePreview.state === 'loading' && <p className="dingtalk-image-loading">{COPY.loadingImage}…</p>}
                {imagePreview.state === 'error' && <Notice tone="bad" role="alert">{imagePreview.error}</Notice>}
                {imagePreview.state === 'ready' && imagePreview.dataUrl && (
                  <img src={imagePreview.dataUrl} alt={imagePreview.name} />
                )}
              </div>
            </div>
          </div>
        </OverlayPortal>
      )}
    </div>
  )
}
