import { execFileSync } from 'node:child_process'
import { appendFile, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleRecorderHook, recoverRecorder } from './recorder'
import { listenRecorderDaemon } from './daemon-listen'
import { sendRecorderDaemonHook } from './daemon-transport'
import { CODEX_STOP_USAGE_WAIT_MS } from './recorder-codex-usage'
import { listRecords } from './store'

const roots: string[] = []
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function initWorkspace(withGit = false): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'scry-usage-fix-')))
  roots.push(root)
  if (withGit) {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' })
    git('init', '-q')
    await writeFile(join(root, 'note.txt'), 'before\n')
    git('add', 'note.txt')
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init')
  }
  await writeFile(join(root, 'scry.config.json'), JSON.stringify({
    schemaVersion: 1,
    enabled: true,
    workspaceId: 'usage-fix-fixture',
    dataDir: '.scry',
    repositories: { mode: 'workspace-only' },
    capture: { diff: withGit }
  }))
  return root
}

const row = (timestamp: string, type: string, payload: Record<string, unknown>): string =>
  JSON.stringify({ timestamp, type, payload })

const counters = (input: number, output: number, cache = 0) => ({
  input_tokens: input,
  output_tokens: output,
  cached_input_tokens: cache,
  cache_write_input_tokens: 0,
  reasoning_output_tokens: 0
})

