import type { WorkspaceStartStatus } from '../../shared/workspace-selection'
import type { GitIdentity } from './git'
import { scMessage } from './process'
import type { ScStore, StoredOperation } from './store'
import { assertWorkspaceJournal, type WorkspacePlan } from './workspace-journal'
import { cleanupAbortedWorkspaceWorktree } from './workspace-git'
import { verifyWorkspacePlan } from './workspace-plan'
import type { WorkspaceStartDependencies } from './workspace-start'
import { confirmDependencyPublication, inspectWorktreeDependencies } from './workspace-dependencies'
import { verifyWorktreeSnapshot } from './worktree-snapshots'

export class JournalPersistenceError extends Error {}

export async function cleanupWorkspaceCreation(
  identity: GitIdentity, deps: WorkspaceStartDependencies, plan: WorkspacePlan, operationId: string, checkedOut: boolean
): ReturnType<typeof cleanupAbortedWorkspaceWorktree> {
  if (!plan.head || !plan.branchRef || plan.write !== 'create') return { cleaned: false, reason: '无法核对工作区创建计划' }
  if (checkedOut) {
    try {
      if (deps.authorize(identity.root) !== identity.root || await deps.busy({ kind: 'root', root: plan.cwd }))
        return { cleaned: false, reason: '工作区授权或占用已变化' }
      await verifyWorkspacePlan(deps.git, identity, plan, operationId)
    } catch (error) {
      return { cleaned: false, reason: scMessage(error) }
    }
  }
  return cleanupAbortedWorkspaceWorktree(deps.git, identity, plan.cwd, plan.branchRef, plan.head, deps.userData, checkedOut)
}

export async function saveWorkspaceJournal(store: ScStore, record: StoredOperation): Promise<void> {
  try {
    await store.save(record)
  } catch (error) {
    // Do not repeat an uncertain journal write or dispatch the next business step.
    throw new JournalPersistenceError(`准备日志未能确认保存；请只读核查，不重复发送：${scMessage(error)}`)
  }
}

export type CreationPhase = 'none' | 'notStarted' | 'running' | 'interrupted' | 'checkedOut' | 'snapshotApplied'

export async function cancelWorkspaceCreation(
  identity: GitIdentity, deps: WorkspaceStartDependencies, record: StoredOperation, creation: Exclude<CreationPhase, 'none'>
) {
  const journal = record.intent.workspace!
  if (creation === 'notStarted') {
    journal.phase = 'planned'
    delete journal.creationPending
    record.operation.status = 'failed'
    record.operation.message = '已取消创建工作树，Git 尚未启动，未清理目录或分支。'
    await saveWorkspaceJournal(deps.store, record)
    return { cleaned: true as const }
  }
  // Record cancellation before any cleanup. A crash or lost reply must never
  // make an intact but abandoned checkout eligible for automatic submission.
  journal.phase = 'git_requested'
  delete journal.creationPending
  journal.cancelled = true
  delete journal.prepared
  record.operation.status = 'unknown'
  record.operation.message = '已取消创建工作树，清理结果尚未确认。请核查操作记录并重新选择工作区。'
  await saveWorkspaceJournal(deps.store, record)
  const cleanup = creation === 'running'
    ? { cleaned: false as const, reason: 'Git 子进程退出尚未确认，已保留现场' }
    : await cleanupWorkspaceCreation(identity, deps, journal.plan, record.operation.id, creation !== 'interrupted')
  if (cleanup.cleaned) {
    journal.phase = 'planned'
    delete journal.cancelled
    record.operation.status = 'failed'
    record.operation.message = '已取消创建 worktree；未留残留目录或分支'
  } else {
    record.operation.message = `已取消创建工作树（${cleanup.reason}）。请核查操作记录并重新选择工作区。`
  }
  await saveWorkspaceJournal(deps.store, record)
  return cleanup
}

