import 'reflect-metadata'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanupTempDirs } from './host-process.fixtures'
import { startTestDaemon } from './host-process.harness'
import { readBoundNativeSession } from '../host-runtime/orchestration/provider-session-records'
import { lookupBoundSessionKey } from '../host-runtime/orchestration/native-session-bindings'
import { createCatalogScanWork } from './orchestration-catalog-scan'
import { upsertTraceArchiveTurn } from '../main/transcript-archive'
import { discoverTraceArchiveSessionsAsync } from '../main/transcript-archive-catalog'

afterEach(cleanupTempDirs)

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function inputsFile(): string {
  const root = mkdtempSync(join(tmpdir(), 'scry-fallback-inputs-'))
  roots.push(root)
  return join(root, 'inputs.jsonl')
}

interface RecordedRun {
  prompt: string
  resume: string | null
  historicalContext: { text: string } | null
  outgoingPrompt: string
}

/**
 * The seam W28-A and W28-B own together: a conversation whose native session is gone must reopen in
 * a new session (C4) without forking the conversation row or the handoff cursor (A), and the new
 * session must be the only live binding afterwards.
 *
 * It goes through the real entry (daemon host process, `conversation send`) with the smoke fixture as
 * the Provider, so the fallback is decided from a real not-sent receipt rather than a stub error.
 */
