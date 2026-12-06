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
  /** D1: editing opens in the composer; the panel only names the entry. */
  beginEditRun: (runId: string, text: string) => void
  cancelEditRun: () => void
}): HostQueueActions & { cancelEdit: () => void } {
  const { state, sessionId, refresh, setComposerError, session, beginEditRun, cancelEditRun } = input
  // The run a steer is aimed at is the one this window is showing, whether its turn has arrived in
  // the transcript yet or not. Reading only turns would answer null while the run is still starting.
  const liveRunId = (): string | null =>
    session.currentRunId ?? [...session.turns].reverse().find((turn) => !turn.done && !turn.error)?.runId ?? null
  const writes = useHostQueueWrites({
    state, sessionId, refresh,
    beginEdit: beginEditRun,
    steerQueued: async (runId: string, live: string) => {
      const steerQueuedRun = window.scry.steerQueuedRun
      if (typeof steerQueuedRun !== 'function') return { ok: false, reason: 'stale_preload' }
      return await steerQueuedRun({ runId, liveRunId: live, messageId: runId })
    },
    requeueQueued: async (runId: string) => await window.scry.releaseQueuedRun(runId),
    liveRunId,
    setError: setComposerError
  })
  return { ...writes, cancelEdit: cancelEditRun }
}
