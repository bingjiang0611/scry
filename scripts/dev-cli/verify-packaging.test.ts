import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { createPackage } from '@electron/asar'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { scanAppImportBoundary } from '../app-import-boundary.mjs'
import { assertPackagedDevCliBoundary } from '../check-packaged-app.mjs'
import { packagedAppLayout } from '../packaged-app-layout.mjs'
import { identityState, processIdentity } from './daemon.mjs'
import { captureProcessIdentity } from './registry.mjs'
import { collectChangedFiles, predictCiScope, verifyCatalog, verifyPlan, verifyRun } from './verify.mjs'

const repoRoot = resolve(import.meta.dirname, '../..')
const mapPath = 'scripts/dev-cli/verify-map.json'
const featureDir = '.agents/skills/verify-scry/references/features'
const rules = JSON.parse(readFileSync(join(repoRoot, mapPath), 'utf8')) as Array<{
  id: string
  matchGlobs: string[]
  featureDocs: string[]
  checks: ReturnType<typeof verifyPlan>['localChecks']
}>
const temporary: string[] = []
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

function scratch() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-verify-test-')))
  temporary.push(root)
  return root
}

function put(root: string, path: string, data = '') {
  const full = join(root, path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, data)
  return full
}

function git(root: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@example.test', ...args], { cwd: root, encoding: 'utf8' }).trim()
}

function gitFixture() {
  const root = scratch()
  git(root, 'init', '-q')
  return root
}

