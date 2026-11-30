import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validateAgentTurnRecord } from '../../shared/turn-record.js'
import { aggregateTurnEvidence } from './aggregate.js'
import { handleRecorderHook, recoverRecorder } from './recorder.js'
import { recorderOpenPath, recorderSessionRoot } from './runtime-state.js'
import { listRecords } from './store.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function initGitRepo(repoDir: string, fileName = 'tracked.txt', content = 'before\n'): void {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, stdio: 'ignore' })
  git('init', '-q')
  execFileSync('sh', ['-c', `printf '%s' "$1" > "$2"` , '--', content, join(repoDir, fileName)])
  git('add', fileName)
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init')
}

async function createWorkspace(options: {
  mode?: 'discover-nested-git' | 'workspace-only'
  maxDepth?: number
  diff?: boolean
  dir?: string
} = {}): Promise<{ root: string; dataRoot: string }> {
  const root = options.dir
    ? (await mkdir(options.dir, { recursive: true }), await realpath(options.dir))
    : await realpath(await mkdtemp(join(tmpdir(), 'scry-diff-disc-')))
  if (!options.dir) roots.push(root)
  const dataRoot = join(root, '.scry')
  await writeFile(join(root, 'scry.config.json'), JSON.stringify({
    schemaVersion: 1,
    enabled: true,
    workspaceId: 'diff-discovery-fixture',
    dataDir: '.scry',
    repositories: {
      mode: options.mode ?? 'discover-nested-git',
      maxDepth: options.maxDepth ?? 2
    },
    capture: {
      prompt: true,
      assistant: true,
      toolOutput: 'full',
      diff: options.diff ?? true,
      hooks: true
    }
  }))
  return { root, dataRoot }
}

