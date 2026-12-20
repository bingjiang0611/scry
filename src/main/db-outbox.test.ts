import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from './db-connection'
import { turnOutboxPath } from './db-outbox'

import { configureStorage } from './storage-paths'

import { deleteTurnOutboxSessionRows, initDb, recordTurn, replayDatabaseTurnOutbox, setBillingEnvProvider, turnOutboxSessionRunIds } from './db'

let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'scry-db-outbox-'))
  // Storage is injected, not read from Electron: this test owns the root.
  configureStorage({ userDataDir: root, appPath: root })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('database turn outbox', () => {
  it('durably queues a complete turn when SQLite is unavailable', () => {
    const args = {
      runId: 'run-outbox',
      sessionId: 'session-outbox',
      cwd: '/repo',
      providerId: 'claude' as const,
      runtimeProvider: 'claude_sdk' as const,
      userText: 'persist me',
      items: [{
        id: 'result-run-outbox',
        runId: 'run-outbox',
        ts: new Date().toISOString(),
        kind: 'harness' as const,
        stage: 'result',
        tokensIn: 10,
        tokensOut: 2
      }]
    }
    expect(recordTurn(args)).toBe(false)
    expect(recordTurn(args)).toBe(false)
    const dir = join(root, 'db-turn-outbox')
    const files = readdirSync(dir).filter((name) => name.endsWith('.json'))
    expect(files).toHaveLength(1)
    expect(JSON.parse(readFileSync(join(dir, files[0]), 'utf8'))).toMatchObject({
      runId: 'run-outbox',
      sessionId: 'session-outbox',
      items: [expect.objectContaining({ stage: 'result', tokensIn: 10 })]
    })
  })

  it('replays with the original clock, price version and gateway, including a frozen null gateway', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const env = (host: string) => ({ ANTHROPIC_BASE_URL: `https://${host}.example`, ANTHROPIC_AUTH_TOKEN: 'fixture' })
    try {
      for (const [runId, billingEnv] of [['gateway', env('old')], ['direct', {}], ['legacy', {}]] as const) {
        setBillingEnvProvider(() => billingEnv)
        expect(recordTurn({
          runId, cwd: '/repo', providerId: 'claude', runtimeProvider: 'claude_sdk', billingProvider: 'anthropic', userText: 'test',
          items: [{ id: `${runId}-result`, runId, ts: '', kind: 'harness', stage: 'result',
            modelUsage: [{ model: 'claude-fixture', inputTokens: 100, outputTokens: 20 }] }]
        })).toBe(false)
      }
      const legacyPath = turnOutboxPath('legacy')
      const legacy = JSON.parse(readFileSync(legacyPath, 'utf8'))
      delete legacy.recordedAtMs
      delete legacy.gatewayAccountLabel
      writeFileSync(legacyPath, JSON.stringify(legacy))
      clock.mockReturnValue(3_000)
      setBillingEnvProvider(() => env('new'))
      initDb()
      const price = db!.prepare(`INSERT INTO model_price_versions
        (id, provider, model, currency, input_per_million, output_per_million, effective_from, effective_to, source)
        VALUES (?, 'anthropic', 'claude-fixture', 'USD', 1, 1, ?, ?, 'fixture')`)
      price.run('original-rate', 0, 2_000)
      price.run('new-rate', 2_000, null)
      await replayDatabaseTurnOutbox()
      expect(db!.prepare('SELECT run_id, ts_start FROM spans ORDER BY run_id').all()).toEqual([
        { run_id: 'direct', ts_start: 1_000 }, { run_id: 'gateway', ts_start: 1_000 }, { run_id: 'legacy', ts_start: 3_000 }
      ])
      expect(db!.prepare('SELECT run_id, account_label, price_version_id, created_ts FROM usage_ledger ORDER BY run_id').all()).toEqual([
        { run_id: 'direct', account_label: null, price_version_id: 'original-rate', created_ts: 1_000 },
        { run_id: 'gateway', account_label: 'https://old.example', price_version_id: 'original-rate', created_ts: 1_000 },
        { run_id: 'legacy', account_label: 'https://new.example', price_version_id: 'new-rate', created_ts: 3_000 }
      ])
      expect(readdirSync(join(root, 'db-turn-outbox'))).toEqual([])
    } finally {
      db?.close()
      setBillingEnvProvider(() => process.env)
      clock.mockRestore()
    }
  })


  it('replays a large startup outbox in bounded event-loop batches', async () => {
    for (let index = 0; index < 7; index++) {
      expect(recordTurn({
        runId: `run-${index}`, sessionId: 'session-a', cwd: '/repo', providerId: 'qoder',
        userText: 'x', items: [{
          id: `result-${index}`, runId: `run-${index}`, ts: new Date().toISOString(),
          kind: 'harness', stage: 'result'
        }]
      })).toBe(false)
    }
    let yields = 0
    await replayDatabaseTurnOutbox({
      batchSize: 3,
      yieldControl: async () => { yields++ },
      persist: () => false
    })
    expect(yields).toBe(2)
    expect(readdirSync(join(root, 'db-turn-outbox')).filter((name) => name.endsWith('.json'))).toHaveLength(7)
  })

  it('removes only outbox rows acknowledged by the replay projection', async () => {
    for (const runId of ['accepted', 'retained']) {
      expect(recordTurn({
        runId, sessionId: 'session-a', cwd: '/repo', providerId: 'qoder',
        userText: 'x', items: [{ id: `result-${runId}`, runId, ts: new Date().toISOString(), kind: 'harness', stage: 'result' }]
      })).toBe(false)
    }
    await replayDatabaseTurnOutbox({ persist: (args) => args.runId === 'accepted' })
    expect(turnOutboxSessionRunIds(root, {
      providerId: 'qoder', cwd: '/repo', externalSessionId: 'session-a'
    })).toEqual(['retained'])
  })

  it('finds and deletes only the exact deleted session outbox rows', () => {
    const queued = (runId: string, sessionId: string) => recordTurn({
      runId,
      sessionId,
      cwd: '/repo',
      providerId: 'qoder',
      runtimeProvider: 'qoder_cli',
      userText: 'persist me',
      items: [{
        id: `result-${runId}`, runId, ts: new Date().toISOString(),
        kind: 'harness', stage: 'result', tokensIn: 1
      }]
    })
    expect(queued('run-a', 'session-a')).toBe(false)
    expect(queued('run-b', 'session-b')).toBe(false)
    const identity = { providerId: 'qoder' as const, cwd: '/repo', externalSessionId: 'session-a' }

    expect(turnOutboxSessionRunIds(root, identity)).toEqual(['run-a'])
    expect(deleteTurnOutboxSessionRows(root, identity, new Set(['run-a', 'run-b']))).toEqual({
      failed: [], preservedInvalid: 0
    })
    expect(turnOutboxSessionRunIds(root, identity)).toEqual([])
    expect(turnOutboxSessionRunIds(root, {
      providerId: 'qoder', cwd: '/repo', externalSessionId: 'session-b'
    })).toEqual(['run-b'])
  })

  it('fails closed when the outbox directory cannot be read', () => {
    const dir = join(root, 'db-turn-outbox')
    mkdirSync(dir)
    chmodSync(dir, 0o000)
    try {
      const result = deleteTurnOutboxSessionRows(
        root,
        { providerId: 'qoder', cwd: '/repo', externalSessionId: 'session-a' },
        new Set(['run-a'])
      )
      expect(result.failed).toEqual([
        expect.objectContaining({ path: dir, error: expect.stringMatching(/EACCES|permission denied/i) })
      ])
    } finally {
      chmodSync(dir, 0o700)
    }
  })

  it('preserves and reports malformed outbox rows instead of treating them as absent', () => {
    recordTurn({
      runId: 'run-valid', sessionId: 'session-a', cwd: '/repo', providerId: 'qoder',
      userText: 'x', items: [{
        id: 'result-valid', runId: 'run-valid', ts: new Date().toISOString(),
        kind: 'harness', stage: 'result'
      }]
    })
    const malformed = join(root, 'db-turn-outbox', `${'f'.repeat(64)}.json`)
    writeFileSync(malformed, '{not json')

    expect(deleteTurnOutboxSessionRows(
      root,
      { providerId: 'qoder', cwd: '/repo', externalSessionId: 'session-a' },
      new Set(['run-valid'])
    )).toEqual({ failed: [], preservedInvalid: 1 })
    expect(readFileSync(malformed, 'utf8')).toBe('{not json')
  })
})
