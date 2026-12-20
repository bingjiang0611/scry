import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { dbQuery, quoteIdentifier, readDaemonHolder, readDaemonInfo, readDatabase, resolveSafeUserDataPath, resolveTarget, resolveWritableTarget, selectRows, tableNames, waitForDatabase, withOfflineDaemon } from './db.mjs'
import { DevCliError, writeStreamFrame } from './protocol.mjs'
import { isIdentityAlive } from './registry.mjs'
import { archiveDirectories, jsonRecords, observe, readRegularFile, readTextWindow, stateInspect, stateRead } from './state.mjs'
import { isDeepStrictEqual } from 'node:util'

/** @typedef {import('./db.mjs').Target} Target */
/** @typedef {import('./db.mjs').TargetOptions} TargetOptions */
/** @typedef {import('./state.mjs').Evidence<unknown>} Evidence */
/** @typedef {import('./db.mjs').Connection} Connection */
/** @typedef {{source: string, ts: string | null, data: unknown}} TimelineEvent */
/** @typedef {{type: 'started'|'event'|'warning'|'result'|'error', payload: unknown}} Frame */
/** @typedef {{name: string, root: string, rel: string, json: boolean}} LogSource */

const logBudget = 2 * 1024 * 1024
/** @param {unknown} data @returns {Record<string, unknown>} */
function asRecord(data) { return data !== null && typeof data === 'object' && !Array.isArray(data) ? /** @type {Record<string, unknown>} */ (data) : {} }

/** @param {Target} target @returns {LogSource[]} */
function logSources(target) {
  const names = target.targetReal ? [] : ['console', 'exceptions', 'lifecycle', 'faults']
  return [
    ...names.map(name => ({ name: `obs/${name}.jsonl`, root: target.root, rel: `obs/${name}.jsonl`, json: true })),
    { name: 'daemon.log', root: target.userDataDir, rel: 'logs/daemon.log', json: false }
  ]
}

/** @param {LogSource} source @param {string} line @returns {TimelineEvent} */
function logEvent(source, line) {
  let data = /** @type {unknown} */ (line)
  try { data = JSON.parse(line) } catch { /* daemon logs may be plain text */ }
  if (source.json && (data === null || typeof data !== 'object' || Array.isArray(data))) {
    throw new DevCliError('Malformed observer record', { code: 'invalid_observer_jsonl' })
  }
  const record = asRecord(data)
  const candidate = record.ts ?? record.timestamp ?? record.at ?? /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)/.exec(line)?.[0]
  const timestamp = typeof candidate === 'number' ? candidate : typeof candidate === 'string' ? Date.parse(candidate) : NaN
  return { source: source.name, ts: Number.isFinite(timestamp) && Math.abs(timestamp) <= 8.64e15 ? new Date(timestamp).toISOString() : null, data }
}

