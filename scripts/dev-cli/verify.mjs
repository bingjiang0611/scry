import { execFileSync, spawn } from 'node:child_process'
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { availableParallelism, loadavg } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DevCliError, EXIT_ENV_NOT_READY, EXIT_ERROR, resolveRepoRoot } from './protocol.mjs'
import { buildCleanBaseEnv } from './runtime-env.mjs'
import { processIdentity } from './daemon.mjs'

/** @typedef {'L0'|'L1'} Level */
/** @typedef {{id: string, argv: string[], runtime: 'node'|'electron', level: Level, requiresBuild: boolean, requiresDisplay: boolean, requiresForeground: boolean, requiresProvider: boolean, mayConsumeQuota: boolean, platforms?: NodeJS.Platform[], evidence: string}} Check */
/** @typedef {{id: string, featureDocs: string[], matchGlobs: string[], checks: Check[]}} Rule */
/** @typedef {{repoRoot?: string, changed?: boolean, baseRef?: string, feature?: string|string[], files?: string[]}} PlanOptions */
/** @typedef {{id: string, status: 'passed'|'failed'|'skipped'|'dry-run', exitCode: number|null, durationMs: number, logPath: string|null, reason?: string}} Step */
/** @typedef {PlanOptions & {level?: Level, autoAbi?: boolean, dryRun?: boolean, foreground?: boolean, signal?: AbortSignal, onStep?: (step: Step) => void, onWarning?: (message: string) => void}} RunOptions */

const MERGE_CHECKS = ['node', 'unit', 'unit-coverage', 'daemon-orchestration']
const DOC_ONLY = ['**/README.md', 'docs/**/*.md']
const IOS = 'apps/ios/**'
// Mirror the pathspecs in validation-changes.yml. The tests compare predictions
// to the workflow's own shell against a real Git diff, including dotfiles.
const DESKTOP_FREE = [
  ...DOC_ONLY, '**/*.test.ts', '**/*.test.tsx', 'AGENTS.md', 'CONTRIBUTING.md', 'DESIGN.md', 'PRODUCT.md', 'CLAUDE.md',
  '.agents/**/*.md', '.claude/**/*.md', '.github/pull_request_template.md', '.github/ISSUE_TEMPLATE/**',
  '.github/VOUCHED.td', '.github/TRIAGE_EXEMPTIONS.td', IOS
]
const NATIVE_HARNESS = [
  'scripts/performance-native.mjs', 'scripts/performance-native-run.mjs', 'scripts/session-open-bench.mjs',
  'scripts/electron-debug-port.mjs', 'scripts/session-open-fixture.mjs', 'scripts/session-open-history.mjs', 'scripts/session-open-timing.mjs',
  'scripts/session-open-lifecycle.mjs', 'scripts/session-open-bench-mode.mjs', 'scripts/session-open-bench-daemon.mjs',
  'scripts/native-composer-probe.mjs', 'src/main/providers/smoke.ts', 'src/main/providers/smoke-history-reader.ts',
  'src/main/providers/smoke-paced-stream.ts', 'src/main/providers/smoke-scenarios.ts', 'scripts/owned-app-processes.mjs',
  'scripts/hidden-electron-windows.cjs', 'scripts/performance-report.mjs', 'scripts/performance-journal.mjs',
  'scripts/performance-path-catalogue.mjs', 'scripts/performance-paths.json', 'scripts/performance-paths/**',
  '.agents/skills/scry-performance-climb/scripts/**', '.github/workflows/performance.yml',
  '.github/workflows/validation-changes.yml', '.github/actions/cache-electron/**'
]

/** @param {string} glob */
function globPattern(glob) {
  const pattern = glob.replace(/\*\*\/|\*\*|\*|\?|[^*?]+/g, token => {
    if (token === '**/') return '(?:[^/]+/)*'
    if (token === '**') return '[\\s\\S]*'
    if (token === '*') return '[^/]*'
    if (token === '?') return '[^/]'
    return token.replace(/[\\^$+.[\]{}()|]/g, '\\$&')
  })
  return new RegExp(`^${pattern}$(?![\\s\\S])`)
}

/** @param {string[]} globs @returns {(path: string) => boolean} */
function matcher(globs) {
  const patterns = globs.map(globPattern)
  return path => patterns.some(pattern => pattern.test(path))
}

