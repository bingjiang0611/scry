import { qualifyEmptyRepositoryDiffs } from './late-repository-baseline.js'
import { readdir, realpath, rm, rmdir } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import type { TraceEvent, TurnDiffSnapshot } from '../../shared/trace.js'
import type { GitAfterTree, GitTurnDiffCapture } from './git-capture.js'
import type { RecorderEnablement } from './config.js'
import type { RecorderFrozenDiff, RecorderOpenTurnState, RecorderSessionState } from './runtime-state.js'
import { beginGitTurnDiff, preserveAfterStorage } from './git-capture.js'
import { TURN_DIFF_BEGIN_DEADLINE_MS } from './git-command.js'
import { limitTurnDiffPatchBytes, finishGitTurnDiff } from './git.js'
import { REPOSITORY_REMOTE_RETRY, retryMissingRepositoryRemotes } from './git-repository-location.js'
import { turnChangeHints } from './change-journal.js'
import { persistTurnDiffContent } from './recorder-turn-state.js'
import { writeJsonAtomic } from './io.js'
import { recorderOpenPath, recorderSessionRoot } from './runtime-state.js'
import { editedAbsolutePaths, nearestRepositoryRoot } from './session-capture-discovery.js'
import { CAPTURE_REPOSITORY_LIMIT, updateCaptureRepositories } from './session-capture-repositories.js'

export function segmentCaptureDir(sessionRoot: string, generation: number): string {
  return join(sessionRoot, 'segment-captures', String(generation))
}

export interface FrozenDiffCollector {
  option(repository: string): (after: GitAfterTree) => void
  list(): RecorderFrozenDiff[]
}

export function frozenDiffCollector(captures: GitTurnDiffCapture[]): FrozenDiffCollector {
  const byRepository = new Map<string, RecorderFrozenDiff>()
  const frozen: RecorderFrozenDiff[] = []
  return {
    option(repository) {
      const capture = captures.find(candidate => candidate.requestedRoot === repository || candidate.repoRoot === repository)
      return (after) => {
        if (byRepository.has(repository)) return
        if (!after.objectDir || !capture?.tempDir) return
        const entry: RecorderFrozenDiff = {
          requestedRoot: repository,
          ...(capture.repoRoot ? { repoRoot: capture.repoRoot } : {}),
          ...(capture.scope ? { scope: capture.scope } : {}),
          tree: after.tree,
          at: after.afterAt,
          objectDir: after.objectDir,
          tempDir: capture.tempDir,
          ...(after.alternateObjectDirs ? { alternateObjectDirs: after.alternateObjectDirs } : {})
        }
        byRepository.set(repository, entry)
        frozen.push(entry)
      }
    },
    list: () => frozen
  }
}

export async function collectTurnDiffs(args: {
  enablement: Extract<RecorderEnablement, { enabled: true }>
  open: RecorderOpenTurnState
  mergedEvents: TraceEvent[]
  hookEvents: TraceEvent[]
  worktreeDiffs: Promise<TurnDiffSnapshot[]>
  frozen: FrozenDiffCollector | undefined
}): Promise<{ diffs: TurnDiffSnapshot[]; frozen: RecorderFrozenDiff[] | undefined }> {
  const { enablement, open, frozen } = args
  const snapshots = [
    ...(open.terminalDiffs
      ? open.terminalDiffs.map(({ repository, snapshot }) => ({ ...snapshot, requestedRoot: repository }))
      : await liveTurnDiffs(enablement, open, args.mergedEvents, frozen)),
    ...await args.worktreeDiffs
  ]
  if (enablement.config.capture.diff) {
    snapshots.push(...await uncapturedWrittenRepositorySnapshots(enablement, open, args.mergedEvents, snapshots))
  }
  if (
    snapshots.length === 0 &&
    enablement.config.capture.diff &&
    open.captures.length === 0 &&
    open.repositoryDiscovery?.depthLimitedDirectories === 0 &&
    !open.repositoryDiscovery.worktreeDiscovery?.incomplete
  ) {
    snapshots.push(nonGitWorkspaceSnapshot(enablement.workspaceRoot, open.startedAt))
  }
  const qualified = await qualifyEmptyRepositoryDiffs(enablement.workspaceRoot, snapshots, [
    ...args.hookEvents, ...args.mergedEvents
  ])
  const diffs = limitTurnDiffPatchBytes(await persistTurnDiffContent(enablement.dataRoot, qualified))
  const sealed = open.frozenDiffs ?? frozen?.list()
  if (!open.frozenDiffs && sealed?.length) {
    open.frozenDiffs = sealed
    await writeJsonAtomic(recorderOpenPath(recorderSessionRoot(enablement.dataRoot, open.provider, open.sessionId)), open, { sync: false })
  }
  return { diffs, frozen: sealed }
}

