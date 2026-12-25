import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type {
  DingTalkAttachment,
  DingTalkConversation,
  DingTalkError,
  DingTalkFileAttachment,
  DingTalkImageAttachment,
  DingTalkMessage,
  DingTalkMessageHit,
  DingTalkQuote,
  DingTalkStatus,
  DingTalkUnreadConversation
} from '@shared/dingtalk'
import { DINGTALK_LIMITS, formatDingTalkSize } from '@shared/dingtalk'
import { useMeasuredNarrow } from '../hooks/useMeasuredNarrow'
import { DINGTALK_COPY as COPY } from '../constants/dingtalk-copy'
import { Button } from './primitives/Button'
import { IconButton } from './primitives/IconButton'
import { Icon } from './primitives/Icon'
import { EmptyState } from './primitives/EmptyState'
import { Notice } from './primitives/Notice'
import { Tabs, type TabItem } from './primitives/Tabs'
import { DelayedSkeletonRows } from './primitives/Skeleton'
import { OverlayPortal } from './OverlayPortal'
import './dingtalk.css'

type DingTalkBridge = Window['scry']['dingtalk']
type LoadState = 'idle' | 'loading' | 'ready' | 'error'
type ListMode = 'recent' | 'unread' | 'mentions'

interface SelectedConversation {
  id: string
  name: string
  kind?: 'group' | 'direct'
}

const LIST_TABS: readonly TabItem<ListMode>[] = [
  { value: 'recent', label: COPY.tabRecent, labelText: COPY.tabRecent },
  { value: 'unread', label: COPY.tabUnread, labelText: COPY.tabUnread },
  { value: 'mentions', label: COPY.tabMentions, labelText: COPY.tabMentions }
]


function errorText(error: DingTalkError): string {
  return error.message || error.code
}

