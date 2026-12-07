import type Database from 'better-sqlite3'
import type { OrchestrationEventRow } from './types'
import { cachedStatement } from './statement-cache'

/** D1: queue events only touch the queue columns; keeping them here keeps `projection.ts` in budget. */
export function applyQueueEvent(db: Database.Database, event: OrchestrationEventRow): boolean {
  if (event.type === 'run.queued') {
    const position = typeof event.payload?.queuePosition === 'number' ? event.payload.queuePosition : null
    cachedStatement(db, 'UPDATE orch_p_run SET lifecycle = ?, queue_position = ?, rev_seq = ? WHERE run_id = ?').run(
      'queued',
      position,
      event.seq,
      event.runId
    )
    return true
  }
  if (event.type === 'run.queue_held') {
    cachedStatement(db, 'UPDATE orch_p_run SET queue_held = 1, rev_seq = ? WHERE run_id = ?').run(event.seq, event.runId)
    return true
  }
  if (event.type === 'run.queue_released') {
    // Releasing clears the hold only: the entry keeps its slot, because it has not moved in the queue —
    // the user just allowed it to go. Clearing the position would send it to the back of the panel.
    cachedStatement(db, 'UPDATE orch_p_run SET queue_held = 0, rev_seq = ? WHERE run_id = ?').run(event.seq, event.runId)
    return true
  }
  return false
}
