import { createHash, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { canonicalJson, sha256Hex } from './canonical-json'
import type { EventSink } from './event-sink'
import { evaluatePreDispatchRecheck, type OrchestrationCommand } from './orchestrator-commands'
import { parseIntentRouting } from './intent-routing'
import { INLINE_BODY_MAX_BYTES, type PreparedBody } from './types'

export function h1DetailDigest(detail: string | undefined): string {
  return createHash('sha256')
    .update(detail === undefined ? 'undefined' : `string\0${detail}`)
    .digest('hex')
}

export function tryRealpath(cwd: string | null | undefined): string | null {
  if (!cwd) return null
  try {
    return realpathSync(cwd)
  } catch {
    return null
  }
}

export interface AuthorityImmediateDispatchChecks {
  authorizeWorkspace: (cwd: string, scope?: 'local' | 'remote') => string
  isPeerAuthorized: (peerCertSHA256: string) => boolean
  isProviderAuthenticating: (provider: string, profile: string | null) => boolean
  verifyTrustGate?: (provider: string, cwd: string | null, runId: string) => boolean
}

export interface AuthoritySubmitInput {
  peerCertSHA256?: string
  grantScope: 'local' | 'remote'
  commandId: string
  detail?: string
  runId?: string
  claimMode?: 'immediate' | 'queued'
  immediateDispatch?: AuthorityImmediateDispatchChecks
}

export interface AuthorityBeforeDispatchInput {
  runId: string
  intentBodyMissing?: boolean
  cwd?: string | null
  provider: string
  profile: string | null
  actor: string
  authorizeWorkspace: (cwd: string) => string
  isPeerAuthorized: (peerCertSHA256: string) => boolean
  isProviderAuthenticating: (provider: string, profile: string | null) => boolean
  verifyTrustGate?: () => boolean | { ok: boolean; detail?: string }
}

export function buildSubmitCommandForAuthority(options: {
  sink: EventSink
  actor: string
  leaseOwner: string
  pendingTtlMs: number
  now: number
  resolveTurnOrdinal?: (sessionKey: string, runId: string) => number | undefined
  sessionKey: string | null
  input: AuthoritySubmitInput
  preparedBody: PreparedBody | undefined
}): {
  cmd: Extract<OrchestrationCommand, { type: 'run.submit' }>
  runId: string
  sessionKey: string | null
  preparedRealCwd: string | null
  detailBytes: number
} {
  const { sink, actor, leaseOwner, pendingTtlMs, now, resolveTurnOrdinal, sessionKey, input, preparedBody } = options
  const fallbackRunId = input.runId ?? randomUUID()
  const routing = parseIntentRouting(fallbackRunId, input.detail)
  const runId = input.runId ?? routing.canonicalRunId
  const preparedRealCwd = tryRealpath(routing.cwd)
  let ordinal: number | undefined
  if (sessionKey) {
    const next = sink.getNextTurnOrdinal(sessionKey)
    ordinal = routing.ordinal
    if (routing.isConversationRun && (ordinal === undefined || ordinal < next)) {
      // A queued wake can consume a ledger slot without starting an App turn. Only
      // move a live request forward when its own persisted turn proves the ordinal.
      const stored = resolveTurnOrdinal?.(sessionKey, runId)
      ordinal ??= stored
      if (stored !== undefined && stored === ordinal && routing.canonicalRunId === runId &&
          routing.sessionKey === sessionKey && !routing.queueBehindRunId) ordinal = Math.max(next, stored)
    }
    ordinal ??= next
  }
  const detailBytes = input.detail ? Buffer.byteLength(input.detail, 'utf8') : 0
  let claimMode = input.claimMode ?? ('immediate' as const)
  let dispatchImmediately = false
  if (input.immediateDispatch && claimMode === 'immediate') {
    const check = runAuthorityPreDispatchRecheck(
      {
        runId,
        cwd: routing.cwd,
        provider: routing.provider,
        profile: routing.profile,
        actor,
        authorizeWorkspace: (cwd) => input.immediateDispatch!.authorizeWorkspace(cwd, input.grantScope),
        isPeerAuthorized: input.immediateDispatch.isPeerAuthorized,
        isProviderAuthenticating: input.immediateDispatch.isProviderAuthenticating,
        ...(input.immediateDispatch.verifyTrustGate
          ? { verifyTrustGate: () => input.immediateDispatch!.verifyTrustGate!(routing.provider, routing.cwd || null, runId) }
          : {})
      },
      preparedRealCwd,
      routing.cwd
    )
    if (check.ok) dispatchImmediately = true
    else if (check.action === 'requeue') claimMode = 'queued'
  }
  // B1: the outbox row is the dispatch's source of the request, so every run start carries its
  // detail there — an immediate run included. Leaving it out made the worker depend on the legacy
  // ledger for the prompt, which is the second copy this change removes.
  const effectiveBody: PreparedBody | undefined =
    preparedBody ??
    (input.detail !== undefined && detailBytes <= INLINE_BODY_MAX_BYTES
      ? {
          storage: 'inline',
          sha256: sha256Hex(Buffer.from(input.detail, 'utf8')),
          bytes: detailBytes,
          inline: input.detail
        }
      : undefined)
  const payload = {
    runId,
    sessionKey,
    ...(ordinal !== undefined ? { ordinal } : {}),
    provider: routing.provider,
    profile: routing.profile,
    cwd: preparedRealCwd ?? routing.cwd,
    ...(routing.promptPreview !== undefined ? { promptPreview: routing.promptPreview } : {}),
    ...(routing.userTextPreview !== undefined ? { userTextPreview: routing.userTextPreview } : {}),
    intentDetailSha256: h1DetailDigest(input.detail),
    ...(routing.permissionMode ? { permissionMode: routing.permissionMode } : {}),
    ...(routing.modelId ? { modelId: routing.modelId } : {}),
    ...(routing.modelProviderId ? { modelProviderId: routing.modelProviderId } : {}),
    ...(routing.effort ? { effort: routing.effort } : {}),
    ...(effectiveBody ? { body: effectiveBody } : {}),
    claimMode,
    ...(dispatchImmediately ? { dispatchImmediately: true } : {}),
    leaseOwner,
    pendingTtlMs,
    origin: input.grantScope,
    isConversationRun: routing.isConversationRun
  }
  const semanticHashPayload = {
    grantScope: input.grantScope,
    detail: input.detail ?? null
  }
  return {
    cmd: {
      type: 'run.submit',
      commandId: input.commandId,
      actor,
      scope: input.grantScope,
      at: now,
      payload,
      payloadSha256: sha256Hex(canonicalJson(semanticHashPayload))
    },
    runId,
    sessionKey,
    preparedRealCwd,
    detailBytes
  }
}

export function runAuthorityPreDispatchRecheck(
  input: AuthorityBeforeDispatchInput,
  preparedRealCwd: string | null,
  runCwd: string | null
) {
  const targetCwd = input.cwd ?? runCwd
  let cwdMatches = true
  let workspaceAuthorized = true
  if (targetCwd) {
    const currentReal = tryRealpath(targetCwd)
    if (preparedRealCwd && currentReal !== preparedRealCwd) cwdMatches = false
    try {
      const authorized = input.authorizeWorkspace(targetCwd)
      const authorizedReal = tryRealpath(authorized) ?? authorized
      if (preparedRealCwd && authorizedReal !== preparedRealCwd) cwdMatches = false
    } catch {
      workspaceAuthorized = false
    }
  }
  const peerHex = input.actor.startsWith('peer:') ? input.actor.slice(5) : undefined
  const trustChecked = input.verifyTrustGate ? input.verifyTrustGate() : true
  const trustGatePassed = typeof trustChecked === 'boolean' ? trustChecked : trustChecked.ok
  const trustGateDetail = typeof trustChecked === 'object' && !trustChecked.ok ? trustChecked.detail : undefined
  const decision = evaluatePreDispatchRecheck({
    actor: input.actor,
    principal: input.actor,
    cwdMatches,
    workspaceAuthorized,
    grantValid: peerHex ? input.isPeerAuthorized(peerHex) : true,
    operationGateAcquired: !input.isProviderAuthenticating(input.provider, input.profile),
    trustGatePassed
  })
  if (!decision.ok && decision.action === 'fail' && trustGateDetail) {
    return { ...decision, detail: trustGateDetail }
  }
  return decision
}

export function getRunStartExpiryInfo(
  sink: EventSink,
  runId: string,
  intentSeq: number
): { intentAt: number | null; expiresAt: number | null } {
  const outboxRow = sink.handle.db
    .prepare(
      "SELECT expires_at FROM orch_outbox WHERE run_id = ? AND kind = 'provider.run.start' ORDER BY causation_seq DESC LIMIT 1"
    )
    .get(runId) as { expires_at: number | null } | undefined
  const eventRow = sink.handle.db
    .prepare('SELECT at FROM orch_event WHERE seq = ?')
    .get(intentSeq) as { at: number } | undefined
  return {
    intentAt: eventRow ? Number(eventRow.at) : null,
    expiresAt: outboxRow && outboxRow.expires_at !== null ? Number(outboxRow.expires_at) : null
  }
}
