import { lstatSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import type { OrchestrationCommand } from '../host-runtime/orchestration/orchestrator-commands'
import { grantExplicitlyRevoked } from '../host-runtime/orchestration/event-sink-queries'
import { deliveryGateReads } from '../host-runtime/orchestration/session-messaging-gate'
import { isTerminalRunLifecycle, TERMINAL_LIFECYCLE_SQL } from '../host-runtime/orchestration/run-transitions'
import { DELEGATION_WAKE_COMMAND_PREFIX } from '../host-runtime/orchestration/run-metadata'
import { DELEGATION_WAKE_REF_LIMIT, type PreparedBody, type RunLifecycleState, type RunProjectionRow } from '../host-runtime/orchestration/types'
import {
  backgroundWorkForRun,
  isActiveBackgroundTask,
  latestBackgroundWork,
  type BackgroundWork
} from '../shared/background-work'
import type {
  DelegationBlockerView,
  DelegationResultDelivery,
  DelegationResultView,
  DelegationTaskOutcome,
  DelegationTaskStatus,
  DelegationTaskView
} from '../shared/session-delegation-delivery'
import { traceArchiveTurnPath, trustedOwnedParent, type TraceArchive } from '../main/transcript-archive-paths'
import { projectPiRunStatus } from '../main/pi-task-status-store'

export const DELEGATION_WAKE_PREFIX = DELEGATION_WAKE_COMMAND_PREFIX
export const DELEGATION_WAKE_REF_PREFIX = 'delegation:'
export const CLAIM_RECEIPT_PREFIX = 'delegation-claim:'
export const NOTICE_RECEIPT_PREFIX = 'delegation-notice:'
const DELEGATION_CONSUME_COMMAND = 'delegation.consume'
export const MAX_WAKE_REFS = DELEGATION_WAKE_REF_LIMIT
const SUMMARY_CHARS = 160
const RESULT_BODY_LIMIT = 200_000
/** Wake prompts carry at most MAX_WAKE_REFS lines; bound how much stored body is read back. */
const WAKE_PROMPT_BODY_LIMIT = 64 * 1024
const ARCHIVE_MAX_BYTES = 32 * 1024 * 1024
const WAKE_REF_KEY_MAX_CHARS = 512

export interface DelegationRunRow {
  run_id: string
  session_key: string | null
  origin: string
  lifecycle: RunLifecycleState
  stop_state: string | null
  rev_seq: number
  intent_seq: number
  parent_run_id: string | null
  grant_id: string | null
  provider: string | null
  profile: string | null
  cwd: string | null
  prompt_preview: string | null
  intent_command_id: string | null
  permission_mode: string | null
  hop: number
  /** Managed wake refs projected from the recording command; null when the run is not such a wake. */
  delegation_refs?: string | null
}

export interface WakeRecord {
  runId: string
  lifecycle: RunLifecycleState
  stopState: string | null
  intentSeq: number
  commandId: string
  refs: string[]
  cancelReason: string | null
  prompt: string | null
}

export interface InternalBlocker {
  key: string
  kind: DelegationBlockerView['kind']
  questionId?: string
  requestId?: string
  runId?: string
  openedSeq?: number
  hint: string
}

export interface RefDetail {
  key: string
  kind: 'result' | 'question' | 'message'
  taskId: string
  version: string
  runId?: string
  outcome?: DelegationTaskOutcome
  summary?: string
  blockerKind?: InternalBlocker['kind']
  questionId?: string
  requestId?: string
  hint?: string
}

export interface TaskSnapshot {
  row: DelegationRunRow
  view: DelegationTaskView
  blockers: InternalBlocker[]
  pendingBlocker?: InternalBlocker
  result?: DelegationResultView
  resultKey?: string
  resultRunId?: string
  backgroundActive: number
  backgroundLost: boolean
}

export interface WakeCoverage {
  covered: Set<string>
  wakeByRef: Map<string, string>
  hasActiveWake: boolean
  queuedWakes: WakeRecord[]
  frozenWakes: WakeRecord[]
}

export function runRowById(sink: EventSink, runId: string): DelegationRunRow | undefined {
  return sink.handle.db
    .prepare(
      `SELECT run_id, session_key, origin, lifecycle, stop_state, rev_seq, intent_seq,
              parent_run_id, grant_id, provider, profile, cwd, prompt_preview, intent_command_id,
              permission_mode, COALESCE(hop, 0) AS hop
         FROM orch_p_run WHERE run_id = ?`
    )
    .get(runId) as DelegationRunRow | undefined
}

export function isDelegationWakeRow(row: Pick<DelegationRunRow, 'intent_command_id'>): boolean {
  return (row.intent_command_id ?? '').startsWith(DELEGATION_WAKE_PREFIX)
}

export function isDirectTaskRow(row: DelegationRunRow, parentRunId: string): boolean {
  if (row.parent_run_id !== parentRunId || row.origin !== 'agent') return false
  const commandId = row.intent_command_id ?? ''
  if (commandId.startsWith('agent-wake:')) return false
  if (commandId.startsWith('session-message:')) return false
  return true
}

export function directTasks(sink: EventSink, parentRunId: string): DelegationRunRow[] {
  const rows = sink.handle.db
    .prepare(
      `SELECT run_id, session_key, origin, lifecycle, stop_state, rev_seq, intent_seq,
              parent_run_id, grant_id, provider, profile, cwd, prompt_preview, intent_command_id,
              permission_mode, COALESCE(hop, 0) AS hop
         FROM orch_p_run
        WHERE parent_run_id = ? AND origin = 'agent'
        ORDER BY intent_seq ASC`
    )
    .all(parentRunId) as DelegationRunRow[]
  return rows.filter((row) => isDirectTaskRow(row, parentRunId))
}

export function workSubtree(sink: EventSink, taskId: string): DelegationRunRow[] {
  // A managed delegation wake is a result notification for its parent session, not work owned by
  // the task: counting it would keep a settled task waiting for, and let an interrupt cancel, a
  // wake whose refs belong to its children. Background continuations (agent-wake:background:) are
  // the run's own unfinished work and stay in the set. The walk still descends through wakes so
  // tasks a wake turn delegates remain in the subtree.
  return sink.handle.db
    .prepare(
      `WITH RECURSIVE work(run_id) AS (
         SELECT ?
         UNION
         SELECT r.run_id FROM orch_p_run r JOIN work w ON r.parent_run_id = w.run_id
          WHERE COALESCE(r.intent_command_id, '') NOT LIKE 'session-message:%'
       )
       SELECT r.run_id, r.session_key, r.origin, r.lifecycle, r.stop_state, r.rev_seq, r.intent_seq,
              r.parent_run_id, r.grant_id, r.provider, r.profile, r.cwd, r.prompt_preview,
              r.intent_command_id, r.permission_mode, COALESCE(r.hop, 0) AS hop
         FROM orch_p_run r JOIN work w ON w.run_id = r.run_id
        WHERE w.run_id = ?
           OR COALESCE(r.intent_command_id, '') NOT LIKE ?
        ORDER BY r.intent_seq ASC`
    )
    .all(taskId, taskId, `${DELEGATION_WAKE_PREFIX}%`) as DelegationRunRow[]
}

export function terminalEventForRun(sink: EventSink, runId: string): { seq: number; type: string; payload: Record<string, unknown> } | undefined {
  const row = sink.handle.db
    .prepare(
      `SELECT seq, type, payload FROM orch_event
        WHERE run_id = ?
          AND type IN ('run.settled', 'run.failed', 'run.cancelled', 'run.interrupted', 'run.rolled_back')
        ORDER BY seq DESC LIMIT 1`
    )
    .get(runId) as { seq: number; type: string; payload: string } | undefined
  if (row) {
    let payload: Record<string, unknown> = {}
    try {
      const parsed = JSON.parse(row.payload) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>
    } catch {
    }
    return { seq: row.seq, type: row.type, payload }
  }
  // Retention may have pruned every terminal event while the run projection remains. The terminal
  // seq and cancellation reason are durable on the row, so the version and cancel coverage survive.
  const projected = sink.handle.db
    .prepare('SELECT lifecycle, terminal_seq, cancel_reason FROM orch_p_run WHERE run_id = ?')
    .get(runId) as { lifecycle: string; terminal_seq: number | null; cancel_reason: string | null } | undefined
  if (!projected || projected.terminal_seq === null ||
      (projected.lifecycle !== 'settled' && projected.lifecycle !== 'failed' &&
        projected.lifecycle !== 'cancelled' && projected.lifecycle !== 'interrupted' &&
        projected.lifecycle !== 'rolled_back')) {
    return undefined
  }
  return {
    seq: Number(projected.terminal_seq),
    type: `run.${projected.lifecycle}`,
    payload: projected.cancel_reason === null ? {} : { reason: projected.cancel_reason }
  }
}

export function wakeCancelReason(sink: EventSink, runId: string): string | null {
  const terminal = terminalEventForRun(sink, runId)
  if (!terminal || terminal.type !== 'run.cancelled') return null
  return typeof terminal.payload.reason === 'string' ? terminal.payload.reason : null
}

export function parseRefKey(key: string): { kind: 'result' | 'question' | 'message'; taskId: string; version: string } | undefined {
  const first = key.indexOf(':')
  if (first <= 0) return undefined
  const kind = key.slice(0, first)
  if (kind !== 'result' && kind !== 'question' && kind !== 'message') return undefined
  const rest = key.slice(first + 1)
  const at = rest.lastIndexOf('@')
  if (at <= 0 || at === rest.length - 1) return undefined
  return { kind, taskId: rest.slice(0, at), version: rest.slice(at + 1) }
}

export function resultRefKey(taskId: string, version: number | string): string {
  return `result:${taskId}@${String(version)}`
}

export function questionRefKey(taskId: string, openedSeq: number): string {
  return `question:${taskId}@${String(openedSeq)}`
}

export function messageRefKey(taskId: string, requestId: string): string {
  return `message:${taskId}@${encodeURIComponent(requestId)}`
}

/**
 * Ref keys of a managed delegation wake, read from the run projection instead of the prompt. A
 * non-wake run, or an arbitrary agent-wake message whose prompt mentions ref lines, has none.
 */
function structuralWakeRefs(raw: string | null | undefined): string[] {
  if (!raw) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const refs: string[] = []
  const seen = new Set<string>()
  for (const item of parsed) {
    if (typeof item !== 'string' || item.length === 0 || item.length > WAKE_REF_KEY_MAX_CHARS || /\s/.test(item)) continue
    if (!parseRefKey(item) || seen.has(item)) continue
    seen.add(item)
    refs.push(item)
  }
  return refs
}

function oneLineSummary(text: string | undefined, max = SUMMARY_CHARS): string | undefined {
  if (!text) return undefined
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!collapsed) return undefined
  return collapsed.length > max ? collapsed.slice(0, max) : collapsed
}

