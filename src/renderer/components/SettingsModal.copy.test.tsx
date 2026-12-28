import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ArchivedChatsPanel, SettingsModal } from './Modals'

describe('Settings copy density', () => {
  it('keeps theme controls without repeating their purpose or persistence', () => {
    const html = renderToStaticMarkup(<SettingsModal theme="dark" onThemeChange={() => {}} onSessionsChanged={() => {}} onClose={() => {}} />)
    expect(html).toContain('role="group" aria-label="界面主题"')
    expect(html).toContain('aria-pressed="true">深色')
    expect(html).toContain('深色')
    expect(html).toContain('浅色')
    expect(html).not.toContain('选择 Scry 的全局界面主题')
    expect(html).not.toContain('低光环境')
    expect(html).not.toContain('明亮环境')
    expect(html).not.toContain('modal-foot')
  })

  it('keeps archive discovery and empty states without storage implementation prose', () => {
    const html = renderToStaticMarkup(<ArchivedChatsPanel projects={[]} onRefresh={async () => {}} onSessionsChanged={() => {}} />)
    expect(html).toContain('没有本机已存档会话')
    expect(html).toContain('class="empty-state arch-empty"')
    expect(html).toContain('class="empty-state-picture" aria-hidden="true"')
    expect(html).toContain('搜索已存档会话')
    expect(html).not.toContain('存档后会话从左侧列表移出')
    expect(html).not.toContain('trace 都保留')
  })

  it('offers viewing and restoring each archived conversation separately, without an inline deletion action', () => {
    const conversations = ['first', 'second'].map(id => ({
      projectName: 'Scry',
      cwd: '/workspace',
      conversation: { id, cwd: '/workspace', title: '同名对话', archivedAt: 1, revision: 2, turnCount: 3 }
    }))
    const html = renderToStaticMarkup(
      <ArchivedChatsPanel projects={[]} conversations={conversations}
        onOpenConversation={() => {}} onRefresh={async () => {}} onSessionsChanged={() => {}} />
    )
    expect(html.match(/aria-label="查看对话：同名对话"/g) ?? []).toHaveLength(2)
    expect(html).toContain('data-open-archived-conversation="first"')
    expect(html).toContain('data-open-archived-conversation="second"')
    expect(html.match(/aria-label="取消存档：同名对话"/g) ?? []).toHaveLength(2)
    expect(html).toContain('删除全部旧版存档会话（仅本机）')
    expect(html).toContain('class="arch-danger" disabled=""')
    expect(html).not.toContain('aria-label="永久删除：同名对话"')
    expect(html).not.toContain('确认删除 Scry 副本')
  })
})
