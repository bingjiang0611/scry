import { createHash } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { BackgroundTask, BackgroundWork } from '../shared/background-work'
import type { TraceEvent } from '../shared/trace'
import { writeOwnedFileAtomicallyAsync } from './transcript-archive-paths'

export interface PiTaskStatusIdentity {
  userDataDir: string
  providerId: 'pi'
  agentProfileId?: string | null
  cwd: string
  sessionId: string
}

interface StoredRun {
  work: BackgroundWork
  updatedAt: number
}

export interface PiTaskStatusSnapshot {
  version: 1
  sessionId: string
  providerId: 'pi'
  cwd: string
  agentProfileId?: string
  updatedAt: number
  revision: number
  runs: Record<string, StoredRun>
}

const TERMINAL = new Set<BackgroundTask['state']>(['complete', 'failed', 'stopped', 'rejected'])
const writes = new Map<string, Promise<void>>()

function isTerminal(task: BackgroundTask): boolean {
  return task.state !== undefined && TERMINAL.has(task.state)
}

function key(task: BackgroundTask, fallbackRunId?: string): string {
  return [task.originRunId ?? fallbackRunId ?? '', task.taskId, task.attemptId ?? '', task.childId ?? ''].join('\u0000')
}

function active(task: BackgroundTask): boolean {
  return !isTerminal(task) && task.state !== undefined
}

function sorted(tasks: BackgroundTask[]): BackgroundTask[] {
  return [...tasks].sort((left, right) =>
    left.observedAt - right.observedAt || key(left).localeCompare(key(right)))
}

/**
 * A task row is a fact about one attempt. A terminal row always wins over a
 * stale or duplicate running row, while a later attempt stays independent.
 */
export function mergePiTaskWork(previous: BackgroundWork | undefined, incoming: BackgroundWork): BackgroundWork {
  const byKey = new Map<string, BackgroundTask>()
  for (const item of previous?.tasks ?? []) byKey.set(key(item), { ...item })
  for (const item of incoming.tasks) {
    const identity = key(item)
    const existing = byKey.get(identity)
    if (!existing) {
      byKey.set(identity, { ...item })
      continue
    }
    if (isTerminal(existing) && !isTerminal(item)) continue
    const newer = item.observedAt >= existing.observedAt
    if (!newer && !(isTerminal(item) && !isTerminal(existing))) continue
    if (item.state === 'unknown' && existing.state !== 'unknown' && !isTerminal(existing)) {
      byKey.set(identity, { ...item, state: existing.state })
    } else {
      byKey.set(identity, { ...item })
    }
  }
  const concrete = new Set([...byKey.values()]
    .filter((item) => !item.taskId.startsWith('tool:'))
    .map((item) => item.toolUseId))
  const tasks = sorted([...byKey.values()].filter((item) =>
    !item.taskId.startsWith('tool:') || !concrete.has(item.toolUseId)))
  const running = tasks.some(active)
  return {
    ...incoming,
    phase: running ? (incoming.phase === 'inactive' ? 'waiting' : incoming.phase) : 'inactive',
    quiet: running ? incoming.quiet : false,
    lastEventAt: Math.max(previous?.lastEventAt ?? 0, incoming.lastEventAt),
    revision: Math.max(previous?.revision ?? 0, incoming.revision ?? 0),
    tasks,
    taskStop: running && tasks.some((item) => item.canStop) ? 'available' : 'unavailable',
    ui: incoming.ui ?? previous?.ui
  }
}

function reconcileStored(previous: BackgroundWork | undefined, incoming: BackgroundWork): BackgroundWork {
  const merged = mergePiTaskWork(previous, incoming)
  const present = new Set(incoming.tasks.map((item) => key(item)))
  const tasks = merged.tasks.map((item) => present.has(key(item)) || isTerminal(item)
    ? item
    : { ...item, state: 'unknown' as const, status: 'unconfirmed' as const, canStop: false })
  const running = tasks.some(active)
  return {
    ...merged,
    phase: running ? 'waiting' : 'inactive',
    tasks,
    taskStop: running && tasks.some((item) => item.canStop) ? 'available' : 'unavailable'
  }
}

function pathIdentity(identity: PiTaskStatusIdentity): string {
  return createHash('sha256').update(JSON.stringify([
    identity.providerId, identity.cwd, identity.sessionId
  ])).digest('hex')
}

export function taskStatusPath(identity: PiTaskStatusIdentity): string {
  return join(identity.userDataDir, 'pi-task-status-v1', `${pathIdentity(identity)}.json`)
}

