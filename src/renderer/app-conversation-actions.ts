import type { ConversationMetadataChange, ConversationSummary } from '@shared/conversation-api'

/**
 * Sidebar metadata writes use the same revision-checked host call as the conversation view.
 * The host publishes `conversation_changed`, so the catalog and any open view reload without
 * a second local copy of pin/archive/rename state.
 */
export function createConversationActions() {
  const update = (conversation: ConversationSummary, change: ConversationMetadataChange): Promise<void> =>
    window.scry.conversations.update(conversation.id, conversation.revision, change).then(() => undefined)
  return {
    togglePinConversation: (conversation: ConversationSummary): Promise<void> =>
      update(conversation, { kind: 'pin', pinned: !conversation.pinnedAt }),
    archiveConversation: (conversation: ConversationSummary): Promise<void> =>
      update(conversation, { kind: 'archive', archived: !conversation.archivedAt }),
    renameConversation: (conversation: ConversationSummary, title: string): Promise<void> =>
      update(conversation, { kind: 'rename', title })
  }
}
