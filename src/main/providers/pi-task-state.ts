/**
 * One task model for everything Pi extensions report about work that outlives the answer.
 *
 * The rules come from the Provider evidence contract, not from how a widget happens to look:
 * a task is created by positive evidence, a state only advances on newer evidence for the same
 * attempt, and a missing row is never completion. Three sources feed these same records — tool
 * results, the v1 async widget, and (when present) the Bridge snapshot — so a task reported twice
 * has one identity and one state.
 *
 * This module is pure: no clocks are read, no I/O, no RPC. The observer supplies `at`, and the
 * pool/queue decide what the resulting evidence means.
 */
import { PiCommandJobs } from './pi-command-jobs'
import type {
  BackgroundTask, BackgroundTaskModelAttempt, BackgroundTaskModelUsage,
  BackgroundTaskUsageCoverage, BackgroundWork
} from '../../shared/background-work'

export type PiTaskModelAttempt = BackgroundTaskModelAttempt
export type PiTaskModelUsage = BackgroundTaskModelUsage
export type PiTaskUsageCoverage = BackgroundTaskUsageCoverage

export type PiTaskRunState = 'queued' | 'running' | 'paused' | 'complete' | 'failed' | 'stopped' | 'rejected'
export type PiTaskKind = 'subagent' | 'workflow' | 'step' | 'command' | 'unknown'
export type PiTaskEvidence = 'confirmed' | 'partial' | 'unconfirmed' | 'lost'
export type PiTaskSource = 'launch' | 'tool' | 'widget' | 'bridge' | 'event'
export type PiDeliveryOwner = 'native' | 'intercom' | 'none' | 'host'
export type PiDeliveryPhase = 'pending' | 'accepted' | 'failed' | 'unknown'
export const PI_UNLINKED_NOTIFICATION_CATEGORIES = ['no_reference', 'unmatched', 'ambiguous', 'post_loss'] as const
export type PiUnlinkedNotificationCategory = typeof PI_UNLINKED_NOTIFICATION_CATEGORIES[number]
export interface PiUnlinkedNotificationCount {
  category: PiUnlinkedNotificationCategory
  count: number
}

export const PI_TASK_TERMINAL_STATES: ReadonlySet<PiTaskRunState> = new Set(['complete', 'failed', 'stopped', 'rejected'])
const ALL_STATES: ReadonlySet<string> = new Set(['queued', 'running', 'paused', 'complete', 'failed', 'stopped', 'rejected'])
const ALL_KINDS: ReadonlySet<string> = new Set(['subagent', 'workflow', 'step'])

export interface PiTaskRecord {
  runId: string
  attemptId: string
  kind: PiTaskKind
  state: PiTaskRunState | 'unknown'
  label: string
  canInspect: boolean
  canStop: boolean
  parentId?: string
  childId?: string
  toolCallId?: string
  modelAttempts?: PiTaskModelAttempt[]
  usageCoverage?: PiTaskUsageCoverage
  /** Which evidence last moved this row; a conflict keeps the source and needs reconciliation. */
  source: PiTaskSource
  evidence: PiTaskEvidence
  revision: number
  observedAt: number
  lastEvidenceAt: number
  elapsed?: string
  exitCode?: number
  /** Complete snapshots that did not contain a previously live row. Never terminal by itself. */
  missingSnapshots: number
  /** Scry run that launched the work, when the tool call is known. */
  startedRunId?: string
  /** Non-tool evidence reported this row; a later tool receipt must not erase its provenance. */
  independentlyReported?: boolean
}

export interface PiDeliveryRecord {
  sessionId: string
  deliveryId: string
  members: { runId: string; attemptId: string }[]
  owner: PiDeliveryOwner
  phase: PiDeliveryPhase
  /** View revision: monotonic local ordering for rendering and dedupe. */
  revision: number
  /** Source ordering from the delivery ledger. Never overwritten by a view bump. */
  sourceRevision?: number
  receiptId?: string
  nativeTurnId?: string
}

export interface PiTaskSnapshot {
  revision: number
  complete: boolean
  tasks: PiTaskRecord[]
  deliveries: PiDeliveryRecord[]
}

export interface PiTaskAcceptedIdentity {
  runId: string
  attemptId: string
  /** Exact snapshot row whose evidence was merged; refused duplicate rows never carry it. */
  sourceNode?: AsyncSnapshotNode
}

/** `accepted` names only rows whose snapshot evidence was merged; stale and refused rows are absent. */
export interface PiTaskSnapshotResult extends PiTaskSnapshot {
  accepted: PiTaskAcceptedIdentity[]
}

interface MergeOutcome {
  task?: PiTaskRecord
  accepted: boolean
}

export interface PiTaskWireRow {
  runId: string
  attemptId: string
  kind: PiTaskKind
  state: PiTaskRunState | 'unknown'
  label: string
  canInspect: boolean
  canStop: boolean
  parentId?: string
  childId?: string
  toolCallId?: string
  modelAttempts?: PiTaskModelAttempt[]
  usageCoverage?: PiTaskUsageCoverage
}

export interface PiTaskWire {
  sessionId: string
  revision: number
  complete: boolean
  tasks: PiTaskWireRow[]
  deliveries: PiDeliveryRecord[]
}

export interface AsyncSnapshotNode {
  id: string
  /** Stable attempt identity; absent in widget snapshots that only carry a runId. */
  attemptId?: string
  kind: PiTaskKind
  /** False when the source omitted or redacted the kind; absent means the caller stated it. */
  kindExplicit?: boolean
  /** Best usable title after applying the displayTitle → agentName → stable ordinal priority. */
  label: string
  /** 3 = independent public title, 2 = safe role name, 1 = legacy label, 0 = stable ordinal. */
  labelRank?: number
  state: PiTaskRunState
  parentId?: string
  childId?: string
  toolCallId?: string
  modelAttempts?: PiTaskModelAttempt[]
  modelAttemptsTruncated?: boolean
  children?: AsyncSnapshotNode[]
}

export type PiTaskSnapshotScope = { kind: 'session' } | { kind: 'task'; runId: string }

export interface AsyncSnapshot {
  generatedAt: number
  runs: AsyncSnapshotNode[]
  omittedRuns: number
}

const MAX_TASKS = 64
const MAX_LABEL = 160
const MAX_TOOL_TEXT = 2_000
const MAX_IDENTITY = 256
const MAX_MODEL_ATTEMPTS = 32

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {}
}

function text(value: unknown, max = MAX_LABEL): string {
  if (typeof value !== 'string') return ''
  // Control characters are display-breaking in a terminal and meaningless in a card; the
  // renderer additionally treats every string as plain text.
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max)
}

function time(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/** Null rejects the row. A malformed link must never become a missing link or a display alias. */
export function identityId(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value !== 'string') continue
    if (/[\u0000-\u001f\u007f]/.test(value)) return null
    const id = value.trim()
    if (id) return id.length <= MAX_IDENTITY ? id : null
  }
  return ''
}

function taskIdentity(row: Record<string, unknown>, sourceId: unknown) {
  const runId = identityId(sourceId)
  const attemptId = identityId(row.attemptId)
  const childId = identityId(row.childId)
  const parentId = identityId(row.parentId)
  const toolCallId = identityId(row.toolCallId)
  if (runId === null || attemptId === null || childId === null || parentId === null || toolCallId === null) return
  return {
    runId,
    ...(attemptId ? { attemptId } : {}),
    ...(childId ? { childId } : {}),
    ...(parentId ? { parentId } : {}),
    ...(toolCallId ? { toolCallId } : {})
  }
}

// A redacted placeholder proves no name. It must never replace a usable title that arrived earlier.
const PLACEHOLDER_TITLE = /^(?:\[?\s*(?:redacted|masked|hidden|withheld|private|restricted|redact|脱敏|已脱敏)\s*\]?|\(\s*redacted\s*\)|未命名(?:任务)?|匿名(?:任务)?|unknown|[*•·.…_\-]{1,})$/i

export function isUsableTaskTitle(value: string): boolean {
  const trimmed = value.trim()
  return trimmed.length > 0 && !PLACEHOLDER_TITLE.test(trimmed)
}

export function usableTaskTitle(value: unknown): string {
  const cleaned = text(value)
  return isUsableTaskTitle(cleaned) ? cleaned : ''
}

const MODEL_USAGE_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'cost', 'turns'] as const

// Provider error text is arbitrary and may carry credentials, private paths or raw diagnostics.
// Only a finite structural classification crosses the boundary; raw text is never retained.
export const PI_TASK_MODEL_ATTEMPT_ERROR_CLASSES = ['reported', 'nonzero_exit'] as const
export type PiTaskModelAttemptErrorClass = typeof PI_TASK_MODEL_ATTEMPT_ERROR_CLASSES[number]

function classifyModelAttemptError(value: unknown, exitCode: number | undefined): PiTaskModelAttemptErrorClass | undefined {
  if (!text(value, 1)) return undefined
  return exitCode !== undefined && exitCode !== 0 ? 'nonzero_exit' : 'reported'
}

function modelUsageOf(value: unknown): PiTaskModelUsage | undefined {
  const raw = record(value)
  const usage: PiTaskModelUsage = {}
  let any = false
  for (const field of MODEL_USAGE_FIELDS) {
    const count = raw[field]
    if (typeof count === 'number' && Number.isFinite(count) && count >= 0) {
      usage[field] = count
      any = true
    }
  }
  if (!any) return undefined
  // Rotom initializes usage to zeros and only counts turns when a usage event arrived; an
  // all-zero default is missing evidence, not zero consumption.
  const observed = (usage.turns ?? 0) > 0 || MODEL_USAGE_FIELDS
    .filter((field) => field !== 'turns')
    .some((field) => (usage[field] ?? 0) > 0)
  return observed ? usage : undefined
}

function usageCoverageOf(usage: PiTaskModelUsage | undefined): PiTaskUsageCoverage {
  if (!usage) return 'unavailable'
  const present = MODEL_USAGE_FIELDS.filter((field) => typeof usage[field] === 'number').length
  if (present === MODEL_USAGE_FIELDS.length) return 'complete'
  return present > 0 ? 'partial' : 'unavailable'
}

interface ParsedModelAttempts {
  attempts: PiTaskModelAttempt[]
  truncated: boolean
}

/** Only runtime attempts count. Requested models and legacy placeholders never become actual. */
function parseTaskModelAttempts(value: unknown): ParsedModelAttempts | undefined {
  if (!Array.isArray(value)) return undefined
  const attempts: PiTaskModelAttempt[] = []
  let truncated = false
  for (const item of value) {
    const row = record(item)
    if (row.truncated === true) {
      truncated = true
      continue
    }
    if (typeof row.success !== 'boolean') continue
    if (attempts.length >= MAX_MODEL_ATTEMPTS) {
      truncated = true
      break
    }
    const rawModel = text(row.model, 256)
    const model = rawModel && rawModel.toLowerCase() !== 'default' ? rawModel : undefined
    const exitCode = typeof row.exitCode === 'number' && Number.isInteger(row.exitCode) && Math.abs(row.exitCode) <= 255
      ? row.exitCode : undefined
    const error = classifyModelAttemptError(row.error, exitCode)
    const usage = modelUsageOf(row.usage)
    // `success` is attempt evidence by itself. The bridge strips `model: default` and zero
    // usage placeholders, so re-normalizing its row must keep the unknown-model attempt.
    attempts.push({
      ...(model ? { model } : {}),
      success: row.success,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(error ? { error } : {}),
      ...(usage ? { usage } : {}),
      usageCoverage: usageCoverageOf(usage)
    })
  }
  if (attempts.length === 0 && !truncated) return undefined
  return { attempts, truncated }
}

export function normalizeTaskModelAttempts(value: unknown): PiTaskModelAttempt[] | undefined {
  const parsed = parseTaskModelAttempts(value)
  return parsed && parsed.attempts.length > 0 ? parsed.attempts : undefined
}

