// Remote rows share local activity styling. The App refreshes host catalogs even
// for background sessions; disconnected or failed reads are not live evidence.
// Session actions execute on the owning host; cached/offline rows cannot mutate it.
import { useMemo, useRef, useState, type MouseEvent } from 'react'
import type { DesktopRemoteAPI, RemoteSessionRef } from '@shared/desktop-remote'
import type { ProjectMeta } from '../env'
import type { ProjectChatTarget } from '@shared/project-chat'
import { SESSION_MESSAGING_COPY } from '../constants/session-messaging-copy'
import { REMOTE_SESSION_COPY as copy, SIDEBAR_PROJECT_COPY as projectCopy, SIDEBAR_SESSION_COPY as sessionCopy } from '../constants/copy'
import { SessionRenameMenu, type SessionMenuTarget } from './SessionRename'
import { SidebarProjectMenu } from './SidebarProjectMenu'
import { ProjectDialog } from './SidebarProjectDialog'
import { providerIdForAgentId } from '@shared/runtime'
import { basename, relTime } from '../format'
import { useDesktopConnections } from '../hooks/useDesktopConnections'
import { pointerAnchor } from '../hooks/useOverlayPosition'
import { refreshRemoteCatalog } from '../remote-catalog-store'
import { useRemoteCatalogs } from '../hooks/useRemoteCatalogs'
import { remoteSessionAttentionKey } from '@shared/remote-session-attention'
import { hostState } from './LocationPicker'
import { Icon } from './primitives/Icon'
import { ProjectHeading } from './ProjectHeading'
import { REMOTE_PROJECT_CHAT_COPY } from '../constants/remote-project-chat-copy'
import { ProviderGlyph } from './ProviderGlyph'
import type { ComposerDraftStore } from '../composer-drafts'
import { remoteDraftKey } from './RemoteChat'
import { SessionDraftIndicator } from './SessionDraftIndicator'
import { SidebarWorktreeMark } from './SidebarWorktreeMark'

export interface ActiveRemoteLocation {
  connectionId: string
  cwd: string
  externalSessionId?: string
  projectMain?: boolean
  projectChat?: ProjectChatTarget
}

export type RemoteProjectGroup = ReturnType<typeof useRemoteProjectGroups>[number]

function remoteGroupProjectMeta(group: RemoteProjectGroup): ProjectMeta {
  return {
    cwd: group.cwd,
    name: group.name,
    mtime: group.mtime,
    sessions: [],
    ...(group.pinnedAt ? { pinnedAt: group.pinnedAt } : {})
  }
}

export function useRemoteProjectGroups(query: string, archived = false) {
  const { connections, refreshing, error: readError } = useDesktopConnections()
  const catalogs = useRemoteCatalogs()
  const ql = query.trim().toLowerCase()
  return useMemo(() => connections.flatMap((connection) => {
    const entry = catalogs.get(connection.id)
    const catalog = entry?.catalog
    if (!catalog) return []
    const state = hostState(connection, readError ?? entry.error ?? null, refreshing || entry.stale)
    const projectsByPath = new Map(catalog.projects.map((project) => [project.path, project]))
    const removedPaths = new Set(catalog.removedProjectPaths ?? [])
    const byProject = new Map<string, RemoteSessionRef[]>()
    if (!archived) {
      const worktrees = new Set(catalog.sessions.filter(item => item.projectCwd && item.projectCwd !== item.cwd).map(item => item.cwd))
      for (const { path, label } of catalog.projects) {
        if (removedPaths.has(path) || worktrees.has(path)) continue
        if (!ql || [path, label, connection.label].some(value => value.toLowerCase().includes(ql))) byProject.set(path, [])
      }
    }
    for (const session of catalog.sessions) {
      if (Boolean(session.archivedAt) !== archived || (!session.externalSessionId && (archived || !session.projectMain))) continue
      const groupCwd = session.projectMain ? session.cwd : session.projectCwd ?? session.cwd
      if (!archived && removedPaths.has(groupCwd)) continue
      const name = projectsByPath.get(groupCwd)?.label ?? basename(groupCwd)
      if (ql && !session.label.toLowerCase().includes(ql) && !name.toLowerCase().includes(ql) && !groupCwd.toLowerCase().includes(ql) && !connection.label.toLowerCase().includes(ql)) continue
      byProject.set(groupCwd, [...(byProject.get(groupCwd) ?? []), session])
    }
    return [...byProject].map(([cwd, sessions]) => {
      const projectRef = projectsByPath.get(cwd)
      return {
        key: JSON.stringify([connection.id, cwd]),
        connection,
        state,
        ...(entry?.unreadSessionKeys ? { unreadSessionKeys: entry.unreadSessionKeys } : {}),
        cwd,
        name: projectRef?.label ?? basename(cwd),
        ...(projectRef?.pinnedAt ? { pinnedAt: projectRef.pinnedAt } : {}),
        mtime: Math.max(0, ...sessions.map((session) => session.ts)),
        canManage: catalog.sessionActions === true && state === 'connected',
        canManageProjects: catalog.projectActions === true && state === 'connected',
        canDelete: catalog.sessionDelete === true && state === 'connected',
        needsUpgrade: catalog.sessionActions !== true && state === 'connected',
        needsProjectUpgrade: catalog.projectActions !== true && state === 'connected',
        sessions: sessions.sort((left, right) => (right.pinnedAt ?? 0) - (left.pinnedAt ?? 0) || right.ts - left.ts)
      }
    })
  }), [connections, catalogs, ql, readError, refreshing, archived])
}