describe('Codex late token_count usage and provider_unsupported classification', () => {
  it('captures token_count written after task_complete and preserves the next turn baseline', async () => {
    const root = await initWorkspace()
    const rollout = join(root, 'late-after-complete.jsonl')
    await writeFile(rollout, [
      row('2026-11-30T10:00:00.000Z', 'session_meta', { id: 'codex-late-complete', cwd: root }),
      row('2026-11-30T10:00:00.100Z', 'event_msg', { type: 'task_started', turn_id: 'turn-1' }),
      row('2026-11-30T10:00:00.150Z', 'turn_context', { model: 'gpt-5.4' }),
      row('2026-11-30T10:00:00.200Z', 'event_msg', { type: 'user_message', message: 'check repo' }),
      row('2026-11-30T10:00:00.300Z', 'response_item', { type: 'function_call', call_id: 'c1', name: 'exec', arguments: '{"cmd":"ls"}' }),
      row('2026-11-30T10:00:00.400Z', 'response_item', { type: 'function_call_output', call_id: 'c1', output: 'ok' }),
      row('2026-11-30T10:00:00.500Z', 'event_msg', { type: 'agent_message', message: 'done' }),
      row('2026-11-30T10:00:00.600Z', 'event_msg', { type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'done' }),
      row('2026-11-30T10:00:00.700Z', 'event_msg', {
        type: 'token_count',
        info: {
          total_token_usage: counters(12_000, 450, 8_000),
          last_token_usage: counters(12_000, 450, 8_000),
          model_context_window: 400_000
        }
      }),
      row('2026-11-30T10:00:02.000Z', 'event_msg', { type: 'task_started', turn_id: 'turn-2' }),
      row('2026-11-30T10:00:02.100Z', 'event_msg', { type: 'user_message', message: 'next step' }),
      row('2026-11-30T10:00:02.200Z', 'event_msg', {
        type: 'token_count',
        info: {
          total_token_usage: counters(15_000, 600, 10_000),
          last_token_usage: counters(3_000, 150, 2_000),
          model_context_window: 400_000
        }
      }),
      row('2026-11-30T10:00:02.300Z', 'event_msg', { type: 'task_complete', turn_id: 'turn-2', last_agent_message: 'ok' })
    ].join('\n') + '\n')

    const send = (event: string, turnId: string, timestamp: string, extra: Record<string, unknown> = {}) =>
      handleRecorderHook({
        provider: 'codex',
        event,
        workspace: root,
        payload: { session_id: 'codex-late-complete', turn_id: turnId, rollout_path: rollout, cwd: root, timestamp, ...extra }
      })

    await send('turn.started', 'turn-1', '2026-11-30T10:00:00.100Z', { prompt: 'check repo' })
    await send('turn/completed', 'turn-1', '2026-11-30T10:00:00.600Z')
    await send('turn.started', 'turn-2', '2026-11-30T10:00:02.000Z', { prompt: 'next step' })
    await send('turn/completed', 'turn-2', '2026-11-30T10:00:02.300Z')

    const records = await listRecords(join(root, '.scry'))
    expect(records).toHaveLength(2)
    expect(records[0].usage).toMatchObject({
      status: 'available',
      value: { inputTokens: 12_000, outputTokens: 450, cacheReadTokens: 8_000 }
    })
    expect(records[1].usage).toMatchObject({
      status: 'available',
      value: { inputTokens: 3_000, outputTokens: 150, cacheReadTokens: 2_000 }
    })
  })

  it('holds Codex Stop via daemon recovery until late token_count flushes to rollout and captures usage plus diff', async () => {
    const root = await initWorkspace(true)
    const rolloutDir = await realpath(await mkdtemp(join(tmpdir(), 'scry-usage-rollout-')))
    roots.push(rolloutDir)
    const rollout = join(rolloutDir, 'late-flush.jsonl')
    const scheduled: Array<() => Promise<void>> = []
    const daemon = await listenRecorderDaemon({
      workspace: root,
      idleMs: 60_000,
      scheduleRecoveryTimeout: (run) => {
        scheduled.push(run)
        return () => {}
      }
    })
    const socketPath = daemon.socketPath
    try {
      await writeFile(rollout, [
        row('2026-11-30T10:01:00.000Z', 'session_meta', { id: '01a22c2a-0a7c-fixture', cwd: root }),
        row('2026-11-30T10:01:00.100Z', 'event_msg', { type: 'task_started', turn_id: 'short-1' }),
        row('2026-11-30T10:01:00.120Z', 'turn_context', { model: 'gpt-5.4' }),
        row('2026-11-30T10:01:00.150Z', 'event_msg', { type: 'user_message', message: 'update note' }),
        row('2026-11-30T10:01:00.200Z', 'response_item', { type: 'function_call', call_id: 'c1', name: 'exec', arguments: '{"cmd":"edit"}' }),
        row('2026-11-30T10:01:00.300Z', 'response_item', { type: 'function_call_output', call_id: 'c1', output: 'ok' }),
        row('2026-11-30T10:01:00.400Z', 'event_msg', { type: 'agent_message', message: 'updated note' }),
        row('2026-11-30T10:01:00.500Z', 'event_msg', { type: 'task_complete', turn_id: 'short-1', last_agent_message: 'updated note' })
      ].join('\n') + '\n')

      const postHook = (event: string, payload: Record<string, unknown>) =>
        sendRecorderDaemonHook({
          workspace: root,
          provider: 'codex',
          event,
          payload,
          env: { ...process.env, SCRY_RECORDER_SOCKET: socketPath }
        })

      await postHook('UserPromptSubmit', {
        session_id: '01a22c2a-0a7c-fixture',
        turn_id: 'short-1',
        rollout_path: rollout,
        cwd: root,
        prompt: 'update note',
        timestamp: '2026-11-30T10:01:00.100Z'
      })
      await writeFile(join(root, 'note.txt'), 'after\n')

      const stopResp = await postHook('Stop', {
        session_id: '01a22c2a-0a7c-fixture',
        turn_id: 'short-1',
        rollout_path: rollout,
        cwd: root,
        timestamp: '2026-11-30T10:01:00.500Z'
      })
      expect(stopResp).toMatchObject({ ok: true, status: 'pending' })
      expect(await listRecords(join(root, '.scry'))).toHaveLength(0)

      await appendFile(rollout, row('2026-11-30T10:01:00.800Z', 'event_msg', {
        type: 'token_count',
        info: {
          total_token_usage: counters(9_500, 320, 4_000),
          last_token_usage: counters(9_500, 320, 4_000),
          model_context_window: 400_000
        }
      }) + '\n')

      const runRecovery = scheduled.at(-1)
      expect(runRecovery).toBeDefined()
      await runRecovery!()

      const records = await listRecords(join(root, '.scry'))
      expect(records).toHaveLength(1)
      expect(records[0].usage).toMatchObject({
        status: 'available',
        value: { inputTokens: 9_500, outputTokens: 320, cacheReadTokens: 4_000 }
      })
      expect(records[0].tools.value).toHaveLength(1)
      expect(records[0].diff.status).toBe('available')
      expect(records[0].diff.value?.[0].files.map((file) => file.path)).toEqual([join(root, 'note.txt')])
    } finally {
      await daemon.close()
    }
  })

  it('seals Codex Stop with usage_unavailable after the bounded wait expires when token_count never arrives', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const stoppedAt = Date.now()
    const root = await initWorkspace()
    const rollout = join(root, 'never-flushes.jsonl')
    await writeFile(rollout, [
      row('2026-11-30T10:02:00.000Z', 'session_meta', { id: 'codex-never', cwd: root }),
      row('2026-11-30T10:02:00.100Z', 'event_msg', { type: 'task_started', turn_id: 'never-1' }),
      row('2026-11-30T10:02:00.200Z', 'event_msg', { type: 'user_message', message: 'hello' }),
      row('2026-11-30T10:02:00.300Z', 'event_msg', { type: 'task_complete', turn_id: 'never-1', last_agent_message: 'hi' })
    ].join('\n') + '\n')

    const hook = (event: string, extra: Record<string, unknown> = {}) => handleRecorderHook({
      provider: 'codex',
      event,
      workspace: root,
      deferDelivery: true,
      qoderStopRecoveryScheduled: true,
      payload: { session_id: 'codex-never', turn_id: 'never-1', rollout_path: rollout, cwd: root, ...extra }
    })

    await hook('UserPromptSubmit', { prompt: 'hello', timestamp: '2026-11-30T10:02:00.100Z' })
    expect(await hook('Stop', { timestamp: '2026-11-30T10:02:00.300Z' })).toMatchObject({ status: 'pending' })

    vi.setSystemTime(stoppedAt + CODEX_STOP_USAGE_WAIT_MS - 1)
    expect(await recoverRecorder(root, {}, undefined, undefined, { incremental: true })).toMatchObject({ recovered: 0, pending: 1 })

    vi.setSystemTime(stoppedAt + CODEX_STOP_USAGE_WAIT_MS)
    expect(await recoverRecorder(root, {}, undefined, undefined, { incremental: true })).toMatchObject({ recovered: 1, pending: 0 })

    const [record] = await listRecords(join(root, '.scry'))
    expect(record.usage).toMatchObject({
      status: 'unavailable',
      quality: 'unavailable',
      reasonCodes: ['usage_unavailable']
    })
    expect(record.usage.omissionCodes).toBeUndefined()
  })

  it('seals a pending Codex turn immediately when superseded by the next prompt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const stoppedAt = Date.now()
    const root = await initWorkspace()
    const rollout = join(root, 'superseded.jsonl')
    await writeFile(rollout, [
      row('2026-11-30T10:03:00.000Z', 'session_meta', { id: 'codex-superseded', cwd: root }),
      row('2026-11-30T10:03:00.100Z', 'event_msg', { type: 'task_started', turn_id: 's-1' }),
      row('2026-11-30T10:03:00.200Z', 'event_msg', { type: 'user_message', message: 'first' }),
      row('2026-11-30T10:03:00.300Z', 'event_msg', { type: 'task_complete', turn_id: 's-1', last_agent_message: 'first done' })
    ].join('\n') + '\n')

    const hook = (event: string, payload: Record<string, unknown>) => handleRecorderHook({
      provider: 'codex',
      event,
      workspace: root,
      deferDelivery: true,
      qoderStopRecoveryScheduled: true,
      payload: { session_id: 'codex-superseded', rollout_path: rollout, cwd: root, ...payload }
    })

    await hook('UserPromptSubmit', { turn_id: 's-1', prompt: 'first', timestamp: '2026-11-30T10:03:00.100Z' })
    expect(await hook('Stop', { turn_id: 's-1', timestamp: '2026-11-30T10:03:00.300Z' })).toMatchObject({ status: 'pending' })

    vi.setSystemTime(stoppedAt + 100)
    expect(await hook('UserPromptSubmit', { turn_id: 's-2', prompt: 'second', timestamp: '2026-11-30T10:03:00.400Z' })).toMatchObject({ status: 'started' })

    const records = await listRecords(join(root, '.scry'))
    expect(records).toHaveLength(1)
    expect(records[0].providerTurnId).toBe('s-1')
    expect(records[0].usage.omissionCodes).toBeUndefined()
    expect(records[0].usage.reasonCodes).toEqual(['usage_unavailable'])
  })

  it('marks Pi and Qoder turns without usage as provider_unsupported while keeping Claude/Codex missing usage distinct', async () => {
    const root = await initWorkspace()
    const piTranscript = join(root, 'pi-native.jsonl')
    await writeFile(piTranscript, [
      JSON.stringify({ type: 'session', version: 3, id: 'pi-no-usage', cwd: root }),
      JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-11-30T10:04:00.000Z', message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-11-30T10:04:01.000Z', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'hello' }] } })
    ].join('\n') + '\n')

    await handleRecorderHook({
      provider: 'pi',
      event: 'UserPromptSubmit',
      workspace: root,
      payload: {
        session_id: 'pi-no-usage',
        turn_id: 'pi-t1',
        transcript_path: piTranscript,
        pi_transcript_anchor: { before_entry_id: null },
        prompt: 'hi',
        timestamp: '2026-11-30T10:04:00.000Z'
      }
    })
    await handleRecorderHook({
      provider: 'pi',
      event: 'Stop',
      workspace: root,
      payload: {
        session_id: 'pi-no-usage',
        turn_id: 'pi-t1',
        transcript_path: piTranscript,
        pi_transcript_anchor: { before_entry_id: null, after_entry_id: 'a1' },
        assistant_response: 'hello',
        timestamp: '2026-11-30T10:04:01.000Z'
      }
    })

    await handleRecorderHook({
      provider: 'qoder',
      event: 'UserPromptSubmit',
      workspace: root,
      payload: {
        session_id: 'qoder-hook-only',
        prompt: 'hi qoder',
        timestamp: '2026-11-30T10:05:00.000Z'
      }
    })
    await handleRecorderHook({
      provider: 'qoder',
      event: 'Stop',
      workspace: root,
      payload: {
        session_id: 'qoder-hook-only',
        timestamp: '2026-11-30T10:05:01.000Z'
      }
    })

    await handleRecorderHook({
      provider: 'claude',
      event: 'UserPromptSubmit',
      workspace: root,
      payload: {
        session_id: 'claude-missing-usage',
        prompt: 'hi claude',
        timestamp: '2026-11-30T10:06:00.000Z'
      }
    })
    await handleRecorderHook({
      provider: 'claude',
      event: 'Stop',
      workspace: root,
      payload: {
        session_id: 'claude-missing-usage',
        timestamp: '2026-11-30T10:06:01.000Z'
      }
    })

    const records = await listRecords(join(root, '.scry'))
    const bySession = new Map(records.map((record) => [record.sessionId, record]))
    expect(bySession.get('pi-no-usage')?.usage).toMatchObject({
      status: 'unavailable',
      quality: 'unavailable',
      reasonCodes: ['provider_unsupported']
    })
    expect(bySession.get('pi-no-usage')?.usage.omissionCodes).toBeUndefined()
    expect(bySession.get('qoder-hook-only')?.usage).toMatchObject({
      status: 'unavailable',
      quality: 'unavailable',
      reasonCodes: ['provider_unsupported']
    })
    expect(bySession.get('qoder-hook-only')?.usage.omissionCodes).toBeUndefined()
    expect(bySession.get('claude-missing-usage')?.usage).toMatchObject({
      status: 'unavailable',
      quality: 'unavailable',
      reasonCodes: ['usage_unavailable']
    })
    expect(bySession.get('claude-missing-usage')?.usage.omissionCodes).toBeUndefined()
  })
})
