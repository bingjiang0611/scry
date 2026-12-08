import { expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalJson, sha256Hex } from './canonical-json'
import { EventSink } from './event-sink'
import { claimNextEffect } from './effect-outbox'
import { sessionQueueBlocksDispatch } from '../../daemon/orchestration-dispatch-queue'
import { restoreQueuedSteersAfterTerminal } from '../../daemon/orchestration-run-terminal'
import type { OrchestrationCommand } from './orchestrator-commands'

const PEER_A = `peer:${'a'.repeat(64)}`

function submit(input: { commandId: string; runId: string; claimMode: 'immediate' | 'queued' }): OrchestrationCommand {
  const payload = {
    runId: input.runId, sessionKey: 'sess-d1', provider: 'claude' as const, profile: 'default', cwd: '/tmp/ws',
    promptPreview: 'queued turn', claimMode: input.claimMode, leaseOwner: 'daemon-1'
  }
  return {
    type: 'run.submit', commandId: input.commandId, actor: PEER_A, scope: 'local', at: 1_700_000_000_000,
    payload, payloadSha256: sha256Hex(canonicalJson(payload))
  }
}

function effect(commandId: string, runId: string, step: 'settled' | 'dispatched', at: number): OrchestrationCommand {
  const payload = { runId, step }
  return {
    type: 'run.effect_result', commandId, actor: 'effect:provider.run.start', scope: 'system', at,
    payload, payloadSha256: sha256Hex(canonicalJson(payload))
  }
}

function command(input: { type: 'run.queue_steer' | 'run.queue_steer_result' | 'run.release_queue'; commandId: string; payload: Record<string, unknown>; at?: number }): OrchestrationCommand {
  return {
    type: input.type, commandId: input.commandId, actor: PEER_A, scope: 'local', at: input.at ?? 1_700_000_000_100,
    payload: input.payload, payloadSha256: sha256Hex(canonicalJson(input.payload))
  } as unknown as OrchestrationCommand
}

function liveQueue(sink: EventSink): void {
  expect(sink.execute(submit({ commandId: `live-${Math.random()}`, runId: 'run-live', claimMode: 'immediate' })).kind).toBe('accepted')
}

function withSink(body: (sink: EventSink) => void): void {
  const userData = mkdtempSync(join(tmpdir(), 'scry-d1-steer-'))
  try {
    const sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER_A] })
    try { body(sink) } finally { sink.close() }
  } finally {
    rmSync(userData, { recursive: true, force: true })
  }
}

const steer = (sink: EventSink, commandId = 'steer-1') => sink.execute(command({
  type: 'run.queue_steer', commandId,
  payload: { runId: 'run-queued', liveRunId: 'run-live', messageId: 'msg-1', promptDigest: 'a'.repeat(64) }
}))
const result = (sink: EventSink, outcome: 'accepted' | 'consumed' | 'rejected' | 'unknown', commandId = `res-${outcome}`, reason?: string) =>
  sink.execute(command({
    type: 'run.queue_steer_result',
    commandId,
    payload: { runId: 'run-queued', liveRunId: 'run-live', messageId: 'msg-1', outcome, ...(reason ? { reason } : {}) }
  }))

const stop = (sink: EventSink, runId: string, commandId = `stop-${runId}`) => sink.execute({
  type: 'run.stop', commandId, actor: PEER_A, scope: 'local', at: 1_700_000_000_150,
  payload: { runId }, payloadSha256: sha256Hex(canonicalJson({ runId }))
} as unknown as OrchestrationCommand)

/**
 * D1: steering a queued message is two host decisions, not one. Step 1 only holds the entry (and
 * refuses when the Provider cannot steer); step 2 applies the live run's own answer. A steer that is
 * refused must leave the message exactly where it was, and an unknown receipt must never dispatch it.
 */
it('D1: the first step only holds the entry and keeps it out of dispatch', () => {
  withSink((sink) => {
    liveQueue(sink)
    expect(sink.execute(submit({ commandId: 'q1', runId: 'run-queued', claimMode: 'queued' })).kind).toBe('accepted')
    expect(sink.getRun('run-queued')).toMatchObject({ lifecycle: 'queued', queuePosition: 1 })
    expect(steer(sink).kind).toBe('accepted')
    expect(sink.getRun('run-queued')).toMatchObject({ lifecycle: 'queued', queueSteerState: 'pending', queueHeld: true })
    // Held means the dispatcher defers it rather than running it behind the live run.
    expect(sessionQueueBlocksDispatch(sink, 'run-queued')).toBe(true)
    expect(sink.getRun('run-queued')?.queuePosition).toBe(1)
  })
})

