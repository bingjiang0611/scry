import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventSink } from '../../host-runtime/orchestration/event-sink'
import { canonicalJson, sha256Hex } from '../../host-runtime/orchestration/canonical-json'
import { LOCAL_USER_ACTOR } from '../../host-runtime/orchestration/types'
import { hostQueueLocalOps, queueEditLocalOps, queueReleaseLocalOps } from './host-queue'

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

function op() {
  const userData = mkdtempSync(join(tmpdir(), 'scry-host-queue-'))
  dirs.push(userData)
  const sink = EventSink.open({ userDataDir: userData })
  return { sink, channel: hostQueueLocalOps({ orchestrationReader: () => sink } as never)['agent:hostQueue'] }
}

function insertSession(sink: EventSink, input: { sessionKey: string; nativeSessionId?: string; provider?: string; cwd?: string }) {
  sink.handle.db.prepare(
    `INSERT INTO orch_p_session (session_key, conversation_id, provider, profile, cwd, title, ts, catalog, rev_seq)
     VALUES (?, NULL, ?, NULL, ?, '', 0, ?, 0)`
  ).run(input.sessionKey, input.provider ?? 'codex', input.cwd ?? '/w',
    input.nativeSessionId === undefined ? null : JSON.stringify({ nativeSessionId: input.nativeSessionId }))
}

