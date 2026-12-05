import type Database from 'better-sqlite3'
import { canonicalJson } from './canonical-json'
import type { OrchestrationEventRow } from './types'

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
    const body = (event.payload?.body ?? undefined) as
      | { storage: 'inline' | 'external'; sha256: string; bytes: number; inline?: string }
      | undefined
    if (preview !== null) {
      db.prepare('UPDATE orch_p_run SET prompt_preview = ?, rev_seq = ? WHERE run_id = ?').run(
        preview,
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
    db.prepare("UPDATE orch_p_run SET queue_steer_state = 'pending', queue_held = 1, rev_seq = ? WHERE run_id = ?")
      .run(event.seq, event.runId)
    return true
  }
  if (event.type === 'run.queue_steer_restored') {
    db.prepare('UPDATE orch_p_run SET queue_steer_state = NULL, queue_held = 0, rev_seq = ? WHERE run_id = ?')
      .run(event.seq, event.runId)
    return true
  }
  if (event.type === 'run.queue_steer_unknown') {
    // Unknown is not success and not failure: the entry stays held so nothing dispatches it.
    db.prepare("UPDATE orch_p_run SET queue_steer_state = 'unknown', queue_held = 1, rev_seq = ? WHERE run_id = ?")
      .run(event.seq, event.runId)
    return true
  }
  if (event.type === 'run.queue_held') {
    db.prepare('UPDATE orch_p_run SET queue_held = 1, rev_seq = ? WHERE run_id = ?').run(event.seq, event.runId)
    return true
  }
  if (event.type === 'run.queue_released') {
    // Releasing clears the hold only: the entry keeps its slot, because it has not moved in the queue —
    // the user just allowed it to go. Clearing the position would send it to the back of the panel.
    db.prepare('UPDATE orch_p_run SET queue_held = 0, queue_steer_state = NULL, rev_seq = ? WHERE run_id = ?')
      .run(event.seq, event.runId)
    return true
  }
  return false
}
