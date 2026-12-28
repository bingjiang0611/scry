import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ScRepository } from '../../shared/source-control'
import { SourceControlService } from './service'
import type { StoredOperation } from './store'
import { persistSnapshot, snapshotStorageId } from './worktree-snapshot-store'
import { dependencyCache } from './dependency-cache'
import { ScProcess } from './process'
import { registerWorkspaceSelectionIpc } from './workspace-ipc'
import type { WorktreeToolsApi } from '../../shared/worktree-tools'

const syncFault = vi.hoisted(() => ({ directory: '' }))
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, open: (...args: Parameters<typeof fs.open>) => {
    if (syncFault.directory && args[0] === syncFault.directory && args[1] === 'r')
      throw new Error('directory sync unavailable')
    return fs.open(...args)
  } }
})

let root: string
let cwd: string
let service: SourceControlService
let authorized: boolean
let busy: boolean

const env = () => ({ HOME: root, XDG_CONFIG_HOME: root, PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' })
const git = (...args: string[]) => execFileSync('git', [
  '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=bingjiang0611',
  '-c', 'user.email=307659028+bingjiang0611@users.noreply.github.com', ...args
], { cwd, env: env(), encoding: 'utf8' }).trim()

function createService() {
  return new SourceControlService({
    process: new ScProcess(env), userData: join(root, 'data'),
    authorizeDirectory: path => {
      if (!authorized || !path.startsWith(root + '/')) throw new Error('已撤销授权')
      return path
    },
    unsettledDirectories: () => busy ? [cwd] : []
  })
}

function api(): WorktreeToolsApi {
  type Register = Parameters<typeof registerWorkspaceSelectionIpc>[0]
  const handlers = new Map<string, Parameters<Register>[1]>()
  registerWorkspaceSelectionIpc((name, handler) => { handlers.set(name, handler) }, service)
  const call = async <T>(name: string, request: unknown) => await handlers.get('workspaceSelection:' + name)!(undefined as never, request) as T
  return { read: request => call('tools', request), configure: request => call('configure', request), snapshot: request => call('snapshot', request) }
}

async function repository(): Promise<ScRepository> {
  const read = await service.read(cwd)
  if (read.status !== 'available') throw new Error(read.reason)
  return read.data
}
async function expected() {
  const repo = await repository()
  return { operationId: randomUUID(), repositoryId: repo.id, expectedRevision: repo.revision }
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'scry-project-tools-')))
  cwd = join(root, 'repo')
  authorized = true
  busy = false
  await mkdir(cwd)
  git('init', '-b', 'main')
  await writeFile(join(cwd, 'source'), 'base')
  git('add', 'source')
  git('commit', '-m', 'base')
  service = createService()
})
afterEach(async () => {
  syncFault.directory = ''
  await service.dispose()
  await rm(root, { recursive: true, force: true })
})

