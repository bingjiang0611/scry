import { afterEach, describe, expect, it } from 'vitest'
import {
  orchestrationFor,
  releaseProviderSessionInjection,
  releaseSessionInjection,
  setDaemonInjectionService,
  type DaemonInjectionService,
  type InjectionScope
} from './injection-service'
import type { OrchestrationInjection } from '../../main/providers/orchestration-injection'
import type { ProviderId } from '../../shared/provider'

const scope: InjectionScope = {
  sessionKey: 'session:one',
  providerSessionKey: 'psession:one',
  providerId: 'codex' as ProviderId
}

const injection = { serverName: 'scry_mcp', url: 'http://127.0.0.1:1/mcp' } as unknown as OrchestrationInjection

function fakeService(seen: InjectionScope[]): DaemonInjectionService {
  return {
    ensure: async (input) => { seen.push(input); return injection },
    releaseProviderSession: async () => 1,
    releaseSession: async () => 2,
    shutdown: async () => undefined,
    isAvailable: () => true
  }
}

afterEach(() => { setDaemonInjectionService(undefined) })

describe('daemon injection service access', () => {
  // The endpoint is best effort: with no daemon endpoint the run must still start.
  it('answers undefined when no endpoint was started', async () => {
    expect(await orchestrationFor(scope)).toBeUndefined()
    expect(await releaseSessionInjection('session:one')).toBe(0)
    expect(await releaseProviderSessionInjection('psession:one')).toBe(0)
  })

  it('hands the run the session injection the daemon started', async () => {
    const seen: InjectionScope[] = []
    setDaemonInjectionService(fakeService(seen))
    expect(await orchestrationFor(scope)).toBe(injection)
    expect(seen).toEqual([scope])
  })

  it('routes both release paths to the running endpoint', async () => {
    setDaemonInjectionService(fakeService([]))
    expect(await releaseProviderSessionInjection('psession:one')).toBe(1)
    expect(await releaseSessionInjection('session:one')).toBe(2)
  })

  it('forgets the endpoint once the daemon clears it', async () => {
    setDaemonInjectionService(fakeService([]))
    setDaemonInjectionService(undefined)
    expect(await orchestrationFor(scope)).toBeUndefined()
  })
})