/** Non-glob Git pathspecs include descendants when the named path is a directory. @param {string[]} paths */
function gitPathspecMatcher(paths) {
  const literals = paths.filter(path => !path.includes('*'))
  const globs = matcher(paths.filter(path => path.includes('*')))
  return (/** @type {string} */ path) => literals.some(literal => path === literal || path.startsWith(`${literal}/`)) || globs(path)
}

/** @param {string} repoRoot @param {string[]} argv */
function git(repoRoot, argv) {
  return execFileSync('git', argv, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
}

/** @param {string} repoRoot @param {{baseRef?: string}} [options] */
export function collectChangedFiles(repoRoot, { baseRef } = {}) {
  const diff = ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-relative']
  // Turning off rename detection includes both the removed and added paths.
  // Diff each layer separately so a reversal in a later layer cannot hide a change.
  const lists = [git(repoRoot, [...diff, '--cached', '--']), git(repoRoot, [...diff, '--']),
    git(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z'])]
  if (baseRef !== undefined) {
    const base = git(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`]).trim()
    lists.push(git(repoRoot, [...diff, base, 'HEAD', '--']))
  }
  return [...new Set(lists.flatMap(list => list.split('\0').filter(Boolean)))].sort()
}

/** Predicts PR jobs; main pushes and manual dispatch use unconditional workflow branches. @param {string[]} changedFiles */
export function predictCiScope(changedFiles) {
  const isDocOnly = matcher(DOC_ONLY)
  const isDesktopFree = gitPathspecMatcher(DESKTOP_FREE)
  const isIos = matcher([IOS])
  const required = changedFiles.some(path => !isDocOnly(path))
  const desktop = changedFiles.some(path => !isDesktopFree(path))
  const node_performance = changedFiles.some(path => !isDocOnly(path) && !isIos(path))
  const native_performance = desktop && changedFiles.some(gitPathspecMatcher(NATIVE_HARNESS))
  const expectedCiJobs = ['changes', 'check', 'performance/changes', 'performance/check']
  if (required) expectedCiJobs.push(...MERGE_CHECKS, 'packaged-linux')
  if (desktop) expectedCiJobs.push('packaged-electron')
  if (node_performance) expectedCiJobs.push('performance/compare')
  if (native_performance) expectedCiJobs.push('performance/native')
  // Fork status is not known locally, so PR-only comment jobs are not predicted.
  // Merge gates report SKIPPED on doc-only PRs; they still belong to this list.
  return { required, desktop, node_performance, native_performance, expectedCiJobs, mergeRequiredChecks: [...MERGE_CHECKS] }
}

/** @param {string} repoRoot @returns {Rule[]} */
function readRules(repoRoot) {
  return JSON.parse(readFileSync(join(repoRoot, 'scripts/dev-cli/verify-map.json'), 'utf8'))
}

/** @param {string} absolute @returns {string} */
function canonicalExistingParents(absolute) {
  const suffix = []
  let path = absolute
  for (;;) {
    const parent = dirname(path)
    if (parent === path) return join(path, ...suffix)
    suffix.unshift(relative(parent, path))
    try {
      return join(realpathSync(parent), ...suffix)
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
      path = parent
    }
  }
}

/** @param {string} repoRoot @param {string} file */
function repoRelative(repoRoot, file) {
  const absolute = resolve(repoRoot, file)
  const outside = (/** @type {string} */ path) => path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)
  let path = relative(repoRoot, absolute)
  if (outside(path) && isAbsolute(file)) path = relative(repoRoot, canonicalExistingParents(absolute))
  if (!path || outside(path)) {
    throw new DevCliError(`Expected a file inside the repository: ${file}`, { code: 'invalid_verify_path' })
  }
  return path.split(sep).join('/')
}

/** @param {string} repoRoot @param {string[]} changedFiles */
function findColocatedTests(repoRoot, changedFiles) {
  const tests = []
  for (const dir of new Set(changedFiles.map(path => dirname(path)))) {
    const absolute = join(repoRoot, dir)
    if (!lstatSync(absolute, { throwIfNoEntry: false })?.isDirectory() || realpathSync(absolute) !== absolute) continue
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      if (entry.isFile() && /\.test\.tsx?$/.test(entry.name)) tests.push(join(dir, entry.name).split(sep).join('/'))
    }
  }
  return tests.sort()
}

/** Plan from a union of selectors. Explicit files are repo-relative or absolute. @param {PlanOptions} options */
export function verifyPlan({ repoRoot = resolveRepoRoot(), changed = false, baseRef, feature, files = [] } = {}) {
  const root = realpathSync(repoRoot)
  const changedFiles = [...new Set([
    ...files.map(file => repoRelative(root, file)), ...(changed || baseRef !== undefined ? collectChangedFiles(root, { baseRef }) : [])
  ])].sort()
  const rules = readRules(root)
  const features = Array.isArray(feature) ? feature : feature === undefined ? [] : [feature]
  for (const id of features) {
    if (!rules.some(rule => rule.id === id)) throw new DevCliError(`Unknown verify feature: ${id}`, { code: 'unknown_verify_feature' })
  }
  const matched = rules.filter(rule => features.includes(rule.id) || changedFiles.some(matcher(rule.matchGlobs)))
  const featureDocs = [...new Set(matched.flatMap(rule => rule.featureDocs))].sort()
  const colocatedTests = findColocatedTests(root, changedFiles)
  const checks = new Map(matched.flatMap(rule => rule.checks).map(check => [check.id, check]))
  const covered = new Set([...checks.values()].flatMap(check => check.argv[2] === 'test:unit' ? check.argv.slice(4) : []))
  const extraTests = colocatedTests.filter(path => !covered.has(path))
  if (extraTests.length) checks.set('colocated-tests', {
    id: 'colocated-tests', argv: ['npm', 'run', 'test:unit', '--', ...extraTests.map(path => `./${path}`)],
    runtime: 'node', level: 'L0', requiresBuild: false, requiresDisplay: false, requiresForeground: false,
    requiresProvider: false, mayConsumeQuota: false, evidence: 'Existing Vitest files in the directories of changed files.'
  })
  const localChecks = [...checks.values()].sort((left, right) => left.level.localeCompare(right.level))
  const { expectedCiJobs, mergeRequiredChecks } = predictCiScope(changedFiles)
  return { changedFiles, featureDocs, colocatedTests, localChecks, expectedCiJobs, mergeRequiredChecks }
}

/** @param {Check} check @param {Level} level @param {boolean} foreground */
function skipReason(check, level, foreground) {
  if (level === 'L0' && check.level === 'L1') return 'Requires L1.'
  if (check.requiresProvider || check.mayConsumeQuota) return 'Run separately only with explicit real Provider authorization.'
  if (check.platforms && !check.platforms.includes(process.platform)) return `Requires ${check.platforms.join(' or ')}.`
  if (check.requiresForeground && !foreground) return 'Requires explicit foreground opt-in.'
  if (check.requiresDisplay && process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return 'No graphical display (DISPLAY or WAYLAND_DISPLAY).'
  }
  return undefined
}

// Run preparation in a cancellable process group too: builds and native rebuilds can be the long-running step.
const prepareSmoke = `
import { symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { prepareElectronRuntimeRoot } from ${JSON.stringify(new URL('./runtime-env.mjs', import.meta.url).href)}
import { DevCliError } from ${JSON.stringify(new URL('./protocol.mjs', import.meta.url).href)}
const [root, cwd, autoAbi] = process.argv.slice(1)
try {
  const { runtimeRoot } = await prepareElectronRuntimeRoot(root, { autoAbi: autoAbi === 'true', onLog: console.log })
  for (const path of ['out', 'node_modules', 'resources', 'fixtures', 'third-party', 'package.json']) {
    symlinkSync(join(runtimeRoot, path), join(cwd, path))
  }
  for (const path of ['scripts', 'src']) symlinkSync(join(root, path), join(cwd, path))
} catch (error) {
  console.error(error)
  process.exitCode = error instanceof DevCliError ? error.exitCode : 1
}
`

/** @param {string[]} argv @param {string} cwd @param {NodeJS.ProcessEnv} env @param {number} log @param {AbortSignal} [signal] */
async function execute([file, ...args], cwd, env, log, signal) {
  signal?.throwIfAborted()
  const group = process.platform !== 'win32'
  const child = spawn(file === 'node' ? process.execPath : file, args, { cwd, env, detached: group, stdio: ['ignore', log, log] })
  const abort = () => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    if (!group) { child.kill('SIGKILL'); return }
    // Some checks launch their own detached App. Find its descendants before killing the group.
    let descendants = []
    try { descendants = processIdentity.descendants(processIdentity.listProcesses(), child.pid) } catch (error) {
      writeSync(log, `\nCould not scan for detached descendants: ${error.message}\n`)
    }
    try { process.kill(-child.pid, 'SIGKILL') } catch (error) {
      if (error.code !== 'ESRCH') writeSync(log, `\nProcess group cleanup: ${error.message}\n`)
    }
    for (const identity of descendants) processIdentity.signalVerified(identity, 'SIGKILL')
  }
  signal?.addEventListener('abort', abort, { once: true })
  try {
    return await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, terminationSignal) => {
        if (terminationSignal) writeSync(log, `\nTerminated by ${terminationSignal}\n`)
        resolve(code ?? EXIT_ERROR)
      })
    })
  } finally { signal?.removeEventListener('abort', abort) }
}

/** @param {Check} check @param {string} root @param {string} runDir @param {boolean} autoAbi @param {AbortSignal|undefined} signal @returns {Promise<Step>} */
async function runCheck(check, root, runDir, autoAbi, signal) {
  const started = performance.now()
  const logPath = join(runDir, `${check.id.replace(/[^\w.-]/g, '_')}.log`)
  const log = openSync(logPath, 'wx', 0o600)
  let exitCode = EXIT_ERROR
  let reason
  let cwd = root
  let home
  try {
    writeSync(log, `${JSON.stringify(check.argv)}\n`)
    if (check.requiresBuild) {
      cwd = mkdtempSync(join(runDir, 'electron-'))
      exitCode = await execute(['node', '--input-type=module', '-e', prepareSmoke, root, cwd, String(autoAbi)], root, buildCleanBaseEnv(), log, signal)
      signal?.throwIfAborted()
      if (exitCode) throw new DevCliError('Could not prepare Electron runtime; see check log', { code: 'verify_runtime_not_ready', exitCode })
    }
    home = mkdtempSync(join(runDir, 'home-'))
    const env = buildCleanBaseEnv()
    for (const key of Object.keys(env)) {
      if (/^(?:SCRY_|XDG_|GIT_CONFIG_|ANTHROPIC_|OPENAI_|CODEX_|QODER_|OPENCODE_|PI_CODING_AGENT_DIR$|SSH_AUTH_SOCK$)/.test(key)) delete env[key]
    }
    Object.assign(env, {
      HOME: home, USERPROFILE: home, ZDOTDIR: home, XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local/share'), XDG_CACHE_HOME: join(home, '.cache'), GIT_CONFIG_NOSYSTEM: '1',
      ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
      ...(check.runtime === 'electron' ? {
        SCRY_REMOTE_HOST: '0', SCRY_DAEMON_SMOKE_PROVIDER: '1', SCRY_ELECTRON_SMOKE_PROVIDER: '1'
      } : {})
    })
    exitCode = await execute(check.argv, cwd, env, log, signal)
    signal?.throwIfAborted()
  } catch (error) {
    exitCode = error instanceof DevCliError ? error.exitCode : error.code === 'ENOENT' ? EXIT_ENV_NOT_READY : EXIT_ERROR
    reason = error.message
    writeSync(log, `\n${error.stack ?? String(error)}\n`)
  } finally {
    closeSync(log)
    if (cwd !== root) rmSync(cwd, { recursive: true, force: true })
    if (home) rmSync(home, { recursive: true, force: true })
  }
  return { id: check.id, exitCode, durationMs: Math.round(performance.now() - started), logPath,
    status: exitCode === 0 ? 'passed' : 'failed', ...(reason ? { reason } : {}) }
}

/** @param {RunOptions} options */
export async function verifyRun({ repoRoot = resolveRepoRoot(), level = 'L0', autoAbi = true, dryRun = false,
  foreground = false, signal, onStep, onWarning = message => process.stderr.write(`${message}\n`), ...selectors } = {}) {
  signal?.throwIfAborted()
  if (level !== 'L0' && level !== 'L1') throw new DevCliError(`Unknown verify level: ${level}`, { code: 'invalid_verify_level' })
  const root = realpathSync(repoRoot)
  const plan = verifyPlan({ repoRoot: root, ...selectors })
  const load = { average: loadavg(), parallelism: availableParallelism() }
  const warnings = []
  if (load.average[0] >= load.parallelism) {
    const message = `System load is high (${load.average[0].toFixed(2)} / ${load.parallelism} logical CPUs); do not treat timings as a baseline.`
    warnings.push(message)
    onWarning(message)
  }
  let logDir = null
  if (!dryRun && plan.localChecks.length) {
    const base = '/tmp/scry-dev-verify'
    mkdirSync(base, { recursive: true, mode: 0o700 })
    const stat = lstatSync(base)
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077) {
      throw new DevCliError(`Verification log directory is not private: ${base}`, { code: 'unsafe_verify_log_directory' })
    }
    logDir = mkdtempSync(join(base, 'run-'))
    writeFileSync(join(logDir, 'load.json'), `${JSON.stringify({ ...load, warnings })}\n`, { mode: 0o600 })
  }
  /** @type {Step[]} */
  const steps = []
  for (const check of plan.localChecks) {
    signal?.throwIfAborted()
    const reason = skipReason(check, level, foreground)
    const step = reason || dryRun
      ? /** @type {Step} */ ({ id: check.id, exitCode: null, durationMs: 0, logPath: null,
        status: reason ? 'skipped' : 'dry-run', ...(reason ? { reason } : {}) })
      : await runCheck(check, root, logDir, autoAbi, signal)
    steps.push(step)
    onStep?.(step)
  }
  signal?.throwIfAborted()
  return { ok: steps.every(step => step.status !== 'failed'), plan, runId: logDir?.split('/').at(-1) ?? null, logDir, load, warnings, steps }
}

/** @param {string} name */
function category(name) {
  if (/^(pack|install|check[-:]packaged|check[-:]pacman|run-electron-builder)/.test(name)) return 'packaging'
  if (/^(bench|performance|soak)/.test(name)) return 'performance'
  if (/^(check|test|typecheck|smoke|design[:.-])/.test(name) || /smoke/.test(name)) return 'validation'
  if (/^(dev|build|start)/.test(name)) return 'development'
  return 'utility'
}

/** @param {{repoRoot?: string, grep?: string}} options */
export function verifyCatalog({ repoRoot = resolveRepoRoot(), grep = '' } = {}) {
  const rules = readRules(repoRoot)
  const mappedChecks = rules.flatMap(rule => rule.checks.map(check => ({ feature: rule.id, ...check })))
  const { scripts = {} } = /** @type {{scripts?: Record<string, string>}} */ (JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')))
  const search = grep.toLowerCase()
  /** @param {object} entry */
  const matches = entry => JSON.stringify(entry).toLowerCase().includes(search)
  const packageScripts = Object.entries(scripts).sort(([a], [b]) => a.localeCompare(b)).map(([id, script]) => ({
    id, script, argv: ['npm', 'run', id], category: category(id),
    features: rules.filter(rule => rule.checks.some(({ argv }) => argv[0] === 'npm' && argv[1] === 'run' && argv[2] === id)).map(rule => rule.id)
  })).filter(matches)
  const executableScripts = readdirSync(join(repoRoot, 'scripts'), { withFileTypes: true }).flatMap(entry => {
    const id = entry.name
    const path = `scripts/${id}`
    if (!entry.isFile() || /\.test\./.test(id)) return []
    const argv = /\.[cm]?js$/.test(id) ? ['node', path]
      : lstatSync(join(repoRoot, path)).mode & 0o111 ? [`./${path}`] : []
    if (!argv.length) return []
    return [{ id, argv, category: category(id), features: rules.filter(rule => rule.checks.some(check =>
      check.argv.includes(path) || (check.argv[0] === 'npm' && scripts[check.argv[2]]?.includes(path)))).map(rule => rule.id) }]
  }).filter(matches).sort((a, b) => a.id.localeCompare(b.id))
  return { packageScripts, executableScripts, mappedChecks: mappedChecks.filter(matches) }
}
