import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { CollaborationEntry, CollaborationTree } from './components/CollaborationTree'
import { AgentsSurface } from './components/AgentsSurface'
import type { CollaborationControls } from './hooks/useSessionCollaboration'

const controls: CollaborationControls = {
  current: 'b', showAgents: vi.fn(), open: vi.fn(), stop: vi.fn(), stopping: false, error: undefined,
  tree: { rootId: 'r', pending: 1, members: [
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
})
