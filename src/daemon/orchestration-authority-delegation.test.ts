import 'reflect-metadata'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import { bindNativeSession } from '../host-runtime/orchestration/native-session-bindings'
import { ConversationStore } from '../main/conversation-store'
import { RemoteInteractionBroker } from '../main/remote/remote-interaction-broker'
import { RunRegistry } from '../main/run-registry'
import { persistPiTaskStatus } from '../main/pi-task-status-store'
import { traceArchiveTurnPath } from '../main/transcript-archive-paths'
import { createRecorderEvidenceFinder } from '../host-runtime/orchestration/recorder-evidence'
import type { BackgroundTask, BackgroundWork } from '../shared/background-work'
import { attachDaemonOrchestrationAuthority } from './orchestration-authority'
import { submitAgentWake } from './agent-wake'
import { acceptSessionDelegate, delegationReservation, type SessionDelegateTargetResolution } from './session-delegation'
import { workspaceKeyForCwd } from './workspace-key'
import { awaitDelegation, inspectTask, readDelegationTask, syncDelegationDeliveriesForParent, confirmDelegationResult } from './session-delegation-delivery'
import { AuthorityMcpTrustGate } from './orchestration-trust-gate'
import {
  cancelWakeRun,
  claimReceipt,
  DELEGATION_WAKE_PREFIX,
  noticeReceipt,
  readWakeRoute,
  resultRefKey,
  runRowById,
  terminalEventForRun
} from './session-delegation-model'

const REGISTERED_PI_PROFILE = 'pi:0123456789abcdef'

