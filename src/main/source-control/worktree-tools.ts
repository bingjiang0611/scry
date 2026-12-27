import { createHash } from 'node:crypto'
import type { WorktreeSnapshotRequest, WorktreeSnapshotResult, WorktreeToolsApi } from '../../shared/worktree-tools'
import type { WorkspaceStartOptions } from './workspace-start'
import { prepareWorkspace, type WorkspaceStartDependencies } from './workspace-start'
import { configureDependencies, readDependencySettings } from './workspace-dependencies'
import { runWorkspaceOperation, type WorkspaceOperationHost } from './workspace-operation'
import type { GitIdentity } from './git'
import { scMessage } from './process'
import type { StoredOperation } from './store'
import { loadSnapshot, snapshotStorageId, WorktreeSnapshotUnconfirmed } from './worktree-snapshot-store'
import { requireOriginalGitObjects } from './worktree-snapshot-index'
import {
  deleteWorktreeSnapshot, listWorktreeSnapshots, restoreWorktreeSnapshot, saveWorktreeSnapshot
} from './worktree-snapshots'

type SnapshotWrite = Exclude<WorktreeSnapshotRequest, { action: 'fork' }>
type SnapshotReceipt = Exclude<WorktreeSnapshotResult, { action: 'fork' }>

async function checkWorkspace(
  identity: GitIdentity, deps: WorkspaceStartDependencies, request: WorktreeSnapshotRequest
): Promise<void> {
  if (await deps.store.unresolved(identity.commonDir)) throw new Error('有未确认的操作，请先核查操作记录')
  if (await deps.busy({ kind: 'root', root: identity.root })) throw new Error('工作区仍在使用，请等待任务结束')
  const current = await deps.git.revisionSnapshot(identity)
  if (current.revision !== request.expectedRevision) throw new Error('工作区已变化，请刷新后重试')
  if (current.writeBlocker) throw new Error(current.writeBlocker)
  if (deps.authorize(identity.root) !== identity.root) throw new Error('工作区授权已变化')
}

async function changeSnapshot(
  identity: GitIdentity, deps: WorkspaceStartDependencies, request: SnapshotWrite
): Promise<SnapshotReceipt> {
  const { git, userData } = deps
  switch (request.action) {
    case 'save':
      return { action: 'save', snapshot: await saveWorktreeSnapshot(git, identity, userData, false, request.expectedRevision) }
    case 'restore':
      return { action: 'restore', backup: await restoreWorktreeSnapshot(git, identity, userData, request.snapshotId, request.expectedRevision) }
    case 'delete':
      await deleteWorktreeSnapshot(git, identity, userData, request.snapshotId)
      return { action: 'delete' }
  }
}

async function snapshotWrite(
  identity: GitIdentity, deps: WorkspaceStartDependencies, request: SnapshotWrite
): Promise<SnapshotReceipt> {
  const { store } = deps
  const requestHash = createHash('sha256').update(JSON.stringify([await snapshotStorageId(identity), request])).digest('hex')
  const prior = await store.get(request.operationId)
  if (prior) {
    if (prior.operation.action !== 'worktreeSnapshot' || prior.operation.repositoryId !== identity.id ||
        prior.commonDir !== identity.commonDir || prior.requestHash !== requestHash) throw new Error('操作标识已被使用')
    if (prior.operation.status === 'succeeded' && prior.intent.snapshot?.action === request.action) return prior.intent.snapshot
    throw new Error(prior.operation.message)
  }
  await checkWorkspace(identity, deps, request)
  const record: StoredOperation = {
    version: 1, requestHash, acknowledged: false, commonDir: identity.commonDir, intent: {},
    operation: {
      id: request.operationId, repositoryId: identity.id, action: 'worktreeSnapshot',
      status: 'running', startedAt: Date.now(), message: '正在处理工作树快照'
    }
  }
  await store.save(record)
  let result: SnapshotReceipt
  try {
    if (deps.authorize(identity.root) !== identity.root) throw new Error('工作区授权已变化')
    result = await changeSnapshot(identity, deps, request)
  } catch (error) {
    record.operation.status = error instanceof WorktreeSnapshotUnconfirmed ? 'unknown' : 'failed'
    record.operation.message = scMessage(error)
    await store.save(record)
    throw error
  }
  record.operation.status = 'succeeded'
  record.intent.snapshot = result
  record.operation.message = {
    save: '已保存工作树快照', restore: '已恢复工作树并备份恢复前的改动', delete: '已删除工作树快照'
  }[result.action]
  await store.save(record)
  return result
}

export function worktreeTools(
  host: WorkspaceOperationHost, remember: (source: string, cwd: string) => void, onProgress?: WorkspaceStartOptions['onProgress']
): WorktreeToolsApi {
  return {
    async read(request) {
      const identity = await host.identity(request)
      const { git, store, userData } = host.workspaceDependencies(identity)
      const [settings, snapshots] = await Promise.all([
        readDependencySettings(userData, identity).catch(() => ({
          enabled: false, bytes: null, cachedAt: null, preferenceUnavailable: true as const, cacheUnavailable: true as const
        })),
        listWorktreeSnapshots(git, identity, userData).catch(() => null)
      ])
      return {
        settings, snapshots: snapshots ?? [], ...(snapshots === null ? { snapshotsUnavailable: true } : {}),
        dependencies: store.creation(identity.id, identity.root)?.dependencies
      }
    },
    async configure(request) {
      const identity = await host.identity(request)
      return host.exclusive(identity, async () => {
        const fresh = await host.identity(request)
        return configureDependencies(host.workspaceDependencies(fresh).userData, fresh, request)
      })
    },
    async snapshot(request) {
      const identity = await host.identity(request)
      if (request.action !== 'fork') {
        return host.exclusive(identity, async () => {
          const fresh = await host.identity(request)
          return snapshotWrite(fresh, host.workspaceDependencies(fresh), request)
        })
      }
      const { repositoryId, operationId, expectedRevision, snapshotId } = request
      const input = { cwd: identity.root, workspace: { operationId, intent: { repositoryId } } }
      return runWorkspaceOperation(host, input, { onProgress }, async (source, _input, deps, options) => {
        await requireOriginalGitObjects(deps.git, source)
        const prior = await deps.store.get(operationId)
        const { snapshot } = await loadSnapshot(source, deps.userData, snapshotId)
        // A clean cancellation leaves a planned entry. Retrying it is a new
        // dispatch, not a read of a previously confirmed result.
        if (!prior || prior.intent.workspace?.phase === 'planned') await checkWorkspace(source, deps, request)
        const workspace = await prepareWorkspace(source, {
          cwd: source.root, workspace: { operationId, intent: {
            repositoryId, expectedRevision, kind: 'newWorktree', newBranch: request.branch,
            base: { name: 'refs/heads/' + (snapshot.branch ?? 'HEAD'), kind: 'local', head: snapshot.head }
          } }
        }, deps, { ...options, snapshot })
        remember(source.root, workspace.cwd)
        return { action: 'fork' as const, workspace }
      })
    }
  }
}