export function DingTalkSurface({ onQuote }: { onQuote: (quote: DingTalkQuote) => void }) {
  const rootRef = useRef<HTMLDivElement>(null)
  const narrow = useMeasuredNarrow(rootRef, 540)
  const api: DingTalkBridge | undefined = typeof window !== 'undefined' ? window.scry?.dingtalk : undefined
  const selectionLimit = DINGTALK_LIMITS.quoteMessages

  const [status, setStatus] = useState<DingTalkStatus | null>(null)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [statusLoading, setStatusLoading] = useState(true)
  const [agentOpen, setAgentOpen] = useState(false)
  const [agentReadSaving, setAgentReadSaving] = useState(false)
  const [agentReadError, setAgentReadError] = useState<string | null>(null)
  const agentRef = useRef<HTMLDivElement>(null)

  const [mode, setMode] = useState<ListMode>('recent')
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')

  const [recent, setRecent] = useState<DingTalkConversation[]>([])
  const [recentCursor, setRecentCursor] = useState<string | null>(null)
  const [recentState, setRecentState] = useState<LoadState>('idle')
  const [recentError, setRecentError] = useState<string | null>(null)
  const [recentWindow, setRecentWindow] = useState<{ start: string; end: string } | null>(null)
  const [recentMoreLoading, setRecentMoreLoading] = useState(false)

  const [unread, setUnread] = useState<DingTalkUnreadConversation[]>([])
  const [unreadState, setUnreadState] = useState<LoadState>('idle')
  const [unreadError, setUnreadError] = useState<string | null>(null)

  const [mentions, setMentions] = useState<DingTalkMessageHit[]>([])
  const [mentionsState, setMentionsState] = useState<LoadState>('idle')
  const [mentionsError, setMentionsError] = useState<string | null>(null)

  const [searchResults, setSearchResults] = useState<DingTalkUnreadConversation[]>([])
  const [searchState, setSearchState] = useState<LoadState>('idle')
  const [searchError, setSearchError] = useState<string | null>(null)
  const [searchTruncated, setSearchTruncated] = useState(false)

  const recentRequest = useRef(0)
  const recentFullLoading = useRef(false)
  const recentHasRows = useRef(false)
  const unreadRequest = useRef(0)
  const mentionsRequest = useRef(0)
  const searchRequest = useRef(0)

  const [selected, setSelected] = useState<SelectedConversation | null>(null)
  const [messages, setMessages] = useState<DingTalkMessage[]>([])
  const [messageState, setMessageState] = useState<LoadState>('idle')
  const [messageError, setMessageError] = useState<DingTalkError | null>(null)
  const [msgHasMore, setMsgHasMore] = useState(false)
  const [msgNextTime, setMsgNextTime] = useState<string | null>(null)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const messageRequest = useRef(0)
  const regionRef = useRef<HTMLDivElement>(null)
  const pendingOlderScroll = useRef<{ height: number; top: number } | null>(null)
  const selectedIdRef = useRef<string | null>(null)

  const [selectedMessageIds, setSelectedMessageIds] = useState<Set<string>>(() => new Set())
  const [quoting, setQuoting] = useState(false)
  const [quoteNotice, setQuoteNotice] = useState<string | null>(null)
  const [quoteError, setQuoteError] = useState<string | null>(null)
  const quoteRequest = useRef(0)
  const imageRequest = useRef(0)

  const [downloads, setDownloads] = useState<Record<string, { state: 'loading' | 'ready' | 'error'; path?: string; error?: string }>>({})
  const [imagePreview, setImagePreview] = useState<
    | { state: 'loading'; name: string }
    | { state: 'ready'; name: string; dataUrl: string }
    | { state: 'error'; name: string; error: string }
    | null
  >(null)

  useEffect(() => {
    searchRequest.current += 1
    setSearchResults([])
    setSearchTruncated(false)
    const trimmed = query.trim()
    if (!trimmed) {
      setDebouncedQuery('')
      setSearchState('idle')
      return
    }
    setSearchState('loading')
    const timer = window.setTimeout(() => setDebouncedQuery(trimmed), 250)
    return () => window.clearTimeout(timer)
  }, [query])

  const loadRecent = useCallback(async (cursor?: string, window?: { start: string; end: string }): Promise<void> => {
    if (!api) return
    if (cursor !== undefined && recentFullLoading.current) return
    const request = ++recentRequest.current
    const isFull = cursor === undefined
    if (isFull) {
      recentFullLoading.current = true
      setRecentState('loading')
      setRecentError(null)
    } else {
      setRecentMoreLoading(true)
      setRecentError(null)
    }
    try {
      const result = await api.recentConversations(cursor !== undefined
        ? { cursor, limit: 30, ...(window ? { start: window.start, end: window.end } : {}) }
        : { limit: 30 })
      if (request !== recentRequest.current) return
      if (!result.ok) {
        setRecentError(errorText(result.error))
        if (cursor === undefined) setRecentState(recentHasRows.current ? 'ready' : 'error')
        return
      }
      setRecent((current) => {
        if (cursor === undefined) return result.value.items
        const seen = new Set(current.map((item) => item.id))
        return [...current, ...result.value.items.filter((item) => !seen.has(item.id))]
      })
      recentHasRows.current = result.value.items.length > 0 || (cursor !== undefined && recentHasRows.current)
      setRecentCursor(result.value.nextCursor)
      setRecentWindow(result.value.window)
      setRecentState('ready')
    } catch (error) {
      if (request !== recentRequest.current) return
      setRecentError(error instanceof Error ? error.message : COPY.fallbackRecentError)
      if (cursor === undefined) setRecentState(recentHasRows.current ? 'ready' : 'error')
    } finally {
      if (request === recentRequest.current) {
        setRecentMoreLoading(false)
        if (isFull) recentFullLoading.current = false
      }
    }
  }, [api])

  const loadUnread = useCallback(async (): Promise<void> => {
    if (!api) return
    const request = ++unreadRequest.current
    setUnreadState('loading')
    setUnreadError(null)
    try {
      const result = await api.unreadConversations({ count: DINGTALK_LIMITS.unread })
      if (request !== unreadRequest.current) return
      if (!result.ok) {
        setUnreadError(errorText(result.error))
        setUnreadState('error')
        return
      }
      setUnread(result.value.items)
      setUnreadState('ready')
    } catch (error) {
      if (request !== unreadRequest.current) return
      setUnreadError(error instanceof Error ? error.message : COPY.fallbackUnreadError)
      setUnreadState('error')
    }
  }, [api])

  const loadMentions = useCallback(async (): Promise<void> => {
    if (!api) return
    const request = ++mentionsRequest.current
    setMentionsState('loading')
    setMentionsError(null)
    try {
      const result = await api.mentions({ days: 7, limit: DINGTALK_LIMITS.mentions })
      if (request !== mentionsRequest.current) return
      if (!result.ok) {
        setMentionsError(errorText(result.error))
        setMentionsState('error')
        return
      }
      setMentions(result.value.items)
      setMentionsState('ready')
    } catch (error) {
      if (request !== mentionsRequest.current) return
      setMentionsError(error instanceof Error ? error.message : COPY.fallbackMentionsError)
      setMentionsState('error')
    }
  }, [api])

  const runSearch = useCallback(async (searchQuery: string): Promise<void> => {
    if (!api) return
    const request = ++searchRequest.current
    setSearchState('loading')
    setSearchError(null)
    setSearchResults([])
    setSearchTruncated(false)
    try {
      const result = await api.searchConversations({ query: searchQuery, limit: 50 })
      if (request !== searchRequest.current) return
      if (!result.ok) {
        setSearchError(errorText(result.error))
        setSearchResults([])
        setSearchState('error')
        return
      }
      setSearchResults(result.value.items)
      setSearchTruncated(result.value.truncated)
      setSearchState('ready')
    } catch (error) {
      if (request !== searchRequest.current) return
      setSearchError(error instanceof Error ? error.message : COPY.fallbackSearchError)
      setSearchResults([])
      setSearchState('error')
    }
  }, [api])

  const loadStatus = useCallback(async (): Promise<void> => {
    if (!api) {
      setStatusLoading(false)
      setStatusError(null)
      return
    }
    setStatusLoading(true)
    setStatusError(null)
    try {
      const result = await api.status()
      setStatus(result)
    } catch (error) {
      setStatusError(error instanceof Error ? error.message : COPY.fallbackStatusError)
      setStatus(null)
    } finally {
      setStatusLoading(false)
    }
  }, [api])

  useEffect(() => {
    void loadStatus()
  }, [loadStatus])

  useEffect(() => {
    if (status?.state !== 'ready' || debouncedQuery) return
    if (mode === 'recent' && recentState === 'idle') void loadRecent()
    if (mode === 'unread' && unreadState === 'idle') void loadUnread()
    if (mode === 'mentions' && mentionsState === 'idle') void loadMentions()
  }, [status?.state, mode, debouncedQuery, recentState, unreadState, mentionsState, loadRecent, loadUnread, loadMentions])

  useEffect(() => {
    if (status?.state !== 'ready' || !debouncedQuery) return
    void runSearch(debouncedQuery)
  }, [status?.state, debouncedQuery, runSearch])

  useLayoutEffect(() => {
    const pending = pendingOlderScroll.current
    if (!pending) return
    pendingOlderScroll.current = null
    if (regionRef.current) {
      regionRef.current.scrollTop = Math.max(0, regionRef.current.scrollHeight - pending.height + pending.top)
    }
  }, [messages])

  useEffect(() => {
    if (!agentOpen) return
    const onPointerDown = (event: PointerEvent): void => {
      if (agentRef.current && !agentRef.current.contains(event.target as Node)) setAgentOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setAgentOpen(false)
      }
    }
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [agentOpen])

  const closeImagePreview = useCallback((): void => {
    imageRequest.current += 1
    setImagePreview(null)
  }, [])

  useEffect(() => {
    if (!imagePreview) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        closeImagePreview()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [imagePreview, closeImagePreview])

  const loadMessages = useCallback(async (conversation: SelectedConversation, before?: string): Promise<void> => {
    if (!api) return
    if (before === undefined) {
      messageRequest.current += 1
      pendingOlderScroll.current = null
      setLoadingOlder(false)
      setSelectedMessageIds(new Set())
      setQuoteNotice(null)
      setQuoteError(null)
      setMessageState('loading')
      setMessageError(null)
      setMessages([])
      setMsgHasMore(false)
      setMsgNextTime(null)
    } else {
      setLoadingOlder(true)
      setMessageError(null)
    }
    const request = messageRequest.current
    try {
      const result = await api.messages({
        conversationId: conversation.id,
        ...(conversation.kind ? { kind: conversation.kind } : {}),
        limit: 30,
        ...(before ? { before } : {})
      })
      if (request !== messageRequest.current) return
      if (!result.ok) {
        if (before !== undefined) pendingOlderScroll.current = null
        setMessageError(result.error)
        setMessageState('error')
        return
      }
      if (before === undefined) {
        setMessages(result.value.items)
      } else {
        setMessages((current) => {
          const seen = new Set(current.map((item) => item.id))
          return [...result.value.items.filter((item) => !seen.has(item.id)), ...current]
        })
      }
      setMsgHasMore(result.value.hasMore)
      setMsgNextTime(result.value.nextTime)
      setMessageState('ready')
    } catch (error) {
      if (request !== messageRequest.current) return
      if (before !== undefined) pendingOlderScroll.current = null
      setMessageError({ code: 'invalid_output', message: error instanceof Error ? error.message : COPY.fallbackMessagesError })
      setMessageState('error')
    } finally {
      if (request === messageRequest.current) setLoadingOlder(false)
    }
  }, [api])

  const openConversation = (conversation: SelectedConversation): void => {
    selectedIdRef.current = conversation.id
    imageRequest.current += 1
    setImagePreview(null)
    setQuoting(false)
    setQuoteNotice(null)
    setQuoteError(null)
    setSelectedMessageIds(new Set())
    setSelected(conversation)
    void loadMessages(conversation)
  }

  const closeConversation = (): void => {
    messageRequest.current += 1
    selectedIdRef.current = null
    pendingOlderScroll.current = null
    imageRequest.current += 1
    setImagePreview(null)
    setSelected(null)
    setMessages([])
    setSelectedMessageIds(new Set())
    setMessageState('idle')
    setMessageError(null)
    setMsgHasMore(false)
    setMsgNextTime(null)
    setQuoting(false)
    setQuoteNotice(null)
    setQuoteError(null)
  }

  const loadOlder = (): void => {
    if (!selected || !msgNextTime || loadingOlder) return
    const region = regionRef.current
    pendingOlderScroll.current = {
      height: region?.scrollHeight ?? 0,
      top: region?.scrollTop ?? 0
    }
    void loadMessages(selected, msgNextTime)
  }

  const selectMode = (nextMode: ListMode): void => {
    setMode(nextMode)
    setQuery('')
    setDebouncedQuery('')
  }

  const refreshList = (): void => {
    if (debouncedQuery) {
      void runSearch(debouncedQuery)
      return
    }
    if (mode === 'recent') void loadRecent()
    if (mode === 'unread') void loadUnread()
    if (mode === 'mentions') void loadMentions()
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
      setAgentOpen(false)
    } catch (error) {
      setAgentReadError(error instanceof Error ? error.message : COPY.fallbackAgentSaveError)
    } finally {
      setAgentReadSaving(false)
    }
  }

  const toggleMessage = (messageId: string): void => {
    setQuoteError(null)
    setQuoteNotice(null)
    if (selectedMessageIds.has(messageId)) {
      const next = new Set(selectedMessageIds)
      next.delete(messageId)
      setSelectedMessageIds(next)
    } else if (selectedMessageIds.size >= selectionLimit) {
      setQuoteNotice(COPY.quoteSelectionLimit(selectionLimit))
    } else {
      const next = new Set(selectedMessageIds)
      next.add(messageId)
      setSelectedMessageIds(next)
    }
  }

  const selectableMessages = messages.slice(-selectionLimit)
  const allSelectableSelected = selectableMessages.length > 0 &&
    selectableMessages.every((message) => selectedMessageIds.has(message.id))

  const selectAll = (): void => {
    setQuoteError(null)
    setQuoteNotice(null)
    if (allSelectableSelected) {
      setSelectedMessageIds(new Set())
      return
    }
    if (messages.length > selectionLimit) setQuoteNotice(COPY.quoteSelectionLimit(selectionLimit))
    setSelectedMessageIds(new Set(selectableMessages.map((message) => message.id)))
  }

  const selectedMessages = messages.filter((message) => selectedMessageIds.has(message.id))
  const quoteChars = selectedMessages.reduce((total, message) => total + message.text.length, 0)

  const openImage = async (message: DingTalkMessage, attachment: DingTalkImageAttachment): Promise<void> => {
    if (!api || !selected || !attachment.mediaId) return
    const request = ++imageRequest.current
    setImagePreview({ state: 'loading', name: attachment.name })
    try {
      const result = await api.image({
        conversationId: selected.id,
        messageId: message.id,
        mediaId: attachment.mediaId,
        name: attachment.name
      })
      if (request !== imageRequest.current) return
      setImagePreview(result.ok
        ? { state: 'ready', name: attachment.name, dataUrl: result.value.dataUrl }
        : { state: 'error', name: attachment.name, error: errorText(result.error) })
    } catch (error) {
      if (request !== imageRequest.current) return
      setImagePreview({ state: 'error', name: attachment.name, error: error instanceof Error ? error.message : COPY.fallbackImageError })
    }
  }

  const downloadFile = async (message: DingTalkMessage, attachment: DingTalkAttachment): Promise<void> => {
    if (!api || !selected) return
    const key = `${message.id}:${attachment.id}`
    setDownloads((current) => ({ ...current, [key]: { state: 'loading' } }))
    try {
      const result = await api.downloadAttachment({
        conversationId: selected.id,
        messageId: message.id,
        mediaId: attachment.mediaId ?? attachment.id,
        name: attachment.name,
        kind: attachment.kind
      })
      setDownloads((current) => ({
        ...current,
        [key]: result.ok ? { state: 'ready', path: result.value.path } : { state: 'error', error: errorText(result.error) }
      }))
    } catch (error) {
      setDownloads((current) => ({
        ...current,
        [key]: { state: 'error', error: error instanceof Error ? error.message : COPY.downloadFailed }
      }))
    }
  }

  const quoteSelected = async (): Promise<void> => {
    if (!api || !selected || quoting) return
    const batch = selectedMessages
    if (batch.length === 0) return
    const conversationId = selected.id
    const request = ++quoteRequest.current
    setQuoting(true)
    setQuoteError(null)
    setQuoteNotice(null)
    try {
      const result = await api.quote({
        conversationId,
        conversationName: selected.name,
        messages: batch.map((message) => ({
          id: message.id,
          senderName: message.senderName,
          at: message.at,
          text: message.text,
          attachments: message.attachments
        }))
      })
      if (!result.ok) {
        if (request === quoteRequest.current && selectedIdRef.current === conversationId) {
          setQuoteError(errorText(result.error))
        }
        return
      }
      onQuote(result.value)
      if (selectedIdRef.current === conversationId) {
        setSelectedMessageIds(new Set())
        setQuoteNotice(result.value.failures.length > 0
          ? COPY.quoteDoneWithFailures(batch.length, result.value.failures.map((failure) => `${failure.name}（${failure.message}）`).join('；'))
          : COPY.quoteDone(batch.length))
      }
    } catch (error) {
      if (request === quoteRequest.current && selectedIdRef.current === conversationId) {
        setQuoteError(error instanceof Error ? error.message : COPY.fallbackQuoteError)
      }
    } finally {
      if (request === quoteRequest.current) setQuoting(false)
    }
  }

  if (!api || statusError) {
    return (
      <div ref={rootRef} className="dingtalk">
        <EmptyState
          size="page"
          picture="message"
          title={COPY.statusUnavailable}
          description={statusError ?? COPY.statusUnavailableDetail}
          actions={[{ label: COPY.retry, intent: 'secondary', onClick: () => void loadStatus() }]}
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
    const detail = status.state === 'unauthenticated'
      ? { title: COPY.statusUnauthenticated, description: status.message || COPY.statusUnauthenticatedDetail }
      : status.state === 'profile_missing'
        ? { title: COPY.statusProfileMissing, description: status.message || COPY.statusProfileMissingDetail }
        : status.state === 'dws_missing'
          ? { title: COPY.statusDwsMissing, description: status.message || COPY.statusDwsMissingDetail }
          : { title: COPY.statusError, description: status.message || COPY.statusErrorDetail }
    return (
      <div ref={rootRef} className="dingtalk">
        <EmptyState
          size="page"
          picture="message"
          title={detail.title}
          description={detail.description}
          actions={[{
            label: COPY.retry,
            intent: 'secondary',
            onClick: () => void loadStatus(),
            busy: statusLoading,
            icon: 'refresh'
          }]}
        />
      </div>
    )
  }

  const searchActive = debouncedQuery.length > 0
  const showList = !narrow || selected === null
  const showDetail = !narrow || selected !== null
  const kindLabel = selected?.kind === 'group' ? COPY.kindGroup : selected?.kind === 'direct' ? COPY.kindDirect : null

  const renderConversation = (conversation: DingTalkConversation) => (
    <li key={conversation.id}>
      <button
        type="button"
        className={`dingtalk-conversation${selected?.id === conversation.id ? ' active' : ''}`}
        aria-current={selected?.id === conversation.id ? 'true' : undefined}
        onClick={() => openConversation({
          id: conversation.id,
          name: conversation.name,
          ...(conversation.kind ? { kind: conversation.kind } : {})
        })}
      >
        <span className="dingtalk-conversation-row">
          <strong className="dingtalk-conversation-name">{conversation.name}</strong>
          {conversation.time && <span className="dingtalk-conversation-time">{conversation.time}</span>}
        </span>
        {(conversation.preview || conversation.mention || conversation.unread) && (
          <span className="dingtalk-conversation-row">
            {conversation.preview && (
              <span className="dingtalk-conversation-preview">
                {conversation.lastSender ? `${conversation.lastSender}：${conversation.preview}` : conversation.preview}
              </span>
            )}
            {conversation.mention && <span className="dingtalk-badge mention">{COPY.mentionAt}</span>}
            {conversation.unread && <span className="dingtalk-unread-dot" aria-label={COPY.unreadLabel} />}
          </span>
        )}
      </button>
    </li>
  )

  const renderSimpleConversation = (conversation: DingTalkUnreadConversation) => (
    <li key={conversation.id}>
      <button
        type="button"
        className={`dingtalk-conversation${selected?.id === conversation.id ? ' active' : ''}`}
        aria-current={selected?.id === conversation.id ? 'true' : undefined}
        onClick={() => openConversation({ id: conversation.id, name: conversation.name })}
      >
        <span className="dingtalk-conversation-row">
          <strong className="dingtalk-conversation-name">{conversation.name}</strong>
        </span>
      </button>
    </li>
  )

  return (
    <div ref={rootRef} className="dingtalk">
      <header className="dingtalk-header">
        <div className="dingtalk-identity" title={`profile: ${status.profile}`}>
          <Icon name="message" />
          <span className="dingtalk-name">{status.userName || COPY.title}</span>
          {status.corpName && <span className="dingtalk-corp">{status.corpName}</span>}
        </div>
        <div className="dingtalk-agent" ref={agentRef}>
          <Button
            variant="quiet"
            size="sm"
            className="dingtalk-agent-read"
            data-on={status.agentRead ? 'true' : 'false'}
            aria-expanded={agentOpen}
            aria-haspopup="dialog"
            disabled={agentReadSaving}
            onClick={() => setAgentOpen((open) => !open)}
          >
            {COPY.agentRead} · {agentReadSaving ? COPY.agentReadSaving : status.agentRead ? COPY.agentReadOn : COPY.agentReadOff}
          </Button>
          {agentOpen && (
            <div className="dingtalk-agent-popover" role="dialog" aria-label={COPY.agentReadDialog}>
              <strong>{COPY.agentReadDialog}</strong>
              <p>{status.agentRead ? COPY.agentReadOnDescription : COPY.agentReadOffDescription}</p>
              <p className="dingtalk-agent-scope">{COPY.agentReadScope}</p>
              <div className="dingtalk-agent-actions">
                <Button variant="quiet" size="sm" onClick={() => setAgentOpen(false)}>{COPY.closeDialog}</Button>
                <Button
                  variant={status.agentRead ? 'secondary' : 'primary'}
                  size="sm"
                  disabled={agentReadSaving}
                  onClick={() => void toggleAgentRead()}
                >
                  {status.agentRead ? COPY.agentReadDisable : COPY.agentReadEnable}
                </Button>
              </div>
            </div>
          )}
        </div>
        <IconButton label={COPY.refreshConversations} size="sm" onClick={refreshList}>
          <Icon name="refresh" />
        </IconButton>
      </header>
      {agentReadError && (
        <Notice tone="bad" size="sm" role="alert">{`${COPY.agentReadFailed}：${agentReadError}`}</Notice>
      )}
      <div className="dingtalk-body" data-narrow={narrow ? 'true' : 'false'}>
        {showList && (
          <aside className="dingtalk-list" aria-label={COPY.conversationsAria}>
            <div className="dingtalk-list-head">
              <input
                type="search"
                className="dingtalk-search-input"
                value={query}
                placeholder={COPY.searchPlaceholder}
                aria-label={COPY.searchConversations}
                onChange={(event) => setQuery(event.target.value)}
              />
              <Tabs
                label={COPY.tabsLabel}
                value={mode}
                onChange={selectMode}
                items={LIST_TABS}
              />
            </div>
            <div className="dingtalk-list-scroll">
              {searchActive ? (
                <>
                  {searchState === 'loading' && <DelayedSkeletonRows loading rows={5} label={COPY.searchLoading} />}
                  {searchError && (
                    <Notice tone="bad" size="sm" role="alert" action={<Button variant="quiet" size="sm" onClick={refreshList}>{COPY.retry}</Button>}>
                      {searchError}
                    </Notice>
                  )}
                  {searchState === 'ready' && searchTruncated && (
                    <Notice tone="info" size="sm" role="status">{COPY.searchTruncated}</Notice>
                  )}
                  {searchState === 'ready' && searchResults.length === 0 && (
                    <ListEmptyState title={COPY.searchEmpty} detail={COPY.searchEmptyDetail} />
                  )}
                  {searchState === 'ready' && searchResults.length > 0 && (
                    <ul className="dingtalk-conversations">
                      {searchResults.map(renderSimpleConversation)}
                    </ul>
                  )}
                </>
              ) : mode === 'recent' ? (
                <>
                  {recentState === 'loading' && recent.length === 0 && <DelayedSkeletonRows loading rows={5} label={COPY.loadingRecent} />}
                  {recentError && (
                    <Notice tone="bad" size="sm" role="alert" action={<Button variant="quiet" size="sm" onClick={refreshList}>{COPY.retry}</Button>}>
                      {recentError}
                    </Notice>
                  )}
                  {recentState === 'ready' && recent.length === 0 && (
                    <ListEmptyState title={COPY.emptyRecent} detail={COPY.emptyRecentDetail} />
                  )}
                  {recent.length > 0 && (
                    <ul className="dingtalk-conversations">
                      {recent.map(renderConversation)}
                    </ul>
                  )}
                  {recentCursor !== null && recentState === 'ready' && (
                    <Button
                      variant="quiet"
                      size="sm"
                      className="dingtalk-load-more"
                      disabled={recentMoreLoading}
                      onClick={() => {
                        if (recentState === 'ready' && !recentMoreLoading) {
                          void loadRecent(recentCursor, recentWindow ?? undefined)
                        }
                      }}
                    >
                      {recentMoreLoading ? COPY.loadingMore : COPY.loadMoreRecent}
                    </Button>
                  )}
                </>
              ) : mode === 'unread' ? (
                <>
                  {unreadState === 'loading' && unread.length === 0 && <DelayedSkeletonRows loading rows={5} label={COPY.loadingUnread} />}
                  {unreadError && (
                    <Notice tone="bad" size="sm" role="alert" action={<Button variant="quiet" size="sm" onClick={refreshList}>{COPY.retry}</Button>}>
                      {unreadError}
                    </Notice>
                  )}
                  {unreadState === 'ready' && unread.length === 0 && (
                    <ListEmptyState title={COPY.emptyUnread} detail={COPY.emptyUnreadDetail} />
                  )}
                  {unread.length > 0 && (
                    <ul className="dingtalk-conversations">
                      {unread.map((conversation) => (
                        <li key={conversation.id}>
                          <button
                            type="button"
                            className={`dingtalk-conversation${selected?.id === conversation.id ? ' active' : ''}`}
                            aria-current={selected?.id === conversation.id ? 'true' : undefined}
                            onClick={() => openConversation({ id: conversation.id, name: conversation.name })}
                          >
                            <span className="dingtalk-conversation-row">
                              <strong className="dingtalk-conversation-name">{conversation.name}</strong>
                              <span className="dingtalk-unread-dot" aria-label={COPY.unreadLabel} />
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              ) : (
                <>
                  {mentionsState === 'loading' && mentions.length === 0 && <DelayedSkeletonRows loading rows={5} label={COPY.loadingMentions} />}
                  {mentionsError && (
                    <Notice tone="bad" size="sm" role="alert" action={<Button variant="quiet" size="sm" onClick={refreshList}>{COPY.retry}</Button>}>
                      {mentionsError}
                    </Notice>
                  )}
                  {mentionsState === 'ready' && mentions.length === 0 && (
                    <ListEmptyState title={COPY.emptyMentions} detail={COPY.emptyMentionsDetail} />
                  )}
                  {mentions.length > 0 && (
                    <ul className="dingtalk-conversations">
                      {mentions.map((hit) => (
                        <li key={`${hit.conversationId}:${hit.messageId}`}>
                          <button
                            type="button"
                            className={`dingtalk-conversation${selected?.id === hit.conversationId ? ' active' : ''}`}
                            aria-current={selected?.id === hit.conversationId ? 'true' : undefined}
                            onClick={() => openConversation({ id: hit.conversationId, name: hit.conversationName })}
                          >
                            <span className="dingtalk-conversation-row">
                              <strong className="dingtalk-conversation-name">{hit.conversationName}</strong>
                              <span className="dingtalk-conversation-time">{hit.at}</span>
                            </span>
                            <span className="dingtalk-conversation-row">
                              <span className="dingtalk-conversation-preview">{hit.senderName}：{hit.text}</span>
                              <span className="dingtalk-badge mention">{COPY.mentionAt}</span>
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )}
            </div>
          </aside>
        )}

        {showDetail && (
          <section className="dingtalk-detail" aria-label={COPY.messagesAria}>
            {selected ? (
              <>
                <div className="dingtalk-conversation-head">
                  {narrow && (
                    <IconButton label={COPY.backToList} size="sm" onClick={closeConversation}>
                      <Icon name="arrowLeft" />
                    </IconButton>
                  )}
                  <div className="dingtalk-conversation-title">
                    <strong title={selected.name}>{selected.name}</strong>
                    {kindLabel && <span>{kindLabel}</span>}
                  </div>
                  {messages.length > 0 && (
                    <Button variant="quiet" size="sm" onClick={selectAll}>
                      {allSelectableSelected
                        ? COPY.clearSelection
                        : messages.length > selectionLimit ? COPY.selectRecent(selectionLimit) : COPY.selectAll}
                    </Button>
                  )}
                  <IconButton label={COPY.refreshMessages} size="sm" disabled={messageState === 'loading'} onClick={() => void loadMessages(selected)}>
                    <Icon name="refresh" />
                  </IconButton>
                </div>
                <div className="dingtalk-messages-region" ref={regionRef}>
                  {messageState === 'loading' && messages.length === 0 && (
                    <DelayedSkeletonRows loading rows={5} label={COPY.loadingMessages} />
                  )}
                  {messageError && messageState === 'error' && (
                    <Notice
                      tone="bad"
                      role="alert"
                      action={<Button size="sm" variant="quiet" onClick={() => void loadMessages(selected)}>{COPY.retry}</Button>}
                    >
                      {errorText(messageError)}
                    </Notice>
                  )}
                  {messageState === 'ready' && messages.length === 0 && (
                    <ListEmptyState title={COPY.emptyMessages} detail={COPY.emptyMessagesDetail} />
                  )}
                  {msgHasMore && (
                    msgNextTime
                      ? (
                        <Button
                          variant="quiet"
                          size="sm"
                          className="dingtalk-load-more"
                          disabled={loadingOlder}
                          onClick={loadOlder}
                        >
                          {loadingOlder ? COPY.loadingOlder : COPY.loadOlder}
                        </Button>
                      )
                      : <p className="dingtalk-more-hint">{COPY.olderUnavailable}</p>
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
                                aria-label={COPY.selectMessage(message.senderName)}
                              />
                            </label>
                            <div className="dingtalk-message-body">
                              <div className="dingtalk-message-meta">
                                <span className="dingtalk-sender">{message.senderName}{message.mine ? COPY.mineSuffix : ''}</span>
                                <span className="dingtalk-time">{message.at}</span>
                              </div>
                              {message.quoted && (
                                <blockquote className="dingtalk-quoted">
                                  <span className="dingtalk-quoted-meta">{message.quoted.senderName} · {message.quoted.at}</span>
                                  <span className="dingtalk-quoted-text">{message.quoted.text}</span>
                                </blockquote>
                              )}
                              {message.text && <p className="dingtalk-message-text">{message.text}</p>}
                              {message.attachments.length > 0 && (
                                <div className="dingtalk-attachments">
                                  {message.attachments.map((attachment) => (
                                    <AttachmentView
                                      key={attachment.id}
                                      message={message}
                                      attachment={attachment}
                                      download={downloads[`${message.id}:${attachment.id}`]}
                                      onOpenImage={(target, image) => void openImage(target, image)}
                                      onDownload={(target, file) => void downloadFile(target, file)}
                                    />
                                  ))}
                                </div>
                              )}
                              {message.reactions && message.reactions.length > 0 && (
                                <div className="dingtalk-reactions">
                                  {message.reactions.map((reaction) => (
                                    <span key={reaction.emoji} className="dingtalk-reaction">
                                      {reaction.emoji} {reaction.count}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                  {messageState === 'ready' && !msgHasMore && messages.length > 0 && (
                    <p className="dingtalk-more-hint">{COPY.moreMessages}</p>
                  )}
                </div>
                {quoteError && <Notice tone="bad" role="alert">{quoteError}</Notice>}
                {quoteNotice && <Notice tone="info" role="status">{quoteNotice}</Notice>}
                {selectedMessages.length > 0 && (
                  <div className="dingtalk-quote-bar">
                    <span className="dingtalk-quote-count">{COPY.quoteCount(selectedMessages.length, quoteChars)}</span>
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
          <div className="dingtalk-image-overlay" role="presentation" onClick={closeImagePreview}>
            <div className="dingtalk-image-dialog" role="dialog" aria-modal="true" aria-label={COPY.imageDialog} onClick={(event) => event.stopPropagation()}>
              <div className="dingtalk-image-head">
                <strong>{imagePreview.name}</strong>
                <IconButton label={COPY.closeImage} size="sm" onClick={closeImagePreview}>
                  <Icon name="x" />
                </IconButton>
              </div>
              <div className="dingtalk-image-stage">
                {imagePreview.state === 'loading' && <p className="dingtalk-image-loading">{COPY.loadingImage}</p>}
                {imagePreview.state === 'error' && <Notice tone="bad" role="alert">{imagePreview.error}</Notice>}
                {imagePreview.state === 'ready' && (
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

function ListEmptyState({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="dingtalk-empty-state">
      <EmptyState size="row" picture="message" title={title} />
      <p className="dingtalk-empty-detail">{detail}</p>
    </div>
  )
}

function AttachmentView({
  message,
  attachment,
  download,
  onOpenImage,
  onDownload
}: {
  message: DingTalkMessage
  attachment: DingTalkAttachment
  download?: { state: 'loading' | 'ready' | 'error'; path?: string; error?: string }
  onOpenImage: (message: DingTalkMessage, attachment: DingTalkImageAttachment) => void
  onDownload: (message: DingTalkMessage, attachment: DingTalkFileAttachment) => void
}) {
  if (attachment.kind === 'image') {
    return (
      <button
        type="button"
        className="dingtalk-attachment"
        disabled={!attachment.mediaId}
        onClick={() => onOpenImage(message, attachment)}
      >
        <span className="dingtalk-attachment-name">{attachment.name}</span>
        <span className="dingtalk-attachment-meta">{formatDingTalkSize(attachment.size) ?? COPY.previewUnavailable}</span>
      </button>
    )
  }
  return (
    <button
      type="button"
      className="dingtalk-attachment dingtalk-file-card"
      disabled={download?.state === 'loading' || !attachment.mediaId}
      onClick={() => onDownload(message, attachment)}
    >
      <span className="dingtalk-file-info">
        <span className="dingtalk-attachment-name">{attachment.name}</span>
        <span className="dingtalk-attachment-meta">
          {download?.state === 'loading'
            ? COPY.downloading
            : download?.state === 'ready'
              ? COPY.fileDownloaded
              : download?.state === 'error'
                ? download.error ?? COPY.downloadFailed
                : formatDingTalkSize(attachment.size) ?? attachment.ext.toUpperCase()}
        </span>
      </span>
    </button>
  )
}
