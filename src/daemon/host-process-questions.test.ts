import 'reflect-metadata'
import { afterEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { cleanupTempDirs } from './host-process.fixtures'
import { startTestDaemon } from './host-process.harness'
import { DaemonRunTransport } from '../main/daemon-run-transport'
import { DaemonRunRuntime } from '../main/daemon-run-runtime'
import { startDaemonRunEvents } from '../main/daemon-run-events'
import { createDaemonRunSurface } from '../main/bootstrap/daemon-run-surface'
import type { AgentQuestionRequest } from '../shared/runtime'
import { RunTraceRouter } from '../main/run-trace-router'
import type { ConversationPage, ConversationSendRequest, ConversationSendResult } from '../shared/conversation-api'

afterEach(cleanupTempDirs)


type Sent = { channel: string; payload: unknown }

async function until<T>(read: () => T | undefined, timeoutMs: number): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value !== undefined || Date.now() >= deadline) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

describe('daemon run questions', () => {
  it('reopens a managed conversation with a large image and answers its pending question', async () => {
    const daemon = await startTestDaemon()
    const attention: unknown[] = []
    const transport = new DaemonRunTransport(request => daemon.request(request))
    const router = new RunTraceRouter({
      runs: { get: () => undefined }, canSend: () => true, send: () => undefined, boundedLiveRun: run => run
    })
    const runtime = new DaemonRunRuntime({ transport, runTraces: router, send: (channel, payload) => {
      if (channel === 'agent:questionAttention') attention.push(payload)
    } })
    router.attachRuns({ get: runId => {
      const state = runtime.runView(runId)
      return state ? { state } : undefined
    } })
    const events = startDaemonRunEvents({ transport, runtime, send: () => undefined, waitMs: 500 })
    const local = (method: string, args: unknown[], read: boolean) => transport.localOp({ op: 'conversation', method, args, read })
    try {
      const { id } = await local('create', [daemon.workspace], false) as { id: string }
      const preview = await local('preview', [id, { providerId: 'codex' }], true) as { revision: number; target: { continuationKey: string } }
      const bytes = Buffer.alloc(1_500_000, 0x61)
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes)
      const request: ConversationSendRequest = {
        conversationId: id, providerId: 'codex', commandId: randomUUID(), prompt: 'side chat ask with-image',
        expectedRevision: preview.revision, expectedContinuationKey: preview.target.continuationKey,
        selectedItems: [], attachments: [{ kind: 'image', mimeType: 'image/png', name: 'shot.png', size: bytes.length, dataBase64: bytes.toString('base64') }]
      }
      const sent = await local('send', [request], false) as ConversationSendResult
      if (sent.status !== 'accepted') throw new Error(`unexpected send result: ${sent.status}`)
      const { runId } = sent
      await expect.poll(() => attention, { timeout: 10_000 }).toContainEqual({ runId, pendingCount: 1, inputCount: 0, permissionCount: 1 })
      const read = () => local('read', [id], true) as Promise<ConversationPage>
      expect((await read()).summary.activeRunId).toBe(runId)
      await expect.poll(() => runtime.runView(runId)?.attachments?.[0]?.size, { timeout: 10_000 }).toBe(bytes.length)
      const reopened = router.subscribe({ runId, subscriptionId: 'late-conversation-view' })
      if (reopened.status !== 'subscribed') throw new Error(`could not open live run: ${reopened.status}`)
      expect(reopened.run.attachments?.[0]?.dataBase64).toBe(bytes.toString('base64'))
      const question = reopened.run.pendingQuestions?.[0]
      expect(question).toMatchObject({ runId, questionKind: 'permission' })
      if (!question) throw new Error('missing question in reopened conversation')
      await expect(runtime.answerQuestion({ runId, questionId: question.questionId, behavior: 'answered',
        answers: { [question.questions[0]!.question]: 'Allow once' } })).resolves.toBe(true)
      await expect.poll(async () => (await read()).turns.at(-1)?.history?.items.some(item =>
        item.intervention?.resolution === 'answered'), { timeout: 10_000 }).toBe(true)
      expect((await read()).turns.at(-1)?.delivery).toMatchObject({ status: 'accepted', outcome: 'completed' })
      await expect.poll(() => runtime.runView(runId)?.done, { timeout: 10_000 }).toBe(true)
      router.unsubscribe('late-conversation-view')
      expect(router.subscribe({ runId, subscriptionId: 'late-conversation-settled' })).toMatchObject({
        status: 'subscribed', run: { done: true, pendingQuestions: [] }
      })
    } finally {
      events.dispose()
      runtime.dispose()
      await daemon.dispose()
    }
  }, 30_000)
  it('opens and closes a question of the run just started under the id start returned', async () => {
    const daemon = await startTestDaemon()
    const sent: Sent[] = []
    const subscription: Array<{ kind: 'open' | 'closed'; runId: string; questionId: string }> = []
    const requests: Array<Record<string, unknown>> = []
    const transport = new DaemonRunTransport((request) => {
      requests.push(request)
      return daemon.request(request)
    })
    const runtime = new DaemonRunRuntime({
      transport,
      send: (channel, payload) => sent.push({ channel, payload }),
      runTraces: {
        route: () => undefined,
        settle: () => undefined,
        publishQuestion: (request) => subscription.push({ kind: 'open', runId: request.runId, questionId: request.questionId }),
        publishQuestionClosed: (runId, questionId) => subscription.push({ kind: 'closed', runId, questionId })
      }
    })
    const events = startDaemonRunEvents({ transport, runtime, send: () => undefined, waitMs: 500 })
    const surface = createDaemonRunSurface({ transport, runtime, currentCwd: () => daemon.workspace })
    const opened = () => sent.filter((entry) => entry.channel === 'agent:userQuestion')
    const closed = () => sent.filter((entry) => entry.channel === 'agent:userQuestionClosed')
    try {
      const result = await surface.start({
        prompt: `side chat ask s0q-${randomUUID().slice(0, 8)}`, providerId: 'codex', cwd: daemon.workspace, commandId: randomUUID()
      })
      const question = await until(() => opened()[0]?.payload as AgentQuestionRequest | undefined, 10_000)
      expect(question).toBeDefined()
      if (!question) return
      expect(question.runId).toBe(result.runId)
      expect(opened()).toHaveLength(1)
      const attention = sent.find(entry => entry.channel === 'agent:questionAttention')
      expect(attention?.payload).toMatchObject({ runId: result.runId, pendingCount: 1, permissionCount: 1, inputCount: 0 })
      expect(sent.indexOf(attention!)).toBeLessThan(sent.indexOf(opened()[0]!))
      expect(subscription.filter((entry) => entry.kind === 'open')).toEqual([{ kind: 'open', runId: result.runId, questionId: question.questionId }])

      await expect(surface.answerQuestion({
        runId: question.runId, questionId: question.questionId, behavior: 'answered',
        answers: { [question.questions[0]!.question]: 'Allow once' }
      })).resolves.toBe(true)
      expect(await until(() => closed()[0], 10_000)).toBeDefined()
      expect(closed().map((entry) => entry.payload)).toEqual([{ runId: result.runId, questionId: question.questionId }])
      expect(subscription.filter((entry) => entry.kind === 'closed')).toEqual([{ kind: 'closed', runId: result.runId, questionId: question.questionId }])
      expect(await until(() => runtime.runView(result.runId)?.done === true ? true : undefined, 10_000)).toBe(true)
      expect(runtime.runView(result.runId)?.error ?? null).toBeNull()
      expect(requests.some(request => request.op === 'subscribe')).toBe(true)
      expect(requests.filter(request => ['questions', 'runState', 'watch'].includes(String(request.op)) ||
        request.method === 'pendingQuestions' || request.method === 'probeLifecycle')).toEqual([])
    } finally {
      events.dispose()
      runtime.dispose()
      await daemon.dispose()
    }
  }, 60_000)
})
