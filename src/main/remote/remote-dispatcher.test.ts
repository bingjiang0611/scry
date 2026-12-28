import { describe, it, expect, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { SessionLedger, type LedgerEvent } from './session-ledger'
import { RemoteDispatcher } from './remote-dispatcher'
import { createRemoteRunBinding } from './remote-run-binding'
import { MemoryLedgerStore, deferredExecutor, memoryOutbox } from './remote-dispatcher.fixtures'

const kinds = (ledger: SessionLedger) => ledger.since(0).events.map((e) => e.kind)

describe('RemoteDispatcher', () => {
  it('dispatches a recorded intent exactly once and settles on executor success', async () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const { executor, calls, gates } = deferredExecutor()
    const dispatcher = new RemoteDispatcher({ ledger, executor })
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId })

    const started = dispatcher.pump()
    expect(started).toEqual([runId])
    expect(ledger.runState(runId)).toBe('dispatched') // durable dispatch precedes side effect
    gates.get(runId)!.input.progress('half way')
    gates.get(runId)!.resolve()
    await dispatcher.idle()

    expect(calls).toEqual([runId]) // exactly one invocation
    expect(kinds(ledger)).toEqual(['intent_recorded', 'run_dispatched', 'run_progress', 'run_settled'])
  })

  it('marks failed with the observed error, never fabricating success', async () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const { executor, gates } = deferredExecutor()
    const dispatcher = new RemoteDispatcher({ ledger, executor })
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId })
    dispatcher.pump()
    gates.get(runId)!.reject(new Error('provider exploded'))
    await dispatcher.idle()
    expect(ledger.runState(runId)).toBe('failed')
    const failed = ledger.since(0).events.find((e) => e.kind === 'run_failed')
    expect(failed?.detail).toContain('provider exploded')
  })

  it.each(['cancelled', 'interrupted'] as const)('publishes canonical %s to orchestration and keeps the v2 legacy reply', async (status) => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const start = createRemoteRunBinding({ startAppRun: async () => ({ status, recording: 'committed' }) })
    const onSettled = vi.fn()
    const dispatcher = new RemoteDispatcher({
      ledger, onSettled,
      executor: { execute: input => start({ ...input, routing: { cwd: '/w', providerId: 'codex', prompt: 'task' } }) }
    })
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId })
    expect(dispatcher.pump()).toEqual([runId])
    await dispatcher.idle()
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(runId, 'cancelled', undefined)
    expect(ledger.runState(runId)).toBe('settled')
    const events = ledger.since(0).events
    expect(events.at(-1)?.kind).toBe('run_settled')
    expect(JSON.parse(events.at(-2)?.detail ?? '')).toEqual({ event: 'settled', status })
  })

  it('records one durable evidence-gap marker when output persistence fails without failing the run', async () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const { executor, gates } = deferredExecutor()
    const dispatcher = new RemoteDispatcher({
      ledger,
      executor,
      outputSink: { append: () => { throw new Error('disk unavailable') } }
    })
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId })
    dispatcher.pump()
    gates.get(runId)!.input.output({ kind: 'output', text: 'first' })
    gates.get(runId)!.input.output({ kind: 'output', text: 'second' })
    gates.get(runId)!.resolve()
    await dispatcher.idle()

    expect(ledger.runState(runId)).toBe('settled')
    expect(ledger.since(0).events.filter((event) => event.detail === 'output_capture_failed')).toHaveLength(1)
  })

  it('invokes the executor only once under concurrent pumps', async () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const { executor, calls, gates } = deferredExecutor()
    const dispatcher = new RemoteDispatcher({ ledger, executor })
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId })
    const a = dispatcher.pump()
    const b = dispatcher.pump()
    expect(a.concat(b)).toEqual([runId]) // only one pump dispatched it
    expect(calls).toEqual([runId])
    gates.get(runId)!.resolve()
    await dispatcher.idle()
  })

  it('after a restart dispatches a recorded run but never re-runs a dispatched one', async () => {
    // Seed a persisted log: one recorded (awaiting dispatch) and one already
    // dispatched (its execution was interrupted; ambiguous, must not re-run).
    const recordedRun = randomUUID()
    const dispatchedRun = randomUUID()
    const recordedIntent = randomUUID()
    const dispatchedIntent = randomUUID()
    const log: LedgerEvent[] = [
      { seq: 1, at: 1, runId: dispatchedRun, kind: 'intent_recorded', intentId: dispatchedIntent },
      { seq: 2, at: 2, runId: dispatchedRun, kind: 'run_dispatched' },
      { seq: 3, at: 3, runId: recordedRun, kind: 'intent_recorded', intentId: recordedIntent }
    ]
    const ledger = new SessionLedger({ store: new MemoryLedgerStore(log) })
    const { executor, calls, gates } = deferredExecutor()
    const dispatcher = new RemoteDispatcher({ ledger, executor })

    const started = dispatcher.pump()
    expect(started).toEqual([recordedRun])
    expect(calls).toEqual([recordedRun]) // the interrupted dispatched run is left alone
    expect(ledger.runState(dispatchedRun)).toBe('dispatched')
    gates.get(recordedRun)!.resolve()
    await dispatcher.idle()
    expect(ledger.runState(recordedRun)).toBe('settled')
  })

  it('does not clobber a run the host cancelled during execution', async () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const { executor, gates } = deferredExecutor()
    const dispatcher = new RemoteDispatcher({ ledger, executor })
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId })
    dispatcher.pump()
    ledger.markCancelled(runId) // trusted host cancels mid-flight
    gates.get(runId)!.resolve() // executor later reports success
    await dispatcher.idle()
    expect(ledger.runState(runId)).toBe('cancelled') // settle is refused, not forced
  })
})

