import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, rmSync } from 'node:fs'
import { readTextWindow } from './state.mjs'
import { dirname, join } from 'node:path'
import { connect as tlsConnect } from 'node:tls'
import { setTimeout as delay } from 'node:timers/promises'
import { createInstanceLayout, assertWritableTarget, captureProcessIdentity, isIdentityAlive, loadInstance,
  removeInstanceRecord, saveInstance, stopVerifiedTree, withInstanceLock, writeAtomicJson } from './registry.mjs'
import { DevCliError, EXIT_CONFLICT, EXIT_ENV_NOT_READY, EXIT_GUARDRAIL, EXIT_NOT_FOUND, EXIT_UNKNOWN_TIMEOUT } from './protocol.mjs'
import { prepareElectronRuntimeRoot, readRuntimeSnapshot } from './runtime-env.mjs'
import { instanceEnvironment, initializeWorkspace, removeStagedAuth } from './app.mjs'

/** @typedef {import('./registry.mjs').ProcessIdentity} ProcessIdentity */
/** @typedef {{daemonState: string, userDataDir: string}} Fixture */
/** @typedef {{lock?: {pid: number, startedBy?: string, identityKey: string}, verdict: string, identity?: ProcessIdentity & {ppid: number}}} Holder */
/** @typedef {Omit<ReturnType<typeof createInstanceLayout>, 'state'|'generation'> & {state: import('./registry.mjs').InstanceState, generation: number}} Layout */
/** @typedef {{providerMode?: 'real'|'smoke'|'none', provider?: 'real'|'smoke'|'none', homeMode?: 'real'|'staged'|'empty', home?: 'real'|'staged'|'empty', name?: string, alias?: string, workspace?: string, copyAuth?: boolean, smokeSet?: 'default'|'conversations'|'side-chat', only?: string|string[], disable?: string|string[], remoteHost?: boolean, noAutoFix?: boolean, waitTimeout?: number, waitTimeoutMs?: number}} LaunchOptions */
/** @typedef {Layout & {kind: 'app'|'daemon', config: LaunchOptions & {supervised?: boolean}, appVersion?: string, buildId?: string, runtimeRoot?: string, app?: ProcessIdentity, daemon?: ProcessIdentity, supervisor?: ProcessIdentity, observer?: ProcessIdentity, launcher?: ProcessIdentity, descendants?: ProcessIdentity[], owner?: ProcessIdentity, cdpPort?: number, appLog: string, daemonLog: string}} Managed */
/** @typedef {{repoRoot: string, id: string}} Target */
/** @typedef {{cert: string, ca: string, key: string}} Credentials */
/** @typedef {{hostId: string, logId: string, seq: number}} Cursor */
/** @type {{daemonHolder: (f: Fixture) => Holder, stopFixtureDaemon: (f: Fixture, options?: {timeoutMs: number}) => Promise<{remaining: unknown[], processScan?: unknown}>}} */
const { daemonHolder, stopFixtureDaemon } = await import(String('../b4v/fixture.mjs'))
/** @type {{descendants: (rows: ProcessIdentity[], pid: number) => ProcessIdentity[], listProcesses: () => ProcessIdentity[], processesWithEnv: (key: string, value: string) => {status: string, rows?: ProcessIdentity[]}, signalVerified: (identity: ProcessIdentity, signal: NodeJS.Signals) => {signalled: boolean, verdict: string}}} */
export const processIdentity = await import(String('../b4v/process-identity.mjs'))
/** @type {{PROTOCOL: number, waitForSocket: (path: string, ms: number, alive: () => boolean) => Promise<boolean>, enrollLocalDevice: (state: string, label: string) => Promise<Credentials>}} */
const { PROTOCOL, waitForSocket, enrollLocalDevice } = await import(String('../daemon-fixture.mjs'))
export const INSTANCE_ENV = 'SCRY_DEV_INSTANCE_ROOT'

/** @param {LaunchOptions} options */
export function launchTimeout(options) {
  const ms = options.waitTimeoutMs ?? options.waitTimeout ?? 60_000
  if (!Number.isSafeInteger(ms) || ms < 1) throw new DevCliError('Invalid launch wait timeout', { code: 'invalid_wait_timeout' })
  return ms
}

