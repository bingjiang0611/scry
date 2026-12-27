import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { electronDevLayout } from '../packaged-app-layout.mjs'
import { DevCliError, EXIT_ENV_NOT_READY } from './protocol.mjs'

/** @typedef {{cwd?: string, env?: NodeJS.ProcessEnv}} ProbeOptions */
/** @typedef {{status: 'ready'|'abi_mismatch'|'missing'|'error', abi: string|null, bindingPath: string|null, error: string|null}} AbiProbe */
/** @typedef {{runtime: string, abi: string|null, betterSqlite3: AbiProbe, nodePty: AbiProbe}} RuntimeProbes */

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

/** @param {string} execPath @param {string} cwd @param {'node'|'electron'} target @returns {RuntimeProbes} */
export function probeRuntime(execPath, cwd, target) {
  const env = { ...process.env }
  if (target === 'electron') env.ELECTRON_RUN_AS_NODE = '1'
  else delete env.ELECTRON_RUN_AS_NODE
  const betterSqlite3 = probeSqlite(execPath, { cwd, env })
  const nodePty = probeNodePty(execPath, { cwd, env })
  return { runtime: execPath, abi: betterSqlite3.abi ?? nodePty.abi, betterSqlite3, nodePty }
}

/** @param {string} repoRoot */
export function electronExecutable(repoRoot) {
  return join(repoRoot, electronDevLayout().executable)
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
export function readAbiInputs(repoRoot) {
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
