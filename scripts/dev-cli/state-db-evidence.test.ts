import { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decodeConversation } from '../../src/main/conversation-schema'
import { readConversationHistoryItem } from '../../src/main/conversation-history'
import { readPiNativeHistory } from '../../src/main/pi-native-history'
import { dbExec, dbExplain, dbIntegrity, dbQuery, dbSchema, dbTables, probeNodeSqlite, readDatabase, resolveTarget } from './db.mjs'
import { runAssert, runEvidence, runInspect, runTimeline, runWatch } from './evidence.mjs'
import { captureProcessIdentity, createInstanceLayout, removeInstanceRecord, saveInstance } from './registry.mjs'
import { dumpReproBundle, isSensitiveAuthPath, seedInstance, stateDiff, stateInspect, stateRead, stateRemove, stateSnapshot, stateWrite } from './state.mjs'

let repoRoot: string
let instance: ReturnType<typeof createInstanceLayout>
let target: { repoRoot: string; id: string }
let userData: string
let dbFile: string
let orchFile: string

beforeEach(() => {
  repoRoot = mkdtempSync('/tmp/scry-w1c-repo-')
  instance = createInstanceLayout({ repoRoot, kind: 'app', homeMode: 'empty', providerMode: 'none' })
  saveInstance(repoRoot, { ...instance, state: 'stopped', buildId: 'fixture-build' })
  target = { repoRoot, id: instance.id }
  userData = instance.userDataDir
  dbFile = join(userData, 'scry.db')
  mkdirSync(join(userData, 'orchestration'))
  mkdirSync(join(userData, 'logs'))
  orchFile = join(userData, 'orchestration', 'orchestration.db')
})

afterEach(() => {
  vi.unstubAllEnvs()
  removeInstanceRecord(repoRoot, instance.id)
  rmSync(instance.root, { recursive: true, force: true })
  rmSync(repoRoot, { recursive: true, force: true })
})

function database(path: string, sql: string) {
  const conn = new DatabaseSync(path)
  try { conn.exec(sql) } finally { conn.close() }
}

function lockedDatabase() {
  const conn = new DatabaseSync(orchFile)
  conn.exec('PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; CREATE TABLE example (id INTEGER); INSERT INTO example VALUES (1)')
  return conn
}

function trackedLifecycle(stop: () => void, activeRuns = 0) {
  let running = true
  return {
    checkActiveRuns: vi.fn(() => ({ activeRuns, running })),
    stopDaemon: vi.fn(() => { stop(); running = false }),
    startDaemon: vi.fn(() => { running = true })
  }
}

function logs(name: string, ...records: object[]) {
  writeFileSync(join(instance.observerDir, `${name}.jsonl`), records.map(record => `${JSON.stringify(record)}\n`).join(''))
}