/** @param {Target} target @param {Managed['kind']} [kind] @returns {Managed} */
export function managedInstance({ repoRoot, id }, kind) {
  const record = /** @type {Managed} */ (/** @type {unknown} */ (loadInstance(repoRoot, id)))
  if ((kind && record.kind !== kind) || !['app', 'daemon'].includes(record.kind)) {
    throw new DevCliError('Instance is the wrong kind', { code: 'wrong_instance_kind', exitCode: EXIT_CONFLICT })
  }
  assertWritableTarget(record.root)
  return record
}

/** @param {Managed} record */
export function fixtureFor(record) {
  assertWritableTarget(record.daemonStateDir)
  return { daemonState: record.daemonStateDir, userDataDir: record.userDataDir }
}

/** @param {Managed} record */
export function liveDaemon(record) {
  const holder = daemonHolder(fixtureFor(record))
  if (holder.verdict !== 'verified' || !holder.identity) return { holder, daemon: undefined, supervisor: undefined }
  const pid = /^supervisor:(\d+)$/.exec(holder.lock?.startedBy ?? '')?.[1]
  const parent = pid && Number(pid) === holder.identity.ppid ? captureProcessIdentity(Number(pid)) : undefined
  const supervisor = parent && /daemon-supervisor\.js(\s|$)/.test(parent.command ?? '') ? parent : undefined
  return { holder, daemon: holder.identity, supervisor }
}

/** @param {ProcessIdentity} identity */
export function identityState(identity) {
  if (isIdentityAlive(identity)) return 'alive'
  const row = captureProcessIdentity(identity.pid)
  if (row) return row.status.startsWith('Z') || row.identityKey !== identity.identityKey ? 'dead' : 'unknown'
  try { process.kill(identity.pid, 0) } catch (error) { if (error?.code === 'ESRCH') return 'dead' }
  return 'unknown'
}

/** @param {Managed} record */
export function scanInstance(record) {
  const scans = [processIdentity.processesWithEnv(INSTANCE_ENV, record.root), processIdentity.processesWithEnv('SCRY_DAEMON_STATE_DIR', record.daemonStateDir)]
  const local = liveDaemon(record)
  const identities = [record.app, record.observer, record.launcher, record.supervisor, record.daemon, ...record.descendants ?? [], local.supervisor, local.daemon,
    ...scans.flatMap(scan => scan.rows ?? [])].filter(item => item !== undefined)
  return { scan: scans.every(result => result.status === 'available') ? 'available' : 'unavailable',
    identities: [...new Map(identities.map(item => [item.identityKey, item])).values()], daemonProcesses: scans[1].rows ?? [], ...local }
}

/** @param {Managed} record @param {{appOnly?: boolean, daemonOnly?: boolean}} [options] */
export async function stopInstanceProcesses(record, { appOnly = false, daemonOnly = false } = {}) {
  const before = scanInstance(record)
  const daemonRoots = [before.supervisor, before.daemon, record.supervisor, record.daemon, record.launcher].filter(item => item !== undefined)
  const excluded = new Set([...daemonRoots, ...before.daemonProcesses].map(item => item.pid))
  let verified = before.scan === 'available'
  try {
    const rows = processIdentity.listProcesses()
    verified &&= rows.some(row => row.pid === process.pid)
    for (const pid of [...excluded]) for (const row of processIdentity.descendants(rows, pid)) excluded.add(row.pid)
  } catch { verified = false }
  /** @param {ProcessIdentity|undefined} identity @param {Iterable<number>} [excludePids] */
  const stop = async (identity, excludePids) => {
    if (!identity || identityState(identity) === 'dead') return
    const evidence = await stopVerifiedTree(identity, { excludePids, timeoutMs: 3000 })
    if (evidence.status !== 'stopped' && identityState(identity) !== 'dead') verified = false
  }
  if (!daemonOnly) {
    await stop(record.observer)
    await stop(record.app, excluded)
  }
  if (!appOnly) {
    for (const identity of daemonRoots) await stop(identity)
    const evidence = await stopFixtureDaemon(fixtureFor(record), { timeoutMs: 3000 })
    if (evidence.processScan || evidence.remaining.length) verified = false
  }
  const afterStop = scanInstance(record)
  if (appOnly) for (const item of afterStop.daemonProcesses) excluded.add(item.pid)
  const owned = [...before.identities, ...afterStop.identities]
  const targets = owned.filter(item => (!appOnly || !excluded.has(item.pid)) && (!daemonOnly || excluded.has(item.pid)))
  for (const item of targets) await stop(item, appOnly ? excluded : undefined)
  const after = scanInstance(record)
  const remaining = [...targets, ...after.identities.filter(item => (!appOnly || !excluded.has(item.pid)) && (!daemonOnly || excluded.has(item.pid)))].filter(item => identityState(item) !== 'dead')
  return { status: verified && after.scan === 'available' && !remaining.length ? 'stopped' : 'unverified', remainingPids: [...new Set(remaining.map(item => item.pid))] }
}