/** @param {TimelineEvent} event @param {string} [runId] */
function matchesRun(event, runId) {
  if (!runId) return true
  const record = asRecord(event.data)
  const payload = asRecord(record.payload ?? record.data ?? record.event)
  const ids = [record.runId, record.appRunId, record.observedRunId, payload.runId, payload.appRunId, payload.observedRunId]
  if (ids.includes(runId)) return true
  if (typeof event.data !== 'string') return false
  // Plain logs do not carry typed fields. Only match an explicit run label, never a UUID in message text.
  const logged = /\b(?:runId|appRunId|run_id)\s*[=:]\s*["']?([^\s,;"'\]}]+)/g
  return [...event.data.matchAll(logged)].some(match => match[1] === runId)
}

/** @param {Target} target @param {LogSource} source */
function readEvents(target, source) {
  const rotationPath = `${source.rel}.coverage.json`
  const rotation = () => {
    const path = resolveSafeUserDataPath(source.root, rotationPath)
    return existsSync(path) ? readRegularFile(path, 4096).toString('utf8') : undefined
  }
  return observe(target, source.name, () => {
    const paths = source.json ? [2, 1, 0] : [3, 2, 1, 0]
    const before = source.json ? rotation() : undefined
    let rotated = false
    /** @type {TimelineEvent[]} */
    const events = []
    let remaining = logBudget
    let found = false
    let malformed = 0
    let truncated = false
    for (const n of paths.slice().reverse()) {
      const path = resolveSafeUserDataPath(source.root, `${source.rel}${n ? `.${n}` : ''}`)
      if (!existsSync(path)) continue
      found = true
      rotated ||= n > 0
      const window = readTextWindow(path, remaining, true)
      remaining -= Buffer.byteLength(window.text)
      truncated ||= window.truncated
      const lines = window.text.split(/\r?\n/)
      if (source.json && lines.at(-1)) { lines.pop(); malformed++ }
      const group = []
      for (const line of lines.filter(Boolean)) {
        try { group.push(logEvent(source, line)) } catch { malformed++ }
      }
      events.unshift(...group.slice(-25_000))
      if (events.length > 25_000 || group.length > 25_000) { events.splice(0, events.length - 25_000); truncated = true }
    }
    const after = source.json ? rotation() : undefined
    const boundary = asRecord(after === undefined ? null : JSON.parse(after)).droppedThrough
    const droppedThrough = boundary === null ? null : typeof boundary === 'string' && Number.isFinite(Date.parse(boundary)) ? Date.parse(boundary) : undefined
    if (!found && after === undefined) throw new DevCliError('No recorded log', { code: 'log_not_found' })
    return { events, malformed, truncated, rotated, droppedThrough, rotating: before !== after || !found }
  }, value => value.rotating ? 'rotation_in_progress' : value.truncated ? 'byte_limit' : value.malformed ? 'malformed_or_pending_line' : value.events.some(event => asRecord(event.data).truncated === true || event.ts === null) ? 'incomplete_records' : undefined)
}

/** @param {Target} target */
function faultReceipt(target) {
  return observe(target, 'fault/receipt.json', () => {
    const armPath = resolveSafeUserDataPath(target.root, 'fault/arm.json')
    const receiptPath = resolveSafeUserDataPath(target.root, 'fault/receipt.json')
    const arm = asRecord(JSON.parse(readRegularFile(armPath, 64 * 1024).toString('utf8')))
    const receipt = asRecord(JSON.parse(readRegularFile(receiptPath, 64 * 1024).toString('utf8')))
    if (typeof arm.token !== 'string' || arm.token !== receipt.token) return { events: [], malformed: 0 }
    /** @type {TimelineEvent[]} */
    const events = [{ source: 'fault/receipt.json', ts: statSync(receiptPath).mtime.toISOString(), data: {
      kind: arm.kind, phase: arm.phase, observedRunId: receipt.observedRunId, triggerCount: receipt.triggerCount, timestampSource: 'file_mtime'
    } }]
    return { events, malformed: 0 }
  }, data => data.events.length ? 'timestamp_from_file_mtime' : undefined)
}

/** @param {TimelineEvent} event */
function isConsoleError(event) {
  const row = asRecord(event.data)
  const payload = asRecord(row.payload ?? row.params ?? row.data)
  return event.source === 'obs/exceptions.jsonl' || [row.level, row.type, row.severity, payload.level, payload.type, asRecord(payload.entry).level]
    .some(value => typeof value === 'string' && /^(error|fatal|assert|exception)$/i.test(value)) || row.method === 'Runtime.exceptionThrown'
}

/** @param {unknown} raw */
function processEvidence(raw) {
  const { pid, identityKey } = asRecord(raw)
  if (!Number.isSafeInteger(pid) || typeof pid !== 'number' || pid < 1 || typeof identityKey !== 'string') return { alive: null, reason: 'identity_unrecorded' }
  const identity = { pid, identityKey }
  return { identity, alive: isIdentityAlive(identity) }
}

/** @param {TargetOptions} options */
export async function runInspect(options) {
  const target = resolveTarget(options)
  const { record } = target
  const daemon = existsSync(target.userDataDir) ? readDaemonHolder(target) : { verdict: 'no-lock' }
  const observed = daemon.verdict === 'verified' ? await readDaemonInfo(target) : null
  const info = observed && 'identity' in daemon && readDaemonHolder(target).identity?.identityKey === daemon.identity?.identityKey ? observed : null
  const observer = logSources(target).filter(source => /obs\/(console|exceptions)/.test(source.name)).map(source => readEvents(target, source))
  const count = observer.reduce((sum, source) => sum + (source.data?.events.filter(isConsoleError).length ?? 0), 0)
  const observerErrors = { status: observer.length && observer.every(source => source.status === 'exact') ? 'exact'
    : observer.some(source => source.data) ? 'partial' : 'unavailable', count: observer.some(source => source.data) ? count : null,
    sources: observer.map(({ source, status }) => ({ source, status })) }
  const processes = asRecord(record?.processes)
  return {
    id: target.id, buildId: typeof record?.buildId === 'string' ? record.buildId : info?.build ?? null, daemonBuildId: info?.build ?? null,
    providerMode: record?.providerMode ?? null,
    processes: {
      app: processEvidence(record?.appIdentity ?? record?.app ?? processes.app),
      daemon: { ...daemon, alive: daemon.verdict === 'verified' ? true : ['exited', 'pid-reused', 'zombie'].includes(daemon.verdict) ? false : null },
      observer: processEvidence(record?.observerIdentity ?? record?.observer ?? processes.observer)
    }, activity: info?.activeRuns === undefined ? { status: 'unavailable', reason: 'daemon_activity_unobserved' }
      : { status: 'exact', activeRuns: info.activeRuns },
    observerErrors, state: stateInspect(options),
    logs: { ...Object.fromEntries(logSources(target).map(source => [source.name, existsSync(source.root) ? resolveSafeUserDataPath(source.root, source.rel) : null])),
      ...(typeof record?.appLog === 'string' ? { app: record.appLog } : {}) }
  }
}

/** @param {Connection} conn @param {Set<string>} names @param {string} table @param {string} where @param {import('./db.mjs').Binding[]} params */
function matchingRows(conn, names, table, where, params) {
  if (!names.has(table)) return { status: 'unavailable', reason: 'table_not_found', rows: null }
  const result = selectRows(conn, `SELECT * FROM ${quoteIdentifier(table)} WHERE ${where}`, { params, limit: 300, maxBytes: 512 * 1024 })
  return { status: result.truncated ? 'partial' : 'exact', ...(result.truncated ? { reason: 'row_or_byte_limit' } : {}), rows: result.rows }
}

/** @param {Connection} conn @param {string} table */
function columns(conn, table) {
  return new Set(conn.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(row => row.name))
}

/** @param {Connection} conn @param {string} runId */
function orchEvidence(conn, runId) {
  const names = new Set(tableNames(conn))
  const runColumns = columns(conn, 'orch_p_run')
  const up = names.has('orch_legacy_run') ? matchingRows(conn, names, 'orch_legacy_run', 'ledger_run_id = ? OR run_id = ?', [runId, runId]) : null
  const ids = [...new Set([runId, ...(up?.rows?.map(row => row.run_id).filter(id => typeof id === 'string') ?? [])])]
  const placeholders = ids.map(() => '?').join(', ')
  const run = matchingRows(conn, names, 'orch_p_run', `run_id IN (${placeholders})${runColumns.has('app_run_id') ? ' OR app_run_id = ?' : ''}`, runColumns.has('app_run_id') ? [...ids, runId] : ids)
  const ledgerIds = [...new Set(run.rows?.map(row => row.run_id).filter(id => typeof id === 'string') ?? [])]
  const mapping = up && ledgerIds.length ? matchingRows(conn, names, 'orch_legacy_run', `run_id IN (${ledgerIds.map(() => '?').join(', ')})`, ledgerIds) : up
  const keys = [...new Set(run.rows?.map(row => row.session_key).filter(key => typeof key === 'string') ?? [])]
  const scope = keys.length ? `session_key IN (${keys.map(() => '?').join(', ')})` : '0'
  const session = matchingRows(conn, names, 'orch_p_session', scope, keys)
  const cursor = matchingRows(conn, names, 'orch_handoff_cursor', scope, keys)
  const provider = columns(conn, 'orch_provider_session')
  const identities = [...(cursor.rows ?? []), ...(session.rows ?? []).flatMap(row => {
    let catalog = asRecord(row.catalog)
    if (typeof row.catalog === 'string') try { catalog = asRecord(JSON.parse(row.catalog)) } catch { /* direct session_key evidence remains */ }
    return [{ provider: row.provider, cwd: row.cwd, native_session_id: row.native_id ?? catalog.nativeSessionId }]
  })].filter(row => typeof row.provider === 'string' && typeof row.native_session_id === 'string')
  const nativePairs = [...new Set(identities.map(row => JSON.stringify([row.provider, row.native_session_id])))].slice(0, 300).map(pair => /** @type {string[]} */ (JSON.parse(pair)))
  const useNative = provider.has('native_session_id') && provider.has('provider') && nativePairs.length > 0
  const native = useNative ? ` OR (provider, native_session_id) IN (VALUES ${nativePairs.map(() => '(?, ?)').join(', ')})` : ''
  const providerSession = matchingRows(conn, names, 'orch_provider_session', scope + native, [...keys, ...useNative ? nativePairs.flat() : []])
  const tables = { orch_p_run: run, orch_p_session: session, orch_handoff_cursor: cursor, orch_provider_session: providerSession }
  const legacyIds = (mapping?.rows ?? []).map(row => row.ledger_run_id).filter(id => typeof id === 'string')
  const appRunIds = (run.rows ?? []).map(row => row.app_run_id).filter(id => typeof id === 'string')
  return { tables, mapping, linkedRunIds: [...new Set([...legacyIds, ...appRunIds, ...ids, ...ledgerIds])],
    completeness: ledgerIds.length > 1 ? 'ambiguous_run_mapping' : !runColumns.has('app_run_id') ? 'app_run_id_unavailable' : mapping?.status === 'partial' || Object.values(tables).some(table => table.status !== 'exact') ? 'incomplete_tables' : undefined }
}

/** @param {string} cwd */
function gitEvidence(cwd) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  /** @param {string[]} args */
  const git = args => {
    const result = spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args], {
      cwd, env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      encoding: 'utf8', timeout: 5_000, maxBuffer: logBudget
    })
    if (result.status !== 0) throw new DevCliError(result.stderr || result.error?.message || 'git failed', { code: result.error?.name ?? 'git_unavailable' })
    return result.stdout
  }
  // A worktree's configured filters may execute programs while Git reads changed files.
  const config = git(['config', '--list', '--name-only']).split('\n')
  const filters = new Set(config.flatMap(key => /^filter\.(.+)\.(?:process|clean|required)$/i.exec(key)?.[1] ?? []))
  const overrides = [...filters].flatMap(name => ['-c', `filter.${name}.process=`, '-c', `filter.${name}.clean=`, '-c', `filter.${name}.required=false`])
  const diff = (...extra) => git([...overrides, 'diff', '--stat', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', ...extra])
  return { cwd, status: git([...overrides, 'status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=all']), unstagedDiffStat: diff(), stagedDiffStat: diff('--cached'), filtersDisabled: filters.size > 0 }
}

/** @param {Target} target @param {string} runId */
function collectRunEvidence(target, runId) {
  const orchestration = observe(target, 'orchestration.db', () => readDatabase(target, 'orch', conn => orchEvidence(conn, runId)), data => data.completeness)
  const ids = orchestration.data?.completeness === 'ambiguous_run_mapping' ? [runId] : [...new Set([runId, ...orchestration.data?.linkedRunIds ?? []])]
  const main = observe(target, 'scry.db', () => readDatabase(target, 'main', conn => {
    const names = new Set(tableNames(conn))
    const selected = ['spans', 'turns', 'tool_calls', 'usage_ledger'].filter(name => names.has(name) && columns(conn, name).has('run_id'))
    return { tables: Object.fromEntries(selected.map(name => [name, matchingRows(conn, names, name, `run_id IN (${ids.map(() => '?').join(', ')})`, ids)])) }
  }), data => !Object.keys(data.tables).length ? 'run_tables_not_found' : Object.values(data.tables).some(table => table.status !== 'exact') ? 'incomplete_tables' : undefined)
  const matches = (turn) => ids.includes(turn.runId)
  const files = (source, dirs) => observe(target, source, () => jsonRecords(target, dirs, record => {
    const turns = record.turns.filter(matches)
    if (!turns.length) return undefined
    return { ...record, turns }
  }), data => data.incomplete ? 'unreadable_or_budget' : undefined)
  const conversations = files('conversations', ['conversations'])
  const archives = files('trace-archive', archiveDirectories)
  const observedCwds = [...new Set(conversations.data?.records.map(entry => entry.data.cwd).filter(cwd => typeof cwd === 'string'))]
  const cwd = observedCwds[0] ?? target.record?.workspaceDir ?? target.record?.workspace
  const workspace = observe(target, 'git', () => {
    if (observedCwds.length > 1) throw new DevCliError('Run matches multiple workspace identities', { code: 'ambiguous_run_workspace' })
    if (typeof cwd !== 'string') throw new DevCliError('Workspace is not recorded', { code: 'workspace_unavailable' })
    return gitEvidence(cwd)
  }, data => data.filtersDisabled ? 'git_filters_disabled' : undefined)
  return { runId, linkedRunIds: ids, conversations, archives, main, orchestration, workspace }
}

/** @param {TargetOptions & {runId: string, offline?: boolean, lifecycleHooks?: import('./db.mjs').LifecycleHooks}} options */
export async function runEvidence(options) {
  const { runId, offline, lifecycleHooks } = options
  const target = offline ? resolveWritableTarget(options) : resolveTarget(options)
  if (!runId) throw new DevCliError('Specify a run ID', { code: 'run_id_required' })
  const capture = () => collectRunEvidence(target, runId)
  return offline ? withOfflineDaemon(target, lifecycleHooks, async () => {
    await waitForDatabase(target, 'orch', true)
    return capture()
  }) : capture()
}

/** @param {TargetOptions & {runId?: string, limit?: number}} options */
export function runTimeline(options) {
  const { limit = 200, runId } = options
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 25_000) throw new DevCliError('Invalid timeline limit', { code: 'invalid_limit' })
  const target = resolveTarget(options)
  const sources = [...logSources(target).map(source => readEvents(target, source)), ...(!target.targetReal ? [faultReceipt(target)] : [])]
  const events = sources.flatMap(source => source.data?.events.filter(event => matchesRun(event, runId)) ?? [])
    .sort((a, b) => (a.ts ?? '').localeCompare(b.ts ?? ''))
  const truncated = events.length > limit
  return { events: events.slice(-limit), truncated,
    sources: sources.map(({ data, ...status }) => ({ ...status, records: data?.events.length ?? null, malformed: data?.malformed ?? null })) }
}

