import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, realpath, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { writeJsonAtomic } from '../../shared/turn-capture/io'
import type { WorkspaceDependencySettings } from '../../shared/workspace-dependencies'
import type { GitIdentity } from './git'
import { localBytes, missing } from './dependency-files'
import { removeDependencyTree, UnsafeDependencyTreeError } from './dependency-tree'

const KEY = /^[a-f0-9]{64}$/
const GENERATION = /^tree-[a-f0-9-]{36}$/
const MAX_AGE = 30 * 24 * 60 * 60 * 1000
const MAX_BYTES = 4 * 1024 ** 3
const MAX_PROJECTS = 10

interface Template {
  directory: string
  key: string
  digest: string
  files: number
  bytes: number
  createdAt: number
  usedAt: number
}

export interface DependencyCache {
  home: string
  bucket: string
}

// Sweeps share a home, writes share a project bucket. Reserve the queue slot
// before awaiting IO so a foreground change waits behind eviction instead of failing.
const queues = new Map<string, Promise<void>>()

async function serial<T>(path: string, work: () => Promise<T>): Promise<T> {
  const previous = queues.get(path)
  let release!: () => void
  const done = new Promise<void>(resolve => { release = resolve })
  queues.set(path, done)
  try {
    await previous
    return await work()
  } finally {
    if (queues.get(path) === done) queues.delete(path)
    release()
  }
}

export async function privateDirectory(path: string): Promise<void> {
  try { await mkdir(path, { mode: 0o700 }) } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
  }
  const stat = await lstat(path)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || await realpath(path) !== path)
    throw new UnsafeDependencyTreeError('工作树缓存目录不可用')
}

export async function dependencyCache(userData: string, repo: GitIdentity): Promise<DependencyCache> {
  const home = join(await realpath(userData), 'worktree-dependencies-v1')
  const stat = await lstat(repo.commonDir, { bigint: true })
  const id = createHash('sha256').update(JSON.stringify([repo.commonDir, String(stat.dev), String(stat.ino)])).digest('hex')
  return { home, bucket: join(home, id) }
}

export function withDependencyCache<T>(cache: DependencyCache, work: () => Promise<T>): Promise<T> {
  return serial(cache.bucket, async () => {
    await privateDirectory(cache.home)
    await privateDirectory(cache.bucket)
    return work()
  })
}

export async function reuseEnabled(cache: DependencyCache): Promise<boolean | undefined> {
  // Never reinterpret a damaged opt-out as a new project. The user can reset
  // the preference without losing access to snapshots.
  try {
    const value = await localBytes(join(cache.bucket, 'settings.json'), 1024)
    if (!value) return true
    const enabled = JSON.parse(value.toString())?.enabled
    return typeof enabled === 'boolean' ? enabled : undefined
  } catch { return undefined }
}

export async function setReuse(cache: DependencyCache, enabled: boolean): Promise<void> {
  await writeJsonAtomic(join(cache.bucket, 'settings.json'), { enabled }, { sync: true })
}

export async function readTemplate(cache: DependencyCache): Promise<Template | null> {
  const value = await localBytes(join(cache.bucket, 'current.json'), 4096)
  if (!value) return null
  try {
    const record: unknown = JSON.parse(value.toString())
    if (!record || typeof record !== 'object') return null
    const row = record as Partial<Template>
    if (typeof row.directory !== 'string' || !GENERATION.test(row.directory) ||
        typeof row.key !== 'string' || !KEY.test(row.key) || typeof row.digest !== 'string' || !KEY.test(row.digest) ||
        !Number.isSafeInteger(row.files) || !Number.isSafeInteger(row.bytes) || row.files! <= 0 || row.bytes! < 0 ||
        !Number.isSafeInteger(row.createdAt) || !Number.isSafeInteger(row.usedAt)) return null
    if (!(await lstat(join(cache.bucket, row.directory))).isDirectory()) return null
    return row as Template
  } catch (error) {
    if (error instanceof SyntaxError || missing(error)) return null
    throw error
  }
}

export async function currentTemplate(cache: DependencyCache): Promise<Template | null> {
  const row = await readTemplate(cache)
  return row && Date.now() - row.usedAt <= MAX_AGE ? row : null
}

