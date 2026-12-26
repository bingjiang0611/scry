import { expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuthorityEngine } from './authority-engine'
import { canonicalJson, sha256Hex } from './canonical-json'
import { EventSink } from './event-sink'
import { decideRunStop } from './orchestrator-stop'
import type { OrchestrationCommand } from './orchestrator-commands'
import type { HostSteerEvidence } from '../../shared/host-queue'
import type { RunLifecycleState } from './types'

const PEER = 'a'.repeat(64)

it('G3: records a Provider completion after an accepted stop as interrupted', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'scry-orchestrator-stop-'))
  const workspace = join(userData, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const cwd = realpathSync(workspace)
  const sink = EventSink.open({
    userDataDir: userData,
    checkpointIntervalMs: 0,
    authorizedActors: [`peer:${PEER}`]
  })
  const engine = new AuthorityEngine({ sink, leaseOwner: 'daemon:test' })
  try {
    const submitted = await engine.submitAsync({
      peerCertSHA256: PEER,
      grantScope: 'remote',
      commandId: 'intent-stop-race',
      detail: JSON.stringify({ providerId: 'codex', cwd, prompt: 'stop race' })
    })
    expect(submitted.kind).toBe('accepted')
    if (submitted.kind !== 'accepted') return
    expect(engine.beforeDispatch({
      runId: submitted.runId,
      cwd,
      provider: 'codex',
      profile: null,
      actor: `peer:${PEER}`,
      authorizeWorkspace: (path) => path,
      isPeerAuthorized: (peer) => peer === PEER,
      isProviderAuthenticating: () => false,
      verifyTrustGate: () => true
    })).toEqual({ ok: true })
    const stopPayload = { runId: submitted.runId }
    expect(sink.execute({
      type: 'run.stop',
      commandId: 'cmd-stop-race',
      actor: `peer:${PEER}`,
      scope: 'local',
      at: Date.now(),
      payload: stopPayload,
      payloadSha256: sha256Hex(canonicalJson(stopPayload))
    }).kind).toBe('accepted')

    engine.recordTerminal({ runId: submitted.runId, step: 'settled', evidence: ['provider:codex'] })
    expect(sink.getRun(submitted.runId)?.lifecycle).toBe('interrupted')
  } finally {
    sink.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

function queuedSteerStopDelivery(steerOutcome: 'accepted' | 'unknown' | null): string | undefined {
  const userData = mkdtempSync(join(tmpdir(), 'scry-orchestrator-stop-steer-'))
  const sink = EventSink.open({
    userDataDir: userData,
    checkpointIntervalMs: 0,
    authorizedActors: [`peer:${PEER}`]
  })
  const exec = (type: string, commandId: string, payload: Record<string, unknown>) => {
    const result = sink.execute({
      type,
      commandId,
      actor: `peer:${PEER}`,
      scope: 'local',
      at: 1_700_000_000_000,
      payload,
      payloadSha256: sha256Hex(canonicalJson(payload))
    } as never)
    expect(result.kind).toBe('accepted')
  }
  try {
    exec('session.create', 'sess-1', { sessionKey: 'sess-1', provider: 'claude', profile: null, cwd: '/tmp/ws' })
    exec('run.submit', 'submit-live', {
      runId: 'run-live', sessionKey: 'sess-1', provider: 'claude', profile: null, cwd: '/tmp/ws',
      promptPreview: 'live turn', claimMode: 'immediate', dispatchImmediately: false, origin: 'local'
    })
    exec('run.submit', 'submit-queued', {
      runId: 'run-queued', sessionKey: 'sess-1', provider: 'claude', profile: null, cwd: '/tmp/ws',
      promptPreview: 'queued turn', claimMode: 'queued', dispatchImmediately: false, origin: 'local'
    })
    if (steerOutcome !== null) {
      exec('run.queue_steer', 'steer-1', {
        runId: 'run-queued', liveRunId: 'run-live', messageId: 'msg-1', promptDigest: 'a'.repeat(64)
      })
      exec('run.queue_steer_result', `result-${steerOutcome}`, {
        runId: 'run-queued', liveRunId: 'run-live', messageId: 'msg-1', outcome: steerOutcome,
        ...(steerOutcome === 'unknown' ? { reason: 'steer_timeout' } : {})
      })
    }
    exec('run.stop', 'remove-queued', { runId: 'run-queued', reason: 'removed_from_queue' })
    const event = sink.listEvents().find((item) => item.type === 'turn.delivery' && item.runId === 'run-queued')
    return event?.payload.delivery as string | undefined
  } finally {
    sink.close()
    rmSync(userData, { recursive: true, force: true })
  }
}

it('F26/F27: a queued stop reports an unconfirmed accepted steer as unknown instead of claiming not_sent', () => {
  expect(queuedSteerStopDelivery('accepted')).toBe('unknown')
})

it('F27: a queued stop keeps an unknown steer receipt instead of claiming not_sent', () => {
  expect(queuedSteerStopDelivery('unknown')).toBe('unknown')
})

it('F27: a queued stop with no steer attempt is still not_sent', () => {
  expect(queuedSteerStopDelivery(null)).toBe('not_sent')
})

it('F27: queued stop delivery follows the steer receipt rather than the queued lifecycle', () => {
  const cmd = {
    type: 'run.stop', commandId: 'stop-q', actor: 'system', scope: 'system', at: 1_700_000_000_000,
    payload: { runId: 'run-q', reason: 'removed_from_queue' }, payloadSha256: sha256Hex('stop-q')
  } as unknown as Extract<OrchestrationCommand, { type: 'run.stop' }>
  const delivery = (
    lifecycle: RunLifecycleState,
    queueSteerState: 'pending' | 'unknown' | null,
    queueSteerEvidence: HostSteerEvidence | null
  ): unknown => {
    const target = {
      runId: 'run-q', sessionKey: 'sess-1', cwd: '/w', provider: 'claude', profile: null,
      lifecycle, queueSteerState, queueSteerEvidence
    }
    const decision = decideRunStop(cmd, {
      getRun: () => target,
      listQueuedRuns: () => []
    } as never)
    if (decision.kind !== 'accepted') throw new Error(`unexpected stop decision: ${decision.kind}`)
    return decision.events.find((event) => event.type === 'turn.delivery')?.payload.delivery
  }
  expect(delivery('queued', 'pending', { status: 'pending_confirmation' })).toBe('unknown')
  expect(delivery('queued', 'pending', { status: 'pending' })).toBe('unknown')
  expect(delivery('queued', 'unknown', { status: 'unknown' })).toBe('unknown')
  expect(delivery('queued', null, { status: 'rejected' })).toBe('not_sent')
  expect(delivery('queued', null, null)).toBe('not_sent')
})
