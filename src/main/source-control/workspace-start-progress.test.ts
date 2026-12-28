import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeAgentStartRequest } from '../../shared/runtime'
import type { WorkspacePrepareProgress, WorkspaceStartSelection } from '../../shared/workspace-selection'
import { ScProcess } from './process'
import { SourceControlService } from './service'
import { parseGitCheckoutProgress } from './workspace-git'
import type { StartPreparedWorkspace, WorkspaceStartRequest } from './workspace-start'

let root: string
let cwd: string
let home: string
let userData: string
let service: SourceControlService
let authorized: Set<string>
let running: string[]
let registered: Map<string, string>
let providerCalls: string[]
const environment = () => ({ PATH: '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1' })
const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd, env: environment(), encoding: 'utf8' }).trim()
const createService = () => new SourceControlService({
  userData, process: new ScProcess(environment), unsettledDirectories: () => running,
  authorizeDirectory: path => {
    if (!authorized.has(path)) throw new Error('revoked project')
    return path
  },
  registeredWorkspaceRun: (runId, path) => registered.get(runId) === path
})
const start: StartPreparedWorkspace = async (target, runId, admit) => {
  authorized.add(target.cwd)
  await admit(() => {
    registered.set(runId, target.cwd)
    running.push(target.cwd)
  })
  providerCalls.push(target.cwd)
  return { runId }
}

async function newWorktreeSelection(branch: string): Promise<WorkspaceStartSelection> {
  const result = await service.workspaceChoices({ cwd, kind: 'branches' })
  if (result.status !== 'available') throw new Error(result.reason)
  return {
    operationId: randomUUID(),
    intent: {
      repositoryId: result.data.repositoryId,
      expectedRevision: result.data.revision,
      kind: 'newWorktree',
      base: { name: 'refs/heads/main', kind: 'local', head: result.data.head! },
      newBranch: branch
    }
  }
}

function request(workspace: WorkspaceStartSelection, prompt = 'task'): WorkspaceStartRequest {
  const commandId = randomUUID()
  return { ...normalizeAgentStartRequest({ prompt, cwd, commandId, expectedExternalSessionId: null }), cwd, commandId, workspace }
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'scry-workspace-progress-')))
  cwd = join(root, 'source with spaces')
  home = join(root, 'home')
  userData = join(root, 'data')
  await mkdir(cwd)
  await mkdir(home)
  authorized = new Set([cwd])
  running = []
  registered = new Map()
  providerCalls = []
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

