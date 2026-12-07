import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { SessionLedger } from './session-ledger'
import { MemoryLedgerStore, deferredExecutor, memoryOutbox } from './remote-dispatcher.fixtures'
import { RemoteDispatcher } from './remote-dispatcher'

// B1: the outbox row is the dispatch's source of the request. The ledger used to be read here too,
// which made it a second copy that could disagree — and its refusal a second fence that could strand
// a claimed row. These cases pin the row-only contract.
describe('B1: the outbox row carries the request', () => {
  // B1: the row carries the request, so a pump dispatches it without waiting for the ledger to catch
  // up. The previous rule waited for the ledger intent; that wait is what made the ledger a second
  // source of the request.
  it('B1: an outbox row is completed only after the Provider accepts it', () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const { executor, calls, gates } = deferredExecutor({ autoAccept: false })
    const runId = randomUUID()
    // The ledger may lag; the row is still dispatched, and the mirror catches up when it can.
    ledger.recordIntent({ intentId: randomUUID(), runId })
    const outbox = memoryOutbox([{ effectId: 'eff-new', runId }])
    const dispatcher = new RemoteDispatcher({ ledger, executor, outbox })

    expect(dispatcher.pump()).toEqual([runId])
    expect(outbox.settled).toEqual(['claim:eff-new'])
    expect(calls).toEqual([runId])
    gates.get(runId)!.input.accepted()
    expect(outbox.settled).toEqual(['claim:eff-new', 'succeed:eff-new'])
    // The ledger is told what happened, as a mirror.
    expect(ledger.runState(runId)).toBe('dispatched')
    dispatcher.dispose()
  })

  // B1: a row with no readable request must not fall back to a second request copy in the ledger.
  it('B1: an outbox row with no readable request fails even when the ledger has one', () => {
    const ledger = new SessionLedger({ store: new MemoryLedgerStore() })
    const { executor, calls } = deferredExecutor()
    const runId = randomUUID()
    ledger.recordIntent({ intentId: randomUUID(), runId, detail: 'ledger-only prompt' })
    const outbox = memoryOutbox([{ effectId: 'eff-bodyless', runId }])
    outbox.rows[0]!.payload = JSON.stringify({ runId })
    const dispatcher = new RemoteDispatcher({ ledger, executor, outbox })

    expect(dispatcher.pump()).toEqual([])
    expect(outbox.settled).toEqual(['claim:eff-bodyless', 'fail:eff-bodyless'])
    expect(calls).toEqual([])
    dispatcher.dispose()
  })
})

// B1: the outbox claim is the fence. The ledger is a mirror, so a refusal there can neither block a
// dispatch nor fake one; a row that cannot run is failed by name instead of being left dispatched.
describe('RemoteDispatcher: the ledger cannot veto a claimed row', () => {
  it('B1: a ledger that refuses the mirror still dispatches the claimed row once', () => {
    const lines: string[] = []
    const ledger = {
      runState: () => 'recorded',
      markDispatched: () => { throw new Error('ledger_refused') },
      intentDetail: () => undefined,
      recordedIntents: () => []
    } as unknown as SessionLedger
    const runId = randomUUID()
    const outbox = memoryOutbox([{ effectId: 'eff-queued', runId }])
    const dispatcher = new RemoteDispatcher({
      ledger,
      executor: { execute: (input) => { input.accepted(); return Promise.resolve() } },
      outbox,
      onSettled: (settledRunId, lifecycle, detail) => { lines.push(`${settledRunId}:${lifecycle}:${detail}`) }
    })

    expect(dispatcher.pump()).toEqual([runId])
    expect(outbox.settled).toEqual(['claim:eff-queued', 'succeed:eff-queued'])
    // The refusal is not turned into a terminal: the run really was dispatched.
    expect(lines).toEqual([])
  })

  it('B1: a payload the row cannot read is failed by name, never executed', () => {
    const ledger = {
      runState: () => 'recorded',
      markDispatched: () => undefined,
      intentDetail: () => undefined,
      recordedIntents: () => []
    } as unknown as SessionLedger
    const outbox = memoryOutbox([{ effectId: 'eff-broken', runId: randomUUID() }])
    outbox.rows[0]!.payload = 'not json'
    const dispatcher = new RemoteDispatcher({ ledger, executor: { execute: () => Promise.resolve() }, outbox })

    expect(dispatcher.pump()).toEqual([])
    expect(outbox.settled).toEqual(['claim:eff-broken', 'fail:eff-broken'])
    expect(outbox.rows[0]!.state).toBe('failed')
  })
})
