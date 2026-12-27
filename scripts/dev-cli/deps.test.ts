import { spawnSync } from 'node:child_process'
import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, symlinkSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as abi from './abi.mjs'
import { restoreDeps, warmDeps } from './deps.mjs'
import { git, initializePackage, put } from './deps-fixture'

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) }
})

const root = resolve(import.meta.dirname, '../..')
let scratch: string
let repo: string
let other: string
const modules = (dir: string) => join(dir, 'node_modules')
const payload = (dir: string) => join(modules(dir), 'example', 'entry.js')
const runtime = { nodeAbi: process.versions.modules, electronVersion: 'fixture', electronAbi: 'fixture' }

async function loseReply(operations: string[], after = () => {}) {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  vi.mocked(spawnSync).mockImplementation((program, args, options) => {
    const result = actual.spawnSync(program, args, options)
    if (program !== 'python3' || !operations.includes(args[3]) || result.status !== 0) return result
    after()
    return { ...result, status: null, signal: 'SIGTERM' }
  })
}

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'scry deps ')))
  repo = join(scratch, 'main')
  other = join(scratch, 'other worktree')
  const home = join(scratch, 'home')
  mkdirSync(home)
  vi.stubEnv('HOME', home)
  initializePackage(repo, other)
  // The tiny offline package has no native modules. Real npm, Git and filesystem operations still run.
  vi.spyOn(abi, 'checkNodeDependencies').mockReturnValue(runtime)
})

afterEach(() => {
  vi.mocked(spawnSync).mockReset()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(scratch, { recursive: true, force: true })
})

const expected = {
  deps: 'warm restore',
  doctor: '', abi: 'status to-node to-electron', app: 'start ls status restart crash stop rm logs',
  daemon: 'start status call subscribe restart crash stop',
  ui: 'click dblclick hover type key resize reload wait screenshot snapshot console eval rpc select-project new-chat select-provider select-profile select-model send answer',
  chat: 'providers controls new list read send wait status questions answer queue steer stop fork rewind delete',
  fault: 'arm status release clear', state: 'inspect read write rm snapshot diff', db: 'tables schema explain integrity query exec',
  seed: '', inspect: '', evidence: '', timeline: '', watch: '', dump: '', assert: '', verify: 'plan run catalog', schema: ''
}

describe('CLI bootstrap without installed packages', { timeout: 30_000 }, () => {
  function runCli(args: string[]) {
    return spawnSync(join(other, 'bin/scry-dev'), [...args, '--json'], { cwd: repo, encoding: 'utf8' })
  }

  function ok(args: string[]) {
    const result = runCli(args)
    expect(result.status, result.stderr).toBe(0)
    const response = JSON.parse(result.stdout)
    expect(response).toMatchObject({ ok: true })
    return response.data
  }

  beforeEach(() => {
    for (const name of ['bin/scry-dev', 'scripts']) {
      cpSync(join(root, name), join(other, name), { recursive: true, filter: path =>
        lstatSync(path).isDirectory() || path.endsWith('.mjs') || path.endsWith('.py') || path.endsWith('scry-dev') })
    }
  })

  it('exports one complete schema tree and help at each level', () => {
    const schema = ok(['schema'])
    expect(Object.keys(schema.commands).sort()).toEqual(Object.keys(expected).sort())
    expect(Object.keys(schema.exitCodes)).toEqual(['0', '1', '2', '3', '4', '5', '6', '8'])
    for (const [name, children] of Object.entries(expected)) {
      const node = schema.commands[name]
      if (children) {
        const names = children.split(' ').sort()
        expect(Object.keys(node.commands).sort(), name).toEqual(names)
      }
      for (const leaf of children ? Object.values(node.commands) : [node]) {
        expect(leaf).toMatchObject({ type: 'object', properties: { args: { type: 'array' }, options: { additionalProperties: false } } })
      }
    }
    const scoped = ok(['schema', 'db', 'query'])
    expect(scoped).toMatchObject(schema.commands.db.commands.query)
    expect(scoped.properties.options.properties.param.type).toBe('array')
    expect(ok(['--help'])).toContain('Usage: scry-dev')
    expect(ok(['deps', '--help'])).toContain('restore')
    expect(ok(['db', '--help'])).toContain('List database tables')
    expect(ok(['db', 'query', '--help'])).toContain('--param')
  })

  it('never installs on a miss', () => {
    const run = runCli(['deps', 'restore'])
    expect(run.status, run.stderr).toBe(3)
    expect(JSON.parse(run.stdout)).toMatchObject({ ok: false, command: 'deps restore', error: { code: 'deps_cache_miss' } })
    expect(existsSync(modules(other))).toBe(false)
    expect(existsSync(modules(repo))).toBe(false)
  })
})

