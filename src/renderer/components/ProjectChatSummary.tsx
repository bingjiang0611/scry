import { useId, useState } from 'react'
import type { ProjectChatSnapshot, ProjectChatTask } from '@shared/project-chat'
import type { ProviderId } from '@shared/provider'
import { PROJECT_CHAT_COPY as copy } from '../constants/project-chat-copy'
import { uiProviderLabel } from '../constants/provider-copy'
import { hideFilesystemPaths, visibleTaskTitle } from '../task-title'
import { Disclosure } from './Disclosure'
import { Button } from './primitives/Button'
import { Icon } from './primitives/Icon'
import { IconButton } from './primitives/IconButton'
import { Notice } from './primitives/Notice'
import './project-chat-summary.css'

function needsAttention(task: ProjectChatTask): boolean {
  return Boolean(task.blocker) || task.status === 'blocked'
}

function taskStatus(task: ProjectChatTask): string {
  if (task.blocker) return copy.blocker[task.blocker]
  if (task.status === 'waiting') {
    if (task.waitingFor === 'background') return copy.background
    if (task.activeRunId) return copy.working
  }
  return copy.status[task.status] ?? copy.status.unknown
}

export function ProjectChatSummary({ snapshot, onOpenTask, onRefresh, error, providerId }: {
  snapshot?: ProjectChatSnapshot
  providerId?: ProviderId
  onOpenTask: (task: ProjectChatTask) => void
  onRefresh: () => void
  error?: string
}) {
  const listId = useId()
  const [expanded, setExpanded] = useState<boolean>()
  const tasks = snapshot?.tasks ?? []
  const blocked = tasks.filter(needsAttention)
  const rest = tasks.filter(task => !needsAttention(task))
  const open = expanded ?? blocked.length > 0
  const unsupported = (snapshot?.activeRunId ? snapshot.providerId : providerId ?? snapshot?.providerId) === 'claude'
  const limitation = snapshot?.delegationDisabled ? copy.disabled : unsupported ? copy.claude : undefined
  if (!tasks.length && !error && !limitation) return null
  const counts = new Map<string, number>()
  for (const task of rest) {
    const status = taskStatus(task)
    counts.set(status, (counts.get(status) ?? 0) + 1)
  }
  return <section className="project-chat-summary" aria-label={copy.tasks}>
    {error && <Notice role="alert" tone="bad" size="sm"
      action={<Button size="sm" onClick={onRefresh}>{copy.refresh}</Button>}>{error}</Notice>}
    {limitation && <Notice role="status" size="sm">{limitation}</Notice>}
    {tasks.length > 0 && <>
      <div className="project-chat-overview">
        <Button variant="quiet" size="sm" className="project-chat-toggle" aria-expanded={open} aria-controls={listId}
          onClick={() => setExpanded(!open)}>
          <Icon name={open ? 'chevronDown' : 'chevronRight'} />
          <span>{copy.total(tasks.length, Boolean(snapshot?.hasMore))}</span>
          <span className="project-chat-counts" aria-live="polite">
            {blocked.length > 0 && <span className="project-chat-attention">{copy.blockers(blocked.length)}</span>}
            {[...counts].map(([status, count]) => <span key={status}>{status} {count}</span>)}
          </span>
        </Button>
        <IconButton size="sm" label={copy.refresh} onClick={onRefresh}><Icon name="refresh" /></IconButton>
      </div>
      <div id={listId}>
        <Disclosure open={open}>{() => <ul className="project-chat-tasks">
          {[...blocked, ...rest].map(task => {
            const title = hideFilesystemPaths(visibleTaskTitle(task.title, 'task', task.taskId))
            const detail = [task.providerId && uiProviderLabel(task.providerId), taskStatus(task),
              task.delivery && copy.delivery[task.delivery]].filter(Boolean).join(' · ')
            const body = <>
              <span className="project-chat-task-title" title={title}>{title}</span>
              <span className={needsAttention(task) ? 'project-chat-attention' : 'project-chat-task-state'}>{detail}</span>
            </>
            return <li key={task.taskId} data-task-id={task.taskId} data-parent-run-id={task.parentRunId}>
              {task.conversationId
                ? <Button variant="quiet" size="sm" className="project-chat-task" onClick={() => onOpenTask(task)}>
                  {body}<Icon name="chevronRight" />
                </Button>
                : <div className="project-chat-task">{body}<span className="project-chat-task-state">{copy.unavailable}</span></div>}
            </li>
          })}
          {snapshot?.hasMore && <li className="project-chat-task-state">{copy.more}</li>}
        </ul>}</Disclosure>
      </div>
    </>}
  </section>
}
