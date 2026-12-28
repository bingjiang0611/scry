import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SourceControlService } from './service'
import { ScProcess } from './process'
import { configureDependencies, readDependencySettings } from './workspace-dependencies'
import { dependencyCache, readTemplate, touchTemplate } from './dependency-cache'
import { inspectDependencyTree } from './dependency-tree'

let dir: string
let source: string
let userData: string
let service: SourceControlService
const environment = () => ({ PATH: '/usr/bin:/bin', HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' })
const git = (...args: string[]) => execFileSync('git', args, { cwd: source, env: environment(), encoding: 'utf8' }).trim()
const app = (authorizeDirectory: (path: string) => string = path => path) => new SourceControlService({
  userData, process: new ScProcess(environment), authorizeDirectory, unsettledDirectories: () => []
})
async function put(name: string, data: unknown, root = source) {
  const path = join(root, name)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, typeof data === 'string' ? data : JSON.stringify(data))
}
const path = 'node_modules/local-dep/index.js'
async function seed(version: string) {
  const project = { name: 'test-app', version: '1.0.0', dependencies: { 'local-dep': version } }
  const packages = { 'node_modules/local-dep': { version, integrity: 'sha512-opaque-' + version } }
  const common = { name: project.name, version: project.version, lockfileVersion: 3 }
  await put('package.json', project)
  await put('package-lock.json', { ...common, packages: { '': project, ...packages } })
  await put('node_modules/.package-lock.json', { ...common, packages })
  await put('node_modules/local-dep/package.json', { name: 'local-dep', version })
  await put(path, version)
}
function commit() {
  git('add', '--all')
  git('-c', 'user.name=bingjiang0611', '-c', 'user.email=307659028+bingjiang0611@users.noreply.github.com', 'commit', '-m', 'fixture')
}
async function request(cwd = source) {
  const read = await service.workspaceChoices({ cwd, kind: 'branches' })
  if (read.status !== 'available') throw new Error(read.reason)
  const { revision, repositoryId, head } = read.data
  return { cwd, workspace: { operationId: randomUUID(), intent: {
    kind: 'newWorktree' as const, repositoryId, expectedRevision: revision,
    base: { name: 'refs/heads/main', kind: 'local' as const, head: head! }, newBranch: 'test/' + randomUUID()
  } } }
}
async function create() {
  return service.prepareWorkspace(await request())
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'scry reuse ')))
  source = join(dir, 'repo')
  userData = join(dir, 'data')
  await mkdir(source)
  await mkdir(userData)
  git('init', '-b', 'main')
  await put('.gitignore', 'node_modules/\nvendor/\n.env\n')
  await put('.env', 'PRIVATE')
  service = app()
})
afterEach(async () => {
  await service.dispose()
  await rm(dir, { recursive: true, force: true })
})

