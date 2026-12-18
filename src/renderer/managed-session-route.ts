import type { ConversationSummary } from '@shared/conversation-api'
import type { ProjectMeta } from './env'

const identitySet = (ids: readonly (string | null | undefined)[]): Set<string> =>
  new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0))

const matchesConversation = (conversation: ConversationSummary, ids: Set<string>): boolean =>
  ids.has(conversation.id) ||
  (conversation.activeRunId != null && ids.has(conversation.activeRunId)) ||
  (conversation.lastTurn != null && ids.has(conversation.lastTurn.runId))

/**
 * A managed conversation owns its run and native session under several ids. A legacy
 * session row that still points at one of them must open the conversation instead.
 */
export function conversationOwningSession(
  projects: readonly ProjectMeta[],
  ids: readonly (string | null | undefined)[]
): ConversationSummary | undefined {
  const wanted = identitySet(ids)
  if (wanted.size === 0) return undefined
  for (const project of projects) {
    for (const conversation of project.conversations ?? []) {
      if (matchesConversation(conversation, wanted)) return conversation
    }
  }
  return undefined
}

export function conversationOwningRun(
  conversations: readonly ConversationSummary[],
  ids: readonly (string | null | undefined)[]
): ConversationSummary | undefined {
  const wanted = identitySet(ids)
  return wanted.size === 0 ? undefined : conversations.find(conversation => matchesConversation(conversation, wanted))
}
