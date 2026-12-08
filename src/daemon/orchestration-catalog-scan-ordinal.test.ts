import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { transcriptPath } from '../main/transcript-archive'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { scopedNativeSessionKey } from '../host-runtime/orchestration/native-session-lookup'
import { createCatalogScanWork } from './orchestration-catalog-scan'

it.each(['new projection', 'v5 upgrade', 'v5 pruned'])('counts after recorded transcript history in a %s', async (mode) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-scan-ordinal-')))
  const userDataDir = join(root, 'userData')
  const homeDir = join(root, 'home')
  const cwd = join(root, 'workspace')
  const nativeSessionId = '43a699f3-f027-4e92-970e-021772d5d7b8'
  const transcript = transcriptPath(cwd, nativeSessionId, homeDir)
  mkdirSync(cwd)
  mkdirSync(dirname(transcript), { recursive: true })
  writeFileSync(transcript, JSON.stringify({
    cwd, sessionId: nativeSessionId, type: 'user', message: { role: 'user', content: '先前的消息' }
  }) + '\n')
  const open = () => EventSink.open({ userDataDir, fullfsync: false })
  let sink = open()
  try {
    const work = createCatalogScanWork({
      sink, homeDir, userDataDir, workspaces: () => [cwd],
      isActive: () => false, log: (message) => { throw new Error(message) }
    })
    const seed = {
      sessionKey: 'known-session', provider: 'claude', profile: null, cwd,
      catalog: { nativeSessionId, projectCwd: null, preview: '先前的消息', runtimeProvider: 'claude_sdk' as const }
    }
    expect(sink.execute({
      type: 'session.discover', commandId: 'seed-known', actor: 'system', scope: 'system', at: 10,
      payload: seed, payloadSha256: sha256Hex(canonicalJson(seed))
    }).kind).toBe('accepted')
    await work.scanCatalog()
    const discovered = sink.listEvents().at(-1)
    expect(discovered).toMatchObject({ type: 'session.discovered', sessionKey: 'known-session', payload: { transcript: { status: 'available' } } })
    const sessionKey = discovered!.sessionKey!
    const submit = (runId: string) => {
      const payload = {
        runId, sessionKey: null, cwd, provider: 'claude', profile: null,
        claimMode: 'immediate' as const, dispatchImmediately: true
      }
      expect(sink.execute({
        type: 'run.submit', commandId: `submit:${runId}`, actor: 'system', scope: 'system', at: 20,
        payload, payloadSha256: sha256Hex(canonicalJson(payload))
      }).kind).toBe('accepted')
    }
    const bind = (runId: string, sourceId: string) => {
      const payload = { runId, step: 'session_bound' as const, nativeSessionId: sourceId, attachNative: true as const }
      expect(sink.execute({
        type: 'run.effect_result', commandId: `bind:${runId}`, actor: 'system', scope: 'system', at: 21,
        payload, payloadSha256: sha256Hex(canonicalJson(payload))
      }).kind).toBe('accepted')
    }

    const freshId = '7bb91f84-32b0-4af7-80e9-27eb488534bd'
    const freshKey = scopedNativeSessionKey({ sessionId: freshId, provider: 'claude', profile: null, cwd })
    submit('fresh-run')
    bind('fresh-run', freshId)
    const freshTranscript = transcriptPath(cwd, freshId, homeDir)
    writeFileSync(freshTranscript, JSON.stringify({
      cwd, sessionId: freshId, type: 'user', message: { role: 'user', content: '已投影的第一轮' }
    }) + '\n')
    await work.scanCatalog()
    expect(sink.listEvents().at(-1)).toMatchObject({
      type: 'session.discovered', sessionKey: freshKey, payload: { transcript: { status: 'available' } }
    })
    expect(sink.getSession(freshKey)?.legacy).toBe(false)

    if (mode === 'v5 pruned') {
      const payload = { sessionKey, title: '保留标题' }
      expect(sink.execute({
        type: 'session.rename', commandId: 'rename', actor: 'system', scope: 'system', at: Date.now(),
        payload, payloadSha256: sha256Hex(canonicalJson(payload))
      }).kind).toBe('accepted')
      expect(sink.pruneEvents({ olderThanAt: Date.now() + 60_000 }).deletedEvents).toBeGreaterThan(0)
      expect(sink.listEvents()).not.toContainEqual(expect.objectContaining({ type: 'session.discovered', sessionKey }))
      expect(sink.listEvents()).not.toContainEqual(expect.objectContaining({ type: 'turn.began', sessionKey: freshKey }))
      expect(sink.getTurn(freshKey, 1)?.ordinalOrigin).toBe('native')
    }
    if (mode !== 'new projection') {
      const savedRevision = sink.getSession(sessionKey)?.revSeq
      sink.handle.db.prepare('UPDATE orch_p_session SET legacy = 0 WHERE session_key = ?').run(sessionKey)
      // Reconstruct a real v5 database so reopening exercises the V6–V8 migrations.
      sink.handle.db.exec(`
        DROP TABLE IF EXISTS orch_binding;
        DROP TABLE IF EXISTS orch_provider_session;
        DROP INDEX IF EXISTS idx_orch_p_run_queue;
        ALTER TABLE orch_p_run DROP COLUMN queue_position;
        ALTER TABLE orch_p_run DROP COLUMN queue_held;
        ALTER TABLE orch_p_run DROP COLUMN checkpoint_ref;
        ALTER TABLE orch_p_run DROP COLUMN rolled_back_at;
        ALTER TABLE orch_p_run DROP COLUMN content_gap_reason;
        ALTER TABLE orch_p_run DROP COLUMN queue_steer_state;
        ALTER TABLE orch_p_run DROP COLUMN queue_steer_evidence;
        DROP TABLE IF EXISTS orch_handoff_cursor;
        DROP INDEX IF EXISTS idx_orch_outbox_fifo;
        DROP INDEX IF EXISTS idx_orch_outbox_available;
        ALTER TABLE orch_p_run DROP COLUMN intent_command_id;
        ALTER TABLE orch_p_run DROP COLUMN intent_at;
        ALTER TABLE orch_p_run DROP COLUMN intent_detail_sha256;
        ALTER TABLE orch_outbox DROP COLUMN session_key;
        ALTER TABLE orch_outbox DROP COLUMN available_at;
      `)
      sink.handle.db.pragma('user_version = 5')
      sink.close()
      sink = open()
      expect(sink.getSession(sessionKey)?.revSeq).toBe(savedRevision)
    }

    expect.soft(sink.getSession(freshKey)?.legacy).toBe(false)
    submit('existing-run')
    bind('existing-run', nativeSessionId)
    expect(sink.getTurn(sessionKey, 1)).toMatchObject({ runId: 'existing-run', ordinalOrigin: 'since_import' })
    expect(sink.getSession(freshKey)?.legacy).toBe(false)
    expect(sink.getTurn(freshKey, 1)).toMatchObject({ runId: 'fresh-run', ordinalOrigin: 'native' })
    if (mode !== 'v5 pruned') expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})
