import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { CollaborationEntry, CollaborationTree } from './components/CollaborationTree'
import { AgentsSurface } from './components/AgentsSurface'
import type { CollaborationControls } from './hooks/useSessionCollaboration'
import { withConversationDelegations } from './collaboration-model'

const controls: CollaborationControls = {
  current: 'b', showAgents: vi.fn(), open: vi.fn(), selectRoot: vi.fn(), selecting: false, stop: vi.fn(), stopping: false, disabled: false,
  enable: vi.fn(), enabling: false, error: undefined,
  tree: { rootId: 'r', pending: 1, roots: [], members: [
    { sessionKey: 'a', parentKey: null, title: '主任务', provider: 'pi', status: 'running', at: 1, task: null,
      target: { kind: 'conversation', conversationId: 'a' } },
    { sessionKey: 'b', parentKey: 'a', title: '排查', provider: 'codex', status: 'queued', at: 2, task: '复现错误',
      target: { kind: 'native', cwd: '/work', sessionId: 'native-b' } },
    { sessionKey: 'c', parentKey: 'b', title: '验证', provider: 'claude', status: 'unknown', at: 3, task: null, target: null }
  ] }
}

describe('协作看板', () => {
  it('单人会话没有开关、授权弹窗或停用的停止按钮', () => {
    const idle = { ...controls, tree: undefined }
    expect(renderToStaticMarkup(<CollaborationEntry controls={idle} />)).toBe('')
    expect(renderToStaticMarkup(<CollaborationTree controls={idle} />)).toBe('')
  })

  it('按派发关系展示，标明当前页和不可跳转的会话，不推断完成', () => {
    const html = renderToStaticMarkup(<AgentsSurface turns={[]} busy collaboration={controls} />)
    expect(html).toContain('2 个协作会话')
    expect(html).toContain('停止协作')
    expect(html).toContain('复现错误')
    expect(html).toMatch(/主任务[\s\S]*<ul><li>[\s\S]*aria-current="page"[\s\S]*排查[\s\S]*<ul><li>[\s\S]*验证/)
    expect(html).toContain('状态未知')
    expect(html).toContain('无法打开此会话')
    expect(html).not.toContain('已完成')
    expect(html).not.toContain('尚未观测到')
    expect(renderToStaticMarkup(<CollaborationEntry controls={controls} />)).toContain('返回主会话')
  })

  it('发送开关关闭时提供开启入口，不显示为空面板', () => {
    const off = { ...controls, tree: undefined, disabled: true }
    const html = renderToStaticMarkup(<AgentsSurface turns={[]} busy={false} collaboration={off} />)
    expect(html).toContain('跨会话协作已关闭')
    expect(html).toContain('开启跨会话协作')
    expect(renderToStaticMarkup(<CollaborationEntry controls={off} />)).toBe('')
  })

  it('协作读取失败不替换原有子 Agent 面板', () => {
    const offline = { ...controls, tree: undefined, error: '后台服务不可用' }
    const html = renderToStaticMarkup(<AgentsSurface turns={[]} busy={false} collaboration={offline} />)
    expect(html).toContain('后台服务不可用')
    expect(html).toContain('尚未观测到')
  })

  it('没有可停止任务时隐藏停止操作，主会话没有返回按钮', () => {
    const idle = { ...controls, current: 'a', tree: { ...controls.tree!, pending: 0 } }
    expect(renderToStaticMarkup(<CollaborationTree controls={idle} />)).not.toContain('停止协作')
    expect(renderToStaticMarkup(<CollaborationEntry controls={idle} />)).not.toContain('返回主会话')
  })

  it('钉在已结束的协作树上时仍列出其他进行中的协作', () => {
    const pinned = {
      ...controls,
      tree: {
        ...controls.tree!, pending: 0,
        roots: [
          { rootId: 'r', pending: 0, task: '当前协作', sessionKeys: ['a'], status: 'completed' as const, active: false },
          { rootId: 'older', pending: 2, task: '旧协作', sessionKeys: ['a', 'b'], status: 'running' as const, active: true }
        ]
      }
    }
    const html = renderToStaticMarkup(<CollaborationTree controls={pinned} />)
    expect(html).toContain('其他进行中的协作')
    expect(html).toContain('旧协作')
    expect(html).toContain('2 个任务')
    expect(html).not.toContain('当前协作')
  })

  it('有活跃协作时列出已结束的协作，计数与停止只作用于当前树', () => {
    const withHistory = {
      ...controls,
      tree: {
        ...controls.tree!, pending: 1,
        roots: [
          { rootId: 'r', pending: 1, task: '当前协作', sessionKeys: ['a', 'b'], status: 'running' as const, active: true },
          { rootId: 'other-active', pending: 2, task: '并行协作', sessionKeys: ['a', 'c'], status: 'running' as const, active: true },
          { rootId: 'finished', pending: 0, task: '合并 PR 449 到 main', sessionKeys: ['a', 'd'], status: 'completed' as const, active: false }
        ]
      }
    }
    const html = renderToStaticMarkup(<CollaborationTree controls={withHistory} />)
    expect(html).toContain('其他进行中的协作')
    expect(html).toContain('并行协作')
    expect(html).toContain('已结束的协作')
    expect(html).toContain('合并 PR 449 到 main')
    expect(html).toContain('已完成')
    expect(html).toContain('1 个任务')
    expect(html).toContain('停止协作')
    expect(html).not.toContain('当前协作')
  })

  it('无活跃任务时默认展示最新已结束树，并列出其他已结束协作', () => {
    const finished = {
      ...controls,
      current: 'a',
      tree: {
        ...controls.tree!, pending: 0,
        roots: [
          { rootId: 'r', pending: 0, task: '刚结束的协作', sessionKeys: ['a', 'b'], status: 'completed' as const, active: false },
          { rootId: 'older', pending: 0, task: '更早的协作', sessionKeys: ['a', 'c'], status: 'failed' as const, active: false }
        ]
      }
    }
    const html = renderToStaticMarkup(<CollaborationTree controls={finished} />)
    expect(html).toContain('已结束的协作')
    expect(html).toContain('更早的协作')
    expect(html).toContain('失败')
    expect(html).not.toContain('停止协作')
    expect(html).not.toContain('个任务')
  })

  it('根仍在运行时即使没有待办任务也留在进行中列表', () => {
    const runningRoot = {
      ...controls,
      tree: {
        ...controls.tree!, pending: 1,
        roots: [
          { rootId: 'r', pending: 1, task: '当前协作', sessionKeys: ['a', 'b'], status: 'running' as const, active: true },
          { rootId: 'still-running', pending: 0, task: '仍在运行的主会话', sessionKeys: ['a', 'c'], status: 'running' as const, active: true }
        ]
      }
    }
    const html = renderToStaticMarkup(<CollaborationTree controls={runningRoot} />)
    expect(html).toContain('其他进行中的协作')
    expect(html).toContain('仍在运行的主会话')
    expect(html).toContain('运行中')
    expect(html).not.toContain('已结束的协作')
  })

  it('同一会话来自不同父级时分开展示各自的任务和树位置', () => {
    const duplicate = {
      ...controls,
      current: 'a',
      tree: {
        rootId: 'r', pending: 2, roots: [],
        members: [
          { rowId: 'a', parentRowId: null, sessionKey: 'a', parentKey: null, title: '主任务', provider: 'pi' as const, status: 'running' as const, at: 1, task: null,
            target: { kind: 'conversation' as const, conversationId: 'a' } },
          { rowId: 'a\0b', parentRowId: 'a', sessionKey: 'b', parentKey: 'a', title: 'B', provider: 'codex' as const, status: 'running' as const, at: 2, task: null,
            target: { kind: 'conversation' as const, conversationId: 'b' } },
          { rowId: 'a\0b\0c', parentRowId: 'a\0b', sessionKey: 'c', parentKey: 'b', title: 'C', provider: 'claude' as const, status: 'running' as const, at: 3, task: '来自 B 的任务',
            target: { kind: 'conversation' as const, conversationId: 'c' } },
          { rowId: 'a\0d', parentRowId: 'a', sessionKey: 'd', parentKey: 'a', title: 'D', provider: 'codex' as const, status: 'running' as const, at: 4, task: null,
            target: { kind: 'conversation' as const, conversationId: 'd' } },
          { rowId: 'a\0d\0c', parentRowId: 'a\0d', sessionKey: 'c', parentKey: 'd', title: 'C', provider: 'claude' as const, status: 'running' as const, at: 5, task: '来自 D 的任务',
            target: { kind: 'conversation' as const, conversationId: 'c' } }
        ]
      }
    }
    const html = renderToStaticMarkup(<CollaborationTree controls={duplicate} />)
    expect((html.match(/class="[^"]*collab-member/g) ?? []).length).toBe(5)
    expect(html).toContain('3 个协作会话')
    expect(html).toContain('来自 B 的任务')
    expect(html).toContain('来自 D 的任务')
    expect(html).toMatch(/B<\/strong>[\s\S]*?来自 B 的任务[\s\S]*?D<\/strong>[\s\S]*?来自 D 的任务/)
    expect(renderToStaticMarkup(<CollaborationEntry controls={duplicate} />)).toContain('Agents 3')
  })

  it('循环回到主会话时只统计不同的协作者', () => {
    const cycle = {
      ...controls,
      current: 'a',
      tree: {
        rootId: 'r', pending: 1, roots: [],
        members: [
          { rowId: 'a', parentRowId: null, sessionKey: 'a', parentKey: null, title: '主任务', provider: 'pi' as const, status: 'running' as const, at: 1, task: null,
            target: { kind: 'conversation' as const, conversationId: 'a' } },
          { rowId: 'a\0b', parentRowId: 'a', sessionKey: 'b', parentKey: 'a', title: 'B', provider: 'codex' as const, status: 'running' as const, at: 2, task: null,
            target: { kind: 'conversation' as const, conversationId: 'b' } },
          { rowId: 'a\0b\0a', parentRowId: 'a\0b', sessionKey: 'a', parentKey: 'b', title: '主任务', provider: 'pi' as const, status: 'running' as const, at: 3, task: null,
            target: { kind: 'conversation' as const, conversationId: 'a' } },
          { rowId: 'a\0b\0a\0b', parentRowId: 'a\0b\0a', sessionKey: 'b', parentKey: 'a', title: 'B', provider: 'codex' as const, status: 'running' as const, at: 4, task: null,
            target: { kind: 'conversation' as const, conversationId: 'b' } }
        ]
      }
    }
    expect(renderToStaticMarkup(<CollaborationTree controls={cycle} />)).toContain('1 个协作会话')
    expect(renderToStaticMarkup(<CollaborationEntry controls={cycle} />)).toContain('Agents 1')
  })

  it('同一会话的排队分支优先于较新的已完成分支参与统计', () => {
    const mixed = {
      ...controls,
      current: 'a',
      tree: {
        rootId: 'r', pending: 1, roots: [],
        members: [
          { rowId: 'a', parentRowId: null, sessionKey: 'a', parentKey: null, title: '主任务', provider: 'pi' as const, status: 'running' as const, at: 1, task: null,
            target: { kind: 'conversation' as const, conversationId: 'a' } },
          { rowId: 'a\0b', parentRowId: 'a', sessionKey: 'b', parentKey: 'a', title: 'B', provider: 'codex' as const, status: 'completed' as const, at: 40, task: null,
            target: { kind: 'conversation' as const, conversationId: 'b' } },
          { rowId: 'a\0d', parentRowId: 'a', sessionKey: 'd', parentKey: 'a', title: 'D', provider: 'codex' as const, status: 'queued' as const, at: 10, task: null,
            target: { kind: 'conversation' as const, conversationId: 'd' } },
          { rowId: 'a\0b\0c', parentRowId: 'a\0b', sessionKey: 'c', parentKey: 'b', title: 'C', provider: 'claude' as const, status: 'completed' as const, at: 50, task: null,
            target: { kind: 'conversation' as const, conversationId: 'c' } },
          { rowId: 'a\0d\0c', parentRowId: 'a\0d', sessionKey: 'c', parentKey: 'd', title: 'C', provider: 'claude' as const, status: 'queued' as const, at: 30, task: null,
            target: { kind: 'conversation' as const, conversationId: 'c' } }
        ]
      }
    }
    const html = renderToStaticMarkup(<CollaborationTree controls={mixed} />)
    expect(html).toContain('3 个协作会话')
    expect(html).toContain('2 排队中')
    expect(html).toContain('1 已完成')
  })

  it('shows Rotom delegation with real task lineage and never prints redaction placeholders', () => {
    const rotom = {
      ...controls,
      current: 'rotom-child',
      tree: {
        rootId: 'r', pending: 2, roots: [],
        members: [
          { rowId: 'root', parentRowId: null, sessionKey: 'root', parentKey: null, title: '主会话', provider: 'codex' as const,
            status: 'running' as const, at: 1, task: null, target: { kind: 'conversation' as const, conversationId: 'root' } },
          { rowId: 'root\0rotom', parentRowId: 'root', sessionKey: 'rotom-child', parentKey: 'root',
            title: '[prompt redacted]', provider: 'rotom' as never, status: 'waiting' as never, at: 2, task: '**Prompt redacted**',
            taskId: 'task-9f8e7d6c5b4a', parentRunId: 'run-parent-123456', grantId: 'grant-1',
            target: { kind: 'native' as const, cwd: '/repo', sessionId: 'rotom-session', profile: 'rotom:default' } },
          { rowId: 'root\0rotom\0lost', parentRowId: 'root\0rotom', sessionKey: 'lost-child', parentKey: 'rotom-child',
            title: '[REDACTED]', provider: 'pi' as const, status: 'lost' as never, at: 3, task: null,
            target: { kind: 'conversation' as const, conversationId: 'lost-child' } }
        ]
      }
    }
    const html = renderToStaticMarkup(<CollaborationTree controls={rotom} />)
    expect(/redacted/i.test(html)).toBe(false)
    expect(html).not.toContain('«REDACTED»')
    expect(html).toContain('Rotom')
    expect(html).toContain('任务 · 6c5b4a')
    expect(html).toContain('等待中')
    expect(html).toContain('已失联')
    expect(html).toContain('2 个任务')
    expect(html).toContain('停止协作')
    expect(html).toContain('2 个协作会话')
    expect(html).toContain('data-task-id="task-9f8e7d6c5b4a"')
    expect(html).toContain('data-parent-run-id="run-parent-123456"')
    expect(html).toContain('data-grant-id="grant-1"')
    expect(html).toMatch(/主会话[\s\S]*<ul><li>[\s\S]*aria-current="page"[\s\S]*任务 · 6c5b4a[\s\S]*<ul><li>[\s\S]*已失联/)
    // The topbar entry uses the same distinct collaborator count as the tree.
    expect(renderToStaticMarkup(<CollaborationEntry controls={rotom} />)).toContain('Agents 2')
  })

  it('shows no stop control or active-task count when the same tree has no live owned runs', () => {
    const idle = { ...controls, tree: { ...controls.tree!, pending: 0 } }
    const html = renderToStaticMarkup(<CollaborationTree controls={idle} />)
    expect(html).not.toContain('停止协作')
    expect(html).not.toContain('个任务')
  })

  it('renders a child under its parent when the parent is referenced by sessionKey', () => {
    const controlsWithRowId = {
      ...controls,
      tree: {
        rootId: 'r', pending: 1, roots: [],
        members: [
          { ...controls.tree!.members[0]!, rowId: 'root-row', sessionKey: 'root-session', parentRowId: null, parentKey: null },
          { rowId: 'child-row', parentRowId: null, parentKey: 'root-session', sessionKey: 'child-session', title: '子任务',
            provider: 'rotom' as never, status: 'waiting' as never, at: 2, task: null,
            target: { kind: 'conversation' as const, conversationId: 'child' } }
        ]
      }
    }
    const html = renderToStaticMarkup(<CollaborationTree controls={controlsWithRowId} />)
    expect(html).toContain('子任务')
    const outer = html.indexOf('<ul><li>')
    const nested = html.indexOf('<ul><li>', outer + 1)
    expect(nested).toBeGreaterThan(outer)
    expect(html.indexOf('子任务')).toBeGreaterThan(nested)
    expect(html).toContain('等待中')
  })

  it('feeds ConversationSummary.delegation into the Agents collaboration tree', () => {
    const tree = {
      rootId: 'r', pending: 0, roots: [],
      members: [
        { rowId: 'root', parentRowId: null, sessionKey: 'root', parentKey: null, title: '主会话', provider: 'codex' as const,
          status: 'running' as const, at: 1, task: null, target: { kind: 'conversation' as const, conversationId: 'root' } },
        { rowId: 'root\0child', parentRowId: 'root', sessionKey: 'root\0child', parentKey: 'root',
          title: '[prompt redacted]', provider: 'rotom' as const, status: 'completed' as const, at: 2, task: null,
          target: { kind: 'conversation' as const, conversationId: 'delegated-child' } }
      ]
    }
    const conversation = {
      id: 'delegated-child', cwd: '/repo', title: '[prompt redacted]', revision: 1, turnCount: 1,
      lastRunOutcome: 'completed' as const,
      delegation: { taskId: 'task-9f8e7d6c5b4a', parentSessionKey: 'root', parentRunId: 'run-parent-123456',
        commandId: 'cmd-12345678', intentHash: 'hash', providerId: 'rotom' as const, agentProfileId: 'rotom:default',
        permissionMode: 'full_access' as const }
    }
    const enriched = withConversationDelegations(tree as never, [conversation])!
    const html = renderToStaticMarkup(<AgentsSurface turns={[]} busy={false}
      collaboration={{ ...controls, tree: enriched }} />)
    expect(html).toContain('任务 · 6c5b4a')
    expect(html).toContain('data-task-id="task-9f8e7d6c5b4a"')
    expect(html).toContain('data-parent-run-id="run-parent-123456"')
    expect(html).toContain('Rotom')
    expect(/redacted/i.test(html)).toBe(false)
  })
})


