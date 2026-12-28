import type { TrustedRunAuthority } from './trusted-run'
import { sessionCollaboration } from './session-collaboration'
import { answerMessage, messagingEnabled, pendingMessages, toggleMessaging } from './message-approval'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { TERMINAL_RUN_LIFECYCLE_SQL } from '../shared/orchestration-subscribe'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import type { OrchestrationCommand } from '../host-runtime/orchestration/orchestrator-commands'
import { LOCAL_USER_ACTOR } from '../host-runtime/orchestration/types'
import { syncDelegationDeliveries } from './session-delegation-delivery'
import type {
  PendingMessageCaller,
  SessionMessageGrantDecisionInput,
  SessionMessageGrantDecisionResult,
  SessionMessageGrantsResult,
  SessionMessageRevokeResult,
  SessionMessageSetEnabledInput,
  SessionMessageSetEnabledResult,
  SessionMessageStopAllResult
} from '../shared/session-messaging-ipc'
import type { SessionMessageGrantSummary } from '../shared/session-messaging-ui'

export interface SessionMessagingAdmin {
  pendingCallers(): PendingMessageCaller[]
  grants(owner: string | { runId: string }, rootId?: string): SessionMessageGrantsResult
  decideGrant(input: SessionMessageGrantDecisionInput): SessionMessageGrantDecisionResult
  revoke(grantId: string): SessionMessageRevokeResult
  setEnabled(input: SessionMessageSetEnabledInput): Promise<SessionMessageSetEnabledResult>
  stopAll(sessionKey: string, rootId?: string, runId?: string): SessionMessageStopAllResult
}

export interface SessionMessagingAdminDeps {
  authority: () => TrustedRunAuthority | undefined
  /** B's injection host: releases every credential of one session. */
  releaseSession?: (sessionKey: string) => Promise<number>
  now?: () => number
  log?: (line: string) => void
}

interface GrantRow {
  grant_id: string
  caller_session_key: string
  target_session_key: string
  created_at: number
  revoked_at: number | null
  target_title?: string | null
}

const UNAVAILABLE = 'orchestration_unavailable'

