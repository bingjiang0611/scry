import type { EventSink } from '../host-runtime/orchestration/event-sink'
import { stopRunWithSink } from '../host-runtime/orchestration/authority-commands'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import type { AgentCommandIdentity } from '../host-runtime/orchestration/types'
import type { AgentCallerIdentity } from '../shared/session-messaging'
import type {
  DelegationReadResult,
  DelegationWaitAndReadResult,
  DelegationWaitResult
} from '../shared/session-delegation-delivery'
import { submitAgentWake } from './agent-wake'
import { deliveryGateReads } from '../host-runtime/orchestration/session-messaging-gate'
import { grantExplicitlyRevoked } from '../host-runtime/orchestration/event-sink-queries'
import { workspaceKeyForCwd } from './workspace-key'
import {
  buildWakePrompt,
  buildWakeRecords,
  cancelReasonForRemoved,
  cancelWakeRun,
  claimReceipt,
  computeWakeCoverage,
  directTasks,
  editWakeRun,
  inspectTask,
  isDelegationWakeRow,
  isDirectTaskRow,
  isTerminalRunLifecycle as isTerminal,
  isWakeRunCancellable,
  MAX_WAKE_REFS,
  nextCommandAttempt,
  noticeReceipt,
  parseRefKey,
  readWakeRoute,
  refDetailForBlocker,
  refDetailForResult,
  refDetailForSnapshot,
  resultRefKey,
  runRowById,
  wakeCancelReason,
  wakeGeneration,
  wakeRecordStarted,
  workSubtree,
  writeClaimReceipt,
  writeNoticeReceipt,
  type DelegationRunRow,
  type RefDetail,
  type TaskSnapshot,
  type WakeRecord
} from './session-delegation-model'

export * from './session-delegation-model'

export interface SyncDelegationOptions {
  parentRunId?: string
  pump?: () => void
  now?: number
}

export interface DelegationWaiterReservation {
  readonly taskId: string
  readonly parentRunId: string
  readonly callerRunId: string
}

interface WaiterEntry extends DelegationWaiterReservation {
  kind: 'wait' | 'reserved'
}

const waitersBySink = new WeakMap<EventSink, Map<string, Set<WaiterEntry>>>()
// A wake baseline is process-local (the trust gate drops delegation baselines on restart), so a
// ref whose baseline cannot be proven is withheld for this process instead of being marked
// consumed. Withheld refs stay pending and are neither dispatched nor rebuilt into later wakes.
const withheldRefsBySink = new WeakMap<EventSink, Set<string>>()

function isWithheldRef(sink: EventSink, key: string): boolean {
  return withheldRefsBySink.get(sink)?.has(key) === true
}

function withholdRefs(sink: EventSink, keys: readonly string[]): void {
  if (keys.length === 0) return
  let withheld = withheldRefsBySink.get(sink)
  if (!withheld) {
    withheld = new Set<string>()
    withheldRefsBySink.set(sink, withheld)
  }
  for (const key of keys) withheld.add(key)
}

function clearWithheldRef(sink: EventSink, key: string): void {
  withheldRefsBySink.get(sink)?.delete(key)
}

function waiterSets(sink: EventSink): Map<string, Set<WaiterEntry>> {
  let map = waitersBySink.get(sink)
  if (!map) {
    map = new Map<string, Set<WaiterEntry>>()
    waitersBySink.set(sink, map)
  }
  return map
}

function addWaiter(sink: EventSink, taskId: string, parentRunId: string, callerRunId: string, kind: WaiterEntry['kind']): WaiterEntry {
  const entry: WaiterEntry = { taskId, parentRunId, callerRunId, kind }
  const sets = waiterSets(sink)
  let set = sets.get(taskId)
  if (!set) {
    set = new Set<WaiterEntry>()
    sets.set(taskId, set)
  }
  set.add(entry)
  return entry
}

function releaseWaiterEntry(sink: EventSink, entry: WaiterEntry): void {
  const sets = waiterSets(sink)
  const set = sets.get(entry.taskId)
  if (!set) return
  set.delete(entry)
  if (set.size === 0) sets.delete(entry.taskId)
}

function releaseWaitersForTask(sink: EventSink, taskId: string): void {
  waiterSets(sink).delete(taskId)
}

function registerWaiter(sink: EventSink, taskId: string, parentRunId: string, callerRunId: string): WaiterEntry {
  return addWaiter(sink, taskId, parentRunId, callerRunId, 'wait')
}

/**
 * Reserves an explicit waiter before the first dispatch effect runs, so a provider that settles
 * synchronously during that dispatch cannot queue an asynchronous wake for a caller that is about
 * to receive the result directly. The returned reservation releases only this caller's entry.
 */
export function reserveDelegationWaiter(sink: EventSink, taskId: string, parentRunId: string, callerRunId: string): DelegationWaiterReservation {
  return addWaiter(sink, taskId, parentRunId, callerRunId, 'reserved')
}

/**
 * Releases one reservation. Pass the handle returned by `reserveDelegationWaiter` so a concurrent
 * waiter for the same task keeps its own reservation; a bare `taskId` releases one reservation.
 */
export function releaseDelegationWaiter(sink: EventSink, target: string | DelegationWaiterReservation): void {
  const sets = waiterSets(sink)
  if (typeof target !== 'string') {
    const set = sets.get(target.taskId)
    if (!set) return
    const entry = [...set].find((candidate) => candidate === target)
    if (!entry || entry.kind !== 'reserved') return
    set.delete(entry)
    if (set.size === 0) sets.delete(target.taskId)
    return
  }
  const set = sets.get(target)
  if (!set) return
  for (const entry of [...set]) {
    if (entry.kind !== 'reserved') continue
    set.delete(entry)
    break
  }
  if (set.size === 0) sets.delete(target)
}

export function hasActiveDelegationWaiter(sink: EventSink, taskId: string): boolean {
  return (waiterSets(sink).get(taskId)?.size ?? 0) > 0
}

export function releaseDelegationWaitersForRun(sink: EventSink, runId: string): void {
  const sets = waiterSets(sink)
  for (const [taskId, set] of sets) {
    for (const entry of [...set]) {
      if (entry.callerRunId === runId) set.delete(entry)
    }
    if (set.size === 0) sets.delete(taskId)
  }
}

function callerRunFor(sink: EventSink, caller: AgentCallerIdentity): DelegationRunRow | undefined {
  const session = sink.getSession(caller.sessionKey)
  const active = session?.activeRunId ? runRowById(sink, session.activeRunId) : undefined
  if (active && active.session_key === caller.sessionKey &&
      (active.run_id === caller.runId || sink.getRun(active.run_id)?.appRunId === caller.runId)) {
    return !isTerminal(active.lifecycle) && active.stop_state !== 'requested' ? active : undefined
  }
  const direct = runRowById(sink, caller.runId)
  if (!direct || direct.session_key !== caller.sessionKey ||
      isTerminal(direct.lifecycle) || direct.stop_state === 'requested') return undefined
  // An App run id is an external alias bound to one run; it must never resolve as another run's
  // internal id once the session's active run no longer owns it (including after stop, settle or retry).
  if (sink.listSessionRunsAfter(caller.sessionKey, 0).some((row) => row.appRunId === caller.runId)) return undefined
  return direct
}

function resolveTaskForCaller(
  sink: EventSink,
  caller: AgentCallerIdentity,
  taskId: string
): { ok: true; callerRun: DelegationRunRow; task: DelegationRunRow } | { ok: false; code: 'session_not_found' | 'target_not_allowed'; message: string } {
  const callerRun = callerRunFor(sink, caller)
  if (!callerRun) return { ok: false, code: 'target_not_allowed', message: '无法确认发起运行' }
  const supplied = runRowById(sink, taskId)
  if (!supplied) return { ok: false, code: 'session_not_found', message: '任务不存在' }
  const wakeParent = isDelegationWakeRow(callerRun) ? callerRun.parent_run_id : null
  const parentId = supplied.parent_run_id
  if (!parentId) return { ok: false, code: 'target_not_allowed', message: '任务不属于这次调用发起的委派' }
  const parent = runRowById(sink, parentId)
  const parentOwnedByCaller = parent !== undefined && parent.session_key !== null &&
    parent.session_key.length > 0 && parent.session_key === caller.sessionKey &&
    (parentId === callerRun.run_id || (wakeParent !== null && parentId === wakeParent))
  if (!parentOwnedByCaller || !isDirectTaskRow(supplied, parentId)) {
    return { ok: false, code: 'target_not_allowed', message: '任务不属于这次调用发起的委派' }
  }
  return { ok: true, callerRun, task: supplied }
}

function taskRowsForParent(sink: EventSink, parentRunId: string): DelegationRunRow[] {
  return directTasks(sink, parentRunId)
}

function parentArchived(sink: EventSink, parentRunId: string): boolean {
  const parent = runRowById(sink, parentRunId)
  if (!parent?.session_key) return false
  const session = sink.getSession(parent.session_key)
  return Boolean(session && session.archivedAt !== null)
}

function parentClosed(sink: EventSink, parentRunId: string): boolean {
  const parent = runRowById(sink, parentRunId)
  if (!parent) return true
  if (parent.stop_state === 'requested') return true
  if (parent.lifecycle === 'cancelled' || parent.lifecycle === 'interrupted' || parent.lifecycle === 'rolled_back') return true
  if (!parent.session_key) return true
  const session = sink.getSession(parent.session_key)
  if (!session) return true
  if (parent.grant_id) {
    const grant = deliveryGateReads(sink.handle).getGrant(parent.grant_id)
    if (!grant || grantExplicitlyRevoked(grant)) return true
  }
  return false
}

function snapshotsForParent(
  sink: EventSink,
  parentRunId: string,
  opts: { now?: number; includeText?: boolean; maxChars?: number } = {}
): Map<string, TaskSnapshot> {
  const map = new Map<string, TaskSnapshot>()
  for (const row of taskRowsForParent(sink, parentRunId)) {
    map.set(row.run_id, inspectTask(sink, row, { ...opts, coverage: undefined }))
  }
  return map
}

