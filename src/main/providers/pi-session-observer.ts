/**
 * Session-scoped observation for one Pi process.
 *
 * It is owned by `PiRpcProcess`, so it starts at the first frame and a reused process keeps its
 * task history across turns ("change the subscriber, not the record"). It decodes each frame
 * once: private control frames never reach the run's trace or user log, task evidence goes to
 * `PiTaskState`, and ordinary presentation still flows to the existing run handler.
 *
 * The observer never asks the session to continue on its own. A wake is a decision about a result
 * batch with a known owner; native continuations are recorded, not re-sent.
 */
import type { BackgroundWork } from '../../shared/background-work'
import type { TraceEvent } from '../../shared/trace'
import { PiBridgeChannel, type PiBridgeCapabilities, type PiBridgeReply, NO_PI_BRIDGE_CAPABILITIES } from './pi-bridge'
import {
  PiTaskState, parseAsyncSnapshot, boundedToolProgress, PI_TASK_TERMINAL_STATES,
  identityId, isUsableTaskTitle, usableTaskTitle,
  type PiDeliveryOwner, type PiDeliveryPhase, type PiDeliveryRecord, type PiTaskKind,
  type AsyncSnapshotNode, type PiTaskRecord, type PiTaskRunState, type PiTaskSnapshotScope,
  type PiTaskWire, type PiUnlinkedNotificationCategory
} from './pi-task-state'

export type PiObserveVerdict = 'private' | 'public'

export interface PiWakeDecision {
  taskIds: string[]
  reason: 'terminal' | 'continuation' | 'cleared'
}

export interface PiTextWidget {
  lines: string[]
  placement: 'aboveEditor' | 'belowEditor'
  revision: number
}

export interface PiSessionBindings {
  sessionId: string
  runId?: string
  emit?: (event: TraceEvent) => void
  onWake?: (wake: PiWakeDecision) => void
  onView?: (view: PiTaskWire) => void
  /** The same projection the trace archives, so a card does not read a second state machine. */
  onTasks?: (work: BackgroundWork) => void
}

/** Private unlinked-notification sink; only category, count and time leave the observer. */
export interface PiUnlinkedNotificationSink {
  recordUnlinkedNotification(category: PiUnlinkedNotificationCategory, count: number, at: number): void
}

const MAX_TEXT_WIDGETS = 8
const MAX_ID_RECOVERY = 8
const MAX_TEXT_WIDGET_LINES = 40
const MAX_TEXT_WIDGET_BYTES = 64 * 1024
const MIN_WIDGET_INTERVAL_MS = 100
const MAX_STATUSES = 32
const MAX_STATUS_TEXT = 240

/** Bounded detail for the authorized caller. Control characters are removed; 64 KiB / 200 lines. */
export function boundedInspectText(value: unknown): { text: string; truncated: boolean } {
  const data = record(value)
  const lines = Array.isArray(data.lines) ? data.lines.filter((line): line is string => typeof line === 'string') : undefined
  let raw = lines ? lines.join('\n')
    : typeof data.text === 'string' ? data.text
      : typeof data.finalOutput === 'string' ? data.finalOutput
        : typeof data.content === 'string' ? data.content
          : (() => { try { return JSON.stringify(value) ?? '' } catch { return '' } })()
  raw = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').replace(/\r\n?/g, '\n')
  const max = 64 * 1024
  let out = raw
  let truncated = data.truncated === true || lines !== undefined && lines.length > 200
  if (lines && lines.length > 200) out = lines.slice(0, 200).join('\n')
  if (Buffer.byteLength(out, 'utf8') > max) {
    out = Buffer.from(out, 'utf8').subarray(0, max).toString('utf8')
    // Do not end on a split surrogate pair.
    if (/[\ud800-\udbff]$/.test(out)) out = out.slice(0, -1)
    truncated = true
  }
  return { text: out, truncated }
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {}
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max) : ''
}

function stateOf(value: unknown): PiTaskRunState | 'unknown' | undefined {
  if (value === 'completed') return 'complete'
  if (value === 'pending') return 'queued'
  if (value === 'unknown') return 'unknown'
  return typeof value === 'string' && ['queued', 'running', 'paused', 'complete', 'failed', 'stopped', 'rejected'].includes(value)
    ? value as PiTaskRunState : undefined
}

function kindOf(value: unknown): PiTaskKind | undefined {
  return value === 'workflow' || value === 'step' || value === 'subagent' ? value : undefined
}

/** Only an explicitly scoped, complete Bridge read can prove an absence. */
function completeBridgeRead(
  data: Record<string, unknown>, instanceId: string, runId?: string
): data is Record<string, unknown> & { tasks: unknown[] } {
  const scope = record(data.scope)
  return data.instanceId === instanceId && Array.isArray(data.tasks) && data.complete === true && data.truncated !== true &&
    typeof data.revision === 'number' && Number.isSafeInteger(data.revision) && data.revision >= 0 &&
    (runId === undefined
      ? scope.kind === 'session' && scope.id === undefined && scope.runId === undefined
      : scope.kind === 'task' && scope.id === runId && (scope.runId === undefined || scope.runId === runId))
}

function normalizeChildId(runId: string, childId: string | undefined, parentId: string | undefined): string | undefined {
  if (childId === undefined) return undefined
  return childId === runId && parentId === undefined ? undefined : childId
}

function matchingChildId(runId: string, childId: string | undefined, parentId: string | undefined): string | undefined {
  const normalized = normalizeChildId(runId, childId, parentId)
  return normalized === runId ? undefined : normalized
}

/** The advertised stop capability and the actual stop request share this one rule. */
function canStopTask(row: { runId?: unknown; kind?: unknown; parentId?: unknown; childId?: unknown }, nested = false): boolean {
  const runId = text(row.runId, 256)
  const parentId = text(row.parentId, 256)
  const childId = normalizeChildId(runId, text(row.childId, 256) || undefined, parentId || undefined)
  return !nested && !parentId && !childId && row.kind !== 'workflow' && row.kind !== 'step'
}

function normalizeDeliveryFrame(raw: unknown, sessionId: string): PiDeliveryRecord | undefined {
  const value = record(raw)
  if (value.sessionId !== undefined && text(value.sessionId, 256) !== sessionId) return undefined
  const deliveryId = identityId(value.deliveryId)
  if (!deliveryId) return undefined
  if (!Array.isArray(value.members) || value.members.length === 0 || value.members.length > 64) return undefined
  const members: PiDeliveryRecord['members'] = []
  for (const member of value.members) {
    const row = record(member)
    const runId = identityId(row.runId)
    const attemptId = identityId(row.attemptId)
    if (!runId || !attemptId) return undefined
    members.push({ runId, attemptId })
  }
  const owners: PiDeliveryOwner[] = ['native', 'intercom', 'none', 'host']
  const phases: PiDeliveryPhase[] = ['pending', 'accepted', 'failed', 'unknown']
  const owner = owners.find((candidate) => candidate === value.owner)
  const phase = phases.find((candidate) => candidate === value.phase)
  if (!owner || !phase) return undefined
  const revision = typeof value.revision === 'number' && Number.isSafeInteger(value.revision) && value.revision >= 0
    ? value.revision : 0
  return {
    sessionId, deliveryId, members, owner, phase, revision,
    ...(text(value.receiptId, 256) ? { receiptId: text(value.receiptId, 256) } : {}),
    ...(text(value.nativeTurnId, 256) ? { nativeTurnId: text(value.nativeTurnId, 256) } : {})
  }
}

function taskEventState(event: string | undefined, raw: unknown): PiTaskRunState | 'unknown' | undefined {
  const explicit = stateOf(record(raw).state ?? record(raw).status)
  if (explicit) return explicit
  if (event === 'started') return 'running'
  if (event === 'complete') return 'complete'
  return undefined
}

/**
 * Bounded text widgets for extensions that use `setWidget` with plain lines. Anything that is not
 * a string array is ignored; structured payloads are never interpreted as control protocol.
 */
class TextWidgetBoard {
  #widgets = new Map<string, PiTextWidget>()
  #lastAt = new Map<string, number>()
  #bytes = 0
  revision = 0

