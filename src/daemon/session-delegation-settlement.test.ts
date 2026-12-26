import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { OUTBOX_MAX_ATTEMPTS, claimNextEffect, type ClaimedEffect } from '../host-runtime/orchestration/effect-outbox'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { recoverOrchestrationOnStartup } from '../host-runtime/orchestration/recovery'
import { RECOVERABLE_EFFECT_DEFER_MS, settleEffectRow } from '../main/remote/effect-settlement'
import { ConversationStore } from '../main/conversation-store'
import { createOutboxGate } from './orchestration-outbox-gate'
import {
  acceptSessionDelegate,
  completeDelegation,
  delegationReservation,
  executeDelegationCreateEffect,
  resolveDelegateTargetFallback,
  resumeDelegationDraftCleanup
} from './session-delegation'

const CALLER = { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' }
const OWNER = 'daemon:settlement-test'
const OWNER_AFTER_RESTART = 'daemon:settlement-restarted'
const BASE_AT = 1_700_000_100_000
const TEST_TASK = '受管委派的结算测试任务'

let dir: string
let sink: EventSink
/** Injects non-fatal, rolled-back commits (the EventSink A1 path) for the next system commands. */
let rollbackCommits = 0
/** Rolls back only the target delegation's failed projection inside the commit transaction. */
let targetedFailureDelegationId: string | undefined
let targetedFailureRollbacks = 0
const preparedTrust: Array<{ runId: string; provider: string; cwd: string }> = []

function prepareTrustGate(runId: string, provider: string, cwd: string): void {
  preparedTrust.push({ runId, provider, cwd })
}

function exec(type: string, commandId: string, payload: Record<string, unknown>) {
  return sink.execute({
    type,
    commandId,
    actor: 'user:local',
    scope: 'local',
    at: 1_700_000_000_000,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
}

function openSink(): EventSink {
  return EventSink.open({
    userDataDir: dir,
    beforeCommitHook: () => {
      if (rollbackCommits > 0) {
        rollbackCommits -= 1
        throw new Error('SQLITE_CONSTRAINT: injected delegation commit rollback')
      }
      if (!targetedFailureDelegationId) return
      const row = sink.handle.db
        .prepare('SELECT stage FROM orch_p_delegation WHERE delegation_id = ?')
        .get(targetedFailureDelegationId) as { stage: string } | undefined
      if (row?.stage !== 'failed') return
      targetedFailureRollbacks += 1
      throw new Error('SQLITE_CONSTRAINT: injected delegation failure projection rollback')
    }
  })
}

async function acceptDelegation(clientRequestId: string): Promise<{ delegationId: string; childSessionKey: string }> {
  const accepted = await acceptSessionDelegate({
    caller: CALLER,
    request: { clientRequestId, task: TEST_TASK, providerId: 'claude' }
  }, { sink, now: () => BASE_AT })
  expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
  const reservation = delegationReservation('parent', clientRequestId)
  return { delegationId: reservation.delegationId, childSessionKey: reservation.childSessionKey }
}

/** A digest-mismatched body is a permanent delegation failure; retrying can never heal it. */
function tamperTaskBody(delegationId: string): void {
  const stored = sink.handle.db.prepare('SELECT body FROM orch_p_delegation WHERE delegation_id=?').get(delegationId) as { body: string }
  const body = JSON.parse(stored.body) as { storage: string; sha256: string; bytes: number; inline?: string }
  expect(body.storage).toBe('inline')
  sink.handle.db.prepare('UPDATE orch_p_delegation SET body=? WHERE delegation_id=?')
    .run(JSON.stringify({ ...body, inline: '被篡改的任务正文' }), delegationId)
}

function wakeOutbox(): void {
  sink.handle.db.prepare("UPDATE orch_outbox SET available_at=NULL WHERE state='pending'").run()
}

/** Claims the one delegation create effect until the final attempt, leaving it `running`. */
function claimFinalDelegationAttempt(owner = OWNER, now = 1_700_000_200_000): ClaimedEffect {
  const gate = createOutboxGate(() => sink.handle.db)
  let claimed: ClaimedEffect | undefined
  for (let attempt = 1; attempt <= OUTBOX_MAX_ATTEMPTS; attempt += 1) {
    wakeOutbox()
    claimed = claimNextEffect({ db: sink.handle.db, owner, now, kind: 'session.delegate.create' }).effect
    expect(claimed).toBeDefined()
    if (attempt < OUTBOX_MAX_ATTEMPTS) {
      expect(gate.retry(claimed!.effectId, owner, now, 'effect_retry').status).toBe('retry')
    }
  }
  return claimed!
}

function failReceipts(): Array<{ commandId: string; status: string }> {
  return sink.handle.db
    .prepare("SELECT command_id AS commandId, status FROM orch_command WHERE command_id LIKE 'session-delegation-fail:%' ORDER BY command_id")
    .all() as Array<{ commandId: string; status: string }>
}

function completeReceipts(): Array<{ commandId: string; status: string }> {
  return sink.handle.db
    .prepare("SELECT command_id AS commandId, status FROM orch_command WHERE command_id LIKE 'session-delegation-complete:%' ORDER BY command_id")
    .all() as Array<{ commandId: string; status: string }>
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'scry-delegation-settlement-'))
  preparedTrust.length = 0
  rollbackCommits = 0
  targetedFailureDelegationId = undefined
  targetedFailureRollbacks = 0
  sink = openSink()
  exec('session.create', 'parent', { sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir, title: 'Parent' })
  exec('run.submit', 'parent-run', {
    runId: 'parent-run-id', sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir,
    claimMode: 'immediate', permissionMode: 'full_access'
  })
})

