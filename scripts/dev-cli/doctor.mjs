import { execFileSync, spawnSync } from 'node:child_process'
import { accessSync, constants, lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { cpus, freemem, loadavg, totalmem } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { stagedProviders } from './app.mjs'
import { identityState, managedInstance, scanInstance } from './daemon.mjs'
import { electronExecutable, ensureElectronRuntimeDeps, probeNodePty, probeSqlite } from './abi.mjs'
import { buildCleanBaseEnv, checkBuildState, ensureFreshBuild } from './runtime-env.mjs'
import { listInstances, removeInstanceRecord, withInstanceLock } from './registry.mjs'
import { DevCliError } from './protocol.mjs'

/** @param {string[]} candidates */
function binaries(candidates) {
  return candidates.flatMap(name => {
    for (const dir of (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
      const path = join(dir, name)
      try {
        accessSync(path, constants.X_OK)
        if (statSync(path).isFile()) return [{ name, path: realpathSync(path) }]
      } catch { /* no executable here */ }
    }
    return []
  })
}

/** @param {string} repoRoot */
function gitHooks(repoRoot) {
  /** @param {string[]} args */
  const git = args => spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', timeout: 5000 })
  const config = git(['config', '--path', '--get', 'core.hooksPath'])
  const fallback = git(['rev-parse', '--path-format=absolute', '--git-path', 'hooks'])
  const directory = config.status === 0 ? resolve(repoRoot, config.stdout.trim()) : fallback.stdout?.trim()
  const hooks = ['pre-commit', 'pre-merge-commit'].map(name => {
    const path = directory ? join(directory, name) : undefined
    let installed = false
    if (path) try {
      accessSync(path, constants.X_OK)
      const stat = lstatSync(path)
      // Linked worktrees can legitimately point at the common checkout's hook.
      installed = stat.isFile() ? realpathSync(path) === join(repoRoot, '.githooks', name)
        : stat.isSymbolicLink() && realpathSync(resolve(directory, readlinkSync(path))).endsWith(`/.githooks/${name}`)
    } catch { /* missing or broken hook */ }
    return { name, path, installed }
  })
  return { directory, hooks, status: hooks.every(hook => hook.installed) ? 'ready' : 'missing' }
}

/** @param {string} repoRoot @param {string} id */
function inspectInstance(repoRoot, id) {
  const record = managedInstance({ repoRoot, id })
  const facts = scanInstance(record)
  const identities = [...facts.identities, ...(record.owner ? [record.owner] : [])].map(identity => ({ ...identity, status: identityState(identity) }))
  const status = facts.scan !== 'available' || identities.some(item => item.status === 'unknown') || ['unreadable', 'unrecorded'].includes(facts.holder.verdict)
    ? 'unverified' : identities.some(item => item.status === 'alive') ? 'alive' : 'dead'
  return { id, state: record.state, scan: facts.scan, status, identities, removed: false }
}

/** @param {string} runtime @param {string} cwd @param {NodeJS.ProcessEnv} env */
function probeNativeModules(runtime, cwd, env) {
  const betterSqlite3 = probeSqlite(runtime, { cwd, env })
  const nodePty = probeNodePty(runtime, { cwd, env })
  return { runtime, abi: betterSqlite3.abi ?? nodePty.abi, betterSqlite3, nodePty }
}

/** @param {string} cwd @param {NodeJS.ProcessEnv} env */
function probeNodeSqlite(cwd, env) {
  const sql = spawnSync(process.execPath, ['-e', `
    if (!process.versions.node.startsWith('22.') || process.versions.electron) process.exit(2)
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(':memory:')
    if (db.prepare('SELECT 42 AS n').get().n !== 42) process.exit(3)
    db.close()
  `], { cwd, env, encoding: 'utf8', timeout: 5000 })
  return { node: process.versions.node, status: sql.status === 0 ? 'ready' : 'unavailable',
    reason: sql.status === 0 ? undefined : sql.error?.message ?? (sql.stderr?.trim() || `probe exited ${sql.status}`) }
}

/** @param {{repoRoot: string, fix?: boolean, hooks?: boolean, abiTarget?: 'node'|'electron'|'all'|'both', checkDisplay?: boolean}} options */
export async function runDoctor({ repoRoot, fix = false, hooks = false, abiTarget = 'all', checkDisplay = false }) {
  if (!['node', 'electron', 'all', 'both'].includes(abiTarget)) throw new DevCliError('Unknown ABI target', { code: 'invalid_abi_target' })
  const root = realpathSync(repoRoot)
  const clean = buildCleanBaseEnv()
  const onLinux = process.platform === 'linux'
  const display = !checkDisplay || !onLinux ? 'not_required' : clean.DISPLAY || clean.WAYLAND_DISPLAY ? 'configured' : 'missing'
  const platform = { os: process.platform, arch: process.arch, display, supported: ['darwin', 'linux'].includes(process.platform) }
  const checkNode = abiTarget !== 'electron'
  const checkElectron = abiTarget !== 'node'
  const nodeSqlite = checkNode ? probeNodeSqlite(root, clean) : { status: 'skipped' }
  const envPollution = { stripped: Object.keys(process.env).filter(key => !Object.hasOwn(clean, key) || key.startsWith('SCRY_') || key.startsWith('ELECTRON_')).sort() }
  /** @type {Record<string, unknown>} */
  const fixes = {}
  /** @param {string} name @param {() => Promise<unknown>|unknown} run */
  const repair = async (name, run) => {
    try { fixes[name] = { status: 'done', result: await run() } } catch (error) { fixes[name] = { status: 'failed', reason: error instanceof Error ? error.message : String(error) } }
  }
  const instances = listInstances(root).map(record => inspectInstance(root, record.id))
  if (fix) {
    for (const instance of instances) {
      if (instance.status !== 'dead' || instance.state === 'stopped') continue
      await repair(`instance:${instance.id}`, () => withInstanceLock(root, instance.id, () => {
        const latest = inspectInstance(root, instance.id)
        if (latest.status !== 'dead' || latest.state === 'stopped') return 'preserved'
        removeInstanceRecord(root, instance.id)
        instance.removed = true
        return 'removed_dead_record_only'
      }))
    }
    await repair('build', () => ensureFreshBuild(root))
    if (checkElectron) await repair('electronRuntimeDeps', () => ensureElectronRuntimeDeps(root))
    if (hooks) await repair('gitHooks', () => execFileSync(process.execPath, ['scripts/install-git-hooks.mjs'], { cwd: root, env: clean, encoding: 'utf8', timeout: 15_000 }).trim())
  }
  let abis
  try {
    abis = { target: abiTarget,
      ...(checkNode ? { node: probeNativeModules(process.execPath, root, clean) } : {}),
      ...(checkElectron ? {
        electron: probeNativeModules(electronExecutable(root), root, { ...clean, ELECTRON_RUN_AS_NODE: '1' }),
        isolatedElectron: fixes.electronRuntimeDeps ?? await ensureElectronRuntimeDeps(root, { autoRebuild: false }).then(
          moduleDir => ({ status: 'ready', moduleDir }),
          error => ({ status: 'unavailable', reason: error instanceof Error ? error.message : String(error) })
        )
      } : {}) }
  } catch (error) { abis = { target: abiTarget, status: 'unavailable', reason: error instanceof Error ? error.message : String(error) } }
  return { platform, nodeSqlite, build: checkBuildState(root), abis, envPollution, instances, gitHooks: gitHooks(root),
    systemLoad: { loadAverage: loadavg(), cpuCount: cpus().length, freeBytes: freemem(), totalBytes: totalmem() },
    providersDetected: Object.entries(stagedProviders).map(([id, { binaries: names, policy, files }]) => ({ id, binaries: binaries(names),
      staged: { policy, files, ...(id === 'claude' ? { apiKeyEnv: 'ANTHROPIC_API_KEY' } : {}),
        ...(id === 'qoder' ? { nativeRecordsShareConfigRoot: true } : {}) } })), fixes }
}
