import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { activeInstancesForDependencies, assertWritableTarget, ensureRepoDirectory, withDependencyLock, writeAtomicJson } from './registry.mjs'
import { DevCliError, EXIT_CONFLICT, EXIT_ENV_NOT_READY, EXIT_GUARDRAIL } from './protocol.mjs'
import { electronDevLayout } from '../packaged-app-layout.mjs'

export const RUNTIME_CACHE = '.cache/scry-dev-runtime'
const runFile = promisify(execFile)
const ABI_SWAP_JOURNAL = join(RUNTIME_CACHE, 'abi-swap-journal.json')
const NATIVE_PACKAGES = /** @type {const} */ (['better-sqlite3', 'node-pty'])
/** @typedef {{installedPath: string, backupPath: string, replacementPath: string}} SwapEntry */
/** @typedef {{target: 'node'|'electron', stageDir: string, entries: SwapEntry[], committed?: true}} SwapJournal */
/** @typedef {typeof NATIVE_PACKAGES[number]} NativePackage */
/** @typedef {{cwd?: string, env?: NodeJS.ProcessEnv}} ProbeOptions */
/** @typedef {{status: 'ready'|'abi_mismatch'|'missing'|'error', abi: string|null, bindingPath: string|null, error: string|null}} AbiProbe */
/** @typedef {{runtime: string, abi: string|null, betterSqlite3: AbiProbe, nodePty: AbiProbe}} RuntimeProbes */
/** @typedef {(message: string) => void} Log */

const PROBE_HEADER = String.raw`
const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
let bindingPath = null
const load = Module._extensions['.node']
Module._extensions['.node'] = (mod, filename) => {
  bindingPath = fs.realpathSync(filename)
  return load(mod, filename)
}
const write = (status, error = null) => console.log(JSON.stringify({
  status, abi: process.versions.modules, bindingPath, error
}))
const fail = error => {
  const message = String(error.message || error)
  const status = /NODE_MODULE_VERSION|different Node\.js version/i.test(message) ? 'abi_mismatch'
    : error.code === 'MODULE_NOT_FOUND' || /Could not locate the bindings file|Failed to load native module/i.test(message) && !bindingPath
      ? 'missing' : 'error'
  write(status, message)
}
`

const SQLITE_PROBE = `
try {
  const Database = require('better-sqlite3')
  const db = new Database(':memory:')
  try {
    if (db.prepare('SELECT 1 AS value').get().value !== 1 || !bindingPath) throw new Error('SQLite probe did not return 1 from a native binding')
  } finally { db.close() }
  write('ready')
} catch (error) { fail(error) }
`

const PTY_PROBE = `
try {
  const pty = require('node-pty')
  if (!bindingPath) throw new Error('No native PTY binding was loaded')
  if (process.platform === 'darwin') {
    const helper = path.join(path.dirname(bindingPath), 'spawn-helper')
    fs.accessSync(helper, fs.constants.X_OK)
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', helper], { timeout: 5000, stdio: 'pipe' })
  }
  const term = pty.spawn('/usr/bin/true', [], { cwd: process.cwd(), cols: 80, rows: 24, env: process.env })
  const deadline = setTimeout(() => { term.kill(); write('error', 'PTY child did not exit'); process.exit(1) }, 5000)
  term.onExit(({ exitCode, signal }) => {
    clearTimeout(deadline)
    if (exitCode === 0 && !signal) write('ready')
    else write('error', 'PTY child exited with code ' + exitCode + ', signal ' + signal)
  })
} catch (error) { fail(error) }
`

