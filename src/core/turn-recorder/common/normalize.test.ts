import { describe, it, expect } from 'vitest'
import {
  type NormalizeCtx,
  normalizeSdkMessage,
  humanEvent
} from './normalize'
import { maskSecrets } from './trace'

function ctx(): NormalizeCtx {
  let n = 0
  return { runId: 'run-1', newId: () => `ev-${n++}`, now: () => '2026-06-23T00:00:00.000Z' }
}

describe('normalizeSdkMessage', () => {
  it('把 Claude/Qoder compact boundary 归一化为一次完成态 compact', () => {
    expect(normalizeSdkMessage({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'compact-1',
      compact_metadata: {
        trigger: 'auto',
        pre_tokens: 190_000,
        post_tokens: 12_000,
        duration_ms: 321
      }
    }, ctx())).toEqual([
      expect.objectContaining({
        kind: 'harness',
        stage: 'context_compaction',
        durationMs: 321,
        compaction: {
          trigger: 'auto',
          preTokens: 190_000,
          postTokens: 12_000,
          providerEventId: 'compact-1'
        }
      })
    ])
    expect(normalizeSdkMessage({
      type: 'system',
      subtype: 'compact_boundary',
      compactMetadata: { trigger: 'manual', preTokens: 80_000, postTokens: 9_000 }
    }, ctx())[0]).toMatchObject({
      stage: 'context_compaction',
      compaction: { trigger: 'manual', preTokens: 80_000, postTokens: 9_000 }
    })
  })

  it('把 Provider 本地 slash 命令输出显示为非计费助手文本', () => {
    const [event] = normalizeSdkMessage({
      type: 'system',
      subtype: 'local_command_output',
      content: 'Current usage: 42%',
      session_id: 'session-1'
    }, ctx())
    expect(event).toMatchObject({
      kind: 'model',
      stage: 'text',
      text: 'Current usage: 42%',
      runtimeMetadata: { source: 'provider_local_command', subtype: 'local_command_output' }
    })
    expect(event).not.toHaveProperty('tokensIn')
    expect(event).not.toHaveProperty('costUsd')
  })

  it('把 assistant 的 text 和 thinking block 拆成 model 事件', () => {
    const evs = normalizeSdkMessage(
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'thinking', thinking: '先看一下文件' },
            { type: 'text', text: '我来读取' }
          ]
        }
      },
      ctx()
    )
    expect(evs).toHaveLength(2)
    expect(evs[0]).toMatchObject({ kind: 'model', stage: 'thinking', thinking: '先看一下文件' })
    expect(evs[1]).toMatchObject({ kind: 'model', stage: 'text', text: '我来读取' })
  })

  it('识别普通 tool_use，并从 Read/Write/Edit 投影文件足迹', () => {
    const evs = normalizeSdkMessage(
      {
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 'tu-1', name: 'Write', input: { file_path: '/a/b.ts' } }]
        }
      },
      ctx()
    )
    expect(evs[0]).toMatchObject({
      kind: 'tool',
      tool: 'Write',
      toolUseId: 'tu-1',
      fileOp: 'write',
      filePath: '/a/b.ts',
      isMcp: false
    })
  })

  it('Glob 不产生文件足迹（没有 file_path）', () => {
    const evs = normalizeSdkMessage(
      {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'tu-2', name: 'Glob', input: { pattern: '**/*.ts' } }] }
      },
      ctx()
    )
    expect(evs[0].fileOp).toBeUndefined()
    expect(evs[0].filePath).toBeUndefined()
  })

  it('识别 mcp__server__action 工具', () => {
    const evs = normalizeSdkMessage(
      {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'tu-3', name: 'mcp__github__list_issues', input: {} }] }
      },
      ctx()
    )
    expect(evs[0]).toMatchObject({ isMcp: true, mcpServer: 'github', tool: 'mcp__github__list_issues' })
  })

  it('识别 Bash 里的 mcporter call 为 MCP bridge 调用', () => {
    const evs = normalizeSdkMessage(
      {
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tu-mcporter',
              name: 'Bash',
              input: { command: 'MC=/Users/me/bin/mcporter; "$MC" call tracker.query_issue_detail --args \'{"issueId":"1"}\'' }
            }
          ]
        }
      },
      ctx()
    )
    expect(evs[0]).toMatchObject({
      kind: 'tool',
      tool: 'Bash',
      isMcp: true,
      mcpServer: 'tracker',
      mcpAction: 'query_issue_detail',
      mcpTool: 'mcporter:tracker.query_issue_detail'
    })
  })

  it('一个 Bash 内的多个 mcporter call 全部保留', () => {
    const evs = normalizeSdkMessage(
      {
        type: 'assistant',
        message: {
          content: [{
            type: 'tool_use',
            id: 'tu-multi-mcp',
            name: 'Bash',
            input: {
              command: 'mcporter call workitem.query --args \'{}\' && mcporter call env-config.list --args \'{}\''
            }
          }]
        }
      },
      ctx()
    )
    expect(evs[0].mcpCalls).toEqual([
      { server: 'workitem', action: 'query', tool: 'mcporter:workitem.query' },
      { server: 'env-config', action: 'list', tool: 'mcporter:env-config.list' }
    ])
  })

  it('Task → agent kind，Skill → skill kind', () => {
    const task = normalizeSdkMessage(
      {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 't', name: 'Task', input: { subagent_type: 'Explore' } }] }
      },
      ctx()
    )
    expect(task[0]).toMatchObject({ kind: 'agent', name: 'Explore', stage: 'agent:Explore' })

    const skill = normalizeSdkMessage(
      {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 's', name: 'Skill', input: { skill: 'deep-research' } }] }
      },
      ctx()
    )
    expect(skill[0]).toMatchObject({ kind: 'skill', name: 'deep-research', stage: 'skill:deep-research' })
  })

  it('result 事件带 cost/token/duration', () => {
    const evs = normalizeSdkMessage(
      {
        type: 'result',
        subtype: 'success',
        total_cost_usd: 0.12,
        duration_ms: 3400,
        usage: { input_tokens: 100, output_tokens: 50 }
      },
      ctx()
    )
    expect(evs[0]).toMatchObject({
      kind: 'harness',
      stage: 'result',
      costUsd: 0.12,
      costSource: 'sdk_estimate',
      costConfidence: 'estimated',
      costUnit: 'usd',
      tokensIn: 100,
      tokensOut: 50,
      durationMs: 3400,
      isError: false
    })
  })

  it('保留结构化 stop_reason，并区分输出截断与输入溢出', () => {
    expect(normalizeSdkMessage({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'max_tokens',
      result: 'partial'
    }, ctx())[0]).toMatchObject({
      isError: false,
      providerStopReason: 'max_tokens',
      terminationReason: 'output_token_limit'
    })

    expect(normalizeSdkMessage({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['context_length_exceeded: prompt is too long']
    }, ctx())[0]).toMatchObject({
      isError: true,
      terminationReason: 'input_context_overflow'
    })
  })

  it('保留 Qoder result errors 中的具体失败原因', () => {
    const evs = normalizeSdkMessage(
      {
        type: 'result',
        subtype: 'error_during_execution',
        errors: ['Unknown slash command: /rate-workflow', 'Use /rate-native-rate-workflow instead']
      },
      ctx()
    )
    expect(evs[0]).toMatchObject({
      kind: 'harness',
      stage: 'result',
      text: 'Unknown slash command: /rate-workflow\nUse /rate-native-rate-workflow instead',
      isError: true
    })
  })

  it('P0：result 有 modelUsage 时 token 从 per-model 聚合（顶层 usage 会少算）+ cache/api 字段', () => {
    const evs = normalizeSdkMessage(
      {
        type: 'result',
        subtype: 'success',
        total_cost_usd: 0.88,
        duration_ms: 33000,
        duration_api_ms: 21900,
        usage: { input_tokens: 15422, output_tokens: 100, cache_read_input_tokens: 44316, cache_creation_input_tokens: 73913 },
        modelUsage: {
          'claude-opus-4-8[1m]': {
            inputTokens: 30054,
            outputTokens: 381,
            cacheReadInputTokens: 66665,
            cacheCreationInputTokens: 110635,
            costUSD: 0.88,
            contextWindow: 1000000
          }
        }
      },
      ctx()
    )
    expect(evs[0]).toMatchObject({
      costUsd: 0.88,
      costSource: 'sdk_estimate',
      costConfidence: 'estimated',
      costUnit: 'usd',
      tokensIn: 30054,
      tokensOut: 381,
      cacheReadTokens: 66665,
      cacheCreationTokens: 110635,
      durationApiMs: 21900,
      contextTokens: 133651
    })
    expect(evs[0].modelUsage).toEqual([
      {
        model: 'claude-opus-4-8[1m]',
        inputTokens: 30054,
        outputTokens: 381,
        cacheReadTokens: 66665,
        cacheCreationTokens: 110635,
        costUsd: 0.88,
        costSource: 'sdk_estimate',
        costConfidence: 'estimated',
        costUnit: 'usd',
        contextWindow: 1000000
      }
    ])
  })

  it('Context% 用最近 assistant usage，不用 result 的累计 cache_read', () => {
    const c = ctx()
    normalizeSdkMessage(
      {
        type: 'assistant',
        message: {
          usage: { input_tokens: 2, cache_read_input_tokens: 198776, cache_creation_input_tokens: 1379 },
          content: [{ type: 'text', text: 'done' }]
        }
      },
      c
    )
    const evs = normalizeSdkMessage(
      {
        type: 'result',
        subtype: 'success',
        usage: { input_tokens: 8834, cache_read_input_tokens: 1528715, cache_creation_input_tokens: 175481 },
        modelUsage: {
          'claude-opus-4-8[1m]': {
            inputTokens: 8834,
            outputTokens: 12312,
            cacheReadInputTokens: 1528715,
            cacheCreationInputTokens: 175481,
            contextWindow: 1000000
          }
        }
      },
      c
    )
    expect(evs[0].contextTokens).toBe(200157)
  })

  it('P0：assistant 事件带 message.id（messageId=llm_request 级）+ parent_tool_use_id', () => {
    const evs = normalizeSdkMessage(
      {
        type: 'assistant',
        parent_tool_use_id: 'toolu_parent',
        message: { id: 'msg_abc', content: [{ type: 'text', text: 'hi' }] }
      },
      ctx()
    )
    expect(evs[0]).toMatchObject({ messageId: 'msg_abc', parentToolUseId: 'toolu_parent', text: 'hi' })
  })
})