function insertRun(sink: EventSink, input: {
  runId: string
  sessionKey: string
  lifecycle: string
  position: number | null
  held?: number
  seq: number
  prompt?: string
  origin?: string
  steerState?: string
  steerEvidence?: string
  intentCommandId?: string | null
  delegationRefs?: string[]
  body?: string
}) {
  sink.handle.db.prepare(
    `INSERT INTO orch_p_run (run_id, session_key, owner_actor, scope, provider, profile, cwd, origin,
       prompt_preview, lifecycle, stop_state, output_seq, intent_seq, body, rev_seq, queue_position, queue_held,
       queue_steer_state, queue_steer_evidence, intent_command_id, delegation_refs)
     VALUES (?, ?, 'system', 'system', 'codex', NULL, '/w', ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(input.runId, input.sessionKey, input.origin ?? 'user', input.prompt ?? null, input.lifecycle, input.seq,
    input.body ?? '{}', input.seq, input.position, input.held ?? 0, input.steerState ?? null, input.steerEvidence ?? null,
    input.intentCommandId ?? null, input.delegationRefs ? JSON.stringify(input.delegationRefs) : null)
}

// D1: the App knows a session by its native id, provider and cwd; the projection keys rows by
// `native:<digest>`. The op resolves one to the other and answers in dispatch order.
describe('agent:hostQueue', () => {
  it('resolves a native identity to the projection key and answers in dispatch order', async () => {
    const { sink, channel } = op()
    try {
      insertSession(sink, { sessionKey: 'native:abc', nativeSessionId: 'sess-1', cwd: '/w' })
      insertRun(sink, { runId: 'second', sessionKey: 'native:abc', lifecycle: 'queued', position: 2, seq: 2, prompt: '第二条' })
      insertRun(sink, { runId: 'first', sessionKey: 'native:abc', lifecycle: 'queued', position: 1, seq: 1, prompt: '第一条', held: 1 })
      insertRun(sink, { runId: 'running', sessionKey: 'native:abc', lifecycle: 'dispatched', position: null, seq: 3 })
      const answer = await channel({ sessionId: 'sess-1', providerId: 'codex', cwd: '/w' }) as { resolved: boolean; entries: { runId: string; position: number; held: boolean; promptPreview: string | null }[] }
      expect(answer.resolved).toBe(true)
      const entries = answer.entries
      expect(entries.map((entry) => entry.runId)).toEqual(['first', 'second'])
      expect(entries[0]).toMatchObject({ position: 1, held: true, promptPreview: '第一条' })
      expect(entries[1].held).toBe(false)
    } finally {
      sink.close()
    }
  })

  it('repeats the host steer receipt for an entry, and stays quiet about a malformed one', async () => {
    const { sink, channel } = op()
    try {
      insertSession(sink, { sessionKey: 'native:abc', nativeSessionId: 'sess-1', cwd: '/w' })
      insertRun(sink, { runId: 'unknown', sessionKey: 'native:abc', lifecycle: 'queued', position: 1, seq: 1,
        steerState: 'unknown', held: 1,
        steerEvidence: JSON.stringify({ status: 'unknown', messageId: 'unknown', message: 'steer_timeout' }) })
      insertRun(sink, { runId: 'broken', sessionKey: 'native:abc', lifecycle: 'queued', position: 2, seq: 2,
        steerEvidence: 'not json' })
      const answer = await channel({ sessionId: 'sess-1', providerId: 'codex', cwd: '/w' }) as {
        entries: { runId: string; steerState: string | null; steerEvidence: unknown }[]
      }
      expect(answer.entries[0]).toMatchObject({ runId: 'unknown', steerState: 'unknown' })
      expect(answer.entries[0].steerEvidence).toEqual({ status: 'unknown', messageId: 'unknown', message: 'steer_timeout' })
      expect(answer.entries[1]).toMatchObject({ runId: 'broken', steerEvidence: null })
    } finally {
      sink.close()
    }
  })

  it('says unresolved when the projection has never seen the session', async () => {
    const { sink, channel } = op()
    try {
      expect(await channel({ sessionId: 'unseen', providerId: 'codex', cwd: '/w' })).toEqual({ resolved: false, entries: [] })
    } finally {
      sink.close()
    }
  })

  it('answers a resolved empty queue for a known session with nothing waiting', async () => {
    const { sink, channel } = op()
    try {
      insertSession(sink, { sessionKey: 'native:abc', nativeSessionId: 'sess-1', cwd: '/w' })
      expect(await channel({ sessionId: 'sess-1', providerId: 'codex', cwd: '/w' })).toEqual({ resolved: true, entries: [] })
    } finally {
      sink.close()
    }
  })

  it('refuses a request without a session id, a bad cwd, or no projection', async () => {
    const { sink, channel } = op()
    try {
      await expect(channel({})).rejects.toThrow('invalid_session_id')
      await expect(channel({ sessionId: 's', cwd: '/w\0/x' })).rejects.toThrow('invalid_cwd')
      await expect(channel({ sessionId: 's', providerId: 7 })).rejects.toThrow('invalid_provider_id')
    } finally {
      sink.close()
    }
    const withoutReader = hostQueueLocalOps({} as never)['agent:hostQueue']
    await expect(withoutReader({ sessionId: 's' })).rejects.toThrow('orchestration_unavailable')
  })
})

// B3 (review): releasing is a write with a receipt, so the op must reject a bad id before touching the
// authority and report a refusal instead of pretending the queue moved.
function releaseOps(run: (command: unknown) => { kind: string; reason?: string }) {
  return queueReleaseLocalOps({ orchestrationReader: () => ({ execute: run }) } as never) as Record<
    string,
    (input: unknown) => Promise<unknown>
  >
}

describe('agent:releaseQueuedRun', () => {
  it('rejects a malformed run id before reaching the authority', async () => {
    let called = 0
    const ops = releaseOps(() => { called += 1; return { kind: 'accepted' } })
    await expect(ops['agent:releaseQueuedRun']({ runId: '../etc/passwd' })).rejects.toThrow('invalid_run_id')
    await expect(ops['agent:releaseQueuedRun']({})).rejects.toThrow('invalid_run_id')
    expect(called).toBe(0)
  })

  it('reports the authority refusal and does not claim success', async () => {
    const ops = releaseOps(() => ({ kind: 'rejected', reason: 'illegal_transition' }))
    expect(await ops['agent:releaseQueuedRun']({ runId: 'run-1' })).toEqual({ ok: false, reason: 'illegal_transition' })
  })

  it('accepts one release and passes only the run id', async () => {
    const seen: unknown[] = []
    const ops = releaseOps((command) => { seen.push(command); return { kind: 'accepted' } })
    expect(await ops['agent:releaseQueuedRun']({ runId: 'run-1', reason: 'user' })).toEqual({ ok: true })
    expect(seen[0]).toMatchObject({ type: 'run.release_queue', payload: { runId: 'run-1', reason: 'user' } })
  })
})

// B3 follow-up (review): the release must work against the real authority, not just a fake execute.
// The first version submitted the command as actor 'user', which the P4 authority refuses as
// `device_not_authorized`, so every release failed while the hold kept the queue stopped.
describe('agent:releaseQueuedRun against the real authority', () => {
  function releaseOp() {
    const userData = mkdtempSync(join(tmpdir(), 'scry-release-'))
    dirs.push(userData)
    const sink = EventSink.open({ userDataDir: userData })
    const ops = queueReleaseLocalOps({ orchestrationReader: () => sink } as never) as Record<
      string,
      (input: unknown) => Promise<{ ok: boolean; reason?: string }>
    >
    return { sink, release: ops['agent:releaseQueuedRun'] }
  }

  it('releases a held queued run and refuses a second release', async () => {
    const { sink, release } = releaseOp()
    insertSession(sink, { sessionKey: 's-1' })
    insertRun(sink, { runId: 'run-head', sessionKey: 's-1', lifecycle: 'dispatched', position: null, seq: 1 })
    insertRun(sink, { runId: 'run-held', sessionKey: 's-1', lifecycle: 'queued', position: 1, held: 1, seq: 2 })

    expect(await release({ runId: 'run-held' })).toEqual({ ok: true })
    expect(sink.getRun('run-held')?.queueHeld ?? false).toBe(false)
    // Nothing left to release: the authority refuses instead of clearing flags again.
    expect(await release({ runId: 'run-held' })).toEqual({ ok: false, reason: 'invalid_target' })
    sink.close()
  })

  it('releases from the bare run id the App actually sends', async () => {
    const { sink, release } = releaseOp()
    insertSession(sink, { sessionKey: 's-1' })
    insertRun(sink, { runId: 'run-held', sessionKey: 's-1', lifecycle: 'queued', position: 1, held: 1, seq: 1 })

    expect(await release('run-held')).toEqual({ ok: true })
    expect(sink.getRun('run-held')?.queueHeld ?? false).toBe(false)
    sink.close()
  })
})

// D1: the panel's delete is the host's write, not the device stop path. That path only knows ledger
// runs, so a queued entry came back as "not running" and stayed in the queue with everything behind it.
describe('agent:removeQueuedRun against the real authority', () => {
  function removeOp() {
    const userData = mkdtempSync(join(tmpdir(), 'scry-queue-remove-'))
    dirs.push(userData)
    const sink = EventSink.open({ userDataDir: userData })
    const ops = queueReleaseLocalOps({ orchestrationReader: () => sink } as never) as Record<
      string,
      (input: unknown) => Promise<{ ok: boolean; reason?: string }>
    >
    return { sink, remove: ops['agent:removeQueuedRun'] }
  }

  it('cancels an entry whose receipt is unknown, which is exactly what the user asked to delete', async () => {
    const { sink, remove } = removeOp()
    insertSession(sink, { sessionKey: 's-1' })
    insertRun(sink, { runId: 'run-head', sessionKey: 's-1', lifecycle: 'cancelled', position: null, seq: 1 })
    insertRun(sink, { runId: 'run-unknown', sessionKey: 's-1', lifecycle: 'queued', position: 1, held: 1, seq: 2, steerState: 'unknown' })

    expect(await remove({ runId: 'run-unknown' })).toEqual({ ok: true })
    expect(sink.getRun('run-unknown')?.lifecycle).toBe('cancelled')
    // G3: a second delete is terminal idempotence, not another state change.
    const afterFirstDelete = sink.listEvents().length
    expect(await remove({ runId: 'run-unknown' })).toEqual({ ok: true })
    expect(sink.listEvents()).toHaveLength(afterFirstDelete)
    sink.close()
  })

  it('refuses an id it cannot have issued', async () => {
    const { sink, remove } = removeOp()
    await expect(remove({ runId: 'bad id' })).rejects.toThrow('invalid_run_id')
    sink.close()
  })

  // The daemon gate forwards the renderer's own arguments, so the App's delete arrives as the id
  // itself. Reading only `{ runId }` answered `invalid_run_id` and the entry stayed in the queue.
  it('accepts the bare run id the App actually sends', async () => {
    const { sink, remove } = removeOp()
    insertSession(sink, { sessionKey: 's-1' })
    insertRun(sink, { runId: 'run-bare', sessionKey: 's-1', lifecycle: 'queued', position: 1, held: 1, seq: 1 })

    expect(await remove('run-bare')).toEqual({ ok: true })
    expect(sink.getRun('run-bare')?.lifecycle).toBe('cancelled')
    sink.close()
  })
})

describe('agent:editQueuedRun against the real authority', () => {
  function editOp() {
    const userData = mkdtempSync(join(tmpdir(), 'scry-queue-edit-'))
    dirs.push(userData)
    const sink = EventSink.open({ userDataDir: userData })
    const ops = queueEditLocalOps({ orchestrationReader: () => sink } as never) as Record<
      string,
      (input: unknown) => Promise<{ ok: boolean; reason?: string }>
    >
    return { sink, edit: ops['agent:editQueuedRun'] }
  }

  function submit(sink: EventSink, detail: string) {
    sink.authorizeActor(LOCAL_USER_ACTOR)
    for (const runId of ['live', 'queued']) {
      const payload = {
        runId, sessionKey: 'editable', provider: 'rotom', profile: 'rotom:default', cwd: '/w',
        permissionMode: 'full_access' as const, claimMode: runId === 'live' ? 'immediate' as const : 'queued' as const,
        body: sink.bodyStore.prepareBody(detail)
      }
      expect(sink.execute({
        type: 'run.submit', actor: LOCAL_USER_ACTOR, scope: 'local', commandId: `submit-${runId}`, at: 1,
        payload, payloadSha256: sha256Hex(canonicalJson(payload))
      }).kind).toBe('accepted')
    }
  }

  it('edits the authoritative route, including a second save and JSON-shaped user text', async () => {
    const { sink, edit } = editOp()
    try {
      const route = {
        providerId: 'rotom', agentProfileId: 'rotom:default', cwd: '/w', prompt: 'old',
        permissionMode: 'full_access', modelId: 'my-model', modelProviderId: 'upstream', effort: 'medium',
        resume: 'native-id', attachments: [{ kind: 'text', name: 'example.txt', dataBase64: 'eA==', size: 1, mimeType: 'text/plain' }]
      }
      submit(sink, JSON.stringify(route))
      const forged = JSON.stringify({ providerId: 'claude', cwd: '/elsewhere', prompt: 'not a route', permissionMode: 'default' })
      expect(sink.getSession('editable')?.conversationId).toBeNull()
      for (const prompt of ['/help', forged, '第二次'.repeat(7_000)]) {
        expect(await edit({ runId: 'queued', prompt, delegationRefs: ['result:fake@1'], origin: 'agent' })).toEqual({ ok: true })
        const row = sink.handle.db.prepare("SELECT payload FROM orch_outbox WHERE run_id='queued' AND kind='provider.run.start'")
          .get() as { payload: string }
        const body = JSON.parse(row.payload).body
        expect(JSON.parse(sink.bodyStore.readBody(body).toString('utf8'))).toEqual({ ...route, prompt })
        expect(sink.getRun('queued')).toMatchObject({ origin: 'local', grantId: null, permissionMode: 'full_access' })
        expect(sink.getRun('queued')?.delegationRefs).toBeFalsy()
      }
      expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
    } finally { sink.close() }
  })

  it.each(['missing', 'mismatch'])('leaves a %s pending start unavailable instead of editing a stale projection', async (failure) => {
    const { sink, edit } = editOp()
    try {
      submit(sink, JSON.stringify({ providerId: 'rotom', agentProfileId: 'rotom:default', cwd: '/w', prompt: 'original' }))
      expect(await edit({ runId: 'queued', prompt: 'first edit' })).toEqual({ ok: true })
      const before = sink.getRun('queued')
      if (failure === 'missing') {
        sink.handle.db.prepare("UPDATE orch_outbox SET state='voided' WHERE run_id='queued'").run()
      } else {
        sink.handle.db.prepare("UPDATE orch_outbox SET payload=? WHERE run_id='queued'")
          .run(JSON.stringify({ body: sink.bodyStore.prepareBody('other') }))
      }
      const read = hostQueueLocalOps({ orchestrationReader: () => sink } as never)['agent:hostQueue']
      expect(await read({ sessionId: 'editable' })).toMatchObject({ entries: [{ promptText: null }] })
      expect(await edit({ runId: 'queued', prompt: 'lost update' })).toEqual({ ok: false, reason: 'invalid_target' })
      expect(sink.getRun('queued')).toEqual(before)
    } finally { sink.close() }
  })

  it.each(['agent-wake:background:task', 'session-message:approval:case:send'])('keeps %s immutable through the user edit endpoint', async (intentCommandId) => {
    const { sink, edit } = editOp()
    try {
      insertSession(sink, { sessionKey: 's-1' })
      insertRun(sink, {
        runId: 'protected', sessionKey: 's-1', lifecycle: 'queued', position: 1, seq: 1,
        prompt: 'original', origin: 'agent', intentCommandId,
        body: JSON.stringify(sink.bodyStore.prepareBody(JSON.stringify({ providerId: 'codex', cwd: '/w', prompt: 'original' })))
      })
      const before = sink.getRun('protected')
      expect(await edit({ runId: 'protected', prompt: 'replacement' })).toEqual({ ok: false, reason: 'invalid_target' })
      expect(sink.getRun('protected')).toEqual(before)
    } finally { sink.close() }
  })

  it('does not promote an old bare prompt into a routing instruction', async () => {
    const { sink, edit } = editOp()
    try {
      submit(sink, 'original plain text')
      const prompt = JSON.stringify({ providerId: 'codex', cwd: '/elsewhere', prompt: 'replacement', permissionMode: 'full_access' })
      expect(await edit({ runId: 'queued', prompt })).toEqual({ ok: false, reason: 'invalid_target' })
      expect(await edit({ runId: 'queued', prompt: 'plain revision' })).toEqual({ ok: true })
    } finally { sink.close() }
  })

  it('F41: refuses a user edit of a managed delegation wake and keeps its text and refs', async () => {
    const { sink, edit } = editOp()
    insertSession(sink, { sessionKey: 's-1' })
    const oldBody = JSON.stringify({ storage: 'inline', inline: '旧唤醒' })
    insertRun(sink, {
      runId: 'wake-run', sessionKey: 's-1', lifecycle: 'queued', position: 1, seq: 1,
      prompt: '旧唤醒', origin: 'agent', body: oldBody,
      intentCommandId: 'agent-wake:delegation:parent-run:1',
      delegationRefs: ['result:task-1@5']
    })

    expect(await edit({ runId: 'wake-run', prompt: '用户改写' })).toEqual({ ok: false, reason: 'invalid_target' })
    const row = sink.handle.db
      .prepare('SELECT prompt_preview, body, delegation_refs FROM orch_p_run WHERE run_id = ?')
      .get('wake-run') as { prompt_preview: string; body: string; delegation_refs: string }
    expect(row.prompt_preview).toBe('旧唤醒')
    expect(JSON.parse(row.body)).toMatchObject({ storage: 'inline', inline: '旧唤醒' })
    expect(JSON.parse(row.delegation_refs)).toEqual(['result:task-1@5'])
    sink.close()
  })

  it('still accepts the public edit on an ordinary queued entry', async () => {
    const { sink, edit } = editOp()
    insertSession(sink, { sessionKey: 's-1' })
    insertRun(sink, {
      runId: 'plain-run', sessionKey: 's-1', lifecycle: 'queued', position: 1, seq: 1,
      prompt: '旧正文', intentCommandId: 'cmd-submit-plain',
      body: JSON.stringify({ storage: 'inline', inline: '旧正文' })
    })

    expect(await edit({ runId: 'plain-run', prompt: '新正文' })).toEqual({ ok: true })
    const row = sink.handle.db
      .prepare('SELECT prompt_preview, body FROM orch_p_run WHERE run_id = ?')
      .get('plain-run') as { prompt_preview: string; body: string }
    expect(row.prompt_preview).toBe('新正文')
    expect(JSON.parse(row.body)).toMatchObject({ storage: 'inline', inline: '新正文' })
    sink.close()
  })
})
