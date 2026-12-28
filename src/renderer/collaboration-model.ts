import {
  COLLABORATION_STATUS_PRIORITY,
  type CollaborationMember,
  type CollaborationRoot,
  type CollaborationRound,
  type CollaborationStatus,
  type CollaborationThread,
  type SessionCollaboration
} from '@shared/session-messaging-ipc'
import type { ConversationSummary } from '@shared/conversation-api'
import { COLLABORATION_COPY as COPY } from './constants/session-messaging-copy'
import { uiProviderLabel } from './constants/provider-copy'
import { hideFilesystemPaths, taskFallbackTitle, visibleTitle } from './task-title'

/**
 * Newer hosts record delegated lineage (taskId, parentRunId, grantId) on each
 * member. The renderer reads those fields when present; missing fields leave
 * the existing parent/child projection unchanged instead of inventing ids.
 */
export interface CollaborationMemberView extends CollaborationMember {
  taskId?: string | null
  parentRunId?: string | null
  grantId?: string | null
}

export type CollaborationDisplayStatus = CollaborationStatus | 'waiting' | 'lost'

export interface CollaborationThreadView extends CollaborationThread {
  rounds: readonly CollaborationRound[]
}

export interface CollaborationDelegation {
  taskId?: string
  parentRunId?: string
  grantId?: string
}

function optionalId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function collaborationMemberView(member: CollaborationMember): CollaborationMemberView {
  const record = member as CollaborationMember & Record<string, unknown>
  const view: CollaborationMemberView = { ...member }
  for (const key of ['taskId', 'parentRunId', 'grantId'] as const) {
    const id = optionalId(record[key])
    if (id) view[key] = id
    else delete view[key]
  }
  return view
}

export function collaborationDelegation(member: CollaborationMember): CollaborationDelegation {
  const view = collaborationMemberView(member)
  return {
    ...(view.taskId ? { taskId: view.taskId } : {}),
    ...(view.parentRunId ? { parentRunId: view.parentRunId } : {}),
    ...(view.grantId ? { grantId: view.grantId } : {})
  }
}

/**
 * Runtime hosts may report `waiting` (blocked on input/approval/child result)
 * and `lost` (disconnected, last trustworthy state retained). Unknown values
 * stay visibly unknown.
 */
export function collaborationStatus(member: CollaborationMember): CollaborationDisplayStatus | string {
  const status = String(member.status)
  return status || 'unknown'
}

export function collaborationStatusLabel(status: string): string {
  const labels = COPY.status as Readonly<Record<string, string>>
  if (!Object.prototype.hasOwnProperty.call(labels, status)) return COPY.status.unknown
  return labels[status] ?? COPY.status.unknown
}

const ENDED_COLLABORATION_STATUS: ReadonlySet<string> = new Set(['completed', 'failed', 'stopped'])

export function collaborationStatusEnded(status: string): boolean {
  return ENDED_COLLABORATION_STATUS.has(status)
}

export function collaborationStatusActive(status: string): boolean {
  return !collaborationStatusEnded(status)
}

export function collaborationStatusPriority(status: string): number {
  const priorities = COLLABORATION_STATUS_PRIORITY as Readonly<Record<string, number>>
  if (Object.prototype.hasOwnProperty.call(priorities, status)) return priorities[status] ?? 1
  if (status === 'waiting') return 4
  if (status === 'lost') return 1
  return 1
}

export function memberRowKey(member: CollaborationMember): string {
  return member.rowId ?? member.sessionKey
}

/**
 * Public title of a collaboration member. A redaction placeholder is never
 * printed as a name: prefer a safe public title, then the same-shape task
 * identity fallback. Prompt text is never recovered from logs or paths.
 */
export function collaborationTitle(member: CollaborationMember): string {
  const view = collaborationMemberView(member)
  const title = visibleTitle(view.title, view.task)
  if (title) return hideFilesystemPaths(title)
  const delegation = collaborationDelegation(member)
  return taskFallbackTitle('task', delegation.taskId)
}

/** Real task identity carried by a managed delegation summary; never inferred from a path. */
export function conversationTaskId(conversation: Pick<ConversationSummary, 'delegation'>): string | undefined {
  const taskId = conversation.delegation?.taskId?.trim()
  return taskId || undefined
}

/**
 * Public title of a managed conversation. A redaction placeholder never stands in
 * as a name: use a visible title, then the delegation task identity, then the caller's fallback.
 */
export function conversationTitle(conversation: Pick<ConversationSummary, 'title' | 'delegation'>, fallback: string, options: { hidePaths?: boolean } = {}): string {
  const clean = (value: string): string => options.hidePaths ? hideFilesystemPaths(value) : value
  const title = visibleTitle(conversation.title)
  if (title) return clean(title)
  const taskId = conversationTaskId(conversation)
  return clean(taskId ? taskFallbackTitle('task', taskId) : fallback)
}

/**
 * Attach real managed delegation lineage from ConversationSummary.delegation to
 * matching collaboration members. Members keep their own host fields; only a
 * matching conversation's taskId/parentRunId fill gaps in the display view.
 */
