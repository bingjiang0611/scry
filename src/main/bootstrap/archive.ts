import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { link, lstat, mkdir, mkdtemp, readdir, rename, rm, rmdir, unlink } from 'node:fs/promises'
import { join, relative } from 'node:path'
import {
  readTraceArchiveAsync,
  upsertTraceArchiveTurnAsync,
  type TraceArchiveTurn
} from '../transcript-archive'
import { traceArchiveMetadataDir, traceArchiveTurnDir, trustedOwnedParent } from '../transcript-archive-paths'
import { markTraceArchiveCatalogIndexDirty } from '../transcript-archive-catalog'
import { externalizeTraceDiffPatches } from '../trace-diff-content'
import { restoreTraceArchiveTurn } from '../session-history'
import { attachmentRunDir, prepareRunAttachments, storeAttachmentReference } from '../attachment-store'
import { isDiffPreviewStage, type TraceEvent } from '../../shared/trace'
import type { AgentInputAttachment, RuntimeProvider } from '../../shared/runtime'
import type { ProviderId } from '../../shared/provider'
import { aggregateTurnEvidence } from '../../shared/turn-capture/aggregate'
import { persistTraceTurnProgress, isProviderlessTerminalTurn } from '../trace-turn-progress'
import { canonicalOrObservedTurnTiming, type TurnTiming } from '../../shared/turn-capture/turn-timing'
import { deleteTraceTurnProgress } from '../trace-turn-progress'
import { storageUserDataDir } from '../storage-paths'

export interface ArchiveTraceTurnArgs {
  agentProfileId: string | null
  providerId: ProviderId
  runtimeProvider: RuntimeProvider
  cwd: string | undefined
  sessionId: string | undefined
  providerTurnId?: string
  forkTurnId?: string
  runId: string
  userText: string
  attachments?: AgentInputAttachment[]
  items: TraceEvent[]
  done: boolean
  status: 'completed' | 'failed' | 'cancelled' | 'interrupted'
  error?: string
  errorHint?: string
  observedTiming?: TurnTiming
  beforePersist?: () => Promise<void>
}

/** Publish the canonical turn directory last. Auxiliary files are linked without replacement;
 * a rollback owns only the exact files it linked, never a whole session or another writer's data. */
