import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ConversationSummary } from '@shared/conversation-api'
import type { ProjectChatTask } from '@shared/project-chat'
import type { ProjectMeta } from '../env'
import { ipcErrorMessage } from '../constants/ipc-error-copy'
import { PROJECT_CHAT_COPY } from '../constants/project-chat-copy'
import { SIDEBAR_SCHEDULING_COPY as copy } from '../constants/sidebar-copy'
import { useProjectChatTasks } from '../hooks/useProjectChatTasks'
import { projectTaskDetail, projectTaskNeedsAttention, projectTaskOpenable, projectTaskStatus, projectTaskTitle } from '../project-chat-task'
import { Disclosure } from './Disclosure'
import { ProjectHeading } from './ProjectHeading'
import { Icon } from './primitives/Icon'
import type { ActiveRemoteLocation, RemoteProjectGroup } from './SidebarRemoteProjects'

type OpenTask = ProjectChatTask & { conversationId: string }
export type SchedulingMatchState = 'match' | 'none' | 'pending' | 'error' | 'partial'

export interface ActiveChildTarget { hostKey: string; projectKey: string; selectionKey: string }

export function activeChildTarget(input: {
  activeCwd: string | null
  activeConversationId?: string
  activeConversationParentId?: string
  activeRemote: ActiveRemoteLocation | null
}): ActiveChildTarget | undefined {
  if (input.activeRemote?.projectChat && input.activeRemote.projectChat.conversationId !== input.activeRemote.projectChat.rootId) {
    const hostKey = `remote:${input.activeRemote.connectionId}`
    const projectKey = `${hostKey}:${input.activeRemote.cwd}`
    return { hostKey, projectKey, selectionKey: `${hostKey}\u0000${projectKey}\u0000${input.activeRemote.projectChat.rootId}\u0000${input.activeRemote.projectChat.conversationId}` }
  }
  if (input.activeCwd && input.activeConversationId && input.activeConversationParentId &&
    input.activeConversationParentId !== input.activeConversationId) {
    const projectKey = `local:${input.activeCwd}`
    return { hostKey: 'local', projectKey, selectionKey: `local\u0000${projectKey}\u0000${input.activeConversationParentId}\u0000${input.activeConversationId}` }
  }
  return undefined
}

export function projectSearchState(input: {
  query: string
  nameMatch: boolean
  visibleCount: number
  loading: boolean
  error: boolean
  partial: boolean
}): SchedulingMatchState {
  if (!input.query || input.nameMatch || input.visibleCount > 0) return 'match'
  if (input.error) return 'error'
  if (input.loading) return 'pending'
  if (input.partial) return 'partial'
  return 'none'
}

interface SchedulingProjectProps {
  projectKey: string
  cwd: string
  name: string
  hostLabel: string
  connectionId?: string
  rootId?: string
  pinned: boolean
  mainSelected: boolean
  activeChild: boolean
  activeTaskId?: string
  expanded: boolean
  query: string
  onToggle: () => void
  onOpenMain?: () => void | Promise<void>
  onNewOrdinary?: () => void
  onOpenTask?: (task: OpenTask) => void | Promise<void>
  onMatch?: (key: string, state: SchedulingMatchState) => void
}

function mainConversation(project: ProjectMeta): ConversationSummary | undefined {
  return project.conversations?.find(conversation => conversation.projectMain && !conversation.archivedAt && !conversation.deletion)
}

export function taskTone(task: ProjectChatTask): string {
  if (projectTaskNeedsAttention(task)) return 'attention'
  if (task.status === 'waiting' && task.activeRunId) return 'active'
  const status = String(task.status)
  if (status === 'running' || status === 'queued' || status === 'pending' || status === 'stopping') return 'active'
  if (status === 'completed') return 'done'
  if (status === 'failed' || status === 'stopped') return 'stopped'
  return 'unknown'
}

export function visibleProjectTasks(tasks: ProjectChatTask[], query: string, nameMatch: boolean): ProjectChatTask[] {
  return query && !nameMatch ? tasks.filter(task => [projectTaskTitle(task), task.taskId, projectTaskStatus(task), task.providerId ?? '']
    .some(value => value.toLowerCase().includes(query))) : tasks
}