/** @param {string} execPath @param {string} script @param {ProbeOptions} options @returns {AbiProbe} */
function probe(execPath, script, { cwd = process.cwd(), env = process.env }) {
  const clean = { ...env }
  delete clean.NODE_OPTIONS
  delete clean.NODE_PATH
  const result = spawnSync(execPath, ['-e', PROBE_HEADER + script], { cwd, env: clean, encoding: 'utf8', timeout: 15_000 })
  try {
    if (result.status === 0) {
      const value = JSON.parse(result.stdout.trim().split('\n').at(-1))
      if (['ready', 'abi_mismatch', 'missing', 'error'].includes(value.status) &&
          typeof value.abi === 'string' && (value.status !== 'ready' || typeof value.bindingPath === 'string')) return value
    }
  } catch { /* A malformed or absent probe result is an execution failure. */ }
  return {
    status: /** @type {NodeJS.ErrnoException|undefined} */ (result.error)?.code === 'ENOENT' ? 'missing' : 'error', abi: null, bindingPath: null,
    error: result.error?.message || result.stderr?.trim() || `Probe terminated (${result.signal ?? result.status})`
  }
}

/** @param {string} execPath @param {ProbeOptions} [options] */
export function probeSqlite(execPath, options = {}) {
  return probe(execPath, SQLITE_PROBE, options)
}

/** @param {string} execPath @param {ProbeOptions} [options] */
export function probeNodePty(execPath, options = {}) {
  return probe(execPath, PTY_PROBE, options)
}

/** @param {string} repoRoot */
export function electronExecutable(repoRoot) {
  return join(repoRoot, electronDevLayout().executable)
}

/** @param {string} execPath @param {string} cwd @param {'node'|'electron'} target @returns {RuntimeProbes} */
function probeRuntime(execPath, cwd, target) {
  const env = { ...process.env }
  if (target === 'electron') env.ELECTRON_RUN_AS_NODE = '1'
  else delete env.ELECTRON_RUN_AS_NODE
  const betterSqlite3 = probeSqlite(execPath, { cwd, env })
  const nodePty = probeNodePty(execPath, { cwd, env })
  return { runtime: execPath, abi: betterSqlite3.abi ?? nodePty.abi, betterSqlite3, nodePty }
}

/** @param {string} repoRoot */
export function probeAllAbis(repoRoot) {
  const cwd = realpathSync(repoRoot)
  return { node: probeRuntime(process.execPath, cwd, 'node'), electron: probeRuntime(electronExecutable(cwd), cwd, 'electron') }
}

/** @param {RuntimeProbes} probes */
function failedPackages(probes) {
  return NATIVE_PACKAGES.filter(name => (name === 'node-pty' ? probes.nodePty : probes.betterSqlite3).status !== 'ready')
}

