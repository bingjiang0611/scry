import { canonicalJson, sha256Hex } from '../../host-runtime/orchestration/canonical-json'
import type { EventSink } from '../../host-runtime/orchestration/event-sink'
import { findNativeSession, type SessionReader } from '../../host-runtime/orchestration/native-session-lookup'
import { readBoundNativeSession } from '../../host-runtime/orchestration/provider-session-records'
import { isTerminalRunLifecycle } from '../../host-runtime/orchestration/run-transitions'
import type { RunProjectionRow, SessionProjectionRow } from '../../host-runtime/orchestration/types'
import type { RemoteIntentRouting } from '../../main/remote/host-controller'
import { permissionEffect, permissionEffectWithinCaller } from '../../shared/permission-policy'
import { isProviderId } from '../../shared/provider'
import { isRotomAgentProfileId } from '../../shared/runtime-provider'
import { isAgentPermissionMode } from '../../shared/runtime-types'
import { restartBackgroundNoteKey, restartSourceRunId, takeRestartBackgroundNote } from '../restart-background-note'
import { withTrustedRun } from '../trusted-run'
import type { DaemonLocalGroupDeps, DaemonLocalOpGroup } from './deps'

/**
 * A missing terminal event leaves the outcome unknown. Explicit continuation must first
 * verify progress and must use the same authority as the source run.
 */
export const CONTINUE_AFTER_RESTART_PROMPT = '先核实上次后台任务的结果，再继续未完成的工作。'

interface SessionRef {
  sessionId: string
  providerId?: string
  agentProfileId?: string | null
  cwd?: string
}

function readRef(input: unknown): SessionRef {
  const value = (input ?? {}) as Record<string, unknown>
  const sessionId = value.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 512) throw new Error('invalid_session_id')
  const providerId = value.providerId
  if (providerId !== undefined && (typeof providerId !== 'string' || providerId.length > 128)) throw new Error('invalid_provider_id')
  const cwd = value.cwd
  if (cwd !== undefined && (typeof cwd !== 'string' || cwd.length > 4096 || cwd.includes('\0'))) throw new Error('invalid_cwd')
  const agentProfileId = value.agentProfileId
  if (agentProfileId !== undefined && agentProfileId !== null && typeof agentProfileId !== 'string') {
    throw new Error('invalid_agent_profile_id')
  }
  return {
    sessionId,
    ...(providerId === undefined ? {} : { providerId }),
    ...(agentProfileId === undefined ? {} : { agentProfileId }),
    ...(cwd === undefined ? {} : { cwd })
  }
}

const CONTINUE_PREFIX = 'restart-continue:'

function resolveSessionKey(
  reader: SessionReader,
  ref: SessionRef
): string | undefined {
  const bound = findNativeSession(reader, {
    sessionId: ref.sessionId,
    provider: ref.providerId ?? 'legacy_unknown',
    profile: ref.agentProfileId ?? null,
    cwd: ref.cwd
  })
  return bound?.sessionKey ?? reader.getSession(ref.sessionId)?.sessionKey
}

function restartRoute(sink: EventSink, session: SessionProjectionRow, sourceId: string | null) {
  const source = sourceId ? sink.getRun(sourceId) : undefined
  const { provider, profile, cwd, sessionKey } = session
  if (!source || source.scope !== 'local' || source.origin !== 'local' || !isTerminalRunLifecycle(source.lifecycle) ||
      source.sessionKey !== sessionKey || !isProviderId(provider) || !cwd || session.conversationId ||
      session.archivedAt !== null || source.provider !== provider || source.profile !== profile || source.cwd !== cwd) {
    return { reason: 'restart_source_mismatch' } as const
  }
  if ((provider === 'rotom' && !isRotomAgentProfileId(profile)) ||
      (provider === 'pi' && (!profile || profile.startsWith('rotom:')))) {
    return { reason: 'restart_profile_mismatch' } as const
  }
  const permissionMode = source.permissionMode
  const ceiling = process.env.SCRY_REMOTE_PERMISSION_MODE
  if (!permissionMode || !permissionEffect(provider, permissionMode) ||
      (ceiling && (!isAgentPermissionMode(ceiling) || !permissionEffectWithinCaller(provider, ceiling, provider, permissionMode)))) {
    return { reason: 'restart_permission_unavailable' } as const
  }
  const binding = readBoundNativeSession(sink.handle.db, sessionKey)
  if (!binding || !binding.nativeSessionId || binding.nativeSessionId.length > 128 ||
      binding.provider !== provider || binding.profile !== (profile ?? '') || binding.cwd !== cwd) {
    return { reason: 'restart_binding_mismatch' } as const
  }
  return { route: {
    providerId: provider, ...(profile ? { agentProfileId: profile } : {}), cwd, resume: binding.nativeSessionId,
    prompt: CONTINUE_AFTER_RESTART_PROMPT, permissionMode,
    ...(source.modelId ? { modelId: source.modelId } : {}),
    ...(source.modelProviderId ? { modelProviderId: source.modelProviderId } : {}),
    ...(source.effort ? { effort: source.effort } : {})
  } }
}

