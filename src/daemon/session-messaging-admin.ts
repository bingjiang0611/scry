import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import type { OrchestrationCommand } from '../host-runtime/orchestration/orchestrator-commands'
import { LOCAL_USER_ACTOR } from '../host-runtime/orchestration/types'
import type {
  SessionMessageGrantDecisionInput,
  SessionMessageGrantDecisionResult,
  SessionMessageGrantsResult,
  SessionMessageRevokeResult,
  SessionMessageSetEnabledInput,
  SessionMessageSetEnabledResult,
  SessionMessageStopAllResult
} from '../shared/session-messaging-ipc'
import type { SessionMessageGrantSummary } from '../shared/session-messaging-ui'

/**
 * The host half of the cross-session controls. Every change is an orchestration command written by
 * the orchestration store, so a grant survives a restart, is auditable and sits in the same
 * transaction sequence as every other event (design §4.3). The daemon owns no second switch file.
 *
 * Only the user writes grants: an agent cannot widen its own reach. `once` deliberately writes
 * nothing: a single-message authorization has to be spent by the send path, which A has not landed
 * yet, so the answer says so instead of leaving a standing grant behind.
 */
export interface SessionMessagingAdmin {
  grants(sessionKey: string): SessionMessageGrantsResult
  decideGrant(input: SessionMessageGrantDecisionInput): SessionMessageGrantDecisionResult
  revoke(grantId: string): SessionMessageRevokeResult
  setEnabled(input: SessionMessageSetEnabledInput): Promise<SessionMessageSetEnabledResult>
  stopAll(sessionKey: string): SessionMessageStopAllResult
}

export interface SessionMessagingAdminDeps {
  sink: () => EventSink | undefined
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
}

const UNAVAILABLE = 'orchestration_unavailable'

export function createSessionMessagingAdmin(deps: SessionMessagingAdminDeps): SessionMessagingAdmin {
  const now = deps.now ?? (() => Date.now())

  const activeGrants = (sink: EventSink, sessionKey: string): GrantRow[] =>
    sink.handle.db
      .prepare(
        `SELECT grant_id, caller_session_key, target_session_key, created_at, revoked_at
           FROM orch_p_session_message_grant
          WHERE caller_session_key = ? AND revoked_at IS NULL
          ORDER BY created_at DESC`
      )
      .all(sessionKey) as GrantRow[]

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

  const writeGrant = (sink: EventSink, callerSessionKey: string, targetSessionKey: string): SessionMessageGrantDecisionResult => {
    const at = now()
    const commandId = `session-message:grant:${callerSessionKey}:${targetSessionKey}:${at}`
    const grantId = `grant:${commandId}`
    const result = sink.execute(
      command({
        type: 'session_message.grant',
        commandId,
        at,
        payload: { grantId, callerSessionKey, targetSessionKey }
      })
    )
    if (result.kind === 'rejected') return { granted: false, reason: result.reason }
    return { granted: true, grantId }
  }

  const writeRevoke = (sink: EventSink, grantId: string): SessionMessageRevokeResult => {
    const at = now()
    const result = sink.execute(
      command({
        type: 'session_message.revoke',
        commandId: `session-message:revoke:${grantId}:${at}`,
        at,
        payload: { grantId }
      })
    )
    if (result.kind === 'rejected') return { revoked: false, reason: result.reason }
    return { revoked: true }
  }

  return {
    grants(sessionKey) {
      const sink = deps.sink()
      if (!sink) throw new Error(UNAVAILABLE)
      const pending = (
        sink.handle.db
          .prepare(
            `SELECT COUNT(*) AS n FROM orch_p_run
              WHERE session_key = ? AND origin = 'agent'
                AND lifecycle NOT IN ('settled', 'failed', 'cancelled')`
          )
          .get(sessionKey) as { n: number } | undefined
      )?.n ?? 0
      const summaries: SessionMessageGrantSummary[] = activeGrants(sink, sessionKey).map((row) => ({
        grantId: row.grant_id,
        callerSessionKey: row.caller_session_key,
        targetSessionKey: row.target_session_key,
        callerTitle: null,
        createdAt: row.created_at
      }))
      return { grants: summaries, pending }
    },

    decideGrant(input) {
      if (input.choice === 'deny') return { granted: false, reason: 'denied_by_user' }
      if (input.choice === 'once') {
        // A single-message authorization is spent by the send path; leaving a durable grant here
        // would silently be wider than the answer the user gave.
        return { granted: false, reason: 'session_message_once_requires_send_path' }
      }
      const sink = deps.sink()
      if (!sink) return { granted: false, reason: UNAVAILABLE }
      return writeGrant(sink, input.callerSessionKey, input.targetSessionKey)
    },

    revoke(grantId) {
      const sink = deps.sink()
      if (!sink) return { revoked: false, reason: UNAVAILABLE }
      return writeRevoke(sink, grantId)
    },

    async setEnabled(input) {
      const sink = deps.sink()
      if (!sink) throw new Error(UNAVAILABLE)
      if (input.enabled) return { enabled: true, revokedGrants: 0, revokedCredentials: 0 }
      // Off means: withdraw every standing grant of this session, drop its credentials, and stop the
      // agent work it still has running. Absent grants are the "refuse later" half: A treats a pair
      // with no grant as deny.
      const rows = activeGrants(sink, input.sessionKey)
      let revokedGrants = 0
      let refused = false
      for (const row of rows) {
        if (writeRevoke(sink, row.grant_id).revoked) revokedGrants += 1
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
      const stop = this.stopAll(input.sessionKey)
      if (!reason && stop.reason) reason = stop.reason
      return {
        enabled: false,
        revokedGrants,
        revokedCredentials,
        ...(reason ? { reason } : {})
      }
    },

    stopAll(sessionKey) {
      const sink = deps.sink()
      if (!sink) return { stopped: false, cancelledRunIds: [], reason: UNAVAILABLE }
      const at = now()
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
      return { stopped: true, cancelledRunIds: [] }
    }
  }
}
