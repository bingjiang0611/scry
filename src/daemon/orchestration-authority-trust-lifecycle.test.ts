import 'reflect-metadata'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { bindNativeSession } from '../host-runtime/orchestration/native-session-bindings'
import { ConversationStore } from '../main/conversation-store'
import { RunRegistry } from '../main/run-registry'
import { RemoteDispatcher } from '../main/remote/remote-dispatcher'
import { attachDaemonOrchestrationAuthority, type DaemonOrchestrationAuthority } from './orchestration-authority'
import { AuthorityMcpTrustGate } from './orchestration-trust-gate'
import { acceptSessionDelegate, delegationReservation } from './session-delegation'
import { submitAgentWake } from './agent-wake'
import { cancelWakeRun } from './session-delegation-model'
import { buildWakeRecords, readDelegationTask, syncDelegationDeliveriesForParent } from './session-delegation-delivery'
import { submitCommand, toggleMessaging } from './message-approval'

const roots: string[] = []

afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.length = 0
})

function fixtureRoot(label: string): { root: string; userDataDir: string; workspace: string } {
  const root = mkdtempSync(join(tmpdir(), `scry-${label}-`))
  roots.push(root)
  const userDataDir = join(root, 'userData')
  const workspace = join(root, 'workspace')
  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(join(workspace, '.codex'), { recursive: true, mode: 0o700 })
  writeFileSync(join(workspace, '.codex', 'config.toml'), '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v1"]\n')
  return { root, userDataDir, workspace: realpathSync(workspace) }
}

async function openAuthority(
  userDataDir: string,
  options: { pumpDispatcher?: () => void; beforeCommitHook?: () => void } = {}
): Promise<DaemonOrchestrationAuthority> {
  const conversationStore = new ConversationStore(userDataDir)
  return attachDaemonOrchestrationAuthority({
    userDataDir,
    env: {},
    conversationStore: () => conversationStore,
    runs: new RunRegistry(),
    requestRunStop: () => false,
    log: () => undefined,
    maintenanceIntervalMs: null,
    ...(options.pumpDispatcher ? { pumpDispatcher: options.pumpDispatcher } : {}),
    ...(options.beforeCommitHook ? { beforeCommitHook: options.beforeCommitHook } : {})
  })
}

