import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { pathIsWithin, quoteIdentifier, readDatabase, resolveSafeUserDataPath, resolveTarget, resolveWritableTarget, selectRows, tableNames, waitForDatabase, withOfflineDaemon } from './db.mjs'
import { DevCliError, EXIT_GUARDRAIL, resolveCallerPath } from './protocol.mjs'
import { assertWritableTarget, withInstanceLock, writeAtomicJson } from './registry.mjs'

export { resolveSafeUserDataPath } from './db.mjs'
export { seedInstance } from './seed.mjs'

/** @typedef {import('./db.mjs').Target} Target */
/** @typedef {import('./db.mjs').TargetOptions} TargetOptions */
/** @typedef {{source: string, observedAt: string, buildId: string | null}} SourceStamp */
/** @template T @typedef {SourceStamp & ({status: 'exact', data: T} | {status: 'partial', reason: string, data: T | null} | {status: 'unavailable', reason: string, data: null})} Evidence */
/** @typedef {{relativePath: string, absolutePath: string}} FileEntry */
/** @typedef {{bytes: number, sha256: string}} FileFingerprint */
const fileLimit = 25_000
const fileByteLimit = 16 * 1024 * 1024
const logByteLimit = 12 * 1024 * 1024
export const archiveDirectories = ['trace-archive-turns-v1', 'trace-archives-v2']

/** @param {string} relPath */
export function isSensitiveAuthPath(relPath) {
  return relPath.split(/[\\/]/).some(segment => /auth\.json(?:$|\.)|credential|token|secret|api[-_]?key|\.(?:key|pem|p12|pfx)(?:$|\.)|^(?:daemon-client|cli-cred|local-enrollment)\.json(?:$|\.)|^provider[-_]auth(?:$|\.)|^enroll(?:ment)?[-_.]|keychain|keystore|private[-_]?key|^\.?(?:env|netrc|npmrc|git-credentials|ssh)(?:$|\.)|^id_(?:rsa|ed25519|ecdsa)(?:$|\.)/i.test(segment))
}

/** @param {Buffer|string} data */
export const sha256 = data => createHash('sha256').update(data).digest('hex')

/** @param {Target} target @param {string} source */
function stamp(target, source) {
  return { source, observedAt: new Date().toISOString(), buildId: typeof target.record?.buildId === 'string' ? target.record.buildId : null }
}

/** @template T @param {Target} target @param {string} source @param {() => T} read @param {(data: T) => string | undefined} [incomplete] @returns {Evidence<T>} */
export function observe(target, source, read, incomplete) {
  const metadata = stamp(target, source)
  try {
    const data = read()
    const reason = incomplete?.(data)
    return reason ? { ...metadata, status: 'partial', reason, data } : { ...metadata, status: 'exact', data }
  } catch (error) {
    const reason = error.code === 'orchestration_exclusive_lock' ? 'exclusive_lock' : String(error.code ?? error.message ?? error)
    return reason === 'exclusive_lock' ? { ...metadata, status: 'partial', reason, data: null }
      : { ...metadata, status: 'unavailable', reason, data: null }
  }
}

/** @param {string} root @param {string} relPath @param {boolean} [write] */
function statePath(root, relPath, write = false) {
  const path = resolveSafeUserDataPath(root, relPath)
  const canonicalRoot = realpathSync(root)
  if ((!write && (isSensitiveAuthPath(relPath) || isSensitiveAuthPath(relative(canonicalRoot, path)))) ||
      (write && path !== join(canonicalRoot, ...relPath.split(/[\\/]/)))) {
    throw new DevCliError('Authentication material or symbolic-link write is not allowed', { code: 'protected_state_path', exitCode: EXIT_GUARDRAIL })
  }
  if (write) assertWritableTarget(path)
  return path
}