export function withConversationDelegations(
  tree: SessionCollaboration | undefined,
  conversations: readonly ConversationSummary[]
): SessionCollaboration | undefined {
  if (!tree) return tree
  const byConversationId = new Map<string, ConversationSummary>()
  const byTaskId = new Map<string, ConversationSummary>()
  for (const conversation of conversations) {
    byConversationId.set(conversation.id, conversation)
    if (conversation.delegation?.taskId) byTaskId.set(conversation.delegation.taskId, conversation)
  }
  let changed = false
  const members = tree.members.map((member): CollaborationMember => {
    const view = collaborationMemberView(member)
    const conversation = (view.target?.kind === 'conversation' ? byConversationId.get(view.target.conversationId) : undefined) ??
      (view.taskId ? byTaskId.get(view.taskId) : undefined)
    const delegation = conversation?.delegation
    if (!delegation) return member
    const taskId = view.taskId ?? delegation.taskId
    const parentRunId = view.parentRunId ?? delegation.parentRunId
    if (taskId === view.taskId && parentRunId === view.parentRunId) return member
    changed = true
    const enriched: CollaborationMemberView = {
      ...member,
      ...(taskId ? { taskId } : {}),
      ...(parentRunId ? { parentRunId } : {})
    }
    return enriched
  })
  const threads = tree.threads?.map((thread): CollaborationThread => {
    const conversation = (thread.target?.kind === 'conversation' ? byConversationId.get(thread.target.conversationId) : undefined) ??
      (thread.taskId ? byTaskId.get(thread.taskId) : undefined)
    const delegation = conversation?.delegation
    if (!delegation) return thread
    const taskId = thread.taskId ?? delegation.taskId
    const parentRunId = thread.parentRunId ?? delegation.parentRunId
    if (taskId === thread.taskId && parentRunId === thread.parentRunId) return thread
    changed = true
    return {
      ...thread,
      ...(taskId ? { taskId } : {}),
      ...(parentRunId ? { parentRunId } : {})
    }
  })
  return changed ? { ...tree, members, ...(threads ? { threads } : {}) } : tree
}

/** Secondary task line; hidden when it duplicates the title or is a placeholder. */
export function collaborationTask(member: CollaborationMember): string | undefined {
  const view = collaborationMemberView(member)
  const title = collaborationTitle(member)
  const task = visibleTitle(view.task)
  const hidden = task ? hideFilesystemPaths(task) : undefined
  return hidden && hidden !== title ? hidden : undefined
}

/** Distinct collaborators of a tree, excluding every row that names the root session. */
export function collaborationCollaborators(tree: SessionCollaboration): CollaborationMemberView[] {
  const root = tree.members[0]
  const collaborators = new Map<string, CollaborationMemberView>()
  for (const raw of tree.members) {
    const member = collaborationMemberView(raw)
    if (!root || member.sessionKey === root.sessionKey) continue
    const current = collaborators.get(member.sessionKey)
    const priority = collaborationStatusPriority(collaborationStatus(member))
    const currentPriority = current ? collaborationStatusPriority(collaborationStatus(current)) : -1
    if (!current || priority > currentPriority || (priority === currentPriority && member.at > current.at)) {
      collaborators.set(member.sessionKey, member)
    }
  }
  return [...collaborators.values()]
}

export function collaborationCollaboratorCount(tree: SessionCollaboration): number {
  return collaborationCollaborators(tree).length
}

export function collaborationCounts(tree: SessionCollaboration): Array<{ status: string; label: string; count: number }> {
  const counts = new Map<string, { status: string; label: string; count: number }>()
  for (const member of collaborationCollaborators(tree)) {
    const status = collaborationStatus(member)
    const current = counts.get(status)
    if (current) current.count += 1
    else counts.set(status, { status, label: collaborationStatusLabel(status), count: 1 })
  }
  return [...counts.values()]
}

export function collaborationActiveCount(tree: SessionCollaboration): number {
  return tree.pending
}

export function collaborationRootTask(root: CollaborationRoot): string {
  return hideFilesystemPaths(visibleTitle(root.task) ?? taskFallbackTitle('task', root.rootId))
}

export function collaborationMemberName(member: Pick<CollaborationMember, 'provider'> | Pick<CollaborationThread, 'provider'>): string {
  const provider = String(member.provider)
  if (provider === 'legacy_unknown') return '历史 Provider 未知'
  return uiProviderLabel(provider)
}

export function collaborationThreadTitle(thread: CollaborationThread): string {
  const title = visibleTitle(thread.title, thread.task)
  if (title) return hideFilesystemPaths(title)
  return taskFallbackTitle('task', thread.taskId ?? thread.threadId)
}

export function collaborationThreadTask(thread: CollaborationThread): string | undefined {
  const title = collaborationThreadTitle(thread)
  const task = visibleTitle(thread.task)
  const hidden = task ? hideFilesystemPaths(task) : undefined
  return hidden && hidden !== title ? hidden : undefined
}

