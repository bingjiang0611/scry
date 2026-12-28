import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { deliveryGateReads } from '../host-runtime/orchestration/session-messaging-gate'
import { SESSION_MESSAGING_LIMITS } from '../shared/session-messaging-limits'
import type { AgentCallerIdentity } from '../shared/session-messaging'
import type { AgentPermissionMode } from '../shared/runtime-types'
import { sessionCollaboration } from './session-collaboration'
import { createSessionMessagingAdmin } from './session-messaging-admin'
import { sendSessionMessage, type SessionMessagingDeps } from './session-messaging'

const PEER = `peer:${'a'.repeat(64)}`
const CALLER = 'sess-a'
const TARGET = 'sess-b'
const CALLER_RUN = 'run-a'
const GRANT_ID = 'grant:g1'
const AT = 1_700_000_000_000

function open() {
  const userData = mkdtempSync(join(tmpdir(), 'scry-session-messaging-'))
  return { sink: EventSink.open({ userDataDir: userData, authorizedActors: [PEER] }), userData }
}

function exec(sink: EventSink, type: string, commandId: string, payload: Record<string, unknown>) {
  return sink.execute({
    type,
    commandId,
    actor: PEER,
    scope: 'local',
    at: AT,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
}

function effect(sink: EventSink, commandId: string, runId: string, step: string, at = AT) {
  const payload: Record<string, unknown> = { runId, step, ...(step === 'settled' ? { settledAt: at } : {}) }
  return sink.execute({
    type: 'run.effect_result',
    commandId,
    actor: 'effect:provider.run.start',
    scope: 'system',
    at,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
}

function seed(sink: EventSink, options: { callerMode?: AgentPermissionMode; callerProvider?: string; targetProvider?: string } = {}): void {
  expect(exec(sink, 'session.create', 'sess-a', { sessionKey: CALLER, provider: options.callerProvider ?? 'claude', profile: null, cwd: '/w' }).kind).toBe('accepted')
  expect(exec(sink, 'session.create', 'sess-b', { sessionKey: TARGET, provider: options.targetProvider ?? 'claude', profile: null, cwd: '/w' }).kind).toBe('accepted')
  expect(
    exec(sink, 'run.submit', 'submit-a', {
      runId: CALLER_RUN,
      sessionKey: CALLER,
      provider: options.callerProvider ?? 'claude',
      profile: null,
      cwd: '/w',
      claimMode: 'immediate',
      dispatchImmediately: true,
      permissionMode: options.callerMode ?? 'auto_accept_edits'
    }).kind
  ).toBe('accepted')
  expect(
    exec(sink, 'session_message.grant', 'g1', { callerSessionKey: CALLER, targetSessionKey: TARGET }).kind
  ).toBe('accepted')
}

function caller(overrides: Partial<AgentCallerIdentity> = {}): AgentCallerIdentity {
  return {
    sessionKey: CALLER,
    providerSessionKey: 'psess-caller',
    runId: CALLER_RUN,
    hop: 0,
    grantId: GRANT_ID,
    ...overrides
  }
}

function deps(sink: EventSink, modes: Record<string, AgentPermissionMode> = {}, targetMode: { target: AgentPermissionMode | null } = { target: null }): SessionMessagingDeps {
  let counter = 0
  return {
    sink,
    now: () => AT,
    prepareTrustGate: () => {},
    newRunId: () => `run-target-${(counter += 1)}`,
    callerPermissionMode: (runId) => modes[runId] ?? (sink.getRun(runId)?.permissionMode ?? 'default'),
    workspaceKeyFor: (cwd) => `git:${cwd}`,
    steer: async () => ({ status: 'accepted' }),
    steerSupported: () => false,
    stop: () => false,
    targetPermissionMode: () => targetMode.target
  }
}

/** The daemon entry, not the pure decision: a send goes through EventSink like any other command. */
function send(sink: EventSink, request: { clientRequestId: string; message?: string } = { clientRequestId: 'req-1' }) {
  return sendSessionMessage(
    { caller: caller(), request: { targetSessionKey: TARGET, message: request.message ?? '看看进展', clientRequestId: request.clientRequestId } },
    deps(sink)
  )
}

function managedTask(sink: EventSink, commandId: string, parentRunId: string, runId: string, sessionKey = TARGET) {
  return exec(sink, 'run.submit', commandId, {
    runId, sessionKey, provider: 'claude', profile: null, cwd: '/w', promptPreview: '受管任务',
    claimMode: 'immediate', origin: 'agent', parentRunId, permissionMode: 'default', grantId: GRANT_ID
  })
}

it('never pumps an unrecorded message and prepares only one target snapshot after a retry', async () => {
  const { sink, userData } = open()
  try {
    seed(sink)
    const request = { caller: caller(), request: { targetSessionKey: TARGET, message: 'hello', clientRequestId: 'durable' } }
    const delivered: string[] = []
    let pumps = 0
    const authority = { ...deps(sink), pump: () => { pumps++ } }
    await expect(sendSessionMessage(request, {
      ...authority,
      prepareTrustGate() { throw new Error('snapshot unavailable') }
    })).rejects.toThrow('snapshot unavailable')
    expect(pumps).toBe(0)
    expect(sink.getSession(TARGET)?.lastRunId).toBeNull()
    authority.prepareTrustGate = (id, provider, cwd, options) => {
      expect([provider, cwd, options?.persist]).toEqual(['claude', '/w', 'required'])
      delivered.push(id)
    }
    await expect(sendSessionMessage(request, authority)).resolves.toMatchObject({ status: 'accepted' })
    await expect(sendSessionMessage(request, authority)).resolves.toMatchObject({ status: 'rejected', code: 'duplicate_client_request_id' })
    expect(delivered).toEqual([sink.getSession(TARGET)?.lastRunId])
    expect(pumps).toBe(1)
  } finally {
    sink.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

describe('W32-A: a steered delivery is gated and reported honestly', () => {
  function liveSteerable(sink: EventSink) {
    expect(
      exec(sink, 'run.submit', 'target-live', {
        runId: 'run-b-live', sessionKey: TARGET, provider: 'claude', profile: null, cwd: '/w',
        claimMode: 'immediate', dispatchImmediately: true
      }).kind
    ).toBe('accepted')
    return { ...deps(sink), steerSupported: () => true }
  }

  it('propagates alternating steer hops until the next send hits maxHop', async () => {
    const { sink, userData } = open()
    try {
      seed(sink, { callerMode: 'default' })
      const base = liveSteerable(sink)
      for (let i = 0; i <= SESSION_MESSAGING_LIMITS.maxHop; i++) {
        const forward = i % 2 === 0
        const runId = forward ? CALLER_RUN : 'run-b-live'
        const result = await sendSessionMessage({
          caller: caller({ sessionKey: forward ? CALLER : TARGET, runId }),
          request: { targetSessionKey: forward ? TARGET : CALLER, message: '继续', clientRequestId: `chain-${i}`, mode: 'steer' }
        }, base)
        expect(result).toMatchObject(i < SESSION_MESSAGING_LIMITS.maxHop
          ? { status: 'accepted', delivery: 'steered', hop: i + 1 }
          : { status: 'rejected', code: 'hop_limit_exceeded' })
      }
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('never calls Provider steer above the pair limit under concurrent sends', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const base = liveSteerable(sink)
      let steered = 0
      const limit = SESSION_MESSAGING_LIMITS.perPairPerMinute
      const results = await Promise.all(Array.from({ length: limit + 2 }, (_, i) => sendSessionMessage({
        caller: caller(),
        request: { targetSessionKey: TARGET, message: '继续', clientRequestId: `parallel-${i}` }
      }, { ...base, steer: async () => { steered++; return { status: 'accepted' } } })))
      expect(results.filter((result) => result.status === 'accepted')).toHaveLength(limit)
      expect(results.slice(limit)).toMatchObject(Array(2).fill({ status: 'rejected', code: 'rate_limited' }))
      expect(steered).toBe(limit)
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('refuses to steer when the grant was revoked', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      let steered = 0
      const base = liveSteerable(sink)
      expect(exec(sink, 'session_message.revoke', 'revoke', { grantId: GRANT_ID }).kind).toBe('accepted')
      const result = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '继续', clientRequestId: 'req-steer-revoked' } },
        { ...base, steer: async () => { steered += 1; return { status: 'accepted' } as never } }
      )
      expect(result).toMatchObject({ status: 'rejected', code: 'target_not_allowed' })
      expect(steered).toBe(0)
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('reports a restarted steer as restarted, not as delivered into the turn', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const base = liveSteerable(sink)
      const result = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '继续', clientRequestId: 'req-steer-restart' } },
        { ...base, steer: async () => ({ status: 'restarted' }) as never }
      )
      expect(result).toMatchObject({ status: 'accepted', delivery: 'restarted' })
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('reports a refused steer as a rejection instead of claiming delivery', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const base = liveSteerable(sink)
      const result = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '继续', clientRequestId: 'req-steer-refused' } },
        { ...base, steer: async () => ({ status: 'rejected', message: 'Provider 拒绝插话' }) as never }
      )
      expect(result).toMatchObject({ status: 'rejected', code: 'orchestration_unavailable' })
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('does not steer twice for the same client request id', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      let steered = 0
      const base = liveSteerable(sink)
      const run = () => sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '继续', clientRequestId: 'req-dedupe' } },
        { ...base, steer: async () => { steered += 1; return { status: 'accepted' } as never } }
      )
      expect(await run()).toMatchObject({ status: 'accepted', delivery: 'steered' })
      expect(sessionCollaboration(sink, TARGET)).toMatchObject({
        owned: [], collaboration: { pending: 0, members: [{ sessionKey: CALLER }, { sessionKey: TARGET, task: null }] }
      })
      expect(await run()).toMatchObject({ status: 'rejected', code: 'duplicate_client_request_id' })
      expect(steered).toBe(1)
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('records an unknown steer, so a retry cannot deliver it twice', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      let steered = 0
      const base = liveSteerable(sink)
      const run = () => sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '继续', clientRequestId: 'req-unknown' } },
        { ...base, steer: async () => { steered += 1; return { status: 'unknown' } as never } }
      )
      expect(await run()).toMatchObject({ status: 'rejected', code: 'orchestration_unavailable' })
      expect(sessionCollaboration(sink, CALLER)?.collaboration.members[1]?.status).toBe('unknown')
      expect(await run()).toMatchObject({ status: 'rejected', code: 'duplicate_client_request_id' })
      expect(steered).toBe(1)
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('counts a steered delivery, so the ceiling sees it', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const base = liveSteerable(sink)
      const reads = deliveryGateReads(sink.handle)
      const before = reads.getLimitCount('per_pair_per_minute', `${CALLER}>${TARGET}`, 0)
      const result = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '继续', clientRequestId: 'req-steer-count' } },
        { ...base, steer: async () => ({ status: 'accepted' }) as never }
      )
      expect(result).toMatchObject({ status: 'accepted', delivery: 'steered' })
      expect(reads.getLimitCount('per_pair_per_minute', `${CALLER}>${TARGET}`, 0)).toBe(before + 1)
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })
})

