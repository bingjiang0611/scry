import { createHash } from 'node:crypto'
import { copyFile, lstat, mkdtemp, open, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readConfig, readOnly, type GitIdentity, type ScGit } from './git'
import { maxFileBytes, maxSnapshotBytes, missing, type Change, type FileImage } from './worktree-snapshot-store'

export function checkSize(bytes: number, total: number): void {
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > maxFileBytes || total > maxSnapshotBytes)
    throw new Error('快照每个文件版本上限 8 MiB，暂存与工作区内容合计上限 32 MiB')
}

export async function requireOriginalGitObjects(git: ScGit, target: GitIdentity): Promise<void> {
  // Status and checkout can honor replacement objects. Raw blob reads cannot
  // assume those same bytes when a replacement ref exists.
  const refs = await git.run(target.root, ['--no-replace-objects', 'for-each-ref', '--count=1', '--format=%(refname)', 'refs/replace/'])
  if (refs) throw new Error('仓库含 Git 替换引用，无法确认快照对应的原始内容。')
}

function objectId(bytes: Buffer, length: number): string {
  return createHash(length === 40 ? 'sha1' : 'sha256').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}

function indexGit(git: ScGit, target: GitIdentity, gitIndexFile?: string) {
  return (args: string[], input?: string) => git.process.run('git', [
    ...readConfig, ...readOnly, '--literal-pathspecs', ...args
  ], target.root, { gitIndexFile, input })
}

async function readEntries(
  git: ScGit, target: GitIdentity, paths: string[], source: { head: string } | { index?: string }
) {
  const entries = new Map<string, { oid: string; mode: number }>()
  if (!paths.length) return entries
  const listing = 'head' in source
    ? await indexGit(git, target)(['--no-replace-objects', 'ls-tree', '-z', '--full-tree', source.head, '--', ...paths])
    : await indexGit(git, target, source.index)(['ls-files', '--stage', '-v', '-z', '--', ...paths])
  const pattern = 'head' in source
    ? /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t(.+)$/
    : /^H (100644|100755) ([a-f0-9]{40}|[a-f0-9]{64}) 0\t(.+)$/
  const allowed = new Set(paths)
  for (const row of listing.split('\0')) {
    if (!row) continue
    const item = pattern.exec(row)
    if (!item || !allowed.has(item[3])) throw new Error('快照只支持普通文件，不能含链接、子模块、稀疏或隐藏的索引变更')
    entries.set(item[3], { oid: item[2], mode: item[1] === '100755' ? 0o755 : 0o644 })
  }
  return entries
}

export async function checkAttributes(git: ScGit, target: GitIdentity, paths: string[]): Promise<void> {
  if (!paths.length) return
  const run = indexGit(git, target)
  for (const option of [[], ['--cached']]) {
    const values = (await run(['check-attr', ...option, '-z', '--stdin', 'filter', 'working-tree-encoding', 'ident'],
      paths.join('\0') + '\0')).split('\0')
    for (let i = 2; i < values.length; i += 3) {
      if (values[i] !== 'unspecified' && values[i] !== 'unset')
        throw new Error('快照不执行 Git filter、编码转换或 ident 展开')
    }
  }
}

async function possibleCRLF(git: ScGit, target: GitIdentity, paths: string[]) {
  const candidates = new Set<string>()
  if (!paths.length) return candidates
  const run = indexGit(git, target)
  const auto = (await run(['config', '--includes', '--get', '--default', 'false', 'core.autocrlf'])).trim().toLowerCase()
  const autoCRLF = !['false', 'no', 'off', '0', 'input'].includes(auto)
  const textCRLF = !autoCRLF && auto !== 'input' &&
    (await run(['config', '--includes', '--get', '--default', 'native', 'core.eol'])).trim().toLowerCase() === 'crlf'
  for (const option of [[], ['--cached']]) {
    const fields = (await run(['check-attr', ...option, '-z', '--stdin', 'eol', 'text', 'crlf'],
      paths.join('\0') + '\0')).split('\0')
    // check-attr -z emits a path, attribute name and value for each of the three attributes.
    if (fields.length !== paths.length * 9 + 1) throw new Error('无法确认 Git 换行规则')
    for (let i = 0; i < fields.length - 1; i += 9) {
      const eol = fields[i + 2]
      const text = fields[i + 5] !== 'unspecified' || fields[i + 8] !== 'unspecified'
      if (eol === 'lf') continue
      if ((eol !== 'unspecified' && eol !== 'unset') || autoCRLF || (textCRLF && text))
        candidates.add(fields[i])
    }
  }
  return candidates
}

