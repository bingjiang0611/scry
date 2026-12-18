import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentDataUpdated, AgentStartRequest } from '../../shared/runtime'
import type { ManagedConversationStart } from '../conversation-service'
import type { ProviderRegistry } from '../providers/registry'
import { createProjectStore, createRecentFoldersStore } from '../app-store'
import { createSessionCatalog } from './session-catalog'

const receipts = vi.hoisted(() => ({ userData: '' }))
vi.mock('electron', () => ({ app: { getPath: () => receipts.userData } }))

const hash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'scry-single-row-'))
  const userData = join(root, 'user-data')
  await mkdir(userData)
  await mkdir(join(root, 'workspace'))
  const cwd = await realpath(join(root, 'workspace'))
  receipts.userData = userData
  const projectStore = createProjectStore(userData)
  projectStore.remember(cwd)
  const catalog = createSessionCatalog({
    recentStore: () => createRecentFoldersStore(userData),
    projectStore: () => projectStore,
    userDataDir: userData,
    publishDataUpdated: (_event: AgentDataUpdated) => undefined,
    unsettledRuns: () => [],
    getProviderRegistry: () => ({
      continuationKey: async () => 'identity-a',
      get: () => ({ historicalContext: true, historyReader: false })
    }) as unknown as ProviderRegistry,
    forkManagedConversation: async () => { throw new Error('unused') },
    startAppRun: (async (_request: AgentStartRequest, options?: { managedConversation?: ManagedConversationStart }) => {
      const managed = options!.managedConversation!
      await managed.onTerminal({
        status: 'completed',
        finalItems: [{ runId: managed.runId, itemId: 'user', contentHash: hash('hello') }],
        receipt: { contextHash: null, status: 'accepted', textHash: hash('hello'), nativeSessionId: 'native-a', source: 'codex_turn_start_response' },
        archive: { sessionId: 'native-a' }
      })
      return { runId: managed.runId }
    }) as never,
    homeDir: root,
    resolveKnownProjectDirectory: (input) => input
  })
  return { root, userData, cwd, catalog }
}

describe('new managed conversations show as one sidebar row', () => {
  let current: Awaited<ReturnType<typeof fixture>>
  beforeEach(async () => { current = await fixture() })
  afterEach(async () => { await rm(current.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })

  it('hides a legacy app-session alias of the managed turn and survives a fresh catalog read', async () => {
    const service = current.catalog.conversationService()
    const conversation = await service.create(current.cwd)
    const sent = await service.send({
      conversationId: conversation.id, expectedRevision: conversation.revision, expectedContinuationKey: 'identity-a',
      commandId: 'command-1', prompt: 'hello', providerId: 'codex', selectedItems: [], permissionMode: 'default'
    })
    if (sent.status !== 'accepted') throw new Error(`send was not accepted: ${sent.reason}`)
    await writeFile(join(current.userData, 'app-sessions.json'), JSON.stringify([{
      sessionId: 'native-a', externalSessionId: 'native-a', runId: sent.runId, providerId: 'codex',
      cwd: current.cwd, preview: 'hello', ts: 1_700_000_000_000, runtimeProvider: 'codex_cli'
    }]))
    type ListedProject = Awaited<ReturnType<typeof current.catalog.listProjectCatalog>>[number] & { conversations?: Array<{ id: string }> }
    const listed = await current.catalog.listProjectCatalog() as ListedProject[]
    const project = listed.find(item => item.cwd === current.cwd)
    expect(project?.conversations?.map(item => item.id)).toEqual([conversation.id])
    expect(project?.sessions).toEqual([])
    const again = await current.catalog.listProjectCatalog() as ListedProject[]
    expect(again.find(item => item.cwd === current.cwd)?.sessions).toEqual([])
  })

  it('hides mirror rows keyed by the conversation or run id before a native binding exists', async () => {
    const service = current.catalog.conversationService()
    const conversation = await service.create(current.cwd)
    const sent = await service.send({
      conversationId: conversation.id, expectedRevision: conversation.revision, expectedContinuationKey: 'identity-a',
      commandId: 'command-mirror', prompt: 'hello', providerId: 'codex', selectedItems: [], permissionMode: 'default'
    })
    if (sent.status !== 'accepted') throw new Error(`send was not accepted: ${sent.reason}`)
    await writeFile(join(current.userData, 'app-sessions.json'), JSON.stringify([
      {
        sessionId: conversation.id, externalSessionId: conversation.id, providerId: 'codex',
        cwd: current.cwd, preview: 'pending by conversation', ts: 1_700_000_000_100, runtimeProvider: 'codex_cli'
      },
      {
        sessionId: sent.runId, providerId: 'codex',
        cwd: current.cwd, preview: 'pending by run', ts: 1_700_000_000_200, runtimeProvider: 'codex_cli'
      },
      {
        sessionId: 'native-source', externalSessionId: 'native-source', providerId: 'codex',
        cwd: current.cwd, preview: 'source', ts: 1_700_000_000_300, runtimeProvider: 'codex_cli'
      }
    ]))
    type ListedProject = Awaited<ReturnType<typeof current.catalog.listProjectCatalog>>[number] & { conversations?: Array<{ id: string }> }
    const listed = await current.catalog.listProjectCatalog() as ListedProject[]
    const project = listed.find(item => item.cwd === current.cwd)
    expect(project?.conversations?.map(item => item.id)).toEqual([conversation.id])
    expect(project?.sessions.map(item => item.sessionId)).toEqual(['native-source'])
  })

  it('merges a worktree execution cwd into its source project and reads each cwd once', async () => {
    const worktree = join(current.root, 'worktrees', 'session-1')
    await mkdir(worktree, { recursive: true })
    const worktreeCwd = await realpath(worktree)
    const service = current.catalog.conversationService()
    const conversation = await service.create(worktreeCwd)
    const sent = await service.send({
      conversationId: conversation.id, expectedRevision: conversation.revision, expectedContinuationKey: 'identity-a',
      commandId: 'command-worktree', prompt: 'hello', providerId: 'codex', selectedItems: [], permissionMode: 'default'
    })
    if (sent.status !== 'accepted') throw new Error(`send was not accepted: ${sent.reason}`)
    await writeFile(join(current.userData, 'app-sessions.json'), JSON.stringify([
      {
        sessionId: 'native-a', externalSessionId: 'native-a', runId: sent.runId, providerId: 'codex',
        cwd: worktreeCwd, projectCwd: current.cwd, preview: 'hello', ts: 1_700_000_000_100, runtimeProvider: 'codex_cli'
      },
      {
        sessionId: 'native-source', externalSessionId: 'native-source', providerId: 'codex',
        cwd: current.cwd, preview: 'source', ts: 1_700_000_000_200, runtimeProvider: 'codex_cli'
      }
    ]))
    const spy = vi.spyOn(service, 'listCatalog')
    type ListedProject = Awaited<ReturnType<typeof current.catalog.listProjectCatalog>>[number] & { conversations?: Array<{ id: string }> }
    const listed = await current.catalog.listProjectCatalog() as ListedProject[]
    const project = listed.find(item => item.cwd === current.cwd)
    expect(project?.conversations?.map(item => item.id)).toEqual([conversation.id])
    expect(project?.sessions.map(item => item.sessionId)).toEqual(['native-source'])
    expect(listed.some(item => item.cwd === worktreeCwd)).toBe(false)
    const calls = spy.mock.calls.map(([cwd]) => cwd)
    expect(calls.filter(cwd => cwd === current.cwd)).toHaveLength(1)
    expect(calls.filter(cwd => cwd === worktreeCwd)).toHaveLength(1)
  })
})