describe('verify map and plan', () => {
  it('keeps every rule wired to live feature docs, repository paths and npm scripts', () => {
    const { scripts } = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
    const indexed = readFileSync(join(repoRoot, featureDir, 'README.md'), 'utf8')
    const ids = new Map<string, (typeof rules)[number]['checks'][number]>()
    expect(new Set(rules.map(rule => rule.id)).size).toBe(rules.length)
    for (const { id, featureDocs, matchGlobs, checks } of rules) {
      expect(featureDocs.length, id).toBeGreaterThan(0)
      expect(matchGlobs.length, id).toBeGreaterThan(0)
      expect(checks.length, id).toBeGreaterThan(0)
      for (const doc of featureDocs) {
        expect(existsSync(join(repoRoot, featureDir, doc)), doc).toBe(true)
        if (doc !== 'README.md') expect(indexed).toContain(`](${doc})`)
      }
      for (const check of checks) {
        if (ids.has(check.id)) expect(check).toEqual(ids.get(check.id))
        ids.set(check.id, check)
        expect(['node', 'electron'], check.id).toContain(check.runtime)
        expect(['L0', 'L1'], check.id).toContain(check.level)
        expect(check.evidence, check.id).toMatch(/\S/)
        for (const flag of ['requiresBuild', 'requiresDisplay', 'requiresForeground', 'requiresProvider', 'mayConsumeQuota'] as const) {
          expect(typeof check[flag], `${check.id}.${flag}`).toBe('boolean')
        }
        const [command, action, script] = check.argv
        if (command === 'npm' && action === 'run') expect(scripts[script], script).toMatch(/\S/)
        for (const path of check.argv.filter(arg => /^(?:scripts|src|bin)\//.test(arg))) {
          expect(existsSync(join(repoRoot, path)), path).toBe(true)
        }
        if (check.argv.includes('--dev-question-only')) {
          expect(check.requiresForeground).toBe(true)
          expect(check.argv).toContain('--foreground')
        }
        if (check.mayConsumeQuota) expect(check.requiresProvider).toBe(true)
      }
    }
    expect(ids.has('question-dock-app')).toBe(true)
  })

  it('collects separate staged, unstaged, base, deleted, renamed and untracked paths', () => {
    const root = gitFixture()
    for (const file of ['deleted', 'from', 'staged', 'reverted', 'unstaged']) put(root, file, `${file}\n`)
    put(root, '.gitignore', 'ignored\n')
    git(root, 'add', '.')
    git(root, 'commit', '-qm', 'base')
    const baseRef = git(root, 'rev-parse', 'HEAD')
    put(root, 'committed', 'changed\n')
    git(root, 'add', '.')
    git(root, 'commit', '-qm', 'branch')
    git(root, 'mv', 'from', 'new name')
    put(root, 'staged', 'changed\n')
    put(root, 'reverted', 'changed\n')
    git(root, 'add', 'staged', 'reverted')
    put(root, 'reverted', 'reverted\n')
    put(root, 'unstaged', 'changed\n')
    put(root, 'untracked\nfilename')
    put(root, 'ignored')
    rmSync(join(root, 'deleted'))
    expect(collectChangedFiles(root, { baseRef })).toEqual([
      'committed', 'deleted', 'from', 'new name', 'reverted', 'staged', 'unstaged', 'untracked\nfilename'
    ])
    expect(collectChangedFiles(root)).not.toContain('committed')
  })

  it('combines explicit files, colocated tests, feature docs and mandatory guards', () => {
    const root = gitFixture()
    put(root, mapPath, JSON.stringify(rules))
    put(root, 'src/shared/trace.ts')
    put(root, 'src/shared/trace.test.ts')
    put(root, 'src/shared/widget.test.tsx')
    put(root, 'src/shared/nested/ignored.test.ts')
    git(root, 'add', '.')
    git(root, 'commit', '-qm', 'base')
    put(root, 'scripts/dev-cli/new.mjs')
    const plan = verifyPlan({ repoRoot: root, changed: true, files: [join(root, 'src/shared/trace.ts')], feature: 'terminal' })
    expect(plan.changedFiles).toEqual(['scripts/dev-cli/new.mjs', 'src/shared/trace.ts'])
    expect(plan.colocatedTests).toEqual(['src/shared/trace.test.ts', 'src/shared/widget.test.tsx'])
    expect(plan.featureDocs).toEqual(expect.arrayContaining(['terminal.md', 'overview-panel.md']))
    expect(plan.localChecks.map(check => check.id)).toEqual(expect.arrayContaining([
      'check:source-comments', 'typecheck:dev-cli', 'check:app-boundary', 'colocated-tests', 'terminal-app'
    ]))
    expect(plan.expectedCiJobs).toEqual(expect.arrayContaining([
      'node', 'unit', 'unit-coverage', 'daemon-orchestration', 'packaged-linux', 'packaged-electron', 'performance/compare'
    ]))
    expect(plan.mergeRequiredChecks).toEqual(['node', 'unit', 'unit-coverage', 'daemon-orchestration'])
  })

  it('routes a deleted explicit file from an absolute worktree alias', () => {
    const root = scratch()
    const alias = join(scratch(), 'worktree')
    symlinkSync(root, alias)
    put(root, mapPath, JSON.stringify(rules))
    const plan = verifyPlan({ repoRoot: alias, files: [join(alias, 'src', 'shared', 'deleted.ts')] })
    expect(plan.changedFiles).toEqual(['src/shared/deleted.ts'])
    expect(plan.localChecks.map(check => check.id)).toContain('check:source-comments')
  })

  it.each([
    ['README.md', 'docs/nested/agent.md', 'packages/a/README.md'],
    ['apps/ios/Scry/Screen.swift', 'docs/plan.md'],
    ['.agents/skills/verify-scry/SKILL.md', 'src/component.test.tsx'],
    ['.github/ISSUE_TEMPLATE/nested/bug.yml', '.claude/notes.md', 'AGENTS.md', 'src/shared/types.test.ts'],
    ['scripts/dev-cli/verify.mjs'], ['bin/scry-dev'], ['package.json'], ['scripts/check-pacman-package.test.mjs'],
    ['docs/contract.json'], ['.github/workflows/validation-changes.yml'], ['AGENTS.md/child'],
    ['README.md/child'], ['scripts/performance-native.mjs/child'],
    ['scripts/performance-paths/.nested/new.json'], ['.github/actions/cache-electron/action.yml'],
    ['apps/ios/Scry/Screen.swift', 'src/component.test.tsx'], ['src/main/a.ts', 'docs/foo.md']
  ])('agrees with the live CI workflow for %s', (...files) => {
    const root = gitFixture()
    git(root, 'commit', '-q', '--allow-empty', '-m', 'base')
    const base = git(root, 'rev-parse', 'HEAD')
    for (const path of files) put(root, path, 'synthetic change\n')
    git(root, 'add', '.')
    git(root, 'commit', '-qm', 'changes')
    const workflow = readFileSync(join(repoRoot, '.github/workflows/validation-changes.yml'), 'utf8')
    const body = workflow.split('        run: |\n')[1].trimEnd().split('\n').map(line => line.slice(10)).join('\n')
    const output = join(root, 'outputs')
    execFileSync('bash', ['-e', '-c', body], { cwd: root,
      env: { ...process.env, EVENT_NAME: 'pull_request', BASE_SHA: base, GITHUB_OUTPUT: output } })
    const data = readFileSync(output, 'utf8').trim().split('\n').map(line => line.split('='))
    const actual = Object.fromEntries(data.map(([key, value]) => [key, value === 'true']))
    expect(predictCiScope(files)).toMatchObject(actual)
  })
})

describe('verify execution and catalog', () => {
  it.each([false, true])('SIGTERM interrupts verify run --jsonl and reaps the active tree (build=%s)', async requiresBuild => {
    const root = scratch()
    const evidence = join(root, 'pids.json')
    const marker = join(root, 'later-ran')
    put(root, 'hold.mjs', `
      import { spawn } from 'node:child_process'
      import { writeFileSync } from 'node:fs'
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' })
      writeFileSync(${JSON.stringify(evidence)}, JSON.stringify([process.pid, child.pid]))
    `)
    const first = { id: 'hold', argv: ['node', 'hold.mjs'], runtime: 'node', level: 'L0', requiresBuild, requiresDisplay: false,
      requiresForeground: false, requiresProvider: false, mayConsumeQuota: false, evidence: 'Fixture' }
    const later = { ...first, id: 'later', requiresBuild: false, argv: ['node', '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')`] }
    put(root, mapPath, JSON.stringify([{ id: 'fixture', matchGlobs: [], featureDocs: [], checks: [first, later] }]))
    if (requiresBuild) {
      put(root, 'package.json', JSON.stringify({ scripts: { build: 'node hold.mjs' } }))
      put(root, 'package-lock.json', '{}')
      put(root, 'electron.vite.config.ts')
      put(root, 'src/fixture.ts')
    }
    const protocol = new URL('./protocol.mjs', import.meta.url).href
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { registerHooks } from 'node:module'
      registerHooks({ load(url, context, next) {
        if (url !== ${JSON.stringify(protocol)}) return next(url, context)
        return { format: 'module', shortCircuit: true, source: ${JSON.stringify(`
          export * from ${JSON.stringify(`${protocol}?real`)}
          export const resolveRepoRoot = () => ${JSON.stringify(root)}
        `)} }
      } })
      process.argv.splice(1, 0, 'scry-dev')
      await import(${JSON.stringify(new URL('./index.mjs', import.meta.url).href)})
    `, '--', 'verify', 'run', '--feature', 'fixture', '--jsonl'], { stdio: ['ignore', 'pipe', 'pipe'] })
    const closed = once(child, 'close')
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    let identities: NonNullable<ReturnType<typeof captureProcessIdentity>>[] = []
    try {
      await vi.waitFor(() => expect(existsSync(evidence), `${stdout}\n${stderr}`).toBe(true), { timeout: 5000 })
      const pids: number[] = JSON.parse(readFileSync(evidence, 'utf8'))
      identities = pids.map(pid => captureProcessIdentity(pid)!).filter(Boolean)
      expect(identities).toHaveLength(2)
      expect(child.kill('SIGTERM')).toBe(true)
      await vi.waitFor(() => expect(child.exitCode).toBe(8), { timeout: 5000 })
      expect(await closed).toEqual([8, null])
      const frames = stdout.trim().split('\n').map(line => JSON.parse(line))
      const steps = frames.filter(frame => frame.type === 'event')
      for (const step of steps) temporary.push(dirname(step.payload.logPath))
      expect(steps.map(step => step.payload.id)).toEqual(['hold'])
      expect(frames[0].type).toBe('started')
      expect(frames.filter(frame => ['result', 'error'].includes(frame.type))).toEqual([frames.at(-1)])
      expect(frames.at(-1)).toMatchObject({ type: 'error', payload: { ok: false, command: 'verify run', error: { code: 'interrupted', exitCode: 8 } } })
      expect(existsSync(marker)).toBe(false)
      await vi.waitFor(() => expect(identities.map(identityState)).toEqual(['dead', 'dead']))
    } finally {
      for (const identity of identities) processIdentity.signalVerified(identity, 'SIGKILL')
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed
    }
  }, 15_000)

  it('runs in order with full logs, real exit codes and isolated HOME; dry run writes nothing', async () => {
    const root = scratch()
    const make = (id: string, js: string, options = {}) => ({
      id, argv: ['node', '-e', js], runtime: 'node', level: 'L0', requiresBuild: false, requiresDisplay: false,
      requiresForeground: false, requiresProvider: false, mayConsumeQuota: false, evidence: 'Fixture', ...options
    })
    put(root, mapPath, JSON.stringify([{ id: 'fixture', featureDocs: [], matchGlobs: [], checks: [
      make('first', `require('node:fs').writeFileSync('receipt', process.env.HOME); console.log('first stdout'); console.error('first stderr')`),
      make('second', `const home = require('node:fs').readFileSync('receipt', 'utf8'); console.log(home); process.exit(17)`),
      make('quota', 'process.exit(99)', { level: 'L1', requiresProvider: true, mayConsumeQuota: true }),
      make('foreground', 'process.exit(99)', { level: 'L1', requiresForeground: true })
    ] }]))
    const options = { repoRoot: root, feature: 'fixture', level: 'L1' as const, onWarning: () => {} }
    const dry = await verifyRun({ ...options, dryRun: true })
    expect(dry.steps.map(step => step.status)).toEqual(['dry-run', 'dry-run', 'skipped', 'skipped'])
    expect(dry.logDir).toBeNull()
    expect(existsSync(join(root, 'receipt'))).toBe(false)
    const events: string[] = []
    const result = await verifyRun({ ...options, onStep: step => events.push(step.id) })
    if (result.logDir) temporary.push(result.logDir)
    expect(events).toEqual(['first', 'second', 'quota', 'foreground'])
    expect(result.ok).toBe(false)
    expect(result.steps.map(step => [step.status, step.exitCode])).toEqual([
      ['passed', 0], ['failed', 17], ['skipped', null], ['skipped', null]
    ])
    const firstLog = readFileSync(result.steps[0].logPath!, 'utf8').split('\n').slice(1)
    expect(firstLog).toEqual(expect.arrayContaining(['first stdout', 'first stderr']))
    const home = readFileSync(join(root, 'receipt'), 'utf8')
    expect(home).toMatch(/^\/tmp\/scry-dev-verify\/run-.*\/home-/)
    expect(existsSync(home)).toBe(false)
    expect(readFileSync(result.steps[1].logPath!, 'utf8').split('\n').slice(1)).toContain(home)
  })

  it('dynamically discovers every npm script and new top-level runnable scripts', () => {
    const { scripts } = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
    expect(verifyCatalog({ repoRoot }).packageScripts.map(entry => entry.id).sort()).toEqual(Object.keys(scripts).sort())
    const root = scratch()
    put(root, mapPath, JSON.stringify(rules))
    put(root, 'package.json', JSON.stringify({ scripts: { 'check:catalog-new': 'node scripts/check-catalog-new.mjs' } }))
    put(root, 'scripts/check-catalog-new.mjs')
    chmodSync(put(root, 'scripts/catalog-new.sh', '#!/bin/sh\n'), 0o755)
    put(root, 'scripts/nested/catalog-new.mjs')
    const result = verifyCatalog({ repoRoot: root, grep: 'CATALOG-NEW' })
    expect(result.packageScripts.map(entry => [entry.id, entry.category])).toEqual([['check:catalog-new', 'validation']])
    expect(result.executableScripts.map(entry => entry.argv)).toEqual([
      ['./scripts/catalog-new.sh'], ['node', 'scripts/check-catalog-new.mjs']
    ])
    expect(result.mappedChecks).toEqual([])
    expect(verifyCatalog({ repoRoot, grep: 'typecheck:dev-cli' }).mappedChecks).toContainEqual(
      expect.objectContaining({ feature: 'dev-cli', runtime: 'node' })
    )
  })
})

