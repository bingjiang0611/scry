import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventSink } from './event-sink'
import { migrateOrchestrationDatabase } from './migrations'
import { openOrchestrationDatabase } from './db'
import { ORCHESTRATION_MIGRATIONS, ORCHESTRATION_SCHEMA_VERSION } from './schema'
import { acceptSessionDelegate } from '../../daemon/session-delegation'
import { ORCHESTRATION_V5_DOWNGRADE } from '../../daemon/orchestration-v5-downgrade'

const require = createRequire(import.meta.url)

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'scry-orch-v30-'))
  try {
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function openV29(userData: string) {
  const orchDir = join(userData, 'orchestration')
  mkdirSync(orchDir, { recursive: true, mode: 0o700 })
  const Database = require('better-sqlite3') as typeof import('better-sqlite3')
  const db = new Database(join(orchDir, 'orchestration.db'))
  migrateOrchestrationDatabase(db, ORCHESTRATION_MIGRATIONS.slice(0, 29))
  expect(db.pragma('user_version', { simple: true })).toBe(29)
  return db
}

describe('F51: V30 stores a durable grant revocation source and backfills fail-closed', () => {
  it('is appended after V29 with the revocation_source column and backfill', () => {
    expect(ORCHESTRATION_SCHEMA_VERSION).toBe(31)
    expect(ORCHESTRATION_MIGRATIONS).toHaveLength(31)
    const statements = ORCHESTRATION_MIGRATIONS[29]!.join(' ')
    expect(statements).toContain('revocation_source')
    expect(statements).toContain("'explicit'")
    expect(statements).toContain("'automatic'")
    expect(statements).toContain("'unknown'")
  })

  it('backfills explicit, automatic, and unprovable legacy rows without keeping event text', () => {
    withTempDir((userData) => {
      const v29 = openV29(userData)
      try {
        const insertGrant = v29.prepare(
          `INSERT INTO orch_p_session_message_grant
             (grant_id, caller_session_key, target_session_key, created_at, revoked_at, block_requests)
           VALUES (?, 'parent', 'helper', 1, ?, ?)`
        )
        insertGrant.run('g-flag-only', 10, 1)
        insertGrant.run('g-explicit-toggle', 11, 0)
        insertGrant.run('g-auto', 12, 0)
        insertGrant.run('g-pruned', 13, 0)
        insertGrant.run('g-active', null, 0)
        insertGrant.run('g-auto-flag', 14, 1)
        insertGrant.run('g-both', 15, 0)
        const insertEvent = v29.prepare(
          `INSERT INTO orch_event (event_id, at, type, stream, actor, scope, payload, principal)
           VALUES (?, ?, 'session_message.grant_revoked', 'session:parent', 'user:local', 'local', ?, 'user:local')`
        )
        insertEvent.run('ev-explicit-toggle', 11, JSON.stringify({ grantId: 'g-explicit-toggle', revokedAt: 11 }))
        insertEvent.run('ev-auto', 12, JSON.stringify({ grantId: 'g-auto', revokedAt: 12, automatic: true }))
        insertEvent.run('ev-auto-flag', 14, JSON.stringify({ grantId: 'g-auto-flag', revokedAt: 14, automatic: true }))
        insertEvent.run('ev-both-auto', 15, JSON.stringify({ grantId: 'g-both', revokedAt: 15, automatic: true }))
        insertEvent.run('ev-both-explicit', 16, JSON.stringify({ grantId: 'g-both', revokedAt: 16 }))
      } finally {
        v29.close()
      }

      const upgraded = openOrchestrationDatabase({ userDataDir: userData })
      try {
        expect(upgraded.db.pragma('user_version', { simple: true })).toBe(31)
        const rows = upgraded.db.prepare(
          `SELECT grant_id, revocation_source FROM orch_p_session_message_grant ORDER BY grant_id`
        ).all()
        expect(rows).toEqual([
          { grant_id: 'g-active', revocation_source: null },
          { grant_id: 'g-auto', revocation_source: 'automatic' },
          { grant_id: 'g-auto-flag', revocation_source: 'automatic' },
          { grant_id: 'g-both', revocation_source: 'explicit' },
          { grant_id: 'g-explicit-toggle', revocation_source: 'explicit' },
          { grant_id: 'g-flag-only', revocation_source: 'unknown' },
          { grant_id: 'g-pruned', revocation_source: 'unknown' }
        ])
      } finally {
        upgraded.close()
      }
    })
  })

  it('fails closed when a legacy revocation has no surviving proof', async () => {
    await withTempDirAsync(async (userData) => {
      const v29 = openV29(userData)
      try {
        v29.prepare(
          `INSERT INTO orch_p_session
             (session_key, provider, profile, cwd, ts, active_run_id, pending_questions, legacy, rev_seq)
           VALUES ('parent', 'claude', NULL, ?, 1, 'parent-run-id', 0, 0, 1)`
        ).run(userData)
        v29.prepare(
          `INSERT INTO orch_p_run
             (run_id, session_key, owner_actor, scope, origin, provider, profile, cwd, lifecycle,
              intent_seq, rev_seq, parent_run_id, permission_mode, hop, grant_id)
           VALUES ('parent-run-id', 'parent', 'user:local', 'local', 'local', 'claude', NULL, ?,
                   'dispatched', 1, 1, NULL, 'full_access', 0, 'grant:legacy-unprovable')`
        ).run(userData)
        v29.prepare(
          `INSERT INTO orch_p_session_message_grant
             (grant_id, caller_session_key, target_session_key, created_at, revoked_at, block_requests)
           VALUES ('grant:legacy-unprovable', 'parent', 'helper', 1, 5, 0)`
        ).run()
      } finally {
        v29.close()
      }

      const sink = EventSink.open({ userDataDir: userData })
      try {
        expect(sink.handle.db.pragma('user_version', { simple: true })).toBe(31)
        expect(sink.handle.db.prepare(
          "SELECT revocation_source FROM orch_p_session_message_grant WHERE grant_id = 'grant:legacy-unprovable'"
        ).pluck().get()).toBe('unknown')
        const result = await acceptSessionDelegate({
          caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: 'grant:legacy-unprovable' },
          request: { clientRequestId: 'legacy-unprovable', task: '无法证明自动撤销应按显式撤销处理', providerId: 'claude' }
        }, { sink, now: () => 1_700_000_000_000 })
        expect(result).toMatchObject({ status: 'rejected', code: 'target_not_allowed' })
      } finally {
        sink.close()
      }
    })
  })

  it('keeps a provably automatic revocation usable for a new delegation beside dirty history', async () => {
    await withTempDirAsync(async (userData) => {
      const v29 = openV29(userData)
      try {
        v29.prepare(
          `INSERT INTO orch_p_session
             (session_key, provider, profile, cwd, ts, active_run_id, pending_questions, legacy, rev_seq)
           VALUES ('parent', 'claude', NULL, ?, 1, 'parent-run-id', 0, 0, 1)`
        ).run(userData)
        v29.prepare(
          `INSERT INTO orch_p_run
             (run_id, session_key, owner_actor, scope, origin, provider, profile, cwd, lifecycle,
              intent_seq, rev_seq, parent_run_id, permission_mode, hop, grant_id)
           VALUES ('parent-run-id', 'parent', 'user:local', 'local', 'local', 'claude', NULL, ?,
                   'dispatched', 1, 1, NULL, 'full_access', 0, 'grant:automatic-proof')`
        ).run(userData)
        v29.prepare(
          `INSERT INTO orch_p_session_message_grant
             (grant_id, caller_session_key, target_session_key, created_at, revoked_at, block_requests)
           VALUES ('grant:automatic-proof', 'parent', 'helper', 1, 5, 0)`
        ).run()
        const insertEvent = v29.prepare(
          `INSERT INTO orch_event (event_id, at, type, stream, actor, scope, payload, principal)
           VALUES (?, 5, 'session_message.grant_revoked', 'session:parent', 'system', 'system', ?, 'system')`
        )
        insertEvent.run('ev-auto-proof', JSON.stringify({ grantId: 'grant:automatic-proof', revokedAt: 5, automatic: true }))
        insertEvent.run('ev-malformed', '{not json')
        insertEvent.run('ev-no-grant', JSON.stringify({ revokedAt: 6 }))
      } finally {
        v29.close()
      }

      const sink = EventSink.open({ userDataDir: userData })
      try {
        expect(sink.handle.db.pragma('user_version', { simple: true })).toBe(31)
        expect(sink.readView().getGrant?.('grant:automatic-proof')?.revocationSource).toBe('automatic')
        const result = await acceptSessionDelegate({
          caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: 'grant:automatic-proof' },
          request: { clientRequestId: 'automatic-proof', task: '可证明的自动撤销不阻断新委派', providerId: 'claude' }
        }, { sink, now: () => 1_700_000_000_000 })
        expect(result.status).toBe('accepted')
      } finally {
        sink.close()
      }
    })
  })

  it('upgrades past a malformed grant_revoked payload without losing valid automatic proof', () => {
    withTempDir((userData) => {
      const v29 = openV29(userData)
      try {
        const insertGrant = v29.prepare(
          `INSERT INTO orch_p_session_message_grant
             (grant_id, caller_session_key, target_session_key, created_at, revoked_at, block_requests)
           VALUES (?, 'parent', 'helper', 1, 20, 0)`
        )
        insertGrant.run('g-auto')
        insertGrant.run('g-explicit')
        insertGrant.run('g-unprovable')
        insertGrant.run('g-malformed-mention')
        const insertEvent = v29.prepare(
          `INSERT INTO orch_event (event_id, at, type, stream, actor, scope, payload, principal)
           VALUES (?, 20, 'session_message.grant_revoked', 'session:parent', 'system', 'system', ?, 'system')`
        )
        // A hand-written or corrupted payload names no grant, so it proves neither automatic nor
        // explicit revocation and must not abort the upgrade or suppress `g-auto`. Even text that
        // mentions a grant id cannot prove an automatic revocation.
        insertEvent.run('ev-malformed', '{not json')
        insertEvent.run('ev-malformed-mention', '{"grantId":"g-malformed-mention","automatic":true')
        insertEvent.run('ev-auto', JSON.stringify({ grantId: 'g-auto', revokedAt: 20, automatic: true }))
        insertEvent.run('ev-explicit', JSON.stringify({ grantId: 'g-explicit', revokedAt: 20 }))
      } finally {
        v29.close()
      }

      const upgraded = openOrchestrationDatabase({ userDataDir: userData })
      try {
        expect(upgraded.db.pragma('user_version', { simple: true })).toBe(31)
        const rows = upgraded.db.prepare(
          `SELECT grant_id, revocation_source FROM orch_p_session_message_grant ORDER BY grant_id`
        ).all()
        expect(rows).toEqual([
          { grant_id: 'g-auto', revocation_source: 'automatic' },
          { grant_id: 'g-explicit', revocation_source: 'explicit' },
          { grant_id: 'g-malformed-mention', revocation_source: 'unknown' },
          { grant_id: 'g-unprovable', revocation_source: 'unknown' }
        ])
        expect(JSON.stringify(rows)).not.toContain('not json')
      } finally {
        upgraded.close()
      }
    })
  })

  it('upgrades past a grant_revoked event missing grantId without poisoning automatic proof', () => {
    withTempDir((userData) => {
      const v29 = openV29(userData)
      try {
        const insertGrant = v29.prepare(
          `INSERT INTO orch_p_session_message_grant
             (grant_id, caller_session_key, target_session_key, created_at, revoked_at, block_requests)
           VALUES (?, 'parent', 'helper', 1, 21, 0)`
        )
        insertGrant.run('g-auto')
        insertGrant.run('g-explicit')
        insertGrant.run('g-unprovable')
        const insertEvent = v29.prepare(
          `INSERT INTO orch_event (event_id, at, type, stream, actor, scope, payload, principal)
           VALUES (?, 21, 'session_message.grant_revoked', 'session:parent', 'system', 'system', ?, 'system')`
        )
        // Valid JSON that names no grant is unprovable, not an explicit revocation of every row.
        insertEvent.run('ev-no-grant', JSON.stringify({ automatic: true, revokedAt: 21 }))
        insertEvent.run('ev-no-grant-explicit', JSON.stringify({ revokedAt: 21 }))
        insertEvent.run('ev-null-grant', JSON.stringify({ grantId: null, automatic: true, revokedAt: 21 }))
        insertEvent.run('ev-auto', JSON.stringify({ grantId: 'g-auto', revokedAt: 21, automatic: true }))
        insertEvent.run('ev-explicit', JSON.stringify({ grantId: 'g-explicit', revokedAt: 21 }))
      } finally {
        v29.close()
      }

      const upgraded = openOrchestrationDatabase({ userDataDir: userData })
      try {
        expect(upgraded.db.pragma('user_version', { simple: true })).toBe(31)
        const rows = upgraded.db.prepare(
          `SELECT grant_id, revocation_source FROM orch_p_session_message_grant ORDER BY grant_id`
        ).all()
        expect(rows).toEqual([
          { grant_id: 'g-auto', revocation_source: 'automatic' },
          { grant_id: 'g-explicit', revocation_source: 'explicit' },
          { grant_id: 'g-unprovable', revocation_source: 'unknown' }
        ])
      } finally {
        upgraded.close()
      }
    })
  })

  it('reopens a downgraded database with dirty history through V29 and V30', () => {
    withTempDir((userData) => {
      const orchDir = join(userData, 'orchestration')
      mkdirSync(orchDir, { recursive: true, mode: 0o700 })
      const Database = require('better-sqlite3') as typeof import('better-sqlite3')
      const db = new Database(join(orchDir, 'orchestration.db'))
      try {
        migrateOrchestrationDatabase(db)
        db.exec(ORCHESTRATION_V5_DOWNGRADE)
        db.pragma('user_version = 5')
        migrateOrchestrationDatabase(db, ORCHESTRATION_MIGRATIONS.slice(0, 28))
        expect(db.pragma('user_version', { simple: true })).toBe(28)
        const insertGrant = db.prepare(
          `INSERT INTO orch_p_session_message_grant
             (grant_id, caller_session_key, target_session_key, created_at, revoked_at, block_requests)
           VALUES (?, 'parent', 'helper', 1, 22, 0)`
        )
        insertGrant.run('g-auto')
        insertGrant.run('g-unprovable')
        db.prepare(
          `INSERT INTO orch_p_run
             (run_id, owner_actor, scope, origin, lifecycle, intent_seq, rev_seq, intent_command_id)
           VALUES ('wake-dirty', 'user:local', 'local', 'agent', 'cancelled', 1, 1, 'agent-wake:delegation:parent:9')`
        ).run()
        const insertEvent = db.prepare(
          `INSERT INTO orch_event (event_id, at, type, stream, run_id, actor, scope, payload, principal)
           VALUES (?, 22, ?, ?, ?, 'system', 'system', ?, 'system')`
        )
        insertEvent.run('ev-cancel-dirty', 'run.cancelled', 'run:wake-dirty', 'wake-dirty', '{not json')
        insertEvent.run('ev-grant-dirty', 'session_message.grant_revoked', 'session:parent', null, '{not json')
        insertEvent.run('ev-grant-auto', 'session_message.grant_revoked', 'session:parent', null,
          JSON.stringify({ grantId: 'g-auto', revokedAt: 22, automatic: true }))
      } finally {
        db.close()
      }

      const reopened = openOrchestrationDatabase({ userDataDir: userData })
      try {
        expect(reopened.db.pragma('user_version', { simple: true })).toBe(31)
        const wake = reopened.db.prepare(
          'SELECT terminal_seq, cancel_reason FROM orch_p_run WHERE run_id = ?'
        ).get('wake-dirty') as { terminal_seq: number | null; cancel_reason: string | null }
        expect(wake.terminal_seq).toEqual(expect.any(Number))
        expect(wake.cancel_reason).toBeNull()
        expect(reopened.db.prepare(
          `SELECT grant_id, revocation_source FROM orch_p_session_message_grant ORDER BY grant_id`
        ).all()).toEqual([
          { grant_id: 'g-auto', revocation_source: 'automatic' },
          { grant_id: 'g-unprovable', revocation_source: 'unknown' }
        ])
      } finally {
        reopened.close()
      }
    })
  })

  it('drops the V30 column through the V5 downgrade and upgrades again cleanly', () => {
    withTempDir((userData) => {
      const upgraded = openOrchestrationDatabase({ userDataDir: userData })
      try {
        upgraded.db.prepare(
          `INSERT INTO orch_p_session_message_grant
             (grant_id, caller_session_key, target_session_key, created_at, revoked_at, block_requests)
           VALUES ('g-downgrade', 'parent', 'helper', 1, 2, 1)`
        ).run()
        upgraded.db.exec(ORCHESTRATION_V5_DOWNGRADE)
        upgraded.db.pragma('user_version = 5')
      } finally {
        upgraded.close()
      }
      const reopened = openOrchestrationDatabase({ userDataDir: userData })
      try {
        expect(reopened.db.pragma('user_version', { simple: true })).toBe(31)
        expect(
          (reopened.db.prepare('PRAGMA table_info(orch_p_session_message_grant)').all() as Array<{ name: string }>)
            .map((column) => column.name)
        ).toContain('revocation_source')
      } finally {
        reopened.close()
      }
    })
  })
})

function withTempDirAsync(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'scry-orch-v30-'))
  return Promise.resolve()
    .then(() => run(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }))
}