describe('worktree tools through local workspace handlers', { timeout: 30_000 }, () => {
  it('creates one snapshot and a separate branch from it without moving the current checkout', async () => {
    const tools = api()
    await writeFile(join(cwd, 'source'), 'staged')
    git('add', 'source')
    await writeFile(join(cwd, 'source'), 'unstaged')
    const save = { ...await expected(), action: 'save' as const }
    const saved = await tools.snapshot(save)
    if (saved.action !== 'save') throw new Error('Missing snapshot')
    const ref = { repositoryId: save.repositoryId }
    expect(await tools.snapshot(save)).toEqual(saved)
    expect((await tools.read(ref)).snapshots).toEqual([saved.snapshot])
    const snapshotId = saved.snapshot.id
    await writeFile(join(cwd, 'source'), 'later')
    const restore = { ...await expected(), action: 'restore' as const, snapshotId }
    const restored = await tools.snapshot(restore)
    if (restored.action !== 'restore') throw new Error('Missing backup')
    expect(await readFile(join(cwd, 'source'), 'utf8')).toBe('unstaged')
    expect(git('show', ':source')).toBe('staged')
    expect(await tools.snapshot(restore)).toEqual(restored)
    expect((await tools.read(ref)).snapshots).toHaveLength(2)
    git('commit', '-m', 'new base')
    const moved = git('rev-parse', 'HEAD')
    const fork = { ...await expected(), action: 'fork' as const, snapshotId, branch: 'experiment/old-base' }
    const result = await tools.snapshot(fork)
    if (result.action !== 'fork') throw new Error('Missing worktree')
    expect(result.workspace.head).toBe(saved.snapshot.head)
    expect(result.workspace.branchRef).toBe('refs/heads/experiment/old-base')
    expect(service.preparedWorkspaceSource(result.workspace.cwd)).toBe(cwd)
    expect(await readFile(join(result.workspace.cwd, 'source'), 'utf8')).toBe('unstaged')
    expect(git('-C', result.workspace.cwd, 'show', ':source')).toBe('staged')
    expect(git('rev-parse', 'HEAD')).toBe(moved)
    expect(git('branch', '--show-current')).toBe('main')
    await service.dispose()
    const journal = join(root, 'data/source-control/operations')
    const legacy = await Promise.all((await readdir(journal)).filter(f => f.endsWith('.json')).map(async f =>
      JSON.parse(await readFile(join(journal, f), 'utf8')).operation.action))
    expect(legacy).toEqual(['prepareWorkspace'])
    service = createService()
    await repository()
    expect(await api().snapshot(save)).toEqual(saved)
    expect(await api().snapshot(restore)).toEqual(restored)
    expect(await api().snapshot(fork)).toEqual(result)
    await expect(api().snapshot({ ...fork, branch: 'different' })).rejects.toThrow()
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2)
    await api().snapshot({ ...await expected(), action: 'delete', snapshotId })
    expect((await api().read(ref)).snapshots).toEqual([restored.backup])
  })

  it('isolates a truncated manifest and still restores, forks or deletes the other entries', async () => {
    const tools = api()
    const make = async (contents: string) => {
      await writeFile(join(cwd, 'source'), contents)
      const result = await tools.snapshot({ ...await expected(), action: 'save' })
      if (result.action !== 'save') throw new Error('missing snapshot')
      return result.snapshot
    }
    const kept = await make('kept')
    const broken = await make('broken')
    const ref = { repositoryId: (await repository()).id }
    const manifest = join(root, 'data/worktree-snapshots', await snapshotStorageId(await service.git.identity(cwd)), broken.id, 'manifest.json')
    await writeFile(manifest, '{')
    expect((await tools.read(ref)).snapshots).toEqual([kept, { id: broken.id, unreadable: true }])
    await expect(tools.snapshot({ ...await expected(), action: 'restore', snapshotId: broken.id })).rejects.toThrow()
    expect(await readFile(join(cwd, 'source'), 'utf8')).toBe('broken')
    await tools.snapshot({ ...await expected(), action: 'restore', snapshotId: kept.id })
    expect(await readFile(join(cwd, 'source'), 'utf8')).toBe('kept')
    const fork = await tools.snapshot({ ...await expected(), action: 'fork', snapshotId: kept.id, branch: 'kept' })
    if (fork.action !== 'fork') throw new Error('missing fork')
    expect(await readFile(join(fork.workspace.cwd, 'source'), 'utf8')).toBe('kept')
    await tools.snapshot({ ...await expected(), action: 'delete', snapshotId: broken.id })
    expect(git('show-ref')).not.toContain(broken.id)
    expect(git('show-ref')).toContain(kept.id)
    await expect(readFile(manifest)).rejects.toMatchObject({ code: 'ENOENT' })
    const remaining = (await tools.read(ref)).snapshots
    expect(remaining).toHaveLength(2)
    expect(remaining).toContainEqual(kept)
  })

  it('still restores and clears a cache when both dependency metadata files are unreadable', async () => {
    const tools = api()
    const ref = { repositoryId: (await repository()).id }
    await tools.configure({ ...ref, action: 'reuse', enabled: false })
    const saved = await tools.snapshot({ ...await expected(), action: 'save' })
    if (saved.action !== 'save') throw new Error('missing snapshot')
    const cache = await dependencyCache(join(root, 'data'), await service.git.identity(cwd))
    const tree = join(cache.bucket, 'tree-' + randomUUID())
    await mkdir(tree)
    await writeFile(join(cache.bucket, 'current.json'), Buffer.alloc(4100))
    await writeFile(join(cache.bucket, 'settings.json'), Buffer.alloc(1025))
    expect(await tools.read(ref)).toMatchObject({
      settings: { enabled: false, cacheUnavailable: true, preferenceUnavailable: true }, snapshots: [saved.snapshot]
    })
    await writeFile(join(cwd, 'source'), 'restore me')
    await tools.snapshot({ ...await expected(), action: 'restore', snapshotId: saved.snapshot.id })
    expect(await readFile(join(cwd, 'source'), 'utf8')).toBe('base')
    const cleared = await tools.configure({ ...ref, action: 'clear' })
    expect(cleared.enabled).toBe(false)
    expect(cleared.cacheUnavailable).toBeFalsy()
    await expect(readdir(tree)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await tools.configure({ ...ref, action: 'reuse', enabled: true }))
      .toEqual({ enabled: true, bytes: null, cachedAt: null })
  })

  it('refuses to capture or apply snapshots against a Git replacement commit', async () => {
    const tools = api()
    const saved = await tools.snapshot({ ...await expected(), action: 'save' })
    if (saved.action !== 'save') throw new Error('missing snapshot')
    const snapshotId = saved.snapshot.id
    git('switch', '-q', '-c', 'replacement')
    await writeFile(join(cwd, 'source'), 'replacement')
    git('commit', '-am', 'replacement')
    git('switch', '-q', 'main')
    git('replace', 'HEAD', 'replacement')
    git('restore', '--source=HEAD', '--staged', '--worktree', '--', 'source')
    expect(git('status', '--porcelain')).toBe('')
    expect(await readFile(join(cwd, 'source'), 'utf8')).toBe('replacement')
    await expect(tools.snapshot({ ...await expected(), action: 'save' })).rejects.toThrow('替换')
    await writeFile(join(cwd, 'source'), 'local')
    await expect(tools.snapshot({ ...await expected(), action: 'restore', snapshotId })).rejects.toThrow('替换')
    await expect(tools.snapshot({ ...await expected(), action: 'fork', snapshotId, branch: 'other' })).rejects.toThrow('替换')
    expect(await readFile(join(cwd, 'source'), 'utf8')).toBe('local')
    expect(git('show', ':source')).toBe('replacement')
    expect(git('branch', '--list', 'other')).toBe('')
  })

  it('reclaims abandoned private snapshot staging files while retaining fresh directories', async () => {
    const tools = api()
    await tools.snapshot({ ...await expected(), action: 'save' })
    const store = join(root, 'data/worktree-snapshots', await snapshotStorageId(await service.git.identity(cwd)))
    const stale = join(store, '.saving-abc012')
    const fresh = join(store, '.saving-abc013')
    for (const dir of [stale, fresh]) {
      await mkdir(dir, { mode: 0o700 })
      await writeFile(join(dir, 'c'.repeat(64)), 'private', { mode: 0o600 })
    }
    await utimes(stale, 1, 1)
    await tools.snapshot({ ...await expected(), action: 'save' })
    await expect(readdir(stale)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readdir(fresh)).toEqual(['c'.repeat(64)])
  })

  it('keeps dependency controls usable when snapshot storage is unavailable', async () => {
    const ref = { repositoryId: (await repository()).id }
    await writeFile(join(root, 'data/worktree-snapshots'), 'unavailable')
    expect(await api().read(ref)).toMatchObject({ settings: { enabled: true }, snapshotsUnavailable: true })
    expect((await api().configure({ ...ref, action: 'reuse', enabled: false })).enabled).toBe(false)
  })

  it('preserves the backup budget even between disk writes and index replacement', async () => {
    const files = ['one.bin', 'two.bin', 'three.bin']
    for (const [index, name] of files.entries()) await writeFile(join(cwd, name), Buffer.alloc(6 * 1024 * 1024, index))
    const saved = await api().snapshot({ ...await expected(), action: 'save' })
    if (saved.action !== 'save') throw new Error('missing snapshot')
    git('add', '--', ...files)
    for (const name of files) await rm(join(cwd, name))
    const prior = git('ls-files', '--stage')
    const request = { ...await expected(), action: 'restore' as const, snapshotId: saved.snapshot.id }
    await expect(api().snapshot(request)).rejects.toThrow('32 MiB')
    expect(git('ls-files', '--stage')).toBe(prior)
    for (const name of files) await expect(readFile(join(cwd, name))).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await api().read(request)).snapshots).toEqual([saved.snapshot])
  })

  it('keeps the current snapshots readable when escaped filenames exceed the manifest budget', async () => {
    const first = await api().snapshot({ ...await expected(), action: 'save' })
    if (first.action !== 'save') throw new Error('missing snapshot')
    const repo = await repository()
    const segment = '\u0001'.repeat(205)
    const changes = Array.from({ length: 256 }, (_, i) => ({
      path: segment + '/' + segment + i, disk: { mode: 0o600, bytes: Buffer.from('x') }, index: null
    }))
    await expect(persistSnapshot(service.git, await service.git.identity(cwd), join(root, 'data'), repo.head!, repo.branch,
      changes, false)).rejects.toThrow()
    expect((await api().read({ repositoryId: repo.id })).snapshots).toEqual([first.snapshot])
  })

  it.each(['save', 'delete'] as const)('reports an uncertain %s after the snapshot directory changed', async action => {
    const tools = api()
    const prepared = await tools.snapshot({ ...await expected(), action: 'save' })
    if (prepared.action !== 'save') throw new Error('missing snapshot')
    const { operationId, repositoryId, expectedRevision } = await expected()
    const ref = { operationId, repositoryId }
    const request = { ...ref, expectedRevision, action, snapshotId: prepared.snapshot.id }
    syncFault.directory = join(root, 'data/worktree-snapshots', await snapshotStorageId(await service.git.identity(cwd)))
    await expect(tools.snapshot(request)).rejects.toThrow()
    syncFault.directory = ''
    const rows = (await tools.read(ref)).snapshots
    expect(rows).toHaveLength(action === 'save' ? 2 : 0)
    const id = action === 'save' ? rows.find(item => item.id !== prepared.snapshot.id)!.id : prepared.snapshot.id
    expect(await service.reconcile(ref)).toMatchObject({ status: 'unknown', message: expect.stringContaining(id) })
    await expect(tools.snapshot(request)).rejects.toThrow()
    expect((await tools.read(ref)).snapshots).toEqual(rows)
  })

  it('permits manual inspection after the disk rejects the final receipt without replaying the write', async () => {
    const request = { ...await expected(), action: 'save' as const }
    const ref = { repositoryId: request.repositoryId, operationId: request.operationId }
    const journal = join(root, 'data/source-control/snapshot-operations-v1')
    const persist = service.store.save.bind(service.store)
    const spy = vi.spyOn(service.store, 'save').mockImplementationOnce(async record => {
      await persist(record)
      await rename(journal, journal + '-offline')
      await writeFile(journal, 'volume offline')
    })
    await expect(api().snapshot(request)).rejects.toThrow()
    spy.mockRestore()
    await rm(journal)
    await rename(journal + '-offline', journal)
    await expect(service.reconcile(ref)).resolves.toMatchObject({ status: 'unknown' })
    await expect(api().snapshot(request)).rejects.toThrow()
    expect((await api().read(ref)).snapshots).toHaveLength(1)
    await expect(service.acknowledge(ref)).resolves.toMatchObject({ status: 'unknown', acknowledged: true })
    expect(await service.store.unresolved((await service.git.identity(cwd)).commonDir)).toBe(false)
  })

  it('reserves an operation ID across the separate Git and snapshot journals before writing', async () => {
    const id = randomUUID()
    const operation = (action: 'stage' | 'worktreeSnapshot', name: string): StoredOperation => ({
      version: 1, commonDir: join(root, name), requestHash: name.repeat(64), acknowledged: false, intent: {},
      operation: { action, status: 'running', message: 'in progress', id, startedAt: Date.now(), repositoryId: name.repeat(64) }
    })
    const first = operation('stage', 'a')
    const second = operation('worktreeSnapshot', 'b')
    const results = await Promise.allSettled([service.store.save(first), service.store.save(second)])
    expect(results.filter(x => x.status === 'fulfilled')).toHaveLength(1)
    const [winner, loser] = results[0].status === 'fulfilled' ? [first, second] : [second, first]
    await expect(service.store.save(loser)).rejects.toThrow()
    await expect(service.store.save({ ...winner, requestHash: 'changed' })).rejects.toThrow()
    winner.operation.status = 'failed'
    await service.store.save(winner)
    await service.dispose()
    service = createService()
    expect(await service.store.get(id)).toEqual(winner)
  })

  it('rejects stale, revoked, conflicting and busy writes', async () => {
    const tools = api()
    const save = { ...await expected(), action: 'save' as const }
    const ref = { repositoryId: save.repositoryId }
    expect((await tools.read(ref)).settings.enabled).toBe(true)
    expect((await tools.configure({ ...ref, action: 'reuse', enabled: false })).enabled).toBe(false)
    const choices = await service.workspaceChoices({ cwd, kind: 'worktrees' })
    expect(choices).toMatchObject({ status: 'available', data: { dependencyReuse: false } })
    busy = true
    await expect(tools.snapshot(save)).rejects.toThrow('等待任务结束')
    busy = false
    await writeFile(join(cwd, 'source'), 'changed')
    await expect(tools.snapshot(save)).rejects.toThrow('已变化')
    expect((await tools.read(ref)).snapshots).toEqual([])
    const valid = { ...await expected(), action: 'save' as const }
    await tools.snapshot(valid)
    await expect(tools.snapshot({ ...valid, action: 'delete', snapshotId: randomUUID() })).rejects.toThrow('操作标识')
    authorized = false
    await expect(tools.snapshot(valid)).rejects.toThrow('撤销')
    await expect(tools.configure({ ...ref, action: 'clear' })).rejects.toThrow('撤销')
    await expect(tools.read(ref)).rejects.toThrow('撤销')
  })
})
