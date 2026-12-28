import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ProjectMeta } from '../env'
import type { SessionCollaboration } from '@shared/session-messaging-ipc'
import { SidebarProjects, collabFoldOpen, pruneCollabFoldOverrides } from './SidebarProjects'
import { SidebarConversationRow } from './SidebarConversationRow'
import { Sidebar } from './Sidebar'

const project: ProjectMeta = {
  cwd: '/work/rotom', name: 'Rotom Project', mtime: 2,
  sessions: [
    { sessionId: 'root-session', providerId: 'codex', mtime: 3, preview: '主会话', count: 1 },
    { sessionId: 'rotom-session', providerId: 'rotom' as never, agentProfileId: 'rotom:default', mtime: 4,
      preview: 'Rotom 子任务', count: 2 },
    { sessionId: 'other-session', providerId: 'claude', mtime: 1, preview: '独立会话', count: 1 }
  ]
}

const collaboration = {
  rootId: 'conversation:root', pending: 1, activeRoots: [],
  members: [
    { rowId: 'root', parentRowId: null, sessionKey: 'root-session', parentKey: null, title: '主会话', provider: 'codex',
      status: 'completed', at: 3, task: null, target: { kind: 'native', cwd: '/work/rotom', sessionId: 'root-session' } },
    { rowId: 'root\0rotom', parentRowId: 'root', sessionKey: 'rotom-session', parentKey: 'root-session',
      title: '[prompt redacted]', provider: 'rotom' as never, status: 'waiting' as never, at: 4, task: null,
      taskId: 'task-9f8e7d6c5b4a', parentRunId: 'run-parent', grantId: 'grant-1',
      target: { kind: 'native', cwd: '/work/rotom', sessionId: 'rotom-session' } }
  ]
} as unknown as SessionCollaboration

function groupHtml(html: string, rootKey: string): string {
  const start = html.indexOf(`data-collab-root="${rootKey}"`)
  const end = html.indexOf('data-collab-root="', start + 1)
  return html.slice(start, end === -1 ? undefined : end)
}

const foldedDetails = '<details class="sb-collab-children">'
const openDetails = '<details class="sb-collab-children" open="">'

