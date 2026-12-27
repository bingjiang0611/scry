import { commands, verifyPackageEntries, verifyScript } from './dependency-commands'
import { lstat, opendir, readlink, realpath } from 'node:fs/promises'
import { join, relative as relativePath } from 'node:path'
import { depName, DependencySkip, localBytes, missing, parse, record } from './dependency-files'
import { disposableDependencyRoot, UnsafeDependencyTreeError } from './dependency-tree'

// A leftover directory can shadow a hoisted package even without a manifest.
async function verifyNpmDirectories(root: string, installed: Record<string, unknown>) {
  const queue = [{ path: root, prefix: 'node_modules/', scope: false }]
  const links = new Map<string, string>()
  let count = 0
  for (const { path, prefix, scope } of queue) {
    const stat = await lstat(path).catch(error => { if (!missing(error)) throw error })
    if (!stat) continue
    if (!stat.isDirectory() || await realpath(path) !== path) throw new UnsafeDependencyTreeError()
    for await (const entry of await opendir(path)) {
      if (++count > 32_768) throw new DependencySkip('unsupported')
      if (!scope && entry.name === '.bin') {
        if (!entry.isDirectory()) throw new UnsafeDependencyTreeError()
        const bin = join(path, entry.name)
        for await (const command of await opendir(bin)) {
          if (++count > 32_768) throw new DependencySkip('unsupported')
          if (!command.isSymbolicLink()) throw new DependencySkip('mismatch')
          const link = join(bin, command.name)
          links.set(link, await readlink(link))
        }
        continue
      }
      if (path === root && (entry.name === '.package-lock.json' || disposableDependencyRoot(entry.name))) continue
      if (!entry.isDirectory()) throw new DependencySkip('mismatch')
      const key = prefix + entry.name
      const directory = join(path, entry.name)
      if (!scope && entry.name.startsWith('@')) {
        queue.push({ path: directory, prefix: key + '/', scope: true })
      } else {
        if (!Object.hasOwn(installed, key)) throw new DependencySkip('mismatch')
        queue.push({ path: join(directory, 'node_modules'), prefix: key + '/node_modules/', scope: false })
      }
    }
  }
  return links
}

export async function verifyNpm(root: string, inputProject: Record<string, unknown>, lock: Buffer, marker: Buffer): Promise<void> {
  const packages = record(parse(lock).packages)
  const installed = record(parse(marker).packages)
  const project = record(packages[''])
  const count = Object.keys(installed).length
  if (!count) throw new DependencySkip('not-installed')
  if (count > 8192) throw new DependencySkip('unsupported')
  const links = await verifyNpmDirectories(root, installed)
  const claimed = new Set<string>()
  for (const [name, value] of Object.entries(packages)) {
    if (name && !Object.hasOwn(installed, name) && record(value).optional !== true)
      throw new DependencySkip('mismatch')
  }
  let bytes = 0
  for (const [name, value] of Object.entries(installed)) {
    const actual = record(value)
    const expected = record(packages[name])
    const relative = name.slice('node_modules/'.length)
    if (!name.startsWith('node_modules/') || actual.link || expected.link ||
        relative.length > 2048 || !relative.split('/node_modules/').every(part => depName.test(part)) ||
        typeof actual.version !== 'string' || ['version', 'integrity', 'resolved'].some(k => actual[k] !== expected[k])) {
      throw new DependencySkip('mismatch')
    }
    const installedName = relative.split('/node_modules/').at(-1)!
    const packageName = expected.name ?? installedName
    if (typeof packageName !== 'string' || !depName.test(packageName) ||
        (actual.name !== undefined && actual.name !== packageName)) throw new DependencySkip('mismatch')
    const manifest = await localBytes(join(root, relative, 'package.json'), 1024 * 1024)
    if (!manifest) throw new DependencySkip('mismatch')
    const disk = parse(manifest)
    if (disk.name !== packageName || disk.version !== actual.version) throw new DependencySkip('mismatch')
    await verifyPackageEntries(join(root, relative), disk)
    const locked = commands(packageName, expected.bin)
    const recorded = commands(packageName, actual.bin)
    const declared = commands(packageName, disk.bin)
    if (locked.size !== declared.size || recorded.size !== declared.size) throw new DependencySkip('mismatch')
    // npm aliases use the installed directory, while shorthand bin names come
    // from the package manifest. A collision can be won by either local owner.
    const bin = join(root, relative.slice(0, -installedName.length), '.bin')
    for (const [command, script] of declared) {
      const link = join(bin, command)
      const target = links.get(link)
      if (!target || locked.get(command) !== script || recorded.get(command) !== script)
        throw new DependencySkip('mismatch')
      if (target !== relativePath(bin, join(root, relative, script))) continue
      await verifyScript(join(root, relative), script)
      claimed.add(link)
    }
    bytes += manifest.length
    if (bytes > 64 * 1024 * 1024) throw new DependencySkip('unsupported')
  }
  if (claimed.size !== links.size) throw new DependencySkip('mismatch')
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const declared = record(inputProject[field] ?? {})
    const locked = record(project[field] ?? {})
    if (Object.keys(declared).length !== Object.keys(locked).length) throw new DependencySkip('mismatch')
    for (const [name, value] of Object.entries(declared)) {
      if (!depName.test(name) || typeof value !== 'string' || value !== locked[name]) throw new DependencySkip('mismatch')
      if ((field === 'dependencies' || field === 'devDependencies') && !Object.hasOwn(installed, 'node_modules/' + name))
        throw new DependencySkip('mismatch')
    }
  }
}
