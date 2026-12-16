import type { ConversationSummary, ConversationTargetRequest } from '@shared/conversation-api'
import type { AgentInputAttachment, AgentStartRequest } from '@shared/runtime'
import { buildAgentStartRequest } from './hooks/useAgentSession-helpers'

/**
 * A managed message sent while the host is busy (or already holds entries) joins that
 * conversation's queue. Behind a live run it names that run; with no live run it names
 * the conversation itself, so a held follow-up stays on the same session key.
 */
export function conversationQueueRequest(input: {
  conversation: ConversationSummary
  target: ConversationTargetRequest
  text: string
  attachments: AgentInputAttachment[]
  activeRunId?: string
}): AgentStartRequest | null {
  const { conversation, target, text, attachments, activeRunId } = input
  return buildAgentStartRequest(text, {
    cwd: conversation.cwd,
    providerId: target.providerId,
    ...(target.agentProfileId ? { agentProfileId: target.agentProfileId } : {}),
    ...(target.model ? { model: target.model } : {}),
    ...(target.effort ? { effort: target.effort } : {}),
    ...(target.permissionMode ? { permissionMode: target.permissionMode } : {}),
    attachments,
    dispatchMode: 'queue',
    ...(activeRunId ? { queueBehindRunId: activeRunId } : { expectedExternalSessionId: conversation.id })
  })
}
