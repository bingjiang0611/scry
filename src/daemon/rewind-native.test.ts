import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import type { ConversationLedger } from '../main/conversation-store'
import type { Conversation } from '../shared/conversation'
import type { ProviderRewindThreadRequest } from '../main/providers/types'
import { correctHandoffSynced, readHandoffSynced } from '../host-runtime/orchestration/provider-session-records'
import { bindNativeSession } from '../host-runtime/orchestration/native-session-bindings'
import {
  executeNativeRewind,
  nativeBoundaryOf,
  requestNativeRewind,
  type RewindNativeDependencies
} from './rewind-native'

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
  vi.restoreAllMocks()
})

function command(type: string, commandId: string, payload: Record<string, unknown>, at = 10) {
  return { type, commandId, actor: 'system', scope: 'system', at, payload, payloadSha256: sha256Hex(canonicalJson(payload)) } as never
}

/** Two finished turns the Provider knows natively, plus the session key that links them. */
function fixture(ledgerOffset = 0, withdrawn = false): {
  sink: EventSink
  ledger: ConversationLedger
  conversation: Conversation
  archiveRunIds: () => string[]
} {
  const userData = mkdtempSync(join(tmpdir(), 'scry-rewind-native-'))
  dirs.push(userData)
  const sink = EventSink.open({ userDataDir: userData })
  for (const [index, runId] of ['run-1', 'run-2'].entries()) {
    sink.execute(command('run.submit', `submit-${runId}`, {
      runId, sessionKey: 'native-1', provider: 'pi', profile: null, cwd: '/w', promptPreview: runId,
      ordinal: index + 1 + ledgerOffset + (withdrawn && index === 1 ? 1 : 0)
    }))
    sink.execute(command('run.effect_result', `admit-${runId}`, { runId, step: 'admitted' }))
    sink.execute(command('run.effect_result', `dispatch-${runId}`, { runId, step: 'dispatched' }))
    if (withdrawn && index === 0) {
      expect(sink.execute(command('run.submit', 'queue-notice', {
        runId: 'notification', sessionKey: 'native-1', provider: 'pi', profile: null, cwd: '/w',
        claimMode: 'queued', promptPreview: 'notice'
      })).kind).toBe('accepted')
      expect(sink.getRun('notification')?.lifecycle).toBe('queued')
      expect(sink.execute(command('run.stop', 'withdraw-notice', { runId: 'notification' })).kind).toBe('accepted')
      expect(sink.getTurn('native-1', 2)?.delivery).toBe('not_sent')
    }
    sink.execute(command('run.effect_result', `settle-${runId}`, { runId, step: 'settled' }))
  }
  const conversation = {
    id: 'native-1',
    revision: 1,
    // The native id is the binding's, not the session catalog's: a conversation row carries no catalog.
    bindings: [{ id: 'binding-1', providerId: 'pi', cwd: '/w', continuationKey: 'identity-pi', nativeSessionId: 'native-1' }],
    turns: [
      { turnId: 'turn-1', runId: 'run-1', bindingId: 'binding-1', ordinal: 1, userText: 'first', assistantText: 'a1', state: 'done' },
      { turnId: 'turn-2', runId: 'run-2', bindingId: 'binding-1', ordinal: 2, userText: 'second', assistantText: 'a2', state: 'done' }
    ]
  } as unknown as Conversation
  const ledger = {
    admission: { run: (_scope: string, body: () => Promise<unknown>) => body() },
    required: async () => conversation,
    checked: (value: Conversation) => value,
    persist: async () => undefined
  } as unknown as ConversationLedger
  return { sink, ledger, conversation, archiveRunIds: () => ['run-1', 'run-2'] }
}

