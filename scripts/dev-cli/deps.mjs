import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, closeSync, constants, cpSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync
} from 'node:fs'
import { constants as osConstants, homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { ABI_SWAP_JOURNAL, assertNoActiveInstances, checkNodeDependencies, RUNTIME_CACHE } from './abi.mjs'
import { DevCliError, EXIT_CONFLICT, EXIT_ENV_NOT_READY, EXIT_GUARDRAIL, EXIT_UNKNOWN_TIMEOUT } from './protocol.mjs'
import { assertWritableTarget, ensureRepoDirectory, withDependencyLock, withFileLock, writeAtomicJson } from './registry.mjs'
import { checkTools, fingerprint, unsafe } from './deps-tree.mjs'
import { buildCleanBaseEnv } from './runtime-env.mjs'

const inputs = ['package.json', 'package-lock.json', '.npmrc', 'scripts/prepare-node-pty.mjs']
const ciArgs = ['ci', '--include=dev', '--include=optional', '--include=peer', '--bin-links=true', '--no-audit', '--no-fund']
const warmHint = 'Run scry-dev deps warm in a trusted Scry checkout with the same dependency inputs.'
const targetExists = () => new DevCliError('node_modules already exists. Nothing was replaced.', {
  code: 'deps_target_exists', exitCode: EXIT_CONFLICT
})
const corrupt = () => new DevCliError('Dependency template changed or is incomplete', {
  code: 'deps_cache_corrupt', exitCode: EXIT_ENV_NOT_READY, hint: warmHint
})
/** @param {string} file */
const stat = file => lstatSync(file, { throwIfNoEntry: false })

const caller = process.env.npm_lifecycle_event === 'devctl' && process.env.INIT_CWD || process.cwd()

function toolEnv() {
  const env = buildCleanBaseEnv()
  // npm resolves these paths against the caller, not our private installation directory.
  for (const name of Object.keys(env)) {
    const value = env[name]
    if (value && /^npm_config_(?:user|global)config$/i.test(name)) {
      env[name] = value.startsWith('~/') ? resolve(homedir(), value.slice(2)) : resolve(caller, value)
    }
  }
  // npm run prepends every ancestor's .bin. Never let a worktree supply git, npm or python3.
  const path = (env.PATH ?? '').split(delimiter).filter(dir => isAbsolute(dir) && !dir.split(sep).includes('node_modules'))
  env.PATH = [dirname(process.execPath), ...path].join(delimiter)
  return Object.fromEntries(Object.entries(env).filter(([name]) =>
    /^(PATH|HOME|USER|LANG|LC_\w+|TMPDIR|XDG_CACHE_HOME|NODE_EXTRA_CA_CERTS|(?:HTTP|HTTPS|NO)_PROXY|npm_config_(?:offline|ignore[-_]scripts|userconfig|globalconfig))$/i.test(name)))
}

/** @param {string} cwd @param {NodeJS.ProcessEnv} env */
function requireInstallScripts(cwd, env) {
  const ignored = execFileSync('npm', ['config', 'get', 'ignore-scripts'], { cwd, env, encoding: 'utf8' }).trim()
  if (ignored !== 'false') throw new DevCliError('Cannot warm dependencies with npm install scripts disabled', {
    code: 'deps_scripts_disabled', exitCode: EXIT_GUARDRAIL
  })
}

/** @param {string} root @param {NodeJS.ProcessEnv} env */
function readInputs(root, env) {
  const git = execFileSync('git', ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'],
    { cwd: root, env, encoding: 'utf8' }).trimEnd().split('\n')
  if (git.length !== 2 || realpathSync(git[0]) !== root) {
    throw new DevCliError('Expected a Scry Git worktree root', { code: 'deps_not_worktree', exitCode: EXIT_GUARDRAIL })
  }
  const common = realpathSync(git[1])
  const identity = lstatSync(common)
  const repo = createHash('sha256').update(JSON.stringify([common, identity.dev, identity.ino])).digest('hex')
  const hash = createHash('sha256')
  /** @type {Map<string, Buffer>} */
  const files = new Map()
  for (const name of inputs) {
    const path = join(root, name)
    if (!stat(path)?.isFile() || realpathSync(path) !== path) {
      throw new DevCliError('Missing or redirected install input: ' + name, { code: 'deps_unsafe_input', exitCode: EXIT_GUARDRAIL })
    }
    const bytes = readFileSync(path)
    files.set(name, bytes)
    hash.update(JSON.stringify([name, bytes.length])).update(bytes)
  }
  const manifest = JSON.parse(files.get('package.json').toString())
  const npmrc = files.get('.npmrc').toString().split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'))
  if (manifest.name !== 'scry' || manifest.workspaces || stat(join(root, 'npm-shrinkwrap.json')) ||
      npmrc.some(line => line !== 'registry=https://registry.npmjs.org/')) {
    throw new DevCliError('Only the single-package Scry checkout with its public registry is supported', {
      code: 'deps_unsupported_project', exitCode: EXIT_GUARDRAIL
    })
  }
  const npm = execFileSync('npm', ['--version'], { cwd: root, env, encoding: 'utf8' }).trim()
  hash.update(JSON.stringify([1, repo, process.platform, process.arch, process.version, process.versions.modules, npm, ciArgs]))
  return { repo, key: hash.digest('hex'), files }
}

/** @param {'clone'|'swap'|'publish'|'read'|'write'} operation @param {string} from @param {string} to @param {number} [lock] */
function directoryOp(operation, from, to, lock) {
  if (operation === 'clone' && process.platform === 'linux') {
    cpSync(from, to, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE })
    return
  }
  const result = spawnSync('python3', ['-I', '-S', join(import.meta.dirname, 'deps-fs.py'), operation, from, to],
    { env: toolEnv(), encoding: 'utf8', stdio: lock === undefined ? 'pipe' : ['ignore', 'pipe', 'pipe', lock] })
  if (result.status === osConstants.errno.EEXIST) throw targetExists()
  if (result.status !== 0) {
    throw new DevCliError('Dependency directory operation failed: ' + operation, {
      code: 'deps_filesystem_error', exitCode: EXIT_ENV_NOT_READY,
      details: result.error?.message ?? result.stderr.trim(), hint: 'Check Python 3 and filesystem support or use npm ci.'
    })
  }
}

