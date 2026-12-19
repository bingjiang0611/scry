import * as shared from './shared'
const { describe, it, expect, renderToStaticMarkup, ViewChrome, AuxViewTopbar } = shared

describe('ViewChrome 顶栏', () => {
  it('隐藏 Provider 状态，只保留项目与面板入口', () => {
    const html = renderToStaticMarkup(
      <ViewChrome
        cwd={null}
        showSummary
        showPanel
        onToggleSummary={() => {}}
        onTogglePanel={() => {}}
      />
    )
    expect(html).not.toContain('tb-agent-status')
    expect(html).not.toContain('正在检测 agent')
    expect(html).toContain('class="tb-thread"')
    expect(html).toContain('不绑定项目')
    expect(html).toContain('aria-label="切换固定摘要"')
    expect(html).toContain('title="收起摘要"')
    expect(html).toContain('title="右侧工作区"')
    expect(html).not.toContain('title="工作区文件"')
  })

  it('绑定项目时只显示面板入口，不混入文件快捷入口或集成入口', () => {
    const html = renderToStaticMarkup(
      <ViewChrome
        cwd="/tmp/sample-workspace"
        showSummary
        showPanel
        onToggleSummary={() => {}}
        onTogglePanel={() => {}}
      />
    )
    expect(html).not.toContain('title="工作区文件"')
    expect(html).toContain('sample-workspace')
    expect(html).toContain('title="收起摘要"')
    expect(html).toContain('title="右侧工作区"')
    expect(html).toContain('aria-label="右侧工作区"')
    expect(html).not.toContain('title="Skills"')
    expect(html).not.toContain('title="MCP"')
  })
})
describe('AuxViewTopbar 顶栏', () => {
  it('折叠侧栏时把展开按钮和返回按钮放在同一行，并保留返回入口', () => {
    const html = renderToStaticMarkup(
      <AuxViewTopbar sidebarCollapsed onToggleSidebar={() => {}} onBack={() => {}} />
    )
    expect(html).toContain('class="topbar compact aux-view-topbar"')
    expect(html).toContain('class="tb-leading"')
    expect(html).toContain('aria-label="展开侧栏"')
    expect(html).toContain('class="btn quiet sm aux-back-btn"')
    expect(html).toContain('aria-label="返回上一个页面"')
    expect(html).toContain('>返回<')
  })

  it('侧栏展开时保留返回按钮且不重复渲染展开按钮', () => {
    const html = renderToStaticMarkup(<AuxViewTopbar onBack={() => {}} />)
    expect(html).not.toContain('aria-label="展开侧栏"')
    expect(html).toContain('aria-label="返回上一个页面"')
  })
})

describe('ViewChrome 折叠侧栏布局', () => {
  it('把展开按钮和项目标题包在同一个前导格里，避免标题被网格挤到第二行', () => {
    const html = renderToStaticMarkup(
      <ViewChrome cwd="/tmp/sample-workspace" showSummary showPanel sidebarCollapsed onToggleSidebar={() => {}} />
    )
    const leading = html.indexOf('class="tb-leading"')
    const expand = html.indexOf('class="sb-chrome-circle sb-expand-btn"')
    const thread = html.indexOf('class="tb-thread"')
    const spacer = html.indexOf('class="tb-spacer"')
    expect(leading).toBeGreaterThan(-1)
    expect(expand).toBeGreaterThan(leading)
    expect(thread).toBeGreaterThan(expand)
    expect(spacer).toBeGreaterThan(thread)
  })
})
