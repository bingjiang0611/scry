import { randomUUID } from 'node:crypto'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createAppSessionStore, createProjectStore, createRecentFoldersStore } from './app-store'
import { createSessionCatalog } from './bootstrap/session-catalog'
import { ConversationService } from './conversation-service'
import type { ReadConversationProjection } from './conversation-service-deps'
import { sendTurn, sideChatFixture, type SideChatFixture } from './conversation-side-chat.fixture'
import { ConversationStore, decodeConversation } from './conversation-store'

let fixture: SideChatFixture
beforeEach(async () => { fixture = await sideChatFixture() })
afterEach(async () => { await fixture.cleanup() })

function reopen(readProjection?: ReadConversationProjection) {
  return new ConversationService({
    store: new ConversationStore(fixture.userData),
    readProjection,
    supportsHistoricalInput: () => false,
    resolveContinuationKey: async () => { throw new Error('opened a Provider') },
    startAppRun: async () => { throw new Error('started a run') }
  })
}

describe('project main conversation', () => {
  it('publishes one durable UUID for concurrent canonical opens and leaves ordinary drafts alone', async () => {
    const { service, store, cwd, root } = fixture
    const draft = await service.create(cwd)
    const alias = join(root, 'alias')
    await symlink(cwd, alias, 'dir')
    const [main, ...others] = await Promise.all([alias, cwd, alias, cwd].map(path => service.openProjectMain(path)))
    expect(main).toMatchObject({ projectMain: true, cwd, revision: 0, turnCount: 0 })
    expect(others.every(item => item.id === main.id)).toBe(true)
    expect(main.id).not.toBe(draft.id)
    expect(await service.discardEmpty(main.id)).toBe(false)
    expect(await reopen().openProjectMain(alias)).toEqual(main)
    expect(await store.list(cwd)).toHaveLength(2)
    expect(await service.list(cwd)).toEqual([draft])
    expect(await service.discardEmpty(draft.id)).toBe(true)
    expect(fixture.runs).toHaveLength(0)

    const other = join(root, 'other', 'workspace')
    await mkdir(other, { recursive: true })
    expect((await service.openProjectMain(other)).id).not.toBe(main.id)
    expect((await new ConversationStore(join(root, 'other-host')).openProjectMain(cwd)).id).not.toBe(main.id)
  })

  it('retains history and alias ownership through rename, explicit archive and restore', async () => {
    const { service, store, cwd } = fixture
    const main = await service.openProjectMain(cwd)
    await sendTurn(fixture, main.id, 'main-first', 'keep the transcript')
    const saved = await store.required(main.id)
    const renamed = await service.update(main.id, saved.revision, { kind: 'rename', title: 'Renamed' })
    const draft = await service.create(cwd)
    expect(await service.openProjectMain(cwd)).toEqual(renamed)
    const catalog = await service.listCatalog(cwd)
    expect(await service.list(cwd)).toEqual([draft])
    expect(catalog.conversations).toEqual(expect.arrayContaining([draft, renamed]))
    expect(catalog.conversations).toHaveLength(2)
    expect(catalog.ownedNativeAliases.has(['codex', '', cwd, saved.bindings[0].nativeSessionId].join('\0'))).toBe(true)
    expect(catalog.ownedRunIds.has(['codex', cwd, saved.turns[0].runId].join('\0'))).toBe(true)
    const archived = await service.update(main.id, renamed.revision, { kind: 'archive', archived: true })
    const restarted = reopen()
    await expect(restarted.openProjectMain(cwd)).rejects.toThrow('请先恢复')
    expect(await restarted.listArchived()).toEqual([archived])
    const restored = await restarted.update(main.id, archived.revision, { kind: 'archive', archived: false })
    expect(await reopen().openProjectMain(cwd)).toEqual(restored)
    const page = await restarted.read(main.id)
    expect(page.summary).toMatchObject({ projectMain: true, title: 'Renamed', turnCount: 1 })
    expect(page.turns[0].runId).toBe(saved.turns[0].runId)
    expect(await service.readItem(main.id, saved.turns[0].items[0])).toBe('keep the transcript')
    expect(await restarted.list(cwd)).toEqual([draft])
  })

  it('waits for permanent deletion and never revives the deleted ledger', async () => {
    const { store, cwd } = fixture
    const main = await store.openProjectMain(cwd)
    const archived = await store.updateMetadata(main.id, main.revision, { kind: 'archive', archived: true })
    const fingerprint = 'a'.repeat(64)
    await store.beginDeletion(main.id, archived.revision, fingerprint)
    await expect(store.openProjectMain(cwd)).rejects.toThrow('删除')
    await store.finishDeletion(main.id, fingerprint, { ok: true, deleted: [], retained: [], failed: [] })
    const replacement = await store.openProjectMain(cwd)
    expect(replacement.id).not.toBe(main.id)
    expect((await reopen().openProjectMain(cwd)).id).toBe(replacement.id)
    expect((await store.required(main.id)).deletion?.status).toBe('complete')
  })

  it('keeps the ledger across project removal and hides native and pending aliases in the actual sidebar catalog', async () => {
    const { service, store, cwd, userData, root } = fixture
    const projects = createProjectStore(userData)
    projects.remember(cwd)
    const main = await service.openProjectMain(cwd)
    await sendTurn(fixture, main.id, 'remove-project', 'persistent')
    const saved = await store.required(main.id)
    const sessions = createAppSessionStore(userData)
    const identity = { providerId: 'codex' as const, runtimeProvider: 'codex_cli' as const, cwd, prompt: 'persistent' }
    sessions.record({ ...identity, externalSessionId: saved.bindings[0].nativeSessionId! })
    sessions.recordPending({ ...identity, runId: saved.turns[0].runId })
    sessions.record({ ...identity, externalSessionId: 'unrelated' })
    expect(sessions.load()).toHaveLength(3)
    const catalog = createSessionCatalog({
      userDataDir: userData, homeDir: root,
      recentStore: () => createRecentFoldersStore(userData), projectStore: () => projects,
      projection: {
        read: sessions.load, beforeMirrorWrite: () => undefined,
        readConversation: () => undefined, recordConversation: () => undefined
      },
      publishDataUpdated: () => undefined, unsettledRuns: () => [], resolveKnownProjectDirectory: path => path,
      getProviderRegistry: () => { throw new Error('unexpected Provider access') },
      forkManagedConversation: async () => { throw new Error('unexpected fork') },
      startAppRun: async () => { throw new Error('unexpected run') }
    })
    expect(projects.rename(cwd, 'Another name')).toBe(true)
    projects.remove(cwd)
    expect(await catalog.listProjectCatalog()).toEqual([])
    projects.remember(cwd)
    expect(await catalog.listProjectCatalog()).toMatchObject([{
      cwd, name: 'Another name', conversations: [{ id: main.id, projectMain: true, lastRunOutcome: 'completed' }],
      sessions: [{ sessionId: 'unrelated' }]
    }])
    expect(await catalog.conversationStore().openProjectMain(cwd)).toEqual(saved)
  })

  it('associates an active host command only with its own pending project trace', async () => {
    const { cwd, store } = fixture
    const root = await store.openProjectMain(cwd)
    const commandId = randomUUID()
    const runId = randomUUID()
    await store.begin(root.id, { expectedRevision: 0, commandId, runId, target: { providerId: 'codex', continuationKey: 'target' },
      payloadHash: 'a'.repeat(64), items: [], selectedItems: [], firstQuestion: 'check' })
    const catalogFor = async (activeRunId: string | null) => (await reopen(() => ({
      revSeq: 2, legacy: false, title: null, pinnedAt: null, archivedAt: null, activeRunId, turnOrdinals: () => new Map<string, number>()
    })).listCatalog(cwd)).conversations[0]
    expect(await catalogFor(commandId)).toMatchObject({ activeRunId: commandId, activeTraceRunId: runId })
    expect(await catalogFor(randomUUID())).not.toHaveProperty('activeTraceRunId')
    expect(await catalogFor(null)).not.toHaveProperty('activeTraceRunId')
  })

  it('uses the host projection for current activity and rejects unavailable or archived ownership', async () => {
    const { cwd } = fixture
    const projection = {
      revSeq: 1, legacy: false, title: null, pinnedAt: null, archivedAt: null, activeRunId: 'ledger-run',
      turnOrdinals: () => new Map<string, number>()
    }
    expect((await reopen(() => projection).openProjectMain(cwd)).activeRunId).toBe('ledger-run')
    await expect(reopen(() => null).openProjectMain(cwd)).rejects.toThrow('投影')
    await expect(reopen(() => ({ ...projection, archivedAt: 1 })).openProjectMain(cwd)).rejects.toThrow('请先恢复')
  })

  it('refuses conflicting roles or multiple roots instead of picking the newest conversation', async () => {
    const { cwd, store, userData } = fixture
    const main = await store.openProjectMain(cwd)
    expect(() => decodeConversation({ ...main, projectMain: 'true' })).toThrow()
    expect(() => decodeConversation({ ...main, delegation: {} })).toThrow('主对话')
    const duplicate = { ...main, id: randomUUID() }
    await writeFile(join(userData, 'conversations', duplicate.id + '.json'), JSON.stringify(duplicate))
    await expect(reopen().openProjectMain(cwd)).rejects.toThrow('主对话')
  })
})
