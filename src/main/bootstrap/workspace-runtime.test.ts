import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createWorkspaceRuntime } from './workspace-runtime'

describe('rememberProject', () => {
  let root = ''
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'scry-workspace-runtime-')) })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('records a chosen directory but not a Scry-managed worktree', () => {
    const userData = join(root, 'user-data')
    const worktree = join(userData, 'worktrees', 'repo-hash', 'session-uuid')
    const workspace = join(root, 'repo')
    mkdirSync(worktree, { recursive: true })
    mkdirSync(workspace)
    const runtime = createWorkspaceRuntime({ appUserDataDir: userData, loadSessions: () => [] })

    // 打开 worktree 会话会用执行 cwd 走这里；它只是运行的目录，不是项目。
    runtime.rememberProject(worktree)
    expect(runtime.recentStore().load()).toEqual([])
    expect(runtime.projectStore().load()).toEqual([])

    runtime.rememberProject(workspace)
    expect(runtime.recentStore().load()).toEqual([realpathSync(workspace)])
    expect(runtime.projectStore().load().map((project) => project.cwd)).toEqual([realpathSync(workspace)])
  })
})

describe('managed worktree directory grants', () => {
  let root = ''
  beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-workspace-grant-'))) })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('accepts only the exact journal-proven cwd, never a sibling or another directory', () => {
    const userData = join(root, 'user-data')
    const worktree = join(userData, 'worktrees', 'repo-hash', 'one')
    const sibling = join(userData, 'worktrees', 'repo-hash', 'one2')
    const outside = join(root, 'not-a-worktree')
    for (const directory of [worktree, sibling, outside]) mkdirSync(directory, { recursive: true })
    const runtime = createWorkspaceRuntime({
      appUserDataDir: userData, loadSessions: () => [], isPreparedWorktree: cwd => cwd === worktree
    })

    expect(runtime.resolveKnownProjectDirectory(worktree)).toBe(realpathSync(worktree))
    expect(() => runtime.resolveKnownProjectDirectory(sibling)).toThrow('尚未通过 Scry 目录选择器授权')
    expect(() => runtime.resolveKnownProjectDirectory(outside)).toThrow('尚未通过 Scry 目录选择器授权')
    // A grant stays a run directory; it must not leak into projects or remote roots.
    expect(runtime.knownProjectDirectories()).toEqual(new Set())
    rmSync(worktree, { recursive: true })
    symlinkSync(outside, worktree, 'dir')
    expect(() => runtime.resolveKnownProjectDirectory(worktree)).toThrow('尚未通过 Scry 目录选择器授权')
  })

  it('rejects a granted path that no longer exists', () => {
    const userData = join(root, 'user-data')
    const missing = join(userData, 'worktrees', 'repo-hash', 'gone')
    const runtime = createWorkspaceRuntime({
      appUserDataDir: userData, loadSessions: () => [], isPreparedWorktree: cwd => cwd === missing
    })

    expect(() => runtime.resolveKnownProjectDirectory(missing)).toThrow()
  })

  it('grants the exact prepared worktree to the remote resolver without a project or browse root', () => {
    const userData = join(root, 'user-data')
    // A worktree may live outside userData/worktrees; only the journal target is granted.
    const worktree = join(root, 'elsewhere', 'worktree')
    const sibling = join(root, 'elsewhere', 'sibling')
    for (const directory of [worktree, sibling]) mkdirSync(directory, { recursive: true })
    const runtime = createWorkspaceRuntime({
      appUserDataDir: userData, loadSessions: () => [],
      isPreparedWorktree: (canonical) => canonical === realpathSync(worktree)
    })

    expect(runtime.resolveRemoteProjectDirectory(worktree)).toBe(realpathSync(worktree))
    expect(() => runtime.resolveRemoteProjectDirectory(sibling)).toThrow('工作目录不在 Scry 已授权项目内')
    // A grant stays a run directory: it is not a project, a recent folder, or a browse root.
    runtime.rememberProject(worktree)
    expect(runtime.knownProjectDirectories()).toEqual(new Set())
    expect(runtime.remoteProjectRoots()).toEqual([])
    expect(runtime.recentStore().load()).toEqual([])
    expect(runtime.projectStore().load()).toEqual([])
  })

  it('still accepts a descendant of an authorized project on the remote resolver', () => {
    const userData = join(root, 'user-data')
    const project = join(root, 'repo')
    const child = join(project, 'src')
    mkdirSync(child, { recursive: true })
    const runtime = createWorkspaceRuntime({ appUserDataDir: userData, loadSessions: () => [{ cwd: project }] })

    expect(runtime.resolveRemoteProjectDirectory(child)).toBe(realpathSync(child))
  })

  it('authorizes a prepared main checkout without hiding it as a worktree', () => {
    const userData = join(root, 'user-data')
    const main = join(root, 'repo')
    const sibling = join(root, 'sibling')
    for (const directory of [main, sibling]) mkdirSync(directory, { recursive: true })
    let freshPrepare = false
    const runtime = createWorkspaceRuntime({
      appUserDataDir: userData, loadSessions: () => [],
      isPreparedWorktree: () => false,
      isPreparedTarget: (canonical, after) => canonical === realpathSync(main) && (after === undefined || freshPrepare)
    })

    expect(runtime.resolveKnownProjectDirectory(main)).toBe(realpathSync(main))
    expect(runtime.resolveRemoteProjectDirectory(main)).toBe(realpathSync(main))
    expect(() => runtime.resolveRemoteProjectDirectory(sibling)).toThrow('工作目录不在 Scry 已授权项目内')
    expect(runtime.knownProjectDirectories()).toEqual(new Set())
    expect(runtime.remoteProjectRoots()).toEqual([])

    runtime.projectStore().remember(main)
    runtime.projectStore().remove(main)
    expect(() => runtime.resolveKnownProjectDirectory(main)).toThrow('尚未通过 Scry 目录选择器授权')
    expect(() => runtime.resolveRemoteProjectDirectory(main)).toThrow('工作目录不在 Scry 已授权项目内')
    expect(runtime.projectRemovedAt(main)).toBeTypeOf('number')
    expect(runtime.knownProjectDirectories()).toEqual(new Set())

    freshPrepare = true
    expect(runtime.resolveKnownProjectDirectory(main)).toBe(realpathSync(main))
    expect(runtime.resolveRemoteProjectDirectory(main)).toBe(realpathSync(main))
    expect(runtime.projectRemovedAt(main)).toBeUndefined()
    expect(runtime.knownProjectDirectories()).toContain(realpathSync(main))
    expect(runtime.remoteProjectRoots()).toEqual([realpathSync(main)])
  })
})
