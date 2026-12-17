import type { ConversationMetadataChange, ConversationSummary } from '@shared/conversation-api'

export interface ConversationActionEffects {
  /** Apply the acknowledged host summary locally so sidebar rows need not wait for a catalog reload. */
  applySummary: (updated: ConversationSummary) => void
  /** Leave the active conversation after it has been archived. */
  onArchived: (updated: ConversationSummary) => Promise<void> | void
}

/**
 * Sidebar metadata writes use the same revision-checked host call as the conversation view.
 * The returned summary updates the sidebar immediately; the host's `conversation_changed`
 * event still reloads the catalog and any open view as the reconciliation path.
 */
export function createConversationActions(effects: ConversationActionEffects) {
  const update = async (conversation: ConversationSummary, change: ConversationMetadataChange): Promise<ConversationSummary> => {
    const updated = await window.scry.conversations.update(conversation.id, conversation.revision, change)
    effects.applySummary(updated)
    return updated
  }
  return {
    togglePinConversation: async (conversation: ConversationSummary): Promise<void> => {
      await update(conversation, { kind: 'pin', pinned: !conversation.pinnedAt })
    },
    archiveConversation: async (conversation: ConversationSummary): Promise<void> => {
      const updated = await update(conversation, { kind: 'archive', archived: !conversation.archivedAt })
      if (updated.archivedAt) await effects.onArchived(updated)
    },
    renameConversation: async (conversation: ConversationSummary, title: string): Promise<void> => {
      await update(conversation, { kind: 'rename', title })
    }
  }
}
