import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  accessSync, constants, cpSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { electronExecutable, ensureElectronRuntimeDeps, RUNTIME_CACHE } from './abi.mjs'
import { DevCliError, EXIT_CONFLICT, EXIT_ENV_NOT_READY, EXIT_GUARDRAIL } from './protocol.mjs'
import { assertWritableTarget, ensureRepoDirectory, withFileLock, writeAtomicJson } from './registry.mjs'

export const REQUIRED_BUILD_OUTPUTS = Object.freeze([
  'out/main/index.js', 'out/main/daemon.js', 'out/main/daemon-supervisor.js', 'out/main/host-cli.js',
  'out/main/terminal-recording-worker.js', 'out/main/run-output-file-worker.js', 'out/main/transcript-parser-worker.js',
  'out/preload/index.cjs', 'out/renderer/index.html'
])
const BUILD_INPUTS = ['package.json', 'package-lock.json', 'electron.vite.config.ts']
const SNAPSHOT_ASSETS = /** @type {const} */ (['resources', 'fixtures', 'third-party'])
const runFile = promisify(execFile)
/** @typedef {import('./abi.mjs').Log} Log */

/** Keep the input order and separators identical to src/main/performance-build-id.ts.
 * @param {string} repoRoot
 */
export function computeSourceBuildId(repoRoot) {
  const hash = createHash('sha256')
  /** @param {string} relative */
  const add = relative => hash.update(relative).update('\0').update(readFileSync(join(repoRoot, relative))).update('\0')
  /** @param {string} relative */
  const walk = relative => {
    for (const entry of readdirSync(join(repoRoot, relative), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(relative, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile()) add(path)
    }
  }
  walk('src')
  for (const file of BUILD_INPUTS) add(file)
  return hash.digest('hex')
}

/** @param {string} root */
function missingBuildOutputs(root) {
  return REQUIRED_BUILD_OUTPUTS.filter(path => !lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile())
}

/** @param {string} repoRoot */
export function checkBuildState(repoRoot) {
  const buildId = computeSourceBuildId(repoRoot)
  const missing = missingBuildOutputs(repoRoot)
  const stampPath = join(repoRoot, RUNTIME_CACHE, 'last-build.json')
  let lastBuildId = null
  try {
    const stamp = JSON.parse(readFileSync(stampPath, 'utf8'))
    if (typeof stamp?.buildId === 'string') lastBuildId = stamp.buildId
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  }
  const fresh = missing.length === 0 && buildId === lastBuildId
  return { status: fresh ? 'ready' : missing.length ? 'missing' : 'stale', fresh, buildId, lastBuildId, missing }
}

/** @param {string} repoRoot @param {{autoBuild: boolean, onLog: Log}} options */
async function buildIfNeeded(repoRoot, { autoBuild, onLog }) {
  const state = checkBuildState(repoRoot)
  if (state.fresh) return state
  if (!autoBuild) throw new DevCliError('Required build outputs are missing or stale', {
    code: 'build_not_ready', exitCode: EXIT_ENV_NOT_READY, details: state,
    hint: 'Run without --no-auto-fix to build and record the current source hash.'
  })
  if (!process.versions.node.startsWith('22.') || process.versions.electron) {
    throw new DevCliError('Run scry-dev with plain Node 22 on PATH', { code: 'node_22_required', exitCode: EXIT_ENV_NOT_READY })
  }
  // Vite writes directly into out/. An interrupted build must not leave a usable stamp.
  const out = join(repoRoot, 'out')
  for (const path of [out, join(out, 'main'), join(out, 'preload'), join(out, 'renderer')]) {
    assertWritableTarget(path)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat && !stat.isDirectory()) throw new DevCliError('Build output must be a physical directory', {
      code: 'invalid_build_output', exitCode: EXIT_ENV_NOT_READY, details: { path }
    })
  }
  const cache = join(repoRoot, RUNTIME_CACHE)
  const stamp = join(cache, 'last-build.json')
  rmSync(stamp, { force: true })
  onLog(`Building ${state.buildId.slice(0, 12)} with Node ${process.versions.node}`)
  const env = buildCleanBaseEnv(process.env)
  env.PATH = `${dirname(process.execPath)}:${env.PATH ?? ''}`
  try {
    const output = await runFile('npm', ['run', 'build'], { cwd: repoRoot, env, maxBuffer: 16 * 1024 * 1024 })
    if (output.stdout.trim()) onLog(output.stdout.trim())
    if (output.stderr.trim()) onLog(output.stderr.trim())
  } catch (error) {
    throw new DevCliError('npm run build failed', { code: 'build_failed', exitCode: EXIT_ENV_NOT_READY,
      details: { error: error.message, stderr: error.stderr } })
  }
  const completed = checkBuildState(repoRoot)
  if (completed.buildId !== state.buildId) throw new DevCliError('Source changed during the build', {
    code: 'source_changed_during_build', exitCode: EXIT_CONFLICT, retryable: true
  })
  if (completed.missing.length) throw new DevCliError('Build did not produce all required outputs', {
    code: 'build_outputs_missing', exitCode: EXIT_ENV_NOT_READY, details: { missing: completed.missing }
  })
  writeAtomicJson(stamp, { buildId: state.buildId, builtAt: new Date().toISOString() })
  return { ...completed, status: 'ready', fresh: true, lastBuildId: state.buildId }
}

