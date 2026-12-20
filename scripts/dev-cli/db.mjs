import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { createRequire } from 'node:module'
import { connect as connectTls } from 'node:tls'
import { pathToFileURL } from 'node:url'
import { userInfo } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { assertWritableTarget, isIdentityAlive, loadInstance, withInstanceLock } from './registry.mjs'
import { DevCliError, EXIT_CONFLICT, EXIT_ENV_NOT_READY, EXIT_GUARDRAIL, EXIT_NOT_FOUND, resolveCallerPath } from './protocol.mjs'

/** @typedef {import('node:sqlite').DatabaseSync} Connection */
/** @typedef {import('node:sqlite').SQLInputValue} Binding */
/** @typedef {import('node:sqlite').SQLOutputValue} Column */
/** @typedef {Record<string, Column>} RawRow */
/** @typedef {{repoRoot: string, id?: string, targetReal?: boolean}} TargetOptions */
/** @typedef {ReturnType<typeof resolveTarget>} Target */
/** @typedef {{activeRuns: number, running?: boolean}} Activity */
/** @typedef {{checkActiveRuns?: (target: Target) => Activity | number | Promise<Activity | number>, stopDaemon?: (target: Target) => unknown, startDaemon?: (target: Target) => unknown}} LifecycleHooks */
/** @typedef {TargetOptions & {db?: 'main'|'orch', offline?: boolean, lifecycleHooks?: LifecycleHooks}} DbOptions */
/** @typedef {DbOptions & {sql: string, params?: Binding[] | Record<string, Binding>, limit?: number, maxBytes?: number}} QueryOptions */
/** @typedef {Omit<QueryOptions, 'sql'> & {sql?: string, file?: string, transaction?: boolean}} ExecOptions */
/** @typedef {{pid: number, identityKey: string}} Identity */
/** @type {{daemonHolder: (fixture: {daemonState: string}) => {verdict: string, lock?: unknown, identity?: Identity}, stopFixtureDaemon: (fixture: {daemonState: string}) => Promise<{remaining: unknown[], processScan?: unknown}>}} */
const { daemonHolder, stopFixtureDaemon } = await import(String('../b4v/fixture.mjs'))
/** @type {{realUserDataCandidates: (opts: {home: string, xdgConfigHome?: string}) => string[]}} */
const { realUserDataCandidates } = await import(String('../b4v/isolation.mjs'))
const require = createRequire(import.meta.url)
const maxOutputBytes = 16 * 1024 * 1024

function sqlite() {
  try { return /** @type {typeof import('node:sqlite')} */ (require('node:sqlite')) }
  catch (error) { throw new DevCliError('Node 22 with node:sqlite is required', { code: 'node_sqlite_unavailable', exitCode: EXIT_ENV_NOT_READY, details: String(error) }) }
}

export function probeNodeSqlite() {
  const db = new (sqlite().DatabaseSync)(':memory:')
  try { return { available: true, version: String(db.prepare('SELECT sqlite_version() AS version').get().version) } }
  finally { db.close() }
}

