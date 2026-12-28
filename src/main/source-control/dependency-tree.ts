import { isPrivateWorktreeName } from './private-worktree-path'
import { spawn } from 'node:child_process'
import { createHash, type Hash } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import * as fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { setImmediate } from 'node:timers/promises'

// Electron's virtual fs presents .asar dependencies as directories. Inspect the
// same physical bytes the system copier sees, without changing process.noAsar.
const { lstat, mkdir, open, opendir, readlink, rm }: typeof fs = process.versions.electron
  ? createRequire(process.execPath)('original-fs/promises') : fs

export async function removeDependencyTree(path: string): Promise<void> {
  await requireDirectory(dirname(path))
  try {
    await rm(path, { recursive: true, force: true })
    return
  } catch (error) {
    if (!['EACCES', 'EPERM', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
  // Only repair owner permissions on our private copy. Never chmod a name
  // through a link or modify the donor installation.
  const folders = [path]
  for (const folder of folders) {
    await requireDirectory(folder)
    const handle = await open(folder, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY)
    try {
      const info = await handle.stat()
      requireSafe(info.isDirectory() && info.uid === process.getuid?.())
      if ((info.mode & 0o700) !== 0o700) await handle.chmod(0o700)
    } finally { await handle.close() }
    for await (const entry of await opendir(folder)) {
      if (!entry.isDirectory()) continue
      requireSafe(folders.length < MAX_ENTRIES)
      folders.push(join(folder, entry.name))
    }
  }
  await rm(path, { recursive: true, force: true })
}

const MAX_BYTES = 2 ** 31
const MAX_ENTRIES = 150_000
const MAX_PATH_BYTES = 32 * 1024 * 1024
const BATCH_SIZE = 12
const SKIP_ROOT = new Set(['.cache', '.vite', '.vite-temp'])

export function disposableDependencyRoot(name: string): boolean {
  return SKIP_ROOT.has(name)
}

export class UnsafeDependencyTreeError extends Error {}

function requireSafe(condition: boolean): asserts condition {
  if (!condition) throw new UnsafeDependencyTreeError('依赖目录包含不安全的文件、链接或超出复用限制')
}

async function requireDirectory(path: string): Promise<void> {
  requireSafe(path === resolve(path))
  let current: string = sep
  for (const part of path.split(sep).filter(Boolean)) {
    current = join(current, part)
    requireSafe((await lstat(current)).isDirectory())
  }
}

type Entry = 'directory' | 'file' | { link: string }

// Resolve links in the inventory, never via realpath on an untrusted link. A
// ".." after a directory link applies to its target, not the spelling of the path.
async function checkLinks(entries: Map<string, Entry>, signal?: AbortSignal): Promise<void> {
  let steps = 0
  for (const [path, entry] of entries) {
    if (typeof entry === 'string') continue
    const parts = path.split(sep)
    parts.pop()
    const pending = entry.link.split(sep).reverse()
    let hops = 0
    while (pending.length) {
      if (++steps % 2048 === 0) {
        await setImmediate()
        signal?.throwIfAborted()
      }
      const part = pending.pop()!
      if (!part || part === '.') continue
      if (part === '..') {
        requireSafe(parts.length > 0)
        parts.pop()
        continue
      }
      parts.push(part)
      const next = entries.get(parts.join(sep))
      requireSafe(next !== undefined)
      if (typeof next === 'object') {
        requireSafe(++hops < 40)
        parts.pop()
        pending.push(...next.link.split(sep).reverse())
      } else if (next === 'file') {
        requireSafe(pending.length === 0)
      }
    }
    requireSafe(parts.length > 0 && !path.startsWith(parts.join(sep) + sep))
  }
}

async function hashFile(path: string, info: Stats, buffer: Buffer, signal?: AbortSignal): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const hash = createHash('sha256')
    let read = 0
    while (read < info.size) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, info.size - read))
      requireSafe(bytesRead > 0)
      hash.update(buffer.subarray(0, bytesRead))
      read += bytesRead
    }
    const after = await handle.stat()
    requireSafe(after.dev === info.dev && after.ino === info.ino && after.size === info.size && after.ctimeMs === info.ctimeMs)
    return hash.digest('hex')
  } finally {
    await handle.close()
  }
}

