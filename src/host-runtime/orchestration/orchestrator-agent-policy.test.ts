import { describe, expect, it } from 'vitest'
import { SESSION_MESSAGING_LIMITS } from '../../shared/session-messaging-limits'
import { decide } from './orchestrator'
import type { OrchestrationCommand } from './orchestrator-commands'
import type { OrchestratorReadView } from './orchestrator-handlers'
import { sha256Hex } from './canonical-json'
import { conversationAttentionKey } from '../../shared/session-attention'
import type {
  AgentCommandIdentity,
  RunProjectionRow,
  SessionMessageGrantRow,
  SessionProjectionRow
} from './types'

const CALLER = 'sess-a'
const TARGET = 'sess-b'
const CALLER_RUN = 'run-a'
const GRANT_ID = 'grant:g1'

function runRow(overrides: Partial<RunProjectionRow> = {}): RunProjectionRow {
  return {
    runId: CALLER_RUN,
    sessionKey: CALLER,
    ownerActor: 'user:local',
    scope: 'local',
    origin: 'local',
    provider: 'claude',
    profile: null,
    cwd: '/work/project',
    promptPreview: null,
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
    permissionMode: 'auto_accept_edits',
    ...overrides
  }
}

function sessionRow(overrides: Partial<SessionProjectionRow> = {}): SessionProjectionRow {
  return {
    sessionKey: TARGET,
    conversationId: null,
    provider: 'claude',
    profile: null,
    cwd: '/work/project',
    title: null,
    ts: 1,
    pinnedAt: null,
    archivedAt: null,
    lastRunId: null,
    lastRunOutcome: null,
    activeRunId: null,
    pendingQuestions: 0,
    legacy: false,
    revSeq: 1,
    catalog: null,
    parentSessionKey: null,
    rootSessionKey: null,
    lineage: null,
    createdBy: null,
    ...overrides
  }
}

function grantRow(overrides: Partial<SessionMessageGrantRow> = {}): SessionMessageGrantRow {
  return {
    grantId: GRANT_ID,
    callerSessionKey: CALLER,
    targetSessionKey: TARGET,
    createdAt: 1,
    revokedAt: null,
    revocationSource: null,
    blockRequests: 0,
    ...overrides
  }
}

interface ViewOptions {
  runs?: RunProjectionRow[]
  sessions?: SessionProjectionRow[]
  grants?: SessionMessageGrantRow[]
  limits?: Record<string, number>
  queued?: RunProjectionRow[]
}

function makeView(options: ViewOptions = {}): OrchestratorReadView {
  const runs = new Map((options.runs ?? [runRow()]).map((run) => [run.runId, run]))
  const sessions = new Map(
    (options.sessions ?? [sessionRow({ sessionKey: CALLER }), sessionRow()]).map((session) => [session.sessionKey, session])
  )
  const grants = new Map((options.grants ?? [grantRow()]).map((grant) => [grant.grantId, grant]))
  const limits = options.limits ?? {}
  return {
    isActorAuthorized: () => true,
    getReceipt: () => undefined,
    getRun: (runId) => runs.get(runId),
    getSession: (sessionKey) => sessions.get(sessionKey),
    getInteraction: () => undefined,
    listNonTerminalChildRuns: (parentRunId) =>
      [...runs.values()].filter((run) => run.parentRunId === parentRunId && !isTerminal(run.lifecycle)),
    listNonTerminalChildRunsBySession: (sessionKey) =>
      [...runs.values()].filter(
        (run) => run.sessionKey === sessionKey && run.parentRunId !== null && !isTerminal(run.lifecycle)
      ),
    hasActiveRunForSession: () => false,
    activeRunCount: () => 1,
    maxActiveRuns: () => 8,
    isProviderAuthenticating: () => false,
    getGrant: (grantId) => grants.get(grantId),
    findActiveGrant: (caller, target) =>
      [...grants.values()].find((grant) => grant.callerSessionKey === caller && grant.targetSessionKey === target && grant.revokedAt === null),
    getLimitCount: (kind, scopeKey) => limits[`${kind}:${scopeKey}`] ?? 0,
    listQueuedRuns: () => options.queued ?? []
  }
}