it('records not_sent turn delivery when a queued delegation wake is cancelled before dispatch', async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-delegation-pre-dispatch-'))
  const authority = await openAuthority(userDataDir)
  try {
    const cwd = userDataDir
    execCommand(authority.sink, 'session.create', 'f15-session', {
      sessionKey: 'sess-f15', provider: 'codex', profile: null, cwd, title: 'Parent'
    })
    execCommand(authority.sink, 'run.submit', 'f15-parent-run', {
      runId: 'f15-parent', sessionKey: 'sess-f15', provider: 'codex', profile: null, cwd,
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
    })
    expect(authority.sink.getRun('f15-parent')?.lifecycle).toBe('dispatched')
    const queueWake = (wakeKey: string): string => {
      const submitted = submitAgentWake(authority.sink, {
        taskId: `delegation:${wakeKey}`,
        wakeKey: `delegation:${wakeKey}`,
        parentRunId: 'f15-parent',
        delegationRefs: ['result:task-f15@1'],
        sessionKey: 'sess-f15',
        provider: 'codex',
        profile: null,
        cwd,
        prompt: 'wake'
      }, Date.now())
      expect(submitted.status).toBe('recorded')
      const runId = submitted.runId
      if (!runId) throw new Error('expected a recorded wake run id')
      expect(authority.sink.getRun(runId)?.lifecycle).toBe('queued')
      expect(authority.sink.getTurnByRunId(runId)?.delivery).toBe('pending')
      return runId
    }
    const directStopWakeId = queueWake('f15-direct:1')
    const beforeDispatchWakeId = queueWake('f15-dispatch:1')

    execCommand(authority.sink, 'run.stop', 'f15-stop-direct-wake', {
      runId: directStopWakeId, reason: 'delegation_revoked'
    })
    expect(authority.sink.getRun(directStopWakeId)?.lifecycle).toBe('cancelled')
    expect(authority.sink.getTurnByRunId(directStopWakeId)?.delivery).toBe('not_sent')

    const closePayload = { runId: 'f15-parent', step: 'cancelled', reason: 'user_stop', delivery: 'not_sent' }
    const closed = authority.sink.execute({
      type: 'run.effect_result',
      commandId: 'f15-close-parent',
      actor: 'system',
      scope: 'system',
      at: Date.now(),
      payload: closePayload,
      payloadSha256: sha256Hex(canonicalJson(closePayload))
    } as never)
    expect(closed.kind).toBe('accepted')
    expect(authority.sink.getRun('f15-parent')?.lifecycle).toBe('cancelled')

    const detail = JSON.stringify({
      cwd,
      providerId: 'codex',
      conversation: { conversationId: 'sess-f15', ordinal: 1 },
      prompt: 'wake'
    })
    const check = authority.hooks.beforeDispatch({
      runId: beforeDispatchWakeId,
      detail,
      grantScope: 'local',
      isPeerAuthorized: () => true,
      authorizeWorkspace: (candidate) => candidate,
      isProviderAuthenticating: () => false
    })
    expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'delegation_revoked' })
    expect(authority.sink.getRun(beforeDispatchWakeId)?.lifecycle).toBe('cancelled')

    for (const wakeRunId of [directStopWakeId, beforeDispatchWakeId]) {
      const events = authority.sink.listEvents().filter((event) => event.runId === wakeRunId)
      expect(events.some((event) => event.type === 'run.cancelled')).toBe(true)
      // The run provably never dispatched, so its terminal delivery evidence must say not_sent.
      expect(authority.sink.getTurnByRunId(wakeRunId)?.delivery).toBe('not_sent')
      expect(events.find((event) => event.type === 'turn.delivery')?.payload).toMatchObject({
        delivery: 'not_sent', reason: 'delegation_revoked'
      })
    }
  } finally {
    await authority.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

function openAuthority(
  userDataDir: string,
  options: { pumpDispatcher?: () => void; log?: (line: string) => void } = {}
) {
  const conversationStore = new ConversationStore(userDataDir)
  return attachDaemonOrchestrationAuthority({
    userDataDir,
    env: {},
    conversationStore: () => conversationStore,
    runs: new RunRegistry(),
    requestRunStop: () => false,
    log: options.log ?? (() => undefined),
    ...(options.pumpDispatcher ? { pumpDispatcher: options.pumpDispatcher } : {})
  })
}

function execCommand(sink: EventSink, type: string, commandId: string, payload: Record<string, unknown>) {
  const result = sink.execute({
    type,
    commandId,
    actor: 'user:local',
    scope: 'local',
    at: Date.now(),
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
  expect(result.kind, `${type} ${commandId}`).toBe('accepted')
  return result
}

function pendingRunStart(sink: EventSink, runId: string): { state: string; detail: string } {
  const row = sink.handle.db
    .prepare("SELECT state, payload FROM orch_outbox WHERE kind='provider.run.start' AND run_id=?")
    .get(runId) as { state: string; payload: string } | undefined
  expect(row, 'delegated first run has no pending dispatch effect').toBeDefined()
  const payload = JSON.parse(row!.payload) as { body?: { storage?: string; inline?: string } }
  expect(payload.body?.storage).toBe('inline')
  return { state: row!.state, detail: payload.body!.inline! }
}

async function preparePendingDelegation(input: {
  providerId: string
  agentProfileId?: string
  parentProvider?: string
  clientRequestId: string
  parentGrantId?: string
  completeCreateEffect?: boolean
  parentDispatched?: boolean
  pumpDispatcher?: () => void
  log?: (line: string) => void
}) {
  const root = mkdtempSync(join(tmpdir(), 'scry-delegation-trust-'))
  const userDataDir = join(root, 'userData')
  mkdirSync(userDataDir, { recursive: true })
  const workspace = join(root, 'workspace')
  mkdirSync(join(workspace, '.codex'), { recursive: true, mode: 0o700 })
  const configPath = join(workspace, '.codex', 'config.toml')
  writeFileSync(configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v1"]\n')
  const canonicalWorkspace = realpathSync(workspace)
  const parentProvider = input.parentProvider ?? 'codex'
  const authority = await openAuthority(userDataDir, {
    ...(input.pumpDispatcher ? { pumpDispatcher: input.pumpDispatcher } : {}),
    ...(input.log ? { log: input.log } : {})
  })
  execCommand(authority.sink, 'session.create', `parent-${input.clientRequestId}`, {
    sessionKey: 'parent', provider: parentProvider, profile: null, cwd: canonicalWorkspace, title: 'Parent'
  })
  bindNativeSession(authority.sink, { sessionId: 'parent', provider: parentProvider, profile: null, cwd: canonicalWorkspace }, 'parent')
  if (input.parentGrantId) {
    execCommand(authority.sink, 'session.create', `helper-${input.clientRequestId}`, {
      sessionKey: 'helper', provider: parentProvider, profile: null, cwd: canonicalWorkspace, title: 'Helper'
    })
    execCommand(authority.sink, 'session_message.grant', input.parentGrantId.replace(/^grant:/, ''), {
      grantId: input.parentGrantId, callerSessionKey: 'parent', targetSessionKey: 'helper'
    })
  }
  execCommand(authority.sink, 'run.submit', `parent-run-${input.clientRequestId}`, {
    runId: 'parent-run-id', sessionKey: 'parent', provider: parentProvider, profile: null, cwd: canonicalWorkspace,
    claimMode: 'immediate',
    ...(input.parentDispatched === false ? {} : { dispatchImmediately: true }),
    ...(input.parentGrantId ? { grantId: input.parentGrantId } : {}),
    permissionMode: 'full_access'
  })
  const accepted = await acceptSessionDelegate({
    caller: {
      sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0,
      grantId: input.parentGrantId ?? ''
    },
    request: {
      clientRequestId: input.clientRequestId,
      task: `TASK-${input.clientRequestId}`,
      providerId: input.providerId,
      ...(input.agentProfileId ? { agentProfileId: input.agentProfileId } : {})
    }
  }, {
    sink: authority.sink,
    now: () => Date.now(),
    prepareTrustGate: authority.prepareTrustGate
  })
  expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
  if (accepted.status !== 'accepted') throw new Error('delegation was not accepted')
  const effect = authority.sink.handle.db
    .prepare("SELECT effect_id AS effectId, payload FROM orch_outbox WHERE kind='session.delegate.create' AND state='pending'")
    .get() as { effectId: string; payload: string } | undefined
  expect(effect).toBeDefined()
  const firstRunId = String(accepted.taskId)
  if (input.completeCreateEffect === false) {
    expect(authority.sink.getDelegationByClientRequest('parent', input.clientRequestId))
      .toMatchObject({ firstRunId, stage: 'accepted' })
  } else {
    expect(await authority.hooks.createDelegation!({ effectId: effect!.effectId, payload: effect!.payload, attempts: 0 })).toBe('done')
    const delegation = authority.sink.getDelegationByClientRequest('parent', input.clientRequestId)
    expect(delegation).toMatchObject({ firstRunId, stage: 'ready' })
    expect(authority.sink.getRun(firstRunId)?.lifecycle).toBe('recorded')
  }
  return {
    root,
    userDataDir,
    workspace: canonicalWorkspace,
    configPath,
    authority,
    firstRunId,
    childSessionKey: accepted.sessionKey,
    createEffect: effect!
  }
}

function pendingDelegationCreate(sink: EventSink, delegationId: string): { effectId: string; payload: string } {
  const rows = sink.handle.db
    .prepare("SELECT effect_id AS effectId, payload FROM orch_outbox WHERE kind='session.delegate.create' AND state='pending'")
    .all() as Array<{ effectId: string; payload: string }>
  const row = rows.find((candidate) => {
    try { return (JSON.parse(candidate.payload) as { delegationId?: string }).delegationId === delegationId } catch { return false }
  })
  expect(row, 'delegation has no pending create effect').toBeDefined()
  return row!
}

function settleRun(
  authority: Awaited<ReturnType<typeof attachDaemonOrchestrationAuthority>>,
  runId: string,
  commandId: string
): void {
  const settled = { runId, step: 'settled' }
  const decision = authority.sink.execute({
    type: 'run.effect_result',
    commandId,
    actor: 'user:local',
    scope: 'local',
    at: Date.now(),
    payload: settled,
    payloadSha256: sha256Hex(canonicalJson(settled))
  } as never)
  expect(decision.kind).toBe('accepted')
  expect(authority.sink.getRun(runId)).toMatchObject({ lifecycle: 'settled', stopState: null })
}

function settleParentRun(authority: Awaited<ReturnType<typeof attachDaemonOrchestrationAuthority>>): void {
  settleRun(authority, 'parent-run-id', 'parent-natural-settled')
}

function failParentRun(authority: Awaited<ReturnType<typeof attachDaemonOrchestrationAuthority>>): void {
  const failedPayload = { runId: 'parent-run-id', step: 'failed', reason: 'provider_failed' }
  const failed = authority.sink.execute({
    type: 'run.effect_result',
    commandId: 'fail-parent-run',
    actor: 'system',
    scope: 'system',
    at: Date.now(),
    payload: failedPayload,
    payloadSha256: sha256Hex(canonicalJson(failedPayload))
  } as never)
  expect(failed.kind).toBe('accepted')
  expect(authority.sink.getRun('parent-run-id')?.lifecycle).toBe('failed')
}

function deleteSession(
  authority: Awaited<ReturnType<typeof attachDaemonOrchestrationAuthority>>,
  sessionKey: string,
  cwd: string
): void {
  const payload = { sessionKey, cwd }
  const decision = authority.sink.execute({
    type: 'session.delete',
    commandId: `session-delete:${sessionKey}`,
    actor: 'user:local',
    scope: 'local',
    at: Date.now(),
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
  expect(decision.kind).toBe('accepted')
}

function delegationWakeRows(authority: Awaited<ReturnType<typeof attachDaemonOrchestrationAuthority>>) {
  return authority.sink.handle.db.prepare(
    `SELECT run_id AS runId, lifecycle, parent_run_id AS parentRunId
       FROM orch_p_run WHERE intent_command_id LIKE 'agent-wake:delegation:%'
      ORDER BY intent_seq ASC`
  ).all() as Array<{ runId: string; lifecycle: string; parentRunId: string | null }>
}

function dispatchCheck(authority: Awaited<ReturnType<typeof attachDaemonOrchestrationAuthority>>, runId: string, detail: string) {
  return authority.hooks.beforeDispatch({
    runId,
    detail,
    grantScope: 'local',
    isPeerAuthorized: () => true,
    authorizeWorkspace: (cwd) => cwd,
    isProviderAuthenticating: () => false
  })
}

function expectDelegationRefusedBeforeDispatch(
  authority: Awaited<ReturnType<typeof attachDaemonOrchestrationAuthority>>,
  runId: string,
  reason: string
): void {
  const events = authority.sink.listEvents().filter((event) => event.runId === runId)
  expect(events.some((event) => event.type === 'run.dispatched')).toBe(false)
  const cancelled = events.find((event) => event.type === 'run.cancelled')
  expect(cancelled?.payload).toMatchObject({ reason })
  expect(cancelled?.evidence).toEqual(['delegation.pre_dispatch_recheck'])
  expect(authority.sink.getTurnByRunId(runId)?.delivery).toBe('not_sent')
}

const parentCaller = {
  sessionKey: 'parent',
  providerSessionKey: 'p-parent',
  runId: 'parent-run-id',
  hop: 0,
  grantId: ''
}

it.each([
  ['pi', 'complete', 'async'], ['rotom', 'complete', 'async'], ['pi', 'lost', 'async'], ['rotom', 'lost', 'async'],
  ['pi', 'complete', 'wait'], ['rotom', 'lost', 'wait'], ['rotom', 'complete', 'recover']
] as const)('wakes the parent once on a late %s task update (%s, %s) without rewriting the reply', async (providerId, state, mode) => {
  const agentProfileId = providerId === 'pi' ? REGISTERED_PI_PROFILE : 'rotom:default'
  const fixture = await preparePendingDelegation({ providerId, agentProfileId, clientRequestId: 'background-status' })
  const { authority, userDataDir, workspace: cwd, firstRunId: taskId } = fixture
  const { sink } = authority
  try {
    const sessionId = 'native-task'
    const runId = 'app-task'
    const identity = { userDataDir, cwd, providerId, agentProfileId, sessionId }
    const effect = (step: string, extra: Record<string, unknown> = {}) =>
      execCommand(sink, 'run.effect_result', step, { runId: taskId, step, ...extra })
    effect('admitted_and_dispatched')
    effect('session_bound', { nativeSessionId: sessionId, attachNative: true, catalogRunId: runId })
    expect(sink.getRun(taskId)?.appRunId).toBe(runId)

    const task: BackgroundTask = { taskId: 'worker', attemptId: 'original', originRunId: runId, toolUseId: 'tool',
      tool: 'Agent', description: 'background task', observedAt: 1, state: 'running' }
    const work: BackgroundWork = { providerId, phase: 'waiting', quiet: false, lastEventAt: 1, revision: 1,
      tasks: [task], coverage: 'partial', taskStop: 'unavailable' }
    const file = traceArchiveTurnPath(userDataDir, cwd, sessionId, providerId, { runId })
    mkdirSync(dirname(file), { recursive: true })
    const archive = JSON.stringify({ version: 3, providerId, cwd, sessionId, externalSessionId: sessionId, turns: [{
      runId, agentProfileId, done: true, userText: 'work', ts: 1,
      items: [{ runId, kind: 'harness', stage: 'runtime:background_work', backgroundWork: work }],
      turnEvidence: { assistant: { status: 'available', quality: 'exact', value: { text: 'answer' } } }
    }] })
    writeFileSync(file, archive)
    const evidence = createRecorderEvidenceFinder(userDataDir, sink)(taskId)
    expect(evidence?.contentRef).toBeTruthy()
    effect('settled')
    effect('finalized', { contentRef: evidence!.contentRef })
    syncDelegationDeliveriesForParent(sink, parentCaller.runId)
    const view = () => inspectTask(sink, runRowById(sink, taskId)!, { includeText: true }).view
    expect(view()).toMatchObject({ status: 'waiting', waitingFor: 'background' })
    const terminal: BackgroundWork = { ...work, phase: 'inactive', lastEventAt: 3, revision: 2, tasks: [{ ...task, state }] }
    await persistPiTaskStatus({ ...identity, sessionId: 'other-session' }, terminal)
    await persistPiTaskStatus({ ...identity, agentProfileId: 'other-profile' }, terminal)
    expect(view().status).toBe('waiting')
    await persistPiTaskStatus(identity, { ...terminal, tasks: [{ ...task, originRunId: 'other', state }] })
    await persistPiTaskStatus(identity, { ...terminal, tasks: [{ ...task, attemptId: 'different', state }] })
    expect(view().status).toBe('waiting')
    expect(delegationWakeRows(authority)).toHaveLength(0)
    if (mode === 'recover') {
      await persistPiTaskStatus(identity, { ...terminal, lastEventAt: 2, revision: 1,
        tasks: [{ ...task, status: 'unconfirmed', state: 'unknown' }] })
      const queued = delegationWakeRows(authority)
      expect(queued).toHaveLength(1)
      expect(readWakeRoute(sink, sink.getRun(queued[0].runId)!)?.prompt).toContain('状态=需核对')
    }
    const controller = new AbortController()
    const waiting = mode === 'wait' ? awaitDelegation(sink, {
      caller: parentCaller, taskId, timeoutMs: 20_000, signal: controller.signal,
      waitForChange: (budget, signal) => authority.subscribeHub.waitForWake(budget, signal)
    }) : undefined
    await persistPiTaskStatus(identity, terminal)
    await persistPiTaskStatus(identity, terminal)
    if (waiting) {
      // A published sidecar wakes an existing waiter without another ledger event.
      // Abort a stuck wait after the writer and its continuations have drained.
      await new Promise<void>(resolve => setImmediate(resolve))
      controller.abort()
      expect(await waiting).toMatchObject({ next: 'end_turn', timedOut: false, confirmed: true, result: { text: 'answer' } })
    }
    expect(view()).toMatchObject({
      status: state === 'lost' ? 'unknown' : 'completed',
      result: { text: 'answer', ...(state === 'lost' ? { unavailableReason: 'background_unresolved' } : {}) }
    })
    const wakes = delegationWakeRows(authority)
    if (mode === 'wait') expect(wakes).toHaveLength(0)
    else {
      expect(wakes).toMatchObject([{ lifecycle: 'queued', parentRunId: parentCaller.runId }])
      const prompt = readWakeRoute(sink, sink.getRun(wakes[0].runId)!)?.prompt
      expect(prompt).toContain(state === 'lost' ? '状态=需核对' : '状态=完成')
    }
    expect(readFileSync(file, 'utf8')).toBe(archive)
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    await authority.close()
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

function taskDelivery(sink: EventSink, taskId: string) {
  const row = runRowById(sink, taskId)
  expect(row, `task ${taskId} exists`).toBeDefined()
  return inspectTask(sink, row!).result?.delivery
}

function resultRefFor(sink: EventSink, taskId: string): string {
  const terminal = terminalEventForRun(sink, taskId)
  expect(terminal, `task ${taskId} has a terminal event`).toBeDefined()
  return resultRefKey(taskId, terminal!.seq)
}

function wakeRefs(sink: EventSink, runId: string): string[] {
  const row = sink.handle.db
    .prepare('SELECT delegation_refs AS refs FROM orch_p_run WHERE run_id = ?')
    .get(runId) as { refs: string | null } | undefined
  return row?.refs ? JSON.parse(row.refs) as string[] : []
}

async function acceptPendingDelegation(
  authority: Awaited<ReturnType<typeof attachDaemonOrchestrationAuthority>>,
  input: {
    parentSessionKey: string
    parentRunId: string
    clientRequestId: string
    providerId: string
    providerSessionKey?: string
  }
): Promise<string> {
  const accepted = await acceptSessionDelegate({
    caller: {
      sessionKey: input.parentSessionKey,
      providerSessionKey: input.providerSessionKey ?? 'p-parent',
      runId: input.parentRunId,
      hop: 0,
      grantId: ''
    },
    request: {
      clientRequestId: input.clientRequestId,
      task: `TASK-${input.clientRequestId}`,
      providerId: input.providerId
    }
  }, {
    sink: authority.sink,
    now: () => Date.now(),
    prepareTrustGate: authority.prepareTrustGate
  })
  expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
  if (accepted.status !== 'accepted') throw new Error('delegation was not accepted')
  const { delegationId } = delegationReservation(input.parentSessionKey, input.clientRequestId)
  const effect = pendingDelegationCreate(authority.sink, delegationId)
  expect(await authority.hooks.createDelegation!({
    effectId: effect.effectId,
    payload: effect.payload,
    attempts: 0
  })).toBe('done')
  return String(accepted.taskId)
}

it('rejects a prior answer after a delegated run is deleted and accepted again with the same id', async () => {
  const clientRequestId = 'approval-recreated'
  const fixture = await preparePendingDelegation({ providerId: 'codex', clientRequestId })
  const { authority, firstRunId: runId, childSessionKey } = fixture
  const { sink, hooks } = authority
  const broker = new RemoteInteractionBroker((id, detail) => hooks.onRunProgress(id, detail))
  const questionId = 'reused-tool-id'
  const ask = (description: string) => {
    execCommand(sink, 'run.effect_result', 'admit-' + description, { runId, step: 'admitted_and_dispatched' })
    return broker.request(runId, {
      runId, questionId, providerId: 'codex', questionKind: 'permission',
      questions: [{ question: 'Allow?', header: 'Approval', multiSelect: false, options: [{ label: 'Allow once', description }] }]
    }, new AbortController().signal)
  }
  const answer = (answerId: string) => {
    const response = { runId, questionId, behavior: 'answered' as const, answers: { 'Allow?': 'Allow once' } }
    return broker.answer(runId, { answerId, response }, validated => {
      hooks.onQuestionAnswer({ grantScope: 'local', peerCertSHA256: 'a'.repeat(64), runId, ...validated, response })
    })
  }
  try {
    const original = ask('before')
    const previous = randomUUID()
    expect(answer(previous)).toEqual({ status: 'answered' })
    expect((await original).behavior).toBe('answered')
    broker.cancelRun(runId)
    settleRun(authority, runId, 'settle-before')
    deleteSession(authority, childSessionKey, fixture.workspace)
    const next = await acceptPendingDelegation(authority, {
      parentSessionKey: 'parent', parentRunId: 'parent-run-id', clientRequestId,
      providerId: 'codex', providerSessionKey: 'p-parent-next'
    })
    expect(next).toBe(runId)
    const current = ask('after')
    expect(() => answer(previous)).toThrow('answer_payload_conflict')
    expect(sink.getInteraction(runId, questionId)?.state).toBe('open')
    expect(broker.list(runId)).toHaveLength(1)
    const fresh = randomUUID()
    expect(answer(fresh)).toEqual({ status: 'answered' })
    expect((await current).behavior).toBe('answered')
    expect(sink.getInteraction(runId, questionId)?.answerId).toBe(fresh)
  } finally {
    broker.cancelRun(runId)
    await authority.close()
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('captures the delegated trust baseline on acceptance so drift before completion is rejected', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'codex',
    clientRequestId: 'accept-drift-codex',
    completeCreateEffect: false
  })
  try {
    // Acceptance is the authorization instant. The creation effect can complete later, so a
    // config change in between must be measured against the acceptance-time baseline.
    writeFileSync(fixture.configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-after-accept"]\n')
    expect(await fixture.authority.hooks.createDelegation!({
      effectId: fixture.createEffect.effectId,
      payload: fixture.createEffect.payload,
      attempts: 0
    })).toBe('done')
    expect(fixture.authority.sink.getDelegationByClientRequest('parent', 'accept-drift-codex')).toMatchObject({
      firstRunId: fixture.firstRunId,
      stage: 'ready'
    })
    const pending = pendingRunStart(fixture.authority.sink, fixture.firstRunId)
    const check = dispatchCheck(fixture.authority, fixture.firstRunId, pending.detail)
    expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
    if (!check.ok && check.action === 'fail') expect(check.detail).toContain('授权后发生变化')
    const events = fixture.authority.sink.listEvents().filter((event) => event.runId === fixture.firstRunId)
    expect(events.some((event) => event.type === 'run.dispatched')).toBe(false)
  } finally {
    await fixture.authority.close()
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('keeps the acceptance-time trust baseline when a delegate retry follows an indeterminate write', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scry-delegation-retry-baseline-'))
  const userDataDir = join(root, 'userData')
  mkdirSync(userDataDir, { recursive: true })
  const workspace = join(root, 'workspace')
  mkdirSync(join(workspace, '.codex'), { recursive: true, mode: 0o700 })
  const configPath = join(workspace, '.codex', 'config.toml')
  writeFileSync(configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v1"]\n')
  const canonicalWorkspace = realpathSync(workspace)
  const authority = await openAuthority(userDataDir)
  try {
    execCommand(authority.sink, 'session.create', 'parent-retry-baseline', {
      sessionKey: 'parent', provider: 'codex', profile: null, cwd: canonicalWorkspace, title: 'Parent'
    })
    execCommand(authority.sink, 'run.submit', 'parent-run-retry-baseline', {
      runId: 'parent-run-id', sessionKey: 'parent', provider: 'codex', profile: null, cwd: canonicalWorkspace,
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
    })
    const request = { clientRequestId: 'retry-indeterminate-codex', task: 'TASK-retry-indeterminate', providerId: 'codex' }
    const caller = { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' }
    const lossySink = new Proxy(authority.sink, {
      get(target, prop) {
        if (prop === 'execute') {
          return (command: Parameters<EventSink['execute']>[0], txExtras?: Parameters<EventSink['execute']>[1]) => {
            target.execute(command, txExtras)
            throw new Error('write acknowledgement lost after commit')
          }
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
      }
    })
    const first = await acceptSessionDelegate({ caller, request }, {
      sink: lossySink, now: () => Date.now(), prepareTrustGate: authority.prepareTrustGate
    })
    expect(first).toMatchObject({ status: 'rejected', code: 'orchestration_unavailable' })
    expect(authority.sink.getDelegationByClientRequest('parent', request.clientRequestId)).toMatchObject({ stage: 'accepted' })

    // The config changes after the committed acceptance but before the idempotent retry.
    writeFileSync(configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-after-indeterminate"]\n')
    const retried = await acceptSessionDelegate({ caller, request }, {
      sink: authority.sink, now: () => Date.now(), prepareTrustGate: authority.prepareTrustGate
    })
    expect(retried).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (retried.status !== 'accepted') throw new Error('expected accepted retry')
    const { delegationId } = delegationReservation('parent', request.clientRequestId)
    const effect = pendingDelegationCreate(authority.sink, delegationId)
    expect(await authority.hooks.createDelegation!({ effectId: effect.effectId, payload: effect.payload, attempts: 0 })).toBe('done')
    const pending = pendingRunStart(authority.sink, retried.taskId)
    const check = dispatchCheck(authority, retried.taskId, pending.detail)
    expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
    if (!check.ok && check.action === 'fail') expect(check.detail).toContain('授权后发生变化')
    const events = authority.sink.listEvents().filter((event) => event.runId === retried.taskId)
    expect(events.some((event) => event.type === 'run.dispatched')).toBe(false)
  } finally {
    await authority.close().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
})

it('does not overwrite the original acceptance baseline when a delegate retry repeats after MCP config drift', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'codex',
    clientRequestId: 'retry-no-overwrite-codex',
    completeCreateEffect: false
  })
  try {
    writeFileSync(fixture.configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-before-retry"]\n')
    const retried = await acceptSessionDelegate({
      caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'retry-no-overwrite-codex', task: 'TASK-retry-no-overwrite-codex', providerId: 'codex' }
    }, {
      sink: fixture.authority.sink,
      now: () => Date.now(),
      prepareTrustGate: fixture.authority.prepareTrustGate
    })
    expect(retried).toMatchObject({ status: 'accepted', stage: 'accepted', taskId: fixture.firstRunId })
    expect(await fixture.authority.hooks.createDelegation!({
      effectId: fixture.createEffect.effectId,
      payload: fixture.createEffect.payload,
      attempts: 0
    })).toBe('done')
    const pending = pendingRunStart(fixture.authority.sink, fixture.firstRunId)
    const check = dispatchCheck(fixture.authority, fixture.firstRunId, pending.detail)
    expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
    if (!check.ok && check.action === 'fail') expect(check.detail).toContain('授权后发生变化')
  } finally {
    await fixture.authority.close()
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('refuses to dispatch a delegated first run after a restart when its authorization-time trust baseline is gone', async () => {
  const fixture = await preparePendingDelegation({ providerId: 'codex', clientRequestId: 'restart-codex' })
  try {
    expect(pendingRunStart(fixture.authority.sink, fixture.firstRunId).state).toBe('pending')
    await fixture.authority.close()
    writeFileSync(fixture.configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-after-restart"]\n')

    const restarted = await openAuthority(fixture.userDataDir)
    try {
      // Real startup recovery keeps the pending dispatch effect for the dispatcher to claim.
      const pending = pendingRunStart(restarted.sink, fixture.firstRunId)
      expect(pending.state).toBe('pending')
      expect(restarted.sink.getRun(fixture.firstRunId)?.lifecycle).toBe('recorded')
      // A repeated delegate request after restart must not capture the post-restart snapshot as
      // the authorization-time baseline.
      restarted.prepareTrustGate(fixture.firstRunId, 'codex', fixture.workspace)

      const check = dispatchCheck(restarted, fixture.firstRunId, pending.detail)
      expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
      if (!check.ok && check.action === 'fail') expect(check.detail).toContain('信任基线')
      const events = restarted.sink.listEvents().filter((event) => event.runId === fixture.firstRunId)
      expect(events.some((event) => event.type === 'run.dispatched')).toBe(false)
      expect(events.find((event) => event.type === 'run.failed')?.payload?.reason).toBe('trust_gate_rejected')
    } finally {
      await restarted.close()
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('refuses to dispatch a delegation accepted before restart when its baseline would be captured after MCP config changed', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'codex',
    clientRequestId: 'accepted-restart-codex',
    completeCreateEffect: false
  })
  try {
    // A parent that settled naturally before the crash leaves the accepted task dispatchable.
    settleParentRun(fixture.authority)
    await fixture.authority.close()
    writeFileSync(fixture.configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-accepted-restart"]\n')

    const restarted = await openAuthority(fixture.userDataDir)
    try {
      expect(restarted.sink.getDelegationByClientRequest('parent', 'accepted-restart-codex')).toMatchObject({
        firstRunId: fixture.firstRunId,
        stage: 'accepted'
      })
      expect(await restarted.hooks.createDelegation!({
        effectId: fixture.createEffect.effectId,
        payload: fixture.createEffect.payload,
        attempts: 0
      })).toBe('done')
      expect(restarted.sink.getDelegationByClientRequest('parent', 'accepted-restart-codex')).toMatchObject({
        firstRunId: fixture.firstRunId,
        stage: 'ready'
      })
      const pending = pendingRunStart(restarted.sink, fixture.firstRunId)
      const check = dispatchCheck(restarted, fixture.firstRunId, pending.detail)
      expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
      if (!check.ok && check.action === 'fail') expect(check.detail).toContain('信任基线')
      const events = restarted.sink.listEvents().filter((event) => event.runId === fixture.firstRunId)
      expect(events.some((event) => event.type === 'run.dispatched')).toBe(false)
      expect(events.find((event) => event.type === 'run.failed')?.payload?.reason).toBe('trust_gate_rejected')
    } finally {
      await restarted.close()
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('captures a fresh baseline for a delegation accepted after restart', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'codex',
    clientRequestId: 'pre-restart-boundary',
    completeCreateEffect: false
  })
  try {
    settleParentRun(fixture.authority)
    await fixture.authority.close()

    const restarted = await openAuthority(fixture.userDataDir)
    try {
      execCommand(restarted.sink, 'session.create', 'create-parent2', {
        sessionKey: 'parent2', provider: 'codex', profile: null, cwd: fixture.workspace, title: 'Parent2'
      })
      execCommand(restarted.sink, 'run.submit', 'submit-parent2', {
        runId: 'parent2-run-id', sessionKey: 'parent2', provider: 'codex', profile: null, cwd: fixture.workspace,
        claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
      })
      const accepted = await acceptSessionDelegate({
        caller: { sessionKey: 'parent2', providerSessionKey: 'p-parent2', runId: 'parent2-run-id', hop: 0, grantId: '' },
        request: { clientRequestId: 'post-restart-codex', task: 'TASK-post-restart', providerId: 'codex' }
      }, { sink: restarted.sink, now: () => Date.now(), prepareTrustGate: restarted.prepareTrustGate })
      expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
      if (accepted.status !== 'accepted') throw new Error('delegation was not accepted')
      const { delegationId } = delegationReservation('parent2', 'post-restart-codex')
      const effect = pendingDelegationCreate(restarted.sink, delegationId)
      expect(await restarted.hooks.createDelegation!({
        effectId: effect.effectId,
        payload: effect.payload,
        attempts: 0
      })).toBe('done')
      const firstRunId = String(accepted.taskId)
      const pending = pendingRunStart(restarted.sink, firstRunId)
      // Changing the config after the post-restart authorization is drift against the baseline
      // captured for that new authorization, not a missing pre-restart baseline.
      writeFileSync(fixture.configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-after-post-restart"]\n')
      const check = dispatchCheck(restarted, firstRunId, pending.detail)
      expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
      if (!check.ok && check.action === 'fail') expect(check.detail).toContain('授权后发生变化')
    } finally {
      await restarted.close()
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('does not capture a fresh trust baseline when restart replays a completed delegation creation effect', async () => {
  const fixture = await preparePendingDelegation({ providerId: 'codex', clientRequestId: 'replay-codex' })
  try {
    // Model a crash after session.delegation.complete committed but before the create effect was
    // marked done: startup recovery requeues the replayable effect.
    fixture.authority.sink.handle.db
      .prepare("UPDATE orch_outbox SET state='running', lease_owner='daemon:previous', claimed_at=? WHERE kind='session.delegate.create'")
      .run(Date.now())
    const effect = fixture.authority.sink.handle.db
      .prepare("SELECT effect_id AS effectId, payload FROM orch_outbox WHERE kind='session.delegate.create'")
      .get() as { effectId: string; payload: string }
    await fixture.authority.close()
    writeFileSync(fixture.configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-replayed"]\n')

    const restarted = await openAuthority(fixture.userDataDir)
    try {
      const requeued = restarted.sink.handle.db
        .prepare('SELECT state FROM orch_outbox WHERE effect_id = ?')
        .get(effect.effectId) as { state: string }
      expect(requeued.state).toBe('pending')
      expect(await restarted.hooks.createDelegation!({ effectId: effect.effectId, payload: effect.payload, attempts: 0 })).toBe('done')

      const pending = pendingRunStart(restarted.sink, fixture.firstRunId)
      const check = dispatchCheck(restarted, fixture.firstRunId, pending.detail)
      expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
      if (!check.ok && check.action === 'fail') expect(check.detail).toContain('信任基线')
    } finally {
      await restarted.close()
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('refuses to dispatch a delegated first run after restart when its parent session was deleted', async () => {
  const fixture = await preparePendingDelegation({ providerId: 'codex', clientRequestId: 'parent-deleted-codex' })
  try {
    expect(fixture.authority.sink.getDelegationByClientRequest('parent', 'parent-deleted-codex')).toMatchObject({
      firstRunId: fixture.firstRunId,
      stage: 'ready'
    })
    deleteSession(fixture.authority, 'parent', fixture.workspace)
    // Deleting the parent removes the delegation row and the parent's runs/outbox, while the
    // delegated child session, its first run, and its pending dispatch effect survive.
    expect(fixture.authority.sink.getDelegationByClientRequest('parent', 'parent-deleted-codex')).toBeUndefined()
    expect(fixture.authority.sink.getSession(fixture.childSessionKey)?.lineage).toMatchObject({
      kind: 'delegated',
      taskId: fixture.firstRunId
    })
    expect(pendingRunStart(fixture.authority.sink, fixture.firstRunId).state).toBe('pending')
    await fixture.authority.close()
    writeFileSync(fixture.configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-parent-deleted"]\n')

    const restarted = await openAuthority(fixture.userDataDir)
    try {
      // Even a late prepare request must not mint a post-restart snapshot as the original baseline.
      restarted.prepareTrustGate(fixture.firstRunId, 'codex', fixture.workspace)
      const pending = pendingRunStart(restarted.sink, fixture.firstRunId)
      const check = dispatchCheck(restarted, fixture.firstRunId, pending.detail)
      expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'caller_not_active' })
      expectDelegationRefusedBeforeDispatch(restarted, fixture.firstRunId, 'caller_not_active')
    } finally {
      await restarted.close()
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('refuses to dispatch a delegated first run after restart when its parent session was deleted outside the trust gate', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'pi',
    agentProfileId: REGISTERED_PI_PROFILE,
    clientRequestId: 'parent-deleted-pi'
  })
  try {
    deleteSession(fixture.authority, 'parent', fixture.workspace)
    expect(pendingRunStart(fixture.authority.sink, fixture.firstRunId).state).toBe('pending')
    await fixture.authority.close()

    const restarted = await openAuthority(fixture.userDataDir)
    try {
      const pending = pendingRunStart(restarted.sink, fixture.firstRunId)
      const check = dispatchCheck(restarted, fixture.firstRunId, pending.detail)
      expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'caller_not_active' })
      expectDelegationRefusedBeforeDispatch(restarted, fixture.firstRunId, 'caller_not_active')
    } finally {
      await restarted.close()
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('refuses to dispatch a delegated first run when the parent session is archived after completion', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'pi',
    agentProfileId: REGISTERED_PI_PROFILE,
    clientRequestId: 'parent-archived-pi'
  })
  try {
    settleParentRun(fixture.authority)
    execCommand(fixture.authority.sink, 'session.archive', 'archive-parent-after-complete', { sessionKey: 'parent' })
    expect(fixture.authority.sink.getSession('parent')?.archivedAt).not.toBeNull()

    const pending = pendingRunStart(fixture.authority.sink, fixture.firstRunId)
    const check = dispatchCheck(fixture.authority, fixture.firstRunId, pending.detail)
    expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'caller_not_active' })
    expect(fixture.authority.sink.getRun(fixture.firstRunId)).toMatchObject({ lifecycle: 'cancelled', stopState: null })
    expectDelegationRefusedBeforeDispatch(fixture.authority, fixture.firstRunId, 'caller_not_active')
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('refuses to dispatch a delegated first run when a new user run takes over the parent after completion', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'pi',
    agentProfileId: REGISTERED_PI_PROFILE,
    clientRequestId: 'parent-takeover-pi'
  })
  try {
    settleParentRun(fixture.authority)
    execCommand(fixture.authority.sink, 'run.submit', 'parent-takeover-run', {
      runId: 'parent-takeover-run', sessionKey: 'parent', provider: 'codex', profile: null, cwd: fixture.workspace,
      claimMode: 'immediate', permissionMode: 'full_access'
    })
    expect(fixture.authority.sink.getSession('parent')?.activeRunId).toBe('parent-takeover-run')

    const pending = pendingRunStart(fixture.authority.sink, fixture.firstRunId)
    const check = dispatchCheck(fixture.authority, fixture.firstRunId, pending.detail)
    expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'caller_not_active' })
    expect(fixture.authority.sink.getRun(fixture.firstRunId)).toMatchObject({ lifecycle: 'cancelled', stopState: null })
    expectDelegationRefusedBeforeDispatch(fixture.authority, fixture.firstRunId, 'caller_not_active')
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('refuses to dispatch a delegated first run when the parent run is explicitly stopped after completion', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'pi',
    agentProfileId: REGISTERED_PI_PROFILE,
    clientRequestId: 'parent-stopped-pi'
  })
  try {
    execCommand(fixture.authority.sink, 'run.stop', 'stop-parent-after-complete', { runId: 'parent-run-id' })
    expect(fixture.authority.sink.getRun('parent-run-id')?.stopState).toBe('requested')

    const pending = pendingRunStart(fixture.authority.sink, fixture.firstRunId)
    const check = dispatchCheck(fixture.authority, fixture.firstRunId, pending.detail)
    expect(check).toMatchObject({ ok: false, action: 'fail' })
    expect(fixture.authority.sink.getRun(fixture.firstRunId)?.lifecycle).toBe('cancelled')
    expectDelegationRefusedBeforeDispatch(fixture.authority, fixture.firstRunId, 'caller_not_active')
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it.each(['archive', 'stop'] as const)('does not fabricate a cancelled terminal when a dispatched delegated first run replays after parent %s', async (action) => {
  const fixture = await preparePendingDelegation({
    providerId: 'pi',
    agentProfileId: REGISTERED_PI_PROFILE,
    clientRequestId: `parent-dispatched-${action}`
  })
  try {
    const pending = pendingRunStart(fixture.authority.sink, fixture.firstRunId)
    expect(dispatchCheck(fixture.authority, fixture.firstRunId, pending.detail)).toEqual({ ok: true })
    expect(fixture.authority.sink.getRun(fixture.firstRunId)?.lifecycle).toBe('dispatched')

    if (action === 'archive') {
      execCommand(fixture.authority.sink, 'session.archive', 'archive-parent-after-child-dispatch', { sessionKey: 'parent' })
    } else {
      execCommand(fixture.authority.sink, 'run.stop', 'stop-parent-after-child-dispatch', { runId: 'parent-run-id' })
    }

    const replayed = dispatchCheck(fixture.authority, fixture.firstRunId, pending.detail)
    const expiredCheck = fixture.authority.hooks.beforeDispatch({
      runId: fixture.firstRunId,
      grantScope: 'local',
      isPeerAuthorized: () => true,
      authorizeWorkspace: (cwd) => cwd,
      isProviderAuthenticating: () => false
    })
    const events = fixture.authority.sink.listEvents().filter((event) => event.runId === fixture.firstRunId)
    if (action === 'archive') {
      expect(replayed).toMatchObject({ ok: false, action: 'fail', reason: 'illegal_transition' })
      expect(expiredCheck).toMatchObject({ ok: false, action: 'fail', reason: 'illegal_transition' })
      expect(fixture.authority.sink.getRun(fixture.firstRunId)?.lifecycle).toBe('dispatched')
      expect(events.some((event) => event.type === 'run.cancelled')).toBe(false)
      expect(events.some((event) => event.type === 'turn.delivery' && event.payload.delivery === 'not_sent')).toBe(false)
    } else {
      // A parent stop really cascades to the child; it must stop through the stop path, not the
      // delegation pre-dispatch recheck that would mislabel the already dispatched run.
      expect(replayed).toMatchObject({ ok: false, action: 'fail', reason: 'stop_requested' })
      expect(expiredCheck).toMatchObject({ ok: false, action: 'fail', reason: 'illegal_transition' })
      expect(events.some((event) => event.type === 'run.stop_requested')).toBe(true)
      expect(events.some((event) => event.type === 'run.cancelled' &&
        Array.isArray(event.evidence) && event.evidence.includes('delegation.pre_dispatch_recheck'))).toBe(false)
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('still dispatches a delegated first run after the parent run settles naturally', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'pi',
    agentProfileId: REGISTERED_PI_PROFILE,
    clientRequestId: 'parent-settled-pi'
  })
  try {
    settleParentRun(fixture.authority)
    expect(fixture.authority.sink.getRun('parent-run-id')).toMatchObject({
      lifecycle: 'settled',
      stopState: null
    })
    const pending = pendingRunStart(fixture.authority.sink, fixture.firstRunId)
    expect(dispatchCheck(fixture.authority, fixture.firstRunId, pending.detail)).toEqual({ ok: true })
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('still dispatches a delegated first run after a host restart interrupts its parent without a stop request', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'pi',
    agentProfileId: REGISTERED_PI_PROFILE,
    clientRequestId: 'parent-restart-interrupted-pi'
  })
  try {
    expect(fixture.authority.sink.getRun('parent-run-id')?.lifecycle).toBe('dispatched')
    await fixture.authority.close()

    const restarted = await openAuthority(fixture.userDataDir)
    try {
      expect(restarted.sink.getRun('parent-run-id')).toMatchObject({
        lifecycle: 'interrupted',
        stopState: null
      })
      const pending = pendingRunStart(restarted.sink, fixture.firstRunId)
      expect(pending.state).toBe('pending')
      expect(dispatchCheck(restarted, fixture.firstRunId, pending.detail)).toEqual({ ok: true })
    } finally {
      await restarted.close()
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('refuses to dispatch a delegated first run after stage ready when the parent grant is later explicitly revoked', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'pi',
    agentProfileId: REGISTERED_PI_PROFILE,
    clientRequestId: 'parent-grant-revoked-after-ready',
    parentGrantId: 'grant:parent-ready-revoked'
  })
  try {
    expect(fixture.authority.sink.getDelegationByClientRequest('parent', 'parent-grant-revoked-after-ready'))
      .toMatchObject({ firstRunId: fixture.firstRunId, stage: 'ready' })
    execCommand(fixture.authority.sink, 'session_message.revoke', 'revoke-parent-after-ready', {
      grantId: 'grant:parent-ready-revoked'
    })
    expect(fixture.authority.sink.handle.db.prepare(
      'SELECT revocation_source AS revocationSource FROM orch_p_session_message_grant WHERE grant_id=?'
    ).get('grant:parent-ready-revoked')).toEqual({ revocationSource: 'explicit' })

    const pending = pendingRunStart(fixture.authority.sink, fixture.firstRunId)
    const check = dispatchCheck(fixture.authority, fixture.firstRunId, pending.detail)
    expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'target_not_allowed' })
    expectDelegationRefusedBeforeDispatch(fixture.authority, fixture.firstRunId, 'target_not_allowed')
    expect(fixture.authority.sink.getSession(fixture.childSessionKey)).toBeDefined()
    expect(fixture.authority.sink.getDelegationByClientRequest('parent', 'parent-grant-revoked-after-ready'))
      .toMatchObject({ firstRunId: fixture.firstRunId, stage: 'ready' })
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('still dispatches a delegated first run after stage ready when the parent grant is only automatically revoked', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'pi',
    agentProfileId: REGISTERED_PI_PROFILE,
    clientRequestId: 'parent-grant-auto-revoked-after-ready',
    parentGrantId: 'grant:parent-ready-auto-revoked'
  })
  try {
    execCommand(fixture.authority.sink, 'session_message.revoke', 'revoke-parent-auto-after-ready', {
      grantId: 'grant:parent-ready-auto-revoked',
      automatic: true
    })
    expect(fixture.authority.sink.handle.db.prepare(
      'SELECT revocation_source AS revocationSource FROM orch_p_session_message_grant WHERE grant_id=?'
    ).get('grant:parent-ready-auto-revoked')).toEqual({ revocationSource: 'automatic' })

    const pending = pendingRunStart(fixture.authority.sink, fixture.firstRunId)
    expect(dispatchCheck(fixture.authority, fixture.firstRunId, pending.detail)).toEqual({ ok: true })
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('refuses to dispatch a delegation wake after restart when the pre-restart authorization baseline is gone', async () => {
  const fixture = await preparePendingDelegation({ providerId: 'codex', clientRequestId: 'wake-restart-codex' })
  try {
    const firstPending = pendingRunStart(fixture.authority.sink, fixture.firstRunId)
    expect(dispatchCheck(fixture.authority, fixture.firstRunId, firstPending.detail)).toEqual({ ok: true })
    settleRun(fixture.authority, fixture.firstRunId, 'settle-delegated-child')
    settleParentRun(fixture.authority)
    expect(delegationWakeRows(fixture.authority)).toHaveLength(0)
    await fixture.authority.close()
    writeFileSync(fixture.configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-wake-restart"]\n')

    const restarted = await openAuthority(fixture.userDataDir)
    try {
      const wakes = delegationWakeRows(restarted)
      expect(wakes).toHaveLength(1)
      const wake = wakes[0]!
      expect(wake.parentRunId).toBe('parent-run-id')
      expect(['recorded', 'queued']).toContain(wake.lifecycle)
      const pending = pendingRunStart(restarted.sink, wake.runId)
      expect(pending.detail).toContain(`result:${fixture.firstRunId}@`)
      const check = dispatchCheck(restarted, wake.runId, pending.detail)
      expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
      if (!check.ok && check.action === 'fail') expect(check.detail).toContain('信任基线')
      const events = restarted.sink.listEvents().filter((event) => event.runId === wake.runId)
      expect(events.some((event) => event.type === 'run.dispatched')).toBe(false)
    } finally {
      await restarted.close()
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

async function preparePostRestartDelegation(
  restarted: Awaited<ReturnType<typeof attachDaemonOrchestrationAuthority>>,
  fixture: { workspace: string },
  input: {
    clientRequestId: string
    parentSessionKey: string
    parentRunId: string
    providerId: string
    agentProfileId?: string
    parentProvider?: string
  }
) {
  const parentProvider = input.parentProvider ?? 'codex'
  execCommand(restarted.sink, 'session.create', `create-${input.parentSessionKey}`, {
    sessionKey: input.parentSessionKey, provider: parentProvider, profile: null, cwd: fixture.workspace,
    title: 'Parent post restart'
  })
  bindNativeSession(restarted.sink, {
    sessionId: input.parentSessionKey, provider: parentProvider, profile: null, cwd: fixture.workspace
  }, input.parentSessionKey)
  execCommand(restarted.sink, 'run.submit', `submit-${input.parentRunId}`, {
    runId: input.parentRunId, sessionKey: input.parentSessionKey, provider: parentProvider, profile: null,
    cwd: fixture.workspace, claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
  })
  const accepted = await acceptSessionDelegate({
    caller: {
      sessionKey: input.parentSessionKey, providerSessionKey: `p-${input.parentSessionKey}`,
      runId: input.parentRunId, hop: 0, grantId: ''
    },
    request: {
      clientRequestId: input.clientRequestId,
      task: `TASK-${input.clientRequestId}`,
      providerId: input.providerId,
      ...(input.agentProfileId ? { agentProfileId: input.agentProfileId } : {})
    }
  }, { sink: restarted.sink, now: () => Date.now(), prepareTrustGate: restarted.prepareTrustGate })
  expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
  if (accepted.status !== 'accepted') throw new Error('delegation was not accepted')
  const { delegationId } = delegationReservation(input.parentSessionKey, input.clientRequestId)
  const effect = pendingDelegationCreate(restarted.sink, delegationId)
  expect(await restarted.hooks.createDelegation!({
    effectId: effect.effectId,
    payload: effect.payload,
    attempts: 0
  })).toBe('done')
  return { firstRunId: String(accepted.taskId), childSessionKey: accepted.sessionKey }
}

it('dispatches a delegation wake accepted after restart against its authorization-time parent baseline', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'codex', clientRequestId: 'pre-restart-boundary-wake', completeCreateEffect: false
  })
  try {
    settleParentRun(fixture.authority)
    await fixture.authority.close()
    const restarted = await openAuthority(fixture.userDataDir)
    try {
      const parentRunId = 'parent2-run-id'
      const { firstRunId } = await preparePostRestartDelegation(restarted, fixture, {
        clientRequestId: 'post-restart-wake-codex',
        parentSessionKey: 'parent2',
        parentRunId,
        providerId: 'codex'
      })
      const firstPending = pendingRunStart(restarted.sink, firstRunId)
      expect(dispatchCheck(restarted, firstRunId, firstPending.detail)).toEqual({ ok: true })
      settleRun(restarted, firstRunId, 'settle-post-restart-child')
      settleRun(restarted, parentRunId, 'settle-post-restart-parent')
      syncDelegationDeliveriesForParent(restarted.sink, parentRunId, { now: Date.now() })
      const wakes = delegationWakeRows(restarted)
      expect(wakes).toHaveLength(1)
      const wake = wakes[0]!
      expect(wake.parentRunId).toBe(parentRunId)
      const pending = pendingRunStart(restarted.sink, wake.runId)
      expect(pending.detail).toContain(`result:${firstRunId}@`)
      expect(dispatchCheck(restarted, wake.runId, pending.detail)).toEqual({ ok: true })
    } finally {
      await restarted.close()
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('rejects a post-restart delegation wake when MCP config changes after authorization', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'codex', clientRequestId: 'pre-restart-boundary-wake-drift', completeCreateEffect: false
  })
  try {
    settleParentRun(fixture.authority)
    await fixture.authority.close()
    const restarted = await openAuthority(fixture.userDataDir)
    try {
      const parentRunId = 'parent-drift-run-id'
      const { firstRunId } = await preparePostRestartDelegation(restarted, fixture, {
        clientRequestId: 'post-restart-wake-drift',
        parentSessionKey: 'parent-drift',
        parentRunId,
        providerId: 'codex'
      })
      const firstPending = pendingRunStart(restarted.sink, firstRunId)
      expect(dispatchCheck(restarted, firstRunId, firstPending.detail)).toEqual({ ok: true })
      settleRun(restarted, firstRunId, 'settle-drift-child')
      settleRun(restarted, parentRunId, 'settle-drift-parent')
      writeFileSync(fixture.configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-after-post-restart-wake"]\n')
      syncDelegationDeliveriesForParent(restarted.sink, parentRunId, { now: Date.now() })
      const wakes = delegationWakeRows(restarted)
      expect(wakes).toHaveLength(1)
      const pending = pendingRunStart(restarted.sink, wakes[0]!.runId)
      const check = dispatchCheck(restarted, wakes[0]!.runId, pending.detail)
      expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
      if (!check.ok && check.action === 'fail') expect(check.detail).toContain('授权后发生变化')
    } finally {
      await restarted.close()
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('delivers valid refs in a mixed wake after restart while withholding the baseline-less pre-restart ref unconsumed', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'codex',
    clientRequestId: 'mixed-wake-pre',
    parentDispatched: false
  })
  try {
    const prePending = pendingRunStart(fixture.authority.sink, fixture.firstRunId)
    expect(dispatchCheck(fixture.authority, fixture.firstRunId, prePending.detail)).toEqual({ ok: true })
    settleRun(fixture.authority, fixture.firstRunId, 'settle-mixed-pre-child')
    await fixture.authority.close()

    const restarted = await openAuthority(fixture.userDataDir)
    try {
      // Startup sync builds a queued wake for the unclaimed pre-restart result while the parent
      // session is active. Its baseline was lost with the previous process.
      const preWake = delegationWakeRows(restarted).find((row) => row.parentRunId === 'parent-run-id')
      expect(preWake?.lifecycle).toBe('queued')
      const accepted = await acceptSessionDelegate({
        caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
        request: { clientRequestId: 'mixed-wake-post', task: 'TASK-mixed-wake-post', providerId: 'codex' }
      }, {
        sink: restarted.sink,
        now: () => Date.now(),
        prepareTrustGate: restarted.prepareTrustGate
      })
      expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
      if (accepted.status !== 'accepted') throw new Error('delegation was not accepted')
      const { delegationId } = delegationReservation('parent', 'mixed-wake-post')
      const effect = pendingDelegationCreate(restarted.sink, delegationId)
      expect(await restarted.hooks.createDelegation!({
        effectId: effect.effectId,
        payload: effect.payload,
        attempts: 0
      })).toBe('done')
      const postTaskId = String(accepted.taskId)
      const postPending = pendingRunStart(restarted.sink, postTaskId)
      expect(dispatchCheck(restarted, postTaskId, postPending.detail)).toEqual({ ok: true })
      settleRun(restarted, postTaskId, 'settle-mixed-post-child')
      syncDelegationDeliveriesForParent(restarted.sink, 'parent-run-id', { now: Date.now() })

      const wakes = delegationWakeRows(restarted).filter((row) => row.parentRunId === 'parent-run-id')
      expect(wakes).toHaveLength(1)
      const wake = wakes[0]!
      expect(wake.lifecycle).toBe('queued')
      const refsBefore = restarted.sink.handle.db
        .prepare('SELECT delegation_refs AS refs FROM orch_p_run WHERE run_id = ?')
        .get(wake.runId) as { refs: string }
      expect(refsBefore.refs).toContain(`result:${fixture.firstRunId}@`)
      expect(refsBefore.refs).toContain(`result:${postTaskId}@`)

      // A failed parent is still an open session: its pending result wake remains deliverable.
      const failedPayload = { runId: 'parent-run-id', step: 'failed', reason: 'provider_failed' }
      const failed = restarted.sink.execute({
        type: 'run.effect_result',
        commandId: 'fail-mixed-parent',
        actor: 'system',
        scope: 'system',
        at: Date.now(),
        payload: failedPayload,
        payloadSha256: sha256Hex(canonicalJson(failedPayload))
      } as never)
      expect(failed.kind).toBe('accepted')
      expect(restarted.sink.getRun('parent-run-id')?.lifecycle).toBe('failed')
      const pending = pendingRunStart(restarted.sink, wake.runId)
      expect(dispatchCheck(restarted, wake.runId, pending.detail)).toEqual({ ok: true })
      expect(restarted.sink.getRun(wake.runId)?.lifecycle).toBe('dispatched')
      const refsAfter = JSON.parse((restarted.sink.handle.db
        .prepare('SELECT delegation_refs AS refs FROM orch_p_run WHERE run_id = ?')
        .get(wake.runId) as { refs: string }).refs) as string[]
      const preRefKey = resultRefFor(restarted.sink, fixture.firstRunId)
      const postRefKey = resultRefFor(restarted.sink, postTaskId)
      expect(refsAfter).toEqual([postRefKey])
      expect(noticeReceipt(restarted.sink, preRefKey)).toBe(false)
      expect(claimReceipt(restarted.sink, preRefKey)).toBe(false)
      expect(taskDelivery(restarted.sink, fixture.firstRunId)).toEqual({ state: 'pending' })
      expect(taskDelivery(restarted.sink, postTaskId)).toEqual({ state: 'delivered', wakeRunId: wake.runId })

      // The baseline-less ref stays unconsumed and withheld for this process, so a later sync
      // cannot rebuild a poisoned wake or starve the valid ref again.
      syncDelegationDeliveriesForParent(restarted.sink, 'parent-run-id', { now: Date.now() })
      expect(delegationWakeRows(restarted).filter((row) => row.parentRunId === 'parent-run-id')).toHaveLength(1)
      expect(wakeRefs(restarted.sink, wake.runId)).toEqual([postRefKey])
      expect(noticeReceipt(restarted.sink, preRefKey)).toBe(false)
      expect(taskDelivery(restarted.sink, fixture.firstRunId)).toEqual({ state: 'pending' })

      // The dispatched wake is an active caller for the parent session, so the baseline-less result
      // can still be retrieved and confirmed explicitly without resurrecting or re-receipting it.
      const read = readDelegationTask(restarted.sink, {
        caller: {
          sessionKey: 'parent',
          providerSessionKey: 'p-wake',
          runId: wake.runId,
          hop: 1,
          grantId: ''
        },
        taskId: fixture.firstRunId,
        now: Date.now()
      })
      if ('error' in read) throw new Error(read.error.message)
      expect(read.confirmed).toBe(true)
      expect(read.result?.delivery).toEqual({ state: 'confirmed' })
      expect(noticeReceipt(restarted.sink, preRefKey)).toBe(false)
      syncDelegationDeliveriesForParent(restarted.sink, 'parent-run-id', { now: Date.now() })
      expect(delegationWakeRows(restarted).filter((row) => row.parentRunId === 'parent-run-id')).toHaveLength(1)
    } finally {
      await restarted.close()
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it.each([
  { provider: 'pi', profile: REGISTERED_PI_PROFILE, clientRequestId: 'wake-pi' },
  { provider: 'rotom', profile: 'rotom:default', clientRequestId: 'wake-rotom' }
])('keeps dispatching a pre-restart delegation wake for $provider outside the MCP trust gate', async ({ provider, profile, clientRequestId }) => {
  const fixture = await preparePendingDelegation({
    providerId: provider,
    agentProfileId: profile,
    parentProvider: provider,
    clientRequestId
  })
  try {
    const firstPending = pendingRunStart(fixture.authority.sink, fixture.firstRunId)
    expect(dispatchCheck(fixture.authority, fixture.firstRunId, firstPending.detail)).toEqual({ ok: true })
    settleRun(fixture.authority, fixture.firstRunId, `settle-${clientRequestId}-child`)
    settleParentRun(fixture.authority)
    await fixture.authority.close()
    writeFileSync(fixture.configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-after-restart"]\n')

    const restarted = await openAuthority(fixture.userDataDir)
    try {
      const wakes = delegationWakeRows(restarted)
      expect(wakes).toHaveLength(1)
      const pending = pendingRunStart(restarted.sink, wakes[0]!.runId)
      expect(dispatchCheck(restarted, wakes[0]!.runId, pending.detail)).toEqual({ ok: true })
    } finally {
      await restarted.close()
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('rejects an ordinary pending run after a restart when MCP config changed after authorization', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scry-ordinary-run-restart-'))
  const userDataDir = join(root, 'userData')
  mkdirSync(userDataDir, { recursive: true })
  const workspace = join(root, 'workspace')
  mkdirSync(join(workspace, '.codex'), { recursive: true, mode: 0o700 })
  const configPath = join(workspace, '.codex', 'config.toml')
  writeFileSync(configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v1"]\n')
  const authority = await openAuthority(userDataDir)
  try {
    const canonicalWorkspace = realpathSync(workspace)
    const detail = JSON.stringify({ cwd: canonicalWorkspace, providerId: 'codex', prompt: 'ordinary' })
    execCommand(authority.sink, 'session.create', 'create-ordinary', {
      sessionKey: 'sess-ordinary', provider: 'codex', profile: null, cwd: canonicalWorkspace, title: 'Ordinary'
    })
    // Submit through the authority so the v1 snapshot is captured and persisted at authorization time.
    const submitted = authority.hooks.submitSync({
      grantScope: 'local',
      scopedIntentId: 'ordinary-restart-submit',
      detail
    })
    const runId = submitted.runId
    expect(authority.sink.getRun(runId)?.lifecycle).toBe('recorded')
    await authority.close()
    writeFileSync(configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-ordinary"]\n')

    const restarted = await openAuthority(userDataDir)
    try {
      const pending = pendingRunStart(restarted.sink, runId)
      const check = dispatchCheck(restarted, runId, pending.detail)
      expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
      if (!check.ok && check.action === 'fail') expect(check.detail).toContain('授权后发生变化')
      const events = restarted.sink.listEvents().filter((event) => event.runId === runId)
      expect(events.some((event) => event.type === 'run.dispatched')).toBe(false)
      expect(events.find((event) => event.type === 'run.failed')?.payload?.reason).toBe('trust_gate_rejected')
    } finally {
      await restarted.close()
    }
  } finally {
    await authority.close().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
})

function fillTrustBaselines(
  authority: Awaited<ReturnType<typeof openAuthority>>,
  workspace: string,
  kind: 'delegation-wake' | 'ordinary'
): void {
  const db = authority.sink.handle.db
  const prefix = `${kind}:pressure-`
  // Exceed the 4096-entry durable cache without a separate disk flush for each snapshot.
  const count = 4_200
  db.transaction(() => {
    for (let i = 0; i < count; i += 1) {
      authority.prepareTrustGate(`${prefix}${i}`, 'codex', workspace)
    }
  })()
  expect(db.prepare('SELECT COUNT(*) AS n FROM orch_meta WHERE key LIKE ?').get(`mcp-trust-baseline:${prefix}%`))
    .toEqual({ n: kind === 'ordinary' ? count : 0 })
}

it.each(['warm', 'evicted'] as const)('does not recapture a missing stored baseline on duplicate submit with a %s cache entry', async (state) => {
  const root = mkdtempSync(join(tmpdir(), 'scry-ordinary-duplicate-replay-'))
  const userDataDir = join(root, 'userData')
  mkdirSync(userDataDir, { recursive: true })
  const workspace = join(root, 'workspace')
  mkdirSync(join(workspace, '.codex'), { recursive: true, mode: 0o700 })
  const configPath = join(workspace, '.codex', 'config.toml')
  writeFileSync(configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v1"]\n')
  const authority = await openAuthority(userDataDir)
  const runId = '11111111-1111-4111-8111-111111111111'
  try {
    const canonicalWorkspace = realpathSync(workspace)
    const detail = JSON.stringify({
      cwd: canonicalWorkspace,
      providerId: 'codex',
      conversation: { conversationId: 'conv-duplicate-replay', runId, ordinal: 1 },
      prompt: 'ordinary'
    })
    const first = authority.hooks.submitSync({
      grantScope: 'local',
      scopedIntentId: 'duplicate-replay-submit',
      detail
    })
    expect(first).toMatchObject({ runId, status: 'recorded' })
    const pending = pendingRunStart(authority.sink, runId)
    const deleted = authority.sink.handle.db
      .prepare('DELETE FROM orch_meta WHERE key = ?')
      .run(`mcp-trust-baseline:${runId}`)
    expect(deleted.changes).toBe(1)
    if (state === 'evicted') fillTrustBaselines(authority, canonicalWorkspace, 'ordinary')
    writeFileSync(configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-replay"]\n')
    const replay = authority.hooks.submitSync({
      grantScope: 'local',
      scopedIntentId: 'duplicate-replay-submit',
      detail,
      immediateDispatch: {
        authorizeWorkspace: (cwd) => cwd,
        isPeerAuthorized: () => true,
        isProviderAuthenticating: () => false
      }
    })
    expect(replay).toMatchObject({ runId, status: 'duplicate' })
    const after = authority.sink.handle.db
      .prepare('SELECT value FROM orch_meta WHERE key = ?')
      .get(`mcp-trust-baseline:${runId}`) as { value: string } | undefined
    expect(after).toBeUndefined()
    const check = dispatchCheck(authority, runId, pending.detail)
    expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
    if (!check.ok && check.action === 'fail') {
      expect(check.detail).toContain(state === 'warm' ? '授权后发生变化' : '无法证明授权时的 MCP 信任基线')
    }
    expect(authority.sink.listEvents().some((event) => event.type === 'run.dispatched' && event.runId === runId)).toBe(false)
  } finally {
    await authority.close().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
})

it('persists only the hashed ordinary-run baseline without environment or raw snapshot errors', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scry-ordinary-baseline-record-'))
  const userDataDir = join(root, 'userData')
  mkdirSync(userDataDir, { recursive: true })
  const workspace = join(root, 'workspace')
  mkdirSync(join(workspace, '.codex'), { recursive: true, mode: 0o700 })
  writeFileSync(join(workspace, '.codex', 'config.toml'), '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v1"]\n')
  const authority = await openAuthority(userDataDir)
  try {
    const canonicalWorkspace = realpathSync(workspace)
    execCommand(authority.sink, 'session.create', 'create-ordinary-record', {
      sessionKey: 'sess-ordinary-record', provider: 'codex', profile: null, cwd: canonicalWorkspace, title: 'Ordinary'
    })
    const submitted = authority.hooks.submitSync({
      grantScope: 'local',
      scopedIntentId: 'ordinary-record-submit',
      detail: JSON.stringify({ cwd: canonicalWorkspace, providerId: 'codex', prompt: 'ordinary' })
    })
    const row = authority.sink.handle.db
      .prepare('SELECT value FROM orch_meta WHERE key = ?')
      .get(`mcp-trust-baseline:${submitted.runId}`) as { value: string } | undefined
    expect(row).toBeDefined()
    expect(row!.value).not.toContain('errors')
    expect(JSON.parse(row!.value)).toMatchObject({
      available: true,
      providerId: 'codex',
      cwd: canonicalWorkspace,
      fingerprint: expect.stringMatching(/^sha256:/)
    })
    expect(Object.keys(JSON.parse(row!.value) as Record<string, unknown>).sort())
      .toEqual(['available', 'cwd', 'fingerprint', 'providerId'])
  } finally {
    await authority.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it.each(['missing', 'corrupt'] as const)('fails closed after restart when an ordinary baseline is %s and never recaptures it', async (state) => {
  const root = mkdtempSync(join(tmpdir(), `scry-ordinary-baseline-${state}-`))
  const userDataDir = join(root, 'userData')
  mkdirSync(userDataDir, { recursive: true })
  const workspace = join(root, 'workspace')
  mkdirSync(join(workspace, '.codex'), { recursive: true, mode: 0o700 })
  writeFileSync(join(workspace, '.codex', 'config.toml'), '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v1"]\n')
  const authority = await openAuthority(userDataDir)
  let runId = ''
  try {
    const canonicalWorkspace = realpathSync(workspace)
    execCommand(authority.sink, 'session.create', `create-ordinary-${state}`, {
      sessionKey: `sess-ordinary-${state}`, provider: 'codex', profile: null, cwd: canonicalWorkspace, title: 'Ordinary'
    })
    const submitted = authority.hooks.submitSync({
      grantScope: 'local',
      scopedIntentId: `ordinary-${state}-submit`,
      detail: JSON.stringify({ cwd: canonicalWorkspace, providerId: 'codex', prompt: 'ordinary' })
    })
    runId = submitted.runId
    expect(authority.sink.getRun(runId)?.lifecycle).toBe('recorded')
    const key = `mcp-trust-baseline:${runId}`
    const db = authority.sink.handle.db
    expect(db.prepare('SELECT 1 FROM orch_meta WHERE key = ?').get(key)).toBeDefined()
    if (state === 'missing') db.prepare('DELETE FROM orch_meta WHERE key = ?').run(key)
    else db.prepare('UPDATE orch_meta SET value = ? WHERE key = ?').run('{not-json', key)
    await authority.close()
  } finally {
    await authority.close().catch(() => undefined)
  }
  try {
    const restarted = await openAuthority(userDataDir)
    try {
      const pending = pendingRunStart(restarted.sink, runId)
      const check = dispatchCheck(restarted, runId, pending.detail)
      expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
      if (!check.ok && check.action === 'fail') expect(check.detail).toContain('信任基线')
      const events = restarted.sink.listEvents().filter((event) => event.runId === runId)
      expect(events.some((event) => event.type === 'run.dispatched')).toBe(false)
      expect(events.find((event) => event.type === 'run.failed')?.payload?.reason).toBe('trust_gate_rejected')
      const after = restarted.sink.handle.db
        .prepare('SELECT value FROM orch_meta WHERE key = ?')
        .get(`mcp-trust-baseline:${runId}`) as { value: string } | undefined
      expect(after).toBeUndefined()
    } finally {
      await restarted.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it.each(['local', 'remote'] as const)('logs a failed wake after the %s restore is committed and keeps it available for dispatch', async (entry) => {
  const logs: string[] = []
  let failPump = false
  const fixture = await preparePendingDelegation({
    providerId: 'codex',
    clientRequestId: 'restore-sync-failure',
    pumpDispatcher: () => {
      if (failPump) throw new Error('restore_pump_failed')
    },
    log: (line) => logs.push(line)
  })
  const { authority, firstRunId, workspace } = fixture
  try {
    const { detail } = pendingRunStart(authority.sink, firstRunId)
    expect(dispatchCheck(authority, firstRunId, detail)).toEqual({ ok: true })
    const ref = { externalSessionId: 'parent', providerId: 'codex', cwd: workspace, actor: 'user:local' }
    expect(authority.recordSessionMetadata({ ...ref, change: { kind: 'archive', archived: true } }).status).toBe('recorded')
    settleRun(authority, firstRunId, 'settled-while-archived')
    settleParentRun(authority)
    failPump = true
    const restore = entry === 'local' ? authority.recordSessionMetadata : authority.hooks.recordSessionMetadata!
    const actor = entry === 'local' ? ref.actor : `peer:${'b'.repeat(64)}`
    expect(restore({ ...ref, actor, change: { kind: 'archive', archived: false } }).status).toBe('recorded')
    expect(authority.sink.listEvents().find((event) => event.type === 'session.restored')?.actor).toBe(actor)
    expect(authority.sink.getSession('parent')?.archivedAt).toBeNull()
    const wakes = delegationWakeRows(authority)
    expect(wakes).toHaveLength(1)
    const wake = wakes[0]!
    expect(wake.lifecycle).toBe('recorded')
    const pending = pendingRunStart(authority.sink, wake.runId)
    expect(pending.state).toBe('pending')
    expect(logs).toContainEqual(expect.stringContaining('daemon.delegation-sync-failed trigger=restore'))
    failPump = false
    expect(dispatchCheck(authority, wake.runId, pending.detail)).toEqual({ ok: true })
    expect(authority.sink.getRun(wake.runId)?.lifecycle).toBe('dispatched')
  } finally {
    await authority.close()
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('isolates post-commit delegation sync failures in question answer and run stop hooks', async () => {
  const logs: string[] = []
  let failPump = false
  const fixture = await preparePendingDelegation({
    providerId: 'codex',
    clientRequestId: 'f19-sync-isolation',
    pumpDispatcher: () => {
      if (failPump) throw new Error('pump_failed')
    },
    log: (line) => logs.push(line)
  })
  try {
    const sink = fixture.authority.sink
    const openedSeq = (sink.handle.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM orch_event').get() as { seq: number }).seq
    sink.handle.db.prepare(
      `INSERT INTO orch_p_interaction (run_id, question_id, kind, source, state, opened_seq)
       VALUES (?, ?, 'question', 'provider', 'open', ?)`
    ).run('parent-run-id', 'q-f19', openedSeq)
    failPump = true

    const stopped = fixture.authority.hooks.onRunStop({
      peerCertSHA256: '',
      grantScope: 'local',
      runId: 'parent-run-id',
      abortLive: () => false
    })
    expect(stopped).toEqual({ status: 'requested' })
    expect(sink.getRun('parent-run-id')?.stopState).toBe('requested')

    expect(() => fixture.authority.hooks.onQuestionAnswer({
      peerCertSHA256: '',
      grantScope: 'local',
      runId: 'parent-run-id',
      questionId: 'q-f19',
      answerId: 'a-f19',
      answerSha256: sha256Hex('answer'),
      response: { runId: 'parent-run-id', questionId: 'q-f19', behavior: 'answered', answers: { q: 'yes' } }
    })).not.toThrow()
    expect(sink.handle.db.prepare(
      'SELECT state FROM orch_p_interaction WHERE run_id = ? AND question_id = ?'
    ).get('parent-run-id', 'q-f19')).toEqual({ state: 'answered' })
    expect(sink.listEvents().some((event) => event.type === 'run.question_answered' && event.runId === 'parent-run-id')).toBe(true)
    expect(logs.filter((line) => line.includes('daemon.delegation-sync-failed')).length).toBeGreaterThanOrEqual(2)
  } finally {
    await fixture.authority.close()
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

function fencedRunDetail(userDataDir: string, conversationId: string): string {
  return JSON.stringify({
    cwd: userDataDir,
    providerId: 'codex',
    conversation: { conversationId, ordinal: 1 },
    prompt: 'wake'
  })
}

async function openCommitFencedAuthority() {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-delegation-fenced-'))
  let failCommit = false
  const authority = await attachDaemonOrchestrationAuthority({
    userDataDir,
    env: {},
    conversationStore: () => new ConversationStore(userDataDir),
    runs: new RunRegistry(),
    requestRunStop: () => false,
    log: () => undefined,
    beforeCommitHook: () => {
      if (failCommit) {
        const error = Object.assign(new Error('SQLITE_IOERR_FSYNC'), { code: 'SQLITE_IOERR_FSYNC' })
        throw error
      }
    }
  })
  const tripWriteIndeterminate = (commandId: string): void => {
    failCommit = true
    try {
      expect(() => authority.hooks.submitSync({
        grantScope: 'local',
        scopedIntentId: commandId,
        detail: JSON.stringify({ cwd: userDataDir, providerId: 'codex', prompt: 'probe' })
      })).toThrow()
    } finally {
      failCommit = false
    }
    expect(authority.sink.isWriteIndeterminate()).toBe(true)
  }
  const release = async (): Promise<void> => {
    failCommit = false
    await authority.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
  return { userDataDir, authority, tripWriteIndeterminate, release }
}

it.each([
  { name: 'a recorded delegation wake whose parent session was deleted', lifecycle: 'recorded', stopState: null },
  { name: 'a terminal cancelled delegation wake', lifecycle: 'cancelled', stopState: null },
  { name: 'a stop-requested delegation wake', lifecycle: 'recorded', stopState: 'requested' },
  { name: 'an ordinary run', lifecycle: 'recorded', stopState: null }
])('throws write-indeterminate from beforeDispatch for $name', async ({ name, lifecycle, stopState }) => {
  // Write-indeterminate must win over the session queue and delegation pre-dispatch rechecks: the
  // dispatcher defers a throwing admission check, while a `fail` result would permanently fail the
  // effect and ledger while no terminal state could be written.
  const { userDataDir, authority, tripWriteIndeterminate, release } = await openCommitFencedAuthority()
  try {
    const ordinary = name === 'an ordinary run'
    const detail = fencedRunDetail(userDataDir, ordinary ? 'sess-ordinary-fenced' : 'sess-fenced-wake')
    let runId: string
    if (name === 'a recorded delegation wake whose parent session was deleted') {
      execCommand(authority.sink, 'session.create', 'create-parent-session', {
        sessionKey: 'sess-parent', provider: 'codex', profile: null, cwd: userDataDir, title: 'Parent'
      })
      execCommand(authority.sink, 'run.submit', 'submit-parent-run', {
        runId: 'parent-run-id', sessionKey: 'sess-parent', provider: 'codex', profile: null, cwd: userDataDir,
        claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
      })
      execCommand(authority.sink, 'run.submit', `${DELEGATION_WAKE_PREFIX}parent-run-id:1`, {
        runId: 'fenced-wake-run', sessionKey: 'sess-fenced-wake', provider: 'codex', profile: null, cwd: userDataDir,
        claimMode: 'immediate', parentRunId: 'parent-run-id', permissionMode: 'full_access'
      })
      deleteSession(authority, 'sess-parent', userDataDir)
      runId = 'fenced-wake-run'
    } else if (ordinary) {
      runId = authority.hooks.submitSync({ grantScope: 'local', scopedIntentId: 'ordinary-fenced-run', detail }).runId
    } else {
      runId = authority.hooks.submitSync({
        grantScope: 'local',
        scopedIntentId: `${DELEGATION_WAKE_PREFIX}parent-run:1`,
        detail
      }).runId
      if (name === 'a terminal cancelled delegation wake') {
        const payload = { runId, step: 'cancelled', reason: 'cancelled_before_dispatch', settledAt: Date.now() }
        const decision = authority.sink.execute({
          type: 'run.effect_result',
          commandId: `cancel-${runId}`,
          actor: 'system',
          scope: 'system',
          at: Date.now(),
          payload,
          payloadSha256: sha256Hex(canonicalJson(payload))
        } as never)
        expect(decision.kind).toBe('accepted')
      } else {
        execCommand(authority.sink, 'run.stop', `stop-${runId}`, { runId })
      }
    }
    expect(authority.sink.getRun(runId)).toMatchObject({ lifecycle, stopState })

    tripWriteIndeterminate('fence-probe')

    expect(() => authority.hooks.beforeDispatch({
      runId,
      detail,
      grantScope: 'local',
      isPeerAuthorized: () => true,
      authorizeWorkspace: (cwd) => cwd,
      isProviderAuthenticating: () => false
    })).toThrow(expect.objectContaining({ code: 'orchestration_write_indeterminate' }))

    // The fence leaves the run and its pending dispatch effect untouched for the retry.
    const row = authority.sink.handle.db.prepare(
      'SELECT lifecycle, stop_state AS stopState FROM orch_p_run WHERE run_id = ?'
    ).get(runId)
    expect(row).toEqual({ lifecycle, stopState })
    const effect = authority.sink.handle.db.prepare(
      "SELECT state FROM orch_outbox WHERE kind = 'provider.run.start' AND run_id = ?"
    ).get(runId)
    expect(effect).toEqual({ state: 'pending' })
  } finally {
    await release()
  }
})

it('keeps determinate beforeDispatch decisions for ordinary runs and revoked wakes', async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-delegation-determinate-'))
  const authority = await openAuthority(userDataDir)
  try {
    const ordinaryDetail = fencedRunDetail(userDataDir, 'sess-ordinary-determinate')
    const ordinary = authority.hooks.submitSync({
      grantScope: 'local',
      scopedIntentId: 'ordinary-determinate',
      detail: ordinaryDetail
    })
    expect(authority.hooks.beforeDispatch({
      runId: ordinary.runId,
      detail: ordinaryDetail,
      grantScope: 'local',
      isPeerAuthorized: () => true,
      authorizeWorkspace: (cwd) => cwd,
      isProviderAuthenticating: () => false
    })).toEqual({ ok: true })

    const wakeDetail = fencedRunDetail(userDataDir, 'sess-wake-determinate')
    const wake = authority.hooks.submitSync({
      grantScope: 'local',
      scopedIntentId: `${DELEGATION_WAKE_PREFIX}parent-run:1`,
      detail: wakeDetail
    })
    execCommand(authority.sink, 'run.stop', `stop-${wake.runId}`, { runId: wake.runId })
    expect(authority.hooks.beforeDispatch({
      runId: wake.runId,
      detail: wakeDetail,
      grantScope: 'local',
      isPeerAuthorized: () => true,
      authorizeWorkspace: (cwd) => cwd,
      isProviderAuthenticating: () => false
    })).toMatchObject({ ok: false, action: 'fail', reason: 'delegation_revoked' })
  } finally {
    await authority.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

it('syncs delegation deliveries only for real question progress markers, not unrelated details containing question_', async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-delegation-question-progress-'))
  const pump = vi.fn()
  const authority = await attachDaemonOrchestrationAuthority({
    userDataDir,
    env: {},
    conversationStore: () => new ConversationStore(userDataDir),
    runs: new RunRegistry(),
    requestRunStop: () => false,
    log: () => undefined,
    pumpDispatcher: pump
  })
  try {
    const sink = authority.sink
    const at = 1_700_000_000_000
    const parentSession = 'sess-parent'
    const taskSession = 'sess-task'
    const parentRunId = 'run-parent'
    const taskRunId = 'run-task'
    const grantId = 'grant:g1'
    execCommand(sink, 'session.create', 'create-parent', {
      sessionKey: parentSession, provider: 'codex', profile: null, cwd: '/w'
    })
    execCommand(sink, 'session.create', 'create-task', {
      sessionKey: taskSession, provider: 'codex', profile: null, cwd: '/w'
    })
    execCommand(sink, 'session_message.grant', 'g1', {
      grantId, callerSessionKey: parentSession, targetSessionKey: taskSession
    })
    execCommand(sink, 'run.submit', 'submit-parent', {
      runId: parentRunId, sessionKey: parentSession, provider: 'codex', profile: null, cwd: '/w',
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'default'
    })
    const submitTask = (commandId: string, permissionMode: string) => {
      const taskPayload = {
        runId: taskRunId, sessionKey: taskSession, provider: 'codex', profile: null, cwd: '/w',
        promptPreview: 'task', claimMode: 'immediate', dispatchImmediately: true, origin: 'agent',
        parentRunId, permissionMode, hop: 1, grantId, workspaceKey: 'git:/w'
      }
      return sink.execute({
        type: 'run.submit', commandId, actor: 'agent:psess-parent', scope: 'system', at,
        payload: taskPayload, payloadSha256: sha256Hex(canonicalJson(taskPayload)),
        agent: {
          sessionKey: parentSession, providerSessionKey: 'psess-parent', runId: parentRunId, hop: 0,
          grantId, permissionMode, workspaceKey: 'git:/w'
        }
      } as never)
    }
    const escalated = submitTask('submit-task-escalated', 'full_access')
    expect(escalated).toMatchObject({ kind: 'rejected', reason: 'permission_wider_than_caller' })
    const unsupported = submitTask('submit-task-unsupported', 'auto_accept_edits')
    expect(unsupported).toMatchObject({ kind: 'rejected', reason: 'permission_wider_than_caller' })
    expect(sink.getRun(taskRunId)).toBeUndefined()
    const taskSubmit = submitTask('submit-task', 'default')
    expect(taskSubmit.kind).toBe('accepted')
    const settled = { runId: taskRunId, step: 'settled', settledAt: at + 2 }
    const settle = sink.execute({
      type: 'run.effect_result', commandId: `effect:${taskRunId}:settled`, actor: 'effect:provider.run.start',
      scope: 'system', at: at + 2, payload: settled, payloadSha256: sha256Hex(canonicalJson(settled))
    } as never)
    expect(settle.kind).toBe('accepted')

    const wakeRows = () => sink.handle.db
      .prepare("SELECT run_id AS runId, lifecycle FROM orch_p_run WHERE intent_command_id LIKE 'agent-wake:delegation:%'")
      .all() as Array<{ runId: string; lifecycle: string }>
    pump.mockClear()

    // Unrelated progress text containing the substring `question_` must not enqueue a wake.
    authority.hooks.onRunProgress(parentRunId, JSON.stringify({
      event: 'session', externalSessionId: 'question_thread_1'
    }))
    expect(wakeRows()).toHaveLength(0)
    expect(pump).not.toHaveBeenCalled()

    // A real question progress marker still syncs the pending task result into a queued wake.
    authority.hooks.onRunProgress(parentRunId, JSON.stringify({
      event: 'question_opened', questionId: 'question-1', kind: 'clarification', source: 'provider'
    }))
    expect(wakeRows()).toMatchObject([{ lifecycle: 'queued' }])
    expect(wakeRows()).toHaveLength(1)
    expect(pump).toHaveBeenCalledTimes(1)
  } finally {
    await authority.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

it('keeps dispatching a delegation accepted before restart for a provider outside the MCP trust gate', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'pi',
    agentProfileId: REGISTERED_PI_PROFILE,
    clientRequestId: 'accepted-restart-pi',
    completeCreateEffect: false
  })
  try {
    settleParentRun(fixture.authority)
    await fixture.authority.close()
    writeFileSync(fixture.configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-accepted-restart"]\n')

    const restarted = await openAuthority(fixture.userDataDir)
    try {
      expect(await restarted.hooks.createDelegation!({
        effectId: fixture.createEffect.effectId,
        payload: fixture.createEffect.payload,
        attempts: 0
      })).toBe('done')
      const pending = pendingRunStart(restarted.sink, fixture.firstRunId)
      expect(dispatchCheck(restarted, fixture.firstRunId, pending.detail)).toEqual({ ok: true })
    } finally {
      await restarted.close()
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('keeps dispatching a delegated first run after restart for a provider outside the MCP trust gate', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'pi',
    agentProfileId: REGISTERED_PI_PROFILE,
    clientRequestId: 'restart-pi'
  })
  try {
    await fixture.authority.close()
    writeFileSync(fixture.configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-after-restart"]\n')

    const restarted = await openAuthority(fixture.userDataDir)
    try {
      const pending = pendingRunStart(restarted.sink, fixture.firstRunId)
      expect(pending.state).toBe('pending')
      expect(dispatchCheck(restarted, fixture.firstRunId, pending.detail)).toEqual({ ok: true })
    } finally {
      await restarted.close()
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('keeps a single baseline-less pre-restart wake undelivered and unconsumed without rebuilding after the trust gate rejects it', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'codex',
    clientRequestId: 'single-missing-queued',
    parentDispatched: false
  })
  try {
    const prePending = pendingRunStart(fixture.authority.sink, fixture.firstRunId)
    expect(dispatchCheck(fixture.authority, fixture.firstRunId, prePending.detail)).toEqual({ ok: true })
    settleRun(fixture.authority, fixture.firstRunId, 'settle-single-missing-child')
    await fixture.authority.close()

    const restarted = await openAuthority(fixture.userDataDir)
    try {
      const wakes = delegationWakeRows(restarted).filter((row) => row.parentRunId === 'parent-run-id')
      expect(wakes).toHaveLength(1)
      const wake = wakes[0]!
      expect(wake.lifecycle).toBe('queued')
      // A failed parent is still an open session for its pending result wake; the queue gate no
      // longer masks the baseline rejection with session_run_active.
      failParentRun(restarted)
      const pending = pendingRunStart(restarted.sink, wake.runId)
      const check = dispatchCheck(restarted, wake.runId, pending.detail)
      expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
      expect(restarted.sink.getRun(wake.runId)?.lifecycle).toBe('failed')
      const refKey = resultRefFor(restarted.sink, fixture.firstRunId)
      expect(wakeRefs(restarted.sink, wake.runId)).toEqual([refKey])
      expect(noticeReceipt(restarted.sink, refKey)).toBe(false)
      expect(claimReceipt(restarted.sink, refKey)).toBe(false)
      expect(taskDelivery(restarted.sink, fixture.firstRunId)).toEqual({ state: 'pending' })

      // A terminal wake that never started keeps the ref covered so it cannot be rebuilt into an
      // endless requeue, but that coverage is not proof of delivery or consumption.
      syncDelegationDeliveriesForParent(restarted.sink, 'parent-run-id', { now: Date.now() })
      syncDelegationDeliveriesForParent(restarted.sink, 'parent-run-id', { now: Date.now() })
      expect(delegationWakeRows(restarted).filter((row) => row.parentRunId === 'parent-run-id')).toHaveLength(1)
      expect(noticeReceipt(restarted.sink, refKey)).toBe(false)
      expect(claimReceipt(restarted.sink, refKey)).toBe(false)
      expect(taskDelivery(restarted.sink, fixture.firstRunId)).toEqual({ state: 'pending' })

      // The parent run is terminal (otherwise its queued wake could not reach the trust gate) and
      // the rejected wake never started, so no active caller remains to confirm this result.
      const read = readDelegationTask(restarted.sink, {
        caller: parentCaller,
        taskId: fixture.firstRunId,
        now: Date.now()
      })
      expect(read).toMatchObject({ error: { code: 'target_not_allowed' } })
      expect(taskDelivery(restarted.sink, fixture.firstRunId)).toEqual({ state: 'pending' })
      expect(noticeReceipt(restarted.sink, refKey)).toBe(false)
      expect(claimReceipt(restarted.sink, refKey)).toBe(false)
    } finally {
      await restarted.close()
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('keeps a whole baseline-less pre-restart wake undelivered and unconsumed without rebuilding after the trust gate rejects it', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'codex',
    clientRequestId: 'batch-missing-queued-pre',
    parentDispatched: false
  })
  try {
    const secondTaskId = await acceptPendingDelegation(fixture.authority, {
      parentSessionKey: 'parent',
      parentRunId: 'parent-run-id',
      clientRequestId: 'batch-missing-queued-post',
      providerId: 'codex'
    })
    for (const [taskId, commandId] of [
      [fixture.firstRunId, 'dispatch-batch-missing-first'],
      [secondTaskId, 'dispatch-batch-missing-second']
    ] as const) {
      const firstPending = pendingRunStart(fixture.authority.sink, taskId)
      expect(dispatchCheck(fixture.authority, taskId, firstPending.detail), commandId).toEqual({ ok: true })
    }
    settleRun(fixture.authority, fixture.firstRunId, 'settle-batch-missing-first')
    settleRun(fixture.authority, secondTaskId, 'settle-batch-missing-second')
    await fixture.authority.close()

    const restarted = await openAuthority(fixture.userDataDir)
    try {
      const wakes = delegationWakeRows(restarted).filter((row) => row.parentRunId === 'parent-run-id')
      expect(wakes).toHaveLength(1)
      const wake = wakes[0]!
      expect(wake.lifecycle).toBe('queued')
      const firstRef = resultRefFor(restarted.sink, fixture.firstRunId)
      const secondRef = resultRefFor(restarted.sink, secondTaskId)
      expect(wakeRefs(restarted.sink, wake.runId).sort()).toEqual([firstRef, secondRef].sort())

      failParentRun(restarted)
      const pending = pendingRunStart(restarted.sink, wake.runId)
      expect(dispatchCheck(restarted, wake.runId, pending.detail)).toMatchObject({
        ok: false,
        action: 'fail',
        reason: 'trust_gate_rejected'
      })
      expect(restarted.sink.getRun(wake.runId)?.lifecycle).toBe('failed')
      for (const [taskId, refKey] of [[fixture.firstRunId, firstRef], [secondTaskId, secondRef]] as const) {
        expect(noticeReceipt(restarted.sink, refKey)).toBe(false)
        expect(claimReceipt(restarted.sink, refKey)).toBe(false)
        expect(taskDelivery(restarted.sink, taskId)).toEqual({ state: 'pending' })
      }

      syncDelegationDeliveriesForParent(restarted.sink, 'parent-run-id', { now: Date.now() })
      syncDelegationDeliveriesForParent(restarted.sink, 'parent-run-id', { now: Date.now() })
      expect(delegationWakeRows(restarted).filter((row) => row.parentRunId === 'parent-run-id')).toHaveLength(1)
      for (const [taskId, refKey] of [[fixture.firstRunId, firstRef], [secondTaskId, secondRef]] as const) {
        expect(noticeReceipt(restarted.sink, refKey)).toBe(false)
        expect(taskDelivery(restarted.sink, taskId)).toEqual({ state: 'pending' })
      }
    } finally {
      await restarted.close()
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('keeps a recorded baseline-less pre-restart wake undelivered and unconsumed without rebuilding', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'codex',
    clientRequestId: 'recorded-missing'
  })
  try {
    const firstPending = pendingRunStart(fixture.authority.sink, fixture.firstRunId)
    expect(dispatchCheck(fixture.authority, fixture.firstRunId, firstPending.detail)).toEqual({ ok: true })
    settleRun(fixture.authority, fixture.firstRunId, 'settle-recorded-missing-child')
    settleParentRun(fixture.authority)
    await fixture.authority.close()

    const restarted = await openAuthority(fixture.userDataDir)
    try {
      const wakes = delegationWakeRows(restarted).filter((row) => row.parentRunId === 'parent-run-id')
      expect(wakes).toHaveLength(1)
      const wake = wakes[0]!
      expect(wake.lifecycle).toBe('recorded')
      const pending = pendingRunStart(restarted.sink, wake.runId)
      expect(dispatchCheck(restarted, wake.runId, pending.detail)).toMatchObject({
        ok: false,
        action: 'fail',
        reason: 'trust_gate_rejected'
      })
      expect(restarted.sink.getRun(wake.runId)?.lifecycle).toBe('failed')
      const refKey = resultRefFor(restarted.sink, fixture.firstRunId)
      expect(noticeReceipt(restarted.sink, refKey)).toBe(false)
      expect(claimReceipt(restarted.sink, refKey)).toBe(false)
      expect(taskDelivery(restarted.sink, fixture.firstRunId)).toEqual({ state: 'pending' })

      syncDelegationDeliveriesForParent(restarted.sink, 'parent-run-id', { now: Date.now() })
      syncDelegationDeliveriesForParent(restarted.sink, 'parent-run-id', { now: Date.now() })
      expect(delegationWakeRows(restarted).filter((row) => row.parentRunId === 'parent-run-id')).toHaveLength(1)
      expect(noticeReceipt(restarted.sink, refKey)).toBe(false)
      expect(taskDelivery(restarted.sink, fixture.firstRunId)).toEqual({ state: 'pending' })
    } finally {
      await restarted.close()
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('withholds the baseline-less ref of a recorded mixed wake while delivering the post-restart authorized ref', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'codex',
    clientRequestId: 'mixed-recorded-pre',
    parentDispatched: false
  })
  try {
    const prePending = pendingRunStart(fixture.authority.sink, fixture.firstRunId)
    expect(dispatchCheck(fixture.authority, fixture.firstRunId, prePending.detail)).toEqual({ ok: true })
    settleRun(fixture.authority, fixture.firstRunId, 'settle-mixed-recorded-pre-child')
    await fixture.authority.close()

    const restarted = await openAuthority(fixture.userDataDir)
    try {
      const postTaskId = await acceptPendingDelegation(restarted, {
        parentSessionKey: 'parent',
        parentRunId: 'parent-run-id',
        clientRequestId: 'mixed-recorded-post',
        providerId: 'codex'
      })
      const postPending = pendingRunStart(restarted.sink, postTaskId)
      expect(dispatchCheck(restarted, postTaskId, postPending.detail)).toEqual({ ok: true })
      settleRun(restarted, postTaskId, 'settle-mixed-recorded-post-child')
      syncDelegationDeliveriesForParent(restarted.sink, 'parent-run-id', { now: Date.now() })
      const queued = delegationWakeRows(restarted).filter((row) => row.parentRunId === 'parent-run-id')
      expect(queued).toHaveLength(1)
      expect(queued[0]!.lifecycle).toBe('queued')
      const preRef = resultRefFor(restarted.sink, fixture.firstRunId)
      const postRef = resultRefFor(restarted.sink, postTaskId)
      expect(wakeRefs(restarted.sink, queued[0]!.runId).sort()).toEqual([preRef, postRef].sort())

      // A failed parent is an open terminal session. Release the queued generation the way a
      // recheck merge does, so sync rebuilds the same mixed refs as a recorded wake.
      failParentRun(restarted)
      expect(cancelWakeRun(
        restarted.sink,
        queued[0]!.runId,
        `delegation_wake_merged:${wakeRefs(restarted.sink, queued[0]!.runId).join(',')}`,
        Date.now()
      )).toBe(true)
      syncDelegationDeliveriesForParent(restarted.sink, 'parent-run-id', { now: Date.now() })
      const recorded = delegationWakeRows(restarted)
        .filter((row) => row.parentRunId === 'parent-run-id' && row.lifecycle === 'recorded')
      expect(recorded).toHaveLength(1)
      const mixedWake = recorded[0]!
      expect(wakeRefs(restarted.sink, mixedWake.runId).sort()).toEqual([preRef, postRef].sort())

      const mixedPending = pendingRunStart(restarted.sink, mixedWake.runId)
      expect(dispatchCheck(restarted, mixedWake.runId, mixedPending.detail)).toMatchObject({
        ok: false,
        action: 'fail',
        reason: 'delegation_baseline_unprovable'
      })
      expect(restarted.sink.getRun(mixedWake.runId)?.lifecycle).toBe('cancelled')

      const after = delegationWakeRows(restarted).filter((row) => row.parentRunId === 'parent-run-id')
      expect(after).toHaveLength(3)
      const replacement = after.find((row) => row.runId !== queued[0]!.runId && row.runId !== mixedWake.runId)!
      expect(['recorded', 'queued']).toContain(replacement.lifecycle)
      expect(wakeRefs(restarted.sink, replacement.runId)).toEqual([postRef])
      const replacementPending = pendingRunStart(restarted.sink, replacement.runId)
      expect(dispatchCheck(restarted, replacement.runId, replacementPending.detail)).toEqual({ ok: true })
      expect(restarted.sink.getRun(replacement.runId)?.lifecycle).toBe('dispatched')

      expect(noticeReceipt(restarted.sink, preRef)).toBe(false)
      expect(claimReceipt(restarted.sink, preRef)).toBe(false)
      expect(taskDelivery(restarted.sink, fixture.firstRunId)).toEqual({ state: 'pending' })
      expect(taskDelivery(restarted.sink, postTaskId)).toEqual({
        state: 'delivered',
        wakeRunId: replacement.runId
      })

      syncDelegationDeliveriesForParent(restarted.sink, 'parent-run-id', { now: Date.now() })
      syncDelegationDeliveriesForParent(restarted.sink, 'parent-run-id', { now: Date.now() })
      expect(delegationWakeRows(restarted).filter((row) => row.parentRunId === 'parent-run-id')).toHaveLength(3)
      expect(noticeReceipt(restarted.sink, preRef)).toBe(false)
      expect(taskDelivery(restarted.sink, fixture.firstRunId)).toEqual({ state: 'pending' })

      // The dispatched replacement wake is an active caller for the parent session, so the
      // baseline-less result can still be retrieved and confirmed explicitly.
      const read = readDelegationTask(restarted.sink, {
        caller: {
          sessionKey: 'parent',
          providerSessionKey: 'p-wake',
          runId: replacement.runId,
          hop: 1,
          grantId: ''
        },
        taskId: fixture.firstRunId,
        now: Date.now()
      })
      if ('error' in read) throw new Error(read.error.message)
      expect(read.confirmed).toBe(true)
      expect(read.result?.delivery).toEqual({ state: 'confirmed' })
      expect(noticeReceipt(restarted.sink, preRef)).toBe(false)
      syncDelegationDeliveriesForParent(restarted.sink, 'parent-run-id', { now: Date.now() })
      expect(delegationWakeRows(restarted).filter((row) => row.parentRunId === 'parent-run-id')).toHaveLength(3)
    } finally {
      await restarted.close()
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('keeps a pre-restart wake result delivered after restart once that wake had actually started', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'codex',
    clientRequestId: 'started-wake-control'
  })
  try {
    const firstPending = pendingRunStart(fixture.authority.sink, fixture.firstRunId)
    expect(dispatchCheck(fixture.authority, fixture.firstRunId, firstPending.detail)).toEqual({ ok: true })
    settleRun(fixture.authority, fixture.firstRunId, 'settle-started-control-child')
    settleParentRun(fixture.authority)
    syncDelegationDeliveriesForParent(fixture.authority.sink, 'parent-run-id', { now: Date.now() })
    const wakes = delegationWakeRows(fixture.authority).filter((row) => row.parentRunId === 'parent-run-id')
    expect(wakes).toHaveLength(1)
    const wake = wakes[0]!
    expect(wake.lifecycle).toBe('recorded')
    const pending = pendingRunStart(fixture.authority.sink, wake.runId)
    expect(dispatchCheck(fixture.authority, wake.runId, pending.detail)).toEqual({ ok: true })
    expect(fixture.authority.sink.getRun(wake.runId)?.lifecycle).toBe('dispatched')
    await fixture.authority.close()

    const restarted = await openAuthority(fixture.userDataDir)
    try {
      const refKey = resultRefFor(restarted.sink, fixture.firstRunId)
      expect(noticeReceipt(restarted.sink, refKey)).toBe(false)
      expect(claimReceipt(restarted.sink, refKey)).toBe(false)
      expect(taskDelivery(restarted.sink, fixture.firstRunId)).toEqual({
        state: 'delivered',
        wakeRunId: wake.runId
      })
      syncDelegationDeliveriesForParent(restarted.sink, 'parent-run-id', { now: Date.now() })
      expect(delegationWakeRows(restarted).filter((row) => row.parentRunId === 'parent-run-id')).toHaveLength(1)
      expect(taskDelivery(restarted.sink, fixture.firstRunId)).toEqual({
        state: 'delivered',
        wakeRunId: wake.runId
      })
    } finally {
      await restarted.close()
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('discards the acceptance-time baseline after a deterministic rejection so a retry can capture another gated provider', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scry-delegation-reject-retry-'))
  const userDataDir = join(root, 'userData')
  mkdirSync(userDataDir, { recursive: true })
  const workspace = join(root, 'workspace')
  mkdirSync(join(workspace, '.codex'), { recursive: true, mode: 0o700 })
  writeFileSync(join(workspace, '.codex', 'config.toml'), '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v1"]\n')
  const canonicalWorkspace = realpathSync(workspace)
  const authority = await openAuthority(userDataDir)
  try {
    execCommand(authority.sink, 'session.create', 'reject-retry-parent', {
      sessionKey: 'parent', provider: 'codex', profile: null, cwd: canonicalWorkspace, title: 'Parent'
    })
    execCommand(authority.sink, 'run.submit', 'reject-retry-parent-run', {
      runId: 'parent-run-id', sessionKey: 'parent', provider: 'codex', profile: null, cwd: canonicalWorkspace,
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
    })
    const target = (providerId: 'codex' | 'claude') => ({
      providerId,
      agentProfileId: null,
      runtimeProvider: providerId === 'claude' ? 'claude_sdk' : 'codex',
      permissionMode: 'full_access' as const,
      cwd: canonicalWorkspace,
      workspaceKey: workspaceKeyForCwd(canonicalWorkspace)
    })
    const targets = [target('codex'), target('claude')]
    let resolved = 0
    const resolveTarget = async () => ({ ok: true as const, target: targets[resolved++]! })
    const request = { clientRequestId: 'rejected-retry-other-provider', task: 'TASK-rejected-retry' }
    const originalExecute = authority.sink.execute.bind(authority.sink)
    const spy = vi.spyOn(authority.sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegate') {
        return { kind: 'rejected', reason: 'queue_full', sticky: false, writeReceipt: false } as ReturnType<EventSink['execute']>
      }
      return originalExecute(command, extras)
    })
    try {
      const rejectedAttempt = await acceptSessionDelegate(
        { caller: parentCaller, request },
        { sink: authority.sink, now: () => Date.now(), prepareTrustGate: authority.prepareTrustGate, resolveTarget }
      )
      expect(rejectedAttempt).toMatchObject({ status: 'rejected', code: 'queue_full' })
    } finally {
      spy.mockRestore()
    }
    const retried = await acceptSessionDelegate(
      { caller: parentCaller, request },
      { sink: authority.sink, now: () => Date.now(), prepareTrustGate: authority.prepareTrustGate, resolveTarget }
    )
    expect(retried).toMatchObject({ status: 'accepted', stage: 'accepted', target: { providerId: 'claude' } })
    if (retried.status !== 'accepted') throw new Error('retry was not accepted')
    const firstRunId = String(retried.taskId)
    const { delegationId } = delegationReservation('parent', request.clientRequestId)
    const effect = pendingDelegationCreate(authority.sink, delegationId)
    expect(await authority.hooks.createDelegation!({
      effectId: effect.effectId,
      payload: effect.payload,
      attempts: 0
    })).toBe('done')
    const pending = pendingRunStart(authority.sink, firstRunId)
    expect(dispatchCheck(authority, firstRunId, pending.detail)).toEqual({ ok: true })
  } finally {
    await authority.close().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
})

it('keeps the winning acceptance baseline when a concurrent same-request attempt resolves a different gated provider and loses', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scry-delegation-concurrent-target-'))
  const userDataDir = join(root, 'userData')
  mkdirSync(userDataDir, { recursive: true })
  const workspace = join(root, 'workspace')
  mkdirSync(join(workspace, '.codex'), { recursive: true, mode: 0o700 })
  writeFileSync(join(workspace, '.codex', 'config.toml'), '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v1"]\n')
  const canonicalWorkspace = realpathSync(workspace)
  const authority = await openAuthority(userDataDir)
  try {
    execCommand(authority.sink, 'session.create', 'concurrent-target-parent', {
      sessionKey: 'parent', provider: 'codex', profile: null, cwd: canonicalWorkspace, title: 'Parent'
    })
    execCommand(authority.sink, 'run.submit', 'concurrent-target-parent-run', {
      runId: 'parent-run-id', sessionKey: 'parent', provider: 'codex', profile: null, cwd: canonicalWorkspace,
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
    })
    const target = (providerId: 'codex' | 'claude') => ({
      providerId,
      agentProfileId: null,
      runtimeProvider: providerId === 'claude' ? 'claude_sdk' : 'codex',
      permissionMode: 'full_access' as const,
      cwd: canonicalWorkspace,
      workspaceKey: workspaceKeyForCwd(canonicalWorkspace)
    })
    const releases: Array<() => void> = []
    let calls = 0
    const resolveTarget = () => new Promise<SessionDelegateTargetResolution>((resolve) => {
      const chosen = target(calls === 0 ? 'codex' : 'claude')
      calls += 1
      releases.push(() => resolve({ ok: true, target: chosen }))
    })
    const request = { clientRequestId: 'concurrent-other-target', task: 'TASK-concurrent-other-target' }
    const deps = { sink: authority.sink, now: () => Date.now(), prepareTrustGate: authority.prepareTrustGate, resolveTarget }
    const first = acceptSessionDelegate({ caller: parentCaller, request }, deps)
    const second = acceptSessionDelegate({ caller: parentCaller, request }, deps)
    expect(releases).toHaveLength(2)
    releases[0]!()
    const winner = await first
    expect(winner).toMatchObject({ status: 'accepted', target: { providerId: 'codex' } })
    if (winner.status !== 'accepted') throw new Error('first delegation was not accepted')
    releases[1]!()
    expect(await second).toMatchObject({
      status: 'accepted',
      taskId: winner.taskId,
      target: { providerId: 'codex' }
    })
    const firstRunId = String(winner.taskId)
    const { delegationId } = delegationReservation('parent', request.clientRequestId)
    const effect = pendingDelegationCreate(authority.sink, delegationId)
    expect(await authority.hooks.createDelegation!({
      effectId: effect.effectId,
      payload: effect.payload,
      attempts: 0
    })).toBe('done')
    const pending = pendingRunStart(authority.sink, firstRunId)
    expect(dispatchCheck(authority, firstRunId, pending.detail)).toEqual({ ok: true })
  } finally {
    await authority.close().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
})

it('F10: keeps the accepted delegation baseline through completion under non-persisted baseline pressure', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'codex',
    clientRequestId: 'pressure-completion',
    completeCreateEffect: false
  })
  try {
    fillTrustBaselines(fixture.authority, fixture.workspace, 'delegation-wake')
    const { delegationId } = delegationReservation('parent', 'pressure-completion')
    const effect = pendingDelegationCreate(fixture.authority.sink, delegationId)
    expect(await fixture.authority.hooks.createDelegation!({
      effectId: effect.effectId,
      payload: effect.payload,
      attempts: 0
    })).toBe('done')
    expect(fixture.authority.sink.getDelegationByClientRequest('parent', 'pressure-completion')).toMatchObject({
      firstRunId: fixture.firstRunId,
      stage: 'ready'
    })
    const pending = pendingRunStart(fixture.authority.sink, fixture.firstRunId)
    expect(dispatchCheck(fixture.authority, fixture.firstRunId, pending.detail)).toEqual({ ok: true })
    const events = fixture.authority.sink.listEvents().filter((event) => event.runId === fixture.firstRunId)
    expect(events.some((event) => event.type === 'run.dispatched')).toBe(true)
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it.each(['delegation-wake', 'ordinary'] as const)('rejects post-acceptance config drift under %s baseline pressure without recapture', async (kind) => {
  const fixture = await preparePendingDelegation({
    providerId: 'codex',
    clientRequestId: 'evicted-completion',
    completeCreateEffect: false
  })
  try {
    fillTrustBaselines(fixture.authority, fixture.workspace, kind)
    writeFileSync(fixture.configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-after-pressure"]\n')
    const { delegationId } = delegationReservation('parent', 'evicted-completion')
    const effect = pendingDelegationCreate(fixture.authority.sink, delegationId)
    expect(await fixture.authority.hooks.createDelegation!({
      effectId: effect.effectId,
      payload: effect.payload,
      attempts: 0
    })).toBe('done')
    expect(fixture.authority.sink.getDelegationByClientRequest('parent', 'evicted-completion')).toMatchObject({
      firstRunId: fixture.firstRunId,
      stage: 'ready'
    })
    const pending = pendingRunStart(fixture.authority.sink, fixture.firstRunId)
    const check = dispatchCheck(fixture.authority, fixture.firstRunId, pending.detail)
    expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
    if (!check.ok && check.action === 'fail') expect(check.detail).toContain('授权后发生变化')
    const events = fixture.authority.sink.listEvents().filter((event) => event.runId === fixture.firstRunId)
    expect(events.some((event) => event.type === 'run.dispatched')).toBe(false)
    expect(events.find((event) => event.type === 'run.failed')?.payload?.reason).toBe('trust_gate_rejected')
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('F10: reclaims delegated and wake baselines only after committed failure, consumption, or deletion', async () => {
  const originalPrepare = AuthorityMcpTrustGate.prototype.prepareIfAbsent
  let gate: AuthorityMcpTrustGate | undefined
  const spy = vi.spyOn(AuthorityMcpTrustGate.prototype, 'prepareIfAbsent').mockImplementation(function (
    this: AuthorityMcpTrustGate,
    runId,
    provider,
    cwd,
    options
  ) {
    gate = this
    return originalPrepare.call(this, runId, provider, cwd, options)
  })
  const fixture = await preparePendingDelegation({
    providerId: 'codex',
    clientRequestId: 'baseline-lifecycle',
    completeCreateEffect: false
  })
  try {
    expect(gate).toBeDefined()
    const taskId = fixture.firstRunId
    const wakeKey = `delegation-wake:${taskId}`
    expect(gate!.hasAuthorizationBaseline(taskId, 'codex', fixture.workspace)).toBe(true)
    expect(gate!.hasAuthorizationBaseline(wakeKey, 'codex', fixture.workspace)).toBe(true)

    writeFileSync(fixture.configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-drift"]\n')
    const drift = gate!.verify(wakeKey, 'codex', fixture.workspace, { requireBaseline: true })
    expect(drift.ok).toBe(false)
    if (!drift.ok) expect(drift.detail).toContain('授权后发生变化')
    writeFileSync(fixture.configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v1"]\n')

    const { delegationId } = delegationReservation('parent', 'baseline-lifecycle')
    const failPayload = { delegationId, reason: 'fixture_failed' }
    const failed = fixture.authority.sink.execute({
      type: 'session.delegation.fail',
      commandId: 'fail-baseline-lifecycle',
      actor: 'system',
      scope: 'system',
      at: Date.now(),
      payload: failPayload,
      payloadSha256: sha256Hex(canonicalJson(failPayload))
    } as never)
    expect(failed.kind).toBe('accepted')
    expect(gate!.hasAuthorizationBaseline(taskId, 'codex', fixture.workspace)).toBe(false)
    expect(gate!.hasAuthorizationBaseline(wakeKey, 'codex', fixture.workspace)).toBe(false)
  } finally {
    spy.mockRestore()
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('F10: keeps a wake baseline while the result is unconsumed, reclaims it on wake termination, and keeps the first-run baseline for a late background wake', async () => {
  const originalPrepare = AuthorityMcpTrustGate.prototype.prepareIfAbsent
  let gate: AuthorityMcpTrustGate | undefined
  const spy = vi.spyOn(AuthorityMcpTrustGate.prototype, 'prepareIfAbsent').mockImplementation(function (
    this: AuthorityMcpTrustGate,
    runId,
    provider,
    cwd,
    options
  ) {
    gate = this
    return originalPrepare.call(this, runId, provider, cwd, options)
  })
  const fixture = await preparePendingDelegation({
    providerId: 'codex',
    clientRequestId: 'baseline-consume',
    completeCreateEffect: true
  })
  try {
    expect(gate).toBeDefined()
    const taskId = fixture.firstRunId
    const wakeKey = `delegation-wake:${taskId}`
    const firstPending = pendingRunStart(fixture.authority.sink, taskId)
    expect(dispatchCheck(fixture.authority, taskId, firstPending.detail)).toEqual({ ok: true })
    settleRun(fixture.authority, taskId, 'settle-baseline-consume')
    syncDelegationDeliveriesForParent(fixture.authority.sink, 'parent-run-id', { now: Date.now() })
    expect(delegationWakeRows(fixture.authority)).toHaveLength(1)
    expect(gate!.hasAuthorizationBaseline(wakeKey, 'codex', fixture.workspace)).toBe(true)
    expect(gate!.hasAuthorizationBaseline(taskId, 'codex', fixture.workspace)).toBe(true)

    writeFileSync(fixture.configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-consume-drift"]\n')
    const drift = gate!.verify(wakeKey, 'codex', fixture.workspace, { requireBaseline: true })
    expect(drift.ok).toBe(false)
    if (!drift.ok) expect(drift.detail).toContain('授权后发生变化')
    writeFileSync(fixture.configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v1"]\n')

    const terminal = terminalEventForRun(fixture.authority.sink, taskId)
    expect(terminal).toBeDefined()
    expect(confirmDelegationResult(fixture.authority.sink, {
      taskId,
      parentRunId: 'parent-run-id',
      version: terminal!.seq,
      resultRunId: taskId,
      now: Date.now()
    }).confirmed).toBe(true)
    expect(gate!.hasAuthorizationBaseline(wakeKey, 'codex', fixture.workspace)).toBe(false)
    expect(gate!.hasAuthorizationBaseline(taskId, 'codex', fixture.workspace)).toBe(true)

    fixture.authority.prepareTrustGate('late-bg-wake-run', 'codex', fixture.workspace, { authorizationRunId: taskId })
    expect(gate!.verify('late-bg-wake-run', 'codex', fixture.workspace, { requireBaseline: true })).toEqual({ ok: true })
    writeFileSync(fixture.configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-late-wake"]\n')
    const lateDrift = gate!.verify('late-bg-wake-run', 'codex', fixture.workspace, { requireBaseline: true })
    expect(lateDrift.ok).toBe(false)
    if (!lateDrift.ok) expect(lateDrift.detail).toContain('授权后发生变化')

    deleteSession(fixture.authority, fixture.childSessionKey, fixture.workspace)
    expect(gate!.hasAuthorizationBaseline(taskId, 'codex', fixture.workspace)).toBe(false)
  } finally {
    spy.mockRestore()
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('F10: keeps the wake baseline for an already queued wake after child deletion and releases it when the wake terminates', async () => {
  const originalPrepare = AuthorityMcpTrustGate.prototype.prepareIfAbsent
  let gate: AuthorityMcpTrustGate | undefined
  const spy = vi.spyOn(AuthorityMcpTrustGate.prototype, 'prepareIfAbsent').mockImplementation(function (
    this: AuthorityMcpTrustGate,
    runId,
    provider,
    cwd,
    options
  ) {
    gate = this
    return originalPrepare.call(this, runId, provider, cwd, options)
  })
  const fixture = await preparePendingDelegation({
    providerId: 'codex',
    clientRequestId: 'baseline-child-delete',
    completeCreateEffect: true
  })
  try {
    expect(gate).toBeDefined()
    const taskId = fixture.firstRunId
    const wakeKey = `delegation-wake:${taskId}`
    const firstPending = pendingRunStart(fixture.authority.sink, taskId)
    expect(dispatchCheck(fixture.authority, taskId, firstPending.detail)).toEqual({ ok: true })
    settleRun(fixture.authority, taskId, 'settle-baseline-child-delete')
    syncDelegationDeliveriesForParent(fixture.authority.sink, 'parent-run-id', { now: Date.now() })
    const wakes = delegationWakeRows(fixture.authority)
    expect(wakes).toHaveLength(1)
    expect(gate!.hasAuthorizationBaseline(wakeKey, 'codex', fixture.workspace)).toBe(true)

    deleteSession(fixture.authority, fixture.childSessionKey, fixture.workspace)
    expect(gate!.hasAuthorizationBaseline(taskId, 'codex', fixture.workspace)).toBe(false)
    expect(gate!.hasAuthorizationBaseline(wakeKey, 'codex', fixture.workspace)).toBe(true)

    expect(cancelWakeRun(fixture.authority.sink, wakes[0]!.runId, 'delegation_revoked', Date.now())).toBe(true)
    expect(gate!.hasAuthorizationBaseline(wakeKey, 'codex', fixture.workspace)).toBe(false)
  } finally {
    spy.mockRestore()
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('F7: captures a new baseline when a deleted pre-restart delegation is re-accepted with the same deterministic identity', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'codex',
    clientRequestId: 'deleted-reaccept',
    completeCreateEffect: false,
    parentDispatched: false
  })
  try {
    await fixture.authority.close()
    const restarted = await openAuthority(fixture.userDataDir)
    try {
      deleteSession(restarted, fixture.childSessionKey, fixture.workspace)
      expect(restarted.sink.getDelegationByClientRequest('parent', 'deleted-reaccept')).toBeUndefined()
      expect(restarted.sink.getRun(fixture.firstRunId)).toBeUndefined()
      const acceptedTaskId = await acceptPendingDelegation(restarted, {
        parentSessionKey: 'parent',
        parentRunId: 'parent-run-id',
        clientRequestId: 'deleted-reaccept',
        providerId: 'codex',
        providerSessionKey: 'p-parent-rotated'
      })
      expect(acceptedTaskId).toBe(fixture.firstRunId)
      const pending = pendingRunStart(restarted.sink, acceptedTaskId)
      expect(dispatchCheck(restarted, acceptedTaskId, pending.detail)).toEqual({ ok: true })
    } finally {
      await restarted.close()
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('rolls back a freshly captured baseline when the parent lookup throws during trust preparation', async () => {
  const originalPrepare = AuthorityMcpTrustGate.prototype.prepareIfAbsent
  let gate: AuthorityMcpTrustGate | undefined
  const spy = vi.spyOn(AuthorityMcpTrustGate.prototype, 'prepareIfAbsent').mockImplementation(function (
    this: AuthorityMcpTrustGate,
    runId,
    provider,
    cwd,
    options
  ) {
    gate = this
    return originalPrepare.call(this, runId, provider, cwd, options)
  })
  const fixture = await preparePendingDelegation({
    providerId: 'codex',
    clientRequestId: 'parent-lookup-rollback',
    completeCreateEffect: false
  })
  try {
    const taskId = fixture.firstRunId
    const wakeKey = `delegation-wake:${taskId}`
    gate!.delete(taskId)
    gate!.delete(wakeKey)
    expect(gate!.hasAuthorizationBaseline(taskId, 'codex', fixture.workspace)).toBe(false)
    expect(gate!.hasAuthorizationBaseline(wakeKey, 'codex', fixture.workspace)).toBe(false)

    const db = fixture.authority.sink.handle.db
    const originalDbPrepare = db.prepare.bind(db)
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('SELECT provider, cwd FROM orch_p_run WHERE run_id = ?')) {
        throw Object.assign(new Error('SQLITE_IOERR: disk I/O error'), { code: 'SQLITE_IOERR' })
      }
      return originalDbPrepare(sql)
    }) as typeof db.prepare)
    try {
      expect(() => fixture.authority.prepareTrustGate(taskId, 'codex', fixture.workspace)).toThrow('SQLITE_IOERR')
    } finally {
      prepareSpy.mockRestore()
    }
    expect(gate!.hasAuthorizationBaseline(taskId, 'codex', fixture.workspace)).toBe(false)
    expect(gate!.hasAuthorizationBaseline(wakeKey, 'codex', fixture.workspace)).toBe(false)

    const release = fixture.authority.prepareTrustGate(taskId, 'codex', fixture.workspace, {
      wakeParent: { provider: 'codex', cwd: fixture.workspace }
    })
    expect(typeof release).toBe('function')
    expect(gate!.hasAuthorizationBaseline(taskId, 'codex', fixture.workspace)).toBe(true)
    expect(gate!.hasAuthorizationBaseline(wakeKey, 'codex', fixture.workspace)).toBe(true)
    if (typeof release === 'function') release()
    expect(gate!.hasAuthorizationBaseline(taskId, 'codex', fixture.workspace)).toBe(false)
    expect(gate!.hasAuthorizationBaseline(wakeKey, 'codex', fixture.workspace)).toBe(false)
  } finally {
    spy.mockRestore()
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('rejects a first delegation and erases its external body when the delegation lookup throws before capture', async () => {
  const fixture = await preparePendingDelegation({
    providerId: 'codex',
    clientRequestId: 'lookup-before-capture',
    completeCreateEffect: false
  })
  try {
    const task = 'large-'.repeat(2500)
    const body = fixture.authority.sink.bodyStore.prepareBody(task, true)
    const db = fixture.authority.sink.handle.db
    const originalDbPrepare = db.prepare.bind(db)
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('SELECT parent_run_id AS parentRunId FROM orch_p_delegation WHERE first_run_id = ?')) {
        throw Object.assign(new Error('SQLITE_IOERR: disk I/O error'), { code: 'SQLITE_IOERR' })
      }
      return originalDbPrepare(sql)
    }) as typeof db.prepare)
    let result
    try {
      result = await acceptSessionDelegate({
        caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
        request: { clientRequestId: 'first-trust-before-capture', task, providerId: 'codex' }
      }, {
        sink: fixture.authority.sink,
        now: () => Date.now(),
        prepareTrustGate: fixture.authority.prepareTrustGate
      })
    } finally {
      prepareSpy.mockRestore()
    }
    expect(result).toMatchObject({ status: 'rejected', code: 'orchestration_unavailable' })
    expect(fixture.authority.sink.getDelegationByClientRequest('parent', 'first-trust-before-capture')).toBeUndefined()
    expect(fixture.authority.sink.bodyStore.hasExternalBody(body.sha256)).toBe(false)
    const firstRunId = delegationReservation('parent', 'first-trust-before-capture').firstRunId
    for (const key of [firstRunId, `delegation-wake:${firstRunId}`]) {
      // A new snapshot returns its own release handle. An existing snapshot would be reused.
      const release = fixture.authority.prepareTrustGate(key, 'codex', fixture.workspace, { persist: false })
      expect(release).toBeTypeOf('function')
      if (typeof release === 'function') release()
    }
  } finally {
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

it('keeps an existing accepted delegation and its baseline when an idempotent retry parent lookup throws', async () => {
  const originalPrepare = AuthorityMcpTrustGate.prototype.prepareIfAbsent
  let gate: AuthorityMcpTrustGate | undefined
  const gatespy = vi.spyOn(AuthorityMcpTrustGate.prototype, 'prepareIfAbsent').mockImplementation(function (
    this: AuthorityMcpTrustGate,
    runId,
    provider,
    cwd,
    options
  ) {
    gate = this
    return originalPrepare.call(this, runId, provider, cwd, options)
  })
  const fixture = await preparePendingDelegation({
    providerId: 'codex',
    clientRequestId: 'retry-parent-lookup',
    completeCreateEffect: false
  })
  try {
    const taskId = fixture.firstRunId
    const wakeKey = `delegation-wake:${taskId}`
    expect(gate!.hasAuthorizationBaseline(taskId, 'codex', fixture.workspace)).toBe(true)
    expect(gate!.hasAuthorizationBaseline(wakeKey, 'codex', fixture.workspace)).toBe(true)
    const db = fixture.authority.sink.handle.db
    const originalDbPrepare = db.prepare.bind(db)
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('SELECT provider, cwd FROM orch_p_run WHERE run_id = ?')) {
        throw Object.assign(new Error('SQLITE_IOERR: disk I/O error'), { code: 'SQLITE_IOERR' })
      }
      return originalDbPrepare(sql)
    }) as typeof db.prepare)
    let retried
    try {
      retried = await acceptSessionDelegate({
        caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
        request: { clientRequestId: 'retry-parent-lookup', task: 'TASK-retry-parent-lookup', providerId: 'codex' }
      }, {
        sink: fixture.authority.sink,
        now: () => Date.now(),
        prepareTrustGate: fixture.authority.prepareTrustGate
      })
    } finally {
      prepareSpy.mockRestore()
    }
    expect(retried).toMatchObject({ status: 'accepted', stage: 'accepted', taskId })
    expect(fixture.authority.sink.getDelegationByClientRequest('parent', 'retry-parent-lookup')).toMatchObject({
      stage: 'accepted', firstRunId: taskId
    })
    expect(gate!.hasAuthorizationBaseline(taskId, 'codex', fixture.workspace)).toBe(true)
    expect(gate!.hasAuthorizationBaseline(wakeKey, 'codex', fixture.workspace)).toBe(true)
  } finally {
    gatespy.mockRestore()
    await fixture.authority.close().catch(() => undefined)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})
