import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { writeJsonAtomic } from '../../shared/turn-capture/io'
import type { ScCommitDraft, ScOperation, ScPrRef, ScReviewDraft } from '../../shared/source-control'
import { isScOperationAction } from '../../shared/desktop-workbench'
import { isWorktreeSnapshot } from '../../shared/worktree-snapshot'
import type { WorktreeSnapshotResult } from '../../shared/worktree-tools'
import { workspaceOperationIdPattern, type WorkspaceDependencyResult } from '../../shared/workspace-selection-input'
import { assertWorkspaceJournal, type WorkspaceJournal } from './workspace-journal'

export interface ScIntent {
  snapshot?: Exclude<WorktreeSnapshotResult, { action: 'fork' }>
  workspace?: WorkspaceJournal
  head?: string
  parent?: string | null
  tree?: string
  branch?: string
  target?: string
  repository?: string
  number?: number
  account?: string
}
export interface StoredOperation {
  version: 1
  commonDir: string
  operation: ScOperation
  requestHash: string
  intent: ScIntent
  acknowledged: boolean
}
const digest = (value: string): string => createHash('sha256').update(value).digest('hex')
export const operationIdPattern = workspaceOperationIdPattern

// Prior builds reject unfamiliar actions while loading all of "operations".
// A downgrade must still be able to open Git history after using snapshots.
const journalName = (action: ScOperation['action']) => action === 'worktreeSnapshot' ? 'snapshot-operations-v1' : 'operations'
// An older host would reconcile any git_requested JSON as a usable checkout.
// Keep new creations in one private file until the verified receipt is durable.
const pendingSuffix = '.worktree-v1'
const pendingCreation = (entry: StoredOperation) => entry.operation.action === 'prepareWorkspace' &&
  entry.intent.workspace?.plan.write === 'create' && entry.intent.workspace.phase === 'git_requested'

interface JournalEntry {
  file: string
  privateCreation: boolean
  record: StoredOperation
}

// A linked worktree's `.git` file points under `<commonDir>/worktrees`; a main checkout
// (including one with --separate-git-dir or a submodule) never does. Undefined means the
// legacy journal has no stored kind and the checkout could not be read; keep it hidden.
function isLinkedWorktreeCheckout(cwd: string, commonDir: string): boolean | undefined {
  try {
    const dotGit = join(cwd, '.git')
    const stat = statSync(dotGit)
    if (!stat.isFile()) return stat.isDirectory() ? false : undefined
    const match = /^gitdir:\s*(\S.*)$/m.exec(readFileSync(dotGit, 'utf8'))
    if (!match?.[1]) return undefined
    const inside = relative(join(realpathSync(commonDir), 'worktrees'), realpathSync(resolve(cwd, match[1].trim())))
    return inside !== '' && inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside)
  } catch {
    return undefined
  }
}

function matchingCompletion(pending: StoredOperation, completed: StoredOperation): boolean {
  const a = pending.intent.workspace
  const b = completed.intent.workspace
  return !!a && !a.cancelled && !!b && !!b.prepared && !b.cancelled &&
    completed.operation.action === 'prepareWorkspace' && completed.operation.status === 'succeeded' &&
    (b.phase === 'prepared' || b.phase === 'registered') &&
    pending.operation.repositoryId === completed.operation.repositoryId && pending.commonDir === completed.commonDir &&
    pending.requestHash === completed.requestHash && a.plan.write === 'create' && b.plan.write === 'create' &&
    a.plan.cwd === b.plan.cwd && a.plan.branchRef === b.plan.branchRef && a.plan.head === b.plan.head &&
    a.plan.worktreeId === b.plan.worktreeId && a.plan.snapshotId === b.plan.snapshotId
}

