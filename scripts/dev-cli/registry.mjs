import { createHash, randomInt, randomUUID } from 'node:crypto'
import {
  linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, renameSync, rmSync, writeFileSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DevCliError, EXIT_CONFLICT, EXIT_GUARDRAIL, EXIT_NOT_FOUND } from './protocol.mjs'

// The B4-V modules predate checkJs; type their boundaries without checking their internals.
/** @type {{isWithin: (child: string, parent: string) => boolean, realUserDataCandidates: (options: GuardOptions) => string[]}} */
const { isWithin, realUserDataCandidates } = await import(String('../b4v/isolation.mjs'))
/** @typedef {ProcessIdentity & {ppid: number, status: string, startedAt: string}} ProcessRow */
/** @type {{descendants: (rows: ProcessRow[], pid: number) => ProcessRow[], listProcesses: () => ProcessRow[], readIdentity: (pid: number) => ProcessRow|undefined, signalVerified: (identity: ProcessIdentity, signal: NodeJS.Signals) => {signalled: boolean, verdict: string}, verifyHolder: (expected: ProcessIdentity, observed?: ProcessRow) => string}} */
const { descendants, listProcesses, readIdentity, signalVerified, verifyHolder } = await import(String('../b4v/process-identity.mjs'))

export const SOCKET_MAX_BYTES = 100
export const REGISTRY_BASE = `/tmp/scry-dev-reg-${process.getuid?.() ?? 'u'}`
export const INSTANCE_TMP_BASE = '/tmp'
export const INSTANCE_STATES = Object.freeze(/** @type {const} */ ([
  'starting', 'ready', 'app-crashed', 'renderer-crashed', 'daemon-recovering', 'stopping', 'stopped', 'destroyed'
]))

/** @typedef {typeof INSTANCE_STATES[number]} InstanceState */
/** @typedef {{ pid: number, identityKey: string, command?: string }} ProcessIdentity */
/** @typedef {{ platform?: NodeJS.Platform, home?: string, xdgConfigHome?: string, targetReal?: boolean }} GuardOptions */
/** @typedef {{ id: string, alias?: string, state: InstanceState, generation?: number, repoRoot?: string, dependencyDir?: string, [key: string]: unknown }} InstanceRecord */

/** @param {unknown} state @returns {state is InstanceState} */
export function isInstanceState(state) {
  return INSTANCE_STATES.some(value => value === state)
}

/** @param {string} repoRoot */
export function repoHash(repoRoot) {
  return createHash('sha256').update(realpathSync(repoRoot)).digest('hex').slice(0, 8)
}

/** @param {string} repoRoot */
export function registryDir(repoRoot) {
  return join(REGISTRY_BASE, repoHash(repoRoot))
}

/** Resolves existing ancestors and dangling links, including links encountered before `..`.
 * @param {string} path @param {number} [links]
 */
function canonicalTarget(path, links = 0) {
  if (links > 40) throw new DevCliError('Too many symbolic links in target path', { code: 'invalid_target_path', exitCode: EXIT_GUARDRAIL })
  const absolute = isAbsolute(path) ? path : `${process.cwd()}/${path}`
  let current = parse(absolute).root
  const parts = absolute.slice(current.length).split('/')
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]
    if (!part || part === '.') continue
    if (part === '..') {
      current = dirname(current)
      continue
    }
    const next = join(current, part)
    try {
      if (lstatSync(next).isSymbolicLink()) {
        const link = readlinkSync(next)
        const dest = isAbsolute(link) ? link : `${current}/${link}`
        return canonicalTarget(`${dest}/${parts.slice(index + 1).join('/')}`, links + 1)
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    current = next
  }
  return current
}

/** @param {string} targetPath @param {GuardOptions} [options] */
export function isRealUserDataPath(targetPath, { platform = process.platform, home, xdgConfigHome = process.env.XDG_CONFIG_HOME } = {}) {
  const homes = home ? [home] : [...new Set([homedir(), userInfo().homedir])]
  const candidates = homes.flatMap(candidate => [
    ...realUserDataCandidates({ platform, home: candidate, xdgConfigHome }),
    ...realUserDataCandidates({ platform, home: candidate })
  ])
  /** @param {string} path */
  const normalize = path => platform === 'darwin' ? path.toLowerCase().normalize('NFD') : path
  const paths = [resolve(targetPath), canonicalTarget(targetPath)].map(normalize)
  return candidates.some(candidate => [resolve(candidate), canonicalTarget(candidate)].map(normalize)
    .some(real => paths.some(target => isWithin(target, real) || isWithin(real, target))))
}

