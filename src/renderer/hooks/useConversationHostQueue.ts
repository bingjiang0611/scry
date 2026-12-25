import { useCallback, useState } from 'react'
import type { ConversationSummary } from '@shared/conversation-api'
import { useHostQueueWrites } from './useHostQueueWrites'
import { useSessionHostQueueWithRelease } from './useHostQueue'

/**
 * D1: the host queue and its writes for one managed conversation. The queue belongs to
 * the conversation's own projection key, so a side chat never inherits its parent's.
 */
export function useConversationHostQueue(input: {
  conversation: ConversationSummary
  providerId?: string
  agentProfileId?: string
  activeRunId?: string
  refreshKey: string | number
  refresh: () => void
  setInput: (value: string) => void
  setError: (message: string | null) => void
}) {
  const { conversation, providerId, agentProfileId, activeRunId, refreshKey, refresh, setInput, setError } = input
  const { state, release, restartContinue } = useSessionHostQueueWithRelease({
    sessionId: conversation.id,
    ...(providerId ? { providerId } : {}),
    cwd: conversation.cwd,
    ...(agentProfileId ? { agentProfileId } : {})
  }, refreshKey)
  const [editing, setEditing] = useState<{ conversationId: string; runId: string } | null>(null)
  const editingQueuedRunId = editing?.conversationId === conversation.id ? editing.runId : null
  if (editing && editing.conversationId !== conversation.id) setEditing(null)

  const cancelEdit = useCallback((): void => {
    setEditing(null)
    setInput('')
  }, [setInput])
  const beginEdit = useCallback((runId: string, text: string): void => {
    setEditing({ conversationId: conversation.id, runId })
    setInput(text)
  }, [conversation.id, setInput])
  const writes = useHostQueueWrites({
    state,
    sessionId: conversation.id,
    refresh,
    beginEdit,
    steerQueued: async (runId, live) => {
      const steerQueuedRun = window.scry.steerQueuedRun
      if (typeof steerQueuedRun !== 'function') return { ok: false, reason: 'stale_preload' }
      return await steerQueuedRun({ runId, liveRunId: live, messageId: runId })
    },
    requeueQueued: async (runId) => await window.scry.releaseQueuedRun(runId),
    liveRunId: () => activeRunId ?? null,
    setError
  })
  return {
    hostQueue: state,
    hostQueueRelease: release,
    restartContinue,
    hostQueueActions: { ...writes, cancelEdit },
    editingQueuedRunId,
    cancelEdit,
    beginEdit,
    queueDepth: state.status === 'ready' ? state.items.length : 0
  }
}
