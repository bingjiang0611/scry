import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readBoundNativeSession } from '../host-runtime/orchestration/provider-session-records'
import { cleanupTempDirs, tempDir } from './host-process.fixtures'
import { startTestDaemon } from './host-process.harness'
import { RESTART_BACKGROUND_NOTE, restartBackgroundNoteKey, storeRestartBackgroundNotes } from './restart-background-note'

afterEach(() => {
  vi.unstubAllEnvs()
  cleanupTempDirs()
})

async function start() {
  const inputsFile = join(tempDir(), 'provider-inputs.jsonl')
  writeFileSync(inputsFile, '')
  vi.stubEnv('SCRY_ELECTRON_SMOKE_INPUTS', inputsFile)
  const daemon = await startTestDaemon()
  const { sink, hooks } = daemon.host.orchestrationAuthority!
  const inputs = () => readFileSync(inputsFile, 'utf8').trim().split('\n').filter(Boolean)
    .map((line) => JSON.parse(line) as { prompt: string; outgoingPrompt: string; resume: string | null })
  async function settle(id: string) {
    await expect.poll(() => sink.getRun(id)?.lifecycle, { timeout: 10_000 }).toMatch(/^(settled|failed|cancelled)$/)
    expect(sink.getRun(id)?.lifecycle).toBe('settled')
  }
  async function send(prompt: string, resume?: string) {
    const reply = await daemon.request({
      op: 'submit', intentId: randomUUID(),
      detail: JSON.stringify({ providerId: 'codex', cwd: daemon.workspace, permissionMode: 'default', prompt, resume })
    })
    expect(reply.error).toBeUndefined()
    await settle(reply.runId)
    return sink.getRun(reply.runId)!
  }
  return { daemon, sink, hooks, inputs, send, settle }
}

