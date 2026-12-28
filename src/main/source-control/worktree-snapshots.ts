import { dirname, join, relative } from 'node:path'
import { link, lstat, mkdir, mkdtemp, open, realpath, rename, rmdir, unlink } from 'node:fs/promises'
import type { WorktreeSnapshot, WorktreeSnapshotEntry } from '../../shared/worktree-snapshot'
import type { GitIdentity, ScGit } from './git'
import { ScCommandError } from './process'
import { hasHiddenIndexEntries } from './workspace-git'
import {
  checkPaths, loadSnapshot, maxSnapshotBytes, missing, persistSnapshot, readCheckedFile, removeSnapshot, savedSnapshots,
  WorktreeSnapshotUnconfirmed, type Change, type FileImage
} from './worktree-snapshot-store'
import {
  checkAttributes, checkSize, headDiskBytes, readIndexImages, requireOriginalGitObjects, sameFile, snapshotBlobs,
  verifyIndex, withSnapshotIndex, type SnapshotBlob
} from './worktree-snapshot-index'

export class WorktreeRestoreUnconfirmed extends WorktreeSnapshotUnconfirmed {
  constructor(readonly backup: WorktreeSnapshot, cause: unknown) {
    super(`还原未确认，请先核查工作区。已保留自动快照 ${backup.id}。\n${cause instanceof Error ? cause.message : String(cause)}`, { cause })
  }
}

async function checkParents(root: string, path: string, create = false): Promise<void> {
  let parent = root
  for (const name of path.split('/').slice(0, -1)) {
    parent = join(parent, name)
    let stat = await lstat(parent).catch(error => { if (!missing(error)) throw error })
    if (!stat) {
      if (!create) return
      await mkdir(parent, { mode: 0o700 })
      stat = await lstat(parent)
    }
    if (!stat.isDirectory() || await realpath(parent) !== parent) throw new Error('快照路径经过链接或不属于当前目录')
  }
}

async function diskFile(root: string, path: string, total: number): Promise<FileImage | null> {
  await checkParents(root, path)
  const name = join(root, path)
  const info = await lstat(name).catch(error => { if (!missing(error)) throw error })
  if (!info) return null
  if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o7000) || await realpath(name) !== name)
    throw new Error('快照只支持普通文件，不支持目录、链接或特殊权限')
  checkSize(info.size, total + info.size)
  return { mode: info.mode & 0o777, bytes: await readCheckedFile(name, info) }
}

async function currentState(git: ScGit, target: GitIdentity, expectedRevision?: string) {
  await requireOriginalGitObjects(git, target)
  const state = await git.revisionSnapshot(target)
  if (expectedRevision !== undefined && expectedRevision !== state.revision)
    throw new Error('工作区已变化，请刷新后重试')
  if (!state.head) throw new Error('快照需要已有提交的仓库')
  if (state.writeBlocker) throw new Error(state.writeBlocker)
  if (await hasHiddenIndexEntries(git, target.root))
    throw new Error('暂不支持稀疏检出或隐藏变更的索引，请先检查工作区')
  if (state.files.some(item => item.worktree === 'A' && item.index === '.'))
    throw new Error('暂不支持 intent-to-add 文件，请先完成暂存或取消暂存')
  const paths = [...new Set(state.files.flatMap(item => item.previousPath ? [item.path, item.previousPath] : [item.path]))]
  return { paths, head: state.head, branch: state.branch, revision: state.revision }
}

type State = Awaited<ReturnType<typeof currentState>>

async function assertUnchanged(git: ScGit, target: GitIdentity, state: State) {
  await requireOriginalGitObjects(git, target)
  if ((await git.revisionSnapshot(target)).revision !== state.revision) throw new Error('工作区已变化，请刷新后重试')
}

async function checkUntracked(git: ScGit, target: GitIdentity, changes: Change[]) {
  const paths = changes.filter(item => !item.index && item.disk).map(item => './' + item.path)
  if (!paths.length) return
  try {
    await git.run(target.root, ['check-ignore', '--no-index', '--', ...paths])
  } catch (error) {
    if (error instanceof ScCommandError && error.code === 1 && error.childClosed && !error.interrupted) return
    throw error
  }
  throw new Error('快照中的新文件现已被 Git 忽略，不能还原')
}

