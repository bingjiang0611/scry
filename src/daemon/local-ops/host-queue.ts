import { randomUUID } from 'node:crypto'
import { canonicalJson, sha256Hex } from '../../host-runtime/orchestration/canonical-json'
import type { EventSink } from '../../host-runtime/orchestration/event-sink'
import { findNativeSession } from '../../host-runtime/orchestration/native-session-lookup'
import { readHandoffSynced } from '../../host-runtime/orchestration/provider-session-records'
import { isManagedDelegationWake, normalizeDelegationWakeRefs } from '../../host-runtime/orchestration/run-metadata'
import {
  MAX_PAYLOAD_BYTES,
  PROMPT_PREVIEW_MAX_CHARS,
  USER_TEXT_PREVIEW_MAX_CHARS,
  type PreparedBody
} from '../../host-runtime/orchestration/types'
import { startsWithSlashCommand } from '../../shared/conversation'
import { hostQueueEntries, type HostQueueAnswer, type HostQueueRow, type HostSteerEvidence } from '../../shared/host-queue'
import type { DaemonLocalOpGroup } from './deps'
import { readRunIdArgument } from './run-id-argument'

interface HostQueueRequest {
  /** The App's own session id; also the projection key for non-native sessions. */
  sessionId: string
  providerId?: string
  agentProfileId?: string | null
  cwd?: string
}

type QueueRow = Omit<HostQueueRow, 'queueHeld' | 'promptText' | 'attachmentCount' | 'steerState' | 'steerEvidence'> & {
  queueHeld: number | null
  body: string | null
  pendingStart: string | null
  intentCommandId: string | null
  ownerActor: string
  scope: string
  intentDigest: string | null
  grantId: string | null
  delegationRefs: string | null
  steerState: string | null
  steerEvidence: string | null
}

// The projection holds a descriptor. The pending start owns the bytes that will actually run.
const queueRows = `SELECT r.run_id AS runId, r.session_key AS sessionKey, r.lifecycle, r.queue_position AS queuePosition,
       r.queue_held AS queueHeld, r.origin, r.intent_seq AS intentSeq, r.prompt_preview AS promptPreview,
       r.queue_steer_state AS steerState, r.queue_steer_evidence AS steerEvidence, r.body,
       r.owner_actor AS ownerActor, r.scope, r.intent_command_id AS intentCommandId, r.intent_detail_sha256 AS intentDigest,
       r.grant_id AS grantId, r.delegation_refs AS delegationRefs, o.payload AS pendingStart
  FROM orch_p_run r LEFT JOIN orch_outbox o
    ON o.run_id = r.run_id AND o.kind = 'provider.run.start' AND o.state = 'pending'`

function isDelegationNotice(row: QueueRow): boolean {
  if (row.origin !== 'agent' || row.scope !== 'system' || !row.delegationRefs ||
      !isManagedDelegationWake(row.ownerActor, row.intentCommandId ?? '')) return false
  try { return normalizeDelegationWakeRefs(JSON.parse(row.delegationRefs)) !== null }
  catch { return false }
}

/**
 * D1: the queue lives on the host, so the App asks for it instead of reconstructing one from what it
 * happens to have sent. The App knows a session by its own id, provider and cwd — not by the
 * projection's `native:<digest>` key — so the daemon resolves the key with the same lookup the
 * catalog uses, and only then reads the rows.
 *
 * A session the projection has never seen answers with an empty queue: "nothing queued" is the truth
 * for a session that has not run yet.
 */
