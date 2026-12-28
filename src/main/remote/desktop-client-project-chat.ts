import { isProjectConversationId, type ProjectChatHistoryQuery, type ProjectChatQuery, type ProjectChatSnapshot, type ProjectChatTask } from '../../shared/project-chat'
import { isProviderId } from '../../shared/runtime-types'
import type { RemoteHistoryTurn, RemoteHistoryTurnsPage } from '../../shared/remote-history-turns'
import { fail, record, text, validOrchestrationRunId } from './desktop-client-validation'

function runInfo(value: Record<string, unknown>) {
  const { providerId, agentProfileId, activeRunId, historyRevision } = value
  if (historyRevision !== undefined && (typeof historyRevision !== 'number' || !Number.isSafeInteger(historyRevision) ||
      historyRevision < 0)) fail('invalid_project_chat_response')
  if ((providerId !== undefined && !isProviderId(providerId)) ||
      (agentProfileId !== undefined && !text(agentProfileId, 256)) ||
      (activeRunId !== undefined && !validOrchestrationRunId(activeRunId))) fail('invalid_project_chat_response')
  return {
    ...(providerId ? { providerId } : {}), ...(agentProfileId ? { agentProfileId } : {}),
    ...(activeRunId ? { activeRunId } : {}), ...(historyRevision !== undefined ? { historyRevision } : {})
  }
}

function task(value: unknown): ProjectChatTask {
  if (!record(value)) fail('invalid_project_chat_response')
  const { taskId, parentRunId, title, status, conversationId, blocker, waitingFor, delivery } = value
  if (!text(taskId, 256) || !text(parentRunId, 256) || !text(title, 512) ||
      !oneOf(status, ['pending', 'waiting', 'blocked', 'completed', 'failed', 'unknown', 'stopped', 'taken_over', 'revoked']) ||
      (conversationId !== undefined && !isProjectConversationId(conversationId)) ||
      (blocker !== undefined && !oneOf(blocker, ['question', 'approval', 'message_approval'])) ||
      (waitingFor !== undefined && !oneOf(waitingFor, ['none', 'work', 'background'])) ||
      (delivery !== undefined && !oneOf(delivery, ['pending', 'delivered', 'confirmed', 'revoked']))) fail('invalid_project_chat_response')
  return { taskId, parentRunId, title, status, ...runInfo(value),
    ...(conversationId ? { conversationId } : {}), ...(blocker ? { blocker } : {}),
    ...(waitingFor ? { waitingFor } : {}), ...(delivery ? { delivery } : {}) }
}

function oneOf<T extends string>(value: unknown, choices: T[]): value is T {
  return choices.some(choice => value === choice)
}

export function projectSnapshot(value: unknown, query: ProjectChatQuery): ProjectChatSnapshot {
  if (!record(value) || value.cwd !== query.cwd || !isProjectConversationId(value.rootId) ||
      (value.delegationDisabled !== undefined && value.delegationDisabled !== true) ||
      (query.rootId !== undefined && query.rootId !== value.rootId) || typeof value.hasMore !== 'boolean' ||
      !Array.isArray(value.tasks) || value.tasks.length > 32) fail('invalid_project_chat_response')
  const tasks = value.tasks.map(task)
  const ids = [value.rootId, ...tasks.flatMap(item => item.conversationId ? [item.conversationId] : [])]
  if (new Set(ids).size !== ids.length) fail('invalid_project_chat_response')
  return { cwd: query.cwd, rootId: value.rootId, ...runInfo(value), tasks, hasMore: value.hasMore,
    ...(value.delegationDisabled ? { delegationDisabled: true } : {}) }
}

function historyTurn(value: unknown): RemoteHistoryTurn {
  if (!record(value) || typeof value.userText !== 'string' || !Array.isArray(value.items) || !text(value.runId, 256)) {
    fail('invalid_history_response')
  }
  const items = value.items.map(item => {
    if (!record(item) || item.kind !== 'output' || typeof item.text !== 'string') {
      fail('invalid_history_response')
    }
    return { kind: 'output' as const, text: item.text }
  })
  return { runId: value.runId, userText: value.userText, items }
}

export function projectHistoryPage(value: unknown, query: ProjectChatHistoryQuery): RemoteHistoryTurnsPage {
  if (!record(value)) fail('invalid_history_response')
  const { source, snapshot, completeness, pageComplete, offset, totalTurns, turns, hasOlder } = value
  if (source !== 'managed_conversation' || !text(snapshot, 512) || !oneOf(completeness, ['partial', 'complete']) ||
      !Array.isArray(turns) || turns.length > 200 || typeof totalTurns !== 'number' || !Number.isSafeInteger(totalTurns) ||
      typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || hasOlder !== (offset > 0) ||
      offset + turns.length !== (query.before ?? totalTurns) || offset + turns.length > totalTurns ||
      (completeness === 'complete' && turns.length !== totalTurns) ||
      (pageComplete !== undefined && (pageComplete !== true || turns.length === totalTurns)) ||
      (hasOlder && !turns.length)) fail('invalid_history_response')
  return { source, snapshot, completeness, offset, totalTurns, turns: turns.map(historyTurn), hasOlder,
    ...(pageComplete === true ? { pageComplete } : {}) }
}