function execCommand(
  sink: EventSink,
  type: string,
  commandId: string,
  payload: Record<string, unknown>,
  actor = 'user:local',
  scope = 'local'
) {
  const result = sink.execute({
    type,
    commandId,
    actor,
    scope,
    at: Date.now(),
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
  expect(result.kind, `${type} ${commandId}`).toBe('accepted')
  return result
}

function pendingRunStart(sink: EventSink, runId: string): string {
  const row = sink.handle.db
    .prepare("SELECT payload FROM orch_outbox WHERE kind='provider.run.start' AND run_id=?")
    .get(runId) as { payload: string } | undefined
  expect(row, `run ${runId} has a pending dispatch effect`).toBeDefined()
  return (JSON.parse(row!.payload) as { body: { inline: string } }).body.inline
}

function checkDispatch(authority: DaemonOrchestrationAuthority, runId: string, detail = pendingRunStart(authority.sink, runId),
  isPeerAuthorized: (peer: string) => boolean = () => true) {
  return authority.hooks.beforeDispatch({
    runId,
    detail,
    grantScope: 'local',
    isPeerAuthorized,
    authorizeWorkspace: (cwd) => cwd,
    isProviderAuthenticating: () => false
  })
}

function dispatchRun(authority: DaemonOrchestrationAuthority, runId: string): void {
  expect(checkDispatch(authority, runId)).toEqual({ ok: true })
}

function settleRun(sink: EventSink, runId: string): void {
  execCommand(sink, 'run.effect_result', `settle-${runId}`, { runId, step: 'settled' }, 'system', 'system')
  execCommand(sink, 'run.effect_result', `finalize-${runId}`, { runId, step: 'finalized' }, 'system', 'system')
}

function seedSessionRun(
  sink: EventSink,
  input: { sessionKey: string; runId: string; cwd: string; provider?: string }
): void {
  execCommand(sink, 'session.create', `create-${input.sessionKey}`, {
    sessionKey: input.sessionKey,
    provider: input.provider ?? 'codex',
    profile: null,
    cwd: input.cwd,
    title: input.sessionKey
  })
  execCommand(sink, 'run.submit', `submit-${input.runId}`, {
    runId: input.runId,
    sessionKey: input.sessionKey,
    provider: input.provider ?? 'codex',
    profile: null,
    cwd: input.cwd,
    claimMode: 'immediate',
    dispatchImmediately: true,
    permissionMode: 'full_access'
  })
}

function deleteSession(sink: EventSink, sessionKey: string, cwd: string, commandId = `delete-${sessionKey}`): void {
  execCommand(sink, 'session.delete', commandId, { sessionKey, cwd })
}

async function acceptDelegation(
  authority: DaemonOrchestrationAuthority,
  clientRequestId: string,
  providerId = 'codex'
): Promise<{ taskId: string; delegationId: string }> {
  const accepted = await acceptSessionDelegate({
    caller: {
      sessionKey: 'parent',
      providerSessionKey: 'p-parent',
      runId: 'parent-run-id',
      hop: 0,
      grantId: ''
    },
    request: {
      clientRequestId,
      task: `TASK-${clientRequestId}`,
      providerId
    }
  }, {
    sink: authority.sink,
    now: () => Date.now(),
    prepareTrustGate: authority.prepareTrustGate
  })
  if (accepted.status !== 'accepted') throw new Error(JSON.stringify(accepted))
  expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
  const reservation = delegationReservation('parent', clientRequestId)
  return { taskId: reservation.firstRunId, delegationId: reservation.delegationId }
}

async function completeDelegationCreate(
  authority: DaemonOrchestrationAuthority,
  delegationId: string
): Promise<void> {
  const rows = authority.sink.handle.db
    .prepare("SELECT effect_id AS effectId, payload FROM orch_outbox WHERE kind='session.delegate.create' AND state='pending'")
    .all() as Array<{ effectId: string; payload: string }>
  const row = rows.find((candidate) => {
    try { return (JSON.parse(candidate.payload) as { delegationId?: string }).delegationId === delegationId } catch { return false }
  })
  expect(row).toBeDefined()
  expect(await authority.hooks.createDelegation!({ effectId: row!.effectId, payload: row!.payload, attempts: 0 })).toBe('done')
}

async function projectFollowup(authority: DaemonOrchestrationAuthority, cwd: string, peer?: string) {
  const { sink } = authority
  const target = { provider: 'codex', profile: null, cwd }
  const identity = { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' }
  execCommand(sink, 'session.create', 'project', { ...target, sessionKey: 'parent', conversationId: 'parent' })
  bindNativeSession(sink, { ...target, sessionId: 'native-parent' }, 'parent')
  if (peer) sink.authorizeActor(`peer:${peer}`)
  const start = (runId: string) => execCommand(sink, 'run.submit', runId, {
    ...target, sessionKey: 'parent', runId, claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
  }, peer ? `peer:${peer}` : 'user:local', peer ? 'remote' : 'local')
  start(identity.runId)
  const first = await acceptDelegation(authority, 'initial')
  await completeDelegationCreate(authority, first.delegationId)
  const { childSessionKey, grantId, target: original } = sink.getDelegation(first.delegationId)!
  dispatchRun(authority, first.taskId)
  bindNativeSession(sink, { ...target, sessionId: 'native-child' }, childSessionKey)
  settleRun(sink, first.taskId)
  expect(readDelegationTask(sink, { caller: identity, taskId: first.taskId })).toMatchObject({ confirmed: true })
  settleRun(sink, identity.runId)
  const caller = { ...identity, runId: 'current-parent' }
  start(caller.runId)
  const follow = (runId: string) => {
    const command = submitCommand(sink, {
      runId, identity: caller, permissionMode: original.permissionMode, target,
      request: { targetSessionKey: childSessionKey, message: 'Continue the task', clientRequestId: runId },
      targetWorkspaceKey: original.workspaceKey, callerWorkspaceKey: original.workspaceKey,
      grantId: grantId!, at: Date.now()
    })
    authority.prepareTrustGate(runId, target.provider, cwd, { persist: false, wakeParent: target })
    expect(sink.execute({ ...command, commandId: `project-followup:${sha256Hex(runId)}` }).kind).toBe('accepted')
    expect(JSON.parse(pendingRunStart(sink, runId))).toMatchObject({ resume: 'native-child' })
  }
  const taskId = 'new-task'
  follow(taskId)
  return { taskId, caller, childSessionKey, grantId, target, start, follow }
}

it.each(['revoke', 'disable', 'archive', 'takeover', 'rebind', 'changed-detail', 'parent-takeover', 'missing-source', 'unpair'] as const)(
  'project follow-up refuses a pending start after %s and records no delivery',
  async change => {
    const { userDataDir, workspace } = fixtureRoot('project-followup')
    const authority = await openAuthority(userDataDir)
    try {
      const { sink } = authority
      const peer = change === 'unpair' ? 'a'.repeat(64) : undefined
      const { taskId, caller, childSessionKey, grantId, target, start } = await projectFollowup(authority, workspace, peer)
      if (change === 'revoke') {
        execCommand(sink, 'session_message.revoke', 'revoke', { grantId })
        execCommand(sink, 'session_message.grant', 'replacement', { callerSessionKey: 'parent', targetSessionKey: childSessionKey })
      } else if (change === 'disable') toggleMessaging(sink, Date.now(), childSessionKey, false)
      else if (change === 'archive') execCommand(sink, 'session.archive', 'archive-child', { sessionKey: childSessionKey })
      else if (change === 'takeover') {
        execCommand(sink, 'run.submit', 'takeover', {
          ...target, sessionKey: childSessionKey, runId: 'takeover', claimMode: 'queued', permissionMode: 'full_access'
        })
      } else if (change === 'rebind') bindNativeSession(sink, { ...target, sessionId: 'other-child' }, childSessionKey)
      else if (change === 'missing-source') {
        sink.handle.db.prepare("UPDATE orch_p_session SET lineage=json_remove(lineage,'$.source') WHERE session_key=?")
          .run(childSessionKey)
      } else if (change === 'parent-takeover') {
        settleRun(sink, caller.runId)
        start('next-parent')
        settleRun(sink, 'next-parent')
      }
      const detail = pendingRunStart(sink, taskId)
      const body = change === 'changed-detail' ? detail.replace('Continue the task', 'Other task') : detail
      expect(checkDispatch(authority, taskId, body, candidate => candidate !== peer))
        .toMatchObject({ ok: false, action: 'fail' })
      expect(sink.getRun(taskId)?.lifecycle).toBe('cancelled')
      expect(sink.getTurnByRunId(taskId)?.delivery).toBe('not_sent')
      expect(sink.listEvents().some(event => event.runId === taskId && event.type === 'run.dispatched')).toBe(false)
    } finally {
      await authority.close()
    }
  }
)

it('project follow-up keeps the wake baseline through settlement and releases it after the result is claimed and its wake is cancelled', async () => {
  const { userDataDir, workspace } = fixtureRoot('followup-wake')
  const authority = await openAuthority(userDataDir)
  const spy = vi.spyOn(AuthorityMcpTrustGate.prototype, 'prepareIfAbsent')
  try {
    const { sink } = authority
    const { taskId, caller, childSessionKey, follow } = await projectFollowup(authority, workspace)
    const gate = spy.mock.contexts[0] as AuthorityMcpTrustGate
    const has = (key: string) => gate.hasAuthorizationBaseline(key, 'codex', workspace)
    dispatchRun(authority, taskId)
    settleRun(sink, taskId)
    expect(has(`delegation-wake:${taskId}`)).toBe(true)
    syncDelegationDeliveriesForParent(sink, caller.runId)
    const [wake] = buildWakeRecords(sink, caller.runId)
    expect(sink.getRun(wake.runId)?.lifecycle).toBe('queued')
    expect(readDelegationTask(sink, { caller, taskId })).toMatchObject({ confirmed: true })
    expect(sink.getRun(wake.runId)?.lifecycle).toBe('cancelled')
    expect(has(`delegation-wake:${taskId}`)).toBe(false)
    expect(has(taskId)).toBe(true)
    follow('another-task')
    settleRun(sink, caller.runId)
    dispatchRun(authority, 'another-task')
    settleRun(sink, 'another-task')
    expect(has('delegation-wake:another-task')).toBe(true)
    deleteSession(sink, childSessionKey, workspace)
    expect(has('delegation-wake:another-task')).toBe(false)
    expect(has('another-task')).toBe(false)
    expect(has(taskId)).toBe(false)
  } finally {
    spy.mockRestore()
    await authority.close()
  }
})

it('project follow-up cannot recapture an admitted baseline after restart', async () => {
  const { userDataDir, workspace } = fixtureRoot('followup-restart')
  let authority = await openAuthority(userDataDir)
  try {
    const { taskId, caller } = await projectFollowup(authority, workspace)
    settleRun(authority.sink, caller.runId)
    await authority.close()
    authority = await openAuthority(userDataDir)
    expect(authority.sink.getRun(taskId)?.lifecycle).toBe('cancelled')
    expect(authority.sink.getTurnByRunId(taskId)?.delivery).toBe('not_sent')
    expect(authority.prepareTrustGate(taskId, 'codex', workspace, { persist: false, wakeParent: { provider: 'codex', cwd: workspace } }))
      .toBeUndefined()
    expect(authority.sink.getMeta(`mcp-trust-baseline:${taskId}`)).toBeUndefined()
  } finally {
    await authority.close()
  }
})

it('F11/F14: deleting a session removes its persisted ordinary-run baselines without dropping live peers', async () => {
  const { userDataDir, workspace } = fixtureRoot('baseline-cleanup')
  const authority = await openAuthority(userDataDir)
  try {
    const sink = authority.sink
    seedSessionRun(sink, { sessionKey: 'sess-a', runId: 'run-a', cwd: workspace })
    seedSessionRun(sink, { sessionKey: 'sess-b', runId: 'run-b', cwd: workspace })
    settleRun(sink, 'run-a')
    settleRun(sink, 'run-b')
    authority.prepareTrustGate('run-a', 'codex', workspace)
    authority.prepareTrustGate('run-b', 'codex', workspace)
    expect(sink.getMeta('mcp-trust-baseline:run-a')).toBeDefined()
    expect(sink.getMeta('mcp-trust-baseline:run-b')).toBeDefined()

    deleteSession(sink, 'sess-a', workspace, 'delete-a-committed')
    expect(sink.getRun('run-a')).toBeUndefined()
    expect(sink.getMeta('mcp-trust-baseline:run-a')).toBeUndefined()
    expect(sink.getRun('run-b')).toBeDefined()
    expect(sink.getMeta('mcp-trust-baseline:run-b')).toBeDefined()
  } finally {
    await authority.close()
  }
})

it('F11/F14: a rolled-back session deletion keeps the baseline, and a later committed deletion removes it', async () => {
  const { userDataDir, workspace } = fixtureRoot('baseline-rollback')
  let failCommit = false
  let authority = await openAuthority(userDataDir, {
    beforeCommitHook: () => {
      if (failCommit) throw new Error('SQLITE_CONSTRAINT: injected session delete rollback')
    }
  })
  try {
    seedSessionRun(authority.sink, { sessionKey: 'sess-a', runId: 'run-a', cwd: workspace })
    settleRun(authority.sink, 'run-a')
    authority.prepareTrustGate('run-a', 'codex', workspace)
    failCommit = true
    const payload = { sessionKey: 'sess-a', cwd: workspace }
    const decision = authority.sink.execute({
      type: 'session.delete',
      commandId: 'delete-a-rolled-back',
      actor: 'user:local',
      scope: 'local',
      at: Date.now(),
      payload,
      payloadSha256: sha256Hex(canonicalJson(payload))
    } as never)
    expect(decision.kind).toBe('rejected')
  } finally {
    await authority.close()
  }

  failCommit = false
  authority = await openAuthority(userDataDir)
  try {
    expect(authority.sink.getRun('run-a')).toBeDefined()
    expect(authority.sink.getMeta('mcp-trust-baseline:run-a')).toBeDefined()
    deleteSession(authority.sink, 'sess-a', workspace, 'delete-a-after-rollback')
    expect(authority.sink.getMeta('mcp-trust-baseline:run-a')).toBeUndefined()
  } finally {
    await authority.close()
  }
})

it('F11/F14: a persisted ordinary-run baseline surviving restart is removed by the next session deletion', async () => {
  const { userDataDir, workspace } = fixtureRoot('baseline-restart')
  let authority = await openAuthority(userDataDir)
  try {
    seedSessionRun(authority.sink, { sessionKey: 'sess-a', runId: 'run-a', cwd: workspace })
    settleRun(authority.sink, 'run-a')
    authority.prepareTrustGate('run-a', 'codex', workspace)
    expect(authority.sink.getMeta('mcp-trust-baseline:run-a')).toBeDefined()
  } finally {
    await authority.close()
  }

  authority = await openAuthority(userDataDir)
  try {
    expect(authority.sink.getMeta('mcp-trust-baseline:run-a')).toBeDefined()
    deleteSession(authority.sink, 'sess-a', workspace)
    expect(authority.sink.getMeta('mcp-trust-baseline:run-a')).toBeUndefined()
  } finally {
    await authority.close()
  }
})

it('F11/F14: deleting a session does not prune another session baseline prepared before its run row exists', async () => {
  const { userDataDir, workspace } = fixtureRoot('baseline-preparing-peer')
  const authority = await openAuthority(userDataDir)
  try {
    const sink = authority.sink
    seedSessionRun(sink, { sessionKey: 'sess-a', runId: 'run-a', cwd: workspace })
    settleRun(sink, 'run-a')
    authority.prepareTrustGate('run-a', 'codex', workspace)
    execCommand(sink, 'session.create', 'create-sess-b', {
      sessionKey: 'sess-b', provider: 'codex', profile: null, cwd: workspace, title: 'B'
    })
    authority.prepareTrustGate('preparing-b', 'codex', workspace)
    expect(sink.getRun('preparing-b')).toBeUndefined()
    expect(sink.getMeta('mcp-trust-baseline:preparing-b')).toBeDefined()

    deleteSession(sink, 'sess-a', workspace)
    expect(sink.getMeta('mcp-trust-baseline:run-a')).toBeUndefined()
    expect(sink.getMeta('mcp-trust-baseline:preparing-b')).toBeDefined()

    execCommand(sink, 'run.submit', 'submit-preparing-b', {
      runId: 'preparing-b', sessionKey: 'sess-b', provider: 'codex', profile: null, cwd: workspace,
      claimMode: 'queued', permissionMode: 'full_access'
    })
    deleteSession(sink, 'sess-b', workspace)
    expect(sink.getMeta('mcp-trust-baseline:preparing-b')).toBeUndefined()
  } finally {
    await authority.close()
  }
})

it('F12: a live sibling delegated run does not block reclaiming a failed delegation wake baseline', async () => {
  const { userDataDir, workspace } = fixtureRoot('wake-sibling')
  let gate: AuthorityMcpTrustGate | undefined
  const originalPrepare = AuthorityMcpTrustGate.prototype.prepareIfAbsent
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
  const authority = await openAuthority(userDataDir)
  try {
    seedSessionRun(authority.sink, { sessionKey: 'parent', runId: 'parent-run-id', cwd: workspace })
    const target = await acceptDelegation(authority, 'target-sibling')
    const sibling = await acceptDelegation(authority, 'live-sibling')
    await completeDelegationCreate(authority, sibling.delegationId)
    const siblingRow = authority.sink.handle.db
      .prepare('SELECT lifecycle, parent_run_id AS parentRunId, delegation_refs AS refs FROM orch_p_run WHERE run_id = ?')
      .get(sibling.taskId) as { lifecycle: string; parentRunId: string | null; refs: string | null } | undefined
    expect(siblingRow).toMatchObject({ parentRunId: 'parent-run-id', refs: null })
    expect(siblingRow?.lifecycle).not.toBe('settled')
    expect(gate).toBeDefined()
    expect(gate!.hasAuthorizationBaseline(`delegation-wake:${target.taskId}`, 'codex', workspace)).toBe(true)
    expect(gate!.hasAuthorizationBaseline(`delegation-wake:${sibling.taskId}`, 'codex', workspace)).toBe(true)

    execCommand(authority.sink, 'session.delegation.fail', 'fail-target-sibling', {
      delegationId: target.delegationId,
      reason: 'fixture_failed'
    }, 'system', 'system')

    expect(gate!.hasAuthorizationBaseline(target.taskId, 'codex', workspace)).toBe(false)
    expect(gate!.hasAuthorizationBaseline(`delegation-wake:${target.taskId}`, 'codex', workspace)).toBe(false)
    expect(gate!.hasAuthorizationBaseline(`delegation-wake:${sibling.taskId}`, 'codex', workspace)).toBe(true)
  } finally {
    spy.mockRestore()
    await authority.close()
  }
})

it('F12: old wakes without structural refs still block until termination, and termination re-evaluates blocked tasks', async () => {
  const { userDataDir, workspace } = fixtureRoot('wake-legacy-refs')
  const reservation = delegationReservation('parent', 'legacy-refs')
  let gate: AuthorityMcpTrustGate | undefined
  const originalPrepare = AuthorityMcpTrustGate.prototype.prepareIfAbsent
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
  const authority = await openAuthority(userDataDir)
  try {
    seedSessionRun(authority.sink, { sessionKey: 'parent', runId: 'parent-run-id', cwd: workspace })
    const wake = submitAgentWake(authority.sink, {
      taskId: 'delegation:parent-run-id:1',
      wakeKey: 'delegation:parent-run-id:1',
      parentRunId: 'parent-run-id',
      sessionKey: 'parent',
      provider: 'codex',
      profile: null,
      cwd: workspace,
      prompt: 'legacy wake without structural refs'
    }, Date.now())
    expect(wake.status).toBe('recorded')
    const wakeRunId = wake.runId!
    expect(authority.sink.handle.db.prepare('SELECT delegation_refs AS refs FROM orch_p_run WHERE run_id = ?')
      .get(wakeRunId)).toEqual({ refs: null })

    const target = await acceptDelegation(authority, 'legacy-refs')
    expect(target.taskId).toBe(reservation.firstRunId)
    expect(gate).toBeDefined()
    expect(gate!.hasAuthorizationBaseline(`delegation-wake:${target.taskId}`, 'codex', workspace)).toBe(true)

    execCommand(authority.sink, 'session.delegation.fail', 'fail-legacy-refs', {
      delegationId: target.delegationId,
      reason: 'fixture_failed'
    }, 'system', 'system')
    expect(gate!.hasAuthorizationBaseline(`delegation-wake:${target.taskId}`, 'codex', workspace)).toBe(true)

    expect(cancelWakeRun(authority.sink, wakeRunId, 'delegation_revoked', Date.now())).toBe(true)
    expect(gate!.hasAuthorizationBaseline(`delegation-wake:${target.taskId}`, 'codex', workspace)).toBe(false)
  } finally {
    spy.mockRestore()
    await authority.close()
  }
})

it('F12: re-accepting a deleted delegation tracks its fresh baselines despite an older live wake', async () => {
  const { userDataDir, workspace } = fixtureRoot('wake-reaccept-live')
  let gate: AuthorityMcpTrustGate | undefined
  const originalPrepare = AuthorityMcpTrustGate.prototype.prepareIfAbsent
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
  const authority = await openAuthority(userDataDir)
  try {
    const sink = authority.sink
    seedSessionRun(sink, { sessionKey: 'parent', runId: 'parent-run-id', cwd: workspace })
    const first = await acceptDelegation(authority, 'live-wake-reaccept')
    await completeDelegationCreate(authority, first.delegationId)
    const childSessionKey = sink.getDelegation(first.delegationId)!.childSessionKey
    const wake = submitAgentWake(sink, {
      taskId: 'delegation:parent-run-id:1',
      wakeKey: 'delegation:parent-run-id:1',
      parentRunId: 'parent-run-id',
      delegationRefs: [`result:${first.taskId}@2`],
      sessionKey: 'parent',
      provider: 'codex',
      profile: null,
      cwd: workspace,
      prompt: 'old wake referencing deleted child'
    }, Date.now())
    expect(wake.status).toBe('recorded')
    const wakeRunId = wake.runId!
    expect(sink.getRun(wakeRunId)?.lifecycle).toBe('queued')

    deleteSession(sink, childSessionKey, workspace)
    expect(sink.getDelegation(first.delegationId)).toBeUndefined()
    expect(gate!.hasAuthorizationBaseline(first.taskId, 'codex', workspace)).toBe(false)
    expect(gate!.hasAuthorizationBaseline(`delegation-wake:${first.taskId}`, 'codex', workspace)).toBe(true)

    const renewed = await acceptSessionDelegate({
      caller: {
        sessionKey: 'parent', providerSessionKey: 'p-parent-rotated', runId: 'parent-run-id', hop: 0, grantId: ''
      },
      request: { clientRequestId: 'live-wake-reaccept', task: 'TASK-live-wake-reaccept', providerId: 'codex' }
    }, { sink, now: () => Date.now(), prepareTrustGate: authority.prepareTrustGate })
    expect(renewed).toMatchObject({ status: 'accepted', stage: 'accepted', taskId: first.taskId })
    expect(gate!.hasAuthorizationBaseline(first.taskId, 'codex', workspace)).toBe(true)
    execCommand(sink, 'session.delegation.fail', 'fail-live-wake-reaccept', {
      delegationId: first.delegationId,
      reason: 'fixture_failed'
    }, 'system', 'system')
    expect(gate!.hasAuthorizationBaseline(first.taskId, 'codex', workspace)).toBe(false)

    expect(cancelWakeRun(sink, wakeRunId, 'delegation_revoked', Date.now())).toBe(true)
    expect(gate!.hasAuthorizationBaseline(`delegation-wake:${first.taskId}`, 'codex', workspace)).toBe(false)
  } finally {
    spy.mockRestore()
    await authority.close()
  }
})

it('F16: remote metadata restore pumps the dispatcher so the restored wake actually dispatches', async () => {
  const { userDataDir, workspace } = fixtureRoot('metadata-restore-pump')
  let dispatcher: RemoteDispatcher | undefined
  let pumpCalls = 0
  const executed: string[] = []
  const authority = await openAuthority(userDataDir, {
    pumpDispatcher: () => {
      pumpCalls += 1
      dispatcher?.pump()
    }
  })
  try {
    const sink = authority.sink
    seedSessionRun(sink, { sessionKey: 'parent', runId: 'parent-run-id', cwd: workspace })
    bindNativeSession(sink, { sessionId: 'parent', provider: 'codex', profile: null, cwd: workspace }, 'parent')
    const target = await acceptDelegation(authority, 'restore-pump')
    await completeDelegationCreate(authority, target.delegationId)
    dispatchRun(authority, target.taskId)
    const secondTarget = await acceptDelegation(authority, 'restore-pump-second')
    await completeDelegationCreate(authority, secondTarget.delegationId)
    dispatchRun(authority, secondTarget.taskId)
    const ref = { externalSessionId: 'parent', providerId: 'codex', agentProfileId: undefined, cwd: workspace }
    expect(authority.recordSessionMetadata({
      ...ref,
      change: { kind: 'archive', archived: true },
      actor: 'user:local'
    }).status).toBe('recorded')
    settleRun(sink, target.taskId)
    settleRun(sink, 'parent-run-id')

    const ledger = {
      runState: () => 'recorded',
      markDispatched: () => undefined,
      markFailed: () => undefined,
      markSettled: () => undefined,
      markCancelled: () => undefined,
      markProgress: () => undefined
    } as never
    dispatcher = new RemoteDispatcher({
      ledger,
      outbox: authority.hooks.outbox(),
      beforeDispatch: (runId, detail) => authority.hooks.beforeDispatch({
        runId,
        detail,
        grantScope: 'local',
        isPeerAuthorized: () => true,
        authorizeWorkspace: (value) => value,
        isProviderAuthenticating: () => false
      }),
      executor: {
        execute: (input) => {
          executed.push(input.runId)
          input.accepted()
          return Promise.resolve()
        }
      }
    })
    pumpCalls = 0
    expect(authority.recordSessionMetadata({
      ...ref,
      change: { kind: 'archive', archived: false },
      actor: 'user:local'
    }).status).toBe('recorded')
    expect(pumpCalls).toBe(1)
    await dispatcher.idle()
    const firstRestored = buildWakeRecords(sink, 'parent-run-id').filter((record) => record.lifecycle !== 'cancelled' && record.refs.length > 0)
    expect(firstRestored).toHaveLength(1)
    expect(executed).toContain(firstRestored[0]!.runId)
    expect(sink.getRun(firstRestored[0]!.runId)?.lifecycle).toBe('dispatched')

    settleRun(sink, firstRestored[0]!.runId)
    expect(authority.recordSessionMetadata({
      ...ref,
      change: { kind: 'archive', archived: true },
      actor: 'user:local'
    }).status).toBe('recorded')
    settleRun(sink, secondTarget.taskId)
    expect(authority.hooks.recordSessionMetadata!({
      ...ref,
      change: { kind: 'archive', archived: false },
      actor: 'user:local'
    }).status).toBe('recorded')
    expect(pumpCalls).toBe(2)
    await dispatcher.idle()
    const restored = buildWakeRecords(sink, 'parent-run-id').filter((record) => record.lifecycle !== 'cancelled' && record.refs.length > 0)
    const secondRestored = restored.find((record) => record.runId !== firstRestored[0]!.runId)
    expect(secondRestored).toBeDefined()
    expect(executed).toContain(secondRestored!.runId)
    expect(sink.getRun(secondRestored!.runId)?.lifecycle).toBe('dispatched')
  } finally {
    dispatcher?.dispose()
    await authority.close()
  }
})