function isTerminal(lifecycle: string): boolean {
  return ['settled', 'failed', 'cancelled', 'interrupted'].includes(lifecycle)
}

const identity = (overrides: Partial<AgentCommandIdentity> = {}): AgentCommandIdentity => ({
  sessionKey: CALLER,
  providerSessionKey: 'psess-caller',
  runId: CALLER_RUN,
  hop: 0,
  grantId: GRANT_ID,
  permissionMode: 'auto_accept_edits',
  workspaceKey: 'git:/work/project/.git',
  ...overrides
})

function agentSend(overrides: {
  identity?: AgentCommandIdentity
  payload?: Record<string, unknown>
  at?: number
} = {}): Extract<OrchestrationCommand, { type: 'run.submit' }> {
  const payload = {
    runId: 'run-b1',
    sessionKey: TARGET,
    provider: 'claude',
    profile: null,
    cwd: '/work/project',
    claimMode: 'immediate',
    permissionMode: 'default',
    hop: 1,
    workspaceKey: 'git:/work/project/.git',
    ...overrides.payload
  }
  const identityValue = overrides.identity ?? identity()
  return {
    type: 'run.submit',
    commandId: 'agent-send-1',
    actor: `agent:${identityValue.providerSessionKey}`,
    scope: 'system',
    at: overrides.at ?? 1_700_000_000_000,
    payloadSha256: sha256Hex(JSON.stringify(payload)),
    payload,
    agent: identityValue
  } as Extract<OrchestrationCommand, { type: 'run.submit' }>
}

function rejectedReason(result: ReturnType<typeof decide>): string | undefined {
  return result.kind === 'rejected' ? result.reason : undefined
}

it('authorizes only the live agent’s own conversation, run and workspace and receipts every refusal', () => {
  const payload = {
    sessionKey: CALLER, appSessionKey: conversationAttentionKey(CALLER), appRunId: 'app-run',
    providerId: 'codex', providerSessionKey: 'provider-session', cwd: '/work/project', inputSha256: sha256Hex('input')
  }
  const cmd = {
    type: 'artifact.authorize_publish', commandId: 'auth', scope: 'system', at: 1,
    actor: `agent:${sha256Hex(payload.providerSessionKey)}`, payload, payloadSha256: sha256Hex(JSON.stringify(payload))
  } as const
  const view = (run: Partial<RunProjectionRow> = {}) => makeView({
    grants: [],
    sessions: [sessionRow({ sessionKey: CALLER, conversationId: CALLER, activeRunId: CALLER_RUN })],
    runs: [runRow({ appRunId: 'app-run', provider: 'codex', ...run })]
  })
  expect(decide(cmd, view())).toMatchObject({ kind: 'accepted', receipt: { status: 'accepted' } })
  const rejected = { kind: 'rejected', receipt: { status: 'rejected' } }
  for (const mismatch of [
    { appSessionKey: conversationAttentionKey(TARGET) }, { appRunId: 'stale' },
    { providerId: 'pi' }, { providerSessionKey: 'different' }, { cwd: '/other' }
  ]) {
    expect(decide({ ...cmd, payload: { ...payload, ...mismatch } }, view())).toMatchObject(rejected)
  }
  expect(decide({ ...cmd, actor: 'user:local' }, view())).toMatchObject(rejected)
  expect(decide(cmd, view({ lifecycle: 'settled' }))).toMatchObject(rejected)
  expect(decide(cmd, view({ sessionKey: TARGET }))).toMatchObject(rejected)
})

describe('W32-A P1: the agent actor is open only with a complete, live, granted identity', () => {
  it('accepts a complete send and marks the run and the turn as the agent', () => {
    const result = decide(agentSend(), makeView())
    expect(result.kind).toBe('accepted')
    const events = result.kind === 'accepted' ? result.events : []
    const intent = events.find((event) => event.type === 'run.intent_recorded')
    expect(intent?.payload.origin).toBe('agent')
    const turn = events.find((event) => event.type === 'turn.began')
    expect(turn?.payload.author).toBe('agent')
    expect(events.map((event) => event.type)).toContain('session_message.sent')
    expect(rejectedReason(decide(agentSend(), makeView()))).toBeUndefined()
  })

  // Negative control: removing any required field flips the same command to a refusal.
  it.each(['providerSessionKey', 'runId', 'grantId', 'workspaceKey', 'sessionKey'] as const)(
    'refuses an identity without %s',
    (field) => {
      const broken = identity({ [field]: '' } as Partial<AgentCommandIdentity>)
      const result = decide(agentSend({ identity: broken }), makeView())
      expect(rejectedReason(result)).toBe('agent_identity_incomplete')
      expect(result.kind === 'rejected' ? result.result?.code : undefined).toBe('invalid_request')
    }
  )

  it('refuses an agent command with no identity at all the same retryable way as before', () => {
    const command = agentSend()
    delete (command as { agent?: AgentCommandIdentity }).agent
    const result = decide(command, makeView())
    expect(rejectedReason(result)).toBe('agent_commands_unsupported')
    expect(result.kind === 'rejected' ? result.sticky : undefined).toBe(false)
  })

  it('refuses a caller run that already ended', () => {
    const view = makeView({ runs: [runRow({ lifecycle: 'settled' })] })
    expect(rejectedReason(decide(agentSend(), view))).toBe('agent_run_not_active')
  })

  it('refuses a caller run from another session', () => {
    const view = makeView({ runs: [runRow({ sessionKey: 'sess-other' })] })
    expect(rejectedReason(decide(agentSend(), view))).toBe('agent_run_not_active')
  })

  // Default deny: no grant row at all, and a revoked row, both refuse.
  it('refuses without a grant and after the grant is revoked', () => {
    expect(rejectedReason(decide(agentSend(), makeView({ grants: [] })))).toBe('session_message_not_granted')
    const revoked = makeView({ grants: [grantRow({ revokedAt: 2 })] })
    expect(rejectedReason(decide(agentSend(), revoked))).toBe('session_message_not_granted')
  })

  it('refuses a grant that names a different target', () => {
    const view = makeView({ grants: [grantRow({ targetSessionKey: 'sess-c' })] })
    expect(rejectedReason(decide(agentSend(), view))).toBe('session_message_not_granted')
  })

  it('refuses a target wider than the caller and accepts an equal tier', () => {
    const wider = agentSend({ payload: { permissionMode: 'full_access' } })
    expect(rejectedReason(decide(wider, makeView()))).toBe('permission_wider_than_caller')
    const equal = agentSend({ payload: { permissionMode: 'auto_accept_edits' } })
    expect(decide(equal, makeView()).kind).toBe('accepted')
  })

  it('checks the permission ceiling across Providers by effective mode instead of rank or transport', () => {
    const sessions = [sessionRow({ sessionKey: CALLER }), sessionRow({ provider: 'codex' })]
    const unsupported = agentSend({ payload: { permissionMode: 'auto_accept_edits' } })
    expect(rejectedReason(decide(unsupported, makeView({ sessions })))).toBe('permission_wider_than_caller')
    const reviewer = agentSend({ payload: { permissionMode: 'auto_review' } })
    expect(rejectedReason(decide(reviewer, makeView({ sessions })))).toBe('permission_wider_than_caller')
    const contained = agentSend({ payload: { permissionMode: 'default' } })
    expect(decide(contained, makeView({ sessions })).kind).toBe('accepted')
    const wider = agentSend({ payload: { permissionMode: 'full_access' } })
    expect(rejectedReason(decide(wider, makeView({ sessions })))).toBe('permission_wider_than_caller')
  })

  it('derives a missing target mode from the target Provider executable modes instead of defaulting to default', () => {
    const piCaller = makeView({
      runs: [runRow({ provider: 'pi', permissionMode: 'full_access' })],
      sessions: [sessionRow({ sessionKey: CALLER, provider: 'pi' }), sessionRow({ provider: 'pi' })]
    })
    expect(decide(agentSend({
      identity: identity({ permissionMode: 'full_access' }),
      payload: { provider: 'pi', permissionMode: undefined }
    }), piCaller).kind).toBe('accepted')

    const rotomTarget = makeView({
      runs: [runRow({ provider: 'codex', permissionMode: 'full_access' })],
      sessions: [sessionRow({ sessionKey: CALLER, provider: 'codex' }), sessionRow({ provider: 'rotom' })]
    })
    expect(decide(agentSend({
      identity: identity({ permissionMode: 'full_access' }),
      payload: { provider: 'rotom', permissionMode: undefined }
    }), rotomTarget).kind).toBe('accepted')

    const narrowCaller = makeView({
      runs: [runRow({ permissionMode: 'default' })],
      sessions: [sessionRow({ sessionKey: CALLER }), sessionRow({ provider: 'pi' })]
    })
    expect(rejectedReason(decide(agentSend({ payload: { provider: 'pi', permissionMode: undefined } }), narrowCaller)))
      .toBe('permission_wider_than_caller')

    const explicitNarrow = makeView({
      runs: [runRow({ provider: 'pi', permissionMode: 'full_access' })],
      sessions: [sessionRow({ sessionKey: CALLER, provider: 'pi' }), sessionRow({ provider: 'pi' })]
    })
    expect(rejectedReason(decide(agentSend({
      identity: identity({ permissionMode: 'full_access' }),
      payload: { provider: 'pi', permissionMode: 'default' }
    }), explicitNarrow))).toBe('permission_wider_than_caller')
  })

  it('compares effective permission across Providers instead of mapping modes by rank', () => {
    const callerDefault = makeView({
      runs: [runRow({ permissionMode: 'default' })],
      sessions: [sessionRow({ sessionKey: CALLER }), sessionRow({ provider: 'codex' })]
    })
    expect(rejectedReason(decide(agentSend(), callerDefault))).toBe('permission_wider_than_caller')

    const compatible = makeView({
      runs: [runRow({ permissionMode: 'default' })],
      sessions: [sessionRow({ sessionKey: CALLER }), sessionRow({ provider: 'opencode' })]
    })
    expect(decide(agentSend(), compatible).kind).toBe('accepted')

    const contained = makeView({
      runs: [runRow({ permissionMode: 'auto_accept_edits' })],
      sessions: [sessionRow({ sessionKey: CALLER }), sessionRow({ provider: 'codex' })]
    })
    expect(decide(agentSend(), contained).kind).toBe('accepted')
  })

  it('refuses another workspace and accepts the same project key', () => {
    const elsewhere = agentSend({ payload: { workspaceKey: 'git:/other/.git' } })
    expect(rejectedReason(decide(elsewhere, makeView()))).toBe('target_workspace_mismatch')
    const sameProject = agentSend({ payload: { workspaceKey: 'git:/work/project/.git' } })
    expect(decide(sameProject, makeView()).kind).toBe('accepted')
  })

  it('refuses a hop beyond the ceiling and a hop that does not follow the envelope', () => {
    const tooDeep = agentSend({ identity: identity({ hop: SESSION_MESSAGING_LIMITS.maxHop }), payload: { hop: SESSION_MESSAGING_LIMITS.maxHop + 1 } })
    expect(rejectedReason(decide(tooDeep, makeView()))).toBe('hop_limit_exceeded')
    const mismatched = agentSend({ payload: { hop: 3 } })
    expect(rejectedReason(decide(mismatched, makeView()))).toBe('agent_identity_incomplete')
  })

  it('refuses at the pair ceiling and reports the observed count', () => {
    const at = 1_700_000_000_000
    const window = Math.floor(at / 60_000) * 60_000
    const view = makeView({ limits: { [`per_pair_per_minute:${CALLER}>${TARGET}`]: SESSION_MESSAGING_LIMITS.perPairPerMinute } })
    const result = decide(agentSend({ at }), view)
    expect(rejectedReason(result)).toBe('rate_limited')
    expect(result.kind === 'rejected' ? result.result : undefined).toMatchObject({
      kind: 'per_pair_per_minute',
      observed: SESSION_MESSAGING_LIMITS.perPairPerMinute,
      limit: SESSION_MESSAGING_LIMITS.perPairPerMinute
    })
    expect(window).toBeGreaterThan(0)
  })

  it('refuses a queued send when the target queue is full', () => {
    const queued = Array.from({ length: SESSION_MESSAGING_LIMITS.queuedPerTarget }, (_, index) =>
      runRow({ runId: `queued-${index}`, sessionKey: TARGET, lifecycle: 'queued' })
    )
    const result = decide(agentSend({ payload: { claimMode: 'queued' } }), makeView({ queued }))
    expect(rejectedReason(result)).toBe('queue_full')
  })

  it('keeps every other command closed to agents', () => {
    const result = decide(
      {
        type: 'session.delete',
        commandId: 'del-1',
        actor: 'agent:psess-caller',
        scope: 'system',
        at: 1,
        payloadSha256: 'x',
        agent: identity(),
        payload: { sessionKey: TARGET, cwd: '/work/project' }
      } as OrchestrationCommand,
      makeView()
    )
    expect(rejectedReason(result)).toBe('agent_commands_unsupported')
  })
})

