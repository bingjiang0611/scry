import { afterEach, expect, it, vi } from 'vitest'
import { createSessionState } from '../bootstrap/session-state'
import { providerOperationKey } from '../provider-operation-gate'
import { createQuotaQuery } from './query'
import { readQoderQuota } from './qoder'

vi.mock('../claude-locate', async importOriginal => ({
  ...await importOriginal<typeof import('../claude-locate')>(),
  warmShellEnv: async () => ({}),
  shellEnv: () => ({ HOME: '/fixture', OPENAI_BASE_URL: 'https://private.invalid', OPENAI_ADMIN_API_KEY: 'secret' }),
  resolveRuntimeCliBin: () => '/fixture/qodercli'
}))
vi.mock('./qoder', () => ({ readQoderQuota: vi.fn() }))

afterEach(() => vi.resetAllMocks())

it('shares concurrent reads, skips providers while authenticating, and retries only on a new query', async () => {
  const session = createSessionState({ setBadgeCount: () => false, publishUnreadSessions: () => {} })
  const lease = session.providerOperationGate.acquireAuthentication(providerOperationKey('qoder'))
  if (!lease.ok) throw new Error('authentication gate unavailable')
  const query = createQuotaQuery({
    smoke: false, disabled: id => id !== 'qoder',
    withProviderOperation: session.withProviderOperation
  })
  vi.mocked(readQoderQuota).mockResolvedValue({
    status: 'available', source: 'Qoder', observedAt: 1, windows: [{ label: '个人', unit: '积分', remaining: 0 }]
  })
  const [first, second] = await Promise.all([query(), query()])
  expect(first).toEqual(second)
  expect(first.filter(q => q.status !== 'unavailable')).toEqual([])
  expect(first.find(q => q.providerId === 'qoder')?.reason).toContain('认证')
  expect(JSON.stringify(first)).not.toMatch(/fixture|private.invalid/)
  expect(readQoderQuota).not.toHaveBeenCalled()
  lease.release()
  const refreshed = await query()
  expect(refreshed.filter(q => q.status !== 'unavailable')).toMatchObject([
    { providerId: 'qoder', windows: [{ remaining: 0 }] }
  ])
  expect(readQoderQuota).toHaveBeenCalledTimes(1)
})

it('reads one allowlisted provider and rejects unknown or removed providers', async () => {
  const query = createQuotaQuery({
    smoke: false, disabled: id => id !== 'qoder',
    withProviderOperation: async (_id, operation) => operation()
  })
  vi.mocked(readQoderQuota).mockResolvedValue({
    status: 'available', source: 'Qoder', observedAt: 1, windows: [{ label: '个人', unit: '积分', remaining: 0 }]
  })
  const result = await query('qoder')
  expect(result).toMatchObject([{ providerId: 'qoder', windows: [{ remaining: 0 }] }])
  expect(readQoderQuota).toHaveBeenCalledTimes(1)
  await expect(query('pi')).rejects.toThrow('invalid_request')
  await expect(query('not-a-provider')).rejects.toThrow('invalid_request')
  await expect(query('qoder', 'extra')).rejects.toThrow('invalid_request')
})
