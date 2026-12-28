import type Database from 'better-sqlite3'
import { canonicalJson, truncatePreview } from './canonical-json'
import { USER_TEXT_PREVIEW_MAX_CHARS, type OrchestrationEventRow } from './types'

/** A Provider's refusal text is user-visible, but it must not grow a projection row without bound. */
const STEER_MESSAGE_MAX_CHARS = 512

/**
 * D1: the evidence the panel repeats. The state decides dispatch; this decides what the user reads,
 * so it has to come from the event the host recorded, not from the window that asked.
 */
function steerEvidenceJson(status: 'pending' | 'pending_confirmation' | 'unknown' | 'rejected', payload: Record<string, unknown> | undefined): string {
  const messageId = typeof payload?.messageId === 'string' ? payload.messageId : null
  const liveRunId = typeof payload?.liveRunId === 'string' ? payload.liveRunId : null
  const reason = typeof payload?.reason === 'string' ? payload.reason : null
  return canonicalJson({
    status,
    ...(messageId ? { messageId } : {}),
    ...(liveRunId ? { liveRunId } : {}),
    ...(reason
      ? { message: reason.length > STEER_MESSAGE_MAX_CHARS ? reason.slice(0, STEER_MESSAGE_MAX_CHARS) : reason }
      : {})
  })
}

/** D1: queue events only touch the queue columns; keeping them here keeps `projection.ts` in budget. */
export function applyQueueEvent(db: Database.Database, event: OrchestrationEventRow): boolean {
  if (event.type === 'run.queued') {
    const position = typeof event.payload?.queuePosition === 'number' ? event.payload.queuePosition : null
    db.prepare('UPDATE orch_p_run SET lifecycle = ?, queue_position = ?, rev_seq = ? WHERE run_id = ?').run(
      'queued',
      position,
      event.seq,
      event.runId
    )
    return true
  }
  if (event.type === 'run.queue_edited') {
    // D1: the run has not been dispatched, so the edit replaces what will be sent. The outbox row
    // carries the prompt the worker will hand to the Provider; leaving it stale would dispatch the
    // text the user replaced.
    const preview = typeof event.payload?.promptPreview === 'string' ? event.payload.promptPreview : null
    const userTextPreview = typeof event.payload?.userTextPreview === 'string'
      ? truncatePreview(event.payload.userTextPreview, USER_TEXT_PREVIEW_MAX_CHARS)
      : null
    // The entry now says something else, so the receipt for the old text stops applying to it.
    db.prepare('UPDATE orch_p_run SET queue_steer_evidence = NULL WHERE run_id = ?').run(event.runId)
    const body = (event.payload?.body ?? undefined) as
      | { storage: 'inline' | 'external'; sha256: string; bytes: number; inline?: string }
      | undefined
    const wakeRefs = Array.isArray(event.payload?.delegationRefs)
      && event.payload.delegationRefs.every((ref) => typeof ref === 'string')
      ? canonicalJson(event.payload.delegationRefs)
      : null
    if (preview !== null) {
      db.prepare('UPDATE orch_p_run SET prompt_preview = ?, rev_seq = ? WHERE run_id = ?').run(
        preview,
        event.seq,
        event.runId
      )
    }
    if (userTextPreview !== null) {
      // The turn row is the user's own message: keeping the old preview would show the text the
      // edit replaced. Its rev_seq advances with the edit so incremental readers see the new text.
      db.prepare('UPDATE orch_p_turn SET user_text_preview = ?, rev_seq = ? WHERE run_id = ?').run(
        userTextPreview,
        event.seq,
        event.runId
      )
    }
    if (wakeRefs !== null) {
      db.prepare('UPDATE orch_p_run SET delegation_refs = ?, rev_seq = ? WHERE run_id = ?').run(
        wakeRefs,
        event.seq,
        event.runId
      )
    }
    if (body && typeof body === 'object') {
      const descriptor = canonicalJson(body.storage === 'inline'
        ? { storage: 'inline', sha256: body.sha256, bytes: body.bytes, inline: body.inline }
        : { storage: 'external', sha256: body.sha256, bytes: body.bytes })
      db.prepare('UPDATE orch_p_run SET body = ?, rev_seq = ? WHERE run_id = ?').run(descriptor, event.seq, event.runId)
      const row = db.prepare("SELECT payload FROM orch_outbox WHERE run_id = ? AND state = 'pending'").get(event.runId) as
        | { payload: string }
        | undefined
      if (row) {
        const payload = JSON.parse(row.payload) as Record<string, unknown>
        const replaced = { ...payload, body: JSON.parse(descriptor) }
        db.prepare('UPDATE orch_outbox SET payload = ? WHERE run_id = ? AND state = ?').run(
          canonicalJson(replaced),
          event.runId,
          'pending'
        )
      }
    }
    return true
  }
  if (event.type === 'run.queue_steering') {
    // D1: the entry stays queued but is held, so the dispatcher cannot take it while the live run
    // decides. Its slot is kept: a rejected steer puts it back where the user saw it.
    db.prepare("UPDATE orch_p_run SET queue_steer_state = 'pending', queue_held = 1, queue_steer_evidence = ?, rev_seq = ? WHERE run_id = ?")
      .run(steerEvidenceJson('pending', event.payload), event.seq, event.runId)
    return true
  }
  if (event.type === 'run.queue_steer_accepted') {
    db.prepare("UPDATE orch_p_run SET queue_steer_state = 'pending', queue_held = 1, queue_steer_evidence = ?, rev_seq = ? WHERE run_id = ?")
      .run(steerEvidenceJson('pending_confirmation', event.payload), event.seq, event.runId)
    return true
  }
  if (event.type === 'run.queue_steer_restored') {
    // Rejected goes back into the queue, so its state clears. The receipt stays: the reason it was
    // refused is the one thing the user needs to retry knowingly.
    db.prepare('UPDATE orch_p_run SET queue_steer_state = NULL, queue_held = 0, queue_steer_evidence = ?, rev_seq = ? WHERE run_id = ?')
      .run(steerEvidenceJson('rejected', event.payload), event.seq, event.runId)
    return true
  }
  if (event.type === 'run.queue_steer_unknown') {
    // Unknown is not success and not failure: the entry stays held so nothing dispatches it.
    db.prepare("UPDATE orch_p_run SET queue_steer_state = 'unknown', queue_held = 1, queue_steer_evidence = ?, rev_seq = ? WHERE run_id = ?")
      .run(steerEvidenceJson('unknown', event.payload), event.seq, event.runId)
    return true
  }
  if (event.type === 'run.queue_held') {
    db.prepare('UPDATE orch_p_run SET queue_held = 1, rev_seq = ? WHERE run_id = ?').run(event.seq, event.runId)
    return true
  }
  if (event.type === 'run.queue_released') {
    // Releasing clears the hold only: the entry keeps its slot, because it has not moved in the queue —
    // the user just allowed it to go. Clearing the position would send it to the back of the panel.
    // The receipt goes with the state: the user has decided about this attempt.
    db.prepare('UPDATE orch_p_run SET queue_held = 0, queue_steer_state = NULL, queue_steer_evidence = NULL, rev_seq = ? WHERE run_id = ?')
      .run(event.seq, event.runId)
    return true
  }
  return false
}