const WAKE_SUMMARY_CHARS = 160

function validDetailForKey(sink: EventSink, key: string, snapshots: Map<string, TaskSnapshot>): RefDetail | undefined {
  const parsed = parseRefKey(key)
  if (!parsed) return undefined
  if (claimReceipt(sink, key) || noticeReceipt(sink, key) || isWithheldRef(sink, key)) return undefined
  const snapshot = snapshots.get(parsed.taskId)
  if (!snapshot) return undefined
  if (snapshot.view.status === 'revoked' || snapshot.view.status === 'taken_over' || snapshot.view.status === 'stopped') {
    return undefined
  }
  return refDetailForSnapshot(snapshot, key)
}

// The result ref is tied to the original terminal event. Later background
// evidence can change its status without changing the identity of the task.
function resultPromptChanged(sink: EventSink, runId: string, details: readonly RefDetail[]): boolean {
  if (!details.some(detail => detail.kind === 'result')) return false
  const run = sink.getRun(runId)
  const route = run && readWakeRoute(sink, run)
  return Boolean(route && run?.delegationRefs &&
    canonicalJson(route.delegationRefs) === canonicalJson(run.delegationRefs) &&
    route.prompt !== buildWakePrompt(details))
}

function queuedWakeDetails(sink: EventSink, records: WakeRecord[], snapshots: Map<string, TaskSnapshot>, now: number): void {
  for (const record of records) {
    if (record.lifecycle !== 'queued' || record.stopState === 'requested') continue
    if (record.refs.length === 0) continue
    const details = record.refs
      .map((key) => validDetailForKey(sink, key, snapshots))
      .filter((detail): detail is RefDetail => Boolean(detail))
    if (details.length === record.refs.length) {
      if (resultPromptChanged(sink, record.runId, details)) editWakeRun(sink, record.runId, details, now)
      continue
    }
    if (details.length === 0) {
      const claimKeys = new Set(record.refs.filter((key) => claimReceipt(sink, key)))
      const reason = cancelReasonForRemoved(sink, false, record.refs, snapshots, claimKeys)
      cancelWakeRun(sink, record.runId, reason, now)
      continue
    }
    if (editWakeRun(sink, record.runId, details, now)) continue
    const kept = new Set(details.map((detail) => detail.key))
    const removed = record.refs.filter((key) => !kept.has(key))
    const claimKeys = new Set(removed.filter((key) => claimReceipt(sink, key)))
    const reason = cancelReasonForRemoved(sink, false, removed, snapshots, claimKeys, true)
    cancelWakeRun(sink, record.runId, reason, now)
  }
  for (const record of records) {
    if (record.lifecycle !== 'recorded' || record.stopState === 'requested') continue
    if (record.refs.length === 0) continue
    const valid = record.refs.some((key) => validDetailForKey(sink, key, snapshots))
    if (valid) continue
    const claimKeys = new Set(record.refs.filter((key) => claimReceipt(sink, key)))
    const reason = cancelReasonForRemoved(sink, false, record.refs, snapshots, claimKeys)
    cancelWakeRun(sink, record.runId, reason, now)
  }
}

function pendingRefs(
  sink: EventSink,
  snapshots: Map<string, TaskSnapshot>,
  coverage: ReturnType<typeof computeWakeCoverage>,
  activeWaiter: (taskId: string) => boolean
): RefDetail[] {
  const pending: RefDetail[] = []
  const consumedOrWithheld = (key: string): boolean =>
    claimReceipt(sink, key) || noticeReceipt(sink, key) || isWithheldRef(sink, key)
  for (const snapshot of snapshots.values()) {
    const status = snapshot.view.status
    if (status === 'revoked' || status === 'taken_over' || status === 'stopped') continue
    if (status === 'blocked' || status === 'waiting') {
      if (activeWaiter(snapshot.row.run_id)) continue
      if (status === 'blocked') {
        for (const blocker of snapshot.blockers) {
          if (coverage.covered.has(blocker.key)) continue
          if (consumedOrWithheld(blocker.key)) continue
          pending.push(refDetailForBlocker(snapshot, blocker))
        }
      }
      // A settled own run stays blocked while a descendant awaits an answer, or waiting while
      // background/descendant work is active. Its result is progress, not a final consumable result;
      // the terminal result wake waits until the whole task is terminal.
      continue
    }
    if (status !== 'completed' && status !== 'failed' && status !== 'unknown') continue
    if (!snapshot.result || !snapshot.resultKey) continue
    const key = snapshot.resultKey
    if (coverage.covered.has(key) || consumedOrWithheld(key)) continue
    if (activeWaiter(snapshot.row.run_id)) continue
    const detail = refDetailForResult(snapshot)
    if (detail) pending.push(detail)
  }
  return pending
}

function mergeIntoQueuedWake(
  sink: EventSink,
  records: WakeRecord[],
  snapshots: Map<string, TaskSnapshot>,
  pending: RefDetail[],
  now: number
): boolean {
  const queued = records.filter((record) => {
    const row = runRowById(sink, record.runId)
    return row?.lifecycle === 'queued' && row.stop_state !== 'requested'
  })
  if (queued.length === 0) return false
  const target = queued[queued.length - 1]!
  const fresh = buildWakeRecordsForSingle(sink, target.runId)
  const existingKeys = fresh.refs
  const existingDetails: RefDetail[] = []
  for (const key of existingKeys) {
    const detail = validDetailForKey(sink, key, snapshots)
    if (detail) existingDetails.push(detail)
  }
  const additions: RefDetail[] = []
  const seen = new Set(existingDetails.map((detail) => detail.key))
  for (const detail of pending) {
    if (seen.has(detail.key)) continue
    const sameTaskResult = detail.kind === 'result' && existingDetails.some((existing) => {
      const parsed = parseRefKey(existing.key)
      return existing.kind === 'result' && parsed?.taskId === detail.taskId
    })
    if (sameTaskResult) {
      const index = existingDetails.findIndex((existing) => parseRefKey(existing.key)?.taskId === detail.taskId)
      if (index >= 0) existingDetails.splice(index, 1)
    }
    additions.push(detail)
    seen.add(detail.key)
  }
  if (additions.length === 0) return false
  const merged = [...existingDetails, ...additions].slice(0, MAX_WAKE_REFS)
  if (merged.length === existingDetails.length && merged.every((detail, index) => existingDetails[index]?.key === detail.key)) {
    return false
  }
  return editWakeRun(sink, target.runId, merged, now)
}

function buildWakeRecordsForSingle(sink: EventSink, wakeRunId: string): WakeRecord {
  const row = runRowById(sink, wakeRunId)
  if (!row) return { runId: wakeRunId, lifecycle: 'cancelled', stopState: null, intentSeq: 0, commandId: '', refs: [], cancelReason: null, prompt: null }
  const records = buildWakeRecords(sink, row.parent_run_id ?? '')
  return records.find((record) => record.runId === wakeRunId) ?? {
    runId: wakeRunId, lifecycle: row.lifecycle, stopState: row.stop_state, intentSeq: row.intent_seq,
    commandId: row.intent_command_id ?? '', refs: [], cancelReason: null, prompt: null
  }
}

function mergeIntoRecordedWake(
  sink: EventSink,
  records: readonly WakeRecord[],
  snapshots: Map<string, TaskSnapshot>,
  pending: readonly RefDetail[],
  parent: DelegationRunRow,
  now: number
): boolean {
  const recorded = records.filter((record) => {
    const row = runRowById(sink, record.runId)
    return row?.lifecycle === 'recorded' && row.stop_state !== 'requested' && record.refs.length > 0
  })
  if (recorded.length === 0) return false
  const target = recorded[recorded.length - 1]!
  const fresh = buildWakeRecordsForSingle(sink, target.runId)
  const existingKeys = fresh.refs
  const existingDetails = existingKeys
    .map((key) => validDetailForKey(sink, key, snapshots))
    .filter((detail): detail is RefDetail => Boolean(detail))
  const seen = new Set(existingDetails.map((detail) => detail.key))
  const additions: RefDetail[] = []
  for (const detail of pending) {
    if (seen.has(detail.key)) continue
    seen.add(detail.key)
    additions.push(detail)
  }
  const combined = [...existingDetails, ...additions].slice(0, MAX_WAKE_REFS)
  // A full wake already carrying the same refs cannot absorb another one; leave it alone so it
  // can dispatch instead of being cancelled and re-submitted identically on every sync. Partial
  // invalidation still differs from `existingKeys` and replaces the wake with its valid refs.
  if (combined.length === 0) return false
  const unchanged = combined.length === existingKeys.length &&
    combined.every((detail, index) => existingKeys[index] === detail.key)
  if (unchanged && !resultPromptChanged(sink, target.runId, combined)) return false
  const parentRunId = parent.run_id
  if (!cancelWakeRun(sink, target.runId, 'delegation_wake_merged', now)) return false
  const generation = records.reduce((max, record) => Math.max(max, wakeGeneration(record.commandId, parentRunId)), 0) + 1
  const wakeKey = `delegation:${parentRunId}:${generation}`
  const prompt = buildWakePrompt(combined)
  const result = submitAgentWake(sink, {
    taskId: wakeKey,
    wakeKey,
    parentRunId,
    delegationRefs: combined.map((detail) => detail.key),
    sessionKey: parent.session_key ?? '',
    provider: parent.provider ?? 'unknown',
    profile: parent.profile,
    cwd: parent.cwd ?? '',
    prompt,
    promptPreview: prompt.slice(0, 200)
  }, now)
  return result.status === 'recorded' || result.status === 'duplicate'
}

