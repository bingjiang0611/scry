import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readdir, realpath, rename, rm, rmdir, unlink } from 'node:fs/promises'
import { constants, type Stats } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'
import { writeJsonAtomic } from '../../shared/turn-capture/io'
import { workspaceOperationIdPattern } from '../../shared/workspace-selection-input'
import { isWorktreeSnapshot, type WorktreeSnapshot, type WorktreeSnapshotEntry } from '../../shared/worktree-snapshot'
import { readOnly, type GitIdentity, type ScGit } from './git'
import { isPrivateWorktreeName } from './private-worktree-path'

export interface FileImage {
  mode: number
  bytes: Buffer
}

export interface Change<T = FileImage> {
  path: string
  index: T | null
  disk: T | null
}

interface StoredFile {
  mode: number
  digest: string
}

interface Manifest {
  version: 1
  repositoryId: string
  snapshot: WorktreeSnapshot
  changes: Change<StoredFile>[]
}

const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const hashPattern = /^[a-f0-9]{64}$/
const maxCount = 30
const maxManifestBytes = 512 * 1024
export const maxSnapshotBytes = 32 * 1024 * 1024
export const maxFileBytes = 8 * 1024 * 1024
const damaged = () => new Error('工作区快照内容损坏或与当前工作区不一致')
const privateSnapshotName = /^(?:\.dev\.vars|\.direnv|\.?secrets?|\.?tokens?|\.?credentials?)(?:\.(?:local|json|toml|ya?ml|ini|txt))?$/i

export function checkPaths(paths: string[]): void {
  if (paths.length > 256) throw new Error('工作区快照最多支持 256 个变更路径')
  const keys = new Set<string>()
  for (const path of paths) {
    if (typeof path !== 'string' || Buffer.byteLength(path) > 512 || /[\0\\\r\n]/.test(path))
      throw new Error('快照含不支持的路径')
    const parts = path.split('/')
    if (parts.some(part => /^\.scry-restore-/i.test(part))) throw new Error('工作区仍有还原冲突，请先核查恢复目录')
    if (parts.some(part => !part || part === '.' || part === '..' || /^\.git(?:attributes|ignore|modules)?$/i.test(part)))
      throw new Error('快照不支持此路径或 Git 规则变更')
    if (parts.some(part => isPrivateWorktreeName(part) || privateSnapshotName.test(part)))
      throw new Error('变更中含敏感文件，未保存工作区快照')
    const key = path.normalize('NFD').toLowerCase()
    if (keys.has(key)) throw new Error('快照路径有大小写或字符规范化冲突')
    keys.add(key)
  }
  for (const key of keys) {
    const parts = key.split('/')
    while (parts.length > 1) {
      parts.pop()
      if (keys.has(parts.join('/'))) throw new Error('快照不支持文件与目录相互替换')
    }
  }
}

export function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

async function ensurePrivate(folder: string) {
  const stat = await lstat(folder)
  if (!stat.isDirectory() || (stat.mode & 0o077) || await realpath(folder) !== folder) throw damaged()
}

// A path-derived repository ID survives a new clone in the same place.
// Keep private worktree contents bound to the original directories too.
export async function snapshotStorageId(source: GitIdentity): Promise<string> {
  if (!hashPattern.test(source.id)) throw damaged()
  const directories = [...new Set([source.root, source.commonDir, source.gitDir])]
  const stamps = await Promise.all(directories.map(async path => {
    const stat = await lstat(path, { bigint: true })
    if (!stat.isDirectory() || await realpath(path) !== path) throw damaged()
    return [String(stat.dev), String(stat.ino)]
  }))
  return digest(JSON.stringify([source.id, stamps]))
}

async function directory(source: GitIdentity, userData: string, create = false): Promise<string> {
  let folder = await realpath(userData)
  const distance = relative(source.root, folder)
  if (!(distance === '..' || distance.startsWith('..' + sep))) throw new Error('快照存储不能位于仓库内')
  for (const component of ['worktree-snapshots', await snapshotStorageId(source)]) {
    folder = join(folder, component)
    if (create) await mkdir(folder, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
    await ensurePrivate(folder)
  }
  return folder
}

async function snapshotFolder(base: string, id: string) {
  if (typeof id !== 'string' || !workspaceOperationIdPattern.test(id)) throw new Error('无效工作区快照标识')
  const folder = join(base, id)
  await ensurePrivate(folder)
  return folder
}

export async function readCheckedFile(file: string, info: Stats): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const bytes = Buffer.alloc(info.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, null)
      if (!bytesRead) throw new Error('文件在读取时被截断')
      offset += bytesRead
    }
    const stat = await handle.stat()
    if (stat.dev !== info.dev || stat.ino !== info.ino || stat.size !== info.size || stat.ctimeMs !== info.ctimeMs)
      throw new Error('文件在读取时被修改，请重新检查')
    return bytes
  } finally {
    await handle.close()
  }
}