function valid(identity: PiTaskStatusIdentity, value: unknown): value is PiTaskStatusSnapshot {
  if (!value || typeof value !== 'object') return false
  const record = value as Partial<PiTaskStatusSnapshot>
  return record.version === 1 && record.providerId === 'pi' && record.sessionId === identity.sessionId &&
    record.cwd === identity.cwd &&
    typeof record.updatedAt === 'number' && typeof record.revision === 'number' &&
    Boolean(record.runs) && typeof record.runs === 'object'
}

export async function readPiTaskStatus(identity: PiTaskStatusIdentity): Promise<PiTaskStatusSnapshot | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(taskStatusPath(identity), 'utf8'))
    return valid(identity, parsed) ? parsed : null
  } catch {
    return null
  }
}

function groups(work: BackgroundWork, fallbackRunId?: string): Map<string, BackgroundTask[]> {
  const grouped = new Map<string, BackgroundTask[]>()
  for (const item of work.tasks) {
    const runId = item.originRunId ?? fallbackRunId
    if (!runId) continue
    const current = grouped.get(runId) ?? []
    current.push({ ...item, originRunId: runId })
    grouped.set(runId, current)
  }
  return grouped
}

async function write(identity: PiTaskStatusIdentity, work: BackgroundWork, fallbackRunId?: string): Promise<void> {
  const grouped = groups(work, fallbackRunId)
  if (grouped.size === 0) return
  const existing = await readPiTaskStatus(identity)
  const runs: Record<string, StoredRun> = { ...(existing?.runs ?? {}) }
  let changed = false
  const now = Date.now()
  for (const [runId, tasks] of grouped) {
    const projected = { ...work, tasks }
    const merged = reconcileStored(runs[runId]?.work, projected)
    if (JSON.stringify(merged) !== JSON.stringify(runs[runId]?.work)) {
      runs[runId] = { work: merged, updatedAt: now }
      changed = true
    }
  }
  if (!changed) return
  const revision = Math.max(work.revision ?? 0, existing?.revision ?? 0)
  const snapshot: PiTaskStatusSnapshot = {
    version: 1, sessionId: identity.sessionId, providerId: 'pi', cwd: identity.cwd,
    ...(identity.agentProfileId ? { agentProfileId: identity.agentProfileId } : {}),
    updatedAt: now, revision, runs
  }
  const path = taskStatusPath(identity)
  await mkdir(join(identity.userDataDir, 'pi-task-status-v1'), { recursive: true, mode: 0o700 })
  await writeOwnedFileAtomicallyAsync(identity.userDataDir, path, JSON.stringify(snapshot))
}

export async function persistPiTaskStatus(
  identity: PiTaskStatusIdentity, work: BackgroundWork, fallbackRunId?: string
): Promise<void> {
  const path = taskStatusPath(identity)
  const previous = writes.get(path) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(() => write(identity, work, fallbackRunId))
  writes.set(path, next)
  try {
    await next
  } finally {
    if (writes.get(path) === next) writes.delete(path)
  }
}

export async function readPiTaskStatusVersion(identity: PiTaskStatusIdentity): Promise<string | null> {
  const snapshot = await readPiTaskStatus(identity)
  return snapshot ? `${snapshot.updatedAt}:${snapshot.revision}` : null
}

/**
 * Read-side projection. It never writes the archive: a terminal row that arrived
 * after the originating run settled is merged into the display copy, with its
 * real observation time when a card has to be materialized.
 */
export function applyPiTaskStatusToTurns<T extends { runId?: string; items: TraceEvent[] }>(
  turns: T[], snapshot: PiTaskStatusSnapshot | null
): void {
  if (!snapshot) return
  for (const turn of turns) {
    if (!turn.runId) continue
    const stored = snapshot.runs[turn.runId]?.work
    if (!stored || stored.tasks.length === 0) continue
    let last: TraceEvent | undefined
    for (const item of turn.items) if (item.backgroundWork?.providerId === 'pi') last = item
    if (last) {
      last.backgroundWork = mergePiTaskWork(last.backgroundWork, stored)
      continue
    }
    turn.items.push({
      id: `pi-task-status:${turn.runId}:${stored.lastEventAt}`,
      ts: new Date(stored.lastEventAt).toISOString(),
      runId: turn.runId,
      kind: 'harness',
      stage: 'runtime:background_work',
      backgroundWork: mergePiTaskWork(undefined, stored),
      runtimeMetadata: { source: 'pi_task_status_projection' }
    })
  }
}