async function capture(git: ScGit, target: GitIdentity, paths: string[]): Promise<Change[]> {
  checkPaths(paths)
  if (!paths.length) return []
  const ignored = await git.run(target.root, ['--literal-pathspecs', 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', ...paths])
  if (ignored) throw new Error('快照路径被忽略的文件占用，不会覆盖')
  await checkAttributes(git, target, paths)
  const staged = await readIndexImages(git, target, paths)
  let total = [...staged.values()].reduce((sum, item) => sum + item.bytes.length, 0)
  const changes: Change[] = []
  for (const path of paths) {
    const disk = await diskFile(target.root, path, total)
    total += disk?.bytes.length ?? 0
    changes.push({ path, index: staged.get(path) ?? null, disk })
  }
  return changes
}

async function prepareFile(path: string, image: FileImage): Promise<void> {
  const handle = await open(path, 'wx', 0o600)
  try {
    await handle.writeFile(image.bytes)
    await handle.chmod(image.mode)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function writeDisk(root: string, before: Change, after: Change, retained?: string): Promise<void> {
  if (sameFile(before.disk, after.disk)) return
  await checkParents(root, before.path, !!after.disk)
  const file = join(root, before.path)
  const folder = await mkdtemp(join(dirname(file), '.scry-restore-'))
  const original = join(folder, 'original')
  const temp = join(folder, 'replacement')
  let moved = false
  try {
    if (after.disk) await prepareFile(temp, after.disk)
    await checkParents(root, before.path)
    if (before.disk) {
      // Claim the actual directory entry before checking it. A save after the
      // backup belongs to the editor, even if it happened just before rename.
      await rename(file, original)
      moved = true
      if (!sameFile(await diskFile(root, relative(root, original), 0), before.disk))
        throw new Error('还原前文件已变化')
    }
    if (after.disk) await link(temp, file)
    else if (await diskFile(root, before.path, 0)) throw new Error('文件在还原时重新出现')
    if (moved) {
      if (!sameFile(await diskFile(root, relative(root, original), 0), before.disk))
        throw new Error('文件在还原时仍被写入')
      // A writer may still hold this inode after the restore returns. Keep a
      // link until the user deletes the backup, separate from its frozen bytes.
      if (retained) await link(original, retained)
      await unlink(original)
      moved = false
    }
  } catch (error) {
    if (moved) {
      try {
        await checkParents(root, before.path)
        if (!(await lstat(original)).isFile()) throw error
        await link(original, file)
        await unlink(original)
        moved = false
      } catch {
        throw new Error(`还原冲突，请核查 ${before.path}，原文件保留在 ${relative(root, original)}`, { cause: error })
      }
    }
    throw error
  } finally {
    await unlink(temp).catch(error => { if (!missing(error)) throw error })
    if (!moved) await rmdir(folder)
  }
}

async function verify(
  git: ScGit, target: GitIdentity, state: State, expected: Change[]
): Promise<void> {
  const paths = new Set(expected.map(item => item.path))
  if (state.paths.some(path => !paths.has(path))) throw new Error('工作区的文件清单与快照不一致')
  await verifyIndex(git, target, expected)
  for (const change of expected) {
    if (!sameFile(await diskFile(target.root, change.path, 0), change.disk))
      throw new Error('工作区文件与快照不一致')
  }
}

const diskBytes = (image: Change) => image.disk?.bytes.length ?? 0
const totalDisk = (images: Change[]) => images.reduce((size, item) => size + diskBytes(item), 0)
const totalIndex = (images: Change[]) => images.reduce((size, item) => size + (item.index?.bytes.length ?? 0), 0)

async function checkRestoreBudget(
  git: ScGit, source: GitIdentity, base: Map<string, SnapshotBlob>, before: Change[], after?: Change[]
) {
  // Restoring the backup must also work after merging in the user's newer
  // files. Any of these indexes may coexist with any of the three disk images.
  const bytes = [...base.values()].reduce((sum, item) => sum + item.size, 0)
  const index = Math.max(bytes, totalIndex(before), after ? totalIndex(after) : 0)
  const checkout = await headDiskBytes(git, source, base, bytes, index)
  const peak = index + Math.max(checkout, totalDisk(before), after ? totalDisk(after) : 0)
  if (peak > maxSnapshotBytes)
    throw new Error('恢复期间暂存与工作区内容合计可能超过 32 MiB，无法保证恢复自动备份，未修改工作区')
}

async function writeAndVerify(
  git: ScGit, target: GitIdentity, state: State, before: Change[], after: Change[],
  backupUserData?: string
): Promise<WorktreeSnapshot | undefined> {
  let backup: Awaited<ReturnType<typeof persistSnapshot>> | undefined
  try {
    await withSnapshotIndex(git, target, state.head, before, after, async () => {
      await assertUnchanged(git, target, state)
      // A failed index reservation must not consume one of the backup slots.
      // Finish persisting the backup before touching any working file.
      if (backupUserData !== undefined) {
        backup = await persistSnapshot(git, target, backupUserData, state.head, state.branch, before, true)
        await assertUnchanged(git, target, state)
      }
      // Shrink before growing, so every partial write stays within the larger
      // of the original and final disk images, in either direction.
      const delta = (i: number) => diskBytes(after[i]) - diskBytes(before[i])
      const order = [...after.keys()].sort((a, b) => delta(a) - delta(b))
      for (const i of order) await writeDisk(target.root, before[i], after[i], backup && join(backup.folder, 'original-' + i))
    })
    const actual = await currentState(git, target)
    if (state.head !== actual.head || state.branch !== actual.branch) throw new Error('工作区分支或提交已变化')
    await verify(git, target, actual, after)
    return backup?.snapshot
  } catch (error) {
    if (backup) throw new WorktreeRestoreUnconfirmed(backup.snapshot, error)
    throw error
  }
}

export async function listWorktreeSnapshots(
  _git: ScGit, source: GitIdentity, userData: string
): Promise<WorktreeSnapshotEntry[]> {
  return savedSnapshots(source, userData)
}

export async function saveWorktreeSnapshot(
  git: ScGit, source: GitIdentity, userData: string, automatic = false, expectedRevision?: string
): Promise<WorktreeSnapshot> {
  const state = await currentState(git, source, expectedRevision)
  const changes = await capture(git, source, state.paths)
  const base = await snapshotBlobs(git, source, state.paths, state.head)
  await checkRestoreBudget(git, source, base, changes)
  await assertUnchanged(git, source, state)
  return (await persistSnapshot(git, source, userData, state.head, state.branch, changes, automatic)).snapshot
}

export async function restoreWorktreeSnapshot(
  git: ScGit, source: GitIdentity, userData: string, id: string, expectedRevision?: string
): Promise<WorktreeSnapshot> {
  const { snapshot, changes } = await loadSnapshot(source, userData, id)
  const state = await currentState(git, source, expectedRevision)
  if (state.head !== snapshot.head || state.branch !== snapshot.branch)
    throw new Error('当前分支或 HEAD 与快照不同，请从快照新建工作区')
  const saved = new Map(changes.map(item => [item.path, item]))
  const paths = [...new Set([...state.paths, ...saved.keys()])]
  const before = await capture(git, source, paths)
  const missingPaths = state.paths.filter(path => !saved.has(path))
  const entries = await snapshotBlobs(git, source, paths, state.head)
  const base = await readIndexImages(git, source, missingPaths, entries)
  // Files introduced later and absent from HEAD do not belong to this snapshot.
  // Restore later edits to tracked files from HEAD and leave unrelated additions alone.
  const after = before.map(item => {
    const file = base.get(item.path)
    const captured = saved.get(item.path)
    if (captured || !file) return captured ?? item
    // Git records only executability. Keep local read/write restrictions and
    // grant execute only to existing readers. Recreated files start private.
    const access = item.disk?.mode ?? 0o600
    const mode = (access & 0o666) | (file.mode & (access >> 2) & 0o111)
    return { path: item.path, index: file, disk: { ...file, mode } }
  })
  await checkRestoreBudget(git, source, entries, before, after)
  await checkUntracked(git, source, after)
  const volume = (await lstat(await realpath(userData))).dev
  for (const [i, item] of before.entries()) {
    if (!item.disk || sameFile(item.disk, after[i].disk)) continue
    if ((await lstat(join(source.root, item.path))).dev !== volume)
      throw new Error('工作区文件与自动备份不在同一文件系统，无法保留正在编辑的原文件，请从快照新建工作树')
  }
  await assertUnchanged(git, source, state)
  return (await writeAndVerify(git, source, state, before, after, userData))!
}

async function forkData(git: ScGit, source: GitIdentity, userData: string, id: string, target: GitIdentity) {
  if (source.commonDir !== target.commonDir || source.root === target.root || source.gitDir === target.gitDir ||
      target.gitDir === target.commonDir)
    throw new Error('快照只能应用到同仓库的新 worktree')
  const { snapshot, changes } = await loadSnapshot(source, userData, id)
  const state = await currentState(git, target)
  if (state.head !== snapshot.head) throw new Error('新工作区基准提交与快照不同')
  await checkUntracked(git, target, changes)
  return { state, changes }
}

export async function applyWorktreeSnapshot(
  git: ScGit, source: GitIdentity, userData: string, id: string, target: GitIdentity
): Promise<void> {
  const { state, changes } = await forkData(git, source, userData, id, target)
  if (state.paths.length) throw new Error('新工作区已有改动，不能应用快照')
  const before = await capture(git, target, changes.map(item => item.path))
  await writeAndVerify(git, target, state, before, changes)
}

export async function verifyWorktreeSnapshot(
  git: ScGit, source: GitIdentity, userData: string, id: string, target: GitIdentity
): Promise<void> {
  const { state, changes } = await forkData(git, source, userData, id, target)
  await verify(git, target, state, changes)
}

export async function deleteWorktreeSnapshot(
  git: ScGit, source: GitIdentity, userData: string, id: string
): Promise<void> {
  await removeSnapshot(git, source, userData, id)
}
