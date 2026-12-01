import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateAgentTurnRecord } from '../../shared/turn-record.js'
import { handleRecorderHook } from './recorder.js'
import { drainCommitNotifications, exportRecords, listRecords } from './store.js'

vi.mock('./git.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./git.js')>()
  return {
    ...actual,
    beginGitTurnDiff: (...args: Parameters<typeof actual.beginGitTurnDiff>) => {
      const name = basename(args[0])
      if (name === 'timeout-repo' || name === 'failed-repo') {
        return Promise.resolve({
          beforeAt: new Date().toISOString(),
          captureMs: 5,
          requestedRoot: args[0],
          status: name === 'timeout-repo' ? 'timeout' as const : 'failed' as const,
          reason: name === 'timeout-repo' ? 'deadline' as const : 'git_error' as const
        })
      }
      return actual.beginGitTurnDiff(...args)
    }
  }
})

const roots: string[] = []

async function createNonGitWorkspace(options: {
  mode?: 'discover-nested-git' | 'workspace-root'
  maxDepth?: number
  diff?: boolean
} = {}): Promise<{ root: string; dataRoot: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'scry-non-git-')))
  roots.push(root)
  const dataRoot = join(root, '.scry')
  await writeFile(join(root, 'scry.config.json'), JSON.stringify({
    schemaVersion: 1,
    enabled: true,
    workspaceId: 'non-git-workspace',
    dataDir: '.scry',
    repositories: {
      mode: options.mode ?? 'discover-nested-git',
      ...(options.maxDepth != null ? { maxDepth: options.maxDepth } : {})
    },
    capture: { prompt: true, assistant: true, toolOutput: 'summary', diff: options.diff ?? true, hooks: true }
  }))
  return { root, dataRoot }
}

async function runSingleTurn(root: string, sessionId: string, env: NodeJS.ProcessEnv = {}): Promise<void> {
  const base = {
    session_id: sessionId,
    turn_id: `${sessionId}-turn-1`,
    cwd: root,
    timestamp: '2026-11-30T10:00:00.000Z'
  }
  await handleRecorderHook({
    provider: 'pi',
    workspace: root,
    env,
    event: 'UserPromptSubmit',
    payload: { ...base, prompt: 'check non-git workspace' }
  })
  await handleRecorderHook({
    provider: 'pi',
    workspace: root,
    env,
    event: 'Stop',
    payload: { ...base, timestamp: '2026-11-30T10:00:05.000Z', assistant_response: 'done' }
  })
}

