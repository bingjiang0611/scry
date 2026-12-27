import { createHash, randomUUID } from 'node:crypto'
import type { AgentStartResult, NormalizedAgentStartRequest } from '../../shared/runtime'
import {
  WORKSPACE_START_CANCELLED_CODE,
  type PreparedWorkspace,
  type WorkspacePrepareProgress,
  type WorkspaceStartSelection
} from '../../shared/workspace-selection'
import type { WorktreeSnapshot } from '../../shared/worktree-snapshot'
import type { GitIdentity, ScGit } from './git'
import { failedGitChild, scMessage } from './process'
import type { ScStore } from './store'
import { assertWorkspaceJournal, type WorkspaceJournal } from './workspace-journal'
import { planWorkspace, verifyWorkspaceIntent, verifyWorkspacePlan } from './workspace-plan'
import { createWorkspaceWorktree, switchWorkspaceBranch } from './workspace-git'
import { createWorkspaceProgressReporter } from './workspace-progress'
import { applyWorktreeSnapshot, verifyWorktreeSnapshot } from './worktree-snapshots'
import { prepareWorktreeDependencies, verifyDependencyPublication } from './workspace-dependencies'
import {
  cancelWorkspaceCreation, cleanupWorkspaceCreation, inspectWorkspaceStart, JournalPersistenceError,
  savePreparedWorkspace, saveWorkspaceJournal as save, type CreationPhase
} from './workspace-start-recovery'

export { inspectWorkspaceStart }

export class WorkspaceStartCancelledError extends Error {
  readonly code = WORKSPACE_START_CANCELLED_CODE
  constructor(message = '已取消创建 worktree') {
    super(`${WORKSPACE_START_CANCELLED_CODE}:${message}`)
  }
}

export interface WorkspaceStartOptions {
  snapshot?: WorktreeSnapshot
  signal?: AbortSignal
  onProgress?: (progress: WorkspacePrepareProgress) => void
  onCancellableChange?: (cancellable: boolean) => void
}

export type WorkspaceStartRequest = NormalizedAgentStartRequest & {
  workspace: WorkspaceStartSelection
  cwd: string
  commandId: string
}

export interface WorkspacePrepareRequest {
  workspace: WorkspaceStartSelection
  cwd: string
}

type WorkspaceRunOutcome =
  | { kind: 'prepared'; workspace: PreparedWorkspace }
  | { kind: 'started'; result: AgentStartResult }

export type StartPreparedWorkspace = (
  workspace: PreparedWorkspace,
  runId: string,
  /** Only this host callback may bridge the held commonDir reservation to runs.register. */
  admit: (register: () => void) => Promise<void>
) => Promise<AgentStartResult>

/**
 * How far an unsettled run reaches into a planned write. A run whose cwd cannot be
 * resolved to a repository blocks every scope, because it cannot be proved unrelated.
 * `repository` matches the source-control panel's own mutations; `root` is one worktree.
 */
export type WorkspaceBusyScope =
  | { kind: 'repository' }
  | { kind: 'unknownCwd' }
  | { kind: 'root'; root: string }

