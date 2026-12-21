import { describe, expect, it, vi } from 'vitest'
import type { CapabilityEnvelope } from '@shared/provider'
import type { AgentRunControlCatalog } from '@shared/runtime'
import { contextKey } from './hooks/integration-model'
import { createRunControlCatalogCache } from './run-control-catalog-cache'

const catalog = (id: string): AgentRunControlCatalog => ({
  models: [{ model: { id }, label: id, efforts: [] }],
  permissions: [{ id: 'default', label: '默认审批', description: '' }]
})

const context = (cwd: string, providerId: 'claude' | 'codex' = 'claude') => ({ providerId, cwd })

const envelope = (
  providerId: 'claude' | 'codex',
  cwd: string,
  data: AgentRunControlCatalog,
  observedAt = 1
): CapabilityEnvelope<AgentRunControlCatalog> => ({
  providerId,
  cwd,
  mode: 'read',
  state: 'ready',
  data,
  observedAt
})

describe('run control catalog cache', () => {
  it('shares one in-flight request for the same context and releases it after failure', async () => {
    const cache = createRunControlCatalogCache()
    let resolve!: (value: CapabilityEnvelope<AgentRunControlCatalog>) => void
    const fetcher = vi.fn()
      .mockImplementationOnce(() => new Promise<CapabilityEnvelope<AgentRunControlCatalog>>((res) => {
        resolve = res
      }))
      .mockResolvedValueOnce(envelope('claude', '/other', catalog('second')))
    const first = cache.request(context('/repo'), fetcher)
    const second = cache.request(context('/repo'), fetcher)
    expect(fetcher).toHaveBeenCalledTimes(1)
    resolve(envelope('claude', '/repo', catalog('first')))
    await expect(Promise.all([first, second])).resolves.toEqual([
      envelope('claude', '/repo', catalog('first')),
      envelope('claude', '/repo', catalog('first'))
    ])
    expect(cache.get(context('/repo'))?.data?.models[0].model.id).toBe('first')

    const failure = cache.request(context('/other'), () => Promise.reject(new Error('unavailable')))
    await expect(failure).rejects.toThrow('unavailable')
    const retry = cache.request(context('/other'), fetcher)
    await expect(retry).resolves.toEqual(envelope('claude', '/other', catalog('second')))
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('keeps contexts separate and ignores non-authoritative results', async () => {
    const cache = createRunControlCatalogCache()
    await cache.request(context('/a'), async () => envelope('claude', '/a', catalog('a')))
    await cache.request(context('/b', 'codex'), async () => envelope('codex', '/b', catalog('b')))
    expect(cache.entries.size).toBe(2)
    expect(cache.get(context('/a'))?.data?.models[0].model.id).toBe('a')
    expect(cache.get(context('/b', 'codex'))?.data?.models[0].model.id).toBe('b')

    const unavailable: CapabilityEnvelope<AgentRunControlCatalog> = {
      providerId: 'claude',
      cwd: '/a',
      mode: 'read',
      state: 'unsupported',
      data: null,
      observedAt: 2
    }
    await cache.request(context('/a'), async () => unavailable)
    expect(cache.get(context('/a'))?.data?.models[0].model.id).toBe('a')
  })

  it('evicts the least recently used context and persists authoritative reads', async () => {
    const persisted: number[] = []
    const cache = createRunControlCatalogCache(new Map(), {
      maxEntries: 2,
      persist: (catalogs) => { persisted.push(catalogs.size) }
    })
    await cache.request(context('/a'), async () => envelope('claude', '/a', catalog('a')))
    await cache.request(context('/b'), async () => envelope('claude', '/b', catalog('b')))
    await cache.request(context('/a'), async () => envelope('claude', '/a', catalog('a2')))
    await cache.request(context('/c'), async () => envelope('claude', '/c', catalog('c')))
    expect([...cache.entries.keys()]).toEqual([contextKey(context('/a')), contextKey(context('/c'))])
    expect(persisted).toEqual([1, 2, 2, 2])
  })
})
