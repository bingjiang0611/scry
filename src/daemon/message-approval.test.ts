import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { parseRouting } from '../main/remote/host-controller-routing'
import type { AgentPermissionMode } from '../shared/runtime-types'
import type { SessionMessageGrantChoice } from '../shared/session-messaging-ui'
import { createSessionMessagingAdmin } from './session-messaging-admin'

const CALLER = 'caller'
const TARGET = 'target'
const CALLER_RUN = 'caller-run'
const AT = 1_700_000_000_000

interface World {
  sink: EventSink
  dir: string
}

const worlds: World[] = []

afterEach(() => {
  for (const world of worlds.splice(0)) {
    world.sink.close()
    rmSync(world.dir, { recursive: true, force: true })
  }
})

function open(): World {
  const dir = mkdtempSync(join(tmpdir(), 'scry-message-approval-'))
  const sink = EventSink.open({ userDataDir: dir })
  const world = { sink, dir }
  worlds.push(world)
  return world
}

function exec(sink: EventSink, type: string, commandId: string, payload: Record<string, unknown>, at = AT) {
  return sink.execute({
    type, commandId, actor: 'user:local', scope: 'local', at,
    payload, payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
}

function systemExec(sink: EventSink, type: string, commandId: string, payload: Record<string, unknown>, at = AT) {
  return sink.execute({
    type, commandId, actor: 'system', scope: 'system', at,
    payload, payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
}

function effect(sink: EventSink, commandId: string, runId: string, step: string, at = AT) {
  const payload = { runId, step, ...(step === 'settled' ? { settledAt: at } : {}) }
  return sink.execute({
    type: 'run.effect_result', commandId, actor: 'effect:provider.run.start', scope: 'system', at,
    payload, payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
}

function createSession(world: World, sessionKey: string, provider: string): void {
  expect(exec(world.sink, 'session.create', `create-${sessionKey}`, {
    sessionKey, provider, profile: null, cwd: world.dir
  }).kind).toBe('accepted')
}

function startRun(world: World, input: {
  runId: string
  sessionKey: string
  provider: string
  permissionMode: AgentPermissionMode
}): void {
  expect(exec(world.sink, 'run.submit', `start-${input.runId}`, {
    runId: input.runId,
    sessionKey: input.sessionKey,
    provider: input.provider,
    profile: null,
    cwd: world.dir,
    claimMode: 'immediate',
    dispatchImmediately: true,
    permissionMode: input.permissionMode
  }).kind).toBe('accepted')
}

function requestApproval(world: World, input: {
  requestId?: string
  caller?: string
  target?: string
  runId?: string
  providerKey?: string
  mode?: 'auto' | 'queue'
  at?: number
  expiresAt?: number
  message?: string
} = {}): string {
  const at = input.at ?? AT
  const requestId = input.requestId ?? 'req'
  expect(systemExec(world.sink, 'session_message.approval', `approval:${requestId}`, {
    action: 'request',
    caller: input.caller ?? CALLER,
    target: input.target ?? TARGET,
    requestId,
    runId: input.runId ?? CALLER_RUN,
    providerKey: input.providerKey ?? 'p-caller',
    clientId: `client-${requestId}`,
    expiresAt: input.expiresAt ?? at + 600_000,
    message: input.message ?? 'hello',
    mode: input.mode ?? 'auto'
  }, at).kind).toBe('accepted')
  return requestId
}

function admin(world: World, at = AT) {
  return createSessionMessagingAdmin({ authority: () => ({ sink: world.sink, prepareTrustGate: () => {} }), now: () => at })
}

function answer(world: World, requestId: string, choice: SessionMessageGrantChoice, at = AT, pair = {
  callerSessionKey: CALLER, targetSessionKey: TARGET
}) {
  return admin(world, at).decideGrant({ requestId, ...pair, choice })
}

function countRuns(world: World, sessionKey: string): number {
  return world.sink.handle.db.prepare('SELECT COUNT(*) FROM orch_p_run WHERE session_key = ?').pluck().get(sessionKey) as number
}

function countStartIntents(world: World, sessionKey: string): number {
  return world.sink.handle.db.prepare(
    "SELECT COUNT(*) FROM orch_outbox WHERE kind='provider.run.start' AND json_extract(payload, '$.sessionKey') = ?"
  ).pluck().get(sessionKey) as number
}

function grantRow(world: World, grantId: string) {
  return world.sink.handle.db.prepare(
    'SELECT revoked_at AS revokedAt, block_requests AS blockRequests, revocation_source AS revocationSource FROM orch_p_session_message_grant WHERE grant_id=?'
  ).get(grantId) as { revokedAt: number | null; blockRequests: number; revocationSource: string | null } | undefined
}

function requestStatus(world: World, requestId: string): string | undefined {
  return world.sink.handle.db.prepare('SELECT status FROM orch_p_message_request WHERE request_id=?').pluck().get(requestId) as string | undefined
}

function startIntent(world: World, runId: string) {
  const row = world.sink.handle.db.prepare(
    "SELECT payload FROM orch_outbox WHERE run_id=? AND kind='provider.run.start'"
  ).get(runId) as { payload: string } | undefined
  return row ? parseRouting(JSON.parse(row.payload).body.inline) : null
}

describe('F29: pending message approval permission derivation', () => {
  it('rolls back the grant, queued run and prepared trust together if approval cannot be completed', () => {
    const world = open()
    createSession(world, CALLER, 'codex')
    createSession(world, TARGET, 'codex')
    startRun(world, { sessionKey: CALLER, provider: 'codex', runId: CALLER_RUN, permissionMode: 'default' })
    const requestId = requestApproval(world)
    const { sink } = world
    const prepared = new Set<string>()
    const released: string[] = []
    const control = createSessionMessagingAdmin({
      authority: () => ({
        sink,
        prepareTrustGate(runId, provider, cwd, options) {
          expect([provider, cwd, options?.persist]).toEqual(['codex', world.dir, 'required'])
          prepared.add(runId)
          return () => { prepared.delete(runId); released.push(runId) }
        }
      }),
      now: () => AT
    })
    const accept = () => control.decideGrant({ callerSessionKey: CALLER, targetSessionKey: TARGET, choice: 'once', requestId })
    sink.handle.db.exec(`CREATE TEMP TRIGGER fail_resolution BEFORE UPDATE ON orch_p_message_request
      WHEN NEW.status='delivered' BEGIN SELECT RAISE(ABORT, 'resolution unavailable'); END`)
    expect(accept).toThrow()
    expect(released).toHaveLength(1)
    expect(prepared.size).toBe(0)
    expect(countRuns(world, TARGET)).toBe(0)
    expect(grantRow(world, `grant:once:${requestId}`)).toBeUndefined()
    expect(requestStatus(world, requestId)).toBe('awaiting_approval')
    sink.handle.db.exec('DROP TRIGGER fail_resolution')
    expect(accept()).toMatchObject({ granted: true })
    expect(requestStatus(world, requestId)).toBe('delivered')
    expect([...prepared]).toEqual([sink.getSession(TARGET)?.lastRunId])
    expect(accept()).toMatchObject({ granted: false })
    expect(countRuns(world, TARGET)).toBe(1)
  })

  it.each([
    ['claude', 'pi', 'once'],
    ['claude', 'pi', 'session'],
    ['claude', 'rotom', 'once'],
    ['claude', 'rotom', 'session']
  ] as const)('approves a fresh %s->%s target at full_access (%s) and dispatches it', (callerProvider, targetProvider, choice) => {
    const world = open()
    createSession(world, CALLER, callerProvider)
    createSession(world, TARGET, targetProvider)
    startRun(world, { runId: CALLER_RUN, sessionKey: CALLER, provider: callerProvider, permissionMode: 'full_access' })
    const requestId = requestApproval(world)
    expect(answer(world, requestId, choice)).toMatchObject({ granted: true })
    const runId = world.sink.getSession(TARGET)?.activeRunId
    expect(runId).toBeTruthy()
    expect(world.sink.getRun(runId!)).toMatchObject({
      provider: targetProvider, permissionMode: 'full_access', origin: 'agent', hop: 1, lifecycle: 'recorded'
    })
    expect(startIntent(world, runId!)).toMatchObject({
      providerId: targetProvider, permissionMode: 'full_access', prompt: 'hello'
    })
    expect(effect(world.sink, `dispatch-${runId}`, runId!, 'admitted_and_dispatched').kind).toBe('accepted')
    expect(world.sink.getRun(runId!)).toMatchObject({
      provider: targetProvider, permissionMode: 'full_access', origin: 'agent', hop: 1, lifecycle: 'dispatched'
    })
    const grantId = choice === 'once' ? `grant:once:${requestId}` : `grant:${requestId}`
    expect(grantRow(world, grantId)).toEqual(choice === 'once'
      ? { revokedAt: AT, blockRequests: 0, revocationSource: 'automatic' }
      : { revokedAt: null, blockRequests: 0, revocationSource: null })
    expect(requestStatus(world, requestId)).toBe('delivered')
  })

  it('approves a Codex full-access caller to a fresh Rotom target across Providers', () => {
    const world = open()
    createSession(world, CALLER, 'codex')
    createSession(world, TARGET, 'rotom')
    startRun(world, { runId: CALLER_RUN, sessionKey: CALLER, provider: 'codex', permissionMode: 'full_access' })
    const requestId = requestApproval(world, { requestId: 'codex-rotom' })
    expect(answer(world, requestId, 'session')).toMatchObject({ granted: true })
    const runId = world.sink.getSession(TARGET)?.activeRunId
    expect(runId).toBeTruthy()
    expect(world.sink.getRun(runId!)).toMatchObject({ provider: 'rotom', permissionMode: 'full_access' })
  })

  it.each(['pi', 'rotom'] as const)('refuses to promote a default caller to a fresh %s full_access target', targetProvider => {
    const world = open()
    createSession(world, CALLER, 'claude')
    createSession(world, TARGET, targetProvider)
    startRun(world, { runId: CALLER_RUN, sessionKey: CALLER, provider: 'claude', permissionMode: 'default' })
    const requestId = requestApproval(world)
    expect(answer(world, requestId, 'session')).toEqual({ granted: false, reason: 'permission_wider_than_caller' })
    expect(countRuns(world, TARGET)).toBe(0)
    expect(countStartIntents(world, TARGET)).toBe(0)
    expect(grantRow(world, `grant:${requestId}`)).toEqual({ revokedAt: AT, blockRequests: 0, revocationSource: 'automatic' })
    expect(requestStatus(world, requestId)).toBe('denied')
  })

  it('keeps a fresh same-Provider target at its own default under a full-access caller', () => {
    const world = open()
    createSession(world, CALLER, 'claude')
    createSession(world, TARGET, 'claude')
    startRun(world, { runId: CALLER_RUN, sessionKey: CALLER, provider: 'claude', permissionMode: 'full_access' })
    const requestId = requestApproval(world)
    expect(answer(world, requestId, 'session')).toMatchObject({ granted: true })
    const runId = world.sink.getSession(TARGET)?.activeRunId
    expect(runId).toBeTruthy()
    expect(world.sink.getRun(runId!)).toMatchObject({ provider: 'claude', permissionMode: 'default' })
  })

  it('keeps the target recorded default instead of raising it to the caller tier', () => {
    const world = open()
    createSession(world, CALLER, 'claude')
    createSession(world, TARGET, 'claude')
    startRun(world, { runId: CALLER_RUN, sessionKey: CALLER, provider: 'claude', permissionMode: 'full_access' })
    startRun(world, { runId: 'target-old', sessionKey: TARGET, provider: 'claude', permissionMode: 'default' })
    expect(effect(world.sink, 'settle-target-old', 'target-old', 'settled').kind).toBe('accepted')
    const requestId = requestApproval(world)
    expect(answer(world, requestId, 'session')).toMatchObject({ granted: true })
    const runId = world.sink.getSession(TARGET)?.activeRunId
    expect(runId).toBeTruthy()
    expect(runId).not.toBe('target-old')
    expect(world.sink.getRun(runId!)).toMatchObject({ provider: 'claude', permissionMode: 'default' })
    expect(countRuns(world, TARGET)).toBe(2)
  })

  it.each(['pi', 'rotom'] as const)('refuses an existing %s target whose recorded permission is wider than the caller', targetProvider => {
    const world = open()
    createSession(world, CALLER, 'claude')
    createSession(world, TARGET, targetProvider)
    startRun(world, { runId: CALLER_RUN, sessionKey: CALLER, provider: 'claude', permissionMode: 'default' })
    startRun(world, { runId: 'target-wide', sessionKey: TARGET, provider: targetProvider, permissionMode: 'full_access' })
    expect(effect(world.sink, 'settle-target-wide', 'target-wide', 'settled').kind).toBe('accepted')
    const requestId = requestApproval(world)
    expect(answer(world, requestId, 'session')).toEqual({ granted: false, reason: 'permission_wider_than_caller' })
    expect(countRuns(world, TARGET)).toBe(1)
    expect(countStartIntents(world, TARGET)).toBe(1)
    expect(grantRow(world, `grant:${requestId}`)).toEqual({ revokedAt: AT, blockRequests: 0, revocationSource: 'automatic' })
    expect(requestStatus(world, requestId)).toBe('denied')
  })

  it('enqueues behind a live target and dispatches the approved full_access tier after it settles', () => {
    const world = open()
    createSession(world, CALLER, 'claude')
    createSession(world, TARGET, 'pi')
    startRun(world, { runId: CALLER_RUN, sessionKey: CALLER, provider: 'claude', permissionMode: 'full_access' })
    startRun(world, { runId: 'target-live', sessionKey: TARGET, provider: 'pi', permissionMode: 'full_access' })
    const requestId = requestApproval(world)
    expect(answer(world, requestId, 'session')).toMatchObject({ granted: true })
    const queuedId = world.sink.handle.db.prepare(
      "SELECT run_id FROM orch_p_run WHERE session_key=? AND run_id <> 'target-live'"
    ).pluck().get(TARGET) as string | undefined
    expect(queuedId).toBeTruthy()
    expect(world.sink.getRun(queuedId!)).toMatchObject({
      lifecycle: 'queued', provider: 'pi', permissionMode: 'full_access', origin: 'agent'
    })
    expect(effect(world.sink, 'settle-target-live', 'target-live', 'settled').kind).toBe('accepted')
    expect(effect(world.sink, 'dispatch-queued', queuedId!, 'admitted_and_dispatched').kind).toBe('accepted')
    expect(world.sink.getRun(queuedId!)).toMatchObject({
      lifecycle: 'dispatched', provider: 'pi', permissionMode: 'full_access'
    })
    expect(startIntent(world, queuedId!)).toMatchObject({
      providerId: 'pi', permissionMode: 'full_access', prompt: 'hello'
    })
  })

  it('refuses an expired approval before granting or starting the target', () => {
    const world = open()
    createSession(world, CALLER, 'claude')
    createSession(world, TARGET, 'pi')
    startRun(world, { runId: CALLER_RUN, sessionKey: CALLER, provider: 'claude', permissionMode: 'full_access' })
    const requestId = requestApproval(world, { expiresAt: AT + 1 })
    expect(answer(world, requestId, 'session', AT + 1)).toEqual({ granted: false, reason: 'expired' })
    expect(countRuns(world, TARGET)).toBe(0)
    expect(countStartIntents(world, TARGET)).toBe(0)
    expect(grantRow(world, `grant:${requestId}`)).toBeUndefined()
    expect(requestStatus(world, requestId)).toBe('expired')
  })

  it('resolves a denied approval without creating a grant or starting the target', () => {
    const world = open()
    createSession(world, CALLER, 'claude')
    createSession(world, TARGET, 'pi')
    startRun(world, { runId: CALLER_RUN, sessionKey: CALLER, provider: 'claude', permissionMode: 'full_access' })
    const requestId = requestApproval(world)
    expect(answer(world, requestId, 'deny')).toEqual({ granted: false, reason: 'denied_by_user' })
    expect(countRuns(world, TARGET)).toBe(0)
    expect(countStartIntents(world, TARGET)).toBe(0)
    expect(grantRow(world, `grant:${requestId}`)).toBeUndefined()
    expect(requestStatus(world, requestId)).toBe('denied')
  })

  it('refuses an approval after messaging is disabled and after an explicit revoke', async () => {
    const world = open()
    createSession(world, CALLER, 'claude')
    createSession(world, TARGET, 'pi')
    startRun(world, { runId: CALLER_RUN, sessionKey: CALLER, provider: 'claude', permissionMode: 'full_access' })
    const disabledRequest = requestApproval(world, { requestId: 'disabled' })
    const control = admin(world)
    await control.setEnabled({ sessionKey: TARGET, enabled: false })
    expect(control.decideGrant({
      requestId: disabledRequest, callerSessionKey: CALLER, targetSessionKey: TARGET, choice: 'session'
    })).toEqual({ granted: false, reason: 'invalid_request' })
    expect(countRuns(world, TARGET)).toBe(0)
    expect(requestStatus(world, disabledRequest)).toBe('denied')
    await control.setEnabled({ sessionKey: TARGET, enabled: true })

    const revokedRequest = requestApproval(world, { requestId: 'revoked' })
    expect(control.decideGrant({
      requestId: revokedRequest, callerSessionKey: CALLER, targetSessionKey: TARGET, choice: 'session'
    })).toMatchObject({ granted: true })
    const grantId = `grant:${revokedRequest}`
    expect(control.revoke(grantId)).toEqual({ revoked: true })
    expect(grantRow(world, grantId)).toEqual({ revokedAt: AT, blockRequests: 1, revocationSource: 'explicit' })
  })
})
