import type { EventSink } from '../host-runtime/orchestration/event-sink'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import type { ActiveRun } from '../shared/trace'


/**
 * D1: steering a queued message is two host decisions, each its own transaction with a receipt.
 * Step 1 holds the entry (and refuses a Provider that declared it cannot steer) before anything
 * changes; step 2 applies the live run's own answer — cancel on success, back in place on a refusal,
 * kept held as "receipt unknown" when the answer never arrived.
 */
export function createQueuedSteer(deps: {
  sink: () => EventSink | undefined
  run: (runId: string) => { state: ActiveRun; control: { steer: (input: { messageId: string; prompt: string; attachments: [] }) => Promise<{ status: string; message?: string }> } } | undefined
}): (input: { runId: string; liveRunId: string; messageId: string; prompt: string }) => Promise<
  { ok: true } | { ok: false; reason: string }
> {
  return async ({ runId, liveRunId, messageId, prompt }) => {
    const sink = deps.sink()
    if (!sink) return { ok: false as const, reason: 'orchestration_unavailable' }
    const live = deps.run(liveRunId)
    if (!live) return { ok: false as const, reason: 'no_live_run' }
    const declared = [...live.state.items].reverse()
      .map((item) => (item as { steerCapability?: { status: string } }).steerCapability)
      .find(Boolean)
    if (declared && declared.status !== 'available') return { ok: false as const, reason: 'steer_unsupported' }
    const holdPayload = { runId, liveRunId, messageId, promptDigest: sha256Hex(Buffer.from(prompt, 'utf8')) }
    const hold = sink.execute({
      type: 'run.queue_steer',
      commandId: `queue-steer-hold:${runId}:${Date.now()}`,
      actor: 'system', scope: 'system', at: Date.now(),
      payload: holdPayload, payloadSha256: sha256Hex(canonicalJson(holdPayload))
    })
    if (hold.kind === 'rejected') return { ok: false as const, reason: hold.reason }
    let outcome: 'accepted' | 'rejected' | 'unknown' = 'unknown'
    let message: string | undefined
    try {
      const steer = await live.control.steer({ messageId, prompt, attachments: [] })
      if (steer.status === 'accepted') outcome = 'accepted'
      else if (steer.status === 'unavailable' || steer.status === 'rejected') outcome = 'rejected'
      message = steer.status === 'accepted' ? undefined : steer.message
    } catch (error) {
      outcome = 'unknown'
      message = error instanceof Error ? error.message : String(error)
    }
    const settled = { runId, messageId, outcome, ...(message ? { reason: message } : {}) }
    sink.execute({
      type: 'run.queue_steer_result',
      commandId: `queue-steer-result:${runId}:${Date.now()}`,
      actor: 'system', scope: 'system', at: Date.now(),
      payload: settled, payloadSha256: sha256Hex(canonicalJson(settled))
    })
    return outcome === 'accepted' ? { ok: true as const } : { ok: false as const, reason: message ?? outcome }
  }
}
