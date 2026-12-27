import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProjectChatSnapshot } from '../shared/project-chat'
import { cleanupTempDirs, localSubscription } from './host-process.fixtures'
import { pairTestOwner, startTestDaemon, type TestDaemon } from './host-process.harness'

afterEach(() => {
  vi.unstubAllEnvs()
  cleanupTempDirs()
})

function open(daemon: TestDaemon, cwd = daemon.workspace) {
  return daemon.localOp('conversation', 'projectChat', [{ cwd }])
}

describe('project conversation through the daemon', () => {
  it('sends once from a paired device, continues on desktop, and returns one history without coordinator instructions', async () => {
    const daemon = await startTestDaemon()
    try {
      const peer = await pairTestOwner(daemon)
      const cwd = daemon.workspace
      const inputs = join(daemon.root, 'project-inputs')
      vi.stubEnv('SCRY_ELECTRON_SMOKE_INPUTS', inputs)
      const { rootId, historyRevision } = (await peer({ op: 'projectChat', cwd })).projectChat as ProjectChatSnapshot
      expect(historyRevision).toBe(0)
      const projectChat = { rootId, conversationId: rootId }
      const target = { providerId: 'codex', permissionMode: 'default' }
      const prompt = 'side chat report from-phone'
      const request = {
        op: 'projectSubmit', intentId: randomUUID(),
        detail: JSON.stringify({ cwd, ...target, prompt, projectChat })
      }
      const first = await peer(request)
      expect(first).toMatchObject({ status: 'recorded', runId: expect.any(String) })
      expect(await peer(request)).toMatchObject({ status: 'duplicate', runId: first.runId })
      const sink = daemon.host.orchestrationAuthority!.sink
      await expect.poll(() => sink.getRun(first.runId)?.lifecycle, { timeout: 15_000 }).toBe('settled')
      expect(sink.getRun(first.runId)?.sessionKey).toBe(rootId)
      const status = (await open(daemon)).result
      expect(status).toMatchObject({ rootId, providerId: 'codex', tasks: [] })
      expect(status.historyRevision).toBeGreaterThan(0)
      const preview = (await daemon.localOp('conversation', 'preview', [rootId, target])).result
      const next = await daemon.localOp('conversation', 'send', [{
        ...target, conversationId: rootId, commandId: randomUUID(), prompt: 'side chat report from-desktop',
        expectedRevision: preview.revision, expectedContinuationKey: preview.target.continuationKey, selectedItems: []
      }])
      expect(next.result).toMatchObject({ status: 'accepted' })
      await expect.poll(() => sink.getSession(rootId)?.activeRunId, { timeout: 15_000 }).toBeNull()
      const history = await peer({ op: 'projectHistory', cwd, ...projectChat })
      const after = (await peer({ op: 'projectChat', cwd, rootId })).projectChat
      expect(after.historyRevision).toBeGreaterThan(status.historyRevision)
      expect(after.activeRunId).toBeUndefined()
      expect(history.page).toMatchObject({
        totalTurns: 2, hasOlder: false,
        turns: [
          { userText: prompt, items: [{ kind: 'output', text: 'codex side chat reply: from-phone' }] },
          { userText: 'side chat report from-desktop', items: [{ kind: 'output', text: 'codex side chat reply: from-desktop' }] }
        ]
      })
      const requests = readFileSync(inputs, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      expect(requests).toHaveLength(2)
      expect(requests[0].resume).toBeNull()
      expect(requests[1].resume).toBe(requests[0].sessionId)
      expect(requests[1].resume).not.toBe(rootId)
      for (const item of requests) expect(item.outgoingPrompt).toContain('scry_session_delegate')
      expect(JSON.stringify(history)).not.toContain('scry_session_delegate')
    } finally {
      await daemon.dispose()
    }
  }, 45_000)

  it('selects one durable root, separate from ordinary drafts, without starting work', async () => {
    let daemon = await startTestDaemon()
    try {
      const cwd = daemon.workspace
      const draft = (await daemon.localOp('conversation', 'create', [cwd])).result
      const [one, two] = await Promise.all([open(daemon), open(daemon)])
      expect(one.error).toBeUndefined()
      expect(one.result).toMatchObject({ cwd, tasks: [], hasMore: false })
      const { rootId } = one.result as ProjectChatSnapshot
      expect(rootId).not.toEqual(draft.id)
      expect(two.result.rootId).toBe(rootId)
      expect((await daemon.localOp('conversation', 'read', [rootId])).result.summary)
        .toMatchObject({ projectMain: true, turnCount: 0 })
      const { snapshot } = (await daemon.request(localSubscription())).subscribe
      expect(snapshot.activeRuns.rows).toEqual([])
      expect(snapshot.sessions.rows.find((row: { sessionKey: string }) => row.sessionKey === rootId))
        .toMatchObject({ conversationId: rootId, projectMain: true })
      await daemon.dispose()
      daemon = await startTestDaemon({ root: daemon.root, device: daemon.device })
      expect((await open(daemon)).result.rootId).toBe(rootId)
      expect((await daemon.localOp('conversation', 'read', [draft.id])).result.summary.id).toBe(draft.id)
    } finally {
      await daemon.dispose()
    }
  })

  it('shares the root with a paired owner and refuses unrelated history, removed roots and stale destinations', async () => {
    const daemon = await startTestDaemon()
    try {
      const peer = await pairTestOwner(daemon)
      const cwd = daemon.workspace
      const nested = join(cwd, 'nested')
      mkdirSync(nested)
      const main = { op: 'projectChat', cwd }
      const [local, remote] = await Promise.all([open(daemon), peer(main)])
      expect(remote.error).toBeUndefined()
      expect(remote.projectChat).toEqual(local.result)
      const { rootId } = remote.projectChat as ProjectChatSnapshot
      const history = { op: 'projectHistory', cwd, rootId, conversationId: rootId }
      expect((await daemon.localOp('sessionMessaging', 'setEnabled', [{ sessionKey: rootId, enabled: false }])).error).toBeUndefined()
      expect((await peer(main)).projectChat.delegationDisabled).toBe(true)
      expect((await open(daemon)).result.delegationDisabled).toBe(true)
      await daemon.localOp('sessionMessaging', 'setEnabled', [{ sessionKey: rootId, enabled: true }])
      expect((await peer(main)).projectChat).not.toHaveProperty('delegationDisabled')
      expect(await peer(history)).toMatchObject({ page: { turns: [], totalTurns: 0, source: 'managed_conversation' } })
      expect(await peer({ ...main, cwd: nested })).toHaveProperty('error')
      expect(await peer({ ...main, rootId: randomUUID() })).toHaveProperty('error')
      expect(await peer({ ...history, before: -1 })).toEqual({ error: 'invalid_request' })
      const other = (await daemon.localOp('conversation', 'create', [cwd])).result.id
      expect(await peer({ ...history, conversationId: other })).toHaveProperty('error')
      expect(await peer({ ...main, rootId: other })).toHaveProperty('error')
      const target = { rootId, conversationId: rootId }
      const send = (projectChat: typeof target) => peer({
        op: 'projectSubmit', intentId: randomUUID(),
        detail: JSON.stringify({ cwd, providerId: 'codex', prompt: 'test', projectChat })
      })
      expect(await send({ ...target, conversationId: other })).toHaveProperty('error')
      expect((await daemon.localOp('projectStore', 'removeProject', [cwd])).result).toBe(true)
      expect(await peer(main)).toHaveProperty('error')
      expect(await open(daemon)).toHaveProperty('error')
      expect(await peer(history)).toHaveProperty('error')
      expect(await send(target)).toHaveProperty('error')
      expect((await daemon.localOp('conversation', 'read', [rootId])).result.turns).toEqual([])
    } finally {
      await daemon.dispose()
    }
  })
})
