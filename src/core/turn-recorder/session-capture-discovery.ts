import { realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { ProviderId } from '../../shared/provider.js'
import { fileOpOf, toolInvocation, type TurnDiffSnapshot } from '../../shared/trace.js'
import { appendRotatingLog, readJson, writeJsonAtomic } from './io.js'
import { recorderOpenPath, recorderSessionRoot, type RecorderOpenTurnState } from './runtime-state.js'
import { stringAt, toolInputOf, toolNameOf } from './recorder-contracts.js'
import type { RecorderEnablement } from './config.js'
import {
  attachCaptureBaseline,
  HOOK_PREWRITE_BASELINE_DEADLINE_MS,
  MAX_DYNAMIC_REPOSITORIES_PER_TURN,
  updateCaptureRepositories
} from './session-capture-repositories.js'

export type WorkspaceRepositoryResolution =
  | { kind: 'inside'; captureRoot: string }
  | { kind: 'outside' }
  | { kind: 'none' }

export async function canonicalPath(target: string): Promise<string> {
  const resolved = resolve(target)
  const suffix: string[] = []
  let current = resolved
  for (;;) {
    try {
      const real = await realpath(current)
      return suffix.length ? join(real, ...suffix.reverse()) : real
    } catch {
      const parent = dirname(current)
      if (parent === current) return resolved
      suffix.push(basename(current))
      current = parent
    }
  }
}

export function isWithinCanonicalDirectory(canonicalRoot: string, canonicalTarget: string): boolean {
  const rel = relative(canonicalRoot, canonicalTarget)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

async function nearestRepositoryInOrEnclosing(startDir: string): Promise<string | undefined> {
  let current = resolve(startDir)
  for (;;) {
    if (await stat(join(current, '.git')).then(() => true).catch(() => false)) return current
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

export async function resolveWorkspaceCaptureRoot(
  workspaceRoot: string,
  targetPath: string,
  isDirectory: boolean
): Promise<WorkspaceRepositoryResolution> {
  const [canonicalWorkspace, canonicalTarget] = await Promise.all([
    canonicalPath(workspaceRoot),
    canonicalPath(targetPath)
  ])
  if (!isWithinCanonicalDirectory(canonicalWorkspace, canonicalTarget)) {
    return { kind: 'outside' }
  }
  const searchStart = isDirectory ? canonicalTarget : dirname(canonicalTarget)
  const repo = await nearestRepositoryInOrEnclosing(searchStart)
  if (!repo) return { kind: 'none' }
  const canonicalRepo = await canonicalPath(repo)
  if (isWithinCanonicalDirectory(canonicalWorkspace, canonicalRepo)) {
    return { kind: 'inside', captureRoot: canonicalRepo }
  }
  return { kind: 'inside', captureRoot: canonicalWorkspace }
}

export function writtenPathsFromPayload(payload: Record<string, unknown>, baseCwd?: string): string[] {
  const toolName = toolNameOf(payload)
  const rawInput = toolInputOf(payload)
  const invocation = toolName ? toolInvocation(toolName, rawInput) : undefined
  const file = invocation ? fileOpOf(invocation.tool, invocation.input) : {}
  const isWriteTool = file.fileOp === 'write' || file.fileOp === 'edit' ||
    /^(?:apply_patch|edit|write|multiedit)$/i.test(toolName ?? '')
  if (!isWriteTool) return []
  const result: string[] = [...editedAbsolutePaths(payload)]
  if (file.filePath) {
    const resolved = isAbsolute(file.filePath)
      ? resolve(file.filePath)
      : baseCwd
        ? resolve(baseCwd, file.filePath)
        : undefined
    if (resolved) result.push(resolved)
  }
  return [...new Set(result)]
}

export function isOptInExplicitCapture(
  enablement: Extract<RecorderEnablement, { enabled: true }>,
  hasCapture: boolean
): boolean {
  return enablement.config.capture.sessions === 'opt-in' && hasCapture
}

export async function capturedSubtreeRoots(
  open: RecorderOpenTurnState,
  existing: readonly TurnDiffSnapshot[] = []
): Promise<string[]> {
  const roots = new Set<string>()
  const add = async (path: string | undefined): Promise<void> => {
    if (!path) return
    roots.add(await canonicalPath(path))
  }
  for (const item of open.captures) {
    await add(item.repository)
    if (item.capture.repoRoot && (!item.capture.scope || item.capture.scope === '.')) {
      await add(item.capture.repoRoot)
    }
  }
  for (const item of existing) {
    await add(item.requestedRoot)
    if (item.repoRoot && (!item.scope || item.scope === '.')) {
      await add(item.repoRoot)
    }
  }
  return [...roots]
}

export function isTargetCoveredByCaptures(coveredRoots: readonly string[], canonicalTarget: string): boolean {
  return coveredRoots.some(root => isWithinCanonicalDirectory(root, canonicalTarget))
}

export async function attachWrittenRepositoriesFromHook(
  enablement: Extract<RecorderEnablement, { enabled: true }>,
  open: RecorderOpenTurnState,
  payload: Record<string, unknown>,
  sessionRoot: string,
  fromInbox = false
): Promise<void> {
  if (!enablement.config.capture.diff) return
  const baseCwd = stringAt(payload, 'cwd') ?? open.hostCwd ?? enablement.workspaceRoot
  const files = writtenPathsFromPayload(payload, baseCwd)
  if (files.length === 0) return
  const coveredRoots = await capturedSubtreeRoots(open)
  const optInCapture = isOptInExplicitCapture(enablement, !!open.capture)
  const roots: string[] = []
  let outsideCount = 0
  for (const file of files) {
    const canonicalTarget = await canonicalPath(file)
    if (isTargetCoveredByCaptures(coveredRoots, canonicalTarget)) continue
    const resolved = await resolveWorkspaceCaptureRoot(enablement.workspaceRoot, file, false)
    if (resolved.kind === 'outside') {
      if (!optInCapture) outsideCount++
    } else if (resolved.kind === 'inside' && !roots.includes(resolved.captureRoot)) {
      roots.push(resolved.captureRoot)
    }
  }
  if (outsideCount > 0) {
    open.outsideWorkspaceWriteCount = (open.outsideWorkspaceWriteCount ?? 0) + outsideCount
    await writeJsonAtomic(recorderOpenPath(sessionRoot), open, { sync: false })
  }
  if (roots.length === 0) return
  await updateCaptureRepositories(sessionRoot, roots)
  await attachCaptureBaseline(enablement, open, roots, sessionRoot, {
    deadlineMs: HOOK_PREWRITE_BASELINE_DEADLINE_MS,
    maxNewRepositories: MAX_DYNAMIC_REPOSITORIES_PER_TURN,
    ...(fromInbox ? { lateBaseline: true } : {})
  })
}

export async function recordCaptureRepositories(
  enablement: Extract<RecorderEnablement, { enabled: true }>,
  provider: ProviderId,
  sessionId: string,
  payload: Record<string, unknown>
): Promise<void> {
  if (!enablement.config.capture.diff) return
  const files = editedAbsolutePaths(payload)
  if (files.length === 0) return
  const optIn = enablement.config.capture.sessions === 'opt-in'
  const roots: string[] = []
  for (const file of files) {
    if (optIn) {
      const repo = await nearestRepositoryRoot(file)
      if (repo && !roots.includes(repo)) roots.push(repo)
    } else {
      const resolved = await resolveWorkspaceCaptureRoot(enablement.workspaceRoot, file, false)
      if (resolved.kind === 'inside' && !roots.includes(resolved.captureRoot)) {
        roots.push(resolved.captureRoot)
      }
    }
  }
  if (roots.length === 0) return
  const root = recorderSessionRoot(enablement.dataRoot, provider, sessionId)
  const added = await updateCaptureRepositories(root, roots)
  if (added.length === 0) return
  const open = await readJson<RecorderOpenTurnState>(recorderOpenPath(root))
  if (!open) return
  await attachCaptureBaseline(enablement, open, added, root, optIn ? {} : {
    deadlineMs: HOOK_PREWRITE_BASELINE_DEADLINE_MS,
    maxNewRepositories: MAX_DYNAMIC_REPOSITORIES_PER_TURN
  })
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

const PATH_KEYS = ['file_path', 'filePath', 'path']

function serializedPaths(source: string): string[] {
  const found: string[] = []
  for (const key of PATH_KEYS) {
    for (const match of source.matchAll(new RegExp(`["']${key}["']\\s*:\\s*["']([^"']+)["']`, 'g'))) {
      if (isAbsolute(match[1])) found.push(match[1])
    }
  }
  return found
}

export function editedAbsolutePaths(payload: Record<string, unknown>): string[] {
  const raw = payload.tool_input ?? payload.toolInput
  const toolInput = record(raw) ?? {}
  const result: string[] = []
  for (const key of PATH_KEYS) {
    const value = toolInput[key]
    if (typeof value === 'string' && isAbsolute(value)) result.push(value)
  }
  if (typeof raw === 'string') result.push(...serializedPaths(raw))
  const patch = typeof toolInput.patch === 'string' ? toolInput.patch
    : typeof toolInput.command === 'string' ? toolInput.command
      : typeof raw === 'string' ? raw : undefined
  if (patch) {
    for (const line of patch.split(/\r?\n/)) {
      const match = /^\*\*\* (?:Add|Update|Delete) File:\s*(.+?)\s*$/.exec(line)
      if (match && isAbsolute(match[1])) result.push(match[1])
    }
  }
  return [...new Set(result)]
}

export async function nearestRepositoryRoot(file: string): Promise<string | undefined> {
  let current = dirname(resolve(file))
  for (;;) {
    if (await stat(join(current, '.git')).then(() => true).catch(() => false)) return current
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

export async function logCapture(dataRoot: string, line: string): Promise<void> {
  await appendRotatingLog(join(dataRoot, 'logs', 'capture.log'), `${new Date().toISOString()} ${line}`).catch(() => undefined)
}
