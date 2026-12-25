import { execFileSync } from 'node:child_process'
import { appendFileSync, copyFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { userInfo } from 'node:os'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createInstanceLayout, assertWritableTarget, captureProcessIdentity, isIdentityAlive, listInstances,
  removeInstanceRecord, saveInstance, withInstanceLock, writeAtomicJson } from './registry.mjs'
import { DevCliError, EXIT_CONFLICT, EXIT_ENV_NOT_READY, EXIT_GUARDRAIL, EXIT_UNKNOWN_TIMEOUT } from './protocol.mjs'
import { buildCleanBaseEnv, buildProviderModeEnv, prepareElectronRuntimeRoot, readRuntimeSnapshot, unsupportedProxyKeys } from './runtime-env.mjs'
import { seedLockedInstance } from './seed.mjs'
import { resolveWritableTarget } from './db.mjs'
import { connectCdp, cdpDeadline, freePort, observerPath, observerPaths, readObserverLogs, rendererEvaluator, waitForTarget } from './observer.mjs'
import { prepareFaultBootstrap } from './fault.mjs'
import { assertRestartSafe, daemonCrash, daemonStatus, identityState, INSTANCE_ENV, killInstanceTarget, launchTimeout, liveDaemon,
  managedInstance, processIdentity, scanInstance, spawnInstance, stopInstanceProcesses } from './daemon.mjs'

/** @typedef {import('./daemon.mjs').Managed & {faultHarness?: boolean, observerGeneration?: number, rendererCrashTimeOrigin?: number, config: AppOptions}} AppRecord */
/** @typedef {import('./daemon.mjs').LaunchOptions & {visible?: boolean, disableGpu?: boolean, faultHarness?: boolean, noObserver?: boolean, seed?: string}} AppOptions */
/** @typedef {import('./daemon.mjs').Target} Target */
/** @typedef {{id: string, transport?: string, health?: {transport?: string}, [key: string]: unknown}} Descriptor */

const STAGED_KEY_SHELL = '.scry-dev-credentials.sh'

export const stagedProviders = Object.freeze({
  codex: { binaries: ['codex'], policy: 'copy_auth', files: ['.codex/auth.json', '.codex/config.toml'] },
  claude: { binaries: ['claude'], policy: 'api_key_only', files: [] },
  qoder: { binaries: ['qodercli', 'qoder'], policy: 'copy_auth', files: ['.qoder/oauth_creds.json'] },
  opencode: { binaries: ['opencode'], policy: 'copy_auth', files: ['.local/share/opencode/auth.json'] },
  pi: { binaries: ['pi'], policy: 'copy_auth', files: ['.pi/agent/auth.json', '.pi/agent/settings.json', '.pi/agent/models.json'] },
  antigravity: { binaries: ['agy', 'antigravity'], policy: 'unsupported', files: [] }
})

/** @param {string|string[]} [value] */
const providerList = value => (Array.isArray(value) ? value : value?.split(',') ?? []).map(item => item.trim()).filter(Boolean)

/** @param {string} homeDir @param {string} instanceRoot */
function canonicalStagedHome(homeDir, instanceRoot) {
  const home = join(realpathSync(instanceRoot), 'home')
  if (!lstatSync(homeDir, { throwIfNoEntry: false })?.isDirectory() || realpathSync(homeDir) !== home) {
    throw new DevCliError('Staged HOME must belong to the instance', { code: 'staged_home_not_isolated', exitCode: EXIT_GUARDRAIL })
  }
  return home
}

/** @param {string} home @param {string} file @param {'copy'|'cleanup'} mode */
function stagedAuthPath(home, file, mode) {
  const path = join(home, file)
  const parts = file.split('/')
  const leaf = parts.pop()
  const unsafe = () => {
    if (mode === 'cleanup') return undefined
    throw new DevCliError('Unsafe staged auth path', { code: 'unsafe_staged_auth_path', exitCode: EXIT_GUARDRAIL, details: { path } })
  }
  if (isAbsolute(file) || [leaf, ...parts].some(part => !part || part === '.' || part === '..')) return unsafe()
  let parent = home
  for (const part of parts) {
    parent = join(parent, part)
    const entry = lstatSync(parent, { throwIfNoEntry: false })
    if (!entry) break
    if (!entry.isDirectory() || realpathSync(parent) !== parent) return unsafe()
  }
  const existing = lstatSync(path, { throwIfNoEntry: false })
  if (existing && (!existing.isFile() || (mode === 'copy' && existing.nlink !== 1))) return unsafe()
  assertWritableTarget(path)
  return path
}

