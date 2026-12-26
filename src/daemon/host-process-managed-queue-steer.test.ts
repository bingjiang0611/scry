import 'reflect-metadata'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanupTempDirs, tempDir } from './host-process.fixtures'
import { startTestDaemon } from './host-process.harness'
import { messageLaunch, routeMessageStart } from './message-launch'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import type { ConversationService } from '../main/conversation-service'
import { ProviderRegistry } from '../main/providers/registry'
import { ConversationStore } from '../main/conversation-store'
import type { ConversationPage } from '../shared/conversation-api'

afterEach(cleanupTempDirs)

type Daemon = Awaited<ReturnType<typeof startTestDaemon>>

async function createConversation(daemon: Daemon): Promise<string> {
  const created = await daemon.localOp('conversation', 'create', [daemon.workspace])
  expect(created.error).toBeUndefined()
  return created.result.id as string
}

async function sendTurn(daemon: Daemon, conversationId: string, prompt: string): Promise<string> {
  const preview = await daemon.localOp('conversation', 'preview', [conversationId, { providerId: 'codex' }])
  expect(preview.error).toBeUndefined()
  const sent = await daemon.localOp('conversation', 'send', [{
    providerId: 'codex', conversationId,
    expectedRevision: preview.result.revision,
    expectedContinuationKey: preview.result.target.continuationKey,
    commandId: randomUUID(), prompt, selectedItems: []
  }])
  expect(sent.error).toBeUndefined()
  return sent.result.runId as string
}

async function queueBehind(daemon: Daemon, conversationId: string, liveRunId: string, prompt: string): Promise<string> {
  const submitted = await daemon.request({
    op: 'submit', intentId: randomUUID(), mode: 'queue',
    detail: JSON.stringify({
      cwd: daemon.workspace, providerId: 'codex', prompt,
      expectedExternalSessionId: conversationId, queueBehindRunId: liveRunId
    })
  })
  expect(submitted.error).toBeUndefined()
  return submitted.runId as string
}

async function queueHeld(daemon: Daemon, conversationId: string, prompt: string): Promise<string> {
  const submitted = await daemon.request({
    op: 'submit', intentId: randomUUID(), mode: 'queue',
    detail: JSON.stringify({ cwd: daemon.workspace, providerId: 'codex', prompt, resume: conversationId })
  })
  expect(submitted.error).toBeUndefined()
  return submitted.runId as string
}

async function answer(daemon: Daemon, runId: string, questionId: string): Promise<void> {
  const reply = await daemon.request({
    op: 'answerQuestion', runId, answerId: randomUUID(),
    response: {
      runId, questionId, behavior: 'answered',
      answers: { 'Continue the isolated badge smoke?': 'Continue' }
    }
  })
  expect(reply.error).toBeUndefined()
}

async function waitQuestion(daemon: Daemon, runId: string, questionId: string): Promise<void> {
  await expect.poll(
    () => daemon.host.orchestrationAuthority!.sink.getInteraction(runId, questionId)?.state,
    { timeout: 30_000 }
  ).toBe('open')
}

