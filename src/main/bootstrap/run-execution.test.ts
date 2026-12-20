import { describe, expect, it, vi } from 'vitest'
import type { ProviderId } from '../../shared/provider'
import type { RunHost } from './run-host'
import { startRun } from './run-execution'

const { injection, providerStart, frontdoor } = vi.hoisted(() => ({
  injection: vi.fn(),
  providerStart: vi.fn(),
  frontdoor: vi.fn()
}))

vi.mock('../../daemon/mcp/injection-service', () => ({ orchestrationFor: injection }))
vi.mock('../context-admission', () => ({ admitRun: async (_gate: unknown, _keys: unknown, start: () => unknown) => start() }))
vi.mock('./run-frontdoor', () => ({ prepareRunFrontdoor: frontdoor }))
vi.mock('./run-admission', () => ({ prepareRunAdmission: async () => ({ scopedSessionKey: (id: string) => id }) }))
vi.mock('./run-live-state', () => ({ createLiveRunState: async () => ({ runId: 'run-new', runState: {}, notifyDiffChangeRef: {} }) }))
vi.mock('./run-diff', () => ({ createRunDiffPreviewer: () => ({}), createRunDiffLifecycle: () => ({}) }))
vi.mock('./run-session', () => ({ createSessionPublisher: () => vi.fn() }))
vi.mock('../run-steering', () => ({ RunSteering: class {} }))
vi.mock('../storage-paths', () => ({ storageUserDataDir: () => '/unused-by-fixture' }))
vi.mock('../providers/session-permission-rules', () => ({ SessionPermissionRuleStore: { inUserData: () => ({ scopedBy: vi.fn() }) } }))
vi.mock('./run-startup', () => ({ startRunProviderAndRegister: providerStart }))

describe('run startup orchestration injection', () => {
  it.each<ProviderId>(['claude', 'codex'])('only requests a credential for supported Providers (%s)', async (providerId) => {
    injection.mockReset().mockResolvedValue({ credential: 'fixture' })
    const sinkReached = new Error('Provider startup reached')
    providerStart.mockReset().mockRejectedValue(sinkReached)
    const perf = { finish: vi.fn() }
    frontdoor.mockReturnValue({ providerId, startPerf: perf, firstTracePerf: perf, firstTextPerf: perf })
    const host = {
      isShuttingDown: () => false,
      getCurrentCwd: () => undefined,
      providerSessionKey: () => 'fixture-session',
      rendererCanReceive: () => false
    } as unknown as RunHost

    await expect(startRun({ prompt: 'hello' }, {}, host)).rejects.toBe(sinkReached)
    expect(injection).toHaveBeenCalledTimes(providerId === 'claude' ? 0 : 1)
    const startup = providerStart.mock.calls[0]?.[0]
    if (providerId === 'claude') expect(startup).not.toHaveProperty('orchestration')
    else expect(startup).toHaveProperty('orchestration.credential', 'fixture')
  })
})