// B1: dispatch order and attempts come from the durable outbox, not from scanning every intent.
describe('RemoteDispatcher outbox-driven dispatch (B1)', () => {
  it('claims only the durable outbox row and settles it once dispatched', async () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const { executor, calls, gates } = deferredExecutor()
    const outbox = memoryOutbox([{ effectId: 'eff-1', runId: null }])
    const runId = randomUUID()
    outbox.rows[0]!.runId = runId
    ledger.recordIntent({ intentId: randomUUID(), runId })
    const dispatcher = new RemoteDispatcher({ ledger, executor, outbox })

    expect(dispatcher.pump()).toEqual([runId])
    expect(ledger.runState(runId)).toBe('dispatched')
    expect(outbox.settled).toEqual(['claim:eff-1', 'succeed:eff-1'])
    // A second pump cannot claim the same effect again.
    expect(dispatcher.pump()).toEqual([])
    gates.get(runId)!.resolve()
    await dispatcher.idle()
    expect(calls).toEqual([runId])
    expect(ledger.runState(runId)).toBe('settled')
  })

  it('cancels the run whose effect expired instead of dropping it silently', () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const { executor } = deferredExecutor()
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId })
    const outbox = memoryOutbox([{ effectId: 'eff-expired', runId, expiresAt: Date.now() - 1 }])
    const dispatcher = new RemoteDispatcher({ ledger, executor, outbox })

    expect(dispatcher.pump()).toEqual([])
    expect(ledger.runState(runId)).toBe('cancelled')
  })

  it('does not report an expired run cancelled before the outbox confirms it without an authority', async () => {
    vi.useFakeTimers()
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId })
    const outbox = memoryOutbox([{ effectId: 'unconfirmed-void', runId, expiresAt: Date.now() - 1 }])
    vi.spyOn(outbox, 'voidExpired').mockReturnValueOnce(false)
    const { executor, calls } = deferredExecutor()
    const dispatcher = new RemoteDispatcher({ ledger, executor, outbox })
    try {
      expect(dispatcher.pump()).toEqual([])
      expect(outbox.rows[0]?.state).toBe('pending')
      expect(ledger.runState(runId)).toBe('recorded')
      await vi.advanceTimersByTimeAsync(100)
      expect(outbox.rows[0]?.state).toBe('voided')
      expect(ledger.runState(runId)).toBe('cancelled')
      expect(dispatcher.pump()).toEqual([])
      expect(kinds(ledger)).toEqual(['intent_recorded', 'run_cancelled'])
      expect(calls).toEqual([])
    } finally {
      dispatcher.dispose()
      vi.useRealTimers()
    }
  })

  it('parks a run-start effect that has no run instead of leaking a lease', () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const { executor } = deferredExecutor()
    const outbox = memoryOutbox([{ effectId: 'eff-orpan', runId: null }])
    const dispatcher = new RemoteDispatcher({ ledger, executor, outbox })

    expect(dispatcher.pump()).toEqual([])
    expect(outbox.settled).toEqual(['claim:eff-orpan', 'fail:eff-orpan'])
  })

  it('runs a stop effect through the effect executor instead of the run executor', () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const { executor, calls } = deferredExecutor()
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId })
    const outbox = memoryOutbox([{ effectId: 'eff-stop', runId, kind: 'provider.run.stop' }])
    const executed: string[] = []
    const dispatcher = new RemoteDispatcher({
      ledger,
      executor,
      outbox,
      effectExecutor: (effect) => {
        executed.push(`${effect.kind}:${effect.runId}`)
        return 'done'
      }
    })

    expect(dispatcher.pump()).toEqual([])
    expect(executed).toEqual([`provider.run.stop:${runId}`])
    expect(calls).toEqual([])
    expect(outbox.settled).toEqual(['claim:eff-stop', 'succeed:eff-stop'])
    // The stop path never marks the run dispatched: only the worker's outcome decides that.
    expect(ledger.runState(runId)).toBe('recorded')
  })

  it('fails an effect kind with no executor so it cannot sit in the queue forever', () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const { executor } = deferredExecutor()
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId })
    const outbox = memoryOutbox([{ effectId: 'eff-write', runId, kind: 'conversation.writeback' }])
    const dispatcher = new RemoteDispatcher({ ledger, executor, outbox })

    expect(dispatcher.pump()).toEqual([])
    expect(outbox.settled).toEqual(['claim:eff-write', 'fail:eff-write'])
  })

  it('retries a stop effect whose executor asks for another pass', () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const { executor } = deferredExecutor()
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId })
    const outbox = memoryOutbox([{ effectId: 'eff-stop', runId, kind: 'provider.run.stop' }])
    const dispatcher = new RemoteDispatcher({
      ledger,
      executor,
      outbox,
      effectExecutor: () => 'retry'
    })

    dispatcher.pump()
    expect(outbox.settled).toEqual(['claim:eff-stop', 'retry:eff-stop'])
  })

  it('defers a stop effect whose executor reports a recoverable state', async () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const { executor } = deferredExecutor()
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId })
    const outbox = memoryOutbox([{ effectId: 'eff-create', runId, kind: 'session.delegate.create' }])
    const dispatcher = new RemoteDispatcher({
      ledger,
      executor,
      outbox,
      effectExecutor: () => Promise.resolve('defer' as const)
    })

    dispatcher.pump()
    await Promise.resolve()
    expect(outbox.settled).toEqual(['claim:eff-create', 'defer:eff-create'])
    expect(outbox.rows[0]).toMatchObject({ state: 'pending', attempts: 0 })
    expect(outbox.rows[0]!.availableAt).toBeGreaterThan(Date.now())
    dispatcher.dispose()
  })

  // R1: a held row used to be the permanent head of the queue, so every other session starved.
  it('R1: a held run does not stop another session from dispatching', () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const { executor, calls, gates } = deferredExecutor()
    const heldRun = randomUUID()
    const freeRun = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId: heldRun })
    ledger.recordIntent({ intentId: randomUUID(), runId: freeRun })
    const outbox = memoryOutbox([
      { effectId: 'eff-held', runId: heldRun },
      { effectId: 'eff-free', runId: freeRun }
    ])
    const dispatcher = new RemoteDispatcher({
      ledger,
      executor,
      outbox,
      beforeDispatch: (runId) =>
        runId === heldRun ? { ok: false, action: 'requeue', reason: 'queue_held', retryAfterMs: 500 } : { ok: true }
    })

    expect(dispatcher.pump()).toEqual([freeRun])
    expect(calls).toEqual([freeRun])
    // The held row was deferred once, not reclaimed in a loop for every pass.
    expect(outbox.settled.filter((entry) => entry === 'defer:eff-held')).toHaveLength(1)
    expect(outbox.settled).toContain('succeed:eff-free')
    gates.get(freeRun)!.resolve()
    dispatcher.dispose()
  })

  // R6: the claim happens before `beforeDispatch` runs, so a throw there left the row `running` under a
  // lease that no settle path knew about. The intent was never dispatched and never failed either.
  it('R6: a throwing beforeDispatch returns the row instead of leaking its lease', () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const { executor, calls } = deferredExecutor()
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId })
    const outbox = memoryOutbox([{ effectId: 'eff-boom', runId }])
    const dispatcher = new RemoteDispatcher({
      ledger,
      executor,
      outbox,
      beforeDispatch: () => { throw new Error('authority_unavailable') }
    })

    for (let attempt = 0; attempt < 6; attempt++) {
      expect(dispatcher.pump()).toEqual([])
      expect(outbox.rows[0]).toMatchObject({ state: 'pending', attempts: 0 })
      outbox.rows[0]!.availableAt = undefined
    }
    expect(outbox.settled).toEqual(Array.from({ length: 6 }, () => ['claim:eff-boom', 'defer:eff-boom']).flat())
    expect(calls).toEqual([])
    expect(ledger.runState(runId)).toBe('recorded')
    dispatcher.dispose()
  })

  // F23: a throwing authority has recorded nothing, so the ledger must not be written off on its own,
  // the row claimed in the same pass must still be deferred, and the expired cancellation must be
  // retried later until the authority records it.
  it('F23: a throwing beforeDispatch on an expired row defers the cancellation instead of escaping pump', () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const { executor, calls } = deferredExecutor()
    const expiredRun = randomUUID()
    const claimedRun = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId: expiredRun })
    ledger.recordIntent({ intentId: randomUUID(), runId: claimedRun })
    const outbox = memoryOutbox([
      { effectId: 'eff-expired-f23', runId: expiredRun, expiresAt: Date.now() - 1 },
      { effectId: 'eff-claimed-f23', runId: claimedRun }
    ])
    let failing = true
    const dispatcher = new RemoteDispatcher({
      ledger,
      executor,
      outbox,
      beforeDispatch: (runId) => {
        if (failing) throw new Error('orchestration_write_indeterminate')
        return runId === expiredRun
          ? { ok: false, action: 'fail', reason: 'pending_expired' }
          : { ok: true }
      }
    })

    expect(() => dispatcher.pump()).not.toThrow()
    // No terminal was recorded, so the ledger is not cancelled without the authority's evidence.
    expect(ledger.runState(expiredRun)).toBe('recorded')
    // The row claimed in the same pass was deferred, not left running under a lease.
    expect(outbox.settled).toEqual(['claim:eff-claimed-f23', 'defer:eff-claimed-f23'])
    expect(outbox.rows[1]).toMatchObject({ state: 'pending', attempts: 0 })
    expect(calls).toEqual([])

    failing = false
    outbox.rows[1]!.availableAt = undefined
    expect(dispatcher.pump()).toEqual([claimedRun])
    expect(ledger.runState(expiredRun)).toBe('cancelled')
    expect(outbox.rows[0]).toMatchObject({ state: 'voided' })
    expect(calls).toEqual([claimedRun])
    dispatcher.dispose()
  })

  it('F23: a throwing expired cancellation does not stop the remaining expired rows', () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const { executor } = deferredExecutor()
    const firstRun = randomUUID()
    const secondRun = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId: firstRun })
    ledger.recordIntent({ intentId: randomUUID(), runId: secondRun })
    const outbox = memoryOutbox([
      { effectId: 'eff-expired-first', runId: firstRun, expiresAt: Date.now() - 1 },
      { effectId: 'eff-expired-second', runId: secondRun, expiresAt: Date.now() - 1 }
    ])
    const dispatcher = new RemoteDispatcher({
      ledger,
      executor,
      outbox,
      beforeDispatch: (runId) => {
        if (runId === firstRun) throw new Error('authority_unavailable')
        return { ok: false, action: 'fail', reason: 'pending_expired' }
      }
    })

    expect(() => dispatcher.pump()).not.toThrow()
    expect(ledger.runState(secondRun)).toBe('cancelled')
    expect(ledger.runState(firstRun)).toBe('recorded')
    expect(outbox.rows[0]).toMatchObject({ state: 'pending' })
    expect(outbox.rows[1]).toMatchObject({ state: 'voided' })
    dispatcher.dispose()
  })

  it('F58: a throwing expired cancellation survives dispose and is retried by a rebuilt dispatcher', async () => {
    vi.useFakeTimers()
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const oldRun = randomUUID()
    const newRun = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId: oldRun })
    ledger.recordIntent({ intentId: randomUUID(), runId: newRun })
    const outbox = memoryOutbox([
      { effectId: 'eff-expired-old', runId: oldRun, expiresAt: Date.now() - 1 },
      { effectId: 'eff-fresh-new', runId: newRun }
    ])
    const first = new RemoteDispatcher({
      ledger,
      executor: deferredExecutor().executor,
      outbox,
      beforeDispatch: () => { throw new Error('orchestration_write_indeterminate') }
    })
    first.pump()
    expect(ledger.runState(oldRun)).toBe('recorded')
    expect(outbox.rows[0]).toMatchObject({ state: 'pending' })
    first.dispose()

    vi.advanceTimersByTime(100)
    const { executor, calls, gates } = deferredExecutor()
    const rebuilt = new RemoteDispatcher({
      ledger,
      executor,
      outbox,
      beforeDispatch: (runId) =>
        runId === oldRun
          ? { ok: false, action: 'fail', reason: 'pending_expired' }
          : { ok: true }
    })
    try {
      expect(rebuilt.pump()).toEqual([newRun])
      expect(ledger.runState(oldRun)).toBe('cancelled')
      expect(ledger.runState(newRun)).toBe('dispatched')
      expect(calls).toEqual([newRun])
      expect(outbox.rows[0]).toMatchObject({ state: 'voided' })
      gates.get(newRun)!.resolve()
      vi.useRealTimers()
      await rebuilt.idle()
    } finally {
      rebuilt.dispose()
      vi.useRealTimers()
    }
  })

  it('F58: retries an expired cancellation without another request once the authority recovers', async () => {
    vi.useFakeTimers()
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId })
    const outbox = memoryOutbox([{ effectId: 'eff-expired-retry', runId, expiresAt: Date.now() - 1 }])
    let failure = true
    const dispatcher = new RemoteDispatcher({
      ledger,
      executor: deferredExecutor().executor,
      outbox,
      beforeDispatch: () => {
        if (failure) throw new Error('orchestration_write_indeterminate')
        return { ok: false, action: 'fail', reason: 'pending_expired' }
      }
    })
    try {
      dispatcher.pump()
      expect(ledger.runState(runId)).toBe('recorded')
      expect(outbox.rows[0]).toMatchObject({ state: 'pending' })
      failure = false
      await vi.runOnlyPendingTimersAsync()
      expect(ledger.runState(runId)).toBe('cancelled')
      expect(outbox.rows[0]).toMatchObject({ state: 'voided' })
    } finally {
      dispatcher.dispose()
      vi.useRealTimers()
    }
  })

  it('F58: an ok gate result is not an authoritative cancellation and leaves the row pending', () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId })
    const outbox = memoryOutbox([{ effectId: 'eff-expired-ok', runId, expiresAt: Date.now() - 1 }])
    const dispatcher = new RemoteDispatcher({
      ledger,
      executor: deferredExecutor().executor,
      outbox,
      beforeDispatch: () => ({ ok: true })
    })
    try {
      expect(dispatcher.pump()).toEqual([])
      expect(ledger.runState(runId)).toBe('recorded')
      expect(outbox.rows[0]).toMatchObject({ state: 'pending' })
      expect(outbox.settled).toEqual([])
    } finally {
      dispatcher.dispose()
    }
  })

  it('F58: requeues an expired cancellation and retries without duplicating the scan in one pump', async () => {
    vi.useFakeTimers()
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const expiredRun = randomUUID()
    const firstRun = randomUUID()
    const secondRun = randomUUID()
    for (const runId of [expiredRun, firstRun, secondRun]) {
      ledger.recordIntent({ intentId: randomUUID(), runId })
    }
    const outbox = memoryOutbox([
      { effectId: 'eff-expired-requeue', runId: expiredRun, expiresAt: Date.now() - 1 },
      { effectId: 'eff-first-fresh', runId: firstRun },
      { effectId: 'eff-second-fresh', runId: secondRun }
    ])
    let expiredCalls = 0
    let allowCancellation = false
    const { executor, gates } = deferredExecutor()
    const dispatcher = new RemoteDispatcher({
      ledger,
      executor,
      outbox,
      beforeDispatch: (runId) => {
        if (runId === expiredRun) {
          expiredCalls += 1
          return allowCancellation
            ? { ok: false, action: 'fail', reason: 'pending_expired' }
            : { ok: false, action: 'requeue', reason: 'session_run_active', retryAfterMs: 50 }
        }
        return { ok: true }
      }
    })
    try {
      expect(dispatcher.pump()).toEqual([firstRun, secondRun])
      expect(expiredCalls).toBe(1)
      expect(ledger.runState(expiredRun)).toBe('recorded')
      expect(outbox.rows[0]).toMatchObject({ state: 'pending' })

      allowCancellation = true
      await vi.advanceTimersByTimeAsync(50)
      expect(expiredCalls).toBe(2)
      expect(ledger.runState(expiredRun)).toBe('cancelled')
      expect(outbox.rows[0]).toMatchObject({ state: 'voided' })
    } finally {
      for (const gate of gates.values()) gate.resolve()
      dispatcher.dispose()
      vi.useRealTimers()
    }
  })

  it('F70: an expired fail that recorded failure mirrors failed instead of cancelling', () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId })
    const outbox = memoryOutbox([{ effectId: 'eff-expired-failed', runId, expiresAt: Date.now() - 1 }])
    const dispatcher = new RemoteDispatcher({
      ledger,
      executor: deferredExecutor().executor,
      outbox,
      beforeDispatch: () => ({ ok: false, action: 'fail', reason: 'intent_body_unavailable' })
    })
    try {
      expect(dispatcher.pump()).toEqual([])
      expect(ledger.runState(runId)).toBe('failed')
      expect(kinds(ledger)).toEqual(['intent_recorded', 'run_failed'])
      expect(outbox.rows[0]).toMatchObject({ state: 'failed', lastError: 'intent_body_unavailable' })
      expect(outbox.settled).toEqual(['failExpired:eff-expired-failed'])
      expect(dispatcher.pump()).toEqual([])
    } finally {
      dispatcher.dispose()
    }
  })

  it('F70: an expired illegal_transition leaves an already dispatched run ambiguous and settles the row', () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId })
    ledger.markDispatched(runId)
    const outbox = memoryOutbox([{ effectId: 'eff-expired-dispatched', runId, expiresAt: Date.now() - 1 }])
    let calls = 0
    const dispatcher = new RemoteDispatcher({
      ledger,
      executor: deferredExecutor().executor,
      outbox,
      beforeDispatch: () => {
        calls += 1
        return { ok: false, action: 'fail', reason: 'illegal_transition' }
      }
    })
    try {
      expect(dispatcher.pump()).toEqual([])
      expect(ledger.runState(runId)).toBe('dispatched')
      expect(kinds(ledger)).toEqual(['intent_recorded', 'run_dispatched'])
      expect(outbox.rows[0]).toMatchObject({ state: 'failed', lastError: 'illegal_transition' })
      expect(dispatcher.pump()).toEqual([])
      expect(calls).toBe(1)
    } finally {
      dispatcher.dispose()
    }
  })

  it('F70: a settled expired row does not block or re-run its session successor', () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const expiredRun = randomUUID()
    const freshRun = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId: expiredRun })
    ledger.recordIntent({ intentId: randomUUID(), runId: freshRun })
    const outbox = memoryOutbox([
      { effectId: 'eff-expired-blocked', runId: expiredRun, expiresAt: Date.now() - 1 },
      { effectId: 'eff-fresh-successor', runId: freshRun }
    ])
    let expiredCalls = 0
    const { executor, gates } = deferredExecutor()
    const dispatcher = new RemoteDispatcher({
      ledger,
      executor,
      outbox,
      beforeDispatch: (runId) => {
        if (runId === expiredRun) {
          expiredCalls += 1
          return { ok: false, action: 'fail', reason: 'illegal_transition' }
        }
        return { ok: true }
      }
    })
    try {
      expect(dispatcher.pump()).toEqual([freshRun])
      expect(expiredCalls).toBe(1)
      expect(outbox.rows[0]).toMatchObject({ state: 'failed', lastError: 'illegal_transition' })
      expect(gates.has(freshRun)).toBe(true)
      expect(dispatcher.pump()).toEqual([])
      expect(expiredCalls).toBe(1)
      for (const gate of gates.values()) gate.resolve()
      return dispatcher.idle().finally(() => dispatcher.dispose())
    } catch (error) {
      dispatcher.dispose()
      throw error
    }
  })

  it('F70: mirrors an authority-confirmed cancellation even when the fail reason is not pending_expired', () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId })
    const outbox = memoryOutbox([{ effectId: 'eff-expired-delegation', runId, expiresAt: Date.now() - 1 }])
    const dispatcher = new RemoteDispatcher({
      ledger,
      executor: deferredExecutor().executor,
      outbox,
      terminalForRun: () => 'cancelled',
      beforeDispatch: () => ({ ok: false, action: 'fail', reason: 'delegation_revoked' })
    })
    try {
      expect(dispatcher.pump()).toEqual([])
      expect(ledger.runState(runId)).toBe('cancelled')
      expect(outbox.rows[0]).toMatchObject({ state: 'voided' })
    } finally {
      dispatcher.dispose()
    }
  })

  it('F70: uses an authority-confirmed failed terminal for an expired refusal', () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId })
    const outbox = memoryOutbox([{ effectId: 'eff-expired-trust', runId, expiresAt: Date.now() - 1 }])
    const dispatcher = new RemoteDispatcher({
      ledger,
      executor: deferredExecutor().executor,
      outbox,
      terminalForRun: () => 'failed',
      beforeDispatch: () => ({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
    })
    try {
      expect(dispatcher.pump()).toEqual([])
      expect(ledger.runState(runId)).toBe('failed')
      expect(outbox.rows[0]).toMatchObject({ state: 'failed', lastError: 'trust_gate_rejected' })
    } finally {
      dispatcher.dispose()
    }
  })

  it('F70: a fresh dispatch refusal mirrors a confirmed cancellation instead of failing it', () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId })
    const outbox = memoryOutbox([{ effectId: 'eff-fresh-delegation', runId }])
    const dispatcher = new RemoteDispatcher({
      ledger,
      executor: deferredExecutor().executor,
      outbox,
      terminalForRun: () => 'cancelled',
      beforeDispatch: () => ({ ok: false, action: 'fail', reason: 'delegation_revoked' })
    })
    try {
      expect(dispatcher.pump()).toEqual([])
      expect(ledger.runState(runId)).toBe('cancelled')
      expect(outbox.rows[0]).toMatchObject({ state: 'failed' })
    } finally {
      dispatcher.dispose()
    }
  })

  it.each(['failed', 'cancelled'] as const)('reconciles a %s refusal after a terminal read outage without re-admission or blocking later rows', async (terminal) => {
    vi.useFakeTimers()
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const failedRun = randomUUID()
    const nextRun = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId: failedRun })
    ledger.recordIntent({ intentId: randomUUID(), runId: nextRun })
    const outbox = memoryOutbox([
      { effectId: 'eff-fresh-read-fail', runId: failedRun },
      { effectId: 'eff-fresh-read-next', runId: nextRun }
    ])
    const { executor, gates, calls } = deferredExecutor()
    const reason = terminal === 'failed' ? 'trust_gate_rejected' : 'delegation_revoked'
    let unreadable = true
    let refusals = 0
    const dispatcher = new RemoteDispatcher({
      ledger,
      executor,
      outbox,
      terminalForRun: () => {
        if (unreadable) throw new Error('orchestration_write_indeterminate')
        return terminal
      },
      beforeDispatch: (runId) => {
        if (runId !== failedRun) return { ok: true }
        refusals += 1
        return { ok: false, action: 'fail', reason, detail: 'original refusal' }
      }
    })
    try {
      expect(() => dispatcher.pump()).not.toThrow()
      expect(ledger.runState(failedRun)).toBe('recorded')
      expect(outbox.rows[0]).toMatchObject({ state: 'failed', lastError: reason })
      expect(gates.has(nextRun)).toBe(true)
      await vi.advanceTimersByTimeAsync(100)
      expect(ledger.runState(failedRun)).toBe('recorded')
      unreadable = false
      await vi.advanceTimersByTimeAsync(500)
      expect(ledger.runState(failedRun)).toBe(terminal)
      expect(dispatcher.pump()).toEqual([])
      expect(refusals).toBe(1)
      expect(calls).toEqual([nextRun])
      const mirrored = ledger.since(0).events.filter((event) => event.runId === failedRun)
      expect(mirrored.map((event) => event.kind)).toEqual(['intent_recorded', `run_${terminal}`])
      if (terminal === 'failed') expect(mirrored.at(-1)?.detail).toBe('original refusal')
      gates.get(nextRun)!.resolve()
      vi.useRealTimers()
      await dispatcher.idle()
    } finally {
      for (const gate of gates.values()) gate.resolve()
      dispatcher.dispose()
      vi.useRealTimers()
    }
  })

  it('F70: an expired terminal read failure leaves the row pending and retries to cancellation', async () => {
    vi.useFakeTimers()
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const expiredRun = randomUUID()
    const freshRun = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId: expiredRun })
    ledger.recordIntent({ intentId: randomUUID(), runId: freshRun })
    const outbox = memoryOutbox([
      { effectId: 'eff-expired-read-fail', runId: expiredRun, expiresAt: Date.now() - 1 },
      { effectId: 'eff-fresh-read-sibling', runId: freshRun }
    ])
    let failRead = true
    const { executor, gates } = deferredExecutor()
    const dispatcher = new RemoteDispatcher({
      ledger,
      executor,
      outbox,
      terminalForRun: () => {
        if (failRead) throw new Error('orchestration_write_indeterminate')
        return 'cancelled'
      },
      beforeDispatch: (runId) => runId === expiredRun
        ? { ok: false, action: 'fail', reason: 'pending_expired' }
        : { ok: true }
    })
    try {
      expect(dispatcher.pump()).toEqual([freshRun])
      expect(outbox.rows[0]).toMatchObject({ state: 'pending' })
      expect(ledger.runState(expiredRun)).toBe('recorded')
      expect(gates.has(freshRun)).toBe(true)
      failRead = false
      await vi.advanceTimersByTimeAsync(100)
      expect(outbox.rows[0]).toMatchObject({ state: 'voided' })
      expect(ledger.runState(expiredRun)).toBe('cancelled')
      gates.get(freshRun)!.resolve()
      vi.useRealTimers()
      await dispatcher.idle()
    } finally {
      for (const gate of gates.values()) gate.resolve()
      dispatcher.dispose()
      vi.useRealTimers()
    }
  })

  it.each(['recorded', 'dispatched'] as const)('leaves a %s run unchanged when the authority has no terminal for an expired effect', (state) => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId })
    if (state === 'dispatched') ledger.markDispatched(runId)
    const outbox = memoryOutbox([{ effectId: 'eff-expired-unconfirmed', runId, expiresAt: Date.now() - 1 }])
    let calls = 0
    const dispatcher = new RemoteDispatcher({
      ledger,
      executor: deferredExecutor().executor,
      outbox,
      terminalForRun: () => undefined,
      beforeDispatch: () => {
        calls += 1
        return { ok: false, action: 'fail', reason: 'pending_expired' }
      }
    })
    try {
      expect(dispatcher.pump()).toEqual([])
      expect(ledger.runState(runId)).toBe(state)
      expect(outbox.rows[0]).toMatchObject({ state: 'failed', lastError: 'pending_expired' })
      expect(outbox.settled).toEqual(['failExpired:eff-expired-unconfirmed'])
      expect(dispatcher.pump()).toEqual([])
      expect(calls).toBe(1)
    } finally {
      dispatcher.dispose()
    }
  })

  it('never scans the in-memory intent list once a durable outbox is wired', () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const { executor } = deferredExecutor()
    const outbox = memoryOutbox([{ effectId: 'eff-1', runId: null }])
    const runId = randomUUID()
    outbox.rows[0]!.runId = runId
    ledger.recordIntent({ intentId: randomUUID(), runId })
    // B1: the dispatch path must not depend on an in-memory scan of recorded intents.
    ;(ledger as unknown as { recordedIntents: () => unknown }).recordedIntents = () => {
      throw new Error('dispatch must not read the in-memory intent list')
    }
    const dispatcher = new RemoteDispatcher({ ledger, executor, outbox })
    expect(dispatcher.pump()).toEqual([runId])
  })
})

it('keeps the original routing detail intact for successive dispatches', async () => {
  const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
  const seen: (string | undefined)[] = []
  const dispatcher = new RemoteDispatcher({
    ledger, executor: { execute: (input) => { seen.push(input.detail); return Promise.resolve() } }
  })
  const details = ['继续修测试', '/status'].map((prompt) => JSON.stringify({ providerId: 'codex', cwd: '/w', prompt }))
  for (const detail of details) {
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId, detail })
    dispatcher.pump()
    await dispatcher.idle()
    expect(ledger.runState(runId)).toBe('settled')
  }
  expect(seen).toEqual(details)
})
