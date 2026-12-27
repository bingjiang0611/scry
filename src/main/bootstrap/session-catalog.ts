import { join } from 'node:path'
import type { ActiveRun } from '../../shared/trace'
import type { AgentDataUpdated, AgentStartRequest } from '../../shared/runtime'
import { createAppSessionStore, mergeProjectMetas, type AppSession, type ProjectMeta } from '../app-store'
import { ConversationStore, type NativeSessionScope } from '../conversation-store'
import { ConversationService, type ConversationServiceDeps } from '../conversation-service'
import type { ProviderRegistry } from '../providers/registry'
import { recoverQoderCatalogSessions } from '../trace-catalog-recovery'
import { isUnboundChatPath } from '../unbound-chat'
import { readConversationHistoryItem } from '../conversation-history'
import { createSideChatSourceDeps } from './side-chat-source'
import { createConversationTurnLoader } from '../conversation-turn-history'
import type { RemoteRunCompletion } from '../remote/remote-run-binding'
import type { AppRunStartOptions } from './run-frontdoor'
import type { createWorkspaceRuntime } from './workspace-runtime'
import type { Conversation, ConversationTurn } from '../../shared/conversation'
import type { ReadConversationProjection } from '../conversation-service-deps'
import { createPiProfileRuntime } from './pi-profiles'
import { verifyPiNativeSessionIdentity } from '../pi-native-history'
import { resolveLegacyRotomBinding } from '../legacy-rotom-binding'

/**
 * 该轮是否就是旧入口要写的那个原生 session：run、归档与绑定三种身份都算。
 * 只读已持久化的归属事实，不打开、不接管、不迁移任何会话。
 */
function ownsNativeSession(conversation: Conversation, turn: ConversationTurn, scope: NativeSessionScope): boolean {
  if (turn.runId === scope.nativeSessionId || turn.archive?.sessionId === scope.nativeSessionId) return true
  const binding = conversation.bindings.find((candidate) => candidate.id === turn.bindingId)
  return Boolean(binding && binding.providerId === scope.providerId && binding.agentProfileId === scope.agentProfileId &&
    binding.nativeSessionId === scope.nativeSessionId)
}

