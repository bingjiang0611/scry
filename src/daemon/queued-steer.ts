import type { EventSink } from '../host-runtime/orchestration/event-sink'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import type { AgentSteerResult } from '../shared/runtime'
import type { ActiveRun } from '../shared/trace'
import { providerSteerConsumption } from '../shared/steer-consumption'

/** A steer that never answers must not hold a queue entry forever. */
export const QUEUED_STEER_TIMEOUT_MS = 20_000

type SteerControl = { steer: (input: { messageId: string; prompt: string; attachments: [] }) => Promise<AgentSteerResult> }

/**
 * D1: steering a queued message is two host decisions, each its own transaction with a receipt.
 * Step 1 holds the entry (refusing what cannot be steered before anything changes); step 2 applies
 * the live run's own answer. The text is read here, from the queued entry itself — a caller cannot
 * cancel one message and inject another.
 */
export function createQueuedSteer(deps: {
  sink: () => EventSink | undefined
  run: (runId: string) => { state: ActiveRun; control: SteerControl } | undefined
  timeoutMs?: number
  warn?: (message: string, detail?: unknown) => void
}): (input: { runId: string; liveRunId: string; messageId: string }) => Promise<
  { ok: true; outcome: 'accepted' } | { ok: false; reason: string; outcome: 'rejected' | 'unknown' | 'refused' }
> {
  const warn = deps.warn ?? ((message, detail) => console.warn(`[scry] ${message}`, detail ?? ''))
  const record = (sink: EventSink, payload: Record<string, unknown>, commandId: string) => {
    try {
      return sink.execute({
        type: 'run.queue_steer_result',
        commandId,
        actor: 'system', scope: 'system', at: Date.now(),
        payload, payloadSha256: sha256Hex(canonicalJson(payload))
      } as never)
    } catch (error) {
      warn('queued steer result could not be recorded', error)
      return undefined
    }
  }

  return async ({ runId, liveRunId, messageId }) => {
    const sink = deps.sink()
    if (!sink) return { ok: false as const, reason: 'orchestration_unavailable', outcome: 'refused' as const }
    const queued = sink.getRun(runId)
    if (!queued) return { ok: false as const, reason: 'unknown_queued_run', outcome: 'refused' as const }
    // The projection keeps only the body descriptor; the text the worker would send lives on the
    // outbox row, so that is what a steer must carry.
    const row = sink.handle.db
      .prepare("SELECT payload FROM orch_outbox WHERE run_id = ? AND kind = 'provider.run.start'")
      .get(runId) as { payload: string } | undefined
    const text = queuedText(sink, row?.payload, queued.body)
    if (text === undefined) return { ok: false as const, reason: 'queued_text_unavailable', outcome: 'refused' as const }
    if (text.attachments > 0) return { ok: false as const, reason: 'steer_attachments_unsupported', outcome: 'refused' as const }
    const live = deps.run(liveRunId)
    if (!live) return { ok: false as const, reason: 'no_live_run', outcome: 'refused' as const }
    const declared = [...live.state.items].reverse()
      .map((item) => (item as { steerCapability?: { status: string } }).steerCapability)
      .find(Boolean)
    if (declared && declared.status !== 'available') return { ok: false as const, reason: 'steer_unsupported', outcome: 'refused' as const }
    const holdPayload = { runId, liveRunId, messageId, promptDigest: sha256Hex(Buffer.from(text.prompt, 'utf8')) }
    const attempt = sha256Hex(canonicalJson([runId, messageId]))
    const resultId = `queue-steer-result:${attempt}`
    const hold = sink.execute({
      type: 'run.queue_steer',
      commandId: `queue-steer-hold:${attempt}`,
      actor: 'system', scope: 'system', at: Date.now(),
      payload: holdPayload, payloadSha256: sha256Hex(canonicalJson(holdPayload))
    })
    if (hold.kind === 'rejected') return { ok: false as const, reason: hold.reason, outcome: 'refused' as const }
    if (hold.kind === 'duplicate') {
      if (hold.receipt.status === 'rejected') {
        return { ok: false, reason: hold.receipt.reason ?? 'steer_refused', outcome: 'refused' }
      }
      // The durable hold proves an attempt, not that the Provider accepted the message.
      const state = sink.getReceipt(resultId, 'system')?.result?.state
      if (state === 'pending_confirmation' || state === 'cancelled') return { ok: true, outcome: 'accepted' }
      if (state === 'queued') return { ok: false, outcome: 'rejected', reason: 'steer_rejected' }
      return { ok: false, outcome: 'unknown', reason: 'steer_unconfirmed' }
    }
    let outcome: 'accepted' | 'consumed' | 'rejected' | 'unknown' = 'unknown'
    let message: string | undefined
    try {
      const timeoutMs = deps.timeoutMs ?? QUEUED_STEER_TIMEOUT_MS
      const startedAt = Date.now()
      const steer = await withTimeout(live.control.steer({ messageId, prompt: text.prompt, attachments: [] }), timeoutMs)
      if (steer.status === 'accepted') {
        const consumption = providerSteerConsumption(steer)
        if (!consumption) outcome = 'accepted'
        else {
          try {
            const consumed = await withTimeout(consumption, Math.max(1, timeoutMs - (Date.now() - startedAt)))
            outcome = consumed ? 'consumed' : 'rejected'
            if (!consumed) message = 'provider_turn_ended_before_consumption'
          } catch (error) {
            // Admission succeeded, but the Provider never proved that it read the message. Keep the
            // pending hold so terminal/recovery can restore the original queue slot exactly once.
            warn('provider steer consumption was not confirmed', error)
            return { ok: true as const, outcome: 'accepted' as const }
          }
        }
      } else if (steer.status === 'unavailable' || steer.status === 'rejected') outcome = 'rejected'
      if (steer.status !== 'accepted') message = steer.message
    } catch (error) {
      // A timeout is not a failure of the message: it may have been delivered, so it stays held.
      outcome = 'unknown'
      message = error instanceof Error && error.message === 'steer_timeout' ? 'steer_timeout'
        : error instanceof Error ? error.message : String(error)
    }
    const settled = { runId, liveRunId, messageId, outcome, ...(message ? { reason: message } : {}) }
    const written = record(sink, settled, resultId)
    if (outcome === 'accepted' || outcome === 'consumed') return { ok: true as const, outcome: 'accepted' as const }
    if (written === undefined) warn('queued steer result was not accepted', settled)
    if (written?.kind === 'rejected') warn('queued steer result rejected', written.reason)
    // The caller has to know which receipt the host recorded: an unanswered steer is held, not refused.
    return { ok: false as const, reason: message ?? outcome, outcome }
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('steer_timeout')), ms)
    promise.then((value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) })
  })
}