export function collaborationThreadCurrentRound(thread: CollaborationThread): CollaborationRound {
  return thread.rounds.at(-1) ?? {
    runId: thread.taskId ?? thread.threadId,
    status: thread.status,
    at: thread.at,
    task: thread.task
  }
}

export function collaborationThreadStatus(thread: CollaborationThread): CollaborationStatus {
  return collaborationThreadCurrentRound(thread).status
}

export function collaborationThreadActive(thread: CollaborationThread): boolean {
  return collaborationStatusActive(collaborationThreadStatus(thread))
}

export function collaborationThreadRootIds(thread: CollaborationThread): string[] {
  return [...new Set([
    ...(thread.rootIds ?? []),
    thread.rootId,
    ...thread.rounds.flatMap(round => round.rootId ? [round.rootId] : [])
  ])]
}

export function collaborationThreadStopTarget(thread: CollaborationThread, rootId?: string): { rootId: string; runId: string } | undefined {
  const hasRootInfo = thread.rounds.some(round => round.rootId !== undefined)
  if (rootId) {
    if (hasRootInfo) {
      const round = [...thread.rounds].reverse().find(item => item.rootId === rootId)
      return round?.canStop === true ? { rootId, runId: round.runId } : undefined
    }
    if (!thread.canStop || thread.rootId !== rootId) return undefined
    return { rootId, runId: thread.stopRunId ?? collaborationThreadCurrentRound(thread).runId }
  }
  const currentRound = thread.rounds.at(-1)
  if (hasRootInfo) {
    if (currentRound?.canStop !== true) return undefined
    return { rootId: currentRound.rootId ?? thread.rootId, runId: currentRound.runId }
  }
  if (!thread.canStop || !currentRound) return undefined
  if (thread.stopRunId && thread.stopRunId !== currentRound.runId) return undefined
  return { rootId: thread.rootId, runId: thread.stopRunId ?? currentRound.runId }
}

export function collaborationThreads(tree: SessionCollaboration): CollaborationThreadView[] {
  const raw = tree.threads?.map(thread => ({
    ...thread,
    rounds: [...thread.rounds]
  })) ?? deriveThreadsFromMembers(tree)
  const byThread = new Map<string, CollaborationThreadView>()
  for (const thread of raw) {
    const existing = byThread.get(thread.threadId)
    if (!existing) {
      byThread.set(thread.threadId, { ...thread, rounds: [...thread.rounds] })
      continue
    }
    const merged = new Map(existing.rounds.map(round => [round.runId, round]))
    for (const round of thread.rounds) {
      const current = merged.get(round.runId)
      if (!current || round.at >= current.at) merged.set(round.runId, round)
    }
    const rounds = [...merged.values()].sort((left, right) => left.at - right.at)
    const existingAt = collaborationThreadCurrentRound(existing).at
    const threadAt = thread.rounds.at(-1)?.at ?? thread.at
    const base = threadAt >= existingAt ? thread : existing
    byThread.set(thread.threadId, { ...base, rounds })
  }
  return [...byThread.values()].sort((left, right) =>
    Number(collaborationThreadActive(right)) - Number(collaborationThreadActive(left)))
}

function deriveThreadsFromMembers(tree: SessionCollaboration): CollaborationThreadView[] {
  const root = tree.members[0]
  if (!root) return []
  const rootRowId = memberRowKey(root)
  return tree.members.slice(1).map(raw => {
    const member = collaborationMemberView(raw)
    const threadId = memberRowKey(member)
    const rounds = member.rounds?.length
      ? [...member.rounds]
      : [{ runId: member.taskId ?? threadId, status: member.status, at: member.at, task: member.task }]
    return {
      threadId,
      rootId: tree.rootId,
      rootIds: [tree.rootId],
      parentThreadId: (() => {
        const parent = member.parentRowId ?? member.parentKey
        return parent && parent !== rootRowId && parent !== root.sessionKey ? parent : null
      })(),
      sessionKey: member.sessionKey,
      parentKey: member.parentKey,
      title: member.title,
      provider: member.provider,
      status: rounds.at(-1)?.status ?? member.status,
      at: rounds.at(-1)?.at ?? member.at,
      task: rounds.at(-1)?.task ?? member.task,
      target: member.target,
      rounds,
      canStop: false,
      stopRunId: null,
      taskId: member.taskId ?? null,
      parentRunId: member.parentRunId ?? null,
      grantId: member.grantId ?? null
    }
  })
}

export function collaborationThreadCounts(threads: readonly CollaborationThread[]): { all: number; active: number; ended: number } {
  const active = threads.filter(collaborationThreadActive).length
  return { all: threads.length, active, ended: threads.length - active }
}

/** Only the authorized current round of a stoppable thread can be targeted; historical rounds and other executions stay untouched. */
export function collaborationStopTargets(
  threads: readonly CollaborationThread[],
  threadIds?: ReadonlySet<string>,
  rootId?: string
): Array<{ rootId: string; runId: string }> {
  return threads
    .filter(thread => !threadIds || threadIds.has(thread.threadId))
    .flatMap(thread => {
      const target = collaborationThreadStopTarget(thread, rootId)
      return target ? [target] : []
    })
}
