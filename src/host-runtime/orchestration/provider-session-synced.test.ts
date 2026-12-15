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
})
