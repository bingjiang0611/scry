import * as shared from './shared'
import { SIDEBAR_VIEW_STORAGE_KEY } from '../../sidebar-view'
import { SidebarRemoteProjects } from '../SidebarRemoteProjects'
const { describe, it, expect, renderToStaticMarkup, sessionAttentionKey, Sidebar } = shared

describe('Sidebar 项目分组', () => {
  it('主对话只占项目名，折叠、另开会话和已有线程彼此独立', () => {
    const main = { id: 'main', title: '主对话', projectMain: true as const, cwd: '/work', revision: 1, turnCount: 0 }
    const other = { id: 'thread', title: '工作线程', cwd: '/work', revision: 1, turnCount: 0 }
    const render = (active: string, pinnedAt?: number) => renderToStaticMarkup(<Sidebar
      projects={[{ cwd: '/work', name: 'Work', mtime: 1, sessions: [], conversations: [{ ...main, pinnedAt }, other] }]}
      activeCwd="/work" activeConversationId={active} activeProjectMain={active === main.id}
      onNewChat={() => {}} onPick={() => {}} onTogglePin={() => {}} onArchive={() => {}}
      onOpenProjectChat={async () => {}} onNewProjectChat={() => {}} />)
    for (const html of [render('main'), render('main', 123)]) {
      const disclosure = html.match(/<button[^>]*class="[^"]*sb-proj-toggle[^"]*"[^>]*>/)?.[0]
      expect(disclosure).toContain('aria-expanded="true"')
      const heading = html.match(/<button[^>]*class="sb-proj-head on"[^>]*>/)?.[0]
      expect(heading).toContain('aria-current="page"')
      expect(heading).not.toContain('aria-expanded')
      expect(html).toContain('class="sb-proj-act sb-proj-new"')
      expect(html).not.toContain('data-conversation-id="main"')
      expect(html).toContain('data-conversation-id="thread"')
    }
    expect(render('thread')).not.toContain('class="sb-proj-head on"')
  })

  it('项目名截断保留尾部标识，远程项目保留主机名', () => {
    const uuid = '4c2ad716-c6b7-4d9b-8f31-123456789abc'
    const local = renderToStaticMarkup(<Sidebar
      projects={[{ cwd: '/tmp/' + uuid, name: uuid, mtime: 1, sessions: [] }]}
      activeCwd={null}
      onNewChat={() => {}} onPick={() => {}} onTogglePin={() => {}} onArchive={() => {}} />
    )
    expect(local).toContain('class="pname" data-tooltip="own" data-truncate="middle"')
    expect(local).toContain('data-mid="tail"')
    const remote = renderToStaticMarkup(<SidebarRemoteProjects
      groups={[{
        key: 'host:/tmp/' + uuid,
        connection: {
          id: 'host', label: 'mac1', hostId: 'host-id', anchorSHA256: 'anchor',
          ssh: { hostname: 'example.test', username: 'test', port: 22 }, state: 'connected' as const, expiresAt: 4102444800000
        },
        state: 'connected' as const, cwd: '/tmp/' + uuid, name: uuid, mtime: 1,
        canManage: true, canManageProjects: true, canDelete: true, needsUpgrade: false, needsProjectUpgrade: false, sessions: []
      }]}
      active={null} collapsed={new Set()}
      onToggle={() => {}} onPickSession={() => {}} onNewProjectChat={() => {}} />
    )
    expect(remote).toContain('class="pname" data-tooltip="own" data-truncate="middle"')
    expect(remote).toContain('data-mid="tail"')
    expect(remote).toContain('<span class="sb-host-tag" data-state="connected" title="在 mac1 上执行">mac1</span>')
    expect(remote).toContain('class="sb-proj-act sb-proj-more"')
    expect(remote.indexOf('class="sb-proj-act sb-proj-new"')).toBeLessThan(remote.indexOf('class="sb-proj-act sb-proj-more"'))
  })

  it('项目侧栏不显示已存档对话，空项目不渲染说明行', () => {
    const html = renderToStaticMarkup(
      <Sidebar
        projects={[{
          cwd: '/repo', name: 'repo', mtime: 1, sessions: [],
          conversations: [{ id: 'archived', cwd: '/repo', title: '已归档的标题', revision: 1, turnCount: 1, archivedAt: 1, pinnedAt: 1 }]
        }]}
        activeCwd={null}
        onNewChat={() => {}}
        onPick={() => {}}
        onTogglePin={() => {}}
        onArchive={() => {}}
      />
    )
    expect(html).not.toContain('已存档对话')
    expect(html).not.toContain('已归档的标题')
    expect(html).not.toContain('暂无会话')
  })

  it('项目列表读取失败时说明原因，不显示「暂无项目」', () => {
    const html = renderToStaticMarkup(
      <Sidebar projects={[]} projectsError="后台服务尚未提供这项功能（agent:listProjects）" activeCwd={null}
        onNewChat={() => {}} onPick={() => {}} onTogglePin={() => {}} onArchive={() => {}} />
    )
    expect(html).toContain('没能读取本机项目')
    expect(html).not.toContain('agent:listProjects')
    expect(html).not.toContain('还没有项目')
  })

  it('会话索引状态读取失败时说明读失败，不归因到 app-sessions.json', () => {
    const html = renderToStaticMarkup(
      <Sidebar projects={[]} catalogHealth={{ status: 'ready', source: 'empty' }}
        catalogHealthError="后台服务尚未提供这项功能（agent:catalogHealth）" activeCwd={null}
        onNewChat={() => {}} onPick={() => {}} onTogglePin={() => {}} onArchive={() => {}} />
    )
    expect(html).toContain('没能读取会话索引状态')
    expect(html).not.toContain('agent:catalogHealth')
    expect(html).not.toContain('app-sessions.json')
  })

  it('does not claim there are no projects before the catalog loads', () => {
    const html = renderToStaticMarkup(
      <Sidebar projects={[]} activeCwd={null} projectsLoading
        onNewChat={() => {}} onPick={() => {}} onTogglePin={() => {}} onArchive={() => {}} />
    )
    expect(html).not.toContain('还没有项目')
    expect(html).not.toContain('没能读取本机项目')
  })

  it('Skill 和 MCP 与分析同组展示，入口不读取数量或连接状态', () => {
    const html = renderToStaticMarkup(
      <Sidebar
        projects={[]}
        activeCwd={null}
        onNewChat={() => {}}
        onPick={() => {}}
        onTogglePin={() => {}}
        onArchive={() => {}}
        onAnalytics={() => {}}
        onSkills={() => {}}
        onMcp={() => {}}
        onSettings={() => {}}
      />
    )
    expect(html).toContain('<nav class="sb-nav" aria-label="主要视图">')
    expect(html).toContain('title="Skills"')
    expect(html).toContain('title="MCP"')
    expect(html).toContain('aria-label="MCP"')
    expect(html).not.toContain('sb-navmeta')
    expect(html).not.toContain('sb-navdot')
    expect(html).not.toContain('已连接')
    expect(html).toContain('class="sb-navitem sb-settings"')
    expect(html).not.toContain('class="kbd"')
    expect(html).not.toContain('深色')
    expect(html).not.toContain('浅色')
    expect(html).not.toContain('诊断')
    expect(html.indexOf('分析')).toBeLessThan(html.indexOf('title="Skills"'))
  })

  it('同名项目保留路径标识但 hover 不显示具体路径', () => {
    const html = renderToStaticMarkup(
      <Sidebar
        projects={[
          {
            cwd: '/Users/example/IdeaProjects/sample-workspace',
            name: 'sample-workspace',
            mtime: 2,
            sessions: [{ sessionId: 's1', externalSessionId: 's1', providerId: 'claude', mtime: 2, preview: '当前目录路径是什么', count: 1 }]
          },
          {
            cwd: '/Users/example/.treehouse/sample-workspace-3b0c3e/7/sample-workspace',
            name: 'sample-workspace',
            mtime: 1,
            sessions: [{ sessionId: 's2', externalSessionId: 's2', providerId: 'codex', mtime: 1, preview: '当前处于哪个目录', count: 1 }]
          }
        ]}
        activeCwd={null}
        onNewChat={() => {}}
        onPick={() => {}}
        onTogglePin={() => {}}
        onArchive={() => {}}
        onAnalytics={() => {}}
        analyticsActive
      />
    )

    expect(html).toContain('<nav class="sb-nav" aria-label="主要视图">')
    expect(html).toContain('aria-current="page"')
    expect(html).toContain('<button type="button" class="sb-proj-head')
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('class="ico sb-project-folder"')
    expect(html).toContain('aria-label="sample-workspace · /Users/example/IdeaProjects/sample-workspace"')
    expect(html).toContain('aria-label="sample-workspace · /Users/example/.treehouse/sample-workspace-3b0c3e/7/sample-workspace"')
    expect(html).toContain('data-project-path="/Users/example/IdeaProjects/sample-workspace"')
    expect(html).toContain('data-project-path="/Users/example/.treehouse/sample-workspace-3b0c3e/7/sample-workspace"')
    expect(html).not.toContain('class="ppath"')
    expect(html).not.toContain('title="sample-workspace')
  })

  it('没有会话的项目仍保留，并提供 Codex 风格的行内新建按钮', () => {
    const html = renderToStaticMarkup(
      <Sidebar
        projects={[{
          cwd: '/Users/example/empty-project',
          name: 'empty-project',
          mtime: 2,
          sessions: [],
          pinnedAt: 10
        }]}
        activeCwd="/Users/example/empty-project"
        onNewChat={() => {}}
        onPick={() => {}}
        onTogglePin={() => {}}
        onArchive={() => {}}
        onNewProjectChat={() => {}}
        onToggleProjectPin={() => {}}
        onRenameProject={() => {}}
        onRemoveProject={() => {}}
        onRevealProject={() => {}}
      />
    )

    expect(html).not.toContain('aria-label="添加项目"')
    expect(html).not.toContain('暂无会话')
    expect(html).not.toContain('class="cnt"')
    expect(html).not.toContain('class="pcnt"')
    expect(html).toContain('aria-label="在 empty-project 中新建会话 · /Users/example/empty-project"')
    expect(html).toContain('class="sb-proj-act sb-proj-new"')
    expect(html).toContain('class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"')
    expect(html).toContain('aria-label="管理项目 empty-project · /Users/example/empty-project"')
    expect(html.indexOf('class="sb-proj-act sb-proj-new"')).toBeLessThan(html.indexOf('class="sb-proj-act sb-proj-more"'))
    expect(html).toContain('class="sb-proj-head on"')
    expect(html).toContain('class="ico sb-project-pin"')
  })

  it('不绑定项目会话以独立活动分组出现在左侧', () => {
    const html = renderToStaticMarkup(
      <Sidebar
        projects={[{
          cwd: '',
          name: 'Chats',
          mtime: 2,
          sessions: [{ sessionId: 's-unbound', externalSessionId: 's-unbound', providerId: 'qoder', mtime: 2, preview: '无工作目录任务', count: 1 }]
        }]}
        activeCwd={null}
        activeSessionId="s-unbound"
        activeProviderId="qoder"
        onNewChat={() => {}}
        onPick={() => {}}
        onTogglePin={() => {}}
        onArchive={() => {}}
      />
    )

    expect(html).not.toContain('class="sb-proj-head on"')
    expect(html).not.toContain('class="sb-proj-row active"')
    expect(html).toContain('aria-label="Chats · 未关联工作目录"')
    expect(html).not.toContain('class="ppath"')
    expect(html).toContain('class="sb-sess active"')
    expect(html).toContain('class="sb-session-main"')
    expect(html).toContain('<span class="provider-glyph sb-provider" data-provider="qoder" role="img" aria-label="Qoder"')
    expect(html).toContain('<span class="sb-sesstext">无工作目录任务</span>')
    expect(html).toContain('class="sb-session-meta"')
    expect(html).toContain('无工作目录任务')
  })

  it('仅给真实 active run 对应的会话展示运行中标识', () => {
    const html = renderToStaticMarkup(
      <Sidebar
        projects={[
          {
            cwd: '/Users/example/project',
            name: 'project',
            mtime: 2,
            sessions: [
              { sessionId: 's1', runId: 'run-active', providerId: 'claude', mtime: 2, preview: '运行中', count: 1 },
              { sessionId: 's2', runId: 'run-done', providerId: 'claude', mtime: 1, preview: '已结束', count: 1 }
            ]
          }
        ]}
        activeCwd="/Users/example/project"
        activeSessionId="s1"
        activeProviderId="claude"
        runningRunIds={new Set(['run-active'])}
        onNewChat={() => {}}
        onPick={() => {}}
        onTogglePin={() => {}}
        onArchive={() => {}}
      />
    )

    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('class="sb-sess active running"')
    expect(html).toContain('aria-current="true"')
    expect(html).toContain('role="status"')
    expect(html).toContain('aria-label="正在运行"')
    expect(html).not.toContain('sb-row-marker')
    expect(html).not.toContain('sb-run-orb')
    expect(html).not.toContain('sb-run-fx')
    expect(html).not.toContain('class="sb-running"')
  })

  it('会话前台轮次结束后仍按后台命令运行中显示在侧栏', () => {
    const work = {
      providerId: 'pi' as const, phase: 'waiting' as const, quiet: false, lastEventAt: 1,
      conversationId: 'c1',
      tasks: [{
        taskId: 'job1', toolUseId: 'call-1', tool: 'Bash' as const, description: 'job1',
        observedAt: 1, originRunId: 'run-1', kind: 'command' as const, state: 'running' as const
      }],
      coverage: 'partial' as const, taskStop: 'unavailable' as const
    }
    const props = {
      projects: [{
        cwd: '/Users/example/project', name: 'project', mtime: 2, sessions: [],
        conversations: [{
          id: 'c1', cwd: '/Users/example/project', title: '帮我把 GitHub PR 合入', revision: 1, turnCount: 2,
          lastRunOutcome: 'completed' as const, lastTurn: { runId: 'run-2', providerId: 'pi' as const }
        }]
      }],
      activeCwd: null, activeConversationId: 'c1',
      onNewChat: () => {}, onPick: () => {}, onTogglePin: () => {}, onArchive: () => {}
    }
    const html = renderToStaticMarkup(<Sidebar {...props} backgroundWorkByRun={{ 'run-1': work }} />)
    expect(html).toContain('data-live="true"')
    expect(html).toContain('后台命令运行中')
    expect(html).not.toContain('2 轮')
    const settled = renderToStaticMarkup(<Sidebar {...props} backgroundWorkByRun={{}} />)
    expect(settled).not.toContain('data-live="true"')
    expect(settled).not.toContain('后台命令运行中')
  })

  it('待回答会话用明确徽标替代运行转圈', () => {
    const html = renderToStaticMarkup(
      <Sidebar
        projects={[{
          cwd: '/Users/example/project',
          name: 'project',
          mtime: 2,
          sessions: [
            { sessionId: 's1', runId: 'run-question', providerId: 'pi', mtime: 2, preview: '继续', count: 1 }
          ]
        }]}
        activeCwd="/Users/example/project"
        activeSessionId="s1"
        activeProviderId="pi"
        runningRunIds={new Set(['run-question'])}
        waitingQuestionRunIds={new Set(['run-question'])}
        onNewChat={() => {}}
        onPick={() => {}}
        onTogglePin={() => {}}
        onArchive={() => {}}
      />
    )

    expect(html).toContain('class="sb-sess active running waiting-answer"')
    expect(html).toContain('class="sb-question-pending sb-sr-only" role="status" aria-label="等待你的回答"')
    expect(html).toContain('待回答')
    expect(html).not.toContain('class="sb-running"')
  })

  it('完成但未查看的会话显示蓝点，其他会话不显示', () => {
    const cwd = '/Users/example/project'
    const unreadKey = sessionAttentionKey({ providerId: 'claude', cwd, sessionId: 's2' })
    const html = renderToStaticMarkup(
      <Sidebar
        projects={[{
          cwd,
          name: 'project',
          mtime: 2,
          sessions: [
            { sessionId: 's1', externalSessionId: 's1', providerId: 'claude', mtime: 2, preview: '已查看', count: 1 },
            { sessionId: 's2', externalSessionId: 's2', providerId: 'claude', mtime: 1, preview: '刚完成', count: 1 }
          ]
        }]}
        activeCwd={cwd}
        unreadSessionKeys={new Set([unreadKey])}
        onNewChat={() => {}}
        onPick={() => {}}
        onTogglePin={() => {}}
        onArchive={() => {}}
      />
    )

    expect(html).toContain('class="sb-sess unread"')
    expect(html).toContain('class="sb-unread" role="status" aria-label="有新结果，未查看"')
    expect(html).not.toContain('sb-row-marker')
    expect(html.match(/class="sb-unread"/g)).toHaveLength(1)
  })

  it('置顶会话进入独立分组并带项目名，不在原项目分组里重复出现', () => {
    const html = renderToStaticMarkup(
      <Sidebar
        projects={[
          {
            cwd: '/Users/example/rate-native',
            name: 'rate-native',
            mtime: 3,
            sessions: [
              { sessionId: 'pinned-1', externalSessionId: 'pinned-1', providerId: 'codex', mtime: 3, preview: '启动需求交付流程', count: 2, pinnedAt: 20 },
              { sessionId: 'plain-1', externalSessionId: 'plain-1', providerId: 'codex', mtime: 2, preview: '普通会话', count: 1 }
            ]
          },
          {
            cwd: '/Users/example/scry',
            name: 'scry',
            mtime: 1,
            sessions: [
              { sessionId: 'pinned-2', externalSessionId: 'pinned-2', providerId: 'claude', mtime: 1, preview: '侧边栏置顶方案', count: 1, pinnedAt: 30 }
            ]
          }
        ]}
        activeCwd={null}
        onNewChat={() => {}}
        onPick={() => {}}
        onTogglePin={() => {}}
        onArchive={() => {}}
      />
    )

    expect(html).toContain('<div class="sb-section">置顶</div>')
    expect(html).toContain('class="sb-pinned"')
    expect(html.indexOf('侧边栏置顶方案')).toBeLessThan(html.indexOf('启动需求交付流程'))
    expect(html).toContain('<span class="sb-sess-proj" data-tooltip="own" data-truncate="">rate-native</span>')
    expect(html).toContain('<span class="sb-sess-proj" data-tooltip="own" data-truncate="">scry</span>')
    // 项目目录独立于会话保留：会话全部置顶后，项目标题仍在，但不再渲染说明行。
    expect(html).not.toContain('会话已置顶')
    expect(html).not.toContain('class="cnt"')
    expect(html).not.toContain('class="pcnt"')
    expect(html).not.toContain('class="sb-count"')
    expect(html.match(/class="sb-sess-proj"/g)).toHaveLength(2)
  })

  it('会话行提供置顶与存档按钮，且不再有右键删除菜单', () => {
    const html = renderToStaticMarkup(
      <Sidebar
        projects={[{
          cwd: '/Users/example/project',
          name: 'project',
          mtime: 1,
          sessions: [{ sessionId: 's1', externalSessionId: 's1', providerId: 'claude', mtime: 1, preview: '会话一', count: 1 }]
        }]}
        activeCwd={null}
        onNewChat={() => {}}
        onPick={() => {}}
        onTogglePin={() => {}}
        onArchive={() => {}}
      />
    )

    expect(html).toContain('class="sb-sess-row"')
    expect(html).toContain('aria-label="置顶会话：会话一"')
    expect(html).toContain('aria-pressed="false"')
    expect(html).toContain('aria-label="存档会话：会话一"')
    expect(html).toContain('</button><span class="sb-sess-acts">')
    expect(html).not.toContain('ctxmenu')
    expect(html).not.toContain('删除会话')
    expect(html).not.toContain('aria-haspopup="menu"')
  })

  it('已置顶的会话按钮标注取消置顶', () => {
    const html = renderToStaticMarkup(
      <Sidebar
        projects={[{
          cwd: '/Users/example/project',
          name: 'project',
          mtime: 1,
          sessions: [{ sessionId: 's1', externalSessionId: 's1', providerId: 'claude', mtime: 1, preview: '会话一', count: 1, pinnedAt: 5 }]
        }]}
        activeCwd={null}
        onNewChat={() => {}}
        onPick={() => {}}
        onTogglePin={() => {}}
        onArchive={() => {}}
      />
    )

    expect(html).toContain('class="sb-act on"')
    expect(html).toContain('aria-label="取消置顶：会话一"')
    expect(html).toContain('aria-pressed="true"')
  })

  it('存档后给出可撤销提示', () => {
    const html = renderToStaticMarkup(
      <Sidebar
        projects={[]}
        activeCwd={null}
        onNewChat={() => {}}
        onPick={() => {}}
        onTogglePin={() => {}}
        onArchive={() => {}}
        archiveUndo={{ preview: '会话一' }}
        onUndoArchive={() => {}}
      />
    )

    expect(html).toContain('class="sb-undo"')
    expect(html).toContain('已存档「会话一」')
    expect(html).toContain('撤销')
  })

  it('侧栏 tab 从持久化值恢复：renderer 重载后不会自己跳回项目', () => {
    const store = new Map([[SIDEBAR_VIEW_STORAGE_KEY, 'activity']])
    const globalScope = globalThis as { window?: unknown }
    const previous = globalScope.window
    globalScope.window = {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => void store.set(key, value)
      }
    }
    try {
      const html = renderToStaticMarkup(
        <Sidebar projects={[]} activeCwd={null} onNewChat={() => {}} onPick={() => {}} onTogglePin={() => {}} onArchive={() => {}} />
      )
      expect(html).toContain('data-sidebar-view="activity"')
      expect(html).toContain('class="sb-list" role="tabpanel" id="sidebar-view-panel" aria-label="动态"')
      expect(html).toContain('class="sb-activity-toggle" aria-pressed="true"')
    } finally {
      globalScope.window = previous
    }
  })

  it('侧栏采用顶栏搜索/新建胶囊、动态一键切换按钮与底部可折叠工作台抽屉', () => {
    const collapsedHtml = renderToStaticMarkup(
      <Sidebar
        projects={[]}
        activeCwd={null}
        onNewChat={() => {}}
        onPick={() => {}}
        onTogglePin={() => {}}
        onArchive={() => {}}
        onAnalytics={() => {}}
        onSettings={() => {}}
        onToggleSidebar={() => {}}
      />
    )
    expect(collapsedHtml).toContain('class="sb-chrome-circle sb-collapse-btn"')
    expect(collapsedHtml).toContain('class="sb-chrome-twin"')
    expect(collapsedHtml).toContain('class="sb-chrome-action sb-search-toggle"')
    expect(collapsedHtml).toContain('class="sb-new sb-chrome-action"')
    expect(collapsedHtml).toContain('class="sb-activity-toggle" aria-pressed="false"')
    expect(collapsedHtml).not.toContain('sb-view-tabs')
    expect(collapsedHtml).toContain('class="sb-workbench-toggle" aria-expanded="false"')
    expect(collapsedHtml).not.toContain('class="sb-workbench-drawer" data-open="true"')

    const activeNavHtml = renderToStaticMarkup(
      <Sidebar
        projects={[]}
        activeCwd={null}
        onNewChat={() => {}}
        onPick={() => {}}
        onTogglePin={() => {}}
        onArchive={() => {}}
        onAnalytics={() => {}}
        analyticsActive
        onSettings={() => {}}
      />
    )
    expect(activeNavHtml).toContain('class="sb-workbench-toggle" aria-expanded="true"')
    expect(activeNavHtml).toContain('class="sb-workbench-drawer" data-open="true"')
  })

  it('定时任务入口收在工作台抽屉内，激活时才自动展开', () => {
    const closedHtml = renderToStaticMarkup(
      <Sidebar
        projects={[]}
        activeCwd={null}
        onNewChat={() => {}}
        onPick={() => {}}
        onTogglePin={() => {}}
        onArchive={() => {}}
        onAnalytics={() => {}}
        onFleet={() => {}}
        onSettings={() => {}}
      />
    )
    expect(closedHtml).toContain('class="sb-workbench-toggle" aria-expanded="false"')
    expect(closedHtml).not.toContain('class="sb-workbench-drawer" data-open="true"')
    expect(closedHtml).toContain('data-nav="fleet"')

    const openHtml = renderToStaticMarkup(
      <Sidebar
        projects={[]}
        activeCwd={null}
        onNewChat={() => {}}
        onPick={() => {}}
        onTogglePin={() => {}}
        onArchive={() => {}}
        onAnalytics={() => {}}
        onFleet={() => {}}
        fleetActive
        onSettings={() => {}}
      />
    )
    expect(openHtml).toContain('class="sb-workbench-toggle" aria-expanded="true"')
    expect(openHtml).toContain('class="sb-workbench-drawer" data-open="true"')
    expect(openHtml).toContain('class="sb-navitem active" data-nav="fleet"')
  })
})
