import type { WorkspaceChoices, WorkspaceChoicesRequest } from '../../shared/workspace-selection'
import type { ScRef, ScRead } from '../../shared/source-control'
import type { ScStore } from './store'
import { isNotRepository, type ScGit, type GitIdentity } from './git'
import { scMessage } from './process'
import { readWorkspaceChoices, validateWorkspaceBranch } from './workspace-choices'
import { readDependencySettings } from './workspace-dependencies'

interface Inventory {
  closed: boolean
  git: ScGit
  store: ScStore
  options: {
    userData: string
    authorizeDirectory: (path: string) => string
    unsettledDirectories: () => Array<string | undefined>
  }
  active: ReadonlySet<string>
  identities: Map<string, GitIdentity>
}

export async function workspaceInventory(host: Inventory, request: WorkspaceChoicesRequest): Promise<ScRead<WorkspaceChoices>> {
  try {
    if (host.closed) throw new Error('应用正在退出')
    await host.store.ready
    const directory = host.options.authorizeDirectory(request.cwd)
    const identity = await host.git.identity(directory)
    host.options.authorizeDirectory(identity.root)
    host.identities.set(identity.id, identity)
    const snapshot = await host.git.revisionSnapshot(identity)
    const busyRoots = new Set<string>()
    let unknownCwd = false
    for (const cwd of new Set(host.options.unsettledDirectories())) {
      if (!cwd) {
        unknownCwd = true
        continue
      }
      try {
        if (cwd === directory || cwd === identity.root) {
          busyRoots.add(identity.root)
          continue
        }
        const active = await host.git.identity(cwd)
        if (active.commonDir === identity.commonDir) busyRoots.add(active.root)
      } catch (error) {
        if (!isNotRepository(error)) throw error
      }
    }
    const commonDirBusy = unknownCwd || busyRoots.size > 0 || host.active.has(identity.commonDir)
    if (await host.store.unresolved(identity.commonDir))
      snapshot.writeBlocker = '有尚未核查的操作，请先查看操作记录'
    const dependencies = host.store.creation(identity.id, identity.root)?.dependencies
    const settings = await readDependencySettings(host.options.userData, identity).catch(() => null)
    const data = await readWorkspaceChoices(host.git, identity, snapshot, request, {
      commonDirBusy, busyRoots, unknownCwd, recentWorktrees: await host.store.recentWorktrees(identity.commonDir)
    })
    return { status: 'available', data: {
      ...data, ...(dependencies ? { dependencies } : {}), ...(settings ? { dependencyReuse: settings.enabled } : {})
    } }
  } catch (error) {
    return { status: isNotRepository(error) ? 'unavailable' : 'failed', reason: scMessage(error) }
  }
}

export async function checkedBranch(
  host: { git: ScGit; identity: (ref: ScRef) => Promise<GitIdentity> }, request: ScRef & { name: string }
): Promise<ScRead<{ name: string }>> {
  try {
    const identity = await host.identity(request)
    await validateWorkspaceBranch(host.git, identity, request.name)
    return { status: 'available', data: { name: request.name } }
  } catch (error) {
    return { status: 'failed', reason: scMessage(error) }
  }
}
