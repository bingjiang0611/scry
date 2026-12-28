import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import type { ConversationSummary } from '@shared/conversation-api'
import type { CollaborationMember, SessionCollaboration } from '@shared/session-messaging-ipc'
import type { SessionProviderId } from '@shared/provider'
import type { ProjectMeta, SessionMeta } from '../env'
import { sessionMatchesSelection } from '../session-selection'
import { SIDEBAR_PROJECT_COPY as copy } from '../constants/copy'
import { Icon } from './primitives/Icon'
import { ProjectHeading } from './ProjectHeading'
import { EmptyState } from './primitives/EmptyState'
import type { RemoteProjectGroup } from './SidebarRemoteProjects'
import { Disclosure } from './Disclosure'
import { useFlipList } from '../hooks/useFlipList'
import { COLLABORATION_COPY } from '../constants/session-messaging-copy'
import { collaborationMemberView, collaborationTitle, collaborationMemberName, collaborationStatus, collaborationStatusLabel,
  conversationTaskId, memberRowKey } from '../collaboration-model'
import {
  collaborationGroupActiveCount, collaborationMemberForConversation, collaborationMemberForSession,
  delegationMemberForConversation, groupCollaborationRows, type CollaborationRow
} from '../sidebar-collaboration'

function SessionMotionList({ revision, children, className = 'sb-sess-list' }: { revision: unknown; children: ReactNode; className?: string }) {
  const root = useRef<HTMLDivElement>(null)
  useFlipList(root, revision)
  return <div className={className} ref={root}>{children}</div>
}

type ProjectRow = { kind: 'conversation'; conversation: ConversationSummary } | { kind: 'session'; session: SessionMeta; cwd: string }
interface CollabFoldOverride { activeChildKey: string | null; open: boolean }
type CollabFoldOverrides = Readonly<Record<string, CollabFoldOverride>>

const sessionRowIdentity = (cwd: string, session: SessionMeta): string =>
  `session:${cwd}:${session.providerId}:${session.agentProfileId ?? ''}:${session.sessionId}`

function collabRowIdentity(row: ProjectRow): string {
  return row.kind === 'conversation'
    ? `conversation:${row.conversation.id}`
    : sessionRowIdentity(row.cwd, row.session)
}

export function pruneCollabFoldOverrides(overrides: CollabFoldOverrides, activeRowKey: string | null): Record<string, CollabFoldOverride> {
  const next: Record<string, CollabFoldOverride> = {}
  for (const [key, entry] of Object.entries(overrides)) {
    if (entry.activeChildKey === null || entry.activeChildKey === activeRowKey) next[key] = entry
  }
  return next
}

export function collabFoldOpen(overrides: CollabFoldOverrides, groupKey: string, activeChildKey: string | null): boolean {
  const override = overrides[groupKey]
  if (override && override.activeChildKey === activeChildKey) return override.open
  return activeChildKey !== null
}

