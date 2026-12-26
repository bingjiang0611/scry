import { useState } from 'react'
import type { DeleteArchivedProgress } from '@shared/provider'
import type { ConversationSummary } from '@shared/conversation-api'

import type { ProjectMeta, SessionMeta } from '../env'

import type { DeleteArchivedSessionsResult } from '@shared/provider'
import { useDelayedFlag } from '../hooks/useDelayedFlag'
import { Icon } from './primitives/Icon'
import { useAsyncAction } from '../hooks/useAsyncAction'
import { BusyLabel } from './primitives/BusyLabel'
import { Button } from './primitives/Button'
import { CountProgress } from './primitives/CountProgress'
import { EmptyState } from './primitives/EmptyState'
import { SkeletonRows } from './primitives/Skeleton'
import { ProviderFilterSelect } from './ProviderFilterMenu'






import './archived-sessions.css'

import { ARCHIVED_SESSIONS_COPY as archivedCopy } from '../constants/copy'



const archivedAtFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: 'long',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit'
})
const rowKey = (session: SessionMeta): string => `${session.providerId}:${session.agentProfileId ?? ''}:${session.sessionId}`
const archivedAtLabel = (ms?: number): string =>
  ms == null
    ? '存档时间未知'
    : `存档于 ${archivedAtFormatter.format(new Date(ms))}`

export interface ArchivedManagedConversation {
  conversation: ConversationSummary
  projectName: string
  cwd: string
}

const DELETE_FAILURE_LABEL: Record<NonNullable<DeleteArchivedSessionsResult['failures'][number]['reason']>, string> = {
  invalid_request: '缺少 Provider 会话 id，无法删除',
  active_session: '会话正在运行',
  user_cancelled: '已取消',
  partial_failure: '部分存储删除失败，catalog 已保留供重试',
  unavailable: archivedCopy.deleteUnavailable
}

