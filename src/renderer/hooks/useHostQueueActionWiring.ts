import { useCallback } from 'react'
import type { useAgentSession } from './useAgentSession'
import type { useIntegrations } from './useIntegrations'
import type { HostQueueActions } from '../components/chat-view/HostQueuePanel'
import type { HostQueueState } from './useHostQueue'
import { useHostQueueWrites } from './useHostQueueWrites'
import { HOST_QUEUE_COPY } from '../constants/host-queue-copy'

/**
 * D1: binds the host queue's own writes to this window's session, composer and live run. The queue is
 * the host's; this only supplies the session identity, the composer hand-off for an edit, and the
 * live run a queued message may be steered into.
 */
export function useHostQueueActionWiring(input: {
  state: HostQueueState
  sessionId: string | null
  refresh: () => void
  setInput: (value: string) => void
  setSlashHidden: (value: boolean) => void
  setComposerError: (message: string | null) => void
  session: ReturnType<typeof useAgentSession>
  integrations: ReturnType<typeof useIntegrations>
  cwd: string | null
  steerCapability: { status: string; attachments?: boolean } | null | undefined
}): HostQueueActions {
  const { state, sessionId, refresh, setInput, setSlashHidden, setComposerError, session, integrations, cwd, steerCapability } = input
  const steerQueuedText = useCallback(async (queuedRunId: string, text: string): Promise<boolean> => {
    const active = [...session.turns].reverse().find((turn) => !turn.done && !turn.error)
    const providerId = integrations.selectedProviderId ?? integrations.selectedId
    if (!active || !providerId || !sessionId) return false
    if (typeof window.scry.steer !== 'function') { setComposerError(HOST_QUEUE_COPY.steerUnsupported); return false }
    // C2: the live run's own steer decides. Without a native steer the message simply stays queued,
    // because the host will send it after this turn — the user is told, not silently re-queued.
    const result = await window.scry.steer({
      runId: active.runId, providerId, messageId: queuedRunId, prompt: text, attachments: [],
      expectedExternalSessionId: sessionId, ...(cwd ? { cwd } : {})
    })
    if (result.status !== 'accepted') {
      setComposerError(result.message || HOST_QUEUE_COPY.steerKeptQueued)
      return false
    }
    // It reached the live run, so the queue entry would be a second send of the same text.
    await window.scry.stop(queuedRunId)
    return true
  }, [session.turns, integrations.selectedProviderId, integrations.selectedId, sessionId, cwd, setComposerError])
  return useHostQueueWrites({
    state, sessionId, refresh,
    beginEdit: (text: string) => { setInput(text); setSlashHidden(true) },
    steerQueued: steerQueuedText,
    canSteer: session.busy && steerCapability?.status === 'available' && typeof window.scry.steer === 'function',
    setError: setComposerError
  })
}