  set(key: string, lines: readonly string[], placement: 'aboveEditor' | 'belowEditor', at: number): boolean {
    const previous = this.#widgets.get(key)
    const last = this.#lastAt.get(key)
    // Clearing is a terminal display action. It must never be swallowed by the burst throttle.
    if (lines.length === 0) {
      if (!previous) return false
      this.#lastAt.delete(key)
      this.#remove(key)
      this.revision += 1
      return true
    }
    // Display-only coalescing: a burst updates the same card instead of appending duplicates.
    // Approval, terminal and delivery frames are not widgets and are not rate-limited here.
    if (last !== undefined && at - last < MIN_WIDGET_INTERVAL_MS && previous) return false
    const boundedLines = lines.slice(0, MAX_TEXT_WIDGET_LINES).map((line) => text(line, 2_000))
    const boundedBytes = boundedLines.reduce((total, line) => total + Buffer.byteLength(line, 'utf8'), 0)
    if (boundedBytes > MAX_TEXT_WIDGET_BYTES) return false
    const previousBytes = previous?.lines.reduce((total, line) => total + Buffer.byteLength(line, 'utf8'), 0) ?? 0
    let nextBytes = this.#bytes - previousBytes + boundedBytes
    while (nextBytes > MAX_TEXT_WIDGET_BYTES && this.#widgets.size > 0) {
      const oldest = [...this.#widgets.entries()].sort((left, right) => left[1].revision - right[1].revision)[0]
      if (!oldest) break
      this.#remove(oldest[0])
      nextBytes = this.#bytes - previousBytes + boundedBytes
    }
    while (this.#widgets.size >= MAX_TEXT_WIDGETS && !this.#widgets.has(key)) {
      const oldest = [...this.#widgets.entries()].sort((left, right) => left[1].revision - right[1].revision)[0]
      if (!oldest) break
      this.#remove(oldest[0])
    }
    this.#lastAt.set(key, at)
    this.revision += 1
    this.#bytes = Math.max(0, nextBytes)
    this.#widgets.set(key, { lines: boundedLines, placement, revision: this.revision })
    return true
  }

  #remove(key: string): void {
    const previous = this.#widgets.get(key)
    if (!previous) return
    this.#bytes -= previous.lines.reduce((total, line) => total + Buffer.byteLength(line, 'utf8'), 0)
    this.#widgets.delete(key)
  }

  clear(): void {
    this.#widgets.clear()
    this.#lastAt.clear()
    this.#bytes = 0
    this.revision += 1
  }

  get(key: string): PiTextWidget | undefined {
    return this.#widgets.get(key)
  }

  entries(): [string, PiTextWidget][] {
    return [...this.#widgets.entries()]
  }
}

interface PiTrackingIndex {
  byKey: Map<string, PiTaskRecord>
  byRunId: Map<string, PiTaskRecord[]>
  ownersByRunId: Map<string, PiTaskRecord[]>
  byToolCallId: Map<string, PiTaskRecord[]>
  childrenByParentId: Map<string, PiTaskRecord[]>
}

export class PiSessionObserver {
  readonly tasks: PiTaskState
  #bridge: PiBridgeChannel | undefined
  #capabilities: PiBridgeCapabilities = NO_PI_BRIDGE_CAPABILITIES
  #bridgeInstance: string | undefined
  #stopGeneration = 0
  #rotomAttempts?: WeakMap<PiTaskRecord, string>
  #bindings: PiSessionBindings | undefined
  #settled = false
  #retainControl = false
  #trackedAtSettle: PiTaskRecord[] | undefined
  #trackTimer: ReturnType<typeof setInterval> | undefined
  #resyncActive: Promise<void> | undefined
  #resyncQueued: Array<() => void> | undefined
  #inFlightReads = new Set<(reply: PiBridgeReply | undefined) => void>()
  #wakeReported = false
  #wokenDeliveries = new Set<string>()
  #wokenRunIds = new Set<string>()
  #releasedRunIds = new Set<string>()
  #capabilityReleasedRunIds = new Set<string>()
  #hostRetryRunIds = new Set<string>()
  #nativeContinued = false
  #continuationAt: number | undefined
  #statuses = new Map<string, { text: string; revision: number }>()
  #widgets = new TextWidgetBoard()
  #statusRevision = 0
  #lastSnapshotRequest = 0
  #confirmedEmptyAt: number | undefined
  #disposed = false
  #now: () => number
  #unlinkedNotificationSink: PiUnlinkedNotificationSink | undefined

  constructor(options: {
    now?: () => number
    providerId?: 'pi' | 'rotom'
    unlinkedNotificationSink?: PiUnlinkedNotificationSink
  } = {}) {
    this.#now = options.now ?? Date.now
    this.#unlinkedNotificationSink = options.unlinkedNotificationSink
    this.tasks = new PiTaskState({ providerId: options.providerId })
    if (options.providerId === 'rotom') this.#rotomAttempts = new WeakMap()
  }

  /** Attach the process's managed diagnostic sink; reused processes keep it across runs. */
  attachUnlinkedNotificationSink(sink: PiUnlinkedNotificationSink): void {
    this.#unlinkedNotificationSink = sink
  }

  get bridgeCapabilities(): PiBridgeCapabilities {
    return this.#capabilities
  }

  get bridge(): PiBridgeChannel | undefined {
    return this.#bridge
  }

  get settled(): boolean {
    return this.#settled
  }

  get textWidgets(): PiTextWidget[] {
    return this.#widgets.entries().map(([, widget]) => widget)
  }

  get statuses(): ReadonlyMap<string, string> {
    return new Map([...this.#statuses.entries()].map(([key, value]) => [key, value.text]))
  }

  bind(bindings: PiSessionBindings): void {
    this.#confirmedEmptyAt = undefined
    if (this.#bindings && this.#bindings.sessionId !== bindings.sessionId) {
      this.invalidateStopControls()
      if (this.#rotomAttempts) this.#rotomAttempts = new WeakMap()
    }
    this.#bindings = bindings
    this.#bridge?.bindSession(bindings.sessionId || undefined)
    this.publish()
    bindings.onTasks?.(this.backgroundWork())
    if (this.#capabilities.snapshot) void this.resync(true)
  }

  /** A different stop selector needs a fresh per-task grant from the current bridge. */
  private invalidateStopControls(): void {
    this.#stopGeneration++
    this.tasks.applyCapabilities(this.tasks.allTaskRows().filter(task => task.canStop)
      .map(task => ({ runId: task.runId, attemptId: task.attemptId, canInspect: task.canInspect, canStop: false })))
  }

  /** Attach the bridge channel once per process. A later reload replaces it by instance id. */
  attachBridge(channel: PiBridgeChannel): void {
    this.#confirmedEmptyAt = undefined
    this.#bridge = channel
    channel.handoff({
      onInstance: (instanceId, capabilities) => {
        // A reloaded bridge starts a new generation; snapshot revisions from different instances
        // are never compared. The state keeps that boundary through `instanceId`.
        const previousHostDelivery = this.#capabilities.hostDelivery
        if (instanceId !== this.#bridgeInstance || capabilities.stopAttempt !== this.#capabilities.stopAttempt) {
          this.invalidateStopControls()
        }
        if (instanceId !== this.#bridgeInstance) {
          this.#confirmedEmptyAt = undefined
          this.#bridgeInstance = instanceId
          if (this.#rotomAttempts) this.#rotomAttempts = new WeakMap()
        }
        this.#capabilities = capabilities
        let revived = false
        if (capabilities.hostDelivery === true && this.#capabilityReleasedRunIds.size > 0) {
          for (const runId of this.#capabilityReleasedRunIds) {
            this.#releasedRunIds.delete(runId)
            this.#wokenRunIds.delete(runId)
          }
          this.#capabilityReleasedRunIds.clear()
          revived = true
        }
        this.publish()
        if (capabilities.snapshot) void this.resync(true)
        if (revived || capabilities.hostDelivery !== previousHostDelivery) this.afterChange()
      },
      onGap: () => { void this.resync() },
      onFrame: (frame) => {
        if (this.#disposed) return
        if (frame.type === 'gone') {
          this.invalidateStopControls()
          this.#confirmedEmptyAt = undefined
          this.#bridgeInstance = undefined
          this.#capabilities = NO_PI_BRIDGE_CAPABILITIES
          this.publish()
          this.#bindings?.onTasks?.(this.backgroundWork())
          return
        }
        const at = this.#now()
        if (frame.type === 'task') {
          const raw = record(frame.task)
          const runId = raw.runId ?? raw.id
          const state = taskEventState(frame.event, raw)
          if (typeof runId !== 'string' || !runId || !state) return
          const displayTitle = usableTaskTitle(raw.displayTitle)
          const agentName = usableTaskTitle(raw.agentName)
          const titledByProtocol = raw.displayTitle !== undefined || raw.agentName !== undefined
          const legacyLabel = titledByProtocol ? '' : text(raw.label, 160)
          const label = displayTitle || agentName || legacyLabel
          const labelRank = displayTitle ? 3 : agentName ? 2 : isUsableTaskTitle(legacyLabel) ? 1 : 0
          const kind = kindOf(raw.kind)
          this.tasks.applyTaskEvent({
            type: frame.event === 'started' ? 'started' : frame.event === 'terminal' ? 'terminal' : 'complete',
            runId, state,
            ...(typeof raw.attemptId === 'string' ? { attemptId: raw.attemptId } : {}),
            ...(typeof raw.childId === 'string' ? { childId: raw.childId } : {}),
            ...(typeof raw.parentId === 'string' ? { parentId: raw.parentId } : {}),
            ...(typeof raw.toolCallId === 'string' ? { toolCallId: raw.toolCallId } : {}),
            ...(raw.modelAttempts !== undefined ? { modelAttempts: raw.modelAttempts } : {}),
            ...(kind !== undefined ? { kind } : {}),
            ...(label ? { label } : {}),
            ...(label ? { labelRank } : {}),
            at
          })
          this.afterChange()
          return
        }
        if (frame.type === 'delivery') {
          const bindings = this.#bindings
          if (!bindings) return
          const delivery = normalizeDeliveryFrame(frame.delivery, bindings.sessionId)
          if (!delivery) return
          this.tasks.applyDelivery(delivery)
          // A receipt may arrive after the widget stopped updating. Ask the Bridge once
          // for the authoritative terminal task rows before deciding whether to wake.
          void this.resync(true)
          this.afterChange()
        }
      }
    })
  }

  private applyBridgeData(
    data: Record<string, unknown>,
    sessionId: string,
    requestedAt: number,
    scope: PiTaskSnapshotScope
  ): { present: Set<string>; omittedAttempts: PiTaskRecord[] } | undefined {
    const declared = record(data.scope)
    if (Object.keys(declared).length > 0) {
      const kind = declared.kind === 'session' ? 'session' : declared.kind === 'task' ? 'task' : undefined
      const declaredId = identityId(declared.id ?? declared.runId)
      if (!kind || kind !== scope.kind || (kind === 'task' && (scope.kind !== 'task' || declaredId !== scope.runId))) {
        return
      }
    }
    const declaredInstance = text(data.instanceId, 128)
    if (declaredInstance && this.#bridgeInstance && declaredInstance !== this.#bridgeInstance) {
      return
    }
    const instanceId = declaredInstance || this.#bridgeInstance || 'legacy'
    const tasks = Array.isArray(data.tasks) ? data.tasks : []
    const parsedMeta = new WeakMap<AsyncSnapshotNode, { row: Record<string, unknown>; nested: boolean }>()
    const parsed = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1,
      generatedAt: requestedAt,
      runs: tasks
    }, {
      idField: 'runId',
      onNode: (row, node, nested) => parsedMeta.set(node, { row, nested })
    })
    if (!parsed) return
    const applied = this.tasks.applySnapshot(parsed, requestedAt, {
      source: 'bridge',
      complete: Array.isArray(data.tasks) && data.complete === true && data.truncated !== true,
      bridgeRevision: typeof data.revision === 'number' ? data.revision : undefined,
      runId: this.#bindings?.runId,
      omissionCutoffAt: requestedAt,
      scope,
      instanceId
    })
    if (!applied) return
    // Capabilities come only from the exact accepted snapshot row; a stale or refused reply,
    // including a refused duplicate or conflicting sibling attempt, must not restore a stop
    // handle for an older attempt, overwrite a conflicting occupant, or re-advertise a control
    // that is no longer confirmed. The present set includes refused rows so recovery does not
    // re-query one.
    const present = new Set<string>()
    const terminalRuns = new Set<string>()
    const reportedAttempts = new Set<string>()
    const rotom = this.#rotomAttempts && scope.kind === 'session' && sessionId && this.#bridgeInstance === instanceId &&
      parsed.runs.length === tasks.length && completeBridgeRead(data, instanceId) ? this.#rotomAttempts : undefined
    const capabilities: Array<{ runId: string; attemptId: string; canInspect: boolean; canStop: boolean }> = []
    for (const entry of applied.accepted) {
      const meta = entry.sourceNode ? parsedMeta.get(entry.sourceNode) : undefined
      if (!meta) continue
      const task = this.tasks.task(entry.runId, entry.attemptId)
      if (!task) continue
      if (rotom && !meta.nested && meta.row.kind === 'subagent' && !task.parentId && !task.childId &&
          meta.row.runId === entry.runId && meta.row.attemptId === entry.attemptId && entry.attemptId !== entry.runId &&
          entry.sourceNode?.state === task.state) {
        rotom.set(task, this.trackedKey(task))
        if (PI_TASK_TERMINAL_STATES.has(entry.sourceNode.state)) terminalRuns.add(entry.runId)
      }
      capabilities.push({
        runId: entry.runId, attemptId: entry.attemptId,
        canInspect: meta.row.canInspect === true,
        // Stop remains top-level only (see `stop`); the merged record owns learned identity links
        // that a later raw row may omit, so advertise only what stop() accepts.
        canStop: meta.row.canStop === true && canStopTask(task, meta.nested) &&
          (!this.#capabilities.stopAttempt || (this.#capabilities.stop && data.instanceId === this.#bridgeInstance &&
            meta.row.kind === 'subagent' && task.kind === 'subagent' && task.state === 'running' &&
            meta.row.runId === entry.runId && meta.row.attemptId === entry.attemptId && entry.attemptId !== entry.runId))
      })
    }
    const collect = (row: AsyncSnapshotNode, nestedParent: string | undefined, inheritedScope: boolean): void => {
      const runId = row.id
      const matching = matchingChildId(runId, row.childId, nestedParent ?? row.parentId)
      const selfMatch = scope.kind === 'session' ||
        (runId !== '' && (runId === scope.runId || matching === scope.runId))
      const inScope = scope.kind === 'session' || inheritedScope || selfMatch
      if (runId && inScope) present.add(runId)
      if (rotom && terminalRuns.has(runId)) {
        if (row.attemptId && row.attemptId !== runId) reportedAttempts.add(this.trackedKey({ runId, attemptId: row.attemptId }))
        else terminalRuns.delete(runId)
      }
      if (Array.isArray(row.children)) {
        for (const child of row.children) collect(child, runId, inheritedScope || selfMatch)
      }
    }
    for (const task of parsed.runs) collect(task, undefined, false)
    this.tasks.applyCapabilities(capabilities, { requestedAt })
    if (scope.kind === 'session') {
      for (const raw of Array.isArray(data.deliveries) ? data.deliveries : []) {
        const delivery = normalizeDeliveryFrame(raw, sessionId)
        if (delivery) this.tasks.applyDelivery(delivery)
      }
    }
    // Rotom 0.6 can alternate between memory and disk attempts for the same run. Never
    // infer one from the other, or carry an attempt across a Bridge reload.
    const omittedAttempts = rotom && terminalRuns.size ? applied.tasks.filter(task => {
      if (!terminalRuns.has(task.runId) || task.evidence !== 'unconfirmed' || task.state === 'unknown' ||
          PI_TASK_TERMINAL_STATES.has(task.state) || task.lastEvidenceAt > requestedAt ||
          task.parentId || task.childId || task.kind !== 'subagent') return false
      const key = this.trackedKey(task)
      const current = this.tasks.task(task.runId, task.attemptId)
      return current && rotom.get(current) === key && !reportedAttempts.has(key)
    }) : []
    return { present, omittedAttempts }
  }

  /** The Bridge snapshot is the authoritative read once a capability exists; failures stay unknown. */
  private async resync(force = false): Promise<void> {
    if (!this.#bridge || !this.#bindings || this.#disposed) return
    if (this.#resyncActive) {
      // A caller arriving while a read is in flight gets one queued follow-up read after it:
      // forced callers must observe evidence requested after they asked, and ordinary callers
      // are queued instead of dropped, even inside the throttle window. Bursts share the single
      // follow-up slot.
      return new Promise<void>((resolve) => {
        (this.#resyncQueued ??= []).push(resolve)
      })
    }
    if (!force && this.#now() - this.#lastSnapshotRequest < 1_000) return
    return this.startResync()
  }

  private startResync(): Promise<void> {
    let resolveFirst!: () => void
    const first = new Promise<void>((resolve) => { resolveFirst = resolve })
    this.#resyncActive = this.drainResync(resolveFirst)
    return first
  }

  /** Runs one read at a time; each queued batch resolves after its own follow-up read. */
  private async drainResync(resolveFirst: () => void): Promise<void> {
    try {
      try {
        await this.performResync()
      } finally {
        resolveFirst()
      }
      while (!this.#disposed) {
        const waiters = this.#resyncQueued
        if (!waiters) break
        this.#resyncQueued = undefined
        try {
          await this.performResync()
        } finally {
          for (const resolve of waiters) resolve()
        }
      }
    } finally {
      this.#resyncActive = undefined
      const waiters = this.#resyncQueued
      this.#resyncQueued = undefined
      for (const resolve of waiters ?? []) resolve()
    }
  }

  private async performResync(): Promise<void> {
    if (this.#disposed || !this.#bridge || !this.#bindings) return
    try {
      const bindings = this.#bindings
      const bridge = this.#bridge
      const instanceId = this.#bridgeInstance
      const attempts = this.#rotomAttempts
      const stopGeneration = this.#stopGeneration
      const sameGeneration = () => this.#bindings === bindings && this.#bridge === bridge &&
        this.#rotomAttempts === attempts && (bridge.instanceId === undefined || bridge.instanceId === instanceId)
      const requestedAt = this.#now()
      this.#lastSnapshotRequest = requestedAt
      const reply = await this.readTasks({})
      if (!reply || !reply.ok || this.#disposed || this.#stopGeneration !== stopGeneration) return
      const data = record(reply.data)
      const sessionId = this.#bindings?.sessionId
      if (data.sessionId !== sessionId) return
      const tracked = this.tasks.snapshot().tasks.filter((task) =>
        task.kind !== 'command' && task.state !== 'unknown' && !PI_TASK_TERMINAL_STATES.has(task.state as PiTaskRunState) && task.evidence !== 'lost')
      const full = this.applyBridgeData(data, sessionId, requestedAt, { kind: 'session' })
      // A rejected full read proves nothing about which runs are missing; do not fan out recovery.
      if (!full) return
      if (sameGeneration()) {
        const empty = sessionId && instanceId && completeBridgeRead(data, instanceId) && data.tasks.length === 0
        this.#confirmedEmptyAt = empty ? this.#confirmedEmptyAt ?? requestedAt : undefined
      }
      // Retries can leave several attempts under one runId; the single-task query is per run.
      const missing = new Set(tracked.map(task => task.runId).filter(runId => !full.present.has(runId)))
      for (const task of full.omittedAttempts) missing.add(task.runId)
      for (const runId of [...missing].slice(0, MAX_ID_RECOVERY)) {
        if (this.#disposed || this.#stopGeneration !== stopGeneration) return
        const sibling = full.present.has(runId)
        if (sibling && !sameGeneration()) break
        const singleRequestedAt = this.#now()
        const single = await this.readTasks({ id: runId })
        if (this.#stopGeneration !== stopGeneration) return
        if (!single || !single.ok || this.#disposed) continue
        const row = record(single.data)
        if (row.sessionId !== sessionId) continue
        if (sibling) {
          if (!sameGeneration() || !instanceId || !completeBridgeRead(row, instanceId, runId) || row.tasks.length !== 1) continue
          const proof = record(row.tasks[0])
          const expected = full.omittedAttempts.find(task => task.runId === runId && task.attemptId === proof.attemptId)
          if (!expected || proof.runId !== runId || proof.kind !== expected.kind || proof.parentId !== undefined ||
              proof.childId !== undefined || proof.children !== undefined ||
              (proof.toolCallId !== undefined && proof.toolCallId !== expected.toolCallId)) continue
          const current = this.tasks.task(runId, expected.attemptId)
          const state = stateOf(proof.state)
          if (!state || state === 'unknown' || !PI_TASK_TERMINAL_STATES.has(state) ||
              current?.revision !== expected.revision || current.lastEvidenceAt !== expected.lastEvidenceAt) continue
          // Only the terminal state is new evidence. Never import controls, create a row,
          // or let this scoped result judge any other attempt's absence.
          this.applyBridgeData({
            ...row, complete: false, tasks: [{ runId, attemptId: expected.attemptId, kind: expected.kind, state }]
          }, sessionId, singleRequestedAt, { kind: 'task', runId })
          continue
        }
        // A single-task reply is scoped to that run: its completeness never judges other tasks.
        this.applyBridgeData(row, sessionId, singleRequestedAt, { kind: 'task', runId })
      }
      if (this.#disposed) return
      this.afterChange()
    } catch {
      // A failed snapshot read stays an evidence gap; the next poll may succeed.
    }
  }

  /** One serialized read; disposal resolves it honestly instead of leaving a caller hanging. */
  private readTasks(params: Record<string, unknown>): Promise<PiBridgeReply | undefined> {
    const bridge = this.#bridge
    if (!bridge || this.#disposed || bridge.closed === true) return Promise.resolve(undefined)
    return new Promise((resolve) => {
      let settled = false
      const finish = (reply: PiBridgeReply | undefined): void => {
        if (settled) return
        settled = true
        this.#inFlightReads.delete(finish)
        resolve(reply)
      }
      this.#inFlightReads.add(finish)
      void bridge.request('readTasks', params).then(
        (reply) => finish(reply),
        () => finish(undefined)
      )
    })
  }

  /**
   * One decode of a frame. `private` means the run's generic handler, native recorder and user
   * log must not see it; the evidence has already been consumed here.
   */
  observe(event: Record<string, unknown>, foreground = false): PiObserveVerdict {
    if (this.#disposed) return 'private'
    const at = this.#now()
    if (this.#bridge?.accept(event)) return 'private'
    if (event.type === 'message_end') {
      const message = record(event.message)
      if (message.role === 'custom' && message.customType === 'subagent-notify') {
        const observed = this.tasks.observeNotification(message, at)
        for (const unlinked of observed.unlinked) {
          this.#unlinkedNotificationSink?.recordUnlinkedNotification(unlinked.category, unlinked.count, at)
        }
        if (observed.changed) this.afterChange()
        // Every native task notification may carry raw diagnostics; only a uniquely matched
        // task reference is evidence, never the message body. Unlinked, ambiguous, wrong-attempt
        // and post-loss notifications stay private without changing any task.
        return 'private'
      }
      if (message.role === 'custom' && message.customType === 'background-job') {
        // Every background-job receipt is private task evidence, even when it changes no row
        // (duplicate, ambiguous, unattributable or already terminal): raw details may carry
        // output that must never reach the run log.
        if (this.tasks.observeCommand(event, this.#bindings?.runId, at)) this.afterChange()
        return 'private'
      }
    }
    if (this.tasks.observeCommand(event, this.#bindings?.runId, at)) this.afterChange()
    if (event.type === 'extension_ui_request' && event.method === 'setWidget') {
      const key = typeof event.widgetKey === 'string' ? event.widgetKey : ''
      if (key === 'subagent-async') {
        this.observeAsyncWidget(event, at)
        return 'private'
      }
      // Other reserved extension keys are private evidence. They must not become a generic
      // widget, a log line, history or a remote projection.
      if (key === 'subagent-inspect') return 'private'
      if (key) {
        const lines = Array.isArray(event.widgetLines)
          ? event.widgetLines.filter((line): line is string => typeof line === 'string') : []
        const placement = event.widgetPlacement === 'belowEditor' ? 'belowEditor' : 'aboveEditor'
        if (this.#widgets.set(key, lines, placement, at)) {
          this.publish()
          this.#bindings?.onTasks?.(this.backgroundWork())
        }
        return 'private'
      }
      return 'public'
    }
    if (event.type === 'extension_ui_request' && event.method === 'setStatus') {
      const key = typeof event.statusKey === 'string' ? event.statusKey : ''
      if (!key) return 'public'
      if (key === 'scry.pi.bridge.v1') return 'private'
      const value = typeof event.statusText === 'string'
        ? text(event.statusText, MAX_STATUS_TEXT)
        : typeof event.text === 'string' ? text(event.text, MAX_STATUS_TEXT) : ''
      if (!value) this.#statuses.delete(key)
      else {
        while (this.#statuses.size >= MAX_STATUSES && !this.#statuses.has(key)) {
          const oldest = [...this.#statuses.entries()].sort((left, right) => left[1].revision - right[1].revision)[0]
          if (!oldest) break
          this.#statuses.delete(oldest[0])
        }
        this.#statuses.set(key, { text: value, revision: ++this.#statusRevision })
      }
      this.publish()
      this.#bindings?.onTasks?.(this.backgroundWork())
      // Status text stays visible to the existing run handler for now; it is also projected into
      // the bounded status area instead of being lost. Private is reserved for the Bridge frame.
      return 'public'
    }
    if (event.type === 'tool_execution_update') {
      this.observeToolUpdate(event, at)
      return 'public'
    }
    if (event.type === 'tool_execution_start') {
      const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : undefined
      const runId = this.#bindings?.runId
      if (this.tasks.applyToolStart({
        toolCallId, tool: typeof event.toolName === 'string' ? event.toolName : undefined,
        input: event.args, runId
      }, at)) this.afterChange()
      return 'public'
    }
    if (event.type === 'tool_execution_end') {
      const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : undefined
      const result = record(event.result)
      if (this.tasks.applyToolResult({
        toolCallId, tool: typeof event.toolName === 'string' ? event.toolName : undefined,
        details: result.details, text: boundedToolProgress(result)
      }, at)) this.afterChange()
      return 'public'
    }
    if (event.type === 'agent_start') {
      // The extension resumed the parent on this process: its result arrives in that native
      // turn, so a queued host run would execute the same work twice.
      if (this.#settled && !foreground) {
        this.#continuationAt = at
        this.#nativeContinued = true
      } else if (foreground) {
        this.#nativeContinued = false
      }
      this.#settled = false
      this.publish()
      return 'public'
    }
    if (event.type === 'agent_settled') {
      this.#settled = true
      // Track each attempt row itself: attempts share a runId, and identity moves mutate the row
      // in place, so a runId-only lookup would pick the first attempt instead of the tracked one.
      this.#trackedAtSettle = [...new Map(this.tasks.activeTasks()
        .filter((task) => task.kind !== 'command')
        .map((task) => [`${task.runId}\u0000${task.attemptId}`, task]))
        .values()].sort((left, right) =>
        left.runId.localeCompare(right.runId) || left.attemptId.localeCompare(right.attemptId))
      this.#wakeReported = false
      // A later turn can revive the same runId with a new attempt and delivery; the once-per-run
      // report applies within this settle cycle.
      this.#wokenRunIds.clear()
      this.#releasedRunIds.clear()
      this.#capabilityReleasedRunIds.clear()
      this.#hostRetryRunIds.clear()
      this.#nativeContinued = false
      this.startTrackPoll()
      this.publish()
      return 'public'
    }
    return 'public'
  }

  private observeAsyncWidget(event: Record<string, unknown>, at: number): void {
    const lines = event.widgetLines
    if (!Array.isArray(lines)) {
      // The extension clears this widget when it has nothing left to report. That is a gap,
      // not a terminal row: tasks stay visible as unconfirmed and no wake is invented.
      if (this.tasks.clearWidget(at)) this.afterChange()
      return
    }
    if (lines.length !== 1 || typeof lines[0] !== 'string') return
    const prefix = 'PI_SUBAGENT_ASYNC_JSON:'
    if (!lines[0].startsWith(prefix) || Buffer.byteLength(lines[0]) > 32_768) return
    let raw: unknown
    try { raw = JSON.parse(lines[0].slice(prefix.length)) } catch { return }
    const snapshot = parseAsyncSnapshot(raw)
    if (!snapshot) return
    if (this.tasks.applySnapshot(snapshot, at, { source: 'widget', runId: this.#bindings?.runId, scope: { kind: 'session' } })) {
      this.afterChange()
      // The widget only carries lifecycle rows. Ask the Bridge for the
      // authoritative per-task inspect/stop capabilities now that a task
      // exists; the 1s throttle keeps repeated widget frames cheap.
      void this.resync()
    }
  }

  private observeToolUpdate(event: Record<string, unknown>, at: number): void {
    const bindings = this.#bindings
    if (!bindings?.emit) return
    const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : undefined
    const output = boundedToolProgress(event.partialResult ?? event.output ?? event.delta)
    if (!toolCallId || !output) return
    bindings.emit({
      id: `pi-tool-progress-${at.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      runId: bindings.runId ?? 'pi-session',
      ts: new Date(at).toISOString(),
      kind: 'tool',
      stage: 'tool_progress',
      toolUseId: toolCallId,
      text: output,
      runtimeMetadata: { partial: true, replacesToolResult: true }
    })
  }

  private afterChange(): void {
    this.publish()
    this.#bindings?.onTasks?.(this.backgroundWork())
    const index = this.trackingIndex()
    this.pruneTrackedAtSettle(index)
    this.evaluateWake(index)
  }

  private trackedTaskLives(task: PiTaskRecord): boolean {
    return PI_TASK_TERMINAL_STATES.has(task.state as PiTaskRunState) || this.tasks.isActive(task)
  }

  private trackedKey(task: Pick<PiTaskRecord, 'runId' | 'attemptId'>): string {
    return `${task.runId}\u0000${task.attemptId}`
  }

  private isSubordinateChild(task: PiTaskRecord, index: PiTrackingIndex): boolean {
    if (task.parentId === undefined) return false
    if (task.source !== 'tool' || task.independentlyReported) return false
    if (task.toolCallId) {
      return (index.byToolCallId.get(task.toolCallId) ?? [])
        .some((candidate) => candidate !== task && index.ownersByRunId.get(candidate.runId)?.includes(candidate))
    }
    return task.kind === 'step' && task.runId === task.parentId &&
      task.childId !== undefined && task.attemptId === task.childId
  }

  /** Active protocol children under a tracked row, followed across multiple parents. */
  private activeNestedDescendants(task: PiTaskRecord, index: PiTrackingIndex): PiTaskRecord[] {
    const resolved = new Map<string, PiTaskRecord>()
    const seen = new Set<string>([this.trackedKey(task)])
    const parentRunIds = new Set<string>([task.runId])
    const queue = [task.runId]
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      for (const row of index.childrenByParentId.get(queue[cursor]) ?? []) {
        const key = this.trackedKey(row)
        if (seen.has(key) || this.isSubordinateChild(row, index)) continue
        seen.add(key)
        if (!parentRunIds.has(row.runId)) {
          parentRunIds.add(row.runId)
          queue.push(row.runId)
        }
        if (this.tasks.isActive(row)) resolved.set(key, row)
      }
    }
    return [...resolved.values()]
  }

  /**
   * Follow one tracked attempt to its current rows without guessing among a run's attempts.
   * A launch keeps its tool-call link whether it is promoted in place or consumed, so every row
   * created by its receipt stays tracked alongside the row itself. A childId row with a root
   * sibling is subordinate to that root; only when no root exists is it the deliverable owner.
   * A display-only launch step stays subordinate, while an independent nested child stays tracked
   * and shares its root's delivery unit.
   */
  private resolveTrackedTasks(task: PiTaskRecord, index: PiTrackingIndex): PiTaskRecord[] {
    const current = index.byKey.get(this.trackedKey(task)) ?? this.tasks.task(task.runId, task.attemptId)
    const toolCallId = current?.toolCallId ?? task.toolCallId
    const resolved = new Map<string, PiTaskRecord>()
    const keep = (row: PiTaskRecord | undefined): void => {
      if (!row) return
      resolved.set(this.trackedKey(row), row)
    }
    const track = (row: PiTaskRecord): void => {
      if (row.parentId !== undefined) {
        if (!this.isSubordinateChild(row, index)) keep(row)
        return
      }
      const owners = index.ownersByRunId.get(row.runId)
      if (!owners || owners.includes(row)) keep(row)
      else for (const owner of owners) keep(owner)
    }
    if (toolCallId) for (const row of index.byToolCallId.get(toolCallId) ?? []) track(row)
    if (current) track(current)
    for (const row of [...resolved.values()]) {
      for (const child of this.activeNestedDescendants(row, index)) keep(child)
    }
    return [...resolved.values()]
  }

  private trackingIndex(): PiTrackingIndex {
    const byKey = new Map<string, PiTaskRecord>()
    const byRunId = new Map<string, PiTaskRecord[]>()
    const byToolCallId = new Map<string, PiTaskRecord[]>()
    const childrenByParentId = new Map<string, PiTaskRecord[]>()
    for (const row of this.tasks.allTaskRows()) {
      const key = this.trackedKey(row)
      if (!byKey.has(key)) byKey.set(key, row)
      const runRows = byRunId.get(row.runId)
      if (runRows) runRows.push(row)
      else byRunId.set(row.runId, [row])
      if (row.toolCallId !== undefined) {
        const linked = byToolCallId.get(row.toolCallId)
        if (linked) linked.push(row)
        else byToolCallId.set(row.toolCallId, [row])
      }
      if (row.parentId !== undefined) {
        const children = childrenByParentId.get(row.parentId)
        if (children) children.push(row)
        else childrenByParentId.set(row.parentId, [row])
      }
    }
    // A top-level childId row owns its own delivery unless the same run also has a root.
    // A shared launch tool can name several independent runs.
    const ownersByRunId = new Map<string, PiTaskRecord[]>()
    for (const [runId, rows] of byRunId) {
      const topLevel = rows.filter((row) => row.parentId === undefined)
      if (!topLevel.length) continue
      const roots = topLevel.filter((row) => row.childId === undefined)
      ownersByRunId.set(runId, roots.length ? roots : topLevel)
    }
    return { byKey, byRunId, ownersByRunId, byToolCallId, childrenByParentId }
  }

  private deliveryOwner(task: PiTaskRecord, index: PiTrackingIndex): { runId: string; attemptId?: string } {
    if (task.parentId === undefined) return { runId: task.runId, attemptId: task.attemptId }
    const seen = new Set<string>()
    let parentId: string | undefined = task.parentId
    while (parentId !== undefined && !seen.has(parentId)) {
      seen.add(parentId)
      const rows: PiTaskRecord[] = index.byRunId.get(parentId) ?? []
      const roots = index.ownersByRunId.get(parentId) ?? []
      if (roots.length > 0) {
        return roots.length === 1
          ? { runId: roots[0].runId, attemptId: roots[0].attemptId }
          : { runId: roots[0].runId }
      }
      const parent = rows.filter((row: PiTaskRecord) => row.parentId !== undefined)
        .sort((left: PiTaskRecord, right: PiTaskRecord) => left.attemptId.localeCompare(right.attemptId))[0]
      parentId = parent?.parentId
    }
    return { runId: task.runId, attemptId: task.attemptId }
  }

  private liveTrackedTasks(index = this.trackingIndex()): PiTaskRecord[] {
    return this.trackedTasks(false, index)
  }

  private trackedTasks(includeCapabilityReleased: boolean, index = this.trackingIndex()): PiTaskRecord[] {
    const resolved = new Map<string, PiTaskRecord>()
    const keep = (row: PiTaskRecord): void => {
      if (!this.#releasedRunIds.has(row.runId) ||
        (includeCapabilityReleased && this.#capabilityReleasedRunIds.has(row.runId))) {
        resolved.set(this.trackedKey(row), row)
      }
    }
    for (const task of this.#trackedAtSettle ?? []) {
      const rows = this.resolveTrackedTasks(task, index)
      if (rows.length === 0) {
        // An unresolved top-level or rootless row still owes a result: keep blocking wake and
        // polling instead of dropping it as if its work were gone.
        if (task.parentId === undefined || !index.ownersByRunId.has(task.runId)) keep(task)
        continue
      }
      for (const row of rows) keep(row)
    }
    return [...resolved.values()]
  }

  private pruneTrackedAtSettle(index = this.trackingIndex()): void {
    if (!this.#trackedAtSettle) return
    // Keep unconfirmed attempts in the tracked set: they must not pin the process, but a later
    // snapshot or receipt can revive the same attempt and still need to wake the settled turn.
    // Identity moves mutate the row in place; a launch expands through its tool-call link to
    // every created row, whether consumed or promoted in place, deduped by identity, before
    // missing entries drop.
    this.#trackedAtSettle = this.trackedTasks(true, index)
    if (this.hasLiveTrackedWork(index)) this.startTrackPoll()
    else this.stopTrackPoll()
  }

  private hasLiveTrackedWork(index = this.trackingIndex()): boolean {
    return this.liveTrackedTasks(index).some((task) =>
      !this.#hostRetryRunIds.has(task.runId) && this.trackedTaskLives(task))
  }

  private evaluateWake(index = this.trackingIndex()): void {
    const bindings = this.#bindings
    if (!bindings?.onWake || this.#nativeContinued || this.#trackedAtSettle === undefined) return
    const tracked = this.#trackedAtSettle
    if (tracked.length === 0) return
    const tasks = this.liveTrackedTasks(index)
    if (tasks.length === 0) return
    const terminalStates = ['complete', 'failed', 'stopped', 'rejected']
    const allTerminal = tasks.every((task) => terminalStates.includes(task.state))
    const owners = tasks.map((task) => ({ task, owner: this.deliveryOwner(task, index) }))
    const ownerRows = new Map<string, PiTaskRecord[]>()
    for (const { task, owner } of owners) {
      const rows = ownerRows.get(owner.runId) ?? []
      rows.push(task)
      ownerRows.set(owner.runId, rows)
    }
    // One delivery unit is reported once, after every tracked attempt attributed to it ended.
    const taskIds = [...new Set(owners.map(({ owner }) => owner.runId))]
    // No bridge means no per-run delivery ledger; retain the legacy terminal wake. A bridge
    // may report one batch per run, so a single covering batch is not required.
    if (!this.#bridge) {
      this.#hostRetryRunIds.clear()
      if (!allTerminal || this.#wakeReported) return
      this.#wakeReported = true
      bindings.onWake({ taskIds, reason: 'terminal' })
      return
    }
    const deliveries = this.tasks.snapshot().deliveries
    const chosen = new Map<string, { delivery: PiDeliveryRecord; taskIds: string[] }>()
    const runDeliveries = new Map<string, Set<string>>()
    const undeliveredRuns = new Set<string>()
    for (const { owner } of owners) {
      // Widget rows and older Bridges only carry a runId; they use it as the synthetic attemptId.
      // Match by runId then, and require the exact attempt once the source has one. A nested
      // child shares its root's delivery unit instead of adding a second owner.
      const matches = deliveries.filter((delivery) =>
        delivery.members.some((member) => member.runId === owner.runId &&
          (owner.attemptId === undefined || owner.attemptId === owner.runId || member.attemptId === owner.attemptId)))
      // No evidence yet is not a host decision: a late native/intercom/none frame may still
      // arrive. Wait for this run's ledger instead of sending a queued run that the owner
      // already did, without blocking other runs that already have deliverable evidence.
      if (matches.length === 0) {
        undeliveredRuns.add(owner.runId)
        continue
      }
      const latest = matches.reduce((best, next) =>
        (next.sourceRevision ?? next.revision) >= (best.sourceRevision ?? best.revision) ? next : best)
      const entry = chosen.get(latest.deliveryId)
      if (entry) {
        if (!entry.taskIds.includes(owner.runId)) entry.taskIds.push(owner.runId)
      } else chosen.set(latest.deliveryId, { delivery: latest, taskIds: [owner.runId] })
      const covering = runDeliveries.get(owner.runId) ?? new Set<string>()
      covering.add(latest.deliveryId)
      runDeliveries.set(owner.runId, covering)
    }
    const hostAccepted = (delivery: PiDeliveryRecord): boolean =>
      delivery.phase === 'accepted' && delivery.owner === 'host' && this.#capabilities.hostDelivery === true
    // A run whose covering delivery is terminally owned elsewhere, or whose bridge never
    // negotiated host delivery, will not be host-woken; once terminal it must stop pinning the
    // process. A pending/unknown non-host batch is still reconciling and may become host-owned.
    const releaseRuns = new Set<string>()
    const capabilityReleaseRuns = new Set<string>()
    const hostRetryRuns = new Set<string>()
    const activeRuns = new Set<string>()
    for (const [runId, rows] of ownerRows) {
      if (rows.some((task) => !terminalStates.includes(task.state))) activeRuns.add(runId)
    }
    const releaseIds = (runId: string): string[] => {
      const ids = new Set<string>([runId])
      for (const row of ownerRows.get(runId) ?? []) ids.add(row.runId)
      return [...ids]
    }
    for (const [runId, covering] of runDeliveries) {
      if (undeliveredRuns.has(runId) || this.#wokenRunIds.has(runId)) continue
      const coveringDeliveries = [...covering].flatMap((deliveryId) => {
        const delivery = chosen.get(deliveryId)?.delivery
        return delivery ? [delivery] : []
      })
      const terminalRun = !activeRuns.has(runId)
      const terminalNonHost = coveringDeliveries.some((delivery) =>
        delivery.owner !== 'host' && delivery.phase !== 'pending' && delivery.phase !== 'unknown')
      if (terminalNonHost) {
        if (terminalRun) releaseRuns.add(runId)
      } else if (this.#capabilities.hostDelivery === false) {
        if (terminalRun) capabilityReleaseRuns.add(runId)
      } else if (this.#capabilities.hostDelivery === true &&
        !activeRuns.has(runId) &&
        coveringDeliveries.some((delivery) => delivery.owner === 'host' && delivery.phase === 'failed') &&
        coveringDeliveries.every((delivery) => delivery.phase !== 'pending' && delivery.phase !== 'unknown')) {
        // A failed host batch can still be retried as a new delivery, so keep the run wakeable;
        // until a retry is pending it must not pin the process or keep the resync timer alive.
        hostRetryRuns.add(runId)
      }
    }
    const release = (ownerRuns: Set<string>, capability: boolean): void => {
      for (const runId of ownerRuns) {
        for (const id of releaseIds(runId)) {
          this.#releasedRunIds.add(id)
          this.#wokenRunIds.add(id)
          if (capability) this.#capabilityReleasedRunIds.add(id)
        }
      }
    }
    release(releaseRuns, false)
    release(capabilityReleaseRuns, true)
    const nextHostRetryRunIds = new Set<string>()
    for (const runId of hostRetryRuns) {
      for (const id of releaseIds(runId)) nextHostRetryRunIds.add(id)
    }
    const hostRetryChanged = nextHostRetryRunIds.size !== this.#hostRetryRunIds.size ||
      [...nextHostRetryRunIds].some((runId) => !this.#hostRetryRunIds.has(runId))
    if (!allTerminal) {
      if (hostRetryChanged) this.#hostRetryRunIds = nextHostRetryRunIds
      if (hostRetryChanged || releaseRuns.size > 0 || capabilityReleaseRuns.size > 0) {
        this.pruneTrackedAtSettle(index)
        bindings.onTasks?.(this.backgroundWork())
      }
      return
    }
    // Every latest delivery covering each attempt of a run must be host-accepted before that
    // run can be reported; a pending, failed or native sibling delivery defers only its run.
    const readyRuns = new Set<string>()
    for (const [runId, covering] of runDeliveries) {
      if (undeliveredRuns.has(runId) || this.#wokenRunIds.has(runId)) continue
      if ([...covering].every((deliveryId) => {
        const delivery = chosen.get(deliveryId)?.delivery
        return delivery !== undefined && hostAccepted(delivery)
      })) readyRuns.add(runId)
    }
    for (const { delivery, taskIds } of chosen.values()) {
      if (this.#wokenDeliveries.has(delivery.deliveryId)) continue
      // Host wake is an explicit contract: a host-owned accepted delivery and a negotiated
      // hostDelivery capability. A native/intercom/none receipt is already someone else's turn.
      if (!hostAccepted(delivery)) continue
      // Separate deliveries can cover different attempts of one runId; that run is still
      // reported once, and only the not-yet-woken ready runs in this batch are passed on.
      const pending = taskIds.filter((taskId) => readyRuns.has(taskId) && !this.#wokenRunIds.has(taskId))
      if (pending.length > 0) {
        for (const taskId of pending) this.#wokenRunIds.add(taskId)
        bindings.onWake({ taskIds: pending, reason: 'terminal' })
      }
      if (delivery.members.every((member) => this.#wokenRunIds.has(member.runId))) {
        this.#wokenDeliveries.add(delivery.deliveryId)
      }
    }
    this.#wakeReported = true
    if (hostRetryChanged) this.#hostRetryRunIds = nextHostRetryRunIds
    if (releaseRuns.size > 0 || capabilityReleaseRuns.size > 0 || hostRetryChanged) {
      this.pruneTrackedAtSettle(index)
      bindings.onTasks?.(this.backgroundWork())
    }
  }

  publish(): void {
    const bindings = this.#bindings
    // Before the native session id is known there is no authorized binding to publish under.
    if (!bindings?.onView || !bindings.sessionId) return
    bindings.onView(this.tasks.wire(bindings.sessionId))
  }

  /** Existing per-run card and trace archive; one projection, driven by the same state. */
  /** Force one authoritative task read, then return the projected work. */
  async refreshBackgroundWork(): Promise<BackgroundWork> {
    await this.resync(true)
    return this.backgroundWork()
  }

  backgroundWork(at = this.#now()): BackgroundWork {
    const work = this.projectedWork(at)
    // Once this run returned, its control handle is not a live authority; the host must not
    // advertise a stop it cannot deliver.
    return this.#settled && !this.#retainControl ? { ...work, taskStop: 'unavailable' } : work
  }

  private projectedWork(at: number): BackgroundWork {
    const base = this.tasks.backgroundWork(at, this.#settled ? 'waiting' : 'working')
    // The observer starts with an empty local list, before the owner has answered.
    if (base.tasks.length === 0) {
      base.complete = this.#confirmedEmptyAt !== undefined
      base.lastEventAt = this.#confirmedEmptyAt ?? 0
    }
    const statuses = [...this.#statuses.entries()]
      .sort((left, right) => left[1].revision - right[1].revision)
      .map(([key, value]) => ({ key, text: value.text }))
    const widgets = this.#widgets.entries().map(([key, widget]) => ({
      key, lines: [...widget.lines], placement: widget.placement
    }))
    return statuses.length || widgets.length ? { ...base, ui: { statuses, widgets } } : base
  }

  /** The kept process still owns the child work, so its controls remain deliverable. */
  retainBackgroundControl(): void {
    this.#retainControl = true
  }

  /** Work that still owes a result pins the kept process until the wake is actually delivered. */
  backgroundPinIds(): string[] {
    const index = this.trackingIndex()
    const ids = new Set(this.tasks.activeTasks().map((task) => task.attemptId ?? task.runId))
    for (const task of this.liveTrackedTasks(index)) {
      if (!this.#hostRetryRunIds.has(task.runId) && this.trackedTaskLives(task)) {
        ids.add(task.attemptId ?? task.runId)
      }
    }
    return [...ids]
  }

  /**
   * The accepted wake owns the named runs now; other deferred runs keep polling and pinning
   * until they are woken too. Without ids this clears the whole settle cycle (dispose/continuation).
   */
  clearTrackedWork(taskIds?: readonly string[]): void {
    if (taskIds === undefined) {
      this.#trackedAtSettle = undefined
      this.#releasedRunIds.clear()
      this.#capabilityReleasedRunIds.clear()
      this.#hostRetryRunIds.clear()
      this.stopTrackPoll()
      return
    }
    const index = this.trackingIndex()
    const live = this.liveTrackedTasks(index)
    for (const taskId of taskIds) {
      const ids = new Set<string>([taskId])
      for (const task of live) {
        if (this.deliveryOwner(task, index).runId === taskId) ids.add(task.runId)
      }
      for (const id of ids) {
        this.#releasedRunIds.add(id)
        this.#capabilityReleasedRunIds.delete(id)
        this.#hostRetryRunIds.delete(id)
      }
    }
    this.pruneTrackedAtSettle(index)
  }

  /** A Bridge that advertises native result delivery can continue this session without a host prompt. */
  nativeContinuationExpected(): boolean {
    return Boolean(this.#bridge) && this.#capabilities.resultDelivery === true
  }

  /** A native continuation is using the kept process even though no foreground run owns it. */
  get nativeTurnActive(): boolean {
    return !this.#disposed && this.#nativeContinued
  }

  private startTrackPoll(): void {
    if (this.#trackTimer || this.#disposed || !this.#trackedAtSettle?.length) return
    const timer = setInterval(() => {
      if (!this.#trackedAtSettle?.length) { this.stopTrackPoll(); return }
      void this.resync(true)
    }, 1_000)
    timer.unref?.()
    this.#trackTimer = timer
  }

  private stopTrackPoll(): void {
    if (this.#trackTimer) clearInterval(this.#trackTimer)
    this.#trackTimer = undefined
  }

  /** Session-level projection: a kept process keeps its per-task controls after the run settles. */
  sessionWork(at = this.#now()): BackgroundWork {
    return this.projectedWork(at)
  }

  /** `probeIdle` answers only through a verified bridge; absence is a distinct, visible state. */
  async probeIdle(): Promise<{ status: 'active' | 'idle' | 'unknown' | 'disabled'; detail: string }> {
    if (this.#disposed) return { status: 'unknown', detail: 'observer disposed' }
    if (!this.#bridge) return { status: 'disabled', detail: 'bridge was not loaded' }
    if (this.#bridge.closed) return { status: 'unknown', detail: 'bridge channel closed' }
    const reply = await this.#bridge.request('probeIdle', {})
    if (!reply.ok) return { status: 'unknown', detail: reply.error.code }
    const data = record(reply.data)
    const status = data.status
    if (status === 'active' || status === 'idle' || status === 'unknown' || status === 'disabled') {
      return { status, detail: text(data.detail, 200) }
    }
    return { status: 'unknown', detail: 'bridge returned an unexpected idle state' }
  }

  /** Read-only detail. The handle is re-resolved here; the host re-authorizes before calling. */
  async inspect(runId: string, options: { attemptId?: string; childId?: string; lines?: number } = {}): Promise<{ ok: true; data: unknown } | { ok: false; code: string; message: string }> {
    const task = this.tasks.controlTask('inspect', runId, options)
    if (!task || !task.canInspect) return { ok: false, code: 'unavailable', message: '该任务没有可读详情能力。' }
    if (options.childId !== undefined && task.childId !== options.childId) {
      return { ok: false, code: 'stale', message: '该子节点已被替换，请重新读取任务。' }
    }
    if (!this.#bridge) return { ok: false, code: 'disabled', message: 'Bridge 未启用，详情不可用。' }
    const reply = await this.#bridge.request('inspect', {
      id: task.runId,
      ...(task.childId ? { childId: task.childId } : {}),
      ...(options.lines ? { lines: Math.min(400, Math.max(1, Math.trunc(options.lines))) } : {})
    })
    if (!reply.ok) return { ok: false, code: reply.error.code, message: reply.error.message }
    return { ok: true, data: reply.data }
  }

  /** Stop exactly one confirmed top-level async task. Workflow and child stops are out of scope. */
  async stop(runId: string, options: { attemptId?: string; childId?: string } = {}): Promise<{ status: 'requested' | 'unavailable' | 'rejected' | 'unknown'; message: string }> {
    const task = this.tasks.controlTask('stop', runId, options)
    if (task === null) return { status: 'unavailable', message: '无法区分同一任务的多次尝试，不能单独停止。' }
    if (!task || (options.attemptId !== undefined && options.attemptId !== task.attemptId)) {
      return { status: 'rejected', message: '不是当前会话中可停止的任务。' }
    }
    if (!canStopTask(task)) {
      return { status: 'unavailable', message: '首版只支持停止顶层子 Agent 任务。' }
    }
    if (['complete', 'failed', 'stopped', 'rejected'].includes(task.state)) {
      return { status: 'rejected', message: '任务已经结束。' }
    }
    if (!task.canStop) return { status: 'unavailable', message: '该任务没有提供停止能力。' }
    const bridge = this.#bridge
    if (!bridge) return { status: 'unavailable', message: 'Bridge 未启用，无法停止。' }
    const scoped = this.#capabilities.stopAttempt === true
    if ((bridge.instanceId !== undefined && bridge.instanceId !== this.#bridgeInstance) ||
        (options.childId !== undefined && options.childId !== task.runId) ||
        (scoped && (!this.#capabilities.stop || !this.#bridgeInstance || task.kind !== 'subagent' ||
          task.state !== 'running' || task.evidence !== 'confirmed' || task.attemptId === task.runId))) {
      return { status: 'unavailable', message: '无法确认当前尝试，请刷新任务后重试。' }
    }
    const generation = this.#stopGeneration
    const reply = await bridge.request('stop', { id: task.runId, ...(scoped ? { attemptId: task.attemptId } : {}) }, 8_000)
    if (this.#disposed || this.#bridge !== bridge || generation !== this.#stopGeneration ||
        (!reply.ok && (reply.error.code === 'instance_changed' || reply.error.code === 'gone'))) {
      return { status: 'unknown', message: '会话已变化，无法确认停止请求是否生效。' }
    }
    if (!reply.ok) {
      if (reply.error.code === 'timeout') return { status: 'unknown', message: '停止请求没有在时限内得到答复。' }
      return { status: 'rejected', message: reply.error.message }
    }
    const receipt = record(reply.data)
    if (scoped && ((receipt.runId !== undefined && receipt.runId !== task.runId) ||
        (receipt.attemptId !== undefined && receipt.attemptId !== task.attemptId))) {
      return { status: 'unknown', message: '停止回执与当前尝试不符，无法确认请求是否生效。' }
    }
    // Acceptance is not the task's terminal state; the provider must still report it.
    this.tasks.noteStopRequested(task.runId, task.attemptId, this.#now())
    this.publish()
    return { status: 'requested', message: '已请求停止该任务，等待 Provider 确认终态。' }
  }

  dispose(at = this.#now()): void {
    if (this.#disposed) return
    this.#disposed = true
    // A queued or in-flight read ends honestly instead of leaving a forced refresh waiting.
    for (const finish of [...this.#inFlightReads]) finish(undefined)
    const queued = this.#resyncQueued
    this.#resyncQueued = undefined
    for (const resolve of queued ?? []) resolve()
    this.clearTrackedWork()
    this.tasks.lose(at)
    this.#widgets.clear()
    this.#statuses.clear()
    void this.#bridge?.dispose()
    const bindings = this.#bindings
    if (bindings?.onView && bindings.sessionId) bindings.onView(this.tasks.wire(bindings.sessionId))
    // A terminated process cannot report again: the run keeps the honest last projection.
    bindings?.onTasks?.(this.backgroundWork(at))
  }

  /** Recorded native continuation: evidence that the extension resumed the parent, not a new turn. */
  get nativeContinuationAt(): number | undefined {
    return this.#continuationAt
  }
}
