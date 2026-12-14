import { applyRewindFailure } from './checkpoint-recorder'
import {
  executeNativeRewind,
  requestNativeRewind,
  settleRewindWaiter,
  type NativeRewindOutcome,
  type RewindNativeDependencies,
  type RewindWaiters
} from './rewind-native'

export interface HostRewindInputs {
  userDataDir: string
  isPackaged: boolean
  sink: RewindNativeDependencies['sink']
  conversations: RewindNativeDependencies['conversations']
  adapter: RewindNativeDependencies['adapter']
  /** The remote host's dispatcher, when this process runs one; the App's daemon does not. */
  pump: () => void
  useOutbox: () => boolean
  log: (line: string) => void
}

/**
 * G6: 倒回对话 reaches the Provider first. The App's request and the queued effect are the same call, so
 * both entry points share one waiters map: the request waits on the effect's answer instead of polling the
 * projection, and a Provider that refuses leaves every turn where it was.
 */
export function createHostRewind(inputs: HostRewindInputs): {
  rewindNative(runId: string): Promise<NativeRewindOutcome>
  rewindThread(runId: string): Promise<'done' | 'retry' | 'failed'>
} {
  const waiters: RewindWaiters = new Map()
  const deps: RewindNativeDependencies = {
    sink: inputs.sink,
    conversations: inputs.conversations,
    adapter: inputs.adapter,
    userDataDir: inputs.userDataDir,
    pump: inputs.pump,
    useOutbox: inputs.useOutbox,
    waiters,
    log: inputs.log
  }
  return {
    rewindNative: (runId) => requestNativeRewind(deps, runId),
    rewindThread: async (runId) => {
      const outcome = await executeNativeRewind(deps, runId)
      settleRewindWaiter(waiters, runId, outcome)
      if (outcome.status === 'rewound') return 'done'
      // A timeout may still land, so it is retried; every other answer already refused and is recorded.
      if (outcome.reason === 'rewind_outcome_unknown') return 'retry'
      applyRewindFailure(inputs.sink(), { runId, reason: outcome.reason, at: Date.now() })
      return 'failed'
    }
  }
}