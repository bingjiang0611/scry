import type { EventSink } from '../host-runtime/orchestration/event-sink'
import { isTerminalRunLifecycle } from '../host-runtime/orchestration/run-transitions'
import type { RunProjectionRow, SessionProjectionRow } from '../host-runtime/orchestration/types'
import { isSessionProviderId } from '../main/app-store'
import type { CollaborationMember, CollaborationStatus, SessionCollaboration } from '../shared/session-messaging-ipc'
import { projectAppSession } from './orchestration-catalog-access'

interface Send {
  target: string
  delivery: string | null
  at: number
}

function status(run: RunProjectionRow): CollaborationStatus {
  if (run.lifecycle === 'failed' || run.outcome?.value === 'failed') return 'failed'
  if (run.lifecycle === 'cancelled' || run.outcome?.value === 'cancelled') return 'stopped'
  if (run.lifecycle === 'interrupted' || run.lifecycle === 'rolled_back') return 'unknown'
  if (run.lifecycle === 'settled') return run.outcome?.value === 'interrupted' ? 'unknown' : 'completed'
  if (run.stopState === 'requested') return 'stopping'
  if (run.lifecycle === 'queued') return 'queued'
  return run.lifecycle === 'dispatched' ? 'running' : 'pending'
}

function destination(session: SessionProjectionRow, run: RunProjectionRow): CollaborationMember['target'] {
  if (session.archivedAt !== null) return null
  if (session.conversationId) return { kind: 'conversation', conversationId: session.conversationId }
  const native = projectAppSession(session, run.appRunId ?? run.runId)
  if (!native || !session.cwd || native.providerId === 'legacy_unknown' || native.providerId !== run.provider) return null
  return { kind: 'native', cwd: session.cwd, sessionId: native.sessionId, externalSessionId: native.externalSessionId,
    profile: native.agentProfileId, runId: native.runId }
}

// A grant alone is not collaboration. A steer connects two sessions but never transfers ownership of the live run.
export function sessionCollaboration(sink: EventSink, sessionKey: string, rootId?: string) {
  const db = sink.handle.db
  const recent = rootId ? undefined : db.prepare(`
    SELECT caller, at FROM (
      SELECT json_extract(payload, '$.callerRunId') AS caller, at, seq FROM orch_event
        WHERE stream=? AND type='session_message.sent' AND json_extract(payload, '$.callerRunId') IS NOT NULL
      UNION ALL
      SELECT json_extract(payload, '$.callerRunId'), at, seq FROM orch_event
        WHERE session_key=? AND type='session_message.sent' AND json_extract(payload, '$.callerRunId') IS NOT NULL
      UNION ALL
      SELECT child.parent_run_id, e.at, e.seq FROM orch_p_run parent JOIN orch_p_run child ON child.parent_run_id=parent.run_id
        JOIN orch_event e ON e.run_id=child.run_id AND e.seq=child.intent_seq
        WHERE parent.session_key=? AND child.origin='agent' AND child.grant_id IS NOT NULL
      UNION ALL
      SELECT child.parent_run_id, e.at, e.seq FROM orch_p_run child JOIN orch_event e ON e.seq=child.intent_seq
        WHERE child.session_key=? AND child.origin='agent' AND child.grant_id IS NOT NULL
    ) ORDER BY seq DESC LIMIT 1`).get(`session_message:${sessionKey}`, sessionKey, sessionKey, sessionKey) as { caller: string; at: number } | undefined
  const caller = rootId ?? recent?.caller
  if (!caller) return undefined
  let root = sink.getRun(caller)
  const ancestors = new Set<string>()
  while (root?.origin === 'agent' && root.parentRunId && !ancestors.has(root.runId)) {
    ancestors.add(root.runId)
    root = sink.getRun(root.parentRunId)
  }
  if (!root?.sessionKey || (rootId && rootId !== root.runId)) return undefined
  const children = db.prepare(`
    SELECT r.run_id AS target, NULL AS delivery, e.at, r.intent_seq AS seq
      FROM orch_p_run r JOIN orch_event e ON e.seq=r.intent_seq
      WHERE r.parent_run_id=? AND r.origin='agent' AND r.grant_id IS NOT NULL
    UNION ALL
    SELECT run_id, json_extract(payload, '$.delivery'), at, seq FROM orch_event
      WHERE stream=? AND type='session_message.sent' AND json_extract(payload, '$.callerRunId')=?
      AND json_extract(payload, '$.delivery') IS NOT NULL
    ORDER BY seq`)
  const members = new Map<string, CollaborationMember>()
  const owned: string[] = []
  const visited = new Set<string>()
  const walk = (run: RunProjectionRow, parentKey: string | null, at: number, delivery: string | null) => {
    if (!run.sessionKey || (!delivery && visited.has(run.runId))) return
    if (!delivery) visited.add(run.runId)
    const session = sink.getSession(run.sessionKey)
    if (!session) return
    const previous = members.get(session.sessionKey)
    const member: CollaborationMember = {
      sessionKey: session.sessionKey, parentKey: previous ? previous.parentKey : parentKey,
      title: session.title || session.catalog?.preview || null,
      provider: isSessionProviderId(run.provider) ? run.provider : 'legacy_unknown',
      status: delivery === 'unknown' ? 'unknown' : status(run), task: delivery ? null : run.promptPreview,
      at: run.settledAt ?? run.recoveredAt ?? at, target: destination(session, run)
    }
    if (!previous || (previous.parentKey && previous.at <= member.at)) members.set(session.sessionKey, member)
    if (delivery) return
    if (parentKey && !isTerminalRunLifecycle(run.lifecycle) && run.stopState !== 'requested') owned.push(run.runId)
    for (const edge of children.all(run.runId, `session_message:${run.sessionKey}`, run.runId) as Send[]) {
      const child = sink.getRun(edge.target)
      if (!child) continue
      walk(child, session.sessionKey, edge.at, edge.delivery)
    }
  }
  const intent = db.prepare('SELECT at FROM orch_event WHERE seq=?').get(root.intentSeq) as { at: number } | undefined
  walk(root, null, intent?.at ?? recent?.at ?? root.settledAt ?? 0, null)
  if (!members.has(sessionKey) || members.size < 2) return undefined
  const collaboration: SessionCollaboration = { rootId: root.runId, members: [...members.values()], pending: owned.length }
  return { collaboration, owned }
}
