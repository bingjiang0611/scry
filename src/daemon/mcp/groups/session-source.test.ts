import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openOrchestrationDatabase, type OrchestrationDbHandle } from '../../../host-runtime/orchestration/db'
import { createSessionToolSource, decodeListCursor, encodeListCursor, type SessionSourceBodies, type SessionSourceCommit } from './session-source'

const handles: OrchestrationDbHandle[] = []
const dirs: string[] = []

function fixture(): { db: OrchestrationDbHandle['db']; commit: SessionSourceCommit; stop: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'scry-session-source-'))
  dirs.push(dir)
  const handle = openOrchestrationDatabase({ userDataDir: dir, isNetworkFilesystem: () => false })
  handles.push(handle)
  return {
    db: handle.db,
    commit: { commitSeq: () => 100, waitForWake: async () => {} },
    stop: () => undefined
  }
}

afterEach(() => {
  while (handles.length > 0) {
    try {
      handles.pop()!.close({ skipCheckpoint: true })
    } catch {
      // the test already closed it
    }
  }
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function session(
  db: OrchestrationDbHandle['db'],
  input: {
    sessionKey: string
    ts: number
    revSeq: number
    title?: string
    provider?: string
    cwd?: string
    activeRunId?: string | null
    pendingQuestions?: number
    root?: string | null
    archivedAt?: number | null
  }
): void {
  db.prepare(
    `INSERT INTO orch_p_session
       (session_key, provider, profile, cwd, title, ts, archived_at, last_run_id, last_run_outcome,
        active_run_id, pending_questions, rev_seq, root_session_key)
     VALUES (@sessionKey, @provider, NULL, @cwd, @title, @ts, @archivedAt, NULL, NULL,
             @activeRunId, @pendingQuestions, @revSeq, @root)`
  ).run({
    sessionKey: input.sessionKey,
    provider: input.provider ?? 'codex',
    cwd: input.cwd ?? '/work',
    title: input.title ?? input.sessionKey,
    ts: input.ts,
    archivedAt: input.archivedAt ?? null,
    activeRunId: input.activeRunId ?? null,
    pendingQuestions: input.pendingQuestions ?? 0,
    revSeq: input.revSeq,
    root: input.root ?? null
  })
}

function run(
  db: OrchestrationDbHandle['db'],
  input: {
    runId: string
    sessionKey: string
    revSeq: number
    lifecycle: string
    intentSeq?: number
    origin?: string
    owner?: string
    prompt?: string
    body?: string
  }
): void {
  db.prepare(
    `INSERT INTO orch_p_run
       (run_id, session_key, owner_actor, scope, origin, provider, profile, cwd, prompt_preview, body,
        lifecycle, intent_seq, rev_seq)
     VALUES (@runId, @sessionKey, @owner, 'local', @origin, 'codex', NULL, '/work', @prompt, @body,
             @lifecycle, @intentSeq, @revSeq)`
  ).run({
    runId: input.runId,
    sessionKey: input.sessionKey,
    owner: input.owner ?? 'agent:session',
    origin: input.origin ?? 'agent',
    prompt: input.prompt ?? '',
    body: input.body ?? null,
    lifecycle: input.lifecycle,
    intentSeq: input.intentSeq ?? 1,
    revSeq: input.revSeq
  })
}

function turn(
  db: OrchestrationDbHandle['db'],
  input: {
    sessionKey: string
    ordinal: number
    runId: string
    revSeq: number
    author?: string
    preview?: string
    delivery?: string
    contentRef?: string
    outcome?: string
  }
): void {
  db.prepare(
    `INSERT INTO orch_p_turn
       (session_key, ordinal, run_id, ordinal_origin, user_text_preview, delivery, rev_seq, author, content_ref, outcome)
     VALUES (@sessionKey, @ordinal, @runId, 'native', @preview, @delivery, @revSeq, @author, @contentRef, @outcome)`
  ).run({
    sessionKey: input.sessionKey,
    ordinal: input.ordinal,
    runId: input.runId,
    preview: input.preview ?? 'hi',
    delivery: input.delivery ?? 'accepted',
    revSeq: input.revSeq,
    author: input.author ?? 'agent',
    contentRef: input.contentRef ?? null,
    outcome: input.outcome ?? null
  })
}

describe('session tool source', () => {
  it('lists the workspace frame: the caller, same cwd and managed worktrees, newest first', () => {
    const { db, commit } = fixture()
    session(db, { sessionKey: 'a', ts: 10, revSeq: 1, cwd: '/work', root: 'root' })
    session(db, { sessionKey: 'b', ts: 20, revSeq: 2, cwd: '/work' })
    session(db, { sessionKey: 'wt', ts: 30, revSeq: 3, cwd: '/work/wt', root: 'root' })
    session(db, { sessionKey: 'far', ts: 40, revSeq: 4, cwd: '/elsewhere' })
    session(db, { sessionKey: 'archived', ts: 50, revSeq: 5, cwd: '/work', archivedAt: 1 })
    const source = createSessionToolSource({ db, commit })
    const page = source.listSessions({ scope: 'workspace', callerSessionKey: 'a', status: [], limit: 20 })
    expect(page.sessions.map((row) => row.sessionKey)).toEqual(['wt', 'b', 'a'])
    expect(page.total).toBe(3)
    const all = source.listSessions({ scope: 'all', callerSessionKey: 'a', status: [], limit: 20 })
    expect(all.sessions.map((row) => row.sessionKey)).toEqual(['far', 'wt', 'b', 'a'])
  })

  it('pages with an opaque keyset cursor instead of an offset', () => {
    const { db, commit } = fixture()
    for (let index = 0; index < 5; index += 1) {
      session(db, { sessionKey: `s${index}`, ts: 100 - index, revSeq: index + 1 })
    }
    const source = createSessionToolSource({ db, commit })
    const first = source.listSessions({ scope: 'all', callerSessionKey: 's0', status: [], limit: 2 })
    expect(first.sessions.map((row) => row.sessionKey)).toEqual(['s0', 's1'])
    expect(first.nextCursor).not.toBeNull()
    const second = source.listSessions({
      scope: 'all',
      callerSessionKey: 's0',
      status: [],
      limit: 2,
      cursor: first.nextCursor!
    })
    expect(second.sessions.map((row) => row.sessionKey)).toEqual(['s2', 's3'])
    expect(decodeListCursor(first.nextCursor!)).toEqual({ ts: 99, sessionKey: 's1' })
    expect(encodeListCursor(99, 's1')).toBe(first.nextCursor)
  })

  it('filters by provider, title and run status', () => {
    const { db, commit } = fixture()
    session(db, { sessionKey: 'live', ts: 2, revSeq: 2, title: '修复登录', provider: 'codex', activeRunId: 'run-live' })
    session(db, { sessionKey: 'idle', ts: 1, revSeq: 1, title: '其它', provider: 'pi' })
    run(db, { runId: 'run-live', sessionKey: 'live', revSeq: 2, lifecycle: 'dispatched' })
    const source = createSessionToolSource({ db, commit })
    expect(source.listSessions({ scope: 'all', callerSessionKey: 'idle', status: [], limit: 10, provider: 'pi' }).sessions.map((r) => r.sessionKey)).toEqual(['idle'])
    expect(source.listSessions({ scope: 'all', callerSessionKey: 'idle', status: [], limit: 10, titleContains: '登录' }).sessions.map((r) => r.sessionKey)).toEqual(['live'])
    expect(source.listSessions({ scope: 'all', callerSessionKey: 'idle', status: ['dispatched'], limit: 10 }).sessions.map((r) => r.sessionKey)).toEqual(['live'])
    expect(source.listSessions({ scope: 'all', callerSessionKey: 'idle', status: ['idle'], limit: 10 }).sessions.map((r) => r.sessionKey)).toEqual(['idle'])
  })

  it('pages turns by seq in both directions and reports hasMore', () => {
    const { db, commit } = fixture()
    session(db, { sessionKey: 'b', ts: 1, revSeq: 1 })
    for (let ordinal = 1; ordinal <= 4; ordinal += 1) {
      turn(db, { sessionKey: 'b', ordinal, runId: `run-${ordinal}`, revSeq: ordinal * 10 })
    }
    const source = createSessionToolSource({ db, commit })
    const page = source.readSession({ callerSessionKey: 'b', sessionKey: 'b', view: 'turns', limit: 2, maxCharsPerItem: 2000 })
    expect(page?.items.map((row) => row.seq)).toEqual([10, 20])
    expect(page?.nextSeq).toBe(20)
    expect(page?.hasMore).toBe(true)
    const after = source.readSession({ callerSessionKey: 'b', sessionKey: 'b', view: 'turns', afterSeq: 20, limit: 2, maxCharsPerItem: 2000 })
    expect(after?.items.map((row) => row.seq)).toEqual([30, 40])
    expect(after?.hasMore).toBe(false)
    const before = source.readSession({ callerSessionKey: 'b', sessionKey: 'b', view: 'turns', beforeSeq: 40, limit: 2, maxCharsPerItem: 2000 })
    expect(before?.items.map((row) => row.seq)).toEqual([20, 30])
    const missing = source.readSession({ callerSessionKey: 'b', sessionKey: 'nope', view: 'turns', limit: 2, maxCharsPerItem: 2000 })
    expect(missing).toBeUndefined()
  })

  it('reads the full prompt and the finalized assistant body, never a recorder path', () => {
    const { db, commit } = fixture()
    session(db, { sessionKey: 's', ts: 1, revSeq: 1, cwd: '/work', root: 's' })
    const prompt = 'deploy please'
    const reply = 'Visible reply: deploy please'
    const body = (sha: string, text: string): string =>
      JSON.stringify({ storage: 'inline', sha256: sha, bytes: Buffer.byteLength(text), inline: text })
    const promptRef = body('prompt-sha', prompt)
    const replyRef = body('reply-sha', reply)
    run(db, { runId: 'run-1', sessionKey: 's', revSeq: 10, lifecycle: 'settled', prompt, body: promptRef })
    turn(db, {
      sessionKey: 's', ordinal: 1, runId: 'run-1', revSeq: 11, author: 'user', preview: prompt, contentRef: replyRef,
      outcome: JSON.stringify({ status: 'available', quality: 'exact', value: 'settled', source: ['trace-archive'] })
    })
    run(db, { runId: 'run-2', sessionKey: 's', revSeq: 12, lifecycle: 'settled', prompt: 'legacy prompt' })
    turn(db, {
      sessionKey: 's', ordinal: 2, runId: 'run-2', revSeq: 13, preview: 'legacy prompt',
      contentRef: 'trace-archive-turns-v1/codex/cwd/sid/turn.json'
    })
    const texts = new Map([['prompt-sha', prompt], ['reply-sha', reply]])
    const bodies: SessionSourceBodies = {
      readBody: (ref) => {
        const text = texts.get(ref.sha256)
        if (text === undefined) throw new Error('unknown body')
        return Buffer.from(text, 'utf8')
      }
    }
    const source = createSessionToolSource({ db, commit, bodies })
    const page = source.readSession({ callerSessionKey: 's', sessionKey: 's', view: 'turns', limit: 20, maxCharsPerItem: 2000 })
    expect(page?.items[0]).toMatchObject({ seq: 11, author: 'user', text: `${prompt}\n\n${reply}` })
    expect(page?.items[0].outcome).toContain('"value":"settled"')
    // A recorder path is not readable content; the preview stays visible instead.
    expect(page?.items[1]).toMatchObject({ seq: 13, text: 'legacy prompt' })
    expect(source.readItem({ callerSessionKey: 's', sessionKey: 's', itemId: 's:11', limit: 2000 })?.text)
      .toBe(`${prompt}\n\n${reply}`)
    const activity = source.readSession({ callerSessionKey: 's', sessionKey: 's', view: 'activity', limit: 20, maxCharsPerItem: 2000 })
    expect(activity?.items.find((row) => row.seq === 10)?.text).toBe(prompt)
  })

  it('keeps reads inside the caller workspace frame', () => {
    const { db, commit } = fixture()
    session(db, { sessionKey: 'a', ts: 3, revSeq: 1, cwd: '/work', root: 'a' })
    session(db, { sessionKey: 'far', ts: 2, revSeq: 2, cwd: '/elsewhere' })
    session(db, { sessionKey: 'wt', ts: 1, revSeq: 3, cwd: '/work/wt', root: 'a' })
    run(db, { runId: 'run-far', sessionKey: 'far', revSeq: 11, lifecycle: 'settled', prompt: 'outside' })
    turn(db, { sessionKey: 'far', ordinal: 1, runId: 'run-far', revSeq: 12 })
    run(db, { runId: 'run-wt', sessionKey: 'wt', revSeq: 21, lifecycle: 'settled', prompt: 'inside' })
    const source = createSessionToolSource({ db, commit })
    const read = (callerSessionKey: string, sessionKey: string, view: 'turns' | 'activity' = 'turns') =>
      source.readSession({ callerSessionKey, sessionKey, view, limit: 2, maxCharsPerItem: 2000 })
    expect(read('a', 'far')).toBeUndefined()
    expect(read('a', 'far', 'activity')).toBeUndefined()
    expect(source.readItem({ callerSessionKey: 'a', sessionKey: 'far', itemId: 'far:12', limit: 2000 })).toBeUndefined()
    expect(source.readItem({ callerSessionKey: 'a', sessionKey: 'far', itemId: 'far:11', limit: 2000 })).toBeUndefined()
    expect(read('a', 'wt')?.session.sessionKey).toBe('wt')
    expect(read('a', 'a')?.session.sessionKey).toBe('a')
    expect(source.readItem({ callerSessionKey: 'a', sessionKey: 'wt', itemId: 'wt:21', limit: 2000 })).toMatchObject({ text: 'inside' })
  })

  it('reads activity from runs and resolves one item back by its revSeq', () => {
    const { db, commit } = fixture()
    session(db, { sessionKey: 'b', ts: 1, revSeq: 1 })
    run(db, { runId: 'run-1', sessionKey: 'b', revSeq: 11, lifecycle: 'settled', prompt: 'deploy please', origin: 'agent' })
    const source = createSessionToolSource({ db, commit })
    const page = source.readSession({ callerSessionKey: 'b', sessionKey: 'b', view: 'activity', limit: 5, maxCharsPerItem: 2000 })
    expect(page?.items).toHaveLength(1)
    expect(page?.items[0]).toMatchObject({ seq: 11, delivery: 'settled', text: 'deploy please', author: 'agent', origin: 'agent' })
    const item = source.readItem({ callerSessionKey: 'b', sessionKey: 'b', itemId: 'b:11', limit: 2000 })
    expect(item).toMatchObject({ seq: 11, text: 'deploy please' })
    expect(source.readItem({ callerSessionKey: 'b', sessionKey: 'b', itemId: 'b:99', limit: 2000 })).toBeUndefined()
  })

  it('reports the newest of the session and its active run as the wait sequence and enforces caller workspace frame', () => {
    const { db, commit } = fixture()
    session(db, { sessionKey: 'a', cwd: '/repo/one', ts: 1, revSeq: 2 })
    session(db, { sessionKey: 'b', cwd: '/repo/one', ts: 1, revSeq: 5, activeRunId: 'run-1', pendingQuestions: 2 })
    session(db, { sessionKey: 'other', cwd: '/repo/two', ts: 1, revSeq: 9, activeRunId: 'run-2', pendingQuestions: 1 })
    run(db, { runId: 'run-1', sessionKey: 'b', revSeq: 12, lifecycle: 'dispatched' })
    run(db, { runId: 'run-2', sessionKey: 'other', revSeq: 15, lifecycle: 'dispatched' })
    const source = createSessionToolSource({ db, commit })
    expect(source.readState('b', 'a')).toMatchObject({
      runId: 'run-1',
      state: 'dispatched',
      seq: 12,
      activeRunId: 'run-1',
      pendingQuestions: 2
    })
    expect(source.readState('other', 'a')).toBeUndefined()
    expect(source.readState('missing', 'a')).toBeUndefined()
    expect(source.commitSeq()).toBe(100)
  })
})