describe('SidebarProjects collaboration groups', () => {
  it('folds a real delegated child under its parent while keeping unrelated rows in place', () => {
    const html = renderToStaticMarkup(<SidebarProjects
      projects={[project]} q="" remoteGroups={[]} showRemote={false} activeCwd="/work/rotom" activeSessionId={null}
      collapsed={new Set()} toggle={() => {}} openProjectMenu={() => {}}
      renderSession={(_cwd, session) => <div key={session.sessionId} data-session={session.sessionId}>{session.preview}</div>}
      renderConversation={() => null}
      renderRemoteProject={() => null}
      collaboration={collaboration}
    />)
    expect(html).toContain('data-collab-root="root-session"')
    expect(html).toContain('data-collab-root-status="completed"')
    expect(html).toContain('查看 1 个协作会话')
    expect(html).toContain('1 个任务')
    expect(html).toContain('data-collab-status="waiting"')
    expect(html).toContain('Rotom · 等待中')
    expect(html).toContain('data-task-id="task-9f8e7d6c5b4a"')
    expect(/redacted/i.test(html)).toBe(false)
    expect(html).toContain('Rotom 子任务')
    // The folded child still renders its real row, and unrelated rows are never dropped.
    expect(html).toContain('data-session="rotom-session"')
    expect(html).toContain('data-session="other-session"')
    expect(html.indexOf('data-session="root-session"')).toBeLessThan(html.indexOf('data-collab-status="waiting"'))
    expect(html.indexOf('data-collab-status="waiting"')).toBeLessThan(html.indexOf('data-session="other-session"'))
  })

  it('folds a managed delegation from ConversationSummary.delegation without repeating it on the member', () => {
    const delegatedProject: ProjectMeta = {
      ...project,
      conversations: [{
        id: 'rotom-child-conversation', cwd: '/work/rotom', title: '[prompt redacted]', revision: 1, turnCount: 1,
        lastRunOutcome: 'completed',
        delegation: { taskId: 'task-abcdef123456', parentSessionKey: 'root-session', parentRunId: 'run-parent',
          commandId: 'cmd-12345678', intentHash: 'hash', providerId: 'rotom', agentProfileId: 'rotom:default',
          permissionMode: 'full_access' }
      }]
    }
    const rootOnly = {
      rootId: 'conversation:root', pending: 0, activeRoots: [],
      members: [collaboration.members[0]!]
    } as unknown as SessionCollaboration
    const html = renderToStaticMarkup(<SidebarProjects
      projects={[delegatedProject]} q="" remoteGroups={[]} showRemote={false} activeCwd="/work/rotom" activeSessionId={null}
      collapsed={new Set()} toggle={() => {}} openProjectMenu={() => {}}
      renderSession={() => null}
      renderConversation={(conversation) => <SidebarConversationRow conversation={conversation} active={false}
        unread={false} waitingForAnswer={false} />}
      renderRemoteProject={() => null}
      collaboration={rootOnly}
    />)
    expect(html).toContain('data-collab-root="root-session"')
    expect(html).toContain('data-task-id="task-abcdef123456"')
    expect(html).toContain('任务 · 123456')
    expect(html).toContain('Rotom · 已完成')
    expect(/redacted/i.test(html)).toBe(false)
    expect(html).toContain('查看 1 个协作会话')
  })

  it('opens only the group holding the active managed conversation child in the same cwd', () => {
    const cwd = '/work/rotom'
    const multiProject: ProjectMeta = {
      ...project,
      cwd,
      sessions: [
        { sessionId: 'root-codex', providerId: 'codex', mtime: 5, preview: 'Codex 主会话', count: 1 },
        { sessionId: 'root-claude', providerId: 'claude', mtime: 4, preview: 'Claude 主会话', count: 1 }
      ],
      conversations: [
        {
          id: 'conv-codex-child', cwd, title: '代码子任务', revision: 1, turnCount: 1, lastRunOutcome: 'completed',
          delegation: { taskId: 'task-codex-111111', parentSessionKey: 'session-codex-root', parentRunId: 'run-1',
            commandId: 'cmd-1', intentHash: 'h', providerId: 'rotom', agentProfileId: 'rotom:default', permissionMode: 'full_access' }
        },
        {
          id: 'conv-claude-child', cwd, title: '审查子任务', revision: 1, turnCount: 1, lastRunOutcome: 'completed',
          delegation: { taskId: 'task-claude-222222', parentSessionKey: 'session-claude-root', parentRunId: 'run-2',
            commandId: 'cmd-2', intentHash: 'h', providerId: 'claude', agentProfileId: 'claude:default', permissionMode: 'full_access' }
        }
      ]
    }
    const multiCollaboration = {
      rootId: 'conversation:root', pending: 0, activeRoots: [],
      members: [
        { rowId: 'root-codex', parentRowId: null, sessionKey: 'session-codex-root', parentKey: null, title: 'Codex 主会话', provider: 'codex',
          status: 'completed', at: 5, task: null, target: { kind: 'native', cwd, sessionId: 'root-codex' } },
        { rowId: 'root-claude', parentRowId: null, sessionKey: 'session-claude-root', parentKey: null, title: 'Claude 主会话', provider: 'claude',
          status: 'completed', at: 4, task: null, target: { kind: 'native', cwd, sessionId: 'root-claude' } }
      ]
    } as unknown as SessionCollaboration
    const render = (activeConversationId?: string) => renderToStaticMarkup(<SidebarProjects
      projects={[multiProject]} q="" remoteGroups={[]} showRemote={false} activeCwd={cwd} activeSessionId={null}
      activeConversationId={activeConversationId}
      collapsed={new Set()} toggle={() => {}} openProjectMenu={() => {}}
      renderSession={(_cwd, session) => <div key={session.sessionId} data-session={session.sessionId}>{session.preview}</div>}
      renderConversation={(conversation) => <div key={conversation.id} data-conversation={conversation.id}>{conversation.title}</div>}
      renderRemoteProject={() => null}
      collaboration={multiCollaboration}
    />)
    const codexActive = render('conv-codex-child')
    expect(groupHtml(codexActive, 'session-codex-root')).toContain(openDetails)
    expect(groupHtml(codexActive, 'session-claude-root')).toContain(foldedDetails)
    expect(groupHtml(codexActive, 'session-claude-root')).not.toContain(openDetails)

    const claudeActive = render('conv-claude-child')
    expect(groupHtml(claudeActive, 'session-claude-root')).toContain(openDetails)
    expect(groupHtml(claudeActive, 'session-codex-root')).toContain(foldedDetails)

    const noneActive = render(undefined)
    expect(noneActive).not.toContain(openDetails)
  })

  it('matches an active native child by cwd, provider and profile instead of opening another provider group', () => {
    const cwd = '/work/rotom'
    const sessions: ProjectMeta['sessions'] = [
      { sessionId: 'root-codex', providerId: 'codex', agentProfileId: 'codex:default', mtime: 5, preview: 'Codex 主会话', count: 1 },
      { sessionId: 'shared-child', providerId: 'codex', agentProfileId: 'codex:default', mtime: 5, preview: 'Codex 子会话', count: 1 },
      { sessionId: 'root-claude', providerId: 'claude', agentProfileId: 'claude:default', mtime: 4, preview: 'Claude 主会话', count: 1 },
      { sessionId: 'shared-child', providerId: 'claude', agentProfileId: 'claude:default', mtime: 4, preview: 'Claude 子会话', count: 1 }
    ]
    const nativeProject: ProjectMeta = { ...project, cwd, sessions }
    const nativeCollaboration = {
      rootId: 'conversation:root', pending: 0, activeRoots: [],
      members: [
        { rowId: 'root-codex', parentRowId: null, sessionKey: 'session-codex-root', parentKey: null, title: 'Codex 主会话', provider: 'codex',
          status: 'completed', at: 5, task: null, target: { kind: 'native', cwd, sessionId: 'root-codex', profile: 'codex:default' } },
        { rowId: 'child-codex', parentRowId: 'root-codex', sessionKey: 'session-codex-child', parentKey: 'session-codex-root', title: 'Codex 子会话', provider: 'codex',
          status: 'completed', at: 5, task: null, target: { kind: 'native', cwd, sessionId: 'shared-child', profile: 'codex:default' } },
        { rowId: 'root-claude', parentRowId: null, sessionKey: 'session-claude-root', parentKey: null, title: 'Claude 主会话', provider: 'claude',
          status: 'completed', at: 4, task: null, target: { kind: 'native', cwd, sessionId: 'root-claude', profile: 'claude:default' } },
        { rowId: 'child-claude', parentRowId: 'root-claude', sessionKey: 'session-claude-child', parentKey: 'session-claude-root', title: 'Claude 子会话', provider: 'claude',
          status: 'completed', at: 4, task: null, target: { kind: 'native', cwd, sessionId: 'shared-child', profile: 'claude:default' } }
      ]
    } as unknown as SessionCollaboration
    const render = (activeProviderId: 'codex' | 'claude', activeAgentProfileId?: string) => renderToStaticMarkup(<SidebarProjects
      projects={[nativeProject]} q="" remoteGroups={[]} showRemote={false} activeCwd={cwd} activeSessionId="shared-child"
      activeProviderId={activeProviderId} activeAgentProfileId={activeAgentProfileId}
      collapsed={new Set()} toggle={() => {}} openProjectMenu={() => {}}
      renderSession={(_cwd, session) => <div key={`${session.providerId}:${session.sessionId}`} data-session={`${session.providerId}:${session.sessionId}`}>{session.preview}</div>}
      renderConversation={() => null}
      renderRemoteProject={() => null}
      collaboration={nativeCollaboration}
    />)
    const codexActive = render('codex', 'codex:default')
    expect(groupHtml(codexActive, 'session-codex-root')).toContain(openDetails)
    expect(groupHtml(codexActive, 'session-claude-root')).toContain(foldedDetails)

    const claudeActive = render('claude', 'claude:default')
    expect(groupHtml(claudeActive, 'session-claude-root')).toContain(openDetails)
    expect(groupHtml(claudeActive, 'session-codex-root')).toContain(foldedDetails)

    const wrongProfile = render('codex', 'codex:other')
    expect(wrongProfile).not.toContain(openDetails)
  })

  it('keeps explicit fold toggles and switching active children from leaking into other groups', () => {
    const g1 = 'collab:/work/rotom:session:root-1'
    const g2 = 'collab:/work/rotom:session:root-2'
    const g3 = 'collab:/work/rotom:session:root-3'
    let overrides: Record<string, { activeChildKey: string | null; open: boolean }> = {}
    expect(collabFoldOpen(overrides, g1, 'session:child-1')).toBe(true)
    expect(collabFoldOpen(overrides, g2, null)).toBe(false)

    overrides = { ...pruneCollabFoldOverrides(overrides, 'session:child-1'), [g1]: { activeChildKey: 'session:child-1', open: false } }
    expect(collabFoldOpen(overrides, g1, 'session:child-1')).toBe(false)
    overrides = { ...pruneCollabFoldOverrides(overrides, 'session:child-1'), [g2]: { activeChildKey: null, open: true } }
    expect(collabFoldOpen(overrides, g3, null)).toBe(false)
    expect(collabFoldOpen(overrides, g2, null)).toBe(true)

    overrides = pruneCollabFoldOverrides(overrides, 'session:child-2')
    expect(collabFoldOpen(overrides, g1, null)).toBe(false)
    expect(collabFoldOpen(overrides, g2, 'session:child-2')).toBe(true)
    expect(collabFoldOpen(overrides, g2, null)).toBe(true)

    overrides = pruneCollabFoldOverrides(overrides, 'session:child-1')
    expect(collabFoldOpen(overrides, g1, 'session:child-1')).toBe(true)
  })

  it('forwards active child identity from Sidebar so the production projects view opens the active group', () => {
    const cwd = '/work/rotom'
    const sidebarProject: ProjectMeta = {
      ...project,
      cwd,
      sessions: [
        { sessionId: 'root-codex', providerId: 'codex', agentProfileId: 'codex:default', mtime: 5, preview: 'Codex 主会话', count: 1 },
        { sessionId: 'shared-child', providerId: 'codex', agentProfileId: 'codex:default', mtime: 5, preview: 'Codex 子会话', count: 1 },
        { sessionId: 'root-claude', providerId: 'claude', agentProfileId: 'claude:default', mtime: 4, preview: 'Claude 主会话', count: 1 },
        { sessionId: 'shared-child', providerId: 'claude', agentProfileId: 'claude:default', mtime: 4, preview: 'Claude 子会话', count: 1 }
      ]
    }
    const sidebarCollaboration = {
      rootId: 'conversation:root', pending: 0, activeRoots: [],
      members: [
        { rowId: 'root-codex', parentRowId: null, sessionKey: 'session-codex-root', parentKey: null, title: 'Codex 主会话', provider: 'codex',
          status: 'completed', at: 5, task: null, target: { kind: 'native', cwd, sessionId: 'root-codex', profile: 'codex:default' } },
        { rowId: 'child-codex', parentRowId: 'root-codex', sessionKey: 'session-codex-child', parentKey: 'session-codex-root', title: 'Codex 子会话', provider: 'codex',
          status: 'completed', at: 5, task: null, target: { kind: 'native', cwd, sessionId: 'shared-child', profile: 'codex:default' } },
        { rowId: 'root-claude', parentRowId: null, sessionKey: 'session-claude-root', parentKey: null, title: 'Claude 主会话', provider: 'claude',
          status: 'completed', at: 4, task: null, target: { kind: 'native', cwd, sessionId: 'root-claude', profile: 'claude:default' } },
        { rowId: 'child-claude', parentRowId: 'root-claude', sessionKey: 'session-claude-child', parentKey: 'session-claude-root', title: 'Claude 子会话', provider: 'claude',
          status: 'completed', at: 4, task: null, target: { kind: 'native', cwd, sessionId: 'shared-child', profile: 'claude:default' } }
      ]
    } as unknown as SessionCollaboration
    const base = {
      projects: [sidebarProject], collaboration: sidebarCollaboration,
      onNewChat: () => {}, onPick: () => {}, onTogglePin: () => {}, onArchive: () => {}
    }
    const nativeHtml = renderToStaticMarkup(<Sidebar {...base} activeCwd={cwd} activeSessionId="shared-child"
      activeProviderId="codex" activeAgentProfileId="codex:default" />)
    expect(groupHtml(nativeHtml, 'session-codex-root')).toContain(openDetails)
    expect(groupHtml(nativeHtml, 'session-claude-root')).toContain(foldedDetails)

    const conversationProject: ProjectMeta = {
      ...sidebarProject,
      conversations: [{
        id: 'conv-active-child', cwd, title: '活动子任务', revision: 1, turnCount: 1, lastRunOutcome: 'completed',
        delegation: { taskId: 'task-active-123456', parentSessionKey: 'session-codex-root', parentRunId: 'run-1',
          commandId: 'cmd-1', intentHash: 'h', providerId: 'rotom', agentProfileId: 'rotom:default', permissionMode: 'full_access' }
      }]
    }
    const conversationHtml = renderToStaticMarkup(<Sidebar {...base} projects={[conversationProject]}
      activeCwd={cwd} activeSessionId={null} activeConversationId="conv-active-child"
      activeProviderId="codex" activeAgentProfileId="codex:default" />)
    expect(groupHtml(conversationHtml, 'session-codex-root')).toContain(openDetails)
    expect(groupHtml(conversationHtml, 'session-claude-root')).toContain(foldedDetails)
  })

  it('shows an interrupted synthesized delegation as unknown instead of stopped', () => {
    const interruptedProject: ProjectMeta = {
      ...project,
      conversations: [{
        id: 'rotom-child-conversation', cwd: '/work/rotom', title: '子任务', revision: 1, turnCount: 1,
        lastRunOutcome: 'interrupted',
        delegation: { taskId: 'task-abcdef123456', parentSessionKey: 'root-session', parentRunId: 'run-parent',
          commandId: 'cmd-12345678', intentHash: 'hash', providerId: 'rotom', agentProfileId: 'rotom:default',
          permissionMode: 'full_access' }
      }]
    }
    const rootOnly = {
      rootId: 'conversation:root', pending: 0, activeRoots: [],
      members: [collaboration.members[0]!]
    } as unknown as SessionCollaboration
    const html = renderToStaticMarkup(<SidebarProjects
      projects={[interruptedProject]} q="" remoteGroups={[]} showRemote={false} activeCwd="/work/rotom" activeSessionId={null}
      collapsed={new Set()} toggle={() => {}} openProjectMenu={() => {}}
      renderSession={() => null}
      renderConversation={(conversation) => <SidebarConversationRow conversation={conversation} active={false}
        unread={false} waitingForAnswer={false} />}
      renderRemoteProject={() => null}
      collaboration={rootOnly}
    />)
    expect(html).toContain('data-collab-root="root-session"')
    expect(html).toContain('Rotom · 状态未知')
    expect(html).not.toContain('Rotom · 已停止')
    expect(html).toContain('查看 1 个协作会话')
  })
})
