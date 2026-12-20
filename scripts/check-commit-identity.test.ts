import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { extractEmailFromIdent, findBlockedDomain } from './check-commit-identity.mjs'

const identityChecker = resolve('scripts/check-commit-identity.mjs')
const domainPatterns = resolve('scripts/check-internal-domains.mjs')
const sizeChecker = resolve('scripts/check-staged-file-size.mjs')
const installer = resolve('scripts/install-git-hooks.mjs')
const blockedDomain = ['ali', 'baba-inc', '.com'].join('')

let directory: string
let cwd: string
let env: NodeJS.ProcessEnv

function run(command: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  return spawnSync(command, args, { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8' })
}

function git(...args: string[]) {
  const result = run('git', args)
  expect(result.status, result.stderr).toBe(0)
  return result.stdout.trim()
}

function stage(path: string, content: string) {
  mkdirSync(dirname(join(cwd, path)), { recursive: true })
  writeFileSync(join(cwd, path), content)
  git('add', '--', path)
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'scry-commit-identity-'))
  cwd = join(directory, 'repo')
  mkdirSync(cwd)
  env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = join(directory, 'gitconfig')
  writeFileSync(env.GIT_CONFIG_GLOBAL, '')
  git('init', '--template=', '--initial-branch=main')
  git('config', 'user.name', 'Test Maintainer')
  git('config', 'user.email', '307659028+bingjiang0611@users.noreply.github.com')
  git('config', 'commit.gpgsign', 'false')
  mkdirSync(join(cwd, '.githooks'), { recursive: true })
  writeFileSync(join(cwd, '.githooks/pre-commit'), readFileSync(resolve('.githooks/pre-commit'), 'utf8'))
  chmodSync(join(cwd, '.githooks/pre-commit'), 0o755)
  writeFileSync(join(cwd, '.githooks/pre-merge-commit'), readFileSync(resolve('.githooks/pre-merge-commit'), 'utf8'))
  chmodSync(join(cwd, '.githooks/pre-merge-commit'), 0o755)
  mkdirSync(join(cwd, 'scripts'), { recursive: true })
  copyFileSync(identityChecker, join(cwd, 'scripts/check-commit-identity.mjs'))
  copyFileSync(domainPatterns, join(cwd, 'scripts/check-internal-domains.mjs'))
  copyFileSync(sizeChecker, join(cwd, 'scripts/check-staged-file-size.mjs'))
  expect(run(process.execPath, [installer]).status).toBe(0)
})

afterEach(() => rmSync(directory, { recursive: true, force: true }))

describe('commit identity guard', () => {
  it('parses git ident strings and detects internal domains', () => {
    expect(extractEmailFromIdent('Alice <alice@users.noreply.github.com> 1700000000 +0800')).toBe('alice@users.noreply.github.com')
    expect(extractEmailFromIdent('malformed ident')).toBeNull()
    expect(findBlockedDomain('alice@users.noreply.github.com')).toBeNull()
    expect(findBlockedDomain(`alice@${blockedDomain}`)).toBe(blockedDomain)
    expect(findBlockedDomain(`alice@sub.${blockedDomain}`)).toBe(`sub.${blockedDomain}`)
    expect(findBlockedDomain(`alice@${blockedDomain}.`)).toBe(blockedDomain)
    expect(findBlockedDomain(`alice@my-${blockedDomain}`)).toBeNull()
    expect(findBlockedDomain(`alice@${blockedDomain}.example.org`)).toBeNull()
  })

  it('allows public and GitHub noreply commit emails through the pre-commit hook', () => {
    stage('note.txt', 'ok\n')
    const result = run('git', ['commit', '-m', 'public email'])
    expect(result.status, result.stderr).toBe(0)
    expect(git('log', '-1', '--format=%ae')).toBe('307659028+bingjiang0611@users.noreply.github.com')
  })

  it('blocks real commits when user.email uses an internal domain', () => {
    git('config', 'user.email', `alice@${blockedDomain}`)
    stage('note.txt', 'blocked\n')
    const result = run('git', ['commit', '-m', 'should fail'])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Blocked author email with internal domain')
    expect(result.stderr).toContain('Blocked committer email with internal domain')
    expect(run('git', ['rev-parse', '--verify', 'HEAD']).status).not.toBe(0)
  })

  it('blocks real commits when GIT_AUTHOR_EMAIL or GIT_COMMITTER_EMAIL overrides with an internal domain', () => {
    stage('note.txt', 'blocked-env\n')
    const authorBlocked = run('git', ['commit', '-m', 'bad author env'], { GIT_AUTHOR_EMAIL: `bob@${blockedDomain}` })
    expect(authorBlocked.status).not.toBe(0)
    expect(authorBlocked.stderr).toContain('Blocked author email with internal domain')

    const committerBlocked = run('git', ['commit', '-m', 'bad committer env'], { GIT_COMMITTER_EMAIL: `bob@${blockedDomain}` })
    expect(committerBlocked.status).not.toBe(0)
    expect(committerBlocked.stderr).toContain('Blocked committer email with internal domain')
  })

  it('resolves scripts from the hook source repo in linked worktrees on older branches', () => {
    stage('README.md', 'baseline\n')
    expect(run('git', ['commit', '-m', 'baseline without scripts']).status).toBe(0)
    git('branch', 'older')
    const worktree = join(directory, 'linked worktree')
    git('worktree', 'add', worktree, 'older')
    expect(existsSync(join(worktree, 'scripts/check-commit-identity.mjs'))).toBe(false)

    writeFileSync(join(worktree, 'older.txt'), 'ok\n')
    expect(spawnSync('git', ['add', 'older.txt'], { cwd: worktree, env, encoding: 'utf8' }).status).toBe(0)
    const allowed = spawnSync('git', ['commit', '-m', 'worktree public email'], { cwd: worktree, env, encoding: 'utf8' })
    expect(allowed.status, allowed.stderr).toBe(0)

    writeFileSync(join(worktree, 'older2.txt'), 'blocked\n')
    expect(spawnSync('git', ['add', 'older2.txt'], { cwd: worktree, env, encoding: 'utf8' }).status).toBe(0)
    const blocked = spawnSync('git', ['commit', '-m', 'worktree internal email'], {
      cwd: worktree,
      env: { ...env, GIT_AUTHOR_EMAIL: `alice@${blockedDomain}` },
      encoding: 'utf8'
    })
    expect(blocked.status).not.toBe(0)
    expect(blocked.stderr).toContain('Blocked author email with internal domain')
  })

  it('blocks automatic merge commits when the committer email uses an internal domain', () => {
    stage('base.txt', 'base\n')
    expect(run('git', ['commit', '-m', 'base']).status).toBe(0)
    git('checkout', '-b', 'feature')
    stage('feature.txt', 'feature\n')
    expect(run('git', ['commit', '-m', 'feature']).status).toBe(0)
    git('checkout', 'main')

    const blocked = run('git', ['merge', '--no-ff', '--no-edit', 'feature'], {
      GIT_COMMITTER_EMAIL: `alice@${blockedDomain}`,
      GIT_AUTHOR_EMAIL: `alice@${blockedDomain}`
    })
    expect(blocked.status).not.toBe(0)
    expect(blocked.stderr).toContain('Blocked committer email with internal domain')
    expect(run('git', ['merge', '--abort']).status).toBe(0)

    const allowed = run('git', ['merge', '--no-ff', '--no-edit', 'feature'])
    expect(allowed.status, allowed.stderr).toBe(0)
  })

  it('upgrades an existing pre-commit-only scry-hooks installation to add pre-merge-commit', () => {
    const installed = git('config', '--local', '--get', 'core.hooksPath')
    rmSync(join(installed, 'pre-merge-commit'))
    expect(existsSync(join(installed, 'pre-merge-commit'))).toBe(false)

    stage('pre-upgrade.txt', 'ok\n')
    const beforeUpgrade = run('git', ['commit', '-m', 'before hook upgrade'])
    expect(beforeUpgrade.status, beforeUpgrade.stderr).toBe(0)
    expect(beforeUpgrade.stderr).toContain('npm run hooks:install')

    const upgrade = run(process.execPath, [installer])
    expect(upgrade.status, upgrade.stderr).toBe(0)
    expect(existsSync(join(installed, 'pre-merge-commit'))).toBe(true)
  })

  it('fails closed outside a git repository', () => {
    const result = spawnSync(process.execPath, [identityChecker], { cwd: directory, env, encoding: 'utf8' })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Commit identity check failed closed')
  })
})