afterEach(() => {
  sink?.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('delegation settlement: rejected failure receipts step forward instead of replaying', () => {
  it('accepts the same request after rolled-back acceptances and reuses that acceptance across restart', async () => {
    const request = { clientRequestId: 'rollback-accept', task: 'retry this task', providerId: 'claude' }
    const accept = () => acceptSessionDelegate({ caller: CALLER, request }, { sink, now: () => BASE_AT })
    rollbackCommits = 2
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(await accept()).toMatchObject({ status: 'rejected' })
      expect(sink.getDelegationByClientRequest(CALLER.sessionKey, request.clientRequestId)).toBeUndefined()
    }
    const retry = (caller: typeof CALLER) => acceptSessionDelegate({ caller, request }, {
      sink, now: () => BASE_AT, resolveTarget: () => resolveDelegateTargetFallback({
        sink, caller, request, callerRun: sink.getRun(caller.runId)!, callerSession: sink.getSession(caller.sessionKey)!
      })
    })
    const [accepted, concurrent] = await Promise.all([
      retry(CALLER), retry({ ...CALLER, providerSessionKey: 'rotated-parent' })
    ])
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    expect(concurrent).toEqual(accepted)
    if (accepted.status !== 'accepted') throw new Error('acceptance did not recover')
    sink.close()
    sink = openSink()
    expect(await accept()).toEqual(accepted)
    expect(await acceptSessionDelegate({
      caller: CALLER, request: { ...request, task: 'another task' }
    }, { sink, now: () => BASE_AT + 1 })).toMatchObject({ status: 'rejected', code: 'command_payload_conflict' })
    const creates = sink.listOutbox().filter((row) => row.kind === 'session.delegate.create')
    expect(creates).toHaveLength(1)
    expect(creates[0]!.causationSeq).toBe(accepted.seq)
    expect(await executeDelegationCreateEffect(sink, creates[0]!.payload, {
      prepareTrustGate, expectedAcceptanceSeq: accepted.seq
    })).toBe('done')
    expect(await accept()).toMatchObject({ ...accepted, stage: 'ready' })
    expect(sink.listOutbox().filter((row) => row.runId === accepted.runId && row.kind === 'provider.run.start')).toHaveLength(1)
  })

  it('resumes the pending first dispatch when replaying a ready creation after a missed pump', async () => {
    const gate = createOutboxGate(() => sink.handle.db)
    const parent = claimNextEffect({ db: sink.handle.db, owner: OWNER, now: BASE_AT, kind: 'provider.run.start' }).effect!
    expect(gate.succeed(parent.effectId, OWNER, BASE_AT + 1)).toBe(true)
    const { delegationId, childSessionKey } = await acceptDelegation('ready-replay')
    const create = sink.listOutbox().find((row) => row.kind === 'session.delegate.create')!
    expect(await completeDelegation(sink, delegationId, {
      prepareTrustGate, pump: () => { throw new Error('dispatcher temporarily unavailable') }
    })).toMatchObject({ outcome: 'done' })
    const started: string[] = []
    const pump = () => {
      const start = claimNextEffect({ db: sink.handle.db, owner: OWNER, now: Date.now(), kind: 'provider.run.start' }).effect
      if (start?.sessionKey && gate.succeed(start.effectId, OWNER, Date.now())) started.push(start.sessionKey)
    }
    expect(await executeDelegationCreateEffect(sink, create.payload, { prepareTrustGate, pump })).toBe('done')
    expect(await executeDelegationCreateEffect(sink, create.payload, { prepareTrustGate, pump })).toBe('done')
    expect(started).toEqual([childSessionKey])
  })

  it.each([
    { failure: 'read', firstReplay: 'old', sameIntent: false },
    { failure: 'discard', firstReplay: 'old', sameIntent: false },
    { failure: 'read', firstReplay: 'new', sameIntent: false },
    { failure: 'read', firstReplay: 'new', sameIntent: true }
  ])('recovers a stale draft after a temporary $failure failure ($firstReplay first, same intent=$sameIntent)', async ({ failure, firstReplay, sameIntent }) => {
    const clientRequestId = 'replaced-draft'
    const { delegationId, childSessionKey } = await acceptDelegation(clientRequestId)
    const effect = claimFinalDelegationAttempt()
    const old = JSON.parse(effect.payload)
    const nextRequest = { clientRequestId, task: sameIntent ? TEST_TASK : 'the replacement', providerId: 'claude' }
    const nextCaller = { ...CALLER, providerSessionKey: 'new-parent-provider', runId: 'new-parent-run-id' }
    class InterruptedStore extends ConversationStore {
      override async persist(...args: Parameters<ConversationStore['persist']>) {
        await super.persist(...args)
        expect(sink.deleteSession({ sessionKey: 'parent', cwd: dir, actor: 'system', scope: 'system', at: BASE_AT + 1 }).status)
          .toBe('deleted')
        exec('session.create', 'new-parent', { sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir, title: 'New' })
        exec('run.submit', 'new-parent-run', {
          runId: nextCaller.runId, sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir,
          claimMode: 'immediate', permissionMode: 'full_access'
        })
        expect(await acceptSessionDelegate({
          caller: nextCaller, request: nextRequest
        }, { sink, now: () => BASE_AT + 2 })).toMatchObject({ status: 'accepted' })
        const store: ConversationStore = this
        const error = new Error('temporary storage failure')
        if (failure === 'read') vi.spyOn(store, 'read').mockRejectedValueOnce(error)
        else vi.spyOn(store, 'discardDelegationDraft').mockRejectedValueOnce(error)
      }
    }
    const first = await executeDelegationCreateEffect(sink, old, {
      prepareTrustGate, attempts: effect.attempts, conversationStore: () => new InterruptedStore(dir),
      expectedAcceptanceSeq: effect.causationSeq
    })
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'accepted', callerActor: 'agent:new-parent-provider' })
    expect((await new ConversationStore(dir).read(childSessionKey))?.delegation?.intentHash).toBe(old.intentSha256)
    expect(first).toBe('defer')
    const beforeBackoff = Date.now()
    settleEffectRow(createOutboxGate(() => sink.handle.db), effect, first, {
      leaseOwner: OWNER, hasExecutor: true, scheduleRetry: () => undefined
    })
    const afterBackoff = Date.now() + RECOVERABLE_EFFECT_DEFER_MS
    sink.close()
    sink = openSink()
    expect(await resumeDelegationDraftCleanup(sink)).toMatchObject({ deferred: 1 })
    expect(await completeDelegation(sink, delegationId, {
      prepareTrustGate, expectedAcceptanceSeq: effect.causationSeq
    })).toMatchObject({ outcome: 'failed' })
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'accepted' })
    for (const expected of firstReplay === 'old' ? ['old', 'new'] : ['new', 'old']) {
      const replay = claimNextEffect({
        db: sink.handle.db, owner: OWNER_AFTER_RESTART, kind: 'session.delegate.create',
        now: expected === 'new' && firstReplay === 'new' ? beforeBackoff : afterBackoff
      }).effect!
      expect(replay.effectId === effect.effectId).toBe(expected === 'old')
      const outcome = await executeDelegationCreateEffect(sink, JSON.parse(replay.payload), {
        prepareTrustGate, expectedAcceptanceSeq: replay.causationSeq, attempts: replay.attempts
      })
      expect(outcome).toBe(expected === 'old' ? 'failed' : 'done')
      settleEffectRow(createOutboxGate(() => sink.handle.db), replay, outcome, {
        leaseOwner: OWNER_AFTER_RESTART, hasExecutor: true, scheduleRetry: () => undefined
      })
      if (expected === 'old' && firstReplay === 'old') expect(await new ConversationStore(dir).read(childSessionKey)).toBeNull()
    }
    const current = sink.getDelegation(delegationId)!
    expect(current.stage).toBe('ready')
    expect(sink.listOutbox().filter((row) => row.runId === current.firstRunId && row.kind === 'provider.run.start')).toHaveLength(1)
    expect((await new ConversationStore(dir).read(childSessionKey))?.delegation).toMatchObject({
      intentHash: current.intentSha256, parentRunId: nextCaller.runId
    })
  })

  it('keeps an already created child when the old effect replays after parent deletion', async () => {
    const { delegationId, childSessionKey } = await acceptDelegation('keep-ready-child')
    const effect = claimFinalDelegationAttempt()
    expect(await completeDelegation(sink, delegationId, { prepareTrustGate })).toMatchObject({ outcome: 'done' })
    expect(sink.deleteSession({ sessionKey: 'parent', cwd: dir, actor: 'system', scope: 'system', at: BASE_AT + 1 }).status)
      .toBe('deleted')
    expect(sink.getSession(childSessionKey)).toBeDefined()
    expect(await executeDelegationCreateEffect(sink, JSON.parse(effect.payload), {
      prepareTrustGate, expectedAcceptanceSeq: effect.causationSeq, attempts: effect.attempts
    })).toBe('failed')
    expect(await new ConversationStore(dir).read(childSessionKey)).not.toBeNull()
  })

  it('does not let a pending delegation create block a later parent-session run start', async () => {
    const gate = createOutboxGate(() => sink.handle.db)
    // Drain the earlier parent-run start so a later run start can only rely on its own queue slot.
    const parentEffect = claimNextEffect({ db: sink.handle.db, owner: OWNER, now: 1_700_000_200_000, kind: 'provider.run.start' }).effect!
    expect(gate.succeed(parentEffect.effectId, OWNER, 1_700_000_200_001)).toBe(true)
    await acceptDelegation('pending-create-queue')
    const later = exec('run.submit', 'later-parent-run', {
      runId: 'later-parent-run-id', sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'queued', permissionMode: 'full_access'
    })
    expect(later.kind).toBe('accepted')
    const next = claimNextEffect({ db: sink.handle.db, owner: OWNER, now: 1_700_000_200_500, kind: 'provider.run.start' }).effect
    expect(next).toMatchObject({ kind: 'provider.run.start', runId: 'later-parent-run-id' })
  })

  it('does not defer forever when the trust baseline preparation throws on an already-ready delegation', async () => {
    const { delegationId } = await acceptDelegation('ready-trust-baseline')
    expect(await completeDelegation(sink, delegationId, {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate
    })).toMatchObject({ outcome: 'done' })
    const effect = sink.listOutbox().find((row) => row.kind === 'session.delegate.create')!
    const outcome = await executeDelegationCreateEffect(sink, effect.payload, {
      conversationStore: () => new ConversationStore(dir),
      prepareTrustGate: () => { throw new Error('trust baseline unreadable') },
      attempts: OUTBOX_MAX_ATTEMPTS
    })
    expect(outcome).toBe('failed')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'ready' })
  })

  it('records the terminal failure on a later outbox attempt after a rolled-back fail commit', async () => {
    const { delegationId, childSessionKey } = await acceptDelegation('rollback-receipt-retry')
    tamperTaskBody(delegationId)
    const gate = createOutboxGate(() => sink.handle.db)
    rollbackCommits = 1
    let outcome: string | undefined
    let claimAt = 1_700_000_200_000
    for (let attempt = 1; attempt <= OUTBOX_MAX_ATTEMPTS; attempt += 1) {
      wakeOutbox()
      const effect = claimNextEffect({ db: sink.handle.db, owner: OWNER, now: claimAt, kind: 'session.delegate.create' }).effect!
      outcome = await executeDelegationCreateEffect(sink, JSON.parse(effect.payload), {
        conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: effect.attempts
      })
      if (outcome === 'failed' || outcome === 'done') {
        expect(gate.fail(effect.effectId, OWNER, claimAt + 1, 'effect_failed')).toBe(true)
        break
      }
      expect(gate.retry(effect.effectId, OWNER, claimAt + 1, 'effect_retry').status).toBe('retry')
      claimAt += 1_000
    }
    expect(outcome).toBe('failed')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed', failureReason: 'delegation_task_body_corrupt' })
    expect(await new ConversationStore(dir).read(childSessionKey)).toBeNull()
    const receipts = failReceipts()
    const rejected = receipts.filter((row) => row.status === 'rejected')
    const accepted = receipts.filter((row) => row.status === 'accepted')
    expect(rejected.length).toBeGreaterThan(0)
    expect(accepted).toHaveLength(1)
    // The rejected command id is never replayed; the accepted failure uses a new attempt id.
    expect(accepted[0]!.commandId).not.toBe(rejected[0]!.commandId)
  })

  it('recovers an accepted delegation when the completion commit rolls back', async () => {
    const { delegationId, childSessionKey } = await acceptDelegation('rollback-complete-retry')
    rollbackCommits = 1
    const first = await completeDelegation(sink, delegationId, {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: 1
    })
    expect(first.outcome).toBe('done')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'ready' })
    expect(failReceipts()).toEqual([])
    const rows = completeReceipts()
    expect(rows.filter((row) => row.status === 'rejected')).toHaveLength(1)
    expect(rows.filter((row) => row.status === 'accepted')).toHaveLength(1)
    expect(rows.find((row) => row.status === 'accepted')!.commandId)
      .toBe(`session-delegation-complete:${delegationId}:1`)
    const retried = await completeDelegation(sink, delegationId, {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: 1
    })
    expect(retried.outcome).toBe('done')
    expect(completeReceipts()).toHaveLength(2)
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'ready' })
    expect(sink.getSession(childSessionKey)).toBeDefined()
  })

  it('records a terminal failure when a single rollback lands on the final attempt', async () => {
    const { delegationId, childSessionKey } = await acceptDelegation('rollback-final-attempt')
    tamperTaskBody(delegationId)
    const effect = claimFinalDelegationAttempt()
    expect(effect.attempts).toBe(OUTBOX_MAX_ATTEMPTS)
    rollbackCommits = 1
    const outcome = await executeDelegationCreateEffect(sink, JSON.parse(effect.payload), {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: effect.attempts
    })
    expect(outcome).toBe('failed')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed', failureReason: 'delegation_task_body_corrupt' })
    expect(await new ConversationStore(dir).read(childSessionKey)).toBeNull()
  })

  it('bounds repeated rolled-back failure writes, defers recovery without blocking the next delegation, and converges after the store heals', async () => {
    const first = await acceptDelegation('permanent-store-rejection-a')
    const second = await acceptDelegation('permanent-store-rejection-b')
    const baseCommandId = `session-delegation-fail:${first.delegationId}`
    tamperTaskBody(first.delegationId)
    const effectA = claimFinalDelegationAttempt()
    const gate = createOutboxGate(() => sink.handle.db)
    const failRows = () => failReceipts().filter((row) => row.commandId.startsWith(baseCommandId))
    const rejectedCount = () => failRows().filter((row) => row.status === 'rejected').length

    // Only A's failed projection rolls back; B, the parent run start and receipt writes stay durable.
    targetedFailureDelegationId = first.delegationId
    const outcomeA = await executeDelegationCreateEffect(sink, JSON.parse(effectA.payload), {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: effectA.attempts
    })
    const firstRejected = rejectedCount()
    expect(targetedFailureRollbacks).toBe(firstRejected)
    expect(firstRejected).toBeGreaterThan(0)
    expect(firstRejected).toBeLessThanOrEqual(OUTBOX_MAX_ATTEMPTS)
    // No terminal failure without a durable accepted fail receipt: the task stays recoverable.
    expect(outcomeA).toBe('defer')
    expect(sink.getDelegation(first.delegationId)).toMatchObject({ stage: 'accepted' })
    expect(await new ConversationStore(dir).read(first.childSessionKey)).not.toBeNull()
    let scheduledDelay: number | undefined
    const deferStartedAt = Date.now()
    settleEffectRow(gate, effectA, 'defer', {
      leaseOwner: OWNER, hasExecutor: true, scheduleRetry: (delayMs) => { scheduledDelay = delayMs }
    })
    expect(scheduledDelay).toBe(RECOVERABLE_EFFECT_DEFER_MS)
    const deferred = sink.handle.db.prepare(
      'SELECT state, attempts, available_at AS availableAt FROM orch_outbox WHERE effect_id = ?'
    ).get(effectA.effectId) as { state: string; attempts: number; availableAt: number }
    expect(deferred).toMatchObject({ state: 'pending', attempts: OUTBOX_MAX_ATTEMPTS - 1 })
    expect(deferred.availableAt).toBeGreaterThanOrEqual(deferStartedAt + RECOVERABLE_EFFECT_DEFER_MS)
    expect(deferred.availableAt).toBeLessThanOrEqual(Date.now() + RECOVERABLE_EFFECT_DEFER_MS)

    // The A-only fault stays armed while other queued work remains claimable and completes.
    const parentStart = claimNextEffect({
      db: sink.handle.db, owner: OWNER, now: deferred.availableAt - 2, kind: 'provider.run.start'
    }).effect!
    expect(parentStart).toMatchObject({ kind: 'provider.run.start', runId: 'parent-run-id' })
    expect(gate.succeed(parentStart.effectId, OWNER, deferred.availableAt - 1)).toBe(true)
    const later = exec('run.submit', 'later-parent-run', {
      runId: 'later-parent-run-id', sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'queued', permissionMode: 'full_access'
    })
    expect(later.kind).toBe('accepted')
    const effectB = claimNextEffect({
      db: sink.handle.db, owner: OWNER, now: deferred.availableAt - 1, kind: 'session.delegate.create'
    }).effect!
    expect(effectB.effectId).not.toBe(effectA.effectId)
    expect(JSON.parse(effectB.payload).delegationId).toBe(second.delegationId)
    expect(await executeDelegationCreateEffect(sink, JSON.parse(effectB.payload), {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: effectB.attempts
    })).toBe('done')
    expect(gate.succeed(effectB.effectId, OWNER, deferred.availableAt - 1)).toBe(true)
    expect(sink.getDelegation(second.delegationId)).toMatchObject({ stage: 'ready' })
    expect(sink.getSession(second.childSessionKey)).toBeDefined()
    expect(rejectedCount()).toBe(firstRejected)
    expect(targetedFailureRollbacks).toBe(firstRejected)
    // A is not claimable before its available-at delay.
    expect(claimNextEffect({
      db: sink.handle.db, owner: OWNER, now: deferred.availableAt - 1, kind: 'session.delegate.create'
    }).effect).toBeUndefined()

    // Reclaiming A at its delay still hits the persistent A-only fault: no hot loop, no terminal failure yet.
    const secondRound = claimNextEffect({
      db: sink.handle.db, owner: OWNER, now: deferred.availableAt, kind: 'session.delegate.create'
    }).effect!
    expect(secondRound.effectId).toBe(effectA.effectId)
    expect(secondRound.attempts).toBe(OUTBOX_MAX_ATTEMPTS)
    expect(await executeDelegationCreateEffect(sink, JSON.parse(secondRound.payload), {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: secondRound.attempts
    })).toBe('defer')
    const secondRejected = rejectedCount()
    expect(secondRejected).toBeGreaterThan(firstRejected)
    expect(secondRejected - firstRejected).toBeLessThanOrEqual(OUTBOX_MAX_ATTEMPTS)
    expect(targetedFailureRollbacks).toBe(secondRejected)
    expect(sink.getDelegation(first.delegationId)).toMatchObject({ stage: 'accepted' })
    expect(await new ConversationStore(dir).read(first.childSessionKey)).not.toBeNull()
    let secondScheduledDelay: number | undefined
    const secondDeferStartedAt = Date.now()
    settleEffectRow(gate, secondRound, 'defer', {
      leaseOwner: OWNER, hasExecutor: true, scheduleRetry: (delayMs) => { secondScheduledDelay = delayMs }
    })
    expect(secondScheduledDelay).toBe(RECOVERABLE_EFFECT_DEFER_MS)
    const deferredAgain = sink.handle.db.prepare(
      'SELECT state, attempts, available_at AS availableAt FROM orch_outbox WHERE effect_id = ?'
    ).get(effectA.effectId) as { state: string; attempts: number; availableAt: number }
    expect(deferredAgain).toMatchObject({ state: 'pending', attempts: OUTBOX_MAX_ATTEMPTS - 1 })
    expect(deferredAgain.availableAt).toBeGreaterThanOrEqual(secondDeferStartedAt + RECOVERABLE_EFFECT_DEFER_MS)
    expect(deferredAgain.availableAt).toBeLessThanOrEqual(Date.now() + RECOVERABLE_EFFECT_DEFER_MS)
    expect(claimNextEffect({
      db: sink.handle.db, owner: OWNER, now: deferredAgain.availableAt - 1, kind: 'session.delegate.create'
    }).effect).toBeUndefined()

    // Healing only A's failure projection lets the same effect converge through the normal lease path.
    targetedFailureDelegationId = undefined
    const recovered = claimNextEffect({
      db: sink.handle.db, owner: OWNER, now: deferredAgain.availableAt, kind: 'session.delegate.create'
    }).effect!
    expect(recovered.effectId).toBe(effectA.effectId)
    expect(recovered.attempts).toBe(OUTBOX_MAX_ATTEMPTS)
    expect(await executeDelegationCreateEffect(sink, JSON.parse(recovered.payload), {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: recovered.attempts
    })).toBe('failed')
    expect(targetedFailureRollbacks).toBe(secondRejected)
    settleEffectRow(gate, recovered, 'failed', {
      leaseOwner: OWNER, hasExecutor: true, scheduleRetry: () => undefined
    })
    expect(sink.listOutbox().find((row) => row.effectId === effectA.effectId)).toMatchObject({
      state: 'failed', lastError: 'effect_failed'
    })
    const receipts = failRows()
    const rejected = receipts.filter((row) => row.status === 'rejected')
    const accepted = receipts.filter((row) => row.status === 'accepted')
    expect(rejected).toHaveLength(secondRejected)
    expect(accepted).toHaveLength(1)
    expect(new Set(receipts.map((row) => row.commandId)).size).toBe(receipts.length)
    expect(rejected.some((row) => row.commandId === accepted[0]!.commandId)).toBe(false)
    expect(sink.getDelegation(first.delegationId)).toMatchObject({
      stage: 'failed', failureReason: 'delegation_task_body_corrupt'
    })
    expect(await new ConversationStore(dir).read(first.childSessionKey)).toBeNull()
    // A later run start in the parent session is also claimable after the failure settlement.
    const nextRunEffect = claimNextEffect({
      db: sink.handle.db, owner: OWNER, now: deferredAgain.availableAt + 1, kind: 'provider.run.start'
    }).effect
    expect(nextRunEffect).toMatchObject({ kind: 'provider.run.start', runId: 'later-parent-run-id' })
  })
})