function nonGitWorkspaceSnapshot(workspaceRoot: string, startedAt: string): TurnDiffSnapshot {
  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const startedMs = Date.parse(startedAt)
  const beforeAt = Number.isFinite(startedMs) ? startedAt : nowIso
  const afterAt = Number.isFinite(startedMs) && startedMs > nowMs ? beforeAt : nowIso
  return {
    version: 1,
    status: 'unavailable',
    reason: 'not_git',
    files: [],
    requestedRoot: workspaceRoot,
    beforeAt,
    afterAt,
    captureMs: 0,
    cleanup: 'ok'
  }
}

async function uncapturedWrittenRepositorySnapshots(
  enablement: Extract<RecorderEnablement, { enabled: true }>,
  open: RecorderOpenTurnState,
  events: TraceEvent[],
  existing: TurnDiffSnapshot[]
): Promise<TurnDiffSnapshot[]> {
  const baseCwd = open.hostCwd ?? enablement.workspaceRoot
  const written = new Set<string>()
  for (const event of events) {
    if (event.stage === 'tool_result') continue
    if ((event.fileOp === 'write' || event.fileOp === 'edit') && event.filePath) {
      written.add(isAbsolute(event.filePath) ? resolve(event.filePath) : resolve(baseCwd, event.filePath))
    }
    if (event.kind === 'tool' && /^(?:apply_patch|edit|write|multiedit)$/i.test(event.tool ?? '')) {
      for (const path of editedAbsolutePaths({ tool_input: event.input })) written.add(resolve(path))
    }
  }
  if (written.size === 0) return []
  const covered = new Set<string>(await Promise.all([
    ...existing.flatMap(item => [item.repoRoot, item.requestedRoot]).filter((item): item is string => !!item),
    ...open.captures.flatMap(item => [item.capture.repoRoot, item.repository]).filter((item): item is string => !!item)
  ].map(path => realpath(path).catch(() => resolve(path)))))
  const discovered: Array<{ requestedRoot: string; repoRoot: string }> = []
  for (const file of written) {
    if (discovered.length >= CAPTURE_REPOSITORY_LIMIT) break
    const repo = await nearestRepositoryRoot(file)
    if (!repo) continue
    const canonical = await realpath(repo).catch(() => resolve(repo))
    if (covered.has(canonical)) continue
    covered.add(canonical)
    discovered.push({ requestedRoot: repo, repoRoot: canonical })
  }
  if (discovered.length === 0) return []
  const root = recorderSessionRoot(enablement.dataRoot, open.provider, open.sessionId)
  await updateCaptureRepositories(root, discovered.map(item => item.requestedRoot)).catch(() => undefined)
  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const startedMs = Date.parse(open.startedAt)
  const beforeAt = Number.isFinite(startedMs) ? open.startedAt : nowIso
  const afterAt = Number.isFinite(startedMs) && startedMs > nowMs ? beforeAt : nowIso
  return discovered.map(({ requestedRoot, repoRoot }) => ({
    version: 1 as const,
    status: 'unavailable' as const,
    reason: 'no_baseline' as const,
    files: [],
    repoRoot,
    requestedRoot,
    beforeAt,
    afterAt,
    captureMs: 0,
    cleanup: 'ok' as const
  }))
}

