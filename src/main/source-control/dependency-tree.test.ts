import { chmod, link, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { copyDependencyTree, inspectDependencyTree, UnsafeDependencyTreeError } from './dependency-tree'

let root: string
let source: string
let destination: string

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'scry-deps-')))
  source = join(root, '项目 a', 'node_modules')
  destination = join(root, 'target with spaces', 'node_modules')
  await mkdir(source, { recursive: true })
  await mkdir(join(root, 'target with spaces'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

it('copies independent regular files and relative package links, including chained framework links', async () => {
  const bin = join(source, '.bin')
  const pkg = join(source, '-package')
  await mkdir(bin)
  await mkdir(join(pkg, 'versions', 'A'), { recursive: true })
  const entry = join(pkg, 'versions', 'A', 'cli.js')
  await writeFile(entry, 'hello', { mode: 0o755 })
  await link(entry, join(pkg, 'another-file'))
  await symlink('A', join(pkg, 'versions', 'current'))
  await symlink('versions/current/cli.js', join(pkg, 'start'))
  await symlink('../-package/start', join(bin, 'tool'))
  const before = await inspectDependencyTree(source)
  expect(before).toMatchObject({ files: 2, bytes: 10 })
  for (const cache of ['.cache', '.vite', '.vite-temp']) {
    await mkdir(join(source, cache))
    await writeFile(join(source, cache, 'old'), 'regenerate me')
  }
  expect(await inspectDependencyTree(source)).toEqual(before)
  await copyDependencyTree(source, destination)
  expect(await inspectDependencyTree(destination)).toEqual(before)
  for (const cache of ['.cache', '.vite', '.vite-temp']) {
    await expect(lstat(join(destination, cache))).rejects.toMatchObject({ code: 'ENOENT' })
  }
  const tool = join(destination, '.bin', 'tool')
  expect(await readlink(tool)).toBe('../-package/start')
  expect(await readFile(tool, 'utf8')).toBe('hello')
  await writeFile(tool, 'world')
  expect(await readFile(entry, 'utf8')).toBe('hello')
  expect((await inspectDependencyTree(destination)).digest).not.toBe(before.digest)
  await writeFile(tool, 'hello')
  await chmod(tool, 0o644)
  expect((await inspectDependencyTree(destination)).digest).not.toBe(before.digest)
})

it('identifies names, empty directories, link text and file contents independently of enumeration order', async () => {
  await writeFile(join(source, 'a'), 'test')
  await writeFile(join(source, 'b'), 'test')
  await symlink('a', join(source, 'run'))
  const original = await inspectDependencyTree(source)
  await rm(join(source, 'a'))
  await writeFile(join(source, 'a'), 'test')
  expect(await inspectDependencyTree(source)).toEqual(original)
  await rm(join(source, 'run'))
  await symlink('b', join(source, 'run'))
  const relinked = await inspectDependencyTree(source)
  expect(relinked.digest).not.toBe(original.digest)
  await mkdir(join(source, 'empty'))
  expect((await inspectDependencyTree(source)).digest).not.toBe(relinked.digest)
})

it('keeps pnpm package aliases relative and includes the tail of a larger file in the digest', async () => {
  const packagePath = '.pnpm/dep@1.0.0/node_modules/dep'
  await mkdir(join(source, packagePath), { recursive: true })
  await symlink(packagePath, join(source, 'dep'))
  const data = Buffer.alloc(512 * 1024, 0x61)
  await writeFile(join(source, packagePath, 'payload'), data)
  const original = await inspectDependencyTree(source)
  await copyDependencyTree(source, destination)
  expect(await readlink(join(destination, 'dep'))).toBe(packagePath)
  expect(await inspectDependencyTree(destination)).toEqual(original)
  data[data.length - 1]++
  await writeFile(join(destination, 'dep', 'payload'), data)
  expect((await inspectDependencyTree(destination)).digest).not.toEqual(original.digest)
  expect(await inspectDependencyTree(source)).toEqual(original)
})

it('does not merge, replace existing content or follow an intermediate directory symlink', async () => {
  await writeFile(join(source, 'a'), 'new')
  await mkdir(destination)
  await writeFile(join(destination, 'a'), 'mine')
  await expect(copyDependencyTree(source, destination)).rejects.toThrow()
  expect(await readFile(join(destination, 'a'), 'utf8')).toBe('mine')
  await symlink(join(root, '项目 a'), join(root, 'alias'))
  await expect(inspectDependencyTree(join(root, 'alias', 'node_modules'))).rejects.toThrow()
  await expect(copyDependencyTree(source, join(root, 'alias', 'other'))).rejects.toThrow()
  await expect(lstat(join(root, '项目 a', 'other'))).rejects.toMatchObject({ code: 'ENOENT' })
  await symlink(source, join(root, 'linked-root'))
  await expect(copyDependencyTree(join(root, 'linked-root'), join(root, 'other'))).rejects.toThrow()
  await symlink('missing', join(root, 'dangling'))
  await expect(copyDependencyTree(source, join(root, 'dangling'))).rejects.toThrow()
  expect(await readlink(join(root, 'dangling'))).toBe('missing')
  await expect(copyDependencyTree(source, join(source, 'inside'))).rejects.toThrow()
})

it.each(['.env', '.env.local', '.envrc', '.npmrc', '.netrc', 'private.pem', 'credentials.json', 'auth.json'])(
  'refuses a dependency with a nested %s before copying it', async (name) => {
    await mkdir(join(source, 'foo'))
    await writeFile(join(source, 'foo', name), 'confidential')
    await expect(inspectDependencyTree(source)).rejects.toBeInstanceOf(UnsafeDependencyTreeError)
    await expect(copyDependencyTree(source, destination)).rejects.toBeInstanceOf(UnsafeDependencyTreeError)
    await expect(lstat(destination)).rejects.toMatchObject({ code: 'ENOENT' })
  }
)

it.each(['../outside', '/tmp', 'missing', 'cycle', '.', '.cache/old', 'sub/deep/up/../../outside'])(
  'never follows an unsafe link target %s, including .. after a directory link', async (target) => {
    await mkdir(join(source, 'sub', 'deep'), { recursive: true })
    await mkdir(join(source, 'other'))
    await mkdir(join(source, '.cache'))
    await writeFile(join(source, '.cache', 'old'), 'cache')
    await writeFile(join(root, '项目 a', 'outside'), 'outside')
    await writeFile(join(source, 'outside'), 'inside')
    await symlink('../../other', join(source, 'sub', 'deep', 'up'))
    await symlink(target, join(source, 'cycle'))
    await expect(inspectDependencyTree(source)).rejects.toBeInstanceOf(UnsafeDependencyTreeError)
    await expect(copyDependencyTree(source, destination)).rejects.toBeInstanceOf(UnsafeDependencyTreeError)
    await expect(lstat(destination)).rejects.toMatchObject({ code: 'ENOENT' })
  }
)

it('rejects oversized sparse files and sockets without trying to read or copy them', async () => {
  const large = join(source, 'huge')
  await writeFile(large, '')
  await truncate(large, 2 ** 31 + 1)
  await expect(inspectDependencyTree(source)).rejects.toThrow()
  await expect(copyDependencyTree(source, destination)).rejects.toThrow()
  await rm(large)
  const socket = createServer()
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject)
    socket.listen(join(source, 'sock'), resolve)
  })
  try {
    await expect(inspectDependencyTree(source)).rejects.toThrow()
    await expect(copyDependencyTree(source, destination)).rejects.toThrow()
  } finally {
    socket.close()
  }
})

it('ignores a disposable cache symlink and rejects a tree with no installed files', async () => {
  await symlink('/not/dependencies', join(source, '.cache'))
  await expect(inspectDependencyTree(source)).rejects.toBeInstanceOf(UnsafeDependencyTreeError)
  await writeFile(join(source, 'package'), 'payload')
  await copyDependencyTree(source, destination)
  await expect(lstat(join(destination, '.cache'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('rejects a hard link that would import a secret under a different name', async () => {
  await writeFile(join(root, '.env'), 'private')
  await link(join(root, '.env'), join(source, 'not-a-link.txt'))
  await expect(inspectDependencyTree(source)).rejects.toBeInstanceOf(UnsafeDependencyTreeError)
  await expect(copyDependencyTree(source, destination)).rejects.toBeInstanceOf(UnsafeDependencyTreeError)
  await expect(lstat(destination)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('stops on cancellation without creating a destination', async () => {
  await writeFile(join(source, 'a'), 'test')
  const signal = AbortSignal.abort()
  await expect(inspectDependencyTree(source, signal)).rejects.toThrow()
  await expect(copyDependencyTree(source, destination, signal)).rejects.toThrow()
  await expect(lstat(destination)).rejects.toMatchObject({ code: 'ENOENT' })
})
