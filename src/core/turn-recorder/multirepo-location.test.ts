import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TurnDiffSnapshot } from '../../shared/trace.js'
import { NOT_SAMPLED_REPOSITORY_LOCATION } from '../../shared/turn-repository-location.js'
import { validateAgentTurnRecord } from '../../shared/turn-record.js'
import { beginGitTurnDiff, finishGitTurnDiff } from './git.js'
import {
  populateChangedRepositoryLocations,
  resetGitRepositoryLocationCache,
  sampleGitRepositoryLocation,
  type GitRepositoryStart
} from './git-repository-location.js'
import { handleRecorderHook } from './recorder.js'
import { collectTurnDiffs } from './recorder-segment-diff.js'
import { listRecords } from './store.js'
import type { RecorderEnablement } from './config.js'
import type { RecorderOpenTurnState } from './runtime-state.js'

vi.mock('./git-repository-location.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./git-repository-location.js')>()
  return { ...actual, sampleGitRepositoryLocation: vi.fn(actual.sampleGitRepositoryLocation) }
})

vi.mock('./git.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./git.js')>()
  return { ...actual, finishGitTurnDiff: vi.fn(actual.finishGitTurnDiff) }
})

const tempDirs: string[] = []

function initRepo(dir: string, originUrl: string): void {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['remote', 'add', 'origin', originUrl], { cwd: dir })
  writeFileSync(join(dir, 'file.txt'), 'seed\n')
  execFileSync('git', ['add', 'file.txt'], { cwd: dir })
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'seed'], { cwd: dir })
}

