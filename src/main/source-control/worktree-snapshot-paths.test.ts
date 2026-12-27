import { execFileSync } from 'node:child_process'
import { lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ScGit, type GitIdentity } from './git'
import { ScProcess } from './process'
import { snapshotStorageId } from './worktree-snapshot-store'
import { deleteWorktreeSnapshot, listWorktreeSnapshots, restoreWorktreeSnapshot, saveWorktreeSnapshot } from './worktree-snapshots'

const editor = vi.hoisted(() => ({ path: '', afterMove: false }))
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  async function save() {
    const path = editor.path
    editor.path = ''
    await fs.writeFile(path, 'last editor save')
  }
  return {
    ...fs,
    rename: async (...args: Parameters<typeof fs.rename>) => {
      const touched = !!editor.path && args.includes(editor.path)
      if (touched && !editor.afterMove) await save()
      await fs.rename(...args)
      if (touched && editor.afterMove) await save()
    },
    unlink: async (path: Parameters<typeof fs.unlink>[0]) => {
      if (path === editor.path) await save()
      return fs.unlink(path)
    }
  }
})

let home: string
let root: string
let data: string
let git: ScGit
let identity: GitIdentity
const MiB = 1024 * 1024
const env = () => ({ HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1', PATH: '/usr/bin:/bin' })
const command = (...args: string[]) => execFileSync('/usr/bin/git', args, {
  cwd: root, encoding: 'utf8', env: env(), stdio: ['ignore', 'pipe', 'pipe']
})
const put = (path: string, content: string | Buffer) => writeFile(join(root, path), content)
const index = () => readFile(join(identity.gitDir, 'index'))
const save = () => saveWorktreeSnapshot(git, identity, data)
const list = () => listWorktreeSnapshots(git, identity, data)

function commit() {
  command('add', '.')
  command('commit', '-m', 'fixture')
}

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'scry-snapshot-paths-')))
  root = join(home, 'repo')
  data = join(home, 'data')
  await mkdir(root)
  await mkdir(data)
  command('init', '-b', 'main')
  command('config', 'user.name', 'bingjiang0611')
  command('config', 'user.email', '307659028+bingjiang0611@users.noreply.github.com')
  await put('file', 'base')
  git = new ScGit(new ScProcess(env), path => path)
  identity = await git.identity(root)
})

afterEach(async () => {
  editor.path = ''
  git.process.dispose()
  await rm(home, { recursive: true, force: true })
})

