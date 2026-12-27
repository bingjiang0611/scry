import type { ProviderId } from './provider'
import type { DelegationBlockerView, DelegationResultDelivery, DelegationTaskView } from './session-delegation-delivery'

export interface ProjectChatTarget {
  rootId: string
  conversationId: string
}

export function isProjectConversationId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value)
}

export function isProjectChatTarget(value: unknown): value is ProjectChatTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const target = value as Record<string, unknown>
  return Object.keys(target).length === 2 && isProjectConversationId(target.rootId) && isProjectConversationId(target.conversationId)
}

export interface ProjectChatQuery {
  cwd: string
  rootId?: string
}

export interface ProjectChatHistoryQuery extends ProjectChatTarget {
  cwd: string
  before?: number
}

function projectPath(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && value.length <= 4096 && !value.includes('\0')
}

export function isProjectChatQuery(value: unknown): value is ProjectChatQuery {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return Object.keys(row).every(key => key === 'cwd' || key === 'rootId') && projectPath(row.cwd) &&
    (row.rootId === undefined || isProjectConversationId(row.rootId))
}

export function isProjectChatHistoryQuery(value: unknown): value is ProjectChatHistoryQuery {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { cwd, before, ...target } = value as Record<string, unknown>
  return projectPath(cwd) && isProjectChatTarget(target) &&
    (before === undefined || (typeof before === 'number' && Number.isSafeInteger(before) && before > 0))
}

export interface ProjectChatTask {
  taskId: string
  parentRunId: string
  historyRevision?: number
  title: string
  status: DelegationTaskView['status'] | 'pending'
  conversationId?: string
  providerId?: ProviderId
  agentProfileId?: string
  activeRunId?: string
  blocker?: DelegationBlockerView['kind']
  waitingFor?: DelegationTaskView['waitingFor']
  delivery?: DelegationResultDelivery['state']
}

export interface ProjectChatSnapshot {
  cwd: string
  rootId: string
  historyRevision?: number
  delegationDisabled?: true
  providerId?: ProviderId
  agentProfileId?: string
  activeRunId?: string
  tasks: ProjectChatTask[]
  hasMore: boolean
}