describe('diff discovery candidates and omission codes', () => {
  it('discovers a deep Git repository upward from host cwd beyond maxDepth=2', async () => {
    const { root, dataRoot } = await createWorkspace({ maxDepth: 2 })
    const deepRepo = join(root, 'a', 'b', 'c', 'deep-repo')
    const subDir = join(deepRepo, 'src')
    await mkdir(subDir, { recursive: true })
    initGitRepo(deepRepo)

    const base = { session_id: 'host-cwd-deep', turn_id: 't1', cwd: subDir, timestamp: '2026-11-30T11:00:00.000Z' }
    await handleRecorderHook({ provider: 'pi', workspace: root, event: 'UserPromptSubmit', payload: { ...base, prompt: 'edit deep' } })
    await writeFile(join(deepRepo, 'tracked.txt'), 'after-deep\n')
    await handleRecorderHook({ provider: 'pi', workspace: root, event: 'Stop', payload: { ...base, timestamp: '2026-11-30T11:00:02.000Z', assistant_response: 'done' } })

    const [record] = await listRecords(dataRoot)
    expect(record.diff.status).toBe('available')
    expect(record.diff.value).toHaveLength(1)
    expect(record.diff.value?.[0]).toMatchObject({
      status: 'captured',
      repoRoot: deepRepo
    })
    expect(record.diff.value?.[0].files.map((file) => file.path)).toEqual([join(deepRepo, 'tracked.txt')])
    expect(validateAgentTurnRecord(record).ok).toBe(true)
  })

  it('discovers an enclosing Git repository when workspace root is a subdirectory of a repo', async () => {
    const parent = await realpath(await mkdtemp(join(tmpdir(), 'scry-enclosing-')))
    roots.push(parent)
    initGitRepo(parent)
    const subWorkspace = join(parent, 'apps', 'chat-sub')
    const { root, dataRoot } = await createWorkspace({ dir: subWorkspace, maxDepth: 2 })

    const base = { session_id: 'enclosing-repo', turn_id: 't1', cwd: root, timestamp: '2026-11-30T11:01:00.000Z' }
    await handleRecorderHook({ provider: 'pi', workspace: root, event: 'UserPromptSubmit', payload: { ...base, prompt: 'edit enclosing' } })
    await writeFile(join(parent, 'tracked.txt'), 'after-enclosing\n')
    await handleRecorderHook({ provider: 'pi', workspace: root, event: 'Stop', payload: { ...base, timestamp: '2026-11-30T11:01:02.000Z', assistant_response: 'done' } })

    const [record] = await listRecords(dataRoot)
    expect(record.diff.status).toBe('available')
    expect(record.diff.value?.[0]).toMatchObject({ status: 'captured', repoRoot: parent })
    expect(record.diff.value?.[0].files.map((file) => file.path)).toEqual([join(parent, 'tracked.txt')])
  })

  it('discovers a deep Git repository from PreToolUse write target and captures its diff on the same turn', async () => {
    const { root, dataRoot } = await createWorkspace({ maxDepth: 2 })
    const deepRepo = join(root, 'a', 'b', 'c', 'written-repo')
    await mkdir(deepRepo, { recursive: true })
    initGitRepo(deepRepo)
    const targetFile = join(deepRepo, 'tracked.txt')

    const base = { session_id: 'pretool-written', turn_id: 't1', cwd: root, timestamp: '2026-11-30T11:02:00.000Z' }
    await handleRecorderHook({ provider: 'claude', workspace: root, event: 'UserPromptSubmit', payload: { ...base, prompt: 'edit written repo' } })
    await handleRecorderHook({
      provider: 'claude',
      workspace: root,
      event: 'PreToolUse',
      payload: { ...base, timestamp: '2026-11-30T11:02:01.000Z', tool_name: 'Edit', tool_use_id: 'e1', tool_input: { file_path: targetFile } }
    })
    await writeFile(targetFile, 'after-pretool\n')
    await handleRecorderHook({ provider: 'claude', workspace: root, event: 'Stop', payload: { ...base, timestamp: '2026-11-30T11:02:02.000Z', assistant_response: 'done' } })
    await recoverRecorder(root, {})

    const [record] = await listRecords(dataRoot)
    expect(record.diff.status).toBe('available')
    expect(record.diff.value?.[0]).toMatchObject({ status: 'captured', repoRoot: deepRepo })
    expect(record.diff.value?.[0].files.map((file) => file.path)).toEqual([targetFile])
  })

  it('reports no_baseline honestly for transcript-only writes in a deep repo and captures turn 2 after remembering it', async () => {
    const { root, dataRoot } = await createWorkspace({ maxDepth: 2 })
    const deepRepo = join(root, 'a', 'b', 'c', 'transcript-written')
    await mkdir(deepRepo, { recursive: true })
    initGitRepo(deepRepo)
    const targetFile = join(deepRepo, 'tracked.txt')

    const rolloutDir = await realpath(await mkdtemp(join(tmpdir(), 'scry-diff-rollout-')))
    roots.push(rolloutDir)
    const rollout = join(rolloutDir, 'rollout.jsonl')
    const line = (timestamp: string, type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp, type, payload })
    const turn1Lines = [
      line('2026-11-30T11:03:00.000Z', 'session_meta', { id: 'codex-deep-write', cwd: root }),
      line('2026-11-30T11:03:00.100Z', 'event_msg', { type: 'task_started', turn_id: 't1' }),
      line('2026-11-30T11:03:00.150Z', 'event_msg', { type: 'user_message', message: 'write deep file' }),
      line('2026-11-30T11:03:00.200Z', 'response_item', {
        type: 'custom_tool_call',
        call_id: 'patch-1',
        name: 'apply_patch',
        input: `*** Begin Patch\n*** Update File: ${targetFile}\n@@ -1 +1 @@\n-before\n+after-1\n*** End Patch`
      }),
      line('2026-11-30T11:03:00.300Z', 'event_msg', { type: 'task_complete', turn_id: 't1', last_agent_message: 'done 1' })
    ]
    await writeFile(rollout, turn1Lines.join('\n') + '\n')

    await handleRecorderHook({
      provider: 'codex',
      workspace: root,
      event: 'UserPromptSubmit',
      payload: { session_id: 'codex-deep-write', turn_id: 't1', rollout_path: rollout, cwd: root, prompt: 'write deep file', timestamp: '2026-11-30T11:03:00.100Z' }
    })
    await writeFile(targetFile, 'after-1\n')
    await handleRecorderHook({
      provider: 'codex',
      workspace: root,
      event: 'Stop',
      payload: { session_id: 'codex-deep-write', turn_id: 't1', rollout_path: rollout, cwd: root, timestamp: '2026-11-30T11:03:00.300Z' }
    })

    const turn2Lines = [
      ...turn1Lines,
      line('2026-11-30T11:04:00.100Z', 'event_msg', { type: 'task_started', turn_id: 't2' }),
      line('2026-11-30T11:04:00.150Z', 'event_msg', { type: 'user_message', message: 'write deep file again' }),
      line('2026-11-30T11:04:00.300Z', 'event_msg', { type: 'task_complete', turn_id: 't2', last_agent_message: 'done 2' })
    ]
    await writeFile(rollout, turn2Lines.join('\n') + '\n')
    await handleRecorderHook({
      provider: 'codex',
      workspace: root,
      event: 'UserPromptSubmit',
      payload: { session_id: 'codex-deep-write', turn_id: 't2', rollout_path: rollout, cwd: root, prompt: 'write deep file again', timestamp: '2026-11-30T11:04:00.100Z' }
    })
    await writeFile(targetFile, 'after-2\n')
    await handleRecorderHook({
      provider: 'codex',
      workspace: root,
      event: 'Stop',
      payload: { session_id: 'codex-deep-write', turn_id: 't2', rollout_path: rollout, cwd: root, timestamp: '2026-11-30T11:04:00.300Z' }
    })

    const records = await listRecords(dataRoot)
    expect(records).toHaveLength(2)
    expect(records[0].diff).toMatchObject({
      status: 'unavailable',
      omissionCodes: ['snapshot_unavailable'],
      value: [expect.objectContaining({ status: 'unavailable', reason: 'no_baseline', repoRoot: deepRepo })]
    })
    expect(records[1].diff.status).toBe('available')
    expect(records[1].diff.value?.[0]).toMatchObject({ status: 'captured', repoRoot: deepRepo })
    expect(records[1].diff.value?.[0].files.map((file) => file.path)).toEqual([targetFile])
  })

  it('attaches explicit omissionCodes to every diff unavailable branch and marks pure chat turns with empty available files', async () => {
    const disabledEvidence = aggregateTurnEvidence({ events: [], observable: { diff: false } })
    expect(disabledEvidence.diff).toMatchObject({ status: 'unavailable', omissionCodes: ['diff_disabled'] })

    const noSnapshotEvidence = aggregateTurnEvidence({ events: [], observable: { diff: true, tools: true, files: false } })
    expect(noSnapshotEvidence.diff).toMatchObject({ status: 'unavailable', omissionCodes: ['snapshot_not_captured'] })
    expect(noSnapshotEvidence.files).toEqual({ status: 'available', quality: 'exact', source: ['trace_events'], value: [] })

    const bashEvidence = aggregateTurnEvidence({
      events: [{ id: 't1', ts: '2026-11-30T11:05:00.000Z', runId: 'r', kind: 'tool', stage: 'tool:Bash', tool: 'Bash', toolUseId: 'b1', input: { command: 'echo hi' } }],
      observable: { diff: true, tools: true, files: false }
    })
    expect(bashEvidence.files.status).toBe('unavailable')

    const { root, dataRoot } = await createWorkspace({ maxDepth: 2 })
    await mkdir(join(root, 'nested', 'dir', 'deep'), { recursive: true })
    const transcript = join(root, 'chat-turn.jsonl')
    await writeFile(transcript, [
      JSON.stringify({ type: 'user', uuid: 'u1', promptId: 'p1', timestamp: '2026-11-30T11:05:00.000Z', message: { role: 'user', content: 'explain architecture' } }),
      JSON.stringify({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-11-30T11:05:01.000Z', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'here is an overview' }] } })
    ].join('\n') + '\n')

    await handleRecorderHook({
      provider: 'claude',
      workspace: root,
      event: 'UserPromptSubmit',
      payload: { session_id: 'chat-only', promptId: 'p1', transcript_path: transcript, cwd: root, prompt: 'explain architecture', timestamp: '2026-11-30T11:05:00.000Z' }
    })
    await handleRecorderHook({
      provider: 'claude',
      workspace: root,
      event: 'Stop',
      payload: { session_id: 'chat-only', transcript_path: transcript, cwd: root, timestamp: '2026-11-30T11:05:01.000Z' }
    })
    await recoverRecorder(root, {})

    const [chatRecord] = await listRecords(dataRoot)
    expect(chatRecord.diff).toMatchObject({
      status: 'unavailable',
      omissionCodes: ['discovery_depth_limited'],
      discovery: { maxDepth: 2, depthLimitedDirectories: 1, requestedRoots: [] }
    })
    expect(chatRecord.tools).toMatchObject({ status: 'available', value: [] })
    expect(chatRecord.files).toMatchObject({ status: 'available', value: [] })
    expect(validateAgentTurnRecord(chatRecord).ok).toBe(true)

    const { root: forcedRoot, dataRoot: forcedData } = await createWorkspace({ maxDepth: 2 })
    initGitRepo(forcedRoot)
    await handleRecorderHook({
      provider: 'claude',
      workspace: forcedRoot,
      event: 'UserPromptSubmit',
      payload: { session_id: 'forced-s', turn_id: 'ft1', cwd: forcedRoot, prompt: 'go', timestamp: '2000-01-01T00:00:00.000Z' }
    })
    await handleRecorderHook({
      provider: 'claude',
      workspace: forcedRoot,
      event: 'SessionEnd',
      payload: { session_id: 'forced-s', turn_id: 'ft1', cwd: forcedRoot, timestamp: '2000-01-01T00:00:01.000Z' }
    })
    const openFile = recorderOpenPath(recorderSessionRoot(forcedData, 'claude', 'forced-s'))
    await utimes(openFile, new Date('2000-01-01'), new Date('2000-01-01'))
    await recoverRecorder(forcedRoot, {})
    const [forcedRecord] = await listRecords(forcedData)
    expect(forcedRecord.diff).toMatchObject({ status: 'unavailable', omissionCodes: ['forced_seal'] })
  })
})