/** @param {string} targetPath @param {GuardOptions} [options] */
export function assertWritableTarget(targetPath, options = {}) {
  if (options.targetReal || isRealUserDataPath(targetPath, options)) {
    throw new DevCliError('Production userData is read-only', {
      code: 'real_userdata_write_forbidden', exitCode: EXIT_GUARDRAIL, details: { targetPath }
    })
  }
}

/** @param {string} repoRoot @param {string} relativePath */
export function ensureRepoDirectory(repoRoot, relativePath) {
  let directory = realpathSync(repoRoot)
  for (const segment of relativePath.split('/')) {
    if (!segment || segment === '.' || segment === '..') throw new TypeError('Expected a repo-relative directory')
    directory = join(directory, segment)
    assertWritableTarget(directory)
    try { mkdirSync(directory, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
    if (!lstatSync(directory).isDirectory()) throw new DevCliError('Runtime cache must not cross a symlink', {
      code: 'unsafe_runtime_directory', exitCode: EXIT_GUARDRAIL, details: { directory }
    })
  }
  return directory
}

/** @param {{repoRoot: string, kind: string, alias?: string, providerMode?: 'real'|'smoke'|'none', homeMode?: 'real'|'empty'|'staged', workspace?: string}} options */
export function createInstanceLayout({ repoRoot, kind, alias, providerMode = 'real', homeMode = 'real', workspace }) {
  if (alias !== undefined) assertIdentifier(alias)
  if (!['real', 'smoke', 'none'].includes(providerMode) || !['real', 'empty', 'staged'].includes(homeMode)) {
    throw new DevCliError('Invalid provider or home mode', { code: 'invalid_instance_mode' })
  }
  const repo = realpathSync(repoRoot)
  const externalWorkspace = workspace ? realpathSync(workspace) : undefined
  if (externalWorkspace) {
    assertWritableTarget(externalWorkspace)
    if (!lstatSync(externalWorkspace).isDirectory()) throw new DevCliError('Workspace must be a directory', { code: 'invalid_workspace' })
  }
  const root = realpathSync(mkdtempSync(`${INSTANCE_TMP_BASE}/scry-dev-`))
  try {
    assertWritableTarget(root)
    const id = basename(root).slice('scry-dev-'.length)
    const userDataDir = join(root, 'ud')
    const daemonStateDir = join(userDataDir, 'daemon')
    const localSocket = join(daemonStateDir, 'local.sock')
    const enrollSocket = join(daemonStateDir, 'enroll.sock')
    for (const path of [localSocket, enrollSocket]) {
      const bytes = Buffer.byteLength(path)
      if (bytes >= SOCKET_MAX_BYTES) throw new DevCliError('Unix socket path is too long', {
        code: 'socket_path_too_long', exitCode: EXIT_GUARDRAIL, details: { path, bytes, limit: SOCKET_MAX_BYTES }
      })
    }
    const homeDir = homeMode === 'real' ? realpathSync(homedir()) : join(root, 'home')
    const workspaceDir = externalWorkspace ?? (homeMode === 'real' ? join(root, 'ws') : join(homeDir, 'workspace'))
    const observerDir = join(root, 'obs')
    for (const directory of [daemonStateDir, observerDir, ...(homeMode === 'real' ? [] : [homeDir]), ...(externalWorkspace ? [] : [workspaceDir])]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
    }
    const isolation = {
      userData: isWithin(userDataDir, root) ? 'isolated' : 'external',
      workspace: isWithin(workspaceDir, root) ? 'isolated' : 'external',
      home: isWithin(homeDir, root) ? 'isolated' : 'real',
      workspaceInsideHome: isWithin(workspaceDir, homeDir),
      providerMayWriteRealHome: providerMode === 'real' && homeMode === 'real'
    }
    return { id, alias, repoRoot: repo, kind, providerMode, homeMode, root, userDataDir, daemonStateDir,
      localSocket, enrollSocket, homeDir, workspace: workspaceDir, workspaceDir, observerDir,
      state: /** @type {const} */ ('starting'), generation: 0, isolation }
  } catch (error) {
    rmSync(root, { recursive: true, force: true })
    throw error
  }
}

/** @param {string} name */
function assertIdentifier(name) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(name)) {
    throw new DevCliError('Invalid instance ID or alias', { code: 'invalid_instance_identifier', details: { name } })
  }
}