/** Wait for another process publishing a build, never retry work after acquiring the lock.
 * @template T @param {string} path @param {() => T} work
 */
async function withBuildLock(path, work) {
  const deadline = Date.now() + 30_000
  while (true) {
    let acquired = false
    try {
      return await withFileLock(path, () => { acquired = true; return work() }, { waitMs: 0 })
    } catch (error) {
      if (acquired || !(error instanceof DevCliError) || error.code !== 'operation_locked' || Date.now() >= deadline) throw error
      await delay(50)
    }
  }
}

/** @param {string} repoRoot @param {{autoBuild?: boolean, onLog?: Log}} [options] */
export async function ensureFreshBuild(repoRoot, { autoBuild = true, onLog = () => {} } = {}) {
  const root = realpathSync(repoRoot)
  if (!autoBuild) return buildIfNeeded(root, { autoBuild, onLog })
  const cache = ensureRepoDirectory(root, RUNTIME_CACHE)
  return withBuildLock(join(cache, 'build.lock'), () => buildIfNeeded(root, { autoBuild, onLog }))
}

/** @param {string | Buffer} bytes */
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

/** @param {string} path */
function hashFile(path) {
  if (!lstatSync(path).isFile()) throw new Error(`Not a physical file: ${path}`)
  return digest(readFileSync(path))
}

/** @param {string} root */
function hashTree(root) {
  const hash = createHash('sha256')
  /** @param {string} relative */
  function walk(relative) {
    const path = join(root, relative)
    const entry = lstatSync(path)
    if (entry.isDirectory()) {
      hash.update(JSON.stringify(['directory', relative]))
      for (const name of readdirSync(path).sort()) walk(join(relative, name))
    } else if (entry.isFile()) hash.update(JSON.stringify(['file', relative, digest(readFileSync(path))]))
    else throw new Error(`Not a physical file or directory: ${path}`)
  }
  if (!lstatSync(root).isDirectory()) throw new Error(`Not a physical directory: ${root}`)
  walk('')
  return hash.digest('hex')
}

/** @param {string} root */
function assetHashes(root) {
  return SNAPSHOT_ASSETS.map(name => {
    const path = join(root, name)
    return name === 'resources' || lstatSync(path, { throwIfNoEntry: false }) ? hashTree(path) : null
  })
}

/** @param {string} buildId @param {(string|null)[]} assets */
const snapshotName = (buildId, assets) => `${buildId.slice(0, 12)}-${digest(JSON.stringify(assets)).slice(0, 12)}`

