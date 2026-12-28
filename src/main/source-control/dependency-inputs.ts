import { createHash } from 'node:crypto'
import { lstat, opendir, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DependencySkip, localBytes, missing, parse, record } from './dependency-files'
import { verifyNpm } from './dependency-npm'
import { verifyComposerMaps } from './dependency-composer'
import { verifyPnpm } from './dependency-pnpm'
import type { PnpmShim } from './dependency-pnpm-commands'
import { UnsafeDependencyTreeError } from './dependency-tree'

const formats = [
  { lock: 'package-lock.json', manifest: 'package.json', directory: 'node_modules', marker: '.package-lock.json' },
  { lock: 'pnpm-lock.yaml', manifest: 'package.json', directory: 'node_modules', marker: '.pnpm/lock.yaml' },
  { lock: 'composer.lock', manifest: 'composer.json', directory: 'vendor', marker: 'composer/installed.json' }
] as const

const maxLock = 8 * 1024 * 1024
export type DependencyInputs = typeof formats[number] & { root: string; key: string; lockBytes: Buffer; project: Record<string, unknown> }

export async function dependencyInputs(root: string): Promise<DependencyInputs> {
  const candidates = []
  for (const format of formats) {
    const lockBytes = await localBytes(join(root, format.lock), maxLock)
    if (lockBytes?.length) candidates.push({ ...format, lockBytes })
  }
  if (candidates.length !== 1) throw new DependencySkip('unsupported')
  const selected = candidates[0]
  const manifest = await localBytes(join(root, selected.manifest), 1024 * 1024)
  if (!manifest) throw new DependencySkip('mismatch')
  const project = parse(manifest)
  if (selected.manifest === 'package.json') {
    if (project.workspaces) throw new DependencySkip('unsupported')
    for (const name of ['npm-shrinkwrap.json', 'yarn.lock', 'bun.lock', 'bun.lockb', 'pnpm-workspace.yaml']) {
      if (await lstat(join(root, name)).catch(error => { if (!missing(error)) throw error })) throw new DependencySkip('unsupported')
    }
  }
  const hash = createHash('sha256').update(JSON.stringify([1, selected.lock, process.platform, process.arch, process.versions.modules]))
  const add = (value?: Buffer) => {
    hash.update(JSON.stringify(value?.length ?? null))
    if (value) hash.update(value)
  }
  add(manifest)
  add(selected.lockBytes)
  if (selected.manifest === 'package.json') add(await localBytes(join(root, '.npmrc'), 128 * 1024))
  return { ...selected, root, project, key: hash.digest('hex') }
}

