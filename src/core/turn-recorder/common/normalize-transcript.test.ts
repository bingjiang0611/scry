import { describe, it, expect } from 'vitest'
import {
  type NormalizeCtx,
  parseTranscriptToTurns
} from './normalize'

function ctx(): NormalizeCtx {
  let n = 0
  return { runId: 'run-1', newId: () => `ev-${n++}`, now: () => '2026-06-23T00:00:00.000Z' }
}

describe('parseTranscriptToTurns', () => {
  it('同一 Claude request 的重复 assistant block 只统计一次 usage，缺少身份的记录仍保留', () => {
    const assistant = (messageId?: string, requestId?: string) => JSON.stringify({
      type: 'assistant',
      ...(requestId ? { requestId } : {}),
      message: {
        ...(messageId ? { id: messageId } : {}),
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        usage: { input_tokens: 10, output_tokens: 2 },
        content: [{ type: 'text', text: messageId ?? 'unkeyed' }]
      }
    })
    const turns = parseTranscriptToTurns([
      JSON.stringify({ type: 'user', message: { role: 'user', content: '继续' } }),
      assistant('msg-1', 'req-1'),
      assistant('msg-1', 'req-1'),
      assistant()
    ].join('\n'), ctx())

    const usage = turns[0].items.filter((event) => event.text === 'transcript assistant usage')
    expect(usage).toHaveLength(2)
    expect(usage.map((event) => event.tokensIn)).toEqual([10, 10])
  })

  it('fork 复制进来的历史 assistant 行不会被重复计用量，新一轮的用量正常计入', () => {
    const assistant = (messageId: string, requestId: string, tokensIn: number) => JSON.stringify({
      type: 'assistant',
      requestId,
      message: {
        id: messageId,
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        usage: { input_tokens: tokensIn, output_tokens: 2 },
        content: [{ type: 'text', text: messageId }]
      }
    })
    const turns = parseTranscriptToTurns([
      JSON.stringify({ type: 'user', message: { role: 'user', content: '第一轮' } }),
      assistant('msg-1', 'req-1', 10),
      JSON.stringify({ type: 'user', message: { role: 'user', content: '第二轮' } }),
      assistant('msg-1', 'req-1', 10),
      assistant('msg-2', 'req-2', 30)
    ].join('\n'), ctx())

    const usage = turns.flatMap((turn) => turn.items.filter((event) => event.text === 'transcript assistant usage'))
    expect(usage.map((event) => event.tokensIn)).toEqual([10, 30])
    expect(turns).toHaveLength(2)
    expect(turns[1].items.some((event) => event.kind === 'model' && event.text === 'msg-1')).toBe(true)
  })

  it('Claude task-notification 作为当前真实轮的 continuation，三条通知不制造新轮且不丢后续工具证据', () => {
    const user = (promptId: string, content: string, extra: Record<string, unknown> = {}) => JSON.stringify({
      type: 'user',
      promptId,
      message: { role: 'user', content },
      ...extra
    })
    const tool = (promptId: string, id: string) => JSON.stringify({
      type: 'assistant',
      promptId,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id, name: 'Bash', input: { command: `printf ${id}` } }]
      }
    })
    const notification = (promptId: string, taskId: string, withOrigin = true) => user(
      promptId,
      `<task-notification>\n<task-id>${taskId}</task-id>\n<status>completed</status>\n</task-notification>`,
      withOrigin ? { origin: { kind: 'task-notification' }, promptSource: 'sdk' } : {}
    )
    const content = [
      user('real-1', '/rate-workflow 85076624 写技术方案前停下'),
      tool('real-1', 'root-tool'),
      notification('notification-1', 'task-a'),
      tool('notification-1', 'continuation-tool-1'),
      notification('notification-2', 'task-b'),
      tool('notification-2', 'continuation-tool-2'),
      notification('notification-3', 'task-a', false),
      tool('notification-3', 'continuation-tool-3'),
      user('real-2', '确认 写技术方案前停下'),
      tool('real-2', 'second-turn-tool')
    ].join('\n')

    const turns = parseTranscriptToTurns(content, ctx())

    expect(turns.map((turn) => [turn.providerTurnId, turn.userText])).toEqual([
      ['real-1', '/rate-workflow 85076624 写技术方案前停下'],
      ['real-2', '确认 写技术方案前停下']
    ])
    expect(turns[0].items.filter((event) => event.kind === 'tool').map((event) => event.toolUseId)).toEqual([
      'root-tool',
      'continuation-tool-1',
      'continuation-tool-2',
      'continuation-tool-3'
    ])
    expect(turns.flatMap((turn) => turn.items).map((event) => event.text).join('\n')).not.toContain('<task-notification>')
    expect(turns[1].items.filter((event) => event.kind === 'tool').map((event) => event.toolUseId)).toEqual([
      'second-turn-tool'
    ])
  })

  it('Qoder compact summary 不开启新轮，并保留原生 promptId', () => {
    const content = [
      JSON.stringify({
        type: 'user',
        promptId: 'qoder-turn-1',
        message: {
          role: 'user',
          content: '<command-name>/rate-native-rate-workflow</command-name><command-args>84959911</command-args>'
        }
      }),
      JSON.stringify({
        type: 'assistant',
        promptId: 'qoder-turn-1',
        message: { content: [{ type: 'text', text: 'compact 前' }] }
      }),
      JSON.stringify({ type: 'system', subtype: 'compact_boundary', isCompactSummary: true }),
      JSON.stringify({
        type: 'user',
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
        message: { role: 'user', content: [{ type: 'text', text: 'This session is being continued from a previous conversation.' }] }
      }),
      JSON.stringify({
        type: 'assistant',
        promptId: 'qoder-turn-1',
        message: { content: [{ type: 'text', text: 'compact 后' }] }
      })
    ].join('\n')

    const turns = parseTranscriptToTurns(content, ctx())

    expect(turns).toHaveLength(1)
    expect(turns[0]).toMatchObject({
      providerTurnId: 'qoder-turn-1',
      userText: '<command-name>/rate-native-rate-workflow</command-name><command-args>84959911</command-args>'
    })
    expect(turns[0].items.filter((event) => event.kind === 'model').map((event) => event.text)).toEqual([
      'compact 前',
      'compact 后'
    ])
    expect(turns[0].items.filter((event) => event.stage === 'context_compaction')).toHaveLength(1)
  })

  it('历史 transcript 保留 skill 注入事件', () => {
    const content = [
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: '<command-name>/workflow-orchestrator</command-name><command-args>12345678</command-args>' }
      }),
      JSON.stringify({
        type: 'user',
        isMeta: true,
        message: {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'Base directory for this skill: /Users/x/sample-workspace/.claude/skills/workflow-orchestrator\n\n# workflow-orchestrator'
            }
          ]
        }
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          model: 'claude-opus-4-8',
          usage: { input_tokens: 2, cache_read_input_tokens: 198776, cache_creation_input_tokens: 1379 },
          content: [{ type: 'text', text: 'done' }]
        }
      })
    ].join('\n')
    const turns = parseTranscriptToTurns(content, ctx())
    expect(turns).toHaveLength(1)
    expect(turns[0].items[0]).toMatchObject({ kind: 'skill', name: 'workflow-orchestrator' })
    expect(turns[0].items.at(-1)).toMatchObject({
      kind: 'harness',
      stage: 'result',
      contextTokens: 200157,
      contextModel: 'claude-opus-4-8',
      contextUsageSource: 'provider_transcript',
      contextUsageQuality: 'exact',
      tokensIn: 2,
      tokensOut: 0,
      cacheReadTokens: 198776,
      cacheCreationTokens: 1379,
      modelUsage: [
        {
          model: 'claude-opus-4-8',
          inputTokens: 2,
          outputTokens: 0,
          cacheReadTokens: 198776,
          cacheCreationTokens: 1379
        }
      ]
    })
    expect(turns[0].items.at(-1)?.costUsd).toBeUndefined()
  })

  it('隐藏 Claude resume meta 轮次，把其 Hook 证据归到下一条真实用户输入并保留原始时间', () => {
    const content = [
      JSON.stringify({
        type: 'user',
        timestamp: '2026-07-14T02:38:14.536Z',
        message: { role: 'user', content: '<command-name>/workflow-orchestrator</command-name><command-args>12345678</command-args>' }
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-07-14T02:38:15.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: '请选择范围' }] }
      }),
      JSON.stringify({
        type: 'user',
        isMeta: true,
        timestamp: '2026-07-14T02:52:41.387Z',
        message: { role: 'user', content: 'Continue from where you left off.' }
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-07-14T02:52:41.500Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'No response requested.' }] }
      }),
      JSON.stringify({
        type: 'attachment',
        timestamp: '2026-07-14T02:52:42.000Z',
        attachment: {
          type: 'hook_success',
          hookName: 'SessionStart:resume',
          hookEvent: 'SessionStart',
          toolUseID: 'resume-hook',
          command: 'restore-active-state-hook.sh',
          exitCode: 0
        }
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-07-14T02:52:43.685Z',
        message: { role: 'user', content: '1A' }
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-07-14T02:52:44.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: '继续执行' }] }
      })
    ].join('\n')

    const turns = parseTranscriptToTurns(content, ctx())

    expect(turns.map((turn) => turn.userText)).toEqual([
      '<command-name>/workflow-orchestrator</command-name><command-args>12345678</command-args>',
      '1A'
    ])
    expect(turns.flatMap((turn) => turn.items).map((event) => event.text)).not.toContain('No response requested.')
    expect(turns[0].items.find((event) => event.text === '请选择范围')?.ts).toBe('2026-07-14T02:38:15.000Z')
    expect(turns[1].items.find((event) => event.hookId === 'resume-hook')).toMatchObject({
      hookName: 'SessionStart:resume',
      ts: '2026-07-14T02:52:42.000Z'
    })
    expect(turns[1].items.find((event) => event.text === '继续执行')?.ts).toBe('2026-07-14T02:52:44.000Z')
  })

  it('历史 transcript 按 cache_creation 5m/1h 拆分并保留 token', () => {
    const content = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: '算一下' } }),
      JSON.stringify({
        type: 'assistant',
        message: {
          model: 'claude-sonnet-4-5',
          usage: {
            input_tokens: 100,
            output_tokens: 10,
            cache_read_input_tokens: 1000,
            cache_creation_input_tokens: 30,
            cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 10 }
          },
          content: [{ type: 'text', text: 'done' }]
        }
      })
    ].join('\n')
    const result = parseTranscriptToTurns(content, ctx())[0].items.at(-1)
    expect(result).toMatchObject({
      kind: 'harness',
      stage: 'result',
      tokensIn: 100,
      tokensOut: 10,
      cacheReadTokens: 1000,
      cacheCreationTokens: 30,
      cacheCreation5mTokens: 20,
      cacheCreation1hTokens: 10
    })
    expect(result?.costUsd).toBeUndefined()
  })

  it('历史 transcript 保留 system hook 事件，包含首个 user 之前的 SessionStart', () => {
    const content = [
      JSON.stringify({
        type: 'system',
        subtype: 'hook_started',
        hook_id: 'hk-start',
        hook_name: 'SessionStart:resume',
        hook_event: 'SessionStart',
        session_id: 'sess-1'
      }),
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: '继续跑' }
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'hook_response',
        hook_id: 'hk-bash',
        hook_name: 'PreToolUse:Bash',
        hook_event: 'PreToolUse',
        outcome: 'success',
        exit_code: 0,
        output: 'ok',
        session_id: 'sess-1'
      }),
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'done' }] }
      })
    ].join('\n')

    const turns = parseTranscriptToTurns(content, ctx())
    const hooks = turns[0].items.filter((e) => e.kind === 'hook')
    expect(hooks).toHaveLength(2)
    expect(hooks[0]).toMatchObject({
      stage: 'hook_started',
      hookName: 'SessionStart:resume',
      hookEvent: 'SessionStart',
      hookOutcome: 'started'
    })
    expect(hooks[1]).toMatchObject({
      stage: 'hook_response',
      hookName: 'PreToolUse:Bash',
      hookEvent: 'PreToolUse',
      hookOutcome: 'success',
      hookExitCode: 0
    })
  })

  it('历史 transcript 中 outcome=cancelled 的 hook_response 不算脚本错误', () => {
    const content = [
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: '继续跑' }
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'hook_response',
        hook_id: 'hk-stop',
        hook_name: 'Stop',
        hook_event: 'Stop',
        outcome: 'cancelled',
        exit_code: 1,
        output: '',
        session_id: 'sess-1'
      })
    ].join('\n')

    const turns = parseTranscriptToTurns(content, ctx())
    const hook = turns[0].items.find((e) => e.kind === 'hook')
    expect(hook).toMatchObject({
      hookName: 'Stop',
      hookOutcome: 'cancelled',
      hookExitCode: 1,
      isError: false
    })
  })

  it('历史 transcript 保留 Claude jsonl attachment 形式的 hook_success / hook_additional_context', () => {
    const content = [
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: '继续跑' }
      }),
      JSON.stringify({
        type: 'attachment',
        attachment: {
          type: 'hook_success',
          hookName: 'PreToolUse:Bash',
          hookEvent: 'PreToolUse',
          toolUseID: 'toolu_bash',
          stdout: 'ok',
          stderr: '',
          exitCode: 0,
          command: '.claude/scripts/branch-check-hook.sh',
          durationMs: 123
        }
      }),
      JSON.stringify({
        type: 'attachment',
        attachment: {
          type: 'hook_additional_context',
          hookName: 'PreToolUse:Bash',
          hookEvent: 'PreToolUse',
          toolUseID: 'toolu_bash',
          content: ['branch ok']
        }
      }),
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'done' }] }
      })
    ].join('\n')

    const turns = parseTranscriptToTurns(content, ctx())
    const hooks = turns[0].items.filter((e) => e.kind === 'hook')
    expect(hooks).toHaveLength(2)
    expect(hooks[0]).toMatchObject({
      stage: 'hook_response',
      hookId: 'toolu_bash',
      hookName: 'PreToolUse:Bash',
      hookEvent: 'PreToolUse',
      hookCommand: '.claude/scripts/branch-check-hook.sh',
      hookOutcome: 'success',
      hookExitCode: 0,
      durationMs: 123,
      text: 'ok'
    })
    expect(hooks[1]).toMatchObject({
      stage: 'hook_progress',
      hookId: 'toolu_bash',
      hookName: 'PreToolUse:Bash',
      hookEvent: 'PreToolUse',
      hookOutcome: 'progress',
      text: 'branch ok'
    })
  })

  it('历史 transcript 保留 hook_cancelled / async_hook_response attachment', () => {
    const content = [
      JSON.stringify({
        type: 'attachment',
        attachment: {
          type: 'hook_cancelled',
          hookName: 'SessionStart:startup',
          hookEvent: 'SessionStart',
          toolUseID: 'hk-start',
          command: 'node audit-hook.mjs',
          durationMs: 5545,
          timedOut: true,
          timeoutMs: 5000
        }
      }),
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: '继续跑' }
      }),
      JSON.stringify({
        type: 'attachment',
        attachment: {
          type: 'async_hook_response',
          hookName: 'UserPromptSubmit',
          hookEvent: 'UserPromptSubmit',
          stdout: '',
          stderr: 'jq: command not found',
          exitCode: 1,
          response: {}
        }
      }),
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'done' }] }
      })
    ].join('\n')

    const turns = parseTranscriptToTurns(content, ctx())
    const hooks = turns[0].items.filter((e) => e.kind === 'hook')
    expect(hooks).toHaveLength(2)
    expect(hooks[0]).toMatchObject({
      stage: 'hook_response',
      hookName: 'SessionStart:startup',
      hookEvent: 'SessionStart',
      hookCommand: 'node audit-hook.mjs',
      hookOutcome: 'cancelled',
      durationMs: 5545,
      input: expect.objectContaining({ timedOut: true, timeoutMs: 5000 }),
      isError: false
    })
    expect(hooks[1]).toMatchObject({
      stage: 'hook_response',
      hookName: 'UserPromptSubmit',
      hookEvent: 'UserPromptSubmit',
      hookOutcome: 'error',
      hookExitCode: 1,
      text: 'jq: command not found',
      isError: true
    })
  })
})