/** @param {string} command @param {string[]} args @param {{cwd: string, env: NodeJS.ProcessEnv, log: string}} options */
export async function spawnInstance(command, args, { cwd, env, log }) {
  assertWritableTarget(log)
  mkdirSync(dirname(log), { recursive: true, mode: 0o700 })
  const fd = openSync(log, 'a', 0o600)
  let child
  try { child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', fd, fd] }) }
  finally { closeSync(fd) }
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
  })
  child.unref()
  const identity = child.pid && captureProcessIdentity(child.pid)
  if (!identity) throw new DevCliError('Cannot capture spawned process identity', { code: 'spawn_identity_unverified', exitCode: EXIT_ENV_NOT_READY })
  return identity
}

/** @param {Managed} record @param {ProcessIdentity|undefined} identity */
export function killInstanceTarget(record, identity) {
  const proof = identity && processIdentity.signalVerified(identity, 'SIGKILL')
  if (!proof?.signalled) throw new DevCliError('Crash target is not verified alive', { code: 'crash_target_unverified', exitCode: EXIT_CONFLICT, details: { id: record.id, verdict: proof?.verdict } })
  return proof
}

/** @param {string} path @param {Credentials} auth @param {Record<string, unknown>} request @param {{timeoutMs?: number, signal?: AbortSignal}} [options] */
async function exchange(path, auth, request, { timeoutMs = 10_000, signal } = {}) {
  const deadline = AbortSignal.timeout(timeoutMs)
  const cancel = signal ? AbortSignal.any([signal, deadline]) : deadline
  cancel.throwIfAborted()
  const body = JSON.stringify({ ...request, protocol: PROTOCOL }) + '\n'
  const socket = tlsConnect({ path, ...auth, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', servername: 'scry-host', rejectUnauthorized: true })
  const abort = () => socket.destroy(cancel.reason)
  cancel.addEventListener('abort', abort, { once: true })
  try {
    socket.once('secureConnect', () => socket.write(body))
    socket.setEncoding('utf8')
    let text = ''
    for await (const chunk of socket) {
      text += chunk
      const end = text.indexOf('\n')
      if (text.length > 32 * 1024 * 1024) throw new Error('Daemon frame exceeds the read limit')
      if (end !== -1) return JSON.parse(text.slice(0, end))
    }
    throw new Error('Daemon closed without a complete frame')
  } finally {
    cancel.removeEventListener('abort', abort)
    socket.destroy()
  }
}

/** @param {Managed} record @returns {Credentials} */
function credentials(record) {
  if (record.kind === 'app') {
    // Only the owned test App deliberately writes a plaintext grant. Do not re-enroll:
    // that would invalidate the App's local grant.
    const grant = JSON.parse(readFileSync(join(record.userDataDir, 'daemon-client.json'), 'utf8'))
    return { cert: grant.certificatePEM, ca: grant.caPEM, key: grant.keyPEM }
  }
  return JSON.parse(readFileSync(join(record.root, 'cli-cred.json'), 'utf8'))
}

/** @param {Managed} record @param {Credentials} auth */
async function verifyDaemon(record, auth) {
  const info = await exchange(record.localSocket, auth, { op: 'daemonInfo' })
  if (info?.error === 'device_not_authorized') throw new DevCliError('Local daemon grant is not authorized', { code: 'daemon_grant_revoked' })
  if (info?.op !== 'daemonInfo' || info.protocol !== PROTOCOL || info.version !== record.appVersion || info.build !== record.buildId) {
    throw new DevCliError('Daemon wire identity does not match the runtime snapshot', { code: 'daemon_identity_mismatch', exitCode: EXIT_GUARDRAIL, details: { expected: { protocol: PROTOCOL, version: record.appVersion, build: record.buildId }, info } })
  }
  return info
}

/** @param {Managed} record */
async function enrollAndVerify(record) {
  const path = join(record.root, 'cli-cred.json')
  if (existsSync(path)) {
    try { return await verifyDaemon(record, credentials(record)) } catch (error) {
      if (error instanceof DevCliError && error.code !== 'daemon_grant_revoked') throw error
      if (!existsSync(join(record.daemonStateDir, 'local-enrollment.json'))) throw error
    }
  }
  const auth = await enrollLocalDevice(record.daemonStateDir, `scry-dev:${record.id}`)
  const info = await verifyDaemon(record, auth)
  writeAtomicJson(path, auth)
  return info
}

/** @param {Managed} record @param {Awaited<ReturnType<typeof prepareElectronRuntimeRoot>>} runtime */
async function launchDaemon(record, runtime) {
  const config = record.config
  const timeoutMs = launchTimeout(config)
  const { runtimeRoot, buildId, electronExecutable, resourcesPath, appVersion } = runtime
  const env = {
    ...instanceEnvironment(record, config), ELECTRON_RUN_AS_NODE: '1',
    SCRY_DAEMON_STATE_DIR: record.daemonStateDir, SCRY_DAEMON_USER_DATA_DIR: record.userDataDir,
    SCRY_DAEMON_APP_PATH: runtimeRoot, SCRY_DAEMON_RESOURCES_PATH: resourcesPath,
    SCRY_DAEMON_APP_VERSION: appVersion, SCRY_DAEMON_PACKAGED: '0', SCRY_DAEMON_STARTED_BY: `scry-dev:${record.id}`,
    ...(config.supervised && record.providerMode === 'smoke' ? { SCRY_DAEMON_SMOKE_FIXTURE_HOP: '1' } : {})
  }
  try {
    const launcher = await spawnInstance(electronExecutable, [join(runtimeRoot, 'out/main', config.supervised ? 'daemon-supervisor.js' : 'daemon.js')], {
      env, cwd: runtimeRoot, log: record.appLog
    })
    record = saveInstance(record.repoRoot, { ...record, launcher, appVersion, buildId, runtimeRoot })
    const started = Date.now()
    for (const path of [record.localSocket, record.enrollSocket]) {
      const socketFailure = (/** @type {boolean} */ exited) => new DevCliError(
        exited ? 'Daemon exited before its sockets became ready' : 'Daemon socket did not become ready', {
          code: exited ? 'daemon_exited' : 'daemon_socket_timeout', exitCode: exited ? EXIT_NOT_FOUND : EXIT_UNKNOWN_TIMEOUT, details: { path }
        })
      let ready
      try {
        ready = await waitForSocket(path, Math.max(0, timeoutMs - (Date.now() - started)), () => isIdentityAlive(launcher))
      } catch (error) {
        if (identityState(launcher) !== 'dead') throw error
        throw socketFailure(true)
      }
      if (!ready) throw socketFailure(identityState(launcher) === 'dead')
    }
    const { daemon, supervisor } = liveDaemon(record)
    if (!daemon || (config.supervised ? supervisor?.identityKey : daemon.identityKey) !== launcher.identityKey) {
      throw new DevCliError('Daemon lock is not held by this launch', { code: 'daemon_holder_unverified', exitCode: EXIT_GUARDRAIL })
    }
    const daemonInfo = await enrollAndVerify(record)
    return saveInstance(record.repoRoot, { ...record, daemon, supervisor, daemonInfo, owner: undefined, state: 'ready' })
  } catch (error) {
    if (error instanceof DevCliError && ['spawn_identity_unverified', 'daemon_exited', 'daemon_socket_timeout'].includes(error.code)) {
      const logTail = [record.daemonLog, record.appLog].flatMap(path => {
        try { return [readTextWindow(path, 4096, true).text.trimEnd()] } catch { return [] }
      }).filter(Boolean).join('\n')
      error.details = { .../** @type {object} */ (error.details), logTail }
    }
    const cleanup = await stopInstanceProcesses(record)
    saveInstance(record.repoRoot, { ...record, owner: undefined, state: cleanup.status === 'stopped' ? 'stopped' : 'stopping' })
    throw error
  }
}

/** @param {LaunchOptions & {repoRoot: string, supervised?: boolean}} options */
export async function daemonStart({ repoRoot, supervised = false, ...options }) {
  const providerMode = options.providerMode ?? options.provider ?? 'real'
  const homeMode = options.homeMode ?? options.home ?? (providerMode === 'real' ? 'real' : 'empty')
  const layout = createInstanceLayout({ repoRoot, kind: 'daemon', alias: options.alias ?? options.name, workspace: options.workspace, providerMode, homeMode })
  const created = /** @type {Managed} */ ({ ...layout, config: { ...options, supervised }, appLog: join(layout.root, 'daemon-launch.log'),
    daemonLog: join(layout.userDataDir, 'logs', 'daemon.log'), owner: captureProcessIdentity(process.pid) })
  let runtime
  try {
    runtime = await prepareElectronRuntimeRoot(repoRoot, { autoBuild: !options.noAutoFix, autoAbi: !options.noAutoFix })
    saveInstance(repoRoot, created)
  } catch (error) {
    rmSync(layout.root, { recursive: true, force: true })
    throw error
  }
  return withInstanceLock(repoRoot, layout.id, async () => {
    const record = managedInstance({ repoRoot, id: layout.id }, 'daemon')
    try {
      initializeWorkspace(record)
      writeAtomicJson(join(record.userDataDir, 'projects.json'), [{ cwd: record.workspace, lastOpenedAt: Date.now() }])
      return await launchDaemon(record, runtime)
    } catch (error) {
      const latest = managedInstance({ repoRoot, id: layout.id })
      const cleanup = await stopInstanceProcesses(latest)
      if (cleanup.status === 'stopped') {
        rmSync(latest.root, { recursive: true, force: true })
        removeInstanceRecord(repoRoot, latest.id)
      }
      throw error
    }
  })
}

/** @param {Target} target */
export async function daemonStatus(target) {
  const record = managedInstance(target)
  const { holder, daemon, supervisor } = liveDaemon(record)
  if (!daemon) return { id: record.id, state: record.state, holder: holder.verdict, daemon, supervisor }
  const daemonInfo = await verifyDaemon(record, credentials(record))
  const state = record.state === 'daemon-recovering' && daemon.identityKey !== record.daemon?.identityKey ? 'ready' : record.state
  return { id: record.id, state, registeredState: record.state, holder: holder.verdict, daemon, supervisor, daemonInfo }
}

/** @param {Target & {op?: string, payload?: Record<string, unknown>|'absent', request?: Record<string, unknown>, method?: string, args?: unknown[], absent?: number[], timeoutMs?: number, signal?: AbortSignal}} options */
export async function daemonCall({ repoRoot, id, op, payload, request, method, args, absent, timeoutMs, signal }) {
  const record = managedInstance({ repoRoot, id })
  const frame = request ?? { ...(payload === 'absent' ? {} : payload), op,
    ...(method !== undefined ? { method } : {}), ...(args !== undefined ? { args } : {}), ...(absent !== undefined ? { absent } : {}) }
  if (typeof frame.op !== 'string' || !frame.op) throw new DevCliError('A daemon operation is required', { code: 'invalid_daemon_operation' })
  return exchange(record.localSocket, credentials(record), frame, { timeoutMs, signal })
}

/** @param {unknown} value @returns {Cursor} */
function parseCursor(value) {
  const cursor = /** @type {Cursor} */ (value)
  if (!cursor || typeof cursor !== 'object' || typeof cursor.hostId !== 'string' || !cursor.hostId || cursor.hostId.length > 128 ||
      typeof cursor.logId !== 'string' || !cursor.logId || cursor.logId.length > 128 || !Number.isSafeInteger(cursor.seq) || cursor.seq < 0) {
    throw new DevCliError('Invalid subscribe cursor; expected hostId, logId and seq', { code: 'invalid_subscribe_cursor' })
  }
  return { hostId: cursor.hostId, logId: cursor.logId, seq: cursor.seq }
}

/** @param {Target & {views?: string|string[], session?: string|{sessionKey: string}, cursor?: string|Cursor, waitMs?: number, follow?: boolean, signal?: AbortSignal, onFrame?: (frame: any) => unknown}} options */
export async function daemonSubscribe({ repoRoot, id, views = ['activeRuns'], session, cursor, waitMs, follow = false, signal, onFrame }) {
  const list = Array.isArray(views) ? views : views.split(',')
  if (!list.length || list.length > 3 || new Set(list).size !== list.length || list.some(view => !['sessions', 'activeRuns', 'detail'].includes(view))) {
    throw new DevCliError('Invalid subscribe views', { code: 'invalid_subscribe_views' })
  }
  const sessionKey = typeof session === 'string' ? session : session?.sessionKey
  if ((list.includes('detail') && !sessionKey) || (sessionKey !== undefined && (!sessionKey || sessionKey.length > 4096 || sessionKey.includes('\0')))) {
    throw new DevCliError('Invalid subscribe session', { code: 'invalid_subscribe_session' })
  }
  const delayMs = waitMs ?? (follow ? 20_000 : 0)
  if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > 120_000) throw new DevCliError('Invalid subscribe wait', { code: 'invalid_subscribe_wait' })
  const interrupt = new AbortController()
  const cancel = signal ? AbortSignal.any([signal, interrupt.signal]) : interrupt.signal
  const onInterrupt = () => interrupt.abort()
  let known
  if (cursor !== undefined) {
    try { known = parseCursor(typeof cursor === 'string' ? JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) : cursor) }
    catch { throw new DevCliError('Invalid subscribe cursor; expected base64url JSON with hostId, logId and seq', { code: 'invalid_subscribe_cursor' }) }
  }
  let last
  if (follow) for (const event of ['SIGINT', 'SIGTERM']) process.once(event, onInterrupt)
  try {
    while (!cancel.aborted) {
      let reply
      try {
        const wire = await daemonCall({ repoRoot, id, request: { op: 'subscribe', views: list, session: typeof session === 'string' ? { sessionKey } : session,
          waitMs: follow && !known ? 0 : delayMs, known }, timeoutMs: delayMs + 10_000, signal: cancel })
        reply = wire.subscribe ?? wire
      } catch (error) {
        if (cancel.aborted) break
        const record = managedInstance({ repoRoot, id })
        if (!follow || record.state === 'stopped' || record.state === 'stopping') throw error
        await onFrame?.({ event: 'disconnected', reason: error instanceof Error ? error.message : String(error), cursor: known })
        await delay(250, undefined, { signal: cancel }).catch(() => {})
        continue
      }
      if (reply?.error || !['snapshot', 'events', 'idle'].includes(reply?.mode)) {
        throw new DevCliError('Daemon refused subscribe', { code: 'subscribe_refused', details: { reply } })
      }
      const next = parseCursor(reply)
      const reset = Boolean(known && reply.mode === 'snapshot')
      known = next
      last = { ...reply, reset, cursor: Buffer.from(JSON.stringify(next)).toString('base64url') }
      await onFrame?.(last)
      if (!follow) break
      if (!delayMs) await delay(50, undefined, { signal: cancel }).catch(() => {})
    }
    return last
  } finally { if (follow) for (const event of ['SIGINT', 'SIGTERM']) process.removeListener(event, onInterrupt) }
}

