import { basename, isAbsolute } from 'node:path'
import type { ProviderContext, ProviderId } from '../../shared/provider'
import type { ProviderRegistry } from '../providers/registry'
import { piProfileForExecutable, resolvePiLauncherExecutable, type PiAgentProfile } from '../pi-agent-profiles'
import { probePiAgent } from '../providers/pi'
import { probePiVersion } from './pi-profiles'
import { isRotomLauncher } from '../providers/pi-runtime'
import type { ChannelHandlers } from './startup-channels'
import { projectCwdFromRequest } from './project-cwd'

export { projectCwdFromRequest }

// Project list, recent folders, the chosen workspace folder, Provider context invalidation
// and Pi profiles: the handlers Electron main registers and the daemon serves as local
// ops (B4-L4), one implementation so the two cannot drift. No Electron values here: the
// pickers and dialogs stay with the window (app-agent.ts in process, project-daemon.ts
// in daemon mode). The recent folders and projects written here are the workspace
// authorization input (knownProjectDirectories), so in daemon mode only the daemon
// writes them.

type WithProviderOperation = <T>(providerId: ProviderId, operation: () => T | Promise<T>, agentProfileId?: string) => Promise<T>


export function projectStoreChannelHandlers(deps: {
  projectStore: () => { setPinned: (cwd: string, pinned: boolean) => boolean; rename: (cwd: string, name: string) => boolean; remove: (cwd: string) => void }
  recentStore: () => { remove: (cwd: string) => void }
}) {
  return {
    'agent:setProjectPinned': (cwd: unknown, pinned: unknown) => {
      if (typeof pinned !== 'boolean') throw new Error('无效的项目置顶请求')
      return deps.projectStore().setPinned(projectCwdFromRequest(cwd), pinned)
    },
    'agent:renameProject': (cwd: unknown, name: unknown) => {
      const label = typeof name === 'string' ? name.trim() : ''
      if (!label || label.length > 120) throw new Error('项目名称必须为 1–120 个字符')
      return deps.projectStore().rename(projectCwdFromRequest(cwd), label)
    },
    'agent:removeProject': (cwd: unknown) => {
      const dir = projectCwdFromRequest(cwd)
      deps.projectStore().remove(dir)
      deps.recentStore().remove(dir)
      return true as const
    }
  } satisfies ChannelHandlers
}

/** Drop one entry of the recent folders; answers the list the renderer shows next. */
export function recentFolderChannelHandlers(deps: { recentStore: () => { remove: (cwd: string) => string[] } }) {
  return {
    // Removal only narrows the authorization input, so no project check; a non-string
    // used to rewrite the file unchanged and is refused now.
    'agent:removeRecentFolder': (dir: unknown) => {
      if (typeof dir !== 'string' || dir.length > 4_096) throw new Error('无效的最近目录')
      return deps.recentStore().remove(dir)
    }
  } satisfies ChannelHandlers
}

/**
 * Forget a Provider context's warm caches (models, skills, controls). Queued with the
 * Provider's auth operations; the remote metadata refresh runs even when the adapter
 * fails, as it did in main. A context without a cwd means the current workspace.
 */
export function providerContextChannelHandlers(deps: {
  providerRegistry: Pick<ProviderRegistry, 'invalidateContext'> & { get: (providerId: ProviderId) => unknown }
  withProviderOperation: WithProviderOperation
  invalidateDiscovery: (providerId: ProviderId) => void
  refreshInvalidatedMetadata: () => void
  currentCwd: () => string | undefined
}) {
  return {
    'agent:invalidateProviderContext': async (context: ProviderContext) => {
      const normalizedContext = { ...context, cwd: context.cwd ?? deps.currentCwd() }
      deps.providerRegistry.get(normalizedContext.providerId)
      await deps.withProviderOperation(normalizedContext.providerId, async () => {
        deps.invalidateDiscovery(normalizedContext.providerId)
        try {
          await deps.providerRegistry.invalidateContext(normalizedContext)
        } finally {
          deps.refreshInvalidatedMetadata()
        }
      }, normalizedContext.agentProfileId)
      return true as const
    }
  } satisfies ChannelHandlers
}

