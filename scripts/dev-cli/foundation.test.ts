import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync
} from 'node:fs'
import { once } from 'node:events'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PROVIDER_IDS } from '../../src/shared/provider'
import { daemonStart } from './daemon.mjs'
import { runDoctor } from './doctor.mjs'
import * as abi from './abi.mjs'
import { performanceBuildId } from '../../src/main/performance-build-id'
import {
  DevCliError, EXIT_AWAITING_INPUT, EXIT_CONFLICT, EXIT_ENV_NOT_READY, EXIT_ERROR, EXIT_GUARDRAIL, EXIT_NOT_FOUND,
  EXIT_OK, EXIT_UNKNOWN_TIMEOUT, errorEnvelope, okEnvelope, resolveCallerPath, resolveRepoRoot, writeOutput, writeStreamFrame
} from './protocol.mjs'
import {
  INSTANCE_STATES, INSTANCE_TMP_BASE, REGISTRY_BASE, SOCKET_MAX_BYTES, assertWritableTarget, captureProcessIdentity,
  createInstanceLayout, isIdentityAlive, isInstanceState, isRealUserDataPath, listInstances, loadInstance, registryDir,
  removeInstanceRecord, repoHash, saveInstance, stopVerifiedTree, withFileLock, withInstanceLock
} from './registry.mjs'
import {
  buildNativeRebuildEnv, ensureElectronRuntimeDeps, probeAllAbis, probeNodePty, probeSqlite, RUNTIME_CACHE, switchMainRepoAbi
} from './abi.mjs'
import {
  buildCleanBaseEnv, buildProviderModeEnv, checkBuildState, computeSourceBuildId, ensureFreshBuild,
  prepareElectronRuntimeRoot, readRuntimeSnapshot, REQUIRED_BUILD_OUTPUTS, validateRuntimeSnapshot
} from './runtime-env.mjs'

const repo = resolveRepoRoot()
const cleanup = new Set<string>()
function temporary() {
  const root = realpathSync(mkdtempSync('/tmp/scry-dev-foundation-test-'))
  cleanup.add(root)
  return root
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const path of cleanup) rmSync(path, { force: true, recursive: true })
  cleanup.clear()
})

function write(path: string, contents: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}

function buildFixture() {
  const root = temporary()
  const manifest = { name: 'build-fixture', version: '1.2.3', type: 'module', scripts: { build: 'node build.mjs' } }
  write(join(root, 'package.json'), JSON.stringify(manifest))
  write(join(root, 'package-lock.json'), '{}')
  write(join(root, 'electron.vite.config.ts'), '')
  write(join(root, 'resources/pi-bridge/pi-bridge.mjs'), 'original resource')
  write(join(root, 'src/z.ts'), 'export const z = 1\n')
  write(join(root, 'src/a/main.ts'), 'export const a = 2\n')
  write(join(root, 'build.mjs'), `
    import { mkdirSync, writeFileSync } from 'node:fs'
    import { dirname } from 'node:path'
    if (!process.versions.node.startsWith('22.') || process.env.SCRY_DAEMON_SMOKE_PROVIDER) process.exit(17)
    for (const file of ${JSON.stringify(REQUIRED_BUILD_OUTPUTS)}) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, file.endsWith('/daemon.js') ? "console.error('fixture: daemon exited before socket'); process.exitCode = 13" : ${JSON.stringify("import { createRequire } from 'node:module'\nconst require = createRequire(import.meta.url)\nconst db = new (require('better-sqlite3'))(':memory:')\nconsole.log(JSON.stringify({ value: db.prepare('SELECT 1 AS value').get().value, path: Object.keys(require.cache).find(p => p.endsWith('.node')) }))\ndb.close()\n")})
    }
  `)
  return root
}

function makeLayout(repoRoot: string, options: Partial<Parameters<typeof createInstanceLayout>[0]> = {}) {
  cleanup.add(registryDir(repoRoot))
  const layout = createInstanceLayout({ repoRoot, kind: 'app', ...options })
  cleanup.add(layout.root)
  return layout
}

const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')