/** @param {Managed} record @param {boolean} interruptRuns */
export async function assertDaemonIdle(record, interruptRuns) {
  if (interruptRuns) return
  const result = await daemonSubscribe({ repoRoot: record.repoRoot, id: record.id })
  const rows = result?.snapshot?.activeRuns?.rows
  if (!Array.isArray(rows)) throw new DevCliError('Cannot verify active runs', { code: 'active_runs_unverified', exitCode: EXIT_CONFLICT })
  const terminal = new Set(['settled', 'failed', 'cancelled', 'interrupted', 'rolled_back'])
  const runIds = rows.filter(row => !terminal.has(row.lifecycle)).map(row => row.scryRunId ?? row.runId)
  if (runIds.length) throw new DevCliError('Restart would interrupt active runs', { code: 'active_runs', exitCode: EXIT_CONFLICT, details: { runIds } })
}

/** @param {Managed} record @param {boolean} interruptRuns */
export async function assertRestartSafe(record, interruptRuns) {
  const current = liveDaemon(record)
  if (interruptRuns) return current
  let reason
  if (current.daemon) {
    try {
      await assertDaemonIdle(record, false)
      const confirmed = liveDaemon(record)
      if (confirmed.daemon?.identityKey === current.daemon.identityKey) return confirmed
      reason = 'Daemon identity changed during active run check'
    } catch (error) {
      if (error instanceof DevCliError && error.code === 'active_runs') throw error
      reason = error.message
    }
  }
  const facts = scanInstance(record)
  if (facts.scan !== 'available' || !['no-lock', 'gone', 'zombie', 'pid-reused'].includes(facts.holder.verdict) ||
      (facts.holder.lock && identityState(facts.holder.lock) !== 'dead') ||
      facts.identities.some(identity => identityState(identity) !== 'dead')) {
    throw new DevCliError('Cannot verify active runs before restart', {
      code: 'active_runs_unverified', exitCode: EXIT_CONFLICT, details: { holder: facts.holder.verdict, scan: facts.scan, reason }
    })
  }
  return facts
}