/** @param {string} path @param {number} [limit] */
export function readRegularFile(path, limit = fileByteLimit) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) {
    throw new DevCliError('File is not a bounded, unaliased regular file', { code: 'file_unavailable', details: { path, limit } })
  }
  const data = readFileSync(path)
  if (data.length > limit) throw new DevCliError('File grew beyond byte budget', { code: 'file_limit' })
  return data
}

/** @param {TargetOptions & {relPath: string}} options */
export function stateRead(options) {
  const target = resolveTarget(options)
  const path = statePath(target.userDataDir, options.relPath)
  const content = readRegularFile(path).toString('utf8')
  return { path, content }
}

/** @param {string} path @param {string|Buffer} content */
export function writePrivateFile(path, content) {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, content, { mode: 0o600, flag: 'wx' })
    renameSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
}

/** @param {TargetOptions & {relPath: string, content?: string|Buffer, value?: unknown}} options */
export function stateWrite(options) {
  const target = resolveWritableTarget(options)
  const content = options.content ?? `${JSON.stringify(options.value, null, 2)}\n`
  if (options.content === undefined && options.value === undefined) throw new DevCliError('Specify state content', { code: 'state_content_required' })
  return withInstanceLock(target.repoRoot, target.id, () => {
    const path = statePath(target.userDataDir, options.relPath, true)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writePrivateFile(path, content)
    return { path, bytes: Buffer.byteLength(content) }
  })
}

/** @param {TargetOptions & {relPath: string, recursive?: boolean}} options */
export function stateRemove(options) {
  const target = resolveWritableTarget(options)
  return withInstanceLock(target.repoRoot, target.id, () => {
    const path = statePath(target.userDataDir, options.relPath, true)
    const existed = existsSync(path)
    rmSync(path, { recursive: options.recursive ?? false, force: true })
    return { path, removed: existed }
  })
}

/** @param {string} root @param {string} prefix @param {(path: string) => boolean} [skip] */
export function scanStateFiles(root, prefix, skip = () => false) {
  /** @type {FileEntry[]} */
  const files = []
  /** @type {string[]} */
  const excluded = []
  const rootPath = realpathSync(root)
  let incomplete = false
  let visited = 0
  /** @param {string} path @param {number} depth */
  function walk(path, depth) {
    if (path && isSensitiveAuthPath(path)) { excluded.push(path); return }
    if (depth > 32 || ++visited > fileLimit) { incomplete = true; return }
    const raw = join(rootPath, path)
    try {
      const stat = lstatSync(raw)
      if ((stat.isFile() || stat.isSymbolicLink()) && skip(path)) return
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1)) { incomplete = true; return }
      if (stat.isDirectory()) {
        for (const name of readdirSync(raw).sort()) {
          if (visited >= fileLimit) { incomplete = true; break }
          walk(path ? `${path}/${name}` : name, depth + 1)
        }
      } else if (stat.isFile()) files.push({ relativePath: path, absolutePath: resolveSafeUserDataPath(root, path) })
    } catch (error) {
      if (error.code !== 'ENOENT' || depth > 0) incomplete = true
    }
  }
  walk(prefix, 0)
  return { files, excluded, incomplete }
}

/** @param {Target} target @param {string} path */
function readJson(target, path) {
  return JSON.parse(readRegularFile(statePath(target.userDataDir, path)).toString('utf8'))
}

/** @typedef {Record<string, unknown> & {turns: Array<Record<string, unknown> & {runId: string}>}} TurnRecord */
/** @template T @param {Target} target @param {string[]} directories @param {(record: TurnRecord) => T} project */
export function jsonRecords(target, directories, project) {
  let incomplete = false
  let consumed = 0
  /** @type {{path: string, data: T}[]} */
  const records = []
  for (const dir of directories) {
    const scan = scanStateFiles(target.userDataDir, dir, path => !path.endsWith('.json') || path.endsWith('.index.json') || path.endsWith('.index-v1.json'))
    incomplete ||= scan.incomplete
    for (const file of scan.files) {
      try {
        if (consumed >= 128 * 1024 * 1024) { incomplete = true; break }
        const bytes = readRegularFile(file.absolutePath)
        consumed += bytes.length
        const raw = JSON.parse(bytes.toString('utf8'))
        if (!raw || typeof raw !== 'object' || !Array.isArray(raw.turns) || raw.turns.some(turn => !turn || typeof turn.runId !== 'string')) {
          incomplete = true
          continue
        }
        const data = project(raw)
        if (data !== undefined) records.push({ path: file.relativePath, data })
      } catch { incomplete = true }
    }
  }
  return { records, incomplete }
}