/** @param {string} repoRoot */
function context(repoRoot) {
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < 22 || (major === 22 && minor < 15) || (major === 23 && minor < 5)) {
    throw new DevCliError('Dependency preparation requires Node 22.15+, 23.5+ or 24+ for lock recovery', {
      code: 'deps_node_version', exitCode: EXIT_ENV_NOT_READY
    })
  }
  const root = realpathSync(repoRoot)
  assertWritableTarget(root)
  const env = toolEnv()
  const { repo, key, files } = readInputs(root, env)
  const storage = ensureRepoDirectory(homedir(), '.cache/scry-dev/deps/' + repo)
  const owner = lstatSync(storage)
  if (owner.uid !== process.getuid?.() || (owner.mode & 0o077)) throw unsafe()
  const cacheDir = join(storage, 'current')
  const recheck = () => {
    if (readInputs(root, env).key !== key) throw new DevCliError('Install inputs changed during preparation', {
      code: 'deps_inputs_changed', exitCode: EXIT_CONFLICT, retryable: true
    })
  }
  return { root, env, key, files, storage, cacheDir, recheck }
}

/** @param {string} cacheDir */
function templateExists(cacheDir) {
  const directory = stat(cacheDir)
  if (!directory) return false
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) ||
      readdirSync(cacheDir).some(name => name !== 'node_modules' && name !== 'receipt.json')) throw unsafe()
  const receipt = stat(join(cacheDir, 'receipt.json'))
  if (receipt ? !receipt.isFile() : !stat(join(cacheDir, 'node_modules'))?.isDirectory()) throw unsafe()
  return true
}

/** @param {string} cacheDir */
function receiptAt(cacheDir) {
  if (!templateExists(cacheDir)) return null
  const path = join(cacheDir, 'receipt.json')
  let saved
  try { saved = JSON.parse(readFileSync(path, 'utf8')) } catch { throw corrupt() }
  if (!/^[a-f0-9]{64}$/.test(saved?.key) || !/^[a-f0-9]{64}$/.test(saved?.digest)) throw corrupt()
  return saved
}