/** @typedef {{key: string, offset: number, carry: Buffer, discard: boolean}} LogCursor */
/** @param {LogSource} source @param {LogCursor | undefined} cursor @param {boolean} initialize */
function follow(source, cursor, initialize) {
  const path = resolveSafeUserDataPath(source.root, source.rel)
  const fd = openSync(path, 'r')
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1) throw new DevCliError('Not an unaliased log file', { code: 'file_unavailable' })
    const key = `${stat.dev}:${stat.ino}`
    if (!cursor || cursor.key !== key || cursor.offset > stat.size) cursor = { key, offset: initialize ? stat.size : 0, carry: Buffer.alloc(0), discard: false }
    const limit = Math.min(logBudget, stat.size - cursor.offset)
    if (!limit) return { cursor, lines: [], dropped: false }
    const block = Buffer.alloc(limit)
    const read = readSync(fd, block, 0, limit, cursor.offset)
    cursor.offset += read
    let bytes = Buffer.concat([cursor.carry, block.subarray(0, read)])
    if (cursor.discard) {
      const first = bytes.indexOf(10)
      if (first < 0) return { cursor, lines: [], dropped: false }
      cursor.discard = false
      bytes = bytes.subarray(first + 1)
    }
    const end = bytes.lastIndexOf(10)
    cursor.carry = bytes.subarray(end + 1)
    const dropped = cursor.carry.length > logBudget
    if (dropped) { cursor.carry = Buffer.alloc(0); cursor.discard = true }
    return { cursor, lines: bytes.subarray(0, end + 1).toString('utf8').split(/\r?\n/).filter(Boolean), dropped }
  } finally { closeSync(fd) }
}

