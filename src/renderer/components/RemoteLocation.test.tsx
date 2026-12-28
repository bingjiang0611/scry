import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRef } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { DesktopRemoteCatalog, DesktopRemoteConnection, RemoteProviderRef } from '@shared/desktop-remote'
import { refreshDesktopConnections } from '../desktop-connections-store'
import { forgetRemoteCatalog, refreshRemoteCatalog } from '../remote-catalog-store'
import { SidebarRemoteProjects, useRemoteProjectGroups } from './SidebarRemoteProjects'
import { SidebarProjects } from './SidebarProjects'
import { SidebarProjectMenu } from './SidebarProjectMenu'
import { createComposerDraftStore } from '../composer-drafts'
import { RemotePromptQueueStore } from '../remote-prompt-queue'
import { MachinesView } from './MachinesView'
import { SettingsModal } from './Modals'
import { REMOTE_ACCESS_COPY as copy } from '../constants/copy'
import { LocationPicker, LOCAL_MACHINE } from './LocationPicker'
import { WorkdirMenuItems, WorkdirPicker } from './WorkdirPicker'
import { RemoteChat, remoteDraftKey, remotePermissionOption, remoteRunControlCatalog } from './RemoteChat'
import { createRightSurfaceState } from '../right-surface'
import { RightSurfacePanel } from './RightSurfacePanel'
import { TerminalSurface } from './TerminalSurface'

const host: DesktopRemoteConnection = {
  id: 'mac2', label: 'mac2', hostId: 'host', anchorSHA256: 'anchor',
  ssh: { hostname: 'mac2.example', username: 'test', port: 22 }, state: 'connected', expiresAt: 4102444800000
}
const list = vi.fn<() => Promise<DesktopRemoteConnection[]>>()
const catalog = vi.fn<() => Promise<DesktopRemoteCatalog>>()
function RemoteSidebar() {
  const groups = useRemoteProjectGroups('')
  return <SidebarRemoteProjects groups={groups} active={null} collapsed={new Set()} onToggle={() => {}} onPickSession={() => {}} onNewProjectChat={() => {}} />
}
const hosts = () => renderToStaticMarkup(<MachinesView onNewSession={() => {}} />)
const picker = (machineId = LOCAL_MACHINE) => renderToStaticMarkup(<LocationPicker
  current={{ machineId, cwd: machineId === LOCAL_MACHINE ? '/work/app' : '/remote/app' }}
  localCwd="/work/app" recent={['/work/app', '/work/other']}
  onPickLocal={() => {}} onChooseLocalFolder={() => {}} onRemoveRecent={() => {}}
  onPickRemote={() => {}} onManageHosts={() => {}}
/>)
const remoteChat = (connectionId: string, draft = '') => {
  const draftStore = createComposerDraftStore(new Map(draft ? [[remoteDraftKey(connectionId, '/remote/app'), { input: draft, attachments: [] }]] : []))
  return renderToStaticMarkup(<RemoteChat
    connectionId={connectionId} cwd="/remote/app" draftStore={draftStore} queueStore={new RemotePromptQueueStore()} onDraftInput={() => {}}
    scrollRef={createRef()} textareaRef={createRef()} renderLocationPicker={() => null}
    onSessionAdopted={() => {}} surface={{ target: null, primaryVisible: true, state: createRightSurfaceState(), onAction: () => {} }}
  />)
}

beforeEach(async () => {
  vi.stubGlobal('window', { scry: { desktopRemote: { list, catalog } } })
  forgetRemoteCatalog(host.id)
  catalog.mockReset().mockResolvedValue({
    projects: [{ path: '/remote/app', label: 'Remote app' }], providers: [], providerEvidence: 'host_snapshot',
    sessions: [{ sessionId: 'remote-session', externalSessionId: 'native', providerId: 'pi', cwd: '/remote/app', label: 'Remote work', ts: 10, isActive: true }]
  })
  list.mockReset().mockResolvedValue([])
  await refreshDesktopConnections()
})
afterEach(() => vi.unstubAllGlobals())

