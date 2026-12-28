import { describe, expect, it, vi } from 'vitest'
import { PiSessionObserver } from './pi-session-observer'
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
  it('releases the launch pin when the job reports its exit in a native turn', () => {
    const { rpc, emit } = fakeRpc()
    const { host } = fakeHost()
    const observer = new PiSessionObserver()
    Object.assign(rpc, { observer, bindObserver: observer.bind.bind(observer) })
    observer.bind({ sessionId: 's1', runId: 'launch' })
    observer.observe({ type: 'tool_execution_end', toolName: 'job_start', toolCallId: 'c1',
      result: { details: { id: 'job1', log: 'private' } } })
    observer.observe({ type: 'agent_settled' })
    const sync = vi.fn(() => observer.backgroundPinIds())
    const off = attachPiNativeTurns(rpc, { profileId: 'pi:abc', cwd: '/tmp', sessionId: 's1' }, () => host, sync)
    observer.observe({ type: 'agent_start' })
    emit({ type: 'agent_start' })
    expect(sync).toHaveReturnedWith(['job:c1'])
    observer.observe({ type: 'message_end', message: { role: 'custom', customType: 'background-job',
      details: { headline: 'job1 exited 0 · 1s', error: false } } })
    expect(sync).toHaveLastReturnedWith([])
    expect(observer.sessionWork().tasks).toMatchObject([{ state: 'complete', originRunId: 'launch' }])
    off()
    observer.dispose()
  })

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

  it('keeps each assistant message deltas, usage snapshot and stream end on one id', () => {
    const { rpc, emit } = fakeRpc()
    const { host, bindings } = fakeHost()
    const off = attachPiNativeTurns(rpc, { profileId: 'pi:abc', cwd: '/tmp', sessionId: 's1' }, () => host)

    emit({ type: 'agent_start' })
    emit({ type: 'message_start', message: { role: 'assistant', id: 'm1' } })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'A' } })
    emit({ type: 'message_end', message: { role: 'assistant', id: 'm1', content: [{ type: 'text', text: 'A' }] } })
    emit({ type: 'message_start', message: { role: 'assistant', id: 'm2' } })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'B' } })
    emit({ type: 'message_end', message: { role: 'assistant', id: 'm2', content: [{ type: 'text', text: 'B' }] } })
    emit({ type: 'agent_settled' })

    const events = bindings[0].emit.mock.calls.map(([event]) => event as { stage?: string; messageId?: string; text?: string })
    expect(events.filter((event) => event.stage === 'text_delta').map((event) => [event.messageId, event.text]))
      .toEqual([['pi:m1', 'A'], ['pi:m2', 'B']])
    expect(events.filter((event) => event.stage === 'usage_snapshot').map((event) => event.messageId))
      .toEqual(['pi:m1', 'pi:m2'])
    expect(events.filter((event) => event.stage === 'runtime:llm_stream_end').map((event) => event.messageId))
      .toEqual(['pi:m1', 'pi:m2'])
    off()
  })

  it('gives id-less assistant messages distinct ids shared by their deltas and message end', () => {
    const { rpc, emit } = fakeRpc()
    const { host, bindings } = fakeHost()
    const off = attachPiNativeTurns(rpc, { profileId: 'pi:abc', cwd: '/tmp', sessionId: 's1' }, () => host)

    emit({ type: 'agent_start' })
    emit({ type: 'message_start', message: { role: 'assistant' } })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'A' } })
    emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'A' }] } })
    emit({ type: 'message_start', message: { role: 'assistant' } })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'B' } })
    emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'B' }] } })
    emit({ type: 'agent_settled' })

    const events = bindings[0].emit.mock.calls.map(([event]) => event as { stage?: string; messageId?: string; text?: string })
    const deltaIds = events.filter((event) => event.stage === 'text_delta').map((event) => event.messageId)
    expect(events.filter((event) => event.stage === 'runtime:llm_stream_end').map((event) => event.messageId))
      .toEqual(deltaIds)
    expect(new Set(deltaIds).size).toBe(2)
    expect(deltaIds.every((id) => typeof id === 'string' && id.startsWith('pi:native-1:'))).toBe(true)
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
