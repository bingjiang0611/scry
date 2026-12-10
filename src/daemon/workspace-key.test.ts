import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { workspaceKeyForCwd } from './workspace-key'

const roots: string[] = []

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'scry-workspace-key-'))
  roots.push(dir)
  return dir
}

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' })
}

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true })
})

describe('W32-A: the workspace key behind the same-workspace rule', () => {
  it('gives one project and its managed worktree the same key', () => {
    const root = tempRoot()
    const repo = join(root, 'repo')
    const worktree = join(root, 'worktree')
    mkdirSync(repo)
    git(repo, ['init', '-q'])
    writeFileSync(join(repo, 'a.txt'), 'a\n')
    git(repo, ['add', 'a.txt'])
    git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'init'])
    git(repo, ['worktree', 'add', '-q', worktree])

    expect(workspaceKeyForCwd(worktree)).toBe(workspaceKeyForCwd(repo))
  })

  it('separates two unrelated directories', () => {
    const root = tempRoot()
    const first = join(root, 'one')
    const second = join(root, 'two')
    mkdirSync(first)
    mkdirSync(second)

    expect(workspaceKeyForCwd(first)).not.toBe(workspaceKeyForCwd(second))
  })

  it('treats a symlinked path as the directory it resolves to', () => {
    const root = tempRoot()
    const real = join(root, 'real')
    const link = join(root, 'link')
    mkdirSync(real)
    symlinkSync(real, link)

    expect(workspaceKeyForCwd(link)).toBe(workspaceKeyForCwd(real))
  })

  it('gives an absent cwd no key, so it can never match a real workspace', () => {
    expect(workspaceKeyForCwd(null)).toBe('')
  })
})
