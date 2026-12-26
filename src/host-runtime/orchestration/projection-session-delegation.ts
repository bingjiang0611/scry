import type Database from 'better-sqlite3'
import { canonicalJson } from './canonical-json'
import type { OrchestrationEventRow } from './types'

function applyDelegationCounters(db: Database.Database, event: OrchestrationEventRow): void {
  const raw = event.payload.counters
  if (!Array.isArray(raw)) return
  const upsert = db.prepare(
    `INSERT INTO orch_p_session_message_counter (kind, scope_key, window_start, count)
     VALUES (?, ?, ?, 1)
     ON CONFLICT(kind, scope_key, window_start) DO UPDATE SET count = count + 1`
  )
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const value = item as Record<string, unknown>
    if (typeof value.kind !== 'string' || typeof value.scopeKey !== 'string' || typeof value.windowStart !== 'number') continue
    upsert.run(value.kind, value.scopeKey, value.windowStart)
  }
}

/**
 * Scheme C: delegated-task intent and lifecycle projection. Acceptance only writes the task row and
 * its reserved identity; the child session/run rows arrive through the normal `session.created` and
 * `run.intent_recorded` events once the host confirms creation.
 */
export function applySessionDelegationProjection(db: Database.Database, event: OrchestrationEventRow): boolean {
  const p = event.payload
  switch (event.type) {
    case 'session.deleted':
    case 'session.withdrawn':
      db.prepare('DELETE FROM orch_p_delegation WHERE parent_session_key=? OR child_session_key=?')
        .run(event.sessionKey, event.sessionKey)
      return false
    case 'session.delegated': {
      const target = (p.target ?? {}) as Record<string, unknown>
      const model = target.model && typeof target.model === 'object'
        ? target.model as { id?: unknown; providerId?: unknown }
        : undefined
      db.prepare(
        `INSERT INTO orch_p_delegation (
          delegation_id, parent_session_key, parent_run_id, caller_actor, client_request_id,
          intent_sha256, child_session_key, first_run_id, title, body, task_sha256,
          target_provider, target_profile, target_runtime_provider, target_model_id,
          target_model_provider_id, target_effort, permission_mode, caller_permission_mode,
          target_cwd, workspace_key, hop, stage, grant_id, accepted_at, ready_at, failure_reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', NULL, ?, NULL, NULL)
        ON CONFLICT(delegation_id) DO NOTHING`
      ).run(
        String(p.delegationId),
        String(p.parentSessionKey),
        String(p.parentRunId),
        String(p.callerActor),
        String(p.clientRequestId),
        String(p.intentSha256),
        String(p.childSessionKey),
        String(p.firstRunId),
        String(p.title),
        canonicalJson(p.body ?? null),
        String(p.taskSha256),
        typeof target.providerId === 'string' ? target.providerId : String(target.provider ?? ''),
        typeof target.agentProfileId === 'string' ? target.agentProfileId : null,
        typeof target.runtimeProvider === 'string' ? target.runtimeProvider : null,
        typeof model?.id === 'string' ? model.id : null,
        typeof model?.providerId === 'string' ? model.providerId : null,
        typeof target.effort === 'string' ? target.effort : null,
        typeof target.permissionMode === 'string' ? target.permissionMode : String(p.permissionMode ?? 'default'),
        typeof p.callerPermissionMode === 'string' ? p.callerPermissionMode : 'default',
        typeof target.cwd === 'string' ? target.cwd : String(event.cwd ?? ''),
        typeof target.workspaceKey === 'string' ? target.workspaceKey : '',
        typeof p.hop === 'number' ? p.hop : 0,
        event.at
      )
      applyDelegationCounters(db, event)
      return true
    }
    case 'session.delegation_ready': {
      db.prepare(
        `UPDATE orch_p_delegation
         SET stage='ready', grant_id=?, ready_at=?, failure_reason=NULL
         WHERE delegation_id=? AND stage='accepted'`
      ).run(typeof p.grantId === 'string' ? p.grantId : null, event.at, String(p.delegationId))
      return true
    }
    case 'run.admitted':
    case 'run.dispatched': {
      if (typeof event.runId === 'string' && event.runId.length > 0) {
        db.prepare("UPDATE orch_p_delegation SET stage='dispatching' WHERE first_run_id=? AND stage='ready'").run(event.runId)
      }
      return false
    }
    case 'session.delegation_failed': {
      db.prepare(
        `UPDATE orch_p_delegation
         SET stage='failed', failure_reason=?
         WHERE delegation_id=? AND stage IN ('accepted', 'ready')`
      ).run(typeof p.reason === 'string' ? p.reason : 'failed', String(p.delegationId))
      return true
    }
    default:
      return false
  }
}
