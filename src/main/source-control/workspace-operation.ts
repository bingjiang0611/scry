import type { ScRef } from '../../shared/source-control'
import type { GitIdentity } from './git'
import type { WorkspaceStartDependencies, WorkspaceStartOptions } from './workspace-start'

export interface WorkspaceOperationHost {
  identity: (ref: ScRef) => Promise<GitIdentity>
  authorizeDirectory: (cwd: string) => string
  gitIdentity: (cwd: string) => Promise<GitIdentity>
  exclusive: <T>(identity: GitIdentity, action: () => Promise<T>) => Promise<T>
  workspaceDependencies: (identity: GitIdentity) => WorkspaceStartDependencies
  workspaceCancels: Map<string, { repositoryId: string; controller: AbortController; cancellable: boolean }>
}

export async function runWorkspaceOperation<
  R extends { cwd: string; workspace: { intent: ScRef; operationId: string } },
  T
>(
  host: WorkspaceOperationHost,
  request: R,
  options: Pick<WorkspaceStartOptions, 'signal' | 'onProgress'>,
  run: (identity: GitIdentity, request: R, deps: WorkspaceStartDependencies, options: WorkspaceStartOptions) => Promise<T>
): Promise<T> {
  const identity = await host.identity(request.workspace.intent)
  const operationId = request.workspace.operationId
  const controller = new AbortController()
  const entry = { repositoryId: identity.id, controller, cancellable: true }
  const external = options.signal
  const forwardAbort = (): void => { if (entry.cancellable) controller.abort() }
  if (external?.aborted) controller.abort()
  else external?.addEventListener('abort', forwardAbort, { once: true })
  if (!host.workspaceCancels.has(operationId)) host.workspaceCancels.set(operationId, entry)
  try {
    return await host.exclusive(identity, async () => {
      await host.identity(request.workspace.intent)
      const cwd = host.authorizeDirectory(request.cwd)
      if ((await host.gitIdentity(cwd)).id !== identity.id) throw new Error('所选仓库与发送目录不一致')
      return run(identity, { ...request, cwd }, host.workspaceDependencies(identity), {
        signal: controller.signal,
        onProgress: options.onProgress,
        onCancellableChange: (cancellable) => { entry.cancellable = cancellable }
      })
    })
  } finally {
    external?.removeEventListener('abort', forwardAbort)
    if (host.workspaceCancels.get(operationId) === entry) host.workspaceCancels.delete(operationId)
  }
}