export interface SnapshotBlob {
  oid: string
  mode: number
  size: number
}

export async function snapshotBlobs(git: ScGit, target: GitIdentity, paths: string[], head?: string) {
  const result = new Map<string, SnapshotBlob>()
  const entries = await readEntries(git, target, paths, head ? { head } : {})
  const run = indexGit(git, target)
  if (!entries.size) return result
  const ids = [...entries.values()].map(entry => entry.oid)
  const sizes = (await run(['--no-replace-objects', 'cat-file', '--batch-check=%(objecttype) %(objectsize)'],
    ids.join('\n') + '\n')).trim().split('\n')
  if (sizes.length !== entries.size) throw new Error('暂存内容不完整')
  let total = 0
  for (const [path, entry] of entries) {
    const line = sizes[result.size]
    const size = Number(/^blob (\d+)$/.exec(line)?.[1])
    total += size
    checkSize(size, total)
    result.set(path, { ...entry, size })
  }
  return result
}

export async function readIndexImages(
  git: ScGit, target: GitIdentity, paths: string[], base?: ReadonlyMap<string, SnapshotBlob>
) {
  const available = base ?? await snapshotBlobs(git, target, paths)
  const wanted = new Set(paths)
  const result = await rawImages(git, target, [...available].filter(([path]) => wanted.has(path)))
  // A clean path has no saved disk bytes. Never substitute the raw HEAD blob
  // where Git might expand line endings, even if Git status would stay clean.
  if (base) {
    const lines = [...result].filter(([, file]) => file.bytes.includes(10)).map(([path]) => path)
    if ((await possibleCRLF(git, target, lines)).size)
      throw new Error('从提交恢复文件时可能需要 CRLF 换行转换，已保留当前改动。可以从快照新建工作树。')
  }
  return result
}

async function rawImages(git: ScGit, target: GitIdentity, entries: [string, SnapshotBlob][]) {
  const result = new Map<string, FileImage>()
  if (!entries.length) return result
  // Git attributes cannot prove that a checkout is inert. Read raw blobs, then
  // verify the complete batch framing and content against the approved index.
  const batch = await git.process.readGitBlobs(target.root, entries.map(([, entry]) => entry.oid))
  let offset = 0
  for (const [path, { oid, mode, size }] of entries) {
    const header = Buffer.from(`${oid} blob ${size}\n`)
    const start = offset + header.length
    const end = start + size
    if (!batch.subarray(offset, start).equals(header) || batch[end] !== 10) throw new Error('Git 对象内容不完整')
    const bytes = batch.subarray(start, end)
    if (objectId(bytes, oid.length) !== oid) throw new Error('Git 对象与暂存内容不一致')
    result.set(path, { mode, bytes })
    offset = end + 1
  }
  if (offset !== batch.length) throw new Error('Git 返回了额外内容')
  return result
}