describe('one-shot background note at the provider input', () => {
  it('does not let an automatic wake consume the next native user message’s note', async () => {
    const { daemon, sink, hooks, inputs, send } = await start()
    try {
      const source = await send('first native')
      const sessionKey = source.sessionKey!
      const resume = readBoundNativeSession(sink.handle.db, sessionKey)!.nativeSessionId
      const key = restartBackgroundNoteKey(sessionKey)
      const oldNote = { sessionKey, sourceRunId: source.runId, taskIds: ['unsafe-id'] }
      storeRestartBackgroundNotes(sink.handle.db, [oldNote])
      const note = sink.getMeta(key)
      expect(note).toBeTruthy()
      hooks.wakeBackground!({ runId: source.runId, reason: 'terminal', taskIds: ['other-task'] })
      await expect.poll(() => sink.handle.db.prepare(
        'SELECT lifecycle FROM orch_p_run WHERE parent_run_id = ?'
      ).pluck().get(source.runId), { timeout: 10_000 }).toBe('settled')
      expect(inputs()[1]?.outgoingPrompt).toContain('other-task')
      expect(inputs()[1]?.outgoingPrompt).not.toContain(RESTART_BACKGROUND_NOTE)
      expect(sink.getMeta(key)).toBe(note)
      const next = await send('native followup', resume)
      expect(sink.getTurnByRunId(next.runId)?.userTextPreview).toBe('native followup')
      expect(inputs()[2]).toMatchObject({
        prompt: 'native followup', outgoingPrompt: `${RESTART_BACKGROUND_NOTE}\n\nnative followup`
      })
      expect(inputs()[2]?.outgoingPrompt).not.toContain('unsafe-id')
      expect(inputs()[2]?.outgoingPrompt).not.toContain('取消')
      expect(inputs()[2]?.outgoingPrompt).toContain('结果未知')
      expect(sink.getMeta(key)).toBeUndefined()
      await send('unrelated turn', resume)
      expect(inputs()[3]?.outgoingPrompt).toBe('unrelated turn')
    } finally { await daemon.dispose() }
  }, 45_000)

  it('leaves a pending note alone for another session, a slash command and a refusal before native input', async () => {
    const { daemon, sink, inputs, send } = await start()
    try {
      const source = await send('first')
      const sessionKey = source.sessionKey!
      const resume = readBoundNativeSession(sink.handle.db, sessionKey)!.nativeSessionId
      const key = restartBackgroundNoteKey(sessionKey)
      const oldText = '（会话结束提示）外部任务编号 task-raw-42'
      sink.handle.db.prepare('INSERT INTO orch_meta (key, value) VALUES (?, ?)').run(key, oldText)
      await send('first')
      expect(inputs()[1]?.outgoingPrompt).toBe('first')
      await send('/status', resume)
      expect(inputs()[2]?.outgoingPrompt).toBe('/status')
      expect(sink.getMeta(key)).toBe(oldText)
      const refused = await daemon.request({
        op: 'submit', intentId: randomUUID(),
        detail: JSON.stringify({ providerId: 'codex', cwd: daemon.workspace, prompt: 'resume failure smoke', resume })
      })
      await expect.poll(() => sink.getRun(refused.runId)?.lifecycle, { timeout: 10_000 }).toBe('failed')
      expect(sink.getMeta(key)).toBe(oldText)
      await send('user text', resume)
      expect(inputs().at(-1)).toMatchObject({
        prompt: 'user text', outgoingPrompt: `${RESTART_BACKGROUND_NOTE}\n\nuser text`
      })
      expect(inputs().at(-1)?.outgoingPrompt).not.toContain('task-raw-42')
      expect(sink.getMeta(key)).toBeUndefined()
    } finally { await daemon.dispose() }
  }, 45_000)

  it('continues with the unchanged user input when a note cannot be read', async () => {
    const { daemon, sink, hooks, inputs, send } = await start()
    try {
      const source = await send('before')
      const sessionKey = source.sessionKey!
      const resume = readBoundNativeSession(sink.handle.db, sessionKey)!.nativeSessionId
      storeRestartBackgroundNotes(sink.handle.db, [{ sessionKey, sourceRunId: source.runId }])
      hooks.restartNoteForRun = () => { throw new Error('unavailable') }
      await send('unchanged', resume)
      expect(inputs().at(-1)?.outgoingPrompt).toBe('unchanged')
      expect(sink.getMeta(restartBackgroundNoteKey(sessionKey))).toBeTruthy()
    } finally { await daemon.dispose() }
  }, 45_000)

  it('never consumes a newer notice that arrived during launch', async () => {
    const { daemon, sink, hooks, inputs, send } = await start()
    try {
      const source = await send('before')
      const sessionKey = source.sessionKey!
      const resume = readBoundNativeSession(sink.handle.db, sessionKey)!.nativeSessionId
      const key = restartBackgroundNoteKey(sessionKey)
      storeRestartBackgroundNotes(sink.handle.db, [{ sessionKey, sourceRunId: source.runId }])
      const read = hooks.restartNoteForRun!
      hooks.restartNoteForRun = (id) => {
        const existing = read(id)
        sink.handle.db.prepare('UPDATE orch_meta SET value = ? WHERE key = ?').run('new notice', key)
        hooks.restartNoteForRun = read
        return existing
      }
      await send('in flight', resume)
      expect(inputs()[1]?.outgoingPrompt).toBe(`${RESTART_BACKGROUND_NOTE}\n\nin flight`)
      expect(sink.getMeta(key)).toBe('new notice')
      await send('next turn', resume)
      expect(inputs()[2]?.outgoingPrompt).toBe(`${RESTART_BACKGROUND_NOTE}\n\nnext turn`)
      expect(sink.getMeta(key)).toBeUndefined()
    } finally { await daemon.dispose() }
  }, 45_000)

  it('delivers one note on a managed send and preserves the user text and verified receipt', async () => {
    const { daemon, sink, inputs, settle } = await start()
    try {
      const created = await daemon.localOp('conversation', 'create', [daemon.workspace])
      const id = created.result.id as string
      const send = async (prompt: string) => {
        const preview = await daemon.localOp('conversation', 'preview', [id, { providerId: 'codex' }])
        const reply = await daemon.localOp('conversation', 'send', [{
          providerId: 'codex', conversationId: id, commandId: randomUUID(), prompt, selectedItems: [],
          expectedRevision: preview.result.revision, expectedContinuationKey: preview.result.target.continuationKey
        }])
        expect(reply.error).toBeUndefined()
        await settle(reply.result.runId)
        return reply.result.runId as string
      }
      const sourceRunId = await send('first managed')
      storeRestartBackgroundNotes(sink.handle.db, [{ sessionKey: id, sourceRunId }])
      const next = await send('managed followup')
      expect(inputs()[1]).toMatchObject({
        prompt: 'managed followup', outgoingPrompt: `${RESTART_BACKGROUND_NOTE}\n\nmanaged followup`
      })
      expect(sink.getMeta(restartBackgroundNoteKey(id))).toBeUndefined()
      expect(sink.getTurnByRunId(next)?.userTextPreview).toBe('managed followup')
      const page = await daemon.localOp('conversation', 'read', [id])
      expect(page.result.turns[1].delivery.status).toBe('accepted')
      expect(JSON.stringify(page.result.turns[1])).not.toContain(RESTART_BACKGROUND_NOTE)
      await send('managed again')
      expect(inputs()[2]?.outgoingPrompt).toBe('managed again')
    } finally { await daemon.dispose() }
  }, 45_000)
})