async function privateBytes(file: string, max: number): Promise<Buffer> {
  const stat = await lstat(file)
  if (!stat.isFile() || (stat.mode & 0o077) || stat.nlink !== 1 || stat.size > max) throw damaged()
  return readCheckedFile(file, stat)
}

async function readManifest(folder: string, repositoryId: string, id: string): Promise<Manifest> {
  const bytes = await privateBytes(join(folder, 'manifest.json'), maxManifestBytes)
  let value: { data?: Manifest; checksum?: string }
  try {
    value = JSON.parse(bytes.toString())
  } catch {
    throw damaged()
  }
  const data = value?.data
  const snapshot = data?.snapshot
  if (!data || !isWorktreeSnapshot(snapshot) || data.version !== 1 || data.repositoryId !== repositoryId || snapshot.id !== id ||
      !Array.isArray(data.changes) || data.changes.length !== snapshot.files ||
      value.checksum !== digest(JSON.stringify(data))) throw damaged()
  checkPaths(data.changes.map(change => change?.path))
  for (const { index, disk } of data.changes) {
    for (const file of [index, disk]) {
      if (file !== null && (!file || typeof file.digest !== 'string' || !hashPattern.test(file.digest) ||
        !Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o777)) throw damaged()
    }
  }
  const { createdAt, head, branch, files, automatic } = snapshot
  return { ...data, snapshot: { id, createdAt, head, branch, files, automatic } }
}

export async function savedSnapshots(source: GitIdentity, userData: string): Promise<WorktreeSnapshotEntry[]> {
  let base: string
  try {
    base = await directory(source, userData)
  } catch (error) {
    if (missing(error)) return []
    throw error
  }
  const ids = (await readdir(base)).filter(id => workspaceOperationIdPattern.test(id))
  if (ids.length > maxCount) throw damaged()
  const snapshots: WorktreeSnapshot[] = []
  const unreadable: WorktreeSnapshotEntry[] = []
  for (const id of ids) {
    try {
      const folder = await snapshotFolder(base, id)
      snapshots.push((await readManifest(folder, basename(base), id)).snapshot)
    } catch {
      // Trust only the directory ID. Deletion revalidates the entire folder.
      unreadable.push({ id, unreadable: true })
    }
  }
  return [...snapshots.sort((a, b) => b.createdAt - a.createdAt), ...unreadable]
}

export async function loadSnapshot(source: GitIdentity, userData: string, id: string) {
  const base = await directory(source, userData)
  const folder = await snapshotFolder(base, id)
  const { snapshot, changes } = await readManifest(folder, basename(base), id)
  let remaining = maxSnapshotBytes
  const load = async (file: StoredFile | null): Promise<FileImage | null> => {
    if (!file) return null
    const bytes = await privateBytes(join(folder, file.digest), Math.min(maxFileBytes, remaining))
    remaining -= bytes.length
    if (digest(bytes) !== file.digest) throw damaged()
    return { mode: file.mode, bytes }
  }
  const result: Change[] = []
  for (const entry of changes) result.push({ path: entry.path, index: await load(entry.index), disk: await load(entry.disk) })
  return { snapshot, changes: result }
}

export class WorktreeSnapshotUnconfirmed extends Error {}

async function syncDirectory(folder: string): Promise<void> {
  const parent = await open(folder, 'r')
  try { await parent.sync() } finally { await parent.close() }
}

// Only the existing commit enters Git. No snapshot bytes, path or branch name
// are part of the ref. Its suffix lets deletion verify ownership even after a
// manifest has been damaged or a packed ref has been moved by another writer.
function baseRef(base: string, id: string): string {
  if (!workspaceOperationIdPattern.test(id)) throw damaged()
  return `refs/scry/snapshots/${basename(base)}/${id}/`
}

async function releaseBase(git: ScGit, source: GitIdentity, base: string, id: string) {
  if (await snapshotStorageId(source) !== basename(base)) throw damaged()
  const prefix = baseRef(base, id)
  const row = (await git.run(source.root, [
    'for-each-ref', '--count=2', '--format=%(refname)%00%(objectname)%00%(symref)', prefix
  ])).trimEnd()
  if (!row) return
  const [ref, head, symbolic] = row.split('\0')
  if (symbolic !== '' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) || ref !== prefix + head)
    throw new Error('快照基准引用已变化，未自动删除，请核查 ' + prefix)
  await git.run(source.root, [...readOnly, 'update-ref', '--no-deref', '-d', ref, head], false)
}

