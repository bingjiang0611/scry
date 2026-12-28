import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { SourceControlService } from './service'
import { ScProcess } from './process'
import { snapshotStorageId } from './worktree-snapshot-store'
import { deleteWorktreeSnapshot, saveWorktreeSnapshot } from './worktree-snapshots'

it('reclaims only interrupted snapshot pins and refuses to drop a moved ref', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'scry-snapshot-pin-')))
  const cwd = join(root, 'repo')
  const data = join(root, 'data')
  const env = () => ({ HOME: root, PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' })
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=bingjiang0611', '-c', 'user.email=307659028+bingjiang0611@users.noreply.github.com', ...args
  ], { env: env(), cwd, encoding: 'utf8' }).trim()
  const service = new SourceControlService({
    userData: data, process: new ScProcess(env), authorizeDirectory: path => path, unsettledDirectories: () => []
  })
  try {
    await mkdir(cwd)
    await mkdir(data, { recursive: true })
    git('init', '-b', 'main')
    git('commit', '--allow-empty', '-m', 'main')
    const source = await service.git.identity(cwd)
    const store = join(data, 'worktree-snapshots', await snapshotStorageId(source))
    const save = () => saveWorktreeSnapshot(service.git, source, data)
    const interrupted = await save()
    await rename(join(store, interrupted.id), join(store, '.deleting-' + interrupted.id))
    const active = await save()
    expect(git('show-ref')).not.toContain(interrupted.id)
    const ref = git('for-each-ref', '--format=%(refname)', 'refs/scry/snapshots')
    expect(ref).toContain(active.id)
    git('commit', '--allow-empty', '-m', 'new head')
    const next = git('rev-parse', 'HEAD')
    git('update-ref', ref, next, active.head)
    await expect(deleteWorktreeSnapshot(service.git, source, data, active.id)).rejects.toThrow('尚未确认')
    await save()
    expect(git('rev-parse', ref)).toBe(next)
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

it('keeps a detached snapshot forkable across GC and releases only its own base on deletion', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'scry-snapshot-gc-')))
  const cwd = join(root, 'repo')
  const env = () => ({ HOME: root, PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' })
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=bingjiang0611', '-c', 'user.email=307659028+bingjiang0611@users.noreply.github.com', ...args
  ], { env: env(), cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const service = new SourceControlService({
    userData: join(root, 'data'), process: new ScProcess(env), authorizeDirectory: path => path, unsettledDirectories: () => []
  })
  const tools = service.worktreeTools()
  const request = async () => {
    const result = await service.read(cwd)
    if (result.status !== 'available') throw new Error(result.reason)
    return { repositoryId: result.data.id, expectedRevision: result.data.revision, operationId: randomUUID() }
  }
  const collect = () => {
    git('reflog', 'expire', '--expire=now', '--all')
    git('gc', '--prune=now')
  }
  try {
    await mkdir(cwd)
    git('init', '-b', 'main')
    git('commit', '--allow-empty', '-m', 'main')
    git('switch', '--detach')
    await writeFile(join(cwd, 'committed'), 'detached only')
    git('add', 'committed')
    git('commit', '-m', 'detached')
    const head = git('rev-parse', 'HEAD')
    await writeFile(join(cwd, 'untracked'), 'private edit')
    const saved = await tools.snapshot({ ...await request(), action: 'save' })
    if (saved.action !== 'save') throw new Error('missing snapshot')
    const snapshotId = saved.snapshot.id
    git('switch', 'main')
    collect()
    const fork = await tools.snapshot({ ...await request(), action: 'fork', snapshotId, branch: 'recovered' })
    if (fork.action !== 'fork') throw new Error('missing fork')
    expect(git('-C', fork.workspace.cwd, 'rev-parse', 'HEAD')).toBe(head)
    expect(await readFile(join(fork.workspace.cwd, 'committed'), 'utf8')).toBe('detached only')
    expect(await readFile(join(fork.workspace.cwd, 'untracked'), 'utf8')).toBe('private edit')
    expect(git('ls-tree', '-r', '--name-only', head)).toBe('committed')
    git('worktree', 'remove', '--force', fork.workspace.cwd)
    git('branch', '-D', 'recovered')
    await tools.snapshot({ ...await request(), action: 'delete', snapshotId })
    collect()
    expect(() => git('cat-file', '-e', head)).toThrow()
    expect(git('branch', '--show-current')).toBe('main')
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

it('never exposes or deletes snapshots from another clone at the identical path and commit', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'scry-snapshot-clone-')))
  const cwd = join(root, 'project')
  const original = join(root, 'original')
  const env = () => ({ HOME: root, PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' })
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=bingjiang0611', '-c', 'user.email=307659028+bingjiang0611@users.noreply.github.com', ...args
  ], { env: env(), cwd: root, encoding: 'utf8' }).trim()
  const open = () => new SourceControlService({
    userData: join(root, 'data'), process: new ScProcess(env), authorizeDirectory: path => path, unsettledDirectories: () => []
  })
  let service = open()
  const request = async () => {
    const result = await service.read(cwd)
    if (result.status !== 'available') throw new Error(result.reason)
    return { repositoryId: result.data.id, expectedRevision: result.data.revision, operationId: randomUUID() }
  }
  try {
    await mkdir(cwd)
    git('init', '-b', 'main', cwd)
    git('-C', cwd, 'commit', '--allow-empty', '-m', 'initial')
    await writeFile(join(cwd, 'local'), 'private changes')
    const save = { ...await request(), action: 'save' as const }
    const first = await service.worktreeTools().snapshot(save)
    if (first.action !== 'save') throw new Error('missing snapshot')
    await service.dispose()
    await rename(cwd, original)
    git('clone', '--quiet', '--no-hardlinks', original, cwd)
    expect(git('-C', cwd, 'rev-parse', 'HEAD')).toBe(first.snapshot.head)
    service = open()
    const clone = service.worktreeTools()
    expect((await clone.read(await request())).snapshots).toEqual([])
    await expect(clone.snapshot(save)).rejects.toThrow()
    for (const action of ['restore', 'delete'] as const)
      await expect(clone.snapshot({ ...await request(), action, snapshotId: first.snapshot.id })).rejects.toThrow()
    await expect(clone.snapshot({ ...await request(), action: 'fork', branch: 'new', snapshotId: first.snapshot.id })).rejects.toThrow()
    await expect(readFile(join(cwd, 'local'))).rejects.toMatchObject({ code: 'ENOENT' })
    await service.dispose()
    await rename(cwd, join(root, 'clone'))
    await rename(original, cwd)
    service = open()
    expect((await service.worktreeTools().read(await request())).snapshots).toEqual([first.snapshot])
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)
