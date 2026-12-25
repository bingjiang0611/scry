import { mkdtempSync, rmSync, mkdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Conversation, ConversationTurn } from '../shared/conversation'
import { planConversationContinuation, unarchivedAcceptedTurns } from '../shared/conversation'
import { ConversationStore } from './conversation-store'
import { classifyTurnDelivery } from './conversation-delivery-verdict'
import { prepareConversationHandoff, loadConversationHistory } from './conversation-history'
import { recoverConversationTurns } from './conversation-turns'

/**
 * W34 / ADR 014 plan B: a run that reached a normal end with a known native session id is accepted.
 * The archive is a separate fact, so an accepted turn without one is accepted-but-unarchived and the
 * handoff names the gap. A run that never ended normally, or whose native id is unknown, stays
 * unresolved and is never accepted or retried automatically.
 */
describe('ADR 014 plan B: one delivery verdict for every entry', () => {
  it('accepts a normal end with a known native id even without an archive', () => {
    // The evidence a normal send supplies when its terminal carries no receipt or archive.
    expect(classifyTurnDelivery({
      runLifecycle: 'settled', archive: false, nativeSessionId: 'native-a', outcome: 'completed'
    })).toEqual({ status: 'accepted', nativeSessionId: 'native-a', archived: false, outcome: 'completed' })
    // The evidence the daemon terminal writeback supplies.
    expect(classifyTurnDelivery({
      runLifecycle: 'settled', archive: false, nativeSessionId: 'native-a'
    })).toEqual({ status: 'accepted', nativeSessionId: 'native-a', archived: false, outcome: 'completed' })
    // A receipt plus an archive is accepted with the body proven.
    expect(classifyTurnDelivery({
      runLifecycle: 'settled', archive: true, nativeSessionId: 'native-a',
      receipt: { status: 'accepted', nativeSessionId: 'native-a' }
    })).toEqual({ status: 'accepted', nativeSessionId: 'native-a', archived: true, outcome: 'completed' })
  })

  it('refuses an unfinished run, an unknown native id and an explicit unknown receipt', () => {
    expect(classifyTurnDelivery({ runLifecycle: 'cancelled', archive: false, nativeSessionId: 'native-a' }))
      .toEqual({ status: 'unknown', reason: 'host_restarted' })
    expect(classifyTurnDelivery({ runLifecycle: 'failed', archive: false, nativeSessionId: 'native-a' }))
      .toEqual({ status: 'unknown', reason: 'host_restarted' })
    expect(classifyTurnDelivery({ runLifecycle: 'settled', archive: false, nativeSessionId: null }))
      .toEqual({ status: 'unknown', reason: 'native_session_id_unavailable' })
    expect(classifyTurnDelivery({
      runLifecycle: 'settled', archive: false, nativeSessionId: 'native-a',
      receipt: { status: 'unknown', reason: '没有可归属的接收回执' }
    })).toEqual({ status: 'unknown', reason: '没有可归属的接收回执' })
    expect(classifyTurnDelivery({ runLifecycle: 'active', archive: false })).toEqual({ status: 'pending' })
  })

  it('only names a never-delivered input when the host can prove it', () => {
    expect(classifyTurnDelivery({ runLifecycle: 'cancelled', provenNotSent: true, archive: false, reason: 'cancelled' }))
      .toEqual({ status: 'not_sent', reason: 'cancelled' })
    // A missing receipt is not proof of non-delivery.
    expect(classifyTurnDelivery({ runLifecycle: 'settled', archive: false })).toMatchObject({ status: 'unknown' })
  })

  it('keeps the startup recovery barrier unresolved instead of retyping accepted', () => {
    const conversation = baseConversation([acceptedTurn(1, { archive: undefined })])
    expect(recoverConversationTurns(conversation, new Set())).toBe(false)
    const pending = baseConversation([{ ...acceptedTurn(1, { archive: undefined }), delivery: { status: 'pending' } }])
    expect(recoverConversationTurns(pending, new Set())).toBe(true)
    expect(pending.turns[0].origin === 'dispatch' ? pending.turns[0].delivery : null)
      .toMatchObject({ status: 'unknown' })
  })

  it('drops the submitted prompt when startup recovery ends an orphaned turn', () => {
    const orphaned = baseConversation([{
      ...acceptedTurn(1, { archive: undefined }),
      delivery: { status: 'pending' },
      submittedPrompt: 'why is the icon like this'
    }])
    expect(recoverConversationTurns(orphaned, new Set())).toBe(true)
    expect(orphaned.turns[0].origin === 'dispatch' ? orphaned.turns[0].submittedPrompt : 'kept').toBeUndefined()
    const live = baseConversation([{
      ...acceptedTurn(1, { archive: undefined }),
      delivery: { status: 'pending' },
      submittedPrompt: 'still running'
    }])
    expect(recoverConversationTurns(live, new Set(['run-1']))).toBe(false)
    expect(live.turns[0].origin === 'dispatch' ? live.turns[0].submittedPrompt : '').toBe('still running')
  })

  it('switches Provider after an accepted-but-unarchived turn and names the content gap', async () => {
    const userData = mkdtempSync(join(tmpdir(), 'scry-w34-verdict-'))
    try {
      const conversation = baseConversation([acceptedTurn(1, { archive: undefined })])
      // The switch is not blocked: only a pending (in-flight) turn blocks a handoff.
      const plan = planConversationContinuation(conversation, { providerId: 'codex', continuationKey: 'codex:default' })
      if (plan.kind !== 'fresh') throw new Error(`expected a fresh handoff, got ${plan.kind}`)
      expect(plan.missingItems).toEqual([])
      expect(unarchivedAcceptedTurns(conversation)).toEqual([1])

      // Nothing textual is missing, so the handoff is a note-only artifact that names the gap.
      const prepared = await prepareConversationHandoff(
        userData, conversation, [], { userText: 'next', attachments: [] }, true
      )
      expect(prepared.selectedItems).toEqual([])
      expect(prepared.history).toBeDefined()
      const turn = pendingTurn(2, prepared.history)
      const context = await loadConversationHistory(userData, conversation, turn)
      expect(context?.text).toContain('content missing')
      expect(context?.text).toContain('Turn 1')
      expect(JSON.parse(context!.text)).toMatchObject({ messages: [] })
    } finally {
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('persists the note-only handoff through the store, not just in memory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-w34-store-'))
    try {
      const cwd = join(root, 'project')
      mkdirSync(cwd)
      const store = new ConversationStore(join(root, 'user-data'))
      const created = await store.create(realpathSync(cwd))
      const begun = await store.begin(created.id, {
        expectedRevision: created.revision, commandId: 'first-send', runId: 'run-1',
        target: { providerId: 'claude', continuationKey: 'identity-A' }, payloadHash: 'a'.repeat(64),
        items: [], selectedItems: []
      })
      expect(begun.disposition).toBe('created')
      await store.settle(created.id, 'run-1', {
        status: 'accepted', nativeSessionId: 'native-A', outcome: 'completed', nativeItems: []
      }, [])
      const after = await store.required(created.id)
      const plan = planConversationContinuation(after, { providerId: 'codex', continuationKey: 'codex:default' })
      if (plan.kind !== 'fresh') throw new Error(`expected a fresh handoff, got ${plan.kind}`)
      const prepared = await store.prepareHandoff(after, plan.missingItems, { userText: 'next', attachments: [] }, true)
      const second = await store.begin(created.id, {
        expectedRevision: after.revision, commandId: 'second-send', runId: 'run-2',
        target: { providerId: 'codex', continuationKey: 'codex:default' }, payloadHash: 'b'.repeat(64),
        items: [], selectedItems: prepared.selectedItems, preparedHistory: prepared.history
      })
      expect(second.disposition).toBe('created')
      // The persisted turn validates and its own history read names the missing body.
      expect(await store.history(created.id, 'run-2')).toMatchObject({ text: expect.stringContaining('content missing') })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

function baseConversation(turns: ConversationTurn[]): Conversation {
  return {
    version: 1,
    id: 'conversation-w34',
    cwd: '/tmp/w34',
    revision: turns.length,
    bindings: [{ id: 'binding-a', providerId: 'claude', continuationKey: 'identity-A', nativeSessionId: 'native-A' }],
    turns
  }
}

function acceptedTurn(
  ordinal: number,
  options: { archive: { sessionId: string } | undefined }
): Extract<ConversationTurn, { origin: 'dispatch' }> {
  return {
    origin: 'dispatch', ordinal, runId: `run-${ordinal}`, bindingId: 'binding-a', items: [],
    commandId: `command-${ordinal}`, intentHash: `intent-${ordinal}`, resumeSessionId: null,
    importedItems: [], omittedItems: [],
    ...(options.archive ? { archive: options.archive } : {}),
    delivery: { status: 'accepted', nativeSessionId: 'native-A', outcome: 'completed', nativeItems: [] }
  }
}

function pendingTurn(ordinal: number, history: Extract<ConversationTurn, { origin: 'dispatch' }>['history']) {
  return {
    origin: 'dispatch' as const, ordinal, runId: `run-${ordinal}`, bindingId: 'binding-b', items: [],
    commandId: `command-${ordinal}`, intentHash: `intent-${ordinal}`, resumeSessionId: null,
    importedItems: [], omittedItems: [], historyPolicy: 'retrievable-v1' as const,
    ...(history ? { history } : {}),
    delivery: { status: 'pending' as const }
  }
}