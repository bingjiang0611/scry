import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ScGit } from './git'
import { ScProcess } from './process'
import { listWorktreeSnapshots, restoreWorktreeSnapshot, saveWorktreeSnapshot } from './worktree-snapshots'

let home: string
let root: string
let data: string
let git: ScGit
const environment = () => ({ HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1', PATH: '/usr/bin:/bin' })
const command = (...args: string[]) => execFileSync('/usr/bin/git', args, {
  cwd: root, encoding: 'utf8', env: environment(), stdio: ['ignore', 'pipe', 'pipe']
})
const file = 'script.bat'
const lf = 'one\ntwo\n'
const crlf = 'one\r\ntwo\r\n'
const write = (value: string) => writeFile(join(root, file), value)
const disk = () => readFile(join(root, file), 'utf8')

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'scry-snapshot-eol-')))
  root = join(home, 'repo')
  data = join(home, 'data')
  await mkdir(root)
  await mkdir(data)
  command('init', '-b', 'main')
  command('config', 'user.name', 'Fixture')
  command('config', 'user.email', 'fixture@example.invalid')
  git = new ScGit(new ScProcess(environment), cwd => cwd)
})

afterEach(async () => {
  git.process.dispose()
  await rm(home, { recursive: true, force: true })
})

async function prepare(attributes: string, autocrlf: string, eol: string) {
  if (attributes) await writeFile(join(root, '.gitattributes'), '*.bat ' + attributes + '\n')
  if (autocrlf) command('config', 'core.autocrlf', autocrlf)
  if (eol) command('config', 'core.eol', eol)
  await write(lf)
  command('add', '.')
  command('commit', '-m', 'base')
  await unlink(join(root, file))
  command('restore', '--worktree', '--', file)
  expect(command('show', 'HEAD:' + file)).toBe(lf)
  return git.identity(root)
}

describe('snapshot line endings', { timeout: 20_000 }, () => {
  it.each([
    ['text eol=crlf', '', ''],
    ['', 'true', 'lf'],
    ['text', 'false', 'crlf'],
    ['crlf', '', 'crlf']
  ])('does not write raw HEAD bytes over CRLF files (%s, autocrlf=%s, eol=%s)', async (attributes, autocrlf, eol) => {
    const identity = await prepare(attributes, autocrlf, eol)
    expect(await disk()).toBe(crlf)
    const clean = await saveWorktreeSnapshot(git, identity, data)
    expect(clean.files).toBe(0)
    await write('staged\r\n')
    command('add', '--', file)
    await write('later\r\n')
    const index = await readFile(join(identity.gitDir, 'index'))
    const error = await restoreWorktreeSnapshot(git, identity, data, clean.id).then(() => null, (failure: Error) => failure)
    expect(await disk()).toBe('later\r\n')
    expect(await readFile(join(identity.gitDir, 'index'))).toEqual(index)
    expect(await listWorktreeSnapshots(git, identity, data)).toEqual([clean])
    expect(error?.message).toContain('CRLF')
  })

  it.each([
    ['text eol=lf', 'true', 'crlf'],
    ['text', 'input', 'crlf']
  ])('restores when Git uses LF (%s, autocrlf=%s, eol=%s)', async (attributes, autocrlf, eol) => {
    const identity = await prepare(attributes, autocrlf, eol)
    expect(await disk()).toBe(lf)
    const clean = await saveWorktreeSnapshot(git, identity, data)
    await write('edited\n')
    await restoreWorktreeSnapshot(git, identity, data, clean.id)
    expect(await disk()).toBe(lf)
  })

  it('checks the missing file too if a CRLF path was removed from both index and disk', async () => {
    const identity = await prepare('text eol=crlf', '', '')
    const clean = await saveWorktreeSnapshot(git, identity, data)
    command('rm', '--', file)
    const index = await readFile(join(identity.gitDir, 'index'))
    await expect(restoreWorktreeSnapshot(git, identity, data, clean.id)).rejects.toThrow('CRLF')
    await expect(disk()).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(identity.gitDir, 'index'))).toEqual(index)
    expect(await listWorktreeSnapshots(git, identity, data)).toEqual([clean])
  })

  it('round-trips captured CRLF worktree bytes separately from the LF index', async () => {
    const identity = await prepare('text eol=crlf', '', '')
    await write('staged\r\n')
    command('add', '--', file)
    await write('captured\r\n')
    const saved = await saveWorktreeSnapshot(git, identity, data)
    await write('later\r\n')
    command('add', '--', file)
    await restoreWorktreeSnapshot(git, identity, data, saved.id)
    expect(await disk()).toBe('captured\r\n')
    expect(command('show', ':' + file)).toBe('staged\n')
  })
})