function usageCoverageOfAttempts(
  attempts: readonly PiTaskModelAttempt[] | undefined,
  truncated = false
): PiTaskUsageCoverage | undefined {
  if (!attempts || attempts.length === 0) return truncated ? 'partial' : undefined
  if (truncated) return 'partial'
  if (attempts.every((attempt) => attempt.usageCoverage === 'complete')) return 'complete'
  if (attempts.every((attempt) => attempt.usageCoverage === 'unavailable')) return 'unavailable'
  return 'partial'
}

function cloneModelAttempts(attempts: readonly PiTaskModelAttempt[] | undefined): PiTaskModelAttempt[] | undefined {
  if (!attempts) return undefined
  return attempts.map((attempt) => ({
    ...attempt,
    ...(attempt.usage ? { usage: { ...attempt.usage } } : {})
  }))
}

/** Visible task fields decide whether a mutation deserves a new snapshot revision. */
function taskVisibilityKey(task: PiTaskRecord): string {
  const attempts = task.modelAttempts?.map((attempt) => [
    attempt.model ?? null,
    attempt.success,
    attempt.exitCode ?? null,
    attempt.error ?? null,
    attempt.usageCoverage,
    attempt.usage ? MODEL_USAGE_FIELDS.map((field) => attempt.usage![field] ?? null) : null
  ]) ?? null
  return JSON.stringify([
    task.runId, task.attemptId, task.kind, task.state, task.label,
    task.canInspect, task.canStop,
    task.parentId ?? null, task.childId ?? null, task.toolCallId ?? null,
    attempts, task.usageCoverage ?? null,
    task.source, task.evidence, task.observedAt, task.lastEvidenceAt,
    task.elapsed ?? null, task.exitCode ?? null, task.missingSnapshots,
    task.startedRunId ?? null
  ])
}

/**
 * A receipt may repeat the run id as its child id without naming a parent. Such a row is the
 * root run itself, not its own child: only a distinct child id or one owned by a parent
 * identifies a child row.
 */
function normalizeChildId(runId: string, childId: string | undefined, parentId: string | undefined): string | undefined {
  if (childId === undefined) return undefined
  return childId === runId && parentId === undefined ? undefined : childId
}

function taskChildId(task: Pick<PiTaskRecord, 'runId' | 'childId' | 'parentId'>): string | undefined {
  return normalizeChildId(task.runId, task.childId, task.parentId)
}

/**
 * A nested row's child id that only repeats its run id is a placeholder for the row itself, not
 * a distinct child identity; identity matching treats it the same as a missing child id.
 */
function matchingChildId(runId: string, childId: string | undefined, parentId: string | undefined): string | undefined {
  const childIdValue = taskChildId({ runId, childId, parentId })
  return childIdValue === runId ? undefined : childIdValue
}

function matchingTaskChildId(task: Pick<PiTaskRecord, 'runId' | 'childId' | 'parentId'>): string | undefined {
  return matchingChildId(task.runId, task.childId, task.parentId)
}

/** A complete task-scoped reply also judges every known descendant of the scoped run. */
function tasksInTaskScope(
  tasks: readonly PiTaskRecord[],
  scopeRunId: string
): Set<PiTaskRecord> {
  const byRunId = new Map<string, PiTaskRecord[]>()
  for (const task of tasks) {
    const group = byRunId.get(task.runId)
    if (group) group.push(task)
    else byRunId.set(task.runId, [task])
  }
  const inScope = new Set<PiTaskRecord>()
  const queue: PiTaskRecord[] = []
  const add = (task: PiTaskRecord) => {
    if (inScope.has(task)) return
    inScope.add(task)
    queue.push(task)
  }
  const dependents = new Map<PiTaskRecord, PiTaskRecord[]>()
  const remaining = new Map<PiTaskRecord, number>()
  for (const task of tasks) {
    if (task.runId === scopeRunId || matchingTaskChildId(task) === scopeRunId || task.parentId === scopeRunId) {
      add(task)
      continue
    }
    if (task.parentId === undefined) continue
    const parents = byRunId.get(task.parentId)
    if (!parents || parents.length === 0) continue
    // A shared parentId is ambiguous unless every candidate parent is itself in scope. Cycles
    // without a direct scope anchor never reach zero remaining parents and terminate.
    remaining.set(task, parents.length)
    for (const parent of parents) {
      const list = dependents.get(parent)
      if (list) list.push(task)
      else dependents.set(parent, [task])
    }
  }
  for (let index = 0; index < queue.length; index++) {
    for (const dependent of dependents.get(queue[index]) ?? []) {
      const left = (remaining.get(dependent) ?? 0) - 1
      remaining.set(dependent, left)
      if (left === 0) add(dependent)
    }
  }
  return inScope
}

function linksCompatible(existing: string | undefined, incoming: string | undefined): boolean {
  return incoming === undefined || existing === undefined || existing === incoming
}

function toolLinksCompatible(existing: string | undefined, incoming: string | undefined): boolean {
  return linksCompatible(existing, incoming)
}

interface IncomingIdentity {
  runId: string
  attemptId?: string
  childId?: string
  parentId?: string
  kind: PiTaskKind
  kindExplicit?: boolean
  toolCallId?: string
}

/** Known identity links agree; missing evidence never conflicts with a known link. */
function identityLinksCompatible(task: PiTaskRecord, incoming: IncomingIdentity, exclude?: PiTaskRecord): boolean {
  if (exclude !== undefined && task === exclude) return false
  if (!linksCompatible(task.toolCallId, incoming.toolCallId)) return false
  const incomingChild = matchingChildId(incoming.runId, incoming.childId, incoming.parentId)
  if (!linksCompatible(matchingTaskChildId(task), incomingChild)) return false
  if (!linksCompatible(task.parentId, incoming.parentId)) return false
  return true
}

/** Only two stated kinds can contradict; a missing kind is unknown evidence. */
function kindConflicts(taskKind: PiTaskKind, taskExplicit: boolean, incoming: IncomingIdentity): boolean {
  return taskExplicit && incoming.kindExplicit !== false && taskKind !== incoming.kind
}

/** A synthetic row may become an attempt only when its known identity does not conflict. */
function syntheticRowMatches(synthetic: PiTaskRecord, incoming: IncomingIdentity, syntheticKindExplicit = true): boolean {
  if (kindConflicts(synthetic.kind, syntheticKindExplicit, incoming)) return false
  const syntheticChild = matchingTaskChildId(synthetic)
  const incomingChild = matchingChildId(incoming.runId, incoming.childId, incoming.parentId)
  if (syntheticChild !== incomingChild) {
    // A nested self-child placeholder is missing child evidence, not a conflicting child; it may
    // adopt a real child id only under the same explicit parent. A root/parent row is never
    // reinterpreted as a nested child just because a nested event names some parent.
    const placeholderUnderSameParent = syntheticChild === undefined &&
      synthetic.parentId !== undefined && synthetic.parentId === incoming.parentId
    if (!placeholderUnderSameParent) return false
  }
  if (!linksCompatible(synthetic.parentId, incoming.parentId)) return false
  if (incoming.parentId !== undefined && synthetic.parentId === undefined &&
      syntheticChild === undefined) return false
  return toolLinksCompatible(synthetic.toolCallId, incoming.toolCallId)
}

function stateOf(value: unknown): PiTaskRunState | undefined {
  if (value === 'completed') return 'complete'
  if (value === 'pending') return 'queued'
  return typeof value === 'string' && ALL_STATES.has(value) ? value as PiTaskRunState : undefined
}

/**
 * The v1 widget is structured evidence. An unparsable or future-version payload is an evidence
 * gap: the caller keeps its current state instead of reading a clear as completion. `omitted`
 * is part of the evidence — a capped snapshot proves nothing about the rows it left out.
 */
export function parseAsyncSnapshot(
  raw: unknown,
  options: {
    idField?: 'id' | 'runId'
    onNode?: (source: Record<string, unknown>, parsed: AsyncSnapshotNode, nested: boolean) => void
  } = {}
): AsyncSnapshot | undefined {
  const value = record(raw)
  if (value.kind !== 'pi-subagents.async-status-snapshot' || value.version !== 1) return undefined
  const generatedAt = time(value.generatedAt)
  if (generatedAt === undefined || !Array.isArray(value.runs)) return undefined
  const omitted = record(value.omitted)
  const omittedRuns = typeof omitted.runs === 'number' && Number.isFinite(omitted.runs) && omitted.runs > 0
    ? Math.trunc(omitted.runs) : 0
  const runs: AsyncSnapshotNode[] = []
  const ordinal = new Map<PiTaskKind, number>()
  const walk = (input: unknown, depth: number): AsyncSnapshotNode | undefined => {
    if (depth > 8) return undefined
    const node = record(input)
    const identity = taskIdentity(node, node[options.idField ?? 'id'])
    if (!identity?.runId) return undefined
    const { runId: id, ...links } = identity
    const state = stateOf(node.state)
    if (!state) return undefined
    const explicitKind = typeof node.kind === 'string' && ALL_KINDS.has(node.kind)
      ? node.kind as PiTaskKind : undefined
    const kind = explicitKind ?? 'subagent'
    // Rotom names a title explicitly so the host never recovers one from prompt or logs. Older
    // snapshots only have the legacy label and keep working as a lower-priority fallback.
    const publicTitle = usableTaskTitle(node.displayTitle)
    const roleName = usableTaskTitle(node.agentName)
    // Once the new protocol fields exist, an empty or redacted title must not reopen the raw
    // legacy label (often prompt text). Only old snapshots without those fields use it.
    const titledByProtocol = node.displayTitle !== undefined || node.agentName !== undefined
    const legacy = titledByProtocol ? '' : usableTaskTitle(node.label)
    let label = publicTitle || roleName || legacy
    let labelRank = publicTitle ? 3 : roleName ? 2 : legacy ? 1 : 0
    if (!label) {
      const next = (ordinal.get(kind) ?? 0) + 1
      ordinal.set(kind, next)
      label = `${kind} ${next}`
      labelRank = 0
    }
    const children = Array.isArray(node.children)
      ? node.children.map((child) => walk(child, depth + 1)).filter((child): child is AsyncSnapshotNode => Boolean(child))
      : undefined
    const parsedAttempts = parseTaskModelAttempts(node.modelAttempts)
    const modelAttempts = parsedAttempts && parsedAttempts.attempts.length > 0
      ? parsedAttempts.attempts : undefined
    const parsed: AsyncSnapshotNode = {
      id,
      ...links,
      kind,
      kindExplicit: explicitKind !== undefined,
      label,
      labelRank,
      state,
      ...(modelAttempts !== undefined ? { modelAttempts } : {}),
      ...(parsedAttempts?.truncated ? { modelAttemptsTruncated: true } : {}),
      ...(children && children.length > 0 ? { children } : {})
    }
    options.onNode?.(node, parsed, depth > 0)
    return parsed
  }
  for (const run of value.runs) {
    const parsed = walk(run, 0)
    if (parsed) runs.push(parsed)
  }
  return { generatedAt, runs, omittedRuns }
}

export interface PiToolEvidence {
  toolCallId?: string
  tool?: string
  details?: unknown
  text?: string
}

const ROW_KIND_EXPLICIT = new WeakMap<PiTaskRecord, boolean>()

function rowKindExplicit(row: PiTaskRecord): boolean {
  return ROW_KIND_EXPLICIT.get(row) ?? true
}

