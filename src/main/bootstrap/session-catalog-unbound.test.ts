import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentDataUpdated, AgentStartRequest } from '../../shared/runtime'
import type { ProviderRegistry } from '../providers/registry'
import { createProjectStore, createRecentFoldersStore } from '../app-store'
import { createUnboundChatDirectory } from '../unbound-chat'
import { createSessionCatalog } from './session-catalog'

const receipts = vi.hoisted(() => ({ userData: '' }))
vi.mock('electron', () => ({ app: { getPath: () => receipts.userData } }))

async function fixture() {
  // 专属目录由 canonical appUserDataDir 派生；macOS 的 /var 与 /private/var 必须统一。
  const root = await realpath(await mkdtemp(join(tmpdir(), 'scry-unbound-')))
  const userData = join(root, 'user-data')
  await mkdir(userData)
  await mkdir(join(root, 'workspace'))
  receipts.userData = userData
  const projectStore = createProjectStore(userData)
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
    startAppRun: (async (_request: AgentStartRequest) => { throw new Error('unused') }) as never,
    homeDir: root,
    resolveKnownProjectDirectory: (input) => input
  })
  return { root, userData, projectStore, catalog }
}

describe('unbound chats are one non-project group', () => {
  type ListedProject = Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['catalog']['listProjectCatalog']>>[number] & {
    conversations?: Array<{ id: string; cwd: string }>
  }
  let current: Awaited<ReturnType<typeof fixture>>
  beforeEach(async () => { current = await fixture() })
  afterEach(async () => { await rm(current.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })

  it('merges unbound directories into the empty-cwd group without seeding projects', async () => {
    const first = createUnboundChatDirectory(current.userData)
    const second = createUnboundChatDirectory(current.userData)
    const service = current.catalog.conversationService()
    const a = await service.create(first)
    const b = await service.create(second)
    await writeFile(join(current.userData, 'app-sessions.json'), JSON.stringify([
      { sessionId: 's-a', externalSessionId: 's-a', providerId: 'qoder', cwd: first, preview: 'a', ts: 10, runtimeProvider: 'qoder_cli' },
      { sessionId: 's-b', externalSessionId: 's-b', providerId: 'qoder', cwd: second, preview: 'b', ts: 20, runtimeProvider: 'qoder_cli' }
    ]))
    const listed = await current.catalog.listProjectCatalog() as ListedProject[]
    expect(listed.filter(project => project.cwd === first || project.cwd === second)).toEqual([])
    const group = listed.find(project => project.cwd === '')
    expect(group?.sessions.map(session => session.sessionId)).toEqual(['s-b', 's-a'])
    // 真实执行目录要留在会话行上，别名过滤按它匹配。
    expect(group?.sessions.map(session => session.cwd).sort()).toEqual([first, second].sort())
    expect(group?.conversations?.map(conversation => conversation.id).sort()).toEqual([a.id, b.id].sort())
    expect(group?.conversations?.map(conversation => conversation.cwd).sort()).toEqual([first, second].sort())
    const persisted = JSON.parse(await readFile(join(current.userData, 'projects.json'), 'utf8').catch(() => '[]')) as Array<{ cwd: string }>
    expect(persisted.map(project => project.cwd)).not.toContain(first)
    expect(persisted.map(project => project.cwd)).not.toContain(second)
  })

  it('keeps the group stable across repeated reads', async () => {
    const first = createUnboundChatDirectory(current.userData)
    await writeFile(join(current.userData, 'app-sessions.json'), JSON.stringify([
      { sessionId: 's-c', externalSessionId: 's-c', providerId: 'qoder', cwd: first, preview: 'c', ts: 10, runtimeProvider: 'qoder_cli' }
    ]))
    const one = await current.catalog.listProjectCatalog()
    const two = await current.catalog.listProjectCatalog()
    const groups = (list: ListedProject[]) => list.filter(project => project.cwd === '').map(project => ({
      sessions: project.sessions.map(session => session.sessionId),
      conversations: project.conversations?.length ?? 0
    }))
    expect(groups(one)).toEqual([{ sessions: ['s-c'], conversations: 0 }])
    expect(groups(two)).toEqual(groups(one))
  })

  it('shows a recovered unbound chat that has no mirror row', async () => {
    const cwd = createUnboundChatDirectory(current.userData)
    const service = current.catalog.conversationService()
    const recovered = await service.create(cwd)
    // 恢复出的专属会话没有 app-sessions 镜像行，侧栏仍要能看到它。
    const listed = await current.catalog.listProjectCatalog() as ListedProject[]
    const groups = listed.filter(project => project.cwd === '')
    expect(groups).toHaveLength(1)
    expect(groups[0].sessions).toEqual([])
    expect(groups[0].conversations?.map(conversation => conversation.id)).toEqual([recovered.id])
    expect(groups[0].conversations?.map(conversation => conversation.cwd)).toEqual([cwd])
    // list(cwd) 语义不变：仍只返回该目录下的会话。
    expect((await service.list(cwd)).map(summary => summary.id)).toEqual([recovered.id])
  })

  it('does not add the empty-cwd group when nothing is unbound', async () => {
    const listed = await current.catalog.listProjectCatalog()
    expect(listed.filter(project => project.cwd === '')).toEqual([])
  })
})