describe('managed conversation host queue and native steer', () => {
  it('dispatches a queued user message as the next managed turn', () =>
    verifyQueuedTurn('queued follow-up', 'completed'), 120_000)

  it('releases a promoted queue entry after Provider failure', () =>
    verifyQueuedTurn('remote provider failure smoke', 'failed'), 120_000)

  async function verifyQueuedTurn(prompt: string, outcome: 'completed' | 'failed') {
    const lifecycle = outcome === 'completed' ? 'settled' : 'failed'
    const daemon = await startTestDaemon()
    const runs = vi.spyOn(ProviderRegistry.prototype, 'run')
    const begin = ConversationStore.prototype.begin
    const intents = vi.spyOn(ConversationStore.prototype, 'begin')
    try {
      const conversationId = await createConversation(daemon)
      const sink = daemon.host.orchestrationAuthority!.sink
      const read = async () => (await daemon.localOp('conversation', 'read', [conversationId])).result as ConversationPage
      const firstRunId = await sendTurn(daemon, conversationId, 'dock badge question smoke')
      await waitQuestion(daemon, firstRunId, `${firstRunId}:question:1`)

      const queuedId = await queueBehind(daemon, conversationId, firstRunId, prompt)
      const queued = await daemon.localOp('hostQueue', 'hostQueue', [{
        sessionId: conversationId, providerId: 'codex', cwd: daemon.workspace
      }])
      expect(queued.result).toMatchObject({ resolved: true, entries: [{ runId: queuedId, promptPreview: prompt }] })
      expect(sink.getSession(conversationId)?.activeRunId).toBe(firstRunId)

      // Read the durable pending turn before the Provider gets a chance to publish its app run ID.
      // Capturing the snapshot here keeps even a fast Provider from hiding a transient idle session.
      let beforeLaunch: ConversationPage | undefined
      let providerCallsAtBegin = 0
      intents.mockImplementationOnce(async function (this: ConversationStore, id, input) {
        const begun = await begin.call(this, id, input)
        beforeLaunch = await read()
        providerCallsAtBegin = runs.mock.calls.length
        return begun
      })

      await answer(daemon, firstRunId, `${firstRunId}:question:1`)
      await waitQuestion(daemon, firstRunId, `${firstRunId}:question:2`)
      await answer(daemon, firstRunId, `${firstRunId}:question:2`)

      await expect.poll(async () => {
        const page = await read()
        return {
          turns: page.turns.length, active: page.summary.activeRunId ?? null,
          lifecycle: sink.getRun(queuedId)?.lifecycle, archived: page.turns[1]?.history?.done
        }
      }, { timeout: 60_000 }).toEqual({ turns: 2, active: null, lifecycle, archived: true })

      expect(providerCallsAtBegin).toBe(1)
      expect(beforeLaunch).toMatchObject({
        summary: { activeRunId: queuedId, blockedReason: '当前轮仍在投递' },
        turns: [{ delivery: { status: 'accepted' } }, { commandId: queuedId, delivery: { status: 'pending' } }]
      })
      expect(runs.mock.calls.map(([, request]) => request.prompt)).toEqual(['dock badge question smoke', prompt])
      const providerRunId = runs.mock.calls[1][1].runId
      expect(sink.getRun(queuedId)?.appRunId).toBe(providerRunId)
      const page = await read()
      expect(page.turns.map(turn => turn.delivery.status)).toEqual(['accepted', 'accepted'])
      expect(page.summary.revision).toBeGreaterThanOrEqual(2)
      expect(page.turns[1]).toMatchObject({
        runId: providerRunId, commandId: queuedId, delivery: { outcome },
        history: { runId: providerRunId, userText: prompt, done: true }
      })
      expect(page.turns[1].history?.items.some(item => item.stage === 'result')).toBe(true)
    } finally {
      intents.mockRestore()
      runs.mockRestore()
      await daemon.dispose()
    }
  }

  it('steers a queued message into the live managed run and archives its order', async () => {
    const inputs = join(tempDir(), 'smoke-inputs.jsonl')
    writeFileSync(inputs, '')
    const previous = process.env.SCRY_ELECTRON_SMOKE_INPUTS
    process.env.SCRY_ELECTRON_SMOKE_INPUTS = inputs
    const daemon = await startTestDaemon()
    try {
      const conversationId = await createConversation(daemon)
      const firstRunId = await sendTurn(daemon, conversationId, 'dock badge question smoke')
      await waitQuestion(daemon, firstRunId, `${firstRunId}:question:1`)
      await queueBehind(daemon, conversationId, firstRunId, 'steer me')
      const queued = await daemon.localOp('hostQueue', 'hostQueue', [{
        sessionId: conversationId, providerId: 'codex', cwd: daemon.workspace
      }])
      const entry = queued.result.entries[0] as { runId: string }

      const steered = await daemon.localOp('hostQueue', 'steerQueuedRun', [{
        runId: entry.runId, liveRunId: firstRunId, messageId: entry.runId
      }])
      expect(steered.result).toMatchObject({ ok: true, outcome: 'accepted' })
      await expect.poll(
        () => daemon.host.orchestrationAuthority!.sink.getRun(entry.runId)?.lifecycle,
        { timeout: 30_000 }
      ).toBe('cancelled')

      await daemon.request({ op: 'stop', runId: firstRunId })
      await expect.poll(
        () => daemon.host.orchestrationAuthority!.sink.getRun(firstRunId)?.lifecycle,
        { timeout: 30_000 }
      ).toMatch(/settled|failed|cancelled|interrupted/)

      await expect.poll(async () => {
        const page = await daemon.localOp('conversation', 'read', [conversationId])
        const first = page.result.turns.find((turn: { runId: string }) => turn.runId === firstRunId)
        return first?.history?.items?.some((item: { kind: string; stage?: string }) => item.kind === 'human' && item.stage === 'steer') ?? false
      }, { timeout: 60_000 }).toBe(true)
    } finally {
      await daemon.dispose()
      if (previous === undefined) delete process.env.SCRY_ELECTRON_SMOKE_INPUTS
      else process.env.SCRY_ELECTRON_SMOKE_INPUTS = previous
    }
  }, 120_000)

  it('keeps a held follow-up on the conversation key instead of an orphan native session', async () => {
    const daemon = await startTestDaemon()
    try {
      const conversationId = await createConversation(daemon)
      const firstRunId = await sendTurn(daemon, conversationId, 'dock badge question smoke')
      await waitQuestion(daemon, firstRunId, `${firstRunId}:question:1`)
      await queueBehind(daemon, conversationId, firstRunId, 'held head')
      const db = daemon.host.orchestrationAuthority!.sink.handle.db
      const heldRow = (): { held: number } | undefined =>
        db.prepare("SELECT queue_held AS held FROM orch_p_run WHERE prompt_preview = 'held head'").get() as
          { held: number } | undefined

      await daemon.request({ op: 'stop', runId: firstRunId })
      // The queue stays held behind a stopped run: this is the state the follow-up must join,
      // not an idle conversation that starts dispatching it before teardown closes the DB.
      await expect.poll(async () => {
        const page = await daemon.localOp('conversation', 'read', [conversationId])
        return { active: page.result.summary.activeRunId ?? null, held: heldRow()?.held ?? null }
      }, { timeout: 60_000 }).toEqual({ active: null, held: 1 })

      await queueHeld(daemon, conversationId, 'held follow-up')
      const row = db.prepare("SELECT session_key AS key, lifecycle AS lifecycle FROM orch_p_run WHERE prompt_preview = 'held follow-up'").get() as
        { key: string | null; lifecycle: string } | undefined
      expect(row).toMatchObject({ key: conversationId, lifecycle: 'queued' })
      expect(db.prepare("SELECT COUNT(*) AS n FROM orch_p_session WHERE session_key LIKE 'native:%'").get())
        .toEqual({ n: 0 })
    } finally {
      await daemon.dispose()
    }
  }, 120_000)

  it('refuses a queued launch when the conversation can no longer be written', async () => {
    const sink = {
      getRun: () => ({ runId: 'ledger-1', origin: 'local', grantId: undefined, permissionMode: 'default',
        lifecycle: 'dispatched', provider: 'codex', cwd: '/work/repo', profile: null, sessionKey: 'conversation-1' }),
      getSession: (key: string) => key === 'conversation-1' ? { sessionKey: key, conversationId: key } : undefined
    } as unknown as EventSink
    const service = () => ({
      preview: async () => { throw new Error('统一对话已存档，不能发送') }
    }) as unknown as ConversationService
    await expect(messageLaunch(sink, service)('ledger-1', {
      providerId: 'codex', cwd: '/work/repo', prompt: 'must not dispatch'
    } as never)).rejects.toThrow('统一对话已存档')
  })

  it('leaves a run without a managed conversation on its own permission mode', async () => {
    const sink = {
      getRun: () => ({ runId: 'ledger-1', origin: 'local', grantId: undefined, permissionMode: 'default',
        lifecycle: 'dispatched', provider: 'codex', cwd: '/work/repo', profile: null, sessionKey: 'session-1' }),
      getSession: (key: string) => key === 'session-1' ? { sessionKey: key, conversationId: undefined } : undefined
    } as unknown as EventSink
    const service = () => ({
      preview: async () => { throw new Error('must not launch') }
    }) as unknown as ConversationService
    await expect(messageLaunch(sink, service)('ledger-1', {
      providerId: 'codex', cwd: '/work/repo', prompt: 'legacy'
    } as never)).resolves.toBeUndefined()
  })

  it('keeps a queued user turn on the permission mode it was queued with', async () => {
    const previews: unknown[] = []
    const sends: Record<string, unknown>[] = []
    const sink = {
      getRun: () => ({ runId: 'ledger-1', origin: 'local', grantId: undefined, permissionMode: 'default',
        lifecycle: 'dispatched', provider: 'codex', cwd: '/work/repo', profile: null, sessionKey: 'conversation-1' }),
      getSession: (key: string) => key === 'conversation-1' ? { sessionKey: key, conversationId: key } : undefined
    } as unknown as EventSink
    const service = () => ({
      preview: async (conversationId: string, target: unknown) => {
        previews.push({ conversationId, target })
        return { revision: 1, target: { continuationKey: 'c1' }, missingItems: [] }
      },
      send: async (request: Record<string, unknown>) => {
        sends.push(request)
        void routeMessageStart(async () => ({ runId: 'run-2' }))(
          { providerId: 'codex', cwd: '/work/repo', prompt: 'queued' } as never,
          { managedConversation: { conversationId: 'conversation-1' } } as never)
        return { status: 'sent' }
      }
    }) as unknown as ConversationService
    const launched = await messageLaunch(sink, service)('ledger-1', {
      providerId: 'codex', cwd: '/work/repo', prompt: 'queued', permissionMode: 'full_access'
    } as never)
    expect(launched?.permissionMode).toBe('full_access')
    expect(previews).toMatchObject([{ conversationId: 'conversation-1', target: { permissionMode: 'full_access' } }])
    expect(sends).toMatchObject([{ permissionMode: 'full_access', prompt: 'queued' }])
  })
})