/** @param {string} path @param {number} limit @param {boolean} [tail] */
export function readTextWindow(path, limit, tail = false) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1) throw new DevCliError('Expected unaliased regular file', { code: 'file_unavailable' })
  const size = Math.min(limit, stat.size)
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.alloc(size)
    const length = readSync(fd, buffer, 0, size, tail ? stat.size - size : 0)
    let text = buffer.subarray(0, length).toString('utf8')
    if (tail && stat.size > size) {
      const nextLine = text.indexOf('\n')
      text = nextLine >= 0 ? text.slice(nextLine + 1) : ''
    }
    return { text, truncated: length < stat.size }
  } finally { closeSync(fd) }
}

/** @param {Target} target @param {boolean} [rotated] */
function daemonLines(target, rotated = false) {
  const paths = rotated ? [3, 2, 1, 0] : [0]
  const lines = []
  let truncated = false
  let found = false
  let remaining = rotated ? logByteLimit : 64 * 1024
  for (const number of paths) {
    const path = statePath(target.userDataDir, `logs/daemon.log${number ? `.${number}` : ''}`)
    if (!existsSync(path)) continue
    found = true
    const window = readTextWindow(path, remaining, true)
    remaining -= Buffer.byteLength(window.text)
    truncated ||= window.truncated
    for (const line of window.text.split(/\r?\n/)) if (line) lines.push(line)
  }
  if (!found) throw new DevCliError('Daemon log has not been written', { code: 'log_not_found' })
  return { lines, truncated }
}

/** @param {Target} target */
export function stateLocks(target) {
  const paths = ['daemon/daemon.lock', 'scry-userdata.lock', 'daemon/local.sock', 'daemon/enroll.sock']
  return Object.fromEntries(paths.map(rel => {
    const path = statePath(target.userDataDir, rel)
    const stat = existsSync(path) ? lstatSync(path) : null
    const socket = rel.endsWith('.sock')
    let holder
    if (!socket && stat) {
      try {
        const lock = readJson(target, rel)
        holder = { pid: lock.pid, role: lock.role, identityKey: lock.identityKey }
      } catch { holder = { status: 'unreadable' } }
    }
    return [rel, { path, exists: Boolean(stat), bytes: stat?.size ?? null, ...(socket ? { pathBytes: Buffer.byteLength(path), socket: stat?.isSocket() ?? false } : { holder }) }]
  }))
}

/** @typedef {{rows: number | ReturnType<typeof import('./db.mjs').encodeColumn>, fingerprints?: string[]}} TableState */
/** @param {Target} target @param {'main'|'orch'} db @param {boolean} fingerprints */
function databaseState(target, db, fingerprints) {
  return observe(target, db === 'orch' ? 'orchestration' : 'main', () => readDatabase(target, db, conn => {
    /** @type {Record<string, TableState>} */
    const tables = Object.create(null)
    let truncated = false
    let remaining = 16 * 1024 * 1024
    for (const name of tableNames(conn)) {
      const table = quoteIdentifier(name)
      const { rows } = selectRows(conn, `SELECT count(*) AS n FROM ${table}`, { limit: 1 })
      tables[name] = { rows: rows[0].n }
      if (!fingerprints) continue
      if (remaining < 2) { truncated = true; continue }
      const selected = selectRows(conn, `SELECT * FROM ${table}`, { limit: 50_000, maxBytes: remaining })
      remaining -= selected.bytes
      truncated ||= selected.truncated
      if (!selected.truncated) tables[name].fingerprints = selected.rows.map(row => sha256(JSON.stringify(Object.entries(row).sort(([a], [b]) => a.localeCompare(b))))).sort()
    }
    return { tables, truncated }
  }), data => data.truncated ? 'row_or_byte_limit' : undefined)
}