describe('saved host projection', () => {
  it('retains saved hosts when disconnected instead of treating them as unpaired', async () => {
    list.mockResolvedValue([{ ...host, state: 'disconnected' }])
    await refreshDesktopConnections()
    expect(hosts()).toContain('mac2')
    expect(hosts()).toContain('未连接')
    expect(hosts()).not.toContain('还没有添加主机')
  })

  it('keeps outbound targets and inbound devices in their own sections of the machines page', async () => {
    list.mockResolvedValue([host])
    await refreshDesktopConnections()
    const html = hosts()
    expect(html).toContain('aria-label="本机"')
    expect(html).toContain('aria-label="执行目标"')
    expect(html).toContain('aria-label="已配对的设备"')
    expect(html).toContain(`aria-label="${copy.inboundTitle}"`)
    expect(html).not.toContain('打开主机页')
    expect(html).not.toContain('通过 SSH 访问本机')
  })

  it('no longer lists the retired remote access settings tab', () => {
    const html = renderToStaticMarkup(<SettingsModal theme="dark" onThemeChange={() => {}} onSessionsChanged={() => {}} onClose={() => {}} />)
    expect(html).not.toContain('远程访问')
    expect(html).not.toContain('已迁移')
    expect(html).not.toContain('settings-migrated')
    expect(html).not.toContain('remote-connections-settings')
    expect(html).not.toContain('remote-pairing')
  })

  it('does not present a failed saved-host read as an empty list', async () => {
    list.mockRejectedValue(new Error('keychain unavailable'))
    await refreshDesktopConnections()
    const html = hosts()
    expect(html).toContain('没能读取远程主机')
    expect(html).not.toContain('keychain unavailable')
    expect(html).not.toContain(copy.noHostsHint)
  })

  it('coalesces overlapping connection reads instead of issuing competing snapshots', async () => {
    let resolve!: (hosts: DesktopRemoteConnection[]) => void
    list.mockClear().mockReturnValueOnce(new Promise(done => { resolve = done }))
    const first = refreshDesktopConnections()
    const overlapping = refreshDesktopConnections()
    expect(list).toHaveBeenCalledTimes(1)
    resolve([host])
    await Promise.all([first, overlapping])
    expect(hosts()).toContain('mac2')
    expect(hosts()).toContain(copy.status.connected)
  })
})

describe('remote sidebar activity evidence', () => {
  it.each(['connected', 'disconnected', 'pairing'] as const)('only shows live activity on a connected host (%s)', async (state) => {
    list.mockResolvedValue([{ ...host, state }])
    await refreshDesktopConnections()
    await refreshRemoteCatalog(host.id)
    const html = renderToStaticMarkup(<RemoteSidebar />)
    expect(html).toContain('Remote work')
    expect(html.includes('class="sb-running sb-sr-only"')).toBe(state === 'connected')
    expect(html).not.toContain('sb-row-marker')
    expect(html).not.toContain('sb-run-orb')
    expect(html).toContain('provider-glyph sb-provider')
  })

  it('keeps cached history but not activity after a failed catalog read, including while refreshing', async () => {
    list.mockResolvedValue([host])
    await refreshDesktopConnections()
    await refreshRemoteCatalog(host.id)
    catalog.mockRejectedValueOnce(new Error('catalog unavailable'))
    await refreshRemoteCatalog(host.id)
    let resolve!: (value: DesktopRemoteCatalog) => void
    catalog.mockReturnValueOnce(new Promise((done) => { resolve = done }))
    const pending = refreshRemoteCatalog(host.id)
    const html = renderToStaticMarkup(<RemoteSidebar />)
    expect(html).toContain('Remote work')
    expect(html).toContain('data-state="unknown"')
    expect(html).not.toContain('class="sb-running"')
    resolve({ projects: [], providers: [], sessions: [], providerEvidence: 'host_snapshot' })
    await pending
  })
})