export function syncDelegationDeliveriesForParent(
  sink: EventSink,
  parentRunId: string,
  opts: { pump?: () => void; now?: number } = {}
): void {
  if (sink.isWriteIndeterminate?.()) return
  const now = opts.now ?? Date.now()
  const parent = runRowById(sink, parentRunId)
  if (!parent || !parent.session_key) return
  // A terminal parent cannot keep a wait open; release it so an unread result is not suppressed
  // forever if the run ended without reading it.
  if (isTerminal(parent.lifecycle)) releaseDelegationWaitersForRun(sink, parentRunId)
  if (parentClosed(sink, parentRunId)) {
    for (const record of buildWakeRecords(sink, parentRunId)) {
      if (isWakeRunCancellable(runRowById(sink, record.runId))) {
        cancelWakeRun(sink, record.runId, 'delegation_revoked', now)
      }
    }
    opts.pump?.()
    return
  }
  if (parentArchived(sink, parentRunId)) {
    for (const record of buildWakeRecords(sink, parentRunId)) {
      if (isWakeRunCancellable(runRowById(sink, record.runId))) {
        cancelWakeRun(sink, record.runId, 'delegation_wake_merged', now)
      }
    }
    opts.pump?.()
    return
  }
  let records = buildWakeRecords(sink, parentRunId)
  const snapshots = snapshotsForParent(sink, parentRunId, { now, includeText: true, maxChars: WAKE_SUMMARY_CHARS })
  queuedWakeDetails(sink, records, snapshots, now)
  records = buildWakeRecords(sink, parentRunId)
  const activeWaiter = (taskId: string): boolean => hasActiveDelegationWaiter(sink, taskId)
  let coverage = computeWakeCoverage(sink, records)
  let pending = pendingRefs(sink, snapshots, coverage, activeWaiter)
  if (mergeIntoQueuedWake(sink, records, snapshots, pending, now)) {
    opts.pump?.()
    return
  }
  if (mergeIntoRecordedWake(sink, records, snapshots, pending, parent, now)) {
    opts.pump?.()
    return
  }
  // A failed replacement submit follows a successful cancel of the recorded wake it replaced.
  // Re-read coverage so that wake's still-valid refs are part of the wake created below, not
  // left pending until some unrelated later sync.
  records = buildWakeRecords(sink, parentRunId)
  coverage = computeWakeCoverage(sink, records)
  pending = pendingRefs(sink, snapshots, coverage, activeWaiter)
  const activeQueued = records.some((record) => {
    const row = runRowById(sink, record.runId)
    return row?.lifecycle === 'queued' && row.stop_state !== 'requested'
  })
  const activeFrozen = records.some((record) => {
    const row = runRowById(sink, record.runId)
    return row && !isTerminal(row.lifecycle) && row.stop_state !== 'requested' &&
      row.lifecycle !== 'queued' && row.lifecycle !== 'recorded'
  })
  const activeRecorded = records.some((record) => {
    const row = runRowById(sink, record.runId)
    return row?.lifecycle === 'recorded' && row.stop_state !== 'requested'
  })
  if (activeQueued || activeFrozen || activeRecorded) return
  const ready = pending.filter((detail) => !claimReceipt(sink, detail.key)).slice(0, MAX_WAKE_REFS)
  if (ready.length === 0) return
  const generation = records.reduce((max, record) => Math.max(max, wakeGeneration(record.commandId, parentRunId)), 0) + 1
  const wakeKey = `delegation:${parentRunId}:${generation}`
  const prompt = buildWakePrompt(ready)
  const result = submitAgentWake(sink, {
    taskId: wakeKey,
    wakeKey,
    parentRunId,
    delegationRefs: ready.map((detail) => detail.key),
    sessionKey: parent.session_key,
    provider: parent.provider ?? 'unknown',
    profile: parent.profile,
    cwd: parent.cwd ?? '',
    prompt,
    promptPreview: prompt.slice(0, 200)
  }, now)
  if (result.status === 'recorded') opts.pump?.()
}

export function syncDelegationDeliveries(sink: EventSink, opts: SyncDelegationOptions = {}): void {
  if (sink.isWriteIndeterminate?.()) return
  if (opts.parentRunId) {
    syncDelegationDeliveriesForParent(sink, opts.parentRunId, opts)
    return
  }
  const rows = sink.handle.db
    .prepare(
      `SELECT DISTINCT parent_run_id AS parentRunId FROM (
         SELECT parent_run_id FROM orch_p_run
          WHERE parent_run_id IS NOT NULL AND origin = 'agent'
            AND COALESCE(intent_command_id, '') NOT LIKE 'agent-wake:%'
            AND COALESCE(intent_command_id, '') NOT LIKE 'session-message:%'
         UNION ALL
         SELECT parent_run_id FROM orch_p_run
          WHERE parent_run_id IS NOT NULL AND origin = 'agent' AND intent_command_id LIKE 'agent-wake:delegation:%'
       )`
    )
    .all() as Array<{ parentRunId: string }>
  for (const row of rows) syncDelegationDeliveriesForParent(sink, row.parentRunId, opts)
}

export function syncDelegationDeliveriesForRun(
  sink: EventSink,
  runId: string,
  opts: { pump?: () => void; now?: number } = {}
): void {
  if (sink.isWriteIndeterminate?.()) return
  const parents = new Set<string>()
  const self = runRowById(sink, runId)
  if (self) {
    const hasTasks = sink.handle.db
      .prepare("SELECT 1 FROM orch_p_run WHERE parent_run_id = ? AND origin = 'agent' LIMIT 1")
      .get(runId)
    if (hasTasks || isDelegationWakeRow(self)) parents.add(runId)
  }
  let current = self
  const visited = new Set<string>()
  for (let depth = 0; current && depth < 64; depth += 1) {
    if (visited.has(current.run_id)) break
    visited.add(current.run_id)
    const parentId = current.parent_run_id
    if (!parentId) break
    const parent = runRowById(sink, parentId)
    if (parent) parents.add(parent.run_id)
    current = parent
  }
  for (const parentId of parents) syncDelegationDeliveriesForParent(sink, parentId, opts)
}

function activeWakeForTask(sink: EventSink, parentRunId: string, taskId: string): string | undefined {
  for (const record of buildWakeRecords(sink, parentRunId)) {
    const row = runRowById(sink, record.runId)
    if (!row || isTerminal(row.lifecycle) || row.stop_state === 'requested') continue
    if (record.refs.some((key) => parseRefKey(key)?.taskId === taskId)) return record.runId
  }
  return undefined
}

function cancelTaskWakeRefs(
  sink: EventSink,
  taskId: string,
  parentRunId: string,
  reasonForTask: (key: string) => string,
  now: number
): number {
  const snapshots = new Map<string, TaskSnapshot>()
  let cancelled = 0
  for (const record of buildWakeRecords(sink, parentRunId)) {
    const row = runRowById(sink, record.runId)
    if (!isWakeRunCancellable(row) || record.refs.length === 0) continue
    const taskKeys = record.refs.filter((key) => parseRefKey(key)?.taskId === taskId)
    if (taskKeys.length === 0) continue
    const remaining = record.refs.filter((key) => parseRefKey(key)?.taskId !== taskId)
    if (row?.lifecycle === 'queued' && remaining.length > 0) {
      // Persist the notice receipts before removing refs from the queued wake, mirroring
      // consumeDelegationBlocker: a rolled-back receipt must not leave the wake edited without
      // coverage, or the next sync re-delivers the cancelled task. If the receipt or edit fails,
      // the cancel fallback below scopes coverage to this task's refs and releases its siblings.
      const receipted = taskKeys.filter((key) => writeNoticeReceipt(sink, parentRunId, key, now))
      if (receipted.length === taskKeys.length) {
        const details = remaining
          .map((key) => {
            const parsed = parseRefKey(key)
            const taskRow = parsed ? runRowById(sink, parsed.taskId) : undefined
            if (!taskRow) return undefined
            let snapshot = snapshots.get(taskRow.run_id)
            if (!snapshot) {
              snapshot = inspectTask(sink, taskRow, { now, includeText: true, maxChars: WAKE_SUMMARY_CHARS })
              snapshots.set(taskRow.run_id, snapshot)
            }
            return validDetailForKey(sink, key, snapshots)
          })
          .filter((detail): detail is RefDetail => Boolean(detail) && parseRefKey(detail!.key)?.taskId !== taskId)
        if (details.length > 0 && details.length === remaining.length && editWakeRun(sink, record.runId, details, now)) {
          cancelled += 1
          continue
        }
      }
    }
    const reason = reasonForTask(taskKeys[0] ?? '')
    if (cancelWakeRun(sink, record.runId, reason, now)) cancelled += 1
  }
  return cancelled
}

export function cancelDelegationDeliveriesForGrant(sink: EventSink, grantId: string, now = Date.now()): number {
  const tasks = sink.handle.db
    .prepare(
      `SELECT run_id, parent_run_id FROM orch_p_run
        WHERE grant_id = ? AND parent_run_id IS NOT NULL AND origin = 'agent'`
    )
    .all(grantId) as Array<{ run_id: string; parent_run_id: string }>
  let count = 0
  const parents = new Set<string>()
  for (const task of tasks) {
    const row = runRowById(sink, task.run_id)
    if (!row || !isDirectTaskRow(row, task.parent_run_id)) continue
    parents.add(task.parent_run_id)
    count += cancelTaskWakeRefs(sink, task.run_id, task.parent_run_id, () => `delegation_revoked:${task.run_id}`, now)
  }
  for (const parentId of parents) syncDelegationDeliveriesForParent(sink, parentId, { now })
  return count
}

export function cancelDelegationDeliveriesForTask(
  sink: EventSink,
  taskId: string,
  reason = 'delegation_cancelled',
  now = Date.now()
): number {
  const row = runRowById(sink, taskId)
  if (!row?.parent_run_id) return 0
  const reasonFor = reason === 'delegation_revoked'
    ? () => `delegation_revoked:${taskId}`
    : (key: string) => `${reason}:${parseRefKey(key)?.taskId ?? taskId}`
  const count = cancelTaskWakeRefs(sink, taskId, row.parent_run_id, reasonFor, now)
  syncDelegationDeliveriesForParent(sink, row.parent_run_id, { now })
  return count
}

