import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EventSink } from './event-sink'
import { readHandoffSynced, correctHandoffSynced, recordHandoffSynced } from './provider-session-records'

// F: the cursor is keyed by the whole conversation binding (Provider, Agent Profile, working
// directory and native session id). It only moves forward, and it never answers for another binding.
describe('F: the handoff cursor', () => {
  const open = () => {
    const userData = mkdtempSync(join(tmpdir(), 'scry-f-synced-'))
    return { sink: EventSink.open({ userDataDir: userData }), userData }
  }

  const insertBinding = (
    db: EventSink['handle']['db'],
    key: { provider: string; profile: string; cwd: string; nativeSessionId: string; sessionKey: string }
  ): void => {
    db.prepare(
      `INSERT INTO orch_binding (provider, profile, cwd, native_id, session_key, created_at, is_current)
       VALUES (?, ?, ?, ?, ?, 1, 1)`
    ).run(key.provider, key.profile, key.cwd, key.nativeSessionId, key.sessionKey)
  }

  const cursorRows = (db: EventSink['handle']['db'], cwd: string, nativeSessionId: string) =>
    db.prepare(
      `SELECT provider, profile, session_key, synced_through_ordinal FROM orch_handoff_cursor
       WHERE cwd = ? AND native_session_id = ? ORDER BY provider, profile`
    ).all(cwd, nativeSessionId)

  it('starts absent and only moves forward', () => {
    const { sink, userData } = open()
    try {
      expect(readHandoffSynced(sink.handle.db, { provider: 'qoder', nativeSessionId: 'native-1' })).toBeNull()
      recordHandoffSynced(sink.handle.db, { provider: 'qoder', nativeSessionId: 'native-1', syncedThroughOrdinal: 3 })
      expect(readHandoffSynced(sink.handle.db, { provider: 'qoder', nativeSessionId: 'native-1' })).toBe(3)
      recordHandoffSynced(sink.handle.db, { provider: 'qoder', nativeSessionId: 'native-1', syncedThroughOrdinal: 1 })
      expect(readHandoffSynced(sink.handle.db, { provider: 'qoder', nativeSessionId: 'native-1' })).toBe(3)
      recordHandoffSynced(sink.handle.db, { provider: 'qoder', nativeSessionId: 'native-1', syncedThroughOrdinal: 9 })
      expect(readHandoffSynced(sink.handle.db, { provider: 'qoder', nativeSessionId: 'native-1' })).toBe(9)
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('never answers across Providers or conversations, and refuses a half identity', () => {
    const { sink, userData } = open()
    try {
      recordHandoffSynced(sink.handle.db, { provider: 'qoder', nativeSessionId: 'native-1', syncedThroughOrdinal: 12 })
      expect(readHandoffSynced(sink.handle.db, { provider: 'codex', nativeSessionId: 'native-1' })).toBeNull()
      expect(readHandoffSynced(sink.handle.db, { provider: 'qoder', nativeSessionId: 'native-other' })).toBeNull()
      expect(readHandoffSynced(sink.handle.db, { provider: 'qoder' })).toBeNull()
      expect(readHandoffSynced(sink.handle.db, { nativeSessionId: 'native-1' })).toBeNull()
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  // W34: Provider plus native id is not an identity. The same Provider can run the same native id
  // under two Agent Profiles, and a shared row let the larger ordinal win for both of them.
  it('keeps two Agent Profiles of one Provider and native id apart', () => {
    const { sink, userData } = open()
    try {
      const key = { provider: 'pi', cwd: '/w', nativeSessionId: 'native-shared' }
      recordHandoffSynced(sink.handle.db, { ...key, profile: 'profile-a', syncedThroughOrdinal: 9 })
      recordHandoffSynced(sink.handle.db, { ...key, profile: 'profile-b', syncedThroughOrdinal: 2 })
      expect(readHandoffSynced(sink.handle.db, { ...key, profile: 'profile-a' })).toBe(9)
      expect(readHandoffSynced(sink.handle.db, { ...key, profile: 'profile-b' })).toBe(2)
      // A missing Profile is its own normalized key, not a wildcard over both.
      expect(readHandoffSynced(sink.handle.db, key)).toBeNull()
      // Moving B forward never moves A.
      recordHandoffSynced(sink.handle.db, { ...key, profile: 'profile-b', syncedThroughOrdinal: 5 })
      expect(readHandoffSynced(sink.handle.db, { ...key, profile: 'profile-a' })).toBe(9)
      expect(readHandoffSynced(sink.handle.db, { ...key, profile: 'profile-b' })).toBe(5)
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  // The same Provider, Profile and native id in two working directories is still two bindings.
  it('keeps two working directories of one binding apart', () => {
    const { sink, userData } = open()
    try {
      const key = { provider: 'pi', profile: '', nativeSessionId: 'native-shared' }
      recordHandoffSynced(sink.handle.db, { ...key, cwd: '/work/one', syncedThroughOrdinal: 7 })
      recordHandoffSynced(sink.handle.db, { ...key, cwd: '/work/two', syncedThroughOrdinal: 1 })
      expect(readHandoffSynced(sink.handle.db, { ...key, cwd: '/work/one' })).toBe(7)
      expect(readHandoffSynced(sink.handle.db, { ...key, cwd: '/work/two' })).toBe(1)
      // A different directory never inherits the other's progress.
      expect(readHandoffSynced(sink.handle.db, { ...key, cwd: '/work/three' })).toBeNull()
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  // A rewind of one binding must not touch the other's cursor.
  it('corrects only the binding it names', () => {
    const { sink, userData } = open()
    try {
      const key = { provider: 'pi', cwd: '/w', nativeSessionId: 'native-shared' }
      recordHandoffSynced(sink.handle.db, { ...key, profile: 'profile-a', syncedThroughOrdinal: 9 })
      recordHandoffSynced(sink.handle.db, { ...key, profile: 'profile-b', syncedThroughOrdinal: 5 })
      correctHandoffSynced(sink.handle.db, { ...key, profile: 'profile-b', syncedThroughOrdinal: 2 })
      expect(readHandoffSynced(sink.handle.db, { ...key, profile: 'profile-a' })).toBe(9)
      expect(readHandoffSynced(sink.handle.db, { ...key, profile: 'profile-b' })).toBe(2)
      correctHandoffSynced(sink.handle.db, { ...key, profile: 'profile-b', syncedThroughOrdinal: 0 })
      expect(readHandoffSynced(sink.handle.db, { ...key, profile: 'profile-b' })).toBeNull()
      expect(readHandoffSynced(sink.handle.db, { ...key, profile: 'profile-a' })).toBe(9)
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('lets a migrated Rotom identity reuse the legacy cursor and rewinds both copies', () => {
    const { sink, userData } = open()
    try {
      const base = { cwd: '/w', nativeSessionId: 'native-legacy' }
      const sessionKey = 'legacy-rotom-conversation'
      insertBinding(sink.handle.db, { ...base, provider: 'pi', profile: 'pi:rotom', sessionKey })
      insertBinding(sink.handle.db, { ...base, provider: 'rotom', profile: 'rotom:default', sessionKey })
      recordHandoffSynced(sink.handle.db, {
        ...base, provider: 'pi', profile: 'pi:rotom', sessionKey, syncedThroughOrdinal: 6
      })
      expect(readHandoffSynced(sink.handle.db, { ...base, provider: 'rotom', profile: 'rotom:default' })).toBe(6)
      recordHandoffSynced(sink.handle.db, {
        ...base, provider: 'rotom', profile: 'rotom:default', sessionKey, syncedThroughOrdinal: 8
      })
      expect(readHandoffSynced(sink.handle.db, { ...base, provider: 'rotom', profile: 'rotom:default' })).toBe(8)
      expect(readHandoffSynced(sink.handle.db, { ...base, provider: 'pi', profile: 'pi:rotom' })).toBe(6)
      correctHandoffSynced(sink.handle.db, {
        ...base, provider: 'rotom', profile: 'rotom:default', sessionKey, syncedThroughOrdinal: 2
      })
      expect(readHandoffSynced(sink.handle.db, { ...base, provider: 'pi', profile: 'pi:rotom' })).toBe(2)
      // A custom profile maps only by the verified executable digest.
      insertBinding(sink.handle.db, {
        ...base, provider: 'pi', profile: 'pi:0123456789abcdef', sessionKey: 'custom-rotom-conversation'
      })
      insertBinding(sink.handle.db, {
        ...base, provider: 'rotom', profile: 'rotom:0123456789abcdef', sessionKey: 'custom-rotom-conversation'
      })
      recordHandoffSynced(sink.handle.db, {
        ...base, provider: 'pi', profile: 'pi:0123456789abcdef', sessionKey: 'custom-rotom-conversation',
        syncedThroughOrdinal: 4
      })
      expect(readHandoffSynced(sink.handle.db, {
        ...base, provider: 'rotom', profile: 'rotom:0123456789abcdef'
      })).toBe(4)
      expect(readHandoffSynced(sink.handle.db, {
        ...base, provider: 'rotom', profile: 'rotom:fedcba9876543210'
      })).toBeNull()
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('persists the owner on a missing legacy alias cursor and cleans both copies on delete after restart', () => {
    let { sink, userData } = open()
    try {
      const cwd = '/w'
      const nativeSessionId = 'native-owned'
      const sessionKey = 'owned-conversation'
      insertBinding(sink.handle.db, { provider: 'pi', profile: 'pi:rotom', cwd, nativeSessionId, sessionKey })
      insertBinding(sink.handle.db, { provider: 'rotom', profile: 'rotom:default', cwd, nativeSessionId, sessionKey })
      insertBinding(sink.handle.db, {
        provider: 'pi', profile: 'pi:default', cwd, nativeSessionId, sessionKey: 'other-conversation'
      })
      recordHandoffSynced(sink.handle.db, {
        provider: 'pi', profile: 'pi:default', cwd, nativeSessionId,
        sessionKey: 'other-conversation', syncedThroughOrdinal: 9, at: 1
      })
      correctHandoffSynced(sink.handle.db, {
        provider: 'rotom', profile: 'rotom:default', cwd, nativeSessionId,
        sessionKey, syncedThroughOrdinal: 5, at: 2
      })
      const expected = [
        { provider: 'pi', profile: 'pi:default', session_key: 'other-conversation', synced_through_ordinal: 9 },
        { provider: 'pi', profile: 'pi:rotom', session_key: sessionKey, synced_through_ordinal: 5 },
        { provider: 'rotom', profile: 'rotom:default', session_key: sessionKey, synced_through_ordinal: 5 }
      ]
      expect(cursorRows(sink.handle.db, cwd, nativeSessionId)).toEqual(expected)

      sink.close()
      sink = EventSink.open({ userDataDir: userData })
      expect(cursorRows(sink.handle.db, cwd, nativeSessionId)).toEqual(expected)
      expect(readHandoffSynced(sink.handle.db, {
        provider: 'rotom', profile: 'rotom:default', cwd, nativeSessionId
      })).toBe(5)
      expect(readHandoffSynced(sink.handle.db, {
        provider: 'pi', profile: 'pi:rotom', cwd, nativeSessionId
      })).toBe(5)

      sink.deleteSession({ sessionKey, cwd, actor: 'system', scope: 'system', at: 3 })
      expect(cursorRows(sink.handle.db, cwd, nativeSessionId)).toEqual([expected[0]])
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('does not borrow, overwrite or delete an unowned legacy alias cursor from a fresh Rotom session', () => {
    const { sink, userData } = open()
    try {
      const cwd = '/w'
      const nativeSessionId = 'native-shared'
      const sessionKey = 'fresh-rotom'
      insertBinding(sink.handle.db, { provider: 'rotom', profile: 'rotom:default', cwd, nativeSessionId, sessionKey })
      sink.handle.db.prepare(
        `INSERT INTO orch_handoff_cursor
           (provider, profile, cwd, native_session_id, session_key, synced_through_ordinal, updated_at)
         VALUES ('pi', 'pi:rotom', ?, ?, NULL, 5, 1)`
      ).run(cwd, nativeSessionId)

      expect(readHandoffSynced(sink.handle.db, {
        provider: 'rotom', profile: 'rotom:default', cwd, nativeSessionId
      })).toBeNull()
      correctHandoffSynced(sink.handle.db, {
        provider: 'rotom', profile: 'rotom:default', cwd, nativeSessionId,
        sessionKey, syncedThroughOrdinal: 3, at: 2
      })
      expect(cursorRows(sink.handle.db, cwd, nativeSessionId)).toEqual([
        { provider: 'pi', profile: 'pi:rotom', session_key: null, synced_through_ordinal: 5 },
        { provider: 'rotom', profile: 'rotom:default', session_key: sessionKey, synced_through_ordinal: 3 }
      ])
      correctHandoffSynced(sink.handle.db, {
        provider: 'rotom', profile: 'rotom:default', cwd, nativeSessionId,
        sessionKey, syncedThroughOrdinal: 0, at: 3
      })
      expect(cursorRows(sink.handle.db, cwd, nativeSessionId)).toEqual([
        { provider: 'pi', profile: 'pi:rotom', session_key: null, synced_through_ordinal: 5 }
      ])
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('scopes legacy alias rewind and deletion to the conversation its binding names', () => {
    const { sink, userData } = open()
    try {
      const cwd = '/w'
      const nativeSessionId = 'native-two-sessions'
      insertBinding(sink.handle.db, {
        provider: 'pi', profile: 'pi:rotom', cwd, nativeSessionId, sessionKey: 'legacy-conversation'
      })
      insertBinding(sink.handle.db, {
        provider: 'rotom', profile: 'rotom:default', cwd, nativeSessionId, sessionKey: 'rotom-conversation'
      })
      sink.handle.db.prepare(
        `INSERT INTO orch_handoff_cursor
           (provider, profile, cwd, native_session_id, session_key, synced_through_ordinal, updated_at)
         VALUES ('pi', 'pi:rotom', ?, ?, NULL, 5, 1)`
      ).run(cwd, nativeSessionId)

      correctHandoffSynced(sink.handle.db, {
        provider: 'rotom', profile: 'rotom:default', cwd, nativeSessionId,
        sessionKey: 'rotom-conversation', syncedThroughOrdinal: 3, at: 2
      })
      expect(cursorRows(sink.handle.db, cwd, nativeSessionId)).toEqual([
        { provider: 'pi', profile: 'pi:rotom', session_key: null, synced_through_ordinal: 5 },
        { provider: 'rotom', profile: 'rotom:default', session_key: 'rotom-conversation', synced_through_ordinal: 3 }
      ])
      expect(readHandoffSynced(sink.handle.db, {
        provider: 'rotom', profile: 'rotom:default', cwd, nativeSessionId
      })).toBe(3)
      expect(readHandoffSynced(sink.handle.db, {
        provider: 'pi', profile: 'pi:rotom', cwd, nativeSessionId
      })).toBe(5)

      sink.deleteSession({ sessionKey: 'rotom-conversation', cwd, actor: 'system', scope: 'system', at: 3 })
      expect(cursorRows(sink.handle.db, cwd, nativeSessionId)).toEqual([
        { provider: 'pi', profile: 'pi:rotom', session_key: null, synced_through_ordinal: 5 }
      ])
      sink.deleteSession({ sessionKey: 'legacy-conversation', cwd, actor: 'system', scope: 'system', at: 4 })
      expect(cursorRows(sink.handle.db, cwd, nativeSessionId)).toEqual([])
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('keeps a folded legacy binding readable and correctable under its canonical conversation key', () => {
    let { sink, userData } = open()
    try {
      const db = sink.handle.db
      const cwd = '/w'
      const nativeSessionId = 'native-folded'
      const conversation = 'conversation-canonical'
      const legacy = 'run-legacy'
      insertBinding(db, { provider: 'codex', profile: '', cwd, nativeSessionId, sessionKey: legacy })
      db.prepare(
        `INSERT INTO orch_p_session (session_key, conversation_id, provider, profile, cwd, ts, last_run_id, rev_seq, created_by)
         VALUES (?, ?, 'codex', '', ?, 10, ?, 1, 'test')`
      ).run(conversation, conversation, cwd, legacy)
      db.prepare(
        `INSERT INTO orch_p_run (run_id, session_key, owner_actor, scope, origin, provider, profile, cwd, lifecycle, intent_seq, rev_seq)
         VALUES (?, ?, 'system', 'system', 'human', 'codex', '', ?, 'settled', 1, 1)`
      ).run(legacy, conversation, cwd)
      db.prepare(
        `INSERT INTO orch_handoff_cursor
           (provider, profile, cwd, native_session_id, session_key, synced_through_ordinal, updated_at)
         VALUES ('codex', '', ?, ?, ?, 4, 1)`
      ).run(cwd, nativeSessionId, conversation)

      expect(readHandoffSynced(db, { provider: 'codex', profile: '', cwd, nativeSessionId })).toBe(4)
      correctHandoffSynced(db, {
        provider: 'codex', profile: '', cwd, nativeSessionId,
        sessionKey: conversation, syncedThroughOrdinal: 2, at: 2
      })
      expect(readHandoffSynced(db, { provider: 'codex', profile: '', cwd, nativeSessionId })).toBe(2)

      sink.close()
      sink = EventSink.open({ userDataDir: userData })
      expect(readHandoffSynced(sink.handle.db, {
        provider: 'codex', profile: '', cwd, nativeSessionId
      })).toBe(2)

      correctHandoffSynced(sink.handle.db, {
        provider: 'codex', profile: '', cwd, nativeSessionId,
        sessionKey: 'unrelated-conversation', syncedThroughOrdinal: 0, at: 3
      })
      expect(readHandoffSynced(sink.handle.db, {
        provider: 'codex', profile: '', cwd, nativeSessionId
      })).toBe(2)
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })
})
