import { qualifyRepositoryDiffBaselines } from './late-repository-baseline.js'
import { readdir, rm, rmdir } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import type { TraceEvent, TurnDiffSnapshot } from '../../shared/trace.js'
import type { GitAfterTree, GitTurnDiffCapture } from './git-capture.js'
import type { RecorderEnablement } from './config.js'
import type { RecorderFrozenDiff, RecorderOpenTurnState, RecorderSessionState } from './runtime-state.js'
import { beginGitTurnDiff, preserveAfterStorage } from './git-capture.js'
import { TURN_DIFF_BEGIN_DEADLINE_MS } from './git-command.js'
import { limitTurnDiffPatchBytes, finishGitTurnDiff } from './git.js'
import { populateChangedRepositoryLocations, type GitRepositoryStart } from './git-repository-location.js'
import { turnChangeHints } from './change-journal.js'
import { persistTurnDiffContent } from './recorder-turn-state.js'
import { writeJsonAtomic } from './io.js'
import { recorderOpenPath, recorderSessionRoot } from './runtime-state.js'
import {
  canonicalPath,
  capturedSubtreeRoots,
  editedAbsolutePaths,
  isOptInExplicitCapture,
  isTargetCoveredByCaptures,
  nearestRepositoryRoot,
  resolveWorkspaceCaptureRoot
} from './session-capture-discovery.js'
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
}): Promise<{
  diffs: TurnDiffSnapshot[]
  frozen: RecorderFrozenDiff[] | undefined
  outsideWriteCount: number
  hasLateCapturedBaseline: boolean
}> {
  const { enablement, open, frozen } = args
  const snapshots = [
    ...(open.terminalDiffs
      ? open.terminalDiffs.map(({ repository, snapshot }) => ({ ...snapshot, requestedRoot: repository }))
      : await liveTurnDiffs(enablement, open, args.mergedEvents, frozen)),
    ...await args.worktreeDiffs
  ]
  let outsideWriteCount = 0
  if (enablement.config.capture.diff) {
    const uncaptured = await uncapturedWrittenRepositorySnapshots(enablement, open, args.mergedEvents, snapshots)
    snapshots.push(...uncaptured.snapshots)
    outsideWriteCount = uncaptured.outsideWriteCount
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
  const startByRepo = new Map<string, GitRepositoryStart>()
  for (const { repository, capture } of open.captures) {
    const start: GitRepositoryStart = {
      ...(capture.turnStartHead ? { head: capture.turnStartHead } : {}),
      ...(capture.branchHead ? { branchHead: capture.branchHead } : {})
    }
    if (start.head !== undefined || start.branchHead !== undefined) {
      startByRepo.set(repository, start)
      if (capture.repoRoot) startByRepo.set(capture.repoRoot, start)
    }
  }
  const located = await populateChangedRepositoryLocations(snapshots, startByRepo)
  const lateBaselineRoots = new Set(await Promise.all(
    open.captures
      .filter(item => item.capture.lateBaseline === true)
      .flatMap(item => [item.repository, ...(item.capture.repoRoot && (!item.capture.scope || item.capture.scope === '.') ? [item.capture.repoRoot] : [])])
      .map(path => canonicalPath(path))
  ))
  const qualified = await qualifyRepositoryDiffBaselines(enablement.workspaceRoot, located, [
    ...args.hookEvents, ...args.mergedEvents
  ], lateBaselineRoots)
  const diffs = limitTurnDiffPatchBytes(await persistTurnDiffContent(enablement.dataRoot, qualified.diffs))
  const sealed = open.frozenDiffs ?? frozen?.list()
  if (!open.frozenDiffs && sealed?.length) {
    open.frozenDiffs = sealed
    await writeJsonAtomic(recorderOpenPath(recorderSessionRoot(enablement.dataRoot, open.provider, open.sessionId)), open, { sync: false })
  }
  return {
    diffs,
    frozen: sealed,
    outsideWriteCount,
    hasLateCapturedBaseline: qualified.hasLateCapturedBaseline
  }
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
): Promise<{ snapshots: TurnDiffSnapshot[]; outsideWriteCount: number }> {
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
  if (written.size === 0) return { snapshots: [], outsideWriteCount: 0 }
  const coveredSubtrees = await capturedSubtreeRoots(open, existing)
  const covered = new Set<string>(coveredSubtrees)
  const optInCapture = isOptInExplicitCapture(enablement, !!open.capture)
  const discovered: Array<{ requestedRoot: string; repoRoot: string }> = []
  let outsideWriteCount = 0
  for (const file of written) {
    const canonicalTarget = await canonicalPath(file)
    if (isTargetCoveredByCaptures(coveredSubtrees, canonicalTarget)) continue
    const resolved = await resolveWorkspaceCaptureRoot(enablement.workspaceRoot, file, false)
    if (resolved.kind === 'outside') {
      if (!optInCapture) {
        outsideWriteCount++
        continue
      }
      if (discovered.length >= CAPTURE_REPOSITORY_LIMIT) continue
      const repo = await nearestRepositoryRoot(file)
      if (!repo) continue
      const canonical = await canonicalPath(repo)
      if (covered.has(canonical)) continue
      covered.add(canonical)
      discovered.push({ requestedRoot: repo, repoRoot: canonical })
      continue
    }
    if (resolved.kind !== 'inside' || discovered.length >= CAPTURE_REPOSITORY_LIMIT) continue
    const canonical = await canonicalPath(resolved.captureRoot)
    if (covered.has(canonical)) continue
    covered.add(canonical)
    discovered.push({ requestedRoot: resolved.captureRoot, repoRoot: canonical })
  }
  if (discovered.length === 0) return { snapshots: [], outsideWriteCount }
  const root = recorderSessionRoot(enablement.dataRoot, open.provider, open.sessionId)
  await updateCaptureRepositories(root, discovered.map(item => item.requestedRoot)).catch(() => undefined)
  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const startedMs = Date.parse(open.startedAt)
  const beforeAt = Number.isFinite(startedMs) ? open.startedAt : nowIso
  const afterAt = Number.isFinite(startedMs) && startedMs > nowMs ? beforeAt : nowIso
  return {
    snapshots: discovered.map(({ requestedRoot, repoRoot }) => ({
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
    })),
    outsideWriteCount
  }
}

async function liveTurnDiffs(
  enablement: Extract<RecorderEnablement, { enabled: true }>,
  open: RecorderOpenTurnState,
  mergedEvents: TraceEvent[],
  frozen: FrozenDiffCollector | undefined
): Promise<TurnDiffSnapshot[]> {
  return Promise.all(open.captures.map(async ({ repository, capture }) => ({
    ...await finishGitTurnDiff(capture, undefined, {
      ...turnChangeHints(repository, mergedEvents),
      deferRepositoryLocation: true,
      skipRemoteRetry: true,
      patchExcludeBasenames: enablement.config.capture.patchExcludeBasenames,
      diffExclude: [...(enablement.config.capture.diffExclude ?? []), ...(open.capture?.diffExclude ?? [])],
      completePatches: true,
      ...(frozen ? { onAfter: frozen.option(repository) } : {})
    }),
    requestedRoot: repository
  })))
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
      { commit: prior.tree, at: prior.at, objectDirs },
      { skipLocationSample: true }
    )
    return { repository, capture }
  }))
}