/** @param {{homeDir: string, instanceRoot: string, only?: string|string[], disable?: string|string[], copyAuth?: boolean, sourceEnv?: NodeJS.ProcessEnv}} options */
export function stageProviderHome({ homeDir, instanceRoot, only, disable, copyAuth = false, sourceEnv = process.env }) {
  const home = canonicalStagedHome(homeDir, instanceRoot)
  const explicit = providerList(only)
  const disabled = new Set(providerList(disable))
  const sourceHome = userInfo().homedir
  const sourceRoots = new Map([
    ['.codex', sourceEnv.CODEX_HOME], ['.qoder', sourceEnv.QODER_CONFIG_DIR || (sourceEnv.QODER_CLI_HOME ? join(sourceEnv.QODER_CLI_HOME, '.qoder') : undefined)],
    ['.local/share', sourceEnv.XDG_DATA_HOME], ['.pi/agent', sourceEnv.PI_CODING_AGENT_DIR]
  ])
  const copied = []
  for (const [id, capability] of Object.entries(stagedProviders)) {
    if (disabled.has(id) || (explicit.length && !explicit.includes(id))) continue
    if (capability.policy === 'unsupported' || (capability.policy === 'api_key_only' && (!copyAuth || !sourceEnv.ANTHROPIC_API_KEY))) {
      if (explicit.includes(id)) throw new DevCliError(`${id} cannot use this staged login; use --home real or an explicitly enabled API key`, {
        code: 'staged_home_unsupported_for_keychain', exitCode: EXIT_GUARDRAIL, details: { provider: id }
      })
      disabled.add(id)
      continue
    }
    if (!copyAuth) continue
    for (const file of capability.files) {
      const prefix = [...sourceRoots.keys()].find(key => file.startsWith(`${key}/`))
      const sourceRoot = prefix && sourceRoots.get(prefix)
      const source = sourceRoot && prefix ? join(sourceRoot, relative(prefix, file)) : join(sourceHome, file)
      if (!lstatSync(source, { throwIfNoEntry: false })?.isFile()) continue
      const destination = stagedAuthPath(home, file, 'copy')
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 })
      copyFileSync(source, destination)
      chmodSync(destination, 0o600)
      copied.push(file)
    }
  }
  let shell
  if (copyAuth && sourceEnv.ANTHROPIC_API_KEY && !disabled.has('claude') && (!explicit.length || explicit.includes('claude'))) {
    shell = stagedAuthPath(home, STAGED_KEY_SHELL, 'copy')
    // The supervisor forwards SHELL, not API keys. Only the isolated login shell reads this private copy.
    const key = sourceEnv.ANTHROPIC_API_KEY.replaceAll("'", "'\"'\"'")
    const tmp = `${shell}.${randomUUID()}`
    try {
      writeFileSync(tmp, `#!/bin/sh\nexport ANTHROPIC_API_KEY='${key}'\nexec /bin/sh "$@"\n`, { mode: 0o700, flag: 'wx' })
      renameSync(tmp, shell)
    } finally { rmSync(tmp, { force: true }) }
    copied.push(STAGED_KEY_SHELL)
  } else {
    const keyShell = stagedAuthPath(home, STAGED_KEY_SHELL, 'cleanup')
    if (keyShell) rmSync(keyShell, { force: true })
  }
  return { disabled: [...disabled], copied, shell }
}

/** @param {Pick<import('./daemon.mjs').Managed, 'homeMode'|'homeDir'|'root'>} record */
export function removeStagedAuth(record) {
  if (record.homeMode !== 'staged') return
  const home = canonicalStagedHome(record.homeDir, record.root)
  for (const file of [STAGED_KEY_SHELL, ...Object.values(stagedProviders).flatMap(provider => provider.files)]) {
    const destination = stagedAuthPath(home, file, 'cleanup')
    if (destination) rmSync(destination, { force: true })
  }
}