export function cancelDelegationDeliveriesForSession(sink: EventSink, sessionKey: string, now = Date.now()): number {
  const tasks = sink.handle.db
    .prepare(
      `SELECT r.run_id, r.parent_run_id FROM orch_p_run r
        JOIN orch_p_run p ON p.run_id = r.parent_run_id
       WHERE p.session_key = ? AND r.origin = 'agent' AND r.parent_run_id IS NOT NULL`
    )
    .all(sessionKey) as Array<{ run_id: string; parent_run_id: string }>
  let count = 0
  const parents = new Set<string>()
  for (const task of tasks) {
    const row = runRowById(sink, task.run_id)
    if (!row || !isDirectTaskRow(row, task.parent_run_id)) continue
    parents.add(task.parent_run_id)
    count += cancelTaskWakeRefs(sink, task.run_id, task.parent_run_id, () => `delegation_revoked:${task.run_id}`, now)
  }
  for (const parentId of parents) syncDelegationDeliveriesForParent(sink, parentId, { now })
  return count
}

export function consumeDelegationBlocker(
  sink: EventSink,
  parentRunId: string,
  refKeys: readonly string[],
  now = Date.now(),
  pump?: () => void
): number {
  const keys = new Set(refKeys)
  const records = buildWakeRecords(sink, parentRunId)
  let count = 0
  for (const record of records) {
    const row = runRowById(sink, record.runId)
    if (!isWakeRunCancellable(row) || record.refs.length === 0) continue
    const hits = record.refs.filter((key) => keys.has(key))
    if (hits.length === 0) continue
    const remaining = record.refs.filter((key) => !keys.has(key))
    if (row?.lifecycle === 'queued' && remaining.length > 0) {
      // Keep the unconsumed refs in the queued wake instead of cancelling and rebuilding it. Persist
      // the consumption markers before removing the refs: if a receipt cannot be written, keeping
      // the refs in the wake leaves coverage intact instead of dropping a consumed blocker and
      // re-delivering it. If the receipt or edit fails, the cancel fallback below still scopes
      // coverage to the consumed refs.
      const receipted = hits.filter((hit) => writeNoticeReceipt(sink, parentRunId, hit, now))
      if (receipted.length === hits.length) {
        const snapshots = new Map<string, TaskSnapshot>()
        const details = remaining.map((key) => {
          const parsed = parseRefKey(key)
          const taskRow = parsed ? runRowById(sink, parsed.taskId) : undefined
          if (!taskRow) return undefined
          let snapshot = snapshots.get(taskRow.run_id)
          if (!snapshot) {
            snapshot = inspectTask(sink, taskRow, { now, includeText: true, maxChars: WAKE_SUMMARY_CHARS })
            snapshots.set(taskRow.run_id, snapshot)
          }
          return validDetailForKey(sink, key, snapshots)
        }).filter((detail): detail is RefDetail => Boolean(detail))
        if (details.length === remaining.length && editWakeRun(sink, record.runId, details, now)) {
          count += 1
          for (const hit of hits) keys.delete(hit)
          continue
        }
      }
    }
    if (cancelWakeRun(sink, record.runId, `delegation_notice_consumed:${hits.join(',')}`, now)) {
      count += 1
      for (const hit of hits) keys.delete(hit)
    }
  }
  // A rejected cancellation or an outstanding stop must not count as consumption. Admitted
  // and dispatched wakes cannot be edited, so direct waits need their own durable receipt.
  const heldKeys = new Set<string>()
  for (const record of records) {
    const row = runRowById(sink, record.runId)
    if (!row || isTerminal(row.lifecycle)) continue
    if (row.stop_state !== 'requested' && !isWakeRunCancellable(row)) continue
    for (const key of record.refs) if (keys.has(key)) heldKeys.add(key)
  }
  for (const key of keys) {
    if (heldKeys.has(key) || noticeReceipt(sink, key)) continue
    if (writeNoticeReceipt(sink, parentRunId, key, now)) count += 1
  }
  if (count > 0) {
    syncDelegationDeliveriesForParent(sink, parentRunId, { now, ...(pump ? { pump } : {}) })
  }
  return count
}

export function confirmDelegationResult(
  sink: EventSink,
  input: {
    taskId: string
    parentRunId: string
    version: number
    resultRunId: string
    now?: number
    pump?: () => void
  }
): { confirmed: boolean; alreadyConfirmed: boolean; wakeStarted: boolean; wakeRunId?: string } {
  const now = input.now ?? Date.now()
  const refKey = resultRefKey(input.taskId, input.version)
  const already = claimReceipt(sink, refKey)
  let claim = writeClaimReceipt(sink, refKey, input.resultRunId, now)
  if (!claim.written) claim = writeClaimReceipt(sink, refKey, input.resultRunId, now)
  if (!claim.written) return { confirmed: false, alreadyConfirmed: already, wakeStarted: false }
  clearWithheldRef(sink, refKey)
  if (claim.already) {
    releaseWaitersForTask(sink, input.taskId)
    syncDelegationDeliveriesForParent(sink, input.parentRunId, { now, ...(input.pump ? { pump: input.pump } : {}) })
    return { confirmed: false, alreadyConfirmed: true, wakeStarted: false }
  }
  let wakeStarted = false
  let wakeRunId: string | undefined
  const snapshots = new Map<string, TaskSnapshot>()
  for (const record of buildWakeRecords(sink, input.parentRunId)) {
    const row = runRowById(sink, record.runId)
    if (!row) continue
    if (record.refs.includes(refKey)) {
      if (wakeRecordStarted(sink, record)) {
        wakeStarted = true
        wakeRunId = row.run_id
        continue
      }
      if (isWakeRunCancellable(row)) {
        const remaining = record.refs.filter((key) => key !== refKey)
        if (row.lifecycle === 'queued' && remaining.length > 0) {
          const details = remaining.map((key) => {
            const parsed = parseRefKey(key)
            const taskRow = parsed ? runRowById(sink, parsed.taskId) : undefined
            if (!taskRow) return undefined
            let snapshot = snapshots.get(taskRow.run_id)
            if (!snapshot) {
              snapshot = inspectTask(sink, taskRow, { now, includeText: true, maxChars: WAKE_SUMMARY_CHARS })
              snapshots.set(taskRow.run_id, snapshot)
            }
            return validDetailForKey(sink, key, snapshots)
          }).filter((detail): detail is RefDetail => Boolean(detail))
          if (details.length === remaining.length && details.length > 0 && editWakeRun(sink, row.run_id, details, now)) {
            continue
          }
        }
        cancelWakeRun(sink, row.run_id, `delegation_result_consumed:${refKey}`, now)
      }
    }
  }
  releaseWaitersForTask(sink, input.taskId)
  syncDelegationDeliveriesForParent(sink, input.parentRunId, { now, ...(input.pump ? { pump: input.pump } : {}) })
  return {
    confirmed: true,
    alreadyConfirmed: already,
    wakeStarted,
    ...(wakeRunId ? { wakeRunId } : {})
  }
}

export interface DelegationTaskError {
  error: { code: 'session_not_found' | 'target_not_allowed' | 'invalid_request'; message: string }
}

export function readDelegationTask(
  sink: EventSink,
  input: {
    caller: AgentCallerIdentity
    taskId: string
    maxCharsPerItem?: number
    textOffset?: number
    signal?: AbortSignal
    pump?: () => void
    now?: number
  }
): DelegationReadResult | DelegationTaskError {
  // An interrupted caller cannot receive the body; claiming the result would withdraw a wake
  // nobody read. Check before touching the task, its receipts or its waiters.
  if (input.signal?.aborted) return { error: { code: 'invalid_request', message: '调用已中断，未确认委派结果' } }
  const resolved = resolveTaskForCaller(sink, input.caller, input.taskId)
  if (!resolved.ok) return { error: { code: resolved.code, message: resolved.message } }
  const now = input.now ?? Date.now()
  const maxChars = Math.max(1, Math.min(8000, input.maxCharsPerItem ?? 8000))
  const textOffset = Math.max(0, input.textOffset ?? 0)
  const snapshot = inspectTask(sink, resolved.task, { includeText: true, maxChars, textOffset, now })
  let confirmed = false
  let alreadyConfirmed = false
  let wakeStarted = false
  let wakeRunId: string | undefined
  if (snapshot.result && snapshot.resultKey &&
      (snapshot.view.status === 'completed' || snapshot.view.status === 'failed' || snapshot.view.status === 'unknown')) {
    const claim = confirmDelegationResult(sink, {
      taskId: resolved.task.run_id,
      parentRunId: resolved.task.parent_run_id ?? '',
      version: snapshot.result.version,
      resultRunId: snapshot.result.runId,
      now,
      ...(input.pump ? { pump: input.pump } : {})
    })
    confirmed = claim.confirmed
    alreadyConfirmed = claim.alreadyConfirmed
    wakeStarted = claim.wakeStarted
    wakeRunId = claim.wakeRunId
    if (confirmed) {
      snapshot.result.delivery = { state: 'confirmed', ...(wakeRunId ? { wakeRunId } : {}) }
    } else if (!alreadyConfirmed) {
      // The claim could not be made durable. Never return a body the caller has not consumed;
      // keep any concurrent waiter owned by its own wait and let sync queue the unclaimed result
      // only once no caller is still waiting for it.
      syncDelegationDeliveriesForParent(sink, resolved.task.parent_run_id ?? '', {
        now,
        ...(input.pump ? { pump: input.pump } : {})
      })
      delete snapshot.view.result
      return { task: snapshot.view, confirmed: false }
    }
  }
  const terminalStatus = snapshot.view.status === 'completed' || snapshot.view.status === 'failed' ||
    snapshot.view.status === 'unknown' || snapshot.view.status === 'stopped' ||
    snapshot.view.status === 'taken_over' || snapshot.view.status === 'revoked'
  if (terminalStatus) releaseWaitersForTask(sink, resolved.task.run_id)
  return {
    task: snapshot.view,
    ...(snapshot.result ? { result: snapshot.result } : {}),
    confirmed,
    ...(alreadyConfirmed ? { alreadyConfirmed: true } : {}),
    ...(wakeStarted ? { wakeStarted: true } : {}),
    ...(wakeRunId ? { wakeRunId } : {})
  }
}

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError')
}