describe('CLI protocol', () => {
  it('uses stable exit codes and retains structured error and proof information', () => {
    expect([EXIT_OK, EXIT_ERROR, EXIT_NOT_FOUND, EXIT_ENV_NOT_READY, EXIT_GUARDRAIL, EXIT_CONFLICT, EXIT_AWAITING_INPUT, EXIT_UNKNOWN_TIMEOUT])
      .toEqual([0, 1, 2, 3, 4, 5, 6, 8])
    const steps = [{ action: 'read', proofChannel: 'fs' }]
    expect(okEnvelope({ command: 'test', data: 0, steps, meta: { repoRoot: repo } })).toEqual({
      ok: true, command: 'test', data: 0, steps, meta: { repoRoot: repo, deviations: [], warnings: [] }
    })
    const error = new DevCliError('not ready', { code: 'not_ready', exitCode: 3, retryable: true, hint: 'build', details: { file: 'out' } })
    const envelope = errorEnvelope({ command: 'test', error, steps })
    expect(envelope).toMatchObject({ ok: false, steps, error: { code: 'not_ready', message: 'not ready', exitCode: 3,
      retryable: true, hint: 'build', details: { file: 'out' } } })
    expect(errorEnvelope({ command: 'test', error: new Error('unexpected') }).error).toMatchObject({ code: 'unexpected_error', exitCode: 1 })
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    writeOutput(envelope, { json: true })
    writeOutput(envelope)
    for (const type of ['started', 'event', 'warning', 'result', 'error'] as const) writeStreamFrame(type, { marker: type })
    expect(stdout.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      envelope, ...['started', 'event', 'warning', 'result', 'error'].map(type => ({ type, payload: { marker: type } }))
    ])
    expect(stderr.mock.calls[0][0]).toContain('Hint: build')
  })

  it('finds the repository through chained wrapper links without changing caller cwd', () => {
    const cwd = temporary()
    symlinkSync(join(repo, 'bin/scry-dev'), join(cwd, 'real'))
    symlinkSync('real', join(cwd, 'linked'))
    const env = { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, ELECTRON_RUN_AS_NODE: undefined }
    const output = execFileSync(join(cwd, 'linked'), ['--json', '--help'], { cwd, env, encoding: 'utf8' })
    expect(JSON.parse(output)).toMatchObject({ ok: true, command: 'help', meta: { repoRoot: repo } })
    expect(resolveCallerPath('./notes/a', cwd)).toBe(join(cwd, 'notes/a'))
  })
})

describe('doctor ABI selection', () => {
  it.each([
    ['node', true, false], ['electron', false, true], ['all', true, true], ['both', true, true]
  ] as const)('probes only selected runtimes for --abi %s', async (abiTarget, node, electron) => {
    const root = buildFixture()
    const probe = { status: 'ready', abi: 'fixture', bindingPath: '/fixture.node', error: null } as const
    const sqlite = vi.spyOn(abi, 'probeSqlite').mockReturnValue(probe)
    const pty = vi.spyOn(abi, 'probeNodePty').mockReturnValue(probe)
    const cache = vi.spyOn(abi, 'ensureElectronRuntimeDeps').mockResolvedValue('/fixture-cache')
    const result = await runDoctor({ repoRoot: root, abiTarget })
    expect(result.nodeSqlite.status).toBe(node ? 'ready' : 'skipped')
    const runtimes = [...(node ? [process.execPath] : []), ...(electron ? [abi.electronExecutable(root)] : [])]
    expect(sqlite.mock.calls.map(([runtime]) => runtime)).toEqual(runtimes)
    expect(pty.mock.calls.map(([runtime]) => runtime)).toEqual(runtimes)
    expect(cache).toHaveBeenCalledTimes(electron ? 1 : 0)
    expect(Object.keys(result.abis)).toEqual(['target', ...(node ? ['node'] : []), ...(electron ? ['electron', 'isolatedElectron'] : [])])
  })
})