function depsOf(
  fixtureValue: ReturnType<typeof fixture>,
  overrides: Partial<RewindNativeDependencies> & { rewind?: (input: ProviderRewindThreadRequest) => Promise<unknown> } = {}
): RewindNativeDependencies {
  const discarded: string[] = []
  return {
    sink: () => fixtureValue.sink,
    conversations: () => fixtureValue.ledger,
    adapter: () => (overrides.rewind
      ? { rewindThread: { rewind: overrides.rewind } } as never
      : undefined),
    userDataDir: '/tmp/unused',
    readArchive: async () => ({
      turns: [
        { runId: 'run-1', providerTurnId: 'p-1', userText: 'first', items: [], done: true, ts: 1 },
        { runId: 'run-2', providerTurnId: 'p-2', userText: 'second', items: [], done: true, ts: 2 }
      ]
    }),
    discardArchive: async (input) => {
      discarded.push(...input.runIds)
      fixtureValue.archiveRunIds = () => []
      return { failed: 0 }
    },
    waiters: new Map(),
    useOutbox: () => false,
    now: () => 50
  }
}

describe('G6 native rewind: the Provider answers before anything is discarded', () => {
  it('leaves every turn in place when the Provider refuses', async () => {
    const fixtureValue = fixture()
    try {
      // A Provider that cannot revert this thread says so by name; the host's answer is a refusal.
      const deps = depsOf(fixtureValue, {
        rewind: async () => ({ status: 'unsupported', reason: 'thread_not_found' })
      })
      const outcome = await requestNativeRewind(deps, 'run-2')
      expect(outcome).toEqual({ status: 'unsupported', reason: 'thread_not_found' })
      // The conversation the user sees is the one they had, and no reader was told otherwise.
      expect(fixtureValue.conversation.turns.map((turn) => turn.discardedAt)).toEqual([undefined, undefined])
      expect(fixtureValue.sink.getRun('run-2')?.lifecycle).toBe('settled')
      expect(fixtureValue.sink.listEvents().some((event) => event.type === 'turn.discarded')).toBe(false)
    } finally { fixtureValue.sink.close() }
  })

  it('throws and moves nothing when the Provider call fails', async () => {
    const fixtureValue = fixture()
    try {
      const deps = depsOf(fixtureValue, { rewind: async () => { throw new Error('socket closed') } })
      await expect(executeNativeRewind(deps, 'run-2')).resolves.toEqual({ status: 'failed', reason: 'socket closed' })
      expect(fixtureValue.conversation.turns.map((turn) => turn.discardedAt)).toEqual([undefined, undefined])
      expect(fixtureValue.sink.getRun('run-2')?.lifecycle).toBe('settled')
    } finally { fixtureValue.sink.close() }
  })

  it('discards from the chosen turn once the Provider agreed', async () => {
    const fixtureValue = fixture()
    try {
      const asked: ProviderRewindThreadRequest[] = []
      const deps = depsOf(fixtureValue, {
        rewind: async (input) => { asked.push(input); return { status: 'reverted' } }
      })
      const outcome = await requestNativeRewind(deps, 'run-2')
      expect(outcome).toEqual({ status: 'rewound', discardedFrom: 2 })
      // The Provider was told which turn stays, not merely how many to drop.
      expect(asked[0]).toMatchObject({ keptNativeTurnId: 'p-1', discardedTurns: 1, externalSessionId: 'native-1' })
      expect(fixtureValue.conversation.turns.map((turn) => turn.discardedAt)).toEqual([undefined, 50])
      expect(fixtureValue.sink.getRun('run-2')?.lifecycle).toBe('rolled_back')
      const discarded = fixtureValue.sink.listEvents().find((event) => event.type === 'turn.discarded')
      expect(discarded?.payload).toMatchObject({ runId: 'run-2', cause: 'rewind' })
    } finally { fixtureValue.sink.close() }
  })

  it('records the request without queueing an effect this process cannot claim', async () => {
    const fixtureValue = fixture()
    try {
      const deps = depsOf(fixtureValue, { rewind: async () => ({ status: 'reverted' }) })
      await requestNativeRewind(deps, 'run-2')
      const requested = fixtureValue.sink.listEvents().find((event) => event.type === 'run.rewind_requested')
      expect(requested?.payload).toMatchObject({ runId: 'run-2', discardedTurns: 1 })
      // No dispatcher runs here, so an effect row would wait forever for a claim that never comes.
      const pending = fixtureValue.sink.handle.db.prepare('SELECT kind FROM orch_outbox').all() as { kind: string }[]
      expect(pending.filter((row) => row.kind === 'provider.thread.rollback')).toEqual([])
    } finally { fixtureValue.sink.close() }
  })

  it('discards even when a new message lands while the Provider is reverting', async () => {
    const fixtureValue = fixture()
    try {
      // The Provider has already forgotten this thread's later turns. Refusing the App-side discard now
      // would leave the App showing turns the Provider no longer has, so the queued message goes too.
      const deps = depsOf(fixtureValue, {
        rewind: async () => {
          fixtureValue.sink.execute(command('run.submit', 'submit-run-3', {
            runId: 'run-3', sessionKey: 'native-1', provider: 'pi', profile: null, cwd: '/w', promptPreview: 'third'
          }))
          fixtureValue.sink.execute(command('run.effect_result', 'admit-run-3', { runId: 'run-3', step: 'admitted' }))
          return { status: 'reverted' }
        }
      })
      const outcome = await executeNativeRewind(deps, 'run-2')
      expect(outcome).toEqual({ status: 'rewound', discardedFrom: 2 })
      expect(fixtureValue.sink.getRun('run-3')?.lifecycle).toBe('cancelled')
      expect(fixtureValue.conversation.turns.map((turn) => turn.discardedAt)).toEqual([undefined, 50])
    } finally { fixtureValue.sink.close() }
  })

  it('reports failure when the App cannot record the discard the Provider already performed', async () => {
    const fixtureValue = fixture()
    try {
      const rewind = vi.fn(async () => ({ status: 'reverted' }))
      const deps = depsOf(fixtureValue, { rewind })
      // The write is indeterminate: the Provider reverted, the App's own mark is the part that failed.
      vi.spyOn(fixtureValue.sink, 'isWriteIndeterminate').mockReturnValue(true)
      const outcome = await executeNativeRewind(deps, 'run-2')
      expect(rewind).toHaveBeenCalled()
      // Saying `rewound` here would tell the user the App hid turns it still shows.
      expect(outcome).toEqual({ status: 'failed', reason: 'orchestration_write_indeterminate' })
      expect(fixtureValue.conversation.turns.map((turn) => turn.discardedAt)).toEqual([undefined, undefined])
    } finally { fixtureValue.sink.close() }
  })

  it('rewinds the visible conversation and the handoff cursor in their own ordinal spaces', async () => {
    const fixtureValue = fixture(1)
    try {
      const binding = { provider: 'pi', profile: '', cwd: '/w', nativeSessionId: 'native-1' }
      correctHandoffSynced(fixtureValue.sink.handle.db, { ...binding, syncedThroughOrdinal: 3 })
      const deps = depsOf(fixtureValue, { rewind: async () => ({ status: 'rewound' }) })
      expect(await requestNativeRewind(deps, 'run-2')).toEqual({ status: 'rewound', discardedFrom: 2 })
      expect(readHandoffSynced(fixtureValue.sink.handle.db, binding)).toBe(2)
      expect(fixtureValue.conversation.turns.map(turn => turn.discardedAt)).toEqual([undefined, 50])
    } finally { fixtureValue.sink.close() }
  })

  it('does not count a cancelled queue entry as handed over when rewinding the next turn', async () => {
    const setup = fixture(0, true)
    try {
      const binding = { provider: 'pi', profile: '', cwd: '/w', nativeSessionId: 'native-1' }
      correctHandoffSynced(setup.sink.handle.db, { ...binding, syncedThroughOrdinal: 3 })
      const deps = depsOf(setup, { rewind: async () => ({ status: 'rewound' }) })
      expect(await requestNativeRewind(deps, 'run-2')).toMatchObject({ status: 'rewound', discardedFrom: 2 })
      expect(readHandoffSynced(setup.sink.handle.db, binding)).toBe(1)
      expect(setup.conversation.turns.map(turn => turn.discardedAt)).toEqual([undefined, 50])
      expect(setup.sink.verifyReplayConsistency()).toEqual({ matches: true })
    } finally { setup.sink.close() }
  })

  it('drops the handoff cursor through the binding, which is where the native id lives', async () => {
    const fixtureValue = fixture()
    try {
      // The session row has no catalog, exactly like an App conversation: the cursor is only findable
      // through the native id the turn's binding names.
      correctHandoffSynced(fixtureValue.sink.handle.db, { provider: 'pi', profile: '', cwd: '/w', nativeSessionId: 'native-1', syncedThroughOrdinal: 2 })
      const deps = depsOf(fixtureValue, { rewind: async () => ({ status: 'rewound' }) })
      await requestNativeRewind(deps, 'run-2')
      expect(readHandoffSynced(fixtureValue.sink.handle.db, { provider: 'pi', profile: '', cwd: '/w', nativeSessionId: 'native-1' })).toBe(1)
    } finally { fixtureValue.sink.close() }
  })

  it('rewinds on the native id the binding calls current, not the one the last rewind replaced', async () => {
    const fixtureValue = fixture()
    try {
      // This conversation was rewound once already: the host bound a new native id and kept the old row.
      bindNativeSession(fixtureValue.sink, { provider: 'pi', profile: '', cwd: '/w', sessionId: 'native-1' }, 'native-1', 10)
      bindNativeSession(fixtureValue.sink, { provider: 'pi', profile: '', cwd: '/w', sessionId: 'native-2' }, 'native-1', 20)
      correctHandoffSynced(fixtureValue.sink.handle.db, { provider: 'pi', profile: '', cwd: '/w', nativeSessionId: 'native-2', syncedThroughOrdinal: 2 })
      const asked: ProviderRewindThreadRequest[] = []
      const deps = depsOf(fixtureValue, {
        rewind: async (input) => { asked.push(input); return { status: 'reverted' } }
      })
      const outcome = await requestNativeRewind(deps, 'run-2')
      expect(outcome).toEqual({ status: 'rewound', discardedFrom: 2 })
      // The App's own ledger still names the id the first rewind replaced; the binding table is what says
      // which one the host resumes, so a second rewind that used the ledger would revert a dead thread.
      expect(fixtureValue.conversation.bindings[0]).toMatchObject({ nativeSessionId: 'native-1' })
      expect(asked[0]).toMatchObject({ externalSessionId: 'native-2' })
      expect(readHandoffSynced(fixtureValue.sink.handle.db, { provider: 'pi', profile: '', cwd: '/w', nativeSessionId: 'native-2' })).toBe(1)
      expect(readHandoffSynced(fixtureValue.sink.handle.db, { provider: 'pi', profile: '', cwd: '/w', nativeSessionId: 'native-1' })).toBeNull()
    } finally { fixtureValue.sink.close() }
  })

  it('reports a host whose Provider cannot rewind instead of faking the discard', async () => {
    const fixtureValue = fixture()
    try {
      const deps = depsOf(fixtureValue)
      await expect(requestNativeRewind(deps, 'run-2')).resolves.toEqual({
        status: 'unsupported',
        reason: 'rewind_unsupported'
      })
      expect(fixtureValue.sink.getRun('run-2')?.lifecycle).toBe('settled')
    } finally { fixtureValue.sink.close() }
  })
})

describe('G6 native rewind boundary', () => {
  const turn = (conversationOrdinal: number, userText: string, providerTurnId: string) =>
    ({ conversationOrdinal, userText, providerTurnId, runId: providerTurnId, items: [], done: true, ts: 1 })

  it('counts every turn after the kept one, including prompts that begin with a slash', () => {
    const turns = [turn(1, 'first', 'p-1'), turn(2, 'second', 'p-2'), turn(3, '/usr/bin is broken', 'p-3')]
    // A prompt that starts with `/` still reached the Provider as a turn of its own, so skipping it
    // would leave it behind in the thread the user just rewound past.
    expect(nativeBoundaryOf(turns, 2)).toEqual({ keptNativeTurnId: 'p-1', discardedTurns: 2 })
    // Discarding from the first turn keeps nothing, so every turn goes and no boundary id is named.
    expect(nativeBoundaryOf(turns, 1)).toEqual({ discardedTurns: 3 })
  })
})