afterEach(() => {
  vi.restoreAllMocks()
  resetGitRepositoryLocationCache()
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('changed-repository-only location reading', () => {
  it('reads location only for changed repos and marks unchanged repos not_sampled without start sampling', async () => {
    const base = mkdtempSync(join(tmpdir(), 'scry-multirepo-20-'))
    tempDirs.push(base)
    const ws = join(base, 'ws')
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(ws, 'scry.config.json'), JSON.stringify({
      schemaVersion: 1,
      enabled: true,
      workspaceId: 'multirepo-20',
      repositories: { mode: 'discover-nested-git', maxDepth: 2 }
    }))

    const repoDirs: string[] = []
    for (let i = 0; i < 20; i++) {
      const repoDir = join(ws, `repo-${String(i).padStart(2, '0')}`)
      initRepo(repoDir, `git@example.invalid:group/repo-${i}.git`)
      repoDirs.push(repoDir)
    }

    vi.mocked(sampleGitRepositoryLocation).mockClear()
    await handleRecorderHook({
      workspace: ws,
      provider: 'codex',
      event: 'UserPromptSubmit',
      payload: { session_id: 'multi-s1', prompt: 'edit two repos', cwd: ws },
      deferDelivery: true
    })

    writeFileSync(join(repoDirs[0], 'file.txt'), 'edited-0\n')
    writeFileSync(join(repoDirs[19], 'file.txt'), 'edited-19\n')

    await handleRecorderHook({
      workspace: ws,
      provider: 'codex',
      event: 'Stop',
      payload: { session_id: 'multi-s1', cwd: ws },
      deferDelivery: true
    })

    expect(vi.mocked(sampleGitRepositoryLocation)).not.toHaveBeenCalled()

    const records = await listRecords(join(ws, '.scry'))
    expect(records).toHaveLength(1)
    expect(validateAgentTurnRecord(records[0]).ok).toBe(true)
    const diffs = records[0].diff.value ?? []
    expect(diffs).toHaveLength(20)

    const changed = diffs.filter(d => d.files.length > 0)
    const unchanged = diffs.filter(d => d.files.length === 0)
    expect(changed).toHaveLength(2)
    expect(unchanged).toHaveLength(18)

    for (const diff of changed) {
      expect(diff.repositoryLocation?.remoteStatus).toBe('observed')
      expect(diff.repositoryLocation?.remote).toMatch(/^example\.invalid\/group\/repo-(?:0|19)$/)
      expect(diff.repositoryLocation?.branch).toBe('main')
      expect(diff.repositoryLocation?.branchStatus).toBe('observed')
      expect(diff.repositoryLocation?.commitStatus).toBe('observed')
      expect(diff.repositoryLocation?.branchAfter).toBe('main')
      expect(diff.repositoryLocation?.commitAfter).toMatch(/^[0-9a-f]{40}$/)
    }
    for (const diff of unchanged) {
      expect(diff.repositoryLocation).toEqual(NOT_SAMPLED_REPOSITORY_LOCATION)
    }
  })

  it('applies the 32-repository cap after filtering to changed repositories in a 40-repo workspace', async () => {
    const base = mkdtempSync(join(tmpdir(), 'scry-multirepo-40-'))
    tempDirs.push(base)
    const ws = join(base, 'ws')
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(ws, 'scry.config.json'), JSON.stringify({
      schemaVersion: 1,
      enabled: true,
      workspaceId: 'multirepo-40',
      repositories: { mode: 'discover-nested-git', maxDepth: 2 }
    }))

    const repoDirs: string[] = []
    for (let i = 0; i < 40; i++) {
      const repoDir = join(ws, `repo-${String(i).padStart(2, '0')}`)
      initRepo(repoDir, `git@example.invalid:group/repo-${i}.git`)
      repoDirs.push(repoDir)
    }

    await handleRecorderHook({
      workspace: ws,
      provider: 'codex',
      event: 'UserPromptSubmit',
      payload: { session_id: 'multi-40-s1', prompt: 'edit repos 5..39', cwd: ws },
      deferDelivery: true
    })

    for (let i = 5; i < 40; i++) {
      writeFileSync(join(repoDirs[i], 'file.txt'), `edited-${i}\n`)
    }

    await handleRecorderHook({
      workspace: ws,
      provider: 'codex',
      event: 'Stop',
      payload: { session_id: 'multi-40-s1', cwd: ws },
      deferDelivery: true
    })

    const [record] = await listRecords(join(ws, '.scry'))
    expect(validateAgentTurnRecord(record).ok).toBe(true)
    const diffs = record.diff.value ?? []
    expect(diffs).toHaveLength(40)
    const changed = diffs.filter(d => d.files.length > 0)
    const unchanged = diffs.filter(d => d.files.length === 0)
    expect(changed).toHaveLength(35)
    expect(unchanged).toHaveLength(5)
    expect(changed.filter(d => d.repositoryLocation?.remoteStatus === 'observed')).toHaveLength(32)
    expect(changed.filter(d => d.repositoryLocation?.remoteStatus === 'not_sampled')).toHaveLength(3)
    for (const diff of unchanged) {
      expect(diff.repositoryLocation).toEqual(NOT_SAMPLED_REPOSITORY_LOCATION)
    }
  }, 30_000)

  it('isolates a single slow repository timeout without blocking or degrading other changed repositories', async () => {
    const now = new Date().toISOString()
    const makeSnapshot = (root: string, changed: boolean): TurnDiffSnapshot => ({
      version: 1,
      status: 'captured',
      files: changed ? [{ path: 'file.txt', added: 1, deleted: 0, change: 'modified' }] : [],
      repoRoot: root,
      requestedRoot: root,
      beforeAt: now,
      afterAt: now,
      captureMs: 1,
      cleanup: 'ok'
    })
    const commit = 'a'.repeat(40)
    const snapshots = [
      makeSnapshot('/ws/slow-repo', true),
      makeSnapshot('/ws/fast-repo', true),
      makeSnapshot('/ws/unchanged-repo', false)
    ]
    const starts = new Map<string, GitRepositoryStart>([
      ['/ws/slow-repo', { head: commit, branchHead: 'main' }],
      ['/ws/fast-repo', { head: commit, branchHead: 'main' }],
      ['/ws/unchanged-repo', { head: commit, branchHead: 'main' }]
    ])

    const startedAt = Date.now()
    const located = await populateChangedRepositoryLocations(snapshots, starts, {
      perRepositoryMs: 60,
      readLocation: async (repoRoot, timeoutMs) => {
        if (repoRoot === '/ws/slow-repo') {
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, timeoutMs)
            timer.unref()
          })
          return { remoteStatus: 'unavailable' }
        }
        return {
          remote: 'example.invalid/group/fast-repo',
          remoteStatus: 'observed',
          branch: 'main',
          branchStatus: 'observed',
          commit,
          commitStatus: 'observed'
        }
      }
    })
    const elapsedMs = Date.now() - startedAt

    expect(elapsedMs).toBeLessThan(1_000)
    expect(located[0].repositoryLocation).toMatchObject({
      remoteStatus: 'unavailable',
      branch: 'main',
      branchStatus: 'observed',
      commitBefore: commit,
      commitStatus: 'observed'
    })
    expect(located[1].repositoryLocation).toEqual({
      remote: 'example.invalid/group/fast-repo',
      remoteStatus: 'observed',
      branch: 'main',
      branchStatus: 'observed',
      commitBefore: commit,
      commitStatus: 'observed',
      branchAfter: 'main',
      commitAfter: commit
    })
    expect(located[2].repositoryLocation).toEqual(NOT_SAMPLED_REPOSITORY_LOCATION)
  })

  it('populates changed repository location after diff computation even when diff takes >500ms', async () => {
    const base = mkdtempSync(join(tmpdir(), 'scry-slow-diff-retry-'))
    tempDirs.push(base)
    const ws = join(base, 'ws')
    initRepo(ws, 'git@example.invalid:group/slow-repo.git')
    mkdirSync(join(ws, '.scry'), { recursive: true })

    const capture = await beginGitTurnDiff(ws, undefined, undefined, [], false, undefined, { skipLocationSample: true })
    expect(capture.repositoryStart).toBeUndefined()

    writeFileSync(join(ws, 'file.txt'), 'changed-after-start\n')
    const realFinish = (await vi.importActual<typeof import('./git.js')>('./git.js')).finishGitTurnDiff
    vi.mocked(finishGitTurnDiff).mockImplementationOnce(async (cap, deadlineMs, options) => {
      await new Promise(resolve => setTimeout(resolve, 600))
      return realFinish(cap, deadlineMs, options)
    })

    const enablement = {
      enabled: true,
      workspaceRoot: ws,
      dataRoot: join(ws, '.scry'),
      config: {
        schemaVersion: 1,
        enabled: true,
        workspaceId: 'slow-diff-ws',
        providers: ['codex'],
        repositories: { mode: 'workspace-only', maxDepth: 2 },
        capture: {
          prompt: true,
          assistant: true,
          diff: true,
          hooks: true,
          sessions: 'always',
          toolOutput: 'summary'
        }
      }
    } as unknown as Extract<RecorderEnablement, { enabled: true }>

    const open: RecorderOpenTurnState = {
      schemaVersion: 1,
      provider: 'codex',
      sessionId: 'slow-s1',
      generation: 1,
      turnIndex: 1,
      status: 'closing',
      startedAt: new Date().toISOString(),
      startFingerprint: 'fp-1',
      captures: [{ repository: ws, capture }]
    }

    const collected = await collectTurnDiffs({
      enablement,
      open,
      mergedEvents: [],
      hookEvents: [],
      worktreeDiffs: Promise.resolve([]),
      frozen: undefined
    })

    expect(collected.diffs).toHaveLength(1)
    expect(collected.diffs[0].files).toHaveLength(1)
    expect(collected.diffs[0].repositoryLocation?.remoteStatus).toBe('observed')
    expect(collected.diffs[0].repositoryLocation?.remote).toBe('example.invalid/group/slow-repo')
  })

  it('marks start branch and commit unavailable instead of substituting end values after a mid-turn branch switch', async () => {
    const base = mkdtempSync(join(tmpdir(), 'scry-midturn-switch-'))
    tempDirs.push(base)
    const ws = join(base, 'ws')
    initRepo(ws, 'git@example.invalid:group/switch-repo.git')
    const startCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim()

    execFileSync('git', ['checkout', '-q', '-b', 'feature/mid-turn'], { cwd: ws })
    writeFileSync(join(ws, 'file.txt'), 'committed-on-feature\n')
    execFileSync('git', ['add', 'file.txt'], { cwd: ws })
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'feature'], { cwd: ws })
    const endCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim()
    expect(endCommit).not.toBe(startCommit)

    const now = new Date().toISOString()
    const snapshot: TurnDiffSnapshot = {
      version: 1,
      status: 'captured',
      files: [{ path: 'file.txt', added: 1, deleted: 1, change: 'modified' }],
      repoRoot: ws,
      requestedRoot: ws,
      beforeAt: now,
      afterAt: now,
      captureMs: 1,
      cleanup: 'ok'
    }

    const [withoutStart] = await populateChangedRepositoryLocations([snapshot], new Map())
    expect(withoutStart.repositoryLocation).toEqual({
      remote: 'example.invalid/group/switch-repo',
      remoteStatus: 'observed',
      branchStatus: 'unavailable',
      commitStatus: 'unavailable',
      branchAfter: 'feature/mid-turn',
      commitAfter: endCommit
    })
    expect(withoutStart.repositoryLocation?.branch).toBeUndefined()
    expect(withoutStart.repositoryLocation?.commitBefore).toBeUndefined()

    const [withStart] = await populateChangedRepositoryLocations(
      [snapshot],
      new Map([[ws, { head: startCommit, branchHead: 'main' }]])
    )
    expect(withStart.repositoryLocation).toEqual({
      remote: 'example.invalid/group/switch-repo',
      remoteStatus: 'observed',
      branch: 'main',
      branchStatus: 'observed',
      commitBefore: startCommit,
      commitStatus: 'observed',
      branchAfter: 'feature/mid-turn',
      commitAfter: endCommit
    })
  })
})