describe('registry and isolation', () => {
  it('uses a separate private registry base for each OS UID', () => {
    const root = temporary()
    const actualUid = process.getuid?.() ?? 'u'
    expect(REGISTRY_BASE).toBe(`/tmp/scry-dev-reg-${actualUid}`)
    saveInstance(root, makeLayout(root))
    expect(statSync(REGISTRY_BASE).mode & 0o777).toBe(0o700)
    expect(statSync(REGISTRY_BASE).uid).toBe(actualUid)
    const uid = Number(actualUid) + 100_000
    const result = execFileSync(process.execPath, ['--input-type=module', '-e', `
      process.getuid = () => ${uid}
      const { REGISTRY_BASE, registryDir } = await import(${JSON.stringify(new URL('./registry.mjs', import.meta.url).href)})
      console.log(JSON.stringify([REGISTRY_BASE, registryDir(${JSON.stringify(root)})]))
    `], { encoding: 'utf8' })
    expect(JSON.parse(result)).toEqual([`/tmp/scry-dev-reg-${uid}`, `/tmp/scry-dev-reg-${uid}/${repoHash(root)}`])
    expect(registryDir(root)).not.toBe(JSON.parse(result)[1])
  })
  it('gives equal aliases in different worktrees separate physical roots and records', () => {
    const a = temporary()
    const b = temporary()
    const first = makeLayout(a, { alias: 'same', homeMode: 'empty', providerMode: 'smoke' })
    const second = makeLayout(b, { alias: 'same', homeMode: 'staged' })
    expect(repoHash(a)).not.toBe(repoHash(b))
    expect(first.root).not.toBe(second.root)
    for (const item of [first, second]) {
      expect(dirname(item.root)).toBe(realpathSync(INSTANCE_TMP_BASE))
      expect(realpathSync(item.root)).toBe(item.root)
      expect(item.workspaceDir).toBe(join(item.homeDir, 'workspace'))
      expect(statSync(item.workspaceDir).isDirectory()).toBe(true)
      expect(item.isolation).toEqual({ home: 'isolated', workspace: 'isolated', userData: 'isolated', workspaceInsideHome: true, providerMayWriteRealHome: false })
      for (const path of [item.localSocket, item.enrollSocket]) {
        expect(realpathSync(dirname(path))).toBe(dirname(path))
        expect(Buffer.byteLength(path)).toBeLessThan(SOCKET_MAX_BYTES)
      }
      const registered = saveInstance(item.repoRoot, item)
      expect(loadInstance(item.repoRoot, item.alias).id).toBe(item.id)
      expect(loadInstance(item.repoRoot, item.id)).toEqual(registered)
      expect(statSync(join(registryDir(item.repoRoot), `${item.id}.json`)).mode & 0o777).toBe(0o600)
    }
  })

  it('computes isolation for a symlinked external workspace and real HOME', () => {
    const root = temporary()
    const ws = temporary()
    symlinkSync(ws, join(root, 'workspace-link'))
    const item = makeLayout(root, { workspace: join(root, 'workspace-link') })
    expect(item.workspaceDir).toBe(ws)
    expect(item.isolation).toMatchObject({ workspace: 'external', home: 'real', workspaceInsideHome: false, providerMayWriteRealHome: true })
    const internal = makeLayout(root, { providerMode: 'none' })
    expect(internal.workspaceDir).toBe(join(internal.root, 'ws'))
    expect(internal.isolation.providerMayWriteRealHome).toBe(false)
  })

  it('rejects target-real writes and canonical paths that intersect production data', () => {
    const home = temporary()
    const production = join(home, 'Library', 'Application Support', 'Scry')
    mkdirSync(production, { recursive: true })
    const opts = { platform: 'darwin' as const, home }
    symlinkSync(production, join(home, 'through-link'))
    symlinkSync(join(production, 'not-created-yet'), join(home, 'dangling'))
    for (const path of [production, join(production, 'db'), join(home, 'through-link', 'db'), join(home, 'dangling', 'db'), home,
      join(home, 'Library', 'Application Support', 'SCRY', 'db')]) {
      expect(isRealUserDataPath(path, opts)).toBe(true)
      expect(() => assertWritableTarget(path, opts)).toThrow(expect.objectContaining({ exitCode: 4, code: 'real_userdata_write_forbidden' }))
    }
    const safe = join(home, 'Library', 'Application Support', 'ScryTest')
    expect(isRealUserDataPath(safe, opts)).toBe(false)
    expect(() => assertWritableTarget(safe, { ...opts, targetReal: true })).toThrow(expect.objectContaining({ exitCode: 4 }))
    const linux = { platform: 'linux' as const, home, xdgConfigHome: join(home, 'xdg') }
    expect(isRealUserDataPath(join(home, 'xdg', 'scry', 'db'), linux)).toBe(true)
    expect(isRealUserDataPath(join(home, '.config', 'scry', 'db'), linux)).toBe(true)
  })

  it('rejects stale generations and duplicate aliases and releases locks after async failure', async () => {
    const root = temporary()
    const layout = makeLayout(root, { alias: 'same' })
    const first = saveInstance(root, layout)
    const second = saveInstance(root, { ...first, state: 'ready' })
    expect(second.generation).toBe(first.generation + 1)
    expect(() => saveInstance(root, first)).toThrow(expect.objectContaining({ exitCode: 5, code: 'stale_generation' }))
    expect(() => saveInstance(root, makeLayout(root, { alias: 'same' }))).toThrow(expect.objectContaining({ exitCode: 5, code: 'instance_name_conflict' }))
    expect(INSTANCE_STATES.every(isInstanceState)).toBe(true)
    expect(isInstanceState('crashed')).toBe(false)
    let unlock = () => {}
    const task = withInstanceLock(root, layout.id, async () => {
      await new Promise<void>(resolve => { unlock = resolve })
      throw new Error('test failure')
    })
    expect(() => withInstanceLock(root, layout.id, () => null)).toThrow(expect.objectContaining({ exitCode: 5 }))
    const child = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import {withInstanceLock} from ${JSON.stringify(new URL('./registry.mjs', import.meta.url).href)};
      try { withInstanceLock(${JSON.stringify(root)}, ${JSON.stringify(layout.id)}, () => process.exit(99)) }
      catch (error) { process.exitCode = error.exitCode }`], { encoding: 'utf8' })
    expect(child.status, child.stderr).toBe(5)
    unlock()
    await expect(task).rejects.toThrow('test failure')
    expect(withInstanceLock(root, layout.id, () => 42)).toBe(42)
    removeInstanceRecord(root, layout.id)
    expect(listInstances(root)).toEqual([])
    expect(() => loadInstance(root, layout.alias)).toThrow(expect.objectContaining({ exitCode: 2 }))
  })

  it('serializes simultaneous saveInstance calls and reclaims a lock left by a dead process', async () => {
    const root = temporary()
    const layouts = Array.from({ length: 12 }, (_, i) => makeLayout(root, { alias: `concurrent-${i}` }))
    const lock = join(registryDir(root), 'registry.lock')
    saveInstance(root, layouts[0])
    removeInstanceRecord(root, layouts[0].id)
    const module = JSON.stringify(new URL('./registry.mjs', import.meta.url).href)
    const holder = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import {withFileLock} from ${module}; withFileLock(${JSON.stringify(lock)}, () => process.exit(42))`], { encoding: 'utf8' })
    expect(holder.status, holder.stderr).toBe(42)
    const go = join(root, 'go')
    const children = layouts.map(layout => spawn(process.execPath, ['--input-type=module', '-e', `
      import {existsSync, writeFileSync} from 'node:fs';
      import {setTimeout as delay} from 'node:timers/promises';
      import {saveInstance} from ${module};
      const deadline = Date.now() + 5000;
      writeFileSync(${JSON.stringify(join(root, layout.alias!))}, 'ready');
      while (!existsSync(${JSON.stringify(go)}) && Date.now() < deadline) await delay(5);
      if (!existsSync(${JSON.stringify(go)})) process.exit(2);
      saveInstance(${JSON.stringify(root)}, ${JSON.stringify(layout)});
    `], { stdio: ['ignore', 'ignore', 'pipe'] }))
    const results = children.map(child => {
      let stderr = ''
      child.stderr!.on('data', chunk => { stderr += chunk })
      return once(child, 'close').then(([code]) => ({ code, stderr }))
    })
    try {
      const deadline = Date.now() + 5000
      while (!layouts.every(item => existsSync(join(root, item.alias!))) && Date.now() < deadline) await delay(10)
      expect(layouts.every(item => existsSync(join(root, item.alias!)))).toBe(true)
      writeFileSync(go, 'go')
      for (const result of await Promise.all(results)) expect(result.code, result.stderr).toBe(0)
      expect(listInstances(root).map(item => [item.alias, item.generation]).sort()).toEqual(layouts.map(item => [item.alias, 1]).sort())
      expect(existsSync(lock)).toBe(false)
    } finally {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill()
      await Promise.allSettled(results)
    }
  }, 15_000)

  it('waits for a verified live holder, but never steals it when the wait expires', async () => {
    const target = join(temporary(), 'metadata.lock')
    let release = () => {}
    const task = withFileLock(target, () => new Promise<void>(resolve => { release = resolve }))
    try {
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import {withFileLock} from ${JSON.stringify(new URL('./registry.mjs', import.meta.url).href)};
        const started = performance.now();
        try { withFileLock(${JSON.stringify(target)}, () => process.exit(99), {waitMs: 120}); }
        catch (error) { console.log(JSON.stringify({elapsed: performance.now() - started, code: error.code})); process.exitCode = error.exitCode }
      `], { encoding: 'utf8', timeout: 3000 })
      expect(child.status, child.stderr).toBe(5)
      const result = JSON.parse(child.stdout)
      expect(result.code).toBe('operation_locked')
      expect(result.elapsed).toBeGreaterThanOrEqual(120)
      expect(existsSync(target)).toBe(true)
    } finally {
      release()
      await task
    }
    expect(withFileLock(target, () => 'released')).toBe('released')
  })

  it('rejects a mismatched process identity and stops a verified disposable child', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    const exited = once(child, 'exit')
    const identity = captureProcessIdentity(child.pid!)!
    try {
      expect(isIdentityAlive(identity)).toBe(true)
      expect(await stopVerifiedTree({ ...identity, identityKey: 'stale' })).toMatchObject({ status: 'unverified', signalledPids: [] })
      expect(await stopVerifiedTree(identity, { excludePids: [child.pid!] })).toMatchObject({ status: 'unverified', signalledPids: [] })
      expect(isIdentityAlive(identity)).toBe(true)
      expect(await stopVerifiedTree(identity)).toMatchObject({ status: 'stopped', remainingPids: [], signalledPids: [child.pid] })
      await exited
      expect(isIdentityAlive(identity)).toBe(false)
    } finally {
      if (isIdentityAlive(identity)) child.kill('SIGKILL')
      await exited
    }
  })
})

describe('provider environment', () => {
  it('removes inherited launch and all smoke flags without editing the source environment', () => {
    const source = { PATH: '/bin', HOME: '/tmp/test-home', ELECTRON_RUN_AS_NODE: '1', ELECTRON_RENDERER_URL: 'url',
      SCRY_HOST_CHILD: '1', SCRY_MANAGED_RUN_ID: 'old', SCRY_DAEMON_CREDENTIAL_PLAINTEXT: '1', SCRY_DAEMON_UNKNOWN: 'x',
      SCRY_DAEMON_SMOKE_PROVIDER: '1', SCRY_ELECTRON_SMOKE_CONVERSATIONS: '1', SCRY_ELECTRON_SMOKE_INPUTS: 'x',
      SCRY_ELECTRON_SMOKE_CALLS: 'x', SCRY_ELECTRON_SMOKE_FUTURE: 'x', SCRY_DISABLED_PROVIDERS: 'codex',
      CLAUDECODE: '1', AI_AGENT: '1', CLAUDE_EFFORT: 'max', CLAUDE_CODE_ENTRYPOINT: 'child' }
    expect(buildCleanBaseEnv(source)).toEqual({ PATH: '/bin', HOME: '/tmp/test-home' })
    expect(source.SCRY_DAEMON_SMOKE_PROVIDER).toBe('1')
  })

  it('maps all three fixed smoke sets and real/none filtering', () => {
    const root = temporary()
    const base = { providerMode: 'smoke' as const, instancePaths: { root } }
    for (const set of ['default', 'conversations', 'side-chat'] as const) {
      const env = buildProviderModeEnv({ ...base, smokeSet: set })
      expect(env).toMatchObject({ SCRY_DAEMON_SMOKE_PROVIDER: '1', SCRY_ELECTRON_SMOKE_PROVIDER: '1', ELECTRON_ENABLE_LOGGING: '1',
        SCRY_ELECTRON_SMOKE_INPUTS: join(root, 'smoke-inputs.jsonl'), SCRY_ELECTRON_SMOKE_CALLS: join(root, 'smoke-calls.jsonl') })
      expect(env.SCRY_ELECTRON_SMOKE_CONVERSATIONS).toBe(set === 'conversations' ? '1' : undefined)
      expect(env.SCRY_ELECTRON_SMOKE_SIDE_CHAT).toBe(set === 'side-chat' ? '1' : undefined)
    }
    expect(buildProviderModeEnv(base).SCRY_ELECTRON_SMOKE_SIDE_CHAT).toBe('1')
    expect(buildProviderModeEnv({ providerMode: 'real' })).toEqual({})
    expect(buildProviderModeEnv({ providerMode: 'real', only: 'codex,pi', disable: ['pi'] }))
      .toEqual({ SCRY_DISABLED_PROVIDERS: 'claude,qoder,opencode,pi,rotom,antigravity' })
    expect(buildProviderModeEnv({ providerMode: 'none' })).toEqual({ SCRY_DISABLED_PROVIDERS: PROVIDER_IDS.join(',') })
    for (const provider of PROVIDER_IDS) {
      expect(buildProviderModeEnv({ providerMode: 'real', only: provider }).SCRY_DISABLED_PROVIDERS?.split(','))
        .toEqual(PROVIDER_IDS.filter(id => id !== provider))
    }
    expect(() => buildProviderModeEnv({ ...base, only: 'codex' })).toThrow(expect.objectContaining({ code: 'invalid_provider_filter' }))
  })
})

describe('build and native dependencies', () => {
  it('drops only unsupported proxy schemes from the native rebuild environment', () => {
    const proxy = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']
    const socks = 'socks5h://127.0.0.1:10808'
    const sourceEnv = { ...Object.fromEntries(proxy.map(key => [key, socks])), NO_PROXY: 'localhost' }
    const sanitized = buildNativeRebuildEnv(sourceEnv)
    for (const key of proxy) {
      expect(sanitized).not.toHaveProperty(key)
      expect(sourceEnv[key]).toBe(socks)
    }
    expect(sanitized.NO_PROXY).toBe('localhost')
    const supported = Object.fromEntries(proxy.map((key, index) => [key, `${index % 2 ? 'http' : 'https'}://localhost:3128`]))
    expect(buildNativeRebuildEnv(supported)).toMatchObject(supported)
  })

  it('matches the product build ID and invalidates edits, deletions and missing artifacts', async () => {
    const root = buildFixture()
    const prefix = join(root, RUNTIME_CACHE)
    const initial = computeSourceBuildId(root)
    expect(initial).toBe(performanceBuildId(root))
    expect(checkBuildState(root)).toMatchObject({ status: 'missing', missing: REQUIRED_BUILD_OUTPUTS })
    expect(checkBuildState(root).missing).toHaveLength(9)
    await expect(ensureFreshBuild(root, { autoBuild: false })).rejects.toMatchObject({ exitCode: 3, code: 'build_not_ready' })
    expect(existsSync(prefix)).toBe(false)
    vi.stubEnv('SCRY_DAEMON_SMOKE_PROVIDER', '1')
    try { await ensureFreshBuild(root) } finally { vi.unstubAllEnvs() }
    expect(checkBuildState(root)).toMatchObject({ status: 'ready', lastBuildId: initial, missing: [] })
    write(join(root, 'src/z.ts'), 'changed')
    const edit = computeSourceBuildId(root)
    expect(edit).not.toBe(initial)
    expect(checkBuildState(root)).toMatchObject({ status: 'stale', buildId: edit })
    rmSync(join(root, 'src/z.ts'))
    const deletion = computeSourceBuildId(root)
    expect(deletion).not.toBe(edit)
    expect(deletion).not.toBe(initial)
    expect(deletion).toBe(performanceBuildId(root))
    rmSync(join(root, REQUIRED_BUILD_OUTPUTS[8]))
    expect(checkBuildState(root)).toMatchObject({ status: 'missing', missing: [REQUIRED_BUILD_OUTPUTS[8]] })
  })

  it('probes the four real quadrants and distinguishes missing or nonfunctional dependencies', () => {
    const matrix = probeAllAbis(repo)
    expect(matrix.node.abi).toBe(process.versions.modules)
    expect(matrix.electron.abi).toMatch(/^\d+$/)
    expect(matrix.electron.abi).not.toBe(matrix.node.abi)
    expect(matrix.node.betterSqlite3).toMatchObject({ status: 'ready', bindingPath: expect.stringMatching(/better_sqlite3\.node$/) })
    for (const row of [matrix.node, matrix.electron]) {
      expect(row.nodePty).toMatchObject({ status: 'ready', abi: row.abi, bindingPath: expect.stringMatching(/pty\.node$/) })
      expect(existsSync(row.nodePty.bindingPath)).toBe(true)
    }
    expect(['ready', 'abi_mismatch']).toContain(matrix.electron.betterSqlite3.status)
    const empty = temporary()
    expect(probeSqlite(process.execPath, { cwd: empty })).toMatchObject({ status: 'missing', abi: process.versions.modules })
    write(join(empty, 'node_modules/better-sqlite3/index.js'), 'module.exports = class { constructor() { throw new Error("constructor invoked") } }')
    expect(probeSqlite(process.execPath, { cwd: empty })).toMatchObject({ status: 'error', error: 'constructor invoked' })
    expect(probeNodePty(process.execPath, { cwd: empty })).toMatchObject({ status: 'missing', abi: process.versions.modules })
  })

  it('publishes a functional isolated Electron runtime and keeps its build output unchanged', async () => {
    const root = buildFixture()
    const sourceModules = join(repo, 'node_modules')
    const shared = temporary()
    symlinkSync(realpathSync(sourceModules), join(shared, 'node_modules'), 'dir')
    await expect(switchMainRepoAbi(shared, 'electron')).rejects.toMatchObject({ code: 'shared_node_modules_write_forbidden', exitCode: 4 })
    const before = probeAllAbis(repo)
    const bindings = [before.node.betterSqlite3.bindingPath, before.node.nodePty.bindingPath]
    const checksums = bindings.map(digest)
    // Isolate the dependency directory's lock from live lifecycle tests. The native package contents stay shared, read-only.
    const fixtureModules = join(root, 'node_modules')
    mkdirSync(fixtureModules)
    for (const name of readdirSync(sourceModules)) symlinkSync(join(sourceModules, name), join(fixtureModules, name))
    await expect(ensureElectronRuntimeDeps(root, { autoRebuild: false })).rejects.toMatchObject({ code: 'electron_cache_not_ready', exitCode: 3 })
    const built = await prepareElectronRuntimeRoot(root)
    expect(built).toMatchObject({ buildId: computeSourceBuildId(root), appVersion: '1.2.3',
      resourcesPath: join(built.runtimeRoot, 'resources'), packageJsonPath: join(built.runtimeRoot, 'package.json') })
    expect(dirname(built.runtimeRoot)).toBe(join(root, RUNTIME_CACHE, 'builds'))
    expect(lstatSync(join(built.runtimeRoot, 'out')).isDirectory()).toBe(true)
    expect(lstatSync(built.packageJsonPath).isFile()).toBe(true)
    expect(lstatSync(built.resourcesPath).isDirectory()).toBe(true)
    const deps = realpathSync(join(built.runtimeRoot, 'node_modules'))
    expect(deps).toBe(await ensureElectronRuntimeDeps(root, { autoRebuild: false }))
    expect(deps).not.toBe(realpathSync(sourceModules))
    const manifest = JSON.parse(readFileSync(join(deps, '..', 'manifest.json'), 'utf8'))
    expect(manifest).toMatchObject({ status: 'ready', abi: before.electron.abi, rebuilt: before.electron.betterSqlite3.status === 'ready' ? [] : ['better-sqlite3'] })
    expect(lstatSync(join(deps, 'node-pty')).isSymbolicLink()).toBe(true)
    const entry = join(built.runtimeRoot, REQUIRED_BUILD_OUTPUTS[0])
    const child = execFileSync(built.electronExecutable, [entry], {
      cwd: built.runtimeRoot, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8'
    })
    const proof = JSON.parse(child)
    expect(proof).toEqual({ value: 1, path: manifest.bindings['better-sqlite3'].path })
    expect(digest(proof.path)).toBe(manifest.bindings['better-sqlite3'].sha256)
    if (before.electron.betterSqlite3.status !== 'ready') expect(proof.path).toContain(deps)
    const snapshot = readFileSync(entry)
    write(join(root, REQUIRED_BUILD_OUTPUTS[0]), 'overwritten output')
    expect(readFileSync(entry)).toEqual(snapshot)
    expect(await prepareElectronRuntimeRoot(root, { autoBuild: false, autoAbi: false })).toEqual(built)
    cleanup.add(registryDir(root))
    await expect(daemonStart({ repoRoot: root, provider: 'smoke', home: 'empty', noAutoFix: true })).rejects.toMatchObject({
      code: expect.stringMatching(/^(daemon_exited|spawn_identity_unverified)$/),
      details: { logTail: expect.stringContaining('fixture: daemon exited before socket') }
    })
    expect(listInstances(root)).toEqual([])
    write(join(root, REQUIRED_BUILD_OUTPUTS[0]), snapshot)
    const previous = { ...built, repoRoot: root }
    const liveResource = join(root, 'resources/pi-bridge/pi-bridge.mjs')
    const copiedResource = join(built.resourcesPath, 'pi-bridge/pi-bridge.mjs')
    write(liveResource, 'updated checkout resource')
    const newerAssets = await prepareElectronRuntimeRoot(root, { autoBuild: false, autoAbi: false })
    expect(newerAssets.buildId).toBe(built.buildId)
    expect(newerAssets.runtimeRoot).not.toBe(built.runtimeRoot)
    expect(readFileSync(join(newerAssets.resourcesPath, 'pi-bridge/pi-bridge.mjs'), 'utf8')).toBe('updated checkout resource')
    write(join(root, 'package.json'), JSON.stringify({ version: '2.0.0' }))
    expect(readRuntimeSnapshot(previous)).toEqual(built)
    expect(JSON.parse(readFileSync(built.packageJsonPath, 'utf8')).version).toBe('1.2.3')
    expect(readFileSync(copiedResource, 'utf8')).toBe('original resource')
    write(copiedResource, 'snapshot corruption')
    expect(() => validateRuntimeSnapshot(previous)).toThrow(expect.objectContaining({ code: 'runtime_snapshot_missing' }))
    write(copiedResource, 'original resource')
    expect(() => validateRuntimeSnapshot(previous)).not.toThrow()
    rmSync(entry)
    expect(() => validateRuntimeSnapshot(previous)).toThrow(expect.objectContaining({ code: 'runtime_snapshot_missing' }))
    expect(bindings.map(digest)).toEqual(checksums)
    expect(probeAllAbis(repo)).toEqual(before)
    const separateBuild = buildFixture()
    symlinkSync(realpathSync(sourceModules), join(separateBuild, 'node_modules'), 'dir')
    symlinkSync(deps, join(separateBuild, RUNTIME_CACHE.split('/')[0]))
    await expect(ensureFreshBuild(separateBuild)).rejects.toMatchObject({ code: 'unsafe_runtime_directory', exitCode: 4 })
  }, 180_000)

  it('rolls back an interrupted ABI swap before probing the restored packages', async () => {
    const root = temporary()
    const stageDir = join(root, RUNTIME_CACHE, 'abi', '.switch-interrupted')
    const journal = join(root, RUNTIME_CACHE, 'abi-swap-journal.json')
    const entries = ['better-sqlite3', 'node-pty'].map(name => ({
      installedPath: join(root, 'node_modules', name), backupPath: join(stageDir, 'backup', name),
      replacementPath: join(stageDir, 'node_modules', name)
    }))
    for (const entry of entries) {
      const name = entry.installedPath.split('/').at(-1)!
      mkdirSync(dirname(entry.backupPath), { recursive: true })
      cpSync(realpathSync(join(repo, 'node_modules', name)), entry.backupPath, { recursive: true })
    }
    mkdirSync(join(root, 'node_modules'))
    symlinkSync(join(repo, 'node_modules/bindings'), join(root, 'node_modules/bindings'))
    symlinkSync(join(repo, 'node_modules/file-uri-to-path'), join(root, 'node_modules/file-uri-to-path'))
    write(join(entries[0].replacementPath, 'different-abi'), '')
    write(join(entries[1].installedPath, 'different-abi'), '')
    write(journal, JSON.stringify({ target: 'electron', stageDir, entries }))
    expect(existsSync(entries[0].installedPath)).toBe(false)
    await expect(switchMainRepoAbi(root, 'node')).resolves.toMatchObject({
      betterSqlite3: { status: 'ready', bindingPath: expect.stringContaining(entries[0].installedPath) },
      nodePty: { status: 'ready', bindingPath: expect.stringContaining(entries[1].installedPath) }
    })
    expect(existsSync(join(entries[1].installedPath, 'different-abi'))).toBe(false)
    expect(existsSync(journal)).toBe(false)
    expect(existsSync(stageDir)).toBe(false)
  })

  it('blocks explicit ABI switching while a registered instance uses the canonical directory', async () => {
    const root = temporary()
    mkdirSync(join(root, 'node_modules'))
    const instance = makeLayout(root)
    saveInstance(root, instance)
    await expect(switchMainRepoAbi(root, 'node')).rejects.toMatchObject({ exitCode: 5, code: 'active_instances' })
  })
})
