import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalJson, sha256Hex } from './canonical-json'
import { EventSink } from './event-sink'
import { deletedNativeSessionKey, findNativeSession, scopedNativeSessionKey, wasNativeSourceDeleted } from './native-session-lookup'
import { bindNativeSession, projectSessionBinding } from './native-session-bindings'
import { readBoundNativeSession, readHandoffSynced, recordHandoffSynced } from './provider-session-records'

const identity = { sessionId: 'native-1', provider: 'codex', profile: 'work', cwd: '/tmp/ws' }

function withSink(run: (sink: EventSink) => void): void {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-b3-'))
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    run(sink)
  } finally {
    sink.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
}

function importSession(sink: EventSink, payload: Record<string, unknown>, commandId: string): void {
  const encoded = canonicalJson(payload)
  expect(
    sink.execute({
      type: 'session.import',
      commandId,
      actor: 'system',
      scope: 'system',
      at: 10,
      payload: payload as never,
      payloadSha256: sha256Hex(encoded)
    }).kind
  ).toBe('accepted')
}

describe('B3: native identity binding table', () => {
  it('allocates one binding per native identity and refuses a second session key', () => {
    withSink((sink) => {
      const key = scopedNativeSessionKey(identity)
      importSession(
        sink,
        {
          sessionKey: key,
          cwd: identity.cwd,
          provider: identity.provider,
          profile: identity.profile,
          ts: 10,
          catalog: { nativeSessionId: identity.sessionId, projectCwd: null, preview: null }
        },
        'b3-import-1'
      )
      expect(findNativeSession(sink, identity)?.sessionKey).toBe(key)

      const rows = sink.handle.db
        .prepare('SELECT provider, profile, cwd, native_id, session_key FROM orch_binding')
        .all() as Array<Record<string, string>>
      expect(rows).toEqual([
        { provider: 'codex', profile: 'work', cwd: '/tmp/ws', native_id: 'native-1', session_key: key }
      ])

      // A second key for the same identity violates UNIQUE(provider, profile, cwd, native_id).
      expect(() => bindNativeSession(sink, identity, 'another-key')).toThrow(
        expect.objectContaining({ code: 'orchestration_binding_conflict' })
      )
      // Re-binding the same pair is idempotent.
      expect(bindNativeSession(sink, identity, key)).toBe(key)
    })
  })

  it('treats two matching rows as an error instead of allocating a new key', () => {
    withSink((sink) => {
      const key = scopedNativeSessionKey(identity)
      importSession(
        sink,
        {
          sessionKey: key,
          cwd: identity.cwd,
          provider: identity.provider,
          profile: identity.profile,
          ts: 10,
          catalog: { nativeSessionId: identity.sessionId, projectCwd: null, preview: null }
        },
        'b3-import-dup'
      )
      // Simulate legacy data that predates the binding table: no binding row, two projections.
      sink.handle.db.prepare('DELETE FROM orch_binding').run()
      sink.handle.db
        .prepare(
          `INSERT INTO orch_p_session (session_key, provider, profile, cwd, title, ts, legacy, rev_seq, created_by, catalog, conversation_id)
           VALUES ('dup-key', 'codex', 'work', '/tmp/ws', 'dup', 11, 0, 11, 'system', ?, NULL)`
        )
        .run(canonicalJson({ nativeSessionId: 'native-1', projectCwd: null, preview: null }))

      expect(() => findNativeSession(sink, identity)).toThrow(
        expect.objectContaining({ code: 'orchestration_binding_ambiguous' })
      )
    })
  })

  it('records the tombstone in the binding table so a deleted session cannot revive', () => {
    withSink((sink) => {
      const key = scopedNativeSessionKey(identity)
      importSession(
        sink,
        {
          sessionKey: key,
          cwd: identity.cwd,
          provider: identity.provider,
          profile: identity.profile,
          ts: 10,
          catalog: { nativeSessionId: identity.sessionId, projectCwd: null, preview: null }
        },
        'b3-import-tombstone'
      )
      expect(
        sink.deleteSession({
          sessionKey: key,
          cwd: identity.cwd!,
          actor: 'system',
          scope: 'system',
          at: 20,
          nativeIdentity: key,
          nativeSource: scopedNativeSessionKey({ ...identity, profile: null })
        })
      ).toMatchObject({ status: 'deleted' })

      // The tombstone lives in the binding table, not only in the event log.
      const row = sink.handle.db
        .prepare('SELECT deleted_at FROM orch_binding WHERE session_key = ?')
        .get(key) as { deleted_at: number | null } | undefined
      expect(row?.deleted_at).toBe(20)
      expect(deletedNativeSessionKey(sink, identity)).toBe(key)
      expect(wasNativeSourceDeleted(sink, identity)).toBe(true)
      expect(findNativeSession(sink, identity)).toBeUndefined()

      // Re-importing the same native session key must not resurrect the deleted session.
      importSession(
        sink,
        {
          sessionKey: key,
          cwd: identity.cwd,
          provider: identity.provider,
          profile: identity.profile,
          ts: 30,
          catalog: { nativeSessionId: identity.sessionId, projectCwd: null, preview: null }
        },
        'b3-import-again'
      )
      expect(findNativeSession(sink, identity)).toBeUndefined()
      expect(wasNativeSourceDeleted(sink, identity)).toBe(true)

      sink.handle.db.prepare('DELETE FROM orch_binding WHERE session_key = ?').run(key)
      expect(deletedNativeSessionKey(sink, identity)).toBeUndefined()
      expect(wasNativeSourceDeleted(sink, identity)).toBe(false)
    })
  })

  it('reads a self-keyed managed Rotom or legacy Pi binding as its own native session', () => {
    withSink((sink) => {
      const insert = sink.handle.db.prepare(
        `INSERT INTO orch_binding (provider, profile, cwd, native_id, session_key, created_at, is_current)
         VALUES (?, ?, ?, ?, ?, 10, 1)`
      )
      const cwd = '/tmp/ws'
      insert.run('rotom', 'rotom:default', cwd, 'native-rotom-self', 'native-rotom-self')
      insert.run('pi', 'pi:rotom', cwd, 'native-legacy-self', 'native-legacy-self')
      expect(readBoundNativeSession(sink.handle.db, 'native-rotom-self')).toEqual({
        provider: 'rotom', profile: 'rotom:default', cwd, nativeSessionId: 'native-rotom-self'
      })
      expect(readBoundNativeSession(sink.handle.db, 'native-legacy-self')).toEqual({
        provider: 'pi', profile: 'pi:rotom', cwd, nativeSessionId: 'native-legacy-self'
      })
    })
  })

  it('migrates a custom Pi profile to Rotom only with the verified legacy binding', () => {
    withSink((sink) => {
      const sessionKey = 'custom-key'
      const cwd = '/tmp/ws'
      const legacyProfile = 'pi:0123456789abcdef'
      const rotomProfile = 'rotom:0123456789abcdef'
      sink.handle.db.prepare(
        `INSERT INTO orch_binding (provider, profile, cwd, native_id, session_key, created_at, is_current)
         VALUES (?, ?, ?, ?, ?, ?, 1)`
      ).run('pi', legacyProfile, cwd, 'native-custom', sessionKey, 10)

      // Matching profile names alone never prove the old Pi profile ran a verified Rotom runtime.
      projectSessionBinding(sink.handle.db, {
        sessionKey, provider: 'rotom', profile: rotomProfile, cwd,
        catalog: { nativeSessionId: 'native-custom' }, at: 20
      })
      projectSessionBinding(sink.handle.db, {
        sessionKey, provider: 'rotom', profile: rotomProfile, cwd,
        catalog: { nativeSessionId: 'native-custom' }, at: 25,
        legacyRotomFrom: 'pi:ffffffffffffffff'
      })
      expect(readBoundNativeSession(sink.handle.db, sessionKey)).toMatchObject({
        provider: 'pi', profile: legacyProfile, nativeSessionId: 'native-custom'
      })

      projectSessionBinding(sink.handle.db, {
        sessionKey, provider: 'rotom', profile: rotomProfile, cwd,
        catalog: { nativeSessionId: 'native-custom' }, at: 30,
        legacyRotomFrom: legacyProfile
      })
      const rows = sink.handle.db.prepare(
        'SELECT provider, profile, is_current FROM orch_binding WHERE session_key = ? ORDER BY created_at'
      ).all(sessionKey)
      expect(rows).toEqual([
        { provider: 'pi', profile: legacyProfile, is_current: 0 },
        { provider: 'rotom', profile: rotomProfile, is_current: 1 }
      ])
      expect(readBoundNativeSession(sink.handle.db, sessionKey)).toMatchObject({
        provider: 'rotom', profile: rotomProfile, nativeSessionId: 'native-custom'
      })
    })
  })

  it('does not migrate a legacy Rotom binding from another workspace identity', () => {
    withSink((sink) => {
      const db = sink.handle.db
      const insert = db.prepare(
        `INSERT INTO orch_binding (provider, profile, cwd, native_id, session_key, created_at, is_current)
         VALUES (?, ?, ?, ?, ?, ?, 1)`
      )
      const sessionKey = 'legacy-cross-workspace'
      const nativeId = 'native-cross-workspace'
      const cwd = '/tmp/ws-a'
      insert.run('pi', 'pi:rotom', cwd, nativeId, sessionKey, 10)
      recordHandoffSynced(db, {
        provider: 'pi', profile: 'pi:rotom', cwd, nativeSessionId: nativeId, syncedThroughOrdinal: 4
      })

      projectSessionBinding(db, {
        sessionKey, provider: 'rotom', profile: 'rotom:default', cwd: '/tmp/ws-b',
        catalog: { nativeSessionId: nativeId }, at: 20
      })
      projectSessionBinding(db, {
        sessionKey, provider: 'rotom', profile: 'rotom:default', cwd: '',
        catalog: { nativeSessionId: nativeId }, at: 21
      })

      expect(db.prepare(
        'SELECT provider, profile, cwd, is_current FROM orch_binding WHERE session_key = ? ORDER BY created_at'
      ).all(sessionKey)).toEqual([
        { provider: 'pi', profile: 'pi:rotom', cwd, is_current: 1 }
      ])
      expect(readBoundNativeSession(db, sessionKey)).toMatchObject({
        provider: 'pi', profile: 'pi:rotom', cwd, nativeSessionId: nativeId
      })
      expect(readHandoffSynced(db, {
        provider: 'pi', profile: 'pi:rotom', cwd, nativeSessionId: nativeId
      })).toBe(4)

      const sameCwdKey = 'legacy-same-workspace'
      insert.run('pi', 'pi:rotom', cwd, 'native-same-workspace', sameCwdKey, 10)
      recordHandoffSynced(db, {
        provider: 'pi', profile: 'pi:rotom', cwd, nativeSessionId: 'native-same-workspace', syncedThroughOrdinal: 3
      })
      projectSessionBinding(db, {
        sessionKey: sameCwdKey, provider: 'rotom', profile: 'rotom:default', cwd,
        catalog: { nativeSessionId: 'native-same-workspace' }, at: 30
      })
      expect(db.prepare(
        'SELECT provider, profile, is_current FROM orch_binding WHERE session_key = ? ORDER BY created_at'
      ).all(sameCwdKey)).toEqual([
        { provider: 'pi', profile: 'pi:rotom', is_current: 0 },
        { provider: 'rotom', profile: 'rotom:default', is_current: 1 }
      ])
      expect(readHandoffSynced(db, {
        provider: 'rotom', profile: 'rotom:default', cwd, nativeSessionId: 'native-same-workspace'
      })).toBe(3)
    })
  })

  it('moves current ownership from a legacy pi:rotom binding to Rotom and keeps the old row', () => {
    withSink((sink) => {
      const sessionKey = 'conversation-key'
      const nativeId = 'native-rotom'
      const cwd = '/tmp/ws'
      const insert = sink.handle.db.prepare(
        `INSERT INTO orch_binding (provider, profile, cwd, native_id, session_key, created_at, is_current)
         VALUES (?, ?, ?, ?, ?, ?, 1)`
      )
      insert.run('pi', 'pi:rotom', cwd, nativeId, sessionKey, 10)
      projectSessionBinding(sink.handle.db, {
        sessionKey, provider: 'rotom', profile: 'rotom:default', cwd, catalog: { nativeSessionId: nativeId }, at: 20
      })
      const rows = sink.handle.db.prepare(
        'SELECT provider, profile, is_current FROM orch_binding WHERE session_key = ? ORDER BY created_at'
      ).all(sessionKey) as Array<{ provider: string; profile: string; is_current: number }>
      expect(rows).toEqual([
        { provider: 'pi', profile: 'pi:rotom', is_current: 0 },
        { provider: 'rotom', profile: 'rotom:default', is_current: 1 }
      ])
      expect(readBoundNativeSession(sink.handle.db, sessionKey)).toMatchObject({
        provider: 'rotom', profile: 'rotom:default', nativeSessionId: nativeId
      })
      // An old Pi projection must not switch the current writer back.
      projectSessionBinding(sink.handle.db, {
        sessionKey, provider: 'pi', profile: 'pi:rotom', cwd, catalog: { nativeSessionId: nativeId }, at: 30
      })
      expect(readBoundNativeSession(sink.handle.db, sessionKey)?.provider).toBe('rotom')

      // A plain Pi binding never turns into Rotom just because the native session is shared.
      const plainKey = 'plain-pi-key'
      insert.run('pi', 'pi:default', cwd, 'native-pi', plainKey, 10)
      projectSessionBinding(sink.handle.db, {
        sessionKey: plainKey, provider: 'rotom', profile: 'rotom:default', cwd,
        catalog: { nativeSessionId: 'native-pi' }, at: 20
      })
      expect(readBoundNativeSession(sink.handle.db, plainKey)).toMatchObject({ provider: 'pi', profile: 'pi:default' })
    })
  })

  it('drops legacy Rotom alias handoff cursors when the conversation reopens in a new native session', () => {
    withSink((sink) => {
      const db = sink.handle.db
      const cwd = '/tmp/ws'
      const sessionKey = 'rotom-cursor-conversation'
      const legacyNative = 'native-rotom-legacy'
      db.prepare(
        `INSERT INTO orch_binding (provider, profile, cwd, native_id, session_key, created_at, is_current)
         VALUES (?, ?, ?, ?, ?, ?, 1)`
      ).run('pi', 'pi:rotom', cwd, legacyNative, sessionKey, 10)
      recordHandoffSynced(db, {
        provider: 'pi', profile: 'pi:rotom', cwd, nativeSessionId: legacyNative, syncedThroughOrdinal: 4
      })
      // The verified migration keeps using the legacy cursor under the new Rotom identity.
      projectSessionBinding(db, {
        sessionKey, provider: 'rotom', profile: 'rotom:default', cwd,
        catalog: { nativeSessionId: legacyNative }, at: 20
      })
      expect(readHandoffSynced(db, {
        provider: 'rotom', profile: 'rotom:default', cwd, nativeSessionId: legacyNative
      })).toBe(4)

      // Cursors of other identities and of the new session must survive the cleanup.
      recordHandoffSynced(db, {
        provider: 'pi', profile: 'pi:rotom', cwd, nativeSessionId: 'other-native', syncedThroughOrdinal: 7
      })
      recordHandoffSynced(db, {
        provider: 'rotom', profile: 'rotom:default', cwd, nativeSessionId: 'native-new', syncedThroughOrdinal: 2
      })

      projectSessionBinding(db, {
        sessionKey, provider: 'rotom', profile: 'rotom:default', cwd,
        catalog: { nativeSessionId: 'native-new' }, at: 30
      })

      expect(readHandoffSynced(db, {
        provider: 'rotom', profile: 'rotom:default', cwd, nativeSessionId: legacyNative
      })).toBeNull()
      expect(readHandoffSynced(db, {
        provider: 'pi', profile: 'pi:rotom', cwd, nativeSessionId: 'other-native'
      })).toBe(7)
      expect(readHandoffSynced(db, {
        provider: 'rotom', profile: 'rotom:default', cwd, nativeSessionId: 'native-new'
      })).toBe(2)
    })
  })

  it('drops verified custom Pi alias cursors on rebind but keeps other digests', () => {
    withSink((sink) => {
      const db = sink.handle.db
      const cwd = '/tmp/ws'
      const digest = '0123456789abcdef'
      const otherDigest = 'fedcba9876543210'
      const sessionKey = 'custom-cursor-conversation'
      const nativeId = 'native-custom-legacy'
      db.prepare(
        `INSERT INTO orch_binding (provider, profile, cwd, native_id, session_key, created_at, is_current)
         VALUES (?, ?, ?, ?, ?, ?, 1)`
      ).run('pi', `pi:${digest}`, cwd, nativeId, sessionKey, 10)
      recordHandoffSynced(db, {
        provider: 'pi', profile: `pi:${digest}`, cwd, nativeSessionId: nativeId, syncedThroughOrdinal: 5
      })
      recordHandoffSynced(db, {
        provider: 'pi', profile: `pi:${otherDigest}`, cwd, nativeSessionId: nativeId, syncedThroughOrdinal: 8
      })
      projectSessionBinding(db, {
        sessionKey, provider: 'rotom', profile: `rotom:${digest}`, cwd,
        catalog: { nativeSessionId: nativeId }, at: 20, legacyRotomFrom: `pi:${digest}`
      })
      expect(readHandoffSynced(db, {
        provider: 'rotom', profile: `rotom:${digest}`, cwd, nativeSessionId: nativeId
      })).toBe(5)
      projectSessionBinding(db, {
        sessionKey, provider: 'rotom', profile: `rotom:${digest}`, cwd,
        catalog: { nativeSessionId: 'native-custom-new' }, at: 30, legacyRotomFrom: `pi:${digest}`
      })
      expect(readHandoffSynced(db, {
        provider: 'rotom', profile: `rotom:${digest}`, cwd, nativeSessionId: nativeId
      })).toBeNull()
      expect(readHandoffSynced(db, {
        provider: 'pi', profile: `pi:${otherDigest}`, cwd, nativeSessionId: nativeId
      })).toBe(8)
    })
  })

  it('keeps another conversation\'s legacy alias cursor when a Rotom conversation rebinds', () => {
    withSink((sink) => {
      const db = sink.handle.db
      const cwd = '/tmp/ws'
      const nativeId = 'native-shared'
      const sessionKey = 'rotom-conversation'
      db.prepare(
        `INSERT INTO orch_binding (provider, profile, cwd, native_id, session_key, created_at, is_current)
         VALUES (?, ?, ?, ?, ?, ?, 1)`
      ).run('pi', 'pi:rotom', cwd, nativeId, 'pi-conversation', 5)
      db.prepare(
        `INSERT INTO orch_binding (provider, profile, cwd, native_id, session_key, created_at, is_current)
         VALUES (?, ?, ?, ?, ?, ?, 1)`
      ).run('rotom', 'rotom:default', cwd, nativeId, sessionKey, 10)
      recordHandoffSynced(db, {
        provider: 'pi', profile: 'pi:rotom', cwd, nativeSessionId: nativeId, syncedThroughOrdinal: 5
      })
      recordHandoffSynced(db, {
        provider: 'rotom', profile: 'rotom:default', cwd, nativeSessionId: nativeId, syncedThroughOrdinal: 3
      })

      projectSessionBinding(db, {
        sessionKey, provider: 'rotom', profile: 'rotom:default', cwd,
        catalog: { nativeSessionId: 'native-new' }, at: 20
      })

      expect(readHandoffSynced(db, {
        provider: 'pi', profile: 'pi:rotom', cwd, nativeSessionId: nativeId
      })).toBe(5)
      expect(readHandoffSynced(db, {
        provider: 'rotom', profile: 'rotom:default', cwd, nativeSessionId: nativeId
      })).toBeNull()
    })
  })

  it('keeps the legacy current binding when the Rotom identity is already tombstoned', () => {
    withSink((sink) => {
      const sessionKey = 'legacy-conversation'
      const nativeId = 'native-rotom'
      const cwd = '/tmp/ws'
      const insert = sink.handle.db.prepare(
        `INSERT INTO orch_binding (provider, profile, cwd, native_id, session_key, created_at, is_current, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      insert.run('pi', 'pi:rotom', cwd, nativeId, sessionKey, 10, 1, null)
      // Another conversation already deleted this exact Rotom identity. Its tombstone must not
      // let a migration revive the row or clear the verified legacy current binding.
      insert.run('rotom', 'rotom:default', cwd, nativeId, 'deleted-conversation', 5, 0, 15)

      projectSessionBinding(sink.handle.db, {
        sessionKey, provider: 'rotom', profile: 'rotom:default', cwd,
        catalog: { nativeSessionId: nativeId }, at: 20
      })

      const rows = sink.handle.db.prepare(
        'SELECT provider, profile, session_key, is_current, deleted_at FROM orch_binding WHERE cwd = ? ORDER BY created_at'
      ).all(cwd)
      expect(rows).toEqual([
        { provider: 'rotom', profile: 'rotom:default', session_key: 'deleted-conversation', is_current: 0, deleted_at: 15 },
        { provider: 'pi', profile: 'pi:rotom', session_key: sessionKey, is_current: 1, deleted_at: null }
      ])
      expect(readBoundNativeSession(sink.handle.db, sessionKey)).toMatchObject({
        provider: 'pi', profile: 'pi:rotom', nativeSessionId: nativeId
      })
    })
  })
})
