import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventSink } from '../../host-runtime/orchestration/event-sink'
import { bindNativeSession } from '../../host-runtime/orchestration/native-session-bindings'
import { parseRouting } from '../../main/remote/host-controller-routing'
import { storeProviderBackgroundLossNote } from '../provider-background-loss-note'
import { storeRestartBackgroundNotes, takeRestartBackgroundNote } from '../restart-background-note'
import { CONTINUE_AFTER_RESTART_PROMPT, restartNoteLocalOps } from './restart-note'

let dirs: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

function ops(input: { withNote?: boolean; pump?: () => void; conversationId?: string | null; provider?: string;
  profile?: string; permissionMode?: string | null; scope?: string; allowWorkspace?: boolean } = {}) {
  const userData = mkdtempSync(join(tmpdir(), 'scry-restart-note-'))
  dirs.push(userData)
  const sink = EventSink.open({ userDataDir: userData })
  const provider = input.provider ?? 'codex'
  const profile = input.profile ?? null
  sink.handle.db.prepare(
    `INSERT INTO orch_p_session (session_key, conversation_id, provider, profile, cwd, title, ts, catalog, rev_seq, last_run_id)
     VALUES ('s-1', ?, ?, ?, '/w', 'T', 0, NULL, 0, ?)`
  ).run(input.conversationId ?? null, provider, profile, input.conversationId ? null : 'source')
  if (!input.conversationId) {
    bindNativeSession(sink, { sessionId: 's-1', provider, profile, cwd: '/w' }, 's-1')
    sink.handle.db.prepare(
      `INSERT INTO orch_p_run (run_id, session_key, owner_actor, scope, origin, provider, profile, cwd, lifecycle,
          intent_seq, rev_seq, permission_mode)
       VALUES ('source', 's-1', 'user:local', ?, 'local', ?, ?, '/w', 'settled', 1, 1, ?)`
    ).run(input.scope ?? 'local', provider, profile, input.permissionMode === undefined ? 'default' : input.permissionMode)
  }
  if (input.withNote) {
    storeRestartBackgroundNotes(sink.handle.db, [{ sessionKey: 's-1', sourceRunId: 'source' }])
  }
  const group = restartNoteLocalOps({
    orchestrationReader: () => sink,
    runAdmission: () => ({ sink, prepareTrustGate: vi.fn() }),
    workspace: { resolveRemoteProjectDirectory: () => input.allowWorkspace === false ? '/other' : '/w' },
    ...(input.pump ? { pumpOrchestration: input.pump } : {})
  } as never) as Record<string, (value: unknown) => Promise<Record<string, unknown>>>
  return { sink, note: group['agent:restartNote']!, press: group['agent:continueAfterRestart']! }
}

const ref = { sessionId: 's-1' }

describe('agent:restartNote', () => {
  it('offers the note without consuming it', async () => {
    const { sink, note } = ops({ withNote: true })
    expect(await note(ref)).toEqual({ resolved: true, pending: true, canContinue: true })
    expect(await note(ref)).toEqual({ resolved: true, pending: true, canContinue: true })
    sink.close()
  })

  it('answers "no note" for a known session with nothing pending', async () => {
    const { sink, note } = ops()
    expect(await note(ref)).toEqual({ resolved: true, pending: false })
    sink.close()
  })

  it('keeps a replacement provider loss note for the next send without offering to start a run', async () => {
    const { sink, note, press } = ops({ withNote: true })
    try {
      const { db } = sink.handle
      expect(await note(ref)).toEqual({ resolved: true, pending: true, canContinue: true })
      db.prepare(`INSERT INTO orch_handoff_cursor (provider, profile, cwd, native_session_id, session_key, synced_through_ordinal, updated_at)
        VALUES ('codex', '', '/w', 's-1', 's-1', 1, 1)`).run()
      expect(storeProviderBackgroundLossNote(db, {
        provider: 'codex', nativeSessionId: 's-1', taskIds: ['replacement'], reason: 'idle'
      })).toBe(true)
      expect(await note(ref)).toEqual({ resolved: true, pending: true, canContinue: false })
      expect(await press(ref)).toEqual({ ok: false, reason: 'restart_source_mismatch' })
      expect(sink.listOutbox()).toHaveLength(0)
      expect(takeRestartBackgroundNote(db, 's-1')).toContain('replacement')
      expect(await note(ref)).toEqual({ resolved: true, pending: false })
    } finally { sink.close() }
  })

  it('answers unknown for a session the projection never saw', async () => {
    const { sink, note } = ops()
    expect(await note({ sessionId: 'never-seen' })).toEqual({ resolved: false, pending: false })
    sink.close()
  })
})