export function SidebarProjects({
  projects, projectsError = null, canShowEmpty = true, q, remoteGroups, showRemote, activeCwd, activeSessionId,
  activeConversationId, activeProjectMain, activeProviderId, activeAgentProfileId, collapsed, toggle, onOpenProjectChat,
  onNewProjectChat, openProjectMenu, renderSession, renderConversation, renderRemoteProject,
  onClearSearch, onChooseFolder, onRetryProjects, collaboration
}: {
  projects: ProjectMeta[]
  projectsError?: string | null
  canShowEmpty?: boolean
  q: string
  onClearSearch?: () => void
  onChooseFolder?: () => void
  onRetryProjects?: () => void
  remoteGroups: RemoteProjectGroup[]
  showRemote: boolean
  activeCwd: string | null
  activeSessionId: string | null
  activeConversationId?: string
  activeProjectMain?: boolean
  onOpenProjectChat?: (cwd: string) => Promise<void>
  activeProviderId?: SessionProviderId
  activeAgentProfileId?: string
  collapsed: ReadonlySet<string>
  toggle: (key: string) => void
  onNewProjectChat?: (cwd: string) => void
  openProjectMenu: (event: MouseEvent<HTMLButtonElement>, project: ProjectMeta) => void
  renderSession: (cwd: string, session: SessionMeta, projectName: string, showProjectName?: boolean, motionKey?: string) => ReactNode
  renderConversation: (conversation: ConversationSummary) => ReactNode
  renderRemoteProject: (project: RemoteProjectGroup) => ReactNode
  collaboration?: SessionCollaboration
}) {
  const ql = q.trim().toLowerCase()
  const { pinned, filtered } = useMemo(() => {
    const matches = (session: SessionMeta): boolean => !ql || session.preview.toLowerCase().includes(ql)
    const pinned = projects
      .flatMap((project) => project.sessions
        .filter((session) => session.pinnedAt && matches(session))
        .map((session) => ({ session, cwd: session.cwd ?? project.cwd, name: project.name })))
      .sort((a, b) => (b.session.pinnedAt ?? 0) - (a.session.pinnedAt ?? 0))
    const pinnedRows = [
      ...pinned.map(row => ({ kind: 'native' as const, ...row, pinnedAt: row.session.pinnedAt ?? 0 })),
      // A side-chat child is shown under its parent row and in its own group, never as a
      // root conversation: the root list stays the list of sources.
      ...projects.flatMap(project => (project.conversations ?? []).filter(conversation => conversation.pinnedAt && !conversation.archivedAt &&
        !conversation.sideChat && !conversation.projectMain &&
        (!ql || conversation.title.toLowerCase().includes(ql) || project.cwd.toLowerCase().includes(ql)))
        .map(conversation => ({ kind: 'conversation' as const, conversation, pinnedAt: conversation.pinnedAt ?? 0 })))
    ].sort((a, b) => b.pinnedAt - a.pinnedAt)
    const filtered = projects
      .map((project) => ({
        ...project,
        conversations: (project.conversations ?? []).filter((conversation) => !conversation.pinnedAt && !conversation.archivedAt &&
          !conversation.sideChat && !conversation.projectMain && (!ql || conversation.title.toLowerCase().includes(ql) || project.cwd.toLowerCase().includes(ql))),
        projectMatch: !ql || project.name.toLowerCase().includes(ql) || project.cwd.toLowerCase().includes(ql),
        sessions: project.sessions.filter((session) => !session.pinnedAt && matches(session))
      }))
      .filter((project) => project.projectMatch || project.sessions.length > 0 || project.conversations.length > 0)
    return { pinned: pinnedRows, filtered }
  }, [projects, ql])
  // Remote projects must not live in a separate tail section below every local root.
  const projectGroups = [
    ...filtered.map((project) => ({ kind: 'local' as const, project, cwd: project.cwd, pinnedAt: project.pinnedAt, mtime: project.mtime })),
    ...(showRemote ? remoteGroups.map((project) => ({ kind: 'remote' as const, project, cwd: project.cwd, pinnedAt: project.pinnedAt, mtime: project.mtime })) : [])
  ].sort((a, b) =>
    Number(!a.cwd) - Number(!b.cwd) ||
    Number(Boolean(b.pinnedAt)) - Number(Boolean(a.pinnedAt)) ||
    (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0) ||
    b.mtime - a.mtime
  )
  const [collabFolds, setCollabFolds] = useState<CollabFoldOverrides>({})
  const selection = useMemo(() => ({
    cwd: activeCwd, sessionId: activeSessionId, providerId: activeProviderId, agentProfileId: activeAgentProfileId
  }), [activeCwd, activeSessionId, activeProviderId, activeAgentProfileId])
  const activeRowKey = useMemo(() => {
    if (activeConversationId !== undefined) return `conversation:${activeConversationId}`
    if (!activeCwd || !activeSessionId) return null
    for (const project of projects) {
      for (const session of project.sessions) {
        const cwd = session.cwd ?? project.cwd
        if (sessionMatchesSelection(cwd, session, selection)) return sessionRowIdentity(cwd, session)
      }
    }
    return null
  }, [projects, activeConversationId, activeCwd, activeSessionId, selection])
  useEffect(() => {
    setCollabFolds((current) => {
      const next = pruneCollabFoldOverrides(current, activeRowKey)
      return Object.keys(next).length === Object.keys(current).length ? current : next
    })
  }, [activeRowKey])
  const renderProjectRows = (project: ProjectMeta): ReactNode[] => {
    const members = collaboration?.members ?? []
    const sortedConversations = [...(project.conversations ?? [])].sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0))
    const raw: Array<{ key: string; value: ProjectRow; member?: CollaborationMember; memberKey?: string }> = [
      ...sortedConversations.map(conversation => {
        const member = collaborationMemberForConversation(conversation, members) ?? delegationMemberForConversation(conversation, members)
        return {
          key: `conversation:${conversation.id}`,
          value: { kind: 'conversation' as const, conversation },
          ...(member ? { member, memberKey: memberRowKey(collaborationMemberView(member)) } : {})
        }
      }),
      ...project.sessions.map(session => {
        const cwd = session.cwd ?? project.cwd
        const member = collaborationMemberForSession(cwd, session, members)
        return {
          key: sessionRowIdentity(cwd, session),
          value: { kind: 'session' as const, session, cwd },
          ...(member ? { member, memberKey: memberRowKey(collaborationMemberView(member)) } : {})
        }
      })
    ]
    const node = (row: CollaborationRow<ProjectRow>) => row.value.kind === 'conversation'
      ? renderConversation(row.value.conversation)
      : renderSession(row.value.cwd, row.value.session, project.name, false, collabRowIdentity(row.value))
    if (!collaboration) return raw.map(node)
    const { groups, single } = groupCollaborationRows(raw)
    const rowsByKey = new Map(raw.map(row => [row.key, row]))
    const positions = new Map(raw.map((row, index) => [row.key, index]))
    const orderedNodes: Array<{ index: number; node: ReactNode }> = []
    for (const group of groups) {
      const index = positions.get(group.root.key) ?? raw.length
      const rootView = collaborationMemberView(group.root.member!)
      const active = collaborationGroupActiveCount(collaboration, rootView)
      const childCount = new Set(group.children.map(child => child.member ? collaborationMemberView(child.member).sessionKey : child.key)).size
      const groupKey = `collab:${project.cwd}:${group.root.key}`
      const activeChild = group.children.find((child) => collabRowIdentity(child.value) === activeRowKey)
      const activeChildKey = activeChild ? collabRowIdentity(activeChild.value) : null
      const open = collabFoldOpen(collabFolds, groupKey, activeChildKey)
      const groupNode = <div className="sb-collab-group" data-collab-root={rootView.sessionKey}
        data-collab-root-status={collaborationStatus(rootView)}
        key={`collab:${group.root.key}`}>
        {node(group.root)}
        <details className="sb-collab-children" open={open}>
          <summary className="sb-collab-fold" title={collaborationTitle(rootView)}
            onClick={(event) => {
              event.preventDefault()
              setCollabFolds((current) => ({
                ...pruneCollabFoldOverrides(current, activeRowKey),
                [groupKey]: { activeChildKey, open: !open }
              }))
            }}>
            <span>{COLLABORATION_COPY.open(childCount)}</span>
            {active > 0 && <span className="sb-collab-active" data-state="active">{COLLABORATION_COPY.activeTasks(active)}</span>}
          </summary>
          <div className="sb-collab-children-list">
            {group.children.map((child) => {
              const childView = collaborationMemberView(child.member!)
              const status = collaborationStatus(childView)
              const meta = `${collaborationMemberName(childView)} · ${collaborationStatusLabel(status)}`
              const taskId = childView.taskId ?? (child.value.kind === 'conversation' ? conversationTaskId(child.value.conversation) : undefined)
              return <div className="sb-collab-child" data-depth={child.depth ?? 1}
                data-collab-parent={childView.parentRowId ?? childView.parentKey ?? ''}
                data-collab-status={status}
                data-task-id={taskId}
                key={`collab:${child.key}`}>
                {node(child)}
                <span className="sb-collab-meta" title={meta}>{meta}</span>
              </div>
            })}
          </div>
        </details>
      </div>
      orderedNodes.push({ index, node: groupNode })
    }
    for (const row of single) {
      const original = rowsByKey.get(row.key) ?? row
      orderedNodes.push({ index: positions.get(row.key) ?? raw.length, node: node(original) })
    }
    // Preserve the project's original row order: a group takes the position of its root row.
    return orderedNodes.sort((left, right) => left.index - right.index).map(item => item.node)
  }
  return <>
    {pinned.length > 0 && (
      <>
        <div className="sb-section">{copy.pinned}</div>
        <SessionMotionList className="sb-pinned" revision={pinned}>
          {pinned.map(row => {
            if (row.kind === 'conversation') return renderConversation(row.conversation)
            const { session, cwd, name } = row
            return renderSession(cwd, session, name, true, sessionRowIdentity(cwd, session))
          })}
        </SessionMotionList>
        <div className="sb-divider" />
      </>
    )}
    {pinned.length > 0 && <div className="sb-section sb-project-section">{copy.projects}</div>}
    {projectsError && <div data-projects-read-error="">
      <EmptyState size="card" title={copy.projectsReadFailedTitle} picture="alert" announcement="alert" className="sb-empty"
        actions={onRetryProjects ? [{ label: copy.retryProjects, onClick: onRetryProjects }] : undefined} />
    </div>}
    {canShowEmpty && !projectsError && filtered.length === 0 && pinned.length === 0 && !showRemote && (
      <EmptyState size="card" className="sb-empty" picture={ql ? undefined : 'folder'}
        announcement={ql ? 'polite' : undefined} title={ql ? copy.projectQueryEmpty(q) : copy.noProjects}
        actions={ql ? (onClearSearch ? [{ label: copy.clearSearch, onClick: onClearSearch }] : undefined)
          : (onChooseFolder ? [{ label: copy.chooseFolder, onClick: onChooseFolder }] : undefined)} />
    )}
    {projectGroups.map((group) => {
      if (group.kind === 'remote') return renderRemoteProject(group.project)
      const p = group.project
      const open = !collapsed.has(p.cwd)
      const threadCount = p.conversations.length + p.sessions.length
      const active = p.cwd ? p.cwd === activeCwd : activeCwd == null
      const projectSelected = active && (activeConversationId ? activeProjectMain === true : activeSessionId == null)
      return (
        <div key={p.cwd} className={`sb-proj ${open ? 'open' : ''}`}>
          <div className={`sb-proj-row ${projectSelected ? 'active' : ''}`}>
            <ProjectHeading name={p.name} label={copy.projectLabel(p.name, p.cwd)} active={projectSelected}
              current={projectSelected && activeProjectMain === true}
              expanded={open} count={threadCount} pinned={Boolean(p.pinnedAt)} projectPath={p.cwd}
              onToggle={() => toggle(p.cwd)}
              onOpen={p.cwd && onOpenProjectChat ? () => onOpenProjectChat(p.cwd) : undefined} />
            {p.cwd && onNewProjectChat && (
              <span className="sb-proj-acts">
                <button
                  type="button"
                  className="sb-proj-act sb-proj-new"
                  title={copy.newChat(p.name)}
                  aria-label={copy.newChatLabel(p.name, p.cwd)}
                  onClick={() => onNewProjectChat(p.cwd)}
                >
                  <Icon name="plus" />
                </button>
                <button
                  type="button"
                  className="sb-proj-act sb-proj-more"
                  title={copy.manage(p.name)}
                  aria-label={copy.manageLabel(p.name, p.cwd)}
                  onClick={(event) => openProjectMenu(event, p)}
                >
                  {copy.moreGlyph}
                </button>
              </span>
            )}
          </div>
          <Disclosure open={open}>{() => (
            <SessionMotionList revision={`${p.cwd}:${p.conversations.map(conversation => conversation.id).join(',')}:${p.sessions.map(session => sessionRowIdentity(session.cwd ?? p.cwd, session)).join(',')}`}>
              {renderProjectRows(p)}
            </SessionMotionList>
          )}</Disclosure>
        </div>
      )
    })}
  </>
}
