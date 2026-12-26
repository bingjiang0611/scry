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
    case 'session.deleted':
    case 'session.withdrawn':
      db.prepare('DELETE FROM orch_p_message_request WHERE caller=? OR target=?').run(event.sessionKey, event.sessionKey)
      db.prepare('DELETE FROM orch_p_messaging_disabled WHERE caller=?').run(event.sessionKey)
      db.prepare('DELETE FROM orch_p_session_message_grant WHERE caller_session_key=? OR target_session_key=?')
        .run(event.sessionKey, event.sessionKey)
      return false
    case 'session_message.approval': {
      db.prepare('UPDATE orch_p_session SET rev_seq=? WHERE session_key=?').run(event.seq, event.sessionKey)
      if (p.action === 'request') {
        db.prepare(`INSERT INTO orch_p_message_request
          (request_id,caller,target,client_id,run_id,provider_key,expires_at,status,message,mode)
          VALUES (?,?,?,?,?,?,?,'awaiting_approval','',?)`)
          .run(p.requestId, p.caller, p.target, p.clientId, p.runId, p.providerKey, p.expiresAt, p.mode)
      } else if (p.action === 'text') {
        db.prepare('UPDATE orch_p_message_request SET message=message || ? WHERE request_id=?').run(p.text, p.requestId)
      } else if (p.action === 'resolve') {
        db.prepare("UPDATE orch_p_message_request SET status=?,message=NULL WHERE request_id=? AND status='awaiting_approval'")
          .run(p.status, p.requestId)
      } else if (p.action === 'toggle') {
        if (p.enabled) {
          db.prepare('DELETE FROM orch_p_messaging_disabled WHERE caller=?').run(p.caller)
          db.prepare('UPDATE orch_p_session_message_grant SET block_requests=0 WHERE caller_session_key=?').run(p.caller)
        } else {
          db.prepare('INSERT OR IGNORE INTO orch_p_messaging_disabled VALUES (?)').run(p.caller)
          db.prepare(`UPDATE orch_p_message_request SET message=NULL,
            status=CASE WHEN expires_at<=? THEN 'expired' ELSE 'denied' END
            WHERE (caller=? OR target=?) AND status='awaiting_approval'`).run(event.at, p.caller, p.caller)
        }
      }
      return true
    }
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
      const automatic = p.automatic === true
      const source = automatic ? 'automatic' : 'explicit'
      db.prepare(
        `UPDATE orch_p_session_message_grant
            SET revoked_at=?, block_requests=?, revocation_source=?
          WHERE grant_id=?
            AND (revoked_at IS NULL OR (revocation_source IS NOT 'explicit' AND ?='explicit'))`
      ).run(Number(p.revokedAt ?? event.at), automatic ? 0 : 1, source, String(p.grantId), source)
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
      if (typeof p.delivery === 'string' && Number.isSafeInteger(p.hop) && event.runId) {
        db.prepare('UPDATE orch_p_run SET hop = MAX(hop, ?) WHERE run_id = ? AND session_key = ?')
          .run(p.hop, event.runId, event.sessionKey)
      }
      return true
    }

    default:
      return false
  }
}
