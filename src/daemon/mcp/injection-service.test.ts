import { afterEach, describe, expect, it } from 'vitest'
import {
  orchestrationFor,
  adoptProviderSessionInjection,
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

function fakeService(seen: InjectionScope[], adopted: Array<{ from: InjectionScope; to: InjectionScope }> = []): DaemonInjectionService {
  return {
    ensure: async (input) => { seen.push(input); return injection },
    adopt: (from, to) => { adopted.push({ from: from as InjectionScope, to: to as InjectionScope }); return 1 },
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

  // A Provider names its own session mid-run. If the endpoint kept the provisional App-run-id
  // scope, the next turn would compute a different key, take a second credential and start a
  // second app-server that cannot take the thread while the first one still holds its writer.
  it('moves a session onto the name its Provider chose', () => {
    const adopted: Array<{ from: InjectionScope; to: InjectionScope }> = []
    setDaemonInjectionService(fakeService([], adopted))
    const to = {
      sessionKey: 'session:native',
      providerSessionKey: 'psession:native',
      identity: { sessionId: 'native-1', provider: 'codex' as ProviderId, profile: null, cwd: undefined }
    }
    expect(adoptProviderSessionInjection(scope, to)).toBe(1)
    expect(adopted).toHaveLength(1)
    expect(adopted[0].from).toMatchObject({ sessionKey: 'session:one', providerSessionKey: 'psession:one' })
    expect(adopted[0].to).toMatchObject({ sessionKey: 'session:native', providerSessionKey: 'psession:native' })
  })

  it('answers zero adoption when no endpoint was started', () => {
    setDaemonInjectionService(undefined)
    expect(adoptProviderSessionInjection(scope, scope)).toBe(0)
  })
})
