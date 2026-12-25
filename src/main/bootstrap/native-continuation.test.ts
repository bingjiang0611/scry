import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TraceEvent } from '../../shared/trace'
import type { RunControl } from './run-control'
import { configureStorage } from '../storage-paths'
import { readTraceArchiveAsync } from '../transcript-archive'
import { createNativeContinuationHost } from './native-continuation'

let userDataDir: string

beforeEach(() => {
  userDataDir = mkdtempSync(join(tmpdir(), 'scry-native-usage-'))
  configureStorage({ userDataDir })
})
afterEach(() => {
  rmSync(userDataDir, { recursive: true, force: true })
})

const result = (runId: string, fields: Partial<TraceEvent> = {}): TraceEvent => ({
  id: `${runId}-result`, runId, ts: '2026-12-16T00:00:00.000Z', kind: 'harness', stage: 'result',
  tokensIn: 12, tokensOut: 7, costUsd: 0.5, usageSource: 'pi_rpc', ...fields
})

describe('native continuation usage ledger', () => {
  it('writes one ledger row for the terminal result and never replays a duplicate', () => {
    const host = createNativeContinuationHost({
      runs: { register: vi.fn(), remove: vi.fn(), notifyChanged: vi.fn() } as never,
      publishTrace: vi.fn(),
      conversationStore: () => ({ loadOwnership: async () => new Map() }) as never,
      nextRunSequence: () => 1,
      mirrorSessionTranscript: async () => undefined,
      renderer: { send: vi.fn() }
    })
    const binding = host.start({
      profileId: 'profile-a', cwd: '/work', sessionId: 'session-full-id', startedAt: Date.now()
    }, () => undefined)
    expect(binding).toBeDefined()
    binding!.emit(result(binding!.runId))
    binding!.emit(result(binding!.runId, { tokensIn: 99, tokensOut: 99 }))
    const rows = readFileSync(join(userDataDir, 'usage.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      providerId: 'pi', agentProfileId: 'profile-a', externalSessionId: 'session-full-id',
      runId: binding!.runId, tin: 12, tout: 7, cost: 0.5, source: 'pi_rpc'
    })
  })

  it('archives a continuation for a remote session without a local conversation binding', async () => {
    let control: RunControl | undefined
    const send = vi.fn()
    const host = createNativeContinuationHost({
      runs: {
        register: (_run: unknown, next: RunControl) => { control = next },
        remove: vi.fn(),
        notifyChanged: vi.fn()
      } as never,
      publishTrace: vi.fn(),
      conversationStore: () => ({ loadOwnership: async () => new Map() }) as never,
      nextRunSequence: () => 2,
      mirrorSessionTranscript: vi.fn(async () => undefined),
      renderer: { send }
    })
    const binding = host.start({
      profileId: 'profile-a', cwd: '/work', sessionId: 'session-full-id', startedAt: Date.now()
    }, () => undefined)!
    binding.emit({
      id: 'native-text', runId: binding.runId, ts: '2026-12-16T00:00:00.000Z',
      kind: 'model', stage: 'text', text: '后台任务结果'
    })
    binding.finish({ status: 'completed' })
    await control!.settled

    const archive = await readTraceArchiveAsync({
      userDataDir, cwd: '/work', sessionId: 'session-full-id', providerId: 'pi'
    })
    expect(archive?.turns.some(turn => turn.runId === binding.runId)).toBe(true)
    expect(send).toHaveBeenCalledWith('agent:dataUpdated', { kind: 'turn_recorded', runId: binding.runId })
    expect(send).toHaveBeenCalledWith('agent:turnDone', expect.objectContaining({
      runId: binding.runId, externalSessionId: 'session-full-id', stopped: false
    }))
  })

  it('clears a binding that disappeared before finalize instead of settling stale state', async () => {
    let control: RunControl | undefined
    let loads = 0
    const send = vi.fn()
    const begin = vi.fn()
    const settle = vi.fn()
    const mirrorSessionTranscript = vi.fn(async () => undefined)
    const store = {
      loadOwnership: async () => {
        loads += 1
        if (loads !== 1) return new Map()
        return new Map([['conv-1', {
          id: 'conv-1', cwd: '/work', revision: 1, turns: [],
          bindings: [{
            providerId: 'pi', agentProfileId: 'profile-a', nativeSessionId: 'session-full-id',
            continuationKey: 'continuation-key'
          }]
        }]])
      },
      begin,
      settle
    }
    const host = createNativeContinuationHost({
      runs: {
        register: (_run: unknown, next: RunControl) => { control = next },
        remove: vi.fn(),
        notifyChanged: vi.fn()
      } as never,
      publishTrace: vi.fn(),
      conversationStore: () => store as never,
      nextRunSequence: () => 3,
      mirrorSessionTranscript,
      renderer: { send }
    })
    const binding = host.start({
      profileId: 'profile-a', cwd: '/work', sessionId: 'session-full-id', startedAt: Date.now()
    }, () => undefined)!
    binding.finish({ status: 'completed' })
    await control!.settled
    expect(begin).not.toHaveBeenCalled()
    expect(settle).not.toHaveBeenCalled()
    expect(mirrorSessionTranscript).not.toHaveBeenCalled()
    const done = send.mock.calls.find(([channel]) => channel === 'agent:turnDone')?.[1]
    expect(done).toMatchObject({ runId: binding.runId, externalSessionId: 'session-full-id', stopped: false })
    expect(done).not.toHaveProperty('sessionId')
    expect(control!.runState.conversationId).toBeUndefined()
    expect(control!.runState.attentionKey).toBeUndefined()
  })

  it('archives the turn and clears prepared conversation state when finalize ownership lookup rejects', async () => {
    let control: RunControl | undefined
    let loads = 0
    const send = vi.fn()
    const mirrorSessionTranscript = vi.fn(async () => undefined)
    const store = {
      loadOwnership: async () => {
        loads += 1
        if (loads === 1) {
          return new Map([['conv-1', {
            id: 'conv-1', cwd: '/work', revision: 1, turns: [],
            bindings: [{
              providerId: 'pi', agentProfileId: 'profile-a', nativeSessionId: 'session-full-id',
              continuationKey: 'continuation-key'
            }]
          }]])
        }
        throw new Error('ownership io')
      },
      begin: vi.fn(),
      settle: vi.fn()
    }
    const host = createNativeContinuationHost({
      runs: {
        register: (_run: unknown, next: RunControl) => { control = next },
        remove: vi.fn(),
        notifyChanged: vi.fn()
      } as never,
      publishTrace: vi.fn(),
      conversationStore: () => store as never,
      nextRunSequence: () => 4,
      mirrorSessionTranscript,
      renderer: { send }
    })
    const binding = host.start({
      profileId: 'profile-a', cwd: '/work', sessionId: 'session-full-id', startedAt: Date.now()
    }, () => undefined)!
    binding.emit({
      id: 'native-text', runId: binding.runId, ts: '2026-12-16T00:00:00.000Z',
      kind: 'model', stage: 'text', text: '后台任务结果'
    })
    binding.finish({ status: 'completed' })
    await control!.settled
    const archive = await readTraceArchiveAsync({
      userDataDir, cwd: '/work', sessionId: 'session-full-id', providerId: 'pi'
    })
    expect(archive?.turns.some(turn => turn.runId === binding.runId)).toBe(true)
    expect(control!.runState.conversationId).toBeUndefined()
    expect(control!.runState.attentionKey).toBeUndefined()
    expect(mirrorSessionTranscript).not.toHaveBeenCalled()
    expect(control!.runState.error).toContain('ownership io')
    expect(send).toHaveBeenCalledWith('agent:dataUpdated', { kind: 'turn_recorded', runId: binding.runId })
  })

  it('keeps the prepared conversation identity when archiving fails', async () => {
    let control: RunControl | undefined
    const send = vi.fn()
    const mirrorSessionTranscript = vi.fn(async () => undefined)
    const store = {
      loadOwnership: async () => new Map([['conv-1', {
        id: 'conv-1', cwd: '/work', revision: 1, turns: [],
        bindings: [{
          providerId: 'pi', agentProfileId: 'profile-a', nativeSessionId: 'session-full-id',
          continuationKey: 'continuation-key'
        }]
      }]]),
      begin: vi.fn(),
      settle: vi.fn()
    }
    const host = createNativeContinuationHost({
      runs: {
        register: (_run: unknown, next: RunControl) => { control = next },
        remove: vi.fn(),
        notifyChanged: vi.fn()
      } as never,
      publishTrace: vi.fn(),
      conversationStore: () => store as never,
      nextRunSequence: () => 5,
      mirrorSessionTranscript,
      renderer: { send }
    })
    const binding = host.start({
      profileId: 'profile-a', cwd: '/work', sessionId: 'session-full-id', startedAt: Date.now()
    }, () => undefined)!
    rmSync(userDataDir, { recursive: true, force: true })
    writeFileSync(userDataDir, 'not a directory')
    binding.finish({ status: 'completed' })
    await control!.settled
    expect(control!.runState.error).toBeTruthy()
    expect(control!.runState.conversationId).toBe('conv-1')
    expect(send).toHaveBeenCalledWith('agent:dataUpdated', { kind: 'conversation_changed', conversationId: 'conv-1' })
    expect(send).toHaveBeenCalledWith('agent:turnDone', expect.objectContaining({
      sessionId: 'conv-1', externalSessionId: 'session-full-id'
    }))
    await expect.poll(() => mirrorSessionTranscript.mock.calls.length).toBe(1)
  })
})