/** @param {string} repoRoot @param {string} name @returns {string} */
function packageVersion(repoRoot, name) {
  const manifest = join(repoRoot, 'node_modules', name, 'package.json')
  try {
    const { version } = JSON.parse(readFileSync(manifest, 'utf8'))
    if (typeof version === 'string' && /^[\w.+-]+$/.test(version)) return version
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  throw new DevCliError(`Missing or invalid ${name} installation`, {
    code: 'native_package_missing', exitCode: EXIT_ENV_NOT_READY, details: { manifest }
  })
}

/** @param {string} repoRoot */
function readAbiInputs(repoRoot) {
  const repoRequire = createRequire(join(repoRoot, 'package.json'))
  const runtime = electronExecutable(repoRoot)
  const version = packageVersion(repoRoot, 'electron')
  const result = spawnSync(runtime, ['-p', 'JSON.stringify({ abi: process.versions.modules, version: process.versions.electron, arch: process.arch })'], {
    env: { ...process.env, NODE_OPTIONS: undefined, NODE_PATH: undefined, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 15_000
  })
  /** @type {{abi?: string, version?: string, arch?: string}} */
  let actual = {}
  if (result.status === 0) {
    try { actual = JSON.parse(result.stdout) } catch { /* checked below */ }
  }
  if (!/^\d+$/.test(actual.abi ?? '') || actual.version !== version || actual.arch !== process.arch) {
    throw new DevCliError('Electron runtime does not match its installed package or host architecture', {
      code: 'electron_runtime_not_ready', exitCode: EXIT_ENV_NOT_READY,
      details: { runtime, version, actual, error: result.error?.message || result.stderr?.trim() }
    })
  }
  let libc = 'none'
  if (process.platform === 'linux') libc = repoRequire('detect-libc').familySync() ?? 'unknown'
  const versions = { 'better-sqlite3': packageVersion(repoRoot, 'better-sqlite3'), 'node-pty': packageVersion(repoRoot, 'node-pty') }
  const key = `${process.platform}-${process.arch}-${libc}-e${version}-abi${actual.abi}-sqlite${versions['better-sqlite3']}-pty${versions['node-pty']}`
  return { key, runtime, version, abi: actual.abi, versions }
}

/** @param {string} source @param {string} staging @param {NativePackage[]} packages */
function stageNativePackages(source, staging, packages) {
  const modules = join(staging, 'node_modules')
  mkdirSync(modules)
  const copied = packages.includes('node-pty') ? [...packages, 'node-addon-api'] : packages
  for (const name of copied) {
    const src = realpathSync(join(source, name))
    cpSync(src, join(modules, name), {
      recursive: true,
      filter: (path) => {
        if (path === join(src, 'build') || path === join(src, 'node_modules')) return false
        if (lstatSync(path).isSymbolicLink()) throw new DevCliError('Unexpected symlink in native package copy', {
          code: 'unsafe_native_package_copy', exitCode: EXIT_GUARDRAIL, details: { path }
        })
        return true
      }
    })
  }
  writeAtomicJson(join(staging, 'package.json'), {
    name: 'scry-dev-runtime-dependencies', version: '0.0.0', private: true,
    dependencies: Object.fromEntries(packages.map(name => [name, '*']))
  })
}

/** @param {NodeJS.ProcessEnv} [sourceEnv] */
export function buildNativeRebuildEnv(sourceEnv = process.env) {
  const env = { ...sourceEnv, PATH: `${dirname(process.execPath)}:${sourceEnv.PATH ?? ''}` }
  for (const key of Object.keys(env)) {
    if (/^(?:ELECTRON_RUN_AS_NODE|NODE_OPTIONS|NODE_PATH|npm_config_(?:target|runtime|disturl|arch|nodedir|devdir))$/i.test(key) ||
        (/^(?:https?|all)_proxy$/i.test(key) && !/^https?:\/\//i.test(env[key] ?? ''))) delete env[key]
  }
  return env
}

/** @param {string} root @param {string} staging @param {NativePackage[]} packages @param {{version?: string, abi?: string}} electron @param {'node'|'electron'} target @param {Log} onLog */
async function rebuildPackages(root, staging, packages, electron, target, onLog) {
  if (!packages.length) return
  const repoRequire = createRequire(join(root, 'package.json'))
  // node-gyp's EnvHttpProxyAgent cannot start with a SOCKS proxy URL.
  const env = buildNativeRebuildEnv()
  /** @param {string[]} args @param {string} cwd */
  const run = async (args, cwd) => {
    const output = await runFile(process.execPath, args, { cwd, env, maxBuffer: 16 * 1024 * 1024 })
    if (output.stdout.trim()) onLog(output.stdout.trim())
    if (output.stderr.trim()) onLog(output.stderr.trim())
  }
  const nodeMajor = Number(process.versions.node.split('.')[0])
  if (nodeMajor !== 22 || process.versions.electron) throw new DevCliError('Run scry-dev with plain Node 22 on PATH', {
    code: 'node_22_required', exitCode: EXIT_ENV_NOT_READY, details: { node: process.versions.node }
  })
  onLog(`Rebuilding ${packages.join(', ')} for ${target} in ${staging}`)
  try {
    if (target === 'electron') {
      const rebuildUrl = pathToFileURL(repoRequire.resolve('@electron/rebuild')).href
      // The CLI discovers the ancestor lockfile and also scans its node_modules.
      // A hard projectRootPath boundary excludes that shared ancestor from the rebuild.
      const args = { buildPath: staging, projectRootPath: staging, electronVersion: electron.version,
        forceABI: Number(electron.abi), onlyModules: packages, force: true, mode: 'sequential', buildFromSource: true }
      const entry = join(staging, 'rebuild.mjs')
      writeFileSync(entry, `import { rebuild } from ${JSON.stringify(rebuildUrl)}\nawait rebuild(${JSON.stringify(args)})\n`, { flag: 'wx' })
      try { await run([entry], staging) } finally { rmSync(entry) }
    } else {
      const gyp = repoRequire.resolve('node-gyp/bin/node-gyp.js')
      for (const name of packages) await run([gyp, 'rebuild'], join(staging, 'node_modules', name))
    }
    if (process.platform === 'darwin' && packages.includes('node-pty')) {
      const helper = join(staging, 'node_modules', 'node-pty', 'build', 'Release', 'spawn-helper')
      chmodSync(helper, 0o755)
      execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', helper], { stdio: 'pipe' })
    }
  } catch (error) {
    throw new DevCliError(`Native rebuild for ${target} failed`, {
      code: 'native_rebuild_failed', exitCode: EXIT_ENV_NOT_READY, details: { error: error.message, stderr: error.stderr }
    })
  } finally {
    if (packages.includes('node-pty')) rmSync(join(staging, 'node_modules', 'node-addon-api'), { recursive: true, force: true })
  }
}

/** @param {string} source @param {string} modules @param {readonly NativePackage[]} skip */
function linkSharedPackages(source, modules, skip) {
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const { name } = entry
    const from = join(source, name)
    const to = join(modules, name)
    if (skip.some(pkg => pkg === name)) continue
    if (name.startsWith('@') && entry.isDirectory()) {
      mkdirSync(to)
      for (const pkg of readdirSync(from)) symlinkSync(join(from, pkg), join(to, pkg), 'dir')
    } else symlinkSync(from, to)
  }
}

/** @param {string} root @param {NativePackage} name @param {string|null} path */
function bindingBelongsTo(root, name, path) {
  if (!path) return false
  try {
    const packagePath = realpathSync(join(root, 'node_modules', name))
    const within = relative(packagePath, path)
    return within !== '' && within !== '..' && !within.startsWith('../') && !isAbsolute(within)
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

/** @param {string} root @param {RuntimeProbes} probes */
function runtimeReady(root, probes) {
  return failedPackages(probes).length === 0 &&
    bindingBelongsTo(root, 'better-sqlite3', probes.betterSqlite3.bindingPath) && bindingBelongsTo(root, 'node-pty', probes.nodePty.bindingPath)
}

/** @param {string} root @param {RuntimeProbes} probes */
function assertRuntimeReady(root, probes) {
  if (!runtimeReady(root, probes)) throw new DevCliError('Native runtime dependencies failed functional probes', {
    code: 'native_runtime_not_ready', exitCode: EXIT_ENV_NOT_READY, details: { root, probes }
  })
}

/** @param {string} dir */
function assertNoActiveInstances(dir) {
  const active = activeInstancesForDependencies(dir)
  if (active.length) throw new DevCliError('Active development instances use these dependencies', {
    code: 'active_instances', exitCode: EXIT_CONFLICT, details: { instances: active.map(({ repoRoot, id, state }) => ({ repoRoot, id, state })) }
  })
}

/** @param {string} root @param {string} path */
function replaceCache(root, path) {
  const previous = join(dirname(root), `${basename(root)}-old`)
  const exists = existsSync(path)
  if (exists) renameSync(path, previous)
  try { renameSync(root, path) } catch (error) {
    if (exists) renameSync(previous, path)
    throw error
  }
  if (exists) rmSync(previous, { recursive: true, force: true })
}

/** @param {string} repoRoot @param {{onLog?: Log, autoRebuild?: boolean}} [options] @returns {Promise<string>} Electron node_modules path. */
export async function ensureElectronRuntimeDeps(repoRoot, { onLog = () => {}, autoRebuild = true } = {}) {
  const root = realpathSync(repoRoot)
  const source = realpathSync(join(root, 'node_modules'))
  const electron = readAbiInputs(root)
  const base = join(root, RUNTIME_CACHE, 'abi')
  const cache = join(base, electron.key)
  const modules = join(cache, 'node_modules')
  /** @returns {boolean} */
  function ready() {
    if (!lstatSync(cache, { throwIfNoEntry: false })?.isDirectory() ||
        !lstatSync(join(cache, 'manifest.json'), { throwIfNoEntry: false })?.isFile() ||
        !lstatSync(modules, { throwIfNoEntry: false })?.isDirectory()) return false
    return runtimeReady(cache, probeRuntime(electron.runtime, cache, 'electron'))
  }
  if (ready()) return modules
  if (!autoRebuild) {
    throw new DevCliError('No verified Electron dependency cache', {
      code: 'electron_cache_not_ready', exitCode: EXIT_ENV_NOT_READY, details: { cache },
      hint: 'Run without --no-auto-fix to prepare an isolated cache.'
    })
  }
  ensureRepoDirectory(root, join(RUNTIME_CACHE, 'abi'))
  return withDependencyLock(source, async () => {
    if (ready()) return modules
    if (existsSync(cache)) assertNoActiveInstances(source)
    const original = probeRuntime(electron.runtime, root, 'electron')
    const rebuild = failedPackages(original)
    const staging = mkdtempSync(join(base, '.prepare-'))
    try {
      stageNativePackages(source, staging, rebuild)
      await rebuildPackages(root, staging, rebuild, electron, 'electron', onLog)
      linkSharedPackages(source, join(staging, 'node_modules'), rebuild)
      const probes = probeRuntime(electron.runtime, staging, 'electron')
      assertRuntimeReady(staging, probes)
      const bindings = Object.fromEntries(NATIVE_PACKAGES.map(name => {
        const path = (name === 'node-pty' ? probes.nodePty : probes.betterSqlite3).bindingPath
        return [name, { path: path.startsWith(`${staging}/`) ? join(cache, path.slice(staging.length + 1)) : path,
          sha256: createHash('sha256').update(readFileSync(path)).digest('hex') }]
      }))
      writeAtomicJson(join(staging, 'manifest.json'), { key: electron.key, versions: electron.versions,
        runtime: electron.runtime, electronVersion: electron.version, abi: electron.abi, rebuilt: rebuild, bindings, status: 'ready' })
      replaceCache(staging, cache)
      return modules
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
  }, { waitMs: 0 })
}

/** @param {string} source @param {string} stageDir @param {string} name */
function swapEntry(source, stageDir, name) {
  return { installedPath: join(source, name), backupPath: join(stageDir, 'backup', name),
    replacementPath: join(stageDir, 'node_modules', name) }
}

/** @param {string} root @param {string} source */
function reconcileAbiSwap(root, source) {
  const path = join(root, ABI_SWAP_JOURNAL)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return
  const unsafeJournal = () => new DevCliError('Cannot safely reconcile the native dependency swap', {
    code: 'abi_swap_recovery_required', exitCode: EXIT_GUARDRAIL, details: { path }
  })
  const base = ensureRepoDirectory(root, join(RUNTIME_CACHE, 'abi'))
  if (!stat.isFile()) throw unsafeJournal()
  /** @type {SwapJournal} */
  let journal
  try { journal = JSON.parse(readFileSync(path, 'utf8')) } catch { throw unsafeJournal() }
  if (!journal || !['node', 'electron'].includes(journal.target) ||
      (journal.committed !== undefined && journal.committed !== true) ||
      typeof journal.stageDir !== 'string' || dirname(journal.stageDir) !== base || !/^\.switch-[\w-]+$/.test(basename(journal.stageDir)) ||
      !Array.isArray(journal.entries) || !journal.entries.length) throw unsafeJournal()
  const { entries, stageDir, committed } = journal
  const names = new Set()
  for (const entry of entries) {
    const name = typeof entry?.installedPath === 'string' ? basename(entry.installedPath) : ''
    const expected = swapEntry(source, stageDir, name)
    if (!NATIVE_PACKAGES.some(pkg => pkg === name) || names.has(name) || entry.installedPath !== expected.installedPath ||
        entry.backupPath !== expected.backupPath || entry.replacementPath !== expected.replacementPath) throw unsafeJournal()
    names.add(name)
  }
  /** @param {string} dir */
  const physicalDirectory = dir => {
    const current = lstatSync(dir, { throwIfNoEntry: false })
    if (current && !current.isDirectory()) throw unsafeJournal()
    return Boolean(current)
  }
  physicalDirectory(stageDir)
  physicalDirectory(join(stageDir, 'backup'))
  physicalDirectory(join(stageDir, 'node_modules'))
  const recover = entries.map(({ installedPath, backupPath, replacementPath }) => {
    const installed = physicalDirectory(installedPath)
    const backedUp = physicalDirectory(backupPath)
    const staged = physicalDirectory(replacementPath)
    if (committed ? !installed : (!installed && !backedUp) || (installed && backedUp && staged)) throw unsafeJournal()
    return { installedPath, backupPath, replacementPath, installed, backedUp }
  })
  for (const { installedPath, backupPath, replacementPath, installed, backedUp } of recover) {
    if (!committed && backedUp) {
      if (installed) renameSync(installedPath, replacementPath)
      renameSync(backupPath, installedPath)
    }
  }
  rmSync(stageDir, { recursive: true, force: true })
  rmSync(path)
}

/** @param {string} repoRoot @param {'node'|'electron'} target */
export async function switchMainRepoAbi(repoRoot, target) {
  if (target !== 'node' && target !== 'electron') throw new DevCliError('Expected node or electron ABI', { code: 'invalid_abi_target' })
  const root = realpathSync(repoRoot)
  const modules = resolve(root, 'node_modules')
  const source = realpathSync(modules)
  if (source !== modules) throw new DevCliError('Refusing to switch a shared or symlinked node_modules directory', {
    code: 'shared_node_modules_write_forbidden', exitCode: EXIT_GUARDRAIL, details: { modules, source }
  })
  assertWritableTarget(modules)
  return withDependencyLock(source, async () => {
    assertNoActiveInstances(source)
    reconcileAbiSwap(root, source)
    const electron = target === 'electron' ? readAbiInputs(root) : {}
    const executable = target === 'electron' ? electron.runtime : process.execPath
    const original = probeRuntime(executable, root, target)
    const rebuild = failedPackages(original)
    if (!rebuild.length) return original
    for (const name of rebuild) {
      const path = join(source, name)
      if (realpathSync(path) !== path) throw new DevCliError('Refusing to replace a symlinked native dependency', {
        code: 'shared_node_modules_write_forbidden', exitCode: EXIT_GUARDRAIL, details: { path }
      })
    }
    const base = ensureRepoDirectory(root, join(RUNTIME_CACHE, 'abi'))
    const stageDir = mkdtempSync(join(base, '.switch-'))
    const journalPath = join(root, ABI_SWAP_JOURNAL)
    const entries = rebuild.map(name => swapEntry(source, stageDir, name))
    /** @type {SwapJournal} */
    const journal = { target, stageDir, entries }
    try {
      stageNativePackages(source, stageDir, rebuild)
      await rebuildPackages(root, stageDir, rebuild, electron, target, () => {})
      linkSharedPackages(source, join(stageDir, 'node_modules'), rebuild)
      assertRuntimeReady(stageDir, probeRuntime(executable, stageDir, target))
      mkdirSync(join(stageDir, 'backup'))
      writeAtomicJson(journalPath, journal)
      for (const { installedPath, backupPath, replacementPath } of entries) {
        renameSync(installedPath, backupPath)
        renameSync(replacementPath, installedPath)
      }
      const result = probeRuntime(executable, root, target)
      assertRuntimeReady(root, result)
      writeAtomicJson(journalPath, { ...journal, committed: true })
      return result
    } finally {
      if (existsSync(journalPath)) reconcileAbiSwap(root, source)
      else rmSync(stageDir, { recursive: true, force: true })
    }
  }, { waitMs: 0 })
}
