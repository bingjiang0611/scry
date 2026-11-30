import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { beginGitTurnDiff, finishGitTurnDiff } from './git.js'
import { resetGitRepositoryLocationCache, sampleGitRepositoryLocation } from './git-repository-location.js'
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

describe('multi-repository location completeness and post-diff retry budget', () => {
  it('observes remotes for all 20 repositories even when start sampling drops every repo and only 2 change', async () => {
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

    vi.mocked(sampleGitRepositoryLocation).mockImplementation(() => () => ({}))
    await handleRecorderHook({
      workspace: ws,
      provider: 'codex',
      event: 'UserPromptSubmit',
      payload: { session_id: 'multi-s1', prompt: 'edit two repos', cwd: ws },
      deferDelivery: true
    })

    writeFileSync(join(repoDirs[0], 'file.txt'), 'edited-0\n')
    writeFileSync(join(repoDirs[1], 'file.txt'), 'edited-1\n')

    await handleRecorderHook({
      workspace: ws,
      provider: 'codex',
      event: 'Stop',
      payload: { session_id: 'multi-s1', cwd: ws },
      deferDelivery: true
    })

    const records = await listRecords(join(ws, '.scry'))
    expect(records).toHaveLength(1)
    const diffs = records[0].diff.value ?? []
    expect(diffs).toHaveLength(20)
    const changed = diffs.filter(d => d.files.length > 0)
    expect(changed).toHaveLength(2)
    for (const diff of diffs) {
      expect(diff.repositoryLocation?.remoteStatus).toBe('observed')
      expect(diff.repositoryLocation?.remote).toMatch(/^example\.invalid\/group\/repo-\d+$/)
      expect(diff.repositoryLocation?.branchStatus).toBe('observed')
      expect(diff.repositoryLocation?.commitStatus).toBe('observed')
    }
  })

  it('starts the 500ms remote retry budget after diff computation finishes even when diff takes >500ms', async () => {
    const base = mkdtempSync(join(tmpdir(), 'scry-slow-diff-retry-'))
    tempDirs.push(base)
    const ws = join(base, 'ws')
    initRepo(ws, 'git@example.invalid:group/slow-repo.git')
    mkdirSync(join(ws, '.scry'), { recursive: true })

    vi.mocked(sampleGitRepositoryLocation).mockReturnValueOnce(() => ({}))
    const capture = await beginGitTurnDiff(ws)
    expect(capture.repositoryStart?.remote).toBeUndefined()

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
})