async function scan(root: string, tree: Hash | undefined, signal?: AbortSignal) {
  signal?.throwIfAborted()
  await requireDirectory(root)
  const entries = new Map<string, Entry>()
  // esbuild links two bins inside node_modules. Any unaccounted name could
  // instead be a private file outside the copied tree or under an ignored root.
  const missingLinks = new Map<string, number>()
  const directories = ['']
  let top: string[] = []
  const buffers: Buffer[] = []
  let bytes = 0
  let files = 0
  let pathBytes = 0
  for (const directory of directories) {
    signal?.throwIfAborted()
    const names: string[] = []
    for await (const { name } of await opendir(join(root, directory), { bufferSize: 128 })) {
      if (!directory && disposableDependencyRoot(name)) continue
      signal?.throwIfAborted()
      requireSafe(!isPrivateWorktreeName(name) && !name.includes('\ufffd'))
      const path = join(directory, name)
      pathBytes += Buffer.byteLength(path)
      requireSafe(entries.size + names.length < MAX_ENTRIES && pathBytes <= MAX_PATH_BYTES)
      names.push(path)
    }
    names.sort()
    if (!directory) top = names
    for (let start = 0; start < names.length; start += BATCH_SIZE) {
      signal?.throwIfAborted()
      const batch = await Promise.allSettled(names.slice(start, start + BATCH_SIZE).map(async (path, i) => {
        const full = join(root, path)
        const info = await lstat(full)
        if (info.isSymbolicLink()) {
          const link = await readlink(full)
          requireSafe(!isAbsolute(link) && !link.includes('\ufffd'))
          pathBytes += Buffer.byteLength(link)
          requireSafe(pathBytes <= MAX_PATH_BYTES)
          entries.set(path, { link })
          return [path, 'link', link] as const
        }
        requireSafe((info.mode & 0o6000) === 0)
        if (info.isDirectory()) {
          entries.set(path, 'directory')
          return [path, 'directory', info.mode & 0o111] as const
        }
        requireSafe(info.isFile())
        if (info.nlink > 1) {
          requireSafe(Number.isSafeInteger(info.ino))
          const key = info.dev + ':' + info.ino
          missingLinks.set(key, (missingLinks.get(key) ?? info.nlink) - 1)
        }
        bytes += info.size
        requireSafe(bytes <= MAX_BYTES)
        files++
        entries.set(path, 'file')
        if (!tree) return [path, 'file'] as const
        const buffer = buffers[i] ??= Buffer.allocUnsafe(128 * 1024)
        return [path, 'file', info.mode & 0o111, info.size, await hashFile(full, info, buffer, signal)] as const
      }))
      for (const item of batch) {
        if (item.status === 'rejected') throw item.reason
        if (item.value[1] === 'directory') directories.push(item.value[0])
        tree?.update(JSON.stringify(item.value))
      }
    }
  }
  signal?.throwIfAborted()
  await checkLinks(entries, signal)
  for (const remaining of missingLinks.values()) requireSafe(remaining === 0)
  requireSafe(files > 0)
  return { top, bytes, files }
}

export async function inspectDependencyTree(path: string, signal?: AbortSignal): Promise<{
  digest: string
  bytes: number
  files: number
}> {
  const tree = createHash('sha256')
  const { bytes, files } = await scan(path, tree, signal)
  return { digest: tree.digest('hex'), bytes, files }
}

async function copyBatch(source: string, destination: string, names: string[], signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  const mac = process.platform === 'darwin'
  const flags = mac ? ['-cR', '-P', '-n'] : ['-RP', '--reflink=auto', '-n']
  await new Promise<void>((done, reject) => {
    const child = spawn(mac ? '/bin/cp' : '/usr/bin/cp', [...flags, ...names.map(name => './' + name), destination], {
      cwd: source, stdio: 'ignore', env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' }, timeout: 120_000, signal
    })
    let failure: Error | undefined
    child.once('error', error => { failure = error })
    child.once('close', code => {
      if (failure) reject(failure)
      else if (code !== 0) reject(new Error('无法复制依赖目录'))
      else done()
    })
  })
  signal?.throwIfAborted()
}

export async function copyDependencyTree(
  source: string, destination: string, signal?: AbortSignal, origin: 'project' | 'private' = 'private'
) {
  signal?.throwIfAborted()
  requireSafe(destination === resolve(destination) && !destination.startsWith(source + sep) && destination !== source)
  await requireDirectory(dirname(destination))
  const inventory = origin === 'project' ? createHash('sha256') : undefined
  const { top } = await scan(source, inventory, signal)
  await mkdir(destination, { mode: 0o700 })
  // On APFS independent top-level packages can be cloned in parallel. Wait
  // for every child to close before the caller can remove a cancelled stage.
  const count = process.platform === 'darwin' && top.length >= 128 ? 4 : 1
  const groups = Array.from({ length: count }, () => [] as string[])
  top.forEach((name, index) => groups[index % count].push(name))
  const results = await Promise.allSettled(groups.map(async names => {
    for (let i = 0; i < names.length; i += 128)
      await copyBatch(source, destination, names.slice(i, i + 128), signal)
  }))
  for (const result of results) if (result.status === 'rejected') throw result.reason
  return inventory?.digest('hex')
}
