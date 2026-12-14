import { expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuthorityEngine } from './authority-engine'
import { canonicalJson, sha256Hex } from './canonical-json'
import { EventSink } from './event-sink'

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