// flock belongs to the open file description. A surviving helper keeps its
// inherited fd until exit, even when the calling Node process is killed.
/** @template T @param {string} storage @param {'read'|'write'} mode @param {(fd: number) => T} run */
function withSnapshot(storage, mode, run) {
  const fd = openSync(join(storage, 'snapshot.flock'), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
  try {
    directoryOp(mode, storage, storage, fd)
    return run(fd)
  } finally { closeSync(fd) }
}

/** Packages may contain read-only directories. Never chmod a link or a package file.
 * @param {string} path @param {number} device */
function allowStageRemoval(path, device) {
  const entry = lstatSync(path)
  if (!entry.isDirectory() || entry.dev !== device || entry.uid !== process.getuid?.()) throw unsafe()
  if ((entry.mode & 0o700) !== 0o700) chmodSync(path, 0o700)
  for (const child of readdirSync(path, { withFileTypes: true })) {
    if (child.isDirectory()) allowStageRemoval(join(path, child.name), device)
  }
}

/** @param {string} stage @param {string} target
 * @param {{name: string, dev: string, ino: string}} candidate */
function locateCandidate(stage, target, candidate) {
  if (basename(candidate.name) !== candidate.name || !candidate.name.startsWith('.candidate-') &&
      candidate.name !== 'node_modules') throw unsafe()
  for (const path of [target, join(stage, candidate.name)]) {
    try {
      const dir = lstatSync(path, { bigint: true })
      if (dir.isDirectory() && String(dir.dev) === candidate.dev && String(dir.ino) === candidate.ino) return path
    } catch { /* The other location can still prove the outcome. */ }
  }
  throw new DevCliError('Cannot confirm dependency publication. The staging directory has been retained.', {
    code: 'deps_publication_unknown', exitCode: EXIT_UNKNOWN_TIMEOUT, details: { stage, target }
  })
}

/** Under the writer lock, recover only the exact directory registered before installation or copy.
 * @template T
 * @param {string} storage @param {string} parent @param {'warm'|'restore'} kind
 * @param {string} target
 * @param {(stage: string) => T} run
 */
function withStage(storage, parent, kind, target, run) {
  const prefix = '.' + kind + '-'
  const journal = join(storage, kind + '-' + createHash('sha256').update(parent).digest('hex') + '.json')
  /** @param {{name: string, dev: number, ino: number}} record */
  function discard({ name, dev, ino }, interrupted = false) {
    if (typeof name !== 'string' || basename(name) !== name || !name.startsWith(prefix) ||
        realpathSync(parent) !== parent) throw unsafe()
    const original = join(parent, name)
    const retired = original + '.retired'
    let path = stat(retired) ? retired : original
    const current = stat(path)
    if (current) {
      if (!current.isDirectory() || current.dev !== dev || current.ino !== ino) throw unsafe()
      if (interrupted && path === original) {
        // A helper surviving its Node parent must lose access by the old name
        // before recovery inspects or removes anything inside the stage.
        renameSync(original, retired)
        path = retired
      }
      const pending = join(path, '.publication.json')
      if (interrupted && stat(pending)) {
        if (!lstatSync(pending).isFile()) throw unsafe()
        // Restore never swaps out an older tree. After publication its empty
        // stage is disposable even if the developer later removed node_modules.
        const emptyRestore = kind === 'restore' && readdirSync(path).length === 1
        if (!emptyRestore) locateCandidate(path, target, JSON.parse(readFileSync(pending, 'utf8')))
      }
      try { rmSync(path, { recursive: true, force: true }) } catch (error) {
        if (error.code !== 'EACCES' && error.code !== 'EPERM') throw error
        allowStageRemoval(path, dev)
        rmSync(path, { recursive: true, force: true })
      }
    }
    rmSync(journal, { force: true })
  }
  const abandoned = stat(journal)
  if (abandoned) {
    if (!abandoned.isFile()) throw unsafe()
    discard(JSON.parse(readFileSync(journal, 'utf8')), true)
  }
  if (kind === 'restore' && stat(target)) throw targetExists()
  const stage = mkdtempSync(join(parent, prefix))
  const { dev, ino } = lstatSync(stage)
  const record = { name: basename(stage), dev, ino }
  let published
  try {
    writeAtomicJson(journal, record)
    published = run(stage)
  } catch (error) {
    try { discard(record, true) } catch { /* The journal keeps this stage recoverable. Preserve the original failure. */ }
    throw error
  }
  discard(record)
  return published
}

/** @typedef {ReturnType<typeof checkNodeDependencies> & { key: string, warnings?: Array<{code: string, message: string}> } & (
 *   { status: 'warmed', cacheDir: string } | { status: 'restored', target: string }
 * )} Publication */

/** The rename commits the change. Neither stage cleanup nor releasing an outer lock can undo it.
 * @param {(publish: (op: 'publish'|'swap', from: string, to: string, result: Publication, lock?: number) => Publication) => Publication} run
 */
function withPublication(run) {
  /** @type {Publication | undefined} */
  let committed
  try {
    return run((op, from, to, result, lock) => {
      const stage = dirname(from)
      const { dev, ino } = lstatSync(from, { bigint: true })
      const candidate = { name: basename(from), dev: String(dev), ino: String(ino) }
      writeAtomicJson(join(stage, '.publication.json'), candidate)
      try {
        directoryOp(op, from, to, lock)
        committed = result
      } catch (error) {
        // The helper may exit between the rename and its reply. Reconcile while still locked.
        if (locateCandidate(stage, to, candidate) !== to) throw error
        committed = {
          ...result, warnings: [{ code: 'deps_publish_reconciled', message: 'Directory verified after a failed helper response' }]
        }
      }
      return committed
    })
  } catch (error) {
    if (!committed) throw error
    return { ...committed, warnings: [...(committed.warnings ?? []), { code: 'deps_cleanup_pending', message: error.message }] }
  }
}

/** @param {{repoRoot: string}} options */
export async function warmDeps({ repoRoot }) {
  const { env, key, files, storage, cacheDir, recheck } = context(repoRoot)
  // Check the caller's effective policy before stripping environment variables or changing cwd.
  requireInstallScripts(caller, { ...buildCleanBaseEnv(), PATH: env.PATH })
  return withPublication(publish => withFileLock(join(storage, 'warm.lock'), () => {
    return withStage(storage, storage, 'warm', cacheDir, stage => {
      for (const [name, bytes] of files) {
        const target = join(stage, name)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, bytes)
      }
      requireInstallScripts(stage, env)
      for (const [program, args] of /** @type {[string, string[]][]} */ ([
        ['npm', ciArgs], [process.execPath, ['node_modules/electron/install.js']]
      ])) {
        const run = spawnSync(program, args, { cwd: stage, env, stdio: ['ignore', 2, 2] })
        if (run.status !== 0) throw new DevCliError('Dependency installation failed: ' + program, {
          code: 'deps_install_failed', exitCode: EXIT_ENV_NOT_READY, details: run.error?.message ?? run.status
        })
      }
      // Only the installed tree crosses the boundary, never npm config or other install outputs.
      const candidate = mkdtempSync(join(stage, '.candidate-'))
      const modules = join(candidate, 'node_modules')
      renameSync(join(stage, 'node_modules'), modules)
      const digest = fingerprint(modules)
      checkTools(modules)
      const runtime = checkNodeDependencies(candidate)
      writeAtomicJson(join(candidate, 'receipt.json'), { key, digest })
      return withSnapshot(storage, 'write', lock => {
        recheck()
        return publish(templateExists(cacheDir) ? 'swap' : 'publish', candidate, cacheDir,
          { status: 'warmed', key, cacheDir, ...runtime }, lock)
      })
    })
  }))
}