/** @param {string} source @param {string} dest */
function snapshotOut(source, dest) {
  if (process.platform === 'darwin') {
    if (spawnSync('/bin/cp', ['-c', '-R', source, dest], { stdio: 'ignore' }).status === 0) return
    rmSync(dest, { recursive: true, force: true })
  }
  cpSync(source, dest, { recursive: true })
}

/** @param {string} repoRoot @param {{autoBuild?: boolean, autoAbi?: boolean, onLog?: Log}} [options] */
export async function prepareElectronRuntimeRoot(repoRoot, { autoBuild = true, autoAbi = true, onLog = () => {} } = {}) {
  const root = realpathSync(repoRoot)
  await ensureFreshBuild(root, { autoBuild, onLog })
  const nodeModules = await ensureElectronRuntimeDeps(root, { autoRebuild: autoAbi, onLog })
  const builds = ensureRepoDirectory(root, join(RUNTIME_CACHE, 'builds'))
  const cache = dirname(builds)
  return withBuildLock(join(cache, 'build.lock'), () => {
    // Recheck after ABI preparation; another process may have rebuilt or edited the sources.
    const state = checkBuildState(root)
    if (!state.fresh) throw new DevCliError('Build changed while preparing Electron dependencies; retry', {
      code: 'build_changed_during_prepare', exitCode: EXIT_CONFLICT, retryable: true, details: state
    })
    const { buildId } = state
    const assets = assetHashes(root)
    const runtimeRoot = join(builds, snapshotName(buildId, assets))
    const packageJson = join(root, 'package.json')
    const packageHash = hashFile(packageJson)
    const { version: appVersion } = JSON.parse(readFileSync(packageJson, 'utf8'))
    const record = { repoRoot: root, buildId, runtimeRoot, appVersion }
    const dependencyDir = realpathSync(nodeModules)
    if (lstatSync(runtimeRoot, { throwIfNoEntry: false })) {
      if (validateRuntimeSnapshot(record).dependencyDir !== dependencyDir) {
        throw new DevCliError('Existing runtime snapshot does not match this ABI', {
          code: 'runtime_snapshot_conflict', exitCode: EXIT_CONFLICT, details: { runtimeRoot }
        })
      }
    } else {
      const temporary = mkdtempSync(join(builds, '.snapshot-'))
      try {
        snapshotOut(join(root, 'out'), join(temporary, 'out'))
        cpSync(packageJson, join(temporary, 'package.json'))
        for (const [i, entry] of SNAPSHOT_ASSETS.entries()) {
          if (assets[i] !== null) cpSync(join(root, entry), join(temporary, entry), { recursive: true })
        }
        if (hashFile(join(temporary, 'package.json')) !== packageHash || JSON.stringify(assetHashes(temporary)) !== JSON.stringify(assets)) {
          throw new DevCliError('Runtime assets changed while copying the snapshot; retry', {
            code: 'build_changed_during_prepare', exitCode: EXIT_CONFLICT, retryable: true
          })
        }
        symlinkSync(nodeModules, join(temporary, 'node_modules'), 'dir')
        const outHash = hashTree(join(temporary, 'out'))
        writeAtomicJson(join(temporary, 'manifest.json'), { buildId, packageVersion: appVersion, packageHash, assets, outHash, dependencyDir })
        renameSync(temporary, runtimeRoot)
      } finally {
        rmSync(temporary, { recursive: true, force: true })
      }
    }
    return snapshotPaths(record)
  })
}

/** @typedef {{repoRoot: string, runtimeRoot?: string, buildId?: string, appVersion?: string}} RuntimeRecord */

/** @param {RuntimeRecord} record */
function snapshotPaths({ repoRoot, runtimeRoot, buildId, appVersion }) {
  return { runtimeRoot, buildId, appVersion, electronExecutable: electronExecutable(repoRoot),
    packageJsonPath: join(runtimeRoot, 'package.json'), resourcesPath: join(runtimeRoot, 'resources') }
}

