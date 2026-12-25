import { describe, expect, it, vi } from 'vitest'
import { QUOTA_PROVIDER_IDS, type AgentQuota, type QuotaProviderId } from '@shared/agent-quota'
import { createAgentQuotaStore, parseQuotaSnapshot } from './agent-quotas-store'

const quotaFor = (providerId: QuotaProviderId): AgentQuota => ({
  providerId, status: 'available', source: 'test', observedAt: 5,
  windows: [{ label: '7 天', remainingPercent: 36 }]
})
const unavailableFor = (providerId: QuotaProviderId): AgentQuota => ({
  providerId, status: 'unavailable', reason: '未登录'
})
const refreshedQuotaFor = (providerId: QuotaProviderId): AgentQuota => ({
  providerId, status: 'available', source: 'test', observedAt: 5,
  windows: [{ label: '7 天', remainingPercent: 80 }]
})

describe('Agent quota reads', () => {
  it('reads every provider only on demand and joins concurrent refreshes', async () => {
    const read = vi.fn(async (providerId: QuotaProviderId) => quotaFor(providerId))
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
    const read = vi.fn((providerId: QuotaProviderId) => new Promise<AgentQuota>(resolve => {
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

  it('shows the cached snapshot immediately and refreshes it in the background', async () => {
    const cached = {
      quotas: QUOTA_PROVIDER_IDS.map(providerId => quotaFor(providerId)),
      checkedAt: 12
    }
    const releases: Array<() => void> = []
    const read = vi.fn((providerId: QuotaProviderId) => new Promise<AgentQuota>(resolve => {
      releases.push(() => resolve(refreshedQuotaFor(providerId)))
    }))
    const store = createAgentQuotaStore(read, () => 30, { initial: cached })
    expect(store.getSnapshot()).toEqual({ status: 'idle', pending: 0, failed: 0, snapshot: cached })
    const opening = store.refresh()
    expect(store.getSnapshot().snapshot).toEqual(cached)
    expect(store.getSnapshot().status).toBe('loading')
    releases.forEach(release => release())
    await opening
    expect(store.getSnapshot().snapshot).toEqual({
      quotas: QUOTA_PROVIDER_IDS.map(providerId => ({
        providerId, status: 'available', source: 'test', observedAt: 5,
        windows: [{ label: '7 天', remainingPercent: 80 }]
      })),
      checkedAt: 30
    })
  })

  it('persists only completed snapshots and restores its own output', async () => {
    const persist = vi.fn()
    const read = vi.fn(async (providerId: QuotaProviderId) => quotaFor(providerId))
    const store = createAgentQuotaStore(read, () => 20, { persist })
    await store.refresh()
    expect(persist).toHaveBeenCalledTimes(1)
    const saved = persist.mock.calls[0][0]
    expect(saved).toEqual({ quotas: QUOTA_PROVIDER_IDS.map(providerId => quotaFor(providerId)), checkedAt: 20 })
    expect(parseQuotaSnapshot(JSON.parse(JSON.stringify(saved)))).toEqual(saved)
  })

  it('replaces a cached snapshot when the CLI account changed', async () => {
    const cached = { quotas: QUOTA_PROVIDER_IDS.map(providerId => quotaFor(providerId)), checkedAt: 12 }
    const read = vi.fn(async (providerId: QuotaProviderId) => unavailableFor(providerId))
    const store = createAgentQuotaStore(read, () => 20, { initial: cached })
    const opening = store.refresh()
    expect(store.getSnapshot().snapshot).toEqual(cached)
    await opening
    expect(store.getSnapshot().snapshot?.quotas).toEqual(QUOTA_PROVIDER_IDS.map(providerId => unavailableFor(providerId)))
    expect(read).toHaveBeenCalledTimes(QUOTA_PROVIDER_IDS.length)
  })

  it('keeps the previous snapshot when every read fails, then replaces it on a successful retry', async () => {
    let now = 9
    const quotas = QUOTA_PROVIDER_IDS.map(providerId => quotaFor(providerId))
    const read = vi.fn((providerId: QuotaProviderId) => Promise.resolve(quotaFor(providerId)))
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
    read.mockImplementation(async (providerId: QuotaProviderId) => unavailableFor(providerId))
    await store.refresh()
    expect(store.getSnapshot()).toMatchObject({
      status: 'ready', pending: 0, failed: 0,
      snapshot: { quotas: QUOTA_PROVIDER_IDS.map(providerId => unavailableFor(providerId)), checkedAt: 20 }
    })
  })

  it('keeps successful providers when one read fails', async () => {
    const read = vi.fn(async (providerId: QuotaProviderId) => {
      if (providerId === 'qoder') throw new Error('offline')
      return quotaFor(providerId)
    })
    const store = createAgentQuotaStore(read)
    await store.refresh()
    expect(store.getSnapshot()).toMatchObject({ status: 'ready', failed: 1 })
    expect(store.getSnapshot().snapshot?.quotas.map(quota => quota.providerId))
      .toEqual(QUOTA_PROVIDER_IDS.filter(providerId => providerId !== 'qoder'))
  })

  it('drops failed providers from a cached snapshot and skips persisting partial results', async () => {
    const cached = { quotas: QUOTA_PROVIDER_IDS.map(providerId => quotaFor(providerId)), checkedAt: 12 }
    const persist = vi.fn()
    const read = vi.fn(async (providerId: QuotaProviderId) => {
      if (providerId === 'qoder') throw new Error('offline')
      return refreshedQuotaFor(providerId)
    })
    const store = createAgentQuotaStore(read, () => 40, { initial: cached, persist })
    await store.refresh()
    expect(store.getSnapshot()).toMatchObject({ status: 'ready', failed: 1, pending: 0 })
    expect(store.getSnapshot().snapshot).toEqual({
      quotas: QUOTA_PROVIDER_IDS.filter(providerId => providerId !== 'qoder').map(refreshedQuotaFor),
      checkedAt: 40
    })
    expect(persist).not.toHaveBeenCalled()
  })

  it('does not invent results when the initial query fails', async () => {
    const store = createAgentQuotaStore(async () => { throw new Error('offline') })
    await store.refresh()
    expect(store.getSnapshot()).toEqual({ status: 'failed', pending: 0, failed: QUOTA_PROVIDER_IDS.length })
  })

  it('ignores corrupted or removed-provider cache entries', () => {
    expect(parseQuotaSnapshot('nope')).toBeUndefined()
    expect(parseQuotaSnapshot({ quotas: [{ providerId: 'pi', status: 'unavailable', reason: 'old' }], checkedAt: 1 })).toBeUndefined()
    expect(parseQuotaSnapshot({ quotas: [{ ...quotaFor('claude'), windows: [{ label: 1 }] }] })).toBeUndefined()
    expect(parseQuotaSnapshot({ quotas: [{ ...quotaFor('claude'), observedAt: 1e16 }] })).toBeUndefined()
    expect(parseQuotaSnapshot({ quotas: [{ ...quotaFor('claude'), windows: [{ label: '7 天', remainingPercent: 1, resetAt: 1e16 }] }] })).toBeUndefined()
    expect(parseQuotaSnapshot({ quotas: [quotaFor('claude')], checkedAt: 1e300 })).toBeUndefined()
    expect(parseQuotaSnapshot({
      quotas: [
        { providerId: 'pi', status: 'unavailable', reason: 'old' },
        { ...quotaFor('claude'), providerId: 'pi' },
        quotaFor('codex')
      ],
      checkedAt: 3
    })).toEqual({ quotas: [quotaFor('codex')], checkedAt: 3 })
  })
})