function decodeRecord(value: unknown): StoredOperation {
  if (typeof value !== 'object' || value === null) throw new Error('源代码管理操作日志格式错误')
  const record = value as Partial<StoredOperation>
  const op = record.operation
  if (
    record.version !== 1 ||
    typeof record.commonDir !== 'string' ||
    !isAbsolute(record.commonDir) ||
    !op ||
    typeof op !== 'object' ||
    !operationIdPattern.test(op.id) ||
    !/^[a-f0-9]{64}$/.test(op.repositoryId) ||
    !isScOperationAction(op.action) ||
    !['running', 'succeeded', 'failed', 'unknown'].includes(op.status) ||
    !Number.isFinite(op.startedAt) ||
    typeof op.message !== 'string' ||
    typeof record.requestHash !== 'string' ||
    !record.intent ||
    typeof record.intent !== 'object' ||
    typeof record.acknowledged !== 'boolean'
  )
    throw new Error('源代码管理操作日志损坏；停止新写入，不能当作没有恢复记录')
  if (op.action === 'prepareWorkspace') {
    assertWorkspaceJournal(record.intent.workspace)
    if (record.intent.workspace.prepared && record.intent.workspace.prepared.operationId !== op.id)
      throw new Error('工作区准备日志身份不一致')
  }
  if (op.action === 'worktreeSnapshot' && op.status === 'succeeded') {
    const result = record.intent.snapshot
    if (!(result?.action === 'delete' ||
        (result?.action === 'save' && isWorktreeSnapshot(result.snapshot) && !result.snapshot.automatic) ||
        (result?.action === 'restore' && isWorktreeSnapshot(result.backup) && result.backup.automatic)))
      throw new Error('快照操作日志损坏，不能复用原结果')
  }
  return record as StoredOperation
}

export class ScStore {
  readonly ready: Promise<void>
  private readonly records = new Map<string, StoredOperation>()
  private readonly writing = new Set<string>()
  private readonly privateCreations = new Set<string>()
  private readonly conflicts = new Map<string, Map<string, { record: StoredOperation; receipt: string }>>()
  private readonly draftWrites = new Map<string, Promise<void>>()
  private readonly directory: string

  constructor(userData: string) {
    this.directory = join(userData, 'source-control')
    this.ready = this.initialize()
    // Consumers await ready; attach a handler immediately to avoid an unhandled startup rejection.
    void this.ready.catch(() => {})
  }

  private async initialize(): Promise<void> {
    const files = []
    for (const name of ['operations', journalName('worktreeSnapshot')]) {
      const dir = join(this.directory, name)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      for (const file of await readdir(dir)) files.push({ journal: name, name: file })
    }
    if (files.length > 10_000) throw new Error('源代码管理日志超过上限，请先归档已完成操作')
    const groups = new Map<string, JournalEntry[]>()
    for (const { journal, name } of files.sort((a, b) => a.name.localeCompare(b.name))) {
      const privateCreation = journal === 'operations' && name.endsWith(pendingSuffix)
      if (!privateCreation && !name.endsWith('.json')) continue
      const id = name.slice(0, privateCreation ? -pendingSuffix.length : -5)
      if (!operationIdPattern.test(id)) throw new Error('操作日志包含无效文件名')
      const file = join(this.directory, journal, name)
      const record = decodeRecord(JSON.parse(await readFile(file, 'utf8')))
      if (record.operation.id !== id || journalName(record.operation.action) !== journal)
        throw new Error('操作日志身份不一致')
      if (privateCreation && (record.operation.action !== 'prepareWorkspace' || record.intent.workspace?.plan.write !== 'create'))
        throw new Error('工作树准备日志身份不一致')
      const entries = groups.get(id) ?? []
      entries.push({ file, record, privateCreation })
      groups.set(id, entries)
    }
    for (const [id, entries] of groups) {
      const selected = entries.length === 1 ? entries[0] : await this.resolveCollision(id, entries)
      if (!selected) continue
      const { record, file, privateCreation } = selected
      if (privateCreation) this.privateCreations.add(id)
      if (
        record.operation.action !== 'prepareWorkspace' &&
        ['succeeded', 'failed'].includes(record.operation.status) &&
        Date.now() - record.operation.startedAt > 30 * 86_400_000
      ) {
        await rm(file)
        continue
      }
      if (record.operation.status === 'running') {
        record.operation.status = 'unknown'
        record.operation.message = '应用在确认结果前退出；请只读核查，不自动重试'
        await writeJsonAtomic(file, record)
      }
      this.records.set(id, structuredClone(record))
    }
  }