interface WaitDelegationInput {
  caller: AgentCallerIdentity
  taskId: string
  timeoutMs: number
  signal?: AbortSignal
  waitForChange: (timeoutMs: number, signal?: AbortSignal) => Promise<void>
  now?: () => number
  pump?: () => void
}

interface WaiterRef {
  current?: WaiterEntry
}

function releaseWaitRef(sink: EventSink, ref: WaiterRef): void {
  if (!ref.current) return
  releaseWaiterEntry(sink, ref.current)
  ref.current = undefined
}

async function waitDelegationTaskInternal(
  sink: EventSink,
  input: WaitDelegationInput,
  waiterRef: WaiterRef
): Promise<DelegationWaitResult | DelegationTaskError> {
  const resolved = resolveTaskForCaller(sink, input.caller, input.taskId)
  if (!resolved.ok) return { error: { code: resolved.code, message: resolved.message } }
  const now = input.now ?? (() => Date.now())
  const parentRunId = resolved.task.parent_run_id ?? ''
  const deadline = now() + Math.max(1, input.timeoutMs)
  waiterRef.current = registerWaiter(sink, resolved.task.run_id, parentRunId, resolved.callerRun.run_id)
  const releaseSelf = (): void => {
    if (!waiterRef.current) return
    releaseWaiterEntry(sink, waiterRef.current)
    waiterRef.current = undefined
  }
  const ensureWaiter = (): void => {
    if (waiterRef.current) return
    waiterRef.current = registerWaiter(sink, resolved.task.run_id, parentRunId, resolved.callerRun.run_id)
  }
  const sync = (withPump = true): void => {
    syncDelegationDeliveriesForParent(sink, parentRunId, {
      now: now(),
      ...(withPump && input.pump ? { pump: input.pump } : {})
    })
  }
  const timeoutResult = (task: DelegationWaitResult['task']): DelegationWaitResult => {
    releaseSelf()
    sync()
    const wakeRunId = activeWakeForTask(sink, parentRunId, resolved.task.run_id)
    return { task, timedOut: true, next: 'async', ...(wakeRunId ? { wakeRunId } : {}) }
  }
  const abortedResult = (task: DelegationWaitResult['task'], reason: string): DelegationWaitResult => {
    releaseSelf()
    sync()
    const wakeRunId = activeWakeForTask(sink, parentRunId, resolved.task.run_id)
    return { task, timedOut: false, aborted: true, reason, next: 'async', ...(wakeRunId ? { wakeRunId } : {}) }
  }
  for (;;) {
    const currentCaller = runRowById(sink, resolved.callerRun.run_id)
    if (input.signal?.aborted) {
      const snap = inspectTask(sink, resolved.task, { now: now() })
      return abortedResult(snap.view, 'caller_aborted')
    }
    if (!currentCaller || isTerminal(currentCaller.lifecycle) || currentCaller.stop_state === 'requested') {
      const snap = inspectTask(sink, resolved.task, { now: now() })
      return abortedResult(snap.view, 'parent_stopped')
    }
    let snapshot = inspectTask(sink, resolved.task, { now: now() })
    const status = snapshot.view.status
    if (status === 'revoked' || status === 'taken_over') {
      releaseSelf()
      sync()
      return { task: snapshot.view, timedOut: false, next: 'end_turn' }
    }
    if (status === 'blocked') {
      // An abort queued alongside the blocked status must win before the blocker is consumed:
      // release this waiter and let the async wake carry the blocker instead of withdrawing it.
      if (input.signal) {
        await Promise.resolve()
        if (input.signal.aborted) {
          const snap = inspectTask(sink, resolved.task, { now: now() })
          return abortedResult(snap.view, 'caller_aborted')
        }
        // Another waiter or task update may have run while yielding. Re-read both the caller and
        // the task before claiming a blocker so a stale snapshot cannot consume or report it twice.
        const refreshedCaller = runRowById(sink, resolved.callerRun.run_id)
        if (input.signal.aborted) {
          const snap = inspectTask(sink, resolved.task, { now: now() })
          return abortedResult(snap.view, 'caller_aborted')
        }
        if (!refreshedCaller || isTerminal(refreshedCaller.lifecycle) || refreshedCaller.stop_state === 'requested') {
          const snap = inspectTask(sink, resolved.task, { now: now() })
          return abortedResult(snap.view, 'parent_stopped')
        }
        snapshot = inspectTask(sink, resolved.task, { now: now() })
        if (snapshot.view.status !== 'blocked') continue
      }
      // Only the blocker returned in this response is consumed, and only while it still belongs to
      // this wait. A concurrent waiter that already recorded its notice keeps its ownership.
      const returned = snapshot.pendingBlocker
      if (!returned) {
        const remaining = deadline - now()
        if (remaining <= 0) return timeoutResult(snapshot.view)
        try {
          await input.waitForChange(remaining, input.signal)
        } catch (error) {
          if (isAbortError(error) || input.signal?.aborted) {
            const snap = inspectTask(sink, resolved.task, { now: now() })
            return abortedResult(snap.view, 'caller_aborted')
          }
          releaseSelf()
          throw error
        }
        continue
      }
      const blockKeys = [returned.key]
      // A retry that already passed its deadline hands off to the async wake instead of consuming
      // a blocker whose notice can no longer be made durable within this wait.
      if (now() > deadline) return timeoutResult(snapshot.view)
      // Queue the blocker wake without dispatching it: the blocker is consumed by this response's
      // notice receipt and cancelled below, so a pump here would dispatch a wake already received.
      releaseSelf()
      sync(false)
      // Require a durable receipt or a successful wake cancel/edit before reporting the blocker.
      // Retry one rejected write, then wait under the same deadline and abort signal.
      const blockerUnconsumed = (): boolean => !noticeReceipt(sink, returned.key)
      let consumed = consumeDelegationBlocker(sink, parentRunId, blockKeys, now(), input.pump)
      if (consumed === 0 && blockerUnconsumed()) {
        consumed = consumeDelegationBlocker(sink, parentRunId, blockKeys, now(), input.pump)
      }
      if (consumed === 0 && blockerUnconsumed()) {
        const remaining = deadline - now()
        if (remaining <= 0) return timeoutResult(snapshot.view)
        try {
          // The retry is still a synchronous wait: keep a waiter registered so concurrent terminal
          // hooks cannot queue a duplicate wake for the task while this wait is pending.
          ensureWaiter()
          await input.waitForChange(remaining, input.signal)
        } catch (error) {
          if (isAbortError(error) || input.signal?.aborted) {
            const snap = inspectTask(sink, resolved.task, { now: now() })
            return abortedResult(snap.view, 'caller_aborted')
          }
          releaseSelf()
          throw error
        }
        continue
      }
      if (consumed === 0) input.pump?.()
      return { task: snapshot.view, timedOut: false, next: 'handle_blocker' }
    }
    if (status === 'completed' || status === 'failed' || status === 'unknown' || status === 'stopped') {
      if (now() <= deadline) {
        if (status === 'stopped') releaseSelf()
        return { task: snapshot.view, timedOut: false, next: 'read_result' }
      }
      return timeoutResult(snapshot.view)
    }
    const remaining = deadline - now()
    if (remaining <= 0) return timeoutResult(snapshot.view)
    try {
      await input.waitForChange(remaining, input.signal)
    } catch (error) {
      if (isAbortError(error) || input.signal?.aborted) {
        const snap = inspectTask(sink, resolved.task, { now: now() })
        return abortedResult(snap.view, 'caller_aborted')
      }
      releaseSelf()
      throw error
    }
  }
}

export async function waitDelegationTask(
  sink: EventSink,
  input: WaitDelegationInput
): Promise<DelegationWaitResult | DelegationTaskError> {
  // The standalone wait has no synchronous read following read_result, so it must not retain its
  // waiter; otherwise an unclaimed result stays suppressed from async wake delivery.
  const waiterRef: WaiterRef = {}
  const result = await waitDelegationTaskInternal(sink, input, waiterRef)
    .finally(() => releaseWaitRef(sink, waiterRef))
  if (!('error' in result) && result.next === 'read_result') {
    const parentRunId = runRowById(sink, input.taskId)?.parent_run_id ?? ''
    if (parentRunId) {
      syncDelegationDeliveriesForParent(sink, parentRunId, {
        now: input.now?.() ?? Date.now(),
        ...(input.pump ? { pump: input.pump } : {})
      })
    }
  }
  return result
}

/**
 * The `mode: wait` entry point for the delegation creation lane. A `session.delegate` handler
 * receives the newly accepted taskId and, when the caller asked for `mode: wait`, passes the
 * caller's identity and wait budget here instead of returning immediately in `async` mode.
 * The caller supplies `subscribeHub.waitForWake` as `waitForChange` and `pumpDispatcher` as
 * `pump`. `next === 'end_turn'` means the blocker or result was already returned (a result body
 * is confirmed only when it was actually returned here); `next === 'async'` means the wait hit
 * its timeout, was aborted, or the parent stopped: the waiter is released, an unconsumed result
 * is queued as a wake (or the terminal hook queues one when it settles) and the caller should
 * end its turn without reading the body. `interruptDelegationTask` is the matching per-task
 * cancel entry point; creation code must not call `scry_session_interrupt` with session scope.
 */