/** @param {string} child @param {string} root */
export function pathIsWithin(child, root) {
  const suffix = relative(root, child)
  return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`)
}

/** Validate every prefix, not just the final target (which may not exist yet).
 * @param {string} userDataDir @param {string} relPath */
export function resolveSafeUserDataPath(userDataDir, relPath) {
  const segments = relPath.split(/[\\/]/)
  const rejected = () => new DevCliError('Path escapes userData or is not a safe relative path', {
    code: 'unsafe_userdata_path', exitCode: EXIT_GUARDRAIL, details: { relPath }
  })
  if (isAbsolute(relPath) || segments.some(part => !part || part === '..' || part === '.' || /[:\0]/.test(part))) throw rejected()
  const root = realpathSync(userDataDir)
  let current = root
  for (const segment of segments) {
    current = join(current, segment)
    try {
      if (lstatSync(current).isSymbolicLink()) {
        try { current = realpathSync(current) } catch { throw rejected() }
        if (!pathIsWithin(current, root)) throw rejected()
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  return current
}

/** @param {TargetOptions} options */
export function resolveTarget({ repoRoot, id, targetReal = false }) {
  if (targetReal) {
    if (id) throw new DevCliError('Choose an instance or --target-real, not both', { code: 'invalid_target' })
    const candidates = realUserDataCandidates({ home: userInfo().homedir, xdgConfigHome: process.env.XDG_CONFIG_HOME })
    const userDataDir = candidates.find(path => existsSync(path)) ?? candidates[0]
    return { repoRoot, id: 'real', targetReal, root: userDataDir, userDataDir, record: null }
  }
  if (!id) throw new DevCliError('Specify an instance ID or --target-real', { code: 'instance_required' })
  const record = loadInstance(repoRoot, id)
  if (typeof record.root !== 'string' || typeof record.userDataDir !== 'string' || !isAbsolute(record.root) || !isAbsolute(record.userDataDir)) {
    throw new DevCliError('Instance layout is missing', { code: 'invalid_instance_layout', exitCode: EXIT_GUARDRAIL })
  }
  const root = realpathSync(record.root)
  const userDataDir = realpathSync(record.userDataDir)
  if (root !== join(realpathSync('/tmp'), `scry-dev-${record.id}`) || basename(userDataDir) !== 'ud' || dirname(userDataDir) !== root) {
    throw new DevCliError('userData is outside the instance root', { code: 'invalid_instance_layout', exitCode: EXIT_GUARDRAIL })
  }
  return { repoRoot, id: record.id, targetReal, root, userDataDir, record }
}

/** @param {TargetOptions} options */
export function resolveWritableTarget(options) {
  if (options.targetReal) assertWritableTarget(options.repoRoot, options)
  const target = resolveTarget(options)
  assertWritableTarget(target.userDataDir, target)
  return target
}

/** @param {Target} target */
function fixture(target) {
  return { daemonState: resolveSafeUserDataPath(target.userDataDir, 'daemon') }
}

/** @param {Target} target */
export function readDaemonHolder(target) {
  const daemon = fixture(target)
  resolveSafeUserDataPath(target.userDataDir, 'daemon/daemon.lock')
  return daemonHolder(daemon)
}

/** @param {Target} target @returns {Promise<{activeRuns?: number, build?: string, version?: string} | null>} */
export async function readDaemonInfo(target) {
  if (target.targetReal || !existsSync(target.userDataDir)) return null
  const path = resolveSafeUserDataPath(target.userDataDir, 'daemon/local.sock')
  if (!existsSync(path) || !lstatSync(path).isSocket()) return null
  const app = target.record?.kind === 'app'
  const authPath = resolveSafeUserDataPath(app ? target.userDataDir : target.root, app ? 'daemon-client.json' : 'cli-cred.json')
  try {
    const stat = lstatSync(authPath)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65_536 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) return null
    const grant = JSON.parse(readFileSync(authPath, 'utf8'))
    const { ca, cert, key } = app ? { ca: grant.caPEM, cert: grant.certificatePEM, key: grant.keyPEM } : grant
    if ([ca, cert, key].some(value => typeof value !== 'string' || !value)) return null
    const socket = connectTls({ path, ca, cert, key, servername: 'scry-host', rejectUnauthorized: true, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' })
    return await new Promise(resolve => {
      const timer = setTimeout(() => finish(null), 1500)
      /** @param {{activeRuns?: number, build?: string, version?: string} | null} result */
      const finish = result => { clearTimeout(timer); socket.destroy(); resolve(result) }
      let buffer = ''
      socket.setEncoding('utf8')
      socket.on('error', () => finish(null))
      socket.on('close', () => finish(null))
      socket.on('secureConnect', () => socket.write('{"protocol":3,"op":"daemonInfo"}\n'))
      socket.on('data', chunk => {
        buffer += chunk
        if (Buffer.byteLength(buffer) > 65_536) return finish(null)
        const end = buffer.indexOf('\n')
        if (end === -1) return
        try {
          const { op, protocol, version, build, activeRuns } = JSON.parse(buffer.slice(0, end))
          finish(op === 'daemonInfo' && protocol === 3 && typeof version === 'string' ? {
            version, ...(typeof build === 'string' ? { build } : {}),
            ...(Number.isSafeInteger(activeRuns) && activeRuns >= 0 ? { activeRuns } : {})
          } : null)
        } catch { finish(null) }
      })
    })
  } catch { return null }
}

/** @param {string} code @param {string} message @param {unknown} [details] */
function conflict(code, message, details) {
  return new DevCliError(message, { code, exitCode: EXIT_CONFLICT, retryable: true, details })
}

/** @param {Target} target @param {LifecycleHooks} [hooks] */
async function readActivity(target, hooks) {
  const holder = readDaemonHolder(target)
  if (hooks?.checkActiveRuns) {
    const result = await hooks.checkActiveRuns(target)
    const activity = typeof result === 'number' ? { activeRuns: result } : result
    return { ...activity, running: holder.verdict === 'verified' || (activity?.running ?? Boolean(hooks.stopDaemon || hooks.startDaemon)) }
  }
  if (holder.verdict === 'no-lock' && !existsSync(resolveSafeUserDataPath(target.userDataDir, 'daemon/local.sock'))) {
    for (const key of ['daemon', 'supervisor', 'launcher']) {
      const identity = /** @type {Identity | undefined} */ (target.record?.[key])
      if (identity?.identityKey && isIdentityAlive(identity)) throw conflict('daemon_identity_unverified', 'A registered daemon process is still alive without a lock')
    }
    return { activeRuns: 0, running: false }
  }
  const info = await readDaemonInfo(target)
  const after = readDaemonHolder(target)
  if (holder.verdict !== 'verified' || after.identity?.identityKey !== holder.identity?.identityKey || after.verdict !== 'verified') {
    throw conflict('daemon_identity_unverified', 'Cannot verify the daemon before offline coordination', { before: holder.verdict, after: after.verdict })
  }
  return { activeRuns: info?.activeRuns, running: true }
}

/** Serializes stop and capture. Restart hooks may acquire the instance lock again.
 * @template T @param {Target} target @param {LifecycleHooks | undefined} hooks @param {() => T | Promise<T>} operation */
export async function withOfflineDaemon(target, hooks, operation) {
  assertWritableTarget(target.userDataDir, target)
  /** @type {ReturnType<typeof readDaemonHolder> | undefined} */
  let previousHolder
  try {
    return await withInstanceLock(target.repoRoot, target.id, async () => {
      const activity = await readActivity(target, hooks)
      if (!Number.isSafeInteger(activity.activeRuns) || activity.activeRuns < 0) {
        throw conflict('active_runs_unverified', 'Cannot confirm the daemon is idle')
      }
      if (activity.activeRuns > 0) throw conflict('active_runs', 'Active runs prevent offline access', activity)
      if (!activity.running) return operation()
      if (!hooks?.startDaemon) throw conflict('daemon_restart_required', 'Offline access needs a restart hook for the running daemon')
      const before = readDaemonHolder(target)
      if (hooks.stopDaemon) await hooks.stopDaemon(target)
      else {
        if (before.verdict !== 'verified') throw conflict('daemon_identity_unverified', 'No verified daemon to stop')
        const result = await stopFixtureDaemon(fixture(target))
        if (result.remaining.length || result.processScan) throw conflict('daemon_stop_unverified', 'Could not confirm daemon shutdown', result)
      }
      if (readDaemonHolder(target).verdict === 'verified') throw conflict('daemon_stop_unverified', 'Daemon still holds its lock')
      previousHolder = before
      return operation()
    })
  } finally {
    if (previousHolder) {
      await hooks.startDaemon(target)
      const after = readDaemonHolder(target)
      if (previousHolder.verdict === 'verified' || !hooks.checkActiveRuns) {
        const info = await readDaemonInfo(target)
        if (after.verdict !== 'verified' || after.identity?.identityKey === previousHolder.identity?.identityKey || !info ||
            (typeof target.record?.buildId === 'string' && info.build !== target.record.buildId)) {
          throw conflict('daemon_restart_unverified', 'Could not verify the restarted daemon and its socket')
        }
      } else {
        const confirmation = await readActivity(target, hooks)
        if (!confirmation.running || !Number.isSafeInteger(confirmation.activeRuns) || confirmation.activeRuns < 0) {
          throw conflict('daemon_restart_unverified', 'Lifecycle hook did not confirm the restarted daemon')
        }
      }
    }
  }
}

/** @param {unknown} error */
function sqliteProblem(error) {
  if (!(error instanceof Error)) throw error
  const { code, errcode, errstr } = /** @type {Error & {code?: string, errcode?: number, errstr?: string}} */ (error)
  return { message: error.message, code, errcode, errstr }
}

/** @param {unknown} error */
function isLocked(error) {
  const { code, message, errcode } = error instanceof DevCliError && error.details && typeof error.details === 'object'
    ? /** @type {ReturnType<typeof sqliteProblem>} */ (error.details) : sqliteProblem(error)
  return [5, 6].includes(errcode & 255) || code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || /database(?: table)? is locked/i.test(message)
}

/** @param {string} value */
export const quoteIdentifier = value => `"${value.replaceAll('"', '""')}"`

/** @param {Target} target @param {'main'|'orch'} db @param {boolean} write */
function databasePath(target, db, write) {
  if (db !== 'main' && db !== 'orch') throw new DevCliError('Expected --db main or orch', { code: 'invalid_db' })
  const rel = db === 'main' ? 'scry.db' : 'orchestration/orchestration.db'
  if (!existsSync(target.userDataDir)) throw new DevCliError('Database not found', { code: 'db_not_found', exitCode: EXIT_NOT_FOUND })
  const path = resolveSafeUserDataPath(target.userDataDir, rel)
  if (write && path !== join(target.userDataDir, rel)) {
    throw new DevCliError('Database path is a symbolic link', { code: 'unsafe_database_path', exitCode: EXIT_GUARDRAIL, details: { path } })
  }
  for (const candidate of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]) {
    try {
      const stat = lstatSync(candidate)
      if (!stat.isFile() || (write && stat.nlink !== 1)) {
        throw new DevCliError('Database or sidecar is not a safe regular file', { code: 'unsafe_database_path', exitCode: EXIT_GUARDRAIL, details: { path: candidate } })
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  if (!existsSync(path) && !write) throw new DevCliError('Database not found', { code: 'db_not_found', exitCode: EXIT_NOT_FOUND, details: { path } })
  if (write) assertWritableTarget(path, target)
  return path
}

/** @param {Target} target @param {'main'|'orch'} db @param {boolean} [allowMissing] */
export async function waitForDatabase(target, db, allowMissing = false) {
  const deadline = Date.now() + 3000
  while (true) {
    try {
      readDatabase(target, db, conn => conn.prepare('SELECT name FROM sqlite_schema LIMIT 1').get())
      return
    } catch (error) {
      if (allowMissing && error.code === 'db_not_found') return
      if (error.code !== 'orchestration_exclusive_lock' && !isLocked(error)) throw error
      if (Date.now() >= deadline) throw error
      await delay(40)
    }
  }
}

/** @template T @param {Target} target @param {'main'|'orch'} db @param {boolean} write @param {(conn: Connection) => T} operation */
function withDatabase(target, db, write, operation) {
  const path = databasePath(target, db, write)
  try {
    if (write && !existsSync(path)) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      try { closeSync(openSync(path, 'wx', 0o600)) }
      catch (error) { if (error.code !== 'EEXIST') throw error }
    }
    // A normal read-only connection can create WAL/SHM sidecars. For real userData,
    // use immutable only when neither exists and reject a concurrent change rather than trusting a stale view.
    const hasWal = () => existsSync(`${path}-wal`)
    const hasShm = () => existsSync(`${path}-shm`)
    const immutable = target.targetReal && !hasWal() && !hasShm()
    const fingerprint = () => {
      const { dev, ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true })
      return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`
    }
    const stamp = immutable ? fingerprint() : null
    if (target.targetReal && !immutable && (!hasWal() || !hasShm())) {
      throw conflict('real_database_sidecars_unstable', 'Production database WAL sidecars are changing; retry the read')
    }
    const source = target.targetReal ? `${pathToFileURL(path).href}?mode=ro&${immutable ? 'immutable=1' : 'readonly_shm=1'}` : path
    const conn = new (sqlite().DatabaseSync)(source, { readOnly: !write, allowExtension: false, enableDoubleQuotedStringLiterals: false })
    try {
      conn.exec('PRAGMA trusted_schema = OFF')
      if (!write) conn.exec('PRAGMA query_only = ON')
      const value = operation(conn)
      if (immutable && (hasWal() || hasShm() || stamp !== fingerprint())) {
        throw conflict('real_database_changed', 'Production database changed during a read without WAL sidecars; retry')
      }
      return value
    } finally { conn.close() }
  } catch (error) {
    if (error instanceof DevCliError) throw error
    const details = { path, ...sqliteProblem(error) }
    const locked = db === 'orch' && isLocked(error)
    throw new DevCliError(details.message, {
      code: locked ? 'orchestration_exclusive_lock' : 'sqlite_error', details, retryable: locked,
      ...(locked ? { hint: 'Use --offline on an idle test instance, or use online evidence.' } : {})
    })
  }
}

/** @template T @param {Target} target @param {'main'|'orch'} db @param {(connection: Connection) => T} operation */
export function readDatabase(target, db, operation) {
  return withDatabase(target, db, false, conn => {
    conn.exec('BEGIN')
    try { return operation(conn) } finally { conn.exec('ROLLBACK') }
  })
}

/** @param {Connection} db */
export function tableNames(db) {
  return db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'virtual') AND name NOT GLOB 'sqlite_*' ORDER BY name").all().map(row => String(row.name))
}

/** @param {Column} value @param {number} blobBytes */
export function encodeColumn(value, blobBytes) {
  if (typeof value === 'bigint') {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value) : { $type: 'bigint', value: String(value) }
  }
  if (value instanceof Uint8Array) {
    const bytes = value.byteLength
    return { $type: 'blob', bytes, base64: Buffer.from(value.subarray(0, blobBytes)).toString('base64'), ...(bytes > blobBytes ? { truncated: true } : {}) }
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return { $type: 'real', value: String(value) }
  return value
}

/** @param {import('node:sqlite').StatementSync} statement */
function bind(statement) {
  statement.setReadBigInts(true)
}

/** @param {Connection} db @param {string} sql @param {{params?: QueryOptions['params'], limit?: number, maxBytes?: number}} options */
export function selectRows(db, sql, { params, limit = 1000, maxBytes = Math.min(limit * 1024, maxOutputBytes) } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(maxBytes) || maxBytes < 2 || maxBytes > maxOutputBytes) {
    throw new DevCliError('Invalid row or byte budget', { code: 'invalid_limit' })
  }
  const statement = db.prepare(sql)
  if (stripSqlPrefix(sql.slice(statement.sourceSQL.length))) throw new DevCliError('Expected one SQL statement', { code: 'multiple_sql_statements' })
  /** @type {Record<string, ReturnType<typeof encodeColumn>>[]} */
  const rows = []
  let bytes = 2
  let truncated = false
  bind(statement)
  const iterator = params && !Array.isArray(params) ? statement.iterate(params) : statement.iterate(...(Array.isArray(params) ? params : []))
  for (const row of iterator) {
    if (rows.length === limit) { truncated = true; break }
    const base = Object.entries(row).map(([key, value]) => /** @type {const} */ ([key, encodeColumn(value, 0)]))
    const overhead = Buffer.byteLength(JSON.stringify(Object.fromEntries(base))) + Number(rows.length > 0)
    let blobBudget = 3 * Math.floor(Math.max(0, maxBytes - bytes - overhead) / 4)
    const encoded = Object.fromEntries(Object.entries(row).map(([key, value]) => {
      const cell = encodeColumn(value, blobBudget)
      if (value instanceof Uint8Array) {
        if (value.byteLength > blobBudget) truncated = true
        blobBudget -= Math.min(blobBudget, 3 * Math.ceil(value.byteLength / 3))
      }
      return [key, cell]
    }))
    const size = Buffer.byteLength(JSON.stringify(encoded)) + Number(rows.length > 0)
    if (bytes + size > maxBytes) { truncated = true; break }
    rows.push(encoded)
    bytes += size
  }
  return { rows, bytes, truncated }
}

/** @param {string} sql */
function stripSqlPrefix(sql) {
  return sql.replace(/^(?:\s+|;|--[^\n]*(?:\n|$)|\/\*[\s\S]*?(?:\*\/|$))*/, '')
}

const readPragmas = /^pragma\s+(?:main\s*\.\s*)?(?:(?:table_info|table_xinfo|index_info|index_xinfo|index_list|foreign_key_list|integrity_check|quick_check)(?:\s*\([\s\S]*\))?|(?:table_list|user_version|schema_version|journal_mode|foreign_keys))\s*;?\s*$/i

/** @param {QueryOptions} options */
export async function dbQuery(options) {
  const { db = 'main', offline, lifecycleHooks } = options
  const target = offline ? resolveWritableTarget(options) : resolveTarget(options)
  const sql = stripSqlPrefix(options.sql)
  if (sql.includes('\0') || (!/^(select|with|values|explain)\b/i.test(sql) && !readPragmas.test(sql))) {
    throw new DevCliError('Expected read-only SQL', { code: 'read_only_sql' })
  }
  const query = () => readDatabase(target, db, conn => selectRows(conn, sql, options))
  return offline ? withOfflineDaemon(target, lifecycleHooks, async () => {
    await waitForDatabase(target, db)
    return query()
  }) : query()
}

/** @param {DbOptions & {limit?: number}} options */
export function dbTables(options) {
  return dbQuery({ ...options, sql: "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type IN ('table','virtual') AND name NOT GLOB 'sqlite_*' ORDER BY name" })
}

/** @param {DbOptions & {table?: string, limit?: number}} options */
export function dbSchema(options) {
  return dbQuery({ ...options, sql: `SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL${options.table ? ' AND tbl_name = ?' : ''} ORDER BY type, name`,
    params: options.table ? [options.table] : [] })
}

/** @param {QueryOptions} options */
export function dbExplain(options) {
  return dbQuery({ ...options, sql: `EXPLAIN QUERY PLAN ${stripSqlPrefix(options.sql)}` })
}

/** @param {DbOptions & {limit?: number}} options */
export async function dbIntegrity(options) {
  const result = await dbQuery({ ...options, sql: 'PRAGMA integrity_check' })
  return { ...result, healthy: !result.truncated && result.rows.length === 1 && result.rows[0].integrity_check === 'ok' }
}

/** @param {ExecOptions} options */
export async function dbExec(options) {
  const { db = 'main', offline, lifecycleHooks, transaction = true, file, params } = options
  const target = resolveWritableTarget(options)
  if ((options.sql === undefined) === (file === undefined)) throw new DevCliError('Specify exactly one SQL source', { code: 'sql_source_required' })
  const script = file !== undefined ? readFileSync(file === '-' ? 0 : resolveCallerPath(file), 'utf8') : options.sql === '-' ? readFileSync(0, 'utf8') : options.sql
  if (!stripSqlPrefix(script) || script.includes('\0')) throw new DevCliError('SQL is empty or contains NUL', { code: 'invalid_sql_source' })
  const exec = () => {
    const warnings = db === 'main' && readDaemonHolder(target).verdict === 'verified'
      ? ['The daemon is running; db-connection.ts in-process caches may not reflect this write until refreshed or restarted.'] : []
    const statements = withDatabase(target, db, true, conn => {
      if (transaction) conn.exec('BEGIN IMMEDIATE')
      try {
        let rest = stripSqlPrefix(script)
        const results = []
        while (rest) {
          // A statement can escape the transaction or write another path even when main is isolated.
          if (/^(attach|detach|vacuum|begin|commit|end|rollback|savepoint|release|pragma|explain)\b/i.test(rest)) {
            throw new DevCliError('Database path, pragma and transaction control are managed by scry-dev', { code: 'unsafe_exec_sql' })
          }
          const statement = conn.prepare(rest)
          rest = stripSqlPrefix(rest.slice(statement.sourceSQL.length))
          if (params && rest) throw new DevCliError('Parameter binding requires one statement', { code: 'params_require_single_statement' })
          bind(statement)
          const result = params && !Array.isArray(params) ? statement.run(params) : statement.run(...(Array.isArray(params) ? params : []))
          results.push({ changes: encodeColumn(result.changes, 0), lastInsertRowid: encodeColumn(result.lastInsertRowid, 0) })
        }
        if (transaction) conn.exec('COMMIT')
        return results
      } catch (error) {
        if (transaction) try { conn.exec('ROLLBACK') } catch { /* SQLite can already have rolled back. */ }
        throw error
      }
    })
    return { statements, meta: { warnings } }
  }
  return offline ? withOfflineDaemon(target, lifecycleHooks, async () => {
    await waitForDatabase(target, db, true)
    return exec()
  }) : withInstanceLock(target.repoRoot, target.id, exec)
}
