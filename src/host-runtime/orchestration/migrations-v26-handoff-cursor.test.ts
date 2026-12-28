import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openOrchestrationDatabase } from './db'
import { migrateOrchestrationDatabase } from './migrations'
import { ORCHESTRATION_MIGRATIONS, ORCHESTRATION_SCHEMA_VERSION } from './schema'
import { readHandoffSynced } from './provider-session-records'

const require = createRequire(import.meta.url)

/**
 * W34: V26 rebuilds `orch_handoff_cursor` on the whole binding key. An old row is carried over only
 * when exactly one current binding proves its owner; an unprovable or ambiguous row is dropped, so
 * the next handoff hands over the whole visible history instead of silently skipping a turn.
 */
describe('W34: V26 keys the handoff cursor by the conversation binding', () => {
  it('replaces the Provider+id primary key with the binding key', () => {
    expect(ORCHESTRATION_SCHEMA_VERSION).toBe(31)
    const statements = ORCHESTRATION_MIGRATIONS[25]!.join(' ')
    expect(statements).toContain('profile TEXT NOT NULL DEFAULT')
    expect(statements).toContain('PRIMARY KEY (provider, profile, cwd, native_session_id)')
    expect(statements).toContain('DROP TABLE orch_handoff_cursor')
  })

  it('upgrades V25 data: keeps a provable row and drops every unprovable one', () => {
    const userData = mkdtempSync(join(tmpdir(), 'scry-orch-v26-'))
    try {
      const orchDir = join(userData, 'orchestration')
      mkdirSync(orchDir, { recursive: true, mode: 0o700 })
      const Database = require('better-sqlite3') as typeof import('better-sqlite3')
      const v25 = new Database(join(orchDir, 'orchestration.db'))
      try {
        migrateOrchestrationDatabase(v25, ORCHESTRATION_MIGRATIONS.slice(0, 25))
        expect(v25.pragma('user_version', { simple: true })).toBe(25)
        // The old shape: Provider plus native id, with no way to name the Profile or the directory.
        expect(
          (v25.prepare('PRAGMA table_info(orch_handoff_cursor)').all() as Array<{ name: string }>).map((c) => c.name)
        ).toEqual(['provider', 'native_session_id', 'session_key', 'synced_through_ordinal', 'updated_at'])
        v25.exec(`
          INSERT INTO orch_binding (provider, profile, cwd, native_id, session_key, is_current, created_at)
          VALUES ('pi', 'profile-a', '/w', 'native-provable', 'conversation-a', 1, 1),
                 ('codex', '', '/w', 'native-amb-1', 'conversation-b', 1, 1),
                 ('codex', 'profile-b', '/w2', 'native-amb-2', 'conversation-b', 1, 1);
          INSERT INTO orch_handoff_cursor (provider, native_session_id, session_key, synced_through_ordinal, updated_at)
          VALUES ('pi', 'native-provable', 'conversation-a', 4, 10),
                 ('codex', 'native-ambiguous', 'conversation-b', 7, 11),
                 ('pi', 'native-no-binding', 'conversation-z', 3, 12),
                 ('pi', 'native-orphan', NULL, 2, 13);
        `)
      } finally {
        v25.close()
      }

      const upgraded = openOrchestrationDatabase({ userDataDir: userData })
      try {
        expect(upgraded.db.pragma('user_version', { simple: true })).toBe(31)
        expect(upgraded.db.prepare(
          `SELECT provider, profile, cwd, native_session_id, session_key, synced_through_ordinal
           FROM orch_handoff_cursor ORDER BY native_session_id`
        ).all()).toEqual([{
          provider: 'pi', profile: 'profile-a', cwd: '/w', native_session_id: 'native-provable',
          session_key: 'conversation-a', synced_through_ordinal: 4
        }])
        // The provable row answers for its own binding...
        expect(readHandoffSynced(upgraded.db, {
          provider: 'pi', profile: 'profile-a', cwd: '/w', nativeSessionId: 'native-provable'
        })).toBe(4)
        // ...and an ambiguous or ownerless old row is no cursor, so the handoff hands over everything.
        expect(readHandoffSynced(upgraded.db, {
          provider: 'codex', profile: '', cwd: '/w', nativeSessionId: 'native-ambiguous'
        })).toBeNull()
        expect(readHandoffSynced(upgraded.db, {
          provider: 'codex', profile: 'profile-b', cwd: '/w2', nativeSessionId: 'native-ambiguous'
        })).toBeNull()
        expect(readHandoffSynced(upgraded.db, { provider: 'pi', nativeSessionId: 'native-no-binding' })).toBeNull()
        expect(readHandoffSynced(upgraded.db, { provider: 'pi', nativeSessionId: 'native-orphan' })).toBeNull()
      } finally {
        upgraded.close()
      }
    } finally {
      rmSync(userData, { recursive: true, force: true })
    }
  })
})