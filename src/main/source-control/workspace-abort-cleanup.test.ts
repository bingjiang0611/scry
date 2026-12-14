import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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
  it('removes only the exact ownerless lock after the Git child has closed', async () => {
    const identity = await git.identity(repo)
    const path = await managedPath(identity, 'cancel-topic')
    const branchRef = 'refs/heads/cancel/topic'
    const lock = await createLock(identity.commonDir, branchRef)

    const result = await cleanupAbortedWorkspaceWorktree(git, identity, path, branchRef, baseHead, userData)

    expect(result).toEqual({ cleaned: true })
    expect(existsSync(lock)).toBe(false)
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
