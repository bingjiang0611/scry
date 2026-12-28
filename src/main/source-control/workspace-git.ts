import { createHash } from 'node:crypto'
import { lstat, mkdtemp, realpath, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { WorkspaceBranchRef, WorkspaceCheckoutProgress } from '../../shared/workspace-selection'
import { readConfig, readOnly, type GitIdentity, type ScGit } from './git'
import { scMessage } from './process'
import { readWorktreeChoices } from './workspace-choices'

export async function hasHiddenIndexEntries(git: ScGit, root: string): Promise<boolean> {
  return /(?:^|\0)[a-zS] /.test(await git.run(root, ['ls-files', '-v', '-z']))
}

/** Refs from the picker are frozen names + object identities, not revision expressions. */
export async function resolveWorkspaceRef(git: ScGit, identity: GitIdentity, ref: WorkspaceBranchRef): Promise<string> {
  const prefix = ref.kind === 'local' ? 'refs/heads/' : 'refs/remotes/'
  if (!ref.name.startsWith(prefix)) throw new Error('无效的起始分支')
  await git.run(identity.root, ['check-ref-format', ref.name])
  const actual = (await git.run(identity.root, ['rev-parse', '--verify', `${ref.name}^{commit}`])).trim()
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(actual)) throw new Error('所选分支指向的对象不是提交')
  return actual
}

/** Switches and checkouts reuse the frozen identity; the ref must still be the reviewed commit. */
export async function verifyWorkspaceRef(git: ScGit, identity: GitIdentity, ref: WorkspaceBranchRef): Promise<void> {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(ref.head)) throw new Error('无效的起始分支')
  if (await resolveWorkspaceRef(git, identity, ref) !== ref.head)
    throw new Error('所选分支已变化，请重新读取并确认起点')
}

/**
 * Inspect target-tree attributes with a private index. Looking only at the source
 * checkout misses filters introduced by the branch we are about to materialize.
 * Neither read-tree nor check-attr runs content filters; native write hooks are
 * separately refused by SourceControlService's action blocker.
 */