export async function settingsFor(cache: DependencyCache): Promise<WorkspaceDependencySettings> {
  // Expiry rules govern reuse. An expired copy still occupies space and must
  // remain visible to the clear action, even when reuse is turned off.
  const [enabled, entry] = await Promise.all([reuseEnabled(cache), readTemplate(cache).catch(() => undefined)])
  const cacheUnavailable = entry === undefined || (entry === null &&
    await lstat(join(cache.bucket, 'current.json')).then(() => true, error => !missing(error)))
  return {
    enabled: enabled === true, bytes: entry?.bytes ?? null, cachedAt: entry?.createdAt ?? null,
    ...(enabled === undefined ? { preferenceUnavailable: true } : {}),
    ...(cacheUnavailable ? { cacheUnavailable: true } : {})
  }
}

export async function touchTemplate(cache: DependencyCache, template: Template): Promise<void> {
  await writeJsonAtomic(join(cache.bucket, 'current.json'), { ...template, usedAt: Date.now() })
}

async function removeOwned(cache: DependencyCache, keep?: string): Promise<void> {
  if (await realpath(cache.bucket) !== cache.bucket) throw new UnsafeDependencyTreeError()
  for (const file of await readdir(cache.bucket, { withFileTypes: true })) {
    if (file.name === keep || !file.isDirectory() || !(GENERATION.test(file.name) || /^stage-[a-zA-Z0-9]{6}$/.test(file.name))) continue
    await removeDependencyTree(join(cache.bucket, file.name))
  }
}

export async function invalidateTemplate(cache: DependencyCache): Promise<void> {
  await rm(join(cache.bucket, 'current.json'), { force: true })
}

export async function clearTemplates(cache: DependencyCache): Promise<void> {
  await removeOwned(cache)
  await invalidateTemplate(cache)
}

export async function saveTemplate(
  cache: DependencyCache, staged: string, data: Pick<Template, 'key' | 'digest' | 'files' | 'bytes'>
): Promise<void> {
  if (dirname(dirname(staged)) !== cache.bucket) throw new Error('依赖暂存目录无效')
  const directory = 'tree-' + randomUUID()
  const createdAt = Date.now()
  await rename(staged, join(cache.bucket, directory))
  await touchTemplate(cache, { ...data, createdAt, usedAt: createdAt, directory })
}

// Each repository keeps its latest verified installation. Cache collection
// never visits a project or a worktree, and retains the per-project switch.
export function collectTemplates(cache: DependencyCache): Promise<void> {
  return serial(cache.home, () => sweepTemplates(cache))
}

async function sweepTemplates(cache: DependencyCache): Promise<void> {
  await privateDirectory(cache.home)
  const all: Array<{ store: DependencyCache; row: Template }> = []
  for (const entry of await readdir(cache.home, { withFileTypes: true })) {
    if (!entry.isDirectory() || !KEY.test(entry.name)) continue
    const store = { home: cache.home, bucket: join(cache.home, entry.name) }
    // Count a published pointer even while its writer is busy, but never
    // wait for a busy bucket inside a sweep or remove its active stage.
    const row = await readTemplate(store).catch(() => undefined)
    if (row) all.push({ store, row })
    else if (row === null && !queues.has(store.bucket)) {
      // A crash can leave a private stage without ever publishing a pointer.
      await withDependencyCache(store, async () => {
        if (!await readTemplate(store)) await removeOwned(store)
      }).catch(() => undefined)
    }
  }
  let total = 0
  let count = 0
  for (const { store, row } of all.sort((a, b) => b.row.usedAt - a.row.usedAt)) {
    const keep = Date.now() - row.usedAt <= MAX_AGE && count < MAX_PROJECTS && total + row.bytes <= MAX_BYTES
    if (keep) {
      count++
      total += row.bytes
    }
    if (queues.has(store.bucket)) continue
    await withDependencyCache(store, async () => {
      const current = await readTemplate(store)
      if (current?.directory !== row.directory || current.usedAt !== row.usedAt) return
      if (keep) await removeOwned(store, current.directory)
      else await clearTemplates(store)
    }).catch(() => undefined)
  }
}
