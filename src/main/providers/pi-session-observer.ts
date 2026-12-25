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
import { PiBridgeChannel, type PiBridgeCapabilities, NO_PI_BRIDGE_CAPABILITIES } from './pi-bridge'
import {
  PiTaskState, parseAsyncSnapshot, boundedToolProgress, PI_TASK_TERMINAL_STATES,
  type PiDeliveryOwner, type PiDeliveryPhase, type PiDeliveryRecord, type PiTaskKind,
  type PiTaskRecord, type PiTaskRunState, type PiTaskWire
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

function kindOf(value: unknown): PiTaskKind {
  if (value === 'workflow') return 'workflow'
  if (value === 'step') return 'step'
  return 'subagent'
}

function normalizeDeliveryFrame(raw: unknown, sessionId: string): PiDeliveryRecord | undefined {
  const value = record(raw)
  if (value.sessionId !== undefined && text(value.sessionId, 256) !== sessionId) return undefined
  const deliveryId = text(value.deliveryId, 256)
  if (!deliveryId) return undefined
  const members = Array.isArray(value.members)
    ? value.members.slice(0, 64).map((member) => {
        const row = record(member)
        const runId = text(row.runId, 256)
        const attemptId = text(row.attemptId, 256)
        return runId && attemptId ? { runId, attemptId } : undefined
      }).filter((member): member is { runId: string; attemptId: string } => Boolean(member))
    : []
  if (members.length === 0) return undefined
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

export class PiSessionObserver {
  readonly tasks = new PiTaskState()
  #bridge: PiBridgeChannel | undefined
  #capabilities: PiBridgeCapabilities = NO_PI_BRIDGE_CAPABILITIES
  #bindings: PiSessionBindings | undefined
  #settled = false
  #retainControl = false
  #trackedAtSettle: string[] | undefined
  #trackTimer: ReturnType<typeof setInterval> | undefined
  #resyncInFlight = false
  #wakeReported = false
  #wokenDeliveries = new Set<string>()
  #nativeContinued = false
  #continuationAt: number | undefined
  #statuses = new Map<string, { text: string; revision: number }>()
  #widgets = new TextWidgetBoard()
  #statusRevision = 0
  #lastSnapshotRequest = 0
  #disposed = false
  #now: () => number

  constructor(options: { now?: () => number } = {}) {
    this.#now = options.now ?? Date.now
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
    this.#bindings = bindings
    this.#bridge?.bindSession(bindings.sessionId || undefined)
    this.publish()
    bindings.onTasks?.(this.backgroundWork())
    if (this.#capabilities.snapshot) void this.resync(true)
  }

  /** Attach the bridge channel once per process. A later reload replaces it by instance id. */
  attachBridge(channel: PiBridgeChannel): void {
    this.#bridge = channel
    channel.handoff({
      onInstance: (_instanceId, capabilities) => {
        this.#capabilities = capabilities
        this.publish()
        if (capabilities.snapshot) void this.resync(true)
      },
      onGap: () => { void this.resync() },
      onFrame: (frame) => {
        if (this.#disposed) return
        const at = this.#now()
        if (frame.type === 'task') {
          const raw = record(frame.task)
          const runId = text(raw.runId ?? raw.id, 256)
          const state = taskEventState(frame.event, raw)
          if (!runId || !state) return
          this.tasks.applyTaskEvent({
            type: frame.event === 'started' ? 'started' : frame.event === 'terminal' ? 'terminal' : 'complete',
            runId, state, kind: kindOf(raw.kind), label: text(raw.label, 160), at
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

  private applyBridgeData(data: Record<string, unknown>, sessionId: string, requestedAt: number): Array<Record<string, unknown>> {
    const tasks = Array.isArray(data.tasks) ? data.tasks : []
    const generatedAt = Math.max(requestedAt, this.#now())
    const parsed = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1,
      generatedAt,
      runs: tasks.map((task) => {
        const row = record(task)
        return {
          id: row.runId, attemptId: row.attemptId, kind: row.kind, label: row.label, state: row.state,
          ...(row.childId ? { childId: row.childId } : {}), ...(row.parentId ? { parentId: row.parentId } : {})
        }
      })
    })
    if (!parsed) return tasks as Array<Record<string, unknown>>
    this.tasks.applySnapshot(parsed, generatedAt, {
      source: 'bridge',
      complete: data.complete === true,
      bridgeRevision: typeof data.revision === 'number' ? data.revision : undefined,
      runId: this.#bindings?.runId,
      omissionCutoffAt: requestedAt
    })
    this.tasks.applyCapabilities(tasks as never)
    for (const raw of Array.isArray(data.deliveries) ? data.deliveries : []) {
      const delivery = normalizeDeliveryFrame(raw, sessionId)
      if (delivery) this.tasks.applyDelivery(delivery)
    }
    return tasks as Array<Record<string, unknown>>
  }

  /** The Bridge snapshot is the authoritative read once a capability exists; failures stay unknown. */
  private async resync(force = false): Promise<void> {
    if (this.#resyncInFlight) return
    if (!this.#bridge || !this.#bindings) return
    if (!force && this.#now() - this.#lastSnapshotRequest < 1_000) return
    this.#resyncInFlight = true
    try {
    const requestedAt = this.#now()
    this.#lastSnapshotRequest = requestedAt
    const reply = await this.#bridge.request('readTasks', {})
    if (!reply.ok || this.#disposed) return
    const data = record(reply.data)
    const sessionId = this.#bindings?.sessionId
    if (data.sessionId !== sessionId) return
    const tracked = this.tasks.snapshot().tasks.filter((task) =>
      task.kind !== 'command' && task.state !== 'unknown' && !PI_TASK_TERMINAL_STATES.has(task.state as PiTaskRunState) && task.evidence !== 'lost')
    const full = this.applyBridgeData(data, sessionId, requestedAt)
    const present = new Set(full.map((task) => task.runId))
    const missing = tracked
      .filter((task) => !present.has(task.runId))
      .slice(0, MAX_ID_RECOVERY)
    for (const task of missing) {
      const singleRequestedAt = this.#now()
      const single = await this.#bridge.request('readTasks', { id: task.runId })
      if (!single.ok || this.#disposed) continue
      const row = record(single.data)
      if (row.sessionId !== sessionId) continue
      this.applyBridgeData(row, sessionId, singleRequestedAt)
    }
    this.afterChange()
    } catch {
      // A failed snapshot read stays an evidence gap; the next poll may succeed.
    } finally {
      this.#resyncInFlight = false
    }
  }

  /**
   * One decode of a frame. `private` means the run's generic handler, native recorder and user
   * log must not see it; the evidence has already been consumed here.
   */
  observe(event: Record<string, unknown>, foreground = false): PiObserveVerdict {
    if (this.#disposed) return 'private'
    const at = this.#now()
    if (this.#bridge?.accept(event)) return 'private'
    if (this.tasks.observeCommand(event, this.#bindings?.runId, at)) {
      this.afterChange()
      return 'public'
    }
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
      this.#trackedAtSettle = this.tasks.activeTasks().filter((task) => task.kind !== 'command').map((task) => task.runId).sort()
      this.#wakeReported = false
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
    if (this.tasks.applySnapshot(snapshot, at, { source: 'widget', runId: this.#bindings?.runId })) {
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
    this.pruneTrackedAtSettle()
    this.evaluateWake()
  }

  private trackedTaskLives(task: PiTaskRecord): boolean {
    return PI_TASK_TERMINAL_STATES.has(task.state as PiTaskRunState) || this.tasks.isActive(task)
  }

  /** Unconfirmed or lost tasks no longer owe a result and must not keep polling or wake blocked. */
  private promotedTask(runId: string): PiTaskRecord | undefined {
    if (!runId.startsWith('tool:')) return undefined
    const toolCallId = runId.slice('tool:'.length)
    return this.tasks.snapshot().tasks.find((task) => task.toolCallId === toolCallId && task.runId !== runId)
  }

  private pruneTrackedAtSettle(): void {
    if (!this.#trackedAtSettle) return
    // Keep unconfirmed tasks in the tracked set: they must not pin the process, but a later
    // snapshot or receipt can revive the same run and still need to wake the settled turn.
    // A provisional launch replaced by its real async id is remapped before dropping missing ids.
    this.#trackedAtSettle = [...new Set(this.#trackedAtSettle
      .map((runId) => {
        if (this.tasks.task(runId)) return runId
        const promoted = this.promotedTask(runId)
        return promoted?.runId ?? runId
      })
      .filter((runId) => this.tasks.task(runId) !== undefined))]
    if (this.hasLiveTrackedWork()) this.startTrackPoll()
    else this.stopTrackPoll()
  }

  private hasLiveTrackedWork(): boolean {
    return (this.#trackedAtSettle ?? []).some((runId) => {
      const task = this.tasks.task(runId)
      return task !== undefined && this.trackedTaskLives(task)
    })
  }

  private evaluateWake(): void {
    const bindings = this.#bindings
    if (!bindings?.onWake || this.#nativeContinued || this.#trackedAtSettle === undefined) return
    const tracked = this.#trackedAtSettle
    if (tracked.length === 0) return
    const tasks = tracked.map((runId) => this.tasks.task(runId)).filter((task): task is NonNullable<typeof task> => Boolean(task))
    if (tasks.length !== tracked.length) return
    if (!tasks.every((task) => ['complete', 'failed', 'stopped', 'rejected'].includes(task.state))) return
    // No bridge means no per-run delivery ledger; retain the legacy terminal wake. A bridge
    // may report one batch per run, so a single covering batch is not required.
    if (!this.#bridge) {
      if (this.#wakeReported) return
      this.#wakeReported = true
      bindings.onWake({ taskIds: tracked, reason: 'terminal' })
      return
    }
    const deliveries = this.tasks.snapshot().deliveries
    const chosen = new Map<string, { delivery: PiDeliveryRecord; taskIds: string[] }>()
    for (const task of tasks) {
      // Widget rows and older Bridges only carry a runId; they use it as the synthetic attemptId.
      // Match by runId then, and require the exact attempt once the source has one.
      const matches = deliveries.filter((delivery) =>
        delivery.members.some((member) => member.runId === task.runId &&
          (task.attemptId === task.runId || member.attemptId === task.attemptId)))
      // No evidence yet is not a host decision: a late native/intercom/none frame may still
      // arrive. Wait for the ledger instead of sending a queued run that the owner already did.
      if (matches.length === 0) return
      const latest = matches.reduce((best, next) =>
        (next.sourceRevision ?? next.revision) >= (best.sourceRevision ?? best.revision) ? next : best)
      const entry = chosen.get(latest.deliveryId)
      if (entry) entry.taskIds.push(task.runId)
      else chosen.set(latest.deliveryId, { delivery: latest, taskIds: [task.runId] })
    }
    for (const { delivery, taskIds } of chosen.values()) {
      if (this.#wokenDeliveries.has(delivery.deliveryId)) continue
      // Host wake is an explicit contract: a host-owned accepted delivery and a negotiated
      // hostDelivery capability. A native/intercom/none receipt is already someone else's turn.
      if (delivery.phase !== 'accepted' || delivery.owner !== 'host' || this.#capabilities.hostDelivery !== true) continue
      this.#wokenDeliveries.add(delivery.deliveryId)
      bindings.onWake({ taskIds, reason: 'terminal' })
    }
    this.#wakeReported = true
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
    const ids = new Set(this.tasks.activeTasks().map((task) => task.attemptId ?? task.runId))
    for (const runId of this.#trackedAtSettle ?? []) {
      const task = this.tasks.task(runId)
      if (task && this.trackedTaskLives(task)) ids.add(task.attemptId ?? task.runId)
    }
    return [...ids]
  }

  /** The accepted wake owns the result now; it is safe to let idle policy release the process. */
  clearTrackedWork(): void {
    this.#trackedAtSettle = undefined
    this.stopTrackPoll()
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
    const task = this.tasks.task(runId, options.attemptId)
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
  async stop(runId: string, options: { attemptId?: string } = {}): Promise<{ status: 'requested' | 'unavailable' | 'rejected' | 'unknown'; message: string }> {
    const task = this.tasks.task(runId, options.attemptId)
    if (!task) return { status: 'rejected', message: '不是当前会话中可停止的任务。' }
    if (task.parentId || task.kind === 'workflow' || task.kind === 'step' || task.childId !== undefined) {
      return { status: 'unavailable', message: '首版只支持停止顶层子 Agent 任务。' }
    }
    if (['complete', 'failed', 'stopped', 'rejected'].includes(task.state)) {
      return { status: 'rejected', message: '任务已经结束。' }
    }
    if (!task.canStop) return { status: 'unavailable', message: '该任务没有提供停止能力。' }
    if (!this.#bridge) return { status: 'unavailable', message: 'Bridge 未启用，无法停止。' }
    const reply = await this.#bridge.request('stop', { id: task.runId }, 8_000)
    if (!reply.ok) {
      return reply.error.code === 'timeout'
        ? { status: 'unknown', message: '停止请求没有在时限内得到答复。' }
        : { status: 'rejected', message: reply.error.message }
    }
    // Acceptance is not the task's terminal state; the provider must still report it.
    this.tasks.noteStopRequested(task.runId, task.attemptId)
    this.publish()
    return { status: 'requested', message: '已请求停止该任务，等待 Provider 确认终态。' }
  }

  dispose(at = this.#now()): void {
    if (this.#disposed) return
    this.#disposed = true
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