/** @param {{repoRoot: string}} options */
export async function restoreDeps({ repoRoot }) {
  const { root, key, storage, cacheDir, recheck } = context(repoRoot)
  const target = join(root, 'node_modules')
  return withPublication(publish => withDependencyLock(target, () => {
    if (stat(join(root, ABI_SWAP_JOURNAL))) {
      throw new DevCliError('Unresolved native module swap in this worktree', {
        code: 'abi_swap_recovery_required', exitCode: EXIT_GUARDRAIL,
        hint: 'Recover the prior ABI switch before restoring dependencies, or use a fresh Git worktree.'
      })
    }
    assertNoActiveInstances(target, root)
    return withStage(storage, ensureRepoDirectory(root, RUNTIME_CACHE), 'restore', target, stage => {
      const copy = join(stage, 'node_modules')
      const digest = withSnapshot(storage, 'read', lock => {
        const saved = receiptAt(cacheDir)
        if (saved?.key !== key) throw new DevCliError('No matching dependency template', {
          code: 'deps_cache_miss', exitCode: EXIT_ENV_NOT_READY, hint: warmHint
        })
        const source = join(cacheDir, 'node_modules')
        if (!stat(source)?.isDirectory()) throw unsafe()
        directoryOp('clone', source, copy, lock)
        return saved.digest
      })
      if (fingerprint(copy) !== digest) throw corrupt()
      checkTools(copy)
      const runtime = checkNodeDependencies(stage)
      recheck()
      return publish('publish', copy, target, { status: 'restored', key, target, ...runtime })
    })
  }, { waitMs: 0 }))
}