export async function awaitDelegation(
  sink: EventSink,
  input: {
    caller: AgentCallerIdentity
    taskId: string
    timeoutMs: number
    signal?: AbortSignal
    waitForChange: (timeoutMs: number, signal?: AbortSignal) => Promise<void>
    pump?: () => void
    now?: () => number
    maxCharsPerItem?: number
  }
): Promise<DelegationWaitAndReadResult | DelegationTaskError> {
  const waiterRef: WaiterRef = {}
  try {
    const waited = await waitDelegationTaskInternal(sink, {
      caller: input.caller,
      taskId: input.taskId,
      timeoutMs: input.timeoutMs,
      ...(input.signal ? { signal: input.signal } : {}),
      waitForChange: input.waitForChange,
      ...(input.now ? { now: input.now } : {}),
      ...(input.pump ? { pump: input.pump } : {})
    }, waiterRef)
    if ('error' in waited) return waited
    if (waited.next === 'read_result') {
      // The terminal status and a caller abort can arrive together. A result may be claimed only
      // when this response will actually be delivered; an interrupted wait hands off to async.
      if (input.signal?.aborted) {
        releaseWaitRef(sink, waiterRef)
        const now = input.now?.() ?? Date.now()
        const parentRunId = runRowById(sink, input.taskId)?.parent_run_id ?? ''
        if (parentRunId) {
          syncDelegationDeliveriesForParent(sink, parentRunId, {
            now,
            ...(input.pump ? { pump: input.pump } : {})
          })
        }
        const wakeRunId = parentRunId ? activeWakeForTask(sink, parentRunId, input.taskId) : undefined
        return {
          task: waited.task,
          timedOut: false,
          aborted: true,
          next: 'async',
          ...(wakeRunId ? { wakeRunId } : {})
        }
      }
      const read = readDelegationTask(sink, {
        caller: input.caller,
        taskId: input.taskId,
        maxCharsPerItem: input.maxCharsPerItem ?? 8000,
        ...(input.pump ? { pump: input.pump } : {}),
        ...(input.now ? { now: input.now() } : {})
      })
      releaseWaitRef(sink, waiterRef)
      if ('error' in read) return read
      const resultWithheld = read.result === undefined && !read.confirmed && !read.alreadyConfirmed &&
        (read.task.status === 'completed' || read.task.status === 'failed' || read.task.status === 'unknown')
      if (resultWithheld) {
        const now = input.now?.() ?? Date.now()
        const parentRunId = runRowById(sink, input.taskId)?.parent_run_id ?? ''
        if (parentRunId) {
          syncDelegationDeliveriesForParent(sink, parentRunId, {
            now,
            ...(input.pump ? { pump: input.pump } : {})
          })
        }
        const wakeRunId = parentRunId ? activeWakeForTask(sink, parentRunId, input.taskId) : undefined
        return {
          task: read.task,
          timedOut: false,
          next: 'async',
          confirmed: false,
          ...(wakeRunId ? { wakeRunId } : {})
        }
      }
      return {
        task: read.task,
        ...(read.result ? { result: read.result } : {}),
        timedOut: false,
        next: 'end_turn',
        confirmed: read.confirmed,
        ...(read.alreadyConfirmed ? { alreadyConfirmed: true } : {}),
        ...(read.wakeStarted ? { wakeStarted: true } : {}),
        ...(read.wakeRunId ? { wakeRunId: read.wakeRunId } : {})
      }
    }
    if (waited.next === 'handle_blocker') {
      return {
        task: waited.task,
        ...(waited.task.blocker ? { blocker: waited.task.blocker } : {}),
        timedOut: false,
        next: 'end_turn'
      }
    }
    return {
      task: waited.task,
      timedOut: waited.timedOut,
      ...(waited.aborted ? { aborted: true } : {}),
      next: waited.next,
      ...(waited.wakeRunId ? { wakeRunId: waited.wakeRunId } : {})
    }
  } finally {
    releaseWaitRef(sink, waiterRef)
  }
}

export interface DelegationWakeRecheck {
  ok: boolean
  wake: boolean
  reason?: string
  edited?: boolean
  lifecycle?: string
}

export interface DelegationWakeRecheckOptions {
  /** Whether this task still has an authorization-time trust baseline for the wake identity. */
  canProveBaseline?: (taskId: string) => boolean
}

export function recheckDelegationWakeBeforeDispatch(
  sink: EventSink,
  wakeRunId: string,
  now = Date.now(),
  options: DelegationWakeRecheckOptions = {}
): DelegationWakeRecheck {
  const row = runRowById(sink, wakeRunId)
  if (!row || !isDelegationWakeRow(row)) return { ok: true, wake: false }
  if (isTerminal(row.lifecycle)) {
    if (row.lifecycle === 'cancelled') {
      return { ok: false, wake: true, reason: wakeCancelReason(sink, wakeRunId) ?? 'delegation_revoked', lifecycle: row.lifecycle }
    }
    return { ok: true, wake: true, lifecycle: row.lifecycle }
  }
  if (row.stop_state === 'requested') return { ok: false, wake: true, reason: 'delegation_revoked', lifecycle: row.lifecycle }
  const parentRunId = row.parent_run_id ?? ''
  if (parentClosed(sink, parentRunId)) {
    cancelWakeRun(sink, wakeRunId, 'delegation_revoked', now)
    return { ok: false, wake: true, reason: 'delegation_revoked', lifecycle: runRowById(sink, wakeRunId)?.lifecycle ?? row.lifecycle }
  }
  if (parentArchived(sink, parentRunId)) {
    cancelWakeRun(sink, wakeRunId, 'delegation_wake_merged', now)
    return { ok: false, wake: true, reason: 'delegation_wake_merged', lifecycle: runRowById(sink, wakeRunId)?.lifecycle ?? row.lifecycle }
  }
  const records = buildWakeRecords(sink, parentRunId)
  const record = records.find((candidate) => candidate.runId === wakeRunId)
  const refs = record?.refs ?? []
  if (refs.length === 0) return { ok: true, wake: true }
  const snapshots = snapshotsForParent(sink, parentRunId, { now, includeText: true, maxChars: WAKE_SUMMARY_CHARS })
  const validByResult: RefDetail[] = []
  const claimKeys = new Set<string>()
  for (const key of refs) {
    if (claimReceipt(sink, key)) claimKeys.add(key)
    const detail = validDetailForKey(sink, key, snapshots)
    if (detail) validByResult.push(detail)
  }
  const unprovable = options.canProveBaseline
    ? validByResult.filter((detail) => !options.canProveBaseline!(detail.taskId)).map((detail) => detail.key)
    : []
  // Only filter baseline-less refs when the batch still has a provable ref to deliver. A batch
  // with no provable baseline keeps all result-valid refs so the trust gate rejects it as a unit
  // with the baseline-specific detail (and non-delegation refs keep their existing semantics).
  const filterUnprovable = unprovable.length > 0 && unprovable.length < validByResult.length
  const valid = filterUnprovable
    ? validByResult.filter((detail) => !unprovable.includes(detail.key))
    : validByResult
  if (valid.length === refs.length) {
    if (!resultPromptChanged(sink, wakeRunId, valid)) return { ok: true, wake: true }
    if (row.lifecycle === 'recorded') {
      cancelWakeRun(sink, wakeRunId, 'delegation_wake_merged', now)
      return { ok: false, wake: true, reason: 'delegation_wake_merged', lifecycle: runRowById(sink, wakeRunId)?.lifecycle ?? row.lifecycle }
    }
  }
  if (valid.length === 0) {
    const reason = cancelReasonForRemoved(sink, false, refs, snapshots, claimKeys)
    cancelWakeRun(sink, wakeRunId, reason, now)
    return { ok: false, wake: true, reason, lifecycle: runRowById(sink, wakeRunId)?.lifecycle ?? row.lifecycle }
  }
  if (filterUnprovable && row.lifecycle === 'queued') {
    // Deliver the provable refs, but leave the baseline-less ones unconsumed: a notice receipt
    // here would mark an undelivered ref as consumed forever. Withhold them in memory so this
    // process's sync cannot re-add them to a wake while the missing baseline stays unprovable.
    const edited = editWakeRun(sink, wakeRunId, valid, now)
    if (!edited) {
      return {
        ok: false,
        wake: true,
        reason: 'delegation_wake_recheck_failed',
        lifecycle: runRowById(sink, wakeRunId)?.lifecycle ?? row.lifecycle
      }
    }
    withholdRefs(sink, unprovable)
    return { ok: true, wake: true, edited: true }
  }
  if (filterUnprovable && row.lifecycle === 'recorded') {
    // A recorded wake cannot be edited. Release its refs so the next sync rebuilds a wake for the
    // provable ones, while the baseline-less refs stay unconsumed and withheld from rebuilding.
    const released = cancelWakeRun(sink, wakeRunId, 'delegation_wake_merged', now)
    if (!released) {
      return {
        ok: false,
        wake: true,
        reason: 'delegation_wake_recheck_failed',
        lifecycle: runRowById(sink, wakeRunId)?.lifecycle ?? row.lifecycle
      }
    }
    withholdRefs(sink, unprovable)
    return {
      ok: false,
      wake: true,
      reason: 'delegation_baseline_unprovable',
      lifecycle: runRowById(sink, wakeRunId)?.lifecycle ?? row.lifecycle
    }
  }
  if (row.lifecycle === 'queued') {
    const edited = editWakeRun(sink, wakeRunId, valid, now)
    if (!edited) {
      return {
        ok: false,
        wake: true,
        reason: 'delegation_wake_recheck_failed',
        lifecycle: runRowById(sink, wakeRunId)?.lifecycle ?? row.lifecycle
      }
    }
    return { ok: true, wake: true, edited: true }
  }
  if (row.lifecycle === 'recorded') {
    const validKeys = new Set(valid.map((detail) => detail.key))
    const removed = refs.filter((key) => !validKeys.has(key))
    const reason = cancelReasonForRemoved(sink, false, removed, snapshots, claimKeys, true)
    cancelWakeRun(sink, wakeRunId, reason, now)
    return { ok: false, wake: true, reason, lifecycle: runRowById(sink, wakeRunId)?.lifecycle ?? row.lifecycle }
  }
  return { ok: true, wake: true }
}

