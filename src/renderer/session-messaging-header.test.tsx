import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { CollaborationEntry, CollaborationTree } from './components/CollaborationTree'
import { AgentsSurface } from './components/AgentsSurface'
import type { CollaborationControls } from './hooks/useSessionCollaboration'

const controls: CollaborationControls = {
  current: 'b', showAgents: vi.fn(), open: vi.fn(), selectRoot: vi.fn(), selecting: false, stop: vi.fn(), stopping: false, disabled: false,
  enable: vi.fn(), enabling: false, error: undefined,
  tree: { rootId: 'r', pending: 1, activeRoots: [], members: [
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
        activeRoots: [
          { rootId: 'r', pending: 0, task: '当前协作', sessionKeys: ['a'] },
          { rootId: 'older', pending: 2, task: '旧协作', sessionKeys: ['a', 'b'] }
        ]
      }
    }
    const html = renderToStaticMarkup(<CollaborationTree controls={pinned} />)
    expect(html).toContain('其他进行中的协作')
    expect(html).toContain('旧协作')
    expect(html).toContain('2 个任务')
    expect(html).not.toContain('当前协作')
  })

  it('同一会话来自不同父级时分开展示各自的任务和树位置', () => {
    const duplicate = {
      ...controls,
      current: 'a',
      tree: {
        rootId: 'r', pending: 2, activeRoots: [],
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
        rootId: 'r', pending: 1, activeRoots: [],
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
        rootId: 'r', pending: 1, activeRoots: [],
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
})