/** @param {RuntimeRecord} record */
export function validateRuntimeSnapshot(record) {
  const { repoRoot, runtimeRoot, buildId, appVersion } = record
  try {
    if (typeof appVersion !== 'string' || !appVersion || typeof buildId !== 'string' || !/^[a-f0-9]{64}$/.test(buildId) ||
        typeof runtimeRoot !== 'string' || dirname(runtimeRoot) !== join(repoRoot, RUNTIME_CACHE, 'builds') ||
        realpathSync(runtimeRoot) !== runtimeRoot || !lstatSync(runtimeRoot).isDirectory()) throw new Error('Unexpected snapshot path or identity')
    const manifestPath = join(runtimeRoot, 'manifest.json')
    if (!lstatSync(manifestPath).isFile()) throw new Error('Invalid snapshot manifest path')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const paths = snapshotPaths(record)
    const assets = assetHashes(runtimeRoot)
    const dependencyDir = realpathSync(join(runtimeRoot, 'node_modules'))
    if (manifest?.buildId !== buildId || manifest.packageVersion !== appVersion ||
        basename(runtimeRoot) !== snapshotName(buildId, assets) || JSON.stringify(manifest.assets) !== JSON.stringify(assets) ||
        hashFile(paths.packageJsonPath) !== manifest.packageHash ||
        JSON.parse(readFileSync(paths.packageJsonPath, 'utf8')).version !== appVersion ||
        missingBuildOutputs(runtimeRoot).length || hashTree(join(runtimeRoot, 'out')) !== manifest.outHash ||
        dependencyDir !== manifest.dependencyDir || !statSync(dependencyDir).isDirectory()) throw new Error('Snapshot metadata or content does not match')
    accessSync(paths.electronExecutable, constants.X_OK)
    if (!statSync(paths.electronExecutable).isFile()) throw new Error('Electron executable is not a regular file')
    return { dependencyDir }
  } catch (error) {
    throw new DevCliError('The instance runtime snapshot is missing or invalid', {
      code: 'runtime_snapshot_missing', exitCode: EXIT_ENV_NOT_READY, details: { runtimeRoot, reason: error.message },
      hint: 'Restart the instance to prepare a fresh runtime if the current checkout is usable.'
    })
  }
}

/** @param {RuntimeRecord} record */
export function readRuntimeSnapshot(record) {
  validateRuntimeSnapshot(record)
  return snapshotPaths(record)
}

export const SCRUBBED_ENV_KEYS = Object.freeze([
  'ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'ELECTRON_ENABLE_LOGGING',
  'SCRY_HOST_CHILD', 'SCRY_MANAGED_RUN_ID', 'SCRY_DISABLED_PROVIDERS', 'CLAUDECODE', 'AI_AGENT', 'CLAUDE_EFFORT',
  'SCRY_DAEMON_*', 'SCRY_ELECTRON_SMOKE_*', 'CLAUDE_CODE_*', 'SCRY_TEST_APP*', 'NODE_OPTIONS', 'NODE_PATH'
])