async function liveTurnDiffs(
  enablement: Extract<RecorderEnablement, { enabled: true }>,
  open: RecorderOpenTurnState,
  mergedEvents: TraceEvent[],
  frozen: FrozenDiffCollector | undefined
): Promise<TurnDiffSnapshot[]> {
  const snapshots = await Promise.all(open.captures.map(async ({ repository, capture }) => ({
    ...await finishGitTurnDiff(capture, undefined, {
      ...turnChangeHints(repository, mergedEvents),
      skipRemoteRetry: true,
      patchExcludeBasenames: enablement.config.capture.patchExcludeBasenames,
      diffExclude: [...(enablement.config.capture.diffExclude ?? []), ...(open.capture?.diffExclude ?? [])],
      completePatches: true,
      ...(frozen ? { onAfter: frozen.option(repository) } : {})
    }),
    requestedRoot: repository
  })))
  return retryMissingRepositoryRemotes(snapshots, Date.now() + REPOSITORY_REMOTE_RETRY.turnMs)
}

export function segmentFreeze(args: {
  enabled: boolean
  open: RecorderOpenTurnState
  gaveUp: boolean
}): FrozenDiffCollector | undefined {
  if (!args.enabled || args.gaveUp || args.open.terminalDiffs) return undefined
  const captures = args.open.captures.map(({ capture }) => capture)
  const collector = frozenDiffCollector(captures)
  preserveSegmentStorage(captures)
  return collector
}

export function preserveSegmentStorage(captures: GitTurnDiffCapture[]): void {
  for (const capture of captures) {
    if (capture.status === 'ready' && capture.tempDir) preserveAfterStorage(capture)
  }
}

export async function releaseSegmentChain(
  sessionRoot: string,
  session: RecorderSessionState,
  frozen: RecorderFrozenDiff[] | undefined,
  continuesChain: boolean
): Promise<string[]> {
  const own = [...new Set((frozen ?? []).map(entry => entry.tempDir))]
  const previous = session.chainStores ?? []
  const stale = previous.filter(tempDir => !own.includes(tempDir))
  if (!continuesChain) await releaseFrozenDiffs(stale.map(tempDir => ({ tempDir } as RecorderFrozenDiff)))
  const stores = [...new Set([...(continuesChain ? previous : []), ...own])]
  await pruneSegmentCaptures(sessionRoot, new Set(stores.map(dirname)))
  return stores
}

export async function pruneSegmentCaptures(sessionRoot: string, keep: Set<string>): Promise<void> {
  const root = join(sessionRoot, 'segment-captures')
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  await Promise.all(entries
    .filter(entry => entry.isDirectory() && !keep.has(join(root, entry.name)))
    .map(entry => rm(join(root, entry.name), { recursive: true, force: true }).catch(() => undefined)))
}

export async function releaseFrozenDiffs(frozen: RecorderFrozenDiff[] | undefined): Promise<void> {
  if (!frozen?.length) return
  await Promise.all(frozen.map(entry => rm(entry.tempDir, { recursive: true, force: true })
    .then(() => rmdir(dirname(entry.tempDir)).catch(() => undefined))
    .catch(() => undefined)))
}

export async function continuationCaptures(args: {
  frozen: RecorderFrozenDiff[] | undefined
  repositories: string[]
  captureRoot: string
  excludedPaths: string[]
}): Promise<Array<{ repository: string; capture: GitTurnDiffCapture }>> {
  const frozen = args.frozen ?? []
  const repositories = [...new Set([...frozen.map(entry => entry.requestedRoot), ...args.repositories])]
  return Promise.all(repositories.map(async (repository) => {
    const prior = frozen.find(entry => entry.requestedRoot === repository)
    if (!prior) {
      return {
        repository,
        capture: {
          beforeAt: new Date().toISOString(),
          captureMs: 0,
          status: 'unavailable' as const,
          reason: 'no_baseline' as const,
          requestedRoot: repository
        }
      }
    }
    const objectDirs = [prior.objectDir, ...(prior.alternateObjectDirs?.split(delimiter) ?? [])]
    const capture = await beginGitTurnDiff(
      prior.requestedRoot,
      TURN_DIFF_BEGIN_DEADLINE_MS,
      args.captureRoot,
      args.excludedPaths,
      false,
      { commit: prior.tree, at: prior.at, objectDirs }
    )
    return { repository, capture }
  }))
}
