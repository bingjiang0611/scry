import { describe, expect, it, vi } from 'vitest'
import { attachPiNativeTurns, type PiNativeTurnHost } from './pi-native-turn'
import type { PiRpcProcess } from './pi-rpc'
import type { JsonRecord } from './pi-shared'

function fakeRpc() {
  const session: ((event: JsonRecord, foreground: boolean) => boolean)[] = []
  const failures: ((error: Error) => void)[] = []
  return {
    rpc: {
      onSessionEvent: (listener: (event: JsonRecord, foreground: boolean) => boolean) => {
        session.push(listener)
        return () => session.splice(session.indexOf(listener), 1)
      },
      onFailure: (listener: (error: Error) => void) => {
        failures.push(listener)
        return () => failures.splice(failures.indexOf(listener), 1)
      },
      notify: vi.fn(),
      observer: { tasks: { pending: 0 } }
    } as unknown as PiRpcProcess,
    emit(event: JsonRecord, foreground = false) {
      return session.some(listener => listener(event, foreground))
    },
    fail(error: Error) {
      for (const listener of [...failures]) listener(error)
    },
    listeners: () => session.length
  }
}

function fakeHost() {
  const bindings: {
    runId: string
    emit: ReturnType<typeof vi.fn>
    finish: ReturnType<typeof vi.fn>
  }[] = []
  const host: PiNativeTurnHost = {
    start: vi.fn(() => {
      const binding = { runId: `native-${bindings.length + 1}`, emit: vi.fn(), finish: vi.fn() }
      bindings.push(binding)
      return binding
    })
  }
  return { host, bindings }
}

describe('native Pi turn routing', () => {
  it('claims only a post-off agent_start as a native turn', () => {
    const { rpc, emit } = fakeRpc()
    const { host, bindings } = fakeHost()
    const off = attachPiNativeTurns(rpc, { profileId: 'pi:abc', cwd: '/tmp', sessionId: 's1' }, () => host)

    expect(emit({ type: 'agent_start' }, true)).toBe(false)
    expect(bindings).toHaveLength(0)
    expect(emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi' } })).toBe(false)

    expect(emit({ type: 'agent_start' })).toBe(true)
    expect(bindings).toHaveLength(1)
    expect(emit({ type: 'agent_settled' })).toBe(true)
    expect(bindings[0].finish).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }))
    off()
  })

  it('emits one terminal usage result for a native turn', () => {
    const { rpc, emit } = fakeRpc()
    const { host, bindings } = fakeHost()
    const off = attachPiNativeTurns(rpc, { profileId: 'pi:abc', cwd: '/tmp', sessionId: 's1' }, () => host)

    emit({ type: 'agent_start' })
    emit({ type: 'message_start', message: { role: 'assistant', id: 'm1' } })
    emit({
      type: 'message_end',
      message: {
        role: 'assistant', id: 'm1', model: 'model-a', provider: 'provider-a',
        usage: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, reasoning: 1, cost: { total: 0.25 } }
      }
    })
    emit({ type: 'message_start', message: { role: 'assistant', id: 'm2' } })
    emit({
      type: 'message_end',
      message: {
        role: 'assistant', id: 'm2', model: 'model-a', provider: 'provider-a',
        usage: { input: 20, output: 10, cacheRead: 3, cacheWrite: 2, reasoning: 1, cost: { total: 0.25 } }
      }
    })
    emit({ type: 'agent_settled' })

    const results = bindings[0].emit.mock.calls.map(([event]) => event as { stage?: string }).filter(event => event.stage === 'result')
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      kind: 'harness', stage: 'result', tokensIn: 30, tokensOut: 15,
      cacheReadTokens: 6, cacheCreationTokens: 4, reasoningTokens: 2, costUsd: 0.5,
      upstreamProvider: 'provider-a', usageSource: 'pi_rpc', modelUsage: [expect.objectContaining({ model: 'model-a' })]
    })
    off()
  })

  it('does not start a second run for duplicate or later events', () => {
    const { rpc, emit } = fakeRpc()
    const { host, bindings } = fakeHost()
    const off = attachPiNativeTurns(rpc, { profileId: 'pi:abc', cwd: '/tmp', sessionId: 's1' }, () => host)

    emit({ type: 'agent_start' })
    emit({ type: 'agent_start' })
    expect(bindings).toHaveLength(1)
    emit({ type: 'agent_settled', aborted: true })
    expect(bindings[0].finish).toHaveBeenCalledTimes(1)
    expect(bindings[0].finish).toHaveBeenCalledWith(expect.objectContaining({ status: 'interrupted' }))
    expect(emit({ type: 'message_update' })).toBe(false)
    off()
  })

  it('starts a new run after the previous one settled', () => {
    const { rpc, emit } = fakeRpc()
    const { host, bindings } = fakeHost()
    const off = attachPiNativeTurns(rpc, { profileId: 'pi:abc', cwd: '/tmp', sessionId: 's1' }, () => host)

    emit({ type: 'agent_start' })
    emit({ type: 'agent_settled' })
    emit({ type: 'agent_start' })
    expect(bindings).toHaveLength(2)
    off()
  })

  it('finishes the active native run when the process fails or the listener closes', () => {
    const { rpc, emit, fail } = fakeRpc()
    const { host, bindings } = fakeHost()
    const off = attachPiNativeTurns(rpc, { profileId: 'pi:abc', cwd: '/tmp', sessionId: 's1' }, () => host)

    emit({ type: 'agent_start' })
    fail(new Error('exit'))
    expect(bindings[0].finish).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', error: 'exit' }))

    emit({ type: 'agent_start' })
    off()
    expect(bindings[1].finish).toHaveBeenCalledWith(expect.objectContaining({ status: 'interrupted' }))
  })
})