describe('whether a snapshot can be restored from its base', { timeout: 20_000 }, () => {
  it.each(['delete', 'replace'])('keeps writes through a pre-restore editor handle after %s', async action => {
    commit()
    if (action === 'delete') await unlink(join(root, 'file'))
    else await put('file', 'from snapshot')
    const snapshot = await save()
    await put('file', 'before')
    const handle = await open(join(root, 'file'), 'r+')
    try {
      const backup = await restoreWorktreeSnapshot(git, identity, data, snapshot.id)
      await handle.writeFile('late editor save')
      await handle.sync()
      const original = join(data, 'worktree-snapshots', await snapshotStorageId(identity), backup.id, 'original-0')
      expect(await readFile(original, 'utf8')).toBe('late editor save')
      expect((await lstat(original)).ino).toBe((await handle.stat()).ino)
      if (action === 'delete') await expect(lstat(join(root, 'file'))).rejects.toMatchObject({ code: 'ENOENT' })
      else expect(await readFile(join(root, 'file'), 'utf8')).toBe('from snapshot')
      await restoreWorktreeSnapshot(git, identity, data, backup.id)
      expect(await readFile(join(root, 'file'), 'utf8')).toBe('before')
      await deleteWorktreeSnapshot(git, identity, data, backup.id)
      await expect(lstat(original)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await handle.close()
    }
  })

  it.each(['delete', 'replace', 'recreate'])('keeps an editor save at the final %s boundary', async action => {
    commit()
    if (action === 'delete') await unlink(join(root, 'file'))
    else await put('file', 'snapshot')
    const snapshot = await save()
    await put('file', 'before restore')
    editor.afterMove = action === 'recreate'
    editor.path = join(root, 'file')
    const original = await index()
    await expect(restoreWorktreeSnapshot(git, identity, data, snapshot.id)).rejects.toThrow('还原未确认')
    expect(editor.path).toBe('')
    expect(await readFile(join(root, 'file'), 'utf8')).toBe('last editor save')
    expect(await index()).toEqual(original)
    expect(await list()).toContainEqual(expect.objectContaining({ automatic: true }))
    const remaining = (await readdir(root)).filter(name => name.startsWith('.scry-restore-'))
    if (action === 'recreate') {
      expect(remaining).toHaveLength(1)
      expect(await readFile(join(root, remaining[0], 'original'), 'utf8')).toBe('before restore')
    } else expect(remaining).toEqual([])
  })

  it.each(['delete', 'replace'])('refuses a staged symlink %s alongside an ordinary edit', async action => {
    await writeFile(join(home, 'outside'), 'private')
    await symlink('../outside', join(root, 'link'))
    commit()
    command('rm', '--', 'link')
    if (action === 'replace') {
      await put('link', 'plain')
      command('add', '--', 'link')
    }
    await put('file', 'edited')
    const original = await index()
    await expect(save()).rejects.toThrow('链接')
    expect(await list()).toEqual([])
    expect(await index()).toEqual(original)
    expect(await readFile(join(root, 'file'), 'utf8')).toBe('edited')
    expect(await readFile(join(home, 'outside'), 'utf8')).toBe('private')
    if (action === 'delete') await expect(lstat(join(root, 'link'))).rejects.toMatchObject({ code: 'ENOENT' })
    else expect(await readFile(join(root, 'link'), 'utf8')).toBe('plain')
  })

  it('saves a regular deletion in a repository containing an unrelated symlink', async () => {
    await symlink('file', join(root, 'other-link'))
    commit()
    command('rm', '--', 'file')
    const snapshot = await save()
    command('restore', '--source=HEAD', '--staged', '--worktree', '--', 'file')
    await restoreWorktreeSnapshot(git, identity, data, snapshot.id)
    expect(command('ls-files', '--', 'file')).toBe('')
    await expect(lstat(join(root, 'file'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readlink(join(root, 'other-link'))).toBe('file')
  })

  it.each([
    { size: 8 * MiB + 1, count: 1, limit: '8 MiB' },
    { size: 6 * MiB, count: 3, limit: '32 MiB' }
  ])('checks the $limit limit for staged deletions against the original blobs', async ({ size, count, limit }) => {
    const paths = Array.from({ length: count }, (_, i) => 'large ' + i)
    for (const path of paths) await put(path, Buffer.alloc(size, 0))
    commit()
    command('rm', '--', ...paths)
    const original = await index()
    await expect(save()).rejects.toThrow(limit)
    expect(await list()).toEqual([])
    expect(await index()).toEqual(original)
  })

  it('leaves later untracked files untouched when merging would prevent restoring the backup', async () => {
    await put('large', Buffer.alloc(8 * MiB))
    commit()
    command('rm', '--', 'large')
    const files = ['a', 'b', 'c']
    for (const path of files) await put(path, Buffer.alloc(8 * MiB))
    const snapshot = await save()
    for (const path of files) await unlink(join(root, path))
    await put('later', Buffer.alloc(MiB, 1))
    const original = await index()
    await expect(restoreWorktreeSnapshot(git, identity, data, snapshot.id)).rejects.toThrow('32 MiB')
    expect(await index()).toEqual(original)
    expect(await list()).toEqual([snapshot])
    expect((await readFile(join(root, 'later'))).equals(Buffer.alloc(MiB, 1))).toBe(true)
    for (const path of files) await expect(lstat(join(root, path))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each([
    { name: 'single CRLF file', sizes: [6], limit: '8 MiB' },
    { name: 'aggregate CRLF size', sizes: [4, 4, 4], limit: '32 MiB' },
    { name: 'exactly 32 MiB', sizes: [4, 4, 0], limit: null },
    { name: 'large file without LF', sizes: [0], limit: null },
    { name: 'automatic binary detection', sizes: [-6], limit: null }
  ])('accounts for checkout line endings before saving deletions: $name', async ({ sizes, limit }) => {
    await put('.gitattributes', '*.bat text eol=crlf\n*.bin text=auto eol=crlf\n')
    const files = sizes.map((size, i) => String(i) + (size < 0 ? '.bin' : '.bat'))
    for (const [i, size] of sizes.entries()) {
      const bytes = Buffer.alloc((Math.abs(size) || (sizes.length === 1 ? 8 : 4)) * MiB, size ? 10 : 65)
      if (size < 0) bytes[0] = 0
      await put(files[i], bytes)
    }
    commit()
    command('rm', '--', ...files)
    const original = await index()
    if (limit) {
      await expect(save()).rejects.toThrow(limit)
      expect(await list()).toEqual([])
    } else {
      const snapshot = await save()
      command('restore', '--source=HEAD', '--staged', '--worktree', '--', ...files)
      await restoreWorktreeSnapshot(git, identity, data, snapshot.id)
      for (const path of files) await expect(lstat(join(root, path))).rejects.toMatchObject({ code: 'ENOENT' })
      return
    }
    expect(await index()).toEqual(original)
  })

  it('checks peak size when the staged changes and HEAD exceed the limit only during recovery', async () => {
    await put('removed', Buffer.alloc(8 * MiB))
    commit()
    command('rm', '--', 'removed')
    for (let i = 0; i < 4; i++) {
      const path = 'addition' + i
      await put(path, Buffer.alloc(7 * MiB))
      command('add', '--', path)
      await unlink(join(root, path))
    }
    await expect(save()).rejects.toThrow('32 MiB')
    expect(await list()).toEqual([])
  })
})