/** A subagent tool result is a launch receipt, not a completion. Only explicit ids/statuses count. */
export function parseToolEvidence(evidence: PiToolEvidence, at: number): PiTaskRecord[] {
  const details = record(evidence.details)
  const toolCallId = identityId(evidence.toolCallId)
  if (toolCallId === null) return []
  const rows: PiTaskRecord[] = []
  const push = (input: {
    runId: unknown; attemptId?: unknown; state?: unknown; agent?: unknown; label?: unknown
    parentId?: unknown; childId?: unknown; kind?: PiTaskKind; kindExplicit?: boolean; index?: unknown
  }, parentId?: unknown): void => {
    const runId = identityId(input.runId)
    const attemptId = identityId(input.attemptId)
    const parent = identityId(parentId)
    const child = identityId(input.childId)
    if (!runId || attemptId === null || parent === null || child === null) return
    const linkedParent = parent || undefined
    const state = stateOf(input.state)
    const kind: PiTaskKind = input.kind ?? 'subagent'
    const label = text(input.agent) || text(input.label)
    const childId = normalizeChildId(runId, child || undefined, linkedParent)
    const row: PiTaskRecord = {
      runId,
      attemptId: attemptId || runId,
      kind,
      // A result that carries an id but no explicit state does not prove the run is live or over.
      state: state ?? 'running',
      label,
      canInspect: false,
      canStop: false,
      ...(linkedParent ? { parentId: linkedParent } : {}),
      ...(childId ? { childId } : {}),
      ...(toolCallId ? { toolCallId } : {}),
      source: 'tool',
      evidence: state ? 'confirmed' : 'partial',
      revision: 0,
      observedAt: at,
      lastEvidenceAt: at,
      missingSnapshots: 0
    }
    ROW_KIND_EXPLICIT.set(row, input.kindExplicit ?? true)
    rows.push(row)
  }

  const asyncId = identityId(details.asyncId, details.runId)
  const rootMode = details.mode === 'workflow' ? 'workflow' : details.mode === 'subagent' ? 'subagent' : undefined
  const rootKind: PiTaskKind = rootMode ?? 'subagent'
  if (asyncId) {
    push({
      runId: asyncId,
      attemptId: details.attemptId,
      state: details.status ?? details.state,
      agent: details.agent,
      label: details.label ?? details.description,
      kind: rootKind,
      kindExplicit: rootMode !== undefined
    }, details.parentWorkflowRunId)
  }
  if (Array.isArray(details.results)) {
    for (const [index, item] of details.results.entries()) {
      const result = record(item)
      const runId = identityId(result.asyncId, result.runId, result.id)
      const resultId = identityId(result.id)
      if (!runId || resultId === null) continue
      const resultKind = typeof result.kind === 'string' && ALL_KINDS.has(result.kind)
        ? result.kind as PiTaskKind : undefined
      push({
        runId,
        attemptId: result.attemptId,
        state: result.status ?? result.state,
        agent: result.agent,
        label: result.label ?? result.description,
        // `result.id` names the run when the receipt carries no async id; only a distinct
        // explicit id is a child identity. A runId-only result is the run itself.
        childId: resultId && resultId !== runId ? resultId : undefined,
        kind: resultKind,
        kindExplicit: resultKind !== undefined,
        index
      })
    }
  }
  if (Array.isArray(details.steps)) {
    for (const [index, item] of details.steps.entries()) {
      const step = record(item)
      const parent = asyncId
      if (!parent) continue
      const stepId = identityId(step.id)
      if (stepId === null) continue
      const id = stepId || `${parent}:step-${index}`
      push({
        runId: parent,
        attemptId: parent,
        state: step.status ?? step.state,
        agent: step.agent,
        label: step.label,
        childId: id,
        kind: 'step',
        kindExplicit: true,
        index
      }, parent)
    }
  }
  return rows
}

function capLabel(value: string): string {
  return text(value, MAX_LABEL) || '未命名任务'
}

interface AttemptlessMatch {
  matched: PiTaskRecord[]
  conflicts: PiTaskRecord[]
  kindConflicts: PiTaskRecord[]
}

/**
 * Attemptless evidence without a child id keeps top-level runs and named-parent children apart:
 * a top-level row never adopts a child row, and a child row never adopts its parent row.
 */
function childlessPositionMatches(
  task: Pick<PiTaskRecord, 'runId' | 'childId' | 'parentId'>,
  incoming: { runId: string; parentId?: string }
): boolean {
  if (incoming.parentId === undefined) return matchingTaskChildId(task) === undefined && task.parentId === undefined
  return task.parentId === incoming.parentId ||
    (task.parentId === undefined && matchingTaskChildId(task) === undefined && task.runId !== incoming.parentId)
}

/**
 * One identity decision for attemptless evidence. A row matches only when run, child/parent
 * ownership and kind leave exactly one compatible candidate. A named child never adopts a row
 * owned by a different parent; an exact toolCallId link outranks rows with no known tool link.
 * Rows that disagree about a known tool link are reported as conflicts, never merged.
 */
function matchAttemptlessTasks(
  tasks: Iterable<PiTaskRecord>,
  incoming: Omit<IncomingIdentity, 'attemptId'>,
  exclude?: PiTaskRecord,
  isKindExplicit: (task: PiTaskRecord) => boolean = () => true
): AttemptlessMatch {
  const base = [...tasks].filter((task) =>
    task !== exclude && task.runId === incoming.runId &&
    linksCompatible(task.parentId, incoming.parentId))
  const incomingChild = matchingChildId(incoming.runId, incoming.childId, incoming.parentId)
  let structural: PiTaskRecord[]
  if (incomingChild !== undefined) {
    const exact = base.filter((task) => matchingTaskChildId(task) === incomingChild)
    if (exact.length > 0) {
      structural = exact
    } else if (incoming.parentId !== undefined) {
      // A named child identity never adopts its parent row, a sibling's row or a row already
      // owned by another parent. Only an unassigned row (or a self-child placeholder) of the
      // same kind stays eligible.
      const unassigned = base.filter((task) =>
        matchingTaskChildId(task) === undefined &&
        !kindConflicts(task.kind, isKindExplicit(task), incoming) &&
        (task.parentId === incoming.parentId || task.runId !== incoming.parentId) &&
        linksCompatible(task.parentId, incoming.parentId))
      const byParent = unassigned.filter((task) => task.parentId === incoming.parentId)
      structural = byParent.length > 0 ? byParent : unassigned
    } else {
      structural = []
    }
  } else {
    // A workflow and its steps share a runId. A top-level node never adopts a child row; a
    // nested node never adopts its own parent row or a row owned by another parent.
    structural = base.filter((task) => childlessPositionMatches(task, incoming))
  }
  let conflicts: PiTaskRecord[] = []
  if (incoming.toolCallId !== undefined) {
    const exact = structural.filter((task) => task.toolCallId === incoming.toolCallId)
    conflicts = structural.filter((task) => !toolLinksCompatible(task.toolCallId, incoming.toolCallId))
    structural = exact.length ? exact : structural.filter((task) => task.toolCallId === undefined)
  }
  if (structural.length === 1 && kindConflicts(structural[0].kind, isKindExplicit(structural[0]), incoming)) {
    return { matched: [], conflicts, kindConflicts: [structural[0]] }
  }
  if (structural.length > 1 && incoming.kindExplicit !== false) {
    const sameKind = structural.filter((task) => task.kind === incoming.kind)
    if (sameKind.length > 0) {
      const mismatched = structural.filter((task) => kindConflicts(task.kind, isKindExplicit(task), incoming))
      return { matched: sameKind, conflicts, kindConflicts: mismatched }
    }
  }
  return { matched: structural, conflicts, kindConflicts: [] }
}

/** An attemptless row uses a placeholder attempt id; a named child keeps its own identity. */
function syntheticAttemptId(nodeId: string, childId: string | undefined, nodeAttempt: string | undefined): string {
  if (nodeAttempt) return nodeAttempt
  return childId ?? nodeId
}

function isSyntheticAttemptTask(task: PiTaskRecord): boolean {
  return task.attemptId === task.runId || (task.childId !== undefined && task.attemptId === task.childId)
}

/** Only a synthetic row for this node's own child identity may be upgraded to a real attempt. */
function findSyntheticAttemptTask(
  tasks: Iterable<PiTaskRecord>,
  incoming: Omit<IncomingIdentity, 'attemptId'>,
  exclude: readonly PiTaskRecord[] = [],
  isKindExplicit: (task: PiTaskRecord) => boolean = () => true
): PiTaskRecord | undefined {
  for (const task of tasks) {
    if (exclude.includes(task) || task.runId !== incoming.runId || !isSyntheticAttemptTask(task)) continue
    // A parent row sharing this run id is never a child attempt, even when kinds coincide.
    // A distinct child identity is a child row, not its parent, even under a shared run id.
    if (incoming.parentId !== undefined && task.runId === incoming.parentId &&
        task.parentId !== incoming.parentId && matchingTaskChildId(task) === undefined) continue
    if (syntheticRowMatches(task, incoming, isKindExplicit(task))) return task
  }
  return undefined
}

/**
 * The session's task evidence, merged by identity. `at` is supplied by the caller so tests can
 * drive timing without fake clocks in production code.
 */
export class PiTaskState {
  #tasks = new Map<string, PiTaskRecord>()
  readonly #providerId: 'pi' | 'rotom'
  constructor(options: { providerId?: 'pi' | 'rotom' } = {}) {
    this.#providerId = options.providerId ?? 'pi'
  }
  #commands = new PiCommandJobs()
  #deliveries = new Map<string, PiDeliveryRecord>()
  #revision = 0
  /** Source ordering is only comparable inside one bridge instance and one snapshot scope. */
  #snapshotOrder = new Map<string, { instanceId: string; generatedAt: number; revision?: number }>()
  /** Evidence follows the row across identity upgrades and expires with a consumed launch. */
  #titles = new WeakMap<PiTaskRecord, { rank: number; at: number }>()
  #inferredKind = new WeakSet<PiTaskRecord>()
  /** Highest ordinal ever assigned per kind, so retitled rows never release a number for reuse. */
  #ordinalSeqs = new Map<PiTaskKind, number>()
  /** Accepted stop time per task identity object, so older snapshots cannot restore canStop. */
  #stopRequestedAt = new WeakMap<PiTaskRecord, number>()
  #lost = false

  get revision(): number {
    return this.#revision
  }

