import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { WorkspacePrepareRequest, WorkspaceStartSelection } from '../../shared/workspace-selection'
import { SourceControlService } from './service'
import { ScProcess } from './process'
import { createWorkspaceRuntime } from '../bootstrap/workspace-runtime'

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
  await service.dispose()
  await rm(root, { recursive: true, force: true })
})

describe('prepareWorkspace with real Git', { timeout: 15_000 }, () => {
  it('prepares the current cwd and replays the same operation without starting anything', async () => {
    await writeFile(join(cwd, 'base.txt'), 'source dirty\n')
    const workspace = await selection('current')
    const input: WorkspacePrepareRequest = { cwd, workspace }
    const prepared = await service.prepareWorkspace(input)
    expect(prepared.cwd).toBe(cwd)
    expect(service.store.isPreparedWorktree(cwd)).toBe(false)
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
})
