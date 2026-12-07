import 'reflect-metadata'
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanupTempDirs, localSubscription, tempDir } from './host-process.fixtures'
import { startTestDaemon } from './host-process.harness'
import { createAppSessionStore } from '../main/app-store'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { findNativeSession, scopedNativeSessionKey } from '../host-runtime/orchestration/native-session-lookup'

afterEach(cleanupTempDirs)


describe('daemon session lifecycle', () => {
  it('renames, pins, archives, lists and deletes sessions the App owns', async () => {
    const daemon = await startTestDaemon()
    try {
      const store = createAppSessionStore(daemon.userDataDir)
      for (const id of ['native-a', 'native-b']) {
        store.record({ providerId: 'codex', runtimeProvider: 'codex_cli', externalSessionId: id, cwd: daemon.workspace, prompt: `prompt ${id}` })
        if (id === 'native-a') continue
        const payload = {
          sessionKey: scopedNativeSessionKey({ sessionId: id, provider: 'codex', profile: null, cwd: daemon.workspace }),
          provider: 'codex', profile: null, cwd: daemon.workspace,
          catalog: { nativeSessionId: id, projectCwd: daemon.workspace, preview: `prompt ${id}`, runtimeProvider: 'codex_cli' as const }
        }
        expect(daemon.host.orchestrationAuthority!.sink.execute({
          type: 'session.discover', commandId: `discover:${id}`, actor: 'system', scope: 'system', at: Date.now(),
          payload, payloadSha256: sha256Hex(canonicalJson(payload))
        }).kind).toBe('accepted')
      }
      const ref = (externalSessionId: string) => ({ providerId: 'codex', cwd: daemon.workspace, externalSessionId })
      const sessions = () => createAppSessionStore(daemon.userDataDir).load()

      expect((await daemon.localOp('sessionLifecycle', 'renameSession', [ref('native-a'), 'From the App'])).result).toBe(true)
      expect((await daemon.localOp('sessionLifecycle', 'setSessionPinned', [ref('native-a'), true])).result).toBe(true)
      expect(sessions().find((session) => session.externalSessionId === 'native-a')).toMatchObject({ title: 'From the App' })
      expect(sessions().find((session) => session.externalSessionId === 'native-a')?.pinnedAt).toBeTypeOf('number')
      expect(findNativeSession(daemon.host.orchestrationAuthority!.sink, {
        sessionId: 'native-a', provider: 'codex', profile: null, cwd: daemon.workspace
      })?.pinnedAt).toBeTypeOf('number')
      expect((await daemon.localOp('sessionLifecycle', 'setSessionPinned', [ref('native-a'), 'yes'])).error).toBe('无效的置顶请求')

      expect((await daemon.localOp('sessionLifecycle', 'setSessionArchived', [ref('native-a'), true])).result).toBe(true)
      const projected = findNativeSession(daemon.host.orchestrationAuthority!.sink, {
        sessionId: 'native-a', provider: 'codex', profile: null, cwd: daemon.workspace
      })
      expect(projected).toMatchObject({ title: 'From the App', pinnedAt: null })
      expect(projected?.archivedAt).toBeTypeOf('number')
      expect(sessions().find((session) => session.externalSessionId === 'native-a')?.pinnedAt).toBeUndefined()
      expect(daemon.host.orchestrationAuthority!.sink.listEvents().map((event) => event.type)).toEqual(expect.arrayContaining([
        'session.discovered', 'session.renamed', 'session.pinned', 'session.archived'
      ]))
      const archived = (await daemon.localOp('sessionStore', 'listArchivedSessions', [])).result as Array<{ sessions: unknown[] }>
      expect(archived.flatMap((project) => project.sessions)).toHaveLength(1)

      expect((await daemon.localOp('sessionPurge', 'deleteArchivedSessions', [])).error).toBe('已存档会话删除未经确认')
      expect((await daemon.localOp('sessionPurge', 'deleteArchivedSessions', [2])).result).toMatchObject({ ok: false, reason: 'catalog_changed', deleted: 0 })
      expect(sessions().some((session) => session.externalSessionId === 'native-a')).toBe(true)
      const beforePurge = await daemon.request(localSubscription())
      expect((await daemon.localOp('sessionPurge', 'deleteArchivedSessions', [1])).result).toMatchObject({ ok: true, deleted: 1 })
      const purgeNotices = await daemon.request(localSubscription(beforePurge.subscribe))
      const progress = (purgeNotices.subscribe.hints as Array<{ kind: string; channel?: string; payload?: unknown }>)
        .filter((item) => item.kind === 'window' && item.channel === 'agent:deleteArchivedProgress').map((item) => item.payload)
      expect(progress).toEqual([{ done: 0, total: 1, failed: 0 }, { done: 1, total: 1, failed: 0 }])
      expect(sessions().some((session) => session.externalSessionId === 'native-a')).toBe(false)

      const handshake = await daemon.request(localSubscription())
      const deleted = await daemon.localOp('sessionLifecycle', 'deleteSession', [ref('native-b')])
      expect(deleted.error).toBeUndefined()
      expect(deleted.result).toMatchObject({ ok: true })
      expect(sessions()).toHaveLength(0)
      const notices = await daemon.request(localSubscription(handshake.subscribe))
      expect(notices.subscribe.hints).toContainEqual({ kind: 'data', event: expect.objectContaining({ kind: 'session_deleted' }) })
    } finally {
      await daemon.dispose()
    }
  }, 30_000)

  it('forks through the daemon, which checks the archived boundary before the Provider is asked', async () => {
    const calls = join(tempDir(), 'calls.jsonl')
    const saved = process.env.SCRY_ELECTRON_SMOKE_CALLS
    process.env.SCRY_ELECTRON_SMOKE_CALLS = calls
    const daemon = await startTestDaemon()
    try {
      const request = (cwd: string) => ({
        providerId: 'codex', cwd, sourceSessionId: 'native-a', sourceRunId: 'run-1',
        sourceProviderTurnId: 'turn-1', sourceForkTurnId: 'turn-1'
      })
      const outside = await daemon.localOp('sessionLifecycle', 'forkSession', [request(join(daemon.root, 'not-a-project'))])
      expect(outside.error).toBeTruthy()
      expect(outside.error).not.toBe('unsupported_op')
      const noArchive = await daemon.localOp('sessionLifecycle', 'forkSession', [request(daemon.workspace)])
      expect(noArchive.error).toBe('找不到可分支的已结束轮次')
      expect(existsSync(calls) && readFileSync(calls, 'utf8').includes('"fork"')).toBe(false)
    } finally {
      await daemon.dispose()
      if (saved === undefined) delete process.env.SCRY_ELECTRON_SMOKE_CALLS
      else process.env.SCRY_ELECTRON_SMOKE_CALLS = saved
    }
  }, 30_000)

  it('deletes a unified conversation the renderer previewed and confirmed', async () => {
    const daemon = await startTestDaemon()
    try {
      const created = (await daemon.localOp('conversation', 'create', [daemon.workspace])).result as { id: string; revision: number }
      const archived = await daemon.localOp('conversation', 'update', [created.id, created.revision, { kind: 'archive', archived: true }])
      expect(archived.error).toBeUndefined()
      const previewed = await daemon.localOp('conversation', 'previewDeletion', [created.id])
      expect(previewed.error).toBeUndefined()
      const preview = previewed.result as { fingerprint: string }
      expect((await daemon.localOp('conversation', 'delete', [created.id, 'f'.repeat(64)])).error).toBe('删除范围已变化，请重新预览；本次请求未执行清理')
      const deleted = await daemon.localOp('conversation', 'delete', [created.id, preview.fingerprint])
      expect(deleted.error).toBeUndefined()
      expect(deleted.result).toMatchObject({ ok: true })
      const listed = (await daemon.localOp('conversation', 'list', [daemon.workspace])).result as Array<{ id: string }>
      expect(listed.map((conversation) => conversation.id)).not.toContain(created.id)
    } finally {
      await daemon.dispose()
    }
  }, 30_000)
})
