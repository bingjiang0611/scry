import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalJson, sha256Hex } from './canonical-json'
import { EventSink } from './event-sink'
import { readSubscribedRuns } from './subscribe-active-runs'
import { SubscribeEngine } from './subscribe-engine'
import { SubscribeHub } from './subscribe-hub'
import type { OrchestrationCommand } from './orchestrator-commands'

const PEER_A = `peer:${'a'.repeat(64)}`

function submit(commandId: string, runId: string, claimMode: 'immediate' | 'queued'): OrchestrationCommand {
  const payload = {
    runId, sessionKey: 'sess-q', provider: 'claude' as const, profile: 'default',
    cwd: '/tmp/ws', promptPreview: 'queued', claimMode, leaseOwner: 'daemon-1'
  }
  return {
    type: 'run.submit', commandId, actor: PEER_A, scope: 'local', at: 1_700_000_000_000,
    payload, payloadSha256: sha256Hex(canonicalJson(payload))
  }
}

// D1: the queue is host state, so a client that only sees the "live" run list would never learn a
// turn is waiting. A queued run is live, not a finished run with a slot.
describe('D1: subscribed runs include the host queue', () => {
  it('keeps delegation instructions off device snapshots, turn previews and incremental events', async () => {
    const userData = mkdtempSync(join(tmpdir(), 'scry-subq-notice-'))
    const sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER_A], fullfsync: false })
    const hub = new SubscribeHub()
    const engine = new SubscribeEngine({
      sink, hub, hostId: 'host', authorizePeer: () => undefined,
      grantScope: peer => peer === 'local' ? 'local' : 'remote',
      remoteCwdAuthorizer: () => cwd => cwd === '/tmp/ws'
    })
    const prompt = '（委派结果通知）请按 taskId 读取并核验。ref:question:child@1'
    const enqueue = (runId: string, origin: 'agent' | 'local', delegated: boolean) => {
      const payload = {
        runId, origin, sessionKey: 'sess-q', cwd: '/tmp/ws', provider: 'claude', profile: 'default',
        promptPreview: prompt, userTextPreview: prompt, claimMode: 'queued' as const,
        ...(delegated ? { delegationRefs: ['question:child@1'], parentRunId: 'run-live' } : {})
      }
      expect(sink.execute({
        type: 'run.submit', actor: 'system', scope: origin === 'agent' ? 'system' : 'local',
        commandId: delegated ? 'agent-wake:delegation:run-live:1' : 'ordinary:' + runId,
        at: Date.now(), payload, payloadSha256: sha256Hex(canonicalJson(payload))
      }).kind).toBe('accepted')
    }
    try {
      expect(sink.execute(submit('c1', 'run-live', 'immediate')).kind).toBe('accepted')
      const session = { sessionKey: 'sess-q' }
      const { hostId, logId, seq } = await engine.subscribe('device', { views: ['activeRuns'], waitMs: 0 })
      enqueue('run-notice', 'agent', true)
      const snapshot = await engine.subscribe('device', { views: ['activeRuns', 'detail'], session, waitMs: 0 })
      if (snapshot.mode !== 'snapshot') throw new Error('expected device snapshot')
      expect(snapshot.snapshot.activeRuns?.rows.find(row => row.runId === 'run-notice')).toMatchObject({
        origin: 'agent', lifecycle: 'queued', queuePosition: 1, promptPreview: null, delegationNotice: true
      })
      expect(snapshot.snapshot.detail?.turns).toContainEqual(expect.objectContaining({ runId: 'run-notice', userTextPreview: null }))
      expect(JSON.stringify(snapshot)).not.toContain('question:child@1')
      for (const view of ['activeRuns', 'sessions', 'detail'] as const) {
        const delta = await engine.subscribe('device', { views: [view], session, waitMs: 0, known: { hostId, logId, seq } })
        if (delta.mode !== 'events') throw new Error('expected device events')
        expect(delta.events.some(event => event.runId === 'run-notice')).toBe(true)
        expect(JSON.stringify(delta)).not.toContain('question:child@1')
        if (view === 'activeRuns') expect(delta.events[0].runRow).toMatchObject({ delegationNotice: true, promptPreview: null })
      }
      enqueue('run-agent', 'agent', false)
      enqueue('run-human', 'local', false)
      for (const peer of ['local', 'device']) {
        const result = await engine.subscribe(peer, { views: ['activeRuns', 'detail'], session, waitMs: 0 })
        if (result.mode !== 'snapshot') throw new Error('expected snapshot')
        for (const runId of ['run-agent', 'run-human']) {
          expect(result.snapshot.activeRuns?.rows.find(row => row.runId === runId)?.promptPreview).toBe(prompt)
          expect(result.snapshot.detail?.turns).toContainEqual(expect.objectContaining({ runId, userTextPreview: prompt }))
        }
      }
      expect(sink.getRun('run-notice')).toMatchObject({ promptPreview: prompt, delegationRefs: ['question:child@1'], queuePosition: 1 })
    } finally {
      hub.close()
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('keeps a queued run in the live list with its position', () => {
    const userData = mkdtempSync(join(tmpdir(), 'scry-subq-'))
    const sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER_A] })
    try {
      sink.execute(submit('c1', 'run-live', 'immediate'))
      sink.execute(submit('c2', 'run-queued', 'queued'))
      const rows = readSubscribedRuns(sink, 1_700_000_000_500)
      const queued = rows.find((row) => row.runId === 'run-queued')
      expect(queued?.lifecycle).toBe('queued')
      expect(queued?.queuePosition).toBe(1)
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })
})