it('D1: a refused steer puts the entry back in its original place and lets it run again', () => {
  withSink((sink) => {
    liveQueue(sink)
    expect(sink.execute(submit({ commandId: 'q1', runId: 'run-queued', claimMode: 'queued' })).kind).toBe('accepted')
    expect(sink.execute(submit({ commandId: 'q2', runId: 'run-other', claimMode: 'queued' })).kind).toBe('accepted')
    expect(steer(sink).kind).toBe('accepted')
    expect(sink.getRun('run-queued')).toMatchObject({ queueSteerState: 'pending', queuePosition: 1 })
    expect(result(sink, 'rejected', 'res-rejected', 'steer_unsupported').kind).toBe('accepted')
    expect(sink.getRun('run-queued')).toMatchObject({ lifecycle: 'queued', queuePosition: 1 })
    expect(sink.getRun('run-queued')?.queueSteerState ?? null).toBeNull()
    // Rejected is a receipt, not a state: the entry is dispatchable again and says why it was refused.
    expect(sink.getRun('run-queued')?.queueSteerEvidence).toEqual({ status: 'rejected', messageId: 'msg-1', message: 'steer_unsupported' })
    expect(sink.getRun('run-queued')?.queueHeld ?? false).toBe(false)
    // It is dispatchable again: nothing was cancelled and nothing was lost.
    expect(sessionQueueBlocksDispatch(sink, 'run-queued')).toBe(true)
    expect(sink.getRun('run-queued')?.lifecycle).toBe('queued')
  })
})

it('D1: an unknown receipt keeps the entry held and it is never dispatched', () => {
  withSink((sink) => {
    liveQueue(sink)
    expect(sink.execute(submit({ commandId: 'q1', runId: 'run-queued', claimMode: 'queued' })).kind).toBe('accepted')
    expect(steer(sink).kind).toBe('accepted')
    expect(sink.getRun('run-queued')?.queueSteerEvidence).toMatchObject({ status: 'pending', messageId: 'msg-1' })
    expect(result(sink, 'unknown', 'res-unknown', 'steer_timeout').kind).toBe('accepted')
    expect(sink.getRun('run-queued')).toMatchObject({ lifecycle: 'queued', queueSteerState: 'unknown', queueHeld: true })
    // The receipt is the host's: the panel repeats its reason instead of keeping one of its own.
    expect(sink.getRun('run-queued')?.queueSteerEvidence).toEqual({ status: 'unknown', messageId: 'msg-1', message: 'steer_timeout' })
    expect(sessionQueueBlocksDispatch(sink, 'run-queued')).toBe(true)
    expect(sink.getRun('run-queued')?.lifecycle).not.toBe('dispatched')
    // Only the user can move it: releasing it with clearSteer puts it back in the queue.
    expect(sink.execute(command({
      type: 'run.release_queue', commandId: 'release-1', payload: { runId: 'run-queued', clearSteer: true }
    })).kind).toBe('accepted')
    expect(sink.getRun('run-queued')?.queueSteerState ?? null).toBeNull()
    expect(sink.getRun('run-queued')?.lifecycle).toBe('queued')
  })
})

it('G2: native acceptance keeps the entry pending until the Provider records it', () => {
  withSink((sink) => {
    liveQueue(sink)
    expect(sink.execute(submit({ commandId: 'q1', runId: 'run-queued', claimMode: 'queued' })).kind).toBe('accepted')
    expect(steer(sink).kind).toBe('accepted')
    expect(result(sink, 'accepted').kind).toBe('accepted')
    expect(sink.getRun('run-queued')).toMatchObject({ lifecycle: 'queued', queueSteerState: 'pending', queueHeld: true, queuePosition: 1 })
    expect(result(sink, 'consumed').kind).toBe('accepted')
    expect(sink.getRun('run-queued')?.lifecycle).toBe('cancelled')
    const cancelled = sink.listEvents().find((event) => event.type === 'run.cancelled' && event.runId === 'run-queued')
    expect(cancelled?.payload).toMatchObject({ reason: 'steered_to_live_run' })
    const row = sink.handle.db
      .prepare("SELECT state FROM orch_outbox WHERE run_id = 'run-queued'")
      .get() as { state: string }
    expect(row.state).not.toBe('pending')
    expect(claimNextEffect({ db: sink.handle.db, owner: 'daemon-1', now: 1_700_000_000_300 }).effect?.runId)
      .not.toBe('run-queued')
    expect(sink.listEvents().filter((event) => event.type === 'run.cancelled' && event.runId === 'run-queued')).toHaveLength(1)
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  })
})

