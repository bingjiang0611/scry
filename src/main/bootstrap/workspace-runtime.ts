import { homedir } from 'node:os'
import { HomeFileAccess } from '../home-file-access'
import { createRecentFoldersStore, createProjectStore, isManagedWorktreePath } from '../app-store'
import { canonicalExistingDirectory, knownProjectDirectory } from '../workspace-authorization'
import { canonicalRemoteProjectRoots, resolveRemoteProjectDirectory as resolveRemoteDescendant } from '../remote/remote-directory-browser'
import { isUnboundChatDirectory, isUnboundChatPath } from '../unbound-chat'

export function createWorkspaceRuntime(deps: {
  appUserDataDir: string
  loadSessions: () => Array<{ cwd?: string; projectCwd?: string }>
  /** Exact run directory proven by a prepare journal; hidden from projects and browse roots. */
  isPreparedWorktree?: (canonical: string) => boolean
  /** Exact prepared target proven by a prepare journal; authorizes sessions but stays out of projects. `after` rejects journals older than a project removal. */
  isPreparedTarget?: (canonical: string, after?: number) => boolean
}) {
  const homeDir = homedir()
  const homeFileAccess = new HomeFileAccess(homeDir)
  let recentStoreInstance: ReturnType<typeof createRecentFoldersStore> | undefined
  const recentStore = () => recentStoreInstance ??= createRecentFoldersStore(deps.appUserDataDir)
  let projectStoreInstance: ReturnType<typeof createProjectStore> | undefined
  const projectStore = () => projectStoreInstance ??= createProjectStore(deps.appUserDataDir)
  const isUnboundChat = (cwd: string): boolean => isUnboundChatDirectory(deps.appUserDataDir, cwd)
  const rawRemovedAt = (canonical: string): number | undefined =>
    projectStore().load().find(project => project.cwd === canonical && project.removedAt)?.removedAt
  // A fresh prepare after removal supersedes removedAt only for a main checkout; linked worktrees stay run directories.
  const projectRemovedAt = (canonical: string): number | undefined => {
    const removedAt = rawRemovedAt(canonical)
    if (removedAt === undefined) return undefined
    if (!deps.isPreparedTarget) return removedAt
    if (isManagedWorktreePath(deps.appUserDataDir, canonical) || deps.isPreparedWorktree?.(canonical)) return removedAt
    return deps.isPreparedTarget(canonical, removedAt) ? undefined : removedAt
  }
  const isPreparedTarget = (canonical: string): boolean => {
    if (!deps.isPreparedTarget) return deps.isPreparedWorktree?.(canonical) === true
    return deps.isPreparedTarget(canonical, rawRemovedAt(canonical))
  }
  const rememberProject = (cwd: string): void => {
    const canonical = canonicalExistingDirectory(cwd)
    // A dedicated unbound-chat directory is a conversation workspace, not a project.
    if (isUnboundChat(canonical)) return
    // 打开 worktree 里的会话会以执行 cwd 调用这里；记成项目会在侧栏冒出一个空项目。
    // 托管目录之外、由准备日志证明的 worktree 同样只是运行目录。
    if (isManagedWorktreePath(deps.appUserDataDir, canonical) || deps.isPreparedWorktree?.(canonical)) return
    const alreadyCurrent = recentStore().load()[0] === canonical &&
      projectStore().load().some(project => project.cwd === canonical && !project.removedAt)
    if (alreadyCurrent) return
    recentStore().push(canonical)
    projectStore().remember(canonical)
  }
  const knownProjectDirectories = (): Set<string> => new Set([
    ...recentStore().load(),
    ...projectStore().load().filter((project) => projectRemovedAt(project.cwd) === undefined).map((project) => project.cwd),
    ...deps.loadSessions().flatMap((session) => [session.cwd, session.projectCwd])
      .filter((cwd): cwd is string => !!cwd && !isUnboundChatPath(deps.appUserDataDir, cwd))
  ])
  const resolveKnownProjectDirectory = (cwd: string): string => {
    if (!isUnboundChatPath(deps.appUserDataDir, cwd)) return knownProjectDirectory(cwd, knownProjectDirectories(), isPreparedTarget)
    if (!isUnboundChat(cwd)) throw new Error('专用对话目录无效')
    return cwd
  }
  const remoteProjectRoots = (): string[] => canonicalRemoteProjectRoots(knownProjectDirectories())
  const resolveRemoteProjectDirectory = (cwd: string): string => {
    const canonical = canonicalExistingDirectory(cwd)
    // 准备日志只证明这一个 canonical 目录，既不是前缀授权，也不进入项目或浏览根。
    if (isPreparedTarget(canonical)) return canonical
    return resolveRemoteDescendant(canonical, knownProjectDirectories())
  }

  const isPreparedWorktree = (canonical: string): boolean => deps.isPreparedWorktree?.(canonical) === true
  return { homeDir, homeFileAccess, recentStore, projectStore, rememberProject, knownProjectDirectories, resolveKnownProjectDirectory, remoteProjectRoots, resolveRemoteProjectDirectory, isPreparedWorktree, projectRemovedAt }
}
