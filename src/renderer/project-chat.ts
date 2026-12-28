import type { ConversationSummary } from '@shared/conversation-api'
import type { ProjectChatQuery, ProjectChatSnapshot, ProjectChatTarget, ProjectChatTask } from '@shared/project-chat'
import { PROJECT_CHAT_COPY as copy } from './constants/project-chat-copy'

export type ProjectTaskTarget = { rootId: string; task: ProjectChatTask }
export type OpenProjectChat = (cwd: string, target?: ProjectTaskTarget) => Promise<void>

interface ProjectReader {
  projectChat?: (query: ProjectChatQuery) => Promise<ProjectChatSnapshot>
  read: (id: string) => Promise<{ summary: ConversationSummary }>
}

export function verifyProjectChat(snapshot: ProjectChatSnapshot, { cwd, rootId }: ProjectChatQuery): ProjectChatSnapshot {
  if (!snapshot?.rootId || snapshot.cwd !== cwd || !Array.isArray(snapshot.tasks) ||
    (rootId !== undefined && snapshot.rootId !== rootId)) throw new Error(copy.missing)
  return snapshot
}

/** Only an explicit project click may create the main conversation. A task
 * click rechecks the projection and the actual child before switching. */
export async function readProjectConversation(
  { projectChat, read }: ProjectReader, cwd: string, target?: ProjectTaskTarget | ProjectChatTarget, current = () => true
): Promise<ConversationSummary | null> {
  if (!projectChat) throw new Error(copy.unsupported)
  const query = target ? { cwd, rootId: target.rootId } : { cwd }
  const snapshot = verifyProjectChat(await projectChat(query), query)
  if (!current()) return null
  const restore = target && 'conversationId' in target
  const task = restore
    ? snapshot.tasks.find(row => row.conversationId === target.conversationId)
    : target?.task
  if (restore && target.conversationId !== snapshot.rootId && !task) return null
  const id = task ? task.conversationId : snapshot.rootId
  if (!id || (task && !snapshot.tasks.some(row => row.taskId === task.taskId &&
    row.parentRunId === task.parentRunId && row.conversationId === id))) throw new Error(copy.changed)
  const { summary } = await read(id)
  if (!current()) return null
  if (summary.id !== id || summary.cwd !== cwd || summary.archivedAt || summary.deletion || summary.sideChat) throw new Error(copy.changed)
  if (task) {
    const origin = summary.delegation
    if (summary.projectMain || !origin || origin.taskId !== task.taskId ||
      origin.parentRunId !== task.parentRunId || origin.parentSessionKey !== snapshot.rootId) throw new Error(copy.changed)
  } else if (!summary.projectMain) throw new Error(copy.missing)
  return summary
}

export async function openProjectConversation(
  input: ProjectReader & { current: () => boolean; pick: (summary: ConversationSummary) => void },
  cwd: string, target?: ProjectTaskTarget
): Promise<void> {
  const summary = await readProjectConversation(input, cwd, target, input.current)
  if (summary && input.current()) input.pick(summary)
}

export type ProjectChatRead = { snapshot: ProjectChatSnapshot } | { error: unknown }

/** One read at a time, plus one follow-up if the host changed during it. */
export function observeProjectChat(read: () => Promise<ProjectChatSnapshot>, show: (value: ProjectChatRead) => void) {
  let closed = false
  let reading = false
  let changed = false
  const refresh = async (): Promise<void> => {
    if (closed) return
    if (reading) { changed = true; return }
    reading = true
    do {
      changed = false
      let value: ProjectChatRead
      try { value = { snapshot: await read() } }
      catch (error) { value = { error } }
      if (!closed && !changed) show(value)
    } while (!closed && changed)
    reading = false
  }
  void refresh()
  return { refresh, close: () => { closed = true } }
}

export function watchProjectChat(query: Required<ProjectChatQuery>, show: (value: ProjectChatRead) => void) {
  const api = window.scry
  const observer = observeProjectChat(async () => {
    if (!api.conversations?.projectChat) throw new Error(copy.unsupported)
    return verifyProjectChat(await api.conversations.projectChat(query), query)
  }, show)
  const changed = () => {
    if (!document.hidden) void observer.refresh()
  }
  const subscriptions = [
    api.onDataUpdated?.(changed),
    api.onCollaborationChanged?.(changed),
    api.onQuestionAttention?.(changed),
    api.onQuestionClosed?.(changed),
    api.onTurnDone?.(changed),
    api.onError?.(changed),
    api.onBackgroundWork?.(changed)
  ]
  window.addEventListener('focus', changed)
  document.addEventListener('visibilitychange', changed)
  return {
    refresh: observer.refresh,
    close() {
      observer.close()
      subscriptions.forEach(unsubscribe => unsubscribe?.())
      window.removeEventListener('focus', changed)
      document.removeEventListener('visibilitychange', changed)
    }
  }
}
