import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IpcMainInvokeEvent } from 'electron'
import type { WorkspacePrepareProgress, WorkspacePrepareRequest, WorkspaceStartSelection } from '../../shared/workspace-selection'
import { SourceControlService } from './service'
import { ScProcess } from './process'
import { createWorkspaceRuntime } from '../bootstrap/workspace-runtime'
import { prepareWorkspace } from './workspace-start'
import { registerWorkspaceSelectionIpc } from './workspace-ipc'
import { saveWorktreeSnapshot } from './worktree-snapshots'
import type { WorktreeSnapshot } from '../../shared/worktree-snapshot'

let root: string
let cwd: string
let home: string
let userData: string
let service: SourceControlService
const environment = () => ({ PATH: '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1' })
const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd, env: environment(), encoding: 'utf8' }).trim()
const createService = () => new SourceControlService({
  userData, process: new ScProcess(environment), unsettledDirectories: () => [],
  authorizeDirectory: path => path, registeredWorkspaceRun: () => true
})
async function selection(kind: 'current' | 'newWorktree'): Promise<WorkspaceStartSelection> {
  const result = await service.workspaceChoices({ cwd, kind: 'branches' })
  if (result.status !== 'available') throw new Error(result.reason)
  const data = result.data
  const expected = { repositoryId: data.repositoryId, expectedRevision: data.revision }
  const intent = kind === 'current' ? { ...expected, kind } as const : {
    ...expected, kind, base: { name: 'refs/heads/main', kind: 'local' as const, head: data.head! }, newBranch: 'generated/prepare'
  }
  return { operationId: randomUUID(), intent }
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'scry-workspace-prepare-')))
  cwd = join(root, 'source')
  home = join(root, 'home')
  userData = join(root, 'data')
  await mkdir(cwd)
  await mkdir(home)
  git('init', '-b', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  await writeFile(join(cwd, 'base.txt'), 'initial\n')
  git('add', '.')
  git('commit', '-m', 'initial')
  service = createService()
})
afterEach(async () => {
  vi.restoreAllMocks()
  await service.dispose()
  await rm(root, { recursive: true, force: true })
})

async function prepareFork(workspace: WorkspaceStartSelection, snapshot: WorktreeSnapshot, signal?: AbortSignal) {
  return prepareWorkspace(await service.git.identity(cwd), { cwd, workspace }, {
    git: service.git, store: service.store, userData, busy: async () => false,
    authorize: path => path, registeredRun: () => false
  }, { snapshot, signal })
}