export async function headDiskBytes(
  git: ScGit, target: GitIdentity, base: Map<string, SnapshotBlob>, bytes: number, staged: number
): Promise<number> {
  const remaining = maxSnapshotBytes - Math.max(bytes, staged)
  if (bytes > remaining) return bytes
  const risky = [...base].filter(([, blob]) => blob.size * 2 > maxFileBytes || bytes * 2 > remaining)
  const paths = await possibleCRLF(git, target, risky.map(([path]) => path))
  if (!paths.size) return bytes

  // A staged deletion hides the original blob from ls-files. Ask Git to classify
  // just the at-risk blobs in a private index, without running checkout filters.
  const dir = await mkdtemp(join(tmpdir(), 'scry-snapshot-eol-'))
  try {
    const run = indexGit(git, target, join(dir, 'index'))
    const rows = risky.filter(([path]) => paths.has(path)).map(([path, blob]) =>
      `${blob.mode === 0o755 ? '100755' : '100644'} ${blob.oid}\t${path}\0`)
    await run(['-c', 'core.splitIndex=false', 'update-index', '-z', '--index-info'], rows.join(''))
    const listing = await run(['--no-replace-objects', 'ls-files', '--eol', '-z'])
    const expanding: [string, SnapshotBlob][] = []
    for (const row of listing.split('\0').filter(Boolean)) {
      const item = /^i\/(\S+) +w\/\S* +attr\/([^\t]*)\t(.+)$/.exec(row)
      if (!item || !paths.delete(item[3])) throw new Error('无法确认 Git 换行规则')
      const [, kind, attr, path] = item
      const rule = attr.trim()
      if (rule === '-text' || rule.endsWith('eol=lf')) continue
      if ((rule === 'text' || rule === 'text eol=crlf') || kind === 'lf') expanding.push([path, base.get(path)!])
    }
    if (paths.size) throw new Error('Git 未返回全部换行规则')
    for (const { bytes: data } of (await rawImages(git, target, expanding)).values()) {
      let extra = 0
      for (let i = 0; i < data.length; i++) if (data[i] === 10 && data[i - 1] !== 13) extra++
      bytes += extra
      checkSize(data.length + extra, bytes)
    }
    return bytes
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function verifyIndex(git: ScGit, target: GitIdentity, changes: Change[], index?: string): Promise<void> {
  const entries = await readEntries(git, target, changes.map(item => item.path), { index })
  for (const { path, index: expected } of changes) {
    const actual = entries.get(path)
    if (!expected ? !!actual : !actual || actual.mode !== expected.mode || actual.oid !== objectId(expected.bytes, actual.oid.length))
      throw new Error('暂存区与快照不一致')
  }
}

export function sameFile(a: FileImage | null, b: FileImage | null): boolean {
  return a === null || b === null ? a === b : a.mode === b.mode && a.bytes.equals(b.bytes)
}

async function stageImages(
  git: ScGit, target: GitIdentity, index: string, dir: string, changes: Change[], head: string
): Promise<void> {
  const paths: string[] = []
  const updates: string[] = []
  const run = indexGit(git, target, index)
  for (const { path, index: file } of changes) {
    if (!file) {
      updates.push(`0 ${'0'.repeat(head.length)}\t${path}`)
    } else {
      const input = join(dir, String(paths.length))
      await writeFile(input, file.bytes, { mode: 0o600, flag: 'wx' })
      paths.push(input)
      updates.push(`${file.mode === 0o755 ? '100755' : '100644'} ${objectId(file.bytes, head.length)}\t${path}`)
    }
  }
  // Only previously staged bytes enter the repository's object database, even
  // after the old index's unreachable blobs were collected by Git.
  if (paths.length) await run(['hash-object', '-w', '--no-filters', '--', ...paths])
  await run(['update-index', '-z', '--index-info'], updates.join('\0') + '\0')
  await verifyIndex(git, target, changes, index)
}

export async function withSnapshotIndex(
  git: ScGit, target: GitIdentity, head: string, before: Change[], after: Change[], writeFiles: () => Promise<void>
): Promise<void> {
  const updates = after.filter((item, i) => !sameFile(item.index, before[i].index))
  const index = join(target.gitDir, 'index')
  const lock = index + '.lock'
  const stat = await lstat(index).catch(error => { if (!missing(error)) throw error })
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > maxSnapshotBytes)) throw new Error('不支持此 Git 索引')
  const handle = await open(lock, 'wx', 0o600)
  let committed = false
  try {
    await verifyIndex(git, target, before)
    if (updates.length) {
      const dir = await mkdtemp(join(tmpdir(), 'scry-snapshot-index-'))
      try {
        const scratch = join(dir, 'index')
        if (stat) await copyFile(index, scratch)
        else await indexGit(git, target, scratch)(['read-tree', '--empty'])
        await stageImages(git, target, scratch, dir, updates, head)
        await handle.writeFile(await readFile(scratch))
        if (stat) await handle.chmod(stat.mode & 0o777)
        await handle.sync()
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
    await writeFiles()
    if (updates.length) {
      await rename(lock, index)
      committed = true
    }
  } finally {
    await handle.close()
    if (!committed) await unlink(lock)
  }
}