/** @param {TargetOptions & {runId?: string, timeoutMs?: number, signal?: AbortSignal, onFrame?: (frame: Frame) => void}} options */
export async function runWatch(options) {
  const { runId, timeoutMs = 30_000, onFrame = ({ type, payload }) => writeStreamFrame(type, payload) } = options
  const target = resolveTarget(options)
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647) throw new DevCliError('Invalid watch timeout', { code: 'invalid_timeout' })
  const signal = new AbortController()
  const interrupt = () => signal.abort('interrupted')
  const cancel = options.signal ?? signal.signal
  if (!options.signal) {
    process.on('SIGINT', interrupt)
    process.on('SIGTERM', interrupt)
  }
  const deadline = Date.now() + timeoutMs
  const sources = logSources(target)
  /** @type {Map<string, LogCursor>} */
  const cursors = new Map()
  const unavailable = new Map()
  let emitted = 0
  /** @param {boolean} initial */
  const scan = initial => {
    for (const source of sources) {
      try {
        const old = cursors.get(source.name)
        const { cursor, lines, dropped } = follow(source, old, initial)
        cursors.set(source.name, cursor)
        unavailable.delete(source.name)
        if (dropped || (old && old !== cursor)) onFrame({ type: 'warning', payload: { source: source.name, reason: dropped ? 'oversized_line' : 'log_rotated_or_truncated' } })
        for (const line of lines) {
          let event
          try { event = logEvent(source, line) } catch {
            onFrame({ type: 'warning', payload: { source: source.name, reason: 'invalid_observer_jsonl' } })
            continue
          }
          if (matchesRun(event, runId)) { onFrame({ type: 'event', payload: event }); emitted++ }
        }
      } catch (error) {
        const reason = error.code ?? error.message
        if (unavailable.get(source.name) !== reason) onFrame({ type: 'warning', payload: { source: source.name, reason } })
        unavailable.set(source.name, reason)
      }
    }
  }
  try {
    onFrame({ type: 'started', payload: { id: target.id, runId: runId ?? null, timeoutMs } })
    scan(true)
    while (!cancel.aborted && Date.now() < deadline) {
      await delay(Math.min(80, Math.max(0, deadline - Date.now())), undefined, { signal: cancel }).catch(error => {
        if (error.name !== 'AbortError') throw error
      })
      if (!cancel.aborted) scan(false)
    }
    const result = { outcome: cancel.aborted ? 'interrupted' : 'timeout', events: emitted,
      unavailable: Object.fromEntries(unavailable) }
    onFrame({ type: 'result', payload: result })
    return result
  } catch (error) {
    onFrame({ type: 'error', payload: { message: error.message, code: error.code ?? 'watch_error' } })
    throw error
  } finally { process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt) }
}