function outcomeLabel(outcome: DelegationTaskOutcome | undefined): string {
  if (outcome === 'completed') return '完成'
  if (outcome === 'failed') return '失败'
  if (outcome === 'unknown') return '需核对'
  if (outcome === 'stopped') return '已停止'
  return '未知'
}

function blockerLine(blocker: InternalBlocker): string {
  const label = blocker.kind === 'approval' ? '等待审批（交用户，父 Agent 不代批）'
    : blocker.kind === 'message_approval' ? '等待消息审批（交用户）'
      : '问题待处理（原渠道或用户答复）'
  return `状态=${label}${blocker.runId ? ` 运行=${blocker.runId}` : ''}${blocker.questionId ? ` 问题=${blocker.questionId}` : ''}${blocker.requestId ? ` 请求=${blocker.requestId}` : ''}`
}

export function renderRefLine(detail: RefDetail): string {
  if (detail.kind === 'result') {
    const summary = detail.summary ? ` 摘要=${detail.summary}` : ' 正文=不可用（请读取子会话核对）'
    return `ref:${detail.key} 状态=${outcomeLabel(detail.outcome)}${detail.runId ? ` 尝试=${detail.runId}` : ''}${summary}`
  }
  const blocker: InternalBlocker = {
    key: detail.key,
    kind: detail.blockerKind ?? (detail.kind === 'question' ? 'question' : 'message_approval'),
    ...(detail.questionId ? { questionId: detail.questionId } : {}),
    ...(detail.requestId ? { requestId: detail.requestId } : {}),
    ...(detail.runId ? { runId: detail.runId } : {}),
    hint: detail.hint ?? ''
  }
  return `ref:${detail.key} ${blockerLine(blocker)}`
}

export function buildWakePrompt(details: readonly RefDetail[]): string {
  const lines = details.slice(0, MAX_WAKE_REFS).map(renderRefLine)
  return [
    '（委派结果通知）请按 taskId 读取并核验，本提示只带引用。',
    ...lines
  ].join('\n')
}

export function wakeRunsForParent(sink: EventSink, parentRunId: string): DelegationRunRow[] {
  return sink.handle.db
    .prepare(
      `SELECT run_id, session_key, origin, lifecycle, stop_state, rev_seq, intent_seq,
              parent_run_id, grant_id, provider, profile, cwd, prompt_preview, intent_command_id,
              permission_mode, delegation_refs, COALESCE(hop, 0) AS hop
         FROM orch_p_run
        WHERE parent_run_id = ? AND origin = 'agent' AND intent_command_id LIKE ?
        ORDER BY intent_seq ASC`
    )
    .all(parentRunId, `${DELEGATION_WAKE_PREFIX}%`) as DelegationRunRow[]
}

function storedBody(value: unknown, maxBytes: number): PreparedBody | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (raw.storage !== 'inline' && raw.storage !== 'external') return undefined
  if (typeof raw.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(raw.sha256)) return undefined
  if (typeof raw.bytes !== 'number' || !Number.isSafeInteger(raw.bytes) || raw.bytes < 0 || raw.bytes > maxBytes) return undefined
  if (raw.inline !== undefined && (raw.storage !== 'inline' || typeof raw.inline !== 'string')) return undefined
  return {
    storage: raw.storage,
    sha256: raw.sha256,
    bytes: raw.bytes,
    ...(typeof raw.inline === 'string' ? { inline: raw.inline } : {})
  }
}

function readStoredBody(sink: EventSink, value: unknown, maxBytes: number): string | undefined {
  const body = storedBody(value, maxBytes)
  if (!body) return undefined
  try {
    if (body.storage === 'inline') {
      if (body.inline === undefined || body.inline.length > body.bytes) return undefined
    } else {
      const path = sink.bodyStore.externalPath(body.sha256)
      trustedOwnedParent(dirname(sink.handle.orchestrationDir), path, false)
      const stat = lstatSync(path)
      if (!stat.isFile() || stat.size !== body.bytes) return undefined
    }
    // The body store verifies both the digest and UTF-8 byte length.
    return sink.bodyStore.readBody(body).toString('utf8')
  } catch {
    return undefined
  }
}

/** `run.intent_recorded` keeps only the body descriptor; the start effect owns the inline bytes. */
function readWakeSubmitBody(sink: EventSink, runId: string): string | undefined {
  const row = sink.handle.db
    .prepare(
      "SELECT payload FROM orch_outbox WHERE run_id = ? AND kind = 'provider.run.start' ORDER BY causation_seq DESC LIMIT 1"
    )
    .get(runId) as { payload?: string } | undefined
  if (!row?.payload) return undefined
  try {
    const payload = JSON.parse(row.payload) as { body?: unknown }
    return readStoredBody(sink, payload.body, WAKE_PROMPT_BODY_LIMIT)
  } catch {
    return undefined
  }
}

function parseWakeRoute(text: string): Record<string, unknown> & { prompt: string } | undefined {
  try {
    const route = JSON.parse(text) as Record<string, unknown> | null
    if (route && typeof route.prompt === 'string') return { ...route, prompt: route.prompt }
  } catch { /* Legacy display text is not a dispatch route. */ }
  return undefined
}

/** The projection can contain a newer body than the claimed start after the final ref check. */
export function readWakeRoute(sink: EventSink, run: RunProjectionRow) {
  const body = storedBody(run.body, WAKE_PROMPT_BODY_LIMIT)
  if (!body) return undefined
  const text = body.storage === 'inline' && body.inline === undefined
    ? readWakeSubmitBody(sink, run.runId)
    : readStoredBody(sink, body, WAKE_PROMPT_BODY_LIMIT)
  if (!text || Buffer.byteLength(text) !== body.bytes || sha256Hex(text) !== body.sha256) return undefined
  return parseWakeRoute(text)
}

