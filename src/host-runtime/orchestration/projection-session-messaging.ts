import type Database from 'better-sqlite3'
import type { OrchestrationEventRow } from './types'

interface CounterIncrement {
  kind: string
  scopeKey: string
  windowStart: number
}

function counterIncrements(payload: Record<string, unknown>): CounterIncrement[] {
  const raw = payload.counters
  if (!Array.isArray(raw)) return []
  const out: CounterIncrement[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const value = item as Record<string, unknown>
    if (typeof value.kind !== 'string' || typeof value.scopeKey !== 'string' || typeof value.windowStart !== 'number') continue
    out.push({ kind: value.kind, scopeKey: value.scopeKey, windowStart: value.windowStart })
  }
  return out
}

/**
 * W32-A: session-messaging rows. Keeping them here holds `projection.ts` under its size budget and
 * keeps the messaging shape in one place; the caller treats `false` as "not a messaging event".
 */
export function applySessionMessageProjection(db: Database.Database, event: OrchestrationEventRow): boolean {
  const p = event.payload
  switch (event.type) {
    case 'session_message.grant_recorded': {
      db.prepare(
        `INSERT INTO orch_p_session_message_grant (grant_id, caller_session_key, target_session_key, created_at, revoked_at)
         VALUES (?, ?, ?, ?, NULL)
         ON CONFLICT(grant_id) DO UPDATE SET
           caller_session_key = excluded.caller_session_key,
           target_session_key = excluded.target_session_key`
      ).run(String(p.grantId), String(p.callerSessionKey), String(p.targetSessionKey), Number(p.createdAt ?? event.at))
      return true
    }

    case 'session_message.grant_revoked': {
      db.prepare(
        'UPDATE orch_p_session_message_grant SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL'
      ).run(Number(p.revokedAt ?? event.at), String(p.grantId))
      return true
    }

    // One accepted send increments every ceiling it consumed; the rows are the observable counts.
    case 'session_message.sent': {
      const upsert = db.prepare(
        `INSERT INTO orch_p_session_message_counter (kind, scope_key, window_start, count)
         VALUES (?, ?, ?, 1)
         ON CONFLICT(kind, scope_key, window_start) DO UPDATE SET count = count + 1`
      )
      for (const counter of counterIncrements(p)) upsert.run(counter.kind, counter.scopeKey, counter.windowStart)
      return true
    }

    default:
      return false
  }
}