describe('composer execution location', () => {
  it('names the authenticated terminal host instead of labeling every terminal local', () => {
    const html = renderToStaticMarkup(<TerminalSurface cwd="/remote/app" active={false} machineLabel="mac2" />)
    expect(html).toContain('aria-label="mac2终端"')
    expect(html).not.toContain('aria-label="本机终端"')
  })

  it('renders exactly the local workdir picker when no host is saved', () => {
    const local = renderToStaticMarkup(<WorkdirPicker cwd="/work/app" recent={['/work/app', '/work/other']}
      onChoose={() => {}} onUnbind={() => {}} onPick={() => {}} onRemove={() => {}} />)
    expect(picker()).toBe(local)
  })

  it('lists directories as rows with the bound directory selected instead of a native select', () => {
    const html = renderToStaticMarkup(<WorkdirMenuItems cwd="/work/app" recent={['/work/app', '/work/other']}
      onClose={() => {}} onChoose={() => {}} onUnbind={() => {}} onPick={() => {}} onRemove={() => {}} />)
    expect(html).not.toContain('<select')
    expect(html).toMatch(/aria-selected="true" data-workdir-path="\/work\/app"/)
    expect(html).toContain('data-workdir-path="/work/other"')
    expect(html).toContain('data-workdir-option="unbound"')
  })

  it('names the machine once a host is saved', async () => {
    list.mockResolvedValue([host])
    await refreshDesktopConnections()
    expect(picker()).toContain('执行位置：本机 / /work/app')
    expect(picker('mac2')).toContain('执行位置：mac2 / /remote/app')
  })

  it('keeps a forgotten remote target explicit instead of showing the local machine', () => {
    const html = picker('removed')
    expect(html).toContain('远程主机不可用')
    expect(html).not.toContain('执行位置：本机')
  })
})

describe('remote conversation guards', () => {
  it('blocks send for a forgotten host and keeps the draft', () => {
    const html = remoteChat('removed', 'unsent draft')
    expect(html).toContain('这台主机已不在保存列表中')
    expect(html).toContain('unsent draft')
    expect(html).toMatch(/<button[^>]*class="send"[^>]*disabled=""/)
  })

  it('labels a failed status read unknown and never as connected', async () => {
    list.mockResolvedValue([host])
    await refreshDesktopConnections()
    list.mockRejectedValue(new Error('keychain unavailable'))
    await refreshDesktopConnections()
    const html = remoteChat('mac2', 'draft')
    expect(html).toContain('无法确认 mac2 的连接状态')
    expect(html).toMatch(/<button[^>]*class="send"[^>]*disabled=""/)
  })

  it('offers an explicit connect action for a disconnected host', async () => {
    list.mockResolvedValue([{ ...host, state: 'disconnected' }])
    await refreshDesktopConnections()
    const html = remoteChat('mac2')
    expect(html).toContain('mac2 未连接。草稿会保留，连接后不会自动发送。')
    expect(html).toContain('>连接</button>')
  })

  it('shows managed Worktree controls only for a connected capable host and a new session', async () => {
    list.mockResolvedValue([host])
    catalog.mockResolvedValue({
      projects: [{ path: '/remote/app', label: 'Remote app' }], providers: [], providerEvidence: 'host_snapshot',
      sessions: [], managedWorktrees: 1
    })
    await refreshDesktopConnections()
    await refreshRemoteCatalog(host.id)
    const capable = remoteChat('mac2', 'draft')
    expect(capable).toContain('aria-label="工作区与分支"')
    expect(capable).toContain('当前工作区')

    catalog.mockResolvedValue({ projects: [{ path: '/remote/app', label: 'Remote app' }], providers: [], providerEvidence: 'host_snapshot', sessions: [] })
    await refreshRemoteCatalog(host.id)
    expect(remoteChat('mac2', 'draft')).not.toContain('aria-label="工作区与分支"')
  })

  it('does not advertise a local Shell for an unavailable remote terminal', () => {
    const html = renderToStaticMarkup(<RightSurfacePanel
      openIds={[]} activeId={null} contents={{}} maximized={false}
      unavailable={{ terminal: 'mac2 暂未提供终端；不会启动本机 Shell。' }}
      onOpen={() => {}} onActivate={() => {}} onClose={() => {}} onHide={() => {}} onToggleMaximized={() => {}}
    />)
    expect(html).toContain('mac2 暂未提供终端；不会启动本机 Shell。')
    expect(html).not.toContain('启动本机 Shell；未绑定时从用户主目录开始。')
  })

  it('names the executing host in permission copy instead of this Mac', () => {
    const full = remotePermissionOption({ id: 'full_access', label: '本机完全访问' }, 'mac2')
    expect(full.label).toBe('完全访问 · mac2')
    expect(full.description).toContain('mac2 上的用户权限')
    const provider: RemoteProviderRef = {
      id: 'claude', label: 'Claude', available: true,
      models: [{ id: 'm1', label: 'M1' }], efforts: [{ id: 'high', label: 'High' }],
      permissions: [{ id: 'default', label: '默认审批' }]
    }
    const catalog = remoteRunControlCatalog(provider, 'mac2')
    expect(catalog.permissions[0].label).toBe('默认审批 · mac2')
    expect(catalog.models[0].efforts.map(effort => effort.id)).toEqual(['high'])
  })
})

