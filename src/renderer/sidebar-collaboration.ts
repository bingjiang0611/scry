import type { ConversationSummary } from '@shared/conversation-api'
import type { CollaborationMember, CollaborationStatus, SessionCollaboration } from '@shared/session-messaging-ipc'
import type { SessionMeta } from './env'
import { collaborationMemberView } from './collaboration-model'

function optionalString(record: object, key: string): string | undefined {
  const value = (record as Record<string, unknown>)[key]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/**
 * Match a sidebar conversation row to a collaboration member. The daemon owns
 * session keys; the renderer matches by the same target identity the tree uses
 * and only accepts an explicit host-provided sessionKey as a secondary match.
 */
export function collaborationMemberForConversation(
  conversation: ConversationSummary,
  members: readonly CollaborationMember[]
): CollaborationMember | undefined {
  const sessionKey = optionalString(conversation, 'sessionKey')
  const taskId = conversation.delegation?.taskId?.trim()
  return members.find(member => {
    const view = collaborationMemberView(member)
    if (sessionKey && view.sessionKey === sessionKey) return true
    if (view.target?.kind === 'conversation' && view.target.conversationId === conversation.id) return true
    return Boolean(taskId && view.taskId === taskId)
  })
}

function delegationStatus(conversation: ConversationSummary): CollaborationStatus {
  if (conversation.activeRunId) return 'running'
  switch (conversation.lastRunOutcome) {
    case 'completed': return 'completed'
    case 'failed': return 'failed'
    case 'cancelled': return 'stopped'
    default: return 'unknown'
  }
}

/**
 * Group a managed delegation from the real ConversationSummary.delegation lineage
 * even when the host collaboration snapshot does not repeat it as a member. The
 * parent must be a known member in the same snapshot; no status or parent is guessed.
 */
export function delegationMemberForConversation(
  conversation: ConversationSummary,
  members: readonly CollaborationMember[]
): CollaborationMember | undefined {
  const delegation = conversation.delegation
  if (!delegation) return undefined
  const parent = members.find(member => collaborationMemberView(member).sessionKey === delegation.parentSessionKey)
  if (!parent) return undefined
  return {
    rowId: `delegation:${conversation.id}`,
    parentRowId: parent.rowId ?? null,
    sessionKey: optionalString(conversation, 'sessionKey') ?? conversation.id,
    parentKey: parent.sessionKey,
    title: conversation.title,
    provider: delegation.providerId,
    status: delegationStatus(conversation),
    task: null,
    at: 0,
    target: { kind: 'conversation', conversationId: conversation.id }
  }
}

function sessionIds(session: SessionMeta): string[] {
  return [session.externalSessionId, session.sessionId].filter((id): id is string => Boolean(id))
}

/** Match a native session row by the host-provided target (cwd + native id + profile). */
export function collaborationMemberForSession(
  cwd: string,
  session: SessionMeta,
  members: readonly CollaborationMember[]
): CollaborationMember | undefined {
  const sessionKey = optionalString(session, 'sessionKey') ?? optionalString(session, 'collaborationSessionKey')
  const localIds = sessionIds(session)
  return members.find(member => {
    const view = collaborationMemberView(member)
    if (sessionKey && view.sessionKey === sessionKey) return true
    const target = view.target
    if (!target || target.kind !== 'native') return false
    if (target.cwd !== cwd) return false
    const targetIds = [target.externalSessionId, target.sessionId].filter((id): id is string => Boolean(id))
    if (!targetIds.some(id => localIds.includes(id))) return false
    if (target.profile && session.agentProfileId && target.profile !== session.agentProfileId) return false
    return true
  })
}

export interface CollaborationRow<T> {
  key: string
  value: T
  member?: CollaborationMember
  memberKey?: string
  depth?: number
}

export interface CollaborationRowGroup<T> {
  rootMemberKey: string
  root: CollaborationRow<T>
  children: CollaborationRow<T>[]
}

/**
 * Build parent/child groups for matched rows. Rows whose parent is not present
 * in this project stay roots; nothing is dropped when a tree spans projects.
 */
export function groupCollaborationRows<T>(rows: readonly CollaborationRow<T>[]): {
  groups: CollaborationRowGroup<T>[]
  single: CollaborationRow<T>[]
} {
  const byMemberKey = new Map<string, CollaborationRow<T>>()
  for (const row of rows) {
    if (row.memberKey) byMemberKey.set(row.memberKey, row)
  }
  // Parent references may use sessionKey instead of rowId; add that alias only
  // when it does not overwrite a real row key (a session can cycle back to the root).
  for (const row of rows) {
    const sessionKey = row.member?.sessionKey
    if (sessionKey && !byMemberKey.has(sessionKey)) byMemberKey.set(sessionKey, row)
  }
  const childrenByParent = new Map<string, CollaborationRow<T>[]>()
  const roots: CollaborationRow<T>[] = []
  for (const row of rows) {
    if (!row.member || !row.memberKey) continue
    const parentKey = row.member.parentRowId ?? row.member.parentKey
    const parent = parentKey ? byMemberKey.get(parentKey) : undefined
    if (parent && parent !== row) {
      const list = childrenByParent.get(parent.memberKey!) ?? []
      list.push(row)
      childrenByParent.set(parent.memberKey!, list)
    } else {
      roots.push(row)
    }
  }
  const groups: CollaborationRowGroup<T>[] = []
  const single: CollaborationRow<T>[] = []
  const consumed = new Set<string>()
  for (const row of rows) {
    if (!row.member || !row.memberKey || consumed.has(row.key)) continue
    const parentKey = row.member.parentRowId ?? row.member.parentKey
    const parent = parentKey ? byMemberKey.get(parentKey) : undefined
    if (parent) continue
    const children = childrenByParent.get(row.memberKey) ?? []
    if (children.length === 0) {
      single.push(row)
      consumed.add(row.key)
      continue
    }
    // Depth-first flatten keeps nested branches visible under their parent row.
    const ordered: CollaborationRow<T>[] = []
    const visit = (parent: CollaborationRow<T>, depth: number) => {
      for (const child of childrenByParent.get(parent.memberKey!) ?? []) {
        if (consumed.has(child.key)) continue
        consumed.add(child.key)
        ordered.push({ ...child, depth })
        visit(child, depth + 1)
      }
    }
    visit(row, 1)
    consumed.add(row.key)
    groups.push({ rootMemberKey: row.memberKey, root: row, children: ordered })
  }
  for (const row of rows) {
    if (!consumed.has(row.key)) single.push(row)
  }
  const order = new Map(rows.map((row, index) => [row.key, index]))
  single.sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0))
  return { groups, single }
}

export function collaborationGroupActiveCount(tree: SessionCollaboration | undefined, rootMember: CollaborationMember): number {
  if (!tree || rootMember.sessionKey !== tree.members[0]?.sessionKey) return 0
  return tree.pending
}
