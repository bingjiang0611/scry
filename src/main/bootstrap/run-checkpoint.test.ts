import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLiveRunState } from './run-live-state'
import { recoverTraceTurnProgress } from '../trace-turn-progress'
import { readTraceArchiveAsync, upsertTraceArchiveTurnAsync } from '../transcript-archive'
import { mergeSessionTurns } from '../session-history'
import { SessionDiffBaselineRegistry } from '../session-diff'
import { configureStorage } from '../storage-paths'
import { createAppSessionStore } from '../app-store'

const LIVE_POLICY = {
  toolOutput: 'full' as const,
  toolContentFieldBytes: 8 * 1024,
  toolContentTurnBytes: 128 * 1024
}

const roots: string[] = []
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('R1 live running turn checkpoint and daemon restart recovery', () => {
  it('persists a running checkpoint so daemon restart recovers the interrupted turn and keeps it visible before a later settled turn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scry-r1-checkpoint-'))
    roots.push(dir)
    configureStorage({ userDataDir: dir })
    const cwd = join(dir, 'repo')
    const store = createAppSessionStore(dir)

    const live = await createLiveRunState({
      options: { runId: 'remote-run-r1-1' },
      providerId: 'codex',
      runtimeProvider: 'codex_cli',
      request: {
        prompt: 'R1测试：从 1 数到 1200',
        cwd,
        providerId: 'codex',
        agentId: 'codex',
        backend: 'local',
        permissionMode: 'default',
        attachments: []
      },
      cwd,
      catalogCwd: cwd,
      contextKey: `codex\0\0${cwd}`,
      codexHookTrust: [],
      openCodePluginTrust: undefined,
      homeDir: dir,
      createRunId: () => 'remote-run-r1-1',
      llmNetworkConfiguration: { read: async () => undefined },
      sessionDiffBaselines: new SessionDiffBaselineRegistry(),
      appSessionStore: () => store,
      recordingBlockedSessions: new Map(),
      renderer: { send: vi.fn(), isFocused: () => true },
      publishTrace: vi.fn(),
      rendererCanReceive: () => true,
      mainEventId: (prefix, runId) => `${prefix}-${runId}`,
      LIVE_TOOL_CONTENT_POLICY: LIVE_POLICY,
      recordingRecoveryHint: 'hint',
      userDataDir: dir,
      scopedSessionKey: (id) => `codex\0\0${cwd}\0${id}`,
      isRemoteRun: true,
      deleteRunAttachments: vi.fn(),
      sessionBaselineKey: (context, id) => `${context}:${id}`
    })

    // Arm after dispatch (mirrors run-execution after startRunProviderAndRegister succeeds),
    // then simulate Codex naming its native session and streaming partial output before SIGKILL.
    live.armCheckpoint(live.observedSessionId)
    live.observedSessionId = 'native-codex-r1'
    live.emit({
      id: 'text-1',
      runId: 'remote-run-r1-1',
      ts: new Date().toISOString(),
      kind: 'model',
      stage: 'text_delta',
      text: '1\n2\n796'
    })

    // Allow the throttled/immediate checkpoint write to hit disk, then simulate SIGKILL
    // (no persistTerminalProgress / archiveTraceTurn called).
    await new Promise((resolve) => setTimeout(resolve, 120))
    await (live as { stopCheckpoint?: () => Promise<void> }).stopCheckpoint?.()

    // Simulate restarted daemon startup recovery.
    const recovery = await recoverTraceTurnProgress(dir, { isLiveManagedRun: () => false })
    expect(recovery).toEqual({ recovered: 1, pending: 0, errors: [] })

    // Append a later settled turn in the same session (like "R1恢复正常").
    expect(await upsertTraceArchiveTurnAsync({
      cwd,
      sessionId: 'native-codex-r1',
      providerId: 'codex',
      runtimeProvider: 'codex_cli',
      userDataDir: dir,
      turn: {
        runId: 'remote-run-r1-2',
        userText: 'daemon 已重启。请只回复「R1恢复正常」',
        items: [{
          id: 'text-2',
          runId: 'remote-run-r1-2',
          ts: new Date().toISOString(),
          kind: 'model',
          stage: 'text',
          text: 'R1恢复正常'
        }],
        done: true,
        status: 'completed',
        ts: Date.now() + 1000
      }
    })).toBe(true)

    const archive = await readTraceArchiveAsync({ cwd, sessionId: 'native-codex-r1', providerId: 'codex', userDataDir: dir })
    const turns = mergeSessionTurns([], archive, { userDataDir: dir })
    expect(turns.map((turn) => turn.runId)).toEqual(['remote-run-r1-1', 'remote-run-r1-2'])
    expect(turns[0]).toMatchObject({
      runId: 'remote-run-r1-1',
      done: true,
      error: expect.stringContaining('主机退出前未记录运行终态'),
      errorHint: expect.stringContaining('本轮已中断，不代表任务完成。')
    })
    expect(turns[0]!.items.some((item) => item.text?.includes('796'))).toBe(true)
    expect(turns[1]).toMatchObject({ runId: 'remote-run-r1-2', done: true })
  })

  it('stops writing checkpoints after settlement so late events never resurrect a running progress file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scry-r1-checkpoint-neg-'))
    roots.push(dir)
    configureStorage({ userDataDir: dir })
    const cwd = join(dir, 'repo')
    const store = createAppSessionStore(dir)

    const live = await createLiveRunState({
      options: { runId: 'remote-run-r1-neg' },
      providerId: 'codex',
      runtimeProvider: 'codex_cli',
      request: {
        prompt: 'settled turn',
        cwd,
        providerId: 'codex',
        agentId: 'codex',
        backend: 'local',
        permissionMode: 'default',
        attachments: []
      },
      cwd,
      catalogCwd: cwd,
      contextKey: `codex\0\0${cwd}`,
      codexHookTrust: [],
      openCodePluginTrust: undefined,
      homeDir: dir,
      createRunId: () => 'remote-run-r1-neg',
      llmNetworkConfiguration: { read: async () => undefined },
      sessionDiffBaselines: new SessionDiffBaselineRegistry(),
      appSessionStore: () => store,
      recordingBlockedSessions: new Map(),
      renderer: { send: vi.fn(), isFocused: () => true },
      publishTrace: vi.fn(),
      rendererCanReceive: () => true,
      mainEventId: (prefix, runId) => `${prefix}-${runId}`,
      LIVE_TOOL_CONTENT_POLICY: LIVE_POLICY,
      recordingRecoveryHint: 'hint',
      userDataDir: dir,
      scopedSessionKey: (id) => `codex\0\0${cwd}\0${id}`,
      isRemoteRun: true,
      deleteRunAttachments: vi.fn(),
      sessionBaselineKey: (context, id) => `${context}:${id}`
    })

    await live.ingestion.idle()
    live.observedSessionId = 'native-settled'
    live.emit({
      id: 'late-1',
      runId: 'remote-run-r1-neg',
      ts: new Date().toISOString(),
      kind: 'model',
      stage: 'text_delta',
      text: 'late'
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(await recoverTraceTurnProgress(dir, { isLiveManagedRun: () => false })).toEqual({ recovered: 0, pending: 0, errors: [] })
  })

  it('does not write a running checkpoint before dispatch is armed, and clears on session change or !allowCanonicalCommit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scry-r1-checkpoint-guard-'))
    roots.push(dir)
    configureStorage({ userDataDir: dir })
    const cwd = join(dir, 'repo')
    const store = createAppSessionStore(dir)

    const live = await createLiveRunState({
      options: { runId: 'remote-run-r1-guard' },
      providerId: 'codex',
      runtimeProvider: 'codex_cli',
      request: {
        prompt: 'pre-dispatch check',
        cwd,
        providerId: 'codex',
        agentId: 'codex',
        backend: 'local',
        permissionMode: 'default',
        attachments: []
      },
      resume: 'resumed-session-1',
      cwd,
      catalogCwd: cwd,
      contextKey: `codex\0\0${cwd}`,
      codexHookTrust: [],
      openCodePluginTrust: undefined,
      homeDir: dir,
      createRunId: () => 'remote-run-r1-guard',
      llmNetworkConfiguration: { read: async () => undefined },
      sessionDiffBaselines: new SessionDiffBaselineRegistry(),
      appSessionStore: () => store,
      recordingBlockedSessions: new Map(),
      renderer: { send: vi.fn(), isFocused: () => true },
      publishTrace: vi.fn(),
      rendererCanReceive: () => true,
      mainEventId: (prefix, runId) => `${prefix}-${runId}`,
      LIVE_TOOL_CONTENT_POLICY: LIVE_POLICY,
      recordingRecoveryHint: 'hint',
      userDataDir: dir,
      scopedSessionKey: (id) => `codex\0\0${cwd}\0${id}`,
      isRemoteRun: true,
      deleteRunAttachments: vi.fn(),
      sessionBaselineKey: (context, id) => `${context}:${id}`
    })

    // Unarmed resumed run must not create a ghost running checkpoint on pre-dispatch errors.
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(await recoverTraceTurnProgress(dir, { isLiveManagedRun: () => false })).toEqual({ recovered: 0, pending: 0, errors: [] })

    // Once armed and written under resumed-session-1, clearCheckpoint removes it (e.g. !allowCanonicalCommit or fork).
    live.armCheckpoint(live.observedSessionId)
    await new Promise((resolve) => setTimeout(resolve, 60))
    await live.clearCheckpoint()
    expect(await recoverTraceTurnProgress(dir, { isLiveManagedRun: () => false })).toEqual({ recovered: 0, pending: 0, errors: [] })
  })
})