describe('humanEvent', () => {
  it('生成 human prompt 事件并截断到 500 字', () => {
    const ev = humanEvent('x'.repeat(600), ctx())
    expect(ev.kind).toBe('human')
    expect(ev.stage).toBe('prompt')
    expect(ev.text).toHaveLength(500)
  })
})

describe('normalizeSdkMessage stream_event（文本块流式）', () => {
  it('retains independent root/child stream identities and ends a response without inventing API duration', () => {
    const context = ctx()
    const stream = (event: Record<string, unknown>, parent: string | null = null) => normalizeSdkMessage({ type: 'stream_event', parent_tool_use_id: parent, event }, context)
    expect(stream({ type: 'message_start', message: { id: 'root' } })).toEqual([])
    stream({ type: 'message_start', message: { id: 'child' } }, 'agent')
    const delta = { type: 'content_block_delta', delta: { type: 'text_delta', text: 'abc' } }
    expect(stream(delta)[0].messageId).toBe('root')
    expect(stream(delta, 'agent')[0]).toMatchObject({ messageId: 'child', parentToolUseId: 'agent' })
    expect(stream({ type: 'message_stop' })[0]).toMatchObject({ kind: 'harness', stage: 'runtime:llm_stream_end', messageId: 'root' })
    expect(stream(delta)[0].messageId).toBeUndefined()
    expect(stream(delta, 'agent')[0].messageId).toBe('child')
  })
  it('content_block_delta 的 text_delta → model/text_delta', () => {
    const evs = normalizeSdkMessage(
      {
        type: 'stream_event',
        parent_tool_use_id: 'agent-parent',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '你好' } }
      },
      ctx()
    )
    expect(evs).toHaveLength(1)
    expect(evs[0]).toMatchObject({
      kind: 'model',
      stage: 'text_delta',
      text: '你好',
      parentToolUseId: 'agent-parent'
    })
  })

  it('非 text_delta 的 stream_event（thinking_delta/工具入参/start）忽略', () => {
    const thinking = normalizeSdkMessage(
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'x' } } },
      ctx()
    )
    const start = normalizeSdkMessage({ type: 'stream_event', event: { type: 'content_block_start' } }, ctx())
    expect(thinking).toEqual([])
    expect(start).toEqual([])
  })
})

