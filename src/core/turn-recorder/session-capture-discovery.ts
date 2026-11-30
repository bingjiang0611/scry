import { stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { ProviderId } from '../../shared/provider.js'
import { fileOpOf, toolInvocation } from '../../shared/trace.js'
import { appendRotatingLog, readJson } from './io.js'
import { recorderOpenPath, recorderSessionRoot, type RecorderOpenTurnState } from './runtime-state.js'
import { stringAt, toolInputOf, toolNameOf } from './recorder-contracts.js'
import type { RecorderEnablement } from './config.js'
import { attachCaptureBaseline, updateCaptureRepositories } from './session-capture-repositories.js'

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

export async function attachWrittenRepositoriesFromHook(
  enablement: Extract<RecorderEnablement, { enabled: true }>,
  open: RecorderOpenTurnState,
  payload: Record<string, unknown>,
  sessionRoot: string
): Promise<void> {
  if (!enablement.config.capture.diff) return
  const baseCwd = stringAt(payload, 'cwd') ?? open.hostCwd ?? enablement.workspaceRoot
  const files = writtenPathsFromPayload(payload, baseCwd)
  if (files.length === 0) return
  const roots: string[] = []
  for (const file of files) {
    const repo = await nearestRepositoryRoot(file)
    if (repo && !roots.includes(repo)) roots.push(repo)
  }
  if (roots.length === 0) return
  await updateCaptureRepositories(sessionRoot, roots)
  await attachCaptureBaseline(enablement, open, roots, sessionRoot)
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
  const roots: string[] = []
  for (const file of files) {
    const root = await nearestRepositoryRoot(file)
    if (root && !roots.includes(root)) roots.push(root)
  }
  if (roots.length === 0) return
  const root = recorderSessionRoot(enablement.dataRoot, provider, sessionId)
  const added = await updateCaptureRepositories(root, roots)
  if (added.length === 0) return
  const open = await readJson<RecorderOpenTurnState>(recorderOpenPath(root))
  if (!open) return
  await attachCaptureBaseline(enablement, open, added, root)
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