describe('agent:continueAfterRestart', () => {
  it('submits one agent turn with the fixed prompt, consumes the note, and pumps the dispatcher', async () => {
    let pumped = 0
    const { sink, press } = ops({ withNote: true, pump: () => { pumped += 1 } })
    const result = await press(ref)
    expect(result.ok).toBe(true)
    expect(pumped).toBe(1)
    const run = sink.getRun(String(result.runId))!
    // The session is idle, so the queue decision lifts to "run now"; the note is still what the turn
    // carries, and the pump is what turns the row into a dispatch.
    expect(run).toMatchObject({ sessionKey: 's-1', origin: 'agent', lifecycle: 'recorded' })
    expect(run.promptPreview).toBe(CONTINUE_AFTER_RESTART_PROMPT)
    // The outbox body is routing detail, not the bare prompt: dispatch parses it before starting.
    const outbox = sink.handle.db.prepare(
      "SELECT payload FROM orch_outbox WHERE run_id = ? AND kind = 'provider.run.start'"
    ).get(String(result.runId)) as { payload: string }
    const started = JSON.parse(outbox.payload) as { body: { inline: string } }
    expect(parseRouting(started.body.inline, 'local')).toMatchObject({
      providerId: 'codex', cwd: '/w', prompt: CONTINUE_AFTER_RESTART_PROMPT, resume: 's-1'
    })
    // Loop protection: the note is gone, so a second press sends nothing.
    expect(await press(ref)).toEqual({ ok: false, reason: 'no_pending_note' })
    expect(pumped).toBe(1)
    sink.close()
  })

  it('does not offer or submit a raw run for a managed conversation', async () => {
    const { sink, note, press } = ops({ withNote: true, conversationId: 's-1' })
    expect(await note(ref)).toEqual({ resolved: true, pending: false })
    expect(await press(ref)).toEqual({ ok: false, reason: 'conversation_continue_requires_send' })
    expect(sink.handle.db.prepare('SELECT 1 FROM orch_meta WHERE key = ?').get('restart_background_note:s-1')).toBeTruthy()
    expect(sink.handle.db.prepare('SELECT 1 FROM orch_p_run').get()).toBeUndefined()
    sink.close()
  })

  it('keeps the note on offer when the authority refuses the submit', async () => {
    const { sink, press, note } = ops({ withNote: true })
    vi.spyOn(sink, 'execute').mockReturnValueOnce({
      kind: 'rejected', reason: 'session_run_active', sticky: false, writeReceipt: false
    })
    expect(await press(ref)).toEqual({ ok: false, reason: 'session_run_active' })
    expect(await note(ref)).toEqual({ resolved: true, pending: true, canContinue: true })
    expect(await press(ref)).toMatchObject({ ok: true })
    sink.close()
  })

  it('does not borrow a writable reader when admission is unavailable', async () => {
    const { sink, note } = ops({ withNote: true })
    const group = restartNoteLocalOps({ orchestrationReader: () => sink } as never)
    expect(await group['agent:restartNote']!(ref)).toEqual({ resolved: true, pending: true, canContinue: false })
    expect(await group['agent:continueAfterRestart']!(ref)).toEqual({ ok: false, reason: 'orchestration_unavailable' })
    expect(await note(ref)).toEqual({ resolved: true, pending: true, canContinue: true })
    sink.close()
  })

  it('refuses an unscoped legacy note even with a more privileged recent run', async () => {
    const { sink, press, note } = ops({ permissionMode: 'full_access' })
    const old = '（宿主重启提示）旧任务 older'
    sink.handle.db.prepare('INSERT INTO orch_meta (key, value) VALUES (?, ?)').run('restart_background_note:s-1', old)
    expect(await press(ref)).toMatchObject({ ok: false, reason: 'restart_source_mismatch' })
    expect(await note(ref)).toEqual({ resolved: true, pending: true, canContinue: false })
    expect(sink.getMeta('restart_background_note:s-1')).toBe(old)
    expect(sink.listOutbox()).toHaveLength(0)
    expect(takeRestartBackgroundNote(sink.handle.db, 's-1')).toBe(old)
    expect(takeRestartBackgroundNote(sink.handle.db, 's-1')).toBeUndefined()
    sink.close()
  })

  it('does not transfer an old note to a later authorized run in the same session', async () => {
    const { sink, press, note } = ops({ withNote: true })
    sink.handle.db.exec(`INSERT INTO orch_p_run (run_id, session_key, owner_actor, scope, origin, provider, profile, cwd, lifecycle,
        intent_seq, rev_seq, permission_mode)
      VALUES ('later', 's-1', 'user:local', 'local', 'local', 'codex', NULL, '/w', 'settled', 2, 2, 'full_access');
      UPDATE orch_p_session SET last_run_id = 'later' WHERE session_key = 's-1'`)
    expect(await press(ref)).toEqual({ ok: false, reason: 'restart_source_mismatch' })
    expect(await note(ref)).toEqual({ resolved: true, pending: true, canContinue: false })
    expect(sink.listOutbox()).toHaveLength(0)
    sink.close()
  })

  it('does not infer the provider session from a stale session key after its binding disappears', async () => {
    const { sink, press, note } = ops({ withNote: true })
    sink.handle.db.prepare('UPDATE orch_binding SET is_current = 0 WHERE session_key = ?').run('s-1')
    expect(await press(ref)).toEqual({ ok: false, reason: 'restart_binding_mismatch' })
    expect(await note(ref)).toEqual({ resolved: true, pending: true, canContinue: false })
    expect(sink.listOutbox()).toHaveLength(0)
    sink.close()
  })

  it.each([
    [{ scope: 'remote' }, {}, 'restart_source_mismatch'],
    [{ allowWorkspace: false }, {}, 'workspace_not_authorized'],
    [{ permissionMode: null }, {}, 'restart_permission_unavailable'],
    [{}, { providerId: 'pi' }, 'restart_binding_mismatch'],
    [{}, { agentProfileId: 'another' }, 'restart_binding_mismatch'],
    [{}, { cwd: '/different' }, 'restart_binding_mismatch'],
    [{ provider: 'rotom', profile: 'rotom:default' }, {}, 'restart_permission_unavailable'],
    [{ provider: 'rotom', profile: 'pi:rotom', permissionMode: 'full_access' }, {}, 'restart_profile_mismatch']
  ] as const)('preserves the offer if the original session cannot be authorized (%j, %j)', async (setup, context, reason) => {
    const { sink, press, note } = ops({ withNote: true, ...setup })
    expect(await note({ ...ref, ...context })).toEqual({ resolved: true, pending: true, canContinue: false })
    expect(await press({ ...ref, ...context })).toEqual({ ok: false, reason })
    expect(await note({ ...ref, ...context })).toEqual({ resolved: true, pending: true, canContinue: false })
    expect(sink.listOutbox()).toHaveLength(0)
    sink.close()
  })

  it('requires a matching host policy and preserves the explicit Rotom profile and permission', async () => {
    const { sink, press, note } = ops({
      withNote: true, provider: 'rotom', profile: 'rotom:default', permissionMode: 'full_access'
    })
    vi.stubEnv('SCRY_REMOTE_PERMISSION_MODE', 'full_access')
    expect(await note(ref)).toEqual({ resolved: true, pending: true, canContinue: true })
    vi.stubEnv('SCRY_REMOTE_PERMISSION_MODE', 'default')
    expect(await press(ref)).toEqual({ ok: false, reason: 'restart_permission_unavailable' })
    expect(await note(ref)).toEqual({ resolved: true, pending: true, canContinue: false })
    vi.stubEnv('SCRY_REMOTE_PERMISSION_MODE', 'full_access')
    const result = await press(ref)
    expect(result.ok).toBe(true)
    expect(sink.getRun(String(result.runId))).toMatchObject({
      provider: 'rotom', profile: 'rotom:default', permissionMode: 'full_access'
    })
    const body = sink.listOutbox().find((entry) => entry.runId === result.runId)?.payload.body as { inline: string }
    expect(parseRouting(body.inline)).toMatchObject({
      providerId: 'rotom', agentProfileId: 'rotom:default', permissionMode: 'full_access', resume: 's-1'
    })
    sink.close()
  })

  it('reports a missing session instead of inventing one', async () => {
    const { sink, press } = ops({ withNote: true })
    expect(await press({ sessionId: 'never-seen' })).toEqual({ ok: false, reason: 'session_not_found' })
    sink.close()
  })
})