function continuationTarget(
  deps: DaemonLocalGroupDeps,
  sink: EventSink,
  session: SessionProjectionRow,
  ref: SessionRef,
  note: string
) {
  const sessionKey = session.sessionKey
  const sourceId = restartSourceRunId(sink.handle.db, sessionKey, note)
  if (!sourceId) {
    const reason = readBoundNativeSession(sink.handle.db, sessionKey) ? 'restart_source_mismatch' : 'restart_binding_mismatch'
    return { ok: false as const, reason }
  }
  const { route, reason } = restartRoute(sink, session, sourceId)
  if (!route) return { ok: false as const, reason }
  if ((ref.providerId !== undefined && ref.providerId !== route.providerId) ||
      (ref.agentProfileId !== undefined && ref.agentProfileId !== (route.agentProfileId ?? null)) ||
      (ref.cwd !== undefined && ref.cwd !== route.cwd) ||
      (ref.sessionId !== sessionKey && ref.sessionId !== route.resume)) {
    return { ok: false as const, reason: 'restart_binding_mismatch' }
  }
  try {
    if (deps.workspace.resolveRemoteProjectDirectory(route.cwd) !== route.cwd) {
      return { ok: false as const, reason: 'workspace_not_authorized' }
    }
  } catch {
    return { ok: false as const, reason: 'workspace_not_authorized' }
  }
  return { ok: true as const, route, sourceId }
}

/** The device fallback on an unledgered launch must not replace this locally authorized mode. */
export function restartLaunchPermission(sink: EventSink, run: RunProjectionRow, routing: RemoteIntentRouting) {
  if (!run.intentCommandId?.startsWith(CONTINUE_PREFIX)) return
  const session = run.sessionKey && sink.getSession(run.sessionKey)
  if (!session || run.ownerActor !== 'system' || run.scope !== 'system' || run.origin !== 'agent' ||
      run.grantId || run.parentRunId || run.lifecycle !== 'dispatched') throw new Error('invalid_restart_target')
  const { route } = restartRoute(sink, session, run.intentCommandId.slice(CONTINUE_PREFIX.length))
  if (!route || route.providerId !== run.provider || (route.agentProfileId ?? null) !== run.profile ||
      route.cwd !== run.cwd || route.permissionMode !== run.permissionMode ||
      canonicalJson(route) !== canonicalJson(routing) || sha256Hex(canonicalJson(route)) !== run.body?.sha256) {
    throw new Error('restart_binding_changed')
  }
  return route.permissionMode
}

