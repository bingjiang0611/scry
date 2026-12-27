import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { dependencyInputs, verifyInstallation } from './dependency-inputs'

let project: string
let root: string
let plugin: string
let peer: string
let peerLink: string

async function linkPackage(link: string, destination: string) {
  await mkdir(dirname(link), { recursive: true })
  await symlink(relative(dirname(link), destination), link)
}

async function manifest(path: string, name: string, version: string) {
  await mkdir(path, { recursive: true })
  await writeFile(join(path, 'package.json'), JSON.stringify({ name, version }))
}

async function verify() {
  await verifyInstallation(root, await dependencyInputs(project))
}

beforeEach(async () => {
  project = await realpath(await mkdtemp(join(tmpdir(), 'scry-pnpm-')))
  root = join(project, 'node_modules')
  const modules = (folder: string) => join(root, '.pnpm', folder, 'node_modules')
  const demo = join(modules('demo@1.0.0'), 'demo')
  const pluginModules = modules('@org+plugin@2.0.0_@org+peer@3.0.0')
  plugin = join(pluginModules, '@org/plugin')
  peer = join(modules('@org+peer@3.0.0'), '@org/peer')
  peerLink = join(pluginModules, '@org/peer')
  await manifest(demo, 'demo', '1.0.0')
  await manifest(plugin, '@org/plugin', '2.0.0')
  await manifest(peer, '@org/peer', '3.0.0')
  await linkPackage(join(root, 'demo'), demo)
  await linkPackage(join(root, '@org/peer'), peer)
  await linkPackage(join(dirname(demo), '@org/plugin'), plugin)
  await linkPackage(peerLink, peer)
  const dependencies = { demo: '1.0.0', '@org/peer': '3.0.0' }
  const lock = JSON.stringify({
    lockfileVersion: '9.0',
    importers: { '.': {
      dependencies: {
        demo: { specifier: '1.0.0', version: '1.0.0' },
        '@org/peer': { specifier: '3.0.0', version: '3.0.0' }
      },
      optionalDependencies: { native: { specifier: '^5.0.0', version: '5.1.0' } }
    } },
    snapshots: {
      'demo@1.0.0': { dependencies: { '@org/plugin': '2.0.0(@org/peer@3.0.0)' } },
      '@org/plugin@2.0.0(@org/peer@3.0.0)': { dependencies: { '@org/peer': '3.0.0' } },
      '@org/peer@3.0.0': { optionalDependencies: { 'platform-only': '4.0.0' } },
      'platform-only@4.0.0': {},
      'native@5.1.0': {}
    }
  })
  await writeFile(join(project, 'package.json'), JSON.stringify({ dependencies, optionalDependencies: { native: '^5.0.0' } }))
  await writeFile(join(project, 'pnpm-lock.yaml'), lock)
  await writeFile(join(root, '.pnpm/lock.yaml'), lock)
})

afterEach(async () => {
  await rm(project, { recursive: true, force: true })
})

it('rejects a transitive package missing its declared entry, even with an intact pnpm store link', async () => {
  const file = join(plugin, 'package.json')
  const pkg = JSON.parse(await readFile(file, 'utf8'))
  await writeFile(file, JSON.stringify({ ...pkg, main: 'index.cjs' }))
  await expect(verify()).rejects.toMatchObject({ reason: 'mismatch' })
  await writeFile(join(plugin, 'index.cjs'), 'throw new Error("not executed")')
  await expect(verifyInstallation(root, await dependencyInputs(project))).resolves.toEqual([])
})

it('does not reuse a missing, switched or unowned pnpm command', async () => {
  const pkg = join(root, '.pnpm/demo@1.0.0/node_modules/demo')
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0', bin: 'cli.js' }))
  await writeFile(join(pkg, 'cli.js'), '#!/usr/bin/env node\n', { mode: 0o755 })
  await expect(verify()).rejects.toThrow()
  await mkdir(join(root, '.bin'))
  const tool = join(root, '.bin/demo')
  await writeFile(tool, '#!/bin/sh\nexec node "$basedir/../other/cli.js" "$@"\n', { mode: 0o755 })
  await expect(verify()).rejects.toThrow()
  await rm(tool)
  await symlink('../demo/cli.js', tool)
  await expect(verify()).resolves.toBeUndefined()
  const inner = join(pkg, 'node_modules/.bin')
  await mkdir(inner, { recursive: true })
  await writeFile(join(inner, 'demo'), '#!/bin/sh\nexec node "$basedir/../../cli.js" "$@"\n', { mode: 0o755 })
  await expect(verify()).resolves.toBeUndefined()
  await symlink('../../cli.js', join(inner, 'unowned'))
  await expect(verify()).rejects.toThrow()
  await rm(join(inner, 'unowned'))
  await symlink('../demo/cli.js', join(root, '.bin/old'))
  await expect(verify()).rejects.toThrow()
})

