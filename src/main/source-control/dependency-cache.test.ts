import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import {
  clearTemplates, collectTemplates, currentTemplate, readTemplate, saveTemplate, setReuse, settingsFor, withDependencyCache,
  type DependencyCache
} from './dependency-cache'

let root: string
const project = (id: number): DependencyCache => {
  const home = join(root, 'cache')
  return { home, bucket: join(home, String(id).padStart(64, '0')) }
}
async function seed(id: number, bytes = 5) {
  const store = project(id)
  const usedAt = Date.now() - id * 60_000
  await withDependencyCache(store, async () => {
    const directory = 'tree-' + randomUUID()
    await mkdir(join(store.bucket, directory))
    await writeFile(join(store.bucket, directory, 'library.js'), 'local')
    await writeFile(join(store.bucket, 'current.json'), JSON.stringify({
      directory, key: '1'.repeat(64), digest: '2'.repeat(64), files: 1, bytes, usedAt, createdAt: usedAt
    }))
  })
  return store
}

beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), 'scry-project-cache-'))) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

it('evicts the least recently used project, preserving the switch and unrelated files', async () => {
  const stores = await Promise.all(Array.from({ length: 11 }, (_, index) => seed(index)))
  const last = stores[10]
  await setReuse(last, false)
  const keep = join(last.bucket, 'user-file')
  await writeFile(keep, 'do not touch')
  await withDependencyCache(stores[0], () => collectTemplates(stores[0]))
  const survivors = await Promise.all(stores.map(readTemplate))
  expect(survivors.filter(Boolean)).toHaveLength(10)
  expect(await settingsFor(last)).toEqual({ enabled: false, bytes: null, cachedAt: null })
  expect((await lstat(keep)).isFile()).toBe(true)
})

it('keeps an expired copy visible and clearable even with reuse disabled', async () => {
  const store = await seed(31 * 24 * 60)
  await setReuse(store, false)
  expect(await currentTemplate(store)).toBeNull()
  expect(await settingsFor(store)).toMatchObject({ enabled: false, bytes: 5, cachedAt: expect.any(Number) })
  await clearTemplates(store)
  expect(await settingsFor(store)).toEqual({ enabled: false, bytes: null, cachedAt: null })
})

it('counts both concurrent publications against the shared limit without needing a later worktree', async () => {
  const old = await Promise.all(Array.from({ length: 9 }, (_, i) => seed(i + 2)))
  const incoming = [project(0), project(1)]
  let published = 0
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  // Keep both publishers active until both collectors finish. Neither may
  // disregard the other's published copy or delete its active private stage.
  const collected = ready.then(() => Promise.all(incoming.map(collectTemplates)))
  await Promise.all(incoming.map(store => withDependencyCache(store, async () => {
    const stage = await mkdtemp(join(store.bucket, 'stage-'))
    const template = join(stage, 'next')
    await mkdir(template)
    await writeFile(join(template, 'library.js'), 'local')
    await saveTemplate(store, template, { key: '1'.repeat(64), digest: '2'.repeat(64), files: 1, bytes: 5 })
    if (++published === incoming.length) release()
    await collected
    expect((await lstat(stage)).isDirectory()).toBe(true)
  })))
  const survivors = await Promise.all([...incoming, ...old].map(readTemplate))
  expect(survivors.filter(Boolean)).toHaveLength(10)
  expect(survivors.at(-1)).toBeNull()
})

it('clears a read-only copied package without following its link to a foreign directory', async () => {
  const store = await seed(1)
  const entry = (await readTemplate(store))!
  const folder = join(store.bucket, entry.directory, 'resources')
  const outside = join(root, 'untouched')
  await mkdir(outside)
  await writeFile(join(outside, 'keep'), 'keep')
  await mkdir(folder)
  await symlink(outside, join(folder, 'link'))
  await writeFile(join(folder, 'read-only'), 'copy')
  await chmod(folder, 0o555)
  await chmod(outside, 0o555)
  try {
    await clearTemplates(store)
    await expect(lstat(folder)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await lstat(outside)).mode & 0o777).toBe(0o555)
    expect(await readFile(join(outside, 'keep'), 'utf8')).toBe('keep')
  } finally {
    await chmod(outside, 0o755)
    await chmod(folder, 0o755).catch(() => undefined)
  }
})

it('still collects another project after a retained bucket fails the private-directory check', async () => {
  const fresh = await seed(0)
  const blocked = await seed(1)
  const expired = await seed(32 * 24 * 60)
  await chmod(blocked.bucket, 0o755)
  await collectTemplates(fresh)
  expect(await readTemplate(expired)).toBeNull()
  expect(await readTemplate(blocked)).not.toBeNull()
})

it('applies an opt-out queued during cleanup and releases the bucket after an error', async () => {
  const store = await seed(1)
  const cleanup = withDependencyCache(store, () => clearTemplates(store))
  const change = withDependencyCache(store, async () => {
    await setReuse(store, false)
    return settingsFor(store)
  })
  const results = await Promise.allSettled([cleanup, change])
  expect(results[0].status).toBe('fulfilled')
  expect(results[1]).toEqual({ status: 'fulfilled', value: { enabled: false, bytes: null, cachedAt: null } })
  await expect(withDependencyCache(store, async () => { throw new Error('interrupted') })).rejects.toThrow('interrupted')
  expect(await withDependencyCache(store, () => settingsFor(store))).toMatchObject({ enabled: false })
})

it('respects logical byte limits without evicting an active project or following a link', async () => {
  const fresh = await seed(0, 2 ** 31)
  const next = await seed(1, 2 ** 31)
  const busy = await seed(2, 1)
  const external = join(root, 'outside')
  await mkdir(external)
  const link = join(busy.bucket, 'tree-' + randomUUID())
  await symlink(external, link)
  const sweep = () => withDependencyCache(fresh, () => collectTemplates(fresh))
  await withDependencyCache(busy, sweep)
  expect(await readTemplate(busy)).not.toBeNull()
  await sweep()
  expect(await readTemplate(busy)).toBeNull()
  expect(await readTemplate(next)).not.toBeNull()
  expect((await lstat(link)).isSymbolicLink()).toBe(true)
  expect((await lstat(external)).isDirectory()).toBe(true)
})

it('reclaims a renamed but unpublished generation when another project runs cleanup', async () => {
  const untouched = await seed(1)
  const original = await readTemplate(untouched)
  const orphan = join(untouched.bucket, 'tree-' + randomUUID())
  await mkdir(orphan)
  await writeFile(join(orphan, 'partial'), 'not published')
  const next = await seed(0)
  await withDependencyCache(untouched, () => collectTemplates(next))
  expect((await lstat(orphan)).isDirectory()).toBe(true)
  await collectTemplates(next)
  await expect(lstat(orphan)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readTemplate(untouched)).toEqual(original)
  expect(await readTemplate(next)).not.toBeNull()
})

it('reclaims abandoned partial copies without removing another active stage', async () => {
  const fresh = await seed(0)
  const interrupted = project(1)
  const stage = join(interrupted.bucket, 'stage-z7f41H')
  const sweep = () => withDependencyCache(fresh, () => collectTemplates(fresh))
  await withDependencyCache(interrupted, async () => {
    await mkdir(stage)
    await sweep()
    expect((await lstat(stage)).isDirectory()).toBe(true)
  })
  await sweep()
  await expect(lstat(stage)).rejects.toMatchObject({ code: 'ENOENT' })
})