export const unsupportedProxyKeys = (/** @type {NodeJS.ProcessEnv} */ env) => Object.keys(env).filter(key =>
  /^(?:https?|all)_proxy$/i.test(key) && !/^https?:\/\//i.test(env[key] ?? ''))

/** @param {NodeJS.ProcessEnv} [sourceEnv] @returns {NodeJS.ProcessEnv} */
export function buildCleanBaseEnv(sourceEnv = process.env) {
  const clean = { ...sourceEnv }
  for (const key of unsupportedProxyKeys(clean)) delete clean[key]
  for (const entry of SCRUBBED_ENV_KEYS) {
    if (entry.endsWith('*')) {
      const prefix = entry.slice(0, -1)
      for (const key of Object.keys(clean)) if (key.startsWith(prefix)) delete clean[key]
    } else delete clean[entry]
  }
  return clean
}

export const stagedProviders = Object.freeze({
  claude: { binaries: ['claude'], policy: 'api_key_only', files: [] },
  codex: { binaries: ['codex'], policy: 'copy_auth', files: ['.codex/auth.json', '.codex/config.toml'] },
  qoder: { binaries: ['qodercli', 'qoder'], policy: 'copy_auth', files: ['.qoder/oauth_creds.json'] },
  opencode: { binaries: ['opencode'], policy: 'copy_auth', files: ['.local/share/opencode/auth.json'] },
  pi: { binaries: ['pi'], policy: 'copy_auth', files: ['.pi/agent/auth.json', '.pi/agent/settings.json', '.pi/agent/models.json'] },
  rotom: { binaries: ['rotom'], policy: 'unsupported', files: [] },
  antigravity: { binaries: ['agy', 'antigravity'], policy: 'unsupported', files: [] }
})
const PROVIDERS = Object.keys(stagedProviders)
const SMOKE_FLAGS = Object.freeze({ default: {}, conversations: { SCRY_ELECTRON_SMOKE_CONVERSATIONS: '1' },
  'side-chat': { SCRY_ELECTRON_SMOKE_SIDE_CHAT: '1' } })

/** @param {string|string[]} [value] */
function providerList(value) {
  const list = (Array.isArray(value) ? value : value?.split(',') ?? []).map(id => id.trim()).filter(Boolean)
  if (list.some(id => !PROVIDERS.includes(id))) throw new DevCliError('Unknown Provider ID', { code: 'invalid_provider', details: { list } })
  return new Set(list)
}

/** @param {{providerMode?: 'real'|'smoke'|'none', smokeSet?: keyof typeof SMOKE_FLAGS, only?: string|string[], disable?: string|string[], instancePaths?: {root: string}}} [options]
 * @returns {NodeJS.ProcessEnv}
 */
export function buildProviderModeEnv({ providerMode = 'real', smokeSet, only, disable, instancePaths } = {}) {
  if (providerMode === 'real') {
    if (smokeSet !== undefined) throw new DevCliError('--smoke-set requires smoke mode', { code: 'invalid_smoke_set' })
    const allow = providerList(only)
    const deny = providerList(disable)
    const disabled = PROVIDERS.filter(id => (allow.size && !allow.has(id)) || deny.has(id))
    return disabled.length ? { SCRY_DISABLED_PROVIDERS: disabled.join(',') } : {}
  }
  if (only !== undefined || disable !== undefined) throw new DevCliError('--only and --disable require real mode', { code: 'invalid_provider_filter' })
  if (providerMode === 'none') {
    if (smokeSet !== undefined) throw new DevCliError('--smoke-set requires smoke mode', { code: 'invalid_smoke_set' })
    return { SCRY_DISABLED_PROVIDERS: PROVIDERS.join(',') }
  }
  if (providerMode !== 'smoke') throw new DevCliError('Unknown Provider mode', { code: 'invalid_provider_mode' })
  const set = smokeSet ?? 'side-chat'
  if (!Object.hasOwn(SMOKE_FLAGS, set)) throw new DevCliError('Unknown smoke Provider set', { code: 'invalid_smoke_set' })
  if (!instancePaths?.root) throw new DevCliError('Smoke mode requires instance paths', { code: 'smoke_instance_required' })
  const root = realpathSync(instancePaths.root)
  const inputs = join(root, 'smoke-inputs.jsonl')
  const calls = join(root, 'smoke-calls.jsonl')
  for (const file of [inputs, calls]) {
    assertWritableTarget(file)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new DevCliError('Unsafe smoke output path', {
      code: 'invalid_smoke_output', exitCode: EXIT_GUARDRAIL, details: { file }
    })
  }
  return {
    SCRY_DAEMON_SMOKE_PROVIDER: '1', SCRY_ELECTRON_SMOKE_PROVIDER: '1', ELECTRON_ENABLE_LOGGING: '1',
    ...SMOKE_FLAGS[set], SCRY_ELECTRON_SMOKE_INPUTS: inputs, SCRY_ELECTRON_SMOKE_CALLS: calls
  }
}