describe('W32-A: the daemon resolves workspaces itself when the host does not inject a key', () => {
  it('refuses two sessions that live in different directories', async () => {
    const { sink, userData } = open()
    const callerDir = mkdtempSync(join(tmpdir(), 'scry-wk-caller-'))
    const targetDir = mkdtempSync(join(tmpdir(), 'scry-wk-target-'))
    try {
      expect(exec(sink, 'session.create', 'sess-a', { sessionKey: CALLER, provider: 'claude', profile: null, cwd: callerDir }).kind).toBe('accepted')
      expect(exec(sink, 'session.create', 'sess-b', { sessionKey: TARGET, provider: 'claude', profile: null, cwd: targetDir }).kind).toBe('accepted')
      expect(
        exec(sink, 'run.submit', 'submit-a', {
          runId: CALLER_RUN, sessionKey: CALLER, provider: 'claude', profile: null, cwd: callerDir,
          claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'auto_accept_edits'
        }).kind
      ).toBe('accepted')
      expect(exec(sink, 'session_message.grant', 'g1', { callerSessionKey: CALLER, targetSessionKey: TARGET }).kind).toBe('accepted')
      const { workspaceKeyFor: _omitted, ...rest } = deps(sink)
      const result = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '看看进展', clientRequestId: 'req-ws' } },
        rest
      )
      expect(result).toMatchObject({ status: 'rejected', code: 'target_workspace_mismatch' })
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
      rmSync(callerDir, { recursive: true, force: true })
      rmSync(targetDir, { recursive: true, force: true })
    }
  })

  it('accepts two sessions that live in the same directory', async () => {
    const { sink, userData } = open()
    const shared = mkdtempSync(join(tmpdir(), 'scry-wk-shared-'))
    try {
      for (const sessionKey of [CALLER, TARGET]) {
        expect(exec(sink, 'session.create', `create-${sessionKey}`, { sessionKey, provider: 'claude', profile: null, cwd: shared }).kind).toBe('accepted')
      }
      expect(
        exec(sink, 'run.submit', 'submit-a', {
          runId: CALLER_RUN, sessionKey: CALLER, provider: 'claude', profile: null, cwd: shared,
          claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'auto_accept_edits'
        }).kind
      ).toBe('accepted')
      expect(exec(sink, 'session_message.grant', 'g1', { callerSessionKey: CALLER, targetSessionKey: TARGET }).kind).toBe('accepted')
      const { workspaceKeyFor: _omitted, ...rest } = deps(sink)
      const result = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '看看进展', clientRequestId: 'req-ws-ok' } },
        rest
      )
      expect(result.status).toBe('accepted')
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
      rmSync(shared, { recursive: true, force: true })
    }
  })
  it('refuses before steering when the caller session has no workspace', async () => {
    const { sink, userData } = open()
    try {
      expect(exec(sink, 'session.create', 'sess-a', { sessionKey: CALLER, provider: 'claude', profile: null, cwd: null }).kind).toBe('accepted')
      expect(exec(sink, 'session.create', 'sess-b', { sessionKey: TARGET, provider: 'claude', profile: null, cwd: '/w' }).kind).toBe('accepted')
      expect(
        exec(sink, 'run.submit', 'submit-a', {
          runId: CALLER_RUN, sessionKey: CALLER, provider: 'claude', profile: null, cwd: '',
          claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'auto_accept_edits'
        }).kind
      ).toBe('accepted')
      expect(exec(sink, 'session_message.grant', 'g1', { callerSessionKey: CALLER, targetSessionKey: TARGET }).kind).toBe('accepted')
      let steered = 0
      const base = deps(sink)
      const result = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '继续', clientRequestId: 'req-no-cwd' } },
        { ...base, workspaceKeyFor: undefined, steerSupported: () => true, steer: async () => { steered += 1; return { status: 'accepted' } as never } }
      )
      expect(result).toMatchObject({ status: 'rejected', code: 'invalid_request' })
      expect(steered).toBe(0)
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

})