async function publishForkArchive(userDataDir: string, stage: string, turns: string, auxiliary: string[]): Promise<void> {
  const owned: Array<{ path: string; stat: BigIntStats }> = []
  const reserve = async (dir: string) => {
    const path = join(userDataDir, relative(stage, dir))
    trustedOwnedParent(userDataDir, path, true)
    await mkdir(path, { mode: 0o700 })
    owned.push({ path, stat: await lstat(path, { bigint: true }) })
    return path
  }
  try {
    const destination = await reserve(turns)
    for (const dir of auxiliary) {
      const target = await reserve(dir)
      for (const file of await readdir(dir)) {
        const source = join(dir, file)
        const path = join(target, file)
        const stat = await lstat(source, { bigint: true })
        if (!stat.isFile()) throw new Error('分支归档包含无效文件')
        await link(source, path)
        owned.push({ path, stat })
      }
    }
    // A competing writer that populated the reservation makes rename fail on macOS and Linux.
    await rename(turns, destination)
  } catch (error) {
    const failures: unknown[] = []
    for (const { path, stat } of owned.reverse()) {
      try {
        trustedOwnedParent(userDataDir, path, false)
        const current = await lstat(path, { bigint: true })
        if (current.dev !== stat.dev || current.ino !== stat.ino) continue
        if (stat.isDirectory()) await rmdir(path)
        else if (current.mtimeNs === stat.mtimeNs && current.size === stat.size) await unlink(path)
      } catch (cleanup) {
        const code = (cleanup as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ENOTEMPTY') failures.push(cleanup)
      }
    }
    if (failures.length) throw new AggregateError([error, ...failures], '分支归档写入和清理均失败')
    throw new Error('无法发布分支归档，目标已存在或写入失败', { cause: error })
  }
  markTraceArchiveCatalogIndexDirty(userDataDir)
}

export async function cloneForkArchiveTurns(args: {
  turns: TraceArchiveTurn[]
  targetSessionId: string
  providerId: ProviderId
  runtimeProvider: RuntimeProvider
  cwd: string
}): Promise<void> {
  const userDataDir = storageUserDataDir()
  const { cwd, targetSessionId: sessionId, providerId } = args
  const target = { cwd, sessionId, providerId }
  if (await readTraceArchiveAsync({ ...target, userDataDir }, undefined, true)) throw new Error('分支目标归档已存在')
  const stage = await mkdtemp(join(userDataDir, '.fork-archive-'))
  const auxiliary: string[] = []
  try {
    for (const source of args.turns) {
      const runId = `fork-${createHash('sha256')
        .update(`${args.targetSessionId}\0${source.runId}`)
        .digest('hex')
        .slice(0, 24)}`
      const restored = restoreTraceArchiveTurn(source, { userDataDir })
      if ((restored.attachments?.length ?? 0) < (source.attachments?.length ?? 0)) throw new Error('分支归档的附件不完整')
      const attachments = prepareRunAttachments(stage, runId, restored.attachments ?? [], target)
      if (attachments.length) auxiliary.push(attachmentRunDir(stage, runId)!)
      // Diff bodies are shared by the workspace. Their references must outlive the staging root.
      const { turn } = await externalizeTraceDiffPatches(userDataDir, cwd, {
        ...source, runId, attachments, items: source.items.map(event => ({ ...event, runId }))
      })
      const ok = await upsertTraceArchiveTurnAsync({
        ...target, runtimeProvider: args.runtimeProvider, userDataDir: stage, turn
      })
      if (!ok) throw new Error('Scry 无法复制分支前缀归档')
    }
    const turns = traceArchiveTurnDir(stage, cwd, sessionId, providerId)
    auxiliary.push(traceArchiveMetadataDir(stage, cwd, sessionId, providerId))
    if ((await readdir(turns)).length !== args.turns.length) throw new Error('分支归档缺少轮次')
    await publishForkArchive(userDataDir, stage, turns, auxiliary)
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

export function observedTurnTiming(startedAt: string | undefined, completedAt: string): TurnTiming | undefined {
  if (!startedAt) return undefined
  const started = Date.parse(startedAt)
  const completed = Date.parse(completedAt)
  if (!Number.isFinite(started) || !Number.isFinite(completed)) return undefined
  return { startedAt, completedAt, durationMs: Math.max(0, completed - started) }
}

export function buildTraceArchiveTurn(args: ArchiveTraceTurnArgs): {
  turn: TraceArchiveTurn
  timing: TurnTiming | null
} {
  // 运行中 Diff 预览只服务实时 UI：它是终态同一条 Git capture 的临时重算，
  // 落盘会在 archive 对账里重复计入 diff 证据，也会让重启后回放出过期临时快照。
  const persistedItems = args.items
    .filter((event) => !(event.kind === 'harness' && isDiffPreviewStage(event.stage)))
    .map((event) => {
      const { hookConfiguredCommands: _currentConfig, ...persisted } = event
      return persisted
    })
  const turnEvidence = aggregateTurnEvidence({
    userText: args.userText,
    events: persistedItems,
    source: 'scry_provider_adapter'
  })
  const timing = canonicalOrObservedTurnTiming(persistedItems, args.providerId, args.status, args.observedTiming)
  return {
    timing,
    turn: {
      agentProfileId: args.agentProfileId,
      runId: args.runId,
      ...(args.providerTurnId ? { providerTurnId: args.providerTurnId } : {}),
      ...(args.forkTurnId ? { forkTurnId: args.forkTurnId } : {}),
      userText: args.userText,
      attachments: args.attachments?.map((attachment) =>
        storeAttachmentReference(storageUserDataDir(), args.runId, attachment)
      ),
      items: persistedItems,
      turnEvidence,
      done: args.done,
      status: args.status,
      error: args.error,
      errorHint: args.errorHint,
      ...(timing ?? {}),
      ts: timing ? Date.parse(timing.completedAt) : Date.now()
    }
  }
}

export async function persistTerminalProgress(args: ArchiveTraceTurnArgs): Promise<void> {
  await args.beforePersist?.()
  const { turn } = buildTraceArchiveTurn(args)
  const archiveCwd = args.cwd ?? ''
  if (!args.sessionId) {
    // Provider 在产出任何内容前就失败时没有原生 session 可恢复；不能把这类失败（参数/权限
    // 校验、CLI 缺失、pinned recorder CLI 版本不符）持久化成永久 pending，否则用户修正环境后
    // 仍无法开始下一轮。
    if (isProviderlessTerminalTurn(turn)) return
    return
  }
  await persistTraceTurnProgress({
    userDataDir: storageUserDataDir(),
    cwd: archiveCwd,
    sessionId: args.sessionId,
    providerId: args.providerId,
    runtimeProvider: args.runtimeProvider,
    turn
  })
}

export async function archiveTraceTurn(args: ArchiveTraceTurnArgs): Promise<void> {
  await args.beforePersist?.()
  const archiveCwd = args.cwd ?? ''
  if (!args.sessionId) {
    if (isProviderlessTerminalTurn(args)) return
    return
  }
  const { turn } = buildTraceArchiveTurn(args)
  const ok = await upsertTraceArchiveTurnAsync({
    cwd: archiveCwd,
    sessionId: args.sessionId,
    providerId: args.providerId,
    runtimeProvider: args.runtimeProvider,
    userDataDir: storageUserDataDir(),
    turn
  })
  if (!ok) throw new Error(`trace archive write failed for ${args.runId}`)
  await deleteTraceTurnProgress(storageUserDataDir(), args.runId)
}