describe('C4 resume fallback on the daemon entry', () => {
  it('reopens in a new session, injects the history once and moves one cursor row', async () => {
    const inputs = inputsFile()
    process.env.SCRY_ELECTRON_SMOKE_INPUTS = inputs
    const daemon = await startTestDaemon()
    try {
      const sink = daemon.host.orchestrationAuthority!.sink
      const db = sink.handle.db
      const created = await daemon.localOp('conversation', 'create', [daemon.workspace])
      expect(created.error).toBeUndefined()
      const conversationId = created.result.id as string

      const send = async (commandId: string, prompt: string): Promise<string> => {
        const target = await daemon.localOp('conversation', 'preview', [conversationId, { providerId: 'codex' }])
        expect(target.error).toBeUndefined()
        const sent = await daemon.localOp('conversation', 'send', [{
          providerId: 'codex',
          conversationId,
          expectedRevision: target.result.revision,
          expectedContinuationKey: target.result.target.continuationKey,
          commandId,
          prompt,
          selectedItems: []
        }])
        expect(sent.error).toBeUndefined()
        return sent.result.runId as string
      }

      const firstRun = await send('w28b-fallback-1', 'first turn')
      await expect.poll(() => sink.getRun(firstRun)?.lifecycle, { timeout: 30_000 }).toBe('settled')
      const firstNative = readBoundNativeSession(db, conversationId)?.nativeSessionId
      expect(firstNative).toBeTruthy()

      const secondRun = await send('w28b-fallback-2', 'resume failure smoke')
      const terminal = ['settled', 'failed'] as const
      await expect.poll(() => terminal.includes(sink.getRun(secondRun)?.lifecycle as never), { timeout: 30_000 }).toBe(true)

      // C4: the retry starts once the failed turn is settled, so the rebound session is waited for
      // rather than assumed. A fresh session is what the fallback is, not a detail of it.
      await expect.poll(() => readBoundNativeSession(db, conversationId)?.nativeSessionId !== firstNative,
        { timeout: 30_000 }).toBe(true)

      // W28-A: reopening must not fork the conversation. One session row, and the binding follows
      // the live native session instead of staying on the one that could not be resumed.
      expect(db.prepare('SELECT COUNT(*) FROM orch_p_session WHERE conversation_id = ?').pluck()
        .get(conversationId)).toBe(1)
      const rebound = readBoundNativeSession(db, conversationId)
      expect(rebound?.provider).toBe('codex')
      expect(rebound?.nativeSessionId).toBeTruthy()
      expect(rebound?.nativeSessionId).not.toBe(firstNative)
      // The old identity stays bound to this conversation, so a scan of its transcript cannot
      // publish it as a second conversation and a delete can tombstone it.
      expect(db.prepare('SELECT COUNT(*) FROM orch_binding WHERE native_id = ?').pluck().get(firstNative)).toBe(1)
      expect(db.prepare('SELECT COUNT(*) FROM orch_binding WHERE session_key = ? AND is_current = 1')
        .pluck().get(conversationId)).toBe(1)

      // The cursor belongs to the live session. Waiting for it is also how this test knows the
      // retried turn settled instead of merely being dispatched.
      type Cursor = { native_session_id: string; synced_through_ordinal: number }
      const readCursors = () => db.prepare('SELECT native_session_id, synced_through_ordinal FROM orch_handoff_cursor')
        .all() as Cursor[]
      await expect.poll(() => readCursors().some((row) => row.native_session_id === rebound!.nativeSessionId),
        { timeout: 30_000 }).toBe(true)
      const cursors = readCursors()
      expect(cursors).toHaveLength(1)
      expect(cursors[0].synced_through_ordinal).toBeGreaterThanOrEqual(1)

      // The Provider saw the failure on the old session, then one retry with the history handed over.
      const runs = readFileSync(inputs, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as RecordedRun)
      const refused = runs.filter((run) => run.prompt === 'resume failure smoke' && run.resume !== null)
      expect(refused).toHaveLength(1)
      expect(refused[0].resume).toBe(firstNative)
      const retried = runs.filter((run) => run.prompt === 'resume failure smoke' && run.resume === null)
      expect(retried).toHaveLength(1)
      expect(retried[0].historicalContext?.text ?? '').toContain('first turn')
      expect(retried[0].outgoingPrompt).toContain('first turn')
    } finally {
      delete process.env.SCRY_ELECTRON_SMOKE_INPUTS
      await daemon.dispose()
    }
  }, 120_000)
  it('keeps the old native session owned by the same conversation', async () => {
    const inputs = inputsFile()
    process.env.SCRY_ELECTRON_SMOKE_INPUTS = inputs
    const daemon = await startTestDaemon()
    try {
      const sink = daemon.host.orchestrationAuthority!.sink
      const db = sink.handle.db
      const cwd = daemon.workspace
      const created = await daemon.localOp('conversation', 'create', [cwd])
      expect(created.error).toBeUndefined()
      const conversationId = created.result.id as string
      const send = async (commandId: string, prompt: string): Promise<string> => {
        const target = await daemon.localOp('conversation', 'preview', [conversationId, { providerId: 'codex' }])
        const sent = await daemon.localOp('conversation', 'send', [{
          providerId: 'codex', conversationId, expectedRevision: target.result.revision,
          expectedContinuationKey: target.result.target.continuationKey, commandId, prompt, selectedItems: []
        }])
        expect(sent.error).toBeUndefined()
        return sent.result.runId as string
      }
      const firstRun = await send('w28b-owner-1', 'first turn')
      await expect.poll(() => sink.getRun(firstRun)?.lifecycle, { timeout: 30_000 }).toBe('settled')
      const firstNative = readBoundNativeSession(db, conversationId)?.nativeSessionId
      expect(firstNative).toBeTruthy()
      await send('w28b-owner-2', 'resume failure smoke')
      await expect.poll(() => readBoundNativeSession(db, conversationId)?.nativeSessionId !== firstNative,
        { timeout: 30_000 }).toBe(true)
      const live = readBoundNativeSession(db, conversationId)?.nativeSessionId
      expect(live).toBeTruthy()

      // The transcript of the session that could not be resumed is still on disk, and the App scans it.
      expect(upsertTraceArchiveTurn({
        userDataDir: daemon.userDataDir, cwd, sessionId: firstNative!, providerId: 'codex',
        turn: { runId: 'w28b-owner-1', userText: 'first turn', items: [], done: true, status: 'completed' }
      })).toBe(true)
      const scan = createCatalogScanWork({
        sink, userDataDir: daemon.userDataDir, homeDir: cwd,
        workspaces: () => [cwd], isActive: () => false, log: () => {}
      })
      await scan.scanCatalog()

      // The scan's discovery really returns the old transcript; without this the checks below could
      // pass because discovery found nothing at all. An existing conversation publishes no event,
      // so the discovery result is what proves the chain.
      const discovered = await discoverTraceArchiveSessionsAsync(daemon.userDataDir)
      expect(discovered.some((row) => row.sessionId === firstNative)).toBe(true)

      // One conversation, and the old identity still answers with its own key.
      const listed = await daemon.localOp('conversation', 'list', [cwd])
      expect(listed.result.map((row: { id: string }) => row.id)).toEqual([conversationId])
      expect(lookupBoundSessionKey(sink, { sessionId: firstNative!, provider: 'codex', profile: null, cwd }))
        .toBe(conversationId)
      expect(db.prepare('SELECT COUNT(*) FROM orch_p_session WHERE session_key LIKE ? AND cwd = ?')
        .pluck().get('native:%', cwd)).toBe(0)

      // The delete gate refuses a conversation whose runs have not all settled, so wait for that.
      await expect.poll(() => db.prepare(
        "SELECT COUNT(*) FROM orch_p_run WHERE lifecycle NOT IN ('settled', 'failed', 'cancelled', 'interrupted')"
      ).pluck().get(), { timeout: 30_000 }).toBe(0)

      // Deleting the conversation tombstones both native identities, and a scan cannot revive either.
      // A unified conversation is archived first, which is the same gate the App goes through.
      const rows = await daemon.localOp('conversation', 'list', [cwd])
      const revision = (rows.result as { id: string; revision: number }[])
        .find((row) => row.id === conversationId)!.revision
      const archived = await daemon.localOp('conversation', 'update',
        [conversationId, revision, { kind: 'archive', archived: true }])
      expect(archived.error).toBeUndefined()
      const preview = await daemon.localOp('conversation', 'previewDeletion', [conversationId])
      expect(preview.error).toBeUndefined()
      const deleted = await daemon.localOp('conversation', 'delete', [conversationId, preview.result.fingerprint])
      expect(deleted.error).toBeUndefined()
      expect(db.prepare('SELECT COUNT(*) FROM orch_binding WHERE session_key = ? AND deleted_at IS NOT NULL')
        .pluck().get(conversationId)).toBe(2)
      await scan.scanCatalog()
      expect(db.prepare('SELECT COUNT(*) FROM orch_p_session WHERE session_key LIKE ? AND cwd = ?')
        .pluck().get('native:%', cwd)).toBe(0)
      expect(db.prepare('SELECT COUNT(*) FROM orch_binding WHERE session_key = ? AND deleted_at IS NULL')
        .pluck().get(conversationId)).toBe(0)
    } finally {
      delete process.env.SCRY_ELECTRON_SMOKE_INPUTS
      await daemon.dispose()
    }
  }, 120_000)
})