describe('workspace worktree progress streaming and cancellation with real Git', { timeout: 15_000 }, () => {
  it.each(['prepare', 'start', 'success'])('only announces reuse after final verification and a durable receipt (%s)', async mode => {
    const project = { name: 'demo', dependencies: { dep: '1.0.0' } }
    const packages = { 'node_modules/dep': { version: '1.0.0' } }
    await mkdir(join(cwd, 'node_modules/dep'), { recursive: true })
    await writeFile(join(cwd, '.gitignore'), 'node_modules/\n')
    await writeFile(join(cwd, 'package.json'), JSON.stringify(project))
    await writeFile(join(cwd, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': project, ...packages } }))
    await writeFile(join(cwd, 'node_modules/.package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }))
    await writeFile(join(cwd, 'node_modules/dep/package.json'), JSON.stringify({ name: 'dep', version: '1.0.0' }))
    git('add', '.')
    git('commit', '-m', 'dependencies')
    const input = request(await newWorktreeSelection('verified/late'))
    const events: WorkspacePrepareProgress[] = []
    let changed = ''
    const onProgress = (event: WorkspacePrepareProgress) => {
      events.push(event)
      if (mode === 'success' || changed || event.stage !== 'verifying' ||
          !events.some(item => item.stage === 'dependencies')) return
      const target = git('worktree', 'list', '--porcelain').split('\n')
        .find(line => line.startsWith('worktree ') && line.endsWith(input.workspace.operationId))!.slice(9)
      changed = join(target, mode === 'prepare' ? 'package.json' : 'package-lock.json')
      writeFileSync(changed, '{"changed":true}')
    }
    const run = mode === 'prepare' ? service.prepareWorkspace(input, { onProgress })
      : service.startWorkspace(input, start, undefined, { onProgress })
    if (mode === 'success') {
      await run
      expect(events.filter(event => event.dependencies?.status === 'reused').map(event => event.stage)).toEqual(['completed'])
      expect(providerCalls).toHaveLength(1)
    } else {
      await expect(run).rejects.toThrow('核实依赖')
      expect(await readFile(changed, 'utf8')).toBe('{"changed":true}')
      expect(providerCalls).toEqual([])
      expect(events.some(event => event.dependencies?.status === 'reused')).toBe(false)
      expect((await service.store.get(input.workspace.operationId))?.operation.status).toBe('unknown')
    }
  })

  it('streams staged worktree progress with real Git checkout progress and parses stderr percentages strictly', async () => {
    expect(parseGitCheckoutProgress('Updating files:  42% (126/300)\rUpdating files: 100% (300/300), done.\n'))
      .toEqual({ completed: 300, total: 300, percent: 100 })
    expect(parseGitCheckoutProgress('Updating files: 120% (5/3)')).toBeNull()
    expect(parseGitCheckoutProgress('unrelated stderr line')).toBeNull()

    const events: WorkspacePrepareProgress[] = []
    const input = request(await newWorktreeSelection('progress/topic'))
    const result = await service.startWorkspace(input, start, undefined, {
      onProgress: (progress) => events.push(progress)
    })
    expect(result.workspace?.branchRef).toBe('refs/heads/progress/topic')
    const stages = events.map(event => event.stage)
    expect(stages[0]).toBe('preparing')
    expect(stages).toContain('checking_out')
    expect(stages).toContain('verifying')
    expect(stages.indexOf('dependencies')).toBeGreaterThan(stages.indexOf('checking_out'))
    expect(result.workspace?.dependencies?.status).toBe('skipped')
    expect(events.at(-1)?.dependencies).toEqual(result.workspace?.dependencies)
    expect(stages.at(-1)).toBe('completed')
    const checkoutEvent = events.find(event => event.stage === 'checking_out')
    expect(checkoutEvent?.workspacePrepared).toBe(true)
    expect(checkoutEvent?.cancellable).toBe(true)
    expect(events.at(-1)?.cancellable).toBe(false)
  })

  it('cancels during dependency preparation without admitting a run or leaving a branch', async () => {
    const input = request(await newWorktreeSelection('cancel/dependencies'))
    const controller = new AbortController()
    await expect(service.startWorkspace(input, start, undefined, {
      signal: controller.signal,
      onProgress: event => { if (event.stage === 'dependencies') queueMicrotask(() => controller.abort()) }
    })).rejects.toThrow('workspace_start_cancelled')
    expect(providerCalls).toEqual([])
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1)
    expect(git('for-each-ref', '--format=%(refname)', 'refs/heads/cancel/dependencies')).toBe('')
  })

  it('preserves new files written by the user while waiting for dependencies on cancel', async () => {
    const input = request(await newWorktreeSelection('cancel/modified'))
    const controller = new AbortController()
    let file = ''
    await expect(service.startWorkspace(input, start, undefined, {
      signal: controller.signal,
      onProgress: event => {
        if (event.stage !== 'dependencies' || file) return
        const target = git('worktree', 'list', '--porcelain').split('\n')
          .find(line => line.startsWith('worktree ') && line.endsWith(input.workspace.operationId))!.slice(9)
        file = join(target, 'notes')
        writeFileSync(file, 'keep me')
        controller.abort()
      }
    })).rejects.toThrow('已保留现场')
    expect(providerCalls).toEqual([])
    expect(readFileSync(file, 'utf8')).toBe('keep me')
  })

  it('never promotes a cancelled local first send to prepared, including after inspection or restart', async () => {
    const workspace = await newWorktreeSelection('cancel/retain')
    const ref = { repositoryId: workspace.intent.repositoryId, operationId: workspace.operationId }
    const controller = new AbortController()
    let note = ''
    await expect(service.prepareWorkspace({ cwd, workspace }, {
      signal: controller.signal,
      onProgress: event => {
        if (event.stage !== 'dependencies' || note) return
        const target = git('worktree', 'list', '--porcelain').split('\n')
          .find(line => line.startsWith('worktree ') && line.endsWith(workspace.operationId))!.slice(9)
        note = join(target, 'my-new-file')
        writeFileSync(note, 'keep')
        controller.abort()
      }
    })).rejects.toThrow('已保留现场')
    const inspect = async () => {
      const status = await service.inspectWorkspaceStart(ref)
      expect(status).toMatchObject({ status: 'available', data: {
        phase: 'git_requested', cancelled: true, operation: { status: 'unknown' }
      } })
      if (status.status === 'available') expect(status.data?.workspace).toBeUndefined()
    }
    await inspect()
    // The previous host scans operations/*.json and would promote this
    // worktree to prepared without understanding the cancellation marker.
    await expect(readFile(join(userData, 'source-control/operations', workspace.operationId + '.json')))
      .rejects.toMatchObject({ code: 'ENOENT' })
    await service.dispose()
    service = createService()
    await service.read(cwd)
    await inspect()
    await service.acknowledge(ref)
    await expect(service.prepareWorkspace({ cwd, workspace })).rejects.toThrow('已取消')
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2)
    expect(readFileSync(note, 'utf8')).toBe('keep')
  })

  it('keeps a cancelled creation non-replayable if the cancellation record cannot be written', async () => {
    const workspace = await newWorktreeSelection('cancel/journal-failure')
    const ref = { repositoryId: workspace.intent.repositoryId, operationId: workspace.operationId }
    const controller = new AbortController()
    const persist = service.store.save.bind(service.store)
    const spy = vi.spyOn(service.store, 'save').mockImplementation(async record => {
      if (record.intent.workspace?.cancelled) throw new Error('disk full on cancel')
      await persist(record)
    })
    await expect(service.prepareWorkspace({ cwd, workspace }, {
      signal: controller.signal, onProgress: event => {
        if (event.stage === 'dependencies') controller.abort()
      }
    })).rejects.toThrow('disk full on cancel')
    spy.mockRestore()
    const check = async () => {
      await expect(service.inspectWorkspaceStart(ref)).resolves.toMatchObject({
        status: 'available', data: { phase: 'git_requested', operation: { status: 'unknown' } }
      })
      await expect(service.prepareWorkspace({ cwd, workspace })).rejects.toThrow()
    }
    await check()
    await expect(readFile(join(userData, 'source-control/operations', workspace.operationId + '.json')))
      .rejects.toMatchObject({ code: 'ENOENT' })
    await service.dispose()
    service = createService()
    await service.read(cwd)
    await check()
    await expect(service.acknowledge(ref)).resolves.toMatchObject({ acknowledged: true })
    await expect(service.prepareWorkspace({ cwd, workspace })).rejects.toThrow()
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2)
    expect(providerCalls).toEqual([])
  })

  it.each(['--assume-unchanged', '--skip-worktree'])('retains edits hidden by %s on cancellation', async flag => {
    const input = request(await newWorktreeSelection('cancel/hidden'))
    const controller = new AbortController()
    let file = ''
    await expect(service.startWorkspace(input, start, undefined, {
      signal: controller.signal,
      onProgress: event => {
        if (event.stage !== 'dependencies' || file) return
        const target = git('worktree', 'list', '--porcelain').split('\n')
          .find(line => line.startsWith('worktree ') && line.endsWith(input.workspace.operationId))!.slice(9)
        git('-C', target, 'update-index', flag, '--', 'base.txt')
        file = join(target, 'base.txt')
        writeFileSync(file, 'must survive')
        controller.abort()
      }
    })).rejects.toThrow('已保留现场')
    expect(providerCalls).toEqual([])
    expect(readFileSync(file, 'utf8')).toBe('must survive')
  })

  it('refuses to start if the source loses authorization during dependency preparation', async () => {
    const input = request(await newWorktreeSelection('revoked/dependencies'))
    await expect(service.startWorkspace(input, start, undefined, {
      onProgress: event => { if (event.stage === 'dependencies') authorized.delete(cwd) }
    })).rejects.toThrow('revoked project')
    expect(providerCalls).toEqual([])
  })

  it('does not launch or delete a target that changed branch while verifying dependencies', async () => {
    const input = request(await newWorktreeSelection('changed/dependencies'))
    let target = ''
    await expect(service.startWorkspace(input, start, undefined, {
      onProgress: event => {
        if (event.stage !== 'verifying' || !event.dependencies || target) return
        target = git('worktree', 'list', '--porcelain').split('\n')
          .find(line => line.startsWith('worktree ') && line.endsWith(input.workspace.operationId))!.slice(9)
        git('-C', target, 'switch', '-q', '-c', 'changed/by-user')
      }
    })).rejects.toThrow('目标分支或 HEAD 已变化')
    expect(providerCalls).toEqual([])
    expect(git('-C', target, 'symbolic-ref', 'HEAD')).toBe('refs/heads/changed/by-user')
    expect(service.store.isPreparedWorktree(target)).toBe(false)
  })

  it('cancels worktree creation cleanly before Provider handoff, cleans up directory and branch, and allows retry', async () => {
    const input = request(await newWorktreeSelection('cancel/topic'))
    const events: WorkspacePrepareProgress[] = []
    const cancelPromise = service.startWorkspace(input, start, undefined, {
      onProgress: (progress) => {
        events.push(progress)
        if (progress.stage === 'checking_out') {
          void service.cancelWorkspaceStart({
            repositoryId: input.workspace.intent.repositoryId,
            operationId: input.workspace.operationId
          })
        }
      }
    })
    await expect(cancelPromise).rejects.toThrow('workspace_start_cancelled')
    expect(providerCalls).toHaveLength(0)
    expect(events.some(event => event.stage === 'cancelled')).toBe(true)
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1)
    expect(git('for-each-ref', '--format=%(refname)', 'refs/heads/cancel/topic')).toBe('')
    // Repository is NOT stuck in unknown; sending again with the same operationId succeeds cleanly.
    const retried = await service.startWorkspace(input, start)
    expect(retried.workspace?.branchRef).toBe('refs/heads/cancel/topic')
    expect(providerCalls).toHaveLength(1)
  })

  it('refuses cancellation once Provider handoff has started', async () => {
    const input = request(await newWorktreeSelection('late-cancel/topic'))
    let cancelResult: boolean | undefined
    const result = await service.startWorkspace(input, async (target, runId, admit) => {
      cancelResult = await service.cancelWorkspaceStart({
        repositoryId: input.workspace.intent.repositoryId,
        operationId: input.workspace.operationId
      })
      return start(target, runId, admit)
    })
    expect(cancelResult).toBe(false)
    expect(result.workspace?.branchRef).toBe('refs/heads/late-cancel/topic')
    expect(providerCalls).toHaveLength(1)
  })
})