/** @param {Target} target */
function inspect(target) {
  const catalog = ['projects.json', 'recent-folders.json', 'app-sessions.json']
  const conversations = observe(target, 'conversations', () => jsonRecords(target, ['conversations'], row => row.turns.length),
    result => result.incomplete ? 'unreadable_or_budget' : undefined)
  const archives = archiveState(target)
  return {
    id: target.id, userDataDir: target.userDataDir,
    locks: observe(target, 'locks', () => stateLocks(target)),
    catalogs: Object.fromEntries(catalog.map(path => [path, observe(target, path, () => readJson(target, path))])),
    conversations: { ...conversations, data: conversations.data && { count: conversations.data.records.length } },
    archives: { ...archives, data: archives.data && { files: Object.keys(archives.data.files).length, turns: Object.values(archives.data.files).reduce((sum, file) => sum + file.turns, 0) } },
    outbox: observe(target, 'outbox', () => {
      const scan = scanStateFiles(target.userDataDir, 'db-turn-outbox', path => !/^db-turn-outbox\/[a-f0-9]{64}\.json$/.test(path))
      return { count: scan.files.length, incomplete: scan.incomplete }
    }, data => data.incomplete ? 'unreadable_or_budget' : undefined),
    main: databaseState(target, 'main', false),
    orchestration: databaseState(target, 'orch', false),
    daemonErrors: observe(target, 'daemon.log', () => {
      const log = daemonLines(target)
      return { errors: log.lines.filter(line => /\b(error|failed|exception|fatal)\b/i.test(line)).slice(-20), truncated: log.truncated }
    }, data => data.truncated ? 'tail_only' : undefined)
  }
}

/** @param {TargetOptions} options */
export function stateInspect(options) { return inspect(resolveTarget(options)) }

/** @param {Target} target */
function archiveState(target) {
  return observe(target, 'archives', () => {
    const scan = jsonRecords(target, archiveDirectories, row => ({ turns: row.turns.length, sha256: sha256(JSON.stringify(row)) }))
    return { files: Object.fromEntries(scan.records.map(record => [record.path, record.data])), incomplete: scan.incomplete }
  }, data => data.incomplete ? 'unreadable_or_budget' : undefined)
}

/** @param {Target} target */
function fileState(target) {
  return observe(target, 'files', () => {
    const scan = scanStateFiles(target.userDataDir, '', path => /(?:^|\/)(?:scry|orchestration)\.db(?:-(?:wal|shm|journal))?$|^logs\/daemon\.log(?:\.\d+)?$/.test(path))
    /** @type {Record<string, FileFingerprint>} */
    const files = Object.create(null)
    let remaining = 128 * 1024 * 1024
    for (const file of scan.files) {
      try {
        if (remaining <= 0) { scan.incomplete = true; break }
        const bytes = readRegularFile(file.absolutePath, Math.min(remaining, fileByteLimit))
        remaining -= bytes.length
        files[file.relativePath] = { bytes: bytes.length, sha256: sha256(bytes) }
      } catch { scan.incomplete = true }
    }
    return { files, excluded: scan.excluded, incomplete: scan.incomplete }
  }, data => data.incomplete ? 'unreadable_or_budget' : undefined)
}

/** @param {Target} target @param {boolean} consistent */
function snapshot(target, consistent) {
  return { version: 1, id: target.id, consistency: consistent ? 'daemon-quiesced' : 'per-source',
    sources: {
      files: fileState(target), archives: archiveState(target), main: databaseState(target, 'main', true),
      orchestration: databaseState(target, 'orch', true),
      daemonLog: observe(target, 'daemon.log', () => daemonLines(target, true), data => data.truncated ? 'byte_limit' : undefined)
    } }
}