describe('worktree dependency templates', { timeout: 30_000 }, () => {
  it('refuses to overwrite the recovery state of an interrupted ABI switch', async () => {
    await warmDeps({ repoRoot: repo })
    const journal = join(other, abi.RUNTIME_CACHE, 'abi-swap-journal.json')
    put(journal, '{"committed":false}')
    await expect(restoreDeps({ repoRoot: other })).rejects.toMatchObject({ code: 'abi_swap_recovery_required' })
    expect(readFileSync(journal, 'utf8')).toBe('{"committed":false}')
    expect(existsSync(modules(other))).toBe(false)
  })

  it('provides the tools used by Scry even with bin-links disabled and rejects incomplete installs', async () => {
    const settings = join(scratch, 'npm-settings')
    put(settings, 'bin-links=false\n')
    vi.stubEnv('npm_config_userconfig', settings)
    await warmDeps({ repoRoot: repo })
    await restoreDeps({ repoRoot: other })
    for (const tool of ['tsc', 'vitest', 'electron-vite', 'electron']) {
      expect(realpathSync(join(modules(other), '.bin', tool))).toMatch(/node_modules\/[^/]+\/cli\.js$/)
    }
    const script = join(repo, 'scripts/prepare-node-pty.mjs')
    put(script, readFileSync(script, 'utf8') + "\nimport { unlinkSync } from 'node:fs'; unlinkSync('node_modules/.bin/vitest')")
    await expect(warmDeps({ repoRoot: repo })).rejects.toMatchObject({ code: 'deps_tool_missing' })
  })

  it('can refresh its own dependency directory after a lost receipt without deleting unrelated files', async () => {
    const template = await warmDeps({ repoRoot: repo })
    rmSync(join(template.cacheDir, 'receipt.json'))
    await expect(restoreDeps({ repoRoot: other })).rejects.toMatchObject({ code: 'deps_cache_corrupt' })
    await warmDeps({ repoRoot: repo })
    await restoreDeps({ repoRoot: other })
    expect(readFileSync(payload(other), 'utf8')).toBe('clean')
    put(join(template.cacheDir, 'unknown'), 'keep')
    await expect(warmDeps({ repoRoot: repo })).rejects.toMatchObject({ code: 'deps_unsafe_tree' })
    expect(readFileSync(join(template.cacheDir, 'unknown'), 'utf8')).toBe('keep')
  })

  it.each(['npm_config_ignore_scripts', 'npm_config_ignore-scripts'])('respects %s without replacing a valid template', async setting => {
    const template = await warmDeps({ repoRoot: repo })
    const receipt = lstatSync(join(template.cacheDir, 'receipt.json'))
    vi.stubEnv(setting, 'true')
    await expect(warmDeps({ repoRoot: other })).rejects.toMatchObject({ code: 'deps_scripts_disabled' })
    expect(lstatSync(join(template.cacheDir, 'receipt.json')).ino).toBe(receipt.ino)
    await restoreDeps({ repoRoot: other })
    expect(readFileSync(payload(other), 'utf8')).toBe('clean')
  })

  it.each(['userconfig', 'globalconfig'])('keeps relative npm %s anchored to the caller when warming elsewhere', async name => {
    const policy = join(scratch, 'policy.npmrc')
    put(policy, 'ignore-scripts=true\n')
    vi.stubEnv('npm_config_' + name, relative(process.cwd(), policy))
    await expect(warmDeps({ repoRoot: repo })).rejects.toMatchObject({ code: 'deps_scripts_disabled' })
    expect(abi.checkNodeDependencies).not.toHaveBeenCalled()
  })

  it('reclaims read-only package directories after swapping in a fresh template', async () => {
    const { cacheDir } = await warmDeps({ repoRoot: repo })
    const locked = join(modules(cacheDir), 'read-only')
    put(join(locked, 'old'), 'old package')
    chmodSync(locked, 0o555)
    await expect(warmDeps({ repoRoot: other })).resolves.toMatchObject({ status: 'warmed' })
    expect(existsSync(locked)).toBe(false)
    expect(readdirSync(dirname(cacheDir)).some(file => file.startsWith('.warm-'))).toBe(false)
  })

  it.each(['journal', 'lock'])('reports successful publication separately from a later %s cleanup failure', async failure => {
    const { cacheDir } = await warmDeps({ repoRoot: repo })
    const storage = dirname(cacheDir)
    vi.mocked(abi.checkNodeDependencies).mockImplementationOnce(() => {
      const file = failure === 'lock' ? 'warm.lock' : readdirSync(storage).find(name => /^warm-.*\.json$/.test(name))!
      rmSync(join(storage, file))
      mkdirSync(join(storage, file))
      return runtime
    })
    const result = await warmDeps({ repoRoot: repo })
    expect(result).toMatchObject({ status: 'warmed', warnings: [{ code: 'deps_cleanup_pending' }] })
    await restoreDeps({ repoRoot: other })
    expect(readFileSync(payload(other), 'utf8')).toBe('clean')
  })

  it('recognizes a completed exchange or restore even if the helper loses its exit receipt', async () => {
    const template = await warmDeps({ repoRoot: repo })
    const old = lstatSync(template.cacheDir).ino
    await loseReply(['swap', 'publish'])
    const warnings = [{ code: 'deps_publish_reconciled' }]
    await expect(warmDeps({ repoRoot: repo })).resolves.toMatchObject({ status: 'warmed', warnings })
    expect(lstatSync(template.cacheDir).ino).not.toBe(old)
    await expect(restoreDeps({ repoRoot: other })).resolves.toMatchObject({ status: 'restored', warnings })
    expect(readFileSync(payload(other), 'utf8')).toBe('clean')
  })

  it('retains the old generation until an ambiguous swap can be reconciled', async () => {
    const { cacheDir } = await warmDeps({ repoRoot: repo })
    const storage = dirname(cacheDir)
    const hidden = join(storage, 'temporarily-unavailable')
    const stages = () => readdirSync(storage).filter(name => name.startsWith('.warm-'))
    let original = ''
    await loseReply(['swap'], () => {
      original = join(storage, stages()[0])
      renameSync(cacheDir, hidden)
    })
    await expect(warmDeps({ repoRoot: repo })).rejects.toMatchObject({ code: 'deps_publication_unknown' })
    vi.mocked(spawnSync).mockReset()
    await expect(warmDeps({ repoRoot: repo })).rejects.toMatchObject({ code: 'deps_publication_unknown' })
    expect(stages()).toHaveLength(1)
    expect(existsSync(original)).toBe(false)
    renameSync(hidden, cacheDir)
    await warmDeps({ repoRoot: repo })
    expect(stages()).toHaveLength(0)
  })

  it('can restore again when the published tree vanished before acknowledgment', async () => {
    await warmDeps({ repoRoot: repo })
    await loseReply(['publish'], () => rmSync(modules(other), { recursive: true }))
    await expect(restoreDeps({ repoRoot: other })).rejects.toMatchObject({ code: 'deps_publication_unknown' })
    vi.mocked(spawnSync).mockReset()
    await restoreDeps({ repoRoot: other })
    expect(readFileSync(payload(other), 'utf8')).toBe('clean')
  })

  it.each(['warm', 'restore'] as const)('recovers only its own abandoned %s stage after a process exits', async kind => {
    const template = await warmDeps({ repoRoot: repo })
    const parent = kind === 'warm' ? dirname(template.cacheDir) : join(other, abi.RUNTIME_CACHE)
    const prefix = '.' + kind + '-'
    const unrelated = join(parent, prefix + 'user01', 'keep')
    put(unrelated, 'mine')
    // Exit at the native probe after the installer or filesystem helper has closed.
    const runner = `
      import { registerHooks } from 'node:module'
      registerHooks({ load(url, context, next) {
        if (url !== ${JSON.stringify(new URL('./abi.mjs', import.meta.url).href)}) return next(url, context)
        return { format: 'module', shortCircuit: true, source:
          'export * from ' + JSON.stringify(url + '?actual') + '; export function checkNodeDependencies() { process.exit(77) }' }
      } })
      const deps = await import(${JSON.stringify(new URL('./deps.mjs', import.meta.url).href)})
      await deps.${kind}Deps({ repoRoot: process.cwd() })
    `
    const crashed = spawnSync(process.execPath, ['--input-type=module', '-e', runner], { cwd: other, encoding: 'utf8' })
    expect(crashed.status, crashed.stderr).toBe(77)
    const stages = () => readdirSync(parent).filter(name => name.startsWith(prefix))
    expect(stages()).toHaveLength(2)
    if (kind === 'warm') await warmDeps({ repoRoot: other })
    await restoreDeps({ repoRoot: other })
    expect(stages()).toEqual([prefix + 'user01'])
    expect(readFileSync(unrelated, 'utf8')).toBe('mine')
    expect(readFileSync(payload(other), 'utf8')).toBe('clean')
  })

  it('installs in isolation, restores independent trees and never writes through existing paths', async () => {
    put(join(repo, '.env'), 'private')
    put(payload(repo), 'developer copy')
    const template = await warmDeps({ repoRoot: repo })
    expect(readFileSync(payload(repo), 'utf8')).toBe('developer copy')
    expect(readdirSync(template.cacheDir).sort()).toEqual(['node_modules', 'receipt.json'])
    const restored = await restoreDeps({ repoRoot: other })
    expect(restored.key).toBe(template.key)
    expect(readFileSync(payload(other), 'utf8')).toBe('clean')
    expect(realpathSync(join(modules(other), 'tool'))).toBe(payload(other))
    expect(existsSync(join(other, '.env'))).toBe(false)
    put(payload(other), 'my edit')
    expect(readFileSync(payload(template.cacheDir), 'utf8')).toBe('clean')
    expect(readFileSync(payload(repo), 'utf8')).toBe('developer copy')
    await expect(restoreDeps({ repoRoot: other })).rejects.toMatchObject({ code: 'deps_target_exists' })
    expect(readFileSync(payload(other), 'utf8')).toBe('my edit')
    rmSync(modules(other), { recursive: true })
    symlinkSync(join(scratch, 'missing'), modules(other))
    await expect(restoreDeps({ repoRoot: other })).rejects.toMatchObject({ code: 'deps_target_exists' })
    expect(lstatSync(modules(other)).isSymbolicLink()).toBe(true)
  })

  it('invalidates changed inputs, rejects corrupt data and preserves the previous template on a failed refresh', async () => {
    const template = await warmDeps({ repoRoot: repo })
    for (const name of ['package.json', 'package-lock.json', '.npmrc', 'scripts/prepare-node-pty.mjs']) {
      const file = join(other, name)
      const original = readFileSync(file, 'utf8')
      put(file, original + '\n')
      await expect(restoreDeps({ repoRoot: other })).rejects.toMatchObject({ code: 'deps_cache_miss' })
      put(file, original)
    }
    put(join(repo, 'scripts/prepare-node-pty.mjs'), 'process.exit(19)')
    await expect(warmDeps({ repoRoot: repo })).rejects.toMatchObject({ code: 'deps_install_failed' })
    await restoreDeps({ repoRoot: other })
    rmSync(modules(other), { recursive: true })
    put(payload(template.cacheDir), 'dirty')
    await expect(restoreDeps({ repoRoot: other })).rejects.toMatchObject({ code: 'deps_cache_corrupt' })
    expect(existsSync(modules(other))).toBe(false)
    put(join(template.cacheDir, 'receipt.json'), '{')
    await expect(restoreDeps({ repoRoot: other })).rejects.toMatchObject({ code: 'deps_cache_corrupt' })
    await warmDeps({ repoRoot: other })
    await restoreDeps({ repoRoot: other })
    expect(readFileSync(payload(other), 'utf8')).toBe('clean')
  })

  it('does not reuse templates in an unrelated clone or follow redirected inputs and cache roots', async () => {
    const template = await warmDeps({ repoRoot: repo })
    const unrelated = join(scratch, 'unrelated')
    git(repo, 'clone', '--quiet', '--local', repo, unrelated)
    await expect(restoreDeps({ repoRoot: unrelated })).rejects.toMatchObject({ code: 'deps_cache_miss' })
    const lock = join(other, 'package-lock.json')
    rmSync(lock)
    symlinkSync(join(repo, 'package-lock.json'), lock)
    await expect(restoreDeps({ repoRoot: other })).rejects.toMatchObject({ code: 'deps_unsafe_input' })
    rmSync(template.cacheDir, { recursive: true })
    symlinkSync(repo, template.cacheDir)
    await expect(restoreDeps({ repoRoot: repo })).rejects.toMatchObject({ code: 'deps_unsafe_tree' })
    expect(existsSync(modules(repo))).toBe(false)
  })

  it('rejects escaping links and failed native checks before publishing dependencies', async () => {
    const script = join(repo, 'scripts/prepare-node-pty.mjs')
    const original = readFileSync(script, 'utf8')
    put(script, original + "\nsymlinkSync('/tmp', 'node_modules/external')")
    await expect(warmDeps({ repoRoot: repo })).rejects.toMatchObject({ code: 'deps_unsafe_tree' })
    put(script, original)
    await warmDeps({ repoRoot: repo })
    vi.mocked(abi.checkNodeDependencies).mockImplementationOnce(() => { throw Error('ABI mismatch') })
    await expect(restoreDeps({ repoRoot: other })).rejects.toThrow('ABI mismatch')
    expect(existsSync(modules(other))).toBe(false)
  })

  it('rechecks inputs and refuses even an empty destination that appeared during validation', async () => {
    await warmDeps({ repoRoot: repo })
    vi.mocked(abi.checkNodeDependencies).mockImplementationOnce(() => {
      put(join(other, 'package-lock.json'), '{}')
      return runtime
    })
    await expect(restoreDeps({ repoRoot: other })).rejects.toMatchObject({ code: 'deps_inputs_changed' })
    expect(existsSync(modules(other))).toBe(false)
    cpSync(join(repo, 'package-lock.json'), join(other, 'package-lock.json'))
    vi.mocked(abi.checkNodeDependencies).mockImplementationOnce(() => {
      mkdirSync(modules(other))
      return runtime
    })
    await expect(restoreDeps({ repoRoot: other })).rejects.toMatchObject({ code: 'deps_target_exists' })
    expect(lstatSync(modules(other)).isDirectory()).toBe(true)
    expect(existsSync(payload(other))).toBe(false)
  })
})
