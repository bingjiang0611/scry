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
import type { BackgroundTask, BackgroundWork } from '../../shared/background-work'

export type PiTaskRunState = 'queued' | 'running' | 'paused' | 'complete' | 'failed' | 'stopped' | 'rejected'
export type PiTaskKind = 'subagent' | 'workflow' | 'step' | 'command' | 'unknown'
export type PiTaskEvidence = 'confirmed' | 'partial' | 'unconfirmed' | 'lost'
export type PiTaskSource = 'tool' | 'widget' | 'bridge' | 'event'
export type PiDeliveryOwner = 'native' | 'intercom' | 'none' | 'host'
export type PiDeliveryPhase = 'pending' | 'accepted' | 'failed' | 'unknown'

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
  label: string
  state: PiTaskRunState
  parentId?: string
  childId?: string
  children?: AsyncSnapshotNode[]
}

export interface AsyncSnapshot {
  generatedAt: number
  runs: AsyncSnapshotNode[]
  omittedRuns: number
}

const MAX_TASKS = 64
const MAX_LABEL = 160
const MAX_TOOL_TEXT = 2_000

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

function kindOf(value: unknown, fallback: PiTaskKind): PiTaskKind {
  return typeof value === 'string' && ALL_KINDS.has(value) ? value as PiTaskKind : fallback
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
export function parseAsyncSnapshot(raw: unknown): AsyncSnapshot | undefined {
  const value = record(raw)
  if (value.kind !== 'pi-subagents.async-status-snapshot' || value.version !== 1) return undefined
  const generatedAt = time(value.generatedAt)
  if (generatedAt === undefined || !Array.isArray(value.runs)) return undefined
  const omitted = record(value.omitted)
  const omittedRuns = typeof omitted.runs === 'number' && Number.isFinite(omitted.runs) && omitted.runs > 0
    ? Math.trunc(omitted.runs) : 0
  const runs: AsyncSnapshotNode[] = []
  const walk = (input: unknown, depth: number): AsyncSnapshotNode | undefined => {
    if (depth > 8) return undefined
    const node = record(input)
    if (typeof node.id !== 'string' || !node.id) return undefined
    const state = stateOf(node.state)
    if (!state) return undefined
    const children = Array.isArray(node.children)
      ? node.children.map((child) => walk(child, depth + 1)).filter((child): child is AsyncSnapshotNode => Boolean(child))
      : undefined
    return {
      id: node.id.slice(0, 256),
      ...(typeof node.attemptId === 'string' && node.attemptId ? { attemptId: node.attemptId.slice(0, 256) } : {}),
      kind: kindOf(node.kind, 'subagent'),
      label: text(node.label) || node.id.slice(0, 64),
      state,
      ...(typeof node.parentId === 'string' && node.parentId ? { parentId: node.parentId.slice(0, 256) } : {}),
      ...(typeof node.childId === 'string' && node.childId ? { childId: node.childId.slice(0, 256) } : {}),
      ...(children && children.length > 0 ? { children } : {})
    }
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

/** A subagent tool result is a launch receipt, not a completion. Only explicit ids/statuses count. */
export function parseToolEvidence(evidence: PiToolEvidence, at: number): PiTaskRecord[] {
  const details = record(evidence.details)
  const toolCallId = evidence.toolCallId
  const rows: PiTaskRecord[] = []
  const push = (input: {
    runId: unknown; attemptId?: unknown; state?: unknown; agent?: unknown; label?: unknown
    parentId?: unknown; childId?: unknown; index?: unknown
  }, parentId?: string): void => {
    const runId = typeof input.runId === 'string' ? input.runId.trim().slice(0, 256) : ''
    if (!runId) return
    const state = stateOf(input.state)
    const kind: PiTaskKind = 'subagent'
    const label = text(input.agent) || text(input.label)
    rows.push({
      runId,
      attemptId: typeof input.attemptId === 'string' && input.attemptId ? input.attemptId.slice(0, 256) : runId,
      kind,
      // A result that carries an id but no explicit state does not prove the run is live or over.
      state: state ?? 'running',
      label,
      canInspect: false,
      canStop: false,
      ...(parentId ? { parentId } : {}),
      ...(typeof input.childId === 'string' && input.childId ? { childId: input.childId.slice(0, 256) } : {}),
      ...(toolCallId ? { toolCallId } : {}),
      source: 'tool',
      evidence: state ? 'confirmed' : 'partial',
      revision: 0,
      observedAt: at,
      lastEvidenceAt: at,
      missingSnapshots: 0
    })
  }

  const asyncId = typeof details.asyncId === 'string' ? details.asyncId : typeof details.runId === 'string' ? details.runId : ''
  if (asyncId) {
    push({
      runId: asyncId,
      state: details.status ?? details.state,
      agent: details.agent,
      label: details.label ?? details.description
    }, typeof details.parentWorkflowRunId === 'string' ? details.parentWorkflowRunId : undefined)
  }
  if (Array.isArray(details.results)) {
    for (const [index, item] of details.results.entries()) {
      const result = record(item)
      push({
        runId: result.asyncId ?? result.runId ?? result.id,
        attemptId: result.attemptId,
        state: result.status ?? result.state,
        agent: result.agent,
        label: result.label ?? result.description,
        childId: result.id ?? (result.asyncId ? undefined : `step-${index}`),
        index
      })
    }
  }
  if (Array.isArray(details.steps)) {
    for (const [index, item] of details.steps.entries()) {
      const step = record(item)
      const parent = asyncId || (typeof details.runId === 'string' ? details.runId : '')
      if (!parent) continue
      const id = typeof step.id === 'string' && step.id ? step.id : `${parent}:step-${index}`
      push({
        runId: parent,
        attemptId: parent,
        state: step.status ?? step.state,
        agent: step.agent,
        label: step.label,
        childId: id,
        index
      })
    }
  }
  return rows
}

function capLabel(value: string): string {
  return text(value, MAX_LABEL) || '未命名任务'
}

/**
 * The session's task evidence, merged by identity. `at` is supplied by the caller so tests can
 * drive timing without fake clocks in production code.
 */
export class PiTaskState {
  #tasks = new Map<string, PiTaskRecord>()
  #commands = new PiCommandJobs()
  #deliveries = new Map<string, PiDeliveryRecord>()
  #revision = 0
  #lastSnapshotAt = -1
  #lost = false

  get revision(): number {
    return this.#revision
  }

  private bump(): number {
    this.#revision += 1
    return this.#revision
  }

  private key(runId: string, attemptId: string): string {
    return `${runId}\u0000${attemptId}`
  }

  observeCommand(event: Record<string, unknown>, runId: string | undefined, at: number): boolean {
    if (this.#lost) return false
    const row = this.#commands.observe(event, runId, at)
    if (!row) return false
    row.revision = this.bump()
    return true
  }

  private allTasks(): PiTaskRecord[] {
    return [...this.#tasks.values(), ...this.#commands.rows.values()]
  }

  /** A terminated process cannot report again; its live tasks lose evidence, they do not succeed. */
  lose(at: number): void {
    if (this.#lost) return
    this.#lost = true
    this.#revision += 1
    for (const task of this.allTasks()) {
      if (PI_TASK_TERMINAL_STATES.has(task.state as PiTaskRunState) || task.state === 'unknown') continue
      task.evidence = 'lost'
      task.revision = this.#revision
      task.lastEvidenceAt = at
      task.canInspect = false
      task.canStop = false
    }
  }

  /** Merge a widget or Bridge v1 snapshot. Out-of-order evidence is ignored, never reversed. */
  applySnapshot(snapshot: AsyncSnapshot, at: number, options: { source?: PiTaskSource; complete?: boolean; bridgeRevision?: number; runId?: string; omissionCutoffAt?: number } = {}): PiTaskSnapshot | undefined {
    if (this.#lost) return undefined
    if (this.#lastSnapshotAt >= 0 && snapshot.generatedAt < this.#lastSnapshotAt) return undefined
    this.#lastSnapshotAt = snapshot.generatedAt
    const source = options.source ?? 'widget'
    const seen = new Set<string>()
    const mergedPairs: { task: PiTaskRecord; node: AsyncSnapshotNode }[] = []
    const walk = (node: AsyncSnapshotNode, parent: string | undefined): void => {
      mergedPairs.push({ task: this.mergeNode(node, parent ?? node.parentId, at, source, options.runId), node })
      for (const child of node.children ?? []) walk(child, node.id)
    }
    for (const run of snapshot.runs) walk(run, undefined)
    for (const { task } of mergedPairs) seen.add(this.key(task.runId, task.attemptId))
    // A present terminal row is positive evidence. Absence is only a gap; it becomes
    // "unconfirmed" after a complete snapshot omitted a row that we had seen live.
    const complete = options.complete === true && snapshot.omittedRuns === 0
    for (const task of this.#tasks.values()) {
      if (seen.has(this.key(task.runId, task.attemptId))) {
        task.missingSnapshots = 0
        continue
      }
      if (!complete) continue
      if (PI_TASK_TERMINAL_STATES.has(task.state as PiTaskRunState) || task.evidence === 'lost') continue
      // A snapshot read before this task's latest evidence cannot judge its absence.
      if (task.lastEvidenceAt > (options.omissionCutoffAt ?? snapshot.generatedAt)) continue
      // Synthetic launch rows have no async identity and can never appear in a Bridge snapshot;
      // their lifecycle belongs to applyToolResult.
      if (task.toolCallId !== undefined && task.runId === `tool:${task.toolCallId}`) continue
      task.missingSnapshots += 1
      if (task.missingSnapshots >= 1) {
        if (task.evidence === 'confirmed' || task.evidence === 'partial') {
          task.evidence = 'unconfirmed'
          task.revision = this.bump()
        }
      }
    }
    this.#revision = Math.max(this.#revision, options.bridgeRevision ?? this.#revision)
    return this.snapshot()
  }

  private mergeNode(node: AsyncSnapshotNode, parent: string | undefined, at: number, source: PiTaskSource, runId?: string): PiTaskRecord {
    // A real attempt identity is authoritative. A widget row only carries a runId, so it may
    // upgrade the synthetic attempt created from that earlier evidence, but it must never merge
    // into a different real attempt.
    const nodeAttempt = node.attemptId && node.attemptId !== node.id ? node.attemptId : undefined
    let target = nodeAttempt ? this.#tasks.get(this.key(node.id, nodeAttempt)) : undefined
    if (!target && nodeAttempt) {
      const synthetic = [...this.#tasks.values()].find((task) => task.runId === node.id && task.attemptId === task.runId)
      if (synthetic) {
        this.#tasks.delete(this.key(synthetic.runId, synthetic.attemptId))
        synthetic.attemptId = nodeAttempt
        this.#tasks.set(this.key(synthetic.runId, synthetic.attemptId), synthetic)
        target = synthetic
      }
    }
    if (!target && !nodeAttempt) {
      target = [...this.#tasks.values()].find((task) =>
        task.runId === node.id && (task.childId === undefined || parent !== undefined || task.kind === node.kind))
        ?? [...this.#tasks.values()].find((task) => task.runId === node.id)
    }
    target ??= [...this.#tasks.values()].find((task) => task.childId === node.id)
    const parentRecord = parent ? [...this.#tasks.values()].find((task) => task.runId === parent) : undefined
    const startedRunId = target?.startedRunId ?? parentRecord?.startedRunId ?? runId
    if (target) {
      const terminal = PI_TASK_TERMINAL_STATES.has(target.state as PiTaskRunState)
      const incomingTerminal = PI_TASK_TERMINAL_STATES.has(node.state)
      // A late "running" row cannot reopen a finished attempt. A terminal row always wins.
      if (!terminal || incomingTerminal) {
        target.state = node.state
        target.kind = node.kind
        target.label = capLabel(node.label)
        target.evidence = 'confirmed'
        target.source = source
        target.revision = this.bump()
        target.lastEvidenceAt = at
        target.missingSnapshots = 0
      }
      if (parent !== undefined) target.parentId = parent
      if (node.childId !== undefined) target.childId = node.childId
      if (!target.startedRunId && startedRunId) target.startedRunId = startedRunId
      return target
    }
    const created: PiTaskRecord = {
      runId: node.id,
      attemptId: nodeAttempt ?? node.id,
      kind: node.kind,
      state: node.state,
      label: capLabel(node.label),
      canInspect: false,
      canStop: false,
      ...(parent ? { parentId: parent } : {}),
      ...(node.parentId ? { parentId: node.parentId } : {}),
      ...(node.childId ? { childId: node.childId } : parent ? { childId: node.id } : {}),
      source,
      evidence: 'confirmed',
      revision: this.bump(),
      observedAt: at,
      lastEvidenceAt: at,
      missingSnapshots: 0,
      ...(startedRunId ? { startedRunId } : {})
    }
    this.#tasks.set(this.key(created.runId, created.attemptId), created)
    return created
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
        task.lastEvidenceAt = at
        changeCapabilities(task, { canInspect: false, canStop: false })
        changed = true
      }
    }
    return changed ? this.snapshot() : undefined
  }

  /** A launch tool start creates a provisional identity until an explicit async id connects it. */
  applyToolStart(evidence: { toolCallId?: string; tool?: string; input?: unknown; runId?: string }, at: number): PiTaskSnapshot | undefined {
    if (this.#lost) return undefined
    const toolCallId = evidence.toolCallId
    if (!toolCallId || !evidence.tool) return undefined
    const name = evidence.tool.toLowerCase()
    if (name !== 'subagent' && name !== 'agent' && name !== 'task') return undefined
    const key = this.key(`tool:${toolCallId}`, `tool:${toolCallId}`)
    if (this.#tasks.has(key)) return undefined
    const input = record(evidence.input)
    const label = text(input.description) || text(input.agent) || text(input.label) || 'Subagent'
    this.#tasks.set(key, {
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
      source: 'tool',
      evidence: 'partial',
      revision: this.bump(),
      observedAt: at,
      lastEvidenceAt: at,
      missingSnapshots: 0
    })
    return this.snapshot()
  }

  /** A tool receipt connects the provisional launch to a real async identity when it says so. */
  applyToolResult(evidence: PiToolEvidence & { runId?: string }, at: number): PiTaskSnapshot | undefined {
    if (this.#lost) return undefined
    const parsed = parseToolEvidence(evidence, at)
    const provisionalKey = evidence.toolCallId
      ? this.key(`tool:${evidence.toolCallId}`, `tool:${evidence.toolCallId}`) : undefined
    if (parsed.length === 0) {
      // The tool call ended without an async identity or status. Keep the card visible as
      // unconfirmed, but stop treating it as live work that pins the process forever.
      const provisional = provisionalKey ? this.#tasks.get(provisionalKey) : undefined
      if (provisional && provisional.evidence === 'partial') {
        provisional.evidence = 'unconfirmed'
        provisional.lastEvidenceAt = at
        provisional.revision = this.bump()
        return this.snapshot()
      }
      return undefined
    }
    let changed = false
    for (const row of parsed) {
      const provisional = provisionalKey ? this.#tasks.get(provisionalKey) : undefined
      if (provisional) {
        this.#tasks.delete(this.key(provisional.runId, provisional.attemptId))
        row.observedAt = provisional.observedAt
        row.startedRunId = provisional.startedRunId
        if (!row.toolCallId && provisional.toolCallId) row.toolCallId = provisional.toolCallId
        if (!row.label) row.label = provisional.label
        changed = true
      }
      const real = [...this.#tasks.values()].filter((task) =>
        task.runId === row.runId && task.attemptId !== row.runId && task.attemptId !== row.attemptId)
      if (row.attemptId === row.runId && real.length === 1) {
        // A late tool receipt may only know the run id while the Bridge already
        // proved the authoritative attempt. Attach to that one task instead of
        // rendering a second provisional card for the same run.
        const task = real[0]
        const terminal = PI_TASK_TERMINAL_STATES.has(task.state as PiTaskRunState)
        if (!terminal || PI_TASK_TERMINAL_STATES.has(row.state as PiTaskRunState)) {
          task.state = row.state
          task.evidence = row.evidence
          task.source = 'tool'
          task.lastEvidenceAt = at
          task.revision = this.bump()
          if (!task.toolCallId && row.toolCallId) task.toolCallId = row.toolCallId
          if (row.label && task.label === task.runId) task.label = capLabel(row.label)
          changed = true
        }
        continue
      }
      const existing = this.#tasks.get(this.key(row.runId, row.attemptId))
      if (existing) {
        const terminal = PI_TASK_TERMINAL_STATES.has(existing.state as PiTaskRunState)
        if (!terminal || PI_TASK_TERMINAL_STATES.has(row.state as PiTaskRunState)) {
          existing.state = row.state
          existing.evidence = row.evidence
          existing.source = 'tool'
          existing.lastEvidenceAt = at
          existing.revision = this.bump()
          if (!existing.toolCallId && row.toolCallId) existing.toolCallId = row.toolCallId
          changed = true
        }
        continue
      }
      row.revision = this.bump()
      this.#tasks.set(this.key(row.runId, row.attemptId), row)
      changed = true
    }
    return changed ? this.snapshot() : undefined
  }

  /** Bridge process events carry the same evidence as the widget, scoped to one run. */
  applyTaskEvent(event: {
    type: 'started' | 'complete' | 'terminal'
    runId: string
    state?: PiTaskRunState | 'unknown'
    label?: string
    kind?: PiTaskKind
    at: number
  }): PiTaskSnapshot | undefined {
    if (this.#lost || !event.runId) return undefined
    const existing = [...this.#tasks.values()].find((task) => task.runId === event.runId && task.childId === undefined)
      ?? [...this.#tasks.values()].find((task) => task.runId === event.runId)
    const nextState = event.state ?? (event.type === 'started' ? 'running' : 'complete')
    if (existing) {
      const terminal = PI_TASK_TERMINAL_STATES.has(existing.state as PiTaskRunState)
      if (terminal && !PI_TASK_TERMINAL_STATES.has(nextState as PiTaskRunState)) return this.snapshot()
      if (nextState !== 'unknown') {
        existing.state = nextState
        existing.evidence = 'confirmed'
        existing.source = 'event'
        if (event.label) existing.label = capLabel(event.label)
        if (event.kind) existing.kind = event.kind
        existing.revision = this.bump()
        existing.lastEvidenceAt = event.at
        existing.missingSnapshots = 0
      }
      return this.snapshot()
    }
    this.#tasks.set(this.key(event.runId, event.runId), {
      runId: event.runId,
      attemptId: event.runId,
      kind: event.kind ?? 'subagent',
      state: nextState,
      label: capLabel(event.label ?? event.runId.slice(0, 64)),
      canInspect: false,
      canStop: false,
      source: 'event',
      evidence: 'confirmed',
      revision: this.bump(),
      observedAt: event.at,
      lastEvidenceAt: event.at,
      missingSnapshots: 0
    })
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
    // Members are fixed for a batch; a changed set is a different claim, not a correction.
    const sameMembers = existing.members.length === input.members.length &&
      existing.members.every((member, index) =>
        member.runId === input.members[index]?.runId && member.attemptId === input.members[index]?.attemptId)
    if (!sameMembers) return undefined
    const acceptedTerminal = existing.phase === 'accepted' || existing.phase === 'failed'
    if (acceptedTerminal && (input.phase === 'pending' || input.phase === 'unknown')) return undefined
    existing.sourceRevision = source
    const changed = existing.phase !== input.phase || existing.owner !== input.owner ||
      (input.receiptId !== undefined && input.receiptId !== existing.receiptId) ||
      (input.nativeTurnId !== undefined && input.nativeTurnId !== existing.nativeTurnId)
    if (!changed) return undefined
    if (!changed) return undefined
    existing.phase = input.phase
    existing.owner = input.owner
    if (input.receiptId) existing.receiptId = input.receiptId
    if (input.nativeTurnId) existing.nativeTurnId = input.nativeTurnId
    existing.revision = this.bump()
    return this.snapshot()
  }

  /** Set capability booleans only where the source proved them (Bridge/inspect negotiation). */
  applyCapabilities(rows: readonly PiTaskWireRow[]): PiTaskSnapshot | undefined {
    if (this.#lost || rows.length === 0) return undefined
    let changed = false
    for (const row of rows) {
      const task = this.#tasks.get(this.key(row.runId, row.attemptId))
      if (!task) continue
      if (task.canInspect !== row.canInspect || task.canStop !== row.canStop) {
        task.canInspect = row.canInspect
        task.canStop = row.canStop && !PI_TASK_TERMINAL_STATES.has(task.state as PiTaskRunState)
        task.revision = this.bump()
        changed = true
      }
    }
    return changed ? this.snapshot() : undefined
  }

  /** A stop was accepted by the owner. It is not the task's terminal state. */
  noteStopRequested(runId: string, attemptId: string): PiTaskSnapshot | undefined {
    const task = this.#tasks.get(this.key(runId, attemptId))
    if (!task || PI_TASK_TERMINAL_STATES.has(task.state as PiTaskRunState)) return undefined
    if (!task.canStop) return undefined
    task.canStop = false
    task.revision = this.bump()
    return this.snapshot()
  }

  task(runId: string, attemptId?: string): PiTaskRecord | undefined {
    const job = this.#commands.rows.get(runId)
    if (attemptId) return this.#tasks.get(this.key(runId, attemptId)) ?? (job?.attemptId === attemptId ? job : undefined)
    return [...this.#tasks.values()].find((candidate) => candidate.runId === runId) ?? job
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
    const all = this.allTasks().sort((left, right) =>
      left.observedAt - right.observedAt || left.runId.localeCompare(right.runId))
    const kept = all.slice(-MAX_TASKS)
    return {
      revision: this.#revision,
      complete: kept.length === all.length,
      tasks: kept.map((task) => ({ ...task })),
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
        ...(task.toolCallId ? { toolCallId: task.toolCallId } : {})
      })),
      deliveries: snapshot.deliveries
    }
  }

  /** Compatibility projection for the existing `BackgroundWork` card and trace archive. */
  backgroundWork(at: number, phase: 'working' | 'waiting'): BackgroundWork {
    const snapshot = this.snapshot()
    const tasks: BackgroundTask[] = []
    let canStop = false
    for (const task of snapshot.tasks) {
      canStop ||= task.canStop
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
        description: task.label,
        observedAt: task.observedAt,
        canInspect: task.canInspect,
        canStop: task.canStop,
        state: task.state,
        ...(task.kind === 'unknown' ? {} : { kind: task.kind }),
        ...(task.evidence === 'unconfirmed' || task.evidence === 'lost' || task.state === 'unknown'
          ? { status: 'unconfirmed' as const } : {})
      })
    }
    return {
      providerId: 'pi',
      phase: this.pending ? phase : 'inactive',
      quiet: false,
      lastEventAt: at,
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