export function SidebarRemoteProjects({
  groups,
  layout = 'projects',
  active,
  draftStore,
  collapsed,
  onToggle,
  onPickSession,
  onNewProjectChat,
  onOpenProjectChat,
  onArchiveSession,
  onArchivedSession,
  onRemovedProject
}: {
  groups: RemoteProjectGroup[]
  layout?: 'projects' | 'activity'
  active: ActiveRemoteLocation | null
  draftStore?: ComposerDraftStore
  collapsed: ReadonlySet<string>
  onToggle: (key: string) => void
  onPickSession: (connectionId: string, session: RemoteSessionRef) => void
  onNewProjectChat: (connectionId: string, cwd: string) => void
  onOpenProjectChat?: (connectionId: string, cwd: string) => void
  onArchiveSession?: (connectionId: string, session: RemoteSessionRef) => void
  onArchivedSession?: (connectionId: string, session: RemoteSessionRef) => void
  onRemovedProject?: (connectionId: string, cwd: string) => void
}) {
  const catalogs = useRemoteCatalogs()
  const [menu, setMenu] = useState<{ group: RemoteProjectGroup; session: RemoteSessionRef; target: SessionMenuTarget } | null>(null)
  const [projectMenu, setProjectMenu] = useState<{ group: RemoteProjectGroup; anchor: HTMLElement } | null>(null)
  const [projectDialog, setProjectDialog] = useState<{ mode: 'rename' | 'remove'; group: RemoteProjectGroup } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const writing = useRef(false)
  const closeMenu = (): void => {
    const trigger = menu?.target.trigger
    setMenu(null)
    window.requestAnimationFrame(() => { if (trigger?.isConnected) trigger.focus() })
  }
  const closeProjectMenu = (restoreFocus = true): void => {
    const trigger = projectMenu?.anchor
    setProjectMenu(null)
    if (restoreFocus) window.requestAnimationFrame(() => { if (trigger?.isConnected) trigger.focus() })
  }
  const openMenu = (event: MouseEvent<HTMLButtonElement>, group: RemoteProjectGroup, session: RemoteSessionRef): void => {
    event.preventDefault()
    if (!group.canManage) return
    const trigger = event.currentTarget
    const providerId = providerIdForAgentId(session.providerId) ?? 'legacy_unknown'
    setMenu({ group, session, target: {
      cwd: session.cwd, trigger,
      anchor: event.type === 'contextmenu' ? pointerAnchor(event.clientX, event.clientY, trigger) : trigger,
      session: { ...session, providerId,
        preview: session.label, mtime: session.ts, count: 0 }
    } })
  }
  const openProjectMenu = (event: MouseEvent<HTMLButtonElement>, group: RemoteProjectGroup): void => {
    event.preventDefault()
    if (!group.canManageProjects) return
    setProjectMenu({ group, anchor: event.currentTarget })
  }
  const change = async (group: RemoteProjectGroup, session: RemoteSessionRef,
    action: Parameters<DesktopRemoteAPI['sessionAction']>[2]): Promise<void> => {
    if (writing.current || !group.canManage) throw new Error(copy.projectActionBlocked)
    writing.current = true; setPending(true); setError(null)
    if (action.kind === 'archive' && action.archived) onArchiveSession?.(group.connection.id, session)
    try {
      const changed = await window.scry.desktopRemote.sessionAction(group.connection.id, {
        cwd: session.cwd, providerId: session.providerId, agentProfileId: session.agentProfileId,
        externalSessionId: session.externalSessionId
      }, action)
      if (!changed) throw new Error(copy.updateUnconfirmed)
      if (action.kind === 'archive' && action.archived) onArchivedSession?.(group.connection.id, session)
    } finally {
      writing.current = false; setPending(false)
      // An error may follow a committed write. Read back; never repeat the write.
      void refreshRemoteCatalog(group.connection.id)
    }
  }
  const changeProject = async (group: RemoteProjectGroup,
    action: Parameters<DesktopRemoteAPI['projectAction']>[2]): Promise<void> => {
    if (writing.current || !group.canManageProjects) throw new Error(copy.projectActionBlocked)
    writing.current = true; setPending(true); setError(null)
    try {
      const changed = await window.scry.desktopRemote.projectAction(group.connection.id, group.cwd, action)
      if (!changed) throw new Error(copy.projectUpdateUnconfirmed)
      if (action.kind === 'remove') onRemovedProject?.(group.connection.id, group.cwd)
    } finally {
      writing.current = false; setPending(false)
      void refreshRemoteCatalog(group.connection.id)
    }
  }
  const dispatch = (group: RemoteProjectGroup, session: RemoteSessionRef,
    action: Parameters<DesktopRemoteAPI['sessionAction']>[2]): void => {
    void change(group, session, action).catch(reason => setError(reason instanceof Error ? reason.message : String(reason)))
  }
  const dispatchProject = (group: RemoteProjectGroup,
    action: Parameters<DesktopRemoteAPI['projectAction']>[2]): void => {
    void changeProject(group, action).catch(reason => setError(reason instanceof Error ? reason.message : String(reason)))
  }
  return (
    <>
      {error && <div className="sb-catalog-warning" role="alert">{error}</div>}
      {groups.map((group) => {
        const open = layout === 'activity' || !collapsed.has(group.key)
        const sessions = layout === 'activity' ? group.sessions : group.sessions.filter(item => !item.projectMain)
        const projectSelected = active?.connectionId === group.connection.id && active.cwd === group.cwd && active.projectMain === true
        const manageTitle = group.canManageProjects
          ? projectCopy.manage(group.name)
          : group.needsProjectUpgrade
            ? copy.projectUpgrade(group.connection.label)
            : copy.manageUnavailable(group.connection.label)
        return (
          <div key={group.key} className={`sb-proj sb-remote-proj ${open ? 'open' : ''}`} data-connection-id={group.connection.id}>
            {layout === 'projects' && <div className={`sb-proj-row ${projectSelected ? 'active' : ''}`}>
              <ProjectHeading name={group.name} label={`${group.name} · ${group.connection.label} · ${group.cwd}`}
                active={projectSelected} expanded={open} count={sessions.length} pinned={Boolean(group.pinnedAt)}
                onToggle={() => onToggle(group.key)}
                onOpen={onOpenProjectChat ? () => onOpenProjectChat(group.connection.id, group.cwd) : undefined}
                host={<span className="sb-host-tag" data-state={group.state}
                  title={REMOTE_PROJECT_CHAT_COPY.onHost(group.connection.label)}>{group.connection.label}</span>} />
              <span className="sb-proj-acts">
                <button
                  type="button"
                  className="sb-proj-act sb-proj-new"
                  title={copy.newProjectChat(group.connection.label, group.name)}
                  aria-label={copy.newProjectChat(group.connection.label, group.name)}
                  onClick={() => onNewProjectChat(group.connection.id, group.cwd)}
                >
                  <Icon name="plus" />
                </button>
                <button
                  type="button"
                  className="sb-proj-act sb-proj-more"
                  aria-haspopup="menu"
                  disabled={!group.canManageProjects || pending}
                  title={manageTitle}
                  aria-label={projectCopy.manageLabel(group.name, group.cwd)}
                  onClick={(event) => openProjectMenu(event, group)}
                >
                  {projectCopy.moreGlyph}
                </button>
              </span>
            </div>}
            {open && (
              <div className="sb-sess-list">
                {group.needsUpgrade && <p className="sb-empty" role="status">{copy.upgrade(group.connection.label)}</p>}
                {sessions.map((session) => {
                  const main = session.projectMain ? { rootId: session.sessionId, conversationId: session.sessionId } : undefined
                  const selected = main ? projectSelected : active?.connectionId === group.connection.id && active.cwd === session.cwd &&
                    !active.projectMain && active.externalSessionId === session.externalSessionId
                  const provider = providerIdForAgentId(session.providerId)
                  const running = group.state === 'connected' && session.isActive === true
                  // A blocked run is still active; the host reports how many questions it waits on.
                  const waitingAnswer = running ? session.pendingQuestions ?? 0 : 0
                  const unread = catalogs.get(group.connection.id)?.unreadSessionKeys?.has(remoteSessionAttentionKey(group.connection.id, session))
                  const worktree = Boolean(session.projectCwd && session.projectCwd !== session.cwd)
                  return (
                    <div className="sb-sess-row" key={session.sessionId} data-active={selected ? 'true' : undefined} data-run-state={running ? (waitingAnswer > 0 ? 'waiting' : 'running') : session.lastRunOutcome}>
                      <button
                        type="button"
                        className={['sb-sess', selected && 'active', running && 'running', waitingAnswer > 0 && 'waiting', unread && 'unread'].filter(Boolean).join(' ')}
                        data-provider={session.providerId}
                        data-remote-session={main ? undefined : session.externalSessionId}
                        data-remote-project-main={main?.rootId}
                        aria-current={selected ? 'true' : undefined}
                        title={`${session.label}\n${group.connection.label} · ${session.cwd}`}
                        onContextMenu={main ? undefined : (event) => openMenu(event, group, session)}
                        onClick={() => onPickSession(group.connection.id, session)}
                      >
                        <span className="sb-session-main">
                          {draftStore && <SessionDraftIndicator store={draftStore} draftKey={remoteDraftKey(group.connection.id, session.cwd, session.externalSessionId, main)} />}
                          <span className="sb-sesstext">{session.label || sessionCopy.noPreview}</span>
                        </span>
                        <span className="sb-session-meta">
                          {provider ? <ProviderGlyph className="sb-provider" provider={provider} /> : <Icon name="cube" className="sb-provider" />}
                          {worktree && <SidebarWorktreeMark />}
                          {layout === 'activity' && <span className="sb-host-tag" data-state={group.state}><Icon name="laptop" />{group.connection.label}</span>}
                          {session.needsDesktopApproval && group.state === 'connected'
                            ? <span className="sb-question-pending" role="status">{SESSION_MESSAGING_COPY.grant.desktop}</span>
                            : <span className="sb-sesstime">{relTime(session.ts)}</span>}
                          {running && <span className="sb-running sb-sr-only" role="status"
                            aria-label={waitingAnswer > 0 ? copy.waitingAnswerLabel(waitingAnswer) : copy.runningLabel}
                            title={waitingAnswer > 0 ? copy.waitingAnswerLabel(waitingAnswer) : copy.runningLabel}>{waitingAnswer > 0 ? copy.waitingAnswerLabel(waitingAnswer) : copy.runningLabel}</span>}
                          {unread && <span className="sb-unread" role="status" aria-label={copy.unreadResult} title={copy.unreadResult} />}
                        </span>
                      </button>
                      {!main && <span className="sb-sess-acts" title={!group.canManage ? copy.upgrade(group.connection.label) : undefined}>
                        <button type="button" className="sb-act" aria-haspopup="menu" disabled={!group.canManage || pending}
                          aria-label={`会话操作：${session.label}`} onClick={event => openMenu(event, group, session)}>···</button>
                        <button type="button" className={`sb-act ${session.pinnedAt ? 'on' : ''}`} disabled={!group.canManage || pending}
                          aria-label={`${session.pinnedAt ? '取消置顶' : '置顶'}：${session.label}`} aria-pressed={Boolean(session.pinnedAt)}
                          onClick={() => dispatch(group, session, { kind: 'pin', pinned: !session.pinnedAt })}><Icon name="pin" /></button>
                        <button type="button" className="sb-act" disabled={!group.canManage || pending}
                          aria-label={copy.archiveLabel(session.label)}
                          title={copy.archiveHint}
                          onClick={() => dispatch(group, session, { kind: 'archive', archived: true })}><Icon name="archive" /></button>
                      </span>}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )
      })}
      {menu && <SessionRenameMenu target={menu.target} onClose={closeMenu}
        onRename={(_cwd, _session, title) => change(menu.group, menu.session, { kind: 'rename', title })} />}
      {projectMenu && (
        <SidebarProjectMenu
          menu={{ project: remoteGroupProjectMeta(projectMenu.group), anchor: projectMenu.anchor }}
          onClose={() => closeProjectMenu(true)}
          onNewProjectChat={() => onNewProjectChat(projectMenu.group.connection.id, projectMenu.group.cwd)}
          onToggleProjectPin={() => dispatchProject(projectMenu.group, { kind: 'pin', pinned: !projectMenu.group.pinnedAt })}
          onRenameProject={() => { setProjectDialog({ mode: 'rename', group: projectMenu.group }); closeProjectMenu(false) }}
          onRemoveProject={() => { setProjectDialog({ mode: 'remove', group: projectMenu.group }); closeProjectMenu(false) }}
        />
      )}
      {projectDialog && (
        <ProjectDialog
          key={`${projectDialog.mode}:${projectDialog.group.key}`}
          mode={projectDialog.mode}
          project={remoteGroupProjectMeta(projectDialog.group)}
          onClose={() => setProjectDialog(null)}
          onRename={async (name) => {
            try { await changeProject(projectDialog.group, { kind: 'rename', name }) }
            catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
            finally { setProjectDialog(null) }
          }}
          onRemove={async () => {
            try { await changeProject(projectDialog.group, { kind: 'remove' }) }
            catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
            finally { setProjectDialog(null) }
          }}
        />
      )}
    </>
  )
}