/** Resume the exact build while the offline coordinator still holds the instance lock. @param {Managed} record */
export async function resumeOfflineDaemon(record) {
  const runtime = readRuntimeSnapshot(record)
  const starting = saveInstance(record.repoRoot, { ...record, state: 'starting', launcher: undefined, daemon: undefined, supervisor: undefined, descendants: undefined })
  return launchDaemon(starting, runtime)
}

/** @param {Target & {interruptRuns?: boolean}} target */
export async function daemonRestart({ repoRoot, id, interruptRuns = false }) {
  const initial = managedInstance({ repoRoot, id }, 'daemon')
  return withInstanceLock(repoRoot, initial.id, async () => {
    const record = managedInstance({ repoRoot, id: initial.id }, 'daemon')
    await assertRestartSafe(record, interruptRuns)
    const runtime = await prepareElectronRuntimeRoot(repoRoot, { autoBuild: !record.config.noAutoFix, autoAbi: !record.config.noAutoFix })
    await assertRestartSafe(record, interruptRuns)
    const stopped = await stopInstanceProcesses(record)
    if (stopped.status !== 'stopped') return stopped
    const starting = saveInstance(repoRoot, { ...record, state: 'starting', launcher: undefined, daemon: undefined, supervisor: undefined, owner: captureProcessIdentity(process.pid) })
    try { return await launchDaemon(starting, runtime) } catch (error) {
      const latest = managedInstance({ repoRoot, id: initial.id })
      if (latest.state === 'starting') saveInstance(repoRoot, { ...latest, state: 'stopped', owner: undefined })
      throw error
    }
  })
}

