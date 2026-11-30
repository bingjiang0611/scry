import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validateAgentTurnRecord } from '../../shared/turn-record.js'
import { handleRecorderHook } from './recorder.js'
import { listRecords } from './store.js'

const tempDirs: string[] = []

function makeWorkspace(): { root: string; transcriptDir: string; dataRoot: string } {
  const base = mkdtempSync(join(tmpdir(), 'scry-provider-version-'))
  tempDirs.push(base)
  const root = join(base, 'ws')
  const transcriptDir = join(base, 'transcripts')
  mkdirSync(root, { recursive: true })
  mkdirSync(transcriptDir, { recursive: true })
  writeFileSync(join(root, 'scry.config.json'), JSON.stringify({
    schemaVersion: 1,
    enabled: true,
    workspaceId: 'provider-version-ws',
    capture: { diff: false }
  }))
  return { root, transcriptDir, dataRoot: join(root, '.scry') }
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('provider.version extraction from session transcripts', () => {
  it('reads Codex cli_version from session_meta on both turn 1 and later turns with startOffset > 0', async () => {
    const { root, transcriptDir, dataRoot } = makeWorkspace()
    const rollout = join(transcriptDir, 'rollout-codex-v.jsonl')
    const turn1Lines = [
      {
        timestamp: '2026-11-30T08:00:00.000Z',
        type: 'session_meta',
        payload: { id: 'codex-s1', cwd: root, cli_version: '0.170.0' }
      },
      { timestamp: '2026-11-30T08:00:01.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
      { timestamp: '2026-11-30T08:00:01.100Z', type: 'turn_context', payload: { model: 'gpt-5.4' } },
      { timestamp: '2026-11-30T08:00:01.200Z', type: 'event_msg', payload: { type: 'user_message', message: 'first turn' } },
      {
        timestamp: '2026-11-30T08:00:02.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 10, output_tokens: 5 },
            total_token_usage: { input_tokens: 10, output_tokens: 5 }
          }
        }
      },
      { timestamp: '2026-11-30T08:00:02.100Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'ok 1' } }
    ]
    writeFileSync(rollout, turn1Lines.map(row => JSON.stringify(row)).join('\n') + '\n')
    await handleRecorderHook({
      workspace: root,
      provider: 'codex',
      event: 'UserPromptSubmit',
      payload: { session_id: 'codex-s1', prompt: 'first turn', transcript_path: rollout, cwd: root }
    })
    await handleRecorderHook({
      workspace: root,
      provider: 'codex',
      event: 'Stop',
      payload: { session_id: 'codex-s1', transcript_path: rollout, cwd: root }
    })

    await handleRecorderHook({
      workspace: root,
      provider: 'codex',
      event: 'UserPromptSubmit',
      payload: { session_id: 'codex-s1', prompt: 'second turn', transcript_path: rollout, cwd: root }
    })
    const turn2Lines = [
      { timestamp: '2026-11-30T08:01:01.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't2' } },
      { timestamp: '2026-11-30T08:01:01.100Z', type: 'turn_context', payload: { model: 'gpt-5.4' } },
      { timestamp: '2026-11-30T08:01:01.200Z', type: 'event_msg', payload: { type: 'user_message', message: 'second turn' } },
      {
        timestamp: '2026-11-30T08:01:02.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 12, output_tokens: 6 },
            total_token_usage: { input_tokens: 22, output_tokens: 11 }
          }
        }
      },
      { timestamp: '2026-11-30T08:01:02.100Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 't2', last_agent_message: 'ok 2' } }
    ]
    writeFileSync(rollout, [...turn1Lines, ...turn2Lines].map(row => JSON.stringify(row)).join('\n') + '\n')
    await handleRecorderHook({
      workspace: root,
      provider: 'codex',
      event: 'Stop',
      payload: { session_id: 'codex-s1', transcript_path: rollout, cwd: root }
    })

    const records = await listRecords(dataRoot)
    expect(records).toHaveLength(2)
    expect(records[0].provider.version).toBe('0.170.0')
    expect(records[1].provider.version).toBe('0.170.0')
    for (const record of records) expect(validateAgentTurnRecord(record).ok).toBe(true)
  })

  it('reads Qoder and Claude outer row version and omits provider.version when missing or invalid', async () => {
    const { root, transcriptDir, dataRoot } = makeWorkspace()

    const qoderTranscript = join(transcriptDir, 'qoder-s1.jsonl')
    writeFileSync(qoderTranscript, '')
    await handleRecorderHook({
      workspace: root,
      provider: 'qoder',
      event: 'UserPromptSubmit',
      payload: { session_id: 'qoder-s1', promptId: 'qp1', prompt: 'qoder hello', transcript_path: qoderTranscript, cwd: root }
    })
    writeFileSync(qoderTranscript, [
      {
        type: 'user',
        uuid: 'qu1',
        promptId: 'qp1',
        sessionId: 'qoder-s1',
        version: '1.1.93',
        timestamp: '2026-11-30T08:02:00.000Z',
        message: { role: 'user', content: 'qoder hello' }
      },
      {
        type: 'assistant',
        uuid: 'qa1',
        parentUuid: 'qu1',
        sessionId: 'qoder-s1',
        version: '1.1.93',
        timestamp: '2026-11-30T08:02:01.000Z',
        message: { id: 'qm1', role: 'assistant', content: [{ type: 'text', text: 'qoder reply' }], stop_reason: 'end_turn' }
      }
    ].map(row => JSON.stringify(row)).join('\n') + '\n')
    await handleRecorderHook({
      workspace: root,
      provider: 'qoder',
      event: 'Stop',
      payload: { session_id: 'qoder-s1', promptId: 'qp1', transcript_path: qoderTranscript, cwd: root }
    })

    const claudeTranscript = join(transcriptDir, 'claude-s1.jsonl')
    writeFileSync(claudeTranscript, '')
    await handleRecorderHook({
      workspace: root,
      provider: 'claude',
      event: 'UserPromptSubmit',
      payload: { session_id: 'claude-s1', prompt: 'claude hello', transcript_path: claudeTranscript, cwd: root }
    })
    writeFileSync(claudeTranscript, [
      {
        type: 'user',
        uuid: 'cu1',
        sessionId: 'claude-s1',
        timestamp: '2026-11-30T08:03:00.000Z',
        message: { role: 'user', content: 'claude hello' }
      },
      {
        type: 'assistant',
        uuid: 'ca1',
        parentUuid: 'cu1',
        sessionId: 'claude-s1',
        version: '2.1.45',
        timestamp: '2026-11-30T08:03:01.000Z',
        message: { id: 'cm1', role: 'assistant', content: [{ type: 'text', text: 'claude reply' }], stop_reason: 'end_turn' }
      }
    ].map(row => JSON.stringify(row)).join('\n') + '\n')
    await handleRecorderHook({
      workspace: root,
      provider: 'claude',
      event: 'Stop',
      payload: { session_id: 'claude-s1', transcript_path: claudeTranscript, cwd: root }
    })

    const absentTranscript = join(transcriptDir, 'claude-s2.jsonl')
    writeFileSync(absentTranscript, '')
    await handleRecorderHook({
      workspace: root,
      provider: 'claude',
      event: 'UserPromptSubmit',
      payload: { session_id: 'claude-s2', prompt: 'no version', transcript_path: absentTranscript, cwd: root }
    })
    writeFileSync(absentTranscript, [
      {
        type: 'user',
        uuid: 'cu2',
        sessionId: 'claude-s2',
        version: 'bad\nversion',
        timestamp: '2026-11-30T08:04:00.000Z',
        message: { role: 'user', content: 'no version' }
      },
      {
        type: 'assistant',
        uuid: 'ca2',
        parentUuid: 'cu2',
        sessionId: 'claude-s2',
        version: '   ',
        timestamp: '2026-11-30T08:04:01.000Z',
        message: { id: 'cm2', role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }
      }
    ].map(row => JSON.stringify(row)).join('\n') + '\n')
    await handleRecorderHook({
      workspace: root,
      provider: 'claude',
      event: 'Stop',
      payload: { session_id: 'claude-s2', transcript_path: absentTranscript, cwd: root }
    })

    const records = await listRecords(dataRoot)
    expect(records).toHaveLength(3)
    expect(records.find(r => r.sessionId === 'qoder-s1')?.provider.version).toBe('1.1.93')
    expect(records.find(r => r.sessionId === 'claude-s1')?.provider.version).toBe('2.1.45')
    expect(records.find(r => r.sessionId === 'claude-s2')?.provider.version).toBeUndefined()
    for (const record of records) expect(validateAgentTurnRecord(record).ok).toBe(true)
  })
})