export async function persistSnapshot(
  git: ScGit, source: GitIdentity, userData: string, head: string, branch: string | null, changes: Change[], automatic: boolean
): Promise<{ snapshot: WorktreeSnapshot; folder: string }> {
  const base = await directory(source, userData, true)
  await reclaimTemporarySnapshots(git, source, base)
  if ((await readdir(base)).filter(id => workspaceOperationIdPattern.test(id)).length >= maxCount)
    throw new Error('此工作区已保存 30 个快照，请先删除不再需要的快照')
  const id = randomUUID()
  const snapshot = { id, createdAt: Date.now(), head, branch, files: changes.length, automatic }
  const data: Manifest = { version: 1, repositoryId: basename(base), snapshot, changes: [] }
  const temp = join(base, '.saving-' + id)
  await mkdir(temp, { mode: 0o700 })
  const stored = new Set<string>()
  const save = async (file: FileImage | null): Promise<StoredFile | null> => {
    if (!file) return null
    const hash = digest(file.bytes)
    if (!stored.has(hash)) {
      const handle = await open(join(temp, hash), 'wx', 0o600)
      try {
        await handle.writeFile(file.bytes)
        await handle.sync()
      } finally {
        await handle.close()
      }
      stored.add(hash)
    }
    return { mode: file.mode, digest: hash }
  }
  let retaining = false
  try {
    for (const entry of changes) data.changes.push({ path: entry.path, index: await save(entry.index), disk: await save(entry.disk) })
    const manifest = { data, checksum: digest(JSON.stringify(data)) }
    if (Buffer.byteLength(JSON.stringify(manifest)) + 1 > maxManifestBytes)
      throw new Error('快照文件清单过大，请减少变更路径或缩短文件名')
    await writeJsonAtomic(join(temp, 'manifest.json'), manifest)
    await readManifest(temp, data.repositoryId, id)
    if (await snapshotStorageId(source) !== data.repositoryId) throw damaged()
    await syncDirectory(temp)
    retaining = true
    await git.run(source.root, [
      ...readOnly, 'update-ref', '--no-deref', baseRef(base, id) + head, head, '0'.repeat(head.length)
    ], false)
    await rename(temp, join(base, id))
  } catch (error) {
    if (retaining) {
      try { await releaseBase(git, source, base, id) } catch (cause) {
        throw new WorktreeSnapshotUnconfirmed(`快照 ${id} 未发布，基准引用清理尚未确认，请核查。`, { cause })
      }
    }
    await rm(temp, { recursive: true, force: true })
    throw error
  }
  try {
    await syncDirectory(base)
    return { snapshot: (await loadSnapshot(source, userData, id)).snapshot, folder: join(base, id) }
  } catch (cause) {
    throw new WorktreeSnapshotUnconfirmed(`快照 ${id} 已写入，保存结果尚未确认，请核查快照列表。`, { cause })
  }
}

async function snapshotFiles(folder: string, interrupted = false) {
  const files = await readdir(folder, { withFileTypes: true })
  for (const file of files) {
    if (!file.isFile()) throw damaged()
    if (file.name === 'manifest.json' || hashPattern.test(file.name)) continue
    if (/^original-(?:0|[1-9]\d{0,2})$/.test(file.name) && Number(file.name.slice(9)) < 256) continue
    const temp = interrupted && /^manifest\.json\.\d+\.([a-f0-9-]+)\.tmp$/.exec(file.name)
    if (!temp || !workspaceOperationIdPattern.test(temp[1])) throw damaged()
  }
  return files
}

async function purge(folder: string, interrupted = false) {
  await ensurePrivate(folder)
  for (const file of await snapshotFiles(folder, interrupted)) await unlink(join(folder, file.name))
  await rmdir(folder)
}

const deletingPrefix = '.deleting-'

async function reclaimTemporarySnapshots(git: ScGit, source: GitIdentity, base: string) {
  for (const name of await readdir(base)) {
    const saving = name.startsWith('.saving-')
    if (!saving && !name.startsWith(deletingPrefix)) continue
    const id = name.slice(saving ? '.saving-'.length : deletingPrefix.length)
    if (!workspaceOperationIdPattern.test(id) && !(saving && /^[a-zA-Z0-9]{6}$/.test(id))) continue
    const folder = join(base, name)
    try {
      const stat = await lstat(folder)
      if (stat.uid !== process.getuid?.() || (saving && Date.now() - stat.mtimeMs <= 86_400_000)) continue
      await ensurePrivate(folder)
      await snapshotFiles(folder, saving)
      if (workspaceOperationIdPattern.test(id)) {
        if (await lstat(join(base, id)).catch(error => { if (!missing(error)) throw error })) continue
        await releaseBase(git, source, base, id)
      }
      await purge(folder, saving)
    } catch { /* Leave an ambiguous directory and its ref intact for inspection. */ }
  }
}

export async function removeSnapshot(git: ScGit, source: GitIdentity, userData: string, id: string): Promise<void> {
  const base = await directory(source, userData)
  await reclaimTemporarySnapshots(git, source, base)
  const folder = await snapshotFolder(base, id)
  await snapshotFiles(folder)
  const hidden = join(base, deletingPrefix + id)
  if (await snapshotStorageId(source) !== basename(base)) throw damaged()
  await rename(folder, hidden)
  try {
    await syncDirectory(base)
    await releaseBase(git, source, base, id)
    await purge(hidden)
  } catch (cause) {
    throw new WorktreeSnapshotUnconfirmed(`快照 ${id} 已移出列表，文件或基准引用清理尚未确认，请核查。`, { cause })
  }
}
