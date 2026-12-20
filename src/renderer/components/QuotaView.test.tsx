import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { AgentQuota } from '@shared/agent-quota'
import { QuotaGroups } from './QuotaView'
import { SidebarNav } from './SidebarNav'
import { ViewChrome } from './ViewChrome'

const now = Date.UTC(2026, 11, 12)
const snapshot = { status: 'available', source: '本机快照', observedAt: now - 60_000 } as const
const render = (...quotas: AgentQuota[]) => renderToStaticMarkup(<QuotaGroups quotas={quotas} now={now} />)

describe('Agent 额度', () => {
  it('在分析和机器之间标明当前页', () => {
    const html = renderToStaticMarkup(<SidebarNav onAnalytics={() => {}} onQuota={() => {}} quotaActive onMachines={() => {}} />)
    expect(html).toMatch(/分析.*aria-current="page".*额度.*机器/)
  })

  it('puts the local quota button immediately before the summary and the right workbench', () => {
    const actions = { onQuota() {}, onToggleSummary() {}, onTogglePanel() {} }
    const local = renderToStaticMarkup(<ViewChrome {...actions} cwd={null} showSummary={false} showPanel={false} />)
    expect(local).toMatch(/aria-expanded="false"[^>]*aria-label="Agent 额度".*切换固定摘要.*右侧工作区/)
    expect(local).not.toContain('role="dialog"')
    const remote = renderToStaticMarkup(<ViewChrome {...actions} cwd="/remote" showSummary={false} showPanel={false}
      machine={{ label: '远端', remote: true }} />)
    expect(remote).not.toContain('Agent 额度')
  })

  it('folds only unavailable accounts in the compact view and opens them when nothing is available', () => {
    const unavailable = { providerId: 'codex', status: 'unavailable', reason: '请先登录' } as const
    const available = { ...snapshot, providerId: 'claude', windows: [{ label: '7 天', remainingPercent: 36 }] } as const
    const mixed = renderToStaticMarkup(<QuotaGroups quotas={[{ ...available, windows: [...available.windows] }, unavailable]} now={now} compact />)
    expect(mixed).toContain('36%')
    expect(mixed).toMatch(/<details class="quota-unavailable"><summary>不可用的 Agent（1）/)
    expect(mixed).toContain('请先登录')
    const empty = renderToStaticMarkup(<QuotaGroups quotas={[unavailable]} now={now} compact />)
    expect(empty).toMatch(/<details [^>]*open=""/)
    expect(empty).not.toContain('0%')
  })

  it('按账号显示剩余比例、积分和重置时间，不把总量缺失当成零', () => {
    const html = render(
      { ...snapshot, providerId: 'antigravity', plan: 'AI Ultra', windows: [
        { label: 'Gemini · 7 天', remainingPercent: 2, resetAt: now + 548 * 60_000 }
      ] },
      { ...snapshot, providerId: 'qoder', windows: [
        { label: '个人额度', remaining: 675, total: 1000, unit: '积分' },
        { label: '加量包', remaining: 33, unit: '积分' }
      ] }
    )
    expect(html).toContain('AI Ultra')
    expect(html).toContain('9 小时 8 分')
    expect(html).toContain('2%')
    expect(html).toContain('额度不足')
    expect(html).toMatch(/Qoder.*个人额度.*675.*1,000.*积分.*加量包.*33 积分/)
    expect(html).toContain('未提供')
    expect(html).not.toContain('0%')
  })

  it('区分确切为零、部分数据、已过重置时间和不可用', () => {
    const html = render(
      { ...snapshot, providerId: 'pi', status: 'partial', reason: '部分模型未提供额度', windows: [
        { label: '5 小时', remainingPercent: 0 }
      ] },
      { ...snapshot, providerId: 'claude', windows: [
        { label: '7 天', remainingPercent: 83, resetAt: now }
      ] },
      { providerId: 'opencode', status: 'unavailable', reason: '当前账号没有提供额度数据' }
    )
    expect(html).toContain('部分模型未提供额度')
    expect(html).toContain('已过重置时间')
    expect(html).not.toContain('83%')
    expect(html).toContain('当前账号没有提供额度数据')
    expect(html).toContain('不可用')
    expect(html).toContain('0%')
    expect(html).toContain('本机快照')
  })

  it('标明 Pi 本机配置，舍入后不会把少量剩余写成用尽或满额', () => {
    const html = render({
      ...snapshot, providerId: 'pi',
      windows: [
        { label: '5 小时', remainingPercent: 0.002 },
        { label: '7 天', remainingPercent: 99.99 },
        { label: '30 天', remainingPercent: 43.5678 }
      ]
    })
    expect(html).toContain('Pi · 本机配置')
    expect(html).toContain('&lt;0.1%')
    expect(html).toContain('&gt;99.9%')
    expect(html).toContain('43.6%')
  })
})