/** @typedef {{type: 'no-console-errors', since?: string} | {type: 'zero-leftover-locks'} | {type: 'db-row-exists', db?: 'main'|'orch', sql: string, params?: import('./db.mjs').QueryOptions['params']} | {type: 'file-exists', relPath: string} | {type: 'file-contains', relPath: string, text: string} | {type: 'state-equals', relPath: string, value: unknown}} Assertion */

/** @param {Target} target @param {string} [since] */
function consoleAssertion(target, since) {
  const until = Date.now()
  const requested = since === undefined ? undefined : Date.parse(since)
  if (requested !== undefined && (!Number.isFinite(requested) || requested > until)) {
    throw new DevCliError('since must name a timestamp at or before this assertion', { code: 'invalid_assertion_window' })
  }
  const logs = logSources(target).filter(source => /^obs\/(lifecycle|console|exceptions)\.jsonl$/.test(source.name))
    .map(source => readEvents(target, source))
  const [consoleLog, exceptions, lifecycle] = logs
  const generation = target.record?.observerGeneration
  const events = lifecycle?.data?.events.filter(event => generation === undefined || asRecord(event.data).generation === generation) ?? []
  const eventName = event => {
    const row = asRecord(event.data)
    const name = row.event ?? row.type
    return typeof name === 'string' ? name : ''
  }
  const marker = events.find(event => event.ts && eventName(event) === 'subscriptions_enabled' &&
    asRecord(asRecord(event.data).subscriptions).console === true && asRecord(asRecord(event.data).subscriptions).exceptions === true)
  const firstSubscribed = marker ? Date.parse(marker.ts) : null
  const from = requested ?? firstSubscribed
  const window = { since: from === null ? null : new Date(from).toISOString(), until: new Date(until).toISOString() }
  const inWindow = event => event.ts === null || ((from === null || Date.parse(event.ts) >= from) && Date.parse(event.ts) <= until)
  const errors = [consoleLog, exceptions].flatMap(log => log?.data?.events.filter(event => inWindow(event) && isConsoleError(event)) ?? [])
  const gaps = events.filter(event => {
    const row = asRecord(event.data)
    if (row.initial === true && eventName(event) === 'gap' && requested === undefined) return false
    if (eventName(event) === 'gap') {
      const resumed = typeof row.resumedAt === 'string' ? Date.parse(row.resumedAt) : NaN
      const started = typeof row.startedAt === 'string' ? Date.parse(row.startedAt) : NaN
      return (!Number.isFinite(started) || started <= until) && (from === null || !Number.isFinite(resumed) || resumed > from)
    }
    return ['disconnect', 'disconnected', 'stopped', 'Inspector.targetCrashed', 'Runtime.executionContextsCleared', 'Page.frameNavigated'].includes(eventName(event)) && inWindow(event)
  })
  const lastTransition = events.findLast(event => ['subscriptions_enabled', 'disconnect', 'disconnected', 'stopped',
    'Inspector.targetCrashed', 'Runtime.executionContextsCleared', 'Page.frameNavigated', 'Page.loadEventFired'].includes(eventName(event)))
  const coverageEnded = lastTransition && !['subscriptions_enabled', 'Page.loadEventFired'].includes(eventName(lastTransition))
  const observer = target.record?.observer
  const observerDead = observer !== undefined && processEvidence(observer).alive !== true && target.record?.state === 'ready'
  const subscribed = firstSubscribed !== null && target.record?.observerCoverage !== 'current_connection_only'
  const sources = logs.map(({ data, ...log }) => {
    const oldest = data?.events.find(event => event.ts)?.ts
    const rotationMayPrecedeFirstMarker = log.source === lifecycle?.source && requested === undefined && data?.droppedThrough !== null
    const rotatedAway = data && (typeof data.droppedThrough === 'number'
      ? rotationMayPrecedeFirstMarker || from === null || data.droppedThrough >= from
      : data.droppedThrough === undefined && data.rotated && (rotationMayPrecedeFirstMarker || from === null || !oldest || Date.parse(oldest) > from))
    if (rotatedAway) return { ...log, status: 'partial', reason: 'rotated_away_window', records: data.events.filter(inWindow).length }
    if (subscribed && log.status === 'unavailable' && log.reason === 'log_not_found' && log.source !== lifecycle?.source) {
      return { source: log.source, observedAt: log.observedAt, buildId: log.buildId, status: 'exact', records: 0 }
    }
    return { ...log, records: data?.events.filter(inWindow).length ?? null }
  })
  const reasons = [...new Set([
    !subscribed && 'subscriptions_unconfirmed', subscribed && requested !== undefined && firstSubscribed > requested && 'subscription_started_after_window',
    (gaps.length > 0 || coverageEnded || observerDead) && 'observer_gap_or_disconnect',
    ...sources.flatMap(source => 'reason' in source ? [source.reason] : [])
  ].filter(Boolean))]
  const lifecycleTruncated = sources.some(source => source.source === lifecycle?.source && source.status === 'partial')
  const status = !subscribed && !lifecycleTruncated ? 'unavailable' : reasons.length ? 'partial' : 'exact'
  return { status, window, reasons, errors, gaps, sources }
}
/** @param {TargetOptions & {spec: Assertion}} options */
export async function runAssert(options) {
  const target = resolveTarget(options)
  const { spec } = options
  /** @param {boolean} pass @param {unknown} evidence */
  const result = (pass, evidence) => ({ pass, assertion: spec.type, evidence })
  try {
    switch (spec.type) {
      case 'no-console-errors': {
        const evidence = consoleAssertion(target, spec.since)
        return result(evidence.status === 'exact' && evidence.errors.length === 0, evidence)
      }
      case 'db-row-exists': {
        const query = await dbQuery({ ...options, db: spec.db, sql: spec.sql, params: spec.params, limit: 1, maxBytes: logBudget })
        return result(query.rows.length > 0, query)
      }
      case 'file-exists': {
        const { path } = stateRead({ ...options, relPath: spec.relPath })
        return result(true, { exists: true, path })
      }
      case 'file-contains':
      case 'state-equals': {
        const { path, content } = stateRead({ ...options, relPath: spec.relPath })
        if (spec.type === 'file-contains') return result(content.includes(spec.text), { path, content })
        const actual = JSON.parse(content)
        return result(isDeepStrictEqual(actual, spec.value), { path, actual, expected: spec.value })
      }
      case 'zero-leftover-locks': {
        const checked = ['daemon/daemon.lock', 'daemon/local.sock', 'daemon/enroll.sock', 'scry-userdata.lock',
          'remote/pairing/pairing-state.lock', 'remote/ledger/session-ledger.lock', 'remote/output/run-output.lock']
        const remaining = checked.filter(rel => existsSync(resolveSafeUserDataPath(target.userDataDir, rel)))
        return result(remaining.length === 0, { checked, remaining })
      }
      default: return result(false, { code: 'unknown_assertion' })
    }
  } catch (error) {
    return result(false, { status: 'unavailable', code: error.code ?? 'assertion_error', message: error.message,
      ...(error instanceof DevCliError ? { details: error.details } : {}) })
  }
}
