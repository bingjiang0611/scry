import { describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { AuthorityEngine } from '../host-runtime/orchestration/authority-engine'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { recoverOrchestrationOnStartup } from '../host-runtime/orchestration/recovery'
import { TERMINAL_RUN_LIFECYCLES } from '../host-runtime/orchestration/run-transitions'
import { RemoteDispatcher } from '../main/remote/remote-dispatcher'
import { SessionLedger } from '../main/remote/session-ledger'
import { MemoryLedgerStore } from '../main/remote/remote-dispatcher.fixtures'
import { createOutboxGate } from './orchestration-outbox-gate'
import { createAuthorityLedgerStore } from './orchestration-authority-ledger'

const PEER_A = `peer:${'a'.repeat(64)}`

// B1/A4: the dispatcher runs stop and question-answer effects from the same queue as run starts.
// A claim filtered to `provider.run.start` leaves every stop unclaimed forever, and because the
// run is already terminal nothing ever retries it.

function withDb(run: (db: Database.Database) => void): void {
  const userData = mkdtempSync(join(tmpdir(), 'scry-gate-'))
  const sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER_A] })
  try {
    run(sink.handle.db)
  } finally {
    sink.close()
    rmSync(userData, { recursive: true, force: true })
  }
}

function insertEffect(db: Database.Database, effectId: string, kind: string, seq: number): void {
  db.prepare(
    `INSERT INTO orch_outbox (effect_id, kind, policy, run_id, session_key, causation_seq, payload, state, attempts, expires_at)
     VALUES (?, ?, 'must', 'run-1', 'sess-1', ?, '{}', 'pending', 0, NULL)`
  ).run(effectId, kind, seq)
}

describe('B1: the dispatch gate claims every kind the dispatcher can execute', () => {
  it('claims a provider.run.stop effect, not only run starts', () => {
    withDb((db) => {
      insertEffect(db, 'e-stop', 'provider.run.stop', 1)
      const claimed = createOutboxGate(() => db).claim('daemon-1', Date.now())
      expect(claimed.effect?.kind).toBe('provider.run.stop')
      expect(claimed.effect?.effectId).toBe('e-stop')
    })
  })

  it('claims in causation order so stop never overtakes its own start', () => {
    withDb((db) => {
      insertEffect(db, 'e-stop', 'provider.run.stop', 5)
      insertEffect(db, 'e-answer', 'question.respond', 9)
      const gate = createOutboxGate(() => db)
      expect(gate.claim('daemon-1', Date.now()).effect?.effectId).toBe('e-stop')
    })
  })
})

