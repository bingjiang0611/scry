import type { EventSink } from '../host-runtime/orchestration/event-sink'
import type { OrchestrationCommand } from '../host-runtime/orchestration/orchestrator-commands'
import type { DaemonOrchestrationAuthority } from './orchestration-authority'

export type TrustedRunAuthority = Pick<DaemonOrchestrationAuthority, 'sink' | 'prepareTrustGate'>
type SubmitRun = (command: Extract<OrchestrationCommand, { type: 'run.submit' }>) => ReturnType<EventSink['execute']>

// A new message needs its own authorization-time snapshot. Keep the outermost
// transaction here so a later failed grant, note or counter write rolls it back too.
export function withTrustedRun<T>(
  { sink, prepareTrustGate }: TrustedRunAuthority, work: (submit: SubmitRun) => T
): T {
  const undo: Array<() => void> = []
  try {
    return sink.runInBatchTransaction(() => work((command) => {
      const result = sink.execute(command, { requireExternalBodyDurable: true })
      if (result.kind === 'accepted') {
        const { runId, provider, cwd } = command.payload
        const release = prepareTrustGate(runId, provider, cwd, { persist: 'required' })
        if (release) undo.push(release)
      }
      return result
    }))
  } catch (error) {
    if (!sink.isWriteIndeterminate()) for (const release of undo.reverse()) release()
    throw error
  }
}