// Match Composer Locker::getContentHash, including PHP's default JSON escaping.
// This is the format's freshness check. It does not authenticate installed files.
function composerHash(project: Record<string, unknown>): string {
  const fields = ['conflict', 'extra', 'minimum-stability', 'name', 'prefer-stable', 'provide',
    'replace', 'repositories', 'require', 'require-dev', 'version']
  const settings = record(project.config ?? {})
  const config = { platform: settings.platform, policy: settings.policy }
  const values: Record<string, unknown> = {}
  if (config.platform !== undefined || config.policy !== undefined) values.config = config
  for (const key of fields) if (Object.hasOwn(project, key)) values[key] = project[key]
  const sorted = Object.fromEntries(Object.keys(values).sort().map(key => [key, values[key]]))
  const encoded = JSON.stringify(sorted, (_key, value) =>
    value && typeof value === 'object' && !Object.keys(value).length ? [] : value)
    .replaceAll('/', '\\/').replace(/[^\x00-\x7f]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
  return createHash('md5').update(encoded).digest('hex')
}

function composerPackages(value: unknown): Map<string, string> {
  if (!Array.isArray(value)) throw new DependencySkip('mismatch')
  const items = new Map<string, string>()
  for (const item of value) {
    const { name, version, dist, source } = record(item)
    if (typeof name !== 'string' || !/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(name) ||
        typeof version !== 'string' || items.has(name)) throw new DependencySkip('mismatch')
    items.set(name, JSON.stringify([version, record(dist ?? {}).reference, record(source ?? {}).reference]))
  }
  return items
}

async function verifyComposerDirectories(root: string, installed: ReadonlyMap<string, string>): Promise<void> {
  // Standard Composer installations use vendor/<vendor>/<package>. Generated
  // loader files share vendor/composer with packages published under composer/*.
  const vendors = new Set(['composer', 'bin', ...[...installed.keys()].map(name => name.split('/')[0])])
  let count = 0
  for await (const owner of await opendir(root)) {
    if (owner.isFile() && ['autoload.php', '.gitignore', '.htaccess'].includes(owner.name)) continue
    if (!owner.isDirectory() || !vendors.has(owner.name)) throw new DependencySkip('mismatch')
    for await (const entry of await opendir(join(root, owner.name))) {
      if (++count > 8192) throw new DependencySkip('unsupported')
      if ((owner.name === 'composer' || owner.name === 'bin') && !entry.isDirectory()) continue
      if (!entry.isDirectory() || !installed.has(owner.name + '/' + entry.name)) throw new DependencySkip('mismatch')
    }
  }
}

async function verifyComposerLoader(root: string, input: DependencyInputs): Promise<void> {
  // Composer can produce a complete package inventory with --no-autoloader.
  // Check the standard generated PHP files without executing any of them.
  const maps = new Map<string, string>()
  const files = ['autoload.php', 'composer/ClassLoader.php', 'composer/autoload_real.php', 'composer/autoload_static.php',
    'composer/autoload_classmap.php', 'composer/autoload_namespaces.php', 'composer/autoload_psr4.php',
    'composer/installed.php', 'composer/InstalledVersions.php', 'composer/autoload_files.php']
  for (const name of files) {
    const bytes = await localBytes(join(root, name), maxLock)
    if (!bytes && name === 'composer/autoload_files.php') continue
    if (!bytes || bytes.subarray(0, 5).toString('ascii') !== '<?php') throw new DependencySkip('mismatch')
    if (name.startsWith('composer/autoload_')) maps.set(name.slice('composer/'.length), bytes.toString())
    if (name === 'composer/autoload_real.php' && bytes.includes('/platform_check.php'))
      files.push('composer/platform_check.php')
  }
  await verifyComposerMaps(input.root, input.project, maps)
}

// An existing directory alone is not evidence that it belongs to these inputs.
export async function verifyInstallation(root: string, input: DependencyInputs): Promise<PnpmShim[]> {
  const info = await lstat(root).catch(error => { if (!missing(error)) throw error })
  if (!info) throw new DependencySkip('not-installed')
  if (!info.isDirectory() || await realpath(root) !== resolve(root)) throw new UnsafeDependencyTreeError()
  const marker = await localBytes(join(root, input.marker), maxLock)
  if (!marker) throw new DependencySkip('mismatch')
  switch (input.lock) {
    case 'package-lock.json':
      await verifyNpm(root, input.project, input.lockBytes, marker)
      break
    case 'pnpm-lock.yaml':
      if (!marker.equals(input.lockBytes)) throw new DependencySkip('mismatch')
      return verifyPnpm(root, input.project, marker)
    case 'composer.lock': {
      const lock = parse(input.lockBytes)
      if (lock['content-hash'] !== composerHash(input.project)) throw new DependencySkip('mismatch')
      const expected = new Map([...composerPackages(lock.packages), ...composerPackages(lock['packages-dev'] ?? [])])
      const installed = composerPackages(parse(marker).packages)
      if (!installed.size || installed.size !== expected.size) throw new DependencySkip('mismatch')
      if (installed.size > 2048) throw new DependencySkip('unsupported')
      for (const [name, id] of installed) {
        if (id !== expected.get(name)) throw new DependencySkip('mismatch')
        const file = await localBytes(join(root, name, 'composer.json'), 1024 * 1024)
        if (!file || parse(file).name !== name) throw new DependencySkip('mismatch')
      }
      await verifyComposerDirectories(root, installed)
      await verifyComposerLoader(root, input)
      break
    }
  }
  return []
}
