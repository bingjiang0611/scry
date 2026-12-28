import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ProjectChatSnapshot } from '@shared/project-chat'
import { ProjectChatSummary } from './ProjectChatSummary'

const idle: ProjectChatSnapshot = { rootId: 'root', cwd: '/work', tasks: [], hasMore: false }
const actions = { onOpenTask: vi.fn(), onRefresh: vi.fn() }

describe('project task overview', () => {
  it('keeps an idle main quiet and surfaces unsupported delegation without pretending to run', () => {
    expect(renderToStaticMarkup(<ProjectChatSummary snapshot={idle} {...actions} />)).toBe('')
    const html = renderToStaticMarkup(<ProjectChatSummary snapshot={idle} providerId="claude" {...actions} />)
    expect(html).toContain('Claude')
    expect(html).toContain('不支持')
    expect(html).not.toContain('data-task-id')
  })

  it('separates a failed read from an empty project and keeps a retry available', () => {
    const html = renderToStaticMarkup(<ProjectChatSummary error="当前不可用" {...actions} />)
    expect(html).toContain('role="alert"')
    expect(html).toContain('刷新分派进度')
    expect(html).not.toContain('data-task-id')
  })

  it('does not promise dispatch on a capable provider when messaging was disabled on the host', () => {
    const snapshot: ProjectChatSnapshot = { ...idle, delegationDisabled: true }
    const html = renderToStaticMarkup(<ProjectChatSummary snapshot={snapshot} providerId="codex" {...actions} />)
    expect(html).toContain('已关闭')
    expect(html).not.toContain('Claude')
    expect(html).not.toContain('data-task-id')
  })

  it('does not treat unknown outcomes as completed or an unrelated active turn as a task execution', () => {
    const snapshot: ProjectChatSnapshot = { ...idle, activeRunId: 'later-run', providerId: 'codex', tasks: [
      { taskId: 'lost', parentRunId: 'turn', title: '不可确定', status: 'unknown' }
    ] }
    const html = renderToStaticMarkup(<ProjectChatSummary snapshot={snapshot} {...actions} />)
    expect(html).toContain('结果未知')
    expect(html).not.toContain('已完成')
    expect(html).not.toContain('运行中')
  })

  it('shows blockers first, sanitizes titles, reports partial history, and keeps unbound tasks read-only', () => {
    const snapshot: ProjectChatSnapshot = { ...idle, hasMore: true, tasks: [
      { taskId: 'done', parentRunId: 'turn', title: '[prompt redacted]', status: 'completed', delivery: 'pending' },
      { taskId: 'ask', parentRunId: 'turn', title: '配置', status: 'blocked', blocker: 'question', conversationId: 'child' }
    ] }
    const html = renderToStaticMarkup(<ProjectChatSummary snapshot={snapshot} {...actions} />)
    expect(html).toContain('等待回答')
    expect(html).toContain('仅显示部分任务')
    expect(html).toContain('结果待回送')
    expect(html.indexOf('data-task-id="ask"')).toBeLessThan(html.indexOf('data-task-id="done"'))
    expect(html).not.toContain('redacted')
    expect(html).toContain('暂时无法打开此会话')
  })
})
