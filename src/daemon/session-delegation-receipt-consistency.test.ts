import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { OUTBOX_MAX_ATTEMPTS, claimNextEffect, type ClaimedEffect } from '../host-runtime/orchestration/effect-outbox'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { settleEffectRow } from '../main/remote/effect-settlement'
import { ConversationStore } from '../main/conversation-store'
import { submitAgentWake } from './agent-wake'
import { createOutboxGate } from './orchestration-outbox-gate'
import {
  acceptSessionDelegate,
  completeDelegation,
  delegationReservation,
  executeDelegationCreateEffect
} from './session-delegation'
import { nextCommandAttempt } from './session-delegation-model'

const CALLER = { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' }
const OWNER = 'daemon:receipt-consistency-test'
const BASE_AT = 1_700_000_600_000
const TARGET_SESSION = 'sess-b'

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

function openWorld(): { sink: EventSink; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'scry-delegation-receipt-consistency-'))
  dirs.push(dir)
  const sink = EventSink.open({ userDataDir: dir })
  return { sink, dir }
}

function exec(sink: EventSink, type: string, commandId: string, payload: Record<string, unknown>, at = BASE_AT) {
  return sink.execute({
    type,
    commandId,
    actor: 'user:local',
    scope: 'local',
    at,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
}

function setupParent(sink: EventSink, dir: string): void {
  exec(sink, 'session.create', 'parent', { sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir, title: 'Parent' })
  exec(sink, 'run.submit', 'parent-run', {
    runId: 'parent-run-id', sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir,
    claimMode: 'immediate', permissionMode: 'full_access'
  })
}

function drainParentStart(sink: EventSink): void {
  const gate = createOutboxGate(() => sink.handle.db)
  const parentEffect = claimNextEffect({
    db: sink.handle.db, owner: OWNER, now: BASE_AT + 100, kind: 'provider.run.start'
  }).effect!
  expect(parentEffect.runId).toBe('parent-run-id')
  expect(gate.succeed(parentEffect.effectId, OWNER, BASE_AT + 101)).toBe(true)
}

async function acceptDelegation(sink: EventSink, clientRequestId: string): Promise<{ delegationId: string; childSessionKey: string; firstRunId: string }> {
  const accepted = await acceptSessionDelegate({
    caller: CALLER,
    request: { clientRequestId, task: '回执一致性复核任务', providerId: 'claude' }
  }, { sink, now: () => BASE_AT })
  expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
  return delegationReservation('parent', clientRequestId)
}

function claimFinalDelegationAttempt(sink: EventSink, now = BASE_AT + 200): ClaimedEffect {
  const gate = createOutboxGate(() => sink.handle.db)
  let claimed: ClaimedEffect | undefined
  for (let attempt = 1; attempt <= OUTBOX_MAX_ATTEMPTS; attempt += 1) {
    sink.handle.db.prepare("UPDATE orch_outbox SET available_at=NULL WHERE state='pending'").run()
    claimed = claimNextEffect({
      db: sink.handle.db, owner: OWNER, now, kind: 'session.delegate.create'
    }).effect
    expect(claimed).toBeDefined()
    if (attempt < OUTBOX_MAX_ATTEMPTS) {
      expect(gate.retry(claimed!.effectId, OWNER, now, 'effect_retry').status).toBe('retry')
    }
  }
  return claimed!
}

describe('delegation receipt consistency: accepted receipts are not stepped past for a changed payload', () => {
  it('reports the payload conflict for a managed wake whose accepted payload changed instead of minting another attempt', () => {
    const { sink } = openWorld()
    try {
      expect(exec(sink, 'session.create', 'sess-b', {
        sessionKey: TARGET_SESSION, provider: 'claude', profile: null, cwd: '/w'
      }).kind).toBe('accepted')
      const wake = {
        taskId: 'delegation:run-parent:1',
        wakeKey: 'delegation:run-parent:1',
        parentRunId: 'run-parent',
        delegationRefs: ['result:task-1@5'],
        sessionKey: TARGET_SESSION,
        provider: 'claude',
        profile: null,
        cwd: '/w',
        prompt: 'wake one'
      }
      const recorded = submitAgentWake(sink, wake, BASE_AT)
      expect(recorded).toMatchObject({ status: 'recorded' })
      expect(submitAgentWake(sink, wake, BASE_AT + 1)).toMatchObject({ status: 'duplicate' })

      const base = `agent-wake:delegation:run-parent:1`
      const changed = submitAgentWake(sink, {
        ...wake,
        delegationRefs: ['result:task-1@6'],
        prompt: 'wake two'
      }, BASE_AT + 2)
      // The base command id already has an accepted receipt with another payload. The sink's
      // command_payload_conflict is the answer, not a fresh `:1` attempt id that hides the conflict.
      expect(changed).toMatchObject({ status: 'unavailable', reason: 'command_payload_conflict' })
      expect(sink.getReceipt(base, 'system')?.status).toBe('accepted')
      expect(sink.getReceipt(`${base}:1`, 'system')).toBeUndefined()
      expect(sink.listEvents().filter((event) =>
        event.type === 'run.intent_recorded' && event.commandId === base)).toHaveLength(1)
      expect(nextCommandAttempt(sink, base, sha256Hex('changed-payload'))).toEqual({
        commandId: base,
        accepted: false
      })
    } finally { sink.close() }
  })

  it('still advances past a rejected receipt when no attempt was accepted', () => {
    const { sink } = openWorld()
    try {
      const base = 'delegation-task-cancel:probe-run'
      const payload = { runId: 'missing-run', reason: 'delegation_cancelled:probe-task' }
      const rejected = sink.execute({
        type: 'run.stop',
        commandId: base,
        actor: 'system',
        scope: 'system',
        at: BASE_AT,
        payload,
        payloadSha256: sha256Hex(canonicalJson(payload))
      } as never)
      expect(rejected.kind).toBe('rejected')
      expect(sink.getReceipt(base, 'system')?.status).toBe('rejected')
      expect(nextCommandAttempt(sink, base, sha256Hex('next-payload'))).toEqual({
        commandId: `${base}:1`,
        accepted: false
      })
    } finally { sink.close() }
  })
})

describe('delegation receipt consistency: deferred create effects keep the accepted projection and do not block other sessions', () => {
  it('leaves accepted delegations as accepted rows without child session/run until completion', async () => {
    const { sink, dir } = openWorld()
    try {
      setupParent(sink, dir)
      const { delegationId, childSessionKey, firstRunId } = await acceptDelegation(sink, 'accepted-projection')
      expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'accepted' })
      expect(sink.getSession(childSessionKey)).toBeUndefined()
      expect(sink.getRun(firstRunId)).toBeUndefined()
      const childEvents = sink.listEvents().filter((event) =>
        event.type === 'session.created' && event.sessionKey === childSessionKey)
      expect(childEvents).toEqual([])
    } finally { sink.close() }
  })

  it('does not block a later parent-session run start while the create effect is deferred at the attempt budget', async () => {
    const { sink, dir } = openWorld()
    try {
      setupParent(sink, dir)
      drainParentStart(sink)
      const { delegationId, childSessionKey, firstRunId } = await acceptDelegation(sink, 'deferred-fifo')
      const effect = claimFinalDelegationAttempt(sink)
      const createRow = sink.handle.db.prepare(
        'SELECT session_key AS sessionKey, run_id AS runId FROM orch_outbox WHERE effect_id = ?'
      ).get(effect.effectId) as { sessionKey: string | null; runId: string | null }
      // The real delegate.create effect carries no session identity, so the outbox FIFO cannot
      // match it to any session row that would be blocked behind it.
      expect(createRow).toEqual({ sessionKey: null, runId: null })

      const gate = createOutboxGate(() => sink.handle.db)
      const originalExecute = sink.execute.bind(sink)
      const fenced = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
        if (command.type === 'session.delegation.complete' || command.type === 'session.delegation.fail') {
          return {
            kind: 'rejected', reason: 'orchestration_write_indeterminate', sticky: false, writeReceipt: false
          } as ReturnType<EventSink['execute']>
        }
        return originalExecute(command, extras)
      })
      let outcome: string
      try {
        outcome = await executeDelegationCreateEffect(sink, JSON.parse(effect.payload), {
          conversationStore: () => new ConversationStore(dir), prepareTrustGate: () => undefined, attempts: effect.attempts
        })
      } finally {
        fenced.mockRestore()
      }
      expect(outcome).toBe('defer')
      settleEffectRow(gate, effect, 'defer', {
        leaseOwner: OWNER, hasExecutor: true, scheduleRetry: () => undefined
      })
      const deferred = sink.handle.db.prepare(
        'SELECT state, attempts, session_key AS sessionKey FROM orch_outbox WHERE effect_id = ?'
      ).get(effect.effectId) as { state: string; attempts: number; sessionKey: string | null }
      expect(deferred).toEqual({ state: 'pending', attempts: OUTBOX_MAX_ATTEMPTS - 1, sessionKey: null })
      // Real projection after acceptance: still accepted; no child session/run was fabricated.
      expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'accepted' })
      expect(sink.getSession(childSessionKey)).toBeUndefined()
      expect(sink.getRun(firstRunId)).toBeUndefined()

      const later = exec(sink, 'run.submit', 'later-parent-run', {
        runId: 'later-parent-run-id', sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir,
        claimMode: 'queued', permissionMode: 'full_access'
      }, BASE_AT + 300)
      expect(later.kind).toBe('accepted')
      const nextStart = claimNextEffect({
        db: sink.handle.db, owner: OWNER, now: BASE_AT + 400, kind: 'provider.run.start'
      }).effect
      expect(nextStart).toMatchObject({ kind: 'provider.run.start', runId: 'later-parent-run-id' })
    } finally { sink.close() }
  })
})

describe('delegation receipt consistency: completed delegations keep their committed dispatch when trust preparation throws', () => {
  it('reports only the create-effect failure and keeps the ready delegation, child session and pending dispatch', async () => {
    const { sink, dir } = openWorld()
    try {
      setupParent(sink, dir)
      drainParentStart(sink)
      const { delegationId, childSessionKey, firstRunId } = await acceptDelegation(sink, 'ready-trust-throw')
      expect(await completeDelegation(sink, delegationId, {
        conversationStore: () => new ConversationStore(dir), prepareTrustGate: () => undefined
      })).toMatchObject({ outcome: 'done' })
      expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'ready' })
      expect(sink.getSession(childSessionKey)).toBeDefined()
      expect(sink.getRun(firstRunId)).toBeDefined()
      const createEffect = sink.listOutbox().find((row) => row.kind === 'session.delegate.create')!

      const outcome = await executeDelegationCreateEffect(sink, createEffect.payload, {
        conversationStore: () => new ConversationStore(dir),
        prepareTrustGate: () => { throw new Error('trust baseline unreadable') },
        attempts: OUTBOX_MAX_ATTEMPTS
      })
      expect(outcome).toBe('failed')
      // The failed row only marks the create bookkeeping; the delegation, child session and the
      // committed provider.run.start dispatch remain intact and there is no duplicate completion.
      expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'ready' })
      expect(sink.getSession(childSessionKey)).toBeDefined()
      expect(sink.getRun(firstRunId)).toBeDefined()
      const dispatch = sink.listOutbox().find((row) => row.kind === 'provider.run.start' && row.runId === firstRunId)
      expect(dispatch).toMatchObject({ state: 'pending' })
      const claimedDispatch = claimNextEffect({
        db: sink.handle.db, owner: OWNER, now: BASE_AT + 500, kind: 'provider.run.start'
      }).effect
      expect(claimedDispatch).toMatchObject({ runId: firstRunId })
      expect(sink.listEvents().filter((event) =>
        event.type === 'session.created' && event.sessionKey === childSessionKey)).toHaveLength(1)
      expect(sink.listEvents().filter((event) => event.type === 'session.delegation_failed')).toEqual([])
    } finally { sink.close() }
  })
})