export async function assertWorkspaceCheckoutSafe(git: ScGit, identity: GitIdentity, head: string): Promise<void> {
  const tree = await git.run(identity.root, ['ls-tree', '-r', '-z', '--full-tree', head])
  const rows = tree.split('\0').filter(Boolean)
  if (rows.some(row => row.startsWith('160000 ')))
    throw new Error('目标分支包含子模块；不会自动初始化或递归执行子模块配置')
  const names = rows.map(row => row.slice(row.indexOf('\t') + 1)).join('\0')
  if (!names) return
  const directory = await mkdtemp(join(tmpdir(), 'scry-workspace-attributes-'))
  const gitIndexFile = join(directory, 'index')
  try {
    await git.process.run('git', [...readConfig, ...readOnly, 'read-tree', head], identity.root, { gitIndexFile })
    const attributes = await git.process.run('git', [
      ...readConfig, ...readOnly, 'check-attr', '--cached', '-z', '--stdin', 'filter'
    ], identity.root, { gitIndexFile, input: names + '\0' })
    const fields = attributes.split('\0')
    if (fields.length !== rows.length * 3 + 1) throw new Error('无法完整核对目标分支的 Git filter')
    const drivers = new Set<string>()
    // check-attr reports explicit filter names and built-in states identically.
    // Even "unset" or "unspecified" can be the name of an executable driver.
    for (let index = 2; index < fields.length; index += 3) drivers.add(fields[index])
    const config = new Map((await git.run(identity.root, ['config', '--null', '--list', '--includes']))
      .split('\0').filter(Boolean).map(row => {
        const separator = row.indexOf('\n')
        return separator < 0 ? [row, 'true'] : [row.slice(0, separator), row.slice(separator + 1)]
      }))
    for (const driver of drivers) {
      if (['clean', 'smudge', 'process'].some(kind => config.get(`filter.${driver}.${kind}`)) ||
        /^(?:true|yes|on|1)$/i.test(config.get(`filter.${driver}.required`) ?? ''))
        throw new Error(`目标分支需要原生 filter ${driver}；不会在准备工作区时执行该程序，请在终端处理`)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export async function switchWorkspaceBranch(git: ScGit, identity: GitIdentity, ref: WorkspaceBranchRef): Promise<void> {
  if (ref.kind !== 'local') throw new Error('远端跟踪分支只能用作新分支的起点')
  await git.run(identity.root, [
    ...readOnly, '-c', 'submodule.recurse=false',
    'switch', '--no-guess', '--', ref.name.slice('refs/heads/'.length)
  ], false)
}

const CHECKOUT_PROGRESS_RE = /Updating files:\s*(\d{1,3})%\s*\((\d+)\/(\d+)\)/g

export function parseGitCheckoutProgress(text: string): WorkspaceCheckoutProgress | null {
  let latest: WorkspaceCheckoutProgress | null = null
  CHECKOUT_PROGRESS_RE.lastIndex = 0
  for (const match of text.matchAll(CHECKOUT_PROGRESS_RE)) {
    const percent = Number(match[1])
    const completed = Number(match[2])
    const total = Number(match[3])
    if (!Number.isSafeInteger(percent) || !Number.isSafeInteger(completed) || !Number.isSafeInteger(total)) continue
    if (total <= 0 || completed < 0 || completed > total) continue
    latest = { completed, total, percent: Math.max(0, Math.min(100, percent)) }
  }
  return latest
}

export interface CreateWorkspaceWorktreeOptions {
  signal?: AbortSignal
  onMetadataReady?: () => void
  onCheckoutProgress?: (progress: WorkspaceCheckoutProgress) => void
  onDetail?: (line: string) => void
}

function forwardSanitizedStderrLines(chunk: string, onDetail?: (line: string) => void): void {
  if (!onDetail) return
  for (const raw of chunk.split(/[\r\n]+/)) {
    const trimmed = raw.trim()
    if (!trimmed || CHECKOUT_PROGRESS_RE.test(trimmed)) {
      CHECKOUT_PROGRESS_RE.lastIndex = 0
      continue
    }
    CHECKOUT_PROGRESS_RE.lastIndex = 0
    onDetail(scMessage(trimmed).slice(0, 300))
  }
}

export async function createWorkspaceWorktree(
  git: ScGit, identity: GitIdentity, path: string, branch: string, head: string,
  options: CreateWorkspaceWorktreeOptions = {}
): Promise<void> {
  // "Preparing worktree" can precede even branch creation. Only checkout
  // progress or a successful exit confirms that Git prepared the metadata.
  let metadataReady = false
  let stderrCarry = ''
  const markMetadataReady = (): void => {
    if (metadataReady) return
    metadataReady = true
    options.onMetadataReady?.()
  }
  await git.run(identity.root, [
    ...readOnly, '-c', 'submodule.recurse=false',
    'worktree', 'add', '--no-track', '-b', branch, '--', path, head
  ], false, 120_000, options.signal, {
    progressDelayZero: true,
    onStderrChunk: (chunk) => {
      const combined = `${stderrCarry}${chunk}`
      const lastBreak = Math.max(combined.lastIndexOf('\r'), combined.lastIndexOf('\n'))
      const complete = lastBreak >= 0 ? combined.slice(0, lastBreak + 1) : combined
      stderrCarry = lastBreak >= 0 ? combined.slice(lastBreak + 1).slice(-256) : combined.slice(-256)
      const parsed = parseGitCheckoutProgress(complete) ?? parseGitCheckoutProgress(chunk)
      if (parsed) {
        markMetadataReady()
        options.onCheckoutProgress?.(parsed)
      }
      forwardSanitizedStderrLines(complete, options.onDetail)
    }
  })
  markMetadataReady()
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

export function cancelledBranchLockPath(commonDir: string, branchRef: string): string | undefined {
  if (!branchRef.startsWith('refs/heads/')) return undefined
  const branchName = branchRef.slice('refs/heads/'.length)
  if (!branchName || isAbsolute(branchName) || branchName.split('/').some((part) => part === '..' || part === '.')) {
    return undefined
  }
  const refsRoot = resolve(commonDir, 'refs', 'heads')
  const lockPath = resolve(refsRoot, `${branchName}.lock`)
  const rel = relative(refsRoot, lockPath)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
  return lockPath
}

async function deleteUnusedBranch(git: ScGit, identity: GitIdentity, branch: string, head: string, current: string) {
  // Lock our own HEAD and compare the branch under Git's ref lock. Recheck all
  // other checkouts *after* prepare, not just before starting the subprocess.
  await git.run(identity.root, ['check-ref-format', branch])
  await git.process.run('git', [...readConfig, ...readOnly, 'update-ref', '--stdin', '-z'], identity.root, {
    timeout: 30_000, maxBytes: 128,
    input: ['start', 'verify HEAD', current, 'option no-deref', 'delete ' + branch, head, 'prepare', ''].join('\0'),
    beforeRefCommit: async () => {
      if ((await readWorktreeChoices(git, identity)).some(tree => tree.branchRef === branch))
        throw new Error('新建分支已被其他工作树检出，已停止自动清理')
    }
  })
  // A different checkout can switch its own HEAD without locking the branch.
  // Put back only our exact deletion, never overwrite a concurrent ref update.
  if ((await readWorktreeChoices(git, identity)).some(tree => tree.branchRef === branch)) {
    await git.run(identity.root, [...readOnly, 'update-ref', '--no-deref', branch, head, '0'.repeat(head.length)], false)
    throw new Error('清理时其他工作树检出了分支，已保留分支，请核查')
  }
}

async function entryAt(path: string) {
  return lstat(path, { bigint: true }).catch(error => { if (!isMissing(error)) throw error })
}

async function retireCheckout(
  git: ScGit, source: GitIdentity, repoDir: string, path: string, branch: string, head: string, checkedOut: boolean
) {
  const original = await entryAt(path)
  // The intended path and branch name are not evidence of ownership. In
  // particular another process may have won a race with an interrupted add.
  if (!checkedOut && (!original || !await entryAt(join(path, '.git')))) return false
  if (!original?.isDirectory() || await realpath(path) !== path)
    throw new Error('目标工作树目录已变化，已停止清理')
  const identity = await git.identity(path)
  if (identity.root !== path || identity.commonDir !== source.commonDir || identity.gitDir === source.commonDir ||
    identity.gitDir === source.gitDir) throw new Error('目标工作树身份已变化，已停止清理')
  const owns = async (cwd: string) => (await readWorktreeChoices(git, source)).some(tree =>
    tree.path === cwd && tree.branchRef === branch && tree.head === head && tree.locked === null && tree.prunable === null)
  if (!await owns(path)) throw new Error('目标登记、分支或 HEAD 已变化，已保留现场')
  const changed = async (cwd: string) => await hasHiddenIndexEntries(git, cwd) ||
    !!await git.run(cwd, ['status', '--porcelain', '-z', '--ignored=matching', '--untracked-files=all'])
  if (await changed(path)) throw new Error('目标工作树可能已有改动，已保留现场')

  // Git removes ignored files even without --force. Move the registered entry
  // out of the editor's path before the final inspection, on the same volume.
  const holding = await mkdtemp(join(repoDir, '.cancel-'))
  const parked = join(holding, 'checkout')
  try {
    await git.run(source.root, [...readOnly, 'worktree', 'move', '--', path, parked], false, 30_000)
    const actual = await entryAt(parked)
    if (actual?.dev !== original.dev || actual.ino !== original.ino || await realpath(parked) !== parked ||
      (await git.identity(parked)).gitDir !== identity.gitDir || !await owns(parked))
      throw new Error('工作树身份或登记已变化')
    if (await changed(parked)) throw new Error('工作树内可能有用户改动')
    if (await entryAt(path)) throw new Error('原目录已重新出现')
    await git.run(source.root, [...readOnly, 'worktree', 'remove', '--', parked], false, 30_000)
    if (await entryAt(parked) || (await readWorktreeChoices(git, source)).some(tree => tree.path === parked))
      throw new Error('清理结果未确认')
    return true
  } catch (error) {
    throw new Error(`工作树清理未确认，请核查 ${await entryAt(parked) ? parked : path}。${scMessage(error)}`, { cause: error })
  } finally {
    await rmdir(holding).catch(error => {
      if (!isMissing(error) && !['ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    })
  }
}

/**
 * Bounded cleanup for a Scry-owned worktree whose creation was explicitly cancelled
 * before Provider handoff. Never deletes paths outside `<userData>/worktrees/<repoHash>`
 * and never deletes a branch that moved off the base commit or is checked out elsewhere.
 */
export async function cleanupAbortedWorkspaceWorktree(
  git: ScGit, identity: GitIdentity, path: string, branchRef: string, baseHead: string, userData: string,
  checkedOut = false
): Promise<{ cleaned: true } | { cleaned: false; reason: string }> {
  try {
    const root = await realpath(userData)
    const repoDir = join(root, 'worktrees', createHash('sha256').update(identity.commonDir).digest('hex'))
    const rel = relative(repoDir, path)
    if (!rel || rel === '.' || rel === '..' || rel.includes(sep) || isAbsolute(rel)) {
      return { cleaned: false, reason: '目标路径不在宿主托管的 worktrees 目录内' }
    }
    if (await realpath(repoDir) !== repoDir) return { cleaned: false, reason: '托管目录已变化，已停止清理' }
    const removed = await retireCheckout(git, identity, repoDir, path, branchRef, baseHead, checkedOut)
    if (removed && await entryAt(path)) return { cleaned: false, reason: '目标工作树路径已被重新使用' }

    const branchName = branchRef.startsWith('refs/heads/') ? branchRef.slice('refs/heads/'.length) : ''
    const lockPath = cancelledBranchLockPath(identity.commonDir, branchRef)
    if (branchName && !lockPath) {
      return { cleaned: false, reason: '新建分支名称不能安全定位 ref lock' }
    }
    if (branchName && lockPath) {
      const refLine = (await git.run(identity.root, [
        'for-each-ref', '--count=1', '--format=%(objectname)', branchRef
      ])).trim()
      if (refLine && refLine !== baseHead) {
        return { cleaned: false, reason: '新建分支已不再指向初始基准提交，已停止自动清理' }
      }
      const trees = await readWorktreeChoices(git, identity)
      if (trees.some(tree => tree.branchRef === branchRef)) {
        return { cleaned: false, reason: '新建分支仍被 worktree 引用，已停止自动清理' }
      }
      // Another writer may have acquired this path after our child exited.
      // Leave the lock alone and let Git compare the ref under its own lock.
      if (await lstat(lockPath).catch(error => { if (!isMissing(error)) throw error }))
        return { cleaned: false, reason: '无法确认分支锁的归属，已停止自动清理' }
      if (refLine) {
        if (!removed) return { cleaned: false, reason: '未确认创建工作树，无法判定分支归属，已保留分支' }
        const current = trees.find(tree => tree.current)?.head
        if (!current) return { cleaned: false, reason: '无法核对当前 HEAD，已保留分支' }
        await deleteUnusedBranch(git, identity, branchRef, baseHead, current)
      }
    }

    if (await entryAt(path)) return { cleaned: false, reason: '目标 worktree 目录仍然存在' }
    if (branchName) {
      const remainingRef = (await git.run(identity.root, [
        'for-each-ref', '--count=1', '--format=%(refname)', branchRef
      ])).trim()
      if (remainingRef) return { cleaned: false, reason: '新建分支未能确认删除' }
    }
    const remainingTrees = await readWorktreeChoices(git, identity)
    if (remainingTrees.some(tree => tree.path === path || tree.branchRef === branchRef)) {
      return { cleaned: false, reason: 'Git worktree 清单中仍保留目标登记' }
    }
    return { cleaned: true }
  } catch (error) {
    return { cleaned: false, reason: scMessage(error) }
  }
}
