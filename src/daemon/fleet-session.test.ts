import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { LOCAL_USER_ACTOR } from '../host-runtime/orchestration/types'
import type { AgentCallerIdentity } from '../shared/session-messaging'
import type { FleetRequest } from '../shared/fleet'
import { capabilityReady, capabilityUnavailable, type ProviderContext } from '../shared/provider'
import type { FleetSessionCaller, FleetSessionCommitPort } from './fleet-session'
import { createFleetSession, FleetSessionError, type FleetSessionDeps } from './fleet-session'

const PEER = `peer:${'b'.repeat(64)}`
const MACHINE = 'mac-test'

interface Fixture {
  root: string
  userData: string
  w1: string
  w2: string
  other: string
  sink: EventSink
  fleet: ReturnType<typeof createFleetSession>
  pumpCalls: () => number
}

const fixtures: Fixture[] = []
afterEach(() => {
  while (fixtures.length > 0) {
    const fixture = fixtures.pop()!
    try {
      fixture.sink.close()
    } catch {
      // the test may have closed it
    }
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

function makeFixture(
  prepareTrustGate: FleetSessionDeps['prepareTrustGate'] = () => undefined,
  runControls?: FleetSessionDeps['runControls']
): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-fleet-session-')))
  const userData = join(root, 'user-data')
  const w1 = join(root, 'workspace-one')
  const w2 = join(root, 'workspace-two')
  const other = join(root, 'workspace-other')
  mkdirSync(userData)
  mkdirSync(w1)
  mkdirSync(w2)
  mkdirSync(other)
  const sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER] })
  const commit: FleetSessionCommitPort = {
    commitSeq: () => Number(
      (sink.handle.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM orch_event').get() as { seq: number }).seq
    ),
    waitForWake: async (timeoutMs) => {
      await new Promise((resolve) => setTimeout(resolve, Math.min(timeoutMs, 2)))
    }
  }
  let pumpCalls = 0
  const deps: FleetSessionDeps = {
    sink,
    prepareTrustGate,
    ...(runControls ? { runControls } : {}),
    machineId: MACHINE,
    commit,
    authorizeWorkspace: (cwd) => {
      const canonical = realpathSync(cwd)
      if (canonical !== w1 && canonical !== w2) throw new Error('workspace not authorized')
      return canonical
    },
    now: () => Date.now(),
    pump: () => { pumpCalls += 1 },
    requestRunStop: () => true,
    workspaceKeyFor: (cwd) => (cwd ? `dir:${realpathSync(cwd)}` : '')
  }
  const fleet = createFleetSession(deps)
  const fixture: Fixture = { root, userData, w1, w2, other, sink, fleet, pumpCalls: () => pumpCalls }
  fixtures.push(fixture)
  return fixture
}