describe('remote sidebar project actions and worktree grouping', () => {
  it('offers a main conversation independently of disclosure and new draft before a native session exists', async () => {
    list.mockResolvedValue([host])
    catalog.mockResolvedValue({ projects: [{ path: '/remote/app', label: 'Remote app' },
      { path: '/removed', label: 'Removed' }], removedProjectPaths: ['/removed'], sessions: [], providers: [], providerEvidence: 'host_snapshot' })
    await refreshDesktopConnections()
    await refreshRemoteCatalog(host.id)
    function Projects({ query }: { query: string }) {
      const groups = useRemoteProjectGroups(query)
      return <SidebarRemoteProjects groups={groups} active={{ connectionId: host.id, cwd: '/remote/app', projectMain: true }}
        collapsed={new Set()} onToggle={() => {}} onPickSession={() => {}} onNewProjectChat={() => {}} onOpenProjectChat={() => {}} />
    }
    const html = renderToStaticMarkup(<Projects query="" />)
    expect(html).toMatch(/<button[^>]*sb-proj-toggle[^>]*aria-expanded="true"|<button[^>]*aria-expanded="true"[^>]*sb-proj-toggle/)
    expect(html).toMatch(/<button[^>]*sb-proj-head on[^>]*aria-current="page"/)
    expect(html).toContain('sb-proj-new')
    expect(html).not.toContain('Removed')
    expect(renderToStaticMarkup(<Projects query="mac2" />)).toContain('Remote app')
    expect(renderToStaticMarkup(<Projects query="different" />)).not.toContain('Remote app')
  })

  it('renders the project actions button, groups worktree sessions by projectCwd, respects removedProjectPaths, and sorts pinned remote projects', async () => {
    list.mockResolvedValue([host])
    catalog.mockResolvedValue({
      projectActions: true,
      sessionActions: true,
      projects: [{ path: '/remote/trade-telemetry', label: 'Trade Telemetry', pinnedAt: 999 }],
      removedProjectPaths: ['/remote/removed'],
      providers: [],
      providerEvidence: 'host_snapshot',
      sessions: [
        {
          sessionId: 'wt-1', externalSessionId: 'wt-native', providerId: 'codex',
          cwd: '/userData/worktrees/h/4c2ad716-bf6d823388ef',
          projectCwd: '/remote/trade-telemetry',
          label: 'Worktree session', ts: 50
        },
        {
          sessionId: 'removed-active', externalSessionId: 'removed-native', providerId: 'codex',
          cwd: '/remote/removed', label: 'Hidden active', ts: 60
        },
        {
          sessionId: 'removed-archived', externalSessionId: 'removed-arch-native', providerId: 'codex',
          cwd: '/remote/removed', label: 'Visible archived', ts: 40, archivedAt: 41
        }
      ]
    })
    await refreshDesktopConnections()
    await refreshRemoteCatalog(host.id)

    function MixedSidebar() {
      const remoteGroups = useRemoteProjectGroups('')
      return <SidebarProjects
        projects={[{ cwd: '/local/newer', name: 'Local Newer', mtime: 200, sessions: [] }]}
        q="" remoteGroups={remoteGroups} showRemote activeCwd={null} activeSessionId={null}
        collapsed={new Set()} toggle={() => {}} openProjectMenu={() => {}}
        renderSession={() => null} renderConversation={() => null}
        renderRemoteProject={(project) => <SidebarRemoteProjects key={project.key} groups={[project]}
          active={{ connectionId: host.id, cwd: '/userData/worktrees/h/4c2ad716-bf6d823388ef', externalSessionId: 'wt-native' }}
          collapsed={new Set()} onToggle={() => {}} onPickSession={() => {}} onNewProjectChat={() => {}} />}
      />
    }
    const html = renderToStaticMarkup(<MixedSidebar />)
    expect(html).toContain('Trade Telemetry')
    expect(html).toContain('Worktree session')
    expect(html).not.toContain('aria-label="4c2ad716-bf6d823388ef')
    expect(html.match(/class="sb-proj sb-remote-proj/g)).toHaveLength(1)
    expect(html).not.toContain('Hidden active')
    expect(html).toContain('class="ico sb-project-pin"')
    expect(html).toContain('class="sb-proj-act sb-proj-more"')
    expect(html).not.toMatch(/class="sb-proj-act sb-proj-more"[^>]*disabled/)
    expect(html).toContain('aria-current="true"')
    expect(html.indexOf('Trade Telemetry')).toBeLessThan(html.indexOf('Local Newer'))

    function ArchivedProbe() {
      const archived = useRemoteProjectGroups('', true)
      return <>{archived.map(g => `${g.cwd}:${g.sessions.map(s => s.label).join(',')}`).join('|')}</>
    }
    expect(renderToStaticMarkup(<ArchivedProbe />)).toBe('/remote/removed:Visible archived')
  })

  it('disables the remote project actions button with an upgrade hint on older hosts and hides Finder reveal in the menu', async () => {
    list.mockResolvedValue([host])
    catalog.mockResolvedValue({
      projects: [{ path: '/remote/app', label: 'Remote app' }],
      providers: [],
      providerEvidence: 'host_snapshot',
      sessions: [{ sessionId: 's1', externalSessionId: 'n1', providerId: 'pi', cwd: '/remote/app', label: 'Task', ts: 10 }]
    })
    await refreshDesktopConnections()
    await refreshRemoteCatalog(host.id)
    const html = renderToStaticMarkup(<RemoteSidebar />)
    expect(html).toMatch(/class="sb-proj-act sb-proj-more"[^>]*disabled=""/)
    expect(html).toContain('请更新并重启 mac2 上的 Scry，以启用项目管理。')

    const menuHtml = renderToStaticMarkup(
      <SidebarProjectMenu
        menu={{ project: { cwd: '/remote/app', name: 'Remote app', mtime: 10, sessions: [] }, anchor: {} as HTMLElement }}
        onClose={() => {}}
        onNewProjectChat={() => {}}
        onToggleProjectPin={() => {}}
        onRenameProject={() => {}}
        onRemoveProject={() => {}}
      />
    )
    expect(menuHtml).toContain('新建会话')
    expect(menuHtml).toContain('置顶项目')
    expect(menuHtml).toContain('编辑项目名称')
    expect(menuHtml).toContain('移除项目')
    expect(menuHtml).not.toContain('在 Finder 中显示')
  })
})
