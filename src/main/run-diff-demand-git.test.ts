import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import { beginAppGitTurnDiff, cancelGitTurnDiff, cloneGitTurnDiffCapture, finishGitTurnAndSessionDiff, previewGitTurnDiff, type GitTurnDiffCapture } from './git'
import { RunDiffPreviewer } from './run-diff-previewer'
const exec = promisify(execFile)

it.each(['gitignore', 'info-exclude'] as const)('retains terminal patches and the user index without preview demand; a directory git ignores (%s) stays out', async (ignoredBy) => {
  // Other tools may keep data in the workspace (a turn recorder's `.scry/`, for example). The App
  // knows none of them: whatever git ignores stays out of the turn and session diff, and a file git
  // tracks is shown like any other.
  const root = await mkdtemp(join(tmpdir(), 'scry-diff-never-viewed-'))
  let turn: GitTurnDiffCapture | undefined, session: GitTurnDiffCapture | undefined
  const git = (...args: string[]) => exec('git', args, { cwd: root, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })
  try {
    await git('init', '-q')
    await git('config', 'user.name', 'bingjiang0611')
    await git('config', 'user.email', '307659028+bingjiang0611@users.noreply.github.com')
    await writeFile(join(root, 'tracked.txt'), 'before\n')
    await writeFile(join(root, 'removed.txt'), 'removed evidence\n')
    await mkdir(join(root, '.tool-data'))
    await writeFile(join(root, '.tool-data', 'tracked-record.json'), 'old tool data\n')
    if (ignoredBy === 'gitignore') await writeFile(join(root, '.gitignore'), '.tool-data/\n')
    else await writeFile(join(root, '.git', 'info', 'exclude'), '.tool-data/\n')
    await git('add', '.')
    await git('add', '-f', '.tool-data/tracked-record.json')
    await git('-c', 'core.hooksPath=/dev/null', 'commit', '--no-gpg-sign', '-qm', 'fixture')
    const index = await readFile(join(root, '.git/index'))
    turn = await beginAppGitTurnDiff(root)
    expect(turn.baselineClean).toBe(true)
    session = await cloneGitTurnDiffCapture(turn)
    const preview = vi.fn(previewGitTurnDiff), emit = vi.fn()
    const view = new RunDiffPreviewer({ runId: 'never-viewed', turnCapture: Promise.resolve(turn), sessionCapture: Promise.resolve(session), hints: () => ({}), preview, emit })
    await view.setDemanded(false)
    const tracked = '完整 final tracked 数据 '.repeat(128), untracked = '完整 untracked 数据 '.repeat(128)
    await writeFile(join(root, 'tracked.txt'), tracked)
    await writeFile(join(root, 'new.txt'), untracked)
    await writeFile(join(root, '.tool-data', 'tracked-record.json'), 'new tool data\n')
    await writeFile(join(root, '.tool-data', 'new-record.json'), 'ignored tool data\n')
    await unlink(join(root, 'removed.txt'))
    await view.notifyChange()
    view.sealAll()
    await view.idle()
    const pair = finishGitTurnAndSessionDiff(turn, session)
    const [final, net] = await Promise.all([pair.turn, pair.session])
    expect(preview).not.toHaveBeenCalled()
    expect(emit).not.toHaveBeenCalled()
    expect(final.status).toBe('captured')
    expect(net.status).toBe('captured')
    expect(final.files).toEqual(net.files)
    expect(final.files?.map(file => file.path).sort()).toEqual(['.tool-data/tracked-record.json', 'new.txt', 'removed.txt', 'tracked.txt'].map(name => join(turn!.repoRoot!, name)))
    expect(final.files?.find(file => file.path.endsWith('/tracked.txt'))?.patch).toContain(tracked)
    expect(final.files?.find(file => file.path.endsWith('/new.txt'))?.patch).toContain(untracked)
    expect(final.files?.find(file => file.path.endsWith('/removed.txt'))?.patch).toContain('-removed evidence')
    expect(final.files?.find(file => file.path.endsWith('/tracked-record.json'))?.patch).toContain('+new tool data')
    expect(await readFile(join(root, '.git/index'))).toEqual(index)
  } finally {
    if (turn) await cancelGitTurnDiff(turn)
    if (session) await cancelGitTurnDiff(session)
    await rm(root, { recursive: true, force: true })
  }
})

it('gives no directory name special treatment: a tracked `.scry/` file is a change like any other', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scry-diff-no-special-dir-'))
  let turn: GitTurnDiffCapture | undefined, session: GitTurnDiffCapture | undefined
  const git = (...args: string[]) => exec('git', args, { cwd: root, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })
  try {
    await git('init', '-q')
    await mkdir(join(root, '.scry'))
    await writeFile(join(root, '.scry', 'notes.md'), 'before\n')
    await git('add', '.')
    await git('-c', 'user.name=bingjiang0611', '-c', 'user.email=307659028+bingjiang0611@users.noreply.github.com', '-c', 'core.hooksPath=/dev/null', 'commit', '--no-gpg-sign', '-qm', 'fixture')
    turn = await beginAppGitTurnDiff(root)
    session = await cloneGitTurnDiffCapture(turn)
    await writeFile(join(root, '.scry', 'notes.md'), 'after\n')
    await writeFile(join(root, '.scry', 'added.md'), 'added\n')
    const pair = finishGitTurnAndSessionDiff(turn, session)
    const [final, net] = await Promise.all([pair.turn, pair.session])
    for (const diff of [final, net]) {
      expect(diff.status).toBe('captured')
      expect(diff.files?.map(file => file.path).sort()).toEqual(['.scry/added.md', '.scry/notes.md'].map(name => join(turn!.repoRoot!, name)))
    }
  } finally {
    if (turn) await cancelGitTurnDiff(turn)
    if (session) await cancelGitTurnDiff(session)
    await rm(root, { recursive: true, force: true })
  }
})
