import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { ConversationStore } from '../main/conversation-store'
import { pumpQueueAfterTerminal, terminalRecordedSequence } from './orchestration-run-terminal'

type WritebackOutcome = 'written' | 'not_sent' | 'binding_conflict' | 'none'
const writebackCalls = vi.hoisted(() => [] as Array<{ runId: string; promise: Promise<WritebackOutcome> }>)

vi.mock('../host-runtime/orchestration/recovery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../host-runtime/orchestration/recovery')>()
  return {
    ...actual,
    writeBackConversationRun: (options: Parameters<typeof actual.writeBackConversationRun>[0]) => {
      const promise = actual.writeBackConversationRun(options)
      writebackCalls.push({ runId: options.runId, promise })
      return promise
    }
  }
})

// The projection is the only thing asked: a run's session, and whether that session still has a
// queued entry. Both fakes answer as the real rows would.
function sinkFor(input: { sessionKey: string | null; waiting: boolean }) {
  const asked: unknown[] = []
  return {
    asked,
    getRun: () => ({ sessionKey: input.sessionKey }),
    handle: {
      db: {
        prepare: (sql: string) => ({
          get: (...params: unknown[]) => {
            asked.push([sql, ...params])
            return input.waiting ? { one: 1 } : undefined
          }
        })
      }
    }
  }
}

describe('pumpQueueAfterTerminal', () => {
  it('wakes the dispatcher when the session still has a queued entry', () => {
    const pump = vi.fn()
    expect(pumpQueueAfterTerminal(sinkFor({ sessionKey: 'session-1', waiting: true }), 'run-1', pump)).toBe(true)
    expect(pump).toHaveBeenCalledTimes(1)
  })

  it('leaves the dispatcher alone when nothing waits, or when the run has no session', () => {
    const pump = vi.fn()
    expect(pumpQueueAfterTerminal(sinkFor({ sessionKey: 'session-1', waiting: false }), 'run-1', pump)).toBe(false)
    expect(pumpQueueAfterTerminal(sinkFor({ sessionKey: null, waiting: true }), 'run-1', pump)).toBe(false)
    expect(pump).not.toHaveBeenCalled()
  })

  it('asks the projection for the session of the run that ended', () => {
    const sink = sinkFor({ sessionKey: 'session-7', waiting: true })
    pumpQueueAfterTerminal(sink, 'run-7', () => {})
    expect(sink.asked).toHaveLength(1)
    expect((sink.asked[0] as unknown[]).slice(1)).toEqual(['session-7'])
  })
})

describe('terminalRecordedSequence', () => {
  it.each(['once', 'always'] as const)('keeps the terminal recorded and pumps the queue when the dispatcher fails %s', async (failure) => {
    const dir = mkdtempSync(join(tmpdir(), 'scry-terminal-sequence-'))
    const sink = EventSink.open({ userDataDir: dir })
    const logs: string[] = []
    writebackCalls.length = 0
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const exec = (type: string, commandId: string, payload: Record<string, unknown>) => sink.execute({
        type, commandId, actor: 'user:local', scope: 'local', at: 1_700_000_000_000,
        payload, payloadSha256: sha256Hex(canonicalJson(payload))
      } as never)
      expect(exec('session.create', 'sess-terminal', {
        sessionKey: 'sess-terminal', provider: 'claude', profile: null, cwd: dir
      }).kind).toBe('accepted')
      expect(exec('run.submit', 'run-terminal', {
        runId: 'run-terminal', sessionKey: 'sess-terminal', provider: 'claude', profile: null, cwd: dir,
        claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
      }).kind).toBe('accepted')
      expect(exec('run.submit', 'run-queued', {
        runId: 'run-queued', sessionKey: 'sess-terminal', provider: 'claude', profile: null, cwd: dir,
        claimMode: 'queued', permissionMode: 'full_access'
      }).kind).toBe('accepted')
      sink.handle.db.prepare("UPDATE orch_p_run SET intent_command_id = ?, stop_state = 'requested' WHERE run_id = ?")
        .run('agent-wake:delegation:probe', 'run-terminal')
      const pumps: number[] = []
      const sequence = terminalRecordedSequence({
        sink: () => sink,
        conversationStore: () => new ConversationStore(dir),
        pumpDispatcher: () => {
          pumps.push(1)
          if (failure === 'always' || pumps.length === 1) throw new Error('pump_failed')
        },
        log: (line) => logs.push(line)
      })
      expect(() => sequence('run-terminal')).not.toThrow()
      expect(pumps).toHaveLength(2)
      expect(logs.some((line) => line.includes('daemon.delegation-sync-failed'))).toBe(true)
      expect(logs.some((line) => line.includes('daemon.queue-pump-failed run=run-terminal'))).toBe(failure === 'always')
      expect(sink.getRun('run-queued')?.lifecycle).toBe('queued')
      const call = writebackCalls.find((entry) => entry.runId === 'run-terminal')
      expect(call).toBeDefined()
      await expect(call!.promise).resolves.toBe('none')
      expect(warn).not.toHaveBeenCalled()
    } finally {
      await Promise.allSettled(writebackCalls.map(({ promise }) => promise))
      warn.mockRestore()
      sink.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('waits for the real writeback to settle a pending dispatch turn before closing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scry-terminal-writeback-'))
    const sink = EventSink.open({ userDataDir: dir })
    const store = new ConversationStore(dir)
    writebackCalls.length = 0
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const runId = 'run-writeback'
      const conv = await store.create(dir)
      await store.begin(conv.id, {
        runId,
        commandId: `intent-${runId}`,
        payloadHash: 'a'.repeat(64),
        expectedRevision: conv.revision,
        target: { providerId: 'codex', continuationKey: 'codex:default' },
        items: [],
        selectedItems: []
      })
      const exec = (commandId: string, at: number, payload: Record<string, unknown>) => sink.execute({
        type: 'run.effect_result', commandId, actor: 'effect:writeback-test', scope: 'system', at,
        payload, payloadSha256: sha256Hex(canonicalJson(payload))
      } as never)
      const submitPayload = {
        runId, sessionKey: null, provider: 'codex', profile: null, cwd: dir,
        claimMode: 'immediate', pendingTtlMs: 30_000, origin: 'remote'
      }
      expect(sink.execute({
        type: 'run.submit', commandId: `cmd-${runId}`, actor: 'system', scope: 'remote', at: 0,
        payload: submitPayload, payloadSha256: sha256Hex(canonicalJson(submitPayload))
      } as never).kind).toBe('accepted')
      exec(`disp-${runId}`, 1, { runId, step: 'admitted_and_dispatched' })
      exec(`bind-${runId}`, 2, { runId, step: 'session_bound', nativeSessionId: 'native-wb-1' })
      exec(`done-${runId}`, 3, {
        runId, step: 'settled',
        outcome: { status: 'available', quality: 'exact', source: ['provider:codex'], value: 'settled' }
      })
      const sequence = terminalRecordedSequence({
        sink: () => sink,
        conversationStore: () => store,
        log: () => {}
      })
      expect(() => sequence(runId)).not.toThrow()
      const call = writebackCalls.find((entry) => entry.runId === runId)
      expect(call).toBeDefined()
      await expect(call!.promise).resolves.toBe('written')
      const settled = await store.required(conv.id)
      const turn = settled.turns[0]
      expect(turn?.origin === 'dispatch' ? turn.delivery.status : null).toBe('accepted')
      expect(warn).not.toHaveBeenCalled()
    } finally {
      await Promise.allSettled(writebackCalls.map(({ promise }) => promise))
      warn.mockRestore()
      sink.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