/** @param {string} directory @param {boolean} create */
function privateDirectory(directory, create) {
  if (create) {
    try { mkdirSync(directory, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  try {
    const stat = lstatSync(directory)
    if (stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0) return true
    throw new DevCliError('Unsafe instance registry directory', {
      code: 'unsafe_registry_directory', exitCode: EXIT_GUARDRAIL, details: { directory }
    })
  } catch (error) {
    if (!create && error.code === 'ENOENT') return false
    throw error
  }
}

/** @param {string} repoRoot @param {boolean} create */
function openRegistry(repoRoot, create) {
  const directory = registryDir(repoRoot)
  return privateDirectory(REGISTRY_BASE, create) && privateDirectory(directory, create) ? directory : undefined
}

const waitWord = new Int32Array(new SharedArrayBuffer(4))
const require = createRequire(import.meta.url)

/** @param {string} target */
function readLock(target) {
  try { return readFileSync(target, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

/** @param {string | undefined} record */
function hasDeadLockOwner(record) {
  if (record === undefined) return false
  let holder
  try { holder = JSON.parse(record) } catch { return false }
  if (!Number.isSafeInteger(holder?.pid) || holder.pid < 1 || typeof holder.identityKey !== 'string' || !holder.identityKey) return false
  const observed = captureProcessIdentity(holder.pid)
  if (observed) return ['zombie', 'pid-reused'].includes(verifyHolder(holder, observed))
  try { process.kill(holder.pid, 0) } catch (error) { return error.code === 'ESRCH' }
  return false
}

/** @param {string} target */
function reapDeadLock(target) {
  if (!hasDeadLockOwner(readLock(target))) return false
  // Serialize reapers with a kernel-backed transaction, then confirm the file did not change
  // while checking liveness: the prior owner could have released the lock just before exiting.
  const { DatabaseSync } = /** @type {typeof import('node:sqlite')} */ (require('node:sqlite'))
  const db = new DatabaseSync(join(dirname(target), '.lock-recovery.sqlite'))
  try {
    db.exec('BEGIN IMMEDIATE')
    const record = readLock(target)
    if (!hasDeadLockOwner(record) || readLock(target) !== record) return false
    rmSync(target)
    return true
  } catch (error) {
    if (error.errcode === 5) return false // SQLITE_BUSY
    throw error
  } finally {
    db.close()
  }
}

/** @template T @param {string} target @param {() => T} fn @param {{waitMs?: number}} [options] @returns {T} */
export function withFileLock(target, fn, { waitMs = 5000 } = {}) {
  const identity = captureProcessIdentity(process.pid)
  if (!identity) throw new DevCliError('Cannot verify the lock owner process', {
    code: 'lock_identity_unavailable', exitCode: EXIT_CONFLICT, retryable: true, details: { lock: target }
  })
  const candidate = `${target}.${randomUUID()}.tmp`
  const deadline = performance.now() + waitMs
  try {
    // Publish the complete holder record atomically, so a crashed writer cannot leave an empty lock.
    writeFileSync(candidate, JSON.stringify({ pid: identity.pid, identityKey: identity.identityKey, ts: Date.now() }), { flag: 'wx', mode: 0o600 })
    for (;;) {
      try { linkSync(candidate, target); break } catch (error) { if (error.code !== 'EEXIST') throw error }
      if (reapDeadLock(target)) {
        try { linkSync(candidate, target); break } catch (error) { if (error.code !== 'EEXIST') throw error }
      }
      const remaining = deadline - performance.now()
      if (remaining <= 0) throw new DevCliError('Another operation holds the lock', {
        code: 'operation_locked', exitCode: EXIT_CONFLICT, retryable: true, details: { lock: target },
        hint: 'Retry when the owner exits. An unverified lock will not be removed automatically.'
      })
      Atomics.wait(waitWord, 0, 0, Math.min(remaining, randomInt(10, 41)))
    }
  } finally {
    rmSync(candidate, { force: true })
  }
  const release = () => rmSync(target, { force: true })
  let result
  try {
    result = fn()
  } catch (error) {
    release()
    throw error
  }
  if (result && typeof /** @type {PromiseLike<unknown>} */ (result).then === 'function') {
    return /** @type {T} */ (Promise.resolve(result).finally(release))
  }
  release()
  return result
}

/** @param {string} target @param {unknown} value */
export function writeAtomicJson(target, value) {
  const temp = `${target}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    renameSync(temp, target)
  } finally {
    rmSync(temp, { force: true })
  }
}

/** @param {string} directory @returns {InstanceRecord[]} */
function readRecords(directory) {
  return readdirSync(directory).sort().filter(name => name.endsWith('.json')).flatMap(name => {
    const path = join(directory, name)
    try {
      const stat = lstatSync(path)
      if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
        throw new DevCliError('Unsafe instance record', { code: 'unsafe_instance_record', exitCode: EXIT_GUARDRAIL, details: { path } })
      }
      const record = JSON.parse(readFileSync(path, 'utf8'))
      if (!record || record.id !== basename(name, '.json') || !Number.isSafeInteger(record.generation) ||
          record.generation < 1 || !isInstanceState(record.state)) {
        throw new DevCliError('Invalid instance record', { code: 'invalid_instance_record', details: { path } })
      }
      return [record]
    } catch (error) {
      if (error.code === 'ENOENT') return []
      throw error
    }
  })
}

/** @param {string} repoRoot */
export function listInstances(repoRoot) {
  const directory = openRegistry(repoRoot, false)
  if (!directory) return []
  const root = realpathSync(repoRoot)
  const records = readRecords(directory)
  if (records.some(record => record.repoRoot !== root)) {
    throw new DevCliError('Instance registry belongs to another worktree', { code: 'registry_collision', exitCode: EXIT_CONFLICT })
  }
  return records
}

/** @param {string} repoRoot @param {string} idOrAlias */
export function loadInstance(repoRoot, idOrAlias) {
  assertIdentifier(idOrAlias)
  const record = listInstances(repoRoot).find(item => item.id === idOrAlias || item.alias === idOrAlias)
  if (!record) throw new DevCliError('Instance not found', { code: 'instance_not_found', exitCode: EXIT_NOT_FOUND, details: { idOrAlias } })
  return record
}

/** @param {InstanceState} state */
function hasActiveState(state) {
  return state !== 'stopped' && state !== 'destroyed'
}

/** @param {string} dependencyDir @returns {InstanceRecord[]} */
export function activeInstancesForDependencies(dependencyDir) {
  if (!privateDirectory(REGISTRY_BASE, false)) return []
  return readdirSync(REGISTRY_BASE).filter(name => /^[a-f0-9]{8}$/.test(name)).flatMap(name => {
    const directory = join(REGISTRY_BASE, name)
    if (!privateDirectory(directory, false)) return []
    return readRecords(directory).filter(record => hasActiveState(record.state) && record.dependencyDir === dependencyDir)
  })
}

/** @template T @param {string} dependencyDir @param {() => T} fn @param {{waitMs: number}} options */
export function withDependencyLock(dependencyDir, fn, options) {
  privateDirectory(REGISTRY_BASE, true)
  const key = createHash('sha256').update(dependencyDir).digest('hex')
  return withFileLock(join(REGISTRY_BASE, `deps-${key}.lock`), fn, options)
}

/** @template {InstanceRecord} T @param {string} repoRoot @param {T} record */
export function saveInstance(repoRoot, record) {
  assertIdentifier(record.id)
  if (record.alias !== undefined) assertIdentifier(record.alias)
  if (!isInstanceState(record.state)) throw new DevCliError('Unknown instance state', { code: 'invalid_instance_state' })
  const directory = openRegistry(repoRoot, true)
  const repo = realpathSync(repoRoot)
  const dependencyDir = canonicalTarget(join(repo, 'node_modules'))
  return withFileLock(join(directory, 'registry.lock'), () => {
    const records = listInstances(repo)
    const previous = records.find(item => item.id === record.id)
    if ((record.generation ?? 0) !== (previous?.generation ?? 0)) {
      throw new DevCliError('Instance record changed; load it again', {
        code: 'stale_generation', exitCode: EXIT_CONFLICT, details: { expected: previous?.generation ?? 0, received: record.generation ?? 0 }
      })
    }
    const names = new Set([record.id, record.alias].filter(Boolean))
    if (records.some(item => item.id !== record.id && (names.has(item.id) || names.has(item.alias)))) {
      throw new DevCliError('Instance ID or alias is already in use', { code: 'instance_name_conflict', exitCode: EXIT_CONFLICT })
    }
    const next = { ...record, repoRoot: repo, dependencyDir, generation: (previous?.generation ?? 0) + 1 }
    const write = () => {
      writeAtomicJson(join(directory, `${next.id}.json`), next)
      return next
    }
    return hasActiveState(next.state) && (!previous || !hasActiveState(previous.state) || previous.dependencyDir !== dependencyDir)
      ? withDependencyLock(dependencyDir, write, { waitMs: 5000 }) : write()
  })
}

/** @param {string} repoRoot @param {string} id */
export function removeInstanceRecord(repoRoot, id) {
  assertIdentifier(id)
  const directory = openRegistry(repoRoot, false)
  if (!directory) return
  withFileLock(join(directory, 'registry.lock'), () => {
    if (listInstances(repoRoot).some(record => record.id === id)) rmSync(join(directory, `${id}.json`), { force: true })
  })
}

/** @template T @param {string} repoRoot @param {string} id @param {() => T} fn */
export function withInstanceLock(repoRoot, id, fn) {
  assertIdentifier(id)
  return withFileLock(join(openRegistry(repoRoot, true), `instance-${id}.lock`), fn, { waitMs: 0 })
}

/** @param {number} pid @returns {(ProcessIdentity & {ppid: number, status: string, startedAt: string}) | undefined} */
export function captureProcessIdentity(pid) {
  if (process.platform !== 'linux' && process.platform !== 'darwin') return undefined
  return readIdentity(pid)
}

/** @param {ProcessIdentity} identity */
export function isIdentityAlive(identity) {
  return identity && verifyHolder(identity, captureProcessIdentity(identity.pid)) === 'verified'
}

/** @param {ProcessIdentity} identity @param {{ excludePids?: Iterable<number>, timeoutMs?: number }} [options] */
export async function stopVerifiedTree(identity, { excludePids = [], timeoutMs = 2000 } = {}) {
  const excluded = new Set([process.pid, ...excludePids])
  /** @type {Map<number, ProcessIdentity>} */
  const known = new Map()
  const termSent = new Set()
  const killSent = new Set()
  const unverified = (reason) => ({ status: 'unverified', reason, signalledPids: [...new Set([...termSent, ...killSent])] })
  if (!identity?.identityKey || excluded.has(identity.pid) || !['darwin', 'linux'].includes(process.platform)) {
    return unverified('root_identity_unverified')
  }
  const deadline = Date.now() + Math.max(0, timeoutMs)
  const escalation = Date.now() + Math.max(0, timeoutMs) / 2
  try {
    for (;;) {
      const rows = listProcesses()
      const byPid = new Map(rows.map(row => [row.pid, row]))
      if (!byPid.has(process.pid)) return unverified('process_table_incomplete')
      if (!known.size) {
        if (verifyHolder(identity, byPid.get(identity.pid)) !== 'verified') return unverified('root_identity_unverified')
        known.set(identity.pid, identity)
      }
      const parents = [...known.values()].filter(item => verifyHolder(item, byPid.get(item.pid)) === 'verified')
      for (const item of known.values()) {
        if (byPid.has(item.pid)) continue
        try { process.kill(item.pid, 0) } catch (error) {
          if (error.code === 'ESRCH') continue
        }
        return unverified('process_identity_not_observed')
      }
      for (const parent of parents) {
        for (const child of descendants(rows, parent.pid)) {
          if (!excluded.has(child.pid) && !known.has(child.pid)) known.set(child.pid, child)
        }
      }
      const live = [...known.values()].filter(item => verifyHolder(item, byPid.get(item.pid)) === 'verified')
      if (!live.length) return { status: 'stopped', remainingPids: [], signalledPids: [...new Set([...termSent, ...killSent])] }
      if ((termSent.size || killSent.size) && Date.now() >= deadline) return {
        status: 'partial', remainingPids: live.map(item => item.pid), signalledPids: [...new Set([...termSent, ...killSent])]
      }
      const force = Date.now() >= escalation
      const sent = force ? killSent : termSent
      for (const item of live) {
        if (sent.has(item.pid)) continue
        const result = signalVerified(item, force ? 'SIGKILL' : 'SIGTERM')
        if (result.signalled) sent.add(item.pid)
        else if (result.verdict.startsWith('error:')) return unverified(result.verdict)
      }
      if (Date.now() >= deadline && !termSent.size && !killSent.size) return unverified('signal_not_confirmed')
      await delay(Math.min(50, Math.max(0, deadline - Date.now())))
    }
  } catch (error) {
    return unverified(`process_table:${error.code ?? error.message}`)
  }
}