/** A note is one press: the run id is derived from it so a replayed submit is the same run. */
function continueRunId(sessionKey: string, sourceId: string, note: string): string {
  const hex = sha256Hex(canonicalJson([sessionKey, sourceId, note]))
  const variant = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/**
 * A pending note may only be suitable for the next ordinary message. Reading it
 * checks eligibility without consuming it or preparing any trust baseline.
 */
export const restartNoteLocalOps: DaemonLocalOpGroup = (deps) => ({
  'agent:restartNote': async (input: unknown): Promise<{ resolved: boolean; pending: boolean; canContinue?: boolean }> => {
    const ref = readRef(input)
    const reader = deps.orchestrationReader?.()
    if (!reader) throw new Error('orchestration_unavailable')
    const sessionKey = resolveSessionKey(reader, ref)
    if (!sessionKey) return { resolved: false, pending: false }
    // A managed conversation owns its turn ordinals. The stored note reaches its next normal
    // send through the dispatcher's rewrite, so no separate raw run should be offered here.
    const session = reader.getSession(sessionKey)
    if (!session) return { resolved: false, pending: false }
    if (session.conversationId) return { resolved: true, pending: false }
    const note = reader.handle.db.prepare('SELECT value FROM orch_meta WHERE key = ?')
      .pluck().get(restartBackgroundNoteKey(sessionKey)) as string | undefined
    if (!note) return { resolved: true, pending: false }
    const sink = deps.runAdmission?.()?.sink
    const canContinue = sink !== undefined && sink.handle.db === reader.handle.db && !sink.isWriteIndeterminate() &&
      continuationTarget(deps, sink, session, ref, note).ok
    return { resolved: true, pending: true, canContinue }
  },

  /**
   * The press. Taking the note is the loop protection: it can happen once, so a second press — or a
   * retry after an unknown write — submits nothing and says why, instead of sending the same
   * instruction again.
   */
  'agent:continueAfterRestart': async (input: unknown) => {
    const ref = readRef(input)
    const authority = deps.runAdmission?.()
    if (!authority) return { ok: false, reason: 'orchestration_unavailable' }
    const { sink } = authority
    if (sink.isWriteIndeterminate()) return { ok: false, reason: 'orchestration_write_indeterminate' }
    let result
    try {
      result = withTrustedRun(authority, (submit) => {
        const sessionKey = resolveSessionKey(sink, ref)
        if (!sessionKey) return { ok: false, reason: 'session_not_found' }
        const session = sink.getSession(sessionKey)
        if (!session) return { ok: false, reason: 'session_not_found' }
        if (session.conversationId) return { ok: false, reason: 'conversation_continue_requires_send' }
        const key = restartBackgroundNoteKey(sessionKey)
        const note = sink.getMeta(key)
        if (!note) return { ok: false, reason: 'no_pending_note' }
        const target = continuationTarget(deps, sink, session, ref, note)
        if (!target.ok) return target
        const { route, sourceId } = target

        const detail = canonicalJson(route)
        const digest = sha256Hex(detail)
        const runId = continueRunId(sessionKey, sourceId, note)
        const payload = {
          runId, sessionKey, provider: route.providerId, profile: session.profile, cwd: route.cwd,
          promptPreview: route.prompt, userTextPreview: route.prompt,
          claimMode: 'queued' as const, origin: 'agent' as const, permissionMode: route.permissionMode,
          ...(route.modelId ? { modelId: route.modelId } : {}),
          ...(route.modelProviderId ? { modelProviderId: route.modelProviderId } : {}),
          ...(route.effort ? { effort: route.effort } : {}),
          intentDetailSha256: digest,
          body: { storage: 'inline' as const, sha256: digest, bytes: Buffer.byteLength(detail), inline: detail }
        }
        const decision = submit({
          type: 'run.submit', commandId: `${CONTINUE_PREFIX}${sourceId}`,
          actor: 'system', scope: 'system', at: Date.now(), payload,
          payloadSha256: sha256Hex(canonicalJson(payload))
        })
        if (decision.kind === 'rejected') return { ok: false, reason: decision.reason }
        if (decision.kind === 'duplicate' && decision.receipt.status !== 'accepted') {
          return { ok: false, reason: decision.receipt.reason ?? 'submit_rejected' }
        }
        if (takeRestartBackgroundNote(sink.handle.db, sessionKey) !== note) throw new Error('restart_note_changed')
        return { ok: true, runId }
      })
    } catch {
      return { ok: false, reason: sink.isWriteIndeterminate() ? 'orchestration_write_indeterminate' : 'restart_continue_failed' }
    }
    if (result.ok) deps.pumpOrchestration?.()
    return result
  }
})