export const hostQueueLocalOps: DaemonLocalOpGroup = (deps) => ({
  'agent:hostQueue': async (input: unknown): Promise<HostQueueAnswer> => {
    const request = readRequest(input)
    const reader = deps.orchestrationReader?.()
    if (!reader) throw new Error('orchestration_unavailable')
    const bound = findNativeSession(reader, {
      sessionId: request.sessionId,
      provider: request.providerId ?? 'legacy_unknown',
      profile: request.agentProfileId ?? null,
      cwd: request.cwd
    })
    // No binding and no row of its own means the projection has never seen this session: the queue
    // is unknown. Saying "empty" there would be a guess, and a queue is a promise about dispatch.
    const own = bound ? undefined : reader.getSession(request.sessionId)
    const sessionKey = bound?.sessionKey ?? own?.sessionKey ?? null
    if (!sessionKey) return { resolved: false, entries: [] }
    const rows = reader.handle.db.prepare(`${queueRows} WHERE r.session_key = ? AND r.lifecycle = 'queued'`)
      .all(sessionKey) as QueueRow[]
    // The shared ordering decides the order, so the App and a device cannot disagree.
    return {
      resolved: true,
      entries: hostQueueEntries(
        rows.map((row) => {
          const text = queuedInput(row)
          return {
            ...row,
            ...(isDelegationNotice(row) ? { delegationNotice: true as const, promptPreview: null } : {}),
            queueHeld: row.queueHeld === 1,
            promptText: text?.prompt ?? null,
            attachmentCount: text?.attachments ?? 0,
            steerState: row.steerState === 'pending' || row.steerState === 'unknown' ? row.steerState : null,
            steerEvidence: readSteerEvidence(row.steerEvidence)
          }
        }),
        sessionKey
      )
    }
  }
})

/** The projection stores the receipt as JSON; a row written by an older host simply has none. */
function readSteerEvidence(raw: string | null): HostSteerEvidence | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as HostSteerEvidence
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

function readRequest(input: unknown): HostQueueRequest {
  const value = (input ?? {}) as Record<string, unknown>
  const sessionId = value.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 512) throw new Error('invalid_session_id')
  const providerId = value.providerId
  if (providerId !== undefined && (typeof providerId !== 'string' || providerId.length > 128)) throw new Error('invalid_provider_id')
  const cwd = value.cwd
  if (cwd !== undefined && (typeof cwd !== 'string' || cwd.length > 4096 || cwd.includes('\0'))) throw new Error('invalid_cwd')
  const agentProfileId = value.agentProfileId
  if (agentProfileId !== undefined && agentProfileId !== null && typeof agentProfileId !== 'string') throw new Error('invalid_agent_profile_id')
  return {
    sessionId,
    ...(providerId === undefined ? {} : { providerId }),
    ...(agentProfileId === undefined ? {} : { agentProfileId }),
    ...(cwd === undefined ? {} : { cwd })
  }
}

/**
 * F: the highest turn a Provider session was already given. Absent (`resolved: false`) means the
 * projection has no such session, so the caller handovers the whole history — never "zero turns".
 */
export const handoffCursorLocalOps: DaemonLocalOpGroup = (deps) => ({
  'agent:handoffCursor': async (input: unknown) => {
    const value = (input ?? {}) as { providerId?: unknown; nativeSessionId?: unknown; profile?: unknown; cwd?: unknown }
    if (typeof value.providerId !== 'string' || value.providerId.length === 0) throw new Error('invalid_provider_id')
    if (typeof value.nativeSessionId !== 'string' || value.nativeSessionId.length === 0) {
      throw new Error('invalid_native_session_id')
    }
    if (value.profile !== undefined && typeof value.profile !== 'string') throw new Error('invalid_profile')
    if (value.cwd !== undefined && typeof value.cwd !== 'string') throw new Error('invalid_cwd')
    const reader = deps.orchestrationReader?.()
    if (!reader) throw new Error('orchestration_unavailable')
    const db = (reader as { handle?: { db?: unknown } }).handle?.db
    if (!db) throw new Error('orchestration_unavailable')
    const syncedThroughOrdinal = readHandoffSynced(db as never, {
      provider: value.providerId,
      profile: value.profile as string | undefined,
      cwd: value.cwd as string | undefined,
      nativeSessionId: value.nativeSessionId
    })
    return { resolved: syncedThroughOrdinal !== null, syncedThroughOrdinal }
  }
})

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
/** Bound on the exact text handed back for editing: larger prompts stay preview-only. */
const MAX_INLINE_PROMPT_TEXT = 16_384