function isTurnDiff0293(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const raw = { version: 1, ...(value as Record<string, unknown>) }
  if (raw.version !== 1) return false
  if (raw.requestedRoot !== undefined && (typeof raw.requestedRoot !== 'string' || raw.requestedRoot.length === 0)) return false
  if (!['captured', 'unavailable', 'timeout', 'failed'].includes(String(raw.status))) return false
  if (raw.reason !== undefined && !['not_git', 'no_head', 'deadline', 'git_error', 'no_baseline', 'baseline_after_write'].includes(String(raw.reason))) return false
  if (!Array.isArray(raw.files) || typeof raw.beforeAt !== 'string' || typeof raw.afterAt !== 'string') return false
  if (typeof raw.captureMs !== 'number' || !Number.isFinite(raw.captureMs) || raw.captureMs < 0) return false
  return raw.cleanup === 'ok' || raw.cleanup === 'failed'
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('non-Git workspace diff placeholder snapshot', () => {
  it('emits a standard not_git placeholder snapshot when discovery cleanly finds zero repositories', async () => {
    const { root, dataRoot } = await createNonGitWorkspace()
    await runSingleTurn(root, 'clean-non-git')

    const records = await listRecords(dataRoot)
    expect(records).toHaveLength(1)
    const [record] = records
    expect(record.diff).toMatchObject({
      status: 'unavailable',
      quality: 'unavailable',
      omissionReason: 'workspace is not a Git repository',
      discovery: {
        maxDepth: 2,
        depthLimitedDirectories: 0,
        requestedRoots: []
      }
    })
    expect(record.diff.omissionCodes).toBeUndefined()
    expect(record.diff.reasonCodes).toEqual(['not_git'])
    expect(record.diff.value).toHaveLength(1)
    expect(record.diff.value?.[0]).toMatchObject({
      status: 'unavailable',
      reason: 'not_git',
      files: [],
      requestedRoot: root,
      captureMs: 0,
      cleanup: 'ok'
    })
    expect(record.diff.value?.[0]).not.toHaveProperty('repoRoot')
    expect(validateAgentTurnRecord(record).ok).toBe(true)
  })

  it('marks depth-limited zero-repository discovery with discovery_depth_limited instead of not_git', async () => {
    const { root, dataRoot } = await createNonGitWorkspace({ maxDepth: 2 })
    await mkdir(join(root, 'a', 'b', 'c'), { recursive: true })
    await runSingleTurn(root, 'depth-limited-non-git')

    const [record] = await listRecords(dataRoot)
    expect(record.diff.status).toBe('unavailable')
    expect(record.diff.value).toBeUndefined()
    expect(record.diff.omissionReason).toBe('no Git repository was found within the configured discovery depth')
    expect(record.diff.omissionCodes).toBeUndefined()
    expect(record.diff.reasonCodes).toEqual(['discovery_depth_limited'])
    expect(record.diff.discovery).toEqual({
      maxDepth: 2,
      depthLimitedDirectories: 1,
      requestedRoots: []
    })
  })

  it('keeps real repository failure snapshots instead of misclassifying them as not_git', async () => {
    const { root, dataRoot } = await createNonGitWorkspace()
    await mkdir(join(root, 'failed-repo', '.git'), { recursive: true })
    await mkdir(join(root, 'timeout-repo', '.git'), { recursive: true })
    await runSingleTurn(root, 'failed-repos-only')

    const [record] = await listRecords(dataRoot)
    expect(record.diff.status).toBe('unavailable')
    expect(record.diff.omissionReason).toBe('no repository snapshot was captured')
    expect(record.diff.value).toEqual([
      expect.objectContaining({ requestedRoot: join(root, 'failed-repo'), status: 'failed', reason: 'git_error' }),
      expect.objectContaining({ requestedRoot: join(root, 'timeout-repo'), status: 'timeout', reason: 'deadline' })
    ])
    expect(record.diff.value?.some(entry => entry.reason === 'not_git')).toBe(false)
  })

  it('keeps non-Git records valid under 0.2.93 diff rules across validate, list, export and commit delivery', async () => {
    const { root, dataRoot } = await createNonGitWorkspace({ mode: 'workspace-root' })
    const deliveredLog = join(root, 'delivered.jsonl')
    const hookScript = join(root, 'commit-hook.mjs')
    await writeFile(hookScript, [
      `#!${process.execPath}`,
      "import { appendFileSync, readFileSync } from 'node:fs'",
      "const payload = readFileSync(0, 'utf8').trim()",
      `appendFileSync(${JSON.stringify(deliveredLog)}, payload + '\\n')`
    ].join('\n'))
    await chmod(hookScript, 0o755)
    const hookEnv: NodeJS.ProcessEnv = {
      ...process.env,
      SCRY_RECORDER_COMMIT_HOOK: hookScript,
      SCRY_RECORDER_COMMIT_HOOK_FINGERPRINT: 'non-git-compat-hook-v1'
    }

    await runSingleTurn(root, 'compat-0293', hookEnv)

    const listed = await listRecords(dataRoot)
    expect(listed).toHaveLength(1)
    const [record] = listed
    expect(record.diff.status).toBe('unavailable')
    expect(record.diff.value).toHaveLength(1)
    expect(record.diff.value?.[0]?.reason).toBe('not_git')
    expect(validateAgentTurnRecord(record).ok).toBe(true)
    expect(isTurnDiff0293(record.diff.value?.[0])).toBe(true)

    const exported = await exportRecords(dataRoot, { after: 0, limit: 10 })
    expect(exported.records).toHaveLength(1)
    expect(exported.records[0]?.diff.value?.[0]?.reason).toBe('not_git')

    await drainCommitNotifications(dataRoot, hookEnv)
    const delivered = (await readFile(deliveredLog, 'utf8')).split('\n').filter(Boolean)
    expect(delivered.some(line => line.includes(record.recordId))).toBe(true)
  })
})
