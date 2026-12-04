import { expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalJson, sha256Hex } from './canonical-json'
import { EventSink } from './event-sink'
import { claimNextEffect } from './effect-outbox'
import type { OrchestrationCommand } from './orchestrator-commands'

const PEER_A = `peer:${'a'.repeat(64)}`

function submit(input: { commandId: string; runId: string; claimMode: 'immediate' | 'queued' }): OrchestrationCommand {
  const payload = {
    runId: input.runId,
    sessionKey: 'sess-d1',
    provider: 'claude' as const,
    profile: 'default',
    cwd: '/tmp/ws',
    promptPreview: 'queued turn',
    claimMode: input.claimMode,
    leaseOwner: 'daemon-1'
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

// D1: steering a queued message is one decision. The entry leaves the queue in the same transaction
// that records the steer, so it can never be dispatched afterwards — that is the difference between
// moving a message and sending it twice.
it('D1: a steered queued entry is cancelled with the steer and never dispatched', () => {
  const userData = mkdtempSync(join(tmpdir(), 'scry-d1-steer-'))
  try {
    const sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER_A] })
    try {
      expect(sink.execute(submit({ commandId: 's1', runId: 'run-live', claimMode: 'immediate' })).kind).toBe('accepted')
      expect(sink.execute(effect('s-dispatch', 'run-live', 'dispatched', 1_700_000_000_010)).kind).toBe('accepted')
      expect(sink.execute(submit({ commandId: 's2', runId: 'run-queued', claimMode: 'queued' })).kind).toBe('accepted')
      const payload = { runId: 'run-queued', liveRunId: 'run-live', messageId: 'msg-1', promptDigest: 'a'.repeat(64) }
      const steered = sink.execute({
        type: 'run.queue_steer', commandId: 's3', actor: PEER_A, scope: 'local', at: 1_700_000_000_100,
        payload, payloadSha256: sha256Hex(canonicalJson(payload))
      })
      expect(steered.kind).toBe('accepted')
      expect(sink.getRun('run-queued')?.lifecycle).toBe('cancelled')
      const events = sink.listEvents().filter((event) => event.runId === 'run-queued').map((event) => event.type)
      expect(events).toContain('run.cancelled')
      expect(events).not.toContain('run.dispatched')
      // The start effect can never come back and dispatch a run that was steered instead: the row is
      // no longer pending, so no claim can pick it up.
      const row = sink.handle.db
        .prepare("SELECT state, last_error AS reason FROM orch_outbox WHERE run_id = 'run-queued'")
        .get() as { state: string; reason: string | null }
      expect(row.state).not.toBe('pending')
      const cancelled = sink.listEvents().find((event) => event.type === 'run.cancelled' && event.runId === 'run-queued')
      expect(cancelled?.payload).toMatchObject({ reason: 'steered_to_live_run' })
      const claimed = claimNextEffect({ db: sink.handle.db, owner: 'daemon-1', now: 1_700_000_000_300 })
      expect(claimed.effect?.runId).not.toBe('run-queued')
      // The steer itself is recorded against the live run, with the message it carried.
      expect(sink.listEvents().some((event) => event.type === 'run.steer_recorded' && event.runId === 'run-live')).toBe(true)
      expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
    } finally {
      sink.close()
    }
  } finally {
    rmSync(userData, { recursive: true, force: true })
  }
})
