import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ProjectMeta } from '../env'
import type { ProjectChatTask } from '@shared/project-chat'
import { SidebarScheduling, activeChildTarget, projectSearchState, taskTone, visibleProjectTasks } from './SidebarScheduling'
import type { RemoteProjectGroup } from './SidebarRemoteProjects'

const mainId = '11111111-1111-4111-8111-111111111111'
const childId = '22222222-2222-4222-8222-222222222222'
const task: ProjectChatTask = { taskId: 'task-1', parentRunId: 'run-1', title: '检查配置', status: 'pending', conversationId: childId }

const localProject = (name: string, cwd: string): ProjectMeta => ({
  cwd, name, mtime: 2, sessions: [],
  conversations: [{ id: mainId, cwd, title: `${name} 主对话`, projectMain: true, revision: 1, turnCount: 1 }]
})

const remoteGroup = (label: string, connectionId: string, cwd: string, name: string): RemoteProjectGroup => ({
  key: JSON.stringify([connectionId, cwd]),
  connection: {
    id: connectionId, label, hostId: 'host', anchorSHA256: 'anchor',
    ssh: { hostname: 'host.example', username: 'test', port: 22 }, state: 'connected', expiresAt: 4102444800000
  },
  state: 'connected', cwd, name, mtime: 2,
  canManage: true, canManageProjects: true, canDelete: true, needsUpgrade: false, needsProjectUpgrade: false,
  sessions: [{
    sessionId: mainId, externalSessionId: 'adopted', projectMain: true, providerId: 'codex',
    cwd, label: `${name} 主对话`, ts: 2, isActive: true
  }]
})

const render = (overrides: Partial<Parameters<typeof SidebarScheduling>[0]> = {}) => renderToStaticMarkup(<SidebarScheduling
  projects={[localProject('Same', '/work/local/same')]}
  remoteGroups={[remoteGroup('mac2', 'mac2', '/work/remote/same', 'Same')]}
  query="" activeCwd={null} activeRemote={null}
  onOpenProjectChat={() => {}} onNewProjectChat={() => {}}
  onOpenRemoteProjectChat={() => {}} onNewRemoteProjectChat={() => {}}
  {...overrides} />)

describe('SidebarScheduling', () => {
  it('groups projects by executor host and keeps same-named local and remote projects separate', () => {
    const html = render()
    expect(html).toContain('data-sched-host="local"')
    expect(html).toContain('data-sched-host="remote:mac2"')
    expect(html).toContain('data-sched-project="local:/work/local/same"')
    expect(html).toContain('data-sched-project="remote:mac2:/work/remote/same"')
    expect(html).toContain('data-connection-id="mac2"')
    // The project name opens the main conversation; arrow and + are independent buttons.
    expect(html).toContain('sb-proj-toggle')
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('class="sb-proj-act sb-proj-new"')
    expect(html.match(/sb-proj-new/g)?.length).toBe(2)
    expect(html).not.toContain('class="sb-proj-count"')
  })

  it('marks only the matching main/child selection and keeps ordinary sessions out', () => {
    const main = render({ activeCwd: '/work/local/same', activeConversationId: mainId, activeProjectMain: true })
    expect(main).toContain('class="sb-proj-head on"')
    expect(main).toContain('aria-current="page"')
    expect(main).not.toContain('has-child-selection')
    const ordinary = render({ activeCwd: '/work/local/same', activeConversationId: 'ordinary-id', activeProjectMain: false })
    expect(ordinary).not.toContain('has-child-selection')
    expect(ordinary).not.toContain('sb-sched-thread active')
    const child = render({ activeCwd: '/work/local/same', activeConversationId: childId, activeConversationParentId: mainId })
    expect(child).toContain('has-child-selection')
  })

  it('shows an empty state instead of a status first level', () => {
    const html = render({ projects: [], remoteGroups: [], query: 'missing', onClearSearch: () => {} })
    expect(html).not.toContain('data-sched-project')
    expect(html).toContain('没有与「missing」匹配的项目或工作线程')
    expect(html).toContain('清除搜索')
    const empty = render({ projects: [], remoteGroups: [] })
    expect(empty).toContain('还没有可调度的项目')
    expect(empty).not.toContain('运行中')
    expect(empty).not.toContain('已完成')
  })

  it('keeps loading and read failures searchable instead of showing no matches', () => {
    expect(projectSearchState({ query: 'child', nameMatch: false, visibleCount: 0, loading: true, error: false, partial: false })).toBe('pending')
    expect(projectSearchState({ query: 'child', nameMatch: false, visibleCount: 0, loading: false, error: true, partial: false })).toBe('error')
    expect(projectSearchState({ query: 'child', nameMatch: false, visibleCount: 0, loading: false, error: false, partial: false })).toBe('none')
    expect(projectSearchState({ query: '', nameMatch: false, visibleCount: 0, loading: false, error: false, partial: false })).toBe('match')
    expect(projectSearchState({ query: 'child', nameMatch: false, visibleCount: 0, loading: false, error: false, partial: true })).toBe('partial')
    const loading = render({ query: 'child-only' })
    expect(loading).toContain('data-sched-project="local:/work/local/same"')
    expect(loading).toContain('正在读取工作线程')
    expect(loading).not.toContain('没有与「child-only」匹配')
  })

  it('disables the search period when a query is present and never fabricates a task row', () => {
    const html = render({ query: 'Same' })
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('disabled=""')
    expect(html.match(/<button[^>]*sb-proj-toggle[^>]*>/)?.[0]).toContain('disabled')
    expect(render().match(/<button[^>]*sb-proj-toggle[^>]*>/)?.[0]).not.toContain('disabled')
    expect(html).toContain('正在读取工作线程')
    expect(html).not.toContain('sb-sched-thread-row')
    expect(html).toContain(task.title.length > 0 ? 'Same' : '')
  })
})

describe('scheduling search and active child helpers', () => {
  it('keeps all tasks when the query matches the project name or host', () => {
    expect(visibleProjectTasks([task], 'alpha', true)).toEqual([task])
    expect(visibleProjectTasks([task], '检查', false)).toEqual([task])
    expect(visibleProjectTasks([task], 'missing', false)).toEqual([])
  })

  it('treats waiting tasks with an active run as active', () => {
    expect(taskTone({ ...task, status: 'waiting', activeRunId: 'run-2' })).toBe('active')
    expect(taskTone({ ...task, status: 'waiting', waitingFor: 'background' })).toBe('unknown')
  })

  it('targets only the active child host and project for auto-expansion', () => {
    expect(activeChildTarget({ activeCwd: '/work/local/same', activeConversationId: childId,
      activeConversationParentId: mainId, activeRemote: null })).toEqual({
      hostKey: 'local', projectKey: 'local:/work/local/same',
      selectionKey: `local\u0000local:/work/local/same\u0000${mainId}\u0000${childId}`
    })
    expect(activeChildTarget({ activeCwd: null, activeConversationId: mainId, activeRemote: null })).toBeUndefined()
    expect(activeChildTarget({ activeCwd: null, activeRemote: {
      connectionId: 'mac2', cwd: '/work/remote/same', projectMain: false,
      projectChat: { rootId: mainId, conversationId: childId }
    } })).toEqual({
      hostKey: 'remote:mac2', projectKey: 'remote:mac2:/work/remote/same',
      selectionKey: `remote:mac2\u0000remote:mac2:/work/remote/same\u0000${mainId}\u0000${childId}`
    })
  })
})
