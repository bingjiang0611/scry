import { describe, expect, it, vi } from 'vitest'
import type { AgentQuota } from '@shared/agent-quota'
import { createAgentQuotaStore } from './useAgentQuotas'

const quotas: AgentQuota[] = [{ providerId: 'claude', status: 'available', source: 'test', observedAt: 5,
  windows: [{ label: '7 天', remainingPercent: 36 }] }]

describe('Agent quota reads', () => {
  it('reads only on demand, joining concurrent refreshes within the same surface', async () => {
    const read = vi.fn(async () => quotas)
    const store = createAgentQuotaStore(read)
    expect(store.getSnapshot()).toEqual({ status: 'idle' })
    expect(read).not.toHaveBeenCalled()
    const seen: string[] = []
    const unsubscribe = store.subscribe(() => seen.push(store.getSnapshot().status))
    const opened = store.refresh()
    expect(store.refresh()).toBe(opened)
    await opened
    expect(seen).toEqual(['loading', 'ready'])
    expect(read).toHaveBeenCalledTimes(1)
    unsubscribe()
    await store.refresh()
    expect(read).toHaveBeenCalledTimes(2)
    expect(seen).toEqual(['loading', 'ready'])
  })

  it('does not carry a prior surface’s quota into a reopen after the CLI account changed', async () => {
    let account = quotas
    const read = vi.fn(async () => account)
    const first = createAgentQuotaStore(read)
    await first.refresh()
    account = [{ providerId: 'claude', status: 'unavailable', reason: '已退出登录' }]
    const reopened = createAgentQuotaStore(read)
    const opening = reopened.refresh()
    expect(reopened.getSnapshot()).toEqual({ status: 'loading', snapshot: undefined })
    await opening
    expect(reopened.getSnapshot()).toMatchObject({ status: 'ready', snapshot: { quotas: account } })
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('preserves only the previous query on transport failure and replaces it on a successful retry', async () => {
    let now = 9
    const unavailable: AgentQuota[] = [{ providerId: 'claude', status: 'unavailable', reason: '未登录' }]
    const read = vi.fn().mockResolvedValueOnce(quotas).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(unavailable)
    const store = createAgentQuotaStore(read, () => now)
    await store.refresh()
    now = 20
    const retry = store.refresh()
    expect(store.getSnapshot()).toEqual({ status: 'loading', snapshot: { quotas, checkedAt: 9 } })
    await retry
    expect(store.getSnapshot()).toEqual({ status: 'failed', snapshot: { quotas, checkedAt: 9 } })
    await store.refresh()
    expect(store.getSnapshot()).toEqual({ status: 'ready', snapshot: { quotas: unavailable, checkedAt: 20 } })
  })

  it('does not invent results when the initial query fails', async () => {
    const store = createAgentQuotaStore(async () => { throw new Error('offline') })
    await store.refresh()
    expect(store.getSnapshot()).toEqual({ status: 'failed', snapshot: undefined })
  })
})
