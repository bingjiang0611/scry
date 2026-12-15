import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PROVIDER_BACKGROUND_LOSS_PREFIX,
  providerSessionOwner,
  renderProviderBackgroundLossNote,
  storeProviderBackgroundLossNote
} from './provider-background-loss-note'
import { restartBackgroundNoteKey, takeRestartBackgroundNote } from './restart-background-note'

const databases: Database.Database[] = []

function database(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE orch_handoff_cursor (
      provider TEXT NOT NULL, profile TEXT NOT NULL DEFAULT '', cwd TEXT NOT NULL DEFAULT '',
      native_session_id TEXT NOT NULL, session_key TEXT,
      synced_through_ordinal INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (provider, profile, cwd, native_session_id));
    CREATE TABLE orch_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`)
  databases.push(db)
  return db
}

afterEach(() => {
  while (databases.length > 0) databases.pop()!.close()
})

function bind(
  db: Database.Database,
  provider: string,
  nativeId: string,
  sessionKey: string,
  profile = '',
  cwd = ''
): void {
  db.prepare(
    'INSERT INTO orch_handoff_cursor (provider, profile, cwd, native_session_id, session_key, synced_through_ordinal, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1)'
  ).run(provider, profile, cwd, nativeId, sessionKey)
}

describe('G5: background work lost with its Provider session', () => {
  // The next turn of the owning conversation is where the agent would otherwise assume its children
  // are still running. The note goes to that session, taken by the same one-shot reader as a restart.
  it('writes one note to the conversation that owned the session', () => {
    const db = database()
    bind(db, 'qoder', 'native-a', 'session-1')

    expect(storeProviderBackgroundLossNote(db, {
      provider: 'qoder', nativeSessionId: 'native-a', taskIds: ['t1', 't2'], reason: 'idle'
    })).toBe(true)

    const note = takeRestartBackgroundNote(db, 'session-1')!
    expect(note.startsWith(PROVIDER_BACKGROUND_LOSS_PREFIX)).toBe(true)
    expect(note).toContain('t1、t2')
    expect(note).toContain('空闲释放')
    // One turn is told once.
    expect(takeRestartBackgroundNote(db, 'session-1')).toBeUndefined()
  })

  // Without a bound conversation there is no one to tell; a note under a guessed key is worse than none.
  it('writes nothing when the session owner is unknown', () => {
    const db = database()
    expect(storeProviderBackgroundLossNote(db, {
      provider: 'pi', nativeSessionId: 'native-missing', taskIds: ['t1'], reason: 'error'
    })).toBe(false)
    expect(db.prepare('SELECT COUNT(*) AS n FROM orch_meta').get()).toEqual({ n: 0 })
    expect(providerSessionOwner(db, 'pi', 'native-missing')).toBeUndefined()
  })

  it('writes nothing when the release named no task', () => {
    const db = database()
    bind(db, 'pi', 'native-a', 'session-1')
    expect(storeProviderBackgroundLossNote(db, {
      provider: 'pi', nativeSessionId: 'native-a', taskIds: [], reason: 'shutdown'
    })).toBe(false)
    expect(db.prepare('SELECT COUNT(*) AS n FROM orch_meta').get()).toEqual({ n: 0 })
  })

  // The note is one instruction for the next turn, so a second loss before that turn replaces it
  // instead of stacking two lists the agent would have to reconcile.
  it('replaces the previous note instead of stacking', () => {
    const db = database()
    bind(db, 'pi', 'native-a', 'session-1')
    storeProviderBackgroundLossNote(db, { provider: 'pi', nativeSessionId: 'native-a', taskIds: ['t1'], reason: 'idle' })
    storeProviderBackgroundLossNote(db, { provider: 'pi', nativeSessionId: 'native-a', taskIds: ['t2'], reason: 'error' })

    const rows = db.prepare('SELECT key, value FROM orch_meta').all() as { key: string; value: string }[]
    expect(rows).toHaveLength(1)
    expect(rows[0]!.key).toBe(restartBackgroundNoteKey('session-1'))
    expect(rows[0]!.value).toContain('t2')
    expect(rows[0]!.value).not.toContain('t1')
  })

  it('names the release reason in the agent’s words', () => {
    expect(renderProviderBackgroundLossNote({ provider: 'pi', nativeSessionId: 'n', taskIds: ['t1'], reason: 'shutdown' }))
      .toContain('宿主关闭')
    expect(renderProviderBackgroundLossNote({ provider: 'pi', nativeSessionId: 'n', taskIds: ['t1'], reason: 'error' }))
      .toContain('进程退出')
  })
})