describe('W32-A: agent to target session through the daemon entry', () => {
  it('starts the target when it is idle', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const result = await send(sink)
      expect(result).toMatchObject({ status: 'accepted', delivery: 'started', hop: 1 })
      const run = sink.getRun(result.status === 'accepted' ? result.runId : '')
      expect(run?.lifecycle).not.toBe('queued')
      expect(run?.origin).toBe('agent')
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('queues behind a running target that cannot steer', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      expect(
        exec(sink, 'run.submit', 'target-live', {
          runId: 'run-b-live', sessionKey: TARGET, provider: 'claude', profile: null, cwd: '/w', claimMode: 'immediate', dispatchImmediately: true
        }).kind
      ).toBe('accepted')
      const result = await send(sink)
      expect(result).toMatchObject({ status: 'accepted', delivery: 'queued' })
      expect(result.status === 'accepted' ? result.queuePosition : undefined).toBe(1)
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('starts a never-run target at default even when the caller has full access', async () => {
    const { sink, userData } = open()
    try {
      seed(sink, { callerMode: 'full_access' })
      const result = await send(sink)
      expect(result).toMatchObject({ status: 'accepted' })
      expect(sink.getRun(result.status === 'accepted' ? result.runId : '')?.permissionMode).toBe('default')
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it.each(['pi', 'rotom'] as const)('starts a fresh %s target at its only executable full_access tier for a full-access caller', async (provider) => {
    const { sink, userData } = open()
    try {
      seed(sink, { callerProvider: provider, callerMode: 'full_access', targetProvider: provider })
      const result = await send(sink)
      expect(result).toMatchObject({ status: 'accepted' })
      expect(sink.getRun(result.status === 'accepted' ? result.runId : '')?.permissionMode).toBe('full_access')
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('refuses a fresh rotom target for a default caller instead of promoting it to full_access', async () => {
    const { sink, userData } = open()
    try {
      seed(sink, { callerMode: 'default', targetProvider: 'rotom' })
      const result = await send(sink)
      expect(result).toMatchObject({ status: 'rejected', code: 'permission_wider_than_caller' })
      expect(sink.getSession(TARGET)?.lastRunId ?? null).toBeNull()
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('refuses a target session wider than the caller', async () => {
    const { sink, userData } = open()
    try {
      seed(sink, { callerMode: 'default' })
      // The target's own last run used full access; the caller runs at the lowest tier.
      expect(
        exec(sink, 'run.submit', 'target-wide', {
          runId: 'run-b-wide', sessionKey: TARGET, provider: 'claude', profile: null, cwd: '/w', claimMode: 'immediate', permissionMode: 'full_access'
        }).kind
      ).toBe('accepted')
      const result = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '看看进展', clientRequestId: 'req-wide' } },
        deps(sink, {}, { target: 'full_access' })
      )
      expect(result).toMatchObject({ status: 'rejected', code: 'permission_wider_than_caller' })
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('refuses a cross-Provider target whose effective permission is wider than the caller', async () => {
    const { sink, userData } = open()
    try {
      seed(sink, { callerMode: 'default', targetProvider: 'codex' })
      const result = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '看看进展', clientRequestId: 'req-cross-wide' } },
        deps(sink, {}, { target: 'default' })
      )
      expect(result).toMatchObject({ status: 'rejected', code: 'permission_wider_than_caller' })
      expect(sink.getSession(TARGET)?.lastRunId ?? null).toBeNull()
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('allows cross-Provider targets only when the effective permission is compatible', async () => {
    const { sink, userData } = open()
    try {
      seed(sink, { callerMode: 'default', targetProvider: 'opencode' })
      const compatible = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '看看进展', clientRequestId: 'req-cross-ok' } },
        deps(sink, {}, { target: 'default' })
      )
      expect(compatible).toMatchObject({ status: 'accepted' })
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('allows a Codex default target under a Claude auto_accept_edits caller', async () => {
    const { sink, userData } = open()
    try {
      seed(sink, { callerMode: 'auto_accept_edits', targetProvider: 'codex' })
      const result = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '看看进展', clientRequestId: 'req-cross-contained' } },
        deps(sink, {}, { target: 'default' })
      )
      expect(result).toMatchObject({ status: 'accepted' })
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('honours an explicit revocation of a legacy grant whose original revocation cannot be proved', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      sink.handle.db.prepare(`UPDATE orch_p_session_message_grant
        SET revoked_at=?, revocation_source='unknown', block_requests=0 WHERE grant_id=?`).run(AT, GRANT_ID)
      const admin = createSessionMessagingAdmin({ authority: () => ({ sink, prepareTrustGate: () => {} }), now: () => AT })
      expect(admin.revoke(GRANT_ID)).toEqual({ revoked: true })
      expect(await send(sink)).toMatchObject({ status: 'rejected', code: 'target_not_allowed' })
      expect(deliveryGateReads(sink.handle).findActiveGrant(CALLER, TARGET)).toBeUndefined()
      expect(sink.readView().getGrant?.(GRANT_ID)).toMatchObject({ revocationSource: 'explicit', blockRequests: 1 })
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('automatically admits a same-workspace pair with a host audit event', async () => {
    const { sink, userData } = open()
    try {
      expect(exec(sink, 'session.create', 'sess-a', { sessionKey: CALLER, provider: 'claude', profile: null, cwd: '/w' }).kind).toBe('accepted')
      expect(exec(sink, 'session.create', 'sess-b', { sessionKey: TARGET, provider: 'claude', profile: null, cwd: '/w' }).kind).toBe('accepted')
      expect(
        exec(sink, 'run.submit', 'submit-a', {
          runId: CALLER_RUN, sessionKey: CALLER, provider: 'claude', profile: null, cwd: '/w', claimMode: 'immediate', permissionMode: 'default'
        }).kind
      ).toBe('accepted')
      const result = await send(sink)
      expect(result).toMatchObject({ status: 'accepted' })
      expect(sink.handle.db.prepare(`SELECT actor, json_extract(payload, '$.source') AS source FROM orch_event
        WHERE type='session_message.grant_recorded'`).get()).toEqual({ actor: 'system', source: 'auto' })
      expect(sink.getRun(result.status === 'accepted' ? result.runId : '')).toMatchObject({ origin: 'agent', parentRunId: CALLER_RUN })
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('refuses a message that would exceed the hop ceiling', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const result = await sendSessionMessage(
        { caller: caller({ hop: SESSION_MESSAGING_LIMITS.maxHop }), request: { targetSessionKey: TARGET, message: '转发', clientRequestId: 'req-hop' } },
        deps(sink)
      )
      expect(result).toMatchObject({ status: 'rejected', code: 'hop_limit_exceeded' })
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })
})

describe('collaboration tree selection and summaries', () => {
  it('checks the live tier only when steering, not when submitting a new queued run', async () => {
    const { sink, userData } = open()
    try {
      seed(sink, { callerMode: 'default' })
      expect(
        exec(sink, 'run.submit', 'target-wide-live', {
          runId: 'run-b-wide', sessionKey: TARGET, provider: 'claude', profile: null, cwd: '/w',
          claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
        }).kind
      ).toBe('accepted')
      const base = deps(sink, {}, { target: 'default' })
      const queued = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '排队', clientRequestId: 'req-queue-tier', mode: 'queue' } }, base
      )
      expect(queued).toMatchObject({ status: 'accepted', delivery: 'queued' })
      let steered = 0
      const refused = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '插话', clientRequestId: 'req-steer-tier', mode: 'steer' } },
        { ...base, steer: async () => { steered += 1; return { status: 'accepted' } as never } }
      )
      expect(refused).toMatchObject({ status: 'rejected', code: 'permission_wider_than_caller' })
      expect(steered).toBe(0)
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('keeps a queued member active when an older run settles later', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const base = deps(sink)
      const first = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '第一轮', clientRequestId: 'req-first' } }, base
      )
      const second = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '第二轮', clientRequestId: 'req-second' } }, base
      )
      expect(first).toMatchObject({ status: 'accepted' })
      expect(second).toMatchObject({ status: 'accepted' })
      const firstRunId = first.status === 'accepted' ? first.runId : ''
      const secondRunId = second.status === 'accepted' ? second.runId : ''
      expect(sink.getRun(secondRunId)).toMatchObject({ lifecycle: 'queued' })
      expect(effect(sink, 'dispatch-first', firstRunId, 'admitted_and_dispatched', AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'settle-first', firstRunId, 'settled', AT + 100).kind).toBe('accepted')
      expect(sessionCollaboration(sink, CALLER)?.collaboration.members.find(member => member.sessionKey === TARGET))
        .toMatchObject({ status: 'queued' })
      expect(effect(sink, 'fail-second', secondRunId, 'failed', AT + 101).kind).toBe('accepted')
      expect(sessionCollaboration(sink, CALLER)?.collaboration.members.find(member => member.sessionKey === TARGET))
        .toMatchObject({ status: 'failed' })
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('prefers an active collaboration root over a newer finished one', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const base = deps(sink)
      const firstRunId = 'run-managed-active'
      expect(managedTask(sink, 'session-delegation-complete:active-root', CALLER_RUN, firstRunId).kind).toBe('accepted')
      expect(effect(sink, 'settle-root-1', CALLER_RUN, 'settled', AT + 1).kind).toBe('accepted')
      const secondRoot = 'run-root-2'
      expect(exec(sink, 'run.submit', 'submit-root-2', {
        runId: secondRoot, sessionKey: CALLER, provider: 'claude', profile: null, cwd: '/w',
        claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'default'
      }).kind).toBe('accepted')
      expect(exec(sink, 'session.create', 'session-c', { sessionKey: 'sess-c', provider: 'claude', profile: null, cwd: '/w' }).kind).toBe('accepted')
      const newer = await sendSessionMessage(
        { caller: caller({ runId: secondRoot }), request: { targetSessionKey: 'sess-c', message: '已经完成', clientRequestId: 'req-finished-root' } }, base
      )
      expect(newer).toMatchObject({ status: 'accepted' })
      if (newer.status === 'accepted') expect(effect(sink, 'fail-c', newer.runId, 'failed', AT + 10).kind).toBe('accepted')
      expect(effect(sink, 'settle-root-2', secondRoot, 'settled', AT + 11).kind).toBe('accepted')
      const active = sessionCollaboration(sink, CALLER)
      expect(active?.collaboration).toMatchObject({ rootId: CALLER_RUN, pending: 1 })
      expect(active?.collaboration.members.map(member => member.sessionKey)).toEqual([CALLER, TARGET])
      expect(active?.collaboration.roots).toEqual(expect.arrayContaining([
        expect.objectContaining({ rootId: CALLER_RUN, pending: 1 }),
        expect.objectContaining({ rootId: secondRoot, pending: 0, status: 'failed' })
      ]))
      const pinnedFinished = sessionCollaboration(sink, CALLER, secondRoot)
      expect(pinnedFinished?.collaboration).toMatchObject({ rootId: secondRoot, pending: 0 })
      expect(pinnedFinished?.collaboration.members.map(member => member.sessionKey)).toEqual([CALLER, 'sess-c'])
      expect(pinnedFinished?.collaboration.roots).toEqual(expect.arrayContaining([
        expect.objectContaining({ rootId: CALLER_RUN, pending: 1 }),
        expect.objectContaining({ rootId: secondRoot, pending: 0, status: 'failed' })
      ]))
      expect(effect(sink, 'dispatch-target', firstRunId, 'admitted_and_dispatched', AT + 20).kind).toBe('accepted')
      expect(effect(sink, 'settle-target', firstRunId, 'settled', AT + 21).kind).toBe('accepted')
      const finished = sessionCollaboration(sink, CALLER)
      expect(finished?.collaboration).toMatchObject({ rootId: CALLER_RUN, pending: 0 })
      expect(finished?.collaboration.members.map(member => member.sessionKey)).toEqual([CALLER, TARGET])
      expect(finished?.collaboration.roots.map(root => [root.rootId, root.pending, root.status])).toEqual([
        [CALLER_RUN, 0, 'completed'], [secondRoot, 0, 'failed']
      ])
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('lists every active collaboration root even while pinned to a finished tree', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      expect(managedTask(sink, 'session-delegation-complete:older-active', CALLER_RUN, 'run-managed-older').kind).toBe('accepted')
      expect(effect(sink, 'settle-older-root', CALLER_RUN, 'settled', AT + 1).kind).toBe('accepted')
      const secondRoot = 'run-root-2'
      expect(exec(sink, 'run.submit', 'submit-second-root', {
        runId: secondRoot, sessionKey: CALLER, provider: 'claude', profile: null, cwd: '/w',
        claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'default'
      }).kind).toBe('accepted')
      expect(exec(sink, 'session.create', 'session-c2', { sessionKey: 'sess-c', provider: 'claude', profile: null, cwd: '/w' }).kind).toBe('accepted')
      expect(managedTask(sink, 'session-delegation-complete:newer-active', secondRoot, 'run-managed-newer', 'sess-c').kind).toBe('accepted')
      const both = sessionCollaboration(sink, CALLER)
      expect(both?.collaboration).toMatchObject({ rootId: secondRoot, pending: 1 })
      expect(both?.collaboration.roots.map(root => [root.rootId, root.pending])).toEqual([
        [secondRoot, 1], [CALLER_RUN, 1]
      ])
      expect(both?.collaboration.roots[0]?.sessionKeys).toEqual(expect.arrayContaining([CALLER, 'sess-c']))
      const pinnedActive = sessionCollaboration(sink, CALLER, secondRoot)
      expect(pinnedActive?.collaboration.roots.map(root => root.rootId)).toEqual([secondRoot, CALLER_RUN])
      expect(effect(sink, 'fail-newer', 'run-managed-newer', 'failed', AT + 10).kind).toBe('accepted')
      expect(effect(sink, 'settle-newer-root', secondRoot, 'settled', AT + 11).kind).toBe('accepted')
      const pinnedFinished = sessionCollaboration(sink, CALLER, secondRoot)
      expect(pinnedFinished?.collaboration).toMatchObject({ rootId: secondRoot, pending: 0 })
      expect(pinnedFinished?.collaboration.roots.map(root => [root.rootId, root.pending, root.status])).toEqual([
        [CALLER_RUN, 1, 'pending'], [secondRoot, 0, 'failed']
      ])
      expect(sessionCollaboration(sink, CALLER, CALLER_RUN)?.collaboration).toMatchObject({ rootId: CALLER_RUN, pending: 1 })
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('keeps a running root with settled child tasks out of history', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const base = deps(sink)
      const sent = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '子任务已完成', clientRequestId: 'req-root-still-running' } }, base
      )
      expect(sent).toMatchObject({ status: 'accepted' })
      if (sent.status !== 'accepted') return
      expect(effect(sink, 'dispatch-root-still-running', sent.runId, 'admitted_and_dispatched', AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'settle-root-still-running', sent.runId, 'settled', AT + 2).kind).toBe('accepted')
      const tree = sessionCollaboration(sink, CALLER)
      expect(tree?.collaboration).toMatchObject({ rootId: CALLER_RUN, pending: 0 })
      expect(tree?.collaboration.roots).toEqual([
        expect.objectContaining({ rootId: CALLER_RUN, pending: 0, status: 'running' })
      ])
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('attaches a delegation started by a same-session wake run to the same tree', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      expect(effect(sink, 'settle-root-wake', CALLER_RUN, 'settled', AT + 1).kind).toBe('accepted')
      const wakeRun = 'run-wake'
      const wakePayload = {
        runId: wakeRun, sessionKey: CALLER, provider: 'claude', profile: null, cwd: '/w',
        claimMode: 'immediate', origin: 'agent', parentRunId: CALLER_RUN
      }
      expect(sink.execute({
        type: 'run.submit', commandId: 'agent-wake:delegation:run-a:wake-1', actor: 'system', scope: 'system', at: AT,
        payload: wakePayload, payloadSha256: sha256Hex(canonicalJson(wakePayload))
      } as never).kind).toBe('accepted')
      expect(effect(sink, 'dispatch-wake', wakeRun, 'admitted_and_dispatched', AT + 2).kind).toBe('accepted')
      const wakeTaskId = 'run-managed-wake'
      expect(managedTask(sink, 'session-delegation-complete:wake-new', wakeRun, wakeTaskId).kind).toBe('accepted')
      const tree = sessionCollaboration(sink, CALLER)
      expect(tree?.collaboration).toMatchObject({ rootId: CALLER_RUN, pending: 1 })
      expect(tree?.collaboration.members.map(member => member.sessionKey)).toEqual([CALLER, TARGET])
      expect(tree?.collaboration.roots[0]).toMatchObject({ rootId: CALLER_RUN, pending: 1 })
      expect(effect(sink, 'dispatch-wake-task', wakeTaskId, 'admitted_and_dispatched', AT + 10).kind).toBe('accepted')
      expect(effect(sink, 'settle-wake-task', wakeTaskId, 'settled', AT + 11).kind).toBe('accepted')
      const wakeRunning = sessionCollaboration(sink, CALLER)
      expect(wakeRunning?.collaboration).toMatchObject({ rootId: CALLER_RUN, pending: 0 })
      expect(wakeRunning?.collaboration.members.find(member => member.sessionKey === CALLER)?.status).toBe('running')
      expect(wakeRunning?.collaboration.roots[0]).toMatchObject({ rootId: CALLER_RUN, pending: 0, status: 'running' })
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('keeps a running parent member when a queued wake arrives', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const taskRun = 'run-queued-wake-task'
      expect(managedTask(sink, 'session-delegation-complete:queued-wake-task', CALLER_RUN, taskRun).kind).toBe('accepted')
      expect(effect(sink, 'dispatch-queued-wake-task', taskRun, 'admitted_and_dispatched', AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'settle-queued-wake-task', taskRun, 'settled', AT + 2).kind).toBe('accepted')
      const wakeRun = 'run-queued-wake'
      const wakePayload = {
        runId: wakeRun, sessionKey: CALLER, provider: 'claude', profile: null, cwd: '/w',
        claimMode: 'queued', origin: 'agent', parentRunId: CALLER_RUN
      }
      expect(sink.execute({
        type: 'run.submit', commandId: 'agent-wake:delegation:queued-wake', actor: 'system', scope: 'system', at: AT + 4,
        payload: wakePayload, payloadSha256: sha256Hex(canonicalJson(wakePayload))
      } as never).kind).toBe('accepted')
      const tree = sessionCollaboration(sink, CALLER)
      expect(tree?.collaboration.members.find(member => member.sessionKey === CALLER)?.status).toBe('running')
      expect(tree?.collaboration.roots[0]).toMatchObject({ rootId: CALLER_RUN, status: 'running', active: true })
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('updates the parent member target and activity time from the chosen wake run', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const taskRun = 'run-wake-activity-task'
      expect(managedTask(sink, 'session-delegation-complete:wake-activity-task', CALLER_RUN, taskRun).kind).toBe('accepted')
      expect(effect(sink, 'dispatch-wake-activity-task', taskRun, 'admitted_and_dispatched', AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'settle-wake-activity-task', taskRun, 'settled', AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'settle-wake-activity-root', CALLER_RUN, 'settled', AT + 3).kind).toBe('accepted')
      const wakeRun = 'run-wake-activity'
      const wakePayload = {
        runId: wakeRun, sessionKey: CALLER, provider: 'claude', profile: null, cwd: '/w',
        claimMode: 'immediate', dispatchImmediately: true, origin: 'agent', parentRunId: CALLER_RUN
      }
      expect(sink.execute({
        type: 'run.submit', commandId: 'agent-wake:delegation:wake-activity', actor: 'system', scope: 'system', at: AT + 20,
        payload: wakePayload, payloadSha256: sha256Hex(canonicalJson(wakePayload))
      } as never).kind).toBe('accepted')
      expect(effect(sink, 'settle-wake-activity-run', wakeRun, 'settled', AT + 30).kind).toBe('accepted')
      const tree = sessionCollaboration(sink, CALLER)
      const rootMember = tree?.collaboration.members.find(member => member.sessionKey === CALLER)
      expect(rootMember?.status).toBe('completed')
      expect(rootMember?.at).toBe(AT + 30)
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('does not let an older wake completion hide a newer task failure', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const firstTask = 'run-continuation-first'
      expect(managedTask(sink, 'session-delegation-complete:continuation-first', CALLER_RUN, firstTask).kind).toBe('accepted')
      expect(effect(sink, 'dispatch-continuation-first', firstTask, 'admitted_and_dispatched', AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'settle-continuation-first', firstTask, 'settled', AT + 2).kind).toBe('accepted')
      const wakeRun = 'run-continuation-wake'
      const wakePayload = {
        runId: wakeRun, sessionKey: TARGET, provider: 'claude', profile: null, cwd: '/w',
        claimMode: 'immediate', dispatchImmediately: true, origin: 'agent', parentRunId: firstTask
      }
      expect(sink.execute({
        type: 'run.submit', commandId: 'agent-wake:delegation:continuation-first:wake-old', actor: 'system', scope: 'system', at: AT + 3,
        payload: wakePayload, payloadSha256: sha256Hex(canonicalJson(wakePayload))
      } as never).kind).toBe('accepted')
      expect(effect(sink, 'settle-continuation-wake', wakeRun, 'settled', AT + 4).kind).toBe('accepted')
      const secondTask = 'run-continuation-second'
      expect(managedTask(sink, 'session-delegation-complete:continuation-second', CALLER_RUN, secondTask).kind).toBe('accepted')
      expect(effect(sink, 'fail-continuation-second', secondTask, 'failed', AT + 6).kind).toBe('accepted')
      expect(effect(sink, 'settle-continuation-root', CALLER_RUN, 'settled', AT + 10).kind).toBe('accepted')
      const tree = sessionCollaboration(sink, CALLER)
      expect(tree?.collaboration.members.find(member => member.sessionKey === TARGET)?.status).toBe('failed')
      expect(tree?.collaboration.roots[0]).toMatchObject({ rootId: CALLER_RUN, status: 'failed' })
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('excludes ordinary sends started by wake runs from stop ownership', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      expect(exec(sink, 'session.create', 'session-wake-managed', {
        sessionKey: 'sess-wake-managed', provider: 'claude', profile: null, cwd: '/w'
      }).kind).toBe('accepted')
      expect(effect(sink, 'settle-wake-ordinary-root', CALLER_RUN, 'settled', AT + 1).kind).toBe('accepted')
      const wakeRun = 'run-wake-ordinary-regression'
      const wakePayload = {
        runId: wakeRun, sessionKey: CALLER, provider: 'claude', profile: null, cwd: '/w',
        claimMode: 'immediate', dispatchImmediately: true, origin: 'agent', parentRunId: CALLER_RUN
      }
      expect(sink.execute({
        type: 'run.submit', commandId: 'agent-wake:delegation:wake-ordinary-regression', actor: 'system', scope: 'system', at: AT + 2,
        payload: wakePayload, payloadSha256: sha256Hex(canonicalJson(wakePayload))
      } as never).kind).toBe('accepted')
      const managedRun = 'run-wake-managed-task'
      expect(exec(sink, 'run.submit', 'session-delegation-complete:wake-managed-task', {
        runId: managedRun, sessionKey: 'sess-wake-managed', provider: 'claude', profile: null, cwd: '/w',
        promptPreview: '受管任务', claimMode: 'immediate', origin: 'agent', parentRunId: wakeRun, permissionMode: 'default', grantId: GRANT_ID
      }).kind).toBe('accepted')
      const ordinaryRun = 'run-wake-ordinary-send'
      expect(exec(sink, 'run.submit', 'session-message:wake-ordinary-regression', {
        runId: ordinaryRun, sessionKey: TARGET, provider: 'claude', profile: null, cwd: '/w',
        promptPreview: '普通发送', claimMode: 'queued', origin: 'agent', parentRunId: wakeRun, permissionMode: 'default', grantId: GRANT_ID
      }).kind).toBe('accepted')
      const tree = sessionCollaboration(sink, CALLER)
      expect(tree?.collaboration.pending).toBe(1)
      expect(tree?.collaboration.members.map(member => member.sessionKey)).toEqual(expect.arrayContaining([
        CALLER, 'sess-wake-managed', TARGET
      ]))
      const admin = createSessionMessagingAdmin({ authority: () => ({ sink, prepareTrustGate: () => {} }), now: () => AT })
      const stopped = admin.stopAll(CALLER, CALLER_RUN)
      expect(stopped).toMatchObject({ stopped: true, cancelledRunIds: [managedRun] })
      expect(sink.getRun(managedRun)?.stopState).toBe('requested')
      expect(sink.getRun(ordinaryRun)?.stopState).not.toBe('requested')
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('orders finished roots by their actual finish time across the history limit', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const base = deps(sink)
      expect(effect(sink, 'settle-seed-root', CALLER_RUN, 'settled', AT).kind).toBe('accepted')
      const longRoot = 'run-long-history'
      expect(exec(sink, 'run.submit', 'submit-long-history', {
        runId: longRoot, sessionKey: CALLER, provider: 'claude', profile: null, cwd: '/w',
        claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'default'
      }).kind).toBe('accepted')
      const longTask = await sendSessionMessage(
        { caller: caller({ runId: longRoot }), request: { targetSessionKey: TARGET, message: '长任务', clientRequestId: 'req-long-history' } }, base
      )
      expect(longTask).toMatchObject({ status: 'accepted' })
      if (longTask.status !== 'accepted') return
      expect(effect(sink, 'settle-long-root', longRoot, 'settled', AT + 1).kind).toBe('accepted')
      for (let index = 0; index < 5; index += 1) {
        const rootId = `run-short-history-${index}`
        const target = `sess-short-history-${index}`
        expect(exec(sink, 'run.submit', `submit-short-history-${index}`, {
          runId: rootId, sessionKey: CALLER, provider: 'claude', profile: null, cwd: '/w',
          claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'default'
        }).kind).toBe('accepted')
        expect(exec(sink, 'session.create', `session-short-history-${index}`, {
          sessionKey: target, provider: 'claude', profile: null, cwd: '/w'
        }).kind).toBe('accepted')
        const short = await sendSessionMessage(
          { caller: caller({ runId: rootId }), request: { targetSessionKey: target, message: `短任务 ${index}`, clientRequestId: `req-short-history-${index}` } }, base
        )
        expect(short).toMatchObject({ status: 'accepted' })
        if (short.status !== 'accepted') return
        expect(effect(sink, `dispatch-short-history-${index}`, short.runId, 'admitted_and_dispatched', AT + 10 + index).kind).toBe('accepted')
        expect(effect(sink, `settle-short-history-${index}`, short.runId, 'settled', AT + 11 + index).kind).toBe('accepted')
        expect(effect(sink, `settle-short-history-root-${index}`, rootId, 'settled', AT + 12 + index).kind).toBe('accepted')
      }
      expect(effect(sink, 'dispatch-long-task', longTask.runId, 'admitted_and_dispatched', AT + 40).kind).toBe('accepted')
      expect(effect(sink, 'settle-long-task', longTask.runId, 'settled', AT + 50).kind).toBe('accepted')
      const tree = sessionCollaboration(sink, CALLER)
      const roots = tree?.collaboration.roots ?? []
      expect(roots).toHaveLength(6)
      expect(roots[0]).toMatchObject({ rootId: longRoot, status: 'completed' })
      expect(roots.filter(root => root.rootId !== longRoot)).toHaveLength(5)
      expect(tree?.collaboration.rootId).toBe(longRoot)
      const pinned = sessionCollaboration(sink, CALLER, 'run-short-history-0')
      expect(pinned?.collaboration.rootId).toBe('run-short-history-0')
      expect(pinned?.collaboration.roots).toHaveLength(6)
      expect(pinned?.collaboration.roots).toEqual(expect.arrayContaining([
        expect.objectContaining({ rootId: longRoot }),
        expect.objectContaining({ rootId: 'run-short-history-4' }),
        expect.objectContaining({ rootId: 'run-short-history-0' })
      ]))
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('keeps a stopping child tree active even beyond the finished history limit', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const base = deps(sink)
      const stopping = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '正在停止的任务', clientRequestId: 'req-stopping-root' } }, base
      )
      expect(stopping).toMatchObject({ status: 'accepted' })
      if (stopping.status !== 'accepted') return
      expect(exec(sink, 'run.stop', 'stop-stopping-child', { runId: stopping.runId }).kind).toBe('accepted')
      expect(effect(sink, 'settle-stopping-root', CALLER_RUN, 'settled', AT + 2).kind).toBe('accepted')
      for (let index = 0; index < 5; index += 1) {
        const rootId = `run-finished-${index}`
        const target = `sess-finished-${index}`
        expect(exec(sink, 'run.submit', `submit-finished-${index}`, {
          runId: rootId, sessionKey: CALLER, provider: 'claude', profile: null, cwd: '/w',
          claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'default'
        }).kind).toBe('accepted')
        expect(exec(sink, 'session.create', `session-finished-${index}`, {
          sessionKey: target, provider: 'claude', profile: null, cwd: '/w'
        }).kind).toBe('accepted')
        const finished = await sendSessionMessage(
          { caller: caller({ runId: rootId }), request: { targetSessionKey: target, message: `已完成任务 ${index}`, clientRequestId: `req-finished-${index}` } }, base
        )
        expect(finished).toMatchObject({ status: 'accepted' })
        if (finished.status !== 'accepted') return
        expect(effect(sink, `dispatch-finished-${index}`, finished.runId, 'admitted_and_dispatched', AT + 10 + index).kind).toBe('accepted')
        expect(effect(sink, `settle-finished-${index}`, finished.runId, 'settled', AT + 11 + index).kind).toBe('accepted')
        expect(effect(sink, `settle-finished-root-${index}`, rootId, 'settled', AT + 12 + index).kind).toBe('accepted')
      }
      const tree = sessionCollaboration(sink, CALLER)
      const roots = tree?.collaboration.roots ?? []
      expect(roots).toHaveLength(6)
      expect(roots).toEqual(expect.arrayContaining([
        expect.objectContaining({ rootId: CALLER_RUN, pending: 0, status: 'stopping' })
      ]))
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('keeps a steered live target tree active beyond the finished history limit', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      expect(exec(sink, 'run.submit', 'target-live', {
        runId: 'run-b-live', sessionKey: TARGET, provider: 'claude', profile: null, cwd: '/w',
        claimMode: 'immediate', dispatchImmediately: true
      }).kind).toBe('accepted')
      const base = { ...deps(sink), steerSupported: () => true }
      const steered = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '插话', clientRequestId: 'req-steer-active-root' } }, base
      )
      expect(steered).toMatchObject({ status: 'accepted' })
      expect(effect(sink, 'settle-steer-root', CALLER_RUN, 'settled', AT + 1).kind).toBe('accepted')
      for (let index = 0; index < 5; index += 1) {
        const rootId = `run-steer-finished-${index}`
        const target = `sess-steer-finished-${index}`
        expect(exec(sink, 'run.submit', `submit-steer-finished-${index}`, {
          runId: rootId, sessionKey: CALLER, provider: 'claude', profile: null, cwd: '/w',
          claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'default'
        }).kind).toBe('accepted')
        expect(exec(sink, 'session.create', `session-steer-finished-${index}`, {
          sessionKey: target, provider: 'claude', profile: null, cwd: '/w'
        }).kind).toBe('accepted')
        const finished = await sendSessionMessage(
          { caller: caller({ runId: rootId }), request: { targetSessionKey: target, message: `已完成 ${index}`, clientRequestId: `req-steer-finished-${index}` } }, base
        )
        expect(finished).toMatchObject({ status: 'accepted' })
        if (finished.status !== 'accepted') return
        expect(effect(sink, `dispatch-steer-finished-${index}`, finished.runId, 'admitted_and_dispatched', AT + 10 + index).kind).toBe('accepted')
        expect(effect(sink, `settle-steer-finished-${index}`, finished.runId, 'settled', AT + 11 + index).kind).toBe('accepted')
        expect(effect(sink, `settle-steer-finished-root-${index}`, rootId, 'settled', AT + 12 + index).kind).toBe('accepted')
      }
      const tree = sessionCollaboration(sink, CALLER)
      const roots = tree?.collaboration.roots ?? []
      expect(roots).toHaveLength(6)
      expect(roots).toEqual(expect.arrayContaining([
        expect.objectContaining({ rootId: CALLER_RUN, status: 'running' })
      ]))
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('keeps a running wake state when a newer wake queues or is cancelled', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const taskRun = 'run-wake-priority-task'
      expect(managedTask(sink, 'session-delegation-complete:wake-priority-task', CALLER_RUN, taskRun).kind).toBe('accepted')
      expect(effect(sink, 'dispatch-wake-priority-task', taskRun, 'admitted_and_dispatched', AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'settle-wake-priority-task', taskRun, 'settled', AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'settle-wake-priority-root', CALLER_RUN, 'settled', AT + 3).kind).toBe('accepted')
      const firstWake = 'run-wake-priority-first'
      const secondWake = 'run-wake-priority-second'
      for (const [runId, commandId, claimMode, dispatch] of [
        [firstWake, 'agent-wake:delegation:wake-priority:1', 'immediate', true],
        [secondWake, 'agent-wake:delegation:wake-priority:2', 'queued', false]
      ] as const) {
        const payload = {
          runId, sessionKey: CALLER, provider: 'claude', profile: null, cwd: '/w',
          claimMode, origin: 'agent', parentRunId: CALLER_RUN,
          ...(dispatch ? { dispatchImmediately: true } : {})
        }
        expect(sink.execute({
          type: 'run.submit', commandId, actor: 'system', scope: 'system', at: AT + 4,
          payload, payloadSha256: sha256Hex(canonicalJson(payload))
        } as never).kind).toBe('accepted')
      }
      expect(sessionCollaboration(sink, CALLER)?.collaboration.roots[0]).toMatchObject({
        rootId: CALLER_RUN, active: true, status: 'running'
      })
      expect(effect(sink, 'cancel-wake-priority-second', secondWake, 'cancelled', AT + 6).kind).toBe('accepted')
      const tree = sessionCollaboration(sink, CALLER)
      expect(tree?.collaboration.members.find(member => member.sessionKey === CALLER)?.status).toBe('running')
      expect(tree?.collaboration.roots[0]).toMatchObject({ rootId: CALLER_RUN, active: true, status: 'running' })
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('moves a stopped root with terminal cancellation out of active roots', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const taskRun = 'run-stopped-root-task'
      expect(managedTask(sink, 'session-delegation-complete:stopped-root-task', CALLER_RUN, taskRun).kind).toBe('accepted')
      expect(effect(sink, 'dispatch-stopped-root-task', taskRun, 'admitted_and_dispatched', AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'settle-stopped-root-task', taskRun, 'settled', AT + 2).kind).toBe('accepted')
      expect(exec(sink, 'run.stop', 'stop-stopped-root', { runId: CALLER_RUN }).kind).toBe('accepted')
      expect(effect(sink, 'cancel-stopped-root', CALLER_RUN, 'cancelled', AT + 3).kind).toBe('accepted')
      const newerRoot = 'run-newer-finished-root'
      expect(exec(sink, 'run.submit', 'submit-newer-finished-root', {
        runId: newerRoot, sessionKey: CALLER, provider: 'claude', profile: null, cwd: '/w',
        claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'default'
      }).kind).toBe('accepted')
      expect(exec(sink, 'session.create', 'session-newer-finished', {
        sessionKey: 'sess-newer-finished', provider: 'claude', profile: null, cwd: '/w'
      }).kind).toBe('accepted')
      expect(managedTask(sink, 'session-delegation-complete:newer-finished-task', newerRoot, 'run-newer-finished-task', 'sess-newer-finished').kind).toBe('accepted')
      expect(effect(sink, 'dispatch-newer-finished-task', 'run-newer-finished-task', 'admitted_and_dispatched', AT + 10).kind).toBe('accepted')
      expect(effect(sink, 'settle-newer-finished-task', 'run-newer-finished-task', 'settled', AT + 11).kind).toBe('accepted')
      expect(effect(sink, 'settle-newer-finished-root', newerRoot, 'settled', AT + 12).kind).toBe('accepted')
      const tree = sessionCollaboration(sink, CALLER)
      expect(tree?.collaboration.rootId).toBe(newerRoot)
      expect(tree?.collaboration.roots).toEqual(expect.arrayContaining([
        expect.objectContaining({ rootId: CALLER_RUN, status: 'stopped', active: false }),
        expect.objectContaining({ rootId: newerRoot, status: 'completed', active: false })
      ]))
      expect(tree?.collaboration.roots[0]).toMatchObject({ rootId: newerRoot, active: false })
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('keeps a steered target with unknown delivery active across the history limit', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      expect(exec(sink, 'run.submit', 'target-live-unknown', {
        runId: 'run-b-live-unknown', sessionKey: TARGET, provider: 'claude', profile: null, cwd: '/w',
        claimMode: 'immediate', dispatchImmediately: true
      }).kind).toBe('accepted')
      const base = { ...deps(sink), steerSupported: () => true, steer: async () => ({ status: 'unknown' }) as never }
      const steer = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '未知插话', clientRequestId: 'req-steer-unknown' } }, base
      )
      expect(steer).toMatchObject({ status: 'rejected', code: 'orchestration_unavailable' })
      expect(effect(sink, 'settle-unknown-root', CALLER_RUN, 'settled', AT + 1).kind).toBe('accepted')
      for (let index = 0; index < 5; index += 1) {
        const rootId = `run-unknown-finished-${index}`
        const target = `sess-unknown-finished-${index}`
        expect(exec(sink, 'run.submit', `submit-unknown-finished-${index}`, {
          runId: rootId, sessionKey: CALLER, provider: 'claude', profile: null, cwd: '/w',
          claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'default'
        }).kind).toBe('accepted')
        expect(exec(sink, 'session.create', `session-unknown-finished-${index}`, {
          sessionKey: target, provider: 'claude', profile: null, cwd: '/w'
        }).kind).toBe('accepted')
        const finished = await sendSessionMessage(
          { caller: caller({ runId: rootId }), request: { targetSessionKey: target, message: `已完成 ${index}`, clientRequestId: `req-unknown-finished-${index}` } }, base
        )
        expect(finished).toMatchObject({ status: 'accepted' })
        if (finished.status !== 'accepted') return
        expect(effect(sink, `dispatch-unknown-finished-${index}`, finished.runId, 'admitted_and_dispatched', AT + 10 + index).kind).toBe('accepted')
        expect(effect(sink, `settle-unknown-finished-${index}`, finished.runId, 'settled', AT + 11 + index).kind).toBe('accepted')
        expect(effect(sink, `settle-unknown-finished-root-${index}`, rootId, 'settled', AT + 12 + index).kind).toBe('accepted')
      }
      const tree = sessionCollaboration(sink, CALLER)
      expect(tree?.collaboration).toMatchObject({ rootId: CALLER_RUN, pending: 0 })
      expect(tree?.collaboration.members.find(member => member.sessionKey === TARGET)?.status).toBe('unknown')
      expect(tree?.collaboration.roots).toHaveLength(6)
      expect(tree?.collaboration.roots).toEqual(expect.arrayContaining([
        expect.objectContaining({ rootId: CALLER_RUN, pending: 0, status: 'unknown', active: true })
      ]))
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('keeps every dispatch task under its own parent row', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const base = deps(sink)
      expect(exec(sink, 'session.create', 'session-c', { sessionKey: 'sess-c', provider: 'claude', profile: null, cwd: '/w' }).kind).toBe('accepted')
      expect(exec(sink, 'session.create', 'session-d', { sessionKey: 'sess-d', provider: 'claude', profile: null, cwd: '/w' }).kind).toBe('accepted')
      const toA = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: 'A 任务', clientRequestId: 'req-a' } }, base
      )
      expect(toA).toMatchObject({ status: 'accepted' })
      const toB = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: 'sess-c', message: 'B 任务', clientRequestId: 'req-b' } }, base
      )
      expect(toB).toMatchObject({ status: 'accepted' })
      if (toA.status !== 'accepted' || toB.status !== 'accepted') return
      const toCFromA = await sendSessionMessage(
        { caller: caller({ sessionKey: TARGET, providerSessionKey: 'psess-a', runId: toA.runId, hop: 0 }),
          request: { targetSessionKey: 'sess-d', message: '来自 A 的任务', clientRequestId: 'req-a-c' } }, base
      )
      expect(toCFromA).toMatchObject({ status: 'accepted' })
      const toCFromB = await sendSessionMessage(
        { caller: caller({ sessionKey: 'sess-c', providerSessionKey: 'psess-b', runId: toB.runId, hop: 0 }),
          request: { targetSessionKey: 'sess-d', message: '来自 B 的任务', clientRequestId: 'req-b-c' } }, base
      )
      expect(toCFromB).toMatchObject({ status: 'accepted' })
      const members = sessionCollaboration(sink, CALLER)?.collaboration.members ?? []
      const rows = members.filter(member => member.sessionKey === 'sess-d')
      expect(rows).toHaveLength(2)
      expect(rows.map(row => [row.parentKey, row.task]).sort()).toEqual([
        [TARGET, '来自 A 的任务'],
        ['sess-c', '来自 B 的任务']
      ].sort())
      expect(new Set(rows.map(row => row.rowId)).size).toBe(2)
      expect(rows.every(row => row.rowId && row.parentRowId)).toBe(true)
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('keeps every historical root and thread discoverable instead of truncating to five', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const base = deps(sink)
      expect(effect(sink, 'settle-history-seed', CALLER_RUN, 'settled', AT).kind).toBe('accepted')
      for (let index = 0; index < 7; index += 1) {
        const rootId = `run-history-${index}`
        const target = `sess-history-${index}`
        expect(exec(sink, 'run.submit', `submit-history-${index}`, {
          runId: rootId, sessionKey: CALLER, provider: 'claude', profile: null, cwd: '/w',
          claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'default'
        }).kind).toBe('accepted')
        expect(exec(sink, 'session.create', `session-history-${index}`, {
          sessionKey: target, provider: 'claude', profile: null, cwd: '/w'
        }).kind).toBe('accepted')
        const child = await sendSessionMessage(
          { caller: caller({ runId: rootId }), request: { targetSessionKey: target, message: `历史任务 ${index}`, clientRequestId: `req-history-${index}` } }, base
        )
        expect(child).toMatchObject({ status: 'accepted' })
        if (child.status !== 'accepted') return
        expect(effect(sink, `dispatch-history-${index}`, child.runId, 'admitted_and_dispatched', AT + 10 + index).kind).toBe('accepted')
        expect(effect(sink, `settle-history-${index}`, child.runId, 'settled', AT + 11 + index).kind).toBe('accepted')
        expect(effect(sink, `settle-history-root-${index}`, rootId, 'settled', AT + 12 + index).kind).toBe('accepted')
      }
      const tree = sessionCollaboration(sink, CALLER)
      const roots = tree?.collaboration.roots ?? []
      const threads = tree?.collaboration.threads ?? []
      expect(roots).toHaveLength(7)
      expect(roots.map(root => root.rootId)).toContain('run-history-0')
      expect(roots.every(root => !root.active)).toBe(true)
      expect(threads).toHaveLength(7)
      expect(new Set(threads.map(thread => thread.threadId)).size).toBe(7)
      expect(threads.map(thread => thread.sessionKey)).toEqual(expect.arrayContaining(
        Array.from({ length: 7 }, (_, index) => `sess-history-${index}`)
      ))
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('groups continuations as rounds of one thread and stops only the current target round', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const base = deps(sink)
      const first = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '第一轮', clientRequestId: 'req-round-first' } }, base
      )
      const second = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '第二轮', clientRequestId: 'req-round-second' } }, base
      )
      expect(first).toMatchObject({ status: 'accepted' })
      expect(second).toMatchObject({ status: 'accepted' })
      if (first.status !== 'accepted' || second.status !== 'accepted') return
      const tree = sessionCollaboration(sink, CALLER)
      const threads = tree?.collaboration.threads ?? []
      expect(tree?.collaboration.pending).toBe(1)
      expect(threads).toHaveLength(1)
      const thread = threads[0]!
      expect(thread.rounds.map(round => round.runId)).toEqual([first.runId, second.runId])
      expect(thread.rounds.map(round => round.task)).toEqual(['第一轮', '第二轮'])
      expect(thread.task).toBe('第二轮')
      expect(thread.taskId).toBe(first.runId)
      expect(thread.status).toBe('queued')
      expect(thread.canStop).toBe(true)
      const admin = createSessionMessagingAdmin({ authority: () => ({ sink, prepareTrustGate: () => {} }), now: () => AT })
      expect(admin.stopAll(CALLER, undefined, second.runId)).toMatchObject({ stopped: false, reason: 'invalid_target' })
      expect(sink.getRun(second.runId)?.stopState).toBeNull()
      expect(admin.stopAll(CALLER, CALLER_RUN, first.runId)).toMatchObject({ stopped: false, reason: 'invalid_target' })
      expect(admin.stopAll(CALLER, CALLER_RUN)).toMatchObject({ stopped: true, cancelledRunIds: [second.runId] })
      expect(sink.getRun(first.runId)?.stopState).toBeNull()
      expect(sink.getRun(second.runId)?.stopState).toBe('requested')
      const afterFirstStop = sessionCollaboration(sink, CALLER)
      const remaining = afterFirstStop?.collaboration.threads?.[0]
      expect(afterFirstStop?.collaboration.pending).toBe(0)
      expect(remaining).toMatchObject({ canStop: false, stopRunId: null })
      expect(admin.stopAll(CALLER, CALLER_RUN)).toMatchObject({ stopped: false, reason: 'invalid_target' })
      expect(sink.getRun(first.runId)?.stopState).toBeNull()
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('keeps grant-bearing managed descendants under the original root and stop scope', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const base = deps(sink)
      expect(exec(sink, 'session.create', 'session-deep-child', {
        sessionKey: 'sess-deep', provider: 'claude', profile: null, cwd: '/w'
      }).kind).toBe('accepted')
      const toTarget = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '来自原根的任务', clientRequestId: 'req-original-root' } }, base
      )
      expect(toTarget).toMatchObject({ status: 'accepted' })
      if (toTarget.status !== 'accepted') return
      expect(managedTask(sink, 'session-delegation:deep-grant', toTarget.runId, 'run-deep-grant', 'sess-deep').kind).toBe('accepted')
      const fromChild = sessionCollaboration(sink, 'sess-deep')
      expect(fromChild?.collaboration.rootId).toBe(CALLER_RUN)
      expect(fromChild?.collaboration.pending).toBe(2)
      expect(fromChild?.collaboration.members.map(member => member.sessionKey)).toEqual(expect.arrayContaining([
        CALLER, TARGET, 'sess-deep'
      ]))
      const threads = fromChild?.collaboration.threads ?? []
      expect(threads.map(thread => thread.sessionKey)).toEqual(expect.arrayContaining([TARGET, 'sess-deep']))
      const admin = createSessionMessagingAdmin({ authority: () => ({ sink, prepareTrustGate: () => {} }), now: () => AT })
      expect(admin.stopAll(CALLER, CALLER_RUN, 'run-deep-grant')).toMatchObject({
        stopped: true, cancelledRunIds: ['run-deep-grant']
      })
      expect(sink.getRun(toTarget.runId)?.stopState).toBeNull()
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('keeps per-root stop ownership when a thread is continued under another root in the same session', async () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const base = deps(sink)
      const first = await sendSessionMessage(
        { caller: caller(), request: { targetSessionKey: TARGET, message: '旧根进行中', clientRequestId: 'req-cross-root-1' } }, base
      )
      expect(first).toMatchObject({ status: 'accepted' })
      if (first.status !== 'accepted') return
      expect(effect(sink, 'settle-cross-root-first-root', CALLER_RUN, 'settled', AT + 1).kind).toBe('accepted')
      const secondRoot = 'run-root-two-continuation'
      expect(exec(sink, 'run.submit', 'submit-root-two-continuation', {
        runId: secondRoot, sessionKey: CALLER, provider: 'claude', profile: null, cwd: '/w',
        claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'default'
      }).kind).toBe('accepted')
      const second = await sendSessionMessage(
        { caller: caller({ runId: secondRoot }), request: { targetSessionKey: TARGET, message: '新根已完成', clientRequestId: 'req-cross-root-2' } }, base
      )
      expect(second).toMatchObject({ status: 'accepted' })
      if (second.status !== 'accepted') return
      expect(effect(sink, 'dispatch-cross-root-second', second.runId, 'admitted_and_dispatched', AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'settle-cross-root-second', second.runId, 'settled', AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'settle-cross-root-root', secondRoot, 'settled', AT + 4).kind).toBe('accepted')
      const pinned = sessionCollaboration(sink, CALLER, CALLER_RUN)
      expect(pinned?.collaboration).toMatchObject({ rootId: CALLER_RUN, pending: 1 })
      const threads = pinned?.collaboration.threads ?? []
      expect(threads).toHaveLength(1)
      const thread = threads[0]!
      expect(thread.rootIds).toEqual(expect.arrayContaining([CALLER_RUN, secondRoot]))
      expect(thread.rounds.find(round => round.runId === first.runId)).toMatchObject({
        rootId: CALLER_RUN, canStop: true
      })
      expect(thread.rounds.find(round => round.runId === second.runId)).toMatchObject({
        rootId: secondRoot, canStop: false
      })
      expect(thread).toMatchObject({ canStop: false, stopRunId: null })
      const admin = createSessionMessagingAdmin({ authority: () => ({ sink, prepareTrustGate: () => {} }), now: () => AT })
      expect(admin.stopAll(CALLER, CALLER_RUN, first.runId)).toMatchObject({
        stopped: true, cancelledRunIds: [first.runId]
      })
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })
})
