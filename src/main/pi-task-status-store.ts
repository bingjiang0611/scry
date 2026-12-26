import { createHash } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isActiveBackgroundTask, type BackgroundTask, type BackgroundWork } from '../shared/background-work'
import type { ProviderId } from '../shared/provider'
import type { TraceEvent } from '../shared/trace'
import { writeOwnedFileAtomicallyAsync } from './transcript-archive-paths'

export interface PiTaskStatusIdentity {
  userDataDir: string
  providerId: ProviderId
  agentProfileId?: string | null
  cwd: string
  sessionId: string
}

interface StoredRun {
  work: BackgroundWork
  updatedAt: number
  evidence?: Record<string, TaskOrder>
}

interface TaskOrder {
  at: number
  revision: number
}

export interface PiTaskStatusSnapshot {
  version: 1
  sessionId: string
  providerId: ProviderId
  cwd: string
  agentProfileId?: string
  updatedAt: number
  revision: number
  runs: Record<string, StoredRun>
}

const TERMINAL = new Set<BackgroundTask['state']>(['complete', 'failed', 'stopped', 'rejected', 'lost'])
const writes = new Map<string, Promise<void>>()

function isTerminal(task: BackgroundTask): boolean {
  return task.state !== undefined && TERMINAL.has(task.state)
}

function key(task: BackgroundTask, fallbackRunId?: string): string {
  return [task.originRunId ?? fallbackRunId ?? '', task.taskId, task.attemptId ?? '', task.childId ?? ''].join('\u0000')
}

function active(task: BackgroundTask): boolean {
  return task.state !== undefined && isActiveBackgroundTask(task)
}

function sorted(tasks: BackgroundTask[]): BackgroundTask[] {
  return [...tasks].sort((left, right) =>
    left.observedAt - right.observedAt || key(left).localeCompare(key(right)))
}

function orderOf(work: BackgroundWork | undefined): TaskOrder {
  return { at: work?.lastEventAt ?? 0, revision: work?.revision ?? 0 }
}

const LEGACY_ORDER: TaskOrder = { at: 0, revision: 0 }

/** Wall-clock evidence first: a rebuilt Pi process resets its revision counter. */
function compareOrder(left: TaskOrder, right: TaskOrder): number {
  return left.at - right.at || left.revision - right.revision
}

function terminalRow(task: BackgroundTask): BackgroundTask {
  return active(task) ? task : { ...task, canStop: false }
}

function mergeTask(
  existing: BackgroundTask, incoming: BackgroundTask, existingOrder: TaskOrder, incomingOrder: TaskOrder
): { task: BackgroundTask; accepted: boolean } {
  const existingTerminal = isTerminal(existing)
  const incomingTerminal = isTerminal(incoming)
  if (existingTerminal) {
    if (!incomingTerminal || compareOrder(incomingOrder, existingOrder) <= 0) {
      return { task: existing, accepted: false }
    }
    return { task: terminalRow(incoming), accepted: true }
  }
  if (incomingTerminal) return { task: terminalRow(incoming), accepted: true }

  const order = compareOrder(incomingOrder, existingOrder)
  if (order > 0) {
    return { task: { ...incoming, canStop: incoming.canStop === true }, accepted: true }
  }
  if (order < 0) return { task: existing, accepted: false }

  // Same evidence is idempotent. A repeated row may withdraw a capability, never restore one.
  const canStop = existing.canStop === true && incoming.canStop === true
  const canInspect = existing.canInspect === true && incoming.canInspect === true
  if (canStop === existing.canStop && canInspect === existing.canInspect) {
    return { task: existing, accepted: false }
  }
  return { task: { ...existing, canStop, canInspect }, accepted: true }
}

/**
 * A task row is a fact about one attempt. A terminal row always wins over a
 * stale or duplicate running row, while a later attempt stays independent.
 */
function mergeTaskRows(
  previousWork: BackgroundWork | undefined,
  previousOrder: (task: BackgroundTask) => TaskOrder,
  incomingWork: BackgroundWork,
  incomingOrder: (task: BackgroundTask) => TaskOrder
): { tasks: BackgroundTask[]; evidence: Record<string, TaskOrder> } {
  const byKey = new Map<string, BackgroundTask>()
  const evidence: Record<string, TaskOrder> = {}
  for (const item of previousWork?.tasks ?? []) {
    const identity = key(item)
    byKey.set(identity, { ...item })
    evidence[identity] = previousOrder(item)
  }
  for (const item of incomingWork.tasks) {
    const identity = key(item)
    const order = incomingOrder(item)
    const existing = byKey.get(identity)
    if (!existing) {
      byKey.set(identity, { ...item })
      evidence[identity] = order
      continue
    }
    const merged = mergeTask(existing, item, evidence[identity] ?? orderOf(previousWork), order)
    if (merged.accepted) {
      byKey.set(identity, merged.task)
      evidence[identity] = order
    }
  }
  const concrete = new Set([...byKey.values()]
    .filter((item) => !item.taskId.startsWith('tool:'))
    .map((item) => item.toolUseId))
  const tasks = sorted([...byKey.values()].filter((item) =>
    !item.taskId.startsWith('tool:') || !concrete.has(item.toolUseId))).map(terminalRow)
  const keptEvidence: Record<string, TaskOrder> = {}
  for (const item of tasks) {
    const identity = key(item)
    keptEvidence[identity] = evidence[identity] ?? incomingOrder(item)
  }
  return { tasks, evidence: keptEvidence }
}

