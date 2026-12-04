import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EventSink } from './event-sink'
import { readProviderSessionSynced, recordProviderSessionSynced } from './provider-session-records'

// F: the cursor says how far a Provider session already received the conversation. It only moves
// forward — a later handoff that carried fewer turns must not un-send what was already delivered.
describe('F: the Provider session handoff cursor', () => {
  const open = () => {
    const userData = mkdtempSync(join(tmpdir(), 'scry-f-synced-'))
    const sink = EventSink.open({ userDataDir: userData })
    sink.handle.db.prepare(
      `INSERT INTO orch_provider_session (key, provider, session_key, native_session_id, opened_at, last_used_at)
       VALUES ('pool-1', 'qoder', 'native:abc', 'native-1', 10, 10)`
    ).run()
    return { sink, userData }
  }

  it('starts with no cursor and moves forward only', () => {
    const { sink, userData } = open()
    try {
      expect(readProviderSessionSynced(sink.handle.db, { sessionKey: 'native:abc' })).toBeNull()
      recordProviderSessionSynced(sink.handle.db, { key: 'pool-1', syncedThroughOrdinal: 3 })
      expect(readProviderSessionSynced(sink.handle.db, { sessionKey: 'native:abc' })).toBe(3)
      // A smaller ordinal never moves it back.
      recordProviderSessionSynced(sink.handle.db, { key: 'pool-1', syncedThroughOrdinal: 1 })
      expect(readProviderSessionSynced(sink.handle.db, { sessionKey: 'native:abc' })).toBe(3)
      // A row the store has never seen answers "no cursor", which is not the same as zero.
      expect(readProviderSessionSynced(sink.handle.db, { sessionKey: 'unknown' })).toBeNull()
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('refuses a write with no identity instead of touching every row', () => {
    const { sink, userData } = open()
    try {
      recordProviderSessionSynced(sink.handle.db, {
        sessionKey: 'native:abc', nativeSessionId: 'native-1', provider: 'qoder', syncedThroughOrdinal: 4
      })
      recordProviderSessionSynced(sink.handle.db, { provider: 'qoder', syncedThroughOrdinal: 99 })
      expect(readProviderSessionSynced(sink.handle.db, { nativeSessionId: 'native-1' })).toBe(4)
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('can address the row by conversation and native session when the pool key is unknown', () => {
    const { sink, userData } = open()
    try {
      recordProviderSessionSynced(sink.handle.db, {
        sessionKey: 'native:abc', nativeSessionId: 'native-1', provider: 'qoder', syncedThroughOrdinal: 7
      })
      expect(readProviderSessionSynced(sink.handle.db, { nativeSessionId: 'native-1', provider: 'qoder' })).toBe(7)
      // The same native id under another Provider is a different session: nothing recorded there.
      expect(readProviderSessionSynced(sink.handle.db, { nativeSessionId: 'native-1', provider: 'codex' })).toBeNull()
      // No identity at all must not widen to the Provider's other conversations.
      recordProviderSessionSynced(sink.handle.db, {
        sessionKey: 'native:other', nativeSessionId: 'other-1', provider: 'qoder', syncedThroughOrdinal: 12
      })
      expect(readProviderSessionSynced(sink.handle.db, { sessionKey: null, nativeSessionId: null, provider: 'qoder' }))
        .toBeNull()
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })
})