/** @param {Target} target */
export function daemonCrash({ repoRoot, id }) {
  const initial = managedInstance({ repoRoot, id })
  return withInstanceLock(repoRoot, initial.id, () => {
    const record = managedInstance({ repoRoot, id: initial.id })
    const { daemon } = liveDaemon(record)
    if (daemon) record.descendants = [...record.descendants ?? [], ...processIdentity.descendants(processIdentity.listProcesses(), daemon.pid)]
    const proof = killInstanceTarget(record, daemon)
    return { ...saveInstance(repoRoot, { ...record, daemon, state: 'daemon-recovering' }), crash: proof }
  })
}

/** @param {Target & {keepData?: boolean, keepAuth?: boolean}} target */
export async function daemonStop({ repoRoot, id, keepData = false, keepAuth = false }) {
  const initial = managedInstance({ repoRoot, id }, 'daemon')
  return withInstanceLock(repoRoot, initial.id, async () => {
    const record = saveInstance(repoRoot, { ...managedInstance({ repoRoot, id: initial.id }, 'daemon'), state: 'stopping' })
    const result = await stopInstanceProcesses(record)
    if (result.status !== 'stopped') return { id: record.id, ...result }
    if (keepData && !keepAuth) removeStagedAuth(record)
    const final = saveInstance(repoRoot, { ...record, state: keepData ? 'stopped' : 'destroyed', owner: undefined })
    if (!keepData) {
      rmSync(record.root, { recursive: true, force: true })
      removeInstanceRecord(repoRoot, record.id)
    }
    return { ...final, cleanup: result }
  })
}
