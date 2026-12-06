import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuthorityEngine } from './authority-engine'
import { EventSink } from './event-sink'

const PEER_A = 'a'.repeat(64)

async function withDispatchedRun(run: (engine: AuthorityEngine, sink: EventSink, runId: string) => void): Promise<void> {
  const userData = mkdtempSync(join(tmpdir(), 'scry-a3-gap-'))
  try {
    const workspace = join(userData, 'ws')
    mkdirSync(workspace, { recursive: true })
    const cwd = realpathSync(workspace)
    const sink = EventSink.open({ userDataDir: userData, checkpointIntervalMs: 0 })
    const engine = new AuthorityEngine({ sink, leaseOwner: 'daemon:test' })
    try {
      const submitted = await engine.submitAsync({ peerCertSHA256: PEER_A, grantScope: 'remote', commandId: 'gap-intent-1', detail: JSON.stringify({ providerId: 'codex', cwd, prompt: 'go' }) })
      expect(submitted.kind).toBe('accepted')
      if (submitted.kind !== 'accepted') return
      const dispatch = engine.beforeDispatch({ runId: submitted.runId, cwd, provider: 'codex', profile: null, actor: `peer:${PEER_A}`,
        authorizeWorkspace: project => project, isPeerAuthorized: peer => peer === PEER_A, isProviderAuthenticating: () => false, verifyTrustGate: () => true })
      expect(dispatch).toEqual({ ok: true })
      run(engine, sink, submitted.runId)
    } finally {
      sink.close()
    }
  } finally {
    rmSync(userData, { recursive: true, force: true })
  }
}

const gapReasons = (sink: EventSink) => sink.listEvents()
  .filter(event => event.type === 'run.content_gap')
  .map(event => event.payload.reason)

/**
 * The daemon reports a content gap with the same `reason` field every other progress step uses.
 * Reading a second field name made `history_capture_failed` indistinguishable from a lost
 * output capture, so the retained event no longer said what the run actually failed to keep.
 */
describe('A3 content gaps keep the reason the producer reported', () => {
  it('records a history capture gap as a history capture gap', async () => {
    await withDispatchedRun((engine, sink, runId) => {
      engine.recordProgress({ runId, step: 'content_gap', commandSuffix: 'history', reason: 'history_capture_failed' })
      expect(gapReasons(sink)).toEqual(['history_capture_failed'])
    })
  })

  it('refuses a gap that cannot name what was lost instead of recording another reason', async () => {
    await withDispatchedRun((engine, sink, runId) => {
      engine.recordProgress({ runId, step: 'content_gap', commandSuffix: 'unlabelled' })
      expect(gapReasons(sink)).toEqual([])
      expect(sink.getRun(runId)?.lifecycle).toBe('dispatched')
    })
  })
})
