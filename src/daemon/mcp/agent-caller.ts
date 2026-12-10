import type { AgentCallerIdentity, ToolGroupId } from '../../shared/session-messaging'
import type { OrchestratorReadView } from '../../host-runtime/orchestration/orchestrator-handlers'
import type { RunLifecycleState } from '../../host-runtime/orchestration/types'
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

/** A tool call belongs to the caller's own run, so it opens no further hop and names no grant. */
const OWN_HOP = 0
const NO_GRANT = ''

const TERMINAL: ReadonlySet<RunLifecycleState> = new Set<RunLifecycleState>([
  'settled', 'failed', 'cancelled', 'interrupted', 'rolled_back'
])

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
  const runId = input.view.getSession(record.sessionKey)?.activeRunId ?? null
  if (!runId) return { ok: false, code: 'no_active_run' }
  const run = input.view.getRun(runId)
  if (!run) return { ok: false, code: 'no_active_run' }
  if (TERMINAL.has(run.lifecycle)) return { ok: false, code: 'run_terminal' }
  return {
    ok: true,
    caller: {
      sessionKey: record.sessionKey,
      providerSessionKey: record.providerSessionKey,
      runId,
      hop: OWN_HOP,
      grantId: NO_GRANT
    },
    groups: record.groups
  }
}