export function mergePiTaskWork(previous: BackgroundWork | undefined, incoming: BackgroundWork): BackgroundWork {
  const previousOrder = orderOf(previous)
  const incomingOrder = orderOf(incoming)
  const { tasks } = mergeTaskRows(previous, () => previousOrder, incoming, () => incomingOrder)
  const running = tasks.some(active)
  return {
    ...incoming,
    phase: running ? (incoming.phase === 'inactive' ? 'waiting' : incoming.phase) : 'inactive',
    quiet: running ? incoming.quiet : false,
    lastEventAt: Math.max(previous?.lastEventAt ?? 0, incoming.lastEventAt),
    revision: Math.max(previous?.revision ?? 0, incoming.revision ?? 0),
    ...(incoming.complete !== undefined
      ? { complete: incoming.complete }
      : previous?.complete !== undefined ? { complete: previous.complete } : {}),
    tasks,
    taskStop: running && tasks.some((item) => item.canStop) ? 'available' : 'unavailable',
    ui: incoming.ui ?? previous?.ui
  }
}

function reconcileStored(previous: StoredRun | undefined, incoming: BackgroundWork): StoredRun {
  const previousWork = previous?.work
  const incomingOrder = orderOf(incoming)
  const previousOrder = (task: BackgroundTask): TaskOrder => previous?.evidence?.[key(task)] ?? LEGACY_ORDER
  const merged = mergeTaskRows(previousWork, previousOrder, incoming, () => incomingOrder)
  const present = new Set(incoming.tasks.map((item) => key(item)))
  const evidence = { ...merged.evidence }
  // Absence is only evidence when the source called the task list complete.
  const tasks = merged.tasks.map((item) => {
    const identity = key(item)
    if (incoming.complete !== true || present.has(identity) || isTerminal(item)) return item
    const existingOrder = evidence[identity] ?? LEGACY_ORDER
    if (compareOrder(incomingOrder, existingOrder) <= 0) return item
    evidence[identity] = incomingOrder
    return { ...item, state: 'unknown' as const, status: 'unconfirmed' as const, canStop: false }
  })
  const running = tasks.some(active)
  return {
    work: {
      ...incoming,
      phase: running ? 'waiting' : 'inactive',
      quiet: running ? incoming.quiet : false,
      lastEventAt: Math.max(previousWork?.lastEventAt ?? 0, incoming.lastEventAt),
      revision: Math.max(previousWork?.revision ?? 0, incoming.revision ?? 0),
      ...(incoming.complete !== undefined ? { complete: incoming.complete } : {}),
      tasks,
      taskStop: running && tasks.some((item) => item.canStop) ? 'available' : 'unavailable',
      ui: incoming.ui ?? previousWork?.ui
    },
    updatedAt: Date.now(),
    evidence
  }
}

function mergeStoredRun(archived: BackgroundWork | undefined, stored: StoredRun): BackgroundWork {
  const archivedOrder = orderOf(archived)
  const storedOrder = (task: BackgroundTask): TaskOrder => stored.evidence?.[key(task)] ?? LEGACY_ORDER
  const { tasks } = mergeTaskRows(archived, () => archivedOrder, stored.work, storedOrder)
  const running = tasks.some(active)
  return {
    ...stored.work,
    phase: running ? (stored.work.phase === 'inactive' ? 'waiting' : stored.work.phase) : 'inactive',
    quiet: running ? stored.work.quiet : false,
    lastEventAt: Math.max(archived?.lastEventAt ?? 0, stored.work.lastEventAt),
    revision: Math.max(archived?.revision ?? 0, stored.work.revision ?? 0),
    ...(stored.work.complete !== undefined
      ? { complete: stored.work.complete }
      : archived?.complete !== undefined ? { complete: archived.complete } : {}),
    tasks,
    taskStop: running && tasks.some((item) => item.canStop) ? 'available' : 'unavailable',
    ui: stored.work.ui ?? archived?.ui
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
  return record.version === 1 && record.providerId === identity.providerId && record.sessionId === identity.sessionId &&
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
  if (fallbackRunId && work.complete === true && !grouped.has(fallbackRunId)) {
    grouped.set(fallbackRunId, [])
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
    const merged = reconcileStored(runs[runId], projected)
    if (JSON.stringify(merged.work) !== JSON.stringify(runs[runId]?.work) ||
        JSON.stringify(merged.evidence) !== JSON.stringify(runs[runId]?.evidence)) {
      runs[runId] = merged
      changed = true
    }
  }
  if (!changed) return
  const revision = Math.max(work.revision ?? 0, existing?.revision ?? 0)
  const snapshot: PiTaskStatusSnapshot = {
    version: 1, sessionId: identity.sessionId, providerId: identity.providerId, cwd: identity.cwd,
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
    const storedRun = snapshot.runs[turn.runId]
    const stored = storedRun?.work
    if (!stored || stored.tasks.length === 0) continue
    const providers = new Set(turn.items.flatMap((item) => [
      item.providerId, item.backgroundWork?.providerId
    ]).filter(Boolean))
    if (providers.size > 0 && !providers.has(snapshot.providerId)) continue
    let last: TraceEvent | undefined
    for (const item of turn.items) if (item.backgroundWork?.providerId === snapshot.providerId) last = item
    if (last) {
      last.backgroundWork = mergeStoredRun(last.backgroundWork, storedRun)
      continue
    }
    turn.items.push({
      id: `pi-task-status:${turn.runId}:${stored.lastEventAt}`,
      ts: new Date(stored.lastEventAt).toISOString(),
      runId: turn.runId,
      kind: 'harness',
      stage: 'runtime:background_work',
      backgroundWork: mergeStoredRun(undefined, storedRun),
      runtimeMetadata: { source: 'pi_task_status_projection' }
    })
  }
}
