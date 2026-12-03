import { describe, it, expect } from 'vitest'
import {
  type NormalizeCtx,
  normalizeSdkMessage
} from './normalize'

function ctx(): NormalizeCtx {
  let n = 0
  return { runId: 'run-1', newId: () => `ev-${n++}`, now: () => '2026-06-23T00:00:00.000Z' }
}

describe('normalizeSdkMessage', () => {
  it('user message 的 tool_result 生成 tool_result 事件', () => {
    const evs = normalizeSdkMessage(
      {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok output', is_error: false }] }
      },
      ctx()
    )
    expect(evs[0]).toMatchObject({
      kind: 'tool',
      stage: 'tool_result',
      toolUseId: 'tu-1',
      text: 'ok output',
      isError: false
    })
  })

  it('Qoder 外层 toolUseResult 的失败状态进入 tool_result', () => {
    const result = normalizeSdkMessage(
      {
        type: 'user',
        toolUseResult: { kind: 'completed', exitCode: 3, isError: true },
        message: { content: [{ type: 'tool_result', tool_use_id: 'qoder-bash', content: 'command failed' }] }
      },
      ctx()
    )[0]

    expect(result).toMatchObject({
      kind: 'tool',
      stage: 'tool_result',
      toolUseId: 'qoder-bash',
      output: 'command failed',
      isError: true
    })
  })

  it('不把无 tool ID 的外层失败复制给同一消息里的多个 tool_result', () => {
    const results = normalizeSdkMessage(
      {
        type: 'user',
        toolUseResult: { kind: 'completed', exitCode: 1, isError: true },
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'parallel-ok', content: 'ok' },
            { type: 'tool_result', tool_use_id: 'parallel-failed', content: 'failed', is_error: true }
          ]
        }
      },
      ctx()
    )

    expect(results).toEqual([
      expect.objectContaining({ toolUseId: 'parallel-ok', isError: false }),
      expect.objectContaining({ toolUseId: 'parallel-failed', isError: true })
    ])
  })

  it('并行 tool_result 的外层失败带 tool ID 时只标记对应结果', () => {
    const results = normalizeSdkMessage(
      {
        type: 'user',
        toolUseResult: { toolUseId: 'parallel-failed', exitCode: 1, isError: true },
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'parallel-ok', content: 'ok' },
            { type: 'tool_result', tool_use_id: 'parallel-failed', content: 'failed' }
          ]
        }
      },
      ctx()
    )

    expect(results).toEqual([
      expect.objectContaining({ toolUseId: 'parallel-ok', isError: false }),
      expect.objectContaining({ toolUseId: 'parallel-failed', isError: true })
    ])
  })

  it('用 tool_use 身份补全 Qoder MCP tool_result', () => {
    const c = ctx()
    normalizeSdkMessage(
      {
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 'mcp-1', name: 'mcp__scry-e2e__repo_tree', input: { path: '.' } }]
        }
      },
      c
    )
    const result = normalizeSdkMessage(
      {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'mcp-1', content: 'ok', is_error: false }] }
      },
      c
    )[0]
    expect(result).toMatchObject({
      kind: 'tool',
      stage: 'tool_result',
      toolUseId: 'mcp-1',
      tool: 'mcp__scry-e2e__repo_tree',
      isMcp: true,
      mcpServer: 'scry-e2e',
      mcpAction: 'repo_tree',
      isError: false
    })
  })

  it('保留 Agent 后台启动状态，且只归一原 Agent toolUseId 的 task 生命周期', () => {
    const c = ctx()
    normalizeSdkMessage({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_use',
          id: 'agent-bg',
          name: 'Agent',
          input: { description: '检查 Provider', prompt: '检查 Provider', run_in_background: true }
        }]
      }
    }, c)

    const [launch] = normalizeSdkMessage({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'agent-bg', content: 'running in background' }] },
      tool_use_result: { status: 'async_launched', agentId: 'task-agent-1', totalTokens: 999 }
    }, c)
    expect(launch).toMatchObject({
      tool: 'Agent',
      toolUseId: 'agent-bg',
      runtimeMetadata: { source: 'provider_agent_result', agentStatus: 'async_launched' }
    })
    expect(launch.agentId).toBeUndefined()
    expect(launch).not.toHaveProperty('tokensIn')

    const [started] = normalizeSdkMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'task-agent-1',
      tool_use_id: 'agent-bg',
      description: '检查 Provider',
      subagent_type: 'Explore',
      usage: { total_tokens: 100, tool_uses: 1, duration_ms: 20 }
    }, c)
    const [progress] = normalizeSdkMessage({
      type: 'system',
      subtype: 'task_progress',
      task_id: 'task-agent-1',
      last_tool_name: 'Read',
      summary: '正在读取配置',
      usage: { total_tokens: 200, tool_uses: 2, duration_ms: 40 }
    }, c)
    const [notification] = normalizeSdkMessage({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'task-agent-1',
      status: 'stopped',
      summary: '用户停止',
      usage: { total_tokens: 300, tool_uses: 3, duration_ms: 60 }
    }, c)

    expect(started).toMatchObject({
      kind: 'harness',
      stage: 'agent_activity',
      toolUseId: 'agent-bg',
      input: { activity: 'task_started', taskId: 'task-agent-1' }
    })
    expect(progress).toMatchObject({
      kind: 'harness',
      stage: 'agent_activity',
      toolUseId: 'agent-bg',
      input: { activity: 'task_progress', taskId: 'task-agent-1', lastToolName: 'Read' }
    })
    expect(notification).toMatchObject({
      kind: 'tool',
      stage: 'tool_result',
      tool: 'Agent',
      toolUseId: 'agent-bg',
      isError: false,
      runtimeMetadata: { source: 'provider_task_notification', agentStatus: 'stopped', taskId: 'task-agent-1' }
    })
    for (const item of [started, progress, notification]) {
      expect(item).not.toHaveProperty('tokensIn')
      expect(item).not.toHaveProperty('durationMs')
    }
    expect(normalizeSdkMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'bash-task',
      tool_use_id: 'not-an-agent',
      description: '后台 shell'
    }, c)).toEqual([])
  })

  it.each(['cancelled', 'canceled', 'interrupted', 'killed'])('把 Provider Agent 终态 %s 归一为 stopped，并保留原始状态', (providerStatus) => {
    const c = ctx()
    normalizeSdkMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'agent-cancel', name: 'Agent', input: { description: '后台任务' } }] }
    }, c)
    normalizeSdkMessage({
      type: 'system', subtype: 'task_started', task_id: 'task-cancel', tool_use_id: 'agent-cancel'
    }, c)

    const [terminal] = normalizeSdkMessage({
      type: 'system', subtype: 'task_notification', task_id: 'task-cancel', status: providerStatus, summary: '已结束'
    }, c)

    expect(terminal).toMatchObject({
      kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'agent-cancel', isError: false,
      runtimeMetadata: {
        source: 'provider_task_notification',
        agentStatus: 'stopped',
        providerAgentStatus: providerStatus,
        taskId: 'task-cancel'
      }
    })
  })

  it('保留 remote_launched 判别状态', () => {
    const c = ctx()
    normalizeSdkMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'agent-remote', name: 'Agent', input: { description: '远程检查' } }] }
    }, c)
    const [result] = normalizeSdkMessage({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'agent-remote', content: 'remote launched' }] },
      tool_use_result: { status: 'remote_launched', taskId: 'remote-task-1' }
    }, c)
    expect(result.runtimeMetadata).toMatchObject({ agentStatus: 'remote_launched' })
  })

  it('多个 tool_result 共用无 toolUseId 的 outer result 时不猜 Agent 状态归属', () => {
    const c = ctx()
    normalizeSdkMessage({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', id: 'agent-a', name: 'Agent', input: { description: 'A' } },
          { type: 'tool_use', id: 'agent-b', name: 'Agent', input: { description: 'B' } }
        ]
      }
    }, c)
    const results = normalizeSdkMessage({
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'agent-a', content: 'a' },
          { type: 'tool_result', tool_use_id: 'agent-b', content: 'b' }
        ]
      },
      tool_use_result: { status: 'async_launched', agentId: 'ambiguous' }
    }, c)

    expect(results).toHaveLength(2)
    expect(results.every((result) => result.runtimeMetadata?.agentStatus == null)).toBe(true)
  })

  it('Claude/Qoder MCP 即使 shell exit 0，业务 success=false 仍标记失败', () => {
    const c = ctx()
    normalizeSdkMessage(
      {
        type: 'assistant',
        message: {
          content: [{
            type: 'tool_use',
            id: 'mcp-failed',
            name: 'Bash',
            input: { command: 'mcporter call workitem.query --args \'{}\'' }
          }]
        }
      },
      c
    )
    const result = normalizeSdkMessage(
      {
        type: 'user',
        message: {
          content: [{
            type: 'tool_result',
            tool_use_id: 'mcp-failed',
            content: '{"success":false,"error":"permission denied"}',
            is_error: false
          }]
        }
      },
      c
    )[0]
    expect(result).toMatchObject({
      toolUseId: 'mcp-failed',
      isMcp: true,
      output: '{"success":false,"error":"permission denied"}',
      isError: true
    })
  })

  it('skill 注入 user message 生成 skill 事件', () => {
    const evs = normalizeSdkMessage(
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'text',
              text: 'Base directory for this skill: /Users/x/sample-workspace/.claude/skills/workflow-orchestrator\n\n# workflow-orchestrator'
            }
          ]
        }
      },
      ctx()
    )
    expect(evs[0]).toMatchObject({ kind: 'skill', stage: 'skill:workflow-orchestrator', name: 'workflow-orchestrator', tool: 'Skill' })
  })

  it('不把 Read 的 Skill 文件路径误报为 Skill 执行', () => {
    const filePath = '/Users/x/sample-workspace/.claude/skills/consumer-doc/SKILL.md'
    const evs = normalizeSdkMessage(
      {
        type: 'assistant',
        message: {
          id: 'msg_skill_read',
          content: [{ type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: filePath } }]
        }
      },
      ctx()
    )
    expect(evs).toHaveLength(1)
    expect(evs[0]).toMatchObject({ kind: 'tool', tool: 'Read', toolUseId: 'read-1', filePath })
  })

  it('不把 Bash 命令中的 Skill 路径误报为 Skill 执行', () => {
    const evs = normalizeSdkMessage(
      {
        type: 'assistant',
        message: {
          content: [{
            type: 'tool_use',
            id: 'bash-1',
            name: 'Bash',
            input: { command: 'cat .claude/skills/consumer-doc/SKILL.md' }
          }]
        }
      },
      ctx()
    )
    expect(evs).toHaveLength(1)
    expect(evs[0]).toMatchObject({ kind: 'tool', tool: 'Bash', toolUseId: 'bash-1' })
  })

  it('SDK hook_response 生成 hook 事件', () => {
    const evs = normalizeSdkMessage(
      {
        type: 'system',
        subtype: 'hook_response',
        hook_id: 'hk-1',
        hook_name: 'branch-check-hook.sh',
        hook_event: 'PreToolUse',
        output: 'branch ok',
        stdout: 'branch ok',
        stderr: '',
        exit_code: 0,
        outcome: 'success',
        duration_ms: 348,
        session_id: 'sess-1'
      },
      ctx()
    )
    expect(evs[0]).toMatchObject({
      kind: 'hook',
      stage: 'hook_response',
      hookId: 'hk-1',
      hookName: 'branch-check-hook.sh',
      hookEvent: 'PreToolUse',
      hookOutcome: 'success',
      hookExitCode: 0,
      durationMs: 348,
      text: 'branch ok',
      isError: false
    })
  })

  it('未知 message 类型返回空', () => {
    expect(normalizeSdkMessage({ type: 'system', subtype: 'init' }, ctx())).toEqual([])
  })
})