export interface WorkspaceStartDependencies {
  git: ScGit
  store: ScStore
  userData: string
  busy: (scope: WorkspaceBusyScope) => Promise<boolean>
  authorize: (cwd: string) => string
  registeredRun: (runId: string, cwd: string) => boolean
}

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** The caller owns SourceControlService.exclusive for the entire awaited function. */
async function runWorkspace(
  identity: GitIdentity, request: WorkspaceStartRequest | WorkspacePrepareRequest,
  deps: WorkspaceStartDependencies, start: StartPreparedWorkspace | undefined, requestedRunId: string | undefined,
  options: WorkspaceStartOptions, prepareOnly: boolean
): Promise<WorkspaceRunOutcome> {
  const { workspace: selection } = request
  const { snapshot } = options
  if (snapshot && (!prepareOnly || selection.intent.kind !== 'newWorktree'))
    throw new Error('快照只能用于新建 worktree')
  const progress = createWorkspaceProgressReporter(identity, selection, options.onProgress)
  if (options.signal?.aborted) {
    progress.stage('cancelled', { cancellable: false, message: '已取消创建 worktree' }, '在执行前已取消')
    throw new WorkspaceStartCancelledError('在执行前已取消')
  }
  const launchRequest = request as WorkspaceStartRequest
  const requestHash = prepareOnly
    ? digest({ selection, cwd: request.cwd, prepareOnly: true, snapshotId: snapshot?.id })
    : digest({ selection, cwd: request.cwd, providerId: launchRequest.providerId, agentProfileId: launchRequest.agentProfileId })
  // Hash the normalized, bounded payload once; do not persist prompt/attachment bodies in the Git journal.
  const launchHash = prepareOnly ? '' : digest({ ...launchRequest, commandId: undefined })
  let record = await deps.store.get(selection.operationId)
  if (record && (record.requestHash !== requestHash || record.operation.repositoryId !== identity.id ||
    record.commonDir !== identity.commonDir || record.operation.action !== 'prepareWorkspace'))
    throw new Error('操作标识已用于另一个工作区请求；不会复用或覆盖原结果')
  if (await deps.store.unresolved(identity.commonDir, selection.operationId))
    throw new Error('同一仓库有未确认操作，请先只读核查')
  if (record) {
    assertWorkspaceJournal(record.intent.workspace)
    if (record.intent.workspace.cancelled) throw new Error(record.operation.message)
    if (record.acknowledged && record.operation.status === 'unknown')
      throw new Error('此操作已人工核查，不会重新派发。请重新选择工作区。')
    await verifyWorkspaceIntent(identity, request.cwd, selection, record.intent.workspace.plan, deps.userData, snapshot)
    await inspectWorkspaceStart(identity, record, deps)
    const prior = record.intent.workspace!
    if (prior.phase === 'registered') {
      if (prepareOnly) throw new Error('这个工作区准备请求已经启动了会话；请直接查看原对话')
      if (prior.launch?.requestHash !== launchHash) throw new Error('这个工作区准备请求已经启动了另一条消息；请保留当前草稿并查看原 run')
      return { kind: 'started', result: { runId: prior.launch.runId, workspace: prior.prepared! } }
    }
    if (prior.phase === 'git_requested' || prior.phase === 'start_requested')
      throw new Error('先前准备或启动的结果仍未知；只允许核查，不会重新派发')
  }
  progress.stage('preparing', { workspacePrepared: false, cancellable: true },
    selection.intent.kind === 'newWorktree'
      ? `准备分支 ${selection.intent.newBranch}（基准 ${selection.intent.base.name.replace(/^refs\/(heads|remotes)\//, '')}）`
      : undefined)
  if (!record || record.intent.workspace?.phase === 'planned') {
    const plan = await planWorkspace(deps.git, identity, request.cwd, selection, deps.userData, snapshot)
    record = {
      version: 1, commonDir: identity.commonDir, requestHash, acknowledged: false,
      operation: {
        id: selection.operationId, repositoryId: identity.id, action: 'prepareWorkspace',
        status: 'running', startedAt: record?.operation.startedAt ?? Date.now(), message: '准备工作区，尚未执行 Git 写入'
      },
      intent: { workspace: { phase: 'planned', plan } }
    }
    await save(deps.store, record)
  }
  const journal: WorkspaceJournal = record.intent.workspace!
  let registered = false
  let registrationDispatched = false
  let admissionCalled = false
  let creation: CreationPhase = 'none'
  let preparedThisCall: PreparedWorkspace | undefined
  try {
    if (options.signal?.aborted) throw new WorkspaceStartCancelledError()
    const createAtPlanned = journal.phase === 'planned' && journal.plan.write === 'create'
    const targetIdentity = createAtPlanned ? undefined : await deps.git.identity(journal.plan.cwd)
    // Wait only for runs this write can actually collide with. A create adds a branch and a
    // directory and rewrites no existing checkout, so runs in other worktrees must not hold it
    // back; Scry still serializes its own Git writes through the commonDir reservation. A switch
    // rewrites the checkout it planned for, and a reuse must not double-drive the worktree it
    // starts in.
    if (await deps.busy(createAtPlanned ? { kind: 'unknownCwd' } : { kind: 'root', root: targetIdentity!.root }))
      throw new Error('目标工作区或同一仓库的 Git 写入仍被运行/收口占用；草稿已保留')
    if (options.signal?.aborted) throw new WorkspaceStartCancelledError()
    if (journal.phase === 'planned') {
      if (journal.plan.write !== 'none') {
        journal.phase = 'git_requested'
        if (journal.plan.write === 'create') journal.creationPending = true
        record.operation.message = 'Git 准备已派发；结果未知时不重试'
        await save(deps.store, record)
        if (journal.plan.write === 'create') {
          creation = 'running'
          progress.detail(`目标目录 ${journal.plan.cwd}`)
          try {
            await createWorkspaceWorktree(deps.git, identity, journal.plan.cwd,
              journal.plan.branchRef!.slice('refs/heads/'.length), journal.plan.head!, {
                signal: options.signal,
                onMetadataReady: () => {
                  progress.stage('checking_out', { workspacePrepared: true, cancellable: true }, '工作区元数据已创建，开始检出文件')
                },
                onCheckoutProgress: (checkout) => progress.checkout(checkout),
                onDetail: (line) => progress.detail(line)
              })
            creation = 'checkedOut'
          } catch (error) {
            creation = failedGitChild(error)
            throw error
          }
        } else {
          await switchWorkspaceBranch(deps.git, identity, {
            kind: 'local', name: journal.plan.branchRef!, head: journal.plan.head!
          })
        }
      }
      if (options.signal?.aborted) throw new WorkspaceStartCancelledError()
      progress.stage('verifying', { workspacePrepared: true, cancellable: true }, '正在校验 worktree 与目标分支')
      const { target, prepared } = await verifyWorkspacePlan(deps.git, identity, journal.plan, selection.operationId)
      preparedThisCall = prepared
      if (creation === 'checkedOut') {
        if (snapshot) {
          if (options.signal?.aborted) throw new WorkspaceStartCancelledError()
          if (deps.authorize(identity.root) !== identity.root) throw new Error('源项目授权已变化')
          options.onCancellableChange?.(false)
          progress.stage('verifying', { cancellable: false }, '正在写入快照')
          await applyWorktreeSnapshot(deps.git, identity, deps.userData, snapshot.id, target)
          creation = 'snapshotApplied'
          const applied = await verifyWorkspacePlan(deps.git, identity, journal.plan, selection.operationId)
          if (target.id !== applied.target.id) throw new Error('应用快照后目标 worktree 身份已变化')
        }
        progress.stage('dependencies', { cancellable: !snapshot }, '正在检查可复用的依赖')
        if (options.signal?.aborted) throw new WorkspaceStartCancelledError()
        if (deps.authorize(identity.root) !== identity.root) throw new Error('源项目授权已变化')
        const dependencies = await prepareWorktreeDependencies({
          git: deps.git, userData: deps.userData, source: identity, target, signal: options.signal, authorize: deps.authorize,
          parentId: deps.store.creation(identity.id, identity.root)?.sourceId,
          beforePublish: () => {
            options.onCancellableChange?.(false)
            progress.stage('dependencies', { cancellable: false }, '副本已核对，正在写入工作树')
          }
        })
        if (options.signal?.aborted) throw new WorkspaceStartCancelledError()
        progress.stage('verifying', dependencies.status === 'skipped' ? { dependencies } : {}, '正在复核工作区')
        const verified = await verifyWorkspacePlan(deps.git, identity, journal.plan, selection.operationId)
        if (target.id !== verified.target.id || deps.authorize(identity.root) !== identity.root)
          throw new Error('工作区身份或源项目授权已变化')
        if (snapshot) await verifyWorktreeSnapshot(deps.git, identity, deps.userData, snapshot.id, verified.target)
        if (dependencies.status === 'reused') {
          await verifyDependencyPublication(deps.git, deps.userData, verified.target)
          if (deps.authorize(identity.root) !== identity.root) throw new Error('源项目授权已变化')
        }
        preparedThisCall = verified.prepared
        preparedThisCall.dependencies = dependencies
      }
      if (options.signal?.aborted) throw new WorkspaceStartCancelledError()
      if (journal.creationPending) {
        // Persist the end of the cancellation window before a recoverable
        // completion. An interrupted cancellation must not look like success.
        options.onCancellableChange?.(false)
        delete journal.creationPending
        await save(deps.store, record)
      }
      journal.prepared = preparedThisCall
      journal.phase = 'prepared'
      if (!prepareOnly) {
        record.operation.message = '工作区已确认；正在重验 authority、trust 与基线，Provider 尚未启动'
        await savePreparedWorkspace(identity, deps, record)
      }
    }
    if (options.signal?.aborted) throw new WorkspaceStartCancelledError()
    // A replay must re-read the plan. Registration still rechecks it in admit.
    const target = preparedThisCall ?? (await verifyWorkspacePlan(deps.git, identity, journal.plan, selection.operationId)).prepared
    if (journal.prepared?.dependencies) target.dependencies = journal.prepared.dependencies
    if (options.signal?.aborted) throw new WorkspaceStartCancelledError()
    if (prepareOnly) {
      options.onCancellableChange?.(false)
      journal.phase = 'prepared'
      delete journal.launch
      record.operation.status = 'succeeded'
      record.operation.message = snapshot ? '已从快照创建 worktree' : '工作区已准备；发送将继续'
      await savePreparedWorkspace(identity, deps, record)
      progress.stage('completed', { workspacePrepared: true, cancellable: false, dependencies: target.dependencies })
      return { kind: 'prepared', workspace: target }
    }
    if (!start) throw new Error('工作区启动缺少启动回调')
    options.onCancellableChange?.(false)
    // Do not notify observers between the final dependency check and handoff.
    if (target.dependencies?.status !== 'reused')
      progress.stage('verifying', { workspacePrepared: true, cancellable: false, dependencies: target.dependencies }, '工作区已就绪，正在启动会话')
    const runId = requestedRunId ?? `run-workspace-${randomUUID()}`
    const result = await start(target, runId, async register => {
      if (admissionCalled) throw new Error('工作区预留只能登记一个 run')
      admissionCalled = true
      await verifyWorkspacePlan(deps.git, identity, journal.plan, selection.operationId)
      // 上一行的 verifyWorkspacePlan 已经证明 realpath(plan.cwd) === target.root，所以这里直接用
      // target.cwd 作为 root 判定占用，不再为一个字符串多解析一次仓库身份。
      if (await deps.busy({ kind: 'root', root: target.cwd })) throw new Error('登记前目标工作区已被占用')
      journal.launch = { commandId: launchRequest.commandId, requestHash: launchHash, runId }
      journal.phase = 'start_requested'
      record!.operation.status = 'running'
      record!.operation.message = '启动意图已保存；等待 run 登记，不重复启动'
      await save(deps.store, record!)
      // Synchronous authority recheck and registration: no await may open a gap here.
      if (deps.authorize(target.cwd) !== target.cwd) throw new Error('登记前工作区授权已变化')
      registrationDispatched = true
      register()
      registered = true
    })
    if (!registered || result.runId !== runId) throw new Error('启动回调未登记预留的 run；不能宣称启动成功')
    journal.phase = 'registered'
    record.operation.status = 'succeeded'
    record.operation.message = '工作区与新 run 已绑定；Provider 的执行结果由该轮记录证明'
    try {
      await save(deps.store, record)
    } catch (error) {
      if (!(error instanceof JournalPersistenceError)) throw error
      // start_requested was durably saved before synchronous registration. The
      // Provider run is now authoritative; read-only inspection can reconcile
      // this bookkeeping write without replaying Git or Provider work.
      console.warn('[scry] workspace registration journal remains recoverable:', error.message)
    }
    progress.stage('completed', { workspacePrepared: true, cancellable: false, dependencies: target.dependencies })
    return { kind: 'started', result: { ...result, workspace: target } }
  } catch (error) {
    if (error instanceof JournalPersistenceError) throw error
    if (options.signal?.aborted && !registrationDispatched && journal.phase !== 'start_requested') {
      options.onCancellableChange?.(false)
      if (creation !== 'none' && journal.plan.write === 'create' && journal.plan.branchRef && journal.plan.head) {
        progress.stage('cancelling', { cancellable: false }, '正在中止并清理未完成的 worktree…')
        const cleanup = await cancelWorkspaceCreation(identity, deps, record, creation)
        if (cleanup.cleaned) {
          progress.stage('cancelled', { cancellable: false, message: record.operation.message }, record.operation.message)
          throw new WorkspaceStartCancelledError()
        }
        progress.stage('cancelled', { cancellable: false, message: record.operation.message }, cleanup.reason)
        throw new Error(record.operation.message)
      }
      record.operation.status = 'failed'
      record.operation.message = '已取消创建 worktree；尚未执行 Git 写入'
      await save(deps.store, record)
      progress.stage('cancelled', { cancellable: false, message: record.operation.message })
      throw new WorkspaceStartCancelledError()
    }
    options.onCancellableChange?.(false)
    delete journal.creationPending
    if (!registrationDispatched && journal.phase === 'start_requested') {
      journal.phase = 'prepared'
      delete journal.launch
    }
    if (snapshot && creation === 'checkedOut' && preparedThisCall && journal.phase === 'git_requested' &&
      (await cleanupWorkspaceCreation(identity, deps, journal.plan, selection.operationId, true)).cleaned) {
      journal.phase = 'planned'
    }
    record.operation.status = registrationDispatched || journal.phase === 'git_requested' ? 'unknown' : 'failed'
    record.operation.message = `${scMessage(error)}${journal.phase === 'prepared' ? '；已准备的工作区保留，再次发送将复用它' : ''}`
    await save(deps.store, record)
    progress.stage('failed', { cancellable: false, message: record.operation.message })
    throw error
  }
}

export async function startWorkspace(
  identity: GitIdentity, request: WorkspaceStartRequest,
  deps: WorkspaceStartDependencies, start: StartPreparedWorkspace, requestedRunId?: string,
  options: WorkspaceStartOptions = {}
): Promise<AgentStartResult> {
  const outcome = await runWorkspace(identity, request, deps, start, requestedRunId, options, false)
  if (outcome.kind !== 'started') throw new Error('工作区准备未启动会话')
  return outcome.result
}

export async function prepareWorkspace(
  identity: GitIdentity, request: WorkspacePrepareRequest,
  deps: WorkspaceStartDependencies, options: WorkspaceStartOptions = {}
): Promise<PreparedWorkspace> {
  const outcome = await runWorkspace(identity, request, deps, undefined, undefined, options, true)
  if (outcome.kind !== 'prepared') throw new Error('工作区准备未返回目标')
  return outcome.workspace
}
