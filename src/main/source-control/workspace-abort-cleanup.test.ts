import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ScGit } from './git'
import { ScProcess } from './process'
import { cancelledBranchLockPath, cleanupAbortedWorkspaceWorktree } from './workspace-git'

let root: string
let repo: string
let userData: string
let home: string
let git: ScGit
let baseHead: string
const environment = () => ({ PATH: '/usr/bin:/bin', HOME: home, GIT_CONFIG_NOSYSTEM: '1' })
const nativeGit = (...args: string[]) => execFileSync('/usr/bin/git', args, {
  cwd: repo,
  env: environment(),
  encoding: 'utf8'
}).trim()

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'scry-abort-cleanup-')))
  repo = join(root, 'repo')
  userData = join(root, 'data')
  home = join(root, 'home')
  await mkdir(repo)
  await mkdir(userData)
  await mkdir(home)
  nativeGit('init', '-b', 'main')
  nativeGit('config', 'user.name', 'Fixture')
  nativeGit('config', 'user.email', 'fixture@example.invalid')
  await writeFile(join(repo, 'base.txt'), 'base\n')
  nativeGit('add', '.')
  nativeGit('commit', '-m', 'base')
  baseHead = nativeGit('rev-parse', 'HEAD')
  git = new ScGit(new ScProcess(environment), (path) => path)
})

afterEach(async () => {
  git.process.dispose()
  await rm(root, { recursive: true, force: true })
})

async function managedPath(identity: Awaited<ReturnType<ScGit['identity']>>, name: string): Promise<string> {
  const repoHash = createHash('sha256').update(identity.commonDir).digest('hex')
  const path = join(userData, 'worktrees', repoHash, name)
  await mkdir(path, { recursive: true })
  return path
}

async function createLock(commonDir: string, branchRef: string): Promise<string> {
  const path = cancelledBranchLockPath(commonDir, branchRef)
  if (!path) throw new Error('expected safe branch lock path')
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, 'owned by cancelled fixture\n')
  return path
}