function gitWrapper(script: string) {
  const bin = join(repoRoot, 'git-wrapper')
  mkdirSync(bin)
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nexport PATH="$SCRY_TEST_GIT_PATH"\n${script}\nexec git "$@"\n`, { mode: 0o700 })
  vi.stubEnv('SCRY_TEST_GIT_PATH', process.env.PATH!)
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)
}

describe('node:sqlite and offline coordination', () => {
  it('probes SQLite and preserves signed 64-bit integers, safe integers and BLOBs', async () => {
    expect(probeNodeSqlite()).toMatchObject({ available: true, version: expect.stringMatching(/^\d+\.\d+\.\d+/) })
    database(dbFile, "CREATE TABLE data AS SELECT 9007199254740993 AS large, -9223372036854775808 AS negative, 9007199254740991 AS safe, x'0001ff' AS blob")
    const query = await dbQuery({ ...target, sql: 'SELECT * FROM data' })
    expect(JSON.parse(JSON.stringify(query)).rows).toEqual([{
      large: { $type: 'bigint', value: '9007199254740993' }, negative: { $type: 'bigint', value: '-9223372036854775808' },
      safe: 9007199254740991, blob: { $type: 'blob', bytes: 3, base64: 'AAH/' }
    }])
  })

  it('bounds row count and UTF-8 bytes, marking a truncated BLOB', async () => {
    database(dbFile, 'CREATE TABLE data (i INTEGER); INSERT INTO data VALUES (1), (2)')
    const query = await dbQuery({ ...target, sql: 'SELECT i, zeroblob(10000) AS blob FROM data', limit: 1, maxBytes: 120 })
    expect(query).toMatchObject({ truncated: true, rows: [{ i: 1, blob: { $type: 'blob', bytes: 10000, truncated: true } }] })
    expect(query.bytes).toBe(Buffer.byteLength(JSON.stringify(query.rows)))
    expect(query.bytes).toBeLessThanOrEqual(120)
    expect(await dbQuery({ ...target, sql: `SELECT '${'字'.repeat(100)}' AS text`, maxBytes: 100 })).toEqual({ rows: [], bytes: 2, truncated: true })
    expect(await dbQuery({ ...target, sql: 'SELECT * FROM data', limit: 1 })).toMatchObject({ rows: [{ i: 1 }], truncated: true })
  })

  it('does not create a missing database and does not run extra SQL or writable queries', async () => {
    await expect(dbQuery({ ...target, sql: 'SELECT 1' })).rejects.toMatchObject({ code: 'db_not_found', exitCode: 2 })
    expect(existsSync(dbFile)).toBe(false)
    database(dbFile, 'CREATE TABLE data (x INTEGER)')
    await expect(dbQuery({ ...target, sql: 'SELECT 1; DELETE FROM data' })).rejects.toMatchObject({ code: 'multiple_sql_statements' })
    await expect(dbQuery({ ...target, sql: 'WITH work AS (SELECT 1) INSERT INTO data SELECT * FROM work' })).rejects.toMatchObject({ details: { errcode: 8 } })
    expect(await dbTables(target)).toMatchObject({ rows: [{ name: 'data' }] })
    expect(await dbSchema({ ...target, table: 'data' })).toMatchObject({ rows: [{ sql: 'CREATE TABLE data (x INTEGER)' }] })
    expect(await dbExplain({ ...target, sql: 'SELECT * FROM data' })).toMatchObject({ rows: [{ detail: 'SCAN data' }] })
    expect(await dbIntegrity(target)).toMatchObject({ healthy: true })
  })

  it('reads production-mode WAL snapshots without creating sidecars for a closed database', async () => {
    await dbExec({ ...target, sql: 'CREATE TABLE data (x INTEGER); INSERT INTO data VALUES (1)' })
    const conn = new DatabaseSync(dbFile)
    const realRead = { ...resolveTarget(target), targetReal: true }
    const read = () => readDatabase(realRead, 'main', db => db.prepare('SELECT x FROM data ORDER BY x').all())
    try {
      conn.exec('PRAGMA journal_mode = WAL; INSERT INTO data VALUES (2)')
      expect(read()).toEqual([{ x: 1 }, { x: 2 }])
    } finally { conn.close() }
    expect(existsSync(`${dbFile}-wal`)).toBe(false)
    expect(existsSync(`${dbFile}-shm`)).toBe(false)
    expect(read()).toEqual([{ x: 1 }, { x: 2 }])
    expect(existsSync(`${dbFile}-wal`)).toBe(false)
    expect(existsSync(`${dbFile}-shm`)).toBe(false)
  })

  it('reports a real exclusive WAL lock, then reads after offline stop and confirms restart', async () => {
    const conn = lockedDatabase()
    let closed = false
    try {
      const query = { ...target, db: 'orch' as const, sql: 'SELECT id FROM example' }
      await expect(dbQuery(query)).rejects.toMatchObject({ code: 'orchestration_exclusive_lock', hint: expect.stringContaining('--offline'),
        details: { message: expect.stringContaining('locked'), errcode: 5, errstr: expect.any(String) } })
      expect(stateInspect(target).orchestration).toMatchObject({ status: 'partial', reason: 'exclusive_lock', data: null })
      const lifecycleHooks = trackedLifecycle(() => { conn.close(); closed = true })
      await expect(dbQuery({ ...query, offline: true, lifecycleHooks })).resolves.toMatchObject({ rows: [{ id: 1 }] })
      expect(lifecycleHooks.stopDaemon).toHaveBeenCalledOnce()
      expect(lifecycleHooks.startDaemon).toHaveBeenCalledOnce()
      expect(lifecycleHooks.checkActiveRuns).toHaveBeenCalledTimes(2)
    } finally { if (!closed) conn.close() }
  })

  it('refuses active runs before taking the daemon down; restarts after an offline SQL failure', async () => {
    database(orchFile, 'CREATE TABLE example (id INTEGER)')
    const query = { ...target, db: 'orch' as const, offline: true, sql: 'SELECT * FROM missing_table' }
    const active = trackedLifecycle(() => {}, 1)
    await expect(dbQuery({ ...query, lifecycleHooks: active })).rejects.toMatchObject({ code: 'active_runs', exitCode: 5 })
    expect(active.stopDaemon).not.toHaveBeenCalled()
    const idle = trackedLifecycle(() => {})
    await expect(dbQuery({ ...query, lifecycleHooks: idle })).rejects.toMatchObject({ details: { errcode: 1, message: 'no such table: missing_table' } })
    expect(idle.startDaemon).toHaveBeenCalledOnce()
    await expect(dbQuery({ ...query, sql: 'SELECT 1', lifecycleHooks: { ...idle, startDaemon: () => {} } })).rejects.toMatchObject({ code: 'daemon_restart_unverified' })
  })

  it('rolls back every statement on constraint failure and supports SQL files and bound parameters', async () => {
    database(dbFile, 'CREATE TABLE data (id INTEGER PRIMARY KEY, label TEXT)')
    await expect(dbExec({ ...target, sql: "INSERT INTO data VALUES (1, 'one'); INSERT INTO data VALUES (1, 'duplicated')" }))
      .rejects.toMatchObject({ code: 'sqlite_error', details: { errcode: 1555, message: expect.stringContaining('UNIQUE constraint failed') } })
    expect((await dbQuery({ ...target, sql: 'SELECT * FROM data' })).rows).toEqual([])
    const file = join(repoRoot, 'insert.sql')
    writeFileSync(file, '-- comment\nINSERT INTO data VALUES (:id, :label); -- tail\n')
    const { statements } = await dbExec({ ...target, file, params: { id: 5, label: "it's a literal ; --" } })
    expect(statements).toEqual([{ changes: 1, lastInsertRowid: 5 }])
    expect((await dbQuery({ ...target, sql: 'SELECT label FROM data WHERE id = ?', params: [5] })).rows).toEqual([{ label: "it's a literal ; --" }])
    await expect(dbExec({ ...target, sql: 'DELETE FROM data; COMMIT; SELECT 1' })).rejects.toMatchObject({ code: 'unsafe_exec_sql' })
    await expect(dbExec({ ...target, sql: `ATTACH DATABASE '${join(repoRoot, 'leak.db')}' AS extra` })).rejects.toMatchObject({ code: 'unsafe_exec_sql' })
    expect(existsSync(join(repoRoot, 'leak.db'))).toBe(false)
    expect((await dbQuery({ ...target, sql: 'SELECT id FROM data' })).rows).toEqual([{ id: 5 }])
  })

  it('warns about a verified live daemon and rejects real, linked and hard-linked writes', async () => {
    database(dbFile, 'CREATE TABLE data (i INTEGER)')
    writeFileSync(join(userData, 'daemon', 'daemon.lock'), JSON.stringify(captureProcessIdentity(process.pid)))
    expect(await dbExec({ ...target, sql: 'INSERT INTO data VALUES (1)' })).toMatchObject({ meta: { warnings: [expect.stringContaining('db-connection.ts')] } })
    await expect(dbExec({ repoRoot, targetReal: true, sql: 'DELETE FROM data' })).rejects.toMatchObject({ exitCode: 4 })
    await expect(dbQuery({ repoRoot, targetReal: true, offline: true, sql: 'SELECT 1' })).rejects.toMatchObject({ exitCode: 4 })
    const other = join(repoRoot, 'unrelated.db')
    linkSync(dbFile, other)
    await expect(dbExec({ ...target, sql: 'DELETE FROM data' })).rejects.toMatchObject({ code: 'unsafe_database_path', exitCode: 4 })
    expect((await dbQuery({ ...target, sql: 'SELECT * FROM data' })).rows).toEqual([{ i: 1 }])
    symlinkSync(other, `${dbFile}-wal`)
    await expect(dbQuery({ ...target, sql: 'SELECT * FROM data' })).rejects.toMatchObject({ code: 'unsafe_database_path', exitCode: 4 })
  })
})

describe('state, snapshot and seeds', () => {
  it('guards production, traversal, dangling/external symlinks and in-root aliases of auth files', () => {
    expect(() => stateWrite({ repoRoot, targetReal: true, relPath: 'projects.json', content: '[]' })).toThrow(expect.objectContaining({ exitCode: 4 }))
    expect(() => stateRemove({ repoRoot, targetReal: true, relPath: 'projects.json' })).toThrow(expect.objectContaining({ exitCode: 4 }))
    symlinkSync(repoRoot, join(userData, 'escape'))
    symlinkSync(join(repoRoot, 'missing'), join(userData, 'dangling'))
    for (const relPath of ['escape/new.json', 'dangling', 'new/../abuse.json', '/absolute']) {
      expect(() => stateWrite({ ...target, relPath, content: 'no' })).toThrow(expect.objectContaining({ exitCode: 4 }))
    }
    expect(existsSync(join(repoRoot, 'new.json'))).toBe(false)
    stateWrite({ ...target, relPath: 'auth.json', value: { token: 'fixture' } })
    symlinkSync(join(userData, 'auth.json'), join(userData, 'public.json'))
    expect(() => stateRead({ ...target, relPath: 'public.json' })).toThrow(expect.objectContaining({ exitCode: 4 }))
    expect(stateWrite({ ...target, relPath: 'sub/example.json', value: { a: 1 } }).bytes).toBeGreaterThan(0)
    expect(JSON.parse(stateRead({ ...target, relPath: 'sub/example.json' }).content)).toEqual({ a: 1 })
    expect(stateRemove({ ...target, relPath: 'sub/example.json' }).removed).toBe(true)
    expect(stateRemove({ ...target, relPath: 'sub/example.json' }).removed).toBe(false)
  })

  it('diffs equal counts with changed row values, file additions/edits/removals and duplicate log lines', async () => {
    database(dbFile, 'CREATE TABLE data (i INTEGER); INSERT INTO data VALUES (1), (1)')
    const beforePath = join(repoRoot, 'before.json')
    const afterPath = join(repoRoot, 'after.json')
    const daemonLog = join(userData, 'logs', 'daemon.log')
    writeFileSync(daemonLog, 'same\n')
    const locks = lockedDatabase()
    try {
      stateWrite({ ...target, relPath: 'edit.json', value: 1 })
      stateWrite({ ...target, relPath: 'remove.json', value: 1 })
      const before = await stateSnapshot({ ...target, outPath: beforePath })
      expect(before.sources.orchestration).toMatchObject({ status: 'partial', reason: 'exclusive_lock' })
      expect(before.sources.main).toMatchObject({ status: 'exact', buildId: 'fixture-build', data: { tables: { data: { rows: 2 } } } })
      const same = stateDiff({ beforePath, afterPath: beforePath })
      expect(same.main.status).toBe('unchanged')
      expect(same.orchestration.status).toBe('indeterminate')
      await dbExec({ ...target, sql: 'UPDATE data SET i = 2 WHERE rowid = 1' })
      stateWrite({ ...target, relPath: 'edit.json', value: 2 })
      stateWrite({ ...target, relPath: 'add.json', value: 1 })
      stateRemove({ ...target, relPath: 'remove.json' })
      appendFileSync(daemonLog, 'same\nnew\n')
      await stateSnapshot({ ...target, outPath: afterPath })
      expect(stateDiff({ beforePath, afterPath })).toMatchObject({
        files: { status: 'changed', data: { added: ['add.json'], changed: ['edit.json'], removed: ['remove.json'] } },
        main: { status: 'changed', data: { data: { before: 2, after: 2, added: 1, removed: 1 } } },
        daemonLog: { status: 'changed', data: { added: ['same', 'new'], removedCount: 0 } }, orchestration: { status: 'indeterminate' }
      })
    } finally { locks.close() }
  })

  it('diffs an archive increment even without usable DB or daemon log evidence', async () => {
    const beforePath = join(repoRoot, 'before.json')
    const afterPath = join(repoRoot, 'after.json')
    await stateSnapshot({ ...target, outPath: beforePath })
    seedInstance({ ...target, preset: 'multi-turn-history' })
    await stateSnapshot({ ...target, outPath: afterPath })
    expect(stateDiff({ beforePath, afterPath })).toMatchObject({
      archives: { status: 'changed', data: { turnDelta: 3 } }, main: { status: 'indeterminate' }, daemonLog: { status: 'indeterminate' }
    })
  })

  it('coordinates a consistent snapshot, but absent sources remain indeterminate', async () => {
    const conn = lockedDatabase()
    let closed = false
    try {
      const outPath = join(repoRoot, 'snapshot.json')
      const lifecycleHooks = trackedLifecycle(() => { conn.close(); closed = true })
      const snapshot = await stateSnapshot({ ...target, consistent: true, lifecycleHooks, outPath })
      expect(snapshot).toMatchObject({ consistency: 'daemon-quiesced', sources: { orchestration: { status: 'exact', data: { tables: { example: { rows: 1 } } } }, main: { status: 'unavailable' } } })
      expect(stateDiff({ beforePath: outPath, afterPath: outPath }).main.status).toBe('indeterminate')
      expect(lifecycleHooks.startDaemon).toHaveBeenCalledOnce()
    } finally { if (!closed) conn.close() }
  })

  it('seeds all six presets; verifies catalog, Git, product conversation and Pi readers', async () => {
    seedInstance({ ...target, preset: 'git-workspace' })
    const history = seedInstance({ ...target, preset: 'multi-turn-history' })
    seedInstance({ ...target, preset: 'legacy-catalog' })
    const pi = seedInstance({ ...target, preset: 'pi-native-v3' })
    const outbox = seedInstance({ ...target, preset: 'pending-outbox' })
    seedInstance({ ...target, preset: 'large-history', args: { turns: 12, bodyBytes: 2048 } })
    seedInstance({ ...target, preset: 'pending-outbox' })
    const inspection = stateInspect(target)
    expect(inspection).toMatchObject({ conversations: { status: 'exact', data: { count: 2 } },
      archives: { status: 'exact', data: { files: 15, turns: 15 } }, outbox: { status: 'exact', data: { count: 1 } },
      catalogs: { 'projects.json': { data: [{ cwd: instance.workspace }] }, 'app-sessions.json': { data: expect.arrayContaining([
        expect.objectContaining({ providerId: 'pi', externalSessionId: pi.sessionId }), expect.objectContaining({ preview: 'Legacy catalog without provider identity' })
      ]) } } })
    const conversation = decodeConversation(JSON.parse(readFileSync(join(userData, 'conversations', `${history.conversationId}.json`), 'utf8')))
    expect(conversation.turns).toHaveLength(3)
    await expect(readConversationHistoryItem(userData, conversation, conversation.turns[0].items[1])).resolves.toContain('Fixture answer 1')
    const native = await readPiNativeHistory({ cwd: instance.workspace, sessionRoot: join(instance.homeDir, '.pi', 'agent', 'sessions'), sessionId: pi.sessionId! })
    expect(JSON.stringify(native)).toContain('Fixture Pi response')
    expect(JSON.parse(readFileSync(outbox.path!, 'utf8'))).toMatchObject({ runId: outbox.runId, items: [expect.objectContaining({ text: 'Fixture reply' })] })
    const git = spawnSync('git', ['status', '--porcelain'], { cwd: instance.workspace, encoding: 'utf8' })
    expect(git.status).toBe(0)
    expect(git.stdout).toContain(' M scry-fixture.txt')
    expect(git.stdout).toContain('?? scry-fixture-untracked.txt')
  })

  it('rolls back a Git fixture when commit fails and can seed the same workspace again', () => {
    const sentinel = join(instance.workspace, 'keep.txt')
    writeFileSync(sentinel, 'keep this file')
    gitWrapper(`if [ "$SCRY_TEST_FAIL_COMMIT" = 1 ]; then
      for arg; do
        if [ "$arg" = commit ]; then
          git rev-parse --git-dir >&2 || exit 2
          test -f scry-fixture.txt || exit 2
          echo 'injected commit failure' >&2
          exit 1
        fi
      done
    fi`)
    vi.stubEnv('SCRY_TEST_FAIL_COMMIT', '1')
    const seed = { ...target, preset: 'git-workspace' }
    expect(() => seedInstance(seed)).toThrow(expect.objectContaining({ code: 'seed_git_failed', details: expect.stringContaining('injected commit failure') }))
    expect(readdirSync(instance.workspace)).toEqual(['keep.txt'])
    expect(readFileSync(sentinel, 'utf8')).toBe('keep this file')

    vi.stubEnv('SCRY_TEST_FAIL_COMMIT', '0')
    seedInstance(seed)
    const git = spawnSync('git', ['status', '--porcelain'], { cwd: instance.workspace, encoding: 'utf8' })
    expect(git.status).toBe(0)
    expect(git.stdout).toContain(' M scry-fixture.txt')
    expect(git.stdout).toContain('?? scry-fixture-untracked.txt')
    expect(readFileSync(sentinel, 'utf8')).toBe('keep this file')
  })

  it('exports only scrubbed bundle data, including when secrets appear in logs or unrelated JSON', () => {
    const secret = 'synthetic-value-that-must-not-leave'
    for (const relPath of ['auth.json', 'local-enrollment.json', 'provider-auth/envelope.json', 'identity-key.pem', 'myCredentials.json', 'tokens.json', 'daemon-client.json']) {
      expect(isSensitiveAuthPath(relPath)).toBe(true)
      stateWrite({ ...target, relPath, content: secret })
    }
    expect(isSensitiveAuthPath('projects.json')).toBe(false)
    stateWrite({ ...target, relPath: 'projects.json', value: [{ opaque: secret }] })
    appendFileSync(join(userData, 'logs', 'daemon.log'), `error in request: ${secret}\n`)
    logs('console', { ts: '2024-01-01T00:00:01Z', level: 'error', text: secret })
    const outDir = join(repoRoot, 'bundle')
    expect(dumpReproBundle({ ...target, outDir })).toMatchObject({ excludedAuthPaths: expect.arrayContaining(['auth.json', 'local-enrollment.json', 'provider-auth']) })
    expect(readdirSync(outDir)).toEqual(expect.arrayContaining(['instance.json', 'snapshot.json', 'redactions.json', 'logs-daemon.log', 'obs-console.jsonl']))
    for (const file of readdirSync(outDir)) expect(readFileSync(join(outDir, file), 'utf8')).not.toContain(secret)
  })
})

describe('run diagnostics', () => {
  it('ignores host Git filters but reports disabled repository-local filters', async () => {
    seedInstance({ ...target, preset: 'git-workspace' })
    const home = join(repoRoot, 'git-home')
    mkdirSync(home)
    writeFileSync(join(home, '.gitconfig'), '[filter "lfs"]\n\tclean = git-lfs clean\n')
    const system = join(repoRoot, 'gitconfig-system')
    writeFileSync(system, '[filter "lfs"]\n\tprocess = git-lfs filter-process\n')
    vi.stubEnv('HOME', home)
    vi.stubEnv('SCRY_TEST_GIT_CONFIG_SYSTEM', system)
    gitWrapper('export GIT_CONFIG_SYSTEM="$SCRY_TEST_GIT_CONFIG_SYSTEM"')
    const git = (...args: string[]) => spawnSync('git', args, { cwd: instance.workspace, encoding: 'utf8' })
    expect(git('config', '--global', '--get', 'filter.lfs.clean').stdout.trim()).toBe('git-lfs clean')
    expect(git('config', '--system', '--get', 'filter.lfs.process').stdout.trim()).toBe('git-lfs filter-process')

    const options = { ...target, runId: 'fixture-run' }
    expect((await runEvidence(options)).workspace).toMatchObject({ status: 'exact', data: { filtersDisabled: false } })
    expect(git('config', '--local', 'filter.fixture.clean', 'false').status).toBe(0)
    expect((await runEvidence(options)).workspace).toMatchObject({ status: 'partial', reason: 'git_filters_disabled', data: { filtersDisabled: true } })
  })
  it('correlates archive, conversation, both SQLite IDs, workspace, timeline and assertions', async () => {
    seedInstance({ ...target, preset: 'git-workspace' })
    const { runId, sessionId, conversationId } = seedInstance({ ...target, preset: 'multi-turn-history' })
    database(dbFile, `CREATE TABLE spans (id TEXT, run_id TEXT); INSERT INTO spans VALUES ('span-a', '${runId}'), ('span-b', 'orch-id'), ('unrelated', 'elsewhere')`)
    database(orchFile, `CREATE TABLE orch_p_run (run_id TEXT, app_run_id TEXT, session_key TEXT);
      INSERT INTO orch_p_run VALUES ('orch-id', '${runId}', 'session-key');
      CREATE TABLE orch_legacy_run (ledger_run_id TEXT, run_id TEXT); INSERT INTO orch_legacy_run VALUES ('legacy-span-id', 'orch-id');
      CREATE TABLE orch_p_session (session_key TEXT, provider TEXT); INSERT INTO orch_p_session VALUES ('session-key', 'codex');
      CREATE TABLE orch_handoff_cursor (session_key TEXT, provider TEXT, native_session_id TEXT);
      INSERT INTO orch_handoff_cursor VALUES ('session-key', 'codex', '${sessionId}');
      CREATE TABLE orch_provider_session (key TEXT, session_key TEXT, provider TEXT, native_session_id TEXT);
      INSERT INTO orch_provider_session VALUES ('provider-key', NULL, 'codex', '${sessionId}'), ('unrelated', NULL, 'pi', '${sessionId}')`)
    const evidence = await runEvidence({ ...target, runId: 'orch-id' })
    expect(evidence).toMatchObject({ linkedRunIds: expect.arrayContaining([runId, 'orch-id']),
      conversations: { status: 'exact', data: { records: [{ data: { id: conversationId, turns: [{ runId }] } }] } },
      archives: { status: 'exact', data: { records: [{ data: { turns: [{ runId, items: [{ text: expect.stringContaining('Fixture answer 3') }] }] } }] } },
      main: { status: 'exact', data: { tables: { spans: { rows: [{ id: 'span-a' }, { id: 'span-b' }] } } } },
      orchestration: { status: 'exact', data: { tables: { orch_p_run: { rows: [{ run_id: 'orch-id', app_run_id: runId }] },
        orch_p_session: { rows: [{ session_key: 'session-key' }] }, orch_handoff_cursor: { rows: [{ native_session_id: sessionId }] },
        orch_provider_session: { rows: [{ key: 'provider-key' }] } } } },
      workspace: { status: 'exact', data: { unstagedDiffStat: expect.stringContaining('scry-fixture.txt') } }
    })
    expect((await runEvidence({ ...target, runId: runId! })).linkedRunIds).toEqual(expect.arrayContaining([runId, 'orch-id', 'legacy-span-id']))
    const ts = '2024-01-01T00:00:12Z'
    logs('console', { ts, runId, level: 'error', message: 'console failure' }, { ts, runId: 'foreign', level: 'info' })
    logs('lifecycle', { ts: '2024-01-01T00:00:10Z', runId, event: 'subscriptions_enabled', subscriptions: { console: true, exceptions: true } })
    logs('exceptions')
    logs('faults', { ts: '2024-01-01T00:00:13Z', observedRunId: runId, triggered: true })
    writeFileSync(join(userData, 'logs', 'daemon.log'), `2024-01-01T00:00:11Z runId=${runId} completed\n`)
    mkdirSync(join(instance.root, 'fault'))
    writeFileSync(join(instance.root, 'fault', 'arm.json'), JSON.stringify({ token: 'arm-identity', kind: 'send-lost', phase: 'after-commit' }))
    writeFileSync(join(instance.root, 'fault', 'receipt.json'), JSON.stringify({ token: 'arm-identity', observedRunId: runId, triggerCount: 1 }))
    const timeline = runTimeline({ ...target, runId, limit: 5 })
    expect(timeline.events.map(event => event.source)).toEqual(['obs/lifecycle.jsonl', 'daemon.log', 'obs/console.jsonl', 'obs/faults.jsonl', 'fault/receipt.json'])
    expect(timeline.events.at(-1)?.data).toEqual({ kind: 'send-lost', phase: 'after-commit', observedRunId: runId, triggerCount: 1, timestampSource: 'file_mtime' })
    await expect(runInspect(target)).resolves.toMatchObject({ buildId: 'fixture-build', providerMode: 'none', observerErrors: { count: 1, status: 'exact' } })
    const specs = [
      { type: 'db-row-exists', sql: 'SELECT * FROM spans WHERE run_id = ?', params: [runId!] },
      { type: 'file-exists', relPath: 'projects.json' },
      { type: 'file-contains', relPath: 'projects.json', text: instance.workspace },
      { type: 'state-equals', relPath: 'projects.json', value: [{ cwd: instance.workspace, lastOpenedAt: 1_700_000_000_000 }] },
      { type: 'zero-leftover-locks' }
    ] as const
    for (const spec of specs) await expect(runAssert({ ...target, spec: { ...spec, ...('params' in spec ? { params: [...spec.params] } : {}) } })).resolves.toMatchObject({ pass: true })
    await expect(runAssert({ ...target, spec: { type: 'no-console-errors' } })).resolves.toMatchObject({ pass: false, evidence: { errors: [{ data: { message: 'console failure' } }] } })
    logs('console')
    await expect(runAssert({ ...target, spec: { type: 'no-console-errors' } })).resolves.toMatchObject({ pass: true, evidence: { status: 'exact' } })
  })

  describe('no-console-errors observation coverage', () => {
    const ts = (sec: number) => new Date(Date.UTC(2024, 0, 1, 0, 0, sec)).toISOString()
    const subscribed = (sec: number) => ({ ts: ts(sec), event: 'subscriptions_enabled', targetId: 'page-1', subscriptions: { console: true, exceptions: true } })
    const assert = (since?: number) => runAssert({ ...target, spec: { type: 'no-console-errors', ...(since === undefined ? {} : { since: ts(since) }) } })

    it('proves zero exceptions without an exceptions log on a continuously observed run', async () => {
      logs('lifecycle', subscribed(2), { ts: ts(2), event: 'gap', initial: true, startedAt: ts(0), resumedAt: ts(2) })
      logs('console', { ts: ts(3), level: 'info' })
      expect(existsSync(join(instance.observerDir, 'exceptions.jsonl'))).toBe(false)
      await expect(assert()).resolves.toMatchObject({ pass: true, evidence: { status: 'exact', errors: [], sources: expect.arrayContaining([
        expect.objectContaining({ source: 'obs/exceptions.jsonl', records: 0, status: 'exact' })
      ]) } })
      await expect(assert(1)).resolves.toMatchObject({ pass: false, evidence: { status: 'partial', reasons: expect.arrayContaining(['subscription_started_after_window']) } })
    })

    it.each(['gap', 'disconnected'] as const)('cannot prove zero errors across %s, even after reconnect', async event => {
      logs('lifecycle', subscribed(0), { ts: ts(5), event, startedAt: ts(3), resumedAt: ts(5) }, subscribed(6))
      await expect(assert(4)).resolves.toMatchObject({ pass: false, evidence: { status: 'partial', reasons: ['observer_gap_or_disconnect'], gaps: [{ data: { event } }] } })
      await expect(assert(7)).resolves.toMatchObject({ pass: true, evidence: { status: 'exact' } })
    })

    it('rejects a window after an unresolved disconnect', async () => {
      logs('lifecycle', subscribed(0), { ts: ts(5), event: 'disconnect' })
      await expect(assert(7)).resolves.toMatchObject({ pass: false, evidence: { status: 'partial', reasons: ['observer_gap_or_disconnect'] } })
    })

    it('does not turn missing or pre-subscription logs into evidence of silence', async () => {
      logs('lifecycle', { ts: ts(1), event: 'attached' })
      logs('console')
      logs('exceptions')
      await expect(assert()).resolves.toMatchObject({ pass: false, evidence: { status: 'unavailable', reasons: ['subscriptions_unconfirmed'] } })
    })

    it.each(['console', 'exceptions', 'lifecycle'])('distinguishes rotated-away %s coverage from a retained window', async name => {
      const first = name === 'lifecycle' ? subscribed(0) : { ts: ts(7), level: 'info' }
      logs('lifecycle', subscribed(0))
      const path = join(instance.observerDir, `${name}.jsonl`)
      logs(name, first)
      renameSync(path, `${path}.1`)
      logs(name, ...(name === 'lifecycle' ? [subscribed(7)] : []))
      writeFileSync(`${path}.coverage.json`, JSON.stringify({ droppedThrough: ts(5) }))
      await expect(assert(4)).resolves.toMatchObject({ pass: false, evidence: { status: 'partial', reasons: ['rotated_away_window'] } })
      await expect(assert(8)).resolves.toMatchObject({ pass: true, evidence: { status: 'exact' } })
    })

    it('handles old rotations conservatively when there is no coverage metadata', async () => {
      logs('lifecycle', subscribed(0))
      writeFileSync(join(instance.observerDir, 'console.jsonl.1'), `${JSON.stringify({ ts: ts(7), level: 'info' })}\n`)
      await expect(assert()).resolves.toMatchObject({ pass: false, evidence: { status: 'partial', reasons: ['rotated_away_window'] } })
      await expect(assert(8)).resolves.toMatchObject({ pass: true, evidence: { status: 'exact' } })
    })
  })

  it('does not treat an exclusive orchestration lock as empty evidence', async () => {
    const conn = lockedDatabase()
    try {
      const evidence = await runEvidence({ ...target, runId: 'run' })
      expect(evidence.orchestration).toMatchObject({ status: 'partial', reason: 'exclusive_lock', data: null })
      expect(evidence.main).toMatchObject({ status: 'unavailable', reason: 'db_not_found' })
    } finally { conn.close() }
  })

  it('watches only new complete lines and ends with a valid terminal NDJSON frame', async () => {
    logs('console', { runId: 'chosen', message: 'historical' })
    logs('exceptions')
    logs('lifecycle')
    logs('faults')
    writeFileSync(join(userData, 'logs', 'daemon.log'), '')
    const frames: Array<{ type: string; payload: unknown }> = []
    const path = join(instance.observerDir, 'console.jsonl')
    const result = runWatch({ ...target, runId: 'chosen', timeoutMs: 350, onFrame: frame => frames.push(frame) })
    appendFileSync(path, '{"runId":"chosen","message":"split')
    setTimeout(() => appendFileSync(path, ' line"}\n{"runId":"foreign"}\n'), 100)
    await expect(result).resolves.toMatchObject({ outcome: 'timeout', events: 1 })
    const ndjson = frames.map(frame => JSON.stringify(frame)).join('\n')
    expect(ndjson).not.toContain('historical')
    expect(ndjson).not.toContain('foreign')
    expect(frames.map(frame => frame.type)).toEqual(['started', 'event', 'result'])
    expect(frames[1].payload).toMatchObject({ data: { message: 'split line' } })
  })
})