function routedDetail(raw: string): Record<string, unknown> | null {
  try {
    const detail: unknown = JSON.parse(raw)
    return detail && typeof detail === 'object' && !Array.isArray(detail) &&
      ('providerId' in detail || 'provider' in detail || 'prompt' in detail || 'attachments' in detail)
      ? detail as Record<string, unknown> : null
  } catch { return null }
}

function queuedInput(row: QueueRow): { prompt: string | null; attachments: number; detail: Record<string, unknown> | null } | null {
  if (row.origin !== 'local' && row.origin !== 'remote' && row.origin !== 'user') return null
  if (row.grantId || row.delegationRefs || row.intentCommandId?.startsWith('agent-wake:') ||
      row.intentCommandId?.startsWith('session-message:approval:')) return null
  try {
    const projected: PreparedBody | null = row.body ? JSON.parse(row.body) : null
    const start: { body?: PreparedBody } | null = row.pendingStart ? JSON.parse(row.pendingStart) : null
    if (!start && (row.pendingStart !== null || row.intentDigest || !projected || projected.sha256 !== undefined)) return null
    const body = start ? start.body : projected
    // Legacy submissions may have only previews. Never reconstruct a lost routing body from one.
    if (!body && !projected && !row.intentDigest) return { prompt: null, attachments: 0, detail: null }
    if (!body || body.storage !== 'inline' || typeof body.inline !== 'string') return null
    const inline = body.inline
    if (inline.length === 0 || inline.length > MAX_INLINE_PROMPT_TEXT) return null
    if (start || body.sha256 !== undefined || body.bytes !== undefined) {
      if (body.sha256 !== sha256Hex(inline) || body.bytes !== Buffer.byteLength(inline) ||
          projected?.sha256 !== body.sha256 || projected.bytes !== body.bytes || projected.storage !== body.storage) return null
    }
    const detail = routedDetail(inline)
    if (!detail) return { prompt: inline, attachments: 0, detail: null }
    if (detail.prompt !== undefined && typeof detail.prompt !== 'string') return null
    return { prompt: detail.prompt ?? '', attachments: Array.isArray(detail.attachments) ? detail.attachments.length : 0, detail }
  } catch { return null }
}

/** D1: the shared shape both queue-edit and queue-reorder answer with. */
type QueueWriteResult = { ok: true } | { ok: false; reason: string }

function executeQueueCommand(
  sink: unknown,
  command: { type: string; commandId: string; actor: string; scope: string; at: number; payload: Record<string, unknown> }
): QueueWriteResult {
  if (!sink || typeof sink !== 'object' || !('execute' in sink)) {
    return { ok: false, reason: 'orchestration_unavailable' }
  }
  const payload = command.payload
  const result = (sink as unknown as { execute: (input: unknown) => { kind: string; reason?: string } }).execute({
    ...command, payload, payloadSha256: sha256Hex(canonicalJson(payload))
  })
  return result.kind === 'rejected' ? { ok: false, reason: result.reason ?? 'queue_write_rejected' } : { ok: true }
}

/**
 * D1: reordering and editing the user's queue are host writes, not renderer state. Both carry the
 * exact run ids they act on and answer with a receipt; the App re-reads the queue afterwards rather
 * than assuming the write landed.
 */