it('validates every required peer edge even when the same package was already verified at the root', async () => {
  await expect(verify()).resolves.toBeUndefined()
  await rm(peerLink)
  await expect(verify()).rejects.toMatchObject({ reason: 'mismatch' })
})

it('checks the identity of the scoped dependency in its selected peer context', async () => {
  await manifest(plugin, '@org/plugin', '2.0.1')
  await expect(verify()).rejects.toMatchObject({ reason: 'mismatch' })
  await manifest(plugin, '@org/other', '2.0.0')
  await expect(verify()).rejects.toMatchObject({ reason: 'mismatch' })
})

it('rejects a required peer link to a different tree even with a matching manifest', async () => {
  const outside = join(project, 'outside')
  await manifest(outside, '@org/peer', '3.0.0')
  await rm(peerLink)
  await linkPackage(peerLink, outside)
  await expect(verify()).rejects.toThrow()
})

it('refuses a redirected virtual store package directory', async () => {
  const outside = join(project, 'outside')
  await manifest(outside, '@org/plugin', '2.0.0')
  await rm(plugin, { recursive: true })
  await linkPackage(plugin, outside)
  await expect(verify()).rejects.toThrow()
})

it('accepts pnpm metadata, a private hoist, and an installed optional dependency', async () => {
  const optional = join(root, '.pnpm/platform-only@4.0.0/node_modules/platform-only')
  await manifest(optional, 'platform-only', '4.0.0')
  await linkPackage(join(dirname(dirname(peer)), 'platform-only'), optional)
  await linkPackage(join(root, '.pnpm/node_modules/@org/plugin'), plugin)
  await mkdir(join(root, '.bin'))
  await writeFile(join(root, '.modules.yaml'), 'nodeLinker: isolated\n')
  await expect(verify()).resolves.toBeUndefined()
  await manifest(optional, 'platform-only', '3.0.0')
  await expect(verify()).rejects.toMatchObject({ reason: 'mismatch' })
})

it('allows an absent or matching direct optional package, but not a stale copy of it', async () => {
  await expect(verify()).resolves.toBeUndefined()
  const optional = join(root, '.pnpm/native@5.1.0/node_modules/native')
  await manifest(optional, 'native', '5.1.0')
  await linkPackage(join(root, 'native'), optional)
  await expect(verify()).resolves.toBeUndefined()
  await rm(join(root, 'native'))
  await expect(verify()).rejects.toMatchObject({ reason: 'mismatch' })
})

it.each([
  'leftover',
  '@org/leftover',
  '.pnpm/leftover@0.1.0/node_modules/leftover',
  '.pnpm/demo@1.0.0/node_modules/leftover',
  '.pnpm/demo@1.0.0/node_modules/demo/node_modules/leftover',
  '.pnpm/node_modules/leftover'
])('refuses an unlisted package at %s even with matching pnpm locks', async path => {
  await manifest(join(root, path), 'leftover', '0.1.0')
  await expect(verify()).rejects.toMatchObject({ reason: 'mismatch' })
})

it.each(['old', '@org/old', '.pnpm/node_modules/@org/old', '.pnpm/demo@1.0.0/node_modules/old'])(
  'refuses a stale alias at %s pointing at a valid package', async path => {
    await linkPackage(join(root, path), plugin)
    await expect(verify()).rejects.toMatchObject({ reason: 'mismatch' })
  }
)

it('does not accept a private hoist to a different package', async () => {
  await linkPackage(join(root, '.pnpm/node_modules/@org/plugin'), peer)
  await expect(verify()).rejects.toMatchObject({ reason: 'mismatch' })
})
