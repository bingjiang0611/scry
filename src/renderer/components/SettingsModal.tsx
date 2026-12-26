import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { ConversationSummary } from '@shared/conversation-api'

import type { ProjectMeta } from '../env'


import { Icon } from './primitives/Icon'
import { Tabs } from './primitives/Tabs'
import { Segmented } from './primitives/Segmented'
import { ModalCloseButton } from './primitives/ModalCloseButton'
import { MODAL_COPY } from '../constants/copy'


import { ArchivedRemoteChatsPanel } from './ArchivedRemoteChatsPanel'
import { useRemoteProjectGroups } from './SidebarRemoteProjects'
import { useDesktopConnections } from '../hooks/useDesktopConnections'
import { useRemoteCatalogs } from '../hooks/useRemoteCatalogs'
import './archived-sessions.css'
import type { AppTheme } from '../theme'
import { ModalFrame, requestModalClose } from './ModalFrame'
import { ArchivedChatsPanel, type ArchivedManagedConversation } from './ArchivedChatsPanel'
import { BackgroundServiceSettings } from './BackgroundServiceSettings'
import { basename } from '../format-text'
import { shouldReloadProjectsForDataUpdate } from '../app-model'

export type SettingsTab = 'appearance' | 'archived' | 'service'

type ArchivedIndexState =
  | { status: 'loading' }
  | { status: 'unavailable' }
  | { status: 'available'; projects: ProjectMeta[] | null; conversations: ArchivedManagedConversation[]; conversationsUnavailable: boolean }

export function SettingsModal({
  theme,
  onThemeChange,
  onClose,
  onOpenConversation,
  onSessionsChanged,
  initialTab = 'appearance'
}: {
  theme: AppTheme
  onThemeChange: (theme: AppTheme) => void
  onClose: () => void
  onOpenConversation?: (conversation: ConversationSummary) => boolean
  onSessionsChanged: () => void
  initialTab?: SettingsTab
}) {
  const titleId = useId()
  const initialTabRef = useRef<HTMLButtonElement | null>(null)
  const [tab, setTab] = useState<SettingsTab>(initialTab)
  // loading = 还没读到索引；unavailable = 读取失败。两者都不能当成 0 个已存档会话，
  // 也不能互相冒充：加载中显示成「索引不可用」等于报告一个没发生的失败。
  const [archived, setArchived] = useState<ArchivedIndexState>({ status: 'loading' })
  const refreshArchived = useCallback(async (): Promise<void> => {
    try {
      const [projectsResult, conversationsResult, projectsForNames] = await Promise.allSettled([
        window.scry.listArchivedSessions(),
        window.scry.conversations.listArchived(),
        window.scry.listProjects()
      ])
      const projects = projectsResult.status === 'fulfilled' ? projectsResult.value : null
      const conversationsUnavailable = conversationsResult.status === 'rejected'
      if (projects === null && conversationsUnavailable) {
        setArchived({ status: 'unavailable' })
        return
      }
      const projectNames = projectsForNames.status === 'fulfilled'
        ? new Map(projectsForNames.value.map((project) => [project.cwd, project.name]))
        : new Map<string, string>()
      const conversations: ArchivedManagedConversation[] = conversationsResult.status === 'fulfilled'
        ? conversationsResult.value.map((conversation) => ({
            conversation,
            projectName: projectNames.get(conversation.cwd) ?? (basename(conversation.cwd) || '不绑定项目'),
            cwd: conversation.cwd
          }))
        : []
      setArchived({ status: 'available', projects, conversations, conversationsUnavailable })
    } catch {
      setArchived({ status: 'unavailable' })
    }
  }, [])
  useEffect(() => {
    void refreshArchived()
  }, [refreshArchived])
  useEffect(() => {
    const subscribe = window.scry.onDataUpdated
    if (typeof subscribe !== 'function') return
    return subscribe((event) => {
      if (shouldReloadProjectsForDataUpdate(event)) void refreshArchived()
    })
  }, [refreshArchived])
  const remoteArchived = useRemoteProjectGroups('', true)
  const remoteHosts = useDesktopConnections()
  const catalogs = useRemoteCatalogs()
  const uncheckedHosts = remoteHosts.connections.flatMap(connection => {
    const entry = catalogs.get(connection.id)
    if (connection.state === 'connected' && entry?.catalog && !entry.error && !entry.stale) return []
    return [{ connection, failed: Boolean(entry?.error), loading: Boolean(entry?.loading) }]
  })
  const hostsIndex = remoteHosts.error ? 'failed' : !remoteHosts.loaded || remoteHosts.refreshing ? 'unread' : 'ready'
  const archivedCount = archived.status !== 'available' || !archived.projects || archived.conversationsUnavailable || hostsIndex !== 'ready' || uncheckedHosts.length
    ? undefined
    : archived.projects.reduce((sum, project) => sum + project.sessions.length, 0)
      + archived.conversations.length
      + remoteArchived.reduce((sum, group) => sum + group.sessions.length, 0)
  return (
    <ModalFrame labelledBy={titleId} initialFocusRef={initialTabRef} className="settings-modal" onClose={onClose}>
      <div className="modal-head">
        <b id={titleId}>设置</b>
        <ModalCloseButton onClick={() => requestModalClose()} aria-label={MODAL_COPY.closeSettings} />
      </div>
      <div className="settings-shell">
        <Tabs<SettingsTab>
          className="settings-rail"
          label="设置分区"
          orientation="vertical"
          value={tab}
          onChange={setTab}
          tabRef={(value, node) => { if (value === initialTab) initialTabRef.current = node }}
          items={[
            { value: 'appearance', label: <><Icon name="settings" /> 外观</> },
            { value: 'archived', label: <><Icon name="archive" /> 已存档会话</>, count: archivedCount },
            { value: 'service', label: <><Icon name="server" /> 后台服务</> }
          ].map(item => ({ ...item, value: item.value as SettingsTab, id: `${titleId}-${item.value}-tab`, controls: `${titleId}-pane` }))}
        />
        <div className="settings-pane" role="tabpanel" id={`${titleId}-pane`} aria-labelledby={`${titleId}-${tab}-tab`}>
          {tab === 'appearance' ? (
            <div className="settings-body">
              <div className="settings-copy">
                <b>外观</b>
              </div>
              <Segmented<AppTheme>
                label="界面主题"
                value={theme}
                onChange={onThemeChange}
                options={[{ value: 'light', label: '浅色' }, { value: 'dark', label: '深色' }]}
              />
            </div>
          ) : tab === 'archived' ? (
            <div className="arch-sections">
              <ArchivedChatsPanel
                projects={archived.status === 'available' ? archived.projects : null}
                conversations={archived.status === 'available' ? archived.conversations : []}
                conversationsUnavailable={archived.status === 'available' && archived.conversationsUnavailable}
                loading={archived.status === 'loading'}
                onRefresh={refreshArchived}
                onOpenConversation={onOpenConversation && (conversation => {
                  if (onOpenConversation(conversation)) requestModalClose()
                })}
                onSessionsChanged={onSessionsChanged}
              />
              <ArchivedRemoteChatsPanel groups={remoteArchived} uncheckedHosts={uncheckedHosts} hostsIndex={hostsIndex} />
            </div>
          ) : (
            <BackgroundServiceSettings />
          )}
        </div>
      </div>
    </ModalFrame>
  )
}
