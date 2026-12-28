import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { canonicalJson, sha256Hex } from './canonical-json'
import { EventSink } from './event-sink'
import { readBoundNativeSession } from './provider-session-records'
import { SubscribeEngine } from './subscribe-engine'
import { SubscribeHub } from './subscribe-hub'

it('links a dispatched native run to the scoped legacy session on binding and counts from import', async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-projected-binding-'))
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  const hub = new SubscribeHub()
  try {
    const cwd = '/tmp/中文目录'
    const nativeSessionId = 'native-id'
    const sessionKey = 'scoped-legacy'
    const imported = {
      sessionKey, cwd, provider: 'codex', profile: 'work', ts: 10,
      catalog: { nativeSessionId, projectCwd: null, preview: null, runtimeProvider: 'codex_cli' as const }
    }
    expect(sink.execute({
      type: 'session.import', commandId: 'import', actor: 'system', scope: 'system', at: 10,
      payload: imported, payloadSha256: sha256Hex(canonicalJson(imported))
    }).kind).toBe('accepted')
    const submitted = {
      runId: 'execution-run', sessionKey: null, cwd, provider: 'codex', profile: 'work',
      claimMode: 'immediate' as const, dispatchImmediately: true, promptPreview: '新问题'
    }
    expect(sink.execute({
      type: 'run.submit', commandId: 'start', actor: 'system', scope: 'local', at: 11,
      payload: submitted, payloadSha256: sha256Hex(canonicalJson(submitted))
    }).kind).toBe('accepted')
    const engine = new SubscribeEngine({
      sink, hub, hostId: 'binding-host', authorizePeer: () => undefined,
      grantScope: (peer) => peer === 'app' ? 'local' : 'remote',
      remoteCwdAuthorizer: () => (granted) => granted === cwd
    })
    const view = { views: ['activeRuns' as const], waitMs: 0 }
    const { hostId, logId, seq } = await engine.subscribe('app', view)
    const appRunId = 'app-run'
    const bound = {
      runId: submitted.runId, step: 'session_bound' as const, nativeSessionId,
      attachNative: true as const, catalogRunId: appRunId
    }
    expect(sink.execute({
      type: 'run.effect_result', commandId: 'bound', actor: 'effect:native-bind', scope: 'system', at: 12,
      payload: bound, payloadSha256: sha256Hex(canonicalJson(bound))
    }).kind).toBe('accepted')

    expect(sink.getRun(submitted.runId)?.sessionKey).toBe(sessionKey)
    expect(sink.getSession(sessionKey)).toMatchObject({ legacy: true, activeRunId: submitted.runId })
    expect(sink.getTurn(sessionKey, 1)).toMatchObject({
      runId: submitted.runId, ordinalOrigin: 'since_import', userTextPreview: '新问题'
    })
    expect(sink.handle.db.prepare('SELECT app_run_id FROM orch_p_run WHERE run_id = ?').get(submitted.runId))
      .toEqual({ app_run_id: appRunId })
    const changes = { ...view, known: { hostId, logId, seq } }
    const app = await engine.subscribe('app', changes)
    const device = await engine.subscribe('device', changes)
    expect(app.mode).toBe('events')
    expect(device.mode).toBe('events')
    if (app.mode !== 'events' || device.mode !== 'events') throw new Error('expected binding events')
    expect(app.events.find((event) => event.type === 'run.session_bound')?.payload).toMatchObject({ appRunId })
    const networkBinding = device.events.find((event) => event.type === 'run.session_bound')
    expect(networkBinding?.payload).toMatchObject({ runId: submitted.runId, nativeSessionId })
    expect(networkBinding?.payload).not.toHaveProperty('appRunId')
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    hub.close()
    sink.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

it('moves a custom Pi binding to Rotom only when the session_bound run carries the verified legacy profile', () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-migrated-binding-'))
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const cwd = '/tmp/ws'
    const sessionKey = 'custom-conversation'
    const nativeSessionId = 'native-custom'
    const legacyProfile = 'pi:0123456789abcdef'
    const rotomProfile = 'rotom:0123456789abcdef'
    const imported = {
      sessionKey, cwd, provider: 'pi', profile: legacyProfile, ts: 10,
      catalog: { nativeSessionId, projectCwd: null, preview: null, runtimeProvider: 'pi_rpc' as const }
    }
    expect(sink.execute({
      type: 'session.import', commandId: 'import-custom', actor: 'system', scope: 'system', at: 10,
      payload: imported, payloadSha256: sha256Hex(canonicalJson(imported))
    }).kind).toBe('accepted')
    const submitted = {
      runId: 'run-custom', sessionKey, cwd, provider: 'rotom', profile: rotomProfile,
      claimMode: 'immediate' as const, dispatchImmediately: true, promptPreview: '继续'
    }
    expect(sink.execute({
      type: 'run.submit', commandId: 'start-custom', actor: 'system', scope: 'local', at: 11,
      payload: submitted, payloadSha256: sha256Hex(canonicalJson(submitted))
    }).kind).toBe('accepted')

    // A matching profile name without verified evidence leaves the old Pi writer in place.
    const unverified = { runId: submitted.runId, step: 'session_bound' as const, nativeSessionId, attachNative: true as const }
    expect(sink.execute({
      type: 'run.effect_result', commandId: 'bound-unverified', actor: 'effect:native-bind', scope: 'system', at: 12,
      payload: unverified, payloadSha256: sha256Hex(canonicalJson(unverified))
    }).kind).toBe('accepted')
    expect(readBoundNativeSession(sink.handle.db, sessionKey)).toMatchObject({
      provider: 'pi', profile: legacyProfile, nativeSessionId
    })

    const verified = { ...unverified, legacyRotomFrom: legacyProfile }
    expect(sink.execute({
      type: 'run.effect_result', commandId: 'bound-verified', actor: 'effect:native-bind', scope: 'system', at: 13,
      payload: verified, payloadSha256: sha256Hex(canonicalJson(verified))
    }).kind).toBe('accepted')
    const rows = sink.handle.db.prepare(
      'SELECT provider, profile, is_current FROM orch_binding WHERE session_key = ? ORDER BY created_at'
    ).all(sessionKey)
    expect(rows).toEqual([
      { provider: 'pi', profile: legacyProfile, is_current: 0 },
      { provider: 'rotom', profile: rotomProfile, is_current: 1 }
    ])
    expect(readBoundNativeSession(sink.handle.db, sessionKey)).toMatchObject({
      provider: 'rotom', profile: rotomProfile, nativeSessionId
    })
  } finally {
    sink.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})