/** Only the exact registration the user selected can be removed. */
export function piProfileChannelHandlers(deps: {
  piProfileStore: () => { remove: (id: string) => PiAgentProfile }
  invalidateRemoteProviderMetadata: (providerId: 'pi' | 'rotom') => void
}) {
  return {
    'agent:removePiProfile': (id: unknown) => {
      if (typeof id !== 'string' || !/^(?:pi|rotom):[a-f0-9]{16}$/.test(id)) throw new Error('无效的 Pi Agent Profile')
      const removed = deps.piProfileStore().remove(id)
      deps.invalidateRemoteProviderMetadata(id.startsWith('rotom:') ? 'rotom' : 'pi')
      if (id.startsWith('pi:') && isRotomLauncher(removed)) deps.invalidateRemoteProviderMetadata('rotom')
      return true as const
    }
  } satisfies ChannelHandlers
}

/**
 * The folder the picker chose becomes a project: its canonical directory (symlinks
 * resolved, must exist) is what is remembered and what the window then selects. Loads
 * of the previous workspace's history are dropped first, as in main.
 */
export function rememberChosenFolder(deps: {
  canonicalExistingDirectory: (cwd: string) => string
  invalidateSessionHistoryLoad: (reason: string) => void
  rememberProject: (cwd: string) => void
}, picked: unknown): string {
  if (typeof picked !== 'string') throw new Error('无效的工作目录')
  const dir = deps.canonicalExistingDirectory(picked)
  deps.invalidateSessionHistoryLoad('workspace selection changed')
  deps.rememberProject(dir)
  return dir
}

/** A launcher path as the picker hands it over; anything else never came from a picker. */
export function piLauncherFromRequest(value: unknown): string {
  if (typeof value !== 'string' || !isAbsolute(value) || value.length > 4_096) throw new Error('无效的 Pi Agent 启动器')
  return value
}

/** What the daemon answers the App for a picked launcher: the App shows a failure itself. */
export type PiProfileAddition =
  | { status: 'added'; agent: Awaited<ReturnType<typeof addPiProfileFromLauncher>> }
  | { status: 'failed'; message: string }

/**
 * Add the launcher the user picked: resolve it, check its version and complete a Pi RPC
 * handshake in `cwd` (the window's workspace, or home) before storing it. Throws on any
 * failure; the caller turns that into the window's error dialog.
 */
export async function addPiProfileFromLauncher(deps: {
  piProfileStore: () => { add: (profile: PiAgentProfile) => PiAgentProfile }
  providerRegistry: Pick<ProviderRegistry, 'describe'>
  invalidateRemoteProviderMetadata: (providerId: 'pi' | 'rotom') => void
}, launcher: string, cwd: string | undefined) {
  const executable = await resolvePiLauncherExecutable(launcher)
  const providerId = [launcher, executable].some((path) => ['rotom', 'rotom-launcher'].includes(basename(path))) ? 'rotom' : 'pi'
  const profile = piProfileForExecutable(executable, providerId)
  const versionProbe = await probePiVersion(profile)
  await probePiAgent(profile, cwd, providerId)
  const stored = deps.piProfileStore().add(profile)
  deps.invalidateRemoteProviderMetadata(providerId)
  const descriptor = (await deps.providerRegistry.describe()).find((entry) => entry.id === providerId)
  if (!descriptor) throw new Error(`${providerId === 'rotom' ? 'Rotom' : 'Pi'} Provider 未注册`)
  return {
    id: stored.id,
    registrationId: stored.id,
    name: stored.label,
    bin: basename(stored.executable),
    path: stored.executable,
    version: versionProbe.version ?? descriptor.version,
    runtimeProvider: descriptor.runtimeProvider,
    transport: descriptor.transport,
    capabilities: descriptor.capabilities,
    health: descriptor.health,
    agentProfileId: stored.id
  }
}
