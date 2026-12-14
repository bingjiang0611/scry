import type { ProviderId } from '../../shared/provider'
import type { RuntimeProvider } from '../../shared/runtime'
import type { ActiveRun } from '../../shared/trace'
import type { PreparedAttachment } from '../attachment-store'
import { persistTraceTurnCheckpoint } from '../trace-turn-progress'
import { buildTraceArchiveTurn } from './archive'

export interface LiveTurnCheckpointer {
  notify(sessionId: string | undefined): void
  stop(): Promise<void>
}

export interface LiveTurnCheckpointerDeps {
  userDataDir: string
  cwd: string | undefined
  providerId: ProviderId
  agentProfileId?: string
  runtimeProvider: RuntimeProvider
  runId: string
  displayPrompt: string
  getAttachments: () => PreparedAttachment[]
  runState: ActiveRun
  intervalMs?: number
}

/**
 * Persists throttled, serialized `state: 'running'` snapshots to `trace-turn-progress/`
 * so a sudden daemon crash (SIGKILL) can recover the partial turn into the archive as
 * `interrupted` instead of dropping it from the session history.
 */
export function createLiveTurnCheckpointer(deps: LiveTurnCheckpointerDeps): LiveTurnCheckpointer {
  const intervalMs = deps.intervalMs ?? 1000
  let stopped = false
  let hasWritten = false
  let hasWrittenContent = false
  let pendingSessionId: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let chain: Promise<void> = Promise.resolve()

  const hasContent = (): boolean =>
    deps.runState.items.some((item) => item.kind === 'model' || item.kind === 'tool')

  const writeSnapshot = (sessionId: string): void => {
    if (stopped || !sessionId) return
    hasWritten = true
    if (hasContent()) hasWrittenContent = true
    const { turn } = buildTraceArchiveTurn({
      cwd: deps.cwd,
      sessionId,
      providerId: deps.providerId,
      agentProfileId: deps.agentProfileId ?? null,
      runtimeProvider: deps.runtimeProvider,
      runId: deps.runId,
      userText: deps.displayPrompt,
      attachments: deps.getAttachments(),
      items: deps.runState.items.slice(),
      done: false,
      status: 'interrupted'
    })
    chain = chain
      .then(async () => {
        if (stopped) return
        await persistTraceTurnCheckpoint({
          userDataDir: deps.userDataDir,
          cwd: deps.cwd ?? '',
          sessionId,
          providerId: deps.providerId,
          runtimeProvider: deps.runtimeProvider,
          turn
        })
      })
      .catch((error) => {
        console.warn('[scry] live trace turn checkpoint failed:', deps.runId, error)
      })
  }

  const notify = (sessionId: string | undefined): void => {
    if (stopped || !sessionId) return
    pendingSessionId = sessionId
    if (!hasWritten || (!hasWrittenContent && hasContent())) {
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      writeSnapshot(sessionId)
      return
    }
    if (timer) return
    timer = setTimeout(() => {
      timer = undefined
      if (stopped || !pendingSessionId) return
      writeSnapshot(pendingSessionId)
    }, intervalMs)
    timer.unref?.()
  }

  const stop = async (): Promise<void> => {
    stopped = true
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    await chain
  }

  return { notify, stop }
}
