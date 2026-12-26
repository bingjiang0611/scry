import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { ProviderRegistry } from '../main/providers/registry'
import { cleanupTempDirs } from './host-process.fixtures'
import { startTestDaemon } from './host-process.harness'

afterEach(() => {
  vi.restoreAllMocks()
  cleanupTempDirs()
})

it('edits only the prompt of an admitted desktop queue entry and dispatches its original target once', async () => {
  const calls = vi.spyOn(ProviderRegistry.prototype, 'run')
  const daemon = await startTestDaemon()
  try {
    const created = await daemon.localOp('conversation', 'create', [daemon.workspace])
    const conversationId = created.result.id as string
    const preview = await daemon.localOp('conversation', 'preview', [conversationId, { providerId: 'codex' }])
    const first = await daemon.localOp('conversation', 'send', [{
      providerId: 'codex', conversationId, expectedRevision: preview.result.revision,
      expectedContinuationKey: preview.result.target.continuationKey, commandId: randomUUID(),
      prompt: 'llm performance smoke', selectedItems: []
    }])
    expect(first.error).toBeUndefined()
    const live = first.result.runId as string
    const sink = daemon.host.orchestrationAuthority!.sink
    const questionId = `${live}:performance`
    await expect.poll(() => sink.getInteraction(live, questionId)?.state, { timeout: 15_000 }).toBe('open')

    const text = Buffer.from('queue file contents')
    const route = {
      providerId: 'codex', cwd: daemon.workspace,
      modelId: 'smoke-model', effort: 'medium', permissionMode: 'auto_review',
      expectedExternalSessionId: conversationId, queueBehindRunId: live, prompt: 'before editing',
      attachments: [{ kind: 'text', name: 'proof.txt', mimeType: 'text/plain', size: text.length, dataBase64: text.toString('base64') }]
    }
    const queued = await daemon.request({ op: 'submit', intentId: randomUUID(), mode: 'queue', detail: JSON.stringify(route) })
    expect(queued.error).toBeUndefined()
    const runId = queued.runId as string
    const read = async () => (await daemon.localOp('hostQueue', 'hostQueue', [{
      sessionId: conversationId, providerId: 'codex', cwd: daemon.workspace
    }])).result
    const admitted = sink.getRun(runId)!
    expect(admitted.lifecycle).toBe('queued')
    const receipt = sink.getReceipt(admitted.intentCommandId!, admitted.ownerActor)
    expect(receipt?.status).toBe('accepted')
    const before = await read()
    expect(before).toMatchObject({ entries: [{ runId, promptText: route.prompt, attachmentCount: 1 }] })
    const pending = () => sink.handle.db.prepare(
      "SELECT payload FROM orch_outbox WHERE run_id = ? AND kind = 'provider.run.start' AND state = 'pending'"
    ).get(runId)
    const original = pending()
    expect(original).toBeDefined()
    for (const prompt of ['/tmp/a.txt 有什么问题？', '  \n/help']) {
      const denied = await daemon.localOp('hostQueue', 'editQueuedRun', [{ runId, prompt }])
      expect(denied.result).toEqual({ ok: false, reason: '统一对话仅支持普通文本，不支持 slash 命令' })
      expect(await read()).toEqual(before)
      expect(pending()).toEqual(original)
      expect(sink.getRun(runId)).toEqual(admitted)
      expect(sink.getReceipt(admitted.intentCommandId!, admitted.ownerActor)).toEqual(receipt)
    }
    const prompt = '请检查 /tmp/a.txt 有什么问题？'
    const edited = await daemon.localOp('hostQueue', 'editQueuedRun', [{ runId, prompt }])
    expect(edited.result).toEqual({ ok: true })
    expect(await read()).toMatchObject({ entries: [{ runId, promptText: prompt, attachmentCount: 1 }] })
    expect(sink.getReceipt(admitted.intentCommandId!, admitted.ownerActor)).toEqual(receipt)
    expect(calls.mock.calls).toHaveLength(1)

    const reply = await daemon.request({
      op: 'answerQuestion', runId: live, answerId: randomUUID(),
      response: { runId: live, questionId, behavior: 'answered', answers: { 'Keep this isolated run open?': 'Continue' } }
    })
    expect(reply.error).toBeUndefined()
    await expect.poll(() => sink.getRun(runId)?.lifecycle, { timeout: 30_000 }).toMatch(/settled|failed|cancelled|interrupted/)
    expect(sink.getRun(runId)?.lifecycle).toBe('settled')
    expect(calls.mock.calls).toHaveLength(2)
    const [provider, sent] = calls.mock.calls[1]
    expect(provider).toBe('codex')
    expect(sent.cwd).toBe(daemon.workspace)
    expect(sent.agentProfileId).toBeUndefined()
    expect(sent.model?.id).toBe(route.modelId)
    expect(sent.effort).toBe(route.effort)
    expect(sent.permissionMode).toBe(route.permissionMode)
    expect(sent.prompt).toBe(`${prompt}\n\n<scry_attached_file name="proof.txt" mime="text/plain">\nqueue file contents\n</scry_attached_file>`)
    expect((await read()).entries).toEqual([])
  } finally {
    await daemon.dispose()
  }
}, 60_000)
