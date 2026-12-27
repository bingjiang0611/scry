import { lstat, opendir, readlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { depName, DependencySkip, localBytes, missing, parse, record } from './dependency-files'
import { disposableDependencyRoot, UnsafeDependencyTreeError } from './dependency-tree'
import { commands, verifyPackageEntries, verifyScript } from './dependency-commands'
import { verifyPnpmCommands, type PnpmShim } from './dependency-pnpm-commands'

const pnpmVersion = /^(\d+\.\d+\.\d+(?:[-+][\w.+-]+)?)(?:\((?:@[\w.~-]+\/)?[\w.~-]+@[\w.+-]+\))*$/

interface Edge {
  from: string
  consumer?: string
  name: string
  ref: string
  optional: boolean
}

interface Layout {
  directories: Set<string>
  links: Set<string>
  packages: Map<string, string>
}

// The graph proves what must exist. Check the reverse, too: stale entries can
// still shadow dependencies even when the lock and every required link match.
async function verifyLayout(root: string, { directories, links, packages }: Layout): Promise<Set<string>> {
  const store = join(root, '.pnpm')
  const hoists = join(store, 'node_modules')
  const commands = new Set([root])
  let count = 0
  for (const directory of directories) {
    for await (const entry of await opendir(directory)) {
      if (++count > 100_000) throw new DependencySkip('unsupported')
      const path = join(directory, entry.name)
      if (directory === root && disposableDependencyRoot(entry.name)) continue
      if (entry.isFile() && (path === join(root, '.modules.yaml') || path === join(store, 'lock.yaml'))) continue
      if (entry.isDirectory()) {
        if (directories.has(path) || packages.has(path)) continue
        if (entry.name === '.bin' && (directory === root || packages.has(dirname(directory)))) {
          commands.add(directory)
          continue
        }
        if (path === hoists || (directory === hoists && entry.name.startsWith('@'))) {
          directories.add(path)
          continue
        }
      }
      if (entry.isSymbolicLink()) {
        if (links.has(path)) continue
        if (path.startsWith(hoists + sep)) {
          const target = await readlink(path)
          const pkg = resolve(directory, target)
          if (relative(directory, pkg) === target && packages.get(pkg) === relative(hoists, path)) continue
        }
      }
      throw new DependencySkip('mismatch')
    }
  }
  return commands
}

async function verifyPnpmSnapshots(root: string, edges: Edge[], snapshots: Record<string, unknown>) {
  const visited = new Set<string>()
  const declarations = new Map<string, Map<string, string>>()
  const consumers = new Map<string, Map<string, string>>()
  function expose(directory: string, location: string, link: string) {
    const entries = consumers.get(directory) ?? new Map<string, string>()
    entries.set(location, link)
    consumers.set(directory, entries)
  }
  const directories = new Set([root])
  const links = new Set<string>()
  const packages = new Map<string, string>()
  async function directory(path: string, optional = false): Promise<boolean> {
    if (directories.has(path)) return true
    const info = await lstat(path).catch(error => { if (!missing(error)) throw error })
    if (!info && optional) return false
    if (!info) throw new DependencySkip('mismatch')
    if (!info.isDirectory()) throw new UnsafeDependencyTreeError()
    directories.add(path)
    return true
  }
  let bytes = 0
  await directory(join(root, '.pnpm'))
  for (const { from, name, ref, optional, consumer } of edges) {
    const version = pnpmVersion.exec(ref)?.[1]
    if (!depName.test(name) || !version) throw new DependencySkip('unsupported')
    const id = name + '@' + ref
    // pnpm 9's isolated layout includes peer context in the virtual store name.
    // Only accept the exact relative link, never follow a donor-supplied target.
    const folder = id.replaceAll('/', '+').replace(/\)$/, '').replace(/\)\(|[()]/g, '_')
    if (folder.length > 255) throw new DependencySkip('unsupported')
    const modules = join(root, '.pnpm', folder, 'node_modules')
    const location = join(modules, name)
    const link = join(from, name)
    if (name.startsWith('@') && !await directory(dirname(link), optional)) continue
    const target = await readlink(link).catch(error => {
      if (optional && missing(error)) return undefined
      if (missing(error) || error.code === 'EINVAL') throw new DependencySkip('mismatch')
      throw error
    })
    if (target === undefined) continue
    if (isAbsolute(target) || !resolve(dirname(link), target).startsWith(root + sep)) throw new UnsafeDependencyTreeError()
    if (target !== relative(dirname(link), location)) throw new DependencySkip('mismatch')
    links.add(link)
    expose(consumer ?? root, location, link)

    // Every requester needs a link, even when the package itself was checked earlier.
    if (visited.has(id)) continue
    visited.add(id)
    if (visited.size > 8192) throw new DependencySkip('unsupported')
    const snapshot = record(snapshots[id])
    await directory(dirname(modules))
    await directory(modules)
    if (name.startsWith('@')) await directory(dirname(location))
    const info = await lstat(location).catch(error => { if (!missing(error)) throw error })
    if (!info) throw new DependencySkip('mismatch')
    if (!info.isDirectory()) throw new UnsafeDependencyTreeError()
    packages.set(location, name)
    await directory(join(location, 'node_modules'), true)
    const manifest = await localBytes(join(location, 'package.json'), 1024 * 1024)
    if (!manifest) throw new DependencySkip('mismatch')
    bytes += manifest.length
    if (bytes > 64 * 1024 * 1024) throw new DependencySkip('unsupported')
    const pkg = parse(manifest)
    if (pkg.name !== name || pkg.version !== version) throw new DependencySkip('mismatch')
    await verifyPackageEntries(location, pkg)
    const declared = commands(name, pkg.bin)
    for (const script of declared.values()) await verifyScript(location, script)
    declarations.set(location, declared)
    const internal = join(location, 'node_modules')
    expose(internal, location, location)
    for (const field of ['dependencies', 'optionalDependencies']) {
      for (const [child, value] of Object.entries(record(snapshot[field] ?? {}))) {
        if (typeof value !== 'string' || edges.length >= 32_768) throw new DependencySkip('unsupported')
        edges.push({ from: modules, consumer: internal, name: child, ref: value, optional: field === 'optionalDependencies' })
      }
    }
  }
  if (!visited.size) throw new DependencySkip('not-installed')
  const scopes = await verifyLayout(root, { directories, links, packages })
  const updates: PnpmShim[] = []
  let targets = 0
  for (const scope of scopes) {
    const bins = new Map<string, string[]>()
    for (const [location, link] of consumers.get(scope) ?? []) {
      for (const [name, script] of declarations.get(location) ?? []) {
        if (++targets > 32_768) throw new DependencySkip('unsupported')
        const candidates = bins.get(name) ?? []
        const bin = join(scope, '.bin')
        candidates.push(relative(bin, join(location, script)), relative(bin, join(link, script)))
        bins.set(name, candidates)
      }
    }
    updates.push(...await verifyPnpmCommands(root, scope, bins))
  }
  return updates
}

