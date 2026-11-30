import { execFileSync } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { available } from '../../shared/turn-record'
import { readJson, writeJsonAtomic } from './io'
import { applyCaptureBaselineCaveat } from './record-capture-metadata'
import { queueCaptureCommand } from './recorder-hook-queue'
import { handleRecorderHook, recoverRecorder } from './recorder'
import { recorderOpenPath, recorderSessionRoot, type RecorderOpenTurnState } from './runtime-state'
import { applySessionCaptureHook, startSessionCapture } from './session-capture'
import type { SessionCaptureContext } from './session-capture-contract'
import { listRecords } from './store'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function gitWorkspace(prefix = 'scry-first-baseline-'): Promise<{ root: string; dataRoot: string; transcriptDir: string }> {
  const outer = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  roots.push(outer)
  const root = join(outer, 'repo')
  const transcriptDir = join(outer, 'transcripts')
  await mkdir(root, { recursive: true })
  await mkdir(transcriptDir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root, stdio: 'ignore' })
  await writeFile(join(root, 'README.md'), 'initial\n')
  execFileSync('git', ['add', 'README.md'], { cwd: root, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' })
  const dataRoot = join(root, '.scry')
  await mkdir(dataRoot, { recursive: true })
  await writeFile(join(root, 'scry.config.json'), `${JSON.stringify({
    schemaVersion: 1,
    workspaceId: '00000000-0000-4000-8000-000000000301',
    turnRecorder: { enabled: true, dataDir: '.scry', capture: { diff: true } }
  })}\n`)
  return { root, dataRoot, transcriptDir }
}

function captureContext(args: {
  root: string
  host: 'qoder' | 'codex'
  sessionId: string
  transcriptPath: string
  openedAt: string
}): SessionCaptureContext {
  return {
    protocol: 'codelens.session-capture.v1',
    captureId: `cap-${args.sessionId}`,
    sessionId: args.sessionId,
    cwd: args.root,
    host: args.host,
    transcriptPath: args.transcriptPath,
    openedAt: args.openedAt,
    source: 'always-dir',
    task: null
  }
}

describe('first-turn partial diff evidence rule', () => {
  it('marks synchronous first-turn Qoder capture available when baseline finishes before the first host-timestamped tool call', async () => {
    const { root, dataRoot, transcriptDir } = await gitWorkspace()
    const sessionId = 'qoder-sync-first'
    const transcriptPath = join(transcriptDir, 'qoder-sync.jsonl')
    const startAt = new Date().toISOString()

    await startSessionCapture({
      workspace: root,
      provider: 'qoder',
      sessionId,
      dataDir: dataRoot,
      context: captureContext({ root, host: 'qoder', sessionId, transcriptPath, openedAt: startAt }),
      payload: {
        session_id: sessionId,
        request_set_id: 'req-sync-1',
        prompt: 'edit readme',
        transcript_path: transcriptPath,
        hook_event_name: 'UserPromptSubmit',
        timestamp: startAt
      },
      cli: {}
    })

    const openPath = recorderOpenPath(recorderSessionRoot(dataRoot, 'qoder', sessionId))
    const opened = await readJson<RecorderOpenTurnState>(openPath)
    expect(opened?.openingEvent).toBe('UserPromptSubmit')
    expect(opened?.captures.every(item => typeof item.capture.baselineCompletedAt === 'string')).toBe(true)

    const baselineDoneMs = Math.max(...opened!.captures.map(item => Date.parse(item.capture.baselineCompletedAt!)))
    const toolAt = new Date(baselineDoneMs + 500).toISOString()
    const doneAt = new Date(baselineDoneMs + 1_000).toISOString()
    await writeFile(join(root, 'README.md'), 'updated\n')
    await writeFile(transcriptPath, `${[
      JSON.stringify({
        type: 'user',
        timestamp: startAt,
        promptId: 'p-1',
        requestSetId: 'req-sync-1',
        message: { role: 'user', content: 'edit readme' }
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: toolAt,
        promptId: 'p-1',
        message: {
          role: 'assistant',
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'tu-1', name: 'Edit', input: { file_path: join(root, 'README.md') } }]
        }
      }),
      JSON.stringify({
        type: 'user',
        timestamp: new Date(baselineDoneMs + 700).toISOString(),
        promptId: 'p-1',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok' }] }
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: doneAt,
        promptId: 'p-1',
        message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] }
      })
    ].join('\n')}\n`)

    await applySessionCaptureHook({
      workspace: root,
      provider: 'qoder',
      event: 'Stop',
      sessionId,
      dataDir: dataRoot,
      payload: {
        session_id: sessionId,
        parent_request_set_id: 'req-sync-1',
        transcript_path: transcriptPath,
        timestamp: doneAt
      }
    })
    await recoverRecorder(root)

    const [record] = await listRecords(dataRoot)
    expect(record?.diff.status).toBe('available')
    expect(record?.diff.omissionCodes).toBeUndefined()
    expect(record?.diff.value?.[0]?.files.length).toBe(1)
  }, 30_000)

  it('clears baseline_after_turn_start on queued inbox replay when all four conditions hold (Codex)', async () => {
    const { root, dataRoot, transcriptDir } = await gitWorkspace()
    const sessionId = 'codex-queued-first'
    const transcriptPath = join(transcriptDir, 'rollout.jsonl')
    const startAt = new Date(Date.now() - 2_000).toISOString()
    await writeFile(transcriptPath, `${[
      { timestamp: startAt, type: 'session_meta', payload: { id: sessionId, cwd: root } },
      { timestamp: startAt, type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
      { timestamp: startAt, type: 'event_msg', payload: { type: 'user_message', message: 'update file' } }
    ].map(row => JSON.stringify(row)).join('\n')}\n`)

    const enablement = {
      enabled: true as const,
      workspaceRoot: root,
      dataRoot,
      configPath: join(root, 'scry.config.json'),
      config: {
        schemaVersion: 1 as const,
        workspaceId: '00000000-0000-4000-8000-000000000301',
        turnRecorder: { enabled: true, dataDir: '.scry', capture: { diff: true } },
        capture: { diff: true, prompt: true, assistant: true, hooks: true, sessions: 'all' as const }
      }
    }
    await queueCaptureCommand(enablement as never, {
      provider: 'codex',
      sessionId,
      action: 'start',
      context: captureContext({ root, host: 'codex', sessionId, transcriptPath, openedAt: startAt }),
      payload: {
        session_id: sessionId,
        turn_id: 'turn-1',
        transcript_path: transcriptPath,
        hook_event_name: 'UserPromptSubmit',
        timestamp: startAt
      },
      event: 'UserPromptSubmit',
      arrivedAt: startAt
    })
    await recoverRecorder(root)

    const openPath = recorderOpenPath(recorderSessionRoot(dataRoot, 'codex', sessionId))
    const opened = await readJson<RecorderOpenTurnState>(openPath)
    expect(opened?.openingEvent).toBe('UserPromptSubmit')
    expect(opened?.capture?.baselineAt).toBeTruthy()
    const baselineDoneMs = Math.max(...opened!.captures.map(item => Date.parse(item.capture.baselineCompletedAt!)))

    const toolAt = new Date(baselineDoneMs + 500).toISOString()
    const endAt = new Date(baselineDoneMs + 1_000).toISOString()
    await writeFile(join(root, 'README.md'), 'codex updated\n')
    await appendFile(transcriptPath, `${[
      {
        timestamp: toolAt,
        type: 'response_item',
        payload: { type: 'custom_tool_call', call_id: 'c1', name: 'exec', input: 'echo ok' }
      },
      {
        timestamp: new Date(baselineDoneMs + 700).toISOString(),
        type: 'response_item',
        payload: { type: 'custom_tool_call_output', call_id: 'c1', output: 'ok' }
      },
      {
        timestamp: endAt,
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'done' }
      }
    ].map(row => JSON.stringify(row)).join('\n')}\n`)

    await applySessionCaptureHook({
      workspace: root,
      provider: 'codex',
      event: 'Stop',
      sessionId,
      dataDir: dataRoot,
      payload: { session_id: sessionId, turn_id: 'turn-1', transcript_path: transcriptPath, timestamp: endAt }
    })
    await recoverRecorder(root)

    const [record] = await listRecords(dataRoot)
    expect(record?.diff.status).toBe('available')
    expect(record?.diff.omissionCodes).toBeUndefined()
    expect(record?.diff.value?.[0]?.files.length).toBe(1)
  }, 30_000)

  it('keeps partial when baseline finishes after the first tool call, on non-first turns, on CaptureStart, on missing tool timestamp, or on incomplete transcript', async () => {
    const runNegative = async (mode: 'late_baseline' | 'second_turn' | 'capture_start' | 'missing_tool_ts' | 'incomplete_transcript' | 'missing_baseline_completed_at') => {
      const { root, dataRoot, transcriptDir } = await gitWorkspace(`scry-neg-${mode}-`)
      const sessionId = `session-${mode}`
      const transcriptPath = join(transcriptDir, 'rollout.jsonl')
      const baseMs = Date.now() - 5_000
      const startAt = new Date(baseMs).toISOString()

      const rows: Array<Record<string, unknown>> = [
        { timestamp: new Date(baseMs - 10_000).toISOString(), type: 'session_meta', payload: { id: sessionId, cwd: root } }
      ]
      if (mode === 'second_turn') {
        rows.push(
          { timestamp: new Date(baseMs - 8_000).toISOString(), type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-0' } },
          { timestamp: new Date(baseMs - 8_000).toISOString(), type: 'event_msg', payload: { type: 'user_message', message: 'earlier turn' } },
          { timestamp: new Date(baseMs - 6_000).toISOString(), type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-0', last_agent_message: 'earlier done' } }
        )
      }
      rows.push(
        { timestamp: startAt, type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
        { timestamp: startAt, type: 'event_msg', payload: { type: 'user_message', message: 'target turn' } }
      )
      await writeFile(transcriptPath, `${rows.map(row => JSON.stringify(row)).join('\n')}\n`)

      await startSessionCapture({
        workspace: root,
        provider: 'codex',
        sessionId,
        dataDir: dataRoot,
        context: captureContext({ root, host: 'codex', sessionId, transcriptPath, openedAt: startAt }),
        payload: {
          session_id: sessionId,
          turn_id: 'turn-1',
          transcript_path: transcriptPath,
          ...(mode === 'capture_start' ? {} : { hook_event_name: 'UserPromptSubmit' }),
          timestamp: startAt
        },
        cli: {}
      })

      const openPath = recorderOpenPath(recorderSessionRoot(dataRoot, 'codex', sessionId))
      const opened = (await readJson<RecorderOpenTurnState>(openPath))!
      const baselineDoneMs = Math.max(...opened.captures.map(item => Date.parse(item.capture.baselineCompletedAt!)))
      if (mode === 'missing_baseline_completed_at') {
        for (const item of opened.captures) delete item.capture.baselineCompletedAt
        await writeJsonAtomic(openPath, opened)
      }

      const toolMs = mode === 'late_baseline' ? baselineDoneMs - 500 : baselineDoneMs + 500
      const toolRow: Record<string, unknown> = {
        ...(mode === 'missing_tool_ts' ? {} : { timestamp: new Date(toolMs).toISOString() }),
        type: 'response_item',
        payload: { type: 'custom_tool_call', call_id: 'c1', name: 'exec', input: 'echo x' }
      }
      const endAt = new Date(baselineDoneMs + 1_000).toISOString()
      await writeFile(join(root, 'README.md'), `changed-${mode}\n`)
      const tailRows: Array<Record<string, unknown>> = [
        toolRow,
        {
          timestamp: new Date(baselineDoneMs + 700).toISOString(),
          type: 'response_item',
          payload: { type: 'custom_tool_call_output', call_id: 'c1', output: 'ok' }
        }
      ]
      if (mode === 'incomplete_transcript') {
        tailRows.push({
          timestamp: new Date(baselineDoneMs + 800).toISOString(),
          type: 'response_item',
          payload: { type: 'custom_tool_call', call_id: 'c-agent', name: 'spawn_agent', input: '{}' }
        })
        tailRows.push({
          timestamp: new Date(baselineDoneMs + 850).toISOString(),
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            thread_id: sessionId,
            turn_id: 'turn-1',
            item: { type: 'SubAgentActivity', id: 'c-agent', agent_thread_id: 'missing-child-thread', kind: 'started' }
          }
        })
      }
      tailRows.push({
        timestamp: endAt,
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'done' }
      })
      await appendFile(transcriptPath, `${tailRows.map(row => JSON.stringify(row)).join('\n')}\n`)

      await applySessionCaptureHook({
        workspace: root,
        provider: 'codex',
        event: 'Stop',
        sessionId,
        dataDir: dataRoot,
        payload: { session_id: sessionId, turn_id: 'turn-1', transcript_path: transcriptPath, timestamp: endAt }
      })
      await recoverRecorder(root)

      const [record] = await listRecords(dataRoot)
      expect(record?.diff.status).toBe('partial')
      if (mode !== 'incomplete_transcript') {
        expect(record?.diff.omissionCodes).toContain('baseline_after_turn_start')
      }
    }

    await runNegative('late_baseline')
    await runNegative('second_turn')
    await runNegative('capture_start')
    await runNegative('missing_tool_ts')
    await runNegative('incomplete_transcript')
    await runNegative('missing_baseline_completed_at')
  }, 60_000)

  it('marks an empty diff partial only when a host-timestamped tool call strictly preceded baseline completion, and keeps empty diff available when tool time is unknown', async () => {
    const { root, dataRoot, transcriptDir } = await gitWorkspace('scry-empty-blindspot-')
    const sessionId = 'codex-empty-late'
    const transcriptPath = join(transcriptDir, 'rollout-late.jsonl')
    const startAt = new Date(Date.now() - 4_000).toISOString()

    await handleRecorderHook({
      provider: 'codex',
      event: 'UserPromptSubmit',
      workspace: root,
      payload: { session_id: sessionId, turn_id: 'turn-late', prompt: 'check repo', transcript_path: transcriptPath, timestamp: startAt }
    })
    const openPath = recorderOpenPath(recorderSessionRoot(dataRoot, 'codex', sessionId))
    const opened = (await readJson<RecorderOpenTurnState>(openPath))!
    const baselineDoneMs = Math.max(...opened.captures.map(item => Date.parse(item.capture.baselineCompletedAt!)))

    const earlyToolAt = new Date(baselineDoneMs - 1_500).toISOString()
    const endAt = new Date(baselineDoneMs + 500).toISOString()
    await writeFile(transcriptPath, `${[
      { timestamp: startAt, type: 'session_meta', payload: { id: sessionId, cwd: root } },
      { timestamp: startAt, type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-late' } },
      { timestamp: startAt, type: 'event_msg', payload: { type: 'user_message', message: 'check repo' } },
      { timestamp: earlyToolAt, type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'c-early', name: 'exec', input: 'ls' } },
      { timestamp: new Date(baselineDoneMs - 1_000).toISOString(), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c-early', output: 'README.md' } },
      { timestamp: endAt, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-late', last_agent_message: 'done' } }
    ].map(row => JSON.stringify(row)).join('\n')}\n`)

    await handleRecorderHook({
      provider: 'codex',
      event: 'Stop',
      workspace: root,
      payload: { session_id: sessionId, turn_id: 'turn-late', transcript_path: transcriptPath, timestamp: endAt }
    })

    const [lateRecord] = await listRecords(dataRoot)
    expect(lateRecord?.diff.status).toBe('partial')
    expect(lateRecord?.diff.omissionCodes).toContain('baseline_after_turn_start')
    expect(lateRecord?.diff.omissionReason).toContain('empty diff cannot prove no changes occurred')

    const evidence = {
      diff: available([{
        version: 1 as const,
        status: 'captured' as const,
        beforeAt: startAt,
        afterAt: endAt,
        captureMs: 10,
        cleanup: 'ok' as const,
        files: []
      }], ['git_turn_diff'])
    } as Parameters<typeof applyCaptureBaselineCaveat>[0]
    applyCaptureBaselineCaveat(evidence, undefined, startAt, {
      open: opened,
      transcript: {
        stable: true,
        observed: true,
        complete: true,
        isFirstSessionTurn: true,
        nativeToolTimestamps: { totalCalls: 1, missingTimestampCalls: 1 },
        events: [],
        observable: { tools: true, skills: false, mcps: false, hooks: false, usage: false, files: false, errors: false }
      }
    })
    expect(evidence.diff.status).toBe('available')
  }, 30_000)
})