function wakeEventText(
  sink: EventSink,
  runId: string,
  type: string,
  payload: Record<string, unknown>
): { text: string; complete: boolean } | undefined {
  const stored = readStoredBody(sink, payload.body, WAKE_PROMPT_BODY_LIMIT)
    ?? (type === 'run.intent_recorded' ? readWakeSubmitBody(sink, runId) : undefined)
  if (stored) return { text: parseWakeRoute(stored)?.prompt ?? stored, complete: true }
  for (const field of ['userTextPreview', 'promptPreview']) {
    const preview = payload[field]
    if (typeof preview === 'string' && preview.length > 0) return { text: preview, complete: false }
  }
  return undefined
}

/** Display text of a wake while its recorded body or preview is still present; never used for refs. */
export function wakePromptText(sink: EventSink, runId: string, initialPreview: string | null): { prompt: string | null } {
  const rows = sink.handle.db
    .prepare(
      `SELECT type, payload FROM orch_event
        WHERE run_id = ? AND type IN ('run.intent_recorded', 'run.queue_edited')
        ORDER BY seq ASC`
    )
    .all(runId) as Array<{ type: string; payload: string }>
  let prompt = initialPreview
  for (const row of rows) {
    let payload: Record<string, unknown> | null
    try {
      payload = JSON.parse(row.payload) as Record<string, unknown> | null
    } catch {
      continue
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) continue
    const source = wakeEventText(sink, runId, row.type, payload)
    if (!source) continue
    if (row.type === 'run.queue_edited') {
      prompt = source.text
      continue
    }
    if (source.complete || prompt === null) prompt = source.text
  }
  return { prompt }
}

export function buildWakeRecords(sink: EventSink, parentRunId: string): WakeRecord[] {
  return wakeRunsForParent(sink, parentRunId).map((row) => {
    const manifest = wakePromptText(sink, row.run_id, row.prompt_preview)
    return {
      runId: row.run_id,
      lifecycle: row.lifecycle,
      stopState: row.stop_state,
      intentSeq: row.intent_seq,
      commandId: row.intent_command_id ?? '',
      refs: structuralWakeRefs(row.delegation_refs),
      cancelReason: row.lifecycle === 'cancelled' ? wakeCancelReason(sink, row.run_id) : null,
      prompt: manifest.prompt
    }
  })
}