function exec(
  fixture: Fixture,
  type: string,
  commandId: string,
  payload: Record<string, unknown>,
  actor = PEER,
  scope: 'local' | 'remote' | 'system' = 'local'
) {
  const at = Date.now()
  return fixture.sink.execute({
    type,
    commandId,
    actor,
    scope,
    at,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
}

function seedSession(
  fixture: Fixture,
  input: {
    sessionKey: string
    cwd: string
    title?: string
    provider?: string
    runId?: string
    prompt?: string
    permissionMode?: string
  }
): void {
  expect(
    exec(fixture, 'session.create', `seed-create:${input.sessionKey}`, {
      sessionKey: input.sessionKey,
      provider: input.provider ?? 'claude',
      profile: null,
      cwd: input.cwd,
      ...(input.title !== undefined ? { title: input.title } : {})
    }).kind
  ).toBe('accepted')
  if (input.runId) {
    const prompt = input.prompt ?? 'seeded prompt'
    expect(
      exec(fixture, 'run.submit', `seed-submit:${input.runId}`, {
        runId: input.runId,
        sessionKey: input.sessionKey,
        provider: input.provider ?? 'claude',
        profile: null,
        cwd: input.cwd,
        promptPreview: prompt.slice(0, 200),
        userTextPreview: prompt.slice(0, 512),
        claimMode: 'immediate',
        permissionMode: input.permissionMode ?? 'default'
      }).kind
    ).toBe('accepted')
  }
}

function grant(fixture: Fixture, commandId: string, caller: string, target: string): void {
  expect(
    exec(fixture, 'session_message.grant', commandId, { callerSessionKey: caller, targetSessionKey: target }, LOCAL_USER_ACTOR).kind
  ).toBe('accepted')
}

function remoteCaller(overrides: Partial<FleetSessionCaller> = {}): FleetSessionCaller {
  return {
    actor: PEER,
    scope: 'remote',
    origin: { kind: 'user', surface: 'desktop' },
    permissionMode: 'auto_accept_edits',
    ...overrides
  }
}

function localUserCaller(fixture: Fixture, overrides: Partial<FleetSessionCaller> = {}): FleetSessionCaller {
  return {
    actor: LOCAL_USER_ACTOR,
    scope: 'local',
    origin: { kind: 'user', surface: 'desktop' },
    permissionMode: 'auto_accept_edits',
    workspaceCwd: fixture.w1,
    ...overrides
  }
}

function localAgentCaller(
  fixture: Fixture,
  agent: AgentCallerIdentity,
  overrides: Partial<FleetSessionCaller> = {}
): FleetSessionCaller {
  return {
    actor: LOCAL_USER_ACTOR,
    scope: 'local',
    origin: { kind: 'user', surface: 'desktop' },
    permissionMode: 'auto_accept_edits',
    workspaceCwd: fixture.w1,
    agent,
    ...overrides
  }
}

function createRequest(fixture: Fixture, overrides: Record<string, unknown> = {}): Extract<FleetRequest, { op: 'session.create' }> {
  return {
    op: 'session.create',
    clientRequestId: 'client-1',
    machineId: MACHINE,
    workspace: { kind: 'path', path: fixture.w1 },
    model: { provider: 'claude', model: 'claude-sonnet-4', effort: 'high' },
    prompt: 'do the task independently',
    title: 'Fleet task',
    ...overrides
  } as Extract<FleetRequest, { op: 'session.create' }>
}

function outboxStart(fixture: Fixture, runId: string): { state: string; payload: string } {
  return fixture.sink.handle.db
    .prepare("SELECT state, payload FROM orch_outbox WHERE run_id = ? AND kind = 'provider.run.start'")
    .get(runId) as { state: string; payload: string }
}

describe('fleet session creation through the orchestration authority', () => {
  it('does not publish a run without its baseline or take another snapshot on receipt replay', async () => {
    const captures: string[] = []
    const fixture = makeFixture((id, provider, cwd) => {
      if (captures.push(id) === 1) throw new Error('snapshot store unavailable')
      expect(provider).toBe('claude')
      expect(cwd).toBe(fixture.w1)
    })
    const request = createRequest(fixture)
    const caller = remoteCaller({ workspaceCwd: fixture.w1 })
    await expect(fixture.fleet.request(request, caller)).rejects.toThrow('snapshot store unavailable')
    expect(fixture.fleet.createReceipt(request.clientRequestId, caller).status).toBe('missing')
    expect(fixture.sink.getRun(captures[0])).toBeUndefined()
    expect(outboxStart(fixture, captures[0])).toBeUndefined()
    expect(fixture.pumpCalls()).toBe(0)
    const retry = await fixture.fleet.request(request, caller)
    const replay = await fixture.fleet.request(request, caller)
    expect(captures).toEqual([retry.session.activeRunId, retry.session.activeRunId])
    expect(replay.session.activeRunId).toBe(retry.session.activeRunId)
    expect(fixture.sink.listEvents().filter((event) => event.type === 'run.intent_recorded')).toHaveLength(1)
  })

  it.each(['codex', 'pi', 'rotom'] as const)('checks the %s model before creating a session, preserving receipt replay', async provider => {
    const model = 'm'.repeat(128)
    const controls = vi.fn((context: ProviderContext) => Promise.resolve(capabilityReady(context, 'read', {
      models: [{ model: { id: model, providerId: 'upstream' }, label: 'Test', efforts: [] }],
      permissions: [{ id: 'full_access' as const, label: 'Full', description: 'Full' }]
    })))
    const capture = vi.fn()
    const fixture = makeFixture(capture, controls)
    const caller = remoteCaller({ permissionMode: 'full_access' })
    const tooLong = createRequest(fixture, { model: { provider, model: model + 'x' } })
    await expect(fixture.fleet.request(tooLong, caller)).rejects.toMatchObject({ code: 'model_unavailable' })
    expect(fixture.fleet.createReceipt(tooLong.clientRequestId, caller).status).toBe('missing')
    expect(fixture.sink.listEvents()).toHaveLength(0)
    expect(controls).not.toHaveBeenCalled()
    expect(capture).not.toHaveBeenCalled()
    const valid = createRequest(fixture, { model: { provider, model } })
    const { session } = await fixture.fleet.request(valid, caller)
    expect(fixture.sink.getRun(session.activeRunId!)).toMatchObject({ modelId: model })
    expect((await fixture.fleet.request(valid, caller)).session.activeRunId).toBe(session.activeRunId)
    await expect(fixture.fleet.request(tooLong, caller)).rejects.toMatchObject({ code: 'command_payload_conflict' })
    expect(capture).toHaveBeenCalledTimes(1)
    expect(controls).toHaveBeenCalledTimes(provider === 'codex' ? 0 : 1)
  })

  it.each(['rotom', 'pi'] as const)('keeps %s on its own default profile and requires explicit full access', async (provider) => {
    const controls = vi.fn((context: ProviderContext) => Promise.resolve(capabilityReady(context, 'read', {
      models: [{ model: { id: 'model-1', providerId: 'upstream-a' }, label: 'Test', efforts: [] }],
      permissions: [{ id: 'full_access' as const, label: 'Full', description: 'Full' }]
    })))
    const fixture = makeFixture(undefined, controls)
    const request = createRequest(fixture, { model: { provider, model: 'model-1' } })
    const caller = remoteCaller({ workspaceCwd: fixture.w1, permissionMode: 'default' })
    await expect(fixture.fleet.request(request, caller)).rejects.toMatchObject({ code: 'permission_wider_than_caller' })
    const delegated = { ...caller, permissionMode: 'full_access' as const }
    await expect(fixture.fleet.request({ ...request, workspace: { kind: 'path', path: fixture.other } }, delegated))
      .rejects.toMatchObject({ code: 'workspace_not_authorized' })
    await expect(fixture.fleet.request({ ...request, workspace: { kind: 'path', path: fixture.w2 } }, delegated))
      .rejects.toMatchObject({ code: 'target_workspace_mismatch' })
    expect(controls).not.toHaveBeenCalled()
    expect(fixture.sink.listEvents()).toHaveLength(0)
    const { session } = await fixture.fleet.request(request, delegated)
    const profile = `${provider}:default`
    expect(controls).toHaveBeenCalledWith({ providerId: provider, agentProfileId: profile, cwd: fixture.w1 })
    expect(session).toMatchObject({ provider, profile })
    const runId = session.activeRunId!
    expect(fixture.sink.getRun(runId)).toMatchObject({ provider, profile, permissionMode: 'full_access', modelProviderId: 'upstream-a' })
    const effect = JSON.parse(outboxStart(fixture, runId).payload)
    expect(JSON.parse(effect.body.inline)).toMatchObject({
      providerId: provider, agentProfileId: profile, modelId: 'model-1', modelProviderId: 'upstream-a'
    })
    controls.mockRejectedValue(new Error('the catalog is no longer available'))
    expect((await fixture.fleet.request(request, delegated)).session.sessionKey).toBe(session.sessionKey)
    await expect(fixture.fleet.request({ ...request, prompt: 'another job' }, delegated))
      .rejects.toMatchObject({ code: 'command_payload_conflict' })
    expect(controls).toHaveBeenCalledTimes(1)
    expect(fixture.sink.listEvents().filter((event) => event.type === 'run.intent_recorded')).toHaveLength(1)
  })

  it.each([
    ['absent', 'provider_unavailable'], ['disabled', 'provider_unavailable'],
    ['missing', 'model_unavailable'], ['unlabeled', 'model_unavailable'],
    ['ambiguous', 'model_selection_required'], ['profile', 'provider_unavailable'],
    ['workspace', 'provider_unavailable'], ['permissions', 'permission_wider_than_caller']
  ])(
    'refuses %s model evidence without creating a session, run or trust baseline',
    async (scenario, code) => {
      const capture = vi.fn()
      const fixture = makeFixture(capture, scenario === 'absent' ? undefined : async (context) => {
        if (scenario === 'disabled') return capabilityUnavailable(context, 'unsupported', 'disabled')
        const providers = scenario === 'ambiguous' ? ['a', 'b'] : ['a']
        return capabilityReady({
          ...context,
          ...(scenario === 'profile' ? { agentProfileId: 'pi:default' } : {}),
          ...(scenario === 'workspace' ? { cwd: '/different' } : {})
        }, 'read', {
          models: providers.map((upstream) => ({
            model: { id: scenario === 'missing' ? 'other' : 'model-1', ...(scenario === 'unlabeled' ? {} : { providerId: upstream }) },
            label: 'Model', efforts: [], isDefault: upstream === 'a'
          })),
          permissions: scenario === 'permissions' ? [] : [{ id: 'full_access', label: 'Full', description: 'Full' }]
        })
      })
      const request = createRequest(fixture, { model: { provider: 'rotom', model: 'model-1' } })
      const caller = remoteCaller({ permissionMode: 'full_access' })
      await expect(fixture.fleet.request(request, caller)).rejects.toMatchObject({ code })
      expect(fixture.fleet.createReceipt(request.clientRequestId, caller).status).toBe('missing')
      expect(fixture.sink.listEvents()).toHaveLength(0)
      expect(capture).not.toHaveBeenCalled()
      expect(fixture.pumpCalls()).toBe(0)
    }
  )

  it('rechecks the workspace after the RPC catalog returns and before storing the first turn', async () => {
    const fixture = makeFixture(undefined, async (context) => {
      renameSync(fixture.w1, join(fixture.root, 'moved'))
      return capabilityReady(context, 'read', {
        models: [{ model: { id: 'model-1', providerId: 'upstream-a' }, label: 'Test', efforts: [] }],
        permissions: [{ id: 'full_access', label: 'Full', description: 'Full' }]
      })
    })
    const request = createRequest(fixture, { model: { provider: 'pi', model: 'model-1' } })
    await expect(fixture.fleet.request(request, remoteCaller({ permissionMode: 'full_access' })))
      .rejects.toMatchObject({ code: 'workspace_not_authorized' })
    expect(fixture.sink.listEvents()).toHaveLength(0)
  })

  it('creates one independent session and first turn, records receipts, and never duplicates a retry', async () => {
    const fixture = makeFixture()
    const caller = remoteCaller({ workspaceCwd: fixture.w1 })
    const request = createRequest(fixture)

    const first = await fixture.fleet.request(request, caller)
    const sessionKey = first.session.sessionKey
    const runId = first.session.activeRunId
    expect(runId).toEqual(expect.any(String))
    expect(first.session).toMatchObject({
      sessionKey,
      title: 'Fleet task',
      provider: 'claude',
      profile: null,
      cwd: fixture.w1,
      status: 'running',
      machineId: MACHINE
    })
    expect(fixture.pumpCalls()).toBe(1)

    const sessionRow = fixture.sink.getSession(sessionKey)!
    expect(sessionRow).toMatchObject({
      sessionKey,
      provider: 'claude',
      cwd: fixture.w1,
      title: 'Fleet task',
      createdBy: PEER,
      activeRunId: runId,
      conversationId: null,
      parentSessionKey: null,
      rootSessionKey: null,
      lineage: null
    })
    const run = fixture.sink.getRun(runId!)!
    expect(run).toMatchObject({
      runId,
      sessionKey,
      provider: 'claude',
      profile: null,
      cwd: fixture.w1,
      origin: 'remote',
      lifecycle: 'recorded',
      permissionMode: 'auto_accept_edits',
      ownerActor: PEER
    })

    const started = outboxStart(fixture, runId!)
    expect(started.state).toBe('pending')
    const effect = JSON.parse(started.payload) as { body?: { inline?: string } }
    expect(effect.body?.inline).toBeTruthy()
    const detail = JSON.parse(effect.body!.inline!) as Record<string, unknown>
    expect(detail).toMatchObject({
      providerId: 'claude',
      cwd: fixture.w1,
      prompt: 'do the task independently',
      modelId: 'claude-sonnet-4',
      effort: 'high',
      permissionMode: 'auto_accept_edits',
      fleet: { clientRequestId: 'client-1', origin: { kind: 'user', surface: 'desktop' } }
    })
    expect(detail).not.toHaveProperty('resume')
    expect(detail).not.toHaveProperty('conversation')

    const turnBegan = fixture.sink.listEvents().filter((event) => event.type === 'turn.began')
    expect(turnBegan).toHaveLength(1)
    expect(turnBegan[0]?.payload).toMatchObject({ author: 'user', ordinal: 1, runId })

    const receipt = fixture.fleet.createReceipt('client-1', caller)
    expect(receipt).toMatchObject({ status: 'accepted', clientRequestId: 'client-1', sessionKey, runId })
    expect(fixture.fleet.runState(runId!)).toMatchObject({
      runId,
      sessionKey,
      lifecycle: 'recorded',
      stopState: null,
      active: true,
      permissionMode: 'auto_accept_edits',
      cwd: fixture.w1
    })

    const retry = await fixture.fleet.request(request, caller)
    expect(retry.session.sessionKey).toBe(sessionKey)
    expect(retry.session.activeRunId).toBe(runId)
    expect(fixture.sink.listEvents().filter((event) => event.type === 'session.created')).toHaveLength(1)
    expect(fixture.sink.listEvents().filter((event) => event.type === 'run.intent_recorded')).toHaveLength(1)
    expect(fixture.sink.listEvents().filter((event) => event.type === 'turn.began')).toHaveLength(1)
    expect(fixture.pumpCalls()).toBe(2)
  })

  it('refuses the 200-character storage boundary without reserving a session or dispatch receipt', async () => {
    const fixture = makeFixture()
    const caller = localUserCaller(fixture, { permissionMode: 'default' })
    const request = createRequest(fixture, { model: { provider: 'codex', model: 'm'.repeat(200) } })
    await expect(fixture.fleet.request(request, caller)).rejects.toMatchObject({ code: 'model_unavailable' })
    expect(fixture.fleet.createReceipt(request.clientRequestId, caller).status).toBe('missing')
    expect(fixture.sink.listEvents()).toHaveLength(0)
    expect(fixture.pumpCalls()).toBe(0)
  })

  it('stores a large first-turn prompt as a durable external body and can re-query it', async () => {
    const fixture = makeFixture()
    const prompt = `large-turn-${'x'.repeat(17_000)}`
    const request = createRequest(fixture, { clientRequestId: 'large-1', prompt })
    const created = await fixture.fleet.request(request, remoteCaller())
    const runId = created.session.activeRunId!
    const row = outboxStart(fixture, runId)
    const effect = JSON.parse(row.payload) as { body?: { storage: string; sha256: string; bytes: number; inline?: string } }
    expect(effect.body).toMatchObject({ storage: 'external', bytes: expect.any(Number) })
    expect(effect.body?.inline).toBeUndefined()
    const body = fixture.sink.bodyStore.readBody({ storage: 'external', sha256: effect.body!.sha256, bytes: effect.body!.bytes })
    const detail = JSON.parse(body.toString('utf8')) as { prompt: string }
    expect(detail.prompt).toBe(prompt)
    expect(fixture.fleet.createReceipt('large-1', remoteCaller())).toMatchObject({ status: 'accepted', sessionKey: created.session.sessionKey, runId })
  })

  it('records agent and schedule origins without inheriting conversations or lineage', async () => {
    const fixture = makeFixture()
    const agentCaller = remoteCaller({
      origin: { kind: 'agent', sessionKey: 'agent-source-session' },
      workspaceCwd: fixture.w1,
      agent: {
        sessionKey: 'agent-source-session',
        providerSessionKey: 'psess-agent-source',
        runId: 'agent-source-run',
        hop: 1,
        grantId: 'grant:agent-source'
      },
      scheduleRunId: 'sched-run-7',
      permissionMode: 'full_access'
    })
    const agentResult = await fixture.fleet.request(createRequest(fixture, { clientRequestId: 'agent-1' }), agentCaller)
    const agentRun = fixture.sink.getRun(agentResult.session.activeRunId!)!
    expect(agentRun.origin).toBe('agent')
    expect(agentRun.permissionMode).toBe('full_access')
    expect(fixture.sink.listEvents().find((event) => event.type === 'turn.began')?.payload).toMatchObject({ author: 'agent' })
    const agentDetail = JSON.parse(outboxStart(fixture, agentRun.runId).payload) as { body: { inline: string } }
    expect(JSON.parse(agentDetail.body.inline)).toMatchObject({
      fleet: { origin: { kind: 'agent', sessionKey: 'agent-source-session' }, scheduleRunId: 'sched-run-7' }
    })

    const scheduleCaller: FleetSessionCaller = {
      actor: 'system',
      scope: 'local',
      origin: { kind: 'schedule', scheduleId: 'schedule-a', runId: 'schedule-run-a' },
      permissionMode: 'auto_accept_edits',
      scheduleRunId: 'schedule-run-a'
    }
    const scheduleResult = await fixture.fleet.request(createRequest(fixture, { clientRequestId: 'schedule-1' }), scheduleCaller)
    const scheduleRun = fixture.sink.getRun(scheduleResult.session.activeRunId!)!
    expect(scheduleRun.origin).toBe('system')
    expect(scheduleRun.ownerActor).toBe('system')
    expect(scheduleRun.sessionKey).not.toBe(agentRun.sessionKey)
    expect(fixture.sink.getSession(scheduleRun.sessionKey!)?.createdBy).toBe('system')
  })

  it('enforces machine, identity, workspace, and branch boundaries before writing', async () => {
    const fixture = makeFixture()
    const caller = remoteCaller({ workspaceCwd: fixture.w1 })
    const events = () => fixture.sink.listEvents().length

    await expect(fixture.fleet.request(createRequest(fixture, { machineId: 'mac-other' }), caller))
      .rejects.toMatchObject({ code: 'machine_mismatch' })
    await expect(fixture.fleet.request(createRequest(fixture, { workspace: { kind: 'path', path: fixture.w2 } }), caller))
      .rejects.toMatchObject({ code: 'target_workspace_mismatch' })
    await expect(fixture.fleet.request(createRequest(fixture, { workspace: { kind: 'path', path: fixture.other } }), caller))
      .rejects.toMatchObject({ code: 'workspace_not_authorized' })
    await expect(fixture.fleet.request(
      createRequest(fixture, { workspace: { kind: 'git_repo', repository: 'origin/repo', branch: 'feature' } }),
      caller
    )).rejects.toMatchObject({ code: 'workspace_not_resolved' })
    await expect(fixture.fleet.request(createRequest(fixture, { caller: { actor: 'user:local' } }), caller))
      .rejects.toMatchObject({ code: 'invalid_request' })
    await expect(fixture.fleet.request(createRequest(fixture), remoteCaller({ actor: LOCAL_USER_ACTOR })))
      .rejects.toMatchObject({ code: 'target_not_allowed' })
    await expect(fixture.fleet.request(createRequest(fixture), remoteCaller({ scope: 'local' })))
      .rejects.toMatchObject({ code: 'target_not_allowed' })
    await expect(fixture.fleet.request(createRequest(fixture), localUserCaller(fixture, {
      origin: { kind: 'schedule', scheduleId: 's', runId: 'r' }
    }))).rejects.toMatchObject({ code: 'target_not_allowed' })
    expect(fixture.fleet.createReceipt('client-1', caller)).toEqual({ status: 'missing', clientRequestId: 'client-1' })
    expect(events()).toBe(0)

    const resolveRepository = (repository: string) => {
      if (repository === 'origin/repo') return fixture.w1
      throw new Error('unknown repository')
    }
    const branchFixture = createFleetSession({
      sink: fixture.sink,
      prepareTrustGate: () => undefined,
      machineId: MACHINE,
      commit: {
        commitSeq: () => 0,
        waitForWake: async () => undefined
      },
      authorizeWorkspace: () => fixture.w1,
      resolveRepository,
      verifyBranch: (_cwd, branch) => branch === 'main'
    })
    await expect(branchFixture.request(
      createRequest(fixture, { clientRequestId: 'repo-bad-branch', workspace: { kind: 'git_repo', repository: 'origin/repo', branch: 'dev' } }),
      remoteCaller({ workspaceCwd: fixture.w1 })
    )).rejects.toMatchObject({ code: 'workspace_branch_mismatch' })
    const repoResult = await branchFixture.request(
      createRequest(fixture, { clientRequestId: 'repo-good', workspace: { kind: 'git_repo', repository: 'origin/repo', branch: 'main' } }),
      remoteCaller({ workspaceCwd: fixture.w1 })
    )
    expect(repoResult.session.cwd).toBe(fixture.w1)
  })

  it('lets a local agent stop its own created session without opening foreign sessions', async () => {
    const fixture = makeFixture()
    seedSession(fixture, {
      sessionKey: 'caller-session',
      cwd: fixture.w1,
      runId: 'caller-run',
      prompt: 'caller prompt',
      permissionMode: 'auto_accept_edits'
    })
    seedSession(fixture, { sessionKey: 'foreign-session', cwd: fixture.w1, runId: 'foreign-run', prompt: 'foreign' })
    const agent: AgentCallerIdentity = {
      sessionKey: 'caller-session',
      providerSessionKey: 'psess-caller',
      runId: 'caller-run',
      hop: 0,
      grantId: 'grant:none'
    }
    const caller = localAgentCaller(fixture, agent, { origin: { kind: 'agent', sessionKey: 'caller-session' } })
    const created = await fixture.fleet.request(createRequest(fixture, { clientRequestId: 'local-agent-1' }), caller)
    expect(created.session.sessionKey.startsWith('fleet-session-')).toBe(true)
    const session = fixture.sink.getSession(created.session.sessionKey)!
    expect(session).toMatchObject({
      createdBy: LOCAL_USER_ACTOR,
      conversationId: null,
      parentSessionKey: null,
      rootSessionKey: null,
      lineage: null
    })
    const createdRunId = created.session.activeRunId!
    expect(fixture.sink.getRun(createdRunId)?.origin).toBe('agent')
    expect(fixture.sink.listEvents().filter((event) => event.type === 'turn.began').at(-1)?.payload)
      .toMatchObject({ author: 'agent' })

    const stopped = await fixture.fleet.request({
      op: 'session.interrupt', sessionKey: created.session.sessionKey, runId: createdRunId
    }, caller)
    expect(stopped).toMatchObject({
      status: 'accepted',
      sessionKey: created.session.sessionKey,
      runId: createdRunId,
      scope: 'run'
    })
    expect(fixture.sink.getRun(createdRunId)?.stopState).toBe('requested')
    await expect(fixture.fleet.request({
      op: 'session.interrupt', sessionKey: 'foreign-session', runId: 'foreign-run'
    }, caller)).rejects.toMatchObject({ code: 'target_not_allowed' })
  })

  it('stops only the creator’s fleet session and never stops a wider tier than the caller holds', async () => {
    const fixture = makeFixture()
    const creator = remoteCaller({ permissionMode: 'full_access', workspaceCwd: fixture.w1 })
    const created = await fixture.fleet.request(
      createRequest(fixture, { clientRequestId: 'stop-1', workspace: { kind: 'path', path: fixture.w1 } }),
      creator
    )
    const sessionKey = created.session.sessionKey
    const runId = created.session.activeRunId!

    await expect(fixture.fleet.request(
      { op: 'session.interrupt', sessionKey, runId },
      remoteCaller({ permissionMode: 'default' })
    )).rejects.toMatchObject({ code: 'permission_wider_than_caller' })
    await expect(fixture.fleet.request(
      { op: 'session.interrupt', sessionKey, runId },
      remoteCaller({ workspaceCwd: fixture.w2 })
    )).rejects.toMatchObject({ code: 'target_workspace_mismatch' })

    seedSession(fixture, { sessionKey: 'plain-session', cwd: fixture.w1, runId: 'plain-run', permissionMode: 'default' })
    await expect(fixture.fleet.request(
      { op: 'session.interrupt', sessionKey: 'plain-session', runId: 'plain-run' },
      creator
    )).rejects.toMatchObject({ code: 'target_not_allowed' })

    const stopped = await fixture.fleet.request(
      { op: 'session.interrupt', sessionKey, runId, reason: 'scheduled stop' },
      creator
    )
    expect(stopped).toMatchObject({ status: 'accepted', sessionKey, runId, scope: 'run' })
    expect(fixture.sink.getRun(runId)?.stopState).toBe('requested')
    expect(fixture.fleet.runState(runId)?.stopState).toBe('requested')

    const byId = fixture.fleet.stopRun({ runId, reason: 'again', caller: creator })
    expect(byId).toMatchObject({ status: 'accepted', sessionKey, runId, scope: 'run' })
    expect(() => fixture.fleet.stopRun({ runId, caller: creator, reason: 'x'.repeat(501) }))
      .toThrow(FleetSessionError)
    expect(() => fixture.fleet.stopRun({ runId: 'missing-run', caller: creator }))
      .toThrow(expect.objectContaining({ code: 'session_not_found' }))
  })
})

describe('target-machine-local session tools', () => {
  function seedLocalWorld(fixture: Fixture) {
    seedSession(fixture, {
      sessionKey: 'caller-session',
      cwd: fixture.w1,
      title: 'Caller',
      runId: 'caller-run',
      prompt: 'caller prompt',
      permissionMode: 'auto_accept_edits'
    })
    seedSession(fixture, {
      sessionKey: 'target-one',
      cwd: fixture.w1,
      title: 'Target One',
      runId: 'target-run',
      prompt: 'hello-from-target',
      permissionMode: 'auto_accept_edits'
    })
    seedSession(fixture, { sessionKey: 'target-idle', cwd: fixture.w1, title: 'Target Idle' })
    seedSession(fixture, {
      sessionKey: 'other-workspace',
      cwd: fixture.w2,
      title: 'Elsewhere',
      runId: 'other-run',
      prompt: 'other prompt'
    })
    grant(fixture, 'grant-send', 'caller-session', 'target-idle')
    const agent: AgentCallerIdentity = {
      sessionKey: 'caller-session',
      providerSessionKey: 'psess-caller',
      runId: 'caller-run',
      hop: 0,
      grantId: 'grant:grant-send'
    }
    return localAgentCaller(fixture, agent)
  }

  it('lists, reads with continuation, waits, sends, and interrupts through existing gates', async () => {
    const fixture = makeFixture()
    const caller = seedLocalWorld(fixture)

    const workspaceList = await fixture.fleet.request({ op: 'session.list', limit: 20 }, caller)
    expect(workspaceList.sessions.map((row) => row.sessionKey).sort()).toEqual(['caller-session', 'target-idle', 'target-one'])
    expect(workspaceList.sessions.every((row) => row.machineId === MACHINE)).toBe(true)
    expect(workspaceList.total).toBe(3)
    const allList = await fixture.fleet.request({ op: 'session.list', scope: 'all', limit: 20 }, caller)
    expect(allList.sessions.map((row) => row.sessionKey)).toContain('other-workspace')
    const titled = await fixture.fleet.request({ op: 'session.list', titleContains: 'Target', limit: 20 }, caller)
    expect(titled.sessions.map((row) => row.sessionKey).sort()).toEqual(['target-idle', 'target-one'])
    const active = await fixture.fleet.request({ op: 'session.list', status: ['recorded'], limit: 20 }, caller)
    expect(active.sessions.map((row) => row.sessionKey).sort()).toEqual(['caller-session', 'target-one'])
    const cwdList = await fixture.fleet.request({ op: 'session.list', cwd: fixture.w1, limit: 20 }, caller)
    expect(cwdList.total).toBe(3)
    await expect(fixture.fleet.request({ op: 'session.list', cwd: fixture.w2, limit: 20 }, caller))
      .rejects.toMatchObject({ code: 'target_workspace_mismatch' })

    const firstRead = await fixture.fleet.request(
      { op: 'session.read', sessionKey: 'target-one', view: 'turns', limit: 10, maxCharsPerItem: 5 },
      caller
    )
    expect(firstRead.session).toMatchObject({
      sessionKey: 'target-one',
      title: 'Target One',
      provider: 'claude',
      cwd: fixture.w1,
      activeRunId: 'target-run',
      status: 'running',
      machineId: MACHINE
    })
    expect(firstRead.items).toHaveLength(1)
    expect(firstRead.items[0]).toMatchObject({
      text: 'hello',
      textTruncated: true,
      nextTextOffset: 5,
      author: 'user',
      origin: 'local',
      ordinal: 1
    })
    expect(firstRead.items[0]?.itemId).toBe(`target-one:${firstRead.items[0]!.seq}`)
    expect(firstRead.nextSeq).toBe(firstRead.items[0]!.seq)
    expect(firstRead.hasMore).toBe(false)

    const continuation = await fixture.fleet.request({
      op: 'session.read',
      sessionKey: 'target-one',
      itemId: firstRead.items[0]!.itemId,
      textOffset: 5,
      maxCharsPerItem: 5
    }, caller)
    expect(continuation.items[0]).toMatchObject({ text: '-from', textTruncated: true, nextTextOffset: 10 })
    expect(continuation.hasMore).toBe(true)

    await expect(fixture.fleet.request({ op: 'session.read', sessionKey: 'other-workspace' }, caller))
      .rejects.toMatchObject({ code: 'session_not_found' })
    await expect(fixture.fleet.request({ op: 'session.read', sessionKey: 'missing' }, caller))
      .rejects.toMatchObject({ code: 'session_not_found' })

    const settled = await fixture.fleet.request({
      op: 'session.wait', sessionKey: 'target-one', runId: 'different-run', sinceSeq: 0, timeoutMs: 50, until: 'turn_settled'
    }, caller)
    expect(settled).toMatchObject({ sessionKey: 'target-one', runId: 'target-run', timedOut: false, next: 'end_turn' })
    const timedOut = await fixture.fleet.request({
      op: 'session.wait', sessionKey: 'target-one', sinceSeq: 0, timeoutMs: 5, until: 'session_idle'
    }, caller)
    expect(timedOut).toMatchObject({ timedOut: true, next: 'call_again' })

    const sent = await fixture.fleet.request({
      op: 'session.send', sessionKey: 'target-idle', message: 'follow up', clientRequestId: 'send-1'
    }, caller)
    expect(sent).toMatchObject({ status: 'accepted', delivery: 'started' })
    if (sent.status !== 'accepted') throw new Error('expected accepted send')
    const runRow = fixture.sink.getRun(sent.runId)!
    expect(runRow).toMatchObject({
      sessionKey: 'target-idle',
      ownerActor: 'agent:psess-caller',
      origin: 'agent',
      parentRunId: 'caller-run',
      permissionMode: 'default'
    })
    expect(fixture.sink.getSession('target-idle')?.activeRunId).toBe(sent.runId)
    const duplicateSend = await fixture.fleet.request({
      op: 'session.send', sessionKey: 'target-idle', message: 'follow up again', clientRequestId: 'send-1'
    }, caller)
    expect(duplicateSend).toMatchObject({ status: 'rejected', code: 'duplicate_client_request_id' })
    expect(fixture.sink.handle.db.prepare("SELECT COUNT(*) AS n FROM orch_p_run WHERE session_key = 'target-idle'").get())
      .toEqual({ n: 1 })

    const interrupted = await fixture.fleet.request({
      op: 'session.interrupt', sessionKey: 'target-idle', runId: sent.runId, reason: 'stop it'
    }, caller)
    expect(interrupted).toMatchObject({ status: 'accepted', sessionKey: 'target-idle', runId: sent.runId, scope: 'run' })
    expect(fixture.sink.getRun(sent.runId)?.stopState).toBe('requested')

    await expect(fixture.fleet.request({
      op: 'session.interrupt', sessionKey: 'target-one', runId: 'target-run'
    }, caller)).rejects.toMatchObject({ code: 'target_not_allowed' })
  })

  it('requires the original caller run and keeps remote or bound callers out', async () => {
    const fixture = makeFixture()
    const caller = seedLocalWorld(fixture)
    const { agent: _agent, ...withoutAgent } = caller
    await expect(fixture.fleet.request({ op: 'session.list' }, withoutAgent))
      .rejects.toMatchObject({ code: 'target_not_allowed' })
    await expect(fixture.fleet.request({ op: 'session.read', sessionKey: 'target-one' }, withoutAgent))
      .rejects.toMatchObject({ code: 'target_not_allowed' })
    await expect(fixture.fleet.request(
      { op: 'session.send', sessionKey: 'target-idle', message: 'hi', clientRequestId: 'no-agent' },
      withoutAgent
    )).rejects.toMatchObject({ code: 'target_not_allowed' })

    const remoteAgent = remoteCaller({
      origin: { kind: 'agent', sessionKey: 'remote-caller' },
      workspaceCwd: fixture.w1,
      agent: { sessionKey: 'remote-caller', providerSessionKey: 'psess-remote', runId: 'remote-run', hop: 1, grantId: 'grant:x' }
    })
    const remoteSend = await fixture.fleet.request(
      { op: 'session.send', sessionKey: 'target-idle', message: 'hi', clientRequestId: 'remote-send' },
      remoteAgent
    )
    expect(remoteSend).toMatchObject({ status: 'rejected', code: 'target_not_allowed' })
    await expect(fixture.fleet.request(
      { op: 'session.interrupt', sessionKey: 'target-one', runId: 'target-run' },
      remoteAgent
    )).rejects.toMatchObject({ code: 'target_not_allowed' })

    const boundOther = localAgentCaller(fixture, caller.agent!, { workspaceCwd: fixture.w2 })
    const boundedSend = await fixture.fleet.request(
      { op: 'session.send', sessionKey: 'target-idle', message: 'hi', clientRequestId: 'bound-send' },
      boundOther
    )
    expect(boundedSend).toMatchObject({ status: 'rejected', code: 'target_workspace_mismatch' })
    await expect(fixture.fleet.request({ op: 'session.read', sessionKey: 'target-one' }, boundOther))
      .rejects.toMatchObject({ code: 'session_not_found' })
    await expect(fixture.fleet.request({ op: 'session.wait', sessionKey: 'target-one', timeoutMs: 5 }, boundOther))
      .rejects.toMatchObject({ code: 'session_not_found' })
  })

  it('serves a forwarded remote agent inside its workspace frame without opening local sessions or grants', async () => {
    const fixture = makeFixture()
    const forwarded = remoteCaller({
      origin: { kind: 'agent', sessionKey: 'remote-caller' },
      callerProvider: 'claude',
      workspaceCwd: fixture.w1,
      agent: {
        sessionKey: 'remote-caller',
        providerSessionKey: '',
        runId: 'remote-run',
        hop: 1,
        grantId: ''
      }
    })
    seedSession(fixture, { sessionKey: 'outside-bound', cwd: fixture.w2, runId: 'outside-run', prompt: 'outside' })
    const created = await fixture.fleet.request(createRequest(fixture, { clientRequestId: 'forwarded-1' }), forwarded)
    const sessionKey = created.session.sessionKey
    const runId = created.session.activeRunId!

    const list = await fixture.fleet.request({ op: 'session.list', limit: 10 }, forwarded)
    expect(list.sessions.map((row) => row.sessionKey)).toEqual([sessionKey])
    expect(list.total).toBe(1)
    await expect(fixture.fleet.request({ op: 'session.list', cwd: fixture.w2, limit: 10 }, forwarded))
      .rejects.toMatchObject({ code: 'target_workspace_mismatch' })
    await expect(fixture.fleet.request({ op: 'session.read', sessionKey: 'outside-bound' }, forwarded))
      .rejects.toMatchObject({ code: 'session_not_found' })

    const read = await fixture.fleet.request({ op: 'session.read', sessionKey, limit: 5 }, forwarded)
    expect(read.session.sessionKey).toBe(sessionKey)
    expect(read.items.length).toBeGreaterThan(0)
    const waited = await fixture.fleet.request({
      op: 'session.wait', sessionKey, sinceSeq: 0, timeoutMs: 100
    }, forwarded)
    expect(waited.sessionKey).toBe(sessionKey)
    expect(waited.timedOut).toBe(false)

    const wrongAgent = remoteCaller({
      origin: { kind: 'agent', sessionKey: 'other-caller' },
      workspaceCwd: fixture.w1,
      agent: {
        sessionKey: 'other-caller',
        providerSessionKey: 'other-provider-session',
        runId: 'other-run',
        hop: 1,
        grantId: 'grant:other'
      }
    })
    await expect(fixture.fleet.request({
      op: 'session.send', sessionKey, message: 'wrong identity', clientRequestId: 'wrong-send'
    }, wrongAgent)).resolves.toMatchObject({ status: 'rejected', code: 'target_not_allowed' })
    await expect(fixture.fleet.request({
      op: 'session.send', sessionKey, message: 'lower tier', clientRequestId: 'lower-send'
    }, { ...forwarded, permissionMode: 'default' })).resolves.toMatchObject({ status: 'rejected', code: 'permission_wider_than_caller' })
    await expect(fixture.fleet.request({
      op: 'session.send', sessionKey, message: 'unverified', clientRequestId: 'unverified-send'
    }, { ...forwarded, callerProvider: undefined })).resolves.toMatchObject({ status: 'rejected', code: 'cross_provider_permission_unsupported' })

    const send = await fixture.fleet.request({
      op: 'session.send', sessionKey, message: 'follow up', clientRequestId: 'forwarded-send'
    }, forwarded)
    expect(send).toMatchObject({ status: 'accepted', delivery: 'queued', hop: 2 })
    const follow = fixture.sink.getRun((send as { runId: string }).runId)!
    expect(follow).toMatchObject({
      sessionKey,
      origin: 'agent',
      parentRunId: 'remote-run',
      permissionMode: 'auto_accept_edits',
      hop: 2
    })
    expect(send).toMatchObject({ messageId: 'forwarded-send' })
    const second = await fixture.fleet.request({
      op: 'session.send', sessionKey, message: 'follow up', clientRequestId: 'forwarded-send'
    }, forwarded)
    expect(second).toMatchObject({ status: 'rejected', code: 'duplicate_client_request_id' })
    const starts = fixture.sink.handle.db.prepare(
      "SELECT COUNT(*) AS count FROM orch_outbox WHERE kind = 'provider.run.start' AND run_id IN (SELECT run_id FROM orch_p_run WHERE session_key = ?)"
    ).get(sessionKey) as { count: number }
    expect(starts.count).toBe(2)
    const counter = fixture.sink.handle.db.prepare(
      "SELECT COUNT(*) AS count FROM orch_p_session_message_counter WHERE kind = 'per_pair_per_minute' AND scope_key = ?"
    ).get(`remote-caller>${sessionKey}`) as { count: number }
    expect(counter.count).toBe(1)
    const stopped = await fixture.fleet.request({
      op: 'session.interrupt', sessionKey, runId, reason: 'remote stop'
    }, forwarded)
    expect(stopped).toMatchObject({ status: 'accepted', sessionKey, runId, scope: 'run' })
    expect(fixture.sink.getRun(runId)?.stopState).toBe('requested')
  })

  it('runs schedule sessions without an active agent and keeps the creation permission ceiling', async () => {
    const fixture = makeFixture()
    const scheduleCaller: FleetSessionCaller = {
      actor: 'system',
      scope: 'local',
      origin: { kind: 'schedule', scheduleId: 'schedule-ceiling', runId: 'schedule-run-ceiling' },
      permissionMode: 'full_access',
      scheduleRunId: 'schedule-run-ceiling'
    }
    const created = await fixture.fleet.request(
      createRequest(fixture, { clientRequestId: 'schedule-ceiling-1' }),
      scheduleCaller
    )
    const sessionKey = created.session.sessionKey
    const runId = created.session.activeRunId!
    expect(created.session.cwd).toBe(fixture.w1)
    expect(fixture.sink.getRun(runId)?.permissionMode).toBe('full_access')
    await expect(fixture.fleet.request({
      op: 'session.interrupt', sessionKey, runId, reason: 'lower tier'
    }, { ...scheduleCaller, permissionMode: 'default' })).rejects.toMatchObject({ code: 'permission_wider_than_caller' })
    const stopped = await fixture.fleet.request({
      op: 'session.interrupt', sessionKey, runId, reason: 'schedule done'
    }, scheduleCaller)
    expect(stopped).toMatchObject({ status: 'accepted', sessionKey, runId, scope: 'run' })
    expect(fixture.sink.getRun(runId)?.stopState).toBe('requested')
  })
})
