import { afterEach, expect, it, vi } from 'vitest'
import { createSessionState } from '../bootstrap/session-state'
import { providerOperationKey } from '../provider-operation-gate'
import { createQuotaQuery } from './query'
import { readPiQuota } from './pi'
import { readQoderQuota } from './qoder'

vi.mock('../claude-locate', async importOriginal => ({
  ...await importOriginal<typeof import('../claude-locate')>(),
  warmShellEnv: async () => ({}),
  shellEnv: () => ({ HOME: '/fixture', OPENAI_BASE_URL: 'https://private.invalid', OPENAI_ADMIN_API_KEY: 'secret' }),
  resolveRuntimeCliBin: () => '/fixture/qodercli'
}))
vi.mock('./pi', () => ({ readPiQuota: vi.fn() }))
vi.mock('./qoder', () => ({ readQoderQuota: vi.fn() }))

afterEach(() => vi.resetAllMocks())

it('shares concurrent reads, keeps authentication per profile, and retries only on a new query', async () => {
  const session = createSessionState({ setBadgeCount: () => false, publishUnreadSessions: () => {} })
  const lease = session.providerOperationGate.acquireAuthentication(providerOperationKey('pi', 'pi:default'))
  if (!lease.ok) throw new Error('authentication gate unavailable')
  const query = createQuotaQuery({
    smoke: false, disabled: id => id !== 'pi' && id !== 'qoder',
    withProviderOperation: session.withProviderOperation,
    listPiProfiles: async () => [
      { id: 'pi:default', label: 'Pi', executable: '/fixture/pi' },
      { id: 'pi:rotom', label: 'Rotom', executable: '/fixture/rotom' }
    ]
  })
  vi.mocked(readQoderQuota).mockRejectedValueOnce(new Error('secret')).mockResolvedValue({
    status: 'available', source: 'Qoder', observedAt: 1, windows: [{ label: '个人', unit: '积分', remaining: 0 }]
  })
  vi.mocked(readPiQuota).mockResolvedValue({
    status: 'available', source: 'Pi', observedAt: 1, windows: [{ label: '7 天', remainingPercent: 75 }]
  })
  const [first, second] = await Promise.all([query(), query()])
  expect(first).toEqual(second)
  expect(first.filter(q => q.status !== 'unavailable')).toEqual([])
  expect(first.find(q => q.providerId === 'pi')?.reason).toContain('认证')
  expect(JSON.stringify(first)).not.toMatch(/secret|fixture|private.invalid/)
  expect(readQoderQuota).toHaveBeenCalledTimes(1)
  expect(readPiQuota).not.toHaveBeenCalled()
  lease.release()
  const refreshed = await query()
  expect(refreshed.filter(q => q.status !== 'unavailable')).toMatchObject([
    { providerId: 'qoder', windows: [{ remaining: 0 }] },
    { providerId: 'pi', windows: [{ remainingPercent: 75 }] }
  ])
  expect(refreshed.find(q => q.providerId === 'pi')).not.toHaveProperty('agentProfileId')
  expect(readPiQuota).toHaveBeenCalledTimes(1)
  const env = vi.mocked(readPiQuota).mock.calls[0][0].env
  expect(env.OPENAI_BASE_URL).toBeTruthy()
  expect(env.OPENAI_ADMIN_API_KEY).toBeUndefined()
})

it('reads one allowlisted provider and rejects unknown arguments', async () => {
  const query = createQuotaQuery({
    smoke: false, disabled: id => id !== 'qoder',
    withProviderOperation: async (_id, operation) => operation(),
    listPiProfiles: async () => []
  })
  vi.mocked(readQoderQuota).mockResolvedValue({
    status: 'available', source: 'Qoder', observedAt: 1, windows: [{ label: '个人', unit: '积分', remaining: 0 }]
  })
  const result = await query('qoder')
  expect(result).toMatchObject([{ providerId: 'qoder', windows: [{ remaining: 0 }] }])
  expect(readQoderQuota).toHaveBeenCalledTimes(1)
  expect(readPiQuota).not.toHaveBeenCalled()
  await expect(query('not-a-provider')).rejects.toThrow('invalid_request')
  await expect(query('qoder', 'extra')).rejects.toThrow('invalid_request')
})