/** @param {TargetOptions & {consistent?: boolean, outPath?: string, lifecycleHooks?: import('./db.mjs').LifecycleHooks}} options */
export async function stateSnapshot(options) {
  const { consistent = false, outPath, lifecycleHooks } = options
  const target = resolveWritableTarget(options)
  const path = outPath && resolveCallerPath(outPath)
  if (path) assertWritableTarget(path)
  const data = consistent ? await withOfflineDaemon(target, lifecycleHooks, async () => {
    await waitForDatabase(target, 'orch', true)
    return snapshot(target, true)
  }) : snapshot(target, false)
  if (path) writeAtomicJson(path, data)
  return data
}

/** @template T @param {Record<string, T>} before @param {Record<string, T>} after */
function changedKeys(before, after) {
  return {
    added: Object.keys(after).filter(key => !Object.hasOwn(before, key)),
    removed: Object.keys(before).filter(key => !Object.hasOwn(after, key)),
    changed: Object.keys(after).filter(key => Object.hasOwn(before, key) && !isDeepStrictEqual(before[key], after[key]))
  }
}

/** @param {string[]} first @param {string[]} second */
function additions(first, second) {
  const counts = new Map()
  for (const entry of first) counts.set(entry, (counts.get(entry) ?? 0) + 1)
  return second.filter(entry => {
    const count = counts.get(entry)
    if (!count) return true
    counts.set(entry, count - 1)
    return false
  })
}

/** @param {Record<string, TableState>} before @param {Record<string, TableState>} after */
function databaseDiff(before, after) {
  return Object.fromEntries([...new Set([...Object.keys(before), ...Object.keys(after)])].sort().map(table => {
    const prior = Object.hasOwn(before, table) ? before[table] : null
    const next = Object.hasOwn(after, table) ? after[table] : null
    const added = additions(prior?.fingerprints ?? [], next?.fingerprints ?? []).length
    const removed = additions(next?.fingerprints ?? [], prior?.fingerprints ?? []).length
    return [table, { added, removed, before: prior?.rows ?? null, after: next?.rows ?? null }]
  }).filter(([, change]) => typeof change !== 'string' && (change.added || change.removed || change.before !== change.after)))
}

/** @param {{beforePath: string, afterPath: string}} options */
export function stateDiff({ beforePath, afterPath }) {
  /** @param {string} path @returns {ReturnType<typeof snapshot>} */
  const read = path => {
    const value = JSON.parse(readFileSync(resolveCallerPath(path), 'utf8'))
    if (value?.version !== 1 || !value.sources || typeof value.id !== 'string') throw new DevCliError('Unsupported state snapshot', { code: 'invalid_snapshot' })
    return value
  }
  const before = read(beforePath)
  const after = read(afterPath)
  if (before.id !== after.id) throw new DevCliError('Snapshots belong to different instances', { code: 'snapshot_instance_mismatch' })
  /** @template T,R @param {Evidence<T>} a @param {Evidence<T>} b @param {(prior: T,next: T) => R} compare @param {(data: R) => boolean} hasChanges */
  const diff = (a, b, compare, hasChanges) => {
    if (a?.status !== 'exact' || b?.status !== 'exact') {
      return { status: 'indeterminate', before: { status: a?.status ?? 'unavailable', reason: a && 'reason' in a ? a.reason : undefined },
        after: { status: b?.status ?? 'unavailable', reason: b && 'reason' in b ? b.reason : undefined }, data: null }
    }
    const data = compare(a.data, b.data)
    return { status: hasChanges(data) ? 'changed' : 'unchanged', data }
  }
  const a = before.sources
  const b = after.sources
  return {
    files: diff(a.files, b.files, (x, y) => changedKeys(x.files, y.files), data => Object.values(data).some(keys => keys.length > 0)),
    archives: diff(a.archives, b.archives, (x, y) => {
      const paths = changedKeys(x.files, y.files)
      const turns = files => Object.values(files).reduce((sum, entry) => sum + entry.turns, 0)
      return { ...paths, turnDelta: turns(y.files) - turns(x.files) }
    }, data => data.added.length + data.removed.length + data.changed.length > 0),
    main: diff(a.main, b.main, (x, y) => databaseDiff(x.tables, y.tables), data => Object.keys(data).length > 0),
    orchestration: diff(a.orchestration, b.orchestration, (x, y) => databaseDiff(x.tables, y.tables), data => Object.keys(data).length > 0),
    daemonLog: diff(a.daemonLog, b.daemonLog, (x, y) => ({ added: additions(x.lines, y.lines),
      removedCount: additions(y.lines, x.lines).length, orderChanged: !isDeepStrictEqual(x.lines, y.lines) }), data => data.orderChanged)
  }
}

