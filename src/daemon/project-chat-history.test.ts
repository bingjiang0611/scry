import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ConversationService } from '../main/conversation-service'
import type { ReadConversationProjection } from '../main/conversation-service-deps'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { submitAgentWake } from './agent-wake'
import { createConversationProjectionAccess } from './orchestration-conversation-projection'
import { modelEvent, sendTurn, sideChatFixture, type SideChatFixture } from '../main/conversation-side-chat.fixture'
import { createConversationTurnLoader } from '../main/conversation-turn-history'
import { markConversationTurnsDiscarded } from '../main/conversation-turn-discard'
import { projectHistoryPage } from '../main/remote/desktop-client-project-chat'
import type { ProjectChatHistoryQuery } from '../shared/project-chat'
import { HISTORY_PAGE_BUDGET, type LoadedSessionTurn } from '../shared/session-history'
import { readProjectChatHistory } from './project-chat-history'

let fixture: SideChatFixture
let query: ProjectChatHistoryQuery
beforeEach(async () => {
  fixture = await sideChatFixture()
  const { cwd, id } = await fixture.store.openProjectMain(fixture.cwd)
  query = { cwd, conversationId: id, rootId: id }
})
afterEach(async () => { await fixture.cleanup() })

function reader(bodies?: Map<string, LoadedSessionTurn>, readProjection?: ReadConversationProjection) {
  return new ConversationService({
    store: fixture.store,
    readProjection,
    loadTurns: bodies ? async () => bodies : createConversationTurnLoader({ userDataDir: fixture.userData }),
    supportsHistoricalInput: () => false,
    resolveContinuationKey: async () => { throw new Error('unexpected Provider access') },
    startAppRun: async () => { throw new Error('unexpected dispatch') }
  })
}

async function seed(count: number) {
  const { store } = fixture
  const root = await store.required(query.rootId)
  const binding = { id: randomUUID(), providerId: 'codex' as const, continuationKey: 'private-config', nativeSessionId: 'private-native' }
  root.bindings.push(binding)
  const bodies = new Map<string, LoadedSessionTurn>()
  for (let ordinal = 1; ordinal <= count; ordinal++) {
    const runId = 'trace-' + ordinal
    root.turns.push({
      origin: 'dispatch', ordinal, bindingId: binding.id, runId, commandId: 'command-' + ordinal,
      intentHash: 'a'.repeat(64), resumeSessionId: null, importedItems: [], omittedItems: [], items: [],
      delivery: { status: 'accepted', outcome: 'completed', nativeSessionId: binding.nativeSessionId, nativeItems: [] },
      archive: { sessionId: binding.nativeSessionId }
    })
    bodies.set(runId, { runId, userText: 'user ' + ordinal, items: [modelEvent(runId, 'answer ' + ordinal)], done: true })
  }
  root.revision++
  await store.persist(store.checked(root))
  return bodies
}

