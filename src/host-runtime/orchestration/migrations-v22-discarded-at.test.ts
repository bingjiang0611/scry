import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openOrchestrationDatabase } from './db'
import { migrateOrchestrationDatabase } from './migrations'
import { ORCHESTRATION_MIGRATIONS, ORCHESTRATION_SCHEMA_VERSION } from './schema'

const require = createRequire(import.meta.url)

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'scry-orch-v22-'))
  try {
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('W28-C: the discarded-turn column is V22, because V20 can never run again', () => {
  it('keeps V20 as a permanent gap so every later migration keeps its number', () => {
    expect(ORCHESTRATION_SCHEMA_VERSION).toBe(26)
    expect(ORCHESTRATION_MIGRATIONS).toHaveLength(26)
    expect(ORCHESTRATION_MIGRATIONS[24]?.join(' ')).toContain('orch_p_message_request')
    expect(ORCHESTRATION_MIGRATIONS[19]).toEqual([])
    expect(ORCHESTRATION_MIGRATIONS[21]?.[0]).toContain('discarded_at')
    // W32-A adds V23; V22 keeps its number and its meaning.
    expect(ORCHESTRATION_MIGRATIONS[22]?.join(' ')).toContain('orch_p_session_message_grant')
    // W32-C adds V24: hop and grant_id on the run projection.
    expect(ORCHESTRATION_MIGRATIONS[23]?.join(' ')).toMatch(/hop|grant_id/)
    // W34 adds V26: the handoff cursor keyed by the whole conversation binding.
    expect(ORCHESTRATION_MIGRATIONS[25]?.join(' ')).toContain('profile TEXT NOT NULL DEFAULT')
  })

  it('upgrades a V21 database, leaves the old turns undiscarded, and keeps the bindings as they were', () => {
    withTempDir((userData) => {
      const orchDir = join(userData, 'orchestration')
      mkdirSync(orchDir, { recursive: true, mode: 0o700 })
      const dbPath = join(orchDir, 'orchestration.db')
      const Database = require('better-sqlite3') as typeof import('better-sqlite3')
      const v21 = new Database(dbPath)
      try {
        migrateOrchestrationDatabase(v21, ORCHESTRATION_MIGRATIONS.slice(0, 21))
        expect(v21.pragma('user_version', { simple: true })).toBe(21)
        expect(
          (v21.prepare('PRAGMA table_info(orch_p_turn)').all() as Array<{ name: string }>).map((c) => c.name)
        ).not.toContain('discarded_at')
        v21.exec(`
          INSERT INTO orch_p_turn (session_key, ordinal, run_id, ordinal_origin, delivery, rev_seq, author)
          VALUES ('sess-v21', 1, 'run-v21', 'native', 'queued', 1, 'user');
          INSERT INTO orch_binding (provider, profile, cwd, native_id, session_key, is_current, created_at)
          VALUES ('codex', '', '/tmp/w28c', 'native-current', 'sess-v21', 1, 111),
                 ('codex', '', '/tmp/w28c', 'native-old', 'sess-v21', 0, 222);
        `)
      } finally {
        v21.close()
      }

      const upgraded = openOrchestrationDatabase({ userDataDir: userData })
      try {
        expect(upgraded.db.pragma('user_version', { simple: true })).toBe(ORCHESTRATION_SCHEMA_VERSION)
        expect(
          (upgraded.db.prepare('PRAGMA table_info(orch_p_turn)').all() as Array<{ name: string }>).map((c) => c.name)
        ).toContain('discarded_at')
        expect(
          upgraded.db.prepare('SELECT discarded_at FROM orch_p_turn WHERE run_id = ?').get('run-v21')
        ).toEqual({ discarded_at: null })
        expect(
          upgraded.db
            .prepare('SELECT native_id, is_current, created_at FROM orch_binding WHERE session_key = ? ORDER BY native_id')
            .all('sess-v21')
        ).toEqual([
          { native_id: 'native-current', is_current: 1, created_at: 111 },
          { native_id: 'native-old', is_current: 0, created_at: 222 }
        ])
      } finally {
        upgraded.close()
      }
    })
  })
})