describe('delegation settlement: genuine write uncertainty keeps recovery', () => {
  it('defers across an injected write-indeterminate failure, restart and late lease, then completes', async () => {
    const { delegationId } = await acceptDelegation('indeterminate-restart')
    const effect = claimFinalDelegationAttempt()
    const gate = createOutboxGate(() => sink.handle.db)
    const originalExecute = sink.execute.bind(sink)
    const fenced = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.complete' || command.type === 'session.delegation.fail') {
        return { kind: 'rejected', reason: 'orchestration_write_indeterminate', sticky: false, writeReceipt: false } as ReturnType<EventSink['execute']>
      }
      return originalExecute(command, extras)
    })
    let outcome: string
    try {
      outcome = await executeDelegationCreateEffect(sink, JSON.parse(effect.payload), {
        conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: effect.attempts
      })
    } finally {
      fenced.mockRestore()
    }
    expect(outcome).toBe('defer')
    settleEffectRow(gate, effect, 'defer', {
      leaseOwner: OWNER, hasExecutor: true, scheduleRetry: () => undefined
    })
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'accepted' })
    // The outbox row is still pending and can be claimed by the same owner before a crash.
    wakeOutbox()
    const running = claimNextEffect({ db: sink.handle.db, owner: OWNER, now: 1_700_000_300_000, kind: 'session.delegate.create' }).effect!
    expect(running.effectId).toBe(effect.effectId)
    expect(running.attempts).toBe(OUTBOX_MAX_ATTEMPTS)

    // Crash with the effect leased, then restart: recovery requeues the replayable effect.
    sink.close()
    sink = EventSink.open({ userDataDir: dir })
    recoverOrchestrationOnStartup({ sink, leaseOwner: OWNER_AFTER_RESTART, now: 1_700_000_400_000 })
    const gateAfterRestart = createOutboxGate(() => sink.handle.db)
    expect(sink.listOutbox().find((row) => row.effectId === effect.effectId)).toMatchObject({
      state: 'pending', leaseOwner: null
    })
    // A late settlement from the crashed lease owner cannot touch the restarted row.
    expect(gateAfterRestart.defer(effect.effectId, OWNER, 'late_defer', 1_700_000_400_001, 5_000)).toBe(false)
    expect(gateAfterRestart.succeed(effect.effectId, OWNER, 1_700_000_400_001)).toBe(false)
    expect(gateAfterRestart.retry(effect.effectId, OWNER, 1_700_000_400_001, 'late_retry').status).toBe('lease_lost')
    expect(sink.listOutbox().find((row) => row.effectId === effect.effectId)).toMatchObject({
      state: 'pending', leaseOwner: null
    })

    const recovered = claimNextEffect({
      db: sink.handle.db, owner: OWNER_AFTER_RESTART, now: 1_700_000_400_002, kind: 'session.delegate.create'
    }).effect!
    expect(recovered.effectId).toBe(effect.effectId)
    expect(recovered.attempts).toBe(OUTBOX_MAX_ATTEMPTS + 1)
    expect(await executeDelegationCreateEffect(sink, JSON.parse(recovered.payload), {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: recovered.attempts
    })).toBe('done')
    expect(gateAfterRestart.succeed(recovered.effectId, OWNER_AFTER_RESTART, 1_700_000_400_003)).toBe(true)
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'ready' })
  })

  it('keeps genuine write uncertainty deferring on the final attempt when the failure cannot be recorded', async () => {
    const { delegationId } = await acceptDelegation('indeterminate-failure-record')
    tamperTaskBody(delegationId)
    const effect = claimFinalDelegationAttempt()
    const gate = createOutboxGate(() => sink.handle.db)
    const originalExecute = sink.execute.bind(sink)
    const fenced = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.fail') {
        return { kind: 'rejected', reason: 'orchestration_write_indeterminate', sticky: false, writeReceipt: false } as ReturnType<EventSink['execute']>
      }
      return originalExecute(command, extras)
    })
    let outcome: string
    try {
      outcome = await executeDelegationCreateEffect(sink, JSON.parse(effect.payload), {
        conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: effect.attempts
      })
    } finally {
      fenced.mockRestore()
    }
    expect(outcome).toBe('defer')
    settleEffectRow(gate, effect, 'defer', {
      leaseOwner: OWNER, hasExecutor: true, scheduleRetry: () => undefined
    })
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'accepted' })
    // Once the store heals, the deferred attempt records the terminal failure and settles.
    wakeOutbox()
    const next = claimNextEffect({ db: sink.handle.db, owner: OWNER, now: 1_700_000_500_000, kind: 'session.delegate.create' }).effect!
    expect(await executeDelegationCreateEffect(sink, JSON.parse(next.payload), {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: next.attempts
    })).toBe('failed')
    expect(gate.fail(next.effectId, OWNER, 1_700_000_500_001, 'effect_failed')).toBe(true)
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed', failureReason: 'delegation_task_body_corrupt' })
  })
})
