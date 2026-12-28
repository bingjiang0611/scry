import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openOrchestrationDatabase } from './db'
import { migrateOrchestrationDatabase } from './migrations'
import { applyEventToProjection } from './projection'
import { normalizeManagedWakeCancelReason, ORCHESTRATION_MIGRATIONS, ORCHESTRATION_SCHEMA_VERSION } from './schema'
import type { OrchestrationEventRow } from './types'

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
    expect(ORCHESTRATION_SCHEMA_VERSION).toBe(31)
    expect(ORCHESTRATION_MIGRATIONS).toHaveLength(31)
    expect(ORCHESTRATION_MIGRATIONS[24]?.join(' ')).toContain('orch_p_message_request')
    expect(ORCHESTRATION_MIGRATIONS[19]).toEqual([])
    expect(ORCHESTRATION_MIGRATIONS[21]?.[0]).toContain('discarded_at')
    // W32-A adds V23; V22 keeps its number and its meaning.
    expect(ORCHESTRATION_MIGRATIONS[22]?.join(' ')).toContain('orch_p_session_message_grant')
    // W32-C adds V24: hop and grant_id on the run projection.
    expect(ORCHESTRATION_MIGRATIONS[23]?.join(' ')).toMatch(/hop|grant_id/)
    // W34 adds V26: the handoff cursor keyed by the whole conversation binding.
    expect(ORCHESTRATION_MIGRATIONS[25]?.join(' ')).toContain('profile TEXT NOT NULL DEFAULT')
    // Scheme C adds V27: durable delegated-task reservations.
    expect(ORCHESTRATION_MIGRATIONS[26]?.join(' ')).toContain('orch_p_delegation')
    // Retention recovery adds V28: structural selection and wake-ref columns on the run projection.
    expect(ORCHESTRATION_MIGRATIONS[27]?.join(' ')).toMatch(/model_id|delegation_refs/)
    // Delivery consistency adds V29: durable terminal seq and wake cancel reason on the run projection.
    expect(ORCHESTRATION_MIGRATIONS[28]?.join(' ')).toMatch(/terminal_seq|cancel_reason/)
    // F51 adds V30: a durable revocation source on the grant projection, backfilled fail-closed.
    expect(ORCHESTRATION_MIGRATIONS[29]?.join(' ')).toMatch(/revocation_source/)
    // F49 adds V31: repair malformed managed-wake cancellation reasons persisted by earlier V29 runs.
    expect(ORCHESTRATION_MIGRATIONS[30]?.join(' ')).toContain('cancel_reason')
  })

  it('V29 backfills only structural managed-wake cancellation control fields', () => {
    withTempDir((userData) => {
      const orchDir = join(userData, 'orchestration')
      mkdirSync(orchDir, { recursive: true, mode: 0o700 })
      const dbPath = join(orchDir, 'orchestration.db')
      const Database = require('better-sqlite3') as typeof import('better-sqlite3')
      const v28 = new Database(dbPath)
      try {
        migrateOrchestrationDatabase(v28, ORCHESTRATION_MIGRATIONS.slice(0, 28))
        expect(v28.pragma('user_version', { simple: true })).toBe(28)
        const insertRun = v28.prepare(
          `INSERT INTO orch_p_run (
             run_id, owner_actor, scope, origin, lifecycle, intent_seq, rev_seq,
             intent_command_id, prompt_preview, parent_run_id
           ) VALUES (?, 'user:local', 'local', 'agent', 'cancelled', ?, ?, ?, 'preview', 'parent')`
        )
        insertRun.run('run-nonwake-secret', 1, 1, 'submit:user')
        insertRun.run('wake-arbitrary', 2, 2, 'agent-wake:delegation:parent:1')
        insertRun.run('wake-structural', 3, 3, 'agent-wake:delegation:parent:2')
        insertRun.run('wake-list', 4, 4, 'agent-wake:delegation:parent:3')
        insertRun.run('wake-malformed', 5, 5, 'agent-wake:delegation:parent:4')
        insertRun.run('nonwake-structural', 6, 6, 'submit:user2')
        insertRun.run('wake-exact', 7, 7, 'agent-wake:delegation:parent:5')
        insertRun.run('wake-merged-exact', 8, 8, 'agent-wake:delegation:parent:6')
        const insertEvent = v28.prepare(
          `INSERT INTO orch_event (event_id, at, type, stream, run_id, actor, scope, payload, principal)
           VALUES (?, ?, 'run.cancelled', ?, ?, 'system', 'system', ?, 'system')`
        )
        const events: Array<[string, string, string]> = [
          ['ev-1', 'run-nonwake-secret', JSON.stringify({ runId: 'run-nonwake-secret', reason: '用户要求停止：私密正文 secret' })],
          ['ev-2', 'wake-arbitrary', JSON.stringify({ reason: '用户停止 secret 诊断' })],
          ['ev-3', 'wake-structural', JSON.stringify({ reason: 'delegation_result_consumed:result:task-1@7' })],
          ['ev-4', 'wake-list', JSON.stringify({ reason: 'delegation_notice_consumed:question:task-1@3,question:task-2@4' })],
          ['ev-5', 'wake-malformed', JSON.stringify({ reason: 'delegation_result_consumed:not a ref secret' })],
          ['ev-6', 'nonwake-structural', JSON.stringify({ reason: 'delegation_wake_recheck_failed' })],
          ['ev-7', 'wake-exact', JSON.stringify({ reason: 'delegation_wake_recheck_failed' })],
          ['ev-8', 'wake-merged-exact', JSON.stringify({ reason: 'delegation_wake_merged' })]
        ]
        let seq = 100
        for (const [eventId, runId, payload] of events) {
          insertEvent.run(eventId, seq, `run:${runId}`, runId, payload)
          seq += 1
        }
      } finally {
        v28.close()
      }

      const upgraded = openOrchestrationDatabase({ userDataDir: userData })
      try {
        const rows = upgraded.db
          .prepare('SELECT run_id, terminal_seq, cancel_reason FROM orch_p_run ORDER BY intent_seq ASC')
          .all() as Array<{ run_id: string; terminal_seq: number | null; cancel_reason: string | null }>
        expect(rows.map((row) => [row.run_id, row.cancel_reason])).toEqual([
          ['run-nonwake-secret', null],
          ['wake-arbitrary', null],
          ['wake-structural', 'delegation_result_consumed:result:task-1@7'],
          ['wake-list', 'delegation_notice_consumed:question:task-1@3,question:task-2@4'],
          ['wake-malformed', null],
          ['nonwake-structural', null],
          ['wake-exact', 'delegation_wake_recheck_failed'],
          ['wake-merged-exact', 'delegation_wake_merged']
        ])
        expect(rows.every((row) => typeof row.terminal_seq === 'number')).toBe(true)
        const raw = JSON.stringify(upgraded.db.prepare('SELECT cancel_reason FROM orch_p_run').all())
        expect(raw).not.toContain('用户')
        expect(raw).not.toContain('私密正文')
        expect(raw).not.toContain('not a ref')
      } finally {
        upgraded.close()
      }
    })
  })

  it('V29 treats a malformed managed-wake cancellation payload as unprovable without aborting', () => {
    withTempDir((userData) => {
      const orchDir = join(userData, 'orchestration')
      mkdirSync(orchDir, { recursive: true, mode: 0o700 })
      const Database = require('better-sqlite3') as typeof import('better-sqlite3')
      const v28 = new Database(join(orchDir, 'orchestration.db'))
      try {
        migrateOrchestrationDatabase(v28, ORCHESTRATION_MIGRATIONS.slice(0, 28))
        const insertRun = v28.prepare(
          `INSERT INTO orch_p_run (
             run_id, owner_actor, scope, origin, lifecycle, intent_seq, rev_seq,
             intent_command_id, prompt_preview, parent_run_id
           ) VALUES (?, 'user:local', 'local', 'agent', 'cancelled', ?, ?, ?, 'preview', 'parent')`
        )
        insertRun.run('wake-malformed-json', 1, 1, 'agent-wake:delegation:parent:6')
        insertRun.run('wake-valid-json', 2, 2, 'agent-wake:delegation:parent:7')
        const insertEvent = v28.prepare(
          `INSERT INTO orch_event (event_id, at, type, stream, run_id, actor, scope, payload, principal)
           VALUES (?, ?, 'run.cancelled', ?, ?, 'system', 'system', ?, 'system')`
        )
        // Same corrupted/hand-written payload class V9 already guards against: unreadable JSON
        // proves no structural reason, so the managed wake's cancel_reason stays empty.
        insertEvent.run('ev-1', 100, 'run:wake-malformed-json', 'wake-malformed-json', '{not json secret')
        insertEvent.run('ev-2', 101, 'run:wake-valid-json', 'wake-valid-json',
          JSON.stringify({ reason: 'delegation_taken_over:task-1' }))
      } finally {
        v28.close()
      }

      const upgraded = openOrchestrationDatabase({ userDataDir: userData })
      try {
        expect(upgraded.db.pragma('user_version', { simple: true })).toBe(31)
        const rows = upgraded.db
          .prepare('SELECT run_id, terminal_seq, cancel_reason FROM orch_p_run ORDER BY intent_seq ASC')
          .all() as Array<{ run_id: string; terminal_seq: number | null; cancel_reason: string | null }>
        expect(rows.map((row) => [row.run_id, row.cancel_reason])).toEqual([
          ['wake-malformed-json', null],
          ['wake-valid-json', 'delegation_taken_over:task-1']
        ])
        expect(rows.every((row) => typeof row.terminal_seq === 'number')).toBe(true)
        expect(JSON.stringify(upgraded.db.prepare('SELECT cancel_reason FROM orch_p_run').all()))
          .not.toContain('not json')
      } finally {
        upgraded.close()
      }
    })
  })

  it('V29 backfill matches normalizeManagedWakeCancelReason and direct projection token by token', () => {
    const validTask512 = `t${'a'.repeat(511)}`
    const overTask513 = `t${'a'.repeat(512)}`
    const validId512 = `i${'b'.repeat(511)}`
    const overId513 = `i${'b'.repeat(512)}`
    const validPeer512 = `p${'c'.repeat(511)}`
    const overPeer513 = `p${'c'.repeat(512)}`
    const refAtLimit = Array.from({ length: 370 }, () => 'result:a@b').join(',')
    const refOverLimit = Array.from({ length: 371 }, () => 'result:a@b').join(',')
    const cases: Array<[string, string | null]> = [
      ['delegation_wake_merged', 'delegation_wake_merged'],
      ['delegation_wake_recheck_failed', 'delegation_wake_recheck_failed'],
      ['delegation_revoked', 'delegation_revoked'],
      ['delegation_taken_over', 'delegation_taken_over'],
      ['delegation_notice_withdrawn', 'delegation_notice_withdrawn'],
      ['delegation_cancelled:task-1', 'delegation_cancelled:task-1'],
      ['delegation_revoked:a._:-9,b:c', 'delegation_revoked:a._:-9,b:c'],
      ['delegation_cancelled:', null],
      ['delegation_cancelled:a,,b', null],
      ['delegation_cancelled:a,', null],
      ['delegation_cancelled:,a', null],
      ['delegation_cancelled:a,-bad', null],
      ['delegation_cancelled:a,_bad', null],
      ['delegation_cancelled:task 1', null],
      ['delegation_cancelled:task/1', null],
      [`delegation_taken_over:${validTask512}`, `delegation_taken_over:${validTask512}`],
      [`delegation_taken_over:${overTask513}`, null],
      ['delegation_result_consumed:result:task-1@7', 'delegation_result_consumed:result:task-1@7'],
      ['delegation_notice_consumed:question:t@1,message:t2@2,result:t3@3',
        'delegation_notice_consumed:question:t@1,message:t2@2,result:t3@3'],
      ["delegation_result_consumed:result:a._~!*'()+-" + '@b:c@d%e',
        "delegation_result_consumed:result:a._~!*'()+-" + '@b:c@d%e'],
      ['delegation_result_consumed:result:a@b,not-a-ref', null],
      ['delegation_result_consumed:result:a@1,foo:b@2', null],
      ['delegation_result_consumed:result:a@1,result:noatom', null],
      ['delegation_result_consumed:result:a@1,,question:b@2', null],
      ['delegation_result_consumed:result:a@1,question:b@2,', null],
      ['delegation_result_consumed:result:@7', null],
      ['delegation_result_consumed:result:a@', null],
      ['delegation_result_consumed:result:a:b@1', null],
      ['delegation_result_consumed:result:a%b@1', null],
      ['delegation_result_consumed: result:a@b', null],
      ['delegation_result_consumed:result:a@b c', null],
      ['delegation_result_consumed:result:a@b/c', null],
      ['delegation_result_consumed:result:a', null],
      ['delegation_result_consumed', null],
      ['用户要求停止 secret', null],
      [`delegation_result_consumed:result:${validId512}@${validPeer512}`,
        `delegation_result_consumed:result:${validId512}@${validPeer512}`],
      [`delegation_result_consumed:result:${overId513}@p`, null],
      [`delegation_result_consumed:result:i@${overPeer513}`, null],
      [`delegation_result_consumed:${refAtLimit}`, `delegation_result_consumed:${refAtLimit}`],
      [`delegation_result_consumed:${refOverLimit}`, null]
    ]
    for (const [reason, expected] of cases) expect(normalizeManagedWakeCancelReason(reason)).toBe(expected)

    withTempDir((userData) => {
      const orchDir = join(userData, 'orchestration')
      mkdirSync(orchDir, { recursive: true, mode: 0o700 })
      const Database = require('better-sqlite3') as typeof import('better-sqlite3')
      const v28 = new Database(join(orchDir, 'orchestration.db'))
      const direct = new Database(':memory:')
      try {
        migrateOrchestrationDatabase(v28, ORCHESTRATION_MIGRATIONS.slice(0, 28))
        migrateOrchestrationDatabase(direct)
        const insertRun = `INSERT INTO orch_p_run (
          run_id, owner_actor, scope, origin, lifecycle, intent_seq, rev_seq,
          intent_command_id, prompt_preview, parent_run_id
        ) VALUES (?, 'user:local', 'local', 'agent', 'cancelled', ?, ?, ?, 'preview', 'parent')`
        const insertOldRun = v28.prepare(insertRun)
        const insertOldEvent = v28.prepare(
          `INSERT INTO orch_event (event_id, at, type, stream, run_id, actor, scope, payload, principal)
           VALUES (?, ?, 'run.cancelled', ?, ?, 'system', 'system', ?, 'system')`
        )
        const insertDirectRun = direct.prepare(insertRun)
        cases.forEach(([reason], index) => {
          const runId = `wake-${index}`
          const commandId = `agent-wake:delegation:parent:${index}`
          insertOldRun.run(runId, index + 1, index + 1, commandId)
          insertOldEvent.run(`ev-${index}`, 100 + index, `run:${runId}`, runId, JSON.stringify({ reason }))
          insertDirectRun.run(runId, index + 1, index + 1, commandId)
          const event: OrchestrationEventRow = {
            seq: 100 + index,
            eventId: `direct-${index}`,
            at: 100 + index,
            type: 'run.cancelled',
            stream: `run:${runId}`,
            sessionKey: null,
            runId,
            cwd: null,
            commandId: null,
            actor: 'system',
            scope: 'system',
            payload: { reason },
            evidence: null,
            principal: 'system',
            via: null,
            actorRunId: null
          }
          applyEventToProjection(direct, event)
        })
      } finally {
        v28.close()
      }

      const upgraded = openOrchestrationDatabase({ userDataDir: userData })
      try {
        const read = (db: typeof upgraded.db, runId: string): string | null => (
          db.prepare('SELECT cancel_reason FROM orch_p_run WHERE run_id = ?').pluck().get(runId) as string | null
        )
        cases.forEach(([reason, expected], index) => {
          const runId = `wake-${index}`
          expect(read(upgraded.db, runId), reason).toBe(expected)
          expect(read(direct, runId), `projection ${reason}`).toBe(expected)
        })
        const stored = JSON.stringify(upgraded.db.prepare('SELECT cancel_reason FROM orch_p_run').all())
        expect(stored).not.toContain('not-a-ref')
        expect(stored).not.toContain('secret')
      } finally {
        upgraded.close()
        direct.close()
      }
    })
  })

  it('V31 repairs malformed cancel_reason values already stored by V29 without erasing unrelated history', () => {
    withTempDir((userData) => {
      const orchDir = join(userData, 'orchestration')
      mkdirSync(orchDir, { recursive: true, mode: 0o700 })
      const Database = require('better-sqlite3') as typeof import('better-sqlite3')
      const db = new Database(join(orchDir, 'orchestration.db'))
      try {
        migrateOrchestrationDatabase(db, ORCHESTRATION_MIGRATIONS.slice(0, 29))
        expect(db.pragma('user_version', { simple: true })).toBe(29)
        const insertRun = db.prepare(
          `INSERT INTO orch_p_run (
             run_id, owner_actor, scope, origin, lifecycle, intent_seq, rev_seq,
             intent_command_id, prompt_preview, parent_run_id, outcome, cancel_reason
           ) VALUES (?, 'user:local', 'local', 'agent', 'cancelled', ?, ?, ?, 'keep prompt', 'parent', ?, ?)`
        )
        insertRun.run('wake-bad-ref', 1, 1, 'agent-wake:delegation:parent:1',
          JSON.stringify({ kept: true }), 'delegation_result_consumed:result:a@b,not-a-ref')
        insertRun.run('wake-bad-task', 2, 2, 'agent-wake:delegation:parent:2', null,
          'delegation_cancelled:a,,b')
        insertRun.run('wake-valid', 3, 3, 'agent-wake:delegation:parent:3', null,
          'delegation_result_consumed:result:task-1@7')
        insertRun.run('nonwake-arbitrary', 4, 4, 'submit:user', null, 'user diagnostic secret')
        db.prepare(
          `INSERT INTO orch_event (event_id, at, type, stream, run_id, actor, scope, payload, principal)
           VALUES ('kept-event', 500, 'run.settled', 'run:unrelated', 'unrelated', 'system', 'system', ?, 'system')`
        ).run(JSON.stringify({ kept: 'user history' }))
      } finally {
        db.close()
      }

      const reopened = openOrchestrationDatabase({ userDataDir: userData })
      try {
        expect(reopened.db.pragma('user_version', { simple: true })).toBe(ORCHESTRATION_SCHEMA_VERSION)
        const rows = reopened.db.prepare(
          'SELECT run_id, cancel_reason, prompt_preview, outcome FROM orch_p_run ORDER BY intent_seq ASC'
        ).all() as Array<{ run_id: string; cancel_reason: string | null; prompt_preview: string; outcome: string | null }>
        expect(rows.map((row) => [row.run_id, row.cancel_reason])).toEqual([
          ['wake-bad-ref', null],
          ['wake-bad-task', null],
          ['wake-valid', 'delegation_result_consumed:result:task-1@7'],
          ['nonwake-arbitrary', null]
        ])
        expect(rows.every((row) => row.prompt_preview === 'keep prompt')).toBe(true)
        expect(rows[0]?.outcome).toBe(JSON.stringify({ kept: true }))
        expect(reopened.db.prepare('SELECT payload FROM orch_event WHERE event_id = ?').pluck().get('kept-event'))
          .toBe(JSON.stringify({ kept: 'user history' }))
        expect(JSON.stringify(reopened.db.prepare('SELECT cancel_reason FROM orch_p_run').all()))
          .not.toContain('secret')
      } finally {
        reopened.close()
      }
    })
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