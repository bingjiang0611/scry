import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateAgentTurnRecord } from '../../shared/turn-record.js'
import { NOT_SAMPLED_REPOSITORY_LOCATION } from '../../shared/turn-repository-location.js'
import { aggregateTurnEvidence } from './aggregate.js'
import * as git from './git.js'
import { queueHook } from './recorder-hook-queue.js'
import { handleRecorderHook, recorderEnablement, recoverRecorder } from './recorder.js'
import { recorderOpenPath, recorderSessionRoot } from './runtime-state.js'
import { applySessionCaptureHook, startSessionCapture } from './session-capture.js'
import { listRecords } from './store.js'

const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function initGitRepo(repoDir: string, fileName = 'tracked.txt', content = 'before\n', originUrl?: string): void {
  const run = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, stdio: 'ignore' })
  run('init', '-q', '-b', 'main')
  if (originUrl) run('remote', 'add', 'origin', originUrl)
  execFileSync('sh', ['-c', `printf '%s' "$1" > "$2"` , '--', content, join(repoDir, fileName)])
  run('add', fileName)
  run('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init')
}

async function createWorkspace(options: {
  mode?: 'discover-nested-git' | 'workspace-only'
  maxDepth?: number
  diff?: boolean
  sessions?: 'opt-in'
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
      ...(options.sessions ? { sessions: options.sessions } : {}),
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
  it('discovers a deep Git repository 5 levels inside workspace from host cwd beyond maxDepth=2', async () => {
    const { root, dataRoot } = await createWorkspace({ maxDepth: 2 })
    const deepRepo = join(root, 'l1', 'l2', 'l3', 'l4', 'l5', 'deep-repo')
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

  it('scopes an enclosing Git repository strictly to the workspace subtree when workspace is a subdirectory', async () => {
    const parent = await realpath(await mkdtemp(join(tmpdir(), 'scry-enclosing-')))
    roots.push(parent)
    const subWorkspace = join(parent, 'apps', 'chat-sub')
    await mkdir(subWorkspace, { recursive: true })
    await writeFile(join(subWorkspace, 'inside.txt'), 'inside-before\n')
    initGitRepo(parent)
    execFileSync('git', ['add', 'apps/chat-sub/inside.txt'], { cwd: parent, stdio: 'ignore' })
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'add inside'], { cwd: parent, stdio: 'ignore' })
    const { root, dataRoot } = await createWorkspace({ dir: subWorkspace, maxDepth: 2 })

    const base = { session_id: 'enclosing-repo', turn_id: 't1', cwd: root, timestamp: '2026-11-30T11:01:00.000Z' }
    await handleRecorderHook({ provider: 'pi', workspace: root, event: 'UserPromptSubmit', payload: { ...base, prompt: 'edit inside' } })
    await writeFile(join(parent, 'tracked.txt'), 'outside-edit-must-be-ignored\n')
    await writeFile(join(subWorkspace, 'inside.txt'), 'inside-after\n')
    await handleRecorderHook({ provider: 'pi', workspace: root, event: 'Stop', payload: { ...base, timestamp: '2026-11-30T11:01:02.000Z', assistant_response: 'done' } })

    const [record] = await listRecords(dataRoot)
    expect(record.diff.status).toBe('available')
    expect(record.diff.value?.[0]).toMatchObject({ status: 'captured', repoRoot: parent, scope: 'apps/chat-sub' })
    expect(record.diff.value?.[0].files.map((file) => file.path)).toEqual([join(subWorkspace, 'inside.txt')])
    expect(JSON.stringify(record.diff)).not.toContain('tracked.txt')
    expect(validateAgentTurnRecord(record).ok).toBe(true)
  })

  it('captures zero changes outside workspace when a simulated HOME directory is itself a Git repository', async () => {
    const fakeHome = await realpath(await mkdtemp(join(tmpdir(), 'scry-home-git-')))
    roots.push(fakeHome)
    await mkdir(join(fakeHome, 'other-project'), { recursive: true })
    await writeFile(join(fakeHome, '.zshrc'), 'export PATH=$PATH\n')
    await writeFile(join(fakeHome, 'other-project', 'private.txt'), 'secret-v1\n')
    initGitRepo(fakeHome)
    execFileSync('git', ['add', '.zshrc', 'other-project/private.txt'], { cwd: fakeHome, stdio: 'ignore' })
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'home files'], { cwd: fakeHome, stdio: 'ignore' })

    const chatWorkspace = join(fakeHome, 'projects', 'chat-ws')
    const { root, dataRoot } = await createWorkspace({ dir: chatWorkspace, maxDepth: 2 })
    const base = { session_id: 'home-git-s', turn_id: 't1', cwd: root, timestamp: '2026-11-30T11:01:30.000Z' }
    await handleRecorderHook({ provider: 'pi', workspace: root, event: 'UserPromptSubmit', payload: { ...base, prompt: 'note in chat ws' } })
    await writeFile(join(fakeHome, '.zshrc'), 'export SECRET_TOKEN=abc\n')
    await writeFile(join(fakeHome, 'other-project', 'private.txt'), 'secret-v2\n')
    await writeFile(join(chatWorkspace, 'note.txt'), 'chat note\n')
    await handleRecorderHook({ provider: 'pi', workspace: root, event: 'Stop', payload: { ...base, timestamp: '2026-11-30T11:01:32.000Z', assistant_response: 'done' } })

    const [record] = await listRecords(dataRoot)
    expect(record.diff.status).toBe('available')
    expect(record.diff.value).toHaveLength(1)
    expect(record.diff.value?.[0].files.map((file) => file.path)).toEqual([join(chatWorkspace, 'note.txt')])
    const diffJson = JSON.stringify(record.diff)
    expect(diffJson).not.toContain('.zshrc')
    expect(diffJson).not.toContain('private.txt')
    expect(diffJson).not.toContain('SECRET_TOKEN')
  })

  it('excludes outside-workspace host cwd and written files with count-only omission code and zero leaked paths', async () => {
    const outsideBase = await realpath(await mkdtemp(join(tmpdir(), 'scry-outside-repo-')))
    roots.push(outsideBase)
    const outsideRepo = join(outsideBase, 'external-secret-repo')
    await mkdir(outsideRepo, { recursive: true })
    initGitRepo(outsideRepo)
    const outsideFile = join(outsideRepo, 'tracked.txt')
    const outsideSecond = join(outsideRepo, 'second-secret.txt')

    const { root, dataRoot } = await createWorkspace({ maxDepth: 2 })
    initGitRepo(root)
    const escapeLink = join(root, 'escape-link')
    await symlink(outsideRepo, escapeLink)

    const base = { session_id: 'outside-write', turn_id: 't1', cwd: outsideRepo, timestamp: '2026-11-30T11:01:45.000Z' }
    await handleRecorderHook({ provider: 'claude', workspace: root, event: 'UserPromptSubmit', payload: { ...base, prompt: 'write outside' } })
    await handleRecorderHook({
      provider: 'claude',
      workspace: root,
      event: 'PreToolUse',
      payload: { ...base, timestamp: '2026-11-30T11:01:46.000Z', tool_name: 'Edit', tool_use_id: 'o1', tool_input: { file_path: outsideFile } }
    })
    await handleRecorderHook({
      provider: 'claude',
      workspace: root,
      event: 'PreToolUse',
      payload: { ...base, timestamp: '2026-11-30T11:01:47.000Z', tool_name: 'Write', tool_use_id: 'o2', tool_input: { file_path: join(escapeLink, 'second-secret.txt') } }
    })
    await writeFile(outsideFile, 'outside-modified\n')
    await writeFile(outsideSecond, 'outside-created\n')
    await writeFile(join(root, 'tracked.txt'), 'inside-modified\n')
    await handleRecorderHook({ provider: 'claude', workspace: root, event: 'Stop', payload: { ...base, timestamp: '2026-11-30T11:01:48.000Z', assistant_response: 'done' } })
    await recoverRecorder(root, {})

    const [record] = await listRecords(dataRoot)
    expect(record.diff.status).toBe('partial')
    expect(record.diff.omissionCodes).toBeUndefined()
    expect(record.diff.reasonCodes).toEqual(['outside_workspace_write'])
    expect(record.diff.omissionReason).toContain('2 file write(s) targeted paths outside the workspace root')
    expect(record.diff.value).toHaveLength(1)
    expect(record.diff.value?.[0]).toMatchObject({ status: 'captured', repoRoot: root })
    expect(record.diff.value?.[0].files.map((file) => file.path)).toEqual([join(root, 'tracked.txt')])
    const diffJson = JSON.stringify(record.diff)
    expect(diffJson).not.toContain('external-secret-repo')
    expect(diffJson).not.toContain('second-secret.txt')
    expect(diffJson).not.toContain(outsideBase)
    expect(validateAgentTurnRecord(record).ok).toBe(true)
  })

  it('discovers a deep Git repository 5 levels inside workspace from sync PreToolUse and captures its diff', async () => {
    const { root, dataRoot } = await createWorkspace({ maxDepth: 2 })
    const deepRepo = join(root, 'a', 'b', 'c', 'd', 'e', 'written-repo')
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

  it('degrades honestly when PreToolUse is replayed asynchronously from inbox after the file write already occurred', async () => {
    const { root, dataRoot } = await createWorkspace({ maxDepth: 2 })
    const deepRepo = join(root, 'a', 'b', 'c', 'inbox-repo')
    await mkdir(deepRepo, { recursive: true })
    initGitRepo(deepRepo)
    const targetFile = join(deepRepo, 'tracked.txt')
    const enablement = await recorderEnablement(root, {})
    expect(enablement.enabled).toBe(true)
    if (!enablement.enabled) return

    const base = { session_id: 'inbox-late-1', turn_id: 't1', cwd: root, timestamp: '2026-11-30T11:02:10.000Z' }
    await handleRecorderHook({ provider: 'claude', workspace: root, event: 'UserPromptSubmit', payload: { ...base, prompt: 'inbox write' } })
    await queueHook(enablement, {
      provider: 'claude',
      workspace: root,
      event: 'PreToolUse',
      payload: { ...base, timestamp: '2026-11-30T11:02:11.000Z', tool_name: 'Edit', tool_use_id: 'ib1', tool_input: { file_path: targetFile } }
    }, 'inbox-late-1', '2026-11-30T11:02:11.000Z')
    await writeFile(targetFile, 'written-before-inbox-replay\n')
    await queueHook(enablement, {
      provider: 'claude',
      workspace: root,
      event: 'Stop',
      payload: { ...base, timestamp: '2026-11-30T11:02:12.000Z', assistant_response: 'done' }
    }, 'inbox-late-1', '2026-11-30T11:02:12.000Z')
    await recoverRecorder(root, {})
    await recoverRecorder(root, {})

    const [singleWrite] = await listRecords(dataRoot)
    expect(singleWrite.diff.status).toBe('unavailable')
    expect(singleWrite.diff.omissionCodes).toContain('baseline_after_turn_start')
    expect(singleWrite.diff.value?.[0]).toMatchObject({ status: 'unavailable', reason: 'baseline_after_write', repoRoot: deepRepo })

    const { root: root2, dataRoot: dataRoot2 } = await createWorkspace({ maxDepth: 2 })
    const deepRepo2 = join(root2, 'a', 'b', 'c', 'inbox-repo-2')
    await mkdir(deepRepo2, { recursive: true })
    initGitRepo(deepRepo2)
    const targetFile2 = join(deepRepo2, 'tracked.txt')
    const enablement2 = await recorderEnablement(root2, {})
    expect(enablement2.enabled).toBe(true)
    if (!enablement2.enabled) return

    const base2 = { session_id: 'inbox-late-2', turn_id: 't1', cwd: root2, timestamp: '2026-11-30T11:02:20.000Z' }
    await handleRecorderHook({ provider: 'claude', workspace: root2, event: 'UserPromptSubmit', payload: { ...base2, prompt: 'inbox two writes' } })
    await queueHook(enablement2, {
      provider: 'claude',
      workspace: root2,
      event: 'PreToolUse',
      payload: { ...base2, timestamp: '2026-11-30T11:02:21.000Z', tool_name: 'Edit', tool_use_id: 'ib2', tool_input: { file_path: targetFile2 } }
    }, 'inbox-late-2', '2026-11-30T11:02:21.000Z')
    await writeFile(targetFile2, 'first-write-missed\n')
    await recoverRecorder(root2, {})
    await writeFile(targetFile2, 'second-write-after-replay\n')
    await handleRecorderHook({ provider: 'claude', workspace: root2, event: 'Stop', payload: { ...base2, timestamp: '2026-11-30T11:02:25.000Z', assistant_response: 'done' } })
    await recoverRecorder(root2, {})

    const [twoWrites] = await listRecords(dataRoot2)
    expect(twoWrites.diff.status).toBe('partial')
    expect(twoWrites.diff.omissionCodes).toContain('baseline_after_turn_start')
    expect(twoWrites.diff.value?.[0]).toMatchObject({ status: 'captured', repoRoot: deepRepo2 })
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
    expect(disabledEvidence.diff).toMatchObject({ status: 'unavailable', reasonCodes: ['diff_disabled'] })
    expect(disabledEvidence.diff.omissionCodes).toBeUndefined()

    const noSnapshotEvidence = aggregateTurnEvidence({ events: [], observable: { diff: true, tools: true, files: false } })
    expect(noSnapshotEvidence.diff).toMatchObject({ status: 'unavailable', reasonCodes: ['snapshot_not_captured'] })
    expect(noSnapshotEvidence.diff.omissionCodes).toBeUndefined()
    expect(noSnapshotEvidence.files).toEqual({ status: 'available', quality: 'exact', source: ['trace_events'], value: [] })

    const readOnlySearchEvidence = aggregateTurnEvidence({
      events: [
        { id: 'r1', ts: '2026-11-30T11:04:50.000Z', runId: 'r', kind: 'tool', stage: 'tool:Grep', tool: 'Grep', toolUseId: 'g1', input: { pattern: 'foo' } },
        { id: 'r2', ts: '2026-11-30T11:04:51.000Z', runId: 'r', kind: 'tool', stage: 'tool:Glob', tool: 'Glob', toolUseId: 'gl1', input: { pattern: '*.ts' } }
      ],
      observable: { diff: true, tools: true, files: false }
    })
    expect(readOnlySearchEvidence.tools.status).toBe('available')
    expect(readOnlySearchEvidence.files).toEqual({ status: 'available', quality: 'exact', source: ['trace_events'], value: [] })

    const readFileEvidence = aggregateTurnEvidence({
      events: [
        { id: 'rf1', ts: '2026-11-30T11:04:55.000Z', runId: 'r', kind: 'tool', stage: 'tool:Read', tool: 'Read', toolUseId: 'rd1', fileOp: 'read', filePath: '/ws/README.md', input: { file_path: '/ws/README.md' } }
      ],
      observable: { diff: true, tools: true, files: true }
    })
    expect(readFileEvidence.files).toMatchObject({ status: 'available', value: [{ path: '/ws/README.md', operation: 'read' }] })

    const bashEvidence = aggregateTurnEvidence({
      events: [{ id: 't1', ts: '2026-11-30T11:05:00.000Z', runId: 'r', kind: 'tool', stage: 'tool:Bash', tool: 'Bash', toolUseId: 'b1', input: { command: 'echo hi' } }],
      observable: { diff: true, tools: true, files: false }
    })
    expect(bashEvidence.tools.status).toBe('available')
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
      reasonCodes: ['discovery_depth_limited'],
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
    expect(forcedRecord.diff).toMatchObject({ status: 'unavailable', reasonCodes: ['forced_seal'] })
    expect(forcedRecord.diff.omissionCodes).toBeUndefined()
  })

  it('preserves 0.2.93 external repository capture in opt-in explicit session capture mode', async () => {
    const externalBase = await realpath(await mkdtemp(join(tmpdir(), 'scry-optin-ext-')))
    roots.push(externalBase)
    const externalRepo = join(externalBase, 'external-service')
    await mkdir(externalRepo, { recursive: true })
    initGitRepo(externalRepo)
    const externalFile = join(externalRepo, 'tracked.txt')

    const { root, dataRoot } = await createWorkspace({ maxDepth: 2, sessions: 'opt-in' })
    const sessionId = 'optin-ext-session'
    const transcript = join(root, 'optin-rollout.jsonl')
    const line = (timestamp: string, type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp, type, payload })
    const turn1Rows = [
      line('2026-11-30T11:10:00.000Z', 'session_meta', { id: sessionId, cwd: root }),
      line('2026-11-30T11:10:00.100Z', 'event_msg', { type: 'task_started', turn_id: 't1' }),
      line('2026-11-30T11:10:00.150Z', 'event_msg', { type: 'user_message', message: 'edit external repo' }),
      line('2026-11-30T11:10:02.000Z', 'event_msg', { type: 'task_complete', turn_id: 't1', last_agent_message: 'updated external repo' })
    ]
    await writeFile(transcript, turn1Rows.join('\n') + '\n')

    const context = {
      protocol: 'codelens.session-capture.v1' as const,
      captureId: 'optin-cap-1',
      sessionId,
      cwd: root,
      host: 'codex' as const,
      transcriptPath: transcript,
      openedAt: '2026-11-30T11:10:00.200Z',
      source: 'manual' as const,
      task: 'REQ-1'
    }
    const started = await startSessionCapture({
      workspace: root,
      provider: 'codex',
      sessionId,
      dataDir: dataRoot,
      context,
      cli: {},
      payload: {
        session_id: sessionId,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'codelens scry capture start --task REQ-1' },
        transcript_path: transcript,
        timestamp: '2026-11-30T11:10:00.200Z'
      },
      env: {}
    })
    expect(started.status).toBe('started')
    await applySessionCaptureHook({
      workspace: root,
      dataDir: dataRoot,
      provider: 'codex',
      sessionId,
      event: 'PreToolUse',
      context,
      payload: {
        session_id: sessionId,
        transcript_path: transcript,
        cwd: root,
        timestamp: '2026-11-30T11:10:01.000Z',
        tool_name: 'Edit',
        tool_use_id: 'ext-e1',
        tool_input: { file_path: externalFile }
      },
      deferDelivery: true,
      env: {}
    })
    await writeFile(externalFile, 'external-after-turn-1\n')
    await applySessionCaptureHook({
      workspace: root,
      dataDir: dataRoot,
      provider: 'codex',
      sessionId,
      event: 'Stop',
      context,
      payload: { session_id: sessionId, hook_event_name: 'Stop', transcript_path: transcript, cwd: root, timestamp: '2026-11-30T11:10:02.000Z' },
      deferDelivery: true,
      env: {}
    })

    const [turn1] = await listRecords(dataRoot)
    expect(turn1.diff.reasonCodes ?? []).not.toContain('outside_workspace_write')
    expect(turn1.diff.value).toContainEqual(expect.objectContaining({ status: 'captured', repoRoot: externalRepo }))
    expect(turn1.diff.value?.find(item => item.repoRoot === externalRepo)?.files.map(file => file.path)).toEqual([externalFile])

    const turn2Rows = [
      ...turn1Rows,
      line('2026-11-30T11:11:00.100Z', 'event_msg', { type: 'task_started', turn_id: 't2' }),
      line('2026-11-30T11:11:00.150Z', 'event_msg', { type: 'user_message', message: 'second edit external repo' }),
      line('2026-11-30T11:11:02.000Z', 'event_msg', { type: 'task_complete', turn_id: 't2', last_agent_message: 'done 2' })
    ]
    await writeFile(transcript, turn2Rows.join('\n') + '\n')
    await applySessionCaptureHook({
      workspace: root,
      dataDir: dataRoot,
      provider: 'codex',
      sessionId,
      event: 'UserPromptSubmit',
      context,
      payload: { session_id: sessionId, turn_id: 't2', transcript_path: transcript, cwd: root, prompt: 'second edit external repo', timestamp: '2026-11-30T11:11:00.150Z' },
      deferDelivery: true,
      env: {}
    })
    await writeFile(externalFile, 'external-after-turn-2\n')
    await applySessionCaptureHook({
      workspace: root,
      dataDir: dataRoot,
      provider: 'codex',
      sessionId,
      event: 'Stop',
      context,
      payload: { session_id: sessionId, turn_id: 't2', hook_event_name: 'Stop', transcript_path: transcript, cwd: root, timestamp: '2026-11-30T11:11:02.000Z' },
      deferDelivery: true,
      env: {}
    })

    const records = await listRecords(dataRoot)
    expect(records).toHaveLength(2)
    expect(records[1].diff.status).toBe('available')
    expect(records[1].diff.omissionCodes).toBeUndefined()
    expect(records[1].diff.reasonCodes).toBeUndefined()
    expect(records[1].diff.value?.find(item => item.repoRoot === externalRepo)?.files.map(file => file.path)).toEqual([externalFile])
    expect(validateAgentTurnRecord(records[1]).ok).toBe(true)
  })

  it('does not count writes through a workspace symlink to a mounted external repository as outside_workspace_write', async () => {
    const externalBase = await realpath(await mkdtemp(join(tmpdir(), 'scry-mounted-ext-')))
    roots.push(externalBase)
    const mountedRepo = join(externalBase, 'mounted-repo')
    await mkdir(mountedRepo, { recursive: true })
    initGitRepo(mountedRepo)

    const { root, dataRoot } = await createWorkspace({ maxDepth: 2 })
    await mkdir(join(root, 'repos'), { recursive: true })
    const mountLink = join(root, 'repos', 'mounted-repo')
    await symlink(mountedRepo, mountLink)
    const sessionId = 'mounted-symlink-session'
    const transcript = join(root, 'mounted-rollout.jsonl')
    const line = (timestamp: string, type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp, type, payload })
    await writeFile(transcript, [
      line('2026-11-30T11:12:00.000Z', 'session_meta', { id: sessionId, cwd: root }),
      line('2026-11-30T11:12:00.100Z', 'event_msg', { type: 'task_started', turn_id: 't1' }),
      line('2026-11-30T11:12:00.150Z', 'event_msg', { type: 'user_message', message: 'edit mounted repo' }),
      line('2026-11-30T11:12:02.000Z', 'event_msg', { type: 'task_complete', turn_id: 't1', last_agent_message: 'done' })
    ].join('\n') + '\n')

    const context = {
      protocol: 'codelens.session-capture.v1' as const,
      captureId: 'mounted-cap-1',
      sessionId,
      cwd: root,
      host: 'codex' as const,
      transcriptPath: transcript,
      openedAt: '2026-11-30T11:12:00.200Z',
      source: 'manual' as const,
      task: 'REQ-2'
    }
    const started = await startSessionCapture({
      workspace: root,
      provider: 'codex',
      sessionId,
      dataDir: dataRoot,
      context,
      cli: {},
      payload: {
        session_id: sessionId,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'codelens scry capture start --task REQ-2' },
        transcript_path: transcript,
        timestamp: '2026-11-30T11:12:00.200Z'
      },
      env: {}
    })
    expect(started.status).toBe('started')
    await applySessionCaptureHook({
      workspace: root,
      dataDir: dataRoot,
      provider: 'codex',
      sessionId,
      event: 'PreToolUse',
      context,
      payload: {
        session_id: sessionId,
        transcript_path: transcript,
        cwd: root,
        timestamp: '2026-11-30T11:12:01.000Z',
        tool_name: 'Edit',
        tool_use_id: 'mount-e1',
        tool_input: { file_path: join(mountLink, 'tracked.txt') }
      },
      deferDelivery: true,
      env: {}
    })
    await writeFile(join(mountLink, 'tracked.txt'), 'mounted-after\n')
    await applySessionCaptureHook({
      workspace: root,
      dataDir: dataRoot,
      provider: 'codex',
      sessionId,
      event: 'Stop',
      context,
      payload: { session_id: sessionId, hook_event_name: 'Stop', transcript_path: transcript, cwd: root, timestamp: '2026-11-30T11:12:02.000Z' },
      deferDelivery: true,
      env: {}
    })

    const [record] = await listRecords(dataRoot)
    expect(record.diff.reasonCodes ?? []).not.toContain('outside_workspace_write')
    expect(record.diff.value).toHaveLength(1)
    expect(record.diff.value?.[0]).toMatchObject({ status: 'captured', repoRoot: mountedRepo })
    expect(record.diff.value?.[0].files.map(file => file.path)).toEqual([join(mountedRepo, 'tracked.txt')])
    expect(validateAgentTurnRecord(record).ok).toBe(true)
  })

  it('combines batched multi-repo baselines, changed-only location sampling, and deep written-repo discovery', async () => {
    const { root, dataRoot } = await createWorkspace({ maxDepth: 2 })
    const topRepos: string[] = []
    for (let i = 0; i < 10; i++) {
      const repoDir = join(root, `repo-${String(i).padStart(2, '0')}`)
      await mkdir(repoDir, { recursive: true })
      initGitRepo(repoDir, 'tracked.txt', `seed-${i}\n`, `git@example.invalid:group/repo-${i}.git`)
      topRepos.push(repoDir)
    }
    const deepRepo = join(root, 'nested', 'a', 'b', 'deep-repo')
    await mkdir(deepRepo, { recursive: true })
    initGitRepo(deepRepo, 'tracked.txt', 'deep-seed\n', 'git@example.invalid:group/deep-repo.git')

    const sessionId = 'combined-230-231-233'
    await handleRecorderHook({
      workspace: root,
      provider: 'codex',
      event: 'UserPromptSubmit',
      payload: { session_id: sessionId, turn_id: 't-combined', prompt: 'edit top and deep repos', cwd: root, timestamp: '2026-12-01T00:00:00.000Z' },
      deferDelivery: true,
      env: {}
    })
    await handleRecorderHook({
      workspace: root,
      provider: 'codex',
      event: 'PreToolUse',
      payload: {
        session_id: sessionId,
        turn_id: 't-combined',
        cwd: root,
        timestamp: '2026-12-01T00:00:01.000Z',
        tool_name: 'Edit',
        tool_use_id: 'deep-e1',
        tool_input: { file_path: join(deepRepo, 'tracked.txt') }
      },
      deferDelivery: true,
      env: {}
    })
    await writeFile(join(topRepos[0], 'tracked.txt'), 'top-0-edited\n')
    await writeFile(join(deepRepo, 'tracked.txt'), 'deep-edited\n')
    await handleRecorderHook({
      workspace: root,
      provider: 'codex',
      event: 'Stop',
      payload: { session_id: sessionId, turn_id: 't-combined', cwd: root, timestamp: '2026-12-01T00:00:02.000Z' },
      deferDelivery: true,
      env: {}
    })

    const [record] = await listRecords(dataRoot)
    expect(record.diff.status).toBe('available')
    expect(record.diff.omissionCodes).toBeUndefined()
    expect(record.diff.reasonCodes).toBeUndefined()
    expect(record.diff.value).toHaveLength(11)

    const top0 = record.diff.value?.find(item => item.repoRoot === topRepos[0])
    const deep = record.diff.value?.find(item => item.repoRoot === deepRepo)
    expect(top0?.files.map(file => file.path)).toEqual([join(topRepos[0], 'tracked.txt')])
    expect(top0?.repositoryLocation).toMatchObject({
      branchStatus: 'observed',
      commitStatus: 'observed',
      remoteStatus: 'observed',
      remote: 'example.invalid/group/repo-0'
    })
    expect(deep?.files.map(file => file.path)).toEqual([join(deepRepo, 'tracked.txt')])
    expect(deep?.repositoryLocation).toMatchObject({
      branchStatus: 'observed',
      commitStatus: 'observed',
      remoteStatus: 'observed',
      remote: 'example.invalid/group/deep-repo'
    })

    for (const unchangedRoot of topRepos.slice(1)) {
      const snap = record.diff.value?.find(item => item.repoRoot === unchangedRoot)
      expect(snap?.files).toEqual([])
      expect(snap?.repositoryLocation).toEqual(NOT_SAMPLED_REPOSITORY_LOCATION)
    }
    expect(validateAgentTurnRecord(record).ok).toBe(true)
  }, 30_000)

  it('keeps partial diff, changed-repo location, and initialization_interrupted omissionCode when stop fences batched baseline init', async () => {
    const { root, dataRoot } = await createWorkspace({ maxDepth: 2 })
    const topRepos: string[] = []
    for (let i = 0; i < 10; i++) {
      const repoDir = join(root, `repo-${String(i).padStart(2, '0')}`)
      await mkdir(repoDir, { recursive: true })
      initGitRepo(repoDir, 'tracked.txt', `seed-${i}\n`, `git@example.invalid:group/repo-${i}.git`)
      topRepos.push(repoDir)
    }
    const sessionId = 'combined-stop-fenced'
    const transcript = join(root, 'fenced-rollout.jsonl')
    const line = (timestamp: string, type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp, type, payload })
    await writeFile(transcript, [
      line('2026-12-01T00:10:00.000Z', 'session_meta', { id: sessionId, cwd: root }),
      line('2026-12-01T00:10:00.100Z', 'event_msg', { type: 'task_started', turn_id: 't-fenced' }),
      line('2026-12-01T00:10:00.150Z', 'event_msg', { type: 'user_message', message: 'stop during batched init' }),
      line('2026-12-01T00:10:02.000Z', 'event_msg', { type: 'task_complete', turn_id: 't-fenced', last_agent_message: 'done' })
    ].join('\n') + '\n')

    const context = {
      protocol: 'codelens.session-capture.v1' as const,
      captureId: 'fenced-cap-1',
      sessionId,
      cwd: root,
      host: 'codex' as const,
      transcriptPath: transcript,
      openedAt: '2026-12-01T00:10:00.200Z',
      source: 'manual' as const,
      task: 'REQ-3'
    }
    const realBegin = git.beginGitTurnDiff
    let releaseFirstBatch!: () => void
    let reachedEight!: () => void
    const firstBatch = new Promise<void>(resolve => { releaseFirstBatch = resolve })
    const eightStarted = new Promise<void>(resolve => { reachedEight = resolve })
    let calls = 0
    vi.spyOn(git, 'beginGitTurnDiff').mockImplementation(async (...args) => {
      calls++
      const capture = await realBegin(...args)
      if (calls === 8) reachedEight()
      if (calls <= 8) await firstBatch
      return capture
    })

    const starting = startSessionCapture({
      workspace: root,
      provider: 'codex',
      sessionId,
      dataDir: dataRoot,
      context,
      cli: {},
      payload: {
        session_id: sessionId,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'codelens scry capture start --task REQ-3' },
        transcript_path: transcript,
        timestamp: '2026-12-01T00:10:00.200Z'
      },
      env: {}
    })
    await eightStarted
    const inbox = join(recorderSessionRoot(dataRoot, 'codex', sessionId), 'inbox')
    await mkdir(inbox, { recursive: true })
    await writeFile(join(inbox, '999999999999999-000000001-stop.json'), JSON.stringify({
      schemaVersion: 1,
      kind: 'capture',
      provider: 'codex',
      sessionId,
      action: 'stop',
      context,
      payload: { session_id: sessionId, transcript_path: transcript, cwd: root },
      event: 'Stop',
      arrivedAt: '2026-12-01T00:10:01.000Z'
    }))
    releaseFirstBatch()
    await starting
    vi.restoreAllMocks()

    await writeFile(join(topRepos[0], 'tracked.txt'), 'batch-1-edited\n')
    await applySessionCaptureHook({
      workspace: root,
      dataDir: dataRoot,
      provider: 'codex',
      sessionId,
      event: 'Stop',
      context,
      payload: { session_id: sessionId, hook_event_name: 'Stop', transcript_path: transcript, cwd: root, timestamp: '2026-12-01T00:10:02.000Z' },
      deferDelivery: true,
      env: {}
    })

    const [record] = await listRecords(dataRoot)
    expect(record.diff.status).toBe('partial')
    expect(record.diff.reasonCodes).toContain('initialization_interrupted')
    expect(record.diff.reasonCodes).toContain('snapshot_unavailable')
    expect(record.diff.omissionCodes).toEqual(['snapshot_unavailable'])
    expect(record.diff.value).toHaveLength(10)

    const top0 = record.diff.value?.find(item => item.repoRoot === topRepos[0])
    expect(top0?.status).toBe('captured')
    expect(top0?.files.map(file => file.path)).toEqual([join(topRepos[0], 'tracked.txt')])
    expect(top0?.repositoryLocation).toMatchObject({
      branchStatus: 'observed',
      commitStatus: 'observed',
      remoteStatus: 'observed',
      remote: 'example.invalid/group/repo-0'
    })
    const unchangedBatch1 = record.diff.value?.filter(item => item.status === 'captured' && item.files.length === 0) ?? []
    expect(unchangedBatch1).toHaveLength(7)
    for (const snap of unchangedBatch1) {
      expect(snap.repositoryLocation).toEqual(NOT_SAMPLED_REPOSITORY_LOCATION)
    }
    const unstarted = record.diff.value?.filter(item => item.status === 'unavailable' && item.reason === 'no_baseline') ?? []
    expect(unstarted).toHaveLength(2)
    expect(validateAgentTurnRecord(record).ok).toBe(true)
  }, 30_000)
})