describe('development CLI packaging boundaries', () => {
  it('blocks product imports of both dev roots but permits an ordinary shared import', () => {
    const root = scratch()
    put(root, 'scripts/dev-cli/verify.mjs', 'export const flag = true\n')
    put(root, 'bin/scry-dev', '#!/bin/sh\n')
    put(root, 'src/shared/types.ts', 'export const ok = true\n')
    const ok = "import '../shared/types.js'\n"
    put(root, 'src/main/app.ts', ok)
    expect(scanAppImportBoundary(root)).toEqual([])
    put(root, 'src/main/app.ts', ok + "import '../../scripts/dev-cli/verify.mjs'\nrequire('../../bin/scry-dev')\n")
    expect(scanAppImportBoundary(root)).toEqual([
      'src/main/app.ts -> bin/scry-dev', 'src/main/app.ts -> scripts/dev-cli/verify.mjs'
    ])
  })

  it('accepts a clean shipped manifest, rejects dev CLI in both App containers and extra resource binaries', () => {
    const manifest = { asarEntries: ['/out/main/index.js'], unpackedEntries: ['node_modules/node-pty/pty.node'], binEntries: ['scry-host'] }
    expect(() => assertPackagedDevCliBoundary(manifest)).not.toThrow()
    expect(() => assertPackagedDevCliBoundary({ ...manifest, asarEntries: ['/scripts/dev-cli/index.mjs'] })).toThrow(/app\.asar:.*scripts\/dev-cli/)
    expect(() => assertPackagedDevCliBoundary({ ...manifest, asarEntries: ['/bin/scry-dev'] })).toThrow(/app\.asar:.*bin\/scry-dev/)
    expect(() => assertPackagedDevCliBoundary({ ...manifest, unpackedEntries: ['scripts/dev-cli/verify.mjs'] })).toThrow(/app\.asar\.unpacked/)
    expect(() => assertPackagedDevCliBoundary({ ...manifest, unpackedEntries: ['bin/scry-dev'] })).toThrow(/app\.asar\.unpacked/)
    for (const unexpected of ['scry-dev', 'arbitrary-extra']) {
      expect(() => assertPackagedDevCliBoundary({ ...manifest, binEntries: ['scry-host', unexpected] })).toThrow(/resources\/bin/)
    }
  })

  it.each([
    ['app.asar', 'bin/scry-dev'],
    ['app.asar.unpacked', 'scripts/dev-cli/verify.mjs'],
    ['resources/bin', 'scry-dev']
  ])('reads the %s filesystem/archive listing in the actual App checker', async (container, path) => {
    const root = scratch()
    const appPath = join(root, 'Scry.app')
    const { resources } = packagedAppLayout(appPath)
    const archiveRoot = join(root, 'archive-root')
    put(archiveRoot, 'package.json', '{}')
    put(resources, 'bin/scry-host')
    if (container === 'app.asar') put(archiveRoot, path)
    else if (container === 'app.asar.unpacked') put(resources, `app.asar.unpacked/${path}`)
    else put(resources, `bin/${path}`)
    await createPackage(archiveRoot, join(resources, 'app.asar'))
    const result = spawnSync(process.execPath, [join(repoRoot, 'scripts/check-packaged-app.mjs'), appPath], {
      cwd: root, encoding: 'utf8'
    })
    expect(result.error).toBeUndefined()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain(container === 'resources/bin'
      ? 'resources/bin must contain only scry-host' : `development CLI in ${container}:`)
    const basename = container === 'app.asar.unpacked' ? 'scripts/dev-cli' : path
    expect(result.stderr).toContain(basename)
  })

  it.each(['./opt/Scry/resources/bin/scry-dev', 'opt/Scry/resources/app.asar.unpacked/scripts/dev-cli/verify.mjs'])(
    'rejects %s through the real pacman checker CLI', (path) => {
      const root = scratch()
      const archive = put(root, 'fixture.pacman')
      put(root, 'listing', `.PKGINFO\n${path}\n`)
      const reader = put(root, 'bin/bsdtar', `#!/bin/sh
case "$1" in
  --version) printf 'fixture reader\\n' ;;
  -tf) cat listing ;;
  -xOf) printf 'pkgname = scry\\n' ;;
  *) exit 2 ;;
esac
`)
      chmodSync(reader, 0o755)
      const result = spawnSync(process.execPath, [join(repoRoot, 'scripts/check-pacman-package.mjs'), `--artifact=${archive}`], {
        cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${dirname(reader)}${delimiter}${process.env.PATH}` }
      })
      expect(result.error).toBeUndefined()
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain(`package contains development CLI: ${path}`)
    }
  )
})