/** The queued entry's own text and attachment count, read from the payload or the body store. */
function queuedText(
  sink: EventSink,
  outboxPayload: string | undefined,
  descriptor: { storage: string; sha256: string; bytes: number; inline?: string } | null
): { prompt: string; attachments: number } | undefined {
  let body: { storage: string; sha256: string; bytes: number; inline?: string } | null = null
  try {
    const parsed = outboxPayload ? JSON.parse(outboxPayload) as { body?: typeof body } : {}
    body = parsed.body ?? descriptor
  } catch {
    body = descriptor
  }
  if (!body) return undefined
  let raw: string | undefined
  try {
    raw = body.storage === 'inline' && typeof body.inline === 'string'
      ? body.inline
      : sink.bodyStore.readBody(body as never).toString('utf8')
  } catch {
    return undefined
  }
  if (typeof raw !== 'string') return undefined
  try {
    const parsed = JSON.parse(raw) as { prompt?: unknown; attachments?: unknown }
    const attachments = Array.isArray(parsed.attachments) ? parsed.attachments.length : 0
    if (typeof parsed.prompt === 'string' && parsed.prompt.length > 0) return { prompt: parsed.prompt, attachments }
    // A raw prompt (no detail JSON) is its own text and has no attachments.
    return attachments === 0 && raw.length > 0 ? { prompt: raw, attachments: 0 } : undefined
  } catch {
    return raw.length > 0 ? { prompt: raw, attachments: 0 } : undefined
  }
}
