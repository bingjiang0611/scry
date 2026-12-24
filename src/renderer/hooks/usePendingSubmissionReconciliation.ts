import { useEffect } from 'react'
import type { ComposerDraftStore } from '../composer-drafts'
import { reconcilePendingDrafts } from '../composer-pending'

export function usePendingSubmissionReconciliation({
  draftStore
}: {
  draftStore: ComposerDraftStore
}): void {
  useEffect(() => {
    const api = window.scry.conversations
    const reconcile = (conversationId?: string): void => {
      void reconcilePendingDrafts({ draftStore, conversationId, read: (id, beforeOrdinal) => api.read(id, beforeOrdinal) })
    }
    reconcile()
    const off = window.scry.onDataUpdated?.(event => {
      if (event?.kind === 'conversation_changed') reconcile(event.conversationId)
      else if (event?.kind === 'resynchronize') reconcile()
    })
    return () => { off?.() }
  }, [draftStore])
}
