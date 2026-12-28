import type { ProjectChatTask } from '@shared/project-chat'
import { PROJECT_CHAT_COPY as copy } from './constants/project-chat-copy'
import { uiProviderLabel } from './constants/provider-copy'
import { hideFilesystemPaths, visibleTaskTitle } from './task-title'

export function projectTaskNeedsAttention(task: ProjectChatTask): boolean {
  return Boolean(task.blocker) || task.status === 'blocked'
}

export function projectTaskStatus(task: ProjectChatTask): string {
  if (task.blocker) return copy.blocker[task.blocker]
  if (task.status === 'waiting') {
    if (task.waitingFor === 'background') return copy.background
    if (task.activeRunId) return copy.working
  }
  return copy.status[task.status] ?? copy.status.unknown
}

export function projectTaskTitle(task: ProjectChatTask): string {
  return hideFilesystemPaths(visibleTaskTitle(task.title, 'task', task.taskId))
}

export function projectTaskDetail(task: ProjectChatTask): string {
  return [task.providerId && uiProviderLabel(task.providerId), projectTaskStatus(task),
    task.delivery && copy.delivery[task.delivery]].filter(Boolean).join(' · ')
}

/** False means the host cannot address the child conversation yet; keep the row read-only. */
export function projectTaskOpenable(task: ProjectChatTask): task is ProjectChatTask & { conversationId: string } {
  return Boolean(task.conversationId)
}