describe('cancelled worktree cleanup ref-lock safety', () => {
  it.each([true, false])('preserves an ignored write just before cleanup (completed checkout: %s)', async completed => {
    const identity = await git.identity(repo)
    const path = await managedPath(identity, 'cancel-late-file')
    const branchRef = 'refs/heads/cancel/late-file'
    nativeGit('worktree', 'add', '-b', 'cancel/late-file', path, baseHead)
    await writeFile(join(identity.commonDir, 'info/exclude'), '.env.local\n')
    const run = git.run.bind(git)
    let saved = false
    vi.spyOn(git, 'run').mockImplementation(async (cwd, args, ...options) => {
      if (!saved && args.includes('worktree') && (args.includes('move') || args.includes('remove'))) {
        await writeFile(join(path, '.env.local'), 'keep my edit')
        saved = true
      }
      return run(cwd, args, ...options)
    })
    const result = await cleanupAbortedWorkspaceWorktree(git, identity, path, branchRef, baseHead, userData, completed)
    expect(saved).toBe(true)
    expect(result.cleaned).toBe(false)
    const entry = nativeGit('worktree', 'list', '--porcelain', '-z').split('\0\0')
      .find(row => row.split('\0').includes('branch ' + branchRef))
    const retained = entry!.split('\0')[0].slice('worktree '.length)
    expect(result).toMatchObject({ reason: expect.stringContaining(retained) })
    expect(await readFile(join(retained, '.env.local'), 'utf8')).toBe('keep my edit')
    expect(nativeGit('-C', retained, 'rev-parse', 'HEAD')).toBe(baseHead)
  })

  it('never removes a new directory at the old cancellation path', async () => {
    const identity = await git.identity(repo)
    const path = await managedPath(identity, 'cancel-recreated')
    const branchRef = 'refs/heads/cancel/recreated'
    nativeGit('worktree', 'add', '-b', 'cancel/recreated', path, baseHead)
    const run = git.run.bind(git)
    let saved = false
    vi.spyOn(git, 'run').mockImplementation(async (cwd, args, ...options) => {
      const result = await run(cwd, args, ...options)
      if (!saved && args.includes('worktree') && args.includes('move')) {
        await mkdir(path)
        await writeFile(join(path, 'new'), 'mine')
        saved = true
      }
      return result
    })
    const result = await cleanupAbortedWorkspaceWorktree(git, identity, path, branchRef, baseHead, userData, true)
    expect(result.cleaned).toBe(false)
    expect(await readFile(join(path, 'new'), 'utf8')).toBe('mine')
    expect(nativeGit('rev-parse', branchRef)).toBe(baseHead)
  })

  it('never assumes the exact ref lock belongs to a Git child that has already closed', async () => {
    const identity = await git.identity(repo)
    const path = await managedPath(identity, 'cancel-topic')
    const branchRef = 'refs/heads/cancel/topic'
    const lock = await createLock(identity.commonDir, branchRef)

    const result = await cleanupAbortedWorkspaceWorktree(git, identity, path, branchRef, baseHead, userData)

    expect(result).toMatchObject({ cleaned: false, reason: expect.stringContaining('锁') })
    expect(await readFile(lock, 'utf8')).toBe('owned by cancelled fixture\n')
  })

  it('leaves a branch without evidence of checkout ownership after an interrupted add', async () => {
    const identity = await git.identity(repo)
    const path = await managedPath(identity, 'interrupted-unowned')
    await rm(path, { recursive: true })
    nativeGit('branch', 'cancel/foreign', baseHead)
    expect(await cleanupAbortedWorkspaceWorktree(git, identity, path, 'refs/heads/cancel/foreign', baseHead, userData))
      .toMatchObject({ cleaned: false })
    expect(nativeGit('rev-parse', 'refs/heads/cancel/foreign')).toBe(baseHead)
  })

  it('removes an unchanged branch after removing its own registered checkout', async () => {
    const identity = await git.identity(repo)
    const path = await managedPath(identity, 'cancel-topic')
    nativeGit('worktree', 'add', '-b', 'cancel/topic', path, baseHead)
    expect(await cleanupAbortedWorkspaceWorktree(git, identity, path, 'refs/heads/cancel/topic', baseHead, userData))
      .toEqual({ cleaned: true })
    expect(nativeGit('branch', '--list', 'cancel/topic')).toBe('')
  })

  it('preserves a concurrent branch update after the cleanup preflight', async () => {
    const identity = await git.identity(repo)
    const path = await managedPath(identity, 'cancel-race')
    const branchRef = 'refs/heads/cancel/race'
    nativeGit('worktree', 'add', '-b', 'cancel/race', path, baseHead)
    nativeGit('commit', '--allow-empty', '-m', 'concurrent change')
    const next = nativeGit('rev-parse', 'HEAD')
    const original = git.run.bind(git)
    let advanced = false
    vi.spyOn(git, 'run').mockImplementation(async (cwd, args, ...options) => {
      const result = await original(cwd, args, ...options)
      if (args.includes('for-each-ref') && args.includes(branchRef) && !advanced) {
        nativeGit('update-ref', branchRef, next, baseHead)
        advanced = true
      }
      return result
    })
    expect(await cleanupAbortedWorkspaceWorktree(git, identity, path, branchRef, baseHead, userData))
      .toMatchObject({ cleaned: false })
    expect(advanced).toBe(true)
    expect(nativeGit('rev-parse', branchRef)).toBe(next)
  })

  it.each(['new worktree', 'existing checkout', 'under lock'])('preserves a late checkout after cancellation preflight (%s)', async kind => {
    const identity = await git.identity(repo)
    const path = await managedPath(identity, 'cancel-late')
    const other = join(root, 'other-worktree')
    const branchRef = 'refs/heads/cancel/late'
    nativeGit('worktree', 'add', '-b', 'cancel/late', path, baseHead)
    if (kind !== 'new worktree') nativeGit('worktree', 'add', '--detach', other, baseHead)
    const run = git.run.bind(git)
    let checkedOut = false
    let branchChecked = false
    vi.spyOn(git, 'run').mockImplementation(async (cwd, args, ...options) => {
      const result = await run(cwd, args, ...options)
      if (args.includes('for-each-ref') && args.includes(branchRef)) branchChecked = true
      const ready = kind !== 'under lock' || existsSync(join(identity.commonDir, branchRef + '.lock'))
      if (branchChecked && ready && !checkedOut && args.includes('worktree') && args.includes('list')) {
        if (kind !== 'new worktree') nativeGit('-C', other, 'switch', 'cancel/late')
        else nativeGit('worktree', 'add', other, 'cancel/late')
        checkedOut = true
      }
      return result
    })
    expect(await cleanupAbortedWorkspaceWorktree(git, identity, path, branchRef, baseHead, userData))
      .toMatchObject({ cleaned: false })
    expect(checkedOut).toBe(true)
    expect(nativeGit('-C', other, 'symbolic-ref', 'HEAD')).toBe(branchRef)
    expect(nativeGit('-C', other, 'rev-parse', 'HEAD')).toBe(baseHead)
    expect(nativeGit('-C', other, 'status', '--porcelain')).toBe('')
  })

  it('keeps the lock while another worktree references the branch', async () => {
    const identity = await git.identity(repo)
    const target = await managedPath(identity, 'cancel-held')
    const other = join(root, 'other-worktree')
    nativeGit('branch', 'held/topic', baseHead)
    nativeGit('worktree', 'add', other, 'held/topic')
    const lock = await createLock(identity.commonDir, 'refs/heads/held/topic')

    const result = await cleanupAbortedWorkspaceWorktree(
      git, identity, target, 'refs/heads/held/topic', baseHead, userData
    )

    expect(result).toMatchObject({ cleaned: false, reason: expect.stringContaining('仍被 worktree 引用') })
    expect(existsSync(lock)).toBe(true)
  })

  it('keeps the lock when the branch ref moved away from the initial base', async () => {
    const identity = await git.identity(repo)
    const target = await managedPath(identity, 'cancel-moved')
    nativeGit('branch', 'moved/topic', baseHead)
    await writeFile(join(repo, 'next.txt'), 'next\n')
    nativeGit('add', '.')
    nativeGit('commit', '-m', 'next')
    nativeGit('update-ref', 'refs/heads/moved/topic', nativeGit('rev-parse', 'HEAD'))
    const lock = await createLock(identity.commonDir, 'refs/heads/moved/topic')

    const result = await cleanupAbortedWorkspaceWorktree(
      git, identity, target, 'refs/heads/moved/topic', baseHead, userData
    )

    expect(result).toMatchObject({ cleaned: false, reason: expect.stringContaining('不再指向初始基准') })
    expect(existsSync(lock)).toBe(true)
  })

  it.each(['refs/heads/../escape', 'refs/heads//absolute/path'])(
    'rejects an unsafe branch ref without deleting a candidate lock: %s',
    async (branchRef) => {
      const identity = await git.identity(repo)
      const target = await managedPath(identity, 'cancel-invalid')
      const sentinel = join(identity.commonDir, 'refs', 'escape.lock')
      await mkdir(join(sentinel, '..'), { recursive: true })
      await writeFile(sentinel, 'must remain\n')

      expect(cancelledBranchLockPath(identity.commonDir, branchRef)).toBeUndefined()
      const result = await cleanupAbortedWorkspaceWorktree(git, identity, target, branchRef, baseHead, userData)

      expect(result).toMatchObject({ cleaned: false, reason: expect.stringContaining('不能安全定位') })
      expect(existsSync(sentinel)).toBe(true)
    }
  )
})