function projectMatches(name: string, cwd: string, host: string, query: string): boolean {
  return !query || [name, cwd, host].some(value => value.toLowerCase().includes(query))
}

function SchedulingProject({
  projectKey, cwd, name, hostLabel, connectionId, rootId, pinned, mainSelected, activeChild, activeTaskId,
  expanded, query, onToggle, onOpenMain, onNewOrdinary, onOpenTask, onMatch
}: SchedulingProjectProps) {
  const [openError, setOpenError] = useState<string>()
  const tasksResult = useProjectChatTasks(rootId ? { cwd, rootId, ...(connectionId ? { connectionId } : {}) } : undefined)
  const tasks = tasksResult.snapshot?.tasks ?? []
  const ql = query.trim().toLowerCase()
  const nameMatch = projectMatches(name, cwd, hostLabel, ql)
  const visibleTasks = visibleProjectTasks(tasks, ql, nameMatch)
  const loadingInitial = Boolean(tasksResult.loading && !tasksResult.snapshot)
  const readFailed = Boolean(tasksResult.error)
  const partialSearch = Boolean(ql && !nameMatch && !visibleTasks.length && tasksResult.snapshot?.hasMore)
  const matchState = projectSearchState({ query: ql, nameMatch, visibleCount: visibleTasks.length, loading: loadingInitial, error: readFailed, partial: partialSearch })
  useEffect(() => {
    if (!onMatch) return
    onMatch(projectKey, matchState)
  }, [onMatch, projectKey, matchState])
  if (matchState === 'none') return null
  const count = tasksResult.snapshot ? tasks.length : 0
  const childSelected = activeChild || Boolean(activeTaskId && tasks.some(task => task.conversationId === activeTaskId))
  const openTask = async (task: OpenTask): Promise<void> => {
    if (!onOpenTask) return
    setOpenError(undefined)
    try { await onOpenTask(task) }
    catch (reason) { setOpenError(ipcErrorMessage(reason)) }
  }
  return (
    <div className={`sb-proj sb-sched-proj ${connectionId ? 'sb-remote-proj' : ''} ${childSelected ? 'has-child-selection' : ''}`}
      data-sched-project={projectKey} data-project-path={cwd}
      {...(connectionId ? { 'data-connection-id': connectionId } : {})}>
      <div className={`sb-proj-row ${mainSelected ? 'active' : ''}`}>
        <ProjectHeading
          name={name}
          label={`${name} · ${hostLabel} · ${cwd}`}
          active={mainSelected}
          current={mainSelected}
          expanded={expanded}
          count={count}
          pinned={pinned}
          projectPath={cwd}
          toggleDisabled={Boolean(ql)}
          onToggle={onToggle}
          onOpen={onOpenMain}
        />
        {onNewOrdinary && (
          <span className="sb-proj-acts">
            <button
              type="button"
              className="sb-proj-act sb-proj-new"
              title={copy.newOrdinary(name, hostLabel)}
              aria-label={copy.newOrdinary(name, hostLabel)}
              onClick={() => onNewOrdinary()}
            >
              <Icon name="plus" />
            </button>
          </span>
        )}
      </div>
      <Disclosure open={expanded}>{() => (
        <div className="sb-sched-threads">
          {openError && <div className="sb-sched-error" role="alert">{openError}</div>}
          {tasksResult.error && <div className="sb-sched-error" role="alert">
            <span>{copy.loadFailed(tasksResult.error)}</span>
            <button type="button" className="sb-sched-retry" onClick={tasksResult.refresh}>{copy.retry}</button>
          </div>}
          {tasksResult.loading && !tasksResult.snapshot && <div className="sb-sched-hint" role="status">{copy.loading}</div>}
          {tasksResult.snapshot && tasks.length === 0 && !tasksResult.error && !partialSearch &&
            <div className="sb-sched-empty">{copy.emptyThreads}</div>}
          {visibleTasks.map(task => {
            const title = projectTaskTitle(task)
            const status = projectTaskStatus(task)
            const active = Boolean(task.conversationId && activeTaskId === task.conversationId)
            const canOpen = projectTaskOpenable(task) && Boolean(onOpenTask)
            const detail = projectTaskDetail(task)
            return (
              <div className="sb-sched-thread-row" key={`${task.taskId}:${task.parentRunId}`} data-active={active ? 'true' : undefined}
                data-task-id={task.taskId} data-task-status={task.status} data-tone={taskTone(task)}>
                {canOpen
                  ? <button
                    type="button"
                    className={`sb-sched-thread${active ? ' active' : ''}`}
                    aria-current={active ? 'true' : undefined}
                    aria-label={copy.openTask(title, name, hostLabel)}
                    title={`${title} · ${detail}`}
                    onClick={() => { void openTask(task as OpenTask) }}
                  >
                    <span className="sb-sched-dot" data-tone={taskTone(task)} aria-hidden="true" />
                    <span className="sb-sched-thread-title">{title}</span>
                    <span className="sb-sched-thread-status">{status}</span>
                  </button>
                  : <div className="sb-sched-thread is-unavailable" title={`${title} · ${detail}`}>
                    <span className="sb-sched-dot" data-tone={taskTone(task)} aria-hidden="true" />
                    <span className="sb-sched-thread-title">{title}</span>
                    <span className="sb-sched-thread-status">{PROJECT_CHAT_COPY.unavailable}</span>
                  </div>}
              </div>
            )
          })}
          {partialSearch && <div className="sb-sched-more">{copy.partialSearch}</div>}
          {tasksResult.snapshot?.hasMore && !partialSearch && <div className="sb-sched-more">{copy.more}</div>}
        </div>
      )}</Disclosure>
    </div>
  )
}