  private bump(): number {
    if (this.#revision < Number.MAX_SAFE_INTEGER) this.#revision += 1
    return this.#revision
  }

  private commitTask(task: PiTaskRecord, before: string): boolean {
    if (taskVisibilityKey(task) === before) return false
    task.revision = this.bump()
    return true
  }

  private key(runId: string, attemptId: string): string {
    return `${runId}\u0000${attemptId}`
  }

  private provisionalFor(toolCallId: string | undefined): PiTaskRecord | undefined {
    if (!toolCallId) return undefined
    const id = `tool:${toolCallId}`
    const task = this.#tasks.get(this.key(id, id))
    return task?.source === 'launch' && task.toolCallId === toolCallId ? task : undefined
  }

  observeCommand(event: Record<string, unknown>, runId: string | undefined, at: number): boolean {
    if (this.#lost) return false
    const row = this.#commands.observe(event, runId, at)
    if (!row) return false
    row.revision = this.bump()
    return true
  }

  /**
   * Native task notifications only act when their structured details name one existing task.
   * Unlinked members stay in a bounded classified summary and never create or change a task.
   */
  observeNotification(message: Record<string, unknown>, at: number): {
    consumed: boolean
    changed: boolean
    unlinked: PiUnlinkedNotificationCount[]
  } {
    if (message.role !== 'custom' || message.customType !== 'subagent-notify') {
      return { consumed: false, changed: false, unlinked: [] }
    }
    const details = record(message.details)
    // Single notifications carry their fields directly; grouped Rotom notifications use
    // `items`, while the older synthetic fixture shape used `members`.
    const members = Array.isArray(details.items) ? details.items.map(record)
      : Array.isArray(details.members) ? details.members.map(record)
        : [details]
    if (this.#lost) {
      return {
        consumed: false, changed: false,
        unlinked: [{ category: 'post_loss', count: Math.max(1, members.length) }]
      }
    }
    const unlinked = new Map<PiUnlinkedNotificationCategory, number>()
    const tally = (category: PiUnlinkedNotificationCategory): void => {
      unlinked.set(category, (unlinked.get(category) ?? 0) + 1)
    }
    if (members.length === 0) tally('no_reference')
    const linked = new Map<string, { task: PiTaskRecord; states: Array<PiTaskRunState | undefined> }>()
    for (const member of members) {
      const identity = taskIdentity(member, member.runId ?? member.id)
      if (!identity) {
        tally('unmatched')
        continue
      }
      const { runId, attemptId: rawAttemptId, toolCallId } = identity
      const attemptId = rawAttemptId && rawAttemptId !== runId ? rawAttemptId : undefined
      const childId = normalizeChildId(runId, identity.childId, undefined)
      if (!runId && !childId && !toolCallId) {
        tally('no_reference')
        continue
      }
      const rootOnly = runId !== '' && attemptId === undefined && childId === undefined
      // A run with a root row names that root; a lone top-level childId row is its run's owner.
      const runHasRoot = rootOnly && [...this.#tasks.values()].some((task) =>
        task.runId === runId && task.parentId === undefined && matchingTaskChildId(task) === undefined)
      const matches = [...this.#tasks.values()].filter((task) =>
        (!runId || task.runId === runId) &&
        (!attemptId || task.attemptId === attemptId) &&
        (!childId || matchingTaskChildId(task) === childId) &&
        (!rootOnly || (task.parentId !== runId &&
          (matchingTaskChildId(task) === undefined || (!runHasRoot && task.parentId === undefined)))) &&
        (!toolCallId || task.toolCallId === toolCallId))
      // A missing or ambiguous link stays unassociated; never guess by worker name or time.
      if (matches.length === 0) {
        tally('unmatched')
        continue
      }
      if (matches.length > 1) {
        tally('ambiguous')
        continue
      }
      const task = matches[0]
      const state = stateOf(member.state ?? member.status ?? details.state ?? details.status)
      const key = this.key(task.runId, task.attemptId)
      const entry = linked.get(key)
      if (entry) entry.states.push(state)
      else linked.set(key, { task, states: [state] })
    }
    const unlinkedRecords = [...unlinked.entries()].map(([category, count]) => ({ category, count }))
    if (linked.size === 0) return { consumed: false, changed: false, unlinked: unlinkedRecords }
    let changed = false
    for (const { task, states } of linked.values()) {
      const before = taskVisibilityKey(task)
      let accepted = false
      for (const state of states) {
        if (!state) continue
        if (this.applyEventState(task, state, at, 'event')) accepted = true
      }
      if (accepted && this.commitTask(task, before)) changed = true
    }
    return { consumed: true, changed, unlinked: unlinkedRecords }
  }

  private allTasks(): PiTaskRecord[] {
    return [...this.#tasks.values(), ...this.#commands.all()]
  }

  /** A terminated process cannot report again; its live tasks lose evidence, they do not succeed. */
  lose(at: number): void {
    if (this.#lost) return
    this.#lost = true
    const revision = this.bump()
    for (const task of this.allTasks()) {
      if (PI_TASK_TERMINAL_STATES.has(task.state as PiTaskRunState) || task.state === 'unknown') continue
      task.evidence = 'lost'
      task.revision = revision
      task.lastEvidenceAt = Math.max(task.lastEvidenceAt, at)
      task.canInspect = false
      task.canStop = false
    }
  }

  /** Merge a widget or Bridge v1 snapshot. Ordering is judged only within one instance and scope. */
  applySnapshot(snapshot: AsyncSnapshot, at: number, options: {
    source?: PiTaskSource
    complete?: boolean
    bridgeRevision?: number
    runId?: string
    omissionCutoffAt?: number
    scope?: PiTaskSnapshotScope
    instanceId?: string
  } = {}): PiTaskSnapshotResult | undefined {
    if (this.#lost) return undefined
    const source = options.source ?? 'widget'
    const scope: PiTaskSnapshotScope = options.scope ?? { kind: 'session' }
    const instanceId = options.instanceId ?? 'legacy'
    // An external revision orders replies from one bridge instance and scope only. It never
    // seeds the local view counter, so a huge source revision cannot stall local bumps.
    const bridgeRevision = options.bridgeRevision !== undefined &&
      Number.isSafeInteger(options.bridgeRevision) && options.bridgeRevision >= 0
      ? options.bridgeRevision
      : undefined
    const orderKey = `${source}:${scope.kind === 'session' ? 'session' : `task:${scope.runId}`}`
    const previous = this.#snapshotOrder.get(orderKey)
    if (previous && previous.instanceId === instanceId) {
      if (bridgeRevision !== undefined && previous.revision !== undefined) {
        if (bridgeRevision < previous.revision) return undefined
      } else if (snapshot.generatedAt < previous.generatedAt) return undefined
    }
    // A scoped reply only describes the requested run. Rows outside it are a scope leak, not
    // evidence about a sibling task. Nested matches keep only their ancestor chain; a cloned
    // ancestor keeps the original parsed row as its source so its bridge evidence still lines up.
    const scopedSources = new WeakMap<AsyncSnapshotNode, AsyncSnapshotNode>()
    const sourceNodeOf = (node: AsyncSnapshotNode): AsyncSnapshotNode => scopedSources.get(node) ?? node
    let runs = snapshot.runs
    if (scope.kind === 'task') {
      const matchesScope = (node: AsyncSnapshotNode, parentId: string | undefined): boolean =>
        node.id === scope.runId || matchingChildId(node.id, node.childId, parentId ?? node.parentId) === scope.runId
      const scopeNode = (node: AsyncSnapshotNode, parentId: string | undefined): AsyncSnapshotNode | undefined => {
        if (matchesScope(node, parentId)) return node
        const children = node.children?.map((child) => scopeNode(child, node.id))
          .filter((child): child is AsyncSnapshotNode => child !== undefined)
        if (!children || children.length === 0) return undefined
        const cloned = { ...node, children }
        scopedSources.set(cloned, sourceNodeOf(node))
        return cloned
      }
      const applicable = runs.map((run) => scopeNode(run, undefined))
        .filter((run): run is AsyncSnapshotNode => run !== undefined)
      if (runs.length > 0 && applicable.length === 0) return undefined
      runs = applicable
    }
    this.#snapshotOrder.set(orderKey, {
      instanceId,
      generatedAt: snapshot.generatedAt,
      ...(bridgeRevision !== undefined ? { revision: bridgeRevision } : {})
    })
    const seen = new Set<string>()
    const accepted: PiTaskAcceptedIdentity[] = []
    // Bridge readers report their request time in the observer clock; widget snapshots use the
    // extension's own generatedAt for ordering, so their merge evidence is the receive time.
    const snapshotAt = options.omissionCutoffAt ?? at
    const walk = (node: AsyncSnapshotNode, parent: string | undefined, parentTask?: PiTaskRecord): void => {
      const merged = this.mergeNode(node, parent ?? node.parentId, at, source, options.runId, snapshotAt, seen, parentTask)
      const task = merged.task
      if (task) {
        if (merged.accepted) accepted.push({ runId: task.runId, attemptId: task.attemptId, sourceNode: sourceNodeOf(node) })
        seen.add(this.key(task.runId, task.attemptId))
      }
      for (const child of node.children ?? []) walk(child, node.id, task)
    }
    for (const run of runs) walk(run, undefined)
    // A present terminal row is positive evidence. Absence is only a gap; it becomes
    // "unconfirmed" after a complete snapshot omitted a row that we had seen live. A single-task
    // reply is complete only for its own run, never for the rest of the session.
    const snapshotComplete = options.complete === true && snapshot.omittedRuns === 0
    const sessionComplete = snapshotComplete && scope.kind === 'session'
    const judgedAt = options.omissionCutoffAt ?? snapshot.generatedAt
    const allTasks = [...this.#tasks.values()]
    const scopedTasks = snapshotComplete && scope.kind === 'task'
      ? tasksInTaskScope(allTasks, scope.runId) : undefined
    for (const task of allTasks) {
      if (seen.has(this.key(task.runId, task.attemptId))) {
        if (task.missingSnapshots !== 0) {
          const before = taskVisibilityKey(task)
          task.missingSnapshots = 0
          this.commitTask(task, before)
        }
        continue
      }
      const scopedComplete = scopedTasks?.has(task) === true
      if (!sessionComplete && !scopedComplete) continue
      if (PI_TASK_TERMINAL_STATES.has(task.state as PiTaskRunState) || task.evidence === 'lost') continue
      // An already-unconfirmed row gains nothing from another omission; repeating a complete
      // poll must not manufacture a new revision.
      if (task.evidence === 'unconfirmed') continue
      // A snapshot read before this task's latest evidence cannot judge its absence.
      if (task.lastEvidenceAt > judgedAt) continue
      // An accepted stop after the snapshot request is newer owner evidence as well.
      const stopRequestedAt = this.#stopRequestedAt.get(task)
      if (stopRequestedAt !== undefined && judgedAt <= stopRequestedAt) continue
      // Synthetic launch rows have no async identity and can never appear in a Bridge snapshot;
      // their lifecycle belongs to applyToolResult.
      if (task.source === 'launch') continue
      const provisional = this.provisionalFor(task.toolCallId)
      if (provisional !== undefined && provisional !== task && provisional.lastEvidenceAt > judgedAt) continue
      const before = taskVisibilityKey(task)
      task.missingSnapshots += 1
      if (task.missingSnapshots >= 1 && (task.evidence === 'confirmed' || task.evidence === 'partial')) {
        task.evidence = 'unconfirmed'
        // An unconfirmed task is not a deliverable control target until the owner proves it again.
        changeCapabilities(task, { canInspect: false, canStop: false })
      }
      this.commitTask(task, before)
    }
    return { ...this.snapshot(), accepted }
  }

  private syncOrdinalSeqs(): void {
    for (const task of this.allTasks()) {
      const match = /^(subagent|workflow|step|command|unknown) (\d+)$/.exec(task.label)
      if (!match) continue
      const kind = match[1] as PiTaskKind
      const ordinal = Number(match[2])
      if (Number.isSafeInteger(ordinal) && ordinal > (this.#ordinalSeqs.get(kind) ?? 0)) {
        this.#ordinalSeqs.set(kind, ordinal)
      }
    }
  }

  private nextOrdinal(kind: PiTaskKind): string {
    this.syncOrdinalSeqs()
    const next = (this.#ordinalSeqs.get(kind) ?? 0) + 1
    this.#ordinalSeqs.set(kind, next)
    return `${kind} ${next}`
  }

  private moveTaskIdentity(task: PiTaskRecord, runId: string, attemptId: string): PiTaskRecord {
    const oldKey = this.key(task.runId, task.attemptId)
    const nextKey = this.key(runId, attemptId)
    if (oldKey !== nextKey) {
      this.#tasks.delete(oldKey)
      task.runId = runId
      task.attemptId = attemptId
      this.#tasks.set(nextKey, task)
      task.revision = this.bump()
    }
    return task
  }

  private isKindExplicit(task: PiTaskRecord): boolean {
    return !this.#inferredKind.has(task)
  }

  private setKindEvidence(task: PiTaskRecord, kind: PiTaskKind, explicit: boolean): void {
    task.kind = kind
    if (explicit) this.#inferredKind.delete(task)
    else this.#inferredKind.add(task)
  }

  private mergeProvisional(target: PiTaskRecord, provisional: PiTaskRecord): PiTaskRecord {
    const oldKey = this.key(provisional.runId, provisional.attemptId)
    // A provisional row is consumed by the first merge; repeated adoption must not merge it again.
    if (this.#tasks.get(oldKey) !== provisional) return target
    // Conflicting tool ownership is another identity; keep both rows separate.
    if (!toolLinksCompatible(target.toolCallId, provisional.toolCallId)) return target
    const title = this.#titles.get(provisional)
    this.#tasks.delete(oldKey)
    if (provisional.toolCallId && !target.toolCallId) target.toolCallId = provisional.toolCallId
    if (provisional.startedRunId && !target.startedRunId) target.startedRunId = provisional.startedRunId
    if (provisional.childId && !target.childId) target.childId = provisional.childId
    if (title && isUsableTaskTitle(provisional.label)) {
      // Title priority is rank first, then evidence time; setTitle enforces both.
      this.setTitle(target, provisional.label, title.rank, title.at)
    }
    // Merging deletes the provisional row and must never roll back either row's observation or
    // evidence time.
    target.observedAt = Math.min(target.observedAt, provisional.observedAt)
    target.lastEvidenceAt = Math.max(target.lastEvidenceAt, provisional.lastEvidenceAt)
    target.revision = this.bump()
    return target
  }

  private adoptProvisional(
    provisional: PiTaskRecord,
    attemptId: string,
    incoming: IncomingIdentity
  ): PiTaskRecord | undefined {
    const target = this.#tasks.get(this.key(incoming.runId, attemptId))
    if (target && target !== provisional) {
      // The occupant is another identity unless kind, child and tool ownership agree.
      if (!syntheticRowMatches(target, incoming, this.isKindExplicit(target))) return undefined
      return this.mergeProvisional(target, provisional)
    }
    return this.moveTaskIdentity(provisional, incoming.runId, attemptId)
  }

  private setTitle(task: PiTaskRecord, label: string, rank: number, at: number): void {
    if (!isUsableTaskTitle(label)) return
    const title = this.#titles.get(task)
    const current = title?.rank ?? (isUsableTaskTitle(task.label) ? 1 : 0)
    if (rank < current) return
    // A fallback (rank 0) title never replaces a usable title; it only fills a gap.
    if (rank === 0 && isUsableTaskTitle(task.label)) return
    // Equal-priority titles keep newer evidence; older launch or snapshot text cannot win.
    if (rank === current && title && at < title.at) return
    task.label = capLabel(label)
    this.#titles.set(task, { rank, at })
  }

  private mergeNode(node: AsyncSnapshotNode, parent: string | undefined, at: number, source: PiTaskSource, runId?: string, snapshotAt?: number, seen?: Set<string>, parentTask?: PiTaskRecord): MergeOutcome {
    const effectiveParent = parent ?? node.parentId
    const nodeAttempt = node.attemptId && node.attemptId !== node.id ? node.attemptId : undefined
    const nodeChildId = normalizeChildId(node.id, node.childId, effectiveParent)
    const incoming: Omit<IncomingIdentity, 'attemptId'> = {
      runId: node.id, childId: nodeChildId, parentId: effectiveParent, kind: node.kind,
      kindExplicit: node.kindExplicit !== false, toolCallId: node.toolCallId
    }
    const detailedIncoming: IncomingIdentity = { ...incoming, attemptId: nodeAttempt }
    const markSeen = (task: PiTaskRecord): void => { seen?.add(this.key(task.runId, task.attemptId)) }
    let target: PiTaskRecord | undefined
    let attachedProvisional: PiTaskRecord | undefined
    let moveTo: { runId: string; attemptId: string } | undefined
    let toolConflict = false
    const provisional = this.provisionalFor(node.toolCallId)
    if (nodeAttempt) {
      const occupant = this.#tasks.get(this.key(node.id, nodeAttempt))
      if (occupant) {
        if (!identityLinksCompatible(occupant, detailedIncoming, parentTask) ||
            kindConflicts(occupant.kind, this.isKindExplicit(occupant), detailedIncoming)) {
          // Same attempt key with a conflicting link, kind or a parent/child collision is refused,
          // but the existing row was reported: keep its evidence and capabilities intact.
          markSeen(occupant)
          return { accepted: false }
        }
        target = occupant
      } else {
        if (provisional) {
          // The launch receipt had no async id; the snapshot row names the tool call that started
          // it. A synthetic row for the same run carries accumulated evidence, so merge the
          // provisional link into it and move that row instead of deleting either row's evidence.
          const synthetic = findSyntheticAttemptTask(
            this.#tasks.values(), incoming, parentTask ? [provisional, parentTask] : [provisional],
            (task) => this.isKindExplicit(task))
          if (synthetic) {
            target = synthetic
            attachedProvisional = provisional
            moveTo = { runId: node.id, attemptId: nodeAttempt }
          } else if (identityLinksCompatible(provisional, detailedIncoming, parentTask)) {
            target = provisional
            moveTo = { runId: node.id, attemptId: nodeAttempt }
          }
        } else {
          const synthetic = findSyntheticAttemptTask(
            this.#tasks.values(), incoming, parentTask ? [parentTask] : [],
            (task) => this.isKindExplicit(task))
          if (synthetic) {
            target = synthetic
            moveTo = { runId: node.id, attemptId: nodeAttempt }
          }
        }
      }
    } else {
      const { matched, conflicts, kindConflicts } = matchAttemptlessTasks(
        this.#tasks.values(), incoming, parentTask, (task) => this.isKindExplicit(task))
      // Every row this node named is reported, including tool-link conflicts, kind conflicts and
      // matched siblings; none of them may be downgraded as omitted by a complete snapshot.
      for (const task of [...matched, ...conflicts, ...kindConflicts]) markSeen(task)
      if (kindConflicts.length > 0 && matched.length === 0) return { accepted: false }
      if (matched.length === 1) {
        target = matched[0]
      } else if (matched.length > 1) {
        // Several attempts share this run/childId and the node names none of them. Never invent
        // or overwrite a synthetic row.
        return { accepted: false }
      } else if (conflicts.length > 0) {
        // Rows that disagree about tool ownership are reported, not omitted; a matching launch
        // receipt may still establish the row's own identity.
        toolConflict = true
      }
    }
    if (!target && !nodeAttempt && provisional && provisional !== parentTask) {
      const destinationAttempt = syntheticAttemptId(node.id, nodeChildId, nodeAttempt)
      const occupant = this.#tasks.get(this.key(node.id, destinationAttempt))
      if (!occupant || occupant === provisional) {
        target = provisional
        moveTo = { runId: node.id, attemptId: destinationAttempt }
      }
    }
    if (!target && toolConflict) return { accepted: false }
    if (target && provisional && provisional !== target && provisional !== parentTask) {
      attachedProvisional = provisional
    }
    const parentRecord = parent ? (() => {
      const candidates = [...this.#tasks.values()].filter((task) =>
        task.runId === parent && task.parentId !== parent)
      const direct = candidates.filter((task) => matchingTaskChildId(task) === undefined)
      const pool = direct.length > 0 ? direct : candidates
      return pool.length === 1 ? pool[0] : undefined
    })() : undefined
    const startedRunId = target?.startedRunId ?? attachedProvisional?.startedRunId ??
      parentTask?.startedRunId ?? parentRecord?.startedRunId ?? runId
    if (target) {
      const terminal = PI_TASK_TERMINAL_STATES.has(target.state as PiTaskRunState)
      const incomingTerminal = PI_TASK_TERMINAL_STATES.has(node.state)
      // Evidence that arrived after this snapshot was read cannot be overturned by its older
      // in-flight row, including an older terminal row. A late "running" row cannot reopen a
      // finished attempt either.
      const staleRow = snapshotAt !== undefined && (
        target.lastEvidenceAt > snapshotAt ||
        (attachedProvisional !== undefined && attachedProvisional.lastEvidenceAt > snapshotAt))
      if (staleRow || (terminal && !incomingTerminal)) {
        markSeen(target)
        // Refused rows still prove launch ownership, but not state, titles or attempt evidence.
        const before = taskVisibilityKey(target)
        if (node.toolCallId && !target.toolCallId) target.toolCallId = node.toolCallId
        if (!target.startedRunId && startedRunId) target.startedRunId = startedRunId
        this.commitTask(target, before)
        return { task: target, accepted: false }
      }
      if (attachedProvisional) target = this.mergeProvisional(target, attachedProvisional)
      if (moveTo) target = this.moveTaskIdentity(target, moveTo.runId, moveTo.attemptId)
      const before = taskVisibilityKey(target)
      target.state = node.state
      if (node.kindExplicit !== false) this.setKindEvidence(target, node.kind, true)
      target.evidence = 'confirmed'
      target.source = source
      target.lastEvidenceAt = Math.max(target.lastEvidenceAt, at)
      target.missingSnapshots = 0
      if (incomingTerminal) target.canStop = false
      const titleAt = snapshotAt ?? at
      const ordinalFallback = node.labelRank === 0 || !isUsableTaskTitle(node.label)
      if (ordinalFallback) {
        // Keep a stable ordinal (or a real title) that this row already has; an ordinal from a
        // later snapshot is only a fallback, never a renumbering.
        if (!isUsableTaskTitle(target.label)) this.setTitle(target, this.nextOrdinal(node.kind), 0, titleAt)
      } else {
        this.setTitle(target, node.label, node.labelRank ?? 1, titleAt)
      }
      if (node.modelAttempts !== undefined || node.modelAttemptsTruncated === true) {
        if (node.modelAttempts !== undefined && node.modelAttempts.length > 0) {
          target.modelAttempts = cloneModelAttempts(node.modelAttempts)
          target.usageCoverage = usageCoverageOfAttempts(node.modelAttempts, node.modelAttemptsTruncated === true)
        } else if (node.modelAttemptsTruncated === true) {
          target.usageCoverage = 'partial'
        }
      }
      if (effectiveParent !== undefined && target.parentId === undefined) target.parentId = effectiveParent
      const incomingChildId = matchingChildId(node.id, nodeChildId, effectiveParent)
      if (nodeChildId !== undefined &&
          (matchingTaskChildId(target) === undefined || matchingTaskChildId(target) === incomingChildId)) {
        target.childId = nodeChildId
      }
      if (node.toolCallId && !target.toolCallId) target.toolCallId = node.toolCallId
      if (!target.startedRunId && startedRunId) target.startedRunId = startedRunId
      if (source !== 'tool') target.independentlyReported = true
      this.commitTask(target, before)
      return { task: target, accepted: true }
    }
    const attemptId = syntheticAttemptId(node.id, nodeChildId, nodeAttempt)
    const createKey = this.key(node.id, attemptId)
    const occupant = this.#tasks.get(createKey)
    if (occupant) {
      // The row is a different identity that would occupy an existing key; refused, not omitted.
      markSeen(occupant)
      return { accepted: false }
    }
    // A parsed snapshot numbers its ordinal fallback from 1 on every call; the state owns the
    // only stable sequence, shared with event-created rows.
    const ordinalFallback = node.labelRank === 0 || !isUsableTaskTitle(node.label)
    const usable = !ordinalFallback && (node.labelRank ?? 1) > 0
    const created: PiTaskRecord = {
      runId: node.id,
      attemptId,
      kind: node.kind,
      state: node.state,
      label: capLabel(ordinalFallback ? this.nextOrdinal(node.kind) : node.label),
      canInspect: false,
      canStop: false,
      ...(effectiveParent ? { parentId: effectiveParent } : {}),
      ...(nodeChildId ? { childId: nodeChildId } : parent ? { childId: node.id } : {}),
      ...(node.toolCallId ? { toolCallId: node.toolCallId } : {}),
      ...(node.modelAttempts !== undefined || node.modelAttemptsTruncated === true ? {
        ...(node.modelAttempts !== undefined && node.modelAttempts.length > 0
          ? { modelAttempts: cloneModelAttempts(node.modelAttempts) } : {}),
        usageCoverage: usageCoverageOfAttempts(node.modelAttempts, node.modelAttemptsTruncated === true)
      } : {}),
      source,
      evidence: 'confirmed',
      revision: this.bump(),
      observedAt: at,
      lastEvidenceAt: at,
      missingSnapshots: 0,
      ...(source !== 'tool' ? { independentlyReported: true } : {}),
      ...(startedRunId ? { startedRunId } : {})
    }
    this.#tasks.set(this.key(created.runId, created.attemptId), created)
    this.setKindEvidence(created, created.kind, node.kindExplicit !== false)
    this.#titles.set(created, { rank: usable ? (node.labelRank ?? 1) : 0, at: snapshotAt ?? at })
    return { task: created, accepted: true }
  }

  /** A widget clear says "not reported", never "finished". Live rows become unconfirmed. */
  clearWidget(at: number): PiTaskSnapshot | undefined {
    if (this.#lost) return undefined
    let changed = false
    for (const task of this.#tasks.values()) {
      if (PI_TASK_TERMINAL_STATES.has(task.state as PiTaskRunState) || task.state === 'unknown') continue
      if (task.evidence === 'confirmed' || task.evidence === 'partial') {
        task.evidence = 'unconfirmed'
        task.revision = this.bump()
        task.lastEvidenceAt = Math.max(task.lastEvidenceAt, at)
        changeCapabilities(task, { canInspect: false, canStop: false })
        changed = true
      }
    }
    return changed ? this.snapshot() : undefined
  }

  /** A launch tool start creates a provisional identity until an explicit async id connects it. */
  applyToolStart(evidence: { toolCallId?: string; tool?: string; input?: unknown; runId?: string }, at: number): PiTaskSnapshot | undefined {
    if (this.#lost) return undefined
    const toolCallId = identityId(evidence.toolCallId)
    if (!toolCallId || !evidence.tool) return undefined
    const name = evidence.tool.toLowerCase()
    if (name !== 'subagent' && name !== 'agent' && name !== 'task') return undefined
    const input = record(evidence.input)
    const named = usableTaskTitle(input.agent) || usableTaskTitle(input.label)
    const explicitLabel = named || usableTaskTitle(input.description)
    const launchRank = named ? 2 : explicitLabel ? 1 : 0
    const linked = [...this.#tasks.values()].filter((task) =>
      task.toolCallId === toolCallId && task.source !== 'launch')
    if (linked.length > 0) {
      let changed = false
      for (const task of linked) {
        const before = taskVisibilityKey(task)
        if (evidence.runId && !task.startedRunId) {
          // Linking the launching run is launch ownership, not new state evidence; a delayed
          // start must not mark a snapshot read earlier as stale.
          task.startedRunId = evidence.runId
        }
        if (launchRank > 0) {
          const currentRank = this.#titles.get(task)?.rank ?? (isUsableTaskTitle(task.label) ? 1 : 0)
          // A delayed launch fills an ordinal or upgrades a lower-priority title, but a same-rank
          // existing title stays authoritative.
          if (launchRank > currentRank || !isUsableTaskTitle(task.label)) {
            this.setTitle(task, explicitLabel, launchRank, at)
          }
        } else if (!isUsableTaskTitle(task.label)) {
          this.setTitle(task, this.nextOrdinal('subagent'), 0, at)
        }
        if (this.commitTask(task, before)) changed = true
      }
      return changed ? this.snapshot() : undefined
    }
    const key = this.key(`tool:${toolCallId}`, `tool:${toolCallId}`)
    if (this.#tasks.has(key)) return undefined
    const label = launchRank > 0 ? explicitLabel : this.nextOrdinal('subagent')
    const launch: PiTaskRecord = {
      runId: `tool:${toolCallId}`,
      attemptId: `tool:${toolCallId}`,
      kind: 'subagent',
      state: 'running',
      label: capLabel(label),
      // Nothing in a launch call proves the run exists yet.
      canInspect: false,
      canStop: false,
      toolCallId,
      ...(evidence.runId ? { startedRunId: evidence.runId } : {}),
      source: 'launch',
      evidence: 'partial',
      revision: this.bump(),
      observedAt: at,
      lastEvidenceAt: at,
      missingSnapshots: 0
    }
    this.#tasks.set(key, launch)
    this.#inferredKind.add(launch)
    this.#titles.set(launch, { rank: launchRank, at })
    return this.snapshot()
  }

  /** A tool receipt connects the provisional launch to a real async identity when it says so. */
  applyToolResult(evidence: PiToolEvidence & { runId?: string }, at: number): PiTaskSnapshot | undefined {
    if (this.#lost) return undefined
    const parsed = parseToolEvidence(evidence, at)
    const provisional = this.provisionalFor(identityId(evidence.toolCallId) || undefined)
    if (parsed.length === 0) {
      // The tool call ended without an async identity or status. Keep the card visible as
      // unconfirmed, but stop treating it as live work that pins the process forever.
      if (provisional && provisional.evidence === 'partial') {
        provisional.evidence = 'unconfirmed'
        provisional.lastEvidenceAt = Math.max(provisional.lastEvidenceAt, at)
        provisional.revision = this.bump()
        return this.snapshot()
      }
      return undefined
    }
    const revisionBefore = this.#revision
    let changed = false
    const receiptDetails = record(evidence.details)
    const agentNames = new Set<string>()
    if (text(receiptDetails.agent)) agentNames.add(text(receiptDetails.agent))
    for (const key of ['results', 'steps']) {
      if (!Array.isArray(receiptDetails[key])) continue
      for (const item of receiptDetails[key] as unknown[]) {
        const agent = text(record(item).agent)
        if (agent) agentNames.add(agent)
      }
    }
    const receiptRank = (row: PiTaskRecord): number =>
      isUsableTaskTitle(row.label) ? (agentNames.has(row.label) ? 2 : 1) : 0
    // Rank the receipt's own labels before a missing title inherits the launch label, so that
    // inheritance cannot shadow the launch's higher title rank.
    const receiptRanks = parsed.map(receiptRank)
    const rowTitleAts = parsed.map(() => at)
    const inheritedTitle = provisional && parsed.length === 1 ? this.#titles.get(provisional) : undefined
    if (provisional) {
      // Hold the provisional row out of the way while rows are matched, but only consume it once
      // at least one receipt row is associated or created.
      this.#tasks.delete(this.key(provisional.runId, provisional.attemptId))
      const single = parsed.length === 1
      for (const [index, row] of parsed.entries()) {
        // One launch receipt can name several tasks. They stay separate identities but all keep
        // the origin link (toolCallId and Scry run) instead of being merged into one row.
        row.startedRunId = provisional.startedRunId
        if (!row.toolCallId && provisional.toolCallId) row.toolCallId = provisional.toolCallId
        if (single) {
          row.observedAt = provisional.observedAt
          if (!isUsableTaskTitle(row.label)) {
            // The inherited title keeps the launch's evidence time, not the receipt's.
            row.label = provisional.label
            rowTitleAts[index] = inheritedTitle?.at ?? provisional.lastEvidenceAt
          }
        }
      }
    }
    let associated = false
    const finishTarget = (
      task: PiTaskRecord,
      row: PiTaskRecord,
      rowIndex: number,
      rank: number,
      applyReceipt: boolean,
      beforeOverride?: string
    ): void => {
      const before = beforeOverride ?? taskVisibilityKey(task)
      const accepted = applyReceipt ? this.applyReceiptToTask(task, row, at).accepted : false
      if (applyReceipt && accepted && isUsableTaskTitle(row.label)) {
        this.setTitle(task, row.label, rank, rowTitleAts[rowIndex])
      }
      if (provisional && parsed.length === 1) {
        if (provisional.childId && !task.childId) task.childId = provisional.childId
        // Consuming a provisional launch must never roll back its newer evidence clock or title,
        // even when this receipt is stale or rejected.
        task.observedAt = Math.min(task.observedAt, provisional.observedAt)
        task.lastEvidenceAt = Math.max(task.lastEvidenceAt, provisional.lastEvidenceAt)
        if (inheritedTitle && isUsableTaskTitle(provisional.label)) {
          this.setTitle(task, provisional.label, inheritedTitle.rank, inheritedTitle.at)
        }
      }
      associated = true
      if (this.commitTask(task, before)) changed = true
    }
    const createTarget = (row: PiTaskRecord, key: string, rowIndex: number, rank: number): void => {
      const usable = isUsableTaskTitle(row.label)
      // An unlabeled row never keeps the launch title rank; a stable ordinal remains replaceable
      // by later usable title evidence.
      if (!usable) row.label = this.nextOrdinal(row.kind)
      row.revision = this.bump()
      this.#tasks.set(key, row)
      this.setKindEvidence(row, row.kind, rowKindExplicit(row))
      this.#titles.set(row, { rank: usable ? rank : 0, at: rowTitleAts[rowIndex] })
      associated = true
      changed = true
      finishTarget(row, row, rowIndex, rank, false)
    }
    for (const [rowIndex, row] of parsed.entries()) {
      const rank = receiptRanks[rowIndex] || (inheritedTitle?.rank ?? 0)
      const rowAttemptId = row.attemptId !== row.runId ? row.attemptId : undefined
      const rowIncoming: IncomingIdentity = {
        runId: row.runId, attemptId: rowAttemptId, childId: row.childId,
        parentId: row.parentId, kind: row.kind, kindExplicit: rowKindExplicit(row), toolCallId: row.toolCallId
      }
      if (rowAttemptId !== undefined) {
        const existing = this.#tasks.get(this.key(row.runId, rowAttemptId))
        if (existing) {
          // Another identity already owns this attempt key; this receipt is not its evidence.
          if (!identityLinksCompatible(existing, rowIncoming) ||
              kindConflicts(existing.kind, this.isKindExplicit(existing), rowIncoming)) continue
          finishTarget(existing, row, rowIndex, rank, true)
          continue
        }
        // A widget row carried only the run id; the receipt now proves the real attempt.
        const synthetic = findSyntheticAttemptTask(
          this.#tasks.values(), rowIncoming, [], (task) => this.isKindExplicit(task))
        if (synthetic) {
          if (synthetic.lastEvidenceAt > at) continue
          const syntheticKey = this.key(synthetic.runId, synthetic.attemptId)
          const before = taskVisibilityKey(synthetic)
          this.#tasks.delete(syntheticKey)
          synthetic.attemptId = rowAttemptId
          const key = this.key(synthetic.runId, synthetic.attemptId)
          this.#tasks.set(key, synthetic)
          finishTarget(synthetic, row, rowIndex, rank, true, before)
          continue
        }
        row.attemptId = rowAttemptId
        const key = this.key(row.runId, rowAttemptId)
        if (this.#tasks.has(key)) continue
        createTarget(row, key, rowIndex, rank)
        continue
      }
      // Attemptless receipt row.
      if (row.childId !== undefined) {
        // A row with a child identity never borrows a parent attempt; it matches or creates
        // the task keyed by that child identity.
        const { matched, conflicts, kindConflicts } = matchAttemptlessTasks(this.#tasks.values(), {
          runId: row.runId, childId: row.childId, parentId: row.parentId, kind: row.kind,
          kindExplicit: rowKindExplicit(row), toolCallId: row.toolCallId
        }, undefined, (task) => this.isKindExplicit(task))
        if (matched.length === 1) {
          finishTarget(matched[0], row, rowIndex, rank, true)
          continue
        }
        if (matched.length > 1 || conflicts.length > 0 || kindConflicts.length > 0) continue
        const key = this.key(row.runId, row.childId)
        if (this.#tasks.has(key)) continue
        row.attemptId = row.childId
        createTarget(row, key, rowIndex, rank)
        continue
      }
      // A top-level receipt never adopts a child-owned row of the same run; child rows keep
      // their own child identity and are only updated by evidence that names them.
      const real = [...this.#tasks.values()].filter((task) =>
        task.runId === row.runId && task.attemptId !== row.runId && task.attemptId !== row.attemptId &&
        childlessPositionMatches(task, row))
      if (real.length > 1) {
        // A receipt without an attempt id cannot identify one retried attempt. Never mutate a
        // newer attempt from late evidence; leave the row unassociated.
        continue
      }
      if (real.length === 1 && kindConflicts(real[0].kind, this.isKindExplicit(real[0]), rowIncoming)) continue
      if (real.length === 1 &&
          toolLinksCompatible(real[0].toolCallId, row.toolCallId) &&
          linksCompatible(real[0].parentId, row.parentId)) {
        // A late tool receipt may only know the run id while the Bridge already
        // proved the authoritative attempt. Attach to that one task instead of
        // rendering a second provisional card for the same run.
        finishTarget(real[0], row, rowIndex, rank, true)
        continue
      }
      const exactKey = this.key(row.runId, row.attemptId)
      const existing = this.#tasks.get(exactKey)
      if (existing) {
        if (!childlessPositionMatches(existing, row) || !identityLinksCompatible(existing, rowIncoming) ||
            kindConflicts(existing.kind, this.isKindExplicit(existing), rowIncoming)) continue
        finishTarget(existing, row, rowIndex, rank, true)
        continue
      }
      createTarget(row, exactKey, rowIndex, rank)
    }
    if (provisional) {
      if (!associated) {
        // Nothing in this receipt could be tied to the launch; restore the provisional row whole.
        this.#tasks.set(this.key(provisional.runId, provisional.attemptId), provisional)
        return undefined
      }
      changed = true
      // Deleting the provisional row is itself visible even when no target field changed.
      if (this.#revision === revisionBefore) this.bump()
    }
    return changed ? this.snapshot() : undefined
  }

  /** Apply a tool receipt to an existing task without reopening or downgrading confirmed evidence. */
  private applyReceiptToTask(task: PiTaskRecord, row: PiTaskRecord, at: number): { accepted: boolean } {
    // Refused receipt evidence may still prove launch ownership, never structural links.
    if (!task.toolCallId && row.toolCallId) task.toolCallId = row.toolCallId
    if (!task.startedRunId && row.startedRunId) task.startedRunId = row.startedRunId
    if (kindConflicts(task.kind, this.isKindExplicit(task), {
      runId: row.runId, kind: row.kind, kindExplicit: rowKindExplicit(row)
    })) return { accepted: false }
    const terminal = PI_TASK_TERMINAL_STATES.has(task.state as PiTaskRunState)
    const stale = at < task.lastEvidenceAt
    if (stale ||
        (terminal && !PI_TASK_TERMINAL_STATES.has(row.state as PiTaskRunState)) ||
        (row.evidence !== 'confirmed' && task.evidence === 'confirmed')) {
      return { accepted: false }
    }
    if (rowKindExplicit(row) && !this.isKindExplicit(task)) {
      this.setKindEvidence(task, row.kind, true)
    }
    if (!task.parentId && row.parentId) task.parentId = row.parentId
    if (row.childId !== undefined && matchingTaskChildId(task) === undefined) task.childId = row.childId
    task.state = row.state
    task.evidence = row.evidence
    task.source = 'tool'
    task.lastEvidenceAt = Math.max(task.lastEvidenceAt, at)
    if (PI_TASK_TERMINAL_STATES.has(row.state as PiTaskRunState)) task.canStop = false
    return { accepted: true }
  }

  /** Apply a state update without reopening a finished attempt or downgrading confirmed evidence. */
  private applyEventState(task: PiTaskRecord, state: PiTaskRunState, at: number, source: PiTaskSource): boolean {
    const terminal = PI_TASK_TERMINAL_STATES.has(task.state as PiTaskRunState)
    if (terminal && !PI_TASK_TERMINAL_STATES.has(state)) return false
    task.state = state
    if (PI_TASK_TERMINAL_STATES.has(state)) task.canStop = false
    if (source === 'event' || task.evidence !== 'confirmed') task.evidence = 'confirmed'
    task.source = source
    if (source !== 'tool') task.independentlyReported = true
    task.lastEvidenceAt = Math.max(task.lastEvidenceAt, at)
    task.missingSnapshots = 0
    return true
  }

  /** Bridge process events carry the same evidence as the widget, scoped to one attempt. */
  applyTaskEvent(input: {
    type: 'started' | 'complete' | 'terminal'
    runId: string
    attemptId?: string
    state?: PiTaskRunState | 'unknown'
    label?: string
    labelRank?: number
    kind?: PiTaskKind
    childId?: string
    parentId?: string
    toolCallId?: string
    modelAttempts?: unknown
    at: number
  }): PiTaskSnapshot | undefined {
    if (this.#lost) return undefined
    const identity = taskIdentity(input, input.runId)
    if (!identity?.runId) return undefined
    const event = {
      ...input, runId: identity.runId, attemptId: identity.attemptId, childId: identity.childId,
      parentId: identity.parentId, toolCallId: identity.toolCallId
    }
    const nextState = event.state ?? (event.type === 'started' ? 'running' : 'complete')
    const parsedAttempts = parseTaskModelAttempts(event.modelAttempts)
    const modelAttempts = parsedAttempts && parsedAttempts.attempts.length > 0
      ? parsedAttempts.attempts : undefined
    const attemptsTruncated = parsedAttempts?.truncated === true
    // Bridges repeat runId as attemptId for attemptless events; treat the placeholder as absent.
    const attemptId = event.attemptId && event.attemptId !== event.runId ? event.attemptId : undefined
    // A child id that repeats the run id without a parent names the root run, not a child.
    const eventChildId = normalizeChildId(event.runId, event.childId, event.parentId)
    const incoming: IncomingIdentity = {
      runId: event.runId, attemptId, childId: eventChildId, parentId: event.parentId,
      kind: event.kind ?? 'subagent', kindExplicit: event.kind !== undefined, toolCallId: event.toolCallId
    }
    // An attemptless event keys a named child by its child identity, like snapshot and receipt rows.
    const eventAttemptId = attemptId ?? syntheticAttemptId(event.runId, eventChildId, attemptId)
    let existing = attemptId ? this.#tasks.get(this.key(event.runId, attemptId)) : undefined
    if (existing && (!identityLinksCompatible(existing, incoming) ||
        kindConflicts(existing.kind, this.isKindExplicit(existing), incoming))) return this.snapshot()
    // Older evidence cannot consume a newer row's identity; it is judged against the row it
    // actually matched instead of relocating that row to the old attempt named here.
    const staleAgainst = (candidate: PiTaskRecord): boolean => candidate.lastEvidenceAt > event.at
    if (!existing && attemptId) {
      const synthetic = findSyntheticAttemptTask(
        this.#tasks.values(), incoming, [], (task) => this.isKindExplicit(task))
      if (synthetic) {
        if (staleAgainst(synthetic)) return this.snapshot()
        existing = this.moveTaskIdentity(synthetic, event.runId, attemptId)
      }
    }
    const provisional = this.provisionalFor(event.toolCallId)
    if (!existing && event.toolCallId && attemptId && provisional) {
      existing = staleAgainst(provisional)
        ? provisional : this.adoptProvisional(provisional, eventAttemptId, incoming)
    }
    if (!existing && !attemptId) {
      const { matched, conflicts, kindConflicts } = matchAttemptlessTasks(
        this.#tasks.values(), incoming, provisional, (task) => this.isKindExplicit(task))
      if (matched.length > 1) return this.snapshot()
      if (matched.length === 1) {
        existing = matched[0]
      } else if (kindConflicts.length > 0) {
        return this.snapshot()
      } else if (conflicts.length > 0) {
        // A conflicting tool link is another identity; only an explicit launch row owned by
        // this event's tool call can still anchor a new synthetic row.
        if (provisional) {
          existing = staleAgainst(provisional)
            ? provisional : this.adoptProvisional(provisional, eventAttemptId, incoming)
        }
        if (!existing) return this.snapshot()
      } else if (provisional && event.toolCallId) {
        existing = staleAgainst(provisional)
          ? provisional : this.adoptProvisional(provisional, eventAttemptId, incoming)
      }
    }
    if (existing && (!identityLinksCompatible(existing, incoming) ||
        kindConflicts(existing.kind, this.isKindExplicit(existing), incoming))) return this.snapshot()
    if (existing && provisional && existing !== provisional) {
      existing = this.mergeProvisional(existing, provisional)
    }
    const staleEvent = existing !== undefined && event.at < existing.lastEvidenceAt
    if (existing) {
      if (staleEvent) {
        // Older evidence may still prove launch ownership, but cannot replace newer state, title
        // or attempt evidence.
        const before = taskVisibilityKey(existing)
        if (event.toolCallId && !existing.toolCallId) existing.toolCallId = event.toolCallId
        this.commitTask(existing, before)
        return this.snapshot()
      }
      const before = taskVisibilityKey(existing)
      const accepted = nextState === 'unknown' ? true : this.applyEventState(existing, nextState, event.at, 'event')
      if (accepted) {
        if (existing.source === 'launch') existing.source = 'event'
        if (nextState !== 'unknown' && event.kind) this.setKindEvidence(existing, event.kind, true)
        if (event.label) {
          this.setTitle(existing, event.label, event.labelRank ?? (isUsableTaskTitle(event.label) ? 1 : 0), event.at)
        }
        if (event.parentId !== undefined && existing.parentId === undefined) existing.parentId = event.parentId
        const existingChildId = matchingTaskChildId(existing)
        const incomingChildId = matchingChildId(event.runId, eventChildId, event.parentId)
        if (eventChildId !== undefined &&
            (existingChildId === undefined || existingChildId === incomingChildId)) {
          existing.childId = eventChildId
        }
        if (event.toolCallId && !existing.toolCallId) existing.toolCallId = event.toolCallId
        if (modelAttempts !== undefined) {
          existing.modelAttempts = modelAttempts
          existing.usageCoverage = usageCoverageOfAttempts(modelAttempts, attemptsTruncated)
        } else if (attemptsTruncated) {
          existing.usageCoverage = 'partial'
        }
        // Accepted evidence, including unknown-state metadata, moves the evidence clock forward.
        existing.lastEvidenceAt = Math.max(existing.lastEvidenceAt, event.at)
      } else if (event.toolCallId && !existing.toolCallId) {
        existing.toolCallId = event.toolCallId
      }
      this.commitTask(existing, before)
      return this.snapshot()
    }
    const key = this.key(event.runId, eventAttemptId)
    // An attemptless event must not overwrite a row already stored under the synthetic key.
    if (this.#tasks.has(key)) return this.snapshot()
    const kind = event.kind ?? 'subagent'
    // A missing, redacted or raw id-shaped fallback never becomes a title; use a stable ordinal.
    const usableEventTitle = Boolean(event.label && isUsableTaskTitle(event.label) && (event.labelRank ?? 1) > 0)
    const fallbackLabel = usableEventTitle ? event.label! : this.nextOrdinal(kind)
    const created: PiTaskRecord = {
      runId: event.runId,
      attemptId: eventAttemptId,
      kind,
      state: nextState,
      label: capLabel(fallbackLabel),
      canInspect: false,
      canStop: false,
      ...(event.parentId ? { parentId: event.parentId } : {}),
      ...(eventChildId ? { childId: eventChildId } : {}),
      ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
      ...(modelAttempts !== undefined || attemptsTruncated ? {
        ...(modelAttempts !== undefined ? { modelAttempts } : {}),
        usageCoverage: usageCoverageOfAttempts(modelAttempts, attemptsTruncated)
      } : {}),
      source: 'event',
      evidence: 'confirmed',
      revision: this.bump(),
      observedAt: event.at,
      lastEvidenceAt: event.at,
      missingSnapshots: 0,
      independentlyReported: true
    }
    this.#tasks.set(key, created)
    this.#titles.set(created, { rank: usableEventTitle ? (event.labelRank ?? 1) : 0, at: event.at })
    this.setKindEvidence(created, kind, event.kind !== undefined)
    return this.snapshot()
  }

  /**
   * Merge a negotiated delivery record. A record never upgrades itself to `accepted` without the
   * source saying so; repeating the same id keeps the same batch and members.
   */
  applyDelivery(input: PiDeliveryRecord): PiTaskSnapshot | undefined {
    if (this.#lost) return undefined
    if (!input.sessionId || !input.deliveryId) return undefined
    const existing = this.#deliveries.get(input.deliveryId)
    const source = input.sourceRevision ?? input.revision
    if (!existing) {
      this.#deliveries.set(input.deliveryId, {
        ...input,
        sourceRevision: source,
        members: input.members.map((member) => ({ ...member })),
        revision: this.bump()
      })
      return this.snapshot()
    }
    // Source ordering decides whether this claim is newer; the view revision is only for
    // rendering and must never be compared with the ledger's revision.
    const previousSource = existing.sourceRevision ?? existing.revision
    if (!Number.isFinite(source) || source < previousSource) return undefined
    // Members are fixed for a batch; member order does not change the batch identity.
    const compareMembers = (left: { runId: string; attemptId: string }, right: { runId: string; attemptId: string }): number =>
      left.runId < right.runId ? -1 : left.runId > right.runId ? 1 :
        left.attemptId < right.attemptId ? -1 : left.attemptId > right.attemptId ? 1 : 0
    const existingMembers = existing.members.slice().sort(compareMembers)
    const inputMembers = input.members.slice().sort(compareMembers)
    const sameMembers = existingMembers.length === inputMembers.length &&
      existingMembers.every((member, index) =>
        member.runId === inputMembers[index].runId && member.attemptId === inputMembers[index].attemptId)
    if (!sameMembers) return undefined
    const acceptedTerminal = existing.phase === 'accepted' || existing.phase === 'failed'
    if (acceptedTerminal && (input.phase === 'pending' || input.phase === 'unknown')) return undefined
    existing.sourceRevision = source
    const changed = existing.phase !== input.phase || existing.owner !== input.owner ||
      (input.receiptId !== undefined && input.receiptId !== existing.receiptId) ||
      (input.nativeTurnId !== undefined && input.nativeTurnId !== existing.nativeTurnId)
    if (!changed) return undefined
    existing.phase = input.phase
    existing.owner = input.owner
    if (input.receiptId) existing.receiptId = input.receiptId
    if (input.nativeTurnId) existing.nativeTurnId = input.nativeTurnId
    existing.revision = this.bump()
    return this.snapshot()
  }

  /**
   * Set capability booleans only where the source proved them for an identified, confirmed
   * attempt. A lost or unconfirmed row must not advertise a control the host cannot deliver.
   */
  applyCapabilities(rows: readonly (Pick<PiTaskWireRow, 'runId' | 'attemptId' | 'canInspect' | 'canStop'> &
    Partial<Pick<PiTaskWireRow, 'kind' | 'label' | 'state'>>)[], options: { requestedAt?: number } = {}): PiTaskSnapshot | undefined {
    if (this.#lost || rows.length === 0) return undefined
    let changed = false
    for (const row of rows) {
      const task = this.#tasks.get(this.key(row.runId, row.attemptId))
      if (!task) continue
      // A snapshot requested at or before an accepted stop cannot restore capabilities; only
      // evidence from a later request may advertise controls again.
      const stopRequestedAt = this.#stopRequestedAt.get(task)
      if (stopRequestedAt !== undefined &&
          (options.requestedAt === undefined || options.requestedAt <= stopRequestedAt)) continue
      const proven = task.evidence === 'confirmed'
      const canInspect = row.canInspect === true && proven
      const canStop = row.canStop === true && proven && !PI_TASK_TERMINAL_STATES.has(task.state as PiTaskRunState)
      if (task.canInspect !== canInspect || task.canStop !== canStop) {
        task.canInspect = canInspect
        task.canStop = canStop
        task.revision = this.bump()
        changed = true
      }
    }
    return changed ? this.snapshot() : undefined
  }

  /** A stop was accepted by the owner. It is not the task's terminal state. */
  noteStopRequested(runId: string, attemptId: string, at?: number): PiTaskSnapshot | undefined {
    const task = this.#tasks.get(this.key(runId, attemptId))
    if (!task || PI_TASK_TERMINAL_STATES.has(task.state as PiTaskRunState)) return undefined
    this.#stopRequestedAt.set(task, at !== undefined && Number.isFinite(at) ? at : task.lastEvidenceAt)
    if (!task.canStop) return undefined
    task.canStop = false
    task.revision = this.bump()
    return this.snapshot()
  }

  task(runId: string, attemptId?: string): PiTaskRecord | undefined {
    const job = this.#commands.find(runId, attemptId)
    if (attemptId) return this.#tasks.get(this.key(runId, attemptId)) ?? job
    return [...this.#tasks.values()].find((candidate) => candidate.runId === runId) ?? job
  }

  /** Bridge v1 cannot address an attempt. Resolve its actual selectors before display and use. */
  private bridgeTargets() {
    const inspect = new Map<string, PiTaskRecord | null>()
    const stop = new Map<string, PiTaskRecord | null>()
    for (const task of this.#tasks.values()) {
      // A capped view or an attempt without controls can still hide a competing target.
      // Only an authoritative omission retires an unconfirmed attempt from this lookup.
      if (task.source === 'launch' || task.evidence === 'lost' ||
          (task.evidence === 'unconfirmed' && task.missingSnapshots > 0)) continue
      const address = this.key(task.runId, task.childId ?? '')
      inspect.set(address, inspect.has(address) ? null : task)
      if (!task.parentId && !task.childId && !PI_TASK_TERMINAL_STATES.has(task.state as PiTaskRunState)) {
        stop.set(task.runId, stop.has(task.runId) ? null : task)
      }
    }
    const capabilities = (task: PiTaskRecord) => ({
      canInspect: task.canInspect && inspect.get(this.key(task.runId, task.childId ?? '')) === task,
      canStop: task.canStop && stop.get(task.runId) === task
    })
    return { inspect, stop, capabilities }
  }

  controlTask(op: 'inspect' | 'stop', runId: string, options: { attemptId?: string; childId?: string }) {
    const targets = this.bridgeTargets()
    const task = options.attemptId !== undefined
      ? this.task(runId, options.attemptId)
      : op === 'stop' ? targets.stop.get(runId) : targets.inspect.get(this.key(runId, options.childId ?? ''))
    return task && { ...task, ...targets.capabilities(task) }
  }

  /** Confirmed work that still owes the session a result. Unknown/absent rows are not work. */
  isActive(task: PiTaskRecord): boolean {
    return !PI_TASK_TERMINAL_STATES.has(task.state as PiTaskRunState) &&
      task.state !== 'unknown' &&
      (task.evidence === 'confirmed' || task.evidence === 'partial')
  }

  activeTasks(): PiTaskRecord[] {
    return this.allTasks().filter((task) => this.isActive(task))
  }

  /** Uncapped authoritative rows for ownership resolution; the display snapshot may omit rows. */
  allTaskRows(): readonly PiTaskRecord[] {
    return this.allTasks()
  }

  /** Uncapped read-only tool-call link lookup; the snapshot window can omit older siblings. */
  tasksByToolCallId(toolCallId: string): PiTaskRecord[] {
    return this.allTasks().filter((task) => task.toolCallId === toolCallId)
  }

  /** Uncapped read-only run lookup; the snapshot window can omit older siblings. */
  tasksByRunId(runId: string): PiTaskRecord[] {
    return this.allTasks().filter((task) => task.runId === runId)
  }

  pendingDeliveries(): PiDeliveryRecord[] {
    return [...this.#deliveries.values()].filter((delivery) =>
      delivery.phase === 'pending' || delivery.phase === 'unknown')
  }

  /** Liveness: only confirmed work or an un-settled delivery pins the process. */
  get pending(): boolean {
    return this.activeTasks().length > 0 || this.pendingDeliveries().length > 0
  }

  get taskIds(): string[] {
    return this.activeTasks().map((task) => task.runId).sort()
  }

  snapshot(): PiTaskSnapshot {
    this.syncOrdinalSeqs()
    const all = this.allTasks().sort((left, right) =>
      left.observedAt - right.observedAt || left.runId.localeCompare(right.runId))
    const kept = all.slice(-MAX_TASKS)
    const targets = this.bridgeTargets()
    return {
      revision: this.#revision,
      complete: kept.length === all.length,
      tasks: kept.map((task) => {
        const visible: PiTaskRecord = { ...task, ...targets.capabilities(task) }
        delete visible.independentlyReported
        return {
          ...visible,
          ...(visible.modelAttempts ? { modelAttempts: cloneModelAttempts(visible.modelAttempts) } : {})
        }
      }),
      deliveries: [...this.#deliveries.values()].map((delivery) => ({ ...delivery, members: delivery.members.map((member) => ({ ...member })) }))
    }
  }

  /** Server-side projection for a LAN/remote read-only surface: no paths, tool input or detail. */
  wire(sessionId: string): PiTaskWire {
    const snapshot = this.snapshot()
    return {
      sessionId,
      revision: snapshot.revision,
      complete: snapshot.complete,
      tasks: snapshot.tasks.map((task) => ({
        runId: task.runId,
        attemptId: task.attemptId,
        kind: task.kind,
        state: task.state,
        label: task.label,
        canInspect: task.canInspect,
        canStop: task.canStop,
        ...(task.parentId ? { parentId: task.parentId } : {}),
        ...(task.childId ? { childId: task.childId } : {}),
        ...(task.toolCallId ? { toolCallId: task.toolCallId } : {}),
        ...(task.modelAttempts ? { modelAttempts: cloneModelAttempts(task.modelAttempts) } : {}),
        ...(task.usageCoverage ? { usageCoverage: task.usageCoverage } : {})
      })),
      deliveries: snapshot.deliveries
    }
  }

  /** Latest observation time across every task row; a projection clock is never evidence. */
  private latestEvidenceAt(): number {
    let latest = 0
    for (const task of this.allTasks()) {
      if (task.lastEvidenceAt > latest) latest = task.lastEvidenceAt
    }
    return latest
  }

  /** Compatibility projection for the existing `BackgroundWork` card and trace archive. */
  backgroundWork(_at: number, phase: 'working' | 'waiting'): BackgroundWork {
    const snapshot = this.snapshot()
    const tasks: BackgroundTask[] = []
    let canStop = false
    for (const task of snapshot.tasks) {
      canStop ||= task.canStop
      const lost = task.evidence === 'lost'
      tasks.push({
        taskId: task.runId,
        attemptId: task.attemptId,
        ...(task.startedRunId ? { originRunId: task.startedRunId } : {}),
        ...(task.childId ? { childId: task.childId } : {}),
        ...(task.parentId ? { parentId: task.parentId } : {}),
        toolUseId: task.toolCallId ?? task.runId,
        tool: task.kind === 'command' ? 'Bash' : 'Agent',
        ...(task.elapsed ? { elapsed: task.elapsed } : {}),
        ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
        ...(task.modelAttempts ? { modelAttempts: cloneModelAttempts(task.modelAttempts) } : {}),
        ...(task.usageCoverage ? { usageCoverage: task.usageCoverage } : {}),
        description: task.label,
        observedAt: task.observedAt,
        canInspect: task.canInspect,
        canStop: task.canStop,
        // Loss is its own projected state; generic unknown/unconfirmed evidence keeps `status`.
        state: lost ? 'lost' : task.state,
        ...(task.kind === 'unknown' ? {} : { kind: task.kind }),
        ...(!lost && (task.evidence === 'unconfirmed' || task.state === 'unknown')
          ? { status: 'unconfirmed' as const } : {})
      })
    }
    return {
      providerId: this.#providerId,
      phase: this.pending ? phase : 'inactive',
      // Quiet needs an observer-owned silence boundary and clock; a projection call cannot
      // prove silence, so Pi rows stay unquiet until such a boundary exists.
      quiet: false,
      lastEventAt: this.latestEvidenceAt(),
      revision: snapshot.revision,
      tasks,
      complete: snapshot.complete,
      coverage: 'partial',
      taskStop: canStop ? 'available' : 'unavailable'
    }
  }
}

function changeCapabilities(task: PiTaskRecord, next: { canInspect: boolean; canStop: boolean }): void {
  task.canInspect = next.canInspect
  task.canStop = next.canStop
}

/** Truncate tool output for display without pretending the rest was read. */
export function boundedToolProgress(value: unknown): string | undefined {
  if (typeof value === 'string') return value.slice(0, MAX_TOOL_TEXT)
  const shaped = record(value)
  for (const key of ['text', 'output', 'delta', 'message', 'content']) {
    const candidate = shaped[key]
    if (typeof candidate === 'string') return candidate.slice(0, MAX_TOOL_TEXT)
  }
  if (Array.isArray(shaped.content)) {
    const textBlocks = shaped.content.map(record)
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text as string)
    if (textBlocks.length > 0) return textBlocks.join('\n').slice(0, MAX_TOOL_TEXT)
  }
  return undefined
}