  // An older host cannot see a pending creation. It may finish the same
  // request and write a regular receipt while the new host is not running.
  private async resolveCollision(id: string, entries: JournalEntry[]): Promise<JournalEntry | undefined> {
    const pending = entries.find(item => item.privateCreation)
    const normal = entries.find(item => !item.privateCreation)
    if (entries.length === 2 && pending && normal && matchingCompletion(pending.record, normal.record)) {
      await rm(pending.file).catch(() => undefined)
      return normal
    }
    // Preserve both originals. An acknowledgement is scoped to one owner and
    // the exact set of records. It never makes this ID eligible for reuse.
    const held = new Map<string, { record: StoredOperation; receipt: string }>()
    const fingerprint = digest(JSON.stringify(entries.map(item => item.record)))
    for (const { record } of entries) {
      const owner = record.operation.repositoryId
      if (held.has(owner)) continue
      const receipt = join(this.directory, 'conflict-reviews-v1', digest(fingerprint + owner) + '.json')
      const acknowledged = await readFile(receipt, 'utf8').then(value => value.trim() === JSON.stringify({ id }), () => false)
      held.set(owner, { receipt, record: {
        ...record, acknowledged,
        operation: {
          id, repositoryId: owner, action: record.operation.action, status: 'unknown', startedAt: record.operation.startedAt,
          message: '同一编号存在不同的操作记录，已保留原件。请核查工作区并使用新的操作。'
        }
      } })
    }
    this.conflicts.set(id, held)
  }

  async journalConflict(ref: { repositoryId: string; operationId: string }, acknowledge = false): Promise<ScOperation | undefined> {
    await this.ready
    const held = this.conflicts.get(ref.operationId)?.get(ref.repositoryId)
    if (!held) return
    if (acknowledge && !held.record.acknowledged) {
      await writeJsonAtomic(held.receipt, { id: ref.operationId }, { sync: true })
      held.record.acknowledged = true
    }
    return { ...held.record.operation, acknowledged: held.record.acknowledged }
  }

  private async persist(next: StoredOperation, prior?: StoredOperation): Promise<void> {
    const { id, action } = next.operation
    const folder = join(this.directory, journalName(action))
    const normal = join(folder, id + '.json')
    const pending = join(folder, id + pendingSuffix)
    const hold = pendingCreation(next)
    if (hold && prior && !this.privateCreations.has(id)) {
      // Hide the planned receipt before persisting cancellable Git work.
      await rename(normal, pending)
      this.privateCreations.add(id)
    }
    if (!hold && !this.privateCreations.has(id)) return writeJsonAtomic(normal, next)
    await writeJsonAtomic(pending, next)
    this.privateCreations.add(id)
    if (hold) return
    await rename(pending, normal)
    this.privateCreations.delete(id)
    const parent = await open(folder, 'r')
    try { await parent.sync() } finally { await parent.close() }
  }

  async save(record: StoredOperation): Promise<void> {
    await this.ready
    decodeRecord(record)
    const { id, action, repositoryId } = record.operation
    if (this.conflicts.has(id)) throw new Error('操作编号冲突，不能覆盖原始记录')
    const prior = this.records.get(id)
    // Repositories have independent write queues, but all journals share IDs.
    if (this.writing.has(id) || (prior && (prior.operation.action !== action ||
        prior.operation.repositoryId !== repositoryId || prior.commonDir !== record.commonDir ||
        prior.requestHash !== record.requestHash))) throw new Error('操作标识已被使用')
    if (!prior && this.records.size + this.writing.size >= 10_000)
      throw new Error('源代码管理日志已达上限，请先归档已完成操作')
    this.writing.add(id)
    try {
      const next = structuredClone(record)
      await this.persist(next, prior)
      this.records.set(id, next)
    } catch (error) {
      // A journal error stops dispatch even at an intermediate checkpoint.
      // Keep the last durable intent, but make it inspectable without restarting.
      if (prior?.operation.status === 'running') {
        prior.operation.status = 'unknown'
        prior.operation.message = '操作记录未能确认保存。请核查工作区，不要重复执行。'
      }
      throw error
    } finally { this.writing.delete(id) }
  }

  async get(id: string): Promise<StoredOperation | undefined> {
    await this.ready
    if (this.conflicts.has(id)) throw new Error('操作编号冲突，请核查并重新选择工作区')
    const record = this.records.get(id)
    return record ? structuredClone(record) : undefined
  }

  async list(repositoryId: string): Promise<StoredOperation[]> {
    await this.ready
    const conflicts = [...this.conflicts.values()].flatMap(group => group.get(repositoryId)?.record ?? [])
    return [...this.records.values(), ...conflicts]
      .filter((record) => record.operation.repositoryId === repositoryId)
      .sort((a, b) => b.operation.startedAt - a.operation.startedAt)
      .map((record) => structuredClone(record))
  }

  async recentWorktrees(commonDir: string): Promise<string[]> {
    await this.ready
    return [...new Set([...this.records.values()]
      .filter(record => record.commonDir === commonDir && record.intent.workspace?.phase === 'registered')
      .sort((a, b) => b.operation.startedAt - a.operation.startedAt)
      .flatMap(record => record.intent.workspace?.prepared ? [record.intent.workspace.prepared.worktreeId] : []))]
  }