/** @param {import('./daemon.mjs').Managed} record @param {AppOptions} config */
export function instanceEnvironment(record, config) {
  const strippedProxies = unsupportedProxyKeys(process.env)
  if (strippedProxies.length) {
    assertWritableTarget(record.appLog)
    appendFileSync(record.appLog, `[scry-dev] Stripped unsupported proxy variables: ${strippedProxies.join(', ')}\n`, { mode: 0o600 })
  }
  const env = buildCleanBaseEnv()
  // No enclosing Scry instance may supply runtime switches, credentials or global state paths.
  for (const key of Object.keys(env)) if (key.startsWith('SCRY_') || key.startsWith('ELECTRON_') || key.startsWith('GIT_')) delete env[key]
  if (config.copyAuth && (record.homeMode !== 'staged' || record.providerMode !== 'real')) {
    throw new DevCliError('--copy-auth requires --provider real --home staged', { code: 'copy_auth_requires_staged_real' })
  }
  const staged = record.homeMode === 'staged' && record.providerMode === 'real'
    ? stageProviderHome({ homeDir: record.homeDir, instanceRoot: record.root, only: config.only, disable: config.disable, copyAuth: config.copyAuth }) : undefined
  if (record.homeMode !== 'real') {
    for (const key of Object.keys(env)) if (/^(XDG_(CONFIG|DATA|CACHE|STATE)_HOME$|ANTHROPIC_|OPENAI_|AZURE_OPENAI_|QODER_|CODEX_|CLAUDE_|OPENCODE_|PI_|GEMINI_|GOOGLE_API_KEY$|GOOGLE_APPLICATION_CREDENTIALS$|AGY_)/.test(key)) delete env[key]
    for (const key of ['ZDOTDIR', 'BASH_ENV', 'ENV', 'SSH_AUTH_SOCK', 'AWS_PROFILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONFIG_FILE']) delete env[key]
    Object.assign(env, {
      HOME: record.homeDir, XDG_CONFIG_HOME: join(record.homeDir, '.config'), XDG_DATA_HOME: join(record.homeDir, '.local/share'),
      XDG_CACHE_HOME: join(record.homeDir, '.cache'), XDG_STATE_HOME: join(record.homeDir, '.local/state'),
      PI_CODING_AGENT_DIR: join(record.homeDir, '.pi/agent')
    })
    if (staged?.shell) env.SHELL = staged.shell
  } else env.HOME = record.homeDir
  const label = `com.scry.dev.${record.id.toLowerCase()}`
  return { ...env, ...buildProviderModeEnv({ providerMode: record.providerMode, smokeSet: config.smokeSet, only: config.only, disable: staged?.disabled ?? config.disable, instancePaths: record }),
    [INSTANCE_ENV]: record.root, SCRY_TEST_APP: '1', SCRY_DAEMON_CREDENTIAL_PLAINTEXT: '1',
    SCRY_TEST_LOGIN_START_DIR: join(record.root, 'login-start'), SCRY_TEST_LOGIN_START_LABEL: label,
    SCRY_TEST_LOGIN_START_UNIT: `${label}.service`, SCRY_REMOTE_HOST: config.remoteHost ? '1' : '0', SCRY_REMOTE_RELAY_ENABLED: '0', SCRY_REMOTE_LAN: '0',
    ...(config.visible ? { SCRY_TEST_APP_VISIBLE: '1' } : {}) }
}

/** @param {import('./daemon.mjs').Managed} record */
export function initializeWorkspace(record) {
  if (record.isolation.workspace !== 'isolated') return
  const env = Object.fromEntries(Object.entries(buildCleanBaseEnv()).filter(([key]) => !key.startsWith('GIT_')))
  execFileSync('git', ['init', '--quiet', '--template='], { cwd: record.workspace, env, timeout: 10_000 })
}

/** @param {Target} target */
const appRecord = target => /** @type {AppRecord} */ (managedInstance(target, 'app'))

/** @param {AppRecord} record */
function resultPaths(record) {
  return { root: record.root, userDataDir: record.userDataDir, daemonStateDir: record.daemonStateDir, localSocket: record.localSocket,
    homeDir: record.homeDir, workspace: record.workspace, appLog: record.appLog, daemonLog: record.daemonLog, observer: observerPaths(record.root) }
}

