import { describe, expect, it, vi } from 'vitest'
import { QUOTA_PROVIDER_IDS, type AgentQuota } from '@shared/agent-quota'
import type { ProviderId } from '@shared/provider'
import { createAgentQuotaStore } from './useAgentQuotas'

const quotaFor = (providerId: ProviderId): AgentQuota => ({
  providerId, status: 'available', source: 'test', observedAt: 5,
  windows: [{ label: '7 天', remainingPercent: 36 }]
})
const unavailableFor = (providerId: ProviderId): AgentQuota => ({
  providerId, status: 'unavailable', reason: '未登录'
})

describe('Agent quota reads', () => {
  it('reads every provider only on demand and joins concurrent refreshes', async () => {
    const read = vi.fn(async (providerId: ProviderId) => quotaFor(providerId))
    const store = createAgentQuotaStore(read)
    expect(store.getSnapshot()).toEqual({ status: 'idle', pending: 0, failed: 0 })
    expect(read).not.toHaveBeenCalled()
    const seen: string[] = []
    const unsubscribe = store.subscribe(() => seen.push(store.getSnapshot().status))
    const opened = store.refresh()
    expect(store.getSnapshot()).toMatchObject({ status: 'loading', pending: QUOTA_PROVIDER_IDS.length })
    expect(store.refresh()).toBe(opened)
    await opened
    expect(seen).toContain('loading')
    expect(store.getSnapshot()).toMatchObject({ status: 'ready', pending: 0, failed: 0 })
    expect(read).toHaveBeenCalledTimes(QUOTA_PROVIDER_IDS.length)
    unsubscribe()
    await store.refresh()
    expect(read).toHaveBeenCalledTimes(QUOTA_PROVIDER_IDS.length * 2)
  })

  it('publishes each provider as soon as it arrives', async () => {
    const releases: Array<() => void> = []
    const read = vi.fn((providerId: ProviderId) => new Promise<AgentQuota>(resolve => {
      releases.push(() => resolve(quotaFor(providerId)))
    }))
    const store = createAgentQuotaStore(read)
    const refresh = store.refresh()
    expect(store.getSnapshot().pending).toBe(QUOTA_PROVIDER_IDS.length)
    releases[0]()
    await new Promise(resolve => setTimeout(resolve, 0))
    const partial = store.getSnapshot()
    expect(partial.status).toBe('loading')
    expect(partial.snapshot?.quotas.map(quota => quota.providerId)).toEqual([QUOTA_PROVIDER_IDS[0]])
    expect(partial.snapshot?.checkedAt).toBeUndefined()
    releases.slice(1).forEach(release => release())
    await refresh
    const done = store.getSnapshot()
    expect(done).toMatchObject({ status: 'ready', pending: 0, failed: 0 })
    expect(done.snapshot?.quotas).toHaveLength(QUOTA_PROVIDER_IDS.length)
    expect(done.snapshot?.checkedAt).toBeTypeOf('number')
  })

  it('does not carry a prior surface’s quota into a reopen after the CLI account changed', async () => {
    let account = quotaFor
    const read = vi.fn(async (providerId: ProviderId) => account(providerId))
    const first = createAgentQuotaStore(read)
    await first.refresh()
    account = unavailableFor
    const reopened = createAgentQuotaStore(read)
    const opening = reopened.refresh()
    expect(reopened.getSnapshot()).toMatchObject({
      status: 'loading', pending: QUOTA_PROVIDER_IDS.length, snapshot: undefined
    })
    await opening
    expect(reopened.getSnapshot().snapshot?.quotas).toEqual(QUOTA_PROVIDER_IDS.map(providerId => unavailableFor(providerId)))
    expect(read).toHaveBeenCalledTimes(QUOTA_PROVIDER_IDS.length * 2)
  })

  it('keeps the previous snapshot when every read fails, then replaces it on a successful retry', async () => {
    let now = 9
    const quotas = QUOTA_PROVIDER_IDS.map(providerId => quotaFor(providerId))
    const read = vi.fn((providerId: ProviderId) => Promise.resolve(quotaFor(providerId)))
    const store = createAgentQuotaStore(read, () => now)
    await store.refresh()
    const previous = store.getSnapshot().snapshot
    expect(previous).toEqual({ quotas, checkedAt: 9 })
    now = 20
    read.mockRejectedValue(new Error('offline'))
    const retry = store.refresh()
    expect(store.getSnapshot()).toEqual({
      status: 'loading', pending: QUOTA_PROVIDER_IDS.length, failed: 0, snapshot: previous
    })
    await retry
    expect(store.getSnapshot()).toEqual({
      status: 'failed', pending: 0, failed: QUOTA_PROVIDER_IDS.length, snapshot: previous
    })
    read.mockImplementation(async (providerId: ProviderId) => unavailableFor(providerId))
    await store.refresh()
    expect(store.getSnapshot()).toMatchObject({
      status: 'ready', pending: 0, failed: 0,
      snapshot: { quotas: QUOTA_PROVIDER_IDS.map(providerId => unavailableFor(providerId)), checkedAt: 20 }
    })
  })

  it('keeps successful providers when one read fails', async () => {
    const read = vi.fn(async (providerId: ProviderId) => {
      if (providerId === 'qoder') throw new Error('offline')
      return quotaFor(providerId)
    })
    const store = createAgentQuotaStore(read)
    await store.refresh()
    expect(store.getSnapshot()).toMatchObject({ status: 'ready', failed: 1 })
    expect(store.getSnapshot().snapshot?.quotas.map(quota => quota.providerId))
      .toEqual(QUOTA_PROVIDER_IDS.filter(providerId => providerId !== 'qoder'))
  })

  it('does not invent results when the initial query fails', async () => {
    const store = createAgentQuotaStore(async () => { throw new Error('offline') })
    await store.refresh()
    expect(store.getSnapshot()).toEqual({ status: 'failed', pending: 0, failed: QUOTA_PROVIDER_IDS.length })
  })
})