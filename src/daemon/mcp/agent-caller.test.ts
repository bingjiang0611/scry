import { describe, expect, it } from 'vitest'
import { resolveAgentCaller } from './agent-caller'
import { createSessionCredentialRegistry } from './session-credential-registry'
import type { OrchestratorReadView } from '../../host-runtime/orchestration/orchestrator-handlers'
import type { NativeSessionIdentity } from '../../host-runtime/orchestration/native-session-lookup'
import type { RunProjectionRow, SessionProjectionRow } from '../../host-runtime/orchestration/types'
import type { ProviderId } from '../../shared/provider'

/**
 * Attribution against the projection the daemon really has. A live run is named by the
 * projection's own session key, which the App side cannot compute: a resumed session is
 * keyed by a native digest and a fresh one by the App run id. The endpoint therefore
 * resolves the session from the Provider identity, not from the caller's guess.
 */

const identity = {
  sessionId: 'remote-run-mxhqpeuu-0',
  provider: 'codex',
  profile: null,
  cwd: '/work/repo'
}

const session = (over: Partial<SessionProjectionRow> = {}): SessionProjectionRow => ({
  sessionKey: 'remote-run-mxhqpeuu-0',
  conversationId: null,
  provider: 'codex',
  profile: null,
  cwd: '/work/repo',
  title: null,
  ts: 1,
  pinnedAt: null,
  archivedAt: null,
  lastRunId: 'projection-run-1',
  lastRunOutcome: null,
  activeRunId: 'projection-run-1',
  pendingQuestions: 0,
  legacy: false,
  revSeq: 1,
  catalog: null,
  parentSessionKey: null,
  rootSessionKey: null,
  lineage: null,
  createdBy: null,
  ...over
})

const run = (over: Partial<RunProjectionRow> = {}): RunProjectionRow => ({
  runId: 'projection-run-1',
  sessionKey: 'remote-run-mxhqpeuu-0',
  ownerActor: 'local',
  scope: 'local',
  origin: 'local',
  provider: 'codex',
  profile: null,
  cwd: '/work/repo',
  promptPreview: 'hello',
  lifecycle: 'dispatched',
  stopState: null,
  outputSeq: null,
  intentSeq: 1,
  body: null,
  settledAt: null,
  recoveredAt: null,
  outcome: null,
  revSeq: 1,
  parentRunId: null,
  appRunId: 'remote-run-mxhqpeuu-0',
  ...over
})

function viewOf(input: {
  sessions?: SessionProjectionRow[]
  native?: (lookup: NativeSessionIdentity) => SessionProjectionRow | undefined
  runs?: RunProjectionRow[]
}): OrchestratorReadView {
  const sessions = input.sessions ?? []
  const runs = input.runs ?? []
  return {
    isActorAuthorized: () => true,
    getReceipt: () => undefined,
    getRun: (runId) => runs.find((candidate) => candidate.runId === runId),
    getSession: (sessionKey) => sessions.find((candidate) => candidate.sessionKey === sessionKey),
    ...(input.native ? { getNativeSession: input.native } : {}),
    getInteraction: () => undefined,
    listNonTerminalChildRuns: () => [],
    listNonTerminalChildRunsBySession: () => [],
    hasActiveRunForSession: () => false,
    activeRunCount: () => 1,
    maxActiveRuns: () => 4,
    isProviderAuthenticating: () => false,
    getGrant: () => undefined,
    findActiveGrant: () => undefined,
    getLimitCount: () => 0
  }
}

function registry(sessionKey: string, native: typeof identity | undefined, projectionKeys?: readonly string[]) {
  const credentials = createSessionCredentialRegistry()
  const { credential } = credentials.issue({
    sessionKey,
    providerSessionKey: 'psession:one',
    providerId: 'codex' as ProviderId,
    groups: ['history.read'],
    ...(native ? { identity: native } : {}),
    ...(projectionKeys ? { projectionKeys } : {})
  })
  return { credentials, credential }
}

describe('resolveAgentCaller against the projection', () => {
  // The App names the run by the id its trace carries; the projection keys sessions by its
  // own key. A fresh run is filed under the App run id, so the attention key misses.
  it('finds the live run through the Provider identity when the App key misses', () => {
    const { credentials, credential } = registry('codex\u0000\u0000/work/repo\u0000remote-run-mxhqpeuu-0', identity)
    const view = viewOf({
      sessions: [session()],
      native: (lookup) => (lookup.sessionId === identity.sessionId ? session() : undefined),
      runs: [run()]
    })
    const resolution = resolveAgentCaller({ credential, registry: credentials, view })
    expect(resolution).toEqual({
      ok: true,
      caller: {
        sessionKey: 'remote-run-mxhqpeuu-0',
        providerSessionKey: 'psession:one',
        runId: 'remote-run-mxhqpeuu-0',
        hop: 0,
        grantId: ''
      },
      groups: ['history.read']
    })
  })

  // A resumed session is keyed by a native digest. The identity lookup is the only way to
  // the row, and the caller must still be named by the App run id its snapshot was frozen under.
  it('resolves a resumed session whose projection key is a native digest', () => {
    const nativeKey = 'native:ab12'
    const { credentials, credential } = registry('codex\u0000\u0000/work/repo\u0000thread-7', {
      ...identity,
      sessionId: 'thread-7'
    })
    const view = viewOf({
      sessions: [session({ sessionKey: nativeKey, activeRunId: 'projection-run-2' })],
      native: () => session({ sessionKey: nativeKey, activeRunId: 'projection-run-2' }),
      runs: [run({ runId: 'projection-run-2', sessionKey: nativeKey, appRunId: 'remote-run-second' })]
    })
    const resolution = resolveAgentCaller({ credential, registry: credentials, view })
    expect(resolution.ok && resolution.caller.runId).toBe('remote-run-second')
    expect(resolution.ok && resolution.caller.sessionKey).toBe(nativeKey)
  })

  it('refuses when neither the App key nor the identity names a live run', () => {
    const { credentials, credential } = registry('codex\u0000\u0000/work/repo\u0000remote-run-gone', {
      ...identity,
      sessionId: 'remote-run-gone'
    })
    const view = viewOf({ sessions: [], native: () => undefined, runs: [] })
    expect(resolveAgentCaller({ credential, registry: credentials, view })).toEqual({ ok: false, code: 'no_active_run' })
  })

  it('refuses once the resolved run is terminal', () => {
    const { credentials, credential } = registry('codex\u0000\u0000/work/repo\u0000remote-run-mxhqpeuu-0', identity)
    const view = viewOf({
      sessions: [session()],
      native: () => session(),
      runs: [run({ lifecycle: 'settled' })]
    })
    expect(resolveAgentCaller({ credential, registry: credentials, view })).toEqual({ ok: false, code: 'run_terminal' })
  })

  // A conversation run is filed by the orchestrator under the bare conversation id, while the
  // endpoint's own key for the session is the attention key. Only the projection key hits.
  it('finds a conversation run under its projection key', () => {
    const conversationKey = 'conversation-7'
    const { credentials, credential } = registry(
      'conversation\u0000conversation-7',
      undefined,
      [conversationKey]
    )
    const view = viewOf({
      sessions: [session({ sessionKey: conversationKey, conversationId: conversationKey, provider: null, profile: null })],
      runs: [run({ sessionKey: conversationKey })]
    })
    const resolution = resolveAgentCaller({ credential, registry: credentials, view })
    expect(resolution.ok && resolution.caller.sessionKey).toBe(conversationKey)
  })

  // A fresh run is filed under the App run id, which the App does know. Using it directly keeps
  // a newly created session answerable before any native identity exists.
  it('finds a fresh run under the App run id', () => {
    const { credentials, credential } = registry(
      'codex\u0000\u0000/work/repo\u0000remote-run-mxhqpeuu-0',
      undefined,
      ['remote-run-mxhqpeuu-0']
    )
    const view = viewOf({
      sessions: [session()],
      runs: [run()]
    })
    const resolution = resolveAgentCaller({ credential, registry: credentials, view })
    expect(resolution.ok && resolution.caller.runId).toBe('remote-run-mxhqpeuu-0')
  })
})