describe('managed history for paired devices', () => {
  it.each(['pending', 'settled', 'other-command', 'other-trace', 'other-session'] as const)(
    'only hides a verified delegation notice in local and paired history (%s)', async (state) => {
      const prompt = '（委派结果通知）请按 taskId 读取并核验。ref:question:child@1'
      await sendTurn(fixture, query.rootId, randomUUID(), 'Keep this title')
      await sendTurn(fixture, query.rootId, randomUUID(), prompt)
      const sink = EventSink.open({ userDataDir: fixture.userData, fullfsync: false })
      try {
        const projection = createConversationProjectionAccess(() => sink, () => {})
        projection.recordConversation(await fixture.store.required(query.rootId))
        const service = reader(undefined, projection.readConversation)
        const sessionKey = state === 'other-session' ? randomUUID() : query.rootId
        if (state === 'other-session') {
          const payload = { sessionKey, provider: 'codex', profile: null, cwd: query.cwd }
          expect(sink.execute({ type: 'session.create', commandId: 'other', scope: 'system', actor: 'system',
            at: 1, payload, payloadSha256: sha256Hex(canonicalJson(payload)) }).kind).toBe('accepted')
        }
        const notice = submitAgentWake(sink, {
          taskId: 'delegation:parent:1', parentRunId: 'parent', sessionKey,
          provider: 'codex', profile: null, cwd: query.cwd, prompt, delegationRefs: ['question:child@1']
        }, 2)
        if (!notice.runId) throw new Error('missing delegation run')
        const ledgerId = notice.runId
        function progress(step: 'admitted_and_dispatched' | 'session_bound' | 'settled', catalogRunId?: string) {
          const payload = { runId: ledgerId, step, ...(catalogRunId ? { catalogRunId } : {}) }
          expect(sink.execute({ type: 'run.effect_result', commandId: 'effect:' + step, at: Date.now(),
            actor: 'effect:' + ledgerId, scope: 'system', payload,
            payloadSha256: sha256Hex(canonicalJson(payload)) }).kind).toBe('accepted')
        }
        progress('admitted_and_dispatched')
        fixture.pending = state === 'pending'
        const commandId = state === 'other-command' ? randomUUID() : ledgerId
        await sendTurn(fixture, query.rootId, commandId, prompt)
        const trace = fixture.runs.at(-1)!.managed.runId
        expect(trace).not.toBe(ledgerId)
        if (!fixture.pending) {
          progress('session_bound', state === 'other-trace' ? 'another-trace' : trace)
          progress('settled')
        }
        const local = await service.read(query.rootId)
        const remote = await readProjectChatHistory(service, query)
        const expected = state === 'pending' || state === 'settled'
        expect(local.summary.title).toBe('Keep this title')
        expect(local.turns[1].history?.userText).toBe(prompt)
        expect(remote.turns[1].userText).toBe(prompt)
        expect(local.turns[2]).toMatchObject({ commandId, runId: trace })
        expect({
          localPrompt: local.turns[2].submittedPrompt ?? local.turns[2].history?.userText ?? '',
          remotePrompt: remote.turns[2].userText
        }).toEqual({ localPrompt: expected ? '' : prompt, remotePrompt: expected ? '' : prompt })
        expect(local.turns[2].delegationNotice).toBe(expected ? true : undefined)
        expect(local.turns[2].submittedPrompt).toBeUndefined()
        expect(remote.totalTurns).toBe(3)
        expect(remote.offset).toBe(0)
        if (fixture.pending) {
          expect(local.summary.activeRunId).toBe(ledgerId)
          expect(remote.turns[2].items).toEqual([])
          expect((await fixture.store.required(query.rootId)).turns[2]).toMatchObject({ submittedPrompt: prompt })
        } else {
          expect(local.turns[2].history?.userText).toBe(expected ? '' : prompt)
          expect(remote.turns[2].items).toEqual([{ kind: 'output', text: 'answer: ' + prompt }])
          expect((await reader().read(query.rootId)).turns[2].history?.userText).toBe(prompt)
          if (state === 'settled') {
            await sendTurn(fixture, query.rootId, randomUUID(), 'later')
            const prior = await readProjectChatHistory(service, { ...query, before: 3 })
            expect(prior).toMatchObject({ offset: 0, totalTurns: 4, hasOlder: false, turns: remote.turns })
          }
        }
      } finally { sink.close() }
    })

  it('reads only the authorized conversation text from a real archive and masks secrets after assembling deltas', async () => {
    fixture.extraEvents = runId => {
      const event = modelEvent(runId, 'private')
      return [
        { ...event, kind: 'tool', tool: 'Bash', filePath: '/private/tool', output: 'private-tool-output' },
        { ...event, kind: 'hook', input: { secret: 'private-config' } },
        { ...event, kind: 'human', stage: 'approval' },
        { ...event, agentId: 'child' },
        { ...event, stage: 'thinking', thinking: 'private-reasoning' },
        { ...event, stage: 'text_delta', text: ' api_' },
        { ...event, stage: 'text_delta', text: 'key=private-delta' }
      ]
    }
    await sendTurn(fixture, query.rootId, 'history-request', 'question password=private-password')
    const page = await readProjectChatHistory(reader(), query)
    const runId = fixture.runs[0].managed.runId
    expect(page).toMatchObject({ source: 'managed_conversation', completeness: 'partial', offset: 0, totalTurns: 1, hasOlder: false })
    expect(page.turns).toEqual([{ runId, userText: 'question password=«REDACTED»',
      items: [{ kind: 'output', text: 'answer: question password=«REDACTED» api_key=«REDACTED»' }] }])
    expect(JSON.stringify(page)).not.toContain('private')
    expect(projectHistoryPage(JSON.parse(JSON.stringify(page)), query)).toEqual(page)
  })

  it('pages backward by visible count without mistaking discarded ordinals for positions', async () => {
    const service = reader(await seed(24))
    const original = await readProjectChatHistory(service, query)
    await markConversationTurnsDiscarded(fixture.store, { id: query.rootId, runIds: new Set(['trace-2']), at: 0 })
    const newest = await readProjectChatHistory(service, query)
    expect(newest.snapshot).toMatch(/^[a-f0-9]{64}$/)
    expect(newest.snapshot).not.toBe(original.snapshot)
    expect(newest).toMatchObject({ offset: 13, totalTurns: 23, hasOlder: true, completeness: 'partial', pageComplete: true })
    const middle = await readProjectChatHistory(service, { ...query, before: newest.offset })
    const oldest = await readProjectChatHistory(service, { ...query, before: middle.offset })
    expect(middle).toMatchObject({ offset: 3, snapshot: newest.snapshot, hasOlder: true, pageComplete: true })
    expect(oldest).toMatchObject({ offset: 0, snapshot: newest.snapshot, hasOlder: false, completeness: 'partial', pageComplete: true })
    expect([...oldest.turns, ...middle.turns, ...newest.turns].map(turn => turn.runId)).toEqual(
      Array.from({ length: 24 }, (_, index) => 'trace-' + (index + 1)).filter(id => id !== 'trace-2'))
    for (const before of [0, -1, 1.5, 24]) {
      await expect(readProjectChatHistory(service, { ...query, before })).rejects.toThrow('invalid_history_cursor')
    }
  })

  it('does not certify a window containing a masked, missing or truncated turn', async () => {
    const bodies = await seed(31)
    bodies.delete('trace-1')
    bodies.get('trace-2')!.userText = 'password=private'
    bodies.get('trace-12')!.items = [modelEvent('trace-12', 'masked', { modelContent: {
      storage: 'complete', encoding: 'utf8', source: 'provider', savedBytes: 6, content: 'masked',
      sourceCompleteness: 'complete', redaction: 'applied', reasons: []
    } })]
    bodies.get('trace-22')!.items = [modelEvent('trace-22', 'short', { modelContent: {
      storage: 'truncated', encoding: 'utf8', source: 'provider', savedBytes: 5, content: 'short',
      sourceCompleteness: 'partial', redaction: 'disabled', reasons: ['source_truncated']
    } })]
    const service = reader(bodies)
    for (const before of [31, 21, 11, 1]) {
      const page = await readProjectChatHistory(service, { ...query, before })
      expect(page.completeness).toBe('partial')
      expect(page).not.toHaveProperty('pageComplete')
    }
  })

  it('keeps unavailable and uncertain slots partial without exposing failure details or another run', async () => {
    const bodies = await seed(3)
    bodies.delete('trace-1')
    bodies.set('trace-2', { runId: 'foreign', userText: 'private prompt', items: [modelEvent('foreign', 'private')] })
    const root = await fixture.store.required(query.rootId)
    const last = root.turns[2]
    if (last.origin !== 'dispatch') throw new Error('missing dispatch')
    last.delivery = { status: 'unknown', reason: 'private host failure' }
    await fixture.store.persist(fixture.store.checked(root))
    const page = await readProjectChatHistory(reader(bodies), query)
    expect(page.completeness).toBe('partial')
    expect(page.turns).toEqual([
      { runId: 'trace-1', userText: '', items: [] },
      { runId: 'trace-2', userText: '', items: [] },
      { runId: 'trace-3', userText: 'user 3', items: [{ kind: 'output', text: 'answer 3' }] }
    ])
    expect(JSON.stringify(page)).not.toContain('private')
  })

  it('retains only the masked submitted prompt while a real send has no archive', async () => {
    fixture.pending = true
    await sendTurn(fixture, query.rootId, 'pending-request', 'pending api_key=private')
    const page = await readProjectChatHistory(fixture.service, query)
    expect(page.completeness).toBe('partial')
    expect(page.turns).toEqual([{ runId: fixture.runs[0].managed.runId, userText: 'pending api_key=«REDACTED»', items: [] }])
  })

  it('does not publish omitted content or errors as replies and pages past the byte limit', async () => {
    const bodies = await seed(2)
    const large = 'x'.repeat(550_000)
    bodies.get('trace-1')!.items = [modelEvent('trace-1', large)]
    bodies.get('trace-2')!.items = [
      modelEvent('trace-2', 'private-omission', { modelContent: {
        storage: 'omitted', encoding: 'utf8', source: 'provider', savedBytes: 0,
        sourceCompleteness: 'unavailable', redaction: 'disabled', reasons: ['not_collected']
      } }),
      modelEvent('trace-2', 'private-error', { isError: true }),
      modelEvent('trace-2', large)
    ]
    const service = reader(bodies)
    const last = await readProjectChatHistory(service, { ...query, before: 2 })
    expect(last).toMatchObject({ offset: 1, hasOlder: true, completeness: 'partial', turns: [{ runId: 'trace-2' }] })
    expect(last).not.toHaveProperty('pageComplete')
    expect(last.turns[0].items[0].text.startsWith('private')).toBe(false)
    expect(last.turns[0].items[0].text).toHaveLength(large.length)
    const first = await readProjectChatHistory(service, { ...query, before: last.offset })
    expect(first).toMatchObject({ offset: 0, hasOlder: false, pageComplete: true, turns: [{ runId: 'trace-1' }] })
    const second = bodies.get('trace-2')!
    second.items = [second.items[0], modelEvent('trace-2', 'private-omission', { kind: 'harness', stage: 'result' })]
    expect((await readProjectChatHistory(service, query)).turns.at(-1)?.items).toEqual([])
  })

  it('distinguishes an empty history, a complete result-only response, and one oversized turn', async () => {
    expect(await readProjectChatHistory(reader(), query)).toMatchObject({ turns: [], totalTurns: 0, completeness: 'complete' })
    const bodies = await seed(1)
    const body = bodies.get('trace-1')!
    body.items = [modelEvent('trace-1', 'answer', { kind: 'harness', stage: 'result' })]
    const service = reader(bodies)
    expect(await readProjectChatHistory(service, query)).toMatchObject({
      completeness: 'complete', turns: [{ runId: 'trace-1', items: [{ kind: 'output', text: 'answer' }] }]
    })
    body.items = [modelEvent('trace-1', 'x' + '🙂\u0001'.repeat(160_000))]
    const page = await readProjectChatHistory(service, query)
    expect(page).toMatchObject({ offset: 0, totalTurns: 1, completeness: 'partial', hasOlder: false })
    expect(page).not.toHaveProperty('pageComplete')
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(HISTORY_PAGE_BUDGET.first.bytes)
    const text = page.turns[0].items[0].text
    expect(text.length).toBeGreaterThan(0)
    expect(body.items[0].text!.startsWith(text)).toBe(true)
    expect(Buffer.from(text).toString()).toBe(text)
  })
})