export const queueEditLocalOps: DaemonLocalOpGroup = (deps) => ({
  'agent:steerQueuedRun': async (input: unknown) => {
    // D1: two host decisions. Step 1 holds the entry and refuses a Provider that cannot steer before
    // anything changes; step 2 applies the live run's own answer, which decides whether the entry is
    // cancelled, put back in its place, or kept held as "receipt unknown".
    // D1: the text is the host's to read from the queued entry; a caller cannot cancel one message
    // and inject another.
    const value = (input ?? {}) as { runId?: unknown; liveRunId?: unknown; messageId?: unknown }
    if (typeof value.runId !== 'string' || !RUN_ID.test(value.runId)) throw new Error('invalid_run_id')
    if (typeof value.liveRunId !== 'string' || !RUN_ID.test(value.liveRunId)) throw new Error('invalid_live_run_id')
    if (typeof value.messageId !== 'string' || value.messageId.length === 0 || value.messageId.length > 256) {
      throw new Error('invalid_message_id')
    }
    const steer = deps.steerQueuedRun
    if (!steer) throw new Error('steer_unavailable')
    const reader = deps.orchestrationReader?.()
    if (!reader) throw new Error('orchestration_unavailable')
    // The App knows the run by the id its trace carries, which is not the id the projection keys
    // runs by. The host owns both ids, so it resolves the live run itself: the run this session is
    // actually running, and the caller's id only when the projection agrees with it.
    const db = reader.handle.db
    const known = db.prepare('SELECT 1 FROM orch_p_run WHERE run_id = ?').get(value.liveRunId) !== undefined
    const queuedSession = db.prepare('SELECT session_key AS key FROM orch_p_run WHERE run_id = ?')
      .get(value.runId) as { key: string | null } | undefined
    const active = queuedSession?.key
      ? db.prepare('SELECT active_run_id AS id FROM orch_p_session WHERE session_key = ?')
        .get(queuedSession.key) as { id: string | null } | undefined
      : undefined
    const liveRunId = known ? value.liveRunId as string : active?.id ?? null
    if (!liveRunId) return { ok: false, reason: 'no_live_run' }
    return await steer({ runId: value.runId, liveRunId, messageId: value.messageId })
  },
  'agent:reorderQueuedRun': async (input: unknown): Promise<QueueWriteResult> => {
    const value = (input ?? {}) as { sessionId?: unknown; order?: unknown }
    if (typeof value.sessionId !== 'string' || value.sessionId.length === 0 || value.sessionId.length > 512) {
      throw new Error('invalid_session_id')
    }
    if (!Array.isArray(value.order) || value.order.length > 200 ||
        value.order.some((runId) => typeof runId !== 'string' || !RUN_ID.test(runId))) {
      throw new Error('invalid_order')
    }
    const reader = deps.orchestrationReader?.()
    if (!reader) throw new Error('orchestration_unavailable')
    const bound = findNativeSession(reader as never, { sessionId: value.sessionId, provider: 'legacy_unknown', profile: null, cwd: undefined })
    const own = bound ? undefined : (reader as { getSession?: (key: string) => { sessionKey: string } | undefined }).getSession?.(value.sessionId)
    const sessionKey = bound?.sessionKey ?? own?.sessionKey
    if (!sessionKey) return { ok: false, reason: 'unknown_session' }
    return executeQueueCommand(reader, {
      type: 'run.queue_reorder', commandId: `reorder:${sessionKey}:${Date.now()}`, actor: 'system', scope: 'system',
      at: Date.now(), payload: { sessionKey, order: value.order as string[] }
    })
  },
  'agent:editQueuedRun': async (input: unknown): Promise<QueueWriteResult> => {
    const value = (input ?? {}) as { runId?: unknown; prompt?: unknown }
    if (typeof value.runId !== 'string' || !RUN_ID.test(value.runId)) throw new Error('invalid_run_id')
    if (typeof value.prompt !== 'string' || value.prompt.length === 0 || value.prompt.length > 100_000) {
      throw new Error('invalid_prompt')
    }
    const reader = deps.orchestrationReader?.()
    if (!reader || !('execute' in reader) || !('bodyStore' in reader)) return { ok: false, reason: 'orchestration_unavailable' }
    const sink = reader as EventSink
    const row = sink.handle.db.prepare(`${queueRows} WHERE r.run_id = ?`).get(value.runId) as QueueRow | undefined
    if (!row) return { ok: false, reason: 'invalid_target' }
    if (row.lifecycle !== 'queued' || row.steerState) return { ok: false, reason: 'illegal_transition' }
    const original = queuedInput(row)
    if (!original || (!original.detail && routedDetail(value.prompt))) return { ok: false, reason: 'invalid_target' }
    if (startsWithSlashCommand(value.prompt) && row.sessionKey && sink.getSession(row.sessionKey)?.conversationId) {
      return { ok: false, reason: '统一对话仅支持普通文本，不支持 slash 命令' }
    }
    const text = original.detail ? JSON.stringify({ ...original.detail, prompt: value.prompt }) : value.prompt
    const payload = {
      runId: value.runId,
      promptPreview: value.prompt.slice(0, PROMPT_PREVIEW_MAX_CHARS),
      userTextPreview: value.prompt.slice(0, USER_TEXT_PREVIEW_MAX_CHARS),
      body: sink.bodyStore.prepareBody(text)
    }
    if (payload.body.storage === 'inline' && Buffer.byteLength(canonicalJson(payload)) > MAX_PAYLOAD_BYTES) {
      payload.body = sink.bodyStore.prepareBody(text, true)
    }
    return executeQueueCommand(sink, {
      type: 'run.queue_edit', commandId: `queue-edit:${value.runId}:${randomUUID()}`, actor: 'system', scope: 'system',
      at: Date.now(), payload
    })
  }
})