function workspaceStartStatus(record: StoredOperation): WorkspaceStartStatus {
  const journal = record.intent.workspace
  assertWorkspaceJournal(journal)
  return {
    operation: { ...record.operation, acknowledged: record.acknowledged },
    phase: journal.phase,
    ...(journal.cancelled ? { cancelled: true } : {}),
    ...(journal.prepared ? { workspace: journal.prepared } : {}),
    ...(journal.launch ? { runId: journal.launch.runId, commandId: journal.launch.commandId } : {})
  }
}

export async function savePreparedWorkspace(
  identity: GitIdentity, deps: WorkspaceStartDependencies, record: StoredOperation
): Promise<void> {
  await saveWorkspaceJournal(deps.store, record)
  const prepared = record.intent.workspace?.prepared
  if (prepared?.dependencies && (prepared.dependencies.status === 'reused' || prepared.dependencies.reason === 'unknown'))
    await confirmDependencyPublication(deps.userData, identity, prepared.repositoryId)
}

/** Read-only Git/registry reconciliation. Never invokes the start callback or a Git write. */
export async function inspectWorkspaceStart(
  identity: GitIdentity, record: StoredOperation, deps: WorkspaceStartDependencies
): Promise<WorkspaceStartStatus> {
  const journal = record.intent.workspace
  assertWorkspaceJournal(journal)
  if (record.commonDir !== identity.commonDir || record.operation.repositoryId !== identity.id ||
    record.operation.action !== 'prepareWorkspace') throw new Error('准备操作不属于此仓库')
  if (journal.cancelled || (record.acknowledged && record.operation.status === 'unknown'))
    return workspaceStartStatus(record)
  if (journal.creationPending) {
    // A directory alone cannot distinguish a crash from a cancellation whose
    // final journal write failed. Do not authorize it for a lost-reply retry.
    if (record.operation.status !== 'unknown') {
      record.operation.status = 'unknown'
      record.operation.message = '工作树创建中断，无法确认是否已取消。请核查后重新选择工作区。'
      await saveWorkspaceJournal(deps.store, record)
    }
    return workspaceStartStatus(record)
  }
  if (journal.phase === 'git_requested') {
    try {
      const { target, prepared } = await verifyWorkspacePlan(deps.git, identity, journal.plan, record.operation.id)
      if (journal.plan.write === 'create') {
        if (deps.authorize(identity.root) !== identity.root) throw new Error('源项目授权已变化')
        if (journal.plan.snapshotId)
          await verifyWorktreeSnapshot(deps.git, identity, deps.userData, journal.plan.snapshotId, target)
        prepared.dependencies = await inspectWorktreeDependencies(deps.userData, target, deps.git)
        if (deps.authorize(identity.root) !== identity.root) throw new Error('核查期间源项目授权已变化')
      }
      journal.prepared = prepared
    } catch (error) {
      const status = workspaceStartStatus(record)
      return { ...status, operation: {
        ...status.operation, status: 'unknown', message: `目标尚未确认，不能重复创建或切换：${scMessage(error)}`
      } }
    }
    journal.phase = 'prepared'
    // A fork is complete once the worktree and snapshot are verified. A
    // first-send operation still needs a separate Provider registration.
    record.operation.status = journal.plan.snapshotId ? 'succeeded' : 'failed'
    record.operation.message = journal.plan.snapshotId
      ? '只读核查已确认从快照创建工作树'
      : '只读核查已确认工作区准备完成；Provider 尚未启动，再次发送只复用此目标'
    await savePreparedWorkspace(identity, deps, record)
  } else if (journal.phase === 'start_requested' && journal.prepared && journal.launch &&
    deps.registeredRun(journal.launch.runId, journal.prepared.cwd)) {
    journal.phase = 'registered'
    record.operation.status = 'succeeded'
    record.operation.message = '只读核查确认原 run 已登记；不会再启动一轮'
    await saveWorkspaceJournal(deps.store, record)
  }
  return workspaceStartStatus(record)
}