export function ArchivedChatsPanel({
  projects,
  conversations = [],
  conversationsUnavailable = false,
  loading = false,
  onRefresh,
  onOpenConversation,
  onSessionsChanged
}: {
  /** null means the legacy archived-session index failed to read. */
  projects: ProjectMeta[] | null
  conversations?: ArchivedManagedConversation[]
  conversationsUnavailable?: boolean
  loading?: boolean
  onRefresh: () => Promise<void>
  onOpenConversation?: (conversation: ConversationSummary) => void
  onSessionsChanged: () => void
}) {
  const [query, setQuery] = useState('')
  const [providerFilter, setProviderFilter] = useState<string>('all')
  const [projectFilter, setProjectFilter] = useState<string>('all')
  const [failures, setFailures] = useState<DeleteArchivedSessionsResult['failures']>([])
  const [busy, setBusy] = useState(false)
  const retry = useAsyncAction<'read'>()
  // Per-row unarchive / delete: the pressed button shows it, other writes wait, and a
  // failure stays on that row with a retry (these used to reject unhandled).
  const rowAction = useAsyncAction<string>()
  const rowBusy = busy || rowAction.pending !== null
  const showSkeleton = useDelayedFlag(loading)
  // Bulk delete is permanent and counted: never optimistic, shown as real progress.
  const [progress, setProgress] = useState<DeleteArchivedProgress | null>(null)
  const showProgress = useDelayedFlag(progress !== null && progress.done < progress.total)

  if (!projects && loading) {
    // The title does not depend on the index, so it shows at once; the rows
    // wait behind the shared delay so a fast read never flashes a skeleton.
    return (
      <>
        <div className="arch-head">
          <div className="settings-copy">
            <b>{archivedCopy.localTitle}</b>
          </div>
          <button type="button" className="arch-danger" disabled>
            <Icon name="trash" /> {archivedCopy.deleteAllLocal}
          </button>
        </div>
        <div className="arch-list" aria-busy="true">
          {showSkeleton && <SkeletonRows rows={4} meta rowHeight={60} label={archivedCopy.loading} />}
        </div>
      </>
    )
  }

  const legacyUnavailable = projects === null
  if (legacyUnavailable && conversations.length === 0 && !conversationsUnavailable) {
    return (
      <>
        <div className="arch-head"><div className="settings-copy"><b>{archivedCopy.localTitle}</b></div></div>
        <EmptyState size="card" className="arch-empty" picture="alert" title={archivedCopy.readFailed} announcement="alert"
          actions={[{ label: archivedCopy.readAgain, icon: 'refresh', busy: retry.pending !== null, onClick: () => retry.run('read', onRefresh) }]} />
      </>
    )
  }

  const legacyProjects = projects ?? []
  const total = legacyProjects.reduce((sum, project) => sum + project.sessions.length, 0)
  const ql = query.trim().toLowerCase()
  const groups = legacyProjects
    .map((project) => ({
      ...project,
      sessions: project.sessions.filter((session) =>
        (!ql || session.preview.toLowerCase().includes(ql)) &&
        (providerFilter === 'all' || session.providerId === providerFilter) &&
        (projectFilter === 'all' || (project.cwd || 'none') === projectFilter))
    }))
    .filter((project) => project.sessions.length > 0)
  const matchedSessions = groups.reduce((sum, project) => sum + project.sessions.length, 0)
  const visibleConversations = conversations.filter(({ conversation, cwd }) =>
    (!ql || conversation.title.toLowerCase().includes(ql)) &&
    (providerFilter === 'all' || conversation.lastTurn?.providerId === providerFilter) &&
    (projectFilter === 'all' || (cwd || 'none') === projectFilter))
  const matched = matchedSessions + visibleConversations.length
  const archivedCount = total + conversations.length
  const providers = [...new Set([
    ...legacyProjects.flatMap((project) => project.sessions.map((session) => session.providerId)),
    ...conversations.flatMap(({ conversation }) => conversation.lastTurn ? [conversation.lastTurn.providerId] : [])
  ])]
  const projectOptions = [...new Map([
    ...legacyProjects.map((project) => [project.cwd || 'none', project.name] as const),
    ...conversations.map(({ cwd, projectName }) => [cwd || 'none', projectName] as const)
  ]).entries()]

  const afterChange = async (): Promise<void> => {
    await onRefresh()
    onSessionsChanged()
  }

  const unarchive = (cwd: string, session: SessionMeta): void => rowAction.run(`unarchive:${rowKey(session)}`, async () => {
      await window.scry.setSessionArchived(
        {
          providerId: session.providerId,
          agentProfileId: session.agentProfileId,
          cwd,
          externalSessionId: session.externalSessionId ?? session.sessionId
        },
        false
      )
      await afterChange()
  })

  const unarchiveConversation = (conversation: ConversationSummary): void =>
    rowAction.run(`unarchive-conversation:${conversation.id}`, async () => {
      await window.scry.conversations.update(conversation.id, conversation.revision, { kind: 'archive', archived: false })
      await afterChange()
    })

  const deleteOne = (cwd: string, session: SessionMeta): void => rowAction.run(`delete:${rowKey(session)}`, async () => {
      const result = await window.scry.deleteSession({
        providerId: session.providerId,
        agentProfileId: session.agentProfileId,
        cwd,
        externalSessionId: session.externalSessionId ?? session.sessionId
      })
      if (result.ok) setFailures([])
      else if (!result.cancelled) {
        setFailures([{ preview: session.preview, reason: result.reason ?? 'partial_failure' }])
      }
      await afterChange()
  })

  const deleteAll = async (): Promise<void> => {
    setBusy(true)
    const unsubscribe = typeof window.scry.onDeleteArchivedProgress === 'function'
      ? window.scry.onDeleteArchivedProgress(setProgress)
      : () => {}
    try {
      const result = await window.scry.deleteArchivedSessions()
      setFailures(result.failures)
      await afterChange()
    } finally {
      unsubscribe()
      setProgress(null)
      setBusy(false)
    }
  }

  return (
    <>
      <div className="arch-head">
        <div className="settings-copy">
          <b>{archivedCopy.localTitle}</b>
        </div>
        {progress && showProgress
          ? <CountProgress label={archivedCopy.deleting} done={progress.done} total={progress.total} failed={progress.failed} />
          : <button
            type="button"
            className="arch-danger"
            disabled={legacyUnavailable || total === 0 || rowBusy}
            onClick={() => void deleteAll()}
          >
            <Icon name="trash" /> {archivedCopy.deleteAllLocal}
          </button>}
      </div>

      {legacyUnavailable && (
        <div className="arch-failures" role="alert">
          {archivedCopy.readFailed}
          <button type="button" disabled={retry.pending !== null} onClick={() => retry.run('read', onRefresh)}>{archivedCopy.readAgain}</button>
        </div>
      )}
      {conversationsUnavailable && (
        <div className="arch-failures" role="alert">
          {archivedCopy.conversationsReadFailed}
          <button type="button" onClick={() => retry.run('read', onRefresh)}>{archivedCopy.readAgain}</button>
        </div>
      )}

      {failures.length > 0 && (
        <div className="arch-failures" role="alert">
          {failures.length} 个会话未删除，catalog 已保留供重试：
          {failures.map((failure) => (
            <div key={`${failure.preview}:${failure.reason}`}>
              {failure.preview || '(无预览)'} — {DELETE_FAILURE_LABEL[failure.reason]}
            </div>
          ))}
        </div>
      )}

      <div className="arch-tools">
        <label className="arch-search">
          <Icon name="search" />
          <input
            placeholder="搜索已存档会话…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            aria-label="搜索已存档会话"
          />
        </label>
        <ProviderFilterSelect providers={providers} value={providerFilter} onChange={setProviderFilter} />
        <label className="arch-filter">
          <Icon name="folder" />
          <select value={projectFilter} onChange={(event) => setProjectFilter(event.target.value)} aria-label="按项目筛选">
            <option value="all">全部项目</option>
            {projectOptions.map(([cwd, name]) => (
              <option key={cwd} value={cwd}>{name}</option>
            ))}
          </select>
        </label>
      </div>

      <div className="arch-list">
        {!legacyUnavailable && !conversationsUnavailable && archivedCount === 0 && <EmptyState size="card" className="arch-empty" picture="archive" title={archivedCopy.localEmpty} />}
        {!conversationsUnavailable && archivedCount > 0 && matched === 0 && <EmptyState size="card" className="arch-empty" announcement="polite"
          title={ql ? archivedCopy.noMatches(query) : archivedCopy.noFilteredSessions}
          actions={providerFilter !== 'all' || projectFilter !== 'all'
            ? [{ label: archivedCopy.clearFilters, onClick: () => { setProviderFilter('all'); setProjectFilter('all') } }]
            : [{ label: archivedCopy.clearSearch, onClick: () => setQuery('') }]} />}
        {visibleConversations.length > 0 && (
          <section className="arch-group">
            <header className="arch-group-head">
              <Icon name="message" />
              <b>统一对话</b>
              <span className="cnt">{visibleConversations.length} 个对话</span>
            </header>
            <div className="arch-group-body">
              {visibleConversations.map(({ conversation, projectName, cwd }) => (
                <div className="arch-row" key={conversation.id}>
                  <div className="arch-row-copy">
                    <b title={conversation.title}>{conversation.title || '(无标题)'}</b>
                    <div className="arch-row-meta">
                      <span>{projectName || cwd || '不绑定项目'}</span>
                      <span>{conversation.turnCount} 轮</span>
                      <span>{archivedAtLabel(conversation.archivedAt)}</span>
                    </div>
                  </div>
                  <div className="arch-row-acts">
                    {onOpenConversation && (
                      <Button
                        size="sm"
                        variant="quiet"
                        aria-label={archivedCopy.viewConversationLabel(conversation.title)}
                        data-open-archived-conversation={conversation.id}
                        disabled={rowBusy}
                        onClick={() => onOpenConversation(conversation)}
                      >
                        {archivedCopy.viewConversation}
                      </Button>
                    )}
                    <button
                      type="button"
                      className="arch-unarch"
                      aria-label={`取消存档：${conversation.title}`}
                      aria-busy={rowAction.pending === `unarchive-conversation:${conversation.id}`}
                      disabled={rowBusy && rowAction.pending !== `unarchive-conversation:${conversation.id}`}
                      onClick={() => { if (!rowBusy) unarchiveConversation(conversation) }}
                    >
                      <BusyLabel busy={rowAction.showBusy && rowAction.pending === `unarchive-conversation:${conversation.id}`}>取消存档</BusyLabel>
                    </button>
                  </div>
                  {rowAction.error?.key === `unarchive-conversation:${conversation.id}` && (
                    <p className="arch-row-error" role="alert">
                      {rowAction.error.text}
                      <button type="button" onClick={() => { rowAction.clearError(); void afterChange() }}>刷新</button>
                    </p>
                  )}
                </div>
              ))}
            </div>
          </section>
        )}
        {groups.map((project) => (
          <section className="arch-group" key={project.cwd || 'none'}>
            <header className="arch-group-head">
              <Icon name="folder" />
              <b>{project.name}</b>
              <span className="cnt">{project.sessions.length} 个会话</span>
            </header>
            <div className="arch-group-body">
              {project.sessions.map((session) => (
                <div className="arch-row" key={`${session.providerId}:${session.agentProfileId ?? ''}:${session.sessionId}`}>
                  <div className="arch-row-copy">
                    <b title={session.preview}>{session.preview || '(无预览)'}</b>
                    <div className="arch-row-meta">
                      <span>{session.providerId === 'legacy_unknown' ? '历史?' : session.providerId}</span>
                      <span>{session.count} 轮</span>
                      <span>{archivedAtLabel(session.archivedAt)}</span>
                    </div>
                  </div>
                  <div className="arch-row-acts">
                    <button
                      type="button"
                      className="arch-del"
                      title="永久删除"
                      aria-label={`永久删除：${session.preview || '(无预览)'}`}
                      aria-busy={rowAction.pending === `delete:${rowKey(session)}`}
                      disabled={rowBusy && rowAction.pending !== `delete:${rowKey(session)}`}
                      onClick={() => { if (!rowBusy) deleteOne(session.cwd ?? project.cwd, session) }}
                    >
                      <BusyLabel busy={rowAction.showBusy && rowAction.pending === `delete:${rowKey(session)}`}><Icon name="trash" /></BusyLabel>
                    </button>
                    <button
                      type="button"
                      className="arch-unarch"
                      aria-busy={rowAction.pending === `unarchive:${rowKey(session)}`}
                      disabled={rowBusy && rowAction.pending !== `unarchive:${rowKey(session)}`}
                      onClick={() => { if (!rowBusy) unarchive(session.cwd ?? project.cwd, session) }}
                    >
                      <BusyLabel busy={rowAction.showBusy && rowAction.pending === `unarchive:${rowKey(session)}`}>取消存档</BusyLabel>
                    </button>
                  </div>
                  {rowAction.error?.key.endsWith(`:${rowKey(session)}`) && (
                    <p className="arch-row-error" role="alert">
                      {rowAction.error.text}
                      <button type="button" onClick={rowAction.retry}>重试</button>
                    </p>
                  )}
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>
    </>
  )
}
