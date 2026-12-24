import type { AgentCallerIdentity, ToolGroupId } from '../../shared/session-messaging'
import type { OrchestratorReadView } from '../../host-runtime/orchestration/orchestrator-handlers'
import type { NativeSessionIdentity } from '../../host-runtime/orchestration/native-session-lookup'
import type { RunLifecycleState, SessionProjectionRow } from '../../host-runtime/orchestration/types'
import type { SessionCredentialRegistry } from './session-credential-registry'

/**
 * Attribution for the base endpoint (plan §3.3). The endpoint asks this on every call: the
 * credential names a Provider session, the read view names that session's live run. Nothing
 * here trusts the caller's arguments, and nothing here logs the credential.
 */

export type AgentCallerFailure = 'unknown_credential' | 'expired' | 'no_active_run' | 'run_terminal'

export type AgentCallerResolution =
  | { ok: true; caller: AgentCallerIdentity; groups: readonly ToolGroupId[] }
  | { ok: false; code: AgentCallerFailure }

const TERMINAL: ReadonlySet<RunLifecycleState> = new Set<RunLifecycleState>([
  'settled', 'failed', 'cancelled', 'interrupted', 'rolled_back'
])

/**
 * The projection files a session under a key the App cannot always predict: a fresh run under
 * the App run id, a managed conversation under the bare conversation id, a resumed session under
 * a native digest. The App-named candidates answer first because they need no lookup; the Provider
 * identity is the fallback for the digest case. An ambiguous identity is a store error and refuses,
 * because guessing would attribute the call to another session.
 */
function liveSession(input: {
  sessionKey: string
  identity: NativeSessionIdentity | undefined
  projectionKeys: readonly string[] | undefined
  view: OrchestratorReadView
}): SessionProjectionRow | undefined {
  const direct = input.view.getSession(input.sessionKey)
  if (direct?.activeRunId) return direct
  for (const key of input.projectionKeys ?? []) {
    const named = input.view.getSession(key)
    if (named?.activeRunId) return named
    // A remote or fleet session may be keyed by the run's internal orchestration id rather
    // than a session key. Only follow it while it is still that session's active run.
    const run = input.view.getRun(key)
    if (!run?.sessionKey) continue
    const owning = input.view.getSession(run.sessionKey)
    if (owning?.activeRunId === run.runId) return owning
  }
  if (!input.identity || !input.view.getNativeSession) return direct
  try {
    const native = input.view.getNativeSession(input.identity)
    return native?.activeRunId ? native : native ?? direct
  } catch {
    return undefined
  }
}

export function resolveAgentCaller(input: {
  credential: string
  registry: SessionCredentialRegistry
  view: OrchestratorReadView
}): AgentCallerResolution {
  const peeked = input.registry.peek(input.credential)
  if (!peeked) return { ok: false, code: 'unknown_credential' }
  if (peeked.expired) return { ok: false, code: 'expired' }
  const record = input.registry.resolve(input.credential)
  if (!record) return { ok: false, code: 'unknown_credential' }
  const session = liveSession({
    sessionKey: record.sessionKey,
    identity: record.identity,
    projectionKeys: record.projectionKeys,
    view: input.view
  })
  const runId = session?.activeRunId ?? null
  if (!runId) return { ok: false, code: 'no_active_run' }
  const run = input.view.getRun(runId)
  if (!run) return { ok: false, code: 'no_active_run' }
  if (TERMINAL.has(run.lifecycle)) return { ok: false, code: 'run_terminal' }
  return {
    ok: true,
    caller: {
      sessionKey: session?.sessionKey ?? record.sessionKey,
      providerSessionKey: record.providerSessionKey,
      // The App names a run by the id its own trace carries; the projection's run id is internal.
      // Tools that answer about this run look it up the way the App froze it.
      runId: run.appRunId ?? runId,
      // V24: the run recorded the hop it travelled and the grant that admitted it. A user-started
      // run is hop 0 with no grant, which is a fact about the run, not a default we invent here.
      hop: run.hop ?? 0,
      grantId: run.grantId ?? ''
    },
    groups: record.groups
  }
}


/**
 * Trusted MCP identity for a run that is alive right now. Used by the scheduled-run
 * notification sink, where the tool only names its own run id and the host resolves
 * the caller from the credential registry instead of trusting arguments.
 */
export function resolveRunAgentCaller(input: {
  runId: string
  registry: SessionCredentialRegistry
  view: OrchestratorReadView
}): AgentCallerIdentity | undefined {
  if (typeof input.runId !== 'string' || input.runId.length === 0) return undefined
  for (const record of input.registry.list()) {
    const session = liveSession({
      sessionKey: record.sessionKey,
      identity: record.identity,
      projectionKeys: record.projectionKeys,
      view: input.view
    })
    const runId = session?.activeRunId
    if (!runId) continue
    const run = input.view.getRun(runId)
    if (!run || TERMINAL.has(run.lifecycle)) continue
    const publicId = run.appRunId ?? run.runId
    if (publicId !== input.runId && run.runId !== input.runId) continue
    return {
      sessionKey: session?.sessionKey ?? record.sessionKey,
      providerSessionKey: record.providerSessionKey,
      // The scheduler stores the execution run id (the projection row's internal id), which
      // differs from the App-named appRunId carried by the MCP tool caller.
      runId: run.runId,
      hop: run.hop ?? 0,
      grantId: run.grantId ?? ''
    }
  }
  return undefined
}