export async function verifyPnpm(root: string, manifest: Record<string, unknown>, marker: Buffer): Promise<PnpmShim[]> {
  if (marker.length > 1024 * 1024) throw new DependencySkip('unsupported')
  const { parseDocument } = await import('yaml')
  const doc = parseDocument(marker.toString('utf8'), { schema: 'failsafe', stringKeys: true })
  if (doc.errors.length || doc.warnings.length) throw new DependencySkip('mismatch')
  const lock = record(doc.toJS({ maxAliasCount: 0 }))
  const importers = record(lock.importers)
  if (lock.lockfileVersion !== '9.0' || Object.keys(importers).length !== 1) throw new DependencySkip('unsupported')
  const project = record(importers['.'])
  const edges: Edge[] = []
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const declared = record(manifest[field] ?? {})
    const locked = record(project[field] ?? {})
    if (Object.keys(declared).length !== Object.keys(locked).length) throw new DependencySkip('mismatch')
    for (const [name, specifier] of Object.entries(declared)) {
      const entry = record(locked[name])
      if (!depName.test(name) || typeof specifier !== 'string' || entry.specifier !== specifier ||
          typeof entry.version !== 'string') throw new DependencySkip('mismatch')
      if (!pnpmVersion.test(entry.version)) throw new DependencySkip('unsupported')
      edges.push({ from: root, name, ref: entry.version, optional: field === 'optionalDependencies' })
    }
  }
  if (!edges.length || edges.length > 2048) throw new DependencySkip('unsupported')
  return verifyPnpmSnapshots(root, edges, record(lock.snapshots))
}