export function createSessionCatalog({
  recentStore, projectStore, userDataDir, publishDataUpdated, unsettledRuns, getProviderRegistry,
  forkManagedConversation, startAppRun, homeDir, resolveKnownProjectDirectory, projection, handoffCursor, projectCoordinator
}: {
  recentStore: ReturnType<typeof createWorkspaceRuntime>['recentStore']
  projectStore: ReturnType<typeof createWorkspaceRuntime>['projectStore']
  userDataDir: string
  publishDataUpdated: (event: AgentDataUpdated) => void
  unsettledRuns: () => ActiveRun[]
  getProviderRegistry: () => ProviderRegistry
  forkManagedConversation: NonNullable<ConversationServiceDeps['forkNative']>
  startAppRun: (request: AgentStartRequest, options?: AppRunStartOptions) => Promise<{ runId: string } | RemoteRunCompletion>
  homeDir: string
  /** Known-project authority; a read-only native source still needs an authorized cwd. */
  resolveKnownProjectDirectory: (cwd: string) => string
  /** F: the handoff cursor reader the daemon supplies; absent in builds without an orchestration store. */
  handoffCursor?: ConversationServiceDeps['handoffCursor']
  projectCoordinator?: ConversationServiceDeps['projectCoordinator']
  projection?: {
    read(excludeConversation?: (id: string, cwd: string) => boolean): AppSession[] | undefined
    beforeMirrorWrite(previous: readonly AppSession[], next: readonly AppSession[]): void
    readConversation: ReadConversationProjection
    recordConversation(conversation: Conversation): void
  }
}) {
  let traceCatalogRecovery: Promise<void> | null = null
  // Runs in the background: the project list must not wait for an archive scan. The catalog is only a
  // recovery hint, so a failed recovery is logged and the next launch retries from the dirty index.
  const recoverTraceCatalogOnce = (): Promise<void> => {
    if (traceCatalogRecovery) return traceCatalogRecovery
    traceCatalogRecovery = recoverQoderCatalogSessions(userDataDir, appSessionStore())
      .then((recovered) => {
        // The renderer may already show a list read before recovery finished; ask it to reload.
        if (recovered > 0) publishDataUpdated({ kind: 'catalog_recovered' })
      })
      .catch((error: unknown) => {
        console.warn('[scry] trace catalog recovery failed:', error instanceof Error ? error.message : String(error))
      })
    return traceCatalogRecovery
  }
  const listProjectCatalog = async (): Promise<ProjectMeta[]> => {
    // A queued wake can replace lastRunId before the running turn's native binding
    // is durable. The projection still identifies the exact conversation owner.
    const owners = projection && await conversationStore().loadOwnership()
    const projected = projection?.read((id, cwd) => {
      const owner = owners?.get(id)
      if (!owner || owner.cwd !== cwd) return false
      if (owner.projectMain) return true
      const parent = owner.delegation && owners?.get(owner.delegation.parentSessionKey)
      return parent?.projectMain === true && parent.cwd === cwd
    })
    if (!projected) void recoverTraceCatalogOnce()
    const sessionProjects = appSessionStore().listProjects(projected)
    // 无项目对话各自使用一个持久专属目录：它们是同一个「不绑定项目」分组，
    // 只在本次读取时并入空 cwd 分组，不 seed 进 projects.json。
    const boundProjects: ProjectMeta[] = []
    const unboundSessions: ProjectMeta['sessions'] = []
    let unboundMtime = 0
    for (const project of sessionProjects) {
      if (!isUnboundChatPath(userDataDir, project.cwd)) {
        boundProjects.push(project)
        continue
      }
      // groupByCwd 只在 projectCwd 与 cwd 不同时才带 cwd，无项目分组会丢掉真实执行目录；
      // 这里补回专属目录，别名过滤与 catalog 读取才能按真实 cwd 对齐。
      unboundSessions.push(...project.sessions.map((session) => ({ ...session, cwd: project.cwd })))
      unboundMtime = Math.max(unboundMtime, project.mtime)
    }
    // 一次读全部专属目录：恢复会话可能没有 app-session 镜像行，只有它自己也必须出现在
    // 空 cwd 分组里；按目录逐个读 catalog 会退化成 O(专属目录数 × 全部会话数)。
    const unboundCatalog = await conversationService().listUnboundCatalog()
    if (unboundSessions.length > 0 || unboundCatalog.conversations.length > 0) {
      const empty = boundProjects.find((project) => !project.cwd)
      const seen = new Set<string>()
      const sessions = [...(empty?.sessions ?? []), ...unboundSessions]
        .sort((a, b) => b.mtime - a.mtime)
        .filter((session) => {
          const key = `${session.providerId}\0${session.agentProfileId ?? ''}\0${session.sessionId}`
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
      if (empty) {
        empty.sessions = sessions
        empty.mtime = Math.max(empty.mtime, unboundMtime)
      } else boundProjects.push({ cwd: '', name: '不绑定项目', sessions, mtime: unboundMtime })
    }
    const now = Date.now()
    const observed = new Map<string, number>()
    recentStore().load().forEach((cwd, index) => observed.set(cwd, now - index))
    for (const project of boundProjects) {
      if (project.cwd) observed.set(project.cwd, Math.max(observed.get(project.cwd) ?? 0, project.mtime))
    }
    const store = projectStore()
    store.seed([...observed].map(([cwd, lastOpenedAt]) => ({ cwd, lastOpenedAt })))
    const projects = mergeProjectMetas(store.load(), boundProjects)
    // Read each execution directory once. Worktree rows belong to the source project,
    // but their conversations and alias ownership belong to the execution directory.
    const catalogs = new Map<string, ReturnType<ConversationService['listCatalog']>>()
    const readCatalog = (cwd: string) => {
      // 专属目录已由上面一次 listUnboundCatalog 覆盖，别名仍按真实 cwd 计算。
      if (isUnboundChatPath(userDataDir, cwd)) return Promise.resolve(unboundCatalog)
      const read = catalogs.get(cwd) ?? conversationService().listCatalog(cwd)
      catalogs.set(cwd, read)
      return read
    }
    return Promise.all(projects.map(async (project) => {
      const cwds = new Set([project.cwd])
      for (const session of project.sessions) if (session.cwd != null) cwds.add(session.cwd)
      const byCwd = new Map(await Promise.all([...cwds].map(async cwd => [cwd, await readCatalog(cwd)] as const)))
      return {
        ...project,
        // Only the local sidebar projection hides aliases. Raw app/provider
        // catalogs remain unchanged and retain their native evidence.
        sessions: project.sessions.filter((session) => {
          const { ownedNativeAliases, ownedRunIds } = byCwd.get(session.cwd ?? project.cwd)!
          const nativeId = session.externalSessionId ?? session.sessionId
          const alias = `${session.providerId}\0${session.agentProfileId ?? ''}\0${session.cwd ?? project.cwd}\0${nativeId}`
          return !ownedNativeAliases.has(alias) &&
            !(session.runId && ownedRunIds.has(`${session.providerId}\0${session.cwd ?? project.cwd}\0${session.runId}`))
        }),
        // 空 cwd 分组可能由多个专属目录组成，它们共享同一份 catalog，不能按 cwd 重复展开。
        conversations: project.cwd === ''
          ? unboundCatalog.conversations
          : [...byCwd.values()].flatMap(catalog => catalog.conversations)
      }
    }))
  }
  let appSessionStoreInstance: ReturnType<typeof createAppSessionStore> | undefined
  const appSessionStore = () => appSessionStoreInstance ??= createAppSessionStore(userDataDir, projection?.beforeMirrorWrite)
  let conversationStoreInstance: ConversationStore | undefined
  const conversationStore = () => conversationStoreInstance ??= new ConversationStore(userDataDir, projection?.recordConversation)
  async function assertLegacyConversationWriteAllowed(scope: NativeSessionScope, deletion?: { ownerId?: string }): Promise<void> {
    const activeIds = new Set(unsettledRuns().filter((run) => run.providerId === scope.providerId &&
      run.agentProfileId === scope.agentProfileId && (run.cwd ?? '') === scope.cwd).map((run) => run.runId))
    // 活跃统一对话只挡住「它自己那个原生 session」的写入：同一 cwd 的其他 session 可以并行，
    // 新 legacy 会话（还没有原生 ID）也不可能冲突。跨会话的写保护是 ownership，不是工作区互斥。
    if (activeIds.size && scope.nativeSessionId && (await conversationStore().list(scope.cwd)).some((conversation) =>
      conversation.turns.some((turn) => activeIds.has(turn.runId) &&
        ownsNativeSession(conversation, turn, scope)))) {
      throw new Error('统一对话仍在执行或保存证据，不能从旧入口写入；请等待本轮收敛')
    }
    await conversationStore().assertLegacyWriteAllowed(scope, deletion)
  }
  let conversationServiceInstance: ConversationService | undefined
  const legacyRotomProfiles = createPiProfileRuntime({ userDataDir })
  const piSessionRoot = join(homeDir, '.pi', 'agent', 'sessions')
  const conversationService = (): ConversationService => conversationServiceInstance ??= new ConversationService({
    store: conversationStore(),
    readProjection: projection?.readConversation,
    resolveContinuationKey: (context) => getProviderRegistry().continuationKey(context),
    forkNative: forkManagedConversation,
    supportsHistoricalInput: (providerId) => getProviderRegistry().get(providerId).historicalContext === true,
    ...(handoffCursor === undefined ? {} : { handoffCursor }),
    ...(projectCoordinator ? { projectCoordinator } : {}),
    legacyRotomBinding: (input) => resolveLegacyRotomBinding(input, {
      resolveLegacyRotomProfile: async (id) => {
        const profile = await legacyRotomProfiles.resolveLegacyRotomProfile(id)
        return profile ? { id: profile.id } : undefined
      },
      verifyNativeSession: ({ cwd, nativeSessionId, legacyRotom }) => verifyPiNativeSessionIdentity({
        sessionRoot: piSessionRoot, cwd, sessionId: nativeSessionId, ...(legacyRotom ? { legacyRotom: true } : {})
      }),
      unsettledRuns: () => unsettledRuns().map((run) => ({
        runId: run.runId, providerId: run.providerId, agentProfileId: run.agentProfileId,
        cwd: run.cwd, externalSessionId: run.externalSessionId
      }))
    }),
    supportsHistoryReader: (providerId) => getProviderRegistry().get(providerId).historyReader === true,
    startAppRun: async (request, options) => {
      const result = await startAppRun(request, options)
      if (!('runId' in result)) throw new Error('统一对话不能使用远程执行结果')
      return result
    },
    loadItemText: (conversation, ref) => readConversationHistoryItem(userDataDir, conversation, ref),
    // One page read projects every selected archived turn: each binding/session is read
    // once instead of once per turn, which is what a pure tab change used to trigger.
    loadTurns: createConversationTurnLoader({ userDataDir }),
    sideChatSource: createSideChatSourceDeps({
      appSessionStore, resolveKnownProjectDirectory, homeDir, userDataDir
    }),
    // The ledger change itself is the notice: `turn_recorded` depends on the SQLite
    // projection and on the window still knowing the run, so it cannot be the only one.
    onTurnSettled: (conversationId) => publishDataUpdated({ kind: 'conversation_changed', conversationId })
  })

  return {
    appSessionStore, conversationStore, conversationService,
    assertLegacyConversationWriteAllowed, listProjectCatalog
  }
}