describe('delegation receipt consistency: non-delegated wakes keep their fixed command identity', () => {
  it('keeps non-delegated wakes on the deterministic command id and rejects unmanaged delegation refs', () => {
    const { sink } = openWorld()
    try {
      expect(exec(sink, 'session.create', 'sess-b', {
        sessionKey: TARGET_SESSION, provider: 'claude', profile: null, cwd: '/w'
      }).kind).toBe('accepted')
      const wake = {
        taskId: 'background:run-1:t1:terminal',
        parentRunId: 'run-1',
        sessionKey: TARGET_SESSION,
        provider: 'claude',
        profile: null,
        cwd: '/w',
        prompt: 'wake probe'
      }
      expect(submitAgentWake(sink, wake, BASE_AT)).toMatchObject({ status: 'recorded' })
      expect(submitAgentWake(sink, wake, BASE_AT + 1)).toMatchObject({ status: 'duplicate' })
      const base = 'agent-wake:background:run-1:t1:terminal'
      expect(sink.getReceipt(base, 'system')?.status).toBe('accepted')
      expect(sink.getReceipt(`${base}:1`, 'system')).toBeUndefined()

      expect(submitAgentWake(sink, {
        ...wake, taskId: 'plain:1', wakeKey: 'plain:1', delegationRefs: ['result:task-1@5']
      }, BASE_AT + 2)).toEqual({ status: 'unavailable', reason: 'agent_wake_delegation_refs_unmanaged' })
      expect(submitAgentWake(sink, {
        taskId: 'delegation:run-1:1',
        wakeKey: 'delegation:run-1:1',
        delegationRefs: ['result:task-1@5'],
        sessionKey: TARGET_SESSION,
        provider: 'claude',
        profile: null,
        cwd: '/w',
        prompt: 'wake probe'
      }, BASE_AT + 3)).toEqual({ status: 'unavailable', reason: 'agent_wake_delegation_refs_unmanaged' })
    } finally { sink.close() }
  })
})
