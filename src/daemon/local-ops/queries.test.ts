import { describe, expect, it } from 'vitest'
import type { BackgroundWork } from '../../shared/background-work'
import type { ProviderContext } from '../../shared/provider'
import type { ProviderAdapter } from '../../main/providers/types'
import { ProviderRegistry } from '../../main/providers/registry'
import { queryLocalOps } from './queries'

function adapter(id: 'pi' | 'rotom' | 'codex', backgroundSession?: ProviderAdapter['backgroundSession']): ProviderAdapter {
  const runtimeProvider = id === 'codex' ? 'codex_cli' : 'pi_rpc'
  return {
    id,
    runtimeProvider,
    ...(backgroundSession ? { backgroundSession } : {}),
    describe: async () => ({
      id,
      label: id,
      runtimeProvider,
      transport: 'test',
      available: true,
      capabilities: { skills: 'none', mcp: 'none', commands: 'none', account: 'none' }
    }),
    run: () => {
      throw new Error('not used')
    }
  }
}

const WORK: BackgroundWork = {
  providerId: 'rotom',
  phase: 'working',
  quiet: false,
  lastEventAt: 10,
  tasks: [{
    taskId: 'task-1',
    toolUseId: 'tool-1',
    tool: 'Bash',
    description: 'sleep',
    observedAt: 10,
    originRunId: 'run-1',
    canStop: true
  }],
  coverage: 'partial',
  taskStop: 'available'
}

const CONTEXT: ProviderContext = { providerId: 'rotom', cwd: '/w', externalSessionId: 'native-1' }

function ops(registry: ProviderRegistry, ownership: Array<[string, Record<string, unknown>]> = []) {
  return queryLocalOps({
    catalog: { conversationStore: () => ({ loadOwnership: async () => new Map(ownership) }) },
    workspace: { resolveKnownProjectDirectory: (cwd: string) => cwd },
    providers: { providerRegistry: registry, smokeProviderEnabled: false },
    session: { withProviderOperation: async (_id: unknown, operation: () => unknown) => operation() },
    runs: () => ({ activeStates: () => [] }),
    userDataDir: '/tmp/scry-queries-test'
  } as never)['agent:activeBackgroundWork']!
}

describe('daemon activeBackgroundWork query', () => {
  it('returns no work when smoke registers no background provider', async () => {
    const registry = new ProviderRegistry([adapter('codex')])
    await expect(ops(registry)()).resolves.toEqual([])
  })

  it('keeps registered Pi work when the optional Rotom adapter is absent', async () => {
    const work = { ...WORK, providerId: 'pi' as const }
    const registry = new ProviderRegistry([
      adapter('pi', {
        read: async () => undefined,
        active: async () => [{ context: { providerId: 'pi', cwd: '/w', externalSessionId: 'native-pi' }, work }],
        stop: async () => ({ status: 'unavailable', message: 'not used' }),
        inspect: async () => ({ status: 'unavailable', message: 'not used' })
      })
    ])
    const result = await ops(registry, [['conv-1', {
      id: 'conv-1',
      cwd: '/w',
      bindings: [{ providerId: 'pi', nativeSessionId: 'native-pi' }]
    }]])()
    expect(result).toEqual([{ runId: 'run-1', work: { ...work, conversationId: 'conv-1' } }])
  })

  it('keeps registered Rotom work when the optional Pi adapter is absent', async () => {
    const registry = new ProviderRegistry([
      adapter('rotom', {
        read: async () => undefined,
        active: async () => [{ context: CONTEXT, work: WORK }],
        stop: async () => ({ status: 'unavailable', message: 'not used' }),
        inspect: async () => ({ status: 'unavailable', message: 'not used' })
      })
    ])
    const result = await ops(registry, [['conv-rotom', {
      id: 'conv-rotom',
      cwd: '/w',
      bindings: [{ providerId: 'rotom', nativeSessionId: 'native-1' }]
    }]])()
    expect(result).toEqual([{ runId: 'run-1', work: { ...WORK, conversationId: 'conv-rotom' } }])
  })

  it('propagates a real adapter failure instead of treating it as a missing provider', async () => {
    const registry = new ProviderRegistry([
      adapter('rotom', {
        read: async () => undefined,
        active: async () => {
          throw new Error('rotom_active_failed')
        },
        stop: async () => ({ status: 'unavailable', message: 'not used' }),
        inspect: async () => ({ status: 'unavailable', message: 'not used' })
      })
    ])
    await expect(ops(registry)()).rejects.toThrow('rotom_active_failed')
  })
})