describe('协作线程列表、筛选、轮次与停止确认', () => {
  const threads = [
    {
      threadId: 'thread-panel', rootId: 'root-1', parentThreadId: null, sessionKey: 'panel', parentKey: 'root-session',
      title: '面板排查', provider: 'codex' as const, status: 'running' as const, at: 30, task: '第二轮修复',
      target: { kind: 'conversation' as const, conversationId: 'panel' }, canStop: true,
      taskId: 'task-panel', parentRunId: 'run-root', grantId: 'grant-1',
      rounds: [
        { runId: 'run-panel-1', status: 'completed' as const, at: 10, task: '第一轮排查' },
        { runId: 'run-panel-2', status: 'running' as const, at: 30, task: '第二轮修复' }
      ]
    },
    {
      threadId: 'thread-done', rootId: 'root-1', parentThreadId: null, sessionKey: 'done', parentKey: 'root-session',
      title: '合并 PR', provider: 'pi' as const, status: 'completed' as const, at: 20, task: '合并并核对',
      target: { kind: 'conversation' as const, conversationId: 'done' }, canStop: false,
      rounds: [{ runId: 'run-done-1', status: 'completed' as const, at: 20, task: '合并并核对' }]
    }
  ]
  const loaded = {
    ...controls,
    current: 'root-session',
    tree: {
      rootId: 'root-1', pending: 1, roots: [], threads,
      members: [
        { rowId: 'root-session', parentRowId: null, sessionKey: 'root-session', parentKey: null, title: '主会话', provider: 'pi' as const,
          status: 'running' as const, at: 1, task: '整理协作面板', target: { kind: 'conversation' as const, conversationId: 'root' } },
        { rowId: 'thread-panel', parentRowId: 'root-session', sessionKey: 'panel', parentKey: 'root-session', title: '面板排查', provider: 'codex' as const,
          status: 'running' as const, at: 30, task: '第二轮修复', target: { kind: 'conversation' as const, conversationId: 'panel' } },
        { rowId: 'thread-done', parentRowId: 'root-session', sessionKey: 'done', parentKey: 'root-session', title: '合并 PR', provider: 'pi' as const,
          status: 'completed' as const, at: 20, task: '合并并核对', target: { kind: 'conversation' as const, conversationId: 'done' } }
      ]
    }
  }

  it('shows all threads with filter counts, latest-round summary, and expandable history rounds', () => {
    const html = renderToStaticMarkup(<CollaborationTree controls={loaded} initialRoundsOpen={['thread-panel']} />)
    expect(html).toContain('面板排查')
    expect(html).toContain('合并 PR')
    expect(html).toContain('第二轮修复')
    expect(html).toContain('续派 · 共 2 轮')
    expect(html).toContain('当前 · 第 2 轮')
    expect(html).toContain('历史 · 第 1 轮')
    expect(html).toContain('第一轮排查')
    expect(html).toContain('>全部<span class="collab-filter-count">2</span>')
    expect(html).toContain('>进行中<span class="collab-filter-count">1</span>')
    expect(html).toContain('>已结束<span class="collab-filter-count">1</span>')
    expect(html).toContain('主会话')
    expect(html).toContain('整理协作面板')
  })

  it('filters active and ended threads and shows an empty state with a route to ended work', () => {
    const active = renderToStaticMarkup(<CollaborationTree controls={loaded} initialFilter="active" />)
    expect(active).toContain('面板排查')
    expect(active).not.toContain('<span>合并 PR</span>')
    const ended = renderToStaticMarkup(<CollaborationTree controls={loaded} initialFilter="ended" />)
    expect(ended).toContain('合并 PR')
    expect(ended).not.toContain('<span>面板排查</span>')
    const finishedOnly = {
      ...loaded,
      tree: { ...loaded.tree, pending: 0, threads: [threads[1]!] }
    }
    const empty = renderToStaticMarkup(<CollaborationTree controls={finishedOnly} initialFilter="active" />)
    expect(empty).toContain('没有进行中的任务')
    expect(empty).toContain('查看已结束任务')
  })

  it('opens a second confirmation before stopping only the current round target', () => {
    const html = renderToStaticMarkup(<CollaborationTree controls={loaded} initialConfirmThreadIds={['thread-panel']} />)
    expect(html).toContain('role="dialog"')
    expect(html).toContain('停止这项任务的当前轮？')
    expect(html).toContain('面板排查 · 第 2 轮')
    expect(html).toContain('仅停止下列任务的当前轮。主会话和其他执行不受影响。')
    expect(html).toContain('停止 1 项任务')
    expect(html).not.toContain('run-panel-1')
  })

  it('does not duplicate a visible grandchild when its ended parent is filtered out', () => {
    const nested = [
      { ...threads[1]!, threadId: 'thread-parent', rootId: 'root-1', title: '已结束父线程', parentThreadId: null, sessionKey: 'parent',
        rounds: [{ runId: 'run-parent', status: 'completed' as const, at: 5, task: '已结束父任务' }] },
      { ...threads[0]!, threadId: 'thread-child', rootId: 'root-1', title: '运行中子线程', parentThreadId: 'thread-parent', sessionKey: 'child',
        rounds: [{ runId: 'run-child', status: 'running' as const, at: 10, task: '运行中子任务' }] },
      { ...threads[0]!, threadId: 'thread-grandchild', rootId: 'root-1', title: '运行中孙线程', parentThreadId: 'thread-child', sessionKey: 'grandchild',
        rounds: [{ runId: 'run-grandchild', status: 'running' as const, at: 15, task: '运行中孙任务' }] }
    ]
    const nestedLoaded = { ...loaded, tree: { ...loaded.tree, pending: 2, threads: nested } }
    const html = renderToStaticMarkup(<CollaborationTree controls={nestedLoaded} initialFilter="active" />)
    expect(html).not.toContain('已结束父线程')
    expect(html.match(/<strong>运行中孙线程<\/strong>/g)).toHaveLength(1)
    expect(html).toContain('>进行中<span class="collab-filter-count">2</span>')
  })
})
