import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EventSink } from './event-sink'
import { readHandoffSynced, recordHandoffSynced } from './provider-session-records'

// F: the cursor is keyed by the identity the production paths can name (Provider + native session
// id). It only moves forward, and it never answers for another conversation or another Provider.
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
})