describe('F58: expired-run cancellation recovers from the database', () => {
  function submitRun(sink: EventSink, ws: string, runId: string, at: number, ttlMs: number): void {
    const payload = {
      runId,
      sessionKey: null,
      provider: 'codex',
      profile: null,
      cwd: ws,
      claimMode: 'queued' as const,
      pendingTtlMs: ttlMs,
      origin: 'remote' as const,
      body: { storage: 'inline' as const, sha256: 'a'.repeat(64), bytes: 2, inline: '{}' }
    }
    const result = sink.execute({
      type: 'run.submit',
      commandId: `cmd-${runId}`,
      actor: 'system',
      scope: 'remote',
      at,
      payload,
      payloadSha256: sha256Hex(canonicalJson(payload))
    })
    expect(result.kind).toBe('accepted')
  }

  function authorityDispatch(sink: EventSink, clock: () => number, runId: string) {
    const engine = new AuthorityEngine({ sink, leaseOwner: 'daemon:test', pendingTtlMs: 30_000, clock })
    const run = sink.getRun(runId)!
    return engine.beforeDispatch({
      runId,
      cwd: run.cwd,
      provider: run.provider ?? 'unknown',
      profile: run.profile,
      actor: run.ownerActor,
      authorizeWorkspace: (cwd) => cwd,
      isPeerAuthorized: () => true,
      isProviderAuthenticating: () => false
    })
  }

  function authorityTerminal(sink: EventSink, runId: string) {
    const run = sink.getRun(runId)
    if (!run) return undefined
    if (run.lifecycle !== 'rolled_back' && TERMINAL_RUN_LIFECYCLES.has(run.lifecycle)) {
      return run.lifecycle as 'settled' | 'failed' | 'cancelled' | 'interrupted'
    }
    return undefined
  }

  it.each(['retry', 'restart'] as const)('recovers the original refusal after a terminal read outage by %s without starting the provider', async (path) => {
    const userDataDir = realpathSync(mkdtempSync(join(tmpdir(), 'scry-refusal-')))
    const runId = randomUUID()
    const intent = {
      runId, commandId: randomUUID(), grantScope: 'local' as const,
      detail: JSON.stringify({ providerId: 'codex', cwd: userDataDir, prompt: 'test' })
    }
    const execute = vi.fn(async () => {})
    vi.useFakeTimers()
    const sink = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
    let dispatcher: RemoteDispatcher | undefined
    try {
      const engine = new AuthorityEngine({ sink })
      expect(engine.submitSync(intent)).toMatchObject({ kind: 'accepted', runId })
      const ledger = new SessionLedger({ store: createAuthorityLedgerStore(sink) })
      let unreadable = true
      dispatcher = new RemoteDispatcher({
        ledger, executor: { execute },
        outbox: createOutboxGate(() => sink.handle.db),
        terminalForRun: (id) => {
          if (unreadable) throw new Error('terminal lookup temporarily unavailable')
          return authorityTerminal(sink, id)
        },
        beforeDispatch: (id) => engine.beforeDispatch({
          runId: id, cwd: userDataDir, provider: 'codex', profile: null, actor: 'user:local',
          authorizeWorkspace: (cwd) => cwd, isPeerAuthorized: () => true,
          isProviderAuthenticating: () => false, verifyTrustGate: () => false
        })
      })
      expect(dispatcher.pump()).toEqual([])
      expect(sink.getRun(runId)?.lifecycle).toBe('failed')
      expect(ledger.runState(runId)).toBe('recorded')
      expect(sink.handle.db.prepare('SELECT state, last_error FROM orch_outbox WHERE run_id = ?').get(runId))
        .toEqual({ state: 'failed', last_error: 'trust_gate_rejected' })
      if (path === 'retry') {
        unreadable = false
        await vi.advanceTimersByTimeAsync(100)
        expect(ledger.runState(runId)).toBe('failed')
        expect(dispatcher.pump()).toEqual([])
        expect(ledger.since(0).events.filter((event) => event.kind === 'run_failed'))
          .toMatchObject([{ runId, detail: 'trust_gate_rejected' }])
      }
      dispatcher.dispose()
      sink.close()
      const reopened = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
      try {
        recoverOrchestrationOnStartup({ sink: reopened, leaseOwner: 'daemon:restart' })
        const recovered = new SessionLedger({ store: createAuthorityLedgerStore(reopened) })
        expect(recovered.runState(runId)).toBe('failed')
        expect(new AuthorityEngine({ sink: reopened }).submitSync(intent)).toMatchObject({ kind: 'duplicate', runId })
        expect(reopened.listEvents().filter((event) => event.type === 'run.failed' && event.runId === runId)).toHaveLength(1)
        expect(createOutboxGate(() => reopened.handle.db).claim('daemon:restart', Date.now()).effect).toBeUndefined()
        await vi.advanceTimersByTimeAsync(500)
        expect(execute).not.toHaveBeenCalled()
      } finally {
        reopened.close()
      }
    } finally {
      dispatcher?.dispose()
      if (sink.handle.db.open) sink.close()
      vi.useRealTimers()
      rmSync(userDataDir, { recursive: true, force: true })
    }
  })

  it.each(['immediate', 'retry'] as const)('mirrors a cancellation on %s read when the event itself voided a legacy queued start', (path) => {
    const userDataDir = realpathSync(mkdtempSync(join(tmpdir(), 'scry-queued-void-')))
    const sink = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
    let dispatcher: RemoteDispatcher | undefined
    try {
      const engine = new AuthorityEngine({ sink })
      const outbox = createOutboxGate(() => sink.handle.db)
      const head = randomUUID()
      const tail = randomUUID()
      const submit = (runId: string, claimMode: 'immediate' | 'queued') => engine.submitSync({
        runId, claimMode, commandId: randomUUID(), grantScope: 'local',
        detail: JSON.stringify({ cwd: userDataDir, providerId: 'codex', conversation: { conversationId: 'parent', runId } })
      })
      expect(submit(head, 'immediate').kind).toBe('accepted')
      const claimed = outbox.claim('owner', Date.now()).effect!
      expect(authorityDispatch(sink, Date.now, head)).toEqual({ ok: true })
      expect(outbox.succeed(claimed.effectId, 'owner', Date.now())).toBe(true)
      expect(submit(tail, 'queued').kind).toBe('accepted')
      expect(sink.getRun(tail)?.lifecycle).toBe('queued')
      // Older builds gave some queued entries a pending deadline. Current submissions do not.
      sink.handle.db.prepare('UPDATE orch_outbox SET expires_at = ? WHERE run_id = ?').run(Date.now() - 1, tail)
      const ledger = new SessionLedger({ store: createAuthorityLedgerStore(sink) })
      const execute = vi.fn(async () => {})
      let unreadable = path === 'retry'
      dispatcher = new RemoteDispatcher({
        ledger, outbox, executor: { execute },
        terminalForRun: (id) => {
          if (unreadable) throw new Error('terminal temporarily unavailable')
          return authorityTerminal(sink, id)
        },
        beforeDispatch: (id) => {
          engine.recordTerminal({ runId: id, step: 'cancelled', reason: 'host_stop', evidence: ['host.stop'] })
          return { ok: false, action: 'fail', reason: 'stop_requested' }
        }
      })
      expect(dispatcher.pump()).toEqual([])
      expect(sink.handle.db.prepare('SELECT state, last_error FROM orch_outbox WHERE run_id = ?').get(tail))
        .toEqual({ state: 'voided', last_error: 'stopped_before_dispatch' })
      if (unreadable) {
        expect(ledger.runState(tail)).toBe('recorded')
        unreadable = false
        expect(dispatcher.pump()).toEqual([])
      }
      expect(ledger.runState(tail)).toBe('cancelled')
      expect(ledger.runState(head)).toBe('dispatched')
      expect(dispatcher.pump()).toEqual([])
      expect(ledger.since(0).events.filter((event) => event.kind === 'run_cancelled')).toHaveLength(1)
      expect(execute).not.toHaveBeenCalled()
    } finally {
      dispatcher?.dispose()
      sink.close()
      rmSync(userDataDir, { recursive: true, force: true })
    }
  })

  it('retries an expired cancellation left by a throwing authority after restart and stays idempotent', () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-f58-gate-'))
    const userDataDir = join(root, 'userData')
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    const realWs = realpathSync(ws)
    const now = Date.now()
    const submittedAt = now - 120_000
    const oldRun = 'run-expired-before-restart'
    const laterExpiredRun = 'run-expired-after-recovery'
    const laterFreshRun = 'run-fresh-after-recovery'
    try {
      const first = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
      const firstDispatcher = new RemoteDispatcher({
        ledger: new SessionLedger({ store: new MemoryLedgerStore() }),
        outbox: createOutboxGate(() => first.handle.db),
        executor: { execute: () => Promise.resolve() },
        beforeDispatch: () => { throw new Error('orchestration_write_indeterminate') }
      })
      try {
        submitRun(first, realWs, oldRun, submittedAt, 30_000)
        firstDispatcher.pump()
        expect(first.getRun(oldRun)?.lifecycle).toBe('recorded')
        const pending = first.handle.db
          .prepare('SELECT state, last_error FROM orch_outbox WHERE run_id = ?')
          .get(oldRun)
        expect(pending).toEqual({ state: 'pending', last_error: null })
      } finally {
        firstDispatcher.dispose()
        first.close()
      }

      const reopened = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
      let closedEarly = false
      try {
        const summary = recoverOrchestrationOnStartup({ sink: reopened, leaseOwner: 'daemon:restarted', now: now + 1 })
        expect(summary.cancelledPending).toBeGreaterThanOrEqual(1)
        expect(reopened.getRun(oldRun)?.lifecycle).toBe('cancelled')
        const cancelled = reopened.listEvents().filter((event) => event.runId === oldRun && event.type === 'run.cancelled')
        expect(cancelled).toHaveLength(1)
        expect(cancelled[0]?.payload?.reason).toBe('pending_expired')
        expect(reopened.handle.db.prepare('SELECT state FROM orch_outbox WHERE run_id = ?').get(oldRun))
          .toEqual({ state: 'voided' })

        recoverOrchestrationOnStartup({ sink: reopened, leaseOwner: 'daemon:restarted-again', now: now + 2 })
        expect(
          reopened.listEvents().filter((event) => event.runId === oldRun && event.type === 'run.cancelled')
        ).toHaveLength(1)

        const laterAt = Date.now()
        submitRun(reopened, realWs, laterExpiredRun, laterAt, 30_000)
        submitRun(reopened, realWs, laterFreshRun, laterAt, 60_000)
        reopened.close()
        closedEarly = true

        const secondRestart = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
        try {
          recoverOrchestrationOnStartup({ sink: secondRestart, leaseOwner: 'daemon:restarted-third', now: laterAt + 30_001 })
          expect(secondRestart.getRun(laterExpiredRun)?.lifecycle).toBe('cancelled')
          expect(secondRestart.getRun(laterFreshRun)?.lifecycle).toBe('recorded')
          expect(
            secondRestart.listEvents().filter((event) => event.runId === oldRun && event.type === 'run.cancelled')
          ).toHaveLength(1)
        } finally {
          secondRestart.close()
        }
      } finally {
        if (!closedEarly) reopened.close()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('recovers a cancellation whose expired row was already voided before the upgrade', () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-f58-legacy-voided-'))
    const userDataDir = join(root, 'userData')
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    const realWs = realpathSync(ws)
    const now = Date.now()
    const oldRun = 'run-expired-legacy-voided'
    try {
      const first = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
      try {
        submitRun(first, realWs, oldRun, now - 120_000, 30_000)
        first.handle.db
          .prepare("UPDATE orch_outbox SET state = 'voided', last_error = 'pending_expired', completed_at = ? WHERE run_id = ?")
          .run(now, oldRun)
        expect(first.getRun(oldRun)?.lifecycle).toBe('recorded')
      } finally {
        first.close()
      }

      const reopened = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
      try {
        recoverOrchestrationOnStartup({ sink: reopened, leaseOwner: 'daemon:restarted', now: now + 1 })
        expect(reopened.getRun(oldRun)?.lifecycle).toBe('cancelled')
        const cancelled = reopened.listEvents().filter((event) => event.runId === oldRun && event.type === 'run.cancelled')
        expect(cancelled).toHaveLength(1)
        expect(cancelled[0]?.payload?.reason).toBe('pending_expired')
      } finally {
        reopened.close()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rebuilds the dispatcher from the reopened database without cancelling a newer live run', () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-f58-rebuild-'))
    const userDataDir = join(root, 'userData')
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    const realWs = realpathSync(ws)
    const oldRun = 'run-expired-rebuild'
    const freshRun = 'run-fresh-rebuild'
    const now = Date.now()
    const submittedAt = now - 120_000
    try {
      const first = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
      const firstDispatcher = new RemoteDispatcher({
        ledger: new SessionLedger({ store: new MemoryLedgerStore() }),
        outbox: createOutboxGate(() => first.handle.db),
        executor: { execute: () => Promise.resolve() },
        beforeDispatch: () => { throw new Error('orchestration_write_indeterminate') }
      })
      try {
        submitRun(first, realWs, oldRun, submittedAt, 30_000)
        firstDispatcher.pump()
        expect(first.getRun(oldRun)?.lifecycle).toBe('recorded')
      } finally {
        firstDispatcher.dispose()
        first.close()
      }

      const reopened = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
      try {
        submitRun(reopened, realWs, freshRun, now - 1_000, 30_000)
        const executed: string[] = []
        const rebuilt = new RemoteDispatcher({
          ledger: new SessionLedger({ store: new MemoryLedgerStore() }),
          outbox: createOutboxGate(() => reopened.handle.db),
          executor: {
            execute: (input) => {
              executed.push(input.runId)
              input.accepted()
              return Promise.resolve()
            }
          },
          beforeDispatch: (runId) => authorityDispatch(reopened, () => now, runId)
        })
        try {
          expect(rebuilt.pump()).toEqual([freshRun])
          expect(reopened.getRun(oldRun)?.lifecycle).toBe('cancelled')
          expect(reopened.getRun(freshRun)?.lifecycle).toBe('dispatched')
          expect(executed).toEqual([freshRun])
        } finally {
          rebuilt.dispose()
        }
      } finally {
        reopened.close()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('cancels a reclaimed lease that is already expired with the real authority in one pump', () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-f58-reclaimed-'))
    const userDataDir = join(root, 'userData')
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    const realWs = realpathSync(ws)
    const now = Date.now()
    const runId = 'run-reclaimed-expired'
    try {
      const sink = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
      const executed: string[] = []
      const dispatcher = new RemoteDispatcher({
        ledger: new SessionLedger({ store: new MemoryLedgerStore() }),
        outbox: createOutboxGate(() => sink.handle.db),
        executor: {
          execute: (input) => {
            executed.push(input.runId)
            input.accepted()
            return Promise.resolve()
          }
        },
        beforeDispatch: (id) => authorityDispatch(sink, () => now, id)
      })
      try {
        submitRun(sink, realWs, runId, now - 120_000, 30_000)
        sink.handle.db
          .prepare(
            `UPDATE orch_outbox SET state = 'running', attempts = 1, lease_owner = 'dead-worker', claimed_at = ?
             WHERE run_id = ?`
          )
          .run(now - 120_000, runId)
        expect(sink.getRun(runId)?.lifecycle).toBe('recorded')

        expect(dispatcher.pump()).toEqual([])
        expect(executed).toEqual([])
        expect(sink.getRun(runId)?.lifecycle).toBe('cancelled')
        const cancelled = sink.listEvents().filter((event) => event.runId === runId && event.type === 'run.cancelled')
        expect(cancelled).toHaveLength(1)
        expect(cancelled[0]?.payload?.reason).toBe('pending_expired')
        expect(sink.handle.db.prepare('SELECT state, last_error FROM orch_outbox WHERE run_id = ?').get(runId))
          .toEqual({ state: 'voided', last_error: 'pending_expired' })
      } finally {
        dispatcher.dispose()
        sink.close()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('F70: exact outbox expiry boundary records pending_expired, not intent_body_unavailable', () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-f70-boundary-'))
    const userDataDir = join(root, 'userData')
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    const realWs = realpathSync(ws)
    const now = 1_700_000_000_000
    const runId = randomUUID()
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const sink = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
    const dispatcher = new RemoteDispatcher({
      ledger: new SessionLedger({ store: new MemoryLedgerStore() }),
      outbox: createOutboxGate(() => sink.handle.db),
      executor: { execute: () => Promise.resolve() },
      terminalForRun: (id) => authorityTerminal(sink, id),
      beforeDispatch: (id) => authorityDispatch(sink, () => now, id)
    })
    try {
      submitRun(sink, realWs, runId, now - 30_000, 30_000)
      expect(dispatcher.pump()).toEqual([])
      expect(sink.getRun(runId)?.lifecycle).toBe('cancelled')
      const cancelled = sink.listEvents().find((event) => event.runId === runId && event.type === 'run.cancelled')
      expect(cancelled?.payload?.reason).toBe('pending_expired')
      expect(sink.handle.db.prepare('SELECT state, last_error FROM orch_outbox WHERE run_id = ?').get(runId))
        .toEqual({ state: 'voided', last_error: 'pending_expired' })
    } finally {
      dispatcher.dispose()
      sink.close()
      vi.useRealTimers()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('F70: an expired row for an already dispatched run stays ambiguous and settles failed', () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-f70-dispatched-'))
    const userDataDir = join(root, 'userData')
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    const realWs = realpathSync(ws)
    const now = 1_700_000_000_000
    const runId = randomUUID()
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const sink = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    ledger.recordIntent({ intentId: randomUUID(), runId })
    let authorityCalls = 0
    const executed: string[] = []
    const dispatcher = new RemoteDispatcher({
      ledger,
      outbox: createOutboxGate(() => sink.handle.db),
      executor: {
        execute: (input) => {
          executed.push(input.runId)
          input.accepted()
          return Promise.resolve()
        }
      },
      terminalForRun: (id) => authorityTerminal(sink, id),
      beforeDispatch: (id) => {
        authorityCalls += 1
        return authorityDispatch(sink, () => now, id)
      }
    })
    try {
      submitRun(sink, realWs, runId, now - 120_000, 30_000)
      const run = sink.getRun(runId)!
      const engine = new AuthorityEngine({ sink, leaseOwner: 'daemon:test', pendingTtlMs: 30_000, clock: () => now - 119_000 })
      expect(engine.beforeDispatch({
        runId,
        cwd: run.cwd,
        provider: run.provider ?? 'codex',
        profile: run.profile,
        actor: run.ownerActor,
        authorizeWorkspace: (cwd) => cwd,
        isPeerAuthorized: () => true,
        isProviderAuthenticating: () => false
      })).toEqual({ ok: true })
      expect(sink.getRun(runId)?.lifecycle).toBe('dispatched')

      expect(dispatcher.pump()).toEqual([])
      expect(executed).toEqual([])
      expect(sink.getRun(runId)?.lifecycle).toBe('dispatched')
      expect(ledger.runState(runId)).toBe('recorded')
      expect(sink.listEvents().filter((event) => event.runId === runId && (event.type === 'run.cancelled' || event.type === 'run.failed')))
        .toEqual([])
      expect(sink.handle.db.prepare('SELECT state, last_error FROM orch_outbox WHERE run_id = ?').get(runId))
        .toEqual({ state: 'failed', last_error: 'illegal_transition' })
      expect(dispatcher.pump()).toEqual([])
      expect(authorityCalls).toBe(1)
    } finally {
      dispatcher.dispose()
      sink.close()
      vi.useRealTimers()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('F70: an expired row for an already failed run mirrors no fabricated cancellation', () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-f70-terminal-'))
    const userDataDir = join(root, 'userData')
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    const realWs = realpathSync(ws)
    const now = 1_700_000_000_000
    const runId = randomUUID()
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const sink = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    ledger.recordIntent({ intentId: randomUUID(), runId })
    const dispatcher = new RemoteDispatcher({
      ledger,
      outbox: createOutboxGate(() => sink.handle.db),
      executor: { execute: () => Promise.resolve() },
      terminalForRun: (id) => authorityTerminal(sink, id),
      beforeDispatch: (id) => authorityDispatch(sink, () => now, id)
    })
    try {
      submitRun(sink, realWs, runId, now - 120_000, 30_000)
      new AuthorityEngine({ sink, leaseOwner: 'daemon:test', pendingTtlMs: 30_000, clock: () => now - 119_000 })
        .recordTerminal({ runId, step: 'failed', reason: 'provider_failed', evidence: ['provider:codex'] })
      expect(sink.getRun(runId)?.lifecycle).toBe('failed')

      expect(dispatcher.pump()).toEqual([])
      expect(sink.getRun(runId)?.lifecycle).toBe('failed')
      expect(ledger.runState(runId)).toBe('recorded')
      expect(sink.listEvents().filter((event) => event.runId === runId && event.type === 'run.cancelled'))
        .toEqual([])
      expect(sink.handle.db.prepare('SELECT state, last_error FROM orch_outbox WHERE run_id = ?').get(runId))
        .toEqual({ state: 'failed', last_error: 'illegal_transition' })
    } finally {
      dispatcher.dispose()
      sink.close()
      vi.useRealTimers()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('F70: an expired row for an already cancelled run voids the row and mirrors cancellation once', () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-f70-already-cancelled-'))
    const userDataDir = join(root, 'userData')
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    const realWs = realpathSync(ws)
    const now = 1_700_000_000_000
    const runId = randomUUID()
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const sink = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    ledger.recordIntent({ intentId: randomUUID(), runId })
    const dispatcher = new RemoteDispatcher({
      ledger,
      outbox: createOutboxGate(() => sink.handle.db),
      executor: { execute: () => Promise.resolve() },
      terminalForRun: (id) => authorityTerminal(sink, id),
      beforeDispatch: (id) => authorityDispatch(sink, () => now, id)
    })
    try {
      submitRun(sink, realWs, runId, now - 120_000, 30_000)
      new AuthorityEngine({ sink, leaseOwner: 'daemon:test', pendingTtlMs: 30_000, clock: () => now - 119_000 })
        .recordTerminal({ runId, step: 'cancelled', reason: 'host_stop', evidence: ['host.stop'] })
      expect(sink.getRun(runId)?.lifecycle).toBe('cancelled')

      expect(dispatcher.pump()).toEqual([])
      expect(ledger.runState(runId)).toBe('cancelled')
      expect(sink.handle.db.prepare('SELECT state, last_error FROM orch_outbox WHERE run_id = ?').get(runId))
        .toEqual({ state: 'voided', last_error: 'pending_expired' })
      expect(sink.listEvents().filter((event) => event.runId === runId && event.type === 'run.cancelled'))
        .toHaveLength(1)
    } finally {
      dispatcher.dispose()
      sink.close()
      vi.useRealTimers()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('F70: a fresh row for a dispatched run after restart settles failed without cancelling', () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-f70-normal-dispatched-'))
    const userDataDir = join(root, 'userData')
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    const realWs = realpathSync(ws)
    const now = 1_700_000_000_000
    const runId = randomUUID()
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const first = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
    try {
      submitRun(first, realWs, runId, now - 1_000, 60_000)
      expect(authorityDispatch(first, () => now - 500, runId)).toEqual({ ok: true })
      expect(first.getRun(runId)?.lifecycle).toBe('dispatched')
    } finally {
      first.close()
    }
    const sink = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    ledger.recordIntent({ intentId: randomUUID(), runId })
    const dispatcher = new RemoteDispatcher({
      ledger,
      outbox: createOutboxGate(() => sink.handle.db),
      executor: { execute: () => Promise.resolve() },
      terminalForRun: (id) => authorityTerminal(sink, id),
      beforeDispatch: (id) => authorityDispatch(sink, () => now, id)
    })
    try {
      expect(dispatcher.pump()).toEqual([])
      expect(sink.getRun(runId)?.lifecycle).toBe('dispatched')
      expect(ledger.runState(runId)).toBe('recorded')
      expect(sink.listEvents().filter((event) => event.runId === runId && event.type === 'run.cancelled'))
        .toEqual([])
      expect(sink.handle.db.prepare('SELECT state, last_error FROM orch_outbox WHERE run_id = ?').get(runId))
        .toEqual({ state: 'failed', last_error: 'illegal_transition' })
    } finally {
      dispatcher.dispose()
      sink.close()
      vi.useRealTimers()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('F70: an expired terminal read failure stays pending in SQLite and recovers to cancellation', () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-f70-read-failure-'))
    const userDataDir = join(root, 'userData')
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    const realWs = realpathSync(ws)
    const now = 1_700_000_000_000
    const runId = randomUUID()
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const sink = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    ledger.recordIntent({ intentId: randomUUID(), runId })
    let failRead = true
    const dispatcher = new RemoteDispatcher({
      ledger,
      outbox: createOutboxGate(() => sink.handle.db),
      executor: { execute: () => Promise.resolve() },
      terminalForRun: (id) => {
        if (failRead) throw new Error('orchestration_write_indeterminate')
        return authorityTerminal(sink, id)
      },
      beforeDispatch: (id) => authorityDispatch(sink, () => now, id)
    })
    try {
      submitRun(sink, realWs, runId, now - 120_000, 30_000)
      expect(() => dispatcher.pump()).not.toThrow()
      expect(sink.getRun(runId)?.lifecycle).toBe('cancelled')
      expect(ledger.runState(runId)).toBe('recorded')
      expect(sink.handle.db.prepare('SELECT state, last_error FROM orch_outbox WHERE run_id = ?').get(runId))
        .toEqual({ state: 'pending', last_error: null })

      failRead = false
      expect(dispatcher.pump()).toEqual([])
      expect(ledger.runState(runId)).toBe('cancelled')
      expect(sink.handle.db.prepare('SELECT state, last_error FROM orch_outbox WHERE run_id = ?').get(runId))
        .toEqual({ state: 'voided', last_error: 'pending_expired' })
    } finally {
      dispatcher.dispose()
      sink.close()
      vi.useRealTimers()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('F70: recovers a legacy voided expired row without cancelling an already dispatched run', () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-f70-legacy-dispatched-'))
    const userDataDir = join(root, 'userData')
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    const realWs = realpathSync(ws)
    const now = Date.now()
    const runId = 'run-legacy-expired-dispatched'
    try {
      const first = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
      try {
        submitRun(first, realWs, runId, now - 120_000, 30_000)
        expect(authorityDispatch(first, () => now - 119_000, runId)).toEqual({ ok: true })
        expect(first.getRun(runId)?.lifecycle).toBe('dispatched')
        first.handle.db
          .prepare(
            `UPDATE orch_outbox SET state = 'voided', last_error = 'pending_expired', completed_at = ?
             WHERE run_id = ?`
          )
          .run(now, runId)
      } finally {
        first.close()
      }

      const reopened = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
      try {
        recoverOrchestrationOnStartup({ sink: reopened, leaseOwner: 'daemon:restarted', now: now + 1 })
        expect(reopened.getRun(runId)?.lifecycle).toBe('interrupted')
        expect(reopened.listEvents().filter((event) => event.runId === runId && event.type === 'run.cancelled'))
          .toEqual([])
        expect(reopened.handle.db.prepare('SELECT state, last_error FROM orch_outbox WHERE run_id = ?').get(runId))
          .toEqual({ state: 'voided', last_error: 'pending_expired' })
      } finally {
        reopened.close()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('recovers a legacy expired row voided after a lease reclaim, not only last_error pending_expired', () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-f58-legacy-lease-'))
    const userDataDir = join(root, 'userData')
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    const realWs = realpathSync(ws)
    const now = Date.now()
    const oldRun = 'run-expired-legacy-lease'
    try {
      const first = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
      try {
        submitRun(first, realWs, oldRun, now - 120_000, 30_000)
        first.handle.db
          .prepare(
            `UPDATE orch_outbox SET state = 'voided', last_error = 'lease_expired', completed_at = ?
             WHERE run_id = ?`
          )
          .run(now, oldRun)
        expect(first.getRun(oldRun)?.lifecycle).toBe('recorded')
      } finally {
        first.close()
      }

      const reopened = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
      try {
        recoverOrchestrationOnStartup({ sink: reopened, leaseOwner: 'daemon:restarted', now: now + 1 })
        expect(reopened.getRun(oldRun)?.lifecycle).toBe('cancelled')
        const cancelled = reopened.listEvents().filter((event) => event.runId === oldRun && event.type === 'run.cancelled')
        expect(cancelled).toHaveLength(1)
        expect(cancelled[0]?.payload?.reason).toBe('pending_expired')
      } finally {
        reopened.close()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