describe('automatic worktree dependency preparation', { timeout: 45_000 }, () => {
  it('skips a broken npm installation without publishing it or keeping a cache', async () => {
    await seed('1.0.0')
    await put('node_modules/local-dep/package.json', { name: 'local-dep', version: '1.0.0', main: 'dist/index.js' })
    commit()
    const result = await create()
    expect(result.dependencies).toEqual({ status: 'skipped', reason: 'mismatch' })
    await expect(lstat(join(result.cwd, 'node_modules'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readTemplate(await dependencyCache(userData, await service.git.identity(source)))).toBeNull()
  })

  it('copies an installed project on first use, reuses the pristine cache after restart and preserves a replayed result', async () => {
    await seed('1.0.0')
    commit()
    const input = await request()
    const first = await service.prepareWorkspace(input)
    expect(first.dependencies).toMatchObject({ status: 'reused', source: 'project' })
    expect(await readFile(join(first.cwd, path), 'utf8')).toBe('1.0.0')
    expect((await lstat(join(first.cwd, path))).ino).not.toBe((await lstat(join(source, path))).ino)
    expect(await lstat(join(first.cwd, '.env')).catch(() => null)).toBeNull()
    await put(path, 'local edit', first.cwd)
    expect(await readFile(join(source, path), 'utf8')).toBe('1.0.0')
    await service.dispose()
    service = app()
    await request()
    expect(await service.prepareWorkspace(input)).toEqual(first)
    expect(await readFile(join(first.cwd, path), 'utf8')).toBe('local edit')
    await rm(join(source, 'node_modules'), { recursive: true })
    const next = await create()
    expect(next.dependencies).toMatchObject({ status: 'reused', source: 'cache' })
    expect(await readFile(join(next.cwd, path), 'utf8')).toBe('1.0.0')
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(3)
  })

  it('invalidates a stale lock, rebuilds from a matching installation and keeps disabled and cleared settings scoped', async () => {
    await seed('1.0.0')
    commit()
    const old = await create()
    await put('package-lock.json', { lockfileVersion: 3, packages: {} })
    commit()
    const skipped = await create()
    expect(skipped.dependencies).toMatchObject({ status: 'skipped' })
    expect(await lstat(join(skipped.cwd, 'node_modules')).catch(() => null)).toBeNull()
    await seed('2.0.0')
    commit()
    const updated = await create()
    expect(updated.dependencies).toMatchObject({ status: 'reused', source: 'project' })
    expect(await readFile(join(updated.cwd, path), 'utf8')).toBe('2.0.0')
    expect(await readFile(join(old.cwd, path), 'utf8')).toBe('1.0.0')
    const repo = await service.git.identity(source)
    const linked = await service.git.identity(updated.cwd)
    await configureDependencies(userData, linked, { action: 'reuse', enabled: false, repositoryId: linked.id })
    await service.dispose()
    service = app()
    expect((await readDependencySettings(userData, repo)).enabled).toBe(false)
    const off = await create()
    expect(off.dependencies).toEqual({ status: 'skipped', reason: 'disabled' })
    expect(await lstat(join(off.cwd, 'node_modules')).catch(() => null)).toBeNull()
    await configureDependencies(userData, repo, { action: 'clear', repositoryId: repo.id })
    expect(await readDependencySettings(userData, linked)).toEqual({ enabled: false, bytes: null, cachedAt: null })
    expect(await readFile(join(updated.cwd, path), 'utf8')).toBe('2.0.0')
  })

  it('never installs, follows a redirected dependency root, or copies unmanaged secrets', async () => {
    await seed('1.0.0')
    await put('package.json', { name: 'test-app', version: '1.0.0', dependencies: { 'local-dep': '1.0.0' }, scripts: {
      postinstall: 'touch should-never-run'
    } })
    commit()
    await put('node_modules/local-dep/.env', 'secret')
    const unsafe = await create()
    expect(unsafe.dependencies).toMatchObject({ status: 'skipped', reason: 'unsafe' })
    await rm(join(source, 'node_modules'), { recursive: true })
    const missing = await create()
    expect(missing.dependencies).toMatchObject({ status: 'skipped', reason: 'not-installed' })
    await symlink(dir, join(source, 'node_modules'))
    const link = await create()
    expect(link.dependencies).toMatchObject({ status: 'skipped', reason: 'unsafe' })
    for (const root of [unsafe.cwd, missing.cwd, link.cwd]) {
      expect(await lstat(join(root, 'node_modules')).catch(() => null)).toBeNull()
      expect(await lstat(join(root, 'should-never-run')).catch(() => null)).toBeNull()
    }
  })

  it('copies a pnpm installation with relative links and rejects a different installed lock', async () => {
    const lock = "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      demo:\n        specifier: ^1.0.0\n        version: 1.0.0\nsnapshots:\n  demo@1.0.0: {}\n"
    await put('package.json', { name: 'app', dependencies: { demo: '^1.0.0' } })
    await put('pnpm-lock.yaml', lock)
    const pkg = '.pnpm/demo@1.0.0/node_modules/demo'
    await put('node_modules/' + pkg + '/package.json', { name: 'demo', version: '1.0.0' })
    await symlink(pkg, join(source, 'node_modules/demo'))
    await put('node_modules/.pnpm/lock.yaml', 'different')
    commit()
    expect((await create()).dependencies).toEqual({ status: 'skipped', reason: 'mismatch' })
    await put('node_modules/.pnpm/lock.yaml', lock)
    await rm(join(source, 'node_modules/demo'))
    expect((await create()).dependencies?.status).toBe('skipped')
    await symlink(pkg, join(source, 'node_modules/demo'))
    const target = await create()
    expect(target.dependencies).toMatchObject({ status: 'reused', source: 'project' })
    expect(await realpath(join(target.cwd, 'node_modules/demo'))).toBe(join(target.cwd, 'node_modules', pkg))
    await put('package.json', { name: 'app', dependencies: { demo: '^2.0.0' } })
    commit()
    expect((await create()).dependencies).toMatchObject({ status: 'skipped', reason: 'mismatch' })
  })

  it('requires both the reachable pnpm package and its link before publishing or caching', async () => {
    const lock = {
      lockfileVersion: '9.0',
      importers: { '.': { dependencies: { 'is-odd': { specifier: '3.0.1', version: '3.0.1' } } } },
      snapshots: { 'is-odd@3.0.1': { dependencies: { 'is-number': '6.0.0' } }, 'is-number@6.0.0': {} }
    }
    await put('package.json', { dependencies: { 'is-odd': '3.0.1' } })
    await put('pnpm-lock.yaml', lock)
    await put('node_modules/.pnpm/lock.yaml', lock)
    const parent = '.pnpm/is-odd@3.0.1/node_modules'
    const child = '.pnpm/is-number@6.0.0/node_modules/is-number'
    await put('node_modules/' + parent + '/is-odd/package.json', { name: 'is-odd', version: '3.0.1' })
    await symlink(parent + '/is-odd', join(source, 'node_modules/is-odd'))
    commit()
    const partial = await create()
    expect(partial.dependencies).toEqual({ status: 'skipped', reason: 'mismatch' })
    await expect(lstat(join(partial.cwd, 'node_modules'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await readDependencySettings(userData, await service.git.identity(source))).cachedAt).toBeNull()
    await put('node_modules/' + child + '/package.json', { name: 'is-number', version: '6.0.0' })
    expect((await create()).dependencies).toEqual({ status: 'skipped', reason: 'mismatch' })
    await symlink('../../is-number@6.0.0/node_modules/is-number', join(source, 'node_modules', parent, 'is-number'))
    const ready = await create()
    expect(ready.dependencies).toMatchObject({ status: 'reused', source: 'project' })
    expect(await realpath(join(ready.cwd, 'node_modules', parent, 'is-number'))).toBe(join(ready.cwd, 'node_modules', child))
  })

  it('requires the complete Composer installation and refreshes when references change', async () => {
    const pkg = { name: 'org/pkg', version: '1.0.0', dist: { reference: 'abc' } }
    await put('composer.json', { require: { 'org/pkg': '^1' } })
    await put('composer.lock', { 'content-hash': '0d72a951f4b71c00b8bbda2009083ebc', packages: [pkg] })
    await put('vendor/org/pkg/composer.json', { name: 'org/pkg' })
    for (const file of ['autoload.php', 'composer/ClassLoader.php', 'composer/autoload_real.php', 'composer/autoload_static.php',
      'composer/autoload_classmap.php', 'composer/autoload_namespaces.php', 'composer/autoload_psr4.php', 'composer/installed.php',
      'composer/InstalledVersions.php']) await put('vendor/' + file, '<?php // generated\n')
    await put('vendor/composer/installed.json', { packages: [{ ...pkg, dist: { reference: 'def' } }] })
    commit()
    expect((await create()).dependencies).toEqual({ status: 'skipped', reason: 'mismatch' })
    await put('vendor/composer/installed.json', { packages: [pkg] })
    await rm(join(source, 'vendor/org/pkg/composer.json'))
    expect((await create()).dependencies?.status).toBe('skipped')
    await put('vendor/org/pkg/composer.json', { name: 'org/pkg' })
    await rm(join(source, 'vendor/autoload.php'))
    expect((await create()).dependencies).toEqual({ status: 'skipped', reason: 'mismatch' })
    await put('vendor/autoload.php', '<?php // entry\n')
    await rm(join(source, 'vendor/composer/autoload_real.php'))
    expect((await create()).dependencies).toEqual({ status: 'skipped', reason: 'mismatch' })
    await put('vendor/composer/autoload_real.php', '<?php // generated\n')
    await put('vendor/org/extra/composer.json', { name: 'org/extra' })
    expect((await create()).dependencies).toEqual({ status: 'skipped', reason: 'mismatch' })
    await rm(join(source, 'vendor/org/extra'), { recursive: true })
    const target = await create()
    expect(target.dependencies).toMatchObject({ status: 'reused', source: 'project' })
    expect(await readFile(join(target.cwd, 'vendor/org/pkg/composer.json'), 'utf8')).toContain('org/pkg')
    // Simulate a previously cached --no-autoloader install with a matching digest.
    const cache = await dependencyCache(userData, await service.git.identity(source))
    const previous = (await readTemplate(cache))!
    const saved = join(cache.bucket, previous.directory)
    await rm(join(saved, 'autoload.php'))
    await touchTemplate(cache, { ...previous, ...await inspectDependencyTree(saved) })
    await rm(join(source, 'vendor/autoload.php'))
    expect((await create()).dependencies).toEqual({ status: 'skipped', reason: 'mismatch' })
    expect(await readTemplate(cache)).toBeNull()
    await put('vendor/autoload.php', '<?php // entry\n')
    await put('composer.json', { require: { 'org/pkg': '^1', 'other/new': '^2.0' } })
    commit()
    expect((await create()).dependencies).toMatchObject({ status: 'skipped', reason: 'mismatch' })
  })

  it('checks physical npm names even for equal versions and permits locked aliases', async () => {
    await seed('1.0.0')
    commit()
    await put('node_modules/local-dep/package.json', { name: 'different', version: '1.0.0' })
    expect((await create()).dependencies).toEqual({ status: 'skipped', reason: 'mismatch' })
    const project = { name: 'test-app', version: '1.0.0', dependencies: { 'local-dep': 'npm:different@^1' } }
    const packages = { 'node_modules/local-dep': { name: 'different', version: '1.0.0' } }
    await put('package.json', project)
    await put('package-lock.json', { lockfileVersion: 3, packages: { '': project, ...packages } })
    await put('node_modules/.package-lock.json', { lockfileVersion: 3, packages })
    commit()
    expect((await create()).dependencies).toMatchObject({ status: 'reused', source: 'project' })
  })

  it('does not accept a partial npm installation missing a required transitive package', async () => {
    await seed('1.0.0')
    const lock = JSON.parse(await readFile(join(source, 'package-lock.json'), 'utf8'))
    const nested = 'node_modules/local-dep/node_modules/sub-dep'
    lock.packages[nested] = { version: '1.0.0' }
    await put('package-lock.json', lock)
    commit()
    expect((await create()).dependencies).toEqual({ status: 'skipped', reason: 'mismatch' })
    const { '': _root, ...packages } = lock.packages
    await put('node_modules/.package-lock.json', { lockfileVersion: 3, packages })
    expect((await create()).dependencies).toEqual({ status: 'skipped', reason: 'mismatch' })
    await put(nested + '/package.json', { name: 'sub-dep', version: '1.1.0' })
    expect((await create()).dependencies).toEqual({ status: 'skipped', reason: 'mismatch' })
    await put(nested + '/package.json', { name: 'sub-dep', version: '1.0.0' })
    expect((await create()).dependencies).toMatchObject({ status: 'reused' })
  })

  it('removes a damaged or expired template even if there is no replacement', async () => {
    await seed('1.0.0')
    commit()
    const repo = await service.git.identity(source)
    const cache = await dependencyCache(userData, repo)
    for (const damage of ['corrupt', 'expire']) {
      await seed('1.0.0')
      expect((await create()).dependencies).toMatchObject({ status: 'reused', source: 'project' })
      const row = (await readTemplate(cache))!
      await rm(join(source, 'node_modules'), { recursive: true })
      if (damage === 'corrupt') await put(row.directory + '/local-dep/index.js', 'damaged', cache.bucket)
      else await put('current.json', { ...row, usedAt: Date.now() - 31 * 86400_000 }, cache.bucket)
      const skipped = await create()
      expect(skipped.dependencies).toMatchObject({ status: 'skipped' })
      await expect(lstat(join(skipped.cwd, 'node_modules'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readDependencySettings(userData, repo)).toMatchObject({ bytes: null, cachedAt: null })
      await expect(lstat(join(cache.bucket, row.directory))).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })

  it('keeps a damaged preference off until the user explicitly enables it', async () => {
    await seed('1.0.0')
    commit()
    const repo = await service.git.identity(source)
    await configureDependencies(userData, repo, { action: 'reuse', enabled: false, repositoryId: repo.id })
    const cache = await dependencyCache(userData, repo)
    await put('settings.json', '{', cache.bucket)
    expect((await readDependencySettings(userData, repo)).enabled).toBe(false)
    expect((await create()).dependencies).toEqual({ status: 'skipped', reason: 'disabled' })
    await configureDependencies(userData, repo, { action: 'reuse', enabled: true, repositoryId: repo.id })
    expect((await create()).dependencies).toMatchObject({ status: 'reused' })
  })

  it('can seed from the recorded primary project after opting back in, only while it is still authorized', async () => {
    await seed('1.0.0')
    commit()
    const repo = await service.git.identity(source)
    await configureDependencies(userData, repo, { action: 'reuse', enabled: false, repositoryId: repo.id })
    const empty = await create()
    await configureDependencies(userData, repo, { action: 'reuse', enabled: true, repositoryId: repo.id })
    await service.dispose()
    service = app(path => {
      if (path === source) throw new Error('revoked')
      return path
    })
    const blocked = await service.prepareWorkspace(await request(empty.cwd))
    expect(blocked.dependencies?.status).toBe('skipped')
    await expect(lstat(join(blocked.cwd, 'node_modules'))).rejects.toMatchObject({ code: 'ENOENT' })
    await service.dispose()
    service = app()
    const next = await service.prepareWorkspace(await request(empty.cwd))
    expect(next.dependencies).toMatchObject({ status: 'reused', source: 'project' })
    expect(await readFile(join(next.cwd, path), 'utf8')).toBe('1.0.0')
    await expect(lstat(join(empty.cwd, 'node_modules'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not populate unignored dependencies on a new branch', async () => {
    await seed('1.0.0')
    commit()
    await put('.gitignore', '.env\n')
    git('add', '.gitignore')
    git('-c', 'user.name=bingjiang0611', '-c', 'user.email=307659028+bingjiang0611@users.noreply.github.com', 'commit', '-m', 'ignore change')
    const target = await create()
    expect(target.dependencies).toMatchObject({ status: 'skipped' })
    expect(git('-C', target.cwd, 'status', '--porcelain')).toBe('')
    await expect(lstat(join(target.cwd, 'node_modules'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