export function createSessionMessagingAdmin(deps: SessionMessagingAdminDeps): SessionMessagingAdmin {
  const now = deps.now ?? (() => Date.now())

  const activeGrants = (sink: EventSink, sessionKey: string, incoming = false): GrantRow[] =>
    sink.handle.db
      .prepare(
        `SELECT grant_id, caller_session_key, target_session_key, created_at, revoked_at,
                (SELECT title FROM orch_p_session WHERE session_key=target_session_key) AS target_title
           FROM orch_p_session_message_grant
          WHERE ${incoming ? '(caller_session_key = ? OR target_session_key = ?)' : 'caller_session_key = ?'} AND revoked_at IS NULL
          ORDER BY created_at DESC`
      )
      .all(...(incoming ? [sessionKey, sessionKey] : [sessionKey])) as GrantRow[]

  const command = <T extends OrchestrationCommand['type']>(input: {
    type: T
    commandId: string
    at: number
    payload: Extract<OrchestrationCommand, { type: T }>['payload']
  }): OrchestrationCommand =>
    ({
      type: input.type,
      commandId: input.commandId,
      actor: LOCAL_USER_ACTOR,
      scope: 'system',
      at: input.at,
      payload: input.payload,
      payloadSha256: sha256Hex(canonicalJson(input.payload))
    }) as unknown as OrchestrationCommand

  const writeRevoke = (sink: EventSink, grantId: string, automatic = false): SessionMessageRevokeResult => {
    const at = now()
    const result = sink.execute(
      command({
        type: 'session_message.revoke',
        commandId: `session-message:revoke:${grantId}:${at}`,
        at,
        payload: automatic ? { grantId, automatic } : { grantId }
      })
    )
    if (result.kind === 'rejected') return { revoked: false, reason: result.reason }
    return { revoked: true }
  }

  return {
    pendingCallers() {
      const sink = deps.authority()?.sink
      if (!sink) throw new Error(UNAVAILABLE)
      return sink.handle.db.prepare(`SELECT s.session_key AS sessionKey, s.conversation_id AS conversationId,
        json_extract(s.catalog, '$.nativeSessionId') AS nativeId, s.provider, s.profile, s.cwd, min(r.expires_at) AS expiresAt
        FROM orch_p_message_request r JOIN orch_p_session s ON r.caller=s.session_key
        WHERE r.status='awaiting_approval' AND r.expires_at>? GROUP BY r.caller`).all(now()) as PendingMessageCaller[]
    },

    grants(owner, rootId) {
      const sink = deps.authority()?.sink
      if (!sink) throw new Error(UNAVAILABLE)
      const sessionKey = typeof owner === 'string' ? owner : sink.handle.db.prepare(
        'SELECT min(session_key) FROM orch_p_run WHERE run_id=? OR app_run_id=? HAVING count(DISTINCT session_key)=1'
      ).pluck().get(owner.runId, owner.runId) as string | undefined
      if (!sessionKey) throw new Error('session_not_found')
      const pending = (
        sink.handle.db
          .prepare(
            `SELECT COUNT(*) AS n FROM orch_p_run
              WHERE session_key = ? AND origin = 'agent'
                AND lifecycle NOT IN ${TERMINAL_RUN_LIFECYCLE_SQL}`
          )
          .get(sessionKey) as { n: number } | undefined
      )?.n ?? 0
      const summaries: SessionMessageGrantSummary[] = activeGrants(sink, sessionKey).map((row) => ({
        grantId: row.grant_id,
        callerSessionKey: row.caller_session_key,
        targetSessionKey: row.target_session_key,
        targetTitle: row.target_title ?? null,
        callerTitle: null,
        createdAt: row.created_at
      }))
      const tree = sessionCollaboration(sink, sessionKey, rootId)
      return { sessionKey, grants: summaries, pending, enabled: messagingEnabled(sink, sessionKey),
        collaboration: tree?.collaboration,
        requests: pendingMessages(sink, sessionKey, now()) }
    },

    decideGrant(input) {
      const authority = deps.authority()
      if (!authority) return { granted: false, reason: UNAVAILABLE }
      const result = answerMessage(authority, input, now())
      syncDelegationDeliveries(authority.sink, { now: now() })
      return result
    },

    revoke(grantId) {
      const sink = deps.authority()?.sink
      if (!sink) return { revoked: false, reason: UNAVAILABLE }
      const result = writeRevoke(sink, grantId)
      if (result.revoked) syncDelegationDeliveries(sink, { now: now() })
      return result
    },

    async setEnabled(input) {
      const sink = deps.authority()?.sink
      if (!sink) throw new Error(UNAVAILABLE)
      toggleMessaging(sink, now(), input.sessionKey, input.enabled)
      if (input.enabled) return { enabled: true, revokedGrants: 0, revokedCredentials: 0 }
      const rows = activeGrants(sink, input.sessionKey, true)
      let revokedGrants = 0
      let refused = false
      for (const row of rows) {
        if (writeRevoke(sink, row.grant_id, true).revoked) revokedGrants += 1
        else refused = true
      }
      // Design §8 promises this switch drops the session's credentials. The daemon can only do that
      // when it holds the injection host; without it the honest answer carries a reason instead of
      // reporting a completed off.
      let revokedCredentials = 0
      let reason: string | undefined
      if (!deps.releaseSession) {
        reason = 'credential_release_unavailable'
      } else {
        try {
          revokedCredentials = await deps.releaseSession(input.sessionKey)
        } catch (error) {
          reason = 'credential_release_failed'
          deps.log?.(`[scry] session messaging: credential release failed: ${error instanceof Error ? error.message : 'unknown'}`)
        }
      }
      if (refused) reason = 'partial_revoke'
      syncDelegationDeliveries(sink, { now: now() })
      const stop = this.stopAll(input.sessionKey)
      if (!reason && stop.reason) reason = stop.reason
      return {
        enabled: false,
        revokedGrants,
        revokedCredentials,
        ...(reason ? { reason } : {})
      }
    },

    stopAll(sessionKey, rootId, runId) {
      const sink = deps.authority()?.sink
      if (!sink) return { stopped: false, cancelledRunIds: [], reason: UNAVAILABLE }
      const at = now()
      if (runId && !rootId) return { stopped: false, cancelledRunIds: [], reason: 'invalid_target' }
      if (rootId) {
        const tree = sessionCollaboration(sink, sessionKey, rootId)
        const cancelledRunIds: string[] = []
        if (!tree?.owned.length) return { stopped: false, cancelledRunIds, reason: 'invalid_target' }
        const targets = runId ? tree.stopTargets.filter(target => target === runId) : [...tree.stopTargets].reverse()
        if (targets.length === 0 || (runId && !tree.stopTargets.includes(runId))) {
          return { stopped: false, cancelledRunIds, reason: 'invalid_target' }
        }
        for (const target of targets) {
          const result = sink.execute(command({ type: 'run.stop', commandId: 'collaboration:stop:' + target, at,
            payload: { runId: target, scope: 'collaboration_member' } }))
          if (result.kind === 'rejected') return { stopped: false, cancelledRunIds, reason: result.reason }
          cancelledRunIds.push(target)
        }
        syncDelegationDeliveries(sink, { now: at })
        return { stopped: true, cancelledRunIds }
      }
      const payload = { sessionKey }
      const result = sink.execute(
        command({
          type: 'session.stop_subtasks',
          commandId: `session-message:stop-all:${sessionKey}:${at}`,
          at,
          payload
        })
      )
      if (result.kind === 'rejected') return { stopped: false, cancelledRunIds: [], reason: result.reason }
      syncDelegationDeliveries(sink, { now: at })
      return { stopped: true, cancelledRunIds: [] }
    }
  }
}
