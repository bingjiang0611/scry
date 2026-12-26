import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { pruneOrchestrationInDb } from '../host-runtime/orchestration/orchestration-retention'
import { createSessionMessagingAdmin } from './session-messaging-admin'
import { acceptSessionDelegate, completeDelegation, delegationReservation } from './session-delegation'
import {
  buildWakeRecords,
  recheckDelegationWakeBeforeDispatch,
  syncDelegationDeliveriesForParent
} from './session-delegation-delivery'

const DAY = 24 * 3_600_000

let dir: string
let sink: EventSink
let now: number
const preparedTrust: Array<{ runId: string; provider: string; cwd: string }> = []
const prepareTrustGate = (runId: string, provider: string, cwd: string): void => {
  preparedTrust.push({ runId, provider, cwd })
}

function exec(type: string, commandId: string, payload: Record<string, unknown>) {
  return sink.execute({
    type, commandId, actor: 'user:local', scope: 'local', at: now,
    payload, payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
}

function systemExec(type: string, commandId: string, payload: Record<string, unknown>) {
  return sink.execute({
    type, commandId, actor: 'system', scope: 'system', at: now,
    payload, payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
}

function sessions(...keys: string[]): void {
  for (const sessionKey of keys) {
    exec('session.create', `create-${sessionKey}`, { sessionKey, provider: 'claude', profile: null, cwd: dir })
  }
}

function admin() {
  return createSessionMessagingAdmin({ authority: () => ({ sink, prepareTrustGate: () => {} }), now: () => now })
}

function grantRows(grantId: string): { revokedAt: number | null; blockRequests: number } | undefined {
  return sink.handle.db.prepare(
    'SELECT revoked_at AS revokedAt, block_requests AS blockRequests FROM orch_p_session_message_grant WHERE grant_id=?'
  ).get(grantId) as { revokedAt: number | null; blockRequests: number } | undefined
}

function grantRevokedEvents(grantId: string): number {
  return sink.handle.db.prepare(
    `SELECT COUNT(*) AS count FROM orch_event
      WHERE type = 'session_message.grant_revoked'
        AND json_extract(payload, '$.grantId') = ?`
  ).pluck().get(grantId) as number
}

function restartSink(): void {
  sink.close()
  sink = EventSink.open({ userDataDir: dir })
}

function pruneGrantRevocationEvidence(grantId: string): void {
  expect(grantRevokedEvents(grantId)).toBe(1)
  pruneOrchestrationInDb(sink.handle.db, { now: now + 2 * DAY, eventRetentionMs: DAY })
  expect(grantRevokedEvents(grantId)).toBe(0)
}

function runEffect(runId: string, step: string, at: number) {
  const payload = { runId, step, ...(step === 'settled' ? { settledAt: at } : {}) }
  return sink.execute({
    type: 'run.effect_result',
    commandId: `effect:${runId}:${step}:${at}`,
    actor: 'effect:provider.run.start',
    scope: 'system',
    at,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'scry-delegate-grant-'))
  now = Date.now()
  preparedTrust.length = 0
  sink = EventSink.open({ userDataDir: dir })
})

afterEach(() => {
  sink.close()
  rmSync(dir, { recursive: true, force: true })
})

/** Admits `target` through a user-approved one-time message request, which auto-revokes the grant. */
function admitByOneTimeApproval(): { runId: string; grantId: string } {
  sessions('x', 'y')
  exec('run.submit', 'start-x', {
    runId: 'rx', sessionKey: 'x', provider: 'claude', profile: null, cwd: dir,
    claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
  })
  const requestId = 'once-request'
  expect(systemExec('session_message.approval', `approval:${requestId}`, {
    action: 'request', caller: 'x', target: 'y', requestId, runId: 'rx', providerKey: 'px',
    clientId: 'once-client', expiresAt: now + 60_000, message: 'please continue', mode: 'auto'
  }).kind).toBe('accepted')
  expect(admin().decideGrant({ requestId, callerSessionKey: 'x', targetSessionKey: 'y', choice: 'once' }))
    .toMatchObject({ granted: true })
  const runId = sink.getSession('y')?.activeRunId
  if (!runId) throw new Error('one-time approval did not start the target run')
  const grantId = sink.getRun(runId)?.grantId
  if (!grantId) throw new Error('one-time approval run has no admitting grant')
  return { runId, grantId }
}

function startParentRunWithGrant(grantId: string): void {
  sessions('parent', 'helper')
  // session_message.grant derives the stored id from the command id (`grant:<commandId>`).
  const commandId = grantId.startsWith('grant:') ? grantId.slice('grant:'.length) : grantId
  expect(exec('session_message.grant', commandId, {
    grantId, callerSessionKey: 'parent', targetSessionKey: 'helper'
  }).kind).toBe('accepted')
  expect(exec('run.submit', 'start-parent', {
    runId: 'parent-run-id', sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir,
    claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access', grantId
  }).kind).toBe('accepted')
}

describe('F40: admitting-grant revocation distinguishes automatic from explicit', () => {
  it('allows a new delegation from a run admitted by a one-time approval', async () => {
    const { runId, grantId } = admitByOneTimeApproval()
    expect(grantRows(grantId)).toMatchObject({ blockRequests: 0 })
    expect(grantRows(grantId)?.revokedAt).not.toBeNull()
    const result = await acceptSessionDelegate({
      caller: { sessionKey: 'y', providerSessionKey: 'py', runId, hop: 1, grantId },
      request: { clientRequestId: 'after-once', task: '继续同一工作', providerId: 'claude' }
    }, { sink, now: () => now + 1000 })
    expect(result).toMatchObject({ status: 'accepted', stage: 'accepted' })
  })

  it('still refuses a new delegation when the admitting grant was explicitly revoked before a toggle reset', async () => {
    startParentRunWithGrant('grant:parent-explicit')
    expect(admin().revoke('grant:parent-explicit')).toEqual({ revoked: true })
    expect(grantRows('grant:parent-explicit')).toEqual({ revokedAt: now, blockRequests: 1 })
    expect((await admin().setEnabled({ sessionKey: 'parent', enabled: false })).enabled).toBe(false)
    expect((await admin().setEnabled({ sessionKey: 'parent', enabled: true })).enabled).toBe(true)
    expect(grantRows('grant:parent-explicit')?.blockRequests).toBe(0)
    const result = await acceptSessionDelegate({
      caller: {
        sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id',
        hop: 0, grantId: 'grant:parent-explicit'
      },
      request: { clientRequestId: 'after-explicit', task: '显式撤销后不应委派', providerId: 'claude' }
    }, { sink, now: () => now + 2000 })
    expect(result).toMatchObject({ status: 'rejected', code: 'target_not_allowed' })
  })
})

describe('F51: grant revocation evidence survives messaging toggles and event retention', () => {
  async function explicitThenRetained(grantId: string): Promise<void> {
    expect(admin().revoke(grantId)).toEqual({ revoked: true })
    expect(grantRows(grantId)).toEqual({ revokedAt: now, blockRequests: 1 })
    expect((await admin().setEnabled({ sessionKey: 'parent', enabled: false })).enabled).toBe(false)
    expect((await admin().setEnabled({ sessionKey: 'parent', enabled: true })).enabled).toBe(true)
    expect(grantRows(grantId)).toEqual({ revokedAt: now, blockRequests: 0 })
    pruneGrantRevocationEvidence(grantId)
    restartSink()
  }

  async function automaticThenRetained(grantId: string): Promise<void> {
    expect(exec('session_message.revoke', `revoke-auto-${grantId}`, { grantId, automatic: true }).kind).toBe('accepted')
    expect(grantRows(grantId)).toEqual({ revokedAt: now, blockRequests: 0 })
    expect((await admin().setEnabled({ sessionKey: 'parent', enabled: false })).enabled).toBe(false)
    expect((await admin().setEnabled({ sessionKey: 'parent', enabled: true })).enabled).toBe(true)
    expect(grantRows(grantId)).toEqual({ revokedAt: now, blockRequests: 0 })
    pruneGrantRevocationEvidence(grantId)
    restartSink()
  }

  it('rejects a new delegation from an explicit revocation after toggle, retention, replay and the event is gone', async () => {
    startParentRunWithGrant('grant:retained-new')
    await explicitThenRetained('grant:retained-new')
    const result = await acceptSessionDelegate({
      caller: {
        sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id',
        hop: 0, grantId: 'grant:retained-new'
      },
      request: { clientRequestId: 'retained-new', task: '跨 retention 的显式撤销不应委派', providerId: 'claude' }
    }, { sink, now: () => now + 3000 })
    expect(result).toMatchObject({ status: 'rejected', code: 'target_not_allowed' })
  })

  it('rejects completing an accepted delegation from an explicit revocation after toggle, retention and replay', async () => {
    startParentRunWithGrant('grant:retained-complete')
    const accepted = await acceptSessionDelegate({
      caller: {
        sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id',
        hop: 0, grantId: 'grant:retained-complete'
      },
      request: { clientRequestId: 'retained-complete', task: '显式撤销后不应完成派发', providerId: 'rotom' }
    }, { sink, now: () => now + 1000 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    await explicitThenRetained('grant:retained-complete')
    const { delegationId } = delegationReservation('parent', 'retained-complete')
    const completed = await completeDelegation(sink, delegationId, { prepareTrustGate })
    expect(completed.outcome).toBe('failed')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed' })
    expect(sink.getDelegation(delegationId)?.failureReason).toContain('撤销')
    expect(sink.getSession(String(accepted.status === 'accepted' ? accepted.sessionKey : ''))).toBeUndefined()
    expect(sink.getRun(String(accepted.status === 'accepted' ? accepted.taskId : ''))).toBeUndefined()
  })

  it('withholds a managed wake after explicit revocation, toggle, retention and replay', async () => {
    startParentRunWithGrant('grant:retained-wake')
    const accepted = await acceptSessionDelegate({
      caller: {
        sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id',
        hop: 0, grantId: 'grant:retained-wake'
      },
      request: { clientRequestId: 'retained-wake', task: '显式撤销后不应唤醒', providerId: 'rotom' }
    }, { sink, now: () => now + 1000 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (accepted.status !== 'accepted') throw new Error('expected accepted')
    const { delegationId } = delegationReservation('parent', 'retained-wake')
    expect((await completeDelegation(sink, delegationId, { prepareTrustGate })).outcome).toBe('done')
    await explicitThenRetained('grant:retained-wake')
    const taskId = String(accepted.taskId)
    expect(runEffect(taskId, 'dispatched', now + 4000).kind).toBe('accepted')
    expect(runEffect(taskId, 'settled', now + 5000).kind).toBe('accepted')
    syncDelegationDeliveriesForParent(sink, 'parent-run-id', { now: now + 6000 })
    expect(buildWakeRecords(sink, 'parent-run-id')).toEqual([])
    expect(sink.handle.db.prepare(
      "SELECT COUNT(*) AS count FROM orch_p_run WHERE parent_run_id = 'parent-run-id' AND intent_command_id LIKE 'agent-wake:delegation:%'"
    ).get()).toEqual({ count: 0 })
  })

  it('cancels a recorded managed wake before dispatch after explicit revocation, toggle, retention and replay', async () => {
    startParentRunWithGrant('grant:retained-recorded-wake')
    const accepted = await acceptSessionDelegate({
      caller: {
        sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id',
        hop: 0, grantId: 'grant:retained-recorded-wake'
      },
      request: { clientRequestId: 'retained-recorded-wake', task: '显式撤销后不应派发已入队唤醒', providerId: 'rotom' }
    }, { sink, now: () => now + 1000 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (accepted.status !== 'accepted') throw new Error('expected accepted')
    const { delegationId } = delegationReservation('parent', 'retained-recorded-wake')
    expect((await completeDelegation(sink, delegationId, { prepareTrustGate })).outcome).toBe('done')
    const taskId = String(accepted.taskId)
    expect(runEffect(taskId, 'dispatched', now + 4000).kind).toBe('accepted')
    expect(runEffect(taskId, 'settled', now + 5000).kind).toBe('accepted')
    syncDelegationDeliveriesForParent(sink, 'parent-run-id', { now: now + 6000 })
    const wakeRunId = buildWakeRecords(sink, 'parent-run-id')[0]?.runId
    expect(wakeRunId).toBeTruthy()
    await explicitThenRetained('grant:retained-recorded-wake')
    expect(recheckDelegationWakeBeforeDispatch(sink, wakeRunId!, now + 7000))
      .toMatchObject({ ok: false, wake: true, reason: 'delegation_revoked' })
    expect(sink.getRun(wakeRunId!)?.lifecycle).toBe('cancelled')
  })

  it('keeps automatic revocations non-blocking after toggle, retention and replay', async () => {
    startParentRunWithGrant('grant:retained-auto')
    await automaticThenRetained('grant:retained-auto')
    const accepted = await acceptSessionDelegate({
      caller: {
        sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id',
        hop: 0, grantId: 'grant:retained-auto'
      },
      request: { clientRequestId: 'retained-auto', task: '自动撤销后仍可委派', providerId: 'rotom' }
    }, { sink, now: () => now + 3000 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (accepted.status !== 'accepted') throw new Error('expected accepted')
    const { delegationId } = delegationReservation('parent', 'retained-auto')
    expect((await completeDelegation(sink, delegationId, { prepareTrustGate })).outcome).toBe('done')
    const taskId = String(accepted.taskId)
    expect(runEffect(taskId, 'dispatched', now + 4000).kind).toBe('accepted')
    expect(runEffect(taskId, 'settled', now + 5000).kind).toBe('accepted')
    syncDelegationDeliveriesForParent(sink, 'parent-run-id', { now: now + 6000 })
    expect(buildWakeRecords(sink, 'parent-run-id').length).toBeGreaterThan(0)
  })
})

describe('F50: missing or blocked grant revocation state', () => {
  it('withholds the first dispatch when an explicitly revoked parent grant survives a messaging toggle reset', async () => {
    startParentRunWithGrant('grant:parent-toggle')
    const accepted = await acceptSessionDelegate({
      caller: {
        sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id',
        hop: 0, grantId: 'grant:parent-toggle'
      },
      request: { clientRequestId: 'toggle-reset', task: '显式撤销后不应派发', providerId: 'rotom' }
    }, { sink, now: () => now + 1000 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (accepted.status !== 'accepted') throw new Error('expected accepted')
    expect(admin().revoke('grant:parent-toggle')).toEqual({ revoked: true })
    expect(grantRows('grant:parent-toggle')).toEqual({ revokedAt: now, blockRequests: 1 })
    expect((await admin().setEnabled({ sessionKey: 'parent', enabled: false })).enabled).toBe(false)
    expect((await admin().setEnabled({ sessionKey: 'parent', enabled: true })).enabled).toBe(true)
    expect(grantRows('grant:parent-toggle')?.blockRequests).toBe(0)

    const { delegationId } = delegationReservation('parent', 'toggle-reset')
    const completed = await completeDelegation(sink, delegationId, { prepareTrustGate })
    expect(completed.outcome).toBe('failed')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed' })
    expect(sink.getDelegation(delegationId)?.failureReason).toContain('撤销')
    expect(sink.getSession(String(accepted.sessionKey))).toBeUndefined()
    expect(sink.getRun(String(accepted.taskId))).toBeUndefined()
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_outbox WHERE kind=? AND run_id=?')
      .get('provider.run.start', String(accepted.taskId))).toMatchObject({ count: 0 })
  })

  it('blocks delegation once an explicit revocation upgrades an earlier automatic revocation', async () => {
    startParentRunWithGrant('grant:parent-auto-explicit')
    expect(exec('session_message.revoke', 'revoke-auto-parent', { grantId: 'grant:parent-auto-explicit', automatic: true }).kind).toBe('accepted')
    expect(grantRows('grant:parent-auto-explicit')).toEqual({ revokedAt: now, blockRequests: 0 })
    now += 1000
    expect(admin().revoke('grant:parent-auto-explicit')).toEqual({ revoked: true })
    expect(sink.handle.db.prepare(
      'SELECT revoked_at AS revokedAt, block_requests AS blockRequests, revocation_source AS revocationSource FROM orch_p_session_message_grant WHERE grant_id=?'
    ).get('grant:parent-auto-explicit')).toEqual({ revokedAt: now, blockRequests: 1, revocationSource: 'explicit' })
    const result = await acceptSessionDelegate({
      caller: {
        sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id',
        hop: 0, grantId: 'grant:parent-auto-explicit'
      },
      request: { clientRequestId: 'auto-then-explicit', task: '自动撤销后显式撤销不应委派', providerId: 'claude' }
    }, { sink, now: () => now + 2000 })
    expect(result).toMatchObject({ status: 'rejected', code: 'target_not_allowed' })
  })

  it('keeps an accepted delegation dispatchable after an automatic revocation and a toggle', async () => {
    startParentRunWithGrant('grant:parent-auto')
    const accepted = await acceptSessionDelegate({
      caller: {
        sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id',
        hop: 0, grantId: 'grant:parent-auto'
      },
      request: { clientRequestId: 'auto-toggle', task: '自动撤销后仍派发', providerId: 'rotom' }
    }, { sink, now: () => now + 1000 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (accepted.status !== 'accepted') throw new Error('expected accepted')
    expect(exec('session_message.revoke', 'revoke-auto', { grantId: 'grant:parent-auto', automatic: true }).kind).toBe('accepted')
    expect((await admin().setEnabled({ sessionKey: 'parent', enabled: false })).enabled).toBe(false)
    expect((await admin().setEnabled({ sessionKey: 'parent', enabled: true })).enabled).toBe(true)
    expect(grantRows('grant:parent-auto')).toMatchObject({ blockRequests: 0 })

    const { delegationId } = delegationReservation('parent', 'auto-toggle')
    const completed = await completeDelegation(sink, delegationId, { prepareTrustGate })
    expect(completed.outcome).toBe('done')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'ready' })
    expect(sink.getSession(String(accepted.sessionKey))).toMatchObject({ parentSessionKey: 'parent', provider: 'rotom' })
  })
})