function latestSeq(sink: EventSink): number {
  const row = sink.handle.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM orch_event').get() as { seq: number } | undefined
  return row?.seq ?? 0
}

interface QueueStateEvent {
  type: string
  heldBy: string | null
  seq: number
  commandId: string | null
}

const QUEUE_STATE_EVENT_TYPES = `'run.queue_held', 'run.queue_released', 'run.queue_steering',
  'run.queue_steer_accepted', 'run.queue_steer_restored', 'run.queue_steer_unknown'`

function readQueueStateEvent(
  sink: EventSink,
  runId: string,
  sql: string,
  seq: number
): QueueStateEvent | undefined {
  return sink.handle.db
    .prepare(
      `SELECT type, json_extract(payload, '$.heldBy') AS heldBy, seq, command_id AS commandId
         FROM orch_event
        WHERE run_id = ? AND ${sql}
          AND type IN (${QUEUE_STATE_EVENT_TYPES})
        ORDER BY seq DESC LIMIT 1`
    )
    .get(runId, seq) as QueueStateEvent | undefined
}

function latestQueueStateEvent(sink: EventSink, runId: string, maxSeq: number): QueueStateEvent | undefined {
  return readQueueStateEvent(sink, runId, 'seq <= ?', maxSeq)
}

function priorQueueStateEvent(sink: EventSink, runId: string, beforeSeq: number): QueueStateEvent | undefined {
  return readQueueStateEvent(sink, runId, 'seq < ?', beforeSeq)
}

const DELEGATION_STOP_COMMAND_PREFIX = 'delegation-task-cancel:'

function delegationCancelTaskId(sink: EventSink, event: QueueStateEvent): string | null {
  if (event.type !== 'run.queue_held' || !event.heldBy || !event.commandId) return null
  if (!event.commandId.startsWith(DELEGATION_STOP_COMMAND_PREFIX)) return null
  const row = sink.handle.db
    .prepare(
      `SELECT json_extract(payload, '$.delegationTaskId') AS taskId FROM orch_event
        WHERE run_id = ? AND command_id = ? AND type = 'run.stop_requested'
        LIMIT 1`
    )
    .get(event.heldBy, event.commandId) as { taskId: unknown } | undefined
  return typeof row?.taskId === 'string' && row.taskId.length > 0 ? row.taskId : null
}

function hasActiveDelegationStop(sink: EventSink, runId: string | null): boolean {
  if (!runId) return false
  const task = runRowById(sink, runId)
  return task !== undefined && !isTerminal(task.lifecycle) && task.stop_state === 'requested'
}

/**
 * Resolves the hold that owns a queued entry. Every active stop re-emits `run.queue_held` for all
 * queued runs in its session, so a stop stopping a run behind an already-held entry overwrites the
 * earlier hold without creating it. A user/other hold, or another delegation hold whose task or
 * emitted run is still stopping, keeps ownership so a retry cannot clear it. An orphaned delegation
 * hold whose task is no longer stopping is skipped; the current task's own hold owns the entry when
 * no protected hold sits beneath or above it. A current-task hold that cannot be released while an
 * active other delegation hold remains is reported as deferred instead of silently owning the entry.
 */
function resolveQueueStateEvent(
  sink: EventSink,
  runId: string,
  maxSeq: number,
  currentTaskId: string
): { event: QueueStateEvent; deferred: boolean } | undefined {
  let event = latestQueueStateEvent(sink, runId, maxSeq)
  let ownHold: QueueStateEvent | undefined
  let protectedEvent: QueueStateEvent | undefined
  while (event) {
    const holdTaskId = delegationCancelTaskId(sink, event)
    if (holdTaskId === null) return { event, deferred: false }
    if (holdTaskId === currentTaskId) {
      if (!ownHold) ownHold = event
    } else if (
      hasActiveDelegationStop(sink, event.heldBy) ||
      (event.heldBy !== holdTaskId && hasActiveDelegationStop(sink, holdTaskId))
    ) {
      if (!protectedEvent) protectedEvent = event
    }
    const prior = priorQueueStateEvent(sink, runId, event.seq)
    if (prior?.type !== 'run.queue_held') break
    event = prior
  }
  if (ownHold) return { event: ownHold, deferred: protectedEvent !== undefined }
  if (protectedEvent) return { event: protectedEvent, deferred: false }
  return undefined
}

function hasDelegationCancelStop(sink: EventSink, runId: string, taskId: string): boolean {
  return Boolean(
    sink.handle.db
      .prepare(
        `SELECT 1 FROM orch_event
          WHERE run_id = ? AND type = 'run.stop_requested'
            AND command_id LIKE ?
            AND json_extract(payload, '$.delegationTaskId') = ?
          LIMIT 1`
      )
      .get(runId, `${DELEGATION_STOP_COMMAND_PREFIX}%`, taskId)
  )
}

function isDelegationCancelStop(sink: EventSink, runId: string, commandId: string, taskId: string): boolean {
  if (!commandId.startsWith(DELEGATION_STOP_COMMAND_PREFIX)) return false
  return Boolean(
    sink.handle.db
      .prepare(
        `SELECT 1 FROM orch_event
          WHERE run_id = ? AND command_id = ? AND type = 'run.stop_requested'
            AND json_extract(payload, '$.delegationTaskId') = ?
          LIMIT 1`
      )
      .get(runId, commandId, taskId)
  )
}

export interface DelegationInterruptOutcome {
  runId: string | null
  status: 'interrupt_requested' | 'cancelled' | 'settled' | 'failed'
  seq: number
  cancelledRunIds?: string[]
  wakeCancelled?: number
}

export type DelegationInterruptReply =
  | { ok: true; outcome: DelegationInterruptOutcome }
  | { ok: false; code: 'session_not_found' | 'target_not_allowed' | 'invalid_request'; message: string }

