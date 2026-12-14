import type { OrchestrationCommand } from './orchestrator-commands'
import { acceptDecision, makeEvent, stickyReject, type DecisionResult, type OrchestratorReadView } from './orchestrator-handlers'
import { LOCAL_USER_ACTOR, isPeerActor } from './types'

function userAuthorized(actor: string): boolean {
  return actor === LOCAL_USER_ACTOR || isPeerActor(actor)
}

function grantIdOf(cmd: OrchestrationCommand): string {
  return `grant:${cmd.commandId}`
}

/**
 * W32-A: a grant is the user's own decision about one ordered session pair. Only the user (local or
 * paired owner) may write it; an agent cannot widen its own reach, and absent means deny.
 */
export function decideSessionMessageGrant(
  cmd: Extract<OrchestrationCommand, { type: 'session_message.grant' }>,
  view: OrchestratorReadView
): DecisionResult {
  if (!userAuthorized(cmd.actor)) return { kind: 'rejected', reason: 'device_not_authorized', sticky: false, writeReceipt: false }
  const { callerSessionKey, targetSessionKey } = cmd.payload
  if (!callerSessionKey || !targetSessionKey || callerSessionKey === targetSessionKey) {
    return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
  }
  if (!view.getSession(callerSessionKey) || !view.getSession(targetSessionKey)) {
    return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
  }
  const grantId = grantIdOf(cmd)
  return acceptDecision(
    cmd,
    [
      makeEvent(cmd, 0, {
        type: 'session_message.grant_recorded',
        stream: `session:${callerSessionKey}`,
        sessionKey: callerSessionKey,
        payload: { grantId, callerSessionKey, targetSessionKey, createdAt: cmd.at }
      })
    ],
    [],
    { grantId, callerSessionKey, targetSessionKey }
  )
}

export function decideSessionMessageRevoke(
  cmd: Extract<OrchestrationCommand, { type: 'session_message.revoke' }>,
  view: OrchestratorReadView
): DecisionResult {
  if (!userAuthorized(cmd.actor)) return { kind: 'rejected', reason: 'device_not_authorized', sticky: false, writeReceipt: false }
  if (!view.getGrant) return { kind: 'rejected', reason: 'orchestration_write_indeterminate', sticky: false, writeReceipt: false }
  const grant = view.getGrant(cmd.payload.grantId)
  if (!grant) return stickyReject(cmd, 'invalid_target', { writeReceipt: true })
  // Revoking twice is the same state; the second call records nothing new.
  if (grant.revokedAt !== null) {
    return acceptDecision(cmd, [], [], { grantId: grant.grantId, revokedAt: grant.revokedAt })
  }
  return acceptDecision(
    cmd,
    [
      makeEvent(cmd, 0, {
        type: 'session_message.grant_revoked',
        stream: `session:${grant.callerSessionKey}`,
        sessionKey: grant.callerSessionKey,
        payload: { grantId: grant.grantId, revokedAt: cmd.at }
      })
    ],
    [],
    { grantId: grant.grantId, revokedAt: cmd.at }
  )
}