describe('W32-A P2: an agent stops only the chain it started', () => {
  const child = (runId: string, parentRunId: string, sessionKey = CALLER) =>
    runRow({ runId, parentRunId, sessionKey, lifecycle: 'dispatched' })

  it('stops subtasks in its own chain and leaves a sibling chain running', () => {
    const runs = [runRow(), child('child-mine', CALLER_RUN), runRow({ runId: 'run-other', sessionKey: CALLER }), child('child-other', 'run-other')]
    const view = makeView({ runs, grants: [grantRow({ targetSessionKey: CALLER })] })
    const command = {
      type: 'session.stop_subtasks',
      commandId: 'stop-sub-1',
      actor: 'agent:psess-caller',
      scope: 'system',
      at: 1,
      payloadSha256: 'x',
      agent: identity({ grantId: GRANT_ID }),
      payload: { sessionKey: CALLER }
    } as OrchestrationCommand
    const result = decide(command, view)
    expect(result.kind).toBe('accepted')
    const stopped = result.kind === 'accepted' ? result.events.map((event) => event.payload.runId) : []
    expect(stopped).toEqual(['child-mine'])
  })

  it('refuses to stop a run outside its chain', () => {
    const runs = [runRow(), runRow({ runId: 'run-other', sessionKey: CALLER })]
    const view = makeView({ runs, grants: [grantRow({ targetSessionKey: CALLER })] })
    const command = {
      type: 'run.stop',
      commandId: 'stop-run-1',
      actor: 'agent:psess-caller',
      scope: 'system',
      at: 1,
      payloadSha256: 'x',
      agent: identity(),
      payload: { runId: 'run-other' }
    } as OrchestrationCommand
    expect(rejectedReason(decide(command, view))).toBe('invalid_target')
  })

  it('lets the local user stop the session-wide subtask set', () => {
    const runs = [runRow(), child('child-mine', CALLER_RUN), child('child-other', 'run-other')]
    const view = makeView({ runs })
    const command = {
      type: 'session.stop_subtasks',
      commandId: 'stop-sub-user',
      actor: 'user:local',
      scope: 'local',
      at: 1,
      payloadSha256: 'x',
      payload: { sessionKey: CALLER }
    } as OrchestrationCommand
    const result = decide(command, view)
    expect(result.kind).toBe('accepted')
    const stopped = result.kind === 'accepted' ? result.events.map((event) => event.payload.runId) : []
    expect(stopped.sort()).toEqual(['child-mine', 'child-other'])
  })

  it('accepts a run.stop on its own run', () => {
    const command = {
      type: 'run.stop',
      commandId: 'stop-run-2',
      actor: 'agent:psess-caller',
      scope: 'system',
      at: 1,
      payloadSha256: 'x',
      agent: identity(),
      payload: { runId: CALLER_RUN }
    } as OrchestrationCommand
    expect(decide(command, makeView()).kind).toBe('accepted')
  })
})
