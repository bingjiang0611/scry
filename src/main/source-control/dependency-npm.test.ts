import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { dependencyInputs, verifyInstallation } from './dependency-inputs'

let project: string
let root: string
const nested = 'other/node_modules'

async function verify() {
  await verifyInstallation(root, await dependencyInputs(project))
}

async function link(command: string, target: string) {
  const path = join(root, command)
  await mkdir(dirname(path), { recursive: true })
  await rm(path, { force: true })
  await symlink(relative(dirname(path), join(root, target)), path)
}

beforeEach(async () => {
  project = await realpath(await mkdtemp(join(tmpdir(), 'scry-npm-tools-')))
  root = join(project, 'node_modules')
  const manifest = { dependencies: { '@org/tool': '1.0.0', alias: 'npm:@org/real@1.0.0', other: '1.0.0' } }
  const packages: Record<string, unknown> = {}
  async function add(dir: string, name: string, command: string, target: string, shorthand = false) {
    const bin = { [command]: target }
    packages['node_modules/' + dir] = { version: '1.0.0', name, bin }
    const file = join(root, dir, target)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    await writeFile(join(root, dir, 'package.json'), JSON.stringify({
      name, version: '1.0.0', bin: shorthand ? './' + target : bin
    }))
  }
  await add('@org/tool', '@org/tool', 'tool', 'bin/cli.js', true)
  await add('alias', '@org/real', 'real', 'entry.js', true)
  await add('other', 'other', 'other', 'run')
  await add('provider-two', 'provider-two', 'tool', 'cli.js')
  await add(nested + '/sub', 'sub', 'tool', 'entry.js')
  await link('.bin/tool', '@org/tool/bin/cli.js')
  await link('.bin/real', 'alias/entry.js')
  await link('.bin/other', 'other/run')
  await link(nested + '/.bin/tool', nested + '/sub/entry.js')
  await writeFile(join(project, 'package.json'), JSON.stringify(manifest))
  await writeFile(join(project, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': manifest, ...packages } }))
  await writeFile(join(root, '.package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }))
})

afterEach(async () => {
  await rm(project, { recursive: true, force: true })
})

it.each([
  ['main', './dist/index.js', 'dist/index.js'],
  ['main', 'dist/start', 'dist/start.js'],
  ['main', './dist', 'dist/index.js'],
  ['module', 'dist/index.mjs', 'dist/index.mjs'],
  ['exports', './dist/index.cjs', 'dist/index.cjs']
])('checks the declared %s entry %s without loading it', async (field, entry, file) => {
  const rootPackage = join(root, 'other')
  const path = join(rootPackage, 'package.json')
  const pkg = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(path, JSON.stringify({ ...pkg, [field]: entry }))
  await expect(verify()).rejects.toMatchObject({ reason: 'mismatch' })
  await mkdir(join(rootPackage, 'dist'))
  await writeFile(join(rootPackage, file), 'throw new Error("do not execute")')
  await expect(verify()).resolves.toBeUndefined()
  await rm(join(rootPackage, file))
  await symlink(join(project, 'package.json'), join(rootPackage, file))
  await expect(verify()).rejects.toThrow()
})

it('allows packages with no main and validates the literal subpaths they export', async () => {
  const manifest = join(root, 'other/package.json')
  const pkg = JSON.parse(await readFile(manifest, 'utf8'))
  await writeFile(manifest, JSON.stringify({ ...pkg, main: false, exports: {
    './get': './get.js', './package.json': './package.json', './private/*': null
  } }))
  const file = join(root, 'other/get.js')
  await writeFile(file, 'throw new Error("not executed")')
  await expect(verify()).resolves.toBeUndefined()
  await rm(file)
  await expect(verify()).rejects.toMatchObject({ reason: 'mismatch' })
})

it('accepts scoped shorthand, an npm alias and either declared owner at the same level', async () => {
  await expect(verify()).resolves.toBeUndefined()
  await link('.bin/tool', 'provider-two/cli.js')
  await expect(verify()).resolves.toBeUndefined()
})

it.each(['.bin/tool', '.bin/real', nested + '/.bin/tool', '@org/tool/bin/cli.js'])(
  'rejects an installation missing %s even when the npm records agree', async path => {
    await rm(join(root, path))
    await expect(verify()).rejects.toMatchObject({ reason: 'mismatch' })
  }
)

it.each([
  ['.bin/tool', 'other/run'],
  ['.bin/tool', nested + '/sub/entry.js'],
  [nested + '/.bin/tool', 'provider-two/cli.js'],
  ['.bin/unknown', 'other/run'],
  [nested + '/sub/node_modules/.bin/unknown', 'other/run']
])('refuses an unowned link %s to %s', async (command, target) => {
  await link(command, target)
  await expect(verify()).rejects.toMatchObject({ reason: 'mismatch' })
})

it('refuses non-executable tools and plain file shims', async () => {
  await chmod(join(root, 'alias/entry.js'), 0o644)
  await expect(verify()).rejects.toThrow()
  await chmod(join(root, 'alias/entry.js'), 0o755)
  await rm(join(root, '.bin/real'))
  await writeFile(join(root, '.bin/real'), 'unexpected', { mode: 0o755 })
  await expect(verify()).rejects.toThrow()
})

it.each(['.package-lock.json', '../package-lock.json', 'other/package.json'])(
  'rejects a command declaration changed only in %s', async path => {
    const file = join(root, path)
    const data = JSON.parse(await readFile(file, 'utf8'))
    const row = data.packages ? data.packages['node_modules/other'] : data
    row.bin = { other: 'different' }
    await writeFile(file, JSON.stringify(data))
    await expect(verify()).rejects.toMatchObject({ reason: 'mismatch' })
  }
)

it('rejects redirected command directories, targets and intermediate folders', async () => {
  const commands = join(root, '.bin')
  await rename(commands, join(project, 'old-bin'))
  await symlink('../old-bin', commands)
  await expect(verify()).rejects.toThrow()
  await rm(commands)
  await rename(join(project, 'old-bin'), commands)
  await link('alias/entry.js', 'other/run')
  await expect(verify()).rejects.toThrow()
  await rm(join(root, 'alias/entry.js'))
  await writeFile(join(root, 'alias/entry.js'), 'restored', { mode: 0o755 })
  const directory = join(root, '@org/tool/bin')
  await rename(directory, join(project, 'old-target'))
  await symlink(join(project, 'old-target'), directory)
  await expect(verify()).rejects.toThrow()
})
