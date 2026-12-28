import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { TraceEvent } from '@shared/trace'
import { AgentsSurface } from './components/AgentsSurface'
import type { Turn } from './format'
import { deriveAgentRows } from './agent-panel'

function event(partial: Partial<TraceEvent> & Pick<TraceEvent, 'id' | 'kind' | 'stage'>): TraceEvent {
  return {
    ts: '2026-08-09T08:00:00.000Z',
    runId: 'run-1',
    ...partial
  }
}

function turn(items: TraceEvent[], partial: Partial<Turn> = {}): Turn {
  return { runId: 'run-1', userText: 'delegate', items, done: true, ...partial }
}

describe('deriveAgentRows', () => {
  it('合并 Codex spawnAgent 与 subAgentActivity，并忽略仅表示 spawn 完成的根级结果', () => {
    const items = [
      event({
        id: 'spawn',
        kind: 'agent',
        stage: 'agent:检查 Provider',
        tool: 'Agent',
        toolUseId: 'spawn-1',
        name: '检查 Provider',
        providerId: 'codex',
        runtimeProvider: 'codex_cli',
        input: {
          senderThreadId: 'thread-root',
          receiverThreadIds: ['thread-child'],
          prompt: '检查 Provider',
          model: 'gpt-5.6'
        }
      }),
      event({
        id: 'activity',
        kind: 'agent',
        stage: 'agent:alpha',
        tool: 'Agent',
        toolUseId: 'activity-1',
        agentId: 'thread-child',
        name: 'alpha',
        ts: '2026-08-09T08:00:01.000Z',
        providerId: 'codex',
        runtimeProvider: 'codex_cli',
        input: { activity: 'started', agentThreadId: 'thread-child', agentPath: '/root/alpha' }
      }),
      event({
        id: 'bash',
        kind: 'tool',
        stage: 'tool:Bash',
        tool: 'Bash',
        toolUseId: 'bash-1',
        agentId: 'thread-child',
        parentToolUseId: 'spawn-1',
        ts: '2026-08-09T08:00:02.000Z',
        providerId: 'codex',
        runtimeProvider: 'codex_cli',
        input: { command: 'pwd' }
      }),
      event({
        id: 'bash-result',
        kind: 'tool',
        stage: 'tool_result',
        tool: 'Bash',
        toolUseId: 'bash-1',
        agentId: 'thread-child',
        ts: '2026-08-09T08:00:03.000Z',
        providerId: 'codex',
        runtimeProvider: 'codex_cli',
        output: '/repo'
      }),
      event({
        id: 'spawn-ack',
        kind: 'tool',
        stage: 'tool_result',
        tool: 'Agent',
        toolUseId: 'spawn-1',
        ts: '2026-08-09T08:00:04.000Z',
        providerId: 'codex',
        runtimeProvider: 'codex_cli',
        output: '{}'
      }),
      event({
        id: 'child-result',
        kind: 'tool',
        stage: 'tool_result',
        tool: 'Agent',
        toolUseId: 'spawn-1',
        agentId: 'thread-child',
        ts: '2026-08-09T08:00:05.000Z',
        providerId: 'codex',
        runtimeProvider: 'codex_cli',
        output: '{"status":"completed"}'
      })
    ]

    const rows = deriveAgentRows([turn(items)], { busy: false })

    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: 'thread-child',
      name: '检查 Provider',
      model: 'gpt-5.6',
      providerId: 'codex',
      status: 'completed',
      statusSource: 'tool_result',
      toolCount: 1
    })
    expect(rows[0].terminalEvent?.id).toBe('child-result')
    expect(rows[0].recentActivity.map((activity) => activity.label)).toContain('Bash · pwd')
  })

  it('Codex 子 Agent 的嵌套 spawn ack 不会提前结束父 Agent', () => {
    const items = [
      event({
        id: 'parent-spawn', kind: 'agent', stage: 'agent:parent', tool: 'Agent', toolUseId: 'parent-spawn',
        name: 'parent', providerId: 'codex', runtimeProvider: 'codex_cli',
        input: { senderThreadId: 'thread-root', receiverThreadIds: ['thread-parent'] }
      }),
      event({
        id: 'nested-spawn', kind: 'agent', stage: 'agent:grandchild', tool: 'Agent', toolUseId: 'nested-spawn',
        agentId: 'thread-parent', name: 'grandchild', ts: '2026-08-09T08:00:01.000Z',
        providerId: 'codex', runtimeProvider: 'codex_cli',
        input: { senderThreadId: 'thread-parent', receiverThreadIds: ['thread-grandchild'] }
      }),
      event({
        id: 'nested-ack', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'nested-spawn',
        agentId: 'thread-parent', ts: '2026-08-09T08:00:02.000Z', providerId: 'codex', runtimeProvider: 'codex_cli'
      }),
      event({
        id: 'grandchild-result', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'nested-spawn',
        agentId: 'thread-grandchild', ts: '2026-08-09T08:00:03.000Z', providerId: 'codex', runtimeProvider: 'codex_cli',
        runtimeMetadata: { source: 'codex_child_turn', agentStatus: 'completed' }
      })
    ]

    const rows = deriveAgentRows([turn(items, { done: false })], { busy: true })
    const parent = rows.find((row) => row.id === 'thread-parent')
    const grandchild = rows.find((row) => row.id === 'thread-grandchild')

    expect(parent).toMatchObject({ status: 'running', statusSource: 'active_turn', depth: 0 })
    expect(parent?.terminalEvent).toBeUndefined()
    expect(parent?.recentActivity.map((activity) => activity.label)).toContain('子 Agent 已启动')
    expect(grandchild).toMatchObject({
      parentId: 'thread-parent',
      status: 'completed',
      statusSource: 'tool_result',
      depth: 1
    })
    expect(grandchild?.terminalEvent?.id).toBe('grandchild-result')
  })

  it('按 Claude parentToolUseId 归属工具与嵌套 Agent，不把内层工具算给外层', () => {
    const items = [
      event({
        id: 'outer', kind: 'agent', stage: 'agent:Explore', tool: 'Task', toolUseId: 'outer', name: 'Explore',
        providerId: 'claude', runtimeProvider: 'claude_sdk'
      }),
      event({
        id: 'inner', kind: 'agent', stage: 'agent:reviewer', tool: 'Task', toolUseId: 'inner', name: 'reviewer',
        parentToolUseId: 'outer', ts: '2026-08-09T08:00:01.000Z', providerId: 'claude', runtimeProvider: 'claude_sdk'
      }),
      event({
        id: 'read', kind: 'tool', stage: 'tool:Read', tool: 'Read', toolUseId: 'read', parentToolUseId: 'outer',
        ts: '2026-08-09T08:00:02.000Z', providerId: 'claude', runtimeProvider: 'claude_sdk'
      }),
      event({
        id: 'grep', kind: 'tool', stage: 'tool:Grep', tool: 'Grep', toolUseId: 'grep', parentToolUseId: 'inner',
        ts: '2026-08-09T08:00:03.000Z', providerId: 'claude', runtimeProvider: 'claude_sdk'
      }),
      event({
        id: 'inner-result', kind: 'tool', stage: 'tool_result', tool: 'Task', toolUseId: 'inner',
        ts: '2026-08-09T08:00:04.000Z', providerId: 'claude', runtimeProvider: 'claude_sdk', output: 'reviewed'
      }),
      event({
        id: 'outer-result', kind: 'tool', stage: 'tool_result', tool: 'Task', toolUseId: 'outer',
        ts: '2026-08-09T08:00:05.000Z', providerId: 'claude', runtimeProvider: 'claude_sdk', output: 'explored'
      })
    ]

    const rows = deriveAgentRows([turn(items)], { busy: false })
    const outer = rows.find((row) => row.id === 'run-1:outer')
    const inner = rows.find((row) => row.id === 'run-1:inner')

    expect(rows.map((row) => row.id)).toEqual(['run-1:outer', 'run-1:inner'])
    expect(outer).toMatchObject({ status: 'completed', toolCount: 1, depth: 0 })
    expect(inner).toMatchObject({ parentId: 'run-1:outer', status: 'completed', toolCount: 1, depth: 1 })
    expect(outer?.recentActivity.map((activity) => activity.label)).toContain('启动子 Agent · reviewer')
  })

  it('结果先于启动事件到达时仍按 toolUseId 得到真实终态', () => {
    const rows = deriveAgentRows([turn([
      event({
        id: 'result', kind: 'tool', stage: 'tool_result', tool: 'Task', toolUseId: 'late-start',
        ts: '2026-08-09T08:00:02.000Z', providerId: 'claude', runtimeProvider: 'claude_sdk', output: 'done'
      }),
      event({
        id: 'start', kind: 'agent', stage: 'agent:research', tool: 'Task', toolUseId: 'late-start', name: 'research',
        ts: '2026-08-09T08:00:01.000Z', providerId: 'claude', runtimeProvider: 'claude_sdk'
      })
    ])], { busy: false })

    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: 'run-1:late-start', status: 'completed' })
    expect(rows[0].startedAt).toBe('2026-08-09T08:00:01.000Z')
    expect(rows[0].completedAt).toBe('2026-08-09T08:00:02.000Z')
  })

  it.each(['async_launched', 'remote_launched'])('%s 只是启动回执，不是 Agent 终态', (agentStatus) => {
    const active = turn([
      event({
        id: 'start', kind: 'agent', stage: 'agent:research', tool: 'Agent', toolUseId: 'background', name: 'research'
      }),
      event({
        id: 'launch', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'background',
        ts: '2026-08-09T08:00:01.000Z', runtimeMetadata: { agentStatus }
      }),
      event({
        id: 'task-started', kind: 'harness', stage: 'agent_activity', tool: 'Agent', toolUseId: 'background',
        ts: '2026-08-09T08:00:02.000Z', input: { activity: 'task_started' },
        runtimeMetadata: { agentStatus: 'running' }
      })
    ], { done: false })

    const [row] = deriveAgentRows([active], { busy: true })
    expect(row).toMatchObject({ status: 'running', statusSource: 'active_turn' })
    expect(row.terminalEvent).toBeUndefined()
    expect(row.recentActivity.map((activity) => activity.label)).not.toContain('Agent 完成')
  })

  it.each([
    ['completed', 'completed', 'tool_result', 'Agent 完成'],
    ['failed', 'failed', 'tool_error', 'Agent 失败'],
    ['stopped', 'stopped', 'tool_stopped', 'Agent 已停止'],
    ['cancelled', 'stopped', 'tool_stopped', 'Agent 已停止'],
    ['interrupted', 'stopped', 'tool_stopped', 'Agent 已停止']
  ])('把 Provider %s 终态投影为真实状态', (agentStatus, status, statusSource, activity) => {
    const [row] = deriveAgentRows([turn([
      event({ id: 'start', kind: 'agent', stage: 'agent:worker', tool: 'Agent', toolUseId: 'worker', name: 'worker' }),
      event({
        id: 'result', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'worker',
        ts: '2026-08-09T08:00:01.000Z', runtimeMetadata: { agentStatus }
      })
    ])], { busy: false })

    expect(row).toMatchObject({ status, statusSource })
    expect(row.recentActivity[0]?.label).toBe(activity)
  })

  it('优先显示 Provider 的 Agent invocation name，而不是泛化类型名', () => {
    const [row] = deriveAgentRows([turn([
      event({
        id: 'start', kind: 'agent', stage: 'agent:general-purpose', tool: 'Agent', toolUseId: 'named',
        name: 'general-purpose', input: { name: 'judge-writer', description: 'Write judge paper article' }
      }),
      event({
        id: 'result', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'named',
        ts: '2026-08-09T08:00:01.000Z', runtimeMetadata: { agentStatus: 'completed' }
      })
    ])], { busy: false })

    expect(row).toMatchObject({ name: 'judge-writer', status: 'completed' })
  })

  it('并发 Agent 只给有终态证据的行定性，其余继续保持 unknown', () => {
    const starts = ['a', 'b', 'c', 'd'].map((id) => event({
      id: `start-${id}`, kind: 'agent', stage: `agent:${id}`, tool: 'Agent', toolUseId: `agent-${id}`, name: id
    }))
    const rows = deriveAgentRows([turn([
      ...starts,
      event({
        id: 'stopped-a', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'agent-a',
        ts: '2026-08-09T08:00:01.000Z', runtimeMetadata: { agentStatus: 'stopped' }
      }),
      event({
        id: 'failed-b', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'agent-b', isError: true,
        ts: '2026-08-09T08:00:02.000Z', runtimeMetadata: { agentStatus: 'failed' }
      })
    ])], { busy: false })

    expect(rows.map((row) => [row.name, row.status])).toEqual([
      ['a', 'stopped'], ['b', 'failed'], ['c', 'unknown'], ['d', 'unknown']
    ])
  })

  it('历史 turn 缺少 Agent 终态时保持 unknown，即使外部 busy 暂时为 true', () => {
    const historical = turn([
      event({ id: 'start', kind: 'agent', stage: 'agent:Explore', tool: 'Task', toolUseId: 'orphan', name: 'Explore' })
    ], { done: true })

    const rows = deriveAgentRows([historical], { busy: true })

    expect(rows[0]).toMatchObject({ status: 'unknown', statusSource: 'missing_terminal' })
    expect(rows[0].terminalEvent).toBeUndefined()
    const html = renderToStaticMarkup(createElement(AgentsSurface, { turns: [historical], busy: true }))
    expect(html).toContain('状态未知')
    expect(html).not.toContain('已完成')
  })

  it('仅把当前未结束 turn 中有真实事件的 Agent 标为 running，并渲染反假数据口径', () => {
    const active = turn([
      event({ id: 'start', kind: 'agent', stage: 'agent:active', tool: 'Task', toolUseId: 'active', name: 'active' }),
      event({
        id: 'read', kind: 'tool', stage: 'tool:Read', tool: 'Read', toolUseId: 'read', parentToolUseId: 'active',
        ts: '2026-08-09T08:00:01.000Z'
      })
    ], { done: false })

    const rows = deriveAgentRows([active], { busy: true })
    const html = renderToStaticMarkup(createElement(AgentsSurface, { turns: [active], busy: true }))

    expect(rows[0]).toMatchObject({ status: 'running', statusSource: 'active_turn', toolCount: 1 })
    expect(html).toContain('运行中')
    expect(html).toContain('1 个工具调用')
    expect(html).not.toContain('agents-evidence-note')
    expect(html).not.toContain('0 Token')
    expect(html).not.toContain('100%')
  })


  it('distinguishes waiting and temporarily lost children from running and ended rows', () => {
    const waiting = turn([
      event({ id: 'start', kind: 'agent', stage: 'agent:wait', tool: 'Agent', toolUseId: 'wait', name: 'wait' }),
      event({ id: 'wait', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'wait',
        ts: '2026-08-09T08:00:01.000Z', runtimeMetadata: { agentStatus: 'waiting' } })
    ], { done: false })
    const [waitRow] = deriveAgentRows([waiting], { busy: true })
    expect(waitRow).toMatchObject({ status: 'waiting', statusSource: 'provider_waiting' })
    expect(waitRow.terminalEvent).toBeUndefined()
    const waitHtml = renderToStaticMarkup(createElement(AgentsSurface, { turns: [waiting], busy: true }))
    expect(waitHtml).toContain('等待中')
    expect(waitHtml).toContain('等待 1')
    expect(waitHtml).not.toContain('状态未知')

    const lost = turn([
      event({ id: 'start', kind: 'agent', stage: 'agent:lost', tool: 'Agent', toolUseId: 'lost', name: 'lost' }),
      event({ id: 'lost', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'lost',
        ts: '2026-08-09T08:00:01.000Z', runtimeMetadata: { agentStatus: 'disconnected' } })
    ], { done: false })
    const [lostRow] = deriveAgentRows([lost], { busy: false })
    expect(lostRow).toMatchObject({ status: 'lost', statusSource: 'provider_lost' })
    expect(lostRow.terminalEvent).toBeUndefined()
    const lostHtml = renderToStaticMarkup(createElement(AgentsSurface, { turns: [lost], busy: false }))
    expect(lostHtml).toContain('已失联')
    expect(lostHtml).toContain('失联 1')
    expect(lostHtml).not.toContain('已完成')
    expect(lostHtml).not.toContain('运行中')
  })

  it.each(['waiting', 'disconnected'] as const)('父 turn 已结束或报错时仍保留 Provider 上报的 %s 状态，不推断子 Agent 终态', (agentStatus) => {
    const expectedStatus = agentStatus === 'waiting' ? 'waiting' : 'lost'
    const expectedSource = agentStatus === 'waiting' ? 'provider_waiting' : 'provider_lost'
    for (const finishing of [{ done: true }, { done: true, error: 'provider failed' }] as const) {
      const finished = turn([
        event({ id: 'start', kind: 'agent', stage: 'agent:worker', tool: 'Agent', toolUseId: 'worker', name: 'worker' }),
        event({ id: 'pending', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'worker',
          ts: '2026-08-09T08:00:01.000Z', runtimeMetadata: { source: 'provider_agent_result', agentStatus } })
      ], finishing)

      const [row] = deriveAgentRows([finished], { busy: false })
      expect(row).toMatchObject({ id: 'run-1:worker', status: expectedStatus, statusSource: expectedSource })
      expect(row.terminalEvent).toBeUndefined()
      const html = renderToStaticMarkup(createElement(AgentsSurface, { turns: [finished], busy: false }))
      expect(html).toContain(agentStatus === 'waiting' ? '等待中' : '已失联')
      expect(html).not.toContain('状态未知')
    }
  })

  it('keeps the current active run running when an earlier run reported waiting or lost', () => {
    for (const agentStatus of ['waiting', 'disconnected']) {
      const earlier = turn([
        event({ id: 'start', kind: 'agent', stage: 'agent:worker', tool: 'Agent', toolUseId: 'worker',
          runId: 'run-1', agentId: 'child-1', name: 'worker' }),
        event({ id: 'stale', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'worker',
          runId: 'run-1', agentId: 'child-1', ts: '2026-08-09T08:00:01.000Z', runtimeMetadata: { agentStatus } })
      ], { runId: 'run-1', done: true })
      const current = turn([
        event({ id: 'current-tool', kind: 'tool', stage: 'tool:Read', tool: 'Read', toolUseId: 'read',
          runId: 'run-2', agentId: 'child-1', ts: '2026-08-09T08:00:02.000Z' })
      ], { runId: 'run-2', done: false })

      const rows = deriveAgentRows([earlier, current], { busy: true })
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ id: 'child-1', status: 'running', statusSource: 'active_turn' })
      const html = renderToStaticMarkup(createElement(AgentsSurface, { turns: [earlier, current], busy: true }))
      expect(html).toContain('data-status="running"')
      expect(html).toContain('运行 1')
      expect(html).not.toContain('data-status="waiting"')
      expect(html).not.toContain('data-status="lost"')
      expect(html).not.toContain('等待 1')
      expect(html).not.toContain('失联 1')
    }
  })

  it('still reports waiting and lost when the current active run carries that Provider status', () => {
    const waiting = turn([
      event({ id: 'start', kind: 'agent', stage: 'agent:wait', tool: 'Agent', toolUseId: 'wait',
        runId: 'run-2', agentId: 'wait-agent', name: 'wait' }),
      event({ id: 'wait', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'wait',
        runId: 'run-2', agentId: 'wait-agent', ts: '2026-08-09T08:00:01.000Z', runtimeMetadata: { agentStatus: 'waiting' } })
    ], { runId: 'run-2', done: false })
    const [waitRow] = deriveAgentRows([turn([], { runId: 'run-1', done: true }), waiting], { busy: true })
    expect(waitRow).toMatchObject({ status: 'waiting', statusSource: 'provider_waiting' })

    const lost = turn([
      event({ id: 'start', kind: 'agent', stage: 'agent:lost', tool: 'Agent', toolUseId: 'lost',
        runId: 'run-2', agentId: 'lost-agent', name: 'lost' }),
      event({ id: 'lost', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'lost',
        runId: 'run-2', agentId: 'lost-agent', ts: '2026-08-09T08:00:01.000Z', runtimeMetadata: { agentStatus: 'disconnected' } })
    ], { runId: 'run-2', done: false })
    const [lostRow] = deriveAgentRows([turn([], { runId: 'run-1', done: true }), lost], { busy: true })
    expect(lostRow).toMatchObject({ status: 'lost', statusSource: 'provider_lost' })
  })

  it('同一 run 的等待 Agent 在后续子 Agent 工具活动后恢复运行中', () => {
    const active = turn([
      event({ id: 'start', kind: 'agent', stage: 'agent:worker', tool: 'Agent', toolUseId: 'worker', name: 'worker' }),
      event({ id: 'wait', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'worker',
        ts: '2026-08-09T08:00:01.000Z',
        runtimeMetadata: { source: 'provider_agent_result', agentStatus: 'waiting' } }),
      event({ id: 'child-bash', kind: 'tool', stage: 'tool:Bash', tool: 'Bash', toolUseId: 'bash-1',
        parentToolUseId: 'worker', ts: '2026-08-09T08:00:02.000Z', input: { command: 'pwd' } }),
      event({ id: 'child-bash-result', kind: 'tool', stage: 'tool_result', tool: 'Bash', toolUseId: 'bash-1',
        ts: '2026-08-09T08:00:03.000Z', output: '/repo' })
    ], { done: false })

    const [row] = deriveAgentRows([active], { busy: true })
    expect(row).toMatchObject({ status: 'running', statusSource: 'active_turn', toolCount: 1 })
    expect(row.updatedAt).toBe('2026-08-09T08:00:03.000Z')
    const html = renderToStaticMarkup(createElement(AgentsSurface, { turns: [active], busy: true }))
    expect(html).toContain('data-status="running"')
    expect(html).toContain('运行 1')
    expect(html).not.toContain('data-status="waiting"')
    expect(html).not.toContain('等待 1')
  })

  it.each(['waiting', 'disconnected'] as const)('同一 run 的 %s 状态被后续同 Agent 工具活动清除', (agentStatus) => {
    const active = turn([
      event({ id: 'start', kind: 'agent', stage: 'agent:worker', tool: 'Agent', toolUseId: 'worker',
        agentId: 'child-1', name: 'worker' }),
      event({ id: 'pending', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'worker',
        agentId: 'child-1', ts: '2026-08-09T08:00:01.000Z',
        runtimeMetadata: { source: 'provider_agent_result', agentStatus } }),
      event({ id: 'child-read', kind: 'tool', stage: 'tool:Read', tool: 'Read', toolUseId: 'read-1',
        agentId: 'child-1', ts: '2026-08-09T08:00:02.000Z', input: { file_path: 'README.md' } }),
      event({ id: 'child-read-result', kind: 'tool', stage: 'tool_result', tool: 'Read', toolUseId: 'read-1',
        agentId: 'child-1', ts: '2026-08-09T08:00:03.000Z', output: 'ok' })
    ], { done: false })

    const [row] = deriveAgentRows([active], { busy: true })
    expect(row).toMatchObject({ id: 'child-1', status: 'running', statusSource: 'active_turn', toolCount: 1 })
    const html = renderToStaticMarkup(createElement(AgentsSurface, { turns: [active], busy: true }))
    expect(html).toContain('data-status="running"')
    expect(html).toContain('运行 1')
    expect(html).not.toContain('data-status="waiting"')
    expect(html).not.toContain('data-status="lost"')
    expect(html).not.toContain('等待 1')
    expect(html).not.toContain('失联 1')
  })

  it('同一 run 的迟到、兄弟 Agent 与根级事件不会清除当前等待或失联', () => {
    for (const agentStatus of ['waiting', 'disconnected'] as const) {
      const earlier = turn([
        event({ id: 'older-run-tool', kind: 'tool', stage: 'tool:Read', tool: 'Read', toolUseId: 'old-read',
          runId: 'run-1', agentId: 'child-1', ts: '2026-08-09T08:00:09.000Z' })
      ], { runId: 'run-1', done: true })
      const current = turn([
        event({ id: 'start-1', kind: 'agent', stage: 'agent:child-1', tool: 'Agent', toolUseId: 'worker-1',
          runId: 'run-2', agentId: 'child-1', name: 'child-1', ts: '2026-08-09T08:00:00.000Z' }),
        event({ id: 'start-2', kind: 'agent', stage: 'agent:child-2', tool: 'Agent', toolUseId: 'worker-2',
          runId: 'run-2', agentId: 'child-2', name: 'child-2', ts: '2026-08-09T08:00:00.000Z' }),
        event({ id: 'pending', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'worker-1',
          runId: 'run-2', agentId: 'child-1', ts: '2026-08-09T08:00:05.000Z',
          runtimeMetadata: { source: 'provider_agent_result', agentStatus } }),
        event({ id: 'sibling-tool', kind: 'tool', stage: 'tool:Read', tool: 'Read', toolUseId: 'sibling-read',
          runId: 'run-2', agentId: 'child-2', ts: '2026-08-09T08:00:06.000Z' }),
        event({ id: 'root-tool', kind: 'tool', stage: 'tool:Bash', tool: 'Bash', toolUseId: 'root-bash',
          runId: 'run-2', ts: '2026-08-09T08:00:07.000Z', input: { command: 'pwd' } }),
        event({ id: 'late-child-1', kind: 'tool', stage: 'tool_result', tool: 'Read', toolUseId: 'late-read',
          runId: 'run-2', agentId: 'child-1', ts: '2026-08-09T08:00:01.000Z', output: 'late' })
      ], { runId: 'run-2', done: false })

      const rows = deriveAgentRows([earlier, current], { busy: true })
      expect(rows.map((row) => [row.id, row.status, row.statusSource])).toEqual([
        ['child-1', agentStatus === 'waiting' ? 'waiting' : 'lost', agentStatus === 'waiting' ? 'provider_waiting' : 'provider_lost'],
        ['child-2', 'running', 'active_turn']
      ])
    }
  })

  it.each([
    ['waiting', 'waiting', 'provider_waiting'],
    ['disconnected', 'lost', 'provider_lost']
  ] as const)('当前 run 的 %s 状态不被旧 run 更晚时间戳的 agentStatus 覆盖', (currentStatus, expectedStatus, expectedSource) => {
    const earlier = turn([
      event({ id: 'old-start', kind: 'agent', stage: 'agent:worker', tool: 'Agent', toolUseId: 'worker',
        runId: 'run-1', agentId: 'child-1', name: 'worker', ts: '2026-08-09T08:00:00.000Z' }),
      event({ id: 'old-completed', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'worker',
        runId: 'run-1', agentId: 'child-1', ts: '2026-08-09T08:00:09.000Z',
        runtimeMetadata: { agentStatus: 'completed' } })
    ], { runId: 'run-1', done: true })
    const current = turn([
      event({ id: 'new-start', kind: 'agent', stage: 'agent:worker', tool: 'Agent', toolUseId: 'worker',
        runId: 'run-2', agentId: 'child-1', name: 'worker', ts: '2026-08-09T08:00:00.000Z' }),
      event({ id: 'new-pending', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'worker',
        runId: 'run-2', agentId: 'child-1', ts: '2026-08-09T08:00:05.000Z',
        runtimeMetadata: { source: 'provider_agent_result', agentStatus: currentStatus } })
    ], { runId: 'run-2', done: false })

    const rows = deriveAgentRows([earlier, current], { busy: true })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: 'child-1', status: expectedStatus, statusSource: expectedSource })
    expect(rows[0].terminalEvent).toBeUndefined()
    const html = renderToStaticMarkup(createElement(AgentsSurface, { turns: [earlier, current], busy: true }))
    expect(html).toContain(`data-status="${expectedStatus}"`)
    expect(html).toContain(expectedStatus === 'waiting' ? '等待 1' : '失联 1')
    expect(html).not.toContain('data-status="running"')
    expect(html).not.toContain('运行 1')
  })

  it('缺 runId 的事件不能凭更晚时间戳覆盖当前 run，也不能独自生成等待或失联态', () => {
    const current = turn([
      event({ id: 'new-start', kind: 'agent', stage: 'agent:worker', tool: 'Agent', toolUseId: 'worker',
        runId: 'run-2', agentId: 'child-1', name: 'worker', ts: '2026-08-09T08:00:00.000Z' }),
      event({ id: 'new-pending', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'worker',
        runId: 'run-2', agentId: 'child-1', ts: '2026-08-09T08:00:05.000Z',
        runtimeMetadata: { agentStatus: 'waiting' } })
    ], { runId: 'run-2', done: false })
    const legacy = event({ id: 'legacy', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'legacy',
      agentId: 'child-1', ts: '2026-08-09T08:00:09.000Z', runtimeMetadata: { agentStatus: 'waiting' } })
    delete (legacy as { runId?: string }).runId
    const earlier = turn([legacy], { runId: 'run-legacy', done: true })

    const rows = deriveAgentRows([earlier, current], { busy: true })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: 'child-1', status: 'waiting', statusSource: 'provider_waiting' })

    const [legacyOnly] = deriveAgentRows([earlier], { busy: false })
    expect(legacyOnly).toMatchObject({ id: 'child-1', status: 'unknown', statusSource: 'missing_terminal' })
  })

  it.each(['waiting', 'disconnected'] as const)('旧 run 更晚时间戳的 %s 不会遮盖当前 run 已完成的终态', (agentStatus) => {
    const earlier = turn([
      event({ id: 'old-start', kind: 'agent', stage: 'agent:worker', tool: 'Agent', toolUseId: 'worker',
        runId: 'run-1', agentId: 'child-1', name: 'worker', ts: '2026-08-09T08:00:00.000Z' }),
      event({ id: 'old-pending', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'worker',
        runId: 'run-1', agentId: 'child-1', ts: '2026-08-09T08:00:09.000Z',
        runtimeMetadata: { agentStatus } })
    ], { runId: 'run-1', done: true })
    const current = turn([
      event({ id: 'new-start', kind: 'agent', stage: 'agent:worker', tool: 'Agent', toolUseId: 'worker',
        runId: 'run-2', agentId: 'child-1', name: 'worker', ts: '2026-08-09T08:00:00.000Z' }),
      event({ id: 'new-completed', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'worker',
        runId: 'run-2', agentId: 'child-1', ts: '2026-08-09T08:00:05.000Z',
        runtimeMetadata: { agentStatus: 'completed' } })
    ], { runId: 'run-2', done: false })

    const [row] = deriveAgentRows([earlier, current], { busy: true })
    expect(row).toMatchObject({ id: 'child-1', status: 'completed', statusSource: 'tool_result' })
    expect(row.terminalEvent?.id).toBe('new-completed')
  })

  it('同一 run 的终态仍优先于更早的等待证据', () => {
    const [row] = deriveAgentRows([turn([
      event({ id: 'start', kind: 'agent', stage: 'agent:worker', tool: 'Agent', toolUseId: 'worker', name: 'worker' }),
      event({ id: 'wait', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'worker',
        ts: '2026-08-09T08:00:01.000Z', runtimeMetadata: { agentStatus: 'waiting' } }),
      event({ id: 'done', kind: 'tool', stage: 'tool_result', tool: 'Agent', toolUseId: 'worker',
        ts: '2026-08-09T08:00:02.000Z', runtimeMetadata: { agentStatus: 'completed' } })
    ], { done: false })], { busy: true })

    expect(row).toMatchObject({ status: 'completed', statusSource: 'tool_result' })
    expect(row.terminalEvent?.id).toBe('done')
  })

  it('drops redaction placeholders from Agent names and activity details without inventing text', () => {
    const [row] = deriveAgentRows([turn([
      event({ id: 'start', kind: 'agent', stage: 'agent:redacted', tool: 'Agent', toolUseId: 'worker-1',
        name: '[prompt redacted]', input: { description: '**Prompt redacted**' } })
    ])], { busy: false })
    const html = renderToStaticMarkup(createElement(AgentsSurface, { turns: [turn([row.sourceEvent])], busy: false }))
    expect(row.name).not.toMatch(/redacted/i)
    expect(html).not.toMatch(/redacted/i)
    expect(html).not.toContain('[prompt redacted]')
  })

  it('uses the tool name or a neutral activity label when the result name is redacted', () => {
    const items = [
      event({ id: 'start', kind: 'agent', stage: 'agent:review', agentId: 'worker', name: 'review' }),
      event({ id: 'read', kind: 'tool', stage: 'tool_result', agentId: 'worker', tool: 'Read', name: '[REDACTED]' }),
      event({ id: 'fail', kind: 'tool', stage: 'tool_result', agentId: 'worker', name: '[prompt redacted]', isError: true })
    ]
    const [row] = deriveAgentRows([turn(items)], { busy: true })
    expect(row.recentActivity.map(({ label }) => label)).toEqual(expect.arrayContaining(['Read 完成', '工具 失败']))
    expect(renderToStaticMarkup(createElement(AgentsSurface, { turns: [turn(items)], busy: true }))).not.toMatch(/redacted/i)
  })

  it('drops placeholders on the visible first line of a child tool detail', () => {
    const [row] = deriveAgentRows([turn([
      event({ id: 'tool', kind: 'tool', stage: 'tool:Bash', agentId: 'worker', tool: 'Bash',
        input: { command: '[prompt redacted]\nprivate detail' } })
    ])], { busy: true })
    expect(row.recentActivity[0]?.label).toBe('Bash')
  })

  it('Agent 名称和最近活动保留原文但仍限制展示长度', () => {
    const secret = 'sk-ant-abcdefghijklmnopqrstuvwxyz1234567890'
    const [row] = deriveAgentRows([turn([
      event({
        id: 'start', kind: 'agent', stage: 'agent:sensitive', tool: 'Agent', toolUseId: 'sensitive',
        name: `检查 ${secret} ${'x'.repeat(120)}`
      })
    ])], { busy: false })
    const html = renderToStaticMarkup(createElement(AgentsSurface, { turns: [turn([row.sourceEvent])], busy: false }))

    expect(row.name).toContain(secret)
    expect(row.name.length).toBeLessThanOrEqual(80)
    expect(row.recentActivity[0]?.label).toContain(secret)
    expect(html).toContain(secret)
  })
})