export function interruptDelegationTask(
  sink: EventSink,
  input: {
    caller: AgentCallerIdentity
    taskId: string
    requestRunStop?: (runId: string) => boolean
    pump?: () => void
    now?: number
  }
): DelegationInterruptReply {
  const resolved = resolveTaskForCaller(sink, input.caller, input.taskId)
  if (!resolved.ok) return { ok: false, code: resolved.code, message: resolved.message }
  const now = input.now ?? Date.now()
  const { callerRun, task } = resolved
  const targetSessionKey = task.session_key
  if (!targetSessionKey) return { ok: false, code: 'target_not_allowed', message: '任务没有可停止的会话' }
  const callerSession = sink.getSession(input.caller.sessionKey)
  const targetSession = sink.getSession(targetSessionKey)
  const workspaceKey = workspaceKeyForCwd(callerSession?.cwd ?? null)
  if (!workspaceKey || workspaceKey !== workspaceKeyForCwd(targetSession?.cwd ?? null)) {
    return { ok: false, code: 'target_not_allowed', message: '目标工作区与调用方不一致' }
  }
  const grant = deliveryGateReads(sink.handle).findActiveGrant(input.caller.sessionKey, targetSessionKey)
  if (!grant || grant.revokedAt !== null || grantExplicitlyRevoked(grant)) {
    return { ok: false, code: 'target_not_allowed', message: '没有到目标会话的有效授权' }
  }
  const agent: AgentCommandIdentity = {
    sessionKey: input.caller.sessionKey,
    providerSessionKey: input.caller.providerSessionKey,
    runId: callerRun.run_id,
    hop: callerRun.hop,
    grantId: grant.grantId,
    permissionMode: (callerRun.permission_mode as AgentCommandIdentity['permissionMode']) ?? 'default',
    workspaceKey
  }
  const parentRunId = task.parent_run_id ?? ''
  const stopStartSeq = latestSeq(sink)
  // Snapshot existing holds so a fresh stop never claims another stop's hold; a retry only releases
  // holds recorded by this task's own delegation cancel.
  const preExistingHeld = new Set<string>(
    (sink.handle.db.prepare('SELECT run_id FROM orch_p_run WHERE queue_held = 1').all() as Array<{ run_id: string }>)
      .map((row) => row.run_id)
  )
  const wakeCancelled = cancelTaskWakeRefs(
    sink,
    task.run_id,
    parentRunId,
    (key) => `delegation_cancelled:${parseRefKey(key)?.taskId ?? task.run_id}`,
    now
  )
  const work = workSubtree(sink, task.run_id)
  const workIds = new Set(work.map((row) => row.run_id))
  const cancelledRunIds: string[] = []
  const stoppedRoots = new Set<string>()
  let liveRequested = false
  let failedStop = false
  for (const row of work) {
    if (row.lifecycle !== 'queued') continue
    const payload = { runId: row.run_id, reason: `delegation_cancelled:${task.run_id}`, delegationTaskId: task.run_id }
    const payloadSha256 = sha256Hex(canonicalJson(payload))
    const attempt = nextCommandAttempt(sink, `delegation-task-cancel:${row.run_id}`, payloadSha256, 'system', row.intent_seq)
    let applied = attempt.accepted
    if (!applied) {
      const result = sink.execute({
        type: 'run.stop',
        commandId: attempt.commandId,
        actor: 'system',
        scope: 'system',
        at: now,
        payload,
        payloadSha256
      } as never)
      applied = result.kind === 'accepted' ||
        (result.kind === 'duplicate' && result.receipt.status === 'accepted')
    }
    if (applied && sink.getRun(row.run_id)?.lifecycle === 'cancelled') {
      cancelledRunIds.push(row.run_id)
    } else {
      failedStop = true
    }
  }
  const active = work.filter((row) => !isTerminal(row.lifecycle) && row.lifecycle !== 'queued')
  // A run whose stop is already requested will not cascade again on a retry. Its active
  // descendants still belong to this task, so they must be stopped directly instead of assuming
  // the stopping ancestor owns them.
  const cascadeOwners = new Set(
    active.filter((row) => row.stop_state !== 'requested').map((row) => row.run_id)
  )
  const coveredByCascade = (row: DelegationRunRow): boolean => {
    let parentId = row.parent_run_id
    while (parentId) {
      const parent = runRowById(sink, parentId)
      if (!parent) return false
      if (cascadeOwners.has(parentId)) return true
      // The stop cascade only descends through non-terminal runs, so a terminal intermediate
      // cannot carry this row's stop; the row must be stopped directly. Wake nodes are excluded
      // from workIds but still carry the cascade into the nested tasks they delegated.
      if (isTerminal(parent.lifecycle)) return false
      if (!workIds.has(parentId) && !isDelegationWakeRow(parent)) return false
      parentId = parent.parent_run_id
    }
    return false
  }
  // A run whose stop request is already recorded keeps that single ledger command, but the live
  // stop may not have reached the provider (for example the first requestRunStop returned false).
  // A retry must drive the live stop again instead of reporting interrupt_requested from history.
  for (const row of active) {
    if (row.stop_state !== 'requested' || coveredByCascade(row)) continue
    liveRequested = true
    input.requestRunStop?.(row.run_id)
  }
  const topActive = active.filter((row) => row.stop_state !== 'requested' && !coveredByCascade(row))
  const stopAsSystem = isDelegationWakeRow(callerRun)
  const callerActor = `agent:${input.caller.providerSessionKey}`
  for (const row of topActive) {
    const reason = `delegation_cancelled:${task.run_id}`
    if (row.session_key === targetSessionKey && !stopAsSystem) {
      const stopped = stopRunWithSink({
        sink,
        actor: callerActor,
        clock: () => now,
        input: {
          grantScope: 'local',
          agent,
          runId: row.run_id,
          reason,
          excludeSessionMessage: true,
          delegationTaskId: task.run_id,
          // A rejected attempt leaves a sticky receipt; retries must advance past it like the
          // queued and system branches instead of replaying the deterministic stop id.
          resolveCommandId: (payloadSha256) =>
            nextCommandAttempt(sink, `delegation-task-cancel:${row.run_id}`, payloadSha256, callerActor, row.intent_seq).commandId,
          abortLive: () => input.requestRunStop?.(row.run_id) ?? false
        }
      })
      const after = runRowById(sink, row.run_id)
      const terminal = Boolean(after && isTerminal(after.lifecycle))
      const requested = after?.stop_state === 'requested'
      if (terminal) {
        cancelledRunIds.push(row.run_id)
        stoppedRoots.add(row.run_id)
      } else if (requested && stopped.status === 'requested') {
        liveRequested = true
        stoppedRoots.add(row.run_id)
      } else if (requested && stopped.status === 'already_requested') {
        liveRequested = true
      } else {
        failedStop = true
      }
    } else {
      const payload = { runId: row.run_id, reason, excludeSessionMessage: true, delegationTaskId: task.run_id }
      const payloadSha256 = sha256Hex(canonicalJson(payload))
      const attempt = nextCommandAttempt(sink, `delegation-task-cancel:${row.run_id}`, payloadSha256, 'system', row.intent_seq)
      let accepted = attempt.accepted
      if (!accepted) {
        const result = sink.execute({
          type: 'run.stop',
          commandId: attempt.commandId,
          actor: 'system',
          scope: 'system',
          at: now,
          payload,
          payloadSha256
        } as never)
        accepted = result.kind === 'accepted' ||
          (result.kind === 'duplicate' && result.receipt.status === 'accepted')
      }
      if (accepted) {
        input.requestRunStop?.(row.run_id)
        const after = runRowById(sink, row.run_id)
        const terminal = Boolean(after && isTerminal(after.lifecycle))
        const requested = after?.stop_state === 'requested'
        if (terminal) {
          cancelledRunIds.push(row.run_id)
          stoppedRoots.add(row.run_id)
        } else if (requested) {
          liveRequested = true
          stoppedRoots.add(row.run_id)
        } else {
          failedStop = true
        }
      } else {
        failedStop = true
      }
    }
  }
  const rootAfter = runRowById(sink, task.run_id)
  // Includes runs stopped by an earlier attempt of this same task cancel, so a retry can still
  // release the holds that stop created when its release failed or the process died.
  const delegationStoppedRoots = new Set<string>(stoppedRoots)
  for (const row of work) {
    if (hasDelegationCancelStop(sink, row.run_id, task.run_id)) delegationStoppedRoots.add(row.run_id)
  }
  const stoppedSessions = new Set<string>()
  for (const rootId of delegationStoppedRoots) {
    const sessionKey = runRowById(sink, rootId)?.session_key
    if (sessionKey) stoppedSessions.add(sessionKey)
  }
  const releasedRunIds: string[] = []
  if (stoppedSessions.size > 0) {
    const placeholders = [...stoppedSessions].map(() => '?').join(', ')
    const heldRuns = sink.handle.db
      .prepare(
        `SELECT run_id, queue_steer_state FROM orch_p_run
          WHERE session_key IN (${placeholders}) AND lifecycle = 'queued' AND queue_held = 1`
      )
      .all(...stoppedSessions) as Array<{ run_id: string; queue_steer_state: string | null }>
    const currentSeq = latestSeq(sink)
    for (const heldRun of heldRuns) {
      // A pending steer holds the entry independently of any stop; releasing would wipe that hold.
      if (heldRun.queue_steer_state) continue
      // A hold that existed before this call belongs to another stop unless its recorded hold was
      // this task's own delegation cancel from an earlier attempt or was re-emitted by this call.
      // Resolve the full stack through the current commit so protected holds beneath stay owners
      // while an orphaned delegation hold cannot hide this call's fresh hold.
      const preExisting = preExistingHeld.has(heldRun.run_id)
      const resolved = preExisting
        ? resolveQueueStateEvent(sink, heldRun.run_id, currentSeq, task.run_id)
        : undefined
      if (resolved?.deferred) {
        failedStop = true
        continue
      }
      const held = resolved?.event ?? latestQueueStateEvent(sink, heldRun.run_id, currentSeq)
      if (!held || held.type !== 'run.queue_held' || !held.heldBy || !held.commandId) continue
      if (preExisting) {
        if (!delegationStoppedRoots.has(held.heldBy)) continue
      } else if (!stoppedRoots.has(held.heldBy) || held.seq <= stopStartSeq) {
        continue
      }
      // Only release a hold created by this task's delegation cancel; a user/other stop re-holding
      // the same entry has a different command and no trusted delegation provenance.
      if (!isDelegationCancelStop(sink, held.heldBy, held.commandId, task.run_id)) continue
      const payload = { runId: heldRun.run_id, reason: 'delegation_cancel_preserves_user_queue' }
      const payloadSha256 = sha256Hex(canonicalJson(payload))
      const attempt = nextCommandAttempt(
        sink,
        `delegation-release-user:${heldRun.run_id}:${held.heldBy}:${held.seq}`,
        payloadSha256
      )
      let applied = attempt.accepted
      if (!applied) {
        const release = sink.execute({
          type: 'run.release_queue',
          commandId: attempt.commandId,
          actor: 'system',
          scope: 'system',
          at: now,
          payload,
          payloadSha256
        } as never)
        applied = release.kind === 'accepted' ||
          (release.kind === 'duplicate' && release.receipt.status === 'accepted')
      }
      if (applied && sink.getRun(heldRun.run_id)?.queueHeld !== true) {
        releasedRunIds.push(heldRun.run_id)
      } else {
        failedStop = true
      }
    }
  }
  const progressed = liveRequested || cancelledRunIds.length > 0 || releasedRunIds.length > 0 || wakeCancelled > 0
  if (progressed) {
    syncDelegationDeliveriesForParent(sink, parentRunId, { now, ...(input.pump ? { pump: input.pump } : {}) })
    input.pump?.()
  }
  // An already-requested ancestor re-drives its live stop, but that must not mask a descendant
  // whose new stop command was rejected: the caller needs a failure so it can retry.
  if (failedStop) {
    return { ok: false, code: 'invalid_request', message: '部分属于该任务的运行未能停止，需要重试' }
  }
  if (progressed) {
    let status: DelegationInterruptOutcome['status']
    if (liveRequested) status = 'interrupt_requested'
    else if (cancelledRunIds.length > 0) status = 'cancelled'
    else if (rootAfter && rootAfter.lifecycle === 'settled') status = 'settled'
    else if (rootAfter && rootAfter.lifecycle === 'failed') status = 'failed'
    else status = 'cancelled'
    return {
      ok: true,
      outcome: {
        runId: task.run_id,
        status,
        seq: latestSeq(sink),
        ...(cancelledRunIds.length > 0 ? { cancelledRunIds } : {}),
        ...(wakeCancelled > 0 ? { wakeCancelled } : {})
      }
    }
  }
  if (rootAfter && isTerminal(rootAfter.lifecycle)) {
    const status = rootAfter.lifecycle === 'settled' ? 'settled' : rootAfter.lifecycle === 'failed' ? 'failed' : 'cancelled'
    return { ok: true, outcome: { runId: task.run_id, status, seq: latestSeq(sink) } }
  }
  return { ok: false, code: 'invalid_request', message: '没有属于该任务且可停止的运行' }
}

export function delegationTaskForCaller(
  sink: EventSink,
  caller: AgentCallerIdentity,
  taskId: string,
  opts: { includeText?: boolean; maxChars?: number; textOffset?: number; now?: number } = {}
): { task: TaskSnapshot['view']; result?: TaskSnapshot['result']; snapshot?: TaskSnapshot } | DelegationTaskError {
  const resolved = resolveTaskForCaller(sink, caller, taskId)
  if (!resolved.ok) return { error: { code: resolved.code, message: resolved.message } }
  const snapshot = inspectTask(sink, resolved.task, opts)
  return { task: snapshot.view, ...(snapshot.result ? { result: snapshot.result } : {}), snapshot }
}
