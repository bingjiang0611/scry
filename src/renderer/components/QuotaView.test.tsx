import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { AgentQuota } from '@shared/agent-quota'
import { QuotaGroups } from './QuotaView'
import { SidebarNav } from './SidebarNav'

const now = Date.UTC(2026, 11, 12)
const snapshot = { status: 'available', source: '本机快照', observedAt: now - 60_000 } as const
const render = (...quotas: AgentQuota[]) => renderToStaticMarkup(<QuotaGroups quotas={quotas} now={now} />)

describe('Agent 额度', () => {
  it('在分析和机器之间标明当前页', () => {
    const html = renderToStaticMarkup(<SidebarNav onAnalytics={() => {}} onQuota={() => {}} quotaActive onMachines={() => {}} />)
    expect(html).toMatch(/分析.*aria-current="page".*额度.*机器/)
  })

  it('按账号显示剩余比例、积分和重置时间，不把总量缺失当成零', () => {
    const html = render(
      { ...snapshot, providerId: 'antigravity', plan: 'AI Ultra', windows: [
        { label: 'Gemini · 7 天', remainingPercent: 2, resetAt: now + 548 * 60_000 }
      ] },
      { ...snapshot, providerId: 'qoder', agentProfileId: 'pro', profileName: '工作', windows: [
        { label: '每月', remaining: 675, total: 1000, unit: '积分' }
      ] },
      { ...snapshot, providerId: 'qoder', agentProfileId: 'personal', profileName: '个人', windows: [
        { label: '加量包', remaining: 33, unit: '积分' }
      ] }
    )
    expect(html).toContain('AI Ultra')
    expect(html).toContain('9 小时 8 分')
    expect(html).toContain('2%')
    expect(html).toContain('额度不足')
    expect(html).toMatch(/Qoder.*工作.*675.*1,000.*积分.*Qoder.*个人.*33 积分/)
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

  it('保留已有的 Pi 显示名，舍入后不会把少量剩余写成用尽或满额', () => {
    const html = render({
      ...snapshot, providerId: 'pi', agentProfileId: 'pi:rotom', profileName: 'Pi · Rotom',
      windows: [
        { label: '5 小时', remainingPercent: 0.002 },
        { label: '7 天', remainingPercent: 99.99 },
        { label: '30 天', remainingPercent: 43.5678 }
      ]
    })
    expect(html).toContain('Pi · Rotom')
    expect(html).not.toContain('Pi · Pi')
    expect(html).toContain('&lt;0.1%')
    expect(html).toContain('&gt;99.9%')
    expect(html).toContain('43.6%')
  })
})
