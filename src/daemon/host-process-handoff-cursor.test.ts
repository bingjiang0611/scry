import 'reflect-metadata'
import { afterEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { cleanupTempDirs } from './host-process.fixtures'
import { startTestDaemon } from './host-process.harness'
import { projectAppSession, readCatalogProjectionRows } from './orchestration-catalog-access'
import { terminalHandoffCursor } from './orchestration-run-terminal'
import { resolveConversationNativeSession, type SessionReader } from '../host-runtime/orchestration/native-session-lookup'
import { readBoundNativeSession, readHandoffSynced } from '../host-runtime/orchestration/provider-session-records'
import { correctSessionHandoffCursor } from './handoff-cursor'

afterEach(cleanupTempDirs)

async function startConversationTurn(
  daemon: Awaited<ReturnType<typeof startTestDaemon>>,
  conversationId: string,
  commandId: string,
  prompt: string
): Promise<string> {
  const target = await daemon.localOp('conversation', 'preview', [conversationId, { providerId: 'codex' }])
  expect(target.error).toBeUndefined()
  const sent = await daemon.localOp('conversation', 'send', [{
    providerId: 'codex',
    conversationId,
    expectedRevision: target.result.revision,
    expectedContinuationKey: target.result.target.continuationKey,
    commandId,
    prompt,
    selectedItems: []
  }])
  expect(sent.error).toBeUndefined()
  return sent.result.runId as string
}

const BINDING_DDL = `CREATE TABLE orch_binding (
  provider TEXT NOT NULL, profile TEXT NOT NULL, cwd TEXT NOT NULL, native_id TEXT NOT NULL,
  session_key TEXT NOT NULL, is_current INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, deleted_at INTEGER, delete_epoch INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (provider, profile, cwd, native_id))`
const PROJECTION_DDL = `CREATE TABLE orch_p_session (
  session_key TEXT PRIMARY KEY, conversation_id TEXT, last_run_id TEXT);
  CREATE TABLE orch_p_run (run_id TEXT PRIMARY KEY, session_key TEXT, app_run_id TEXT)`
const CURSOR_DDL = `CREATE TABLE orch_handoff_cursor (
  provider TEXT NOT NULL, profile TEXT NOT NULL DEFAULT '', cwd TEXT NOT NULL DEFAULT '',
  native_session_id TEXT NOT NULL, session_key TEXT,
  synced_through_ordinal INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, profile, cwd, native_session_id))`
describe('W28-A one conversation row owns its native identity', () => {
  it('keeps one projection row and moves the handoff cursor to the terminal turn', async () => {
    const daemon = await startTestDaemon()
    try {
      const sink = daemon.host.orchestrationAuthority!.sink
      const db = sink.handle.db
      const created = await daemon.localOp('conversation', 'create', [daemon.workspace])
      expect(created.error).toBeUndefined()
      const conversationId = created.result.id as string
      const runOne = await startConversationTurn(daemon, conversationId, 'w28a-cursor-1', 'first turn')
      await expect.poll(() => sink.getRun(runOne)?.lifecycle, { timeout: 30_000 }).toBe('settled')
      const runTwo = await startConversationTurn(daemon, conversationId, 'w28a-cursor-2', 'second turn')
      await expect.poll(() => sink.getRun(runTwo)?.lifecycle, { timeout: 30_000 }).toBe('settled')
      await expect.poll(
        () => db.prepare('SELECT COUNT(*) FROM orch_handoff_cursor').pluck().get(),
        { timeout: 30_000 }
      ).toBe(1)

      const nativeSessionId = sink.getSession(conversationId)?.catalog?.nativeSessionId
      expect(nativeSessionId).toBeTruthy()
      expect(sink.getTurnByRunId(runTwo)?.ordinal).toBe(2)
      expect(readBoundNativeSession(db, conversationId)).toEqual({ provider: 'codex', profile: '', cwd: daemon.workspace, nativeSessionId })

      // The App catalog row for the second turn must land on the conversation, not on the run id.
      const rows = db.prepare(
        'SELECT session_key, conversation_id, catalog FROM orch_p_session ORDER BY session_key'
      ).all() as Array<{ session_key: string; conversation_id: string | null; catalog: string | null }>
      expect(rows.map((row) => row.session_key)).toEqual([conversationId])
      expect(rows[0].conversation_id).toBe(conversationId)
      expect(JSON.parse(rows[0].catalog ?? '{}')).toMatchObject({ nativeSessionId })

      expect(db.prepare(
        'SELECT provider, profile, cwd, native_session_id, session_key, synced_through_ordinal FROM orch_handoff_cursor'
      ).all()).toEqual([{ provider: 'codex', profile: '', cwd: daemon.workspace, native_session_id: nativeSessionId, session_key: conversationId, synced_through_ordinal: 2 }])

      const listed = readCatalogProjectionRows(sink).filter((row) => row.cwd === daemon.workspace)
      expect(listed).toHaveLength(1)
      expect(projectAppSession(listed[0], listed[0].appRunId)?.sessionId).toBe(nativeSessionId)
    } finally {
      await daemon.dispose()
    }
  }, 90_000)

  it('moves the cursor for a conversation row that never carried a catalog identity', () => {
    const db = new Database(':memory:')
    try {
      db.exec(BINDING_DDL)
      db.exec(CURSOR_DDL)
      db.exec(PROJECTION_DDL)
      db.prepare('INSERT INTO orch_p_session (session_key, conversation_id, last_run_id) VALUES (?, ?, ?)')
        .run('conversation-legacy', 'conversation-legacy', null)
      db.prepare(`INSERT INTO orch_binding (provider, profile, cwd, native_id, session_key, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run('codex', '', '/work/repo', 'native-legacy', 'conversation-legacy', Date.now())
      const session = {
        sessionKey: 'conversation-legacy', conversationId: 'conversation-legacy', provider: 'codex',
        profile: null, cwd: '/work/repo', catalog: null
      }
      const sink = {
        getRun: () => ({ runId: 'run-9', sessionKey: 'conversation-legacy', provider: 'codex', lifecycle: 'settled' }),
        getTurnByRunId: () => ({ ordinal: 3, delivery: 'accepted', discardedAt: null }),
        getSession: (key: string) => key === 'conversation-legacy' ? session : undefined,
        handle: { db }
      } as unknown as SessionReader
      terminalHandoffCursor({ sink: () => sink as never })('run-9')
      expect(db.prepare(
        'SELECT provider, profile, cwd, native_session_id, session_key, synced_through_ordinal FROM orch_handoff_cursor'
      ).all()).toEqual([{
        provider: 'codex', profile: '', cwd: '/work/repo', native_session_id: 'native-legacy', session_key: 'conversation-legacy', synced_through_ordinal: 3
      }])
    } finally {
      db.close()
    }
  })

  it('folds a legacy duplicate row back into its conversation without rewriting events', async () => {
    const daemon = await startTestDaemon()
    try {
      const sink = daemon.host.orchestrationAuthority!.sink
      const db = sink.handle.db
      const created = await daemon.localOp('conversation', 'create', [daemon.workspace])
      expect(created.error).toBeUndefined()
      const conversationId = created.result.id as string
      const runId = await startConversationTurn(daemon, conversationId, 'w28a-legacy-1', 'legacy turn')
      await expect.poll(() => sink.getRun(runId)?.lifecycle, { timeout: 30_000 }).toBe('settled')
      const nativeSessionId = sink.getSession(conversationId)?.catalog?.nativeSessionId as string

      // The shape older runs wrote: the conversation row kept its key but no catalog, and the App catalog
      // row landed under the run id with the native id and its own binding.
      db.prepare('UPDATE orch_p_session SET catalog = NULL WHERE session_key = ?').run(conversationId)
      db.prepare('DELETE FROM orch_binding WHERE session_key = ?').run(conversationId)
      db.prepare(`INSERT INTO orch_p_session (session_key, provider, profile, cwd, ts, catalog, last_run_id, rev_seq, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        runId, 'codex', null, daemon.workspace, Date.now(),
        JSON.stringify({ nativeSessionId }), runId, 1, 'test'
      )
      db.prepare(`INSERT INTO orch_binding (provider, profile, cwd, native_id, session_key, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run('codex', '', daemon.workspace, nativeSessionId, runId, Date.now())

      expect(readBoundNativeSession(db, conversationId)).toBeUndefined()
      expect(resolveConversationNativeSession(sink, {
        runId, sessionKey: conversationId, provider: 'codex'
      })).toEqual({ sessionKey: conversationId, provider: 'codex', profile: '', cwd: daemon.workspace, nativeSessionId })

      const listed = readCatalogProjectionRows(sink).filter((row) => row.cwd === daemon.workspace)
      expect(listed.map((row) => row.sessionKey)).toEqual([conversationId])

      db.prepare('DELETE FROM orch_handoff_cursor').run()
      terminalHandoffCursor({ sink: () => sink as never })(runId)
      const ordinal = sink.getTurnByRunId(runId)?.ordinal as number
      expect(ordinal).toBe(1)
      expect(readHandoffSynced(db, {
        provider: 'codex', profile: '', cwd: daemon.workspace, nativeSessionId
      })).toBe(ordinal)

      correctSessionHandoffCursor(sink, conversationId, {
        discardFromOrdinal: ordinal, provider: 'codex', nativeSessionId, at: Date.now()
      })
      expect(readHandoffSynced(db, {
        provider: 'codex', profile: '', cwd: daemon.workspace, nativeSessionId
      })).toBeNull()
    } finally {
      await daemon.dispose()
    }
  }, 90_000)
})