import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sampleEntry } from './workspace-session-ui-fixture.mjs'
import { wait } from './workspace-session-ui-run.mjs'

export function assertIndependentDependency(workspace, target) {
  const original = readFileSync(join(workspace, sampleEntry))
  const copy = join(target, sampleEntry)
  assert.deepEqual(readFileSync(copy), original)
  const archive = 'node_modules/sample-lib/default_app.asar'
  assert.deepEqual(readFileSync(join(target, archive)), readFileSync(join(workspace, archive)))
  writeFileSync(copy, 'module.exports = 2\n')
  assert.deepEqual(readFileSync(join(workspace, sampleEntry)), original, 'worktree edits must not leak into project dependencies')
}

export async function disableDependencyReuse({ click, evaluate }) {
  const checkbox = '.workspace-picker [data-dependency-reuse]:enabled'
  const unchecked = () => evaluate(`Boolean(document.querySelector('${checkbox}:not(:checked)'))`)
  await click(checkbox + ':checked')
  await wait(unchecked, 'dependency reuse switched off')
  await click('[data-workspace-menu="workspace"]')
  await wait(() => evaluate(`!document.querySelector('.workspace-picker')`), 'workspace picker dismissed')
  await click('[data-workspace-menu="workspace"]')
  await wait(unchecked, 'dependency reuse still off after reopening')
  await wait(() => evaluate(`document.querySelectorAll('.workspace-mode-choice')[1]?.disabled === false`), 'fresh worktree choices available')
}

export async function exerciseWorktreeTools({ cwd, target, userDataDir, git, click, type, key, evaluate, cdp, openWorktree, screenshot }) {
  assert.equal(existsSync(join(cwd, 'node_modules')), false, 'disabled worktree has no dependencies')
  const head = git(cwd, 'rev-parse', 'HEAD')
  const branch = git(cwd, 'branch', '--show-current')
  const tracked = 'workspace-baseline.txt'
  const extra = 'snapshot-new.txt'
  const edit = label => {
    writeFileSync(join(cwd, tracked), label + ' staged\n')
    git(cwd, 'add', '--', tracked)
    writeFileSync(join(cwd, tracked), label + ' worktree\n')
    writeFileSync(join(cwd, extra), label + ' untracked\n')
  }
  const verify = (root, label) => {
    assert.equal(git(root, 'rev-parse', 'HEAD'), head)
    assert.equal(git(root, 'show', ':' + tracked), label + ' staged')
    assert.equal(readFileSync(join(root, tracked), 'utf8'), label + ' worktree\n')
    assert.equal(readFileSync(join(root, extra), 'utf8'), label + ' untracked\n')
    assert.equal(git(root, 'ls-files', '--others', '--exclude-standard', '--', extra), extra)
  }
  const current = '[data-session-surface-current="true"]'
  const include = current + ' .sc-panel input[aria-label="纳入本次提交 ' + extra + '"]'
  const dialog = '.worktree-tools-dialog'
  const reuse = dialog + ' [data-dependency-reuse]:enabled'
  const clear = dialog + ' [data-dependency-clear]'
  const shown = selector => evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)
  const rows = () => evaluate(`[...document.querySelectorAll('${dialog} [data-snapshot-id]')].map(row => row.dataset.snapshotId)`)
  const open = async (select = false) => {
    const hidden = 'button[title="右侧工作区"][aria-pressed="false"]'
    if (await shown(hidden)) await click(hidden)
    if (!await shown(current + ' .sc-panel')) {
      await click(current + ' [aria-label="添加 Surface"]')
      await click('.surface-menu [role="menuitem"]', '源代码管理')
    }
    await wait(() => evaluate(`document.querySelector('${current} .sc-branch')?.textContent.includes(${JSON.stringify(branch)})`), 'source control on bound branch')
    if (select) {
      await wait(() => shown(include + ':enabled'), 'snapshot file available for a commit')
      await click(include)
      await wait(() => shown(include + ':checked'), 'commit selection before changing settings')
    }
    await click(current + ' .sc-panel [data-worktree-tools]:enabled')
    await wait(() => shown(dialog + ' [data-snapshot-save]:enabled'), 'worktree actions ready')
  }
  const close = async () => {
    await key('Escape', 'Escape', 27)
    await wait(async () => !await shown(dialog), 'worktree tools dismissed')
  }

  edit('saved')
  await open(true)
  assert.deepEqual(await rows(), [])
  assert.ok(await shown(reuse + ':not(:checked)'), 'picker preference follows the repository')
  await click(reuse)
  await wait(() => shown(reuse + ':checked'), 'dependency reuse enabled in source control')
  const cache = join(userDataDir, 'worktree-dependencies-v1')
  const copies = () => readdirSync(cache).flatMap(bucket => readdirSync(join(cache, bucket))
    .filter(name => name.startsWith('tree-')).map(name => join(cache, bucket, name)))
  assert.equal(copies().length, 1, 'the fixture actually populated a cache')
  assert.ok(existsSync(join(copies()[0], 'sample-lib/default_app.asar')))
  await click(clear + ':enabled')
  await wait(async () => await shown(clear + ':disabled') && await shown(reuse), 'dependency cache cleared')
  assert.ok(await shown('[data-worktree-notice]'), 'clear must succeed, not just disable the button')
  assert.deepEqual(copies(), [], 'clear removes a physical cache containing a real .asar')
  assert.equal(readFileSync(join(target, sampleEntry), 'utf8'), 'module.exports = 2\n', 'keeps the edited worktree')
  await click('[data-snapshot-save]:enabled')
  const saved = await wait(async () => (await rows())[0], 'first snapshot stored')
  verify(cwd, 'saved')
  await screenshot('worktree-saved')
  await close()
  assert.ok(await shown(include + ':checked'), 'cache settings and snapshot save preserve commit selection')

  const store = join(userDataDir, 'worktree-snapshots')
  const bucket = readdirSync(store).find(id => existsSync(join(store, id, saved, 'manifest.json')))
  assert.ok(bucket, 'saved snapshot is on disk')
  const damaged = randomUUID()
  const folder = join(store, bucket, damaged)
  mkdirSync(folder, { mode: 0o700 })
  writeFileSync(join(folder, 'manifest.json'), '{', { mode: 0o600 })
  edit('later')
  const previous = await evaluate('performance.timeOrigin')
  await evaluate("localStorage.setItem('scry.theme', 'light')")
  await cdp.send('Page.reload')
  await wait(() => evaluate(`performance.timeOrigin !== ${previous} && document.documentElement?.dataset.theme === 'light' && Boolean(document.querySelector('.workspace-context-strip'))`), 'renderer reloaded with snapshot in light mode')
  await openWorktree(cwd)
  await wait(() => evaluate(`document.querySelector('.tb-thread')?.title === ${JSON.stringify(cwd)}`), 'snapshot session reopened')
  await open()
  assert.ok(await shown(reuse + ':checked'))
  assert.ok(await shown(clear + ':disabled'))
  assert.deepEqual(await rows(), [saved, damaged])
  const broken = `[data-snapshot-id="${damaged}"][data-snapshot-unreadable]`
  assert.ok(await shown(broken))
  assert.equal(await shown(broken + ' [data-snapshot-restore]'), false)
  assert.equal(await shown(broken + ' [data-snapshot-fork]'), false)
  await screenshot('worktree-unreadable')
  await click(broken + ' [data-snapshot-delete]:enabled')
  await click('[data-snapshot-confirm]:enabled')
  await wait(async () => (await rows()).length === 1 && await shown(reuse), 'removed only the damaged entry')
  assert.equal(existsSync(folder), false)
  assert.deepEqual(await rows(), [saved])
  const restore = `[data-snapshot-id="${saved}"] [data-snapshot-restore]`
  await click(restore)
  await click('[data-snapshot-cancel]')
  verify(cwd, 'later')
  assert.deepEqual(await rows(), [saved])
  await click(restore)
  await click('[data-snapshot-confirm]:enabled')
  const backup = await wait(async () => {
    const ids = await rows()
    return ids.length === 2 && ids[1] === saved && ids[0] !== saved && ids[0]
  }, 'restore created a safety copy')
  verify(cwd, 'saved')
  await screenshot('worktree-restored')

  // Fork the safety copy so cloning today's files instead of the chosen snapshot would fail.
  const forkBranch = 'snapshot/recovered'
  const row = `[data-snapshot-id="${backup}"]`
  await click(row + ' [data-snapshot-fork]:enabled')
  await type('[data-snapshot-branch]', forkBranch)
  await click('[data-snapshot-confirm]:enabled')
  await wait(async () => !await shown('[data-snapshot-branch]') && await shown('[data-worktree-notice]') &&
    await shown(row + ' [data-snapshot-delete]:enabled'), 'fork finished')
  assert.deepEqual(await rows(), [backup, saved])
  const matches = git(cwd, 'worktree', 'list', '--porcelain', '-z').split('\0\0')
    .filter(entry => entry.split('\0').includes('branch refs/heads/' + forkBranch))
  assert.equal(matches.length, 1, 'one worktree on the requested branch')
  const fork = matches[0].split('\0')[0].slice('worktree '.length)
  assert.notEqual(fork, cwd)
  verify(fork, 'later')
  assert.equal(readFileSync(join(fork, sampleEntry), 'utf8'), 'module.exports = 1\n')
  assert.ok(!existsSync(join(cwd, 'node_modules')), 're-enabling only affects new worktrees')
  assert.equal(git(cwd, 'branch', '--show-current'), branch)
  verify(cwd, 'saved')
  await click(row + ' [data-snapshot-delete]:enabled')
  await click('[data-snapshot-confirm]:enabled')
  await wait(async () => (await rows()).length === 1, 'deleted only the safety copy')
  assert.deepEqual(await rows(), [saved])
  await close()
  return { saved, backup, fork, forkBranch }
}