describe('prepareWorkspace with real Git', { timeout: 15_000 }, () => {
  it('reports dependency preparation during a local first send and ignores injected snapshot options', async () => {
    const workspace = await selection('newWorktree')
    const progress: WorkspacePrepareProgress[] = []
    const handlers = new Map<string, (event: IpcMainInvokeEvent, request: unknown) => unknown>()
    registerWorkspaceSelectionIpc((channel, listener) => handlers.set(channel, listener), service, event => progress.push(event))
    const snapshotId = randomUUID()
    const prepared = await handlers.get('workspaceSelection:prepare')!({} as IpcMainInvokeEvent, {
      cwd, snapshot: { id: snapshotId }, workspace: { ...workspace, intent: { ...workspace.intent, snapshotId } }
    })
    expect(prepared).toMatchObject({ operationId: workspace.operationId, dependencies: { status: 'skipped' } })
    expect(progress.some(item => item.stage === 'dependencies' && item.cancellable)).toBe(true)
    expect(progress.at(-1)).toMatchObject({ stage: 'completed', dependencies: { status: 'skipped' }, cancellable: false })
  })

  it('prepares the current cwd and replays the same operation without starting anything', async () => {
    await writeFile(join(cwd, 'base.txt'), 'source dirty\n')
    const workspace = await selection('current')
    const input: WorkspacePrepareRequest = { cwd, workspace }
    const prepared = await service.prepareWorkspace(input)
    expect(prepared.cwd).toBe(cwd)
    expect(prepared.dependencies).toBeUndefined()
    expect(service.store.isPreparedWorktree(cwd)).toBe(false)
    expect(service.store.isPreparedTarget(cwd)).toBe(false)
    expect(prepared.operationId).toBe(workspace.operationId)
    expect(await service.prepareWorkspace(input)).toEqual(prepared)
    expect(await readFile(join(cwd, 'base.txt'), 'utf8')).toBe('source dirty\n')
    const record = await service.store.get(workspace.operationId)
    expect(record?.operation).toMatchObject({ action: 'prepareWorkspace', status: 'succeeded' })
    expect(record?.intent.workspace?.phase).toBe('prepared')
    const inspected = await service.inspectWorkspaceStart({ ...workspace.intent, operationId: workspace.operationId })
    if (inspected.status !== 'available' || !inspected.data) throw new Error('Expected prepared workspace')
    expect(inspected.data.phase).toBe('prepared')
    expect(inspected.data.workspace?.cwd).toBe(cwd)
    expect(JSON.stringify(record)).not.toContain('prompt')
  })

  it('creates one worktree and reuses it after a restart without creating another', async () => {
    const runtime = createWorkspaceRuntime({
      appUserDataDir: userData, loadSessions: () => [],
      isPreparedWorktree: path => service.store.isPreparedWorktree(path)
    })
    const workspace = await selection('newWorktree')
    const prepared = await service.prepareWorkspace({ cwd, workspace })
    expect(runtime.resolveKnownProjectDirectory(prepared.cwd)).toBe(prepared.cwd)
    expect(service.preparedWorkspaceSource(prepared.cwd)).toBe(cwd)
    runtime.rememberProject(prepared.cwd)
    expect(runtime.knownProjectDirectories()).toEqual(new Set())
    expect(prepared.cwd).toContain(join(userData, 'worktrees'))
    expect(prepared.branchRef).toBe('refs/heads/generated/prepare')
    expect(prepared.dependencies?.status).toBe('skipped')
    expect(await readFile(join(prepared.cwd, 'base.txt'), 'utf8')).toBe('initial\n')
    await service.dispose()
    service = createService()
    await service.workspaceChoices({ cwd, kind: 'branches' })
    const replayed = await service.prepareWorkspace({ cwd, workspace })
    expect(runtime.resolveKnownProjectDirectory(replayed.cwd)).toBe(prepared.cwd)
    expect(service.preparedWorkspaceSource(replayed.cwd)).toBe(cwd)
    expect(replayed).toEqual(prepared)
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2)
  })

  it('rejects reusing the same operation for a different workspace request', async () => {
    const workspace = await selection('newWorktree')
    if (workspace.intent.kind !== 'newWorktree') throw new Error('expected worktree selection')
    await service.prepareWorkspace({ cwd, workspace })
    const changed: WorkspaceStartSelection = { ...workspace, intent: { ...workspace.intent, newBranch: 'generated/other' } }
    await expect(service.prepareWorkspace({ cwd, workspace: changed })).rejects.toThrow('操作标识已用于另一个工作区请求')
  })

  it.each(['set', 'unset', 'unspecified'])('rejects a fork with an executable filter named %s before checkout', async name => {
    await writeFile(join(cwd, '.gitattributes'), 'base.txt filter=' + name + '\n')
    git('add', '.gitattributes')
    git('commit', '-m', 'attributes')
    const snapshot = await saveWorktreeSnapshot(service.git, await service.git.identity(cwd), userData)
    const marker = join(home, 'filter-ran')
    git('config', 'filter.' + name + '.smudge', 'touch "' + marker + '" && cat')
    const workspace = await selection('newWorktree')
    await expect(prepareFork(workspace, snapshot)).rejects.toThrow('filter ' + name)
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1)
    expect(git('branch', '--list', 'generated/prepare')).toBe('')
  })

  it('forks the snapshot commit, preserves working and staged content, and binds any replay to this snapshot', async () => {
    await writeFile(join(cwd, 'base.txt'), 'staged')
    git('add', 'base.txt')
    await writeFile(join(cwd, 'base.txt'), 'snapshot')
    const snapshot = await saveWorktreeSnapshot(service.git, await service.git.identity(cwd), userData)
    git('commit', '-m', 'advance base')
    await writeFile(join(cwd, 'base.txt'), 'source')
    const workspace = await selection('newWorktree')
    const prepared = await prepareFork(workspace, snapshot)
    expect(git('-C', prepared.cwd, 'rev-parse', 'HEAD')).toBe(snapshot.head)
    expect(git('-C', prepared.cwd, 'show', ':base.txt')).toBe('staged')
    expect(await readFile(join(prepared.cwd, 'base.txt'), 'utf8')).toBe('snapshot')
    expect(await readFile(join(cwd, 'base.txt'), 'utf8')).toBe('source')
    expect(await prepareFork(workspace, snapshot)).toEqual(prepared)
    await expect(service.prepareWorkspace({ cwd, workspace })).rejects.toThrow('另一个工作区请求')
    await expect(prepareFork(workspace, { ...snapshot, id: randomUUID() })).rejects.toThrow('另一个工作区请求')
    await expect(prepareFork(await selection('current'), snapshot)).rejects.toThrow('新建 worktree')
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2)
  })

  it('ends the fork cancellation window before applying changes from a snapshot', async () => {
    await writeFile(join(cwd, 'base.txt'), 'saved')
    const source = await service.git.identity(cwd)
    const snapshot = await saveWorktreeSnapshot(service.git, source, userData)
    const workspace = await selection('newWorktree')
    const controller = new AbortController()
    let enabled = true
    const events: WorkspacePrepareProgress[] = []
    const prepared = await prepareWorkspace(source, { cwd, workspace }, {
      git: service.git, store: service.store, userData, busy: async () => false,
      authorize: path => path, registeredRun: () => false
    }, {
      snapshot, signal: controller.signal,
      onCancellableChange: state => { enabled = state },
      onProgress: event => {
        events.push(event)
        if (event.stage === 'dependencies' && enabled) controller.abort()
      }
    })
    expect(events.some(e => e.stage === 'checking_out' && e.cancellable)).toBe(true)
    expect(events.find(e => e.stage === 'dependencies')).toMatchObject({ cancellable: false })
    expect(await readFile(join(prepared.cwd, 'base.txt'), 'utf8')).toBe('saved')
    expect(await service.store.unresolved(source.commonDir)).toBe(false)
  })

  it('never cleans a foreign same-commit branch if cancellation wins before Git is spawned', async () => {
    const workspace = await selection('newWorktree')
    const snapshot = await saveWorktreeSnapshot(service.git, await service.git.identity(cwd), userData)
    const controller = new AbortController()
    const save = service.store.save.bind(service.store)
    let created = false
    vi.spyOn(service.store, 'save').mockImplementation(async record => {
      await save(record)
      if (!created && record.intent.workspace?.creationPending) {
        created = true
        git('branch', 'generated/prepare', snapshot.head)
        controller.abort()
      }
    })
    await expect(prepareFork(workspace, snapshot, controller.signal)).rejects.toThrow('workspace_start_cancelled')
    expect(created).toBe(true)
    expect(git('rev-parse', 'refs/heads/generated/prepare')).toBe(snapshot.head)
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1)
  })

  it('permits a retry when the snapshot fork is cancelled before Git starts', async () => {
    const workspace = await selection('newWorktree')
    const snapshot = await saveWorktreeSnapshot(service.git, await service.git.identity(cwd), userData)
    const controller = new AbortController()
    const persist = service.store.save.bind(service.store)
    const spy = vi.spyOn(service.store, 'save').mockImplementation(async record => {
      await persist(record)
      if (record.intent.workspace?.phase === 'git_requested') controller.abort()
    })
    await expect(prepareFork(workspace, snapshot, controller.signal)).rejects.toThrow('workspace_start_cancelled')
    spy.mockRestore()
    expect(await service.store.unresolved((await service.git.identity(cwd)).commonDir)).toBe(false)
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1)
    await expect(prepareFork(workspace, snapshot)).resolves.toMatchObject({ branchRef: 'refs/heads/generated/prepare' })
  })

  it.each(['disk', 'index'])('keeps concurrent %s changes and refuses to confirm a stale snapshot fork', async which => {
    const workspace = await selection('newWorktree')
    const snapshot = await saveWorktreeSnapshot(service.git, await service.git.identity(cwd), userData)
    const source = await service.git.identity(cwd)
    let target = ''
    await expect(prepareWorkspace(source, { cwd, workspace }, {
      git: service.git, store: service.store, userData, busy: async () => false,
      authorize: path => path, registeredRun: () => false
    }, {
      snapshot, onProgress: event => {
        if (event.stage !== 'dependencies' || target) return
        target = git('worktree', 'list', '--porcelain').split('\n')
          .find(line => line.startsWith('worktree ') && line.endsWith(workspace.operationId))!.slice(9)
        writeFileSync(join(target, 'base.txt'), 'external edit')
        if (which === 'index') git('-C', target, 'add', 'base.txt')
      }
    })).rejects.toThrow('快照')
    expect(await readFile(join(target, 'base.txt'), 'utf8')).toBe('external edit')
    expect((await service.store.get(workspace.operationId))?.operation.status).toBe('unknown')
    expect(service.store.isPreparedWorktree(target)).toBe(false)
  })

  it('only reconciles a lost fork receipt after the snapshot content is confirmed', async () => {
    await writeFile(join(cwd, 'base.txt'), 'snapshot')
    const snapshot = await saveWorktreeSnapshot(service.git, await service.git.identity(cwd), userData)
    const workspace = await selection('newWorktree')
    const persist = service.store.save.bind(service.store)
    const spy = vi.spyOn(service.store, 'save').mockImplementation(async record => {
      if (record.intent.workspace?.phase === 'prepared') throw new Error('receipt lost')
      await persist(record)
    })
    await expect(prepareFork(workspace, snapshot)).rejects.toThrow('receipt lost')
    spy.mockRestore()
    const target = (await service.store.get(workspace.operationId))!.intent.workspace!.plan.cwd
    const inspect = () => service.inspectWorkspaceStart({ ...workspace.intent, operationId: workspace.operationId })
    await writeFile(join(target, 'base.txt'), 'partial')
    await expect(inspect()).resolves.toMatchObject({ status: 'available', data: {
      phase: 'git_requested', operation: { status: 'unknown' }
    } })
    expect(service.store.isPreparedWorktree(target)).toBe(false)
    await expect(prepareFork(workspace, snapshot)).rejects.toThrow('结果仍未知')
    expect(await readFile(join(target, 'base.txt'), 'utf8')).toBe('partial')
    await writeFile(join(target, 'base.txt'), 'snapshot')
    await expect(inspect()).resolves.toMatchObject({ status: 'available', data: {
      phase: 'prepared', workspace: { cwd: target }, operation: { status: 'succeeded', message: expect.stringContaining('快照') }
    } })
    expect((await service.store.get(workspace.operationId))?.operation.status).toBe('succeeded')
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2)
  })

  it('recognizes a fork that lost its final success receipt after restarting', async () => {
    await writeFile(join(cwd, 'base.txt'), 'snapshot')
    const snapshot = await saveWorktreeSnapshot(service.git, await service.git.identity(cwd), userData)
    const workspace = await selection('newWorktree')
    const persist = service.store.save.bind(service.store)
    vi.spyOn(service.store, 'save').mockImplementation(async record => {
      if (record.operation.status === 'succeeded') throw new Error('interrupted')
      await persist(record)
    })
    await expect(prepareFork(workspace, snapshot)).rejects.toThrow('interrupted')
    await service.dispose()
    service = createService()
    await selection('current')
    const ref = { repositoryId: workspace.intent.repositoryId, operationId: workspace.operationId }
    expect(await service.reconcile(ref)).toMatchObject({ status: 'succeeded', message: expect.stringContaining('快照') })
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2)
  })

  it('cleans a new empty fork when the selected snapshot disappears before apply', async () => {
    const offline = join(root, 'temporarily-offline')
    git('worktree', 'add', '-q', '-b', 'offline', offline, 'HEAD')
    await rm(offline, { recursive: true })
    const prior = git('worktree', 'list', '--porcelain')
    expect(prior).toContain(offline)
    await writeFile(join(cwd, 'base.txt'), 'snapshot')
    const snapshot = await saveWorktreeSnapshot(service.git, await service.git.identity(cwd), userData)
    const workspace = await selection('newWorktree')
    await expect(prepareFork(workspace, { ...snapshot, id: randomUUID() })).rejects.toThrow()
    expect(git('worktree', 'list', '--porcelain')).toBe(prior)
    expect(git('for-each-ref', '--format=%(refname)', 'refs/heads/generated/prepare')).toBe('')
    expect(await readFile(join(cwd, 'base.txt'), 'utf8')).toBe('snapshot')
  })

  it('keeps a failed fork unbound when another writer populated its directory', async () => {
    await writeFile(join(cwd, 'base.txt'), 'snapshot')
    const snapshot = await saveWorktreeSnapshot(service.git, await service.git.identity(cwd), userData)
    const workspace = await selection('newWorktree')
    const run = service.git.run.bind(service.git)
    const spy = vi.spyOn(service.git, 'run').mockImplementation(async (path, args, ...options) => {
      const result = await run(path, args, ...options)
      if (args.includes('worktree') && args.includes('add')) {
        const directory = args[args.indexOf('--') + 1]
        await writeFile(join(directory, 'notes.txt'), 'do not delete')
      }
      return result
    })
    await expect(prepareFork(workspace, snapshot)).rejects.toThrow('已有改动')
    spy.mockRestore()
    const target = (await service.store.get(workspace.operationId))!.intent.workspace!.plan.cwd
    expect(await readFile(join(target, 'notes.txt'), 'utf8')).toBe('do not delete')
    expect(service.store.isPreparedWorktree(target)).toBe(false)
    await expect(service.inspectWorkspaceStart({ ...workspace.intent, operationId: workspace.operationId }))
      .resolves.toMatchObject({ status: 'available', data: { phase: 'git_requested', operation: { status: 'unknown' } } })
  })

  it('keeps the main checkout a project while a linked worktree selected as a target stays a run directory', async () => {
    const linked = join(root, 'linked')
    git('branch', 'feature')
    git('worktree', 'add', '-q', linked, 'feature')
    expect((await service.read(linked)).status).toBe('available')
    const fromLinked = await service.workspaceChoices({ cwd: linked, kind: 'worktrees' })
    if (fromLinked.status !== 'available' || fromLinked.data.page.kind !== 'worktrees') throw new Error('choices unavailable')
    const mainChoice = fromLinked.data.page.items.find(item => item.path === cwd)
    if (!mainChoice) throw new Error('main checkout missing from worktree choices')
    const preparedMain = await service.prepareWorkspace({ cwd: linked, workspace: {
      operationId: randomUUID(),
      intent: {
        repositoryId: fromLinked.data.repositoryId, expectedRevision: fromLinked.data.revision,
        kind: 'existingWorktree', worktreeId: mainChoice.id
      }
    } })
    expect(preparedMain.cwd).toBe(cwd)
    expect(preparedMain.worktreeKind).toBe('main')
    expect(service.store.isPreparedWorktree(cwd)).toBe(false)
    expect(service.store.isPreparedTarget(cwd)).toBe(true)
    const preparedAt = (await service.store.get(preparedMain.operationId))!.operation.startedAt
    expect(service.store.isPreparedTarget(cwd, preparedAt - 1)).toBe(true)
    expect(service.store.isPreparedTarget(cwd, preparedAt)).toBe(false)
    expect(service.preparedWorkspaceSource(cwd)).toBeUndefined()
    writeFileSync(join(userData, 'projects.json'), JSON.stringify([
      { cwd, lastOpenedAt: 1, removedAt: 1 },
      { cwd: linked, lastOpenedAt: 1, removedAt: 1 }
    ]))
    const runtime = createWorkspaceRuntime({
      appUserDataDir: userData, loadSessions: () => [],
      isPreparedWorktree: path => service.store.isPreparedWorktree(path),
      isPreparedTarget: path => service.store.isPreparedTarget(path)
    })
    expect(runtime.resolveKnownProjectDirectory(cwd)).toBe(cwd)
    expect(runtime.resolveRemoteProjectDirectory(cwd)).toBe(cwd)
    expect(runtime.projectRemovedAt(cwd)).toBeUndefined()
    expect(runtime.knownProjectDirectories()).toEqual(new Set([cwd]))
    expect(runtime.projectRemovedAt(linked)).toBe(1)

    const fromMain = await service.workspaceChoices({ cwd, kind: 'worktrees' })
    if (fromMain.status !== 'available' || fromMain.data.page.kind !== 'worktrees') throw new Error('choices unavailable')
    const linkedChoice = fromMain.data.page.items.find(item => item.path === linked)
    if (!linkedChoice) throw new Error('linked worktree missing from worktree choices')
    const preparedLinked = await service.prepareWorkspace({ cwd, workspace: {
      operationId: randomUUID(),
      intent: {
        repositoryId: fromMain.data.repositoryId, expectedRevision: fromMain.data.revision,
        kind: 'existingWorktree', worktreeId: linkedChoice.id
      }
    } })
    expect(preparedLinked.cwd).toBe(linked)
    expect(preparedLinked.worktreeKind).toBe('linked')
    expect(service.store.isPreparedWorktree(linked)).toBe(true)
    expect(service.preparedWorkspaceSource(linked)).toBe(cwd)
    expect(runtime.projectRemovedAt(linked)).toBe(1)
    expect(runtime.knownProjectDirectories()).toEqual(new Set([cwd]))
    expect(runtime.resolveRemoteProjectDirectory(linked)).toBe(linked)
  })
})
