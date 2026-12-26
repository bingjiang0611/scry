import type { OrchestrationCommand } from './orchestrator-commands'
import { acceptDecision, makeEvent, stickyReject, type DecisionResult, type OrchestratorReadView } from './orchestrator-handlers'
import { LOCAL_USER_ACTOR, isPeerActor } from './types'

export function decideApproval(
  cmd: Extract<OrchestrationCommand, { type: 'session_message.approval' }>,
  view: OrchestratorReadView
): DecisionResult {
  const p = cmd.payload
  const reject = () => stickyReject(cmd, 'invalid_target', { writeReceipt: true })
  const hostAction = p.action === 'request' || (p.action === 'resolve' && p.status === 'expired')
  if (cmd.actor !== (hostAction ? 'system' : LOCAL_USER_ACTOR)) return reject()
  const event = (payload: Record<string, unknown>, index = 0) => makeEvent(cmd, index, {
    type: 'session_message.approval', stream: `session:${p.caller}`, sessionKey: p.caller,
    cwd: view.getSession(p.caller)?.cwd, payload
  })
  if (p.action === 'request') {
    const caller = view.getSession(p.caller)
    const run = view.getRun(p.runId)
    if (!run || run.sessionKey !== p.caller || caller?.activeRunId !== p.runId ||
        p.caller === p.target || view.getSession(p.target)?.archivedAt !== null ||
        !p.message || !p.requestId || p.expiresAt <= cmd.at || p.expiresAt > cmd.at + 600_000) return reject()
    const { message, ...meta } = p
    const events = [event(meta)]
    // Bound each JSON event even when every input character requires a six-byte escape.
    for (const text of message.match(/[\s\S]{1,2000}/gu) ?? []) {
      events.push(event({ action: 'text', requestId: p.requestId, text }, events.length))
    }
    return acceptDecision(cmd, events, [], { requestId: p.requestId })
  }
  if (p.action === 'resolve') {
    const row = view.pendingMessage?.(p.requestId)
    if (!row || row.caller !== p.caller || (row.expiresAt <= cmd.at) !== (p.status === 'expired')) return reject()
  } else if (!view.getSession(p.caller)) return reject()
  return acceptDecision(cmd, [event(p)], [], { action: p.action })
}

function userAuthorized(actor: string): boolean {
  return actor === LOCAL_USER_ACTOR || isPeerActor(actor)
}

function grantIdOf(cmd: OrchestrationCommand): string {
  return `grant:${cmd.commandId}`
}

export function decideSessionMessageGrant(
  cmd: Extract<OrchestrationCommand, { type: 'session_message.grant' }>,
  view: OrchestratorReadView
): DecisionResult {
  const automatic = cmd.payload.source === 'auto'
  if (automatic ? cmd.actor !== 'system' : !userAuthorized(cmd.actor)) {
    return { kind: 'rejected', reason: 'device_not_authorized', sticky: false, writeReceipt: false }
  }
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
        payload: { grantId, callerSessionKey, targetSessionKey, createdAt: cmd.at, ...(automatic ? { source: 'auto' } : {}) }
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
  const automatic = cmd.payload.automatic === true
  // Explicit evidence takes precedence over automatic and unproven legacy revocations.
  if (grant.revokedAt !== null && (automatic || grant.revocationSource === 'explicit')) {
    return acceptDecision(cmd, [], [], { grantId: grant.grantId, revokedAt: grant.revokedAt })
  }
  return acceptDecision(
    cmd,
    [
      makeEvent(cmd, 0, {
        type: 'session_message.grant_revoked',
        stream: `session:${grant.callerSessionKey}`,
        sessionKey: grant.callerSessionKey,
        payload: { grantId: grant.grantId, revokedAt: cmd.at, ...(automatic ? { automatic: true } : {}) }
      })
    ],
    [],
    { grantId: grant.grantId, revokedAt: cmd.at }
  )
}