describe("normalizeSdkMessage P3 审计标记", () => {
  it("危险 Bash tool_use 带 danger 标记", () => {
    const evs = normalizeSdkMessage(
      { type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: "Bash", input: { command: "rm -rf build" } }] } },
      ctx()
    )
    expect(evs[0].danger).toEqual({ level: "danger", reason: "rm 递归强删" })
  })
  it("安全工具无 danger", () => {
    const evs = normalizeSdkMessage(
      { type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: "Read", input: { file_path: "/x.ts" } }] } },
      ctx()
    )
    expect(evs[0].danger).toBeUndefined()
  })
})

describe('maskSecrets（凭据配置展示，不用于采集正文）', () => {
  it('锚形状密钥被替换为占位符', () => {
    const fakeGithubPat = ['gh', 'p_', '0123456789abcdefghij0123456789abcdef'].join('')
    expect(maskSecrets('key=sk-ant-api03-abcdefGHIJKLmnop1234567890XYZ')).toBe('key=«REDACTED»')
    expect(maskSecrets('Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123')).toBe('Authorization: «REDACTED»')
    expect(maskSecrets(`token ${fakeGithubPat}`)).toBe('token «REDACTED»')
  })
  it('按字段名、私钥和 DSN 脱敏常见秘密', () => {
    expect(maskSecrets('AWS_SECRET_ACCESS_KEY=abcdefghijklmnopqrstuvwxyz0123456789ABCD')).toBe('AWS_SECRET_ACCESS_KEY=«REDACTED»')
    expect(maskSecrets('{"password":"database-password"}')).toBe('{"password":«REDACTED»}')
    expect(maskSecrets('postgres://user:password@localhost/db')).toBe('postgres://user:«REDACTED»@localhost/db')
    expect(maskSecrets('-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----')).toBe('«REDACTED PRIVATE KEY»')
  })
  it('正常文本不误伤（裸 sk-/risk- 等不匹配）', () => {
    expect(maskSecrets('修复 risk-control 模块的 sk- 前缀解析')).toBe('修复 risk-control 模块的 sk- 前缀解析')
    expect(maskSecrets('file_path=/a/b/c.ts')).toBe('file_path=/a/b/c.ts')
  })
  it('undefined / 空串原样返回', () => {
    expect(maskSecrets(undefined)).toBeUndefined()
    expect(maskSecrets('')).toBe('')
  })
})
