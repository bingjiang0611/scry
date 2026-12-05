import type { useAgentSession } from './useAgentSession'
import type { HostQueueActions } from '../components/chat-view/HostQueuePanel'
import type { HostQueueState } from './useHostQueue'
import { useHostQueueWrites } from './useHostQueueWrites'

/**
 * D1: binds the host queue's writes to this window's session. The queue is the host's; this only
 * supplies the session identity, the live run a steer is aimed at, and the composer hand-off for edit.
 */
export function useHostQueueActionWiring(input: {
  state: HostQueueState
  sessionId: string | null
  refresh: () => void
  setInput: (value: string) => void
  setSlashHidden: (value: boolean) => void
  setComposerError: (message: string | null) => void
  session: ReturnType<typeof useAgentSession>
}): HostQueueActions {
  const { state, sessionId, refresh, setInput, setSlashHidden, setComposerError, session } = input
  const liveRunId = (): string | null =>
    [...session.turns].reverse().find((turn) => !turn.done && !turn.error)?.runId ?? null
  return useHostQueueWrites({
    state, sessionId, refresh,
    beginEdit: (text: string) => { setInput(text); setSlashHidden(true) },
    steerQueued: async (runId: string, live: string) => {
      const steerQueuedRun = window.scry.steerQueuedRun
      if (typeof steerQueuedRun !== 'function') return { ok: false, reason: 'stale_preload' }
      return await steerQueuedRun({ runId, liveRunId: live, messageId: runId })
    },
    requeueQueued: async (runId: string) => await window.scry.releaseQueuedRun(runId),
    liveRunId,
    setError: setComposerError
  })
}