/** @param {AppRecord} record @param {Awaited<ReturnType<typeof prepareElectronRuntimeRoot>>} runtime */
async function launchApp(record, runtime) {
  const { repoRoot, config } = record
  const timeout = launchTimeout(config)
  const { buildId, runtimeRoot, electronExecutable, appVersion } = runtime
  const cdpPort = await freePort()
  const env = instanceEnvironment(record, config)
  const entry = config.faultHarness ? prepareFaultBootstrap({ instanceRoot: record.root, runtimeRoot, appVersion }) : runtimeRoot
  const app = await spawnInstance(electronExecutable, [entry, `--remote-debugging-port=${cdpPort}`, '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${record.userDataDir}`, ...(config.disableGpu ? ['--disable-gpu'] : [])], { cwd: runtimeRoot, env, log: record.appLog })
  record = saveInstance(repoRoot, { ...record, app, cdpPort, buildId, runtimeRoot, appVersion })
  const deadline = Date.now() + timeout
  const { page } = await waitForTarget(cdpPort, undefined, timeout)
  const cdp = connectCdp(page.webSocketDebuggerUrl)
  try {
    const evaluate = rendererEvaluator(cdp)
    let ready = false
    let lastFailure
    while (Date.now() < deadline && isIdentityAlive(app)) {
      try {
        ready = await cdpDeadline(evaluate('window.scry?.activeRuns().then(Array.isArray)'), 2500)
      } catch (error) { lastFailure = error }
      if (ready) break
      await delay(100)
    }
    if (!ready) throw new DevCliError('Electron preload or daemon never became ready', { code: 'app_not_ready', exitCode: EXIT_UNKNOWN_TIMEOUT, details: { appLog: record.appLog, reason: String(lastFailure) } })
    const descriptors = /** @type {Descriptor[]} */ (await cdpDeadline(evaluate('window.scry.providerDescriptors()'), 5000))
    if (!Array.isArray(descriptors)) throw new Error('App did not return provider descriptors')
    const providers = descriptors.map(descriptor => ({ ...descriptor, fixture: [descriptor.transport, descriptor.health?.transport].some(transport => transport === 'packaged smoke fixture') }))
    const anyFixture = providers.some(provider => provider.fixture)
    const expected = config.smokeSet === 'default' ? ['codex'] : config.smokeSet === 'conversations' ? ['claude', 'codex', 'pi'] : ['claude', 'codex', 'opencode', 'pi', 'qoder']
    if (record.providerMode === 'smoke' ? JSON.stringify(providers.filter(p => p.fixture).map(p => p.id).sort()) !== JSON.stringify(expected) : anyFixture) {
      throw new DevCliError('Provider descriptors do not match the requested mode', { code: 'provider_mode_mismatch', exitCode: EXIT_GUARDRAIL, details: { requestedMode: record.providerMode, providers } })
    }
    if (record.providerMode === 'none') {
      const disabled = await cdpDeadline(evaluate(`Promise.all(${JSON.stringify(Object.keys(stagedProviders))}.map(providerId => window.scry.runControls({providerId, cwd:${JSON.stringify(record.workspace)}})))`), 5000)
      if (!Array.isArray(disabled) || disabled.some(result => result?.state !== 'unsupported')) {
        throw new DevCliError('Disabled Providers still report run controls', { code: 'provider_mode_mismatch', exitCode: EXIT_GUARDRAIL, details: { disabled } })
      }
    }
    const deviations = ['plaintext_daemon_credential', 'preseeded_projects_json', ...(config.disableGpu ? ['gpu_disabled'] : []),
      ...(record.isolation.providerMayWriteRealHome ? ['provider_may_write_real_home'] : []), ...(config.faultHarness ? ['fault_harness'] : []),
      ...(config.copyAuth ? ['staged_auth_copy'] : [])]
    const observerGeneration = record.generation + 1
    let observer
    if (!config.noObserver) {
      observer = await spawnInstance(process.execPath, [observerPath, '--port', String(cdpPort), '--out-dir', record.observerDir,
        '--generation', String(observerGeneration)], { cwd: repoRoot, env: { ...buildCleanBaseEnv(), [INSTANCE_ENV]: record.root }, log: record.appLog })
      record = saveInstance(repoRoot, { ...record, observer })
      const attachDeadline = Date.now() + Math.min(timeout, 6000)
      while (Date.now() < attachDeadline && isIdentityAlive(observer)) {
        if (readObserverLogs(record.observerDir, { kind: 'lifecycle', tail: 10 }).some(row => row.generation === observerGeneration && row.event === 'attached')) break
        await delay(50)
      }
      if (!readObserverLogs(record.observerDir, { kind: 'lifecycle', tail: 10 }).some(row => row.generation === observerGeneration && row.event === 'attached')) {
        throw new DevCliError('Observer did not attach to the renderer', { code: 'observer_not_ready', exitCode: EXIT_ENV_NOT_READY })
      }
    }
    const { daemonInfo, daemon, supervisor, holder } = await daemonStatus({ repoRoot, id: record.id })
    const confirmed = liveDaemon(record)
    if (!daemonInfo || !daemon || !supervisor || !isIdentityAlive(app) ||
        confirmed.daemon?.identityKey !== daemon.identityKey || confirmed.supervisor?.identityKey !== supervisor.identityKey) {
      throw new DevCliError('App daemon and supervisor could not be verified at readiness', {
        code: 'daemon_holder_unverified', exitCode: EXIT_GUARDRAIL, details: { holder }
      })
    }
    return saveInstance(repoRoot, { ...record, observer, observerGeneration, daemon, supervisor, state: 'ready', owner: undefined, rendererCrashTimeOrigin: undefined,
      requestedMode: record.providerMode, effectiveMode: record.providerMode, providers, deviations, paths: resultPaths(record),
      observerCoverage: config.noObserver ? 'current_connection_only' : 'continuous_with_gaps' })
  } finally { cdp.close() }
}

/** @param {AppOptions & {repoRoot: string}} options */
export async function appStart({ repoRoot, ...config }) {
  const providerMode = config.providerMode ?? config.provider ?? 'real'
  const homeMode = config.homeMode ?? config.home ?? (providerMode === 'real' ? 'real' : 'empty')
  if (config.seed && config.workspace) throw new DevCliError('--seed requires the generated, isolated workspace', {
    code: 'seed_requires_isolated_workspace', exitCode: EXIT_GUARDRAIL
  })
  const layout = createInstanceLayout({ repoRoot, kind: 'app', alias: config.alias ?? config.name, workspace: config.workspace, providerMode, homeMode })
  const record = /** @type {AppRecord} */ ({ ...layout, config, faultHarness: config.faultHarness ?? false, appLog: join(layout.root, 'app.log'),
    daemonLog: join(layout.userDataDir, 'logs', 'daemon.log'), owner: captureProcessIdentity(process.pid) })
  let runtime
  try {
    runtime = await prepareElectronRuntimeRoot(repoRoot, { autoBuild: !config.noAutoFix, autoAbi: !config.noAutoFix })
    saveInstance(repoRoot, record)
  } catch (error) {
    rmSync(layout.root, { recursive: true, force: true })
    throw error
  }
  return withInstanceLock(repoRoot, record.id, async () => {
    try {
      if (config.seed !== 'git-workspace') initializeWorkspace(record)
      if (config.seed) seedLockedInstance(resolveWritableTarget({ repoRoot, id: record.id }), { preset: config.seed }, true)
      else writeAtomicJson(join(record.userDataDir, 'projects.json'), [{ cwd: record.workspace, lastOpenedAt: Date.now() }])
      writeAtomicJson(join(record.userDataDir, 'recent-folders.json'), [record.workspace])
      return await launchApp(appRecord({ repoRoot, id: record.id }), runtime)
    } catch (error) {
      const latest = appRecord({ repoRoot, id: record.id })
      const cleanup = await stopInstanceProcesses(latest)
      if (cleanup.status === 'stopped') {
        rmSync(record.root, { recursive: true, force: true })
        removeInstanceRecord(repoRoot, record.id)
      } else saveInstance(repoRoot, { ...latest, state: 'stopping', owner: undefined })
      throw error
    }
  })
}

/** @param {Target} target */
export function appStatus(target) {
  const record = appRecord(target)
  const { daemon, supervisor, holder } = liveDaemon(record)
  return { ...record, paths: resultPaths(record), daemon: daemon ?? record.daemon, supervisor: supervisor ?? record.supervisor,
    liveness: { app: record.app ? identityState(record.app) : 'absent', observer: record.observer ? identityState(record.observer) : 'absent',
      daemon: daemon ? 'alive' : holder.verdict, supervisor: supervisor ? 'alive' : record.supervisor ? identityState(record.supervisor) : 'absent' } }
}

/** @param {{repoRoot: string}} options */
export function appList({ repoRoot }) {
  return listInstances(repoRoot).filter(record => record.kind === 'app').map(({ id }) => appStatus({ repoRoot, id }))
}

/** Resume the exact build while the offline coordinator still holds the instance lock. @param {import('./daemon.mjs').Managed} record */
export async function resumeOfflineApp(record) {
  const { repoRoot } = record
  const runtime = readRuntimeSnapshot(record)
  const starting = saveInstance(repoRoot, { ...appRecord(record), state: 'starting', app: undefined, observer: undefined,
    daemon: undefined, supervisor: undefined, descendants: undefined })
  try { return await launchApp(starting, runtime) } catch (error) {
    const latest = appRecord(record)
    const cleanup = await stopInstanceProcesses(latest)
    saveInstance(repoRoot, { ...latest, state: cleanup.status === 'stopped' ? 'stopped' : 'stopping' })
    throw error
  }
}

/** @param {Target & {interruptRuns?: boolean, withDaemon?: boolean}} target */
export async function appRestart({ repoRoot, id, interruptRuns = false, withDaemon = false }) {
  const initial = appRecord({ repoRoot, id })
  return withInstanceLock(repoRoot, initial.id, async () => {
    const record = appRecord({ repoRoot, id: initial.id })
    await assertRestartSafe(record, interruptRuns)
    const runtime = await prepareElectronRuntimeRoot(repoRoot, { autoBuild: !record.config.noAutoFix, autoAbi: !record.config.noAutoFix })
    const confirmed = await assertRestartSafe(record, interruptRuns)
    const preserveDaemon = Boolean(confirmed.daemon && runtime.buildId === record.buildId && runtime.runtimeRoot === record.runtimeRoot && !withDaemon)
    const stopped = await stopInstanceProcesses(record, { appOnly: preserveDaemon })
    if (stopped.status !== 'stopped') return { id: record.id, ...stopped }
    const starting = saveInstance(repoRoot, { ...record, state: 'starting', app: undefined, observer: undefined, descendants: undefined,
      daemon: preserveDaemon ? confirmed.daemon : undefined, supervisor: preserveDaemon ? confirmed.supervisor : undefined, owner: captureProcessIdentity(process.pid) })
    try { return await launchApp(starting, runtime) } catch (error) {
      const latest = appRecord({ repoRoot, id: record.id })
      const cleanup = await stopInstanceProcesses(latest, { appOnly: preserveDaemon })
      saveInstance(repoRoot, { ...latest, state: cleanup.status === 'stopped' && !preserveDaemon ? 'stopped' : 'app-crashed', owner: undefined })
      throw error
    }
  })
}

/** @param {Target & {target?: 'app'|'daemon'|'renderer'}} options */
export async function appCrash({ repoRoot, id, target = 'app' }) {
  const initial = appRecord({ repoRoot, id })
  if (target === 'daemon') return daemonCrash({ repoRoot, id: initial.id })
  return withInstanceLock(repoRoot, initial.id, async () => {
    const record = appRecord({ repoRoot, id: initial.id })
    if (target === 'app') {
      if (record.app) record.descendants = processIdentity.descendants(processIdentity.listProcesses(), record.app.pid)
      const crash = killInstanceTarget(record, record.app)
      return { ...saveInstance(repoRoot, { ...record, state: 'app-crashed' }), crash }
    }
    if (target !== 'renderer' || !record.cdpPort || !record.app || !isIdentityAlive(record.app)) {
      throw new DevCliError('Renderer crash target is not verified alive', { code: 'crash_target_unverified', exitCode: EXIT_CONFLICT })
    }
    const { page } = await waitForTarget(record.cdpPort, undefined, 3000)
    const cdp = connectCdp(page.webSocketDebuggerUrl)
    let rendererCrashTimeOrigin
    try {
      rendererCrashTimeOrigin = await cdpDeadline(rendererEvaluator(cdp)('performance.timeOrigin'), 3000)
      if (typeof rendererCrashTimeOrigin !== 'number' || !Number.isFinite(rendererCrashTimeOrigin)) {
        throw new DevCliError('Renderer document could not be verified', { code: 'crash_target_unverified', exitCode: EXIT_CONFLICT })
      }
      await cdpDeadline(cdp.send('Inspector.enable'), 3000)
      const crashed = new Promise(resolve => cdp.on(event => { if (event.method === 'Inspector.targetCrashed') resolve(true) }))
      const verdict = await cdpDeadline(Promise.race([crashed, cdp.send('Page.crash').then(() => crashed)]), 5000)
      if (!verdict) throw new DevCliError('Renderer crash was not confirmed', { code: 'renderer_crash_unverified', exitCode: EXIT_UNKNOWN_TIMEOUT })
    } finally { cdp.close() }
    return saveInstance(repoRoot, { ...record, state: 'renderer-crashed', rendererCrashTimeOrigin })
  })
}

/** @param {{repoRoot: string, id?: string, all?: boolean, keepData?: boolean, keepAuth?: boolean}} options */
export async function appStop({ repoRoot, id, all = false, keepData = false, keepAuth = false }) {
  if (all) {
    const items = []
    for (const record of appList({ repoRoot })) items.push(await appStop({ repoRoot, id: record.id, keepData, keepAuth }))
    return { status: items.some(item => item.status === 'unverified') ? 'unverified' : 'stopped', items }
  }
  if (!id) throw new DevCliError('An instance or --all is required', { code: 'instance_required' })
  const initial = appRecord({ repoRoot, id })
  return withInstanceLock(repoRoot, initial.id, async () => {
    const record = saveInstance(repoRoot, { ...appRecord({ repoRoot, id: initial.id }), state: 'stopping' })
    const cleanup = await stopInstanceProcesses(record)
    if (cleanup.status !== 'stopped') return { id: record.id, ...cleanup }
    if (keepData && !keepAuth) removeStagedAuth(record)
    const final = saveInstance(repoRoot, { ...record, state: keepData ? 'stopped' : 'destroyed', owner: undefined })
    if (!keepData) {
      rmSync(record.root, { recursive: true, force: true })
      removeInstanceRecord(repoRoot, record.id)
    }
    return { ...final, cleanup }
  })
}

/** @param {Target} target */
export function appRemove({ repoRoot, id }) {
  const initial = appRecord({ repoRoot, id })
  return withInstanceLock(repoRoot, initial.id, () => {
    const record = appRecord({ repoRoot, id: initial.id })
    const scan = scanInstance(record)
    if (record.state !== 'stopped' || scan.scan !== 'available' || scan.identities.some(identity => identityState(identity) !== 'dead')) {
      throw new DevCliError('Only a verified stopped App can be removed', { code: 'instance_not_stopped', exitCode: EXIT_CONFLICT })
    }
    rmSync(record.root, { recursive: true, force: true })
    removeInstanceRecord(repoRoot, record.id)
    return { id: record.id, state: 'destroyed' }
  })
}

/** @param {Target & {source?: 'app'|'daemon'|'both', tail?: number, grep?: string}} options */
export function appLogs({ repoRoot, id, source = 'both', tail = 100, grep }) {
  if (!['app', 'daemon', 'both'].includes(source) || !Number.isSafeInteger(tail) || tail < 0) throw new DevCliError('Invalid log options', { code: 'invalid_log_options' })
  const { appLog, daemonLog } = managedInstance({ repoRoot, id })
  const pattern = grep === undefined ? undefined : new RegExp(grep)
  /** @param {string} path */
  const read = path => ({ path, available: existsSync(path), lines: tail && existsSync(path) ? readFileSync(path, 'utf8').trimEnd().split('\n').filter(line => !pattern || pattern.test(line)).slice(-tail) : [] })
  return { ...(source !== 'daemon' ? { app: read(appLog) } : {}), ...(source !== 'app' ? { daemon: read(daemonLog) } : {}) }
}