export function wakeGeneration(commandId: string, parentRunId: string): number {
  const prefix = `${DELEGATION_WAKE_PREFIX}${parentRunId}:`
  if (!commandId.startsWith(prefix)) return 0
  const parsed = Number.parseInt(commandId.slice(prefix.length), 10)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

function listedKeys(reason: string, prefix: string): string[] | undefined {
  if (!reason.startsWith(prefix)) return undefined
  const tail = reason.slice(prefix.length)
  if (!tail) return []
  return tail.split(',').map((part) => part.trim()).filter(Boolean)
}

interface CommandReceiptSummary {
  commandId: string
  status: string
  type: string
  payloadSha256: string
  resultSeq: number | null
}

function commandAttemptOf(baseCommandId: string, commandId: string): number {
  if (commandId === baseCommandId) return 0
  const prefix = `${baseCommandId}:`
  if (!commandId.startsWith(prefix)) return -1
  const suffix = commandId.slice(prefix.length)
  if (!/^[1-9]\d*$/.test(suffix)) return -1
  const parsed = Number.parseInt(suffix, 10)
  return Number.isSafeInteger(parsed) ? parsed : -1
}

export function commandReceiptAttempts(sink: EventSink, baseCommandId: string, actor = 'system'): CommandReceiptSummary[] {
  const rows = sink.handle.db
    .prepare(
      `SELECT command_id AS commandId, status, type, payload_sha256 AS payloadSha256,
              result_seq AS resultSeq
         FROM orch_command
        WHERE actor = ?
          AND (command_id = ? OR (command_id >= ? AND command_id < ?))`
    )
    .all(actor, baseCommandId, `${baseCommandId}:`, `${baseCommandId}:\uFFFF`) as CommandReceiptSummary[]
  return rows.filter((row) => commandAttemptOf(baseCommandId, row.commandId) >= 0)
}

export interface CommandAttempt {
  commandId: string
  /** True when an accepted receipt for this exact payload already covers the command. */
  accepted: boolean
}

/**
 * Resolves the command id for a deterministic system command that may be retried after a recorded
 * rejection (for example a rolled-back commit). A rejected receipt is not an applied effect: reusing
 * its id would become a permanent duplicate rejection, so the attempt advances to the next suffix
 * derived from the receipts already recorded, with no fixed attempt cap. An accepted receipt for the
 * same payload is reused so repeated calls stay idempotent. An accepted receipt for a different
 * payload is not a rejection to step past either: reuse its command id with `accepted: false` so the
 * sink reports the payload conflict instead of applying a second acceptance under a new attempt id.
 */
export function nextCommandAttempt(
  sink: EventSink,
  baseCommandId: string,
  payloadSha256: string,
  actor = 'system',
  minAcceptedSeq?: number
): CommandAttempt {
  const rows = commandReceiptAttempts(sink, baseCommandId, actor)
  // A deterministic delegation id can be reused after the previous delegation and child were
  // deleted. Accepted receipts committed before the current acceptance belong to that deleted
  // generation: they must not satisfy this generation, but their ids stay occupied.
  const belongsToCurrentGeneration = (row: CommandReceiptSummary): boolean => {
    if (minAcceptedSeq === undefined || row.status !== 'accepted') return true
    if (typeof row.resultSeq !== 'number') return true
    return row.resultSeq > minAcceptedSeq
  }
  const accepted = rows.find((row) =>
    row.status === 'accepted' && row.payloadSha256 === payloadSha256 && belongsToCurrentGeneration(row))
  if (accepted) return { commandId: accepted.commandId, accepted: true }
  const conflicting = rows.find((row) => row.status === 'accepted' && belongsToCurrentGeneration(row))
  if (conflicting) return { commandId: conflicting.commandId, accepted: false }
  let maxAttempt = -1
  for (const row of rows) {
    const attempt = commandAttemptOf(baseCommandId, row.commandId)
    if (attempt > maxAttempt) maxAttempt = attempt
  }
  return {
    commandId: maxAttempt < 0 ? baseCommandId : `${baseCommandId}:${maxAttempt + 1}`,
    accepted: false
  }
}

function consumeReceipt(sink: EventSink, commandId: string): boolean {
  return commandReceiptAttempts(sink, commandId).some((row) =>
    row.status === 'accepted' && row.type === DELEGATION_CONSUME_COMMAND)
}

export function claimReceipt(sink: EventSink, refKey: string): boolean {
  return consumeReceipt(sink, `${CLAIM_RECEIPT_PREFIX}${refKey}`)
}

export function noticeReceipt(sink: EventSink, refKey: string): boolean {
  return consumeReceipt(sink, `${NOTICE_RECEIPT_PREFIX}${refKey}`)
}

function nextBlocker(sink: EventSink, parentRunId: string, blockers: InternalBlocker[]): InternalBlocker | undefined {
  if (blockers.length === 0) return undefined
  // Cancelling the last ref stores the consumption on the wake instead of a separate receipt.
  // A queued, failed or merely withdrawn wake does not prove the waiter received its blocker.
  const cancelled = sink.handle.db.prepare(
    `SELECT cancel_reason, delegation_refs FROM orch_p_run
      WHERE parent_run_id = ? AND origin = 'agent' AND lifecycle = 'cancelled'
        AND cancel_reason GLOB 'delegation_notice_consumed:*'`
  ).all(parentRunId) as Array<{ cancel_reason: string; delegation_refs: string | null }>
  const consumed = new Set<string>()
  for (const row of cancelled) {
    const refs = structuralWakeRefs(row.delegation_refs)
    for (const key of listedKeys(row.cancel_reason, 'delegation_notice_consumed:') ?? []) {
      if (refs.includes(key)) consumed.add(key)
    }
  }
  return blockers.find(({ key }) => !consumed.has(key) && !noticeReceipt(sink, key))
}

/** True when the latest notice consumption attempt was recorded as a rejected withdrawal, not consumed. */
export function noticeReceiptRejected(sink: EventSink, refKey: string): boolean {
  const rows = commandReceiptAttempts(sink, `${NOTICE_RECEIPT_PREFIX}${refKey}`)
  return rows.length > 0 && !rows.some((row) => row.status === 'accepted')
}

export function computeWakeCoverage(sink: EventSink, records: readonly WakeRecord[]): WakeCoverage {
  const covered = new Set<string>()
  const wakeByRef = new Map<string, string>()
  let hasActiveWake = false
  const queuedWakes: WakeRecord[] = []
  const frozenWakes: WakeRecord[] = []
  for (const record of records) {
    const terminal = isTerminalRunLifecycle(record.lifecycle)
    const stopping = record.stopState === 'requested'
    const active = !terminal && !stopping
    if (active) hasActiveWake = true
    if (record.lifecycle === 'queued' && !terminal && !stopping) queuedWakes.push(record)
    else if (active && record.lifecycle !== 'queued') frozenWakes.push(record)
    const add = (key: string): void => {
      covered.add(key)
      if (!wakeByRef.has(key)) wakeByRef.set(key, record.runId)
    }
    if (active) {
      for (const key of record.refs) add(key)
      continue
    }
    // Only a still-live wake that is stopping freezes its refs. A cancelled wake keeps its own
    // stop_state because cancelling a queued wake is a stop; its cancel reason decides coverage.
    if (stopping && !terminal) {
      for (const key of record.refs) add(key)
      continue
    }
    if (record.lifecycle === 'cancelled') {
      const reason = record.cancelReason ?? ''
      // A merged wake hands its refs to the replacement generation. If that replacement failed to
      // submit, the old refs must stay pending instead of being covered by the abandoned record.
      // A queued wake whose edit failed before dispatch was never delivered either; release its refs
      // so the next sync can rebuild a wake with only the still-valid ones.
      if (reason === 'delegation_wake_merged' || reason.startsWith('delegation_wake_merged:') || reason === 'delegation_wake_recheck_failed') continue
      const consumed = listedKeys(reason, 'delegation_notice_consumed:')
        ?? listedKeys(reason, 'delegation_result_consumed:')
        ?? listedKeys(reason, 'delegation_notice_withdrawn:')
      if (consumed !== undefined) {
        for (const key of consumed) add(key)
        continue
      }
      const cancelled = listedKeys(reason, 'delegation_cancelled:')
        ?? listedKeys(reason, 'delegation_revoked:')
        ?? listedKeys(reason, 'delegation_taken_over:')
      if (cancelled !== undefined) {
        const taskIds = new Set(cancelled)
        for (const key of record.refs) {
          const parsed = parseRefKey(key)
          if (parsed && taskIds.has(parsed.taskId)) add(key)
        }
        continue
      }
      for (const key of record.refs) add(key)
      continue
    }
    for (const key of record.refs) add(key)
  }
  for (const record of records) {
    for (const key of record.refs) {
      if (claimReceipt(sink, key) || noticeReceipt(sink, key)) covered.add(key)
    }
  }
  return { covered, wakeByRef, hasActiveWake, queuedWakes, frozenWakes }
}

export function wakeRecordStarted(sink: EventSink, record: Pick<WakeRecord, 'runId' | 'lifecycle'>): boolean {
  if (record.lifecycle === 'dispatched' || record.lifecycle === 'settled' ||
      record.lifecycle === 'interrupted' || record.lifecycle === 'rolled_back') {
    return true
  }
  if (record.lifecycle === 'recorded' || record.lifecycle === 'queued') return false
  if (sink.handle.db
    .prepare("SELECT 1 FROM orch_event WHERE run_id = ? AND type = 'run.dispatched' LIMIT 1")
    .get(record.runId)) return true
  // Admission alone is not dispatch: only a dispatched run has started handing the prompt off.
  if (record.lifecycle === 'admitted') return false
  // Retention prunes the dispatch events of a failed/cancelled run while the terminal event stays
  // as its stream head. Absence of run.dispatched only proves the wake never started
  // while none of the run's events could have been pruned; once pruning passed the intent seq, the
  // durable turn delivery decides: a pre-dispatch outcome is recorded as not_sent, and a queued
  // stop with unconfirmed steer evidence as unknown. Neither proves dispatch.
  const row = sink.handle.db
    .prepare(
      `SELECT r.intent_seq AS intentSeq, t.delivery AS delivery
         FROM orch_p_run r LEFT JOIN orch_p_turn t ON t.run_id = r.run_id
        WHERE r.run_id = ?`
    )
    .get(record.runId) as { intentSeq: number | null; delivery: string | null } | undefined
  if (!row || row.intentSeq === null) return false
  const prunedThrough = Number(sink.getMeta('pruned_through') ?? '0')
  if (!Number.isFinite(prunedThrough) || prunedThrough <= row.intentSeq) return false
  return row.delivery === 'accepted' || row.delivery === 'pending'
}

export function wakeRefState(sink: EventSink, parentRunId: string, refKey: string): {
  covered: boolean
  wakeRunId?: string
  started?: boolean
  delivered?: boolean
} {
  const records = buildWakeRecords(sink, parentRunId)
  const coverage = computeWakeCoverage(sink, records)
  const wakeRunId = coverage.wakeByRef.get(refKey)
  const record = records.find((candidate) => candidate.runId === wakeRunId)
  const started = record ? wakeRecordStarted(sink, record) : false
  if (claimReceipt(sink, refKey)) {
    return {
      covered: true,
      delivered: true,
      ...(wakeRunId ? { wakeRunId } : {}),
      ...(started ? { started: true } : {})
    }
  }
  if (!coverage.covered.has(refKey)) {
    return noticeReceipt(sink, refKey) ? { covered: true, delivered: false } : { covered: false }
  }
  // Coverage also retains refs of terminal wakes that never started so a failed or cancelled
  // pre-dispatch wake cannot be rebuilt forever. Only a live wake that is not stopping or a wake
  // that actually started is a delivery handoff; notice receipts and stopping or failed/cancelled
  // pre-dispatch wakes are not.
  const noticed = noticeReceipt(sink, refKey)
  const delivered = !noticed && records.some((candidate) =>
    candidate.refs.includes(refKey) &&
    ((!isTerminalRunLifecycle(candidate.lifecycle) && candidate.stopState !== 'requested') ||
      wakeRecordStarted(sink, candidate))
  )
  return {
    covered: true,
    delivered,
    ...(wakeRunId ? { wakeRunId } : {}),
    ...(started ? { started: true } : {})
  }
}

function insideUserData(userDataDir: string, ref: string): string | undefined {
  if (!ref) return undefined
  if (isAbsolute(ref)) return undefined
  const root = resolve(userDataDir)
  const target = resolve(root, ref)
  const rel = relative(root, target)
  if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`)) return undefined
  try {
    trustedOwnedParent(root, target, false)
  } catch (error) {
    // A missing parent cannot escape the root; let the existence check report it as unavailable.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return target
    return undefined
  }
  return target
}

function ownedTurnItems(turnRecord: Record<string, unknown>, runId: string): Array<Record<string, unknown>> {
  if (!Array.isArray(turnRecord.items)) return []
  const owned: Array<Record<string, unknown>> = []
  for (const raw of turnRecord.items as unknown[]) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const item = raw as Record<string, unknown>
    const owner = item.runId
    // Archive fixtures omit runId inside a matched turn; an explicit foreign runId is never this run's result.
    if (owner === undefined || owner === null || owner === '' || owner === runId) owned.push(item)
  }
  return owned
}

function visibleModelText(item: Record<string, unknown>): item is Record<string, unknown> & { stage: 'text' | 'text_delta'; text: string } {
  // Legacy archive fixtures omit `kind`; real events always carry it. Anything else is not visible assistant text.
  if (item.kind !== undefined && item.kind !== 'model') return false
  if (item.stage !== 'text' && item.stage !== 'text_delta') return false
  if (item.agentId != null || item.parentToolUseId != null) return false
  if (typeof item.text !== 'string') return false
  // A clear event retracts streamed text with an empty replacement and must stay visible.
  return item.text.length > 0 || replacesStreamedText(item)
}

function runtimeMetadataOf(item: Record<string, unknown>): Record<string, unknown> | undefined {
  const runtime = item.runtimeMetadata
  return runtime && typeof runtime === 'object' && !Array.isArray(runtime)
    ? runtime as Record<string, unknown>
    : undefined
}

function replacesStreamedText(item: Record<string, unknown>): boolean {
  if (item.stage !== 'text' || typeof item.messageId !== 'string' || item.messageId.length === 0) return false
  return runtimeMetadataOf(item)?.replacesStreamedText === true
}

/** OpenCode response parts carry the message's authoritative final text, even when no streamed text remains. */
function authoritativeResponseParts(item: Record<string, unknown>): boolean {
  if (item.stage !== 'text' || typeof item.messageId !== 'string' || item.messageId.length === 0) return false
  return runtimeMetadataOf(item)?.source === 'opencode_response_parts'
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

interface TraceTextGroup {
  parts: string[]
  /** Whether a delta streamed for this message since its last authoritative replacement. */
  streamed: boolean
  /** Text already retracted or authoritatively settled; a stale snapshot must not duplicate or restore it. */
  retracted: Set<string>
}

function traceTextGroup(): TraceTextGroup {
  return { parts: [], streamed: false, retracted: new Set() }
}

function traceItemsText(items: readonly Record<string, unknown>[]): string {
  const messageIdOf = (item: Record<string, unknown>): string | undefined =>
    typeof item.messageId === 'string' && item.messageId.length > 0 ? item.messageId : undefined
  const codexItemIdOf = (item: Record<string, unknown>): string | undefined => {
    const runtime = item.runtimeMetadata
    if (!runtime || typeof runtime !== 'object' || Array.isArray(runtime)) return undefined
    const id = (runtime as Record<string, unknown>).codexItemId
    return typeof id === 'string' && id.length > 0 ? id : undefined
  }
  const groups: TraceTextGroup[] = []
  const byIdentity = new Map<string, TraceTextGroup>()
  let anonymous: TraceTextGroup | undefined
  for (const item of items) {
    if (!visibleModelText(item)) {
      // Anonymous chunks carry no identity to rejoin, so tool, thinking, harness or subagent
      // events end their contiguous group. Identified messages keep their group by identity.
      anonymous = undefined
      continue
    }
    const messageId = messageIdOf(item)
    const codexItemId = codexItemIdOf(item)
    // Identified messages keep one group in first-seen order, so a replacement or delta for
    // another message cannot split or reorder text already streaming.
    const identity = messageId !== undefined || codexItemId !== undefined
      ? JSON.stringify([messageId ?? null, codexItemId ?? null])
      : undefined
    let group: TraceTextGroup
    if (identity === undefined) {
      if (!anonymous) {
        anonymous = traceTextGroup()
        groups.push(anonymous)
      }
      group = anonymous
    } else {
      const existing = byIdentity.get(identity)
      if (existing) {
        group = existing
      } else {
        group = traceTextGroup()
        byIdentity.set(identity, group)
        groups.push(group)
      }
      anonymous = undefined
    }
    if (item.stage === 'text_delta') {
      group.parts.push(item.text)
      group.streamed = true
      continue
    }
    const replacement = replacesStreamedText(item) || authoritativeResponseParts(item)
    const current = group.streamed || replacement ? group.parts.join('') : ''
    if (replacement) {
      // An authoritative replacement covers the whole message: retract every prior part and
      // their concatenation in place, so a stale snapshot cannot restore any of them.
      for (const part of group.parts) {
        if (part.length > 0) group.retracted.add(part)
      }
      if (current.length > 0) group.retracted.add(current)
      if (item.text.length > 0) group.retracted.add(item.text)
      group.parts.splice(0, group.parts.length, item.text)
      group.streamed = false
    } else if (!group.retracted.has(item.text) && item.text !== current) {
      if (current.length > 0 && current.startsWith(item.text)) {
        // A late snapshot only repeats a prefix already visible; settle it so a later clear cannot restore it.
        group.retracted.add(item.text)
      } else if (current.length > 0 && item.text.startsWith(current)) {
        // A cumulative snapshot supersedes the streamed prefix it covers.
        for (const part of group.parts) {
          if (part.length > 0) group.retracted.add(part)
        }
        group.retracted.add(current)
        group.parts.splice(0, group.parts.length, item.text)
      } else {
        // Legacy archives repeat streamed deltas as a final snapshot without replacesStreamedText,
        // and a stale snapshot must not restore text that was already retracted.
        group.parts.push(item.text)
      }
    }
  }
  const texts = groups
    .map((group) => group.parts.join(''))
    .filter((text) => text.length > 0)
  if (texts.length === 0) {
    for (const item of items) {
      if (item.kind === 'harness' && item.stage === 'result' && item.isError !== true && typeof item.text === 'string' && item.text.length > 0) {
        texts.push(item.text)
        break
      }
    }
  }
  return texts.join('\n\n')
}

export interface ResultContentRead {
  text?: string
  unavailableReason?: string
  backgroundActive: number
  backgroundUnresolved: boolean
  textTruncated?: boolean
  nextTextOffset?: number | null
}

function readArchiveResult(
  sink: EventSink,
  runId: string,
  ref: string,
  includeText: boolean,
  ledgerRunId = runId
): ResultContentRead {
  const unavailable = { backgroundActive: 0, backgroundUnresolved: false, unavailableReason: 'result_body_unavailable' }
  const path = insideUserData(dirname(sink.handle.orchestrationDir), ref)
  if (!path) return { ...unavailable, unavailableReason: 'result_body_path_rejected' }
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size > ARCHIVE_MAX_BYTES) return unavailable
    const archive = JSON.parse(readFileSync(path, 'utf8')) as Partial<TraceArchive> | null
    if (!Array.isArray(archive?.turns)) return unavailable
    const turn = archive.turns.find(candidate => candidate?.runId === runId)
    if (!turn || !Array.isArray(turn.items)) return unavailable
    const items = ownedTurnItems({ items: turn.items }, runId)
    if (items.length === 0 && turn.items.length > 0) return unavailable
    const latest = latestBackgroundWork(items as Array<{ backgroundWork?: BackgroundWork }>)
    let scoped = latest && backgroundWorkForRun(latest, runId)
    if (scoped && (scoped.providerId === 'pi' || scoped.providerId === 'rotom')) {
      const run = sink.getRun(ledgerRunId)
      const { providerId, sessionId, cwd } = archive
      const userDataDir = dirname(sink.handle.orchestrationDir)
      if (run && providerId === scoped.providerId && providerId === run.provider && cwd && cwd === run.cwd &&
          sessionId && (!archive.externalSessionId || archive.externalSessionId === sessionId) &&
          (turn.agentProfileId ?? null) === run.profile &&
          path === traceArchiveTurnPath(userDataDir, cwd, sessionId, providerId, turn)) {
        scoped = projectPiRunStatus({ userDataDir, providerId, cwd, sessionId, agentProfileId: run.profile }, runId, scoped)
      }
    }
    const backgroundActive = scoped?.tasks.filter(isActiveBackgroundTask).length ?? 0
    // Qoder marks the foreground monitor's rows unconfirmed even when the
    // session keeps watching. Only its explicit loss event proves a disconnect.
    const lost = !backgroundActive && (scoped?.providerId === 'pi' || scoped?.providerId === 'rotom') && scoped.tasks.some(task =>
      task.state === 'lost' || task.state === 'unknown' || task.status === 'unconfirmed')
    return {
      backgroundActive,
      backgroundUnresolved: Boolean(lost) || items.some(item => item.stage === 'runtime:background_unresolved'),
      ...(includeText ? { text: traceItemsText(items) } : {})
    }
  } catch {
    return unavailable
  }
}

function resultForRun(sink: EventSink, runId: string, includeText: boolean): ResultContentRead {
  const contentRef = sink.getTurnByRunId(runId)?.contentRef
  const unavailable = { backgroundActive: 0, backgroundUnresolved: false, unavailableReason: 'result_body_unavailable' }
  if (!contentRef) return unavailable
  if (!contentRef.trimStart().startsWith('{')) return readArchiveResult(sink, runId, contentRef, includeText)

  // The recorder keeps the exact reply in the body store. A linked archive
  // contributes live background status only, never a replacement answer.
  let background: ResultContentRead = { backgroundActive: 0, backgroundUnresolved: false }
  try {
    const body = JSON.parse(contentRef) as { backgroundArchive?: { path?: unknown; runId?: unknown } }
    const ref = body.backgroundArchive
    if (ref !== undefined) {
      if (typeof ref?.path !== 'string' || typeof ref.runId !== 'string' || !ref.runId ||
          (ref.runId !== runId && ref.runId !== sink.getRun(runId)?.appRunId)) {
        return { ...unavailable, backgroundUnresolved: true }
      }
      background = readArchiveResult(sink, ref.runId, ref.path, false, runId)
      if (background.unavailableReason) return { ...background, backgroundUnresolved: true }
    }
    if (!includeText) return background
    const text = readStoredBody(sink, body, ARCHIVE_MAX_BYTES)
    return text === undefined ? { ...unavailable, ...background } : { ...background, text }
  } catch {
    return unavailable
  }
}

export function readResultContent(
  sink: EventSink,
  runId: string,
  opts: { includeText?: boolean; maxChars?: number; textOffset?: number } = {}
): ResultContentRead {
  const content = resultForRun(sink, runId, opts.includeText !== false)
  if (content.text === undefined) return content
  const { backgroundActive, backgroundUnresolved } = content
  let rawText = content.text
  const sourceTruncated = rawText.length > RESULT_BODY_LIMIT
  if (sourceTruncated) {
    let limit = RESULT_BODY_LIMIT
    const last = rawText.charCodeAt(limit - 1)
    const next = rawText.charCodeAt(limit)
    // Do not retain half of a surrogate pair when the cap falls between its code units.
    if (isHighSurrogate(last) && isLowSurrogate(next)) limit -= 1
    rawText = rawText.slice(0, limit)
  }
  let offset = Math.max(0, opts.textOffset ?? 0)
  // A cursor left inside a surrogate pair starts after it rather than returning or repeating
  // half of the character.
  if (offset > 0 && offset < rawText.length &&
      isLowSurrogate(rawText.charCodeAt(offset)) && isHighSurrogate(rawText.charCodeAt(offset - 1))) {
    offset += 1
  }
  const maxChars = Math.max(1, opts.maxChars ?? rawText.length)
  let end = Math.min(rawText.length, offset + maxChars)
  if (end < rawText.length && isHighSurrogate(rawText.charCodeAt(end - 1)) && isLowSurrogate(rawText.charCodeAt(end))) {
    // Never split a surrogate pair across pages. A one-unit budget cannot back off without
    // stalling, so it keeps the pair whole.
    end -= 1
    if (end <= offset) end = Math.min(rawText.length, offset + 2)
  }
  const slice = rawText.slice(offset, end)
  const hasMore = end < rawText.length
  return {
    text: slice,
    backgroundActive,
    backgroundUnresolved,
    textTruncated: sourceTruncated || hasMore,
    nextTextOffset: hasMore ? end : null
  }
}

function takeoverRun(sink: EventSink, task: DelegationRunRow): DelegationRunRow | undefined {
  if (!task.session_key) return undefined
  return sink.handle.db
    .prepare(
      `SELECT run_id, session_key, origin, lifecycle, stop_state, rev_seq, intent_seq,
              parent_run_id, grant_id, provider, profile, cwd, prompt_preview, intent_command_id,
              permission_mode, COALESCE(hop, 0) AS hop
         FROM orch_p_run
        WHERE session_key = ? AND origin IN ('local', 'remote') AND intent_seq > ?
        ORDER BY intent_seq ASC LIMIT 1`
    )
    .get(task.session_key, task.intent_seq) as DelegationRunRow | undefined
}

function resultOutcome(row: DelegationRunRow): DelegationTaskOutcome {
  if (row.lifecycle === 'settled') return 'completed'
  if (row.lifecycle === 'failed') return 'failed'
  return 'stopped'
}

function deliveryFor(sink: EventSink, parentRunId: string, refKey: string, status: DelegationTaskStatus): DelegationResultDelivery {
  if (claimReceipt(sink, refKey)) return { state: 'confirmed' }
  const ref = wakeRefState(sink, parentRunId, refKey)
  const revoked = status === 'revoked' || status === 'taken_over'
  if (ref.covered && ref.delivered && (!revoked || ref.started)) {
    return { state: 'delivered', ...(ref.wakeRunId ? { wakeRunId: ref.wakeRunId } : {}) }
  }
  if (revoked) return { state: 'revoked' }
  return { state: 'pending' }
}

export function inspectTask(
  sink: EventSink,
  row: DelegationRunRow,
  opts: {
    includeText?: boolean
    maxChars?: number
    textOffset?: number
    now?: number
    coverage?: WakeCoverage
  } = {}
): TaskSnapshot {
  const db = sink.handle.db
  const session = row.session_key ? sink.getSession(row.session_key) : undefined
  const work = workSubtree(sink, row.run_id)
  const activeWork = work.filter((candidate) => !isTerminalRunLifecycle(candidate.lifecycle))
  const activeRunIds = activeWork.map((candidate) => candidate.run_id)
  const grant = row.grant_id ? deliveryGateReads(sink.handle).getGrant(row.grant_id) : undefined
  const revoked = Boolean(row.grant_id && (!grant || grantExplicitlyRevoked(grant)))
  const takeover = takeoverRun(sink, row)
  const parentRunId = row.parent_run_id ?? ''
  const blockers: InternalBlocker[] = []
  if (activeRunIds.length > 0) {
    const placeholders = activeRunIds.map(() => '?').join(',')
    const interactions = db
      .prepare(
        `SELECT run_id, question_id, kind, opened_seq FROM orch_p_interaction
          WHERE state = 'open' AND run_id IN (${placeholders})
          ORDER BY opened_seq ASC`
      )
      .all(...activeRunIds) as Array<{ run_id: string; question_id: string; kind: string; opened_seq: number }>
    for (const interaction of interactions) {
      const isApproval = interaction.kind === 'permission' || interaction.kind === 'approval'
      blockers.push({
        key: questionRefKey(row.run_id, interaction.opened_seq),
        kind: isApproval ? 'approval' : 'question',
        questionId: interaction.question_id,
        runId: interaction.run_id,
        openedSeq: interaction.opened_seq,
        hint: isApproval ? '审批交用户处理，父 Agent 不代批' : '问题需通过原渠道或用户处理'
      })
    }
    // A descendant run may live in another session, so its approval row is scoped by the run id
    // rather than by the root task's session key. Surfacing it does not grant the parent any
    // approval authority: the blocker stays answerable only by the user through the original caller.
    const now = opts.now ?? Date.now()
    const pending = db
      .prepare(
        `SELECT request_id, run_id FROM orch_p_message_request
          WHERE run_id IN (${placeholders})
            AND status = 'awaiting_approval' AND expires_at > ?
          ORDER BY rowid ASC`
      )
      .all(...activeRunIds, now) as Array<{ request_id: string; run_id: string }>
    for (const request of pending) {
      blockers.push({
        key: messageRefKey(row.run_id, request.request_id),
        kind: 'message_approval',
        requestId: request.request_id,
        runId: request.run_id,
        hint: '消息审批交用户处理'
      })
    }
  }
  // A task's result belongs to its own run. Descendants are child delegations that deliver to
  // their own parent, so their terminal runs must not become this task's result.
  let resultRow: DelegationRunRow | undefined
  let resultVersion = 0
  const ownRow = work.find((candidate) => candidate.run_id === row.run_id)
  if (ownRow && isTerminalRunLifecycle(ownRow.lifecycle)) {
    const terminal = terminalEventForRun(sink, ownRow.run_id)
    resultRow = ownRow
    resultVersion = terminal?.seq ?? ownRow.rev_seq
  }
  const claimedResultKey = resultRow ? resultRefKey(row.run_id, resultVersion) : undefined
  const resultClaimed = Boolean(claimedResultKey && claimReceipt(sink, claimedResultKey))
  const withheld = !resultClaimed && (revoked || Boolean(takeover))
  let backgroundActive = 0
  let backgroundLost = false
  let resultText: string | undefined
  let resultUnavailable: string | undefined
  let resultTruncated = false
  let nextTextOffset: number | null = null
  if (resultRow) {
    const content = readResultContent(sink, resultRow.run_id, {
      includeText: opts.includeText === true && !withheld,
      maxChars: opts.maxChars ?? 8000,
      textOffset: opts.textOffset ?? 0
    })
    backgroundActive = content.backgroundActive
    backgroundLost = content.backgroundUnresolved
    if (opts.includeText && content.text !== undefined) {
      resultText = content.text
      resultTruncated = Boolean(content.textTruncated)
      nextTextOffset = content.nextTextOffset ?? null
    }
    if (content.unavailableReason) resultUnavailable = content.unavailableReason
    if (backgroundLost) resultUnavailable = 'background_unresolved'
  }
  let status: DelegationTaskStatus
  let waitingFor: DelegationTaskView['waitingFor'] = 'none'
  if (withheld) status = revoked ? 'revoked' : 'taken_over'
  else if (blockers.length > 0) status = 'blocked'
  else if (activeWork.length > 0) {
    status = 'waiting'
    waitingFor = 'work'
  } else if (backgroundActive > 0 && !backgroundLost) {
    status = 'waiting'
    waitingFor = 'background'
  } else if (resultRow) {
    status = backgroundLost ? 'unknown' : resultOutcome(resultRow)
  } else {
    status = 'waiting'
  }
  const includeResult = Boolean(resultRow) && !(status === 'waiting' || status === 'blocked' || status === 'stopped') && !(
    activeWork.length > 0 && status !== 'taken_over' && status !== 'revoked'
  )
  let result: DelegationResultView | undefined
  let resultKey: string | undefined
  if (resultRow && includeResult) {
    resultKey = resultRefKey(row.run_id, resultVersion)
    result = {
      runId: resultRow.run_id,
      version: resultVersion,
      outcome: backgroundLost ? 'unknown' : resultOutcome(resultRow),
      ...(opts.includeText && resultText !== undefined ? { text: resultText } : {}),
      ...(opts.includeText && resultText !== undefined ? { textTruncated: resultTruncated, nextTextOffset } : {}),
      ...(resultUnavailable ? { unavailableReason: resultUnavailable } : {}),
      delivery: deliveryFor(sink, parentRunId, resultKey, status)
    }
  }
  // Surface a blocker the parent has not been notified about yet; an already-receipted sibling
  // stays open and blocks the task, but returning it again would hide the newly consumed one.
  const pendingBlocker = nextBlocker(sink, parentRunId, blockers)
  const first = pendingBlocker ?? blockers[0]
  const blockerView: DelegationBlockerView | undefined = first ? {
    kind: first.kind,
    ...(first.questionId ? { questionId: first.questionId } : {}),
    ...(first.requestId ? { requestId: first.requestId } : {}),
    ...(first.runId ? { runId: first.runId } : {}),
    canAnswer: false,
    hint: first.hint
  } : undefined
  const view: DelegationTaskView = {
    taskId: row.run_id,
    parentRunId,
    parentSessionKey: parentRunId ? sink.getRun(parentRunId)?.sessionKey ?? null : null,
    sessionKey: row.session_key,
    title: session?.title ?? row.prompt_preview ?? null,
    status,
    activeRunIds,
    waitingFor,
    backgroundActive,
    ...(result ? { result } : {}),
    ...(blockerView ? { blocker: blockerView } : {})
  }
  return {
    row,
    view,
    blockers,
    ...(pendingBlocker ? { pendingBlocker } : {}),
    ...(result ? { result } : {}),
    ...(resultKey ? { resultKey } : {}),
    ...(resultRow ? { resultRunId: resultRow.run_id } : {}),
    backgroundActive,
    backgroundLost
  }
}

export function refDetailForSnapshot(snapshot: TaskSnapshot, key: string): RefDetail | undefined {
  const parsed = parseRefKey(key)
  if (!parsed || parsed.taskId !== snapshot.row.run_id) return undefined
  if (parsed.kind === 'result') {
    if (snapshot.view.status !== 'completed' && snapshot.view.status !== 'failed' && snapshot.view.status !== 'unknown') {
      return undefined
    }
    if (!snapshot.result || !snapshot.resultKey || snapshot.resultKey !== key) return undefined
    return {
      key,
      kind: 'result',
      taskId: snapshot.row.run_id,
      version: parsed.version,
      runId: snapshot.result.runId,
      outcome: snapshot.result.outcome,
      ...(snapshot.result.text !== undefined ? { summary: oneLineSummary(snapshot.result.text) ?? undefined } : {})
    }
  }
  if (snapshot.view.status !== 'blocked') return undefined
  const blocker = snapshot.blockers.find((candidate) => candidate.key === key)
  if (!blocker) return undefined
  return {
    key,
    kind: parsed.kind,
    taskId: snapshot.row.run_id,
    version: parsed.version,
    ...(blocker.runId ? { runId: blocker.runId } : {}),
    blockerKind: blocker.kind,
    ...(blocker.questionId ? { questionId: blocker.questionId } : {}),
    ...(blocker.requestId ? { requestId: blocker.requestId } : {}),
    hint: blocker.hint
  }
}

export function refDetailForResult(snapshot: TaskSnapshot): RefDetail | undefined {
  if (!snapshot.result || !snapshot.resultKey) return undefined
  return refDetailForSnapshot(snapshot, snapshot.resultKey)
}

export function refDetailForBlocker(snapshot: TaskSnapshot, blocker: InternalBlocker): RefDetail {
  return {
    key: blocker.key,
    kind: blocker.kind === 'question' || blocker.kind === 'approval' ? 'question' : 'message',
    taskId: snapshot.row.run_id,
    version: parseRefKey(blocker.key)?.version ?? '',
    ...(blocker.runId ? { runId: blocker.runId } : {}),
    blockerKind: blocker.kind,
    ...(blocker.questionId ? { questionId: blocker.questionId } : {}),
    ...(blocker.requestId ? { requestId: blocker.requestId } : {}),
    hint: blocker.hint
  }
}

export function cancelReasonForRemoved(
  sink: EventSink,
  parentClosed: boolean,
  removedKeys: readonly string[],
  snapshots: ReadonlyMap<string, TaskSnapshot>,
  claimKeys: ReadonlySet<string>,
  taskScoped = false
): string {
  if (parentClosed) return 'delegation_revoked'
  // A result whose own run settled while the task is blocked or waiting is progress, not a final
  // consumable result. Withdrawing it from a wake must release the ref so a later terminal wake can
  // still deliver it, instead of covering it as a delivered notice.
  const deferredKeys = new Set(removedKeys.filter((key) => {
    if (claimReceipt(sink, key) || noticeReceipt(sink, key)) return false
    const parsed = parseRefKey(key)
    if (!parsed || parsed.kind !== 'result') return false
    const snapshot = snapshots.get(parsed.taskId)
    if (!snapshot || snapshot.row.run_id !== parsed.taskId) return false
    return snapshot.view.status === 'blocked' || snapshot.view.status === 'waiting'
  }))
  if (deferredKeys.size === removedKeys.length && removedKeys.length > 0) return 'delegation_wake_merged'
  const effectiveKeys = removedKeys.filter((key) => !deferredKeys.has(key))
  const scoped = taskScoped || deferredKeys.size > 0
  const claimList = effectiveKeys.filter((key) => claimKeys.has(key) || claimReceipt(sink, key))
  if (claimList.length === effectiveKeys.length && claimList.length > 0) {
    return `delegation_result_consumed:${claimList.join(',')}`
  }
  const noticeKeys = new Set(effectiveKeys.filter((key) => noticeReceipt(sink, key)))
  if (effectiveKeys.length > 0 && effectiveKeys.every((key) => claimList.includes(key) || noticeKeys.has(key))) {
    return `delegation_notice_consumed:${effectiveKeys.join(',')}`
  }
  const taskIds = new Set<string>()
  const revokedTaskIds = new Set<string>()
  const takenOverTaskIds = new Set<string>()
  const statuses = new Set<DelegationTaskStatus>()
  for (const key of effectiveKeys) {
    const parsed = parseRefKey(key)
    if (!parsed) continue
    const snapshot = snapshots.get(parsed.taskId)
    if (!snapshot) continue
    taskIds.add(parsed.taskId)
    statuses.add(snapshot.view.status)
    if (snapshot.view.status === 'revoked') revokedTaskIds.add(parsed.taskId)
    else if (snapshot.view.status === 'taken_over') takenOverTaskIds.add(parsed.taskId)
  }
  if (taskIds.size === 1 && statuses.has('stopped')) {
    return `delegation_cancelled:${[...taskIds][0]}`
  }
  // Only tasks that are actually revoked or taken over may be covered by that reason; another
  // task's stale ref in the same wake must leave its still-valid refs deliverable.
  if (revokedTaskIds.size > 0) {
    return scoped ? `delegation_revoked:${[...revokedTaskIds].join(',')}` : 'delegation_revoked'
  }
  if (takenOverTaskIds.size > 0) {
    return scoped ? `delegation_taken_over:${[...takenOverTaskIds].join(',')}` : 'delegation_taken_over'
  }
  if (effectiveKeys.length > 0) return `delegation_notice_withdrawn:${effectiveKeys.join(',')}`
  return 'delegation_notice_withdrawn'
}

export function cancelWakeRun(sink: EventSink, wakeRunId: string, reason: string, now: number): boolean {
  if (sink.isWriteIndeterminate()) return false
  const row = runRowById(sink, wakeRunId)
  if (!row || isTerminalRunLifecycle(row.lifecycle)) return false
  if (row.lifecycle === 'admitted' || row.lifecycle === 'dispatched') return false
  const baseCommandId = `delegation-wake-stop:${wakeRunId}:${sha256Hex(Buffer.from(reason, 'utf8')).slice(0, 12)}`
  // The recorded-wake payload must stay stable across retries: embedding `now` made a retry after a
  // rolled-back commit a sticky command_payload_conflict.
  const payload = row.lifecycle === 'recorded'
    ? { runId: wakeRunId, step: 'cancelled' as const, reason }
    : { runId: wakeRunId, reason }
  const payloadSha256 = sha256Hex(canonicalJson(payload))
  // A rejected receipt is not an applied cancellation; step past it like edit/submit/consume do.
  const attempt = nextCommandAttempt(sink, baseCommandId, payloadSha256)
  if (!attempt.accepted) {
    const result = sink.execute({
      type: row.lifecycle === 'recorded' ? 'run.effect_result' : 'run.stop',
      commandId: attempt.commandId,
      actor: 'system',
      scope: 'system',
      at: now,
      payload,
      payloadSha256
    } as OrchestrationCommand)
    if (result.kind === 'rejected') return false
    if (result.kind === 'duplicate' && result.receipt.status !== 'accepted') return false
  }
  // Only a row that actually reached the cancelled lifecycle proves the cancellation took effect.
  return sink.getRun(wakeRunId)?.lifecycle === 'cancelled'
}

function queuedWakeRefsMatch(sink: EventSink, wakeRunId: string, keys: readonly string[]): boolean {
  const row = sink.handle.db
    .prepare('SELECT lifecycle, delegation_refs FROM orch_p_run WHERE run_id = ?')
    .get(wakeRunId) as { lifecycle: string; delegation_refs: string | null } | undefined
  if (!row || row.lifecycle !== 'queued') return false
  const refs = structuralWakeRefs(row.delegation_refs)
  return refs.length === keys.length && refs.every((key, index) => key === keys[index])
}

export function editWakeRun(
  sink: EventSink,
  wakeRunId: string,
  details: readonly RefDetail[],
  now: number
): boolean {
  if (sink.isWriteIndeterminate()) return false
  const row = sink.getRun(wakeRunId)
  if (!row || row.lifecycle !== 'queued') return false
  const prompt = buildWakePrompt(details)
  const kept = details.slice(0, MAX_WAKE_REFS)
  const keys = kept.map((detail) => detail.key)
  const route = readWakeRoute(sink, row)
  if (!route || canonicalJson(route.delegationRefs) !== canonicalJson(row.delegationRefs)) return false
  const body = sink.bodyStore.prepareBody(canonicalJson({ ...route, prompt, delegationRefs: keys }))
  const payload = {
    runId: wakeRunId,
    promptPreview: prompt.slice(0, 200),
    userTextPreview: prompt.slice(0, 512),
    delegationRefs: keys,
    body
  }
  // The kept ref set alone cannot identify an edit: a queued wake can return to an earlier set
  // after another merge, and reusing that command id would make the edit a duplicate receipt.
  const baseCommandId = `delegation-wake-edit:${wakeRunId}:${row.revSeq}:${sha256Hex(Buffer.from(keys.join('|'), 'utf8')).slice(0, 16)}`
  const payloadSha256 = sha256Hex(canonicalJson(payload))
  // A recorded rejection (for example a rolled-back commit) is not an applied edit. Step past
  // those receipts so a later sync can retry instead of being pinned to an old rejection forever.
  const attempt = nextCommandAttempt(sink, baseCommandId, payloadSha256)
  if (attempt.accepted) return queuedWakeRefsMatch(sink, wakeRunId, keys)
  const result = sink.execute({
    type: 'run.queue_edit',
    commandId: attempt.commandId,
    actor: 'system',
    scope: 'system',
    at: now,
    payload,
    payloadSha256
  } as OrchestrationCommand)
  if (result.kind === 'accepted') return queuedWakeRefsMatch(sink, wakeRunId, keys)
  if (result.kind !== 'duplicate' || result.receipt.status !== 'accepted') return false
  return queuedWakeRefsMatch(sink, wakeRunId, keys)
}

export function writeClaimReceipt(
  sink: EventSink,
  refKey: string,
  resultRunId: string,
  now: number
): { written: boolean; already: boolean } {
  if (claimReceipt(sink, refKey)) return { written: true, already: true }
  if (sink.isWriteIndeterminate()) return { written: false, already: false }
  const row = runRowById(sink, resultRunId)
  if (!row || !isTerminalRunLifecycle(row.lifecycle)) return { written: false, already: false }
  const parentRunId = row.parent_run_id ?? resultRunId
  const payload = { parentRunId, refKey, resultRunId }
  const payloadSha256 = sha256Hex(canonicalJson(payload))
  const baseCommandId = `${CLAIM_RECEIPT_PREFIX}${refKey}`
  const attempt = nextCommandAttempt(sink, baseCommandId, payloadSha256)
  if (attempt.accepted) return { written: true, already: true }
  const result = sink.execute({
    type: DELEGATION_CONSUME_COMMAND,
    commandId: attempt.commandId,
    actor: 'system',
    scope: 'system',
    at: now,
    payload,
    payloadSha256
  } as OrchestrationCommand)
  if (result.kind === 'accepted') return { written: true, already: false }
  if (result.kind === 'duplicate' && result.receipt.status === 'accepted') return { written: true, already: true }
  return { written: false, already: false }
}

/**
 * A blocker's task is still active, so it has no terminal run a claim receipt can anchor to. The
 * parent may also be active while another wake occupies the delivery slot, so this records the
 * consumed notice as its own delegation consumption event instead of touching either run's state.
 */
export function writeNoticeReceipt(
  sink: EventSink,
  parentRunId: string,
  refKey: string,
  now: number
): boolean {
  if (noticeReceipt(sink, refKey)) return true
  if (sink.isWriteIndeterminate()) return false
  const row = runRowById(sink, parentRunId)
  if (!row) return false
  const payload = { parentRunId, refKey }
  const payloadSha256 = sha256Hex(canonicalJson(payload))
  const baseCommandId = `${NOTICE_RECEIPT_PREFIX}${refKey}`
  const attempt = nextCommandAttempt(sink, baseCommandId, payloadSha256)
  if (attempt.accepted) return true
  const result = sink.execute({
    type: DELEGATION_CONSUME_COMMAND,
    commandId: attempt.commandId,
    actor: 'system',
    scope: 'system',
    at: now,
    payload,
    payloadSha256
  } as OrchestrationCommand)
  return result.kind === 'accepted' || (result.kind === 'duplicate' && result.receipt.status === 'accepted')
}

export function isWakeRunCancellable(row: DelegationRunRow | undefined): boolean {
  if (!row || isTerminalRunLifecycle(row.lifecycle)) return false
  if (row.stop_state === 'requested') return false
  return row.lifecycle !== 'admitted' && row.lifecycle !== 'dispatched'
}

export function activeTaskRowsForSession(sink: EventSink, sessionKey: string): DelegationRunRow[] {
  return sink.handle.db
    .prepare(
      `SELECT run_id, session_key, origin, lifecycle, stop_state, rev_seq, intent_seq,
              parent_run_id, grant_id, provider, profile, cwd, prompt_preview, intent_command_id,
              permission_mode, COALESCE(hop, 0) AS hop
         FROM orch_p_run
        WHERE session_key = ? AND lifecycle NOT IN ${TERMINAL_LIFECYCLE_SQL}
        ORDER BY intent_seq ASC`
    )
    .all(sessionKey) as DelegationRunRow[]
}

export { oneLineSummary, outcomeLabel, isTerminalRunLifecycle }
