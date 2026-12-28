import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, unlinkSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ScProcess } from './process'
import { SourceControlService } from './service'
import { dependencyCache, readTemplate, touchTemplate } from './dependency-cache'
import * as tree from './dependency-tree'

let root: string
let cwd: string
let userData: string
let service: SourceControlService
let active: string[]
const env = () => ({ HOME: root, PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' })
const open = () => new SourceControlService({
  userData, process: new ScProcess(env), authorizeDirectory: path => path, unsettledDirectories: () => active
})
const git = (...args: string[]) => execFileSync('git', args, { cwd, env: env(), encoding: 'utf8' }).trim()

beforeEach(async () => {
  active = []
  root = await realpath(await mkdtemp(join(tmpdir(), 'scry-publish-')))
  userData = join(root, 'state')
  cwd = join(root, 'source')
  await mkdir(join(cwd, 'node_modules', 'demo'), { recursive: true })
  const project = { name: 'app', dependencies: { demo: '1.0.0' } }
  const packages = { 'node_modules/demo': { version: '1.0.0' } }
  const json = (name: string, value: unknown) => writeFile(join(cwd, name), JSON.stringify(value))
  await json('package.json', project)
  await json('package-lock.json', { lockfileVersion: 3, packages: { '': project, ...packages } })
  await json('node_modules/demo/package.json', { name: 'demo', version: '1.0.0' })
  await json('node_modules/.package-lock.json', { lockfileVersion: 3, packages })
  await writeFile(join(cwd, '.gitignore'), 'node_modules/\n')
  git('init', '-b', 'main')
  git('add', '.')
  git('-c', 'user.name=bingjiang0611', '-c', 'user.email=307659028+bingjiang0611@users.noreply.github.com', 'commit', '-m', 'source')
  service = open()
})
afterEach(async () => {
  vi.restoreAllMocks()
  await service.dispose()
  await rm(root, { recursive: true, force: true })
})

async function request() {
  const result = await service.workspaceChoices({ cwd, kind: 'branches' })
  if (result.status !== 'available') throw new Error(result.reason)
  const { repositoryId, revision, head } = result.data
  return { cwd, workspace: { operationId: randomUUID(), intent: {
    kind: 'newWorktree' as const, repositoryId, expectedRevision: revision, newBranch: 'prepared',
    base: { name: 'refs/heads/main', head: head!, kind: 'local' as const }
  } } }
}

async function loseReceipt() {
  const input = await request()
  const save = service.store.save.bind(service.store)
  const spy = vi.spyOn(service.store, 'save').mockImplementation(async entry => {
    if (entry.intent.workspace?.phase === 'prepared') throw new Error('lost acknowledgement')
    return save(entry)
  })
  await expect(service.prepareWorkspace(input)).rejects.toThrow('lost acknowledgement')
  spy.mockRestore()
  const { operationId, intent: { repositoryId } } = input.workspace
  const target = (await service.store.get(operationId))!.intent.workspace!.plan.cwd
  const identity = await service.git.identity(target)
  const { bucket } = await dependencyCache(userData, identity)
  await service.dispose()
  service = open()
  await request()
  return {
    target, input, bucket, marker: join(bucket, 'publish-' + identity.id + '.json'),
    inspect: () => service.inspectWorkspaceStart({ operationId, repositoryId })
  }
}

describe('dependency publication recovery', { timeout: 25_000 }, () => {
  it.each(['manifest', 'rewrite', 'remove'])('refuses a changed publication before handoff (%s)', async change => {
    const entry = 'node_modules/demo/index.js'
    await writeFile(join(cwd, entry), 'module.exports = 1')
    const input = await request()
    const replacement = change === 'manifest' ? JSON.stringify({ name: 'changed' }) : 'module.exports = 2'
    let target = ''
    let file = ''
    let confirmed = false
    const result = service.prepareWorkspace(input, { onProgress: event => {
      if (event.dependencies?.status === 'reused') confirmed = true
      if (event.cancellable || target) return
      const path = git('worktree', 'list', '--porcelain').split('\n')
        .find(line => line.startsWith('worktree ') && line.endsWith(input.workspace.operationId))!.slice(9)
      if (!existsSync(join(path, entry))) return
      target = path
      file = join(target, change === 'manifest' ? 'package.json' : entry)
      if (change === 'remove') unlinkSync(file)
      else writeFileSync(file, replacement)
    } })
    await expect(result).rejects.toThrow('核实依赖')
    expect(confirmed).toBe(false)
    if (change === 'remove') await expect(lstat(file)).rejects.toMatchObject({ code: 'ENOENT' })
    else expect(await readFile(file, 'utf8')).toBe(replacement)
    expect((await lstat(join(target, 'node_modules/demo/package.json'))).isFile()).toBe(true)
    expect((await service.store.get(input.workspace.operationId))?.operation.status).toBe('unknown')
    expect(service.store.isPreparedWorktree(target)).toBe(false)
  })

  it('relocates a pnpm command search path in new worktrees and the cache without editing the donor', async () => {
    const modules = join(cwd, 'node_modules')
    const pkg = '.pnpm/demo@1.0.0/node_modules/demo'
    const lock = JSON.stringify({
      lockfileVersion: '9.0', importers: { '.': { dependencies: { demo: { specifier: '1.0.0', version: '1.0.0' } } } },
      snapshots: { 'demo@1.0.0': {} }
    })
    git('rm', 'package-lock.json')
    await writeFile(join(cwd, 'pnpm-lock.yaml'), lock)
    git('add', 'pnpm-lock.yaml')
    git('-c', 'user.name=bingjiang0611', '-c', 'user.email=307659028+bingjiang0611@users.noreply.github.com', 'commit', '-m', 'pnpm')
    await rm(modules, { recursive: true })
    await mkdir(join(modules, pkg), { recursive: true })
    await writeFile(join(modules, '.pnpm/lock.yaml'), lock)
    await symlink(pkg, join(modules, 'demo'))
    await writeFile(join(modules, pkg, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0', bin: 'cli.js' }))
    await writeFile(join(modules, pkg, 'cli.js'), '#!/usr/bin/env node\nconsole.log(process.env.NODE_PATH)\n', { mode: 0o755 })
    const shim = '#!/bin/sh\nbasedir=$(dirname "$0")\nexport NODE_PATH="' + modules + '/.pnpm/node_modules"\nexec node "$basedir/../demo/cli.js" "$@"\n'
    const command = 'node_modules/.bin/demo'
    await mkdir(join(modules, '.bin'))
    await writeFile(join(cwd, command), shim, { mode: 0o755 })
    for (const kind of ['project', 'cache']) {
      const input = await request()
      input.workspace.intent.newBranch = 'tool/' + kind
      const result = await service.prepareWorkspace(input)
      expect(result.dependencies).toMatchObject({ status: 'reused', source: kind })
      const search = execFileSync(join(result.cwd, command), [], {
        cwd: result.cwd, encoding: 'utf8', env: { ...env(), PATH: dirname(process.execPath) + ':/usr/bin:/bin' }
      })
      expect(join(search.trim())).toBe(join(result.cwd, 'node_modules/.pnpm/node_modules'))
      expect(await readFile(join(cwd, command), 'utf8')).toBe(shim)
    }
  })

  it('rechecks the current revision and busy state before retrying a cleanly cancelled fork', async () => {
    const state = await service.read(cwd)
    if (state.status !== 'available') throw new Error(state.reason)
    const ref = { repositoryId: state.data.id, expectedRevision: state.data.revision }
    const tools = service.worktreeTools()
    const saved = await tools.snapshot({ ...ref, action: 'save', operationId: randomUUID() })
    if (saved.action !== 'save') throw new Error('missing snapshot')
    const fork = { ...ref, operationId: randomUUID(), action: 'fork' as const, snapshotId: saved.snapshot.id, branch: 'retry' }
    const save = service.store.save.bind(service.store)
    const spy = vi.spyOn(service.store, 'save').mockImplementation(async record => {
      await save(record)
      if (record.operation.id === fork.operationId && record.intent.workspace?.creationPending)
        expect(await service.cancelWorkspaceStart(fork)).toBe(true)
    })
    await expect(tools.snapshot(fork)).rejects.toThrow('workspace_start_cancelled')
    spy.mockRestore()
    expect((await service.store.get(fork.operationId))?.intent.workspace?.phase).toBe('planned')
    active = [cwd]
    await expect(tools.snapshot(fork)).rejects.toThrow('等待任务结束')
    active = []
    await writeFile(join(cwd, 'later'), 'modified')
    await expect(tools.snapshot(fork)).rejects.toThrow('已变化')
    expect(git('branch', '--list', fork.branch)).toBe('')
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1)
  })

  it('closes cancellation before publishing dependencies and cannot strand a successful copy', async () => {
    const controller = new AbortController()
    let cancellable: boolean | undefined
    const result = await service.prepareWorkspace(await request(), {
      signal: controller.signal,
      onProgress: event => {
        if (event.stage === 'verifying' && !event.cancellable) {
          cancellable = event.cancellable
          controller.abort()
        }
      }
    })
    expect(cancellable).toBe(false)
    expect(result.dependencies?.status).toBe('reused')
    expect(await service.store.unresolved((await service.git.identity(cwd)).commonDir)).toBe(false)
    expect((await lstat(join(result.cwd, 'node_modules/demo/package.json'))).isFile()).toBe(true)
  })

  it.each(['stale', '@unknown/old', 'demo/node_modules/extra', 'demo/node_modules/@scope/extra'])(
    'rejects an unlisted npm package at %s', async name => {
      const directory = join(cwd, 'node_modules', name)
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'package.json'), JSON.stringify({ name: 'stale', version: '1.2.0' }))
      const result = await service.prepareWorkspace(await request())
      expect(result.dependencies).toEqual({ status: 'skipped', reason: 'mismatch' })
      await expect(lstat(join(result.cwd, 'node_modules'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readTemplate(await dependencyCache(userData, await service.git.identity(cwd)))).toBeNull()
    }
  )

  it('refuses an unlisted package in a cache even when its digest matches', async () => {
    await service.prepareWorkspace(await request())
    const cache = await dependencyCache(userData, await service.git.identity(cwd))
    const row = (await readTemplate(cache))!
    const folder = join(cache.bucket, row.directory)
    const extra = join(folder, 'demo/node_modules/extra')
    await mkdir(extra, { recursive: true })
    await writeFile(join(extra, 'index.js'), 'module.exports = 0')
    await touchTemplate(cache, { ...row, ...await tree.inspectDependencyTree(folder) })
    await rm(join(cwd, 'node_modules'), { recursive: true })
    const next = await request()
    next.workspace.intent.newBranch = 'second'
    const result = await service.prepareWorkspace(next)
    expect(result.dependencies?.status).toBe('skipped')
    await expect(lstat(join(result.cwd, 'node_modules'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readTemplate(cache)).toBeNull()
  })

  it('allows inspection immediately after a fork loses its intermediate journal write', async () => {
    const overview = await service.read(cwd)
    if (overview.status !== 'available') throw new Error(overview.reason)
    const ref = { repositoryId: overview.data.id, expectedRevision: overview.data.revision }
    const tools = service.worktreeTools()
    const saved = await tools.snapshot({ ...ref, action: 'save', operationId: randomUUID() })
    if (saved.action !== 'save') throw new Error('missing snapshot')
    const fork = { ...ref, action: 'fork' as const, snapshotId: saved.snapshot.id, operationId: randomUUID(), branch: 'from-snapshot' }
    const journal = join(userData, 'source-control', 'operations')
    const save = service.store.save.bind(service.store)
    const spy = vi.spyOn(service.store, 'save').mockImplementation(async record => {
      const state = record.intent.workspace
      if (state?.phase !== 'git_requested' || state.creationPending || record.operation.status !== 'running') return save(record)
      await rename(journal, journal + '-offline')
      await writeFile(journal, 'unavailable')
      try { await save(record) } finally {
        await rm(journal)
        await rename(journal + '-offline', journal)
      }
    })
    await expect(tools.snapshot(fork)).rejects.toThrow('准备日志')
    spy.mockRestore()
    const history = await service.operations(ref)
    expect(history.find(row => row.id === fork.operationId)).toMatchObject({ status: 'unknown' })
    await expect(service.reconcile(fork)).resolves.toMatchObject({ status: 'unknown' })
    await expect(service.acknowledge(fork)).resolves.toMatchObject({ acknowledged: true })
    await expect(tools.snapshot(fork)).rejects.toThrow('重新选择')
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2)
  })

  it.each(['disabled', 'unsupported'])('collects expired caches on a new tree even when reuse is %s', async reason => {
    const initial = await request()
    const settings = service.worktreeTools()
    const repositoryId = initial.workspace.intent.repositoryId
    const first = await service.prepareWorkspace(initial)
    const cache = await dependencyCache(userData, await service.git.identity(cwd))
    const row = (await readTemplate(cache))!
    await writeFile(join(cache.bucket, 'current.json'), JSON.stringify({ ...row, usedAt: Date.now() - 31 * 86400_000 }))
    if (reason === 'disabled') await settings.configure({ repositoryId, action: 'reuse', enabled: false })
    else {
      git('rm', 'package-lock.json')
      git('-c', 'user.name=bingjiang0611', '-c', 'user.email=307659028+bingjiang0611@users.noreply.github.com', 'commit', '-m', 'remove lock')
    }
    expect((await settings.read({ repositoryId })).settings.cachedAt).not.toBeNull()
    const next = await request()
    next.workspace.intent.newBranch = 'without-cache'
    expect((await service.prepareWorkspace(next)).dependencies).toEqual({ status: 'skipped', reason })
    expect((await settings.read({ repositoryId })).settings.cachedAt).toBeNull()
    await expect(lstat(join(cache.bucket, row.directory))).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await lstat(join(first.cwd, 'node_modules/demo/package.json'))).isFile()).toBe(true)
  })

  it.each(['mixed', 'all changed', 'donor only'])('rejects a same-size installation change during copying (%s)', async change => {
    const before = join(cwd, 'node_modules/demo')
    await writeFile(join(before, 'a.js'), 'old')
    await writeFile(join(before, 'b.js'), 'old')
    const copy = tree.copyDependencyTree
    vi.spyOn(tree, 'copyDependencyTree').mockImplementationOnce(async (...args) => {
      const result = await copy(...args)
      await writeFile(join(before, 'a.js'), 'new')
      await writeFile(join(before, 'b.js'), 'new')
      if (change !== 'donor only') await writeFile(join(args[1], 'demo/a.js'), 'new')
      if (change === 'all changed') await writeFile(join(args[1], 'demo/b.js'), 'new')
      return result
    })
    const input = await request()
    const target = await service.prepareWorkspace(input)
    expect(target.dependencies).toEqual({ status: 'skipped', reason: 'mismatch' })
    await expect(lstat(join(target.cwd, 'node_modules'))).rejects.toMatchObject({ code: 'ENOENT' })
    const overview = await service.worktreeTools().read({ repositoryId: input.workspace.intent.repositoryId })
    expect(overview.settings.cachedAt).toBeNull()
  })

  it('preserves acknowledgement during repeated inspections without ever replaying the old request', async () => {
    const { input, target, inspect } = await loseReceipt()
    const ref = { repositoryId: input.workspace.intent.repositoryId, operationId: input.workspace.operationId }
    const demo = join(target, 'node_modules/demo/edited')
    await writeFile(demo, 'changed')
    await expect(inspect()).resolves.toMatchObject({ status: 'available', data: { operation: { status: 'unknown' } } })
    await service.acknowledge(ref)
    await expect(inspect()).resolves.toMatchObject({ status: 'available', data: {
      phase: 'git_requested', operation: { status: 'unknown', acknowledged: true }
    } })
    await rm(demo)
    await expect(service.prepareWorkspace(input)).rejects.toThrow('重新选择')
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2)
  })

  it('reconstructs an installed worktree after restart without copying twice', async () => {
    const { input, target, bucket, inspect } = await loseReceipt()
    const directory = join(target, 'node_modules')
    const original = await lstat(directory)
    const dependencies = { status: 'reused', source: 'project' }
    await expect(inspect()).resolves.toMatchObject({ status: 'available', data: { phase: 'prepared', workspace: { dependencies } } })
    expect((await readdir(bucket)).some(name => name.startsWith('publish-'))).toBe(false)
    await expect(service.prepareWorkspace(input)).resolves.toMatchObject({ cwd: target, dependencies })
    expect((await lstat(directory)).ino).toBe(original.ino)
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2)
  })

  it('distinguishes an interrupted empty reservation from a modified target without deleting either', async () => {
    const { marker, target, inspect } = await loseReceipt()
    const folder = join(target, 'node_modules')
    const saved = JSON.parse(await readFile(marker, 'utf8'))
    await rename(folder, join(root, 'unpublished'))
    await mkdir(folder)
    const stat = await lstat(folder, { bigint: true })
    await writeFile(marker, JSON.stringify({ ...saved, reserved: String(stat.dev) + '/' + String(stat.ino) }))
    const note = join(folder, 'note')
    await writeFile(note, 'user')
    await expect(inspect()).resolves.toMatchObject({ status: 'available', data: { phase: 'git_requested' } })
    expect(await readFile(note, 'utf8')).toBe('user')
    await rm(note)
    await expect(inspect()).resolves.toMatchObject({ status: 'available', data: {
      phase: 'prepared', workspace: { dependencies: { status: 'skipped', reason: 'unknown' } }
    } })
    expect(await readdir(folder)).toEqual([])
  })

  it('retains concurrent edits if post-publication Git verification fails', async () => {
    const input = await request()
    const run = service.git.run.bind(service.git)
    let note = ''
    vi.spyOn(service.git, 'run').mockImplementation(async (path, args, ...options) => {
      if (path !== cwd && args.includes('ls-files') && args.includes('--others') && args.includes('node_modules') &&
          (await lstat(join(path, 'node_modules')).catch(() => null))?.isDirectory()) {
        note = join(path, 'node_modules', 'preserve.txt')
        await writeFile(note, 'mine')
        throw new Error('verification interrupted')
      }
      return run(path, args, ...options)
    })
    await expect(service.prepareWorkspace(input)).rejects.toThrow('无法核实依赖目录状态')
    expect(note).not.toBe('')
    expect(await readFile(note, 'utf8')).toBe('mine')
    const status = await service.inspectWorkspaceStart({
      repositoryId: input.workspace.intent.repositoryId, operationId: input.workspace.operationId
    })
    expect(status).toMatchObject({ status: 'available', data: { phase: 'git_requested', operation: { status: 'unknown' } } })
    expect(await readFile(note, 'utf8')).toBe('mine')
  })
})