  creation(repositoryId: string, root: string): { sourceId: string; dependencies?: WorkspaceDependencyResult } | undefined {
    for (const record of this.records.values()) {
      const work = record.intent.workspace
      if (record.operation.action === 'prepareWorkspace' && work?.plan.write === 'create' &&
          work.prepared?.repositoryId === repositoryId && work.prepared.cwd === root)
        return { sourceId: record.operation.repositoryId, dependencies: structuredClone(work.prepared.dependencies) }
    }
    return undefined
  }

  // Exact canonical target proven by a completed prepare journal; grants only this directory.
  isPreparedTarget(canonical: string, after?: number): boolean {
    for (const record of this.records.values()) {
      if (record.operation.action !== 'prepareWorkspace') continue
      const journal = record.intent.workspace
      if (journal?.prepared?.cwd === canonical && journal.prepared.repositoryId !== record.operation.repositoryId &&
        journal.plan.cwd === canonical &&
        ['prepared', 'start_requested', 'registered'].includes(journal.phase) &&
        (after === undefined || record.operation.startedAt > after)) return true
    }
    return false
  }

  // Compare against the recorded canonical target. Resolving it again could follow a replaced symlink.
  isPreparedWorktree(canonical: string): boolean {
    for (const record of this.records.values()) {
      if (record.operation.action !== 'prepareWorkspace') continue
      const journal = record.intent.workspace
      if (journal?.prepared?.cwd === canonical && journal.prepared.repositoryId !== record.operation.repositoryId &&
        journal.plan.cwd === canonical &&
        ['prepared', 'start_requested', 'registered'].includes(journal.phase)) {
        // A prepared target whose identity differs from the source is a run directory only
        // when it is a linked worktree. Selecting the main checkout from a linked-worktree
        // project also changes identity, but that checkout is still the repository's project.
        if (journal.plan.write === 'create') return true
        const linked = journal.prepared.worktreeKind === undefined
          ? isLinkedWorktreeCheckout(canonical, record.commonDir)
          : journal.prepared.worktreeKind === 'linked'
        if (linked !== false) return true
      }
    }
    return false
  }

  async unresolved(commonDir: string, exceptOperationId?: string): Promise<boolean> {
    await this.ready
    for (const group of this.conflicts.values()) {
      for (const { record } of group.values())
        if (record.commonDir === commonDir && !record.acknowledged) return true
    }
    return [...this.records.values()].some(
      (record) =>
        record.commonDir === commonDir &&
        record.operation.id !== exceptOperationId &&
        !record.acknowledged &&
        ['running', 'unknown'].includes(record.operation.status)
    )
  }

  private draftPath(ref: ScPrRef): string {
    return join(
      this.directory,
      'drafts',
      `${digest(`${ref.repositoryId}\0${ref.repository}\0${ref.number}`)}.json`
    )
  }

  saveDraft(draft: ScReviewDraft): Promise<void> {
    return this.saveDraftFile(this.draftPath(draft), draft)
  }

  saveCommitDraft(draft: ScCommitDraft): Promise<void> {
    return this.saveDraftFile(join(this.directory, 'drafts', `commit-${draft.repositoryId}.json`), draft)
  }

  loadCommitDraft(repositoryId: string): Promise<unknown | null> {
    return this.loadDraftFile(join(this.directory, 'drafts', `commit-${repositoryId}.json`))
  }

  private async saveDraftFile(path: string, draft: ScReviewDraft | ScCommitDraft): Promise<void> {
    await this.ready
    const previous = this.draftWrites.get(path) ?? Promise.resolve()
    const write = previous.then(() => writeJsonAtomic(path, draft))
    const settled = write.then(
      () => {},
      () => {}
    )
    this.draftWrites.set(path, settled)
    void settled.then(() => {
      if (this.draftWrites.get(path) === settled) this.draftWrites.delete(path)
    })
    await write
  }

  async flushDrafts(): Promise<void> {
    await Promise.all([...this.draftWrites.values()])
  }

  loadDraft(ref: ScPrRef): Promise<unknown | null> {
    return this.loadDraftFile(this.draftPath(ref))
  }

  private async loadDraftFile(path: string): Promise<unknown | null> {
    await this.ready
    await this.draftWrites.get(path)
    try {
      return JSON.parse(await readFile(path, 'utf8'))
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
      throw new Error('审查草稿无法读取；不会显示为不存在或覆盖它')
    }
  }
}