interface SchedulingHost {
  key: string
  kind: 'local' | 'remote'
  label: string
  state?: string
  connectionId?: string
  projects: ProjectMeta[]
  groups: RemoteProjectGroup[]
}

export function SidebarScheduling({
  projects, remoteGroups, query, activeCwd, activeConversationId, activeProjectMain, activeConversationParentId,
  activeRemote, onOpenProjectChat, onNewProjectChat, onOpenRemoteProjectChat, onNewRemoteProjectChat,
  onOpenProjectTask, onOpenRemoteProjectTask, onClearSearch
}: {
  projects: ProjectMeta[]
  remoteGroups: RemoteProjectGroup[]
  query: string
  activeCwd: string | null
  activeConversationId?: string
  activeProjectMain?: boolean
  activeConversationParentId?: string
  activeRemote: ActiveRemoteLocation | null
  onOpenProjectChat?: (cwd: string) => void | Promise<void>
  onNewProjectChat?: (cwd: string) => void
  onOpenRemoteProjectChat?: (connectionId: string, cwd: string, rootId?: string) => void
  onNewRemoteProjectChat?: (connectionId: string, cwd: string) => void
  onOpenProjectTask?: (cwd: string, rootId: string, task: OpenTask) => void | Promise<void>
  onOpenRemoteProjectTask?: (connectionId: string, cwd: string, rootId: string, task: OpenTask) => void
  onClearSearch?: () => void
}) {
  const [collapsedHosts, setCollapsedHosts] = useState<Set<string>>(new Set())
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(new Set())
  const [matchState, setMatchState] = useState<{ q: string; states: Record<string, SchedulingMatchState> }>({ q: '', states: {} })
  const q = query.trim()
  const ql = q.toLowerCase()
  const toggleHost = (key: string): void => setCollapsedHosts(previous => {
    const next = new Set(previous)
    next.has(key) ? next.delete(key) : next.add(key)
    return next
  })
  const toggleProject = (key: string): void => setCollapsedProjects(previous => {
    const next = new Set(previous)
    next.has(key) ? next.delete(key) : next.add(key)
    return next
  })
  const localProjects = useMemo(() => projects.filter(project => project.cwd), [projects])
  const reportMatch = useCallback((key: string, state: SchedulingMatchState): void => {
    setMatchState(previous => {
      const states = previous.q === q ? previous.states : {}
      if (states[key] === state) return previous
      return { q, states: { ...states, [key]: state } }
    })
  }, [q])
  const matches = matchState.q === q ? matchState.states : {}
  const hosts = useMemo(() => {
    const result: SchedulingHost[] = []
    const localItems = localProjects.filter(project => !q || projectMatches(project.name, project.cwd, copy.localHost, ql) || Boolean(mainConversation(project)))
    if (localItems.length > 0) {
      result.push({ key: 'local', kind: 'local', label: copy.localHost, projects: localItems, groups: [] })
    }
    const byConnection = new Map<string, { connection: RemoteProjectGroup['connection']; state: RemoteProjectGroup['state']; groups: RemoteProjectGroup[] }>()
    for (const group of remoteGroups) {
      const current = byConnection.get(group.connection.id)
      if (current) current.groups.push(group)
      else byConnection.set(group.connection.id, { connection: group.connection, state: group.state, groups: [group] })
    }
    for (const [connectionId, host] of byConnection) {
      const groups = host.groups.filter(group => !q || projectMatches(group.name, group.cwd, host.connection.label, ql) ||
        Boolean(group.sessions.find(session => session.projectMain && !session.archivedAt)))
      if (groups.length === 0 && q) continue
      result.push({
        key: `remote:${connectionId}`, kind: 'remote', label: host.connection.label, state: host.state, connectionId,
        projects: [], groups
      })
    }
    return result
  }, [localProjects, remoteGroups, q, ql])
  const childTarget = activeChildTarget({ activeCwd, activeConversationId, activeConversationParentId, activeRemote })
  const childHostKey = childTarget?.hostKey
  const childProjectKey = childTarget?.projectKey
  const childSelectionKey = childTarget?.selectionKey
  useEffect(() => {
    if (!childHostKey || !childProjectKey) return
    setCollapsedHosts(previous => {
      if (!previous.has(childHostKey)) return previous
      const next = new Set(previous); next.delete(childHostKey); return next
    })
    setCollapsedProjects(previous => {
      if (!previous.has(childProjectKey)) return previous
      const next = new Set(previous); next.delete(childProjectKey); return next
    })
  }, [childHostKey, childProjectKey, childSelectionKey])
  const allKeys = hosts.flatMap(host => host.kind === 'local'
    ? host.projects.map(project => `local:${project.cwd}`)
    : host.groups.map(group => `${host.key}:${group.cwd}`))
  const states = allKeys.map(key => matches[key] ?? 'pending')
  const noSearchResult = Boolean(q) && hosts.length > 0 && states.every(state => state === 'none')
  if (hosts.length === 0) {
    return <div className="sb-sched-empty-state" role="status">
      <p>{q ? copy.emptySearch(q) : copy.emptyProjects}</p>
      {q && onClearSearch && <button type="button" className="btn btn-sm" onClick={onClearSearch}>{copy.clearSearch}</button>}
    </div>
  }
  return <>
    {noSearchResult && <div className="sb-sched-empty-state" role="status">
      <p>{copy.emptySearch(q)}</p>
      {onClearSearch && <button type="button" className="btn btn-sm" onClick={onClearSearch}>{copy.clearSearch}</button>}
    </div>}
    {hosts.map(host => {
      const hostOpen = Boolean(q) || !collapsedHosts.has(host.key)
      const connectionId = host.connectionId
      const localItems = host.projects.map(project => {
        const main = mainConversation(project)
        const key = `local:${project.cwd}`
        const mainSelected = activeCwd === project.cwd && activeProjectMain === true
        const activeChild = Boolean(activeConversationId && main?.id && activeConversationId !== main.id &&
          activeConversationParentId === main.id && activeCwd === project.cwd)
        const activeTaskId = activeConversationId && main?.id && activeConversationId !== main.id && activeCwd === project.cwd
          ? activeConversationId : undefined
        return {
          projectKey: key, cwd: project.cwd, name: project.name, hostLabel: host.label,
          rootId: main?.id, pinned: Boolean(project.pinnedAt), mainSelected, activeChild,
          activeTaskId,
          expanded: Boolean(q) || !collapsedProjects.has(key),
          onToggle: () => toggleProject(key),
          onOpenMain: onOpenProjectChat ? () => onOpenProjectChat(project.cwd) : undefined,
          onNewOrdinary: onNewProjectChat ? () => onNewProjectChat(project.cwd) : undefined,
          onOpenTask: onOpenProjectTask && main ? (task: OpenTask) => onOpenProjectTask(project.cwd, main.id, task) : undefined
        }
      })
      const remoteItems = host.groups.map(group => {
        const main = group.sessions.find(session => session.projectMain && !session.archivedAt)
        const key = `${host.key}:${group.cwd}`
        const mainSelected = Boolean(activeRemote && activeRemote.connectionId === connectionId && activeRemote.cwd === group.cwd &&
          (activeRemote.projectChat
            ? activeRemote.projectChat.rootId === main?.sessionId && activeRemote.projectChat.conversationId === main?.sessionId
            : activeRemote.projectMain === true))
        const activeRemoteConversation = activeRemote?.projectChat && activeRemote.connectionId === connectionId &&
          activeRemote.cwd === group.cwd && activeRemote.projectChat.rootId === main?.sessionId
          ? activeRemote.projectChat.conversationId : undefined
        const activeChild = Boolean(activeRemoteConversation && main?.sessionId && activeRemoteConversation !== main.sessionId)
        return {
          projectKey: key, cwd: group.cwd, name: group.name, hostLabel: host.label, connectionId,
          rootId: main?.sessionId, pinned: Boolean(group.pinnedAt), mainSelected, activeChild,
          activeTaskId: activeRemoteConversation && main?.sessionId && activeRemoteConversation !== main.sessionId ? activeRemoteConversation : undefined,
          expanded: Boolean(q) || !collapsedProjects.has(key),
          onToggle: () => toggleProject(key),
          onOpenMain: onOpenRemoteProjectChat ? () => onOpenRemoteProjectChat(connectionId!, group.cwd, main?.sessionId) : undefined,
          onNewOrdinary: onNewRemoteProjectChat ? () => onNewRemoteProjectChat(connectionId!, group.cwd) : undefined,
          onOpenTask: onOpenRemoteProjectTask && main && connectionId
            ? (task: OpenTask) => onOpenRemoteProjectTask(connectionId, group.cwd, main.sessionId, task) : undefined
        }
      })
      const hostVisible = !q || [...localItems, ...remoteItems].some(item => {
        const state = matches[item.projectKey] ?? 'pending'
        return state === 'match' || state === 'pending' || state === 'error' || state === 'partial'
      })
      return (
        <section className="sb-sched-host" key={host.key} data-sched-host={host.key} data-host-kind={host.kind}
          data-host-state={host.state} hidden={!hostVisible}>
          <button type="button" className="sb-sched-host-head" aria-expanded={hostOpen}
            aria-label={`${hostOpen ? copy.hostExpanded(host.label) : copy.hostCollapsed(host.label)} · ${copy.hostState(host.label)}`}
            disabled={Boolean(q)}
            onClick={() => toggleHost(host.key)}>
            <Icon name={host.kind === 'local' ? 'laptop' : 'server'} />
            <span className="sb-sched-host-label">{host.label}</span>
            {host.kind === 'remote' && host.state && <span className="sb-sched-host-dot" data-state={host.state}
              title={host.state === 'connected' ? copy.hostConnected : undefined} aria-hidden="true" />}
            <span className="sb-sched-rule" aria-hidden="true" />
            <Icon name={hostOpen ? 'chevronDown' : 'chevronRight'} />
          </button>
          {hostOpen && <div className="sb-sched-host-body">
            {[...localItems, ...remoteItems].map(item => <SchedulingProject key={item.projectKey} {...item} query={q} onMatch={reportMatch} />)}
          </div>}
        </section>
      )
    })}
  </>
}