/** @param {TargetOptions & {outDir: string}} options */
export function dumpReproBundle(options) {
  const target = resolveWritableTarget(options)
  const outDir = resolveCallerPath(options.outDir)
  assertWritableTarget(outDir)
  if (pathIsWithin(outDir, target.root)) throw new DevCliError('Bundle output must be outside the instance', { code: 'unsafe_bundle_output', exitCode: EXIT_GUARDRAIL })
  const data = snapshot(target, false)
  const partial = data.sources.files.data?.incomplete ?? true
  // Logs and trace bodies can contain arbitrary secrets even when their paths are harmless.
  // Export only structural evidence; never copy raw log, observer, catalog or SQL contents.
  const logs = [['logs/daemon.log', target.userDataDir], ['obs/console.jsonl', target.root], ['obs/exceptions.jsonl', target.root], ['obs/lifecycle.jsonl', target.root]]
  mkdirSync(outDir, { mode: 0o700 })
  const manifest = { excludedAuthPaths: data.sources.files.data?.excluded ?? [], scanPartial: partial,
    omitted: ['raw log and observer messages', 'database rows and values', 'state and trace bodies', 'arbitrary registry fields'] }
  writeAtomicJson(join(outDir, 'instance.json'), { id: target.id, state: target.record?.state, buildId: data.sources.files.buildId, providerMode: target.record?.providerMode })
  const counts = Object.fromEntries(Object.entries(data.sources).map(([name, { data: sourceData, ...meta }]) => [name, { ...meta,
    data: !sourceData ? null : 'tables' in sourceData ? { rowsPerTable: Object.values(sourceData.tables).map(table => table.rows) }
      : 'files' in sourceData ? { entries: Object.keys(sourceData.files).length } : { entries: sourceData.lines.length } }]))
  writeAtomicJson(join(outDir, 'snapshot.json'), { version: 1, id: target.id, sources: counts })
  for (const [rel, root] of logs) {
    const observed = observe(target, rel, () => readTextWindow(statePath(root, rel), 1024 * 1024, true), value => value.truncated ? 'tail_only' : undefined)
    const name = rel.replace('/', '-')
    const lines = observed.data?.text.split(/\r?\n/).filter(Boolean) ?? []
    const output = lines.map((line, index) => {
      const level = /\b(fatal|exception|error|warn(?:ing)?|info|debug)\b/i.exec(line)?.[1]?.toLowerCase() ?? null
      const timestamp = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z/.exec(line)?.[0]
      return JSON.stringify({ line: index + 1, level, ...(timestamp ? { ts: timestamp } : {}), redacted: true })
    })
    if (observed.data) writePrivateFile(join(outDir, name), output.length ? `${output.join('\n')}\n` : '')
    writeAtomicJson(join(outDir, `${name}.status.json`), { source: rel, status: observed.status, ...( 'reason' in observed ? { reason: observed.reason } : {}), lines: lines.length })
  }
  writeAtomicJson(join(outDir, 'redactions.json'), manifest)
  return { outDir, ...manifest }
}