it('G2: a steer not recorded before the live run ends returns to its original slot once', () => {
  withSink((sink) => {
    liveQueue(sink)
    expect(sink.execute(submit({ commandId: 'q1', runId: 'run-queued', claimMode: 'queued' })).kind).toBe('accepted')
    expect(steer(sink).kind).toBe('accepted')
    expect(result(sink, 'accepted').kind).toBe('accepted')
    expect(restoreQueuedSteersAfterTerminal(sink, 'run-live', 20)).toBe(1)
    expect(sink.getRun('run-queued')).toMatchObject({ lifecycle: 'queued', queuePosition: 1 })
    expect(sink.getRun('run-queued')?.queueHeld ?? false).toBe(false)
    expect(sink.getRun('run-queued')?.queueSteerState ?? null).toBeNull()
    expect(restoreQueuedSteersAfterTerminal(sink, 'run-live', 21)).toBe(0)
  })
})

it('D1: a steer for a run that is not queued changes nothing', () => {
  withSink((sink) => {
    liveQueue(sink)
    expect(sink.execute(submit({ commandId: 'q1', runId: 'run-queued', claimMode: 'queued' })).kind).toBe('accepted')
    expect(sink.execute(effect('dispatch-queued', 'run-queued', 'dispatched', 1_700_000_000_200)).kind).toBe('accepted')
    const rejected = steer(sink, 'steer-late')
    expect(rejected.kind).toBe('rejected')
    expect(sink.getRun('run-queued')?.lifecycle).toBe('dispatched')
    expect(sink.getRun('run-queued')?.queueSteerState ?? null).toBeNull()
  })
})
/**
 * D1: stopping the session is not the user deleting a message. The live run's stop holds the queue,
 * and an unresolved receipt keeps both its payload and the host's reason. Only a stop that names
 * that entry is the user's own delete — that one must be allowed, or the row would be a dead end.
 */
it('D1: stopping the live run keeps the unknown-receipt entry and its evidence', () => {
  withSink((sink) => {
    liveQueue(sink)
    expect(sink.execute(submit({ commandId: 'q1', runId: 'run-queued', claimMode: 'queued' })).kind).toBe('accepted')
    expect(steer(sink).kind).toBe('accepted')
    expect(result(sink, 'unknown', 'res-unknown', 'steer_timeout').kind).toBe('accepted')
    expect(stop(sink, 'run-live').kind).toBe('accepted')
    expect(restoreQueuedSteersAfterTerminal(sink, 'run-live', 20)).toBe(0)
    const row = sink.getRun('run-queued')
    expect(row).toMatchObject({ lifecycle: 'queued', queueSteerState: 'unknown', queueHeld: true })
    expect(row?.queueSteerEvidence).toEqual({ status: 'unknown', messageId: 'msg-1', message: 'steer_timeout' })
    // Nothing was dispatched behind the stop, and the entry is still there to be dealt with.
    expect(sessionQueueBlocksDispatch(sink, 'run-queued')).toBe(true)
    expect(sink.listEvents().filter((event) => event.type === 'run.cancelled' && event.runId === 'run-queued')).toHaveLength(0)
  })
})

it('D1: the user deleting that same entry is allowed', () => {
  withSink((sink) => {
    liveQueue(sink)
    expect(sink.execute(submit({ commandId: 'q1', runId: 'run-queued', claimMode: 'queued' })).kind).toBe('accepted')
    expect(steer(sink).kind).toBe('accepted')
    expect(result(sink, 'unknown', 'res-unknown', 'steer_timeout').kind).toBe('accepted')
    // The panel's delete is the existing stop command scoped to that queued entry (R11).
    expect(stop(sink, 'run-queued').kind).toBe('accepted')
    expect(sink.getRun('run-queued')?.lifecycle).toBe('cancelled')
    const cancelled = sink.listEvents().find((event) => event.type === 'run.cancelled' && event.runId === 'run-queued')
    expect(cancelled?.payload).toMatchObject({ reason: 'stop_requested' })
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  })
})

it('D1: an entry behind a held one waits for it instead of dispatching past it', () => {
  withSink((sink) => {
    liveQueue(sink)
    expect(sink.execute(submit({ commandId: 'q1', runId: 'run-queued', claimMode: 'queued' })).kind).toBe('accepted')
    expect(sink.execute(submit({ commandId: 'q2', runId: 'run-behind', claimMode: 'queued' })).kind).toBe('accepted')
    expect(steer(sink).kind).toBe('accepted')
    expect(result(sink, 'unknown', 'res-unknown', 'steer_timeout').kind).toBe('accepted')
    expect(stop(sink, 'run-live').kind).toBe('accepted')
    // The queue is one order: the entry behind an unresolved receipt keeps waiting with it.
    expect(sessionQueueBlocksDispatch(sink, 'run-behind')).toBe(true)
    expect(sink.getRun('run-behind')?.lifecycle).toBe('queued')
  })
})