/**
 * D1: a stop holds the queue, so the queue needs an explicit "go" to resume. The op carries only a run
 * id; whether that run is queued and held is the authority's decision, not this handler's.
 */
export const queueReleaseLocalOps: DaemonLocalOpGroup = (deps) => ({
  'agent:releaseQueuedRun': async (input: unknown) => {
    const runId = readRunIdArgument(input)
    const value = (input ?? {}) as { reason?: unknown }
    const sink = deps.orchestrationReader?.()
    if (!sink || !('execute' in sink)) throw new Error('orchestration_unavailable')
    const reason = typeof value.reason === 'string' && value.reason ? value.reason : undefined
    const payload = { runId, ...(reason ? { reason } : {}) }
    const commandId = `release:${runId}:${Date.now()}`
    // P4 has no `user` actor: a host-initiated command is `system`, exactly like the rollback write.
    // The human intent is the trusted IPC call this handler serves, not a forged actor string.
    const result = (sink as unknown as { execute: (command: unknown) => { kind: string; reason?: string } }).execute({
      type: 'run.release_queue',
      commandId,
      actor: 'system',
      scope: 'system',
      at: Date.now(),
      payload,
      payloadSha256: sha256Hex(canonicalJson(payload))
    })
    // The release is a write with a receipt: the caller must see whether the authority accepted it.
    return result.kind === 'rejected' ? { ok: false, reason: result.reason ?? 'release_rejected' } : { ok: true }
  },
  /**
   * D1: deleting an entry the user asked to delete. A queued run has no process, so the authority's
   * own stop decision cancels it and nothing else happens; a held or "receipt unknown" entry is a state
   * the user is allowed to leave, which is why this is not the device `stop` path (that one only knows
   * ledger runs, and its missing-entry answer would look like a refusal).
   */
  'agent:removeQueuedRun': async (input: unknown) => {
    const runId = readRunIdArgument(input)
    const sink = deps.orchestrationReader?.()
    if (!sink || !('execute' in sink)) throw new Error('orchestration_unavailable')
    const payload = { runId, reason: 'removed_from_queue' }
    const result = (sink as unknown as { execute: (command: unknown) => { kind: string; reason?: string } }).execute({
      type: 'run.stop',
      commandId: `queue-remove:${runId}:${Date.now()}`,
      actor: 'system',
      scope: 'system',
      at: Date.now(),
      payload,
      payloadSha256: sha256Hex(canonicalJson(payload))
    })
    return result.kind === 'rejected' ? { ok: false, reason: result.reason ?? 'remove_rejected' } : { ok: true }
  }
})
