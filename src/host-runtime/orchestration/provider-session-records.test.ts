import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { openOrchestrationDatabase } from './db'
import {
  readProviderSessions,
  recordProviderSessionNativeId,
  recordProviderSessionOpened,
  recordProviderSessionReleased
} from './provider-session-records'

function withDb(run: (db: ReturnType<typeof openOrchestrationDatabase>['db']) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'scry-provider-session-'))
  const handle = openOrchestrationDatabase({ userDataDir: dir })
  try {
    run(handle.db)
  } finally {
    handle.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

it('C1: an opened session is stored, and its release reason is readable afterwards', () => {
  withDb((db) => {
    recordProviderSessionOpened(db, {
      key: 'psession:a',
      provider: 'antigravity',
      nativeSessionId: 'native-1',
      at: 1_000
    })
    expect(readProviderSessions(db)).toEqual([
      {
        key: 'psession:a',
        provider: 'antigravity',
        sessionKey: null,
        nativeSessionId: 'native-1',
        openedAt: 1_000,
        lastUsedAt: 1_000,
        releasedAt: null,
        releaseReason: null,
        generation: 0
      }
    ])
    recordProviderSessionReleased(db, 'psession:a', 'idle', 2_000)
    expect(readProviderSessions(db)[0]).toMatchObject({ releasedAt: 2_000, releaseReason: 'idle' })
  })
})

// G1: reusing a key after a release starts a new session. The row must stop claiming it was released
// and must not keep the previous process's native id, which the new process never reported.
it('G1: reopening a released key clears the released marker and the previous native id', () => {
  withDb((db) => {
    recordProviderSessionOpened(db, {
      key: 'psession:a', provider: 'antigravity', nativeSessionId: 'old', at: 1_000
    })
    recordProviderSessionReleased(db, 'psession:a', 'idle', 2_000)
    recordProviderSessionOpened(db, {
      key: 'psession:a', provider: 'antigravity', at: 5_000, generation: 2
    })
    const rows = readProviderSessions(db)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      openedAt: 5_000, lastUsedAt: 5_000, releasedAt: null, releaseReason: null,
      nativeSessionId: null, generation: 2
    })
  })
})

// G1: the late release of the session this key replaced must not mark the replacement released.
it('G1: a release that names an older generation does not touch the newer open', () => {
  withDb((db) => {
    recordProviderSessionOpened(db, {
      key: 'psession:a', provider: 'codex', nativeSessionId: 'old', at: 1_000, generation: 1
    })
    recordProviderSessionReleased(db, 'psession:a', 'idle', 2_000, 1)
    recordProviderSessionOpened(db, {
      key: 'psession:a', provider: 'codex', nativeSessionId: 'new', at: 3_000, generation: 2
    })
    recordProviderSessionReleased(db, 'psession:a', 'idle', 4_000, 1)
    expect(readProviderSessions(db)[0]).toMatchObject({
      generation: 2, releasedAt: null, nativeSessionId: 'new'
    })
    recordProviderSessionReleased(db, 'psession:a', 'idle', 5_000, 2)
    expect(readProviderSessions(db)[0]).toMatchObject({ generation: 2, releasedAt: 5_000 })
  })
})

it('G1: a native id reported by an older generation is ignored', () => {
  withDb((db) => {
    recordProviderSessionOpened(db, {
      key: 'psession:a', provider: 'codex', at: 1_000, generation: 1
    })
    recordProviderSessionOpened(db, {
      key: 'psession:a', provider: 'codex', at: 2_000, generation: 2
    })
    recordProviderSessionNativeId(db, 'psession:a', 'late-old', 1)
    expect(readProviderSessions(db)[0].nativeSessionId).toBeNull()
    recordProviderSessionNativeId(db, 'psession:a', 'current', 2)
    expect(readProviderSessions(db)[0].nativeSessionId).toBe('current')
  })
})

// G1: the previous `native_session_id IS NULL` guard dropped the id of a reopened session, so the
// row kept naming a process that no longer existed.
it('C1: the native session id is recorded after the Provider reports it, including a new one', () => {
  withDb((db) => {
    recordProviderSessionOpened(db, { key: 'psession:a', provider: 'antigravity', at: 1_000 })
    expect(readProviderSessions(db)[0].nativeSessionId).toBeNull()
    recordProviderSessionNativeId(db, 'psession:a', 'native-1')
    recordProviderSessionNativeId(db, 'psession:a', 'native-2')
    expect(readProviderSessions(db)[0].nativeSessionId).toBe('native-2')
  })
})

it('C1: the first release reason wins, so a later eviction cannot rewrite history', () => {
  withDb((db) => {
    recordProviderSessionOpened(db, {
      key: 'psession:a', provider: 'pi', nativeSessionId: 'n', at: 1_000
    })
    recordProviderSessionReleased(db, 'psession:a', 'idle', 2_000)
    recordProviderSessionReleased(db, 'psession:a', 'error', 3_000)
    expect(readProviderSessions(db)[0]).toMatchObject({ releasedAt: 2_000, releaseReason: 'idle' })
  })
})

it('C1: the daemon status exposes each Provider session with its release reason', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { EventSink } = await import('./event-sink')
  const { buildAuthorityStatus } = await import('../../daemon/orchestration-authority-subscribe')
  const dir = mkdtempSync(join(tmpdir(), 'scry-provider-session-status-'))
  const sink = EventSink.open({ userDataDir: dir, fullfsync: false })
  try {
    recordProviderSessionOpened(sink.handle.db, {
      key: 'psession:a', provider: 'antigravity', nativeSessionId: 'native-1', at: 1_000
    })
    recordProviderSessionReleased(sink.handle.db, 'psession:a', 'idle', 2_000)
    expect(buildAuthorityStatus(sink).providerSessions).toEqual([
      {
        key: 'psession:a',
        provider: 'antigravity',
        nativeSessionId: 'native-1',
        openedAt: 1_000,
        releasedAt: 2_000,
        releaseReason: 'idle'
      }
    ])
  } finally {
    sink.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('D1: the run projection carries queue position and the held flag after the V11 migration', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { openOrchestrationDatabase } = await import('./db')
  const dir = mkdtempSync(join(tmpdir(), 'scry-queue-columns-'))
  const handle = openOrchestrationDatabase({ userDataDir: dir })
  try {
    const columns = handle.db.prepare('PRAGMA table_info(orch_p_run)').all() as Array<{ name: string }>
    const names = columns.map((column) => column.name)
    expect(names).toContain('queue_position')
    expect(names).toContain('queue_held')
  } finally {
    handle.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
