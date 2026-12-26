import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { pruneOrchestrationInDb } from '../host-runtime/orchestration/orchestration-retention'
import { wakeBackgroundSession } from './agent-wake'
import {
  buildWakeRecords,
  inspectTask,
  resultRefKey,
  runRowById,
  terminalEventForRun,
  wakeRefState,
  workSubtree
} from './session-delegation-model'
import {
  interruptDelegationTask,
  readDelegationTask,
  recheckDelegationWakeBeforeDispatch,
  syncDelegationDeliveriesForParent,
  syncDelegationDeliveriesForRun
} from './session-delegation-delivery'
import type { AgentCallerIdentity } from '../shared/session-messaging'

const AT = 1_700_000_000_000
const DAY = 24 * 3_600_000
const PEER = `peer:${'d'.repeat(64)}`
const PARENT_SESSION = 'sess-parent'
const TASK_SESSION = 'sess-task'
const CHILD_SESSION = 'sess-child'
const PARENT_RUN = 'run-parent'
const GRANT_TASK = 'grant:parent-task'
const GRANT_CHILD = 'grant:task-child'
const WORKSPACE = 'git:/w'

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

function exec(sink: EventSink, type: string, commandId: string, payload: Record<string, unknown>, at = AT) {
  return sink.execute({
    type,
    commandId,
    actor: PEER,
    scope: 'local',
    at,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
}

function effect(sink: EventSink, runId: string, step: string, extra: Record<string, unknown> = {}, at = AT) {
  const payload = {
    runId,
    step,
    ...(step === 'settled' ? { settledAt: at } : {}),
    ...extra
  }
  return sink.execute({
    type: 'run.effect_result',
    commandId: `effect:${runId}:${step}:${at}`,
    actor: 'effect:provider.run.start',
    scope: 'system',
    at,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
}

function world(): EventSink {
  const userData = mkdtempSync(join(tmpdir(), 'scry-delegation-wake-evidence-'))
  dirs.push(userData)
  const sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER] })
  for (const sessionKey of [PARENT_SESSION, TASK_SESSION, CHILD_SESSION]) {
    expect(exec(sink, 'session.create', `create-${sessionKey}`, {
      sessionKey, provider: 'claude', profile: null, cwd: '/w'
    }).kind).toBe('accepted')
  }
  expect(exec(sink, 'session_message.grant', 'parent-task', {
    grantId: GRANT_TASK, callerSessionKey: PARENT_SESSION, targetSessionKey: TASK_SESSION
  }).kind).toBe('accepted')
  expect(exec(sink, 'session_message.grant', 'task-child', {
    grantId: GRANT_CHILD, callerSessionKey: TASK_SESSION, targetSessionKey: CHILD_SESSION
  }).kind).toBe('accepted')
  expect(exec(sink, 'run.submit', 'submit-parent', {
    runId: PARENT_RUN,
    sessionKey: PARENT_SESSION,
    provider: 'claude',
    profile: null,
    cwd: '/w',
    claimMode: 'immediate',
    dispatchImmediately: true,
    permissionMode: 'auto_accept_edits'
  }).kind).toBe('accepted')
  return sink
}

function submitAgentRun(
  sink: EventSink,
  input: {
    runId: string
    sessionKey: string
    parentRunId: string
    hop: number
    grantId?: string
    at?: number
  }
): void {
  const payload = {
    runId: input.runId,
    sessionKey: input.sessionKey,
    provider: 'claude',
    profile: null,
    cwd: '/w',
    promptPreview: `task ${input.runId}`,
    claimMode: 'immediate',
    dispatchImmediately: true,
    origin: 'agent',
    parentRunId: input.parentRunId,
    permissionMode: 'auto_accept_edits',
    hop: input.hop,
    ...(input.grantId ? { grantId: input.grantId } : {}),
    workspaceKey: WORKSPACE
  }
  expect(exec(sink, 'run.submit', `agent-run:${input.runId}`, payload, input.at ?? AT).kind).toBe('accepted')
}

function callerIdentity(): AgentCallerIdentity {
  return {
    sessionKey: PARENT_SESSION,
    providerSessionKey: 'psess-parent',
    runId: PARENT_RUN,
    hop: 0,
    grantId: GRANT_TASK
  }
}

/** P delegates T, T delegates C; all three runs are submitted through the real delegation shape. */
function nestedDelegation(sink: EventSink): void {
  submitAgentRun(sink, {
    runId: 'task-t', sessionKey: TASK_SESSION, parentRunId: PARENT_RUN,
    hop: 1, grantId: GRANT_TASK, at: AT + 1
  })
  submitAgentRun(sink, {
    runId: 'task-c', sessionKey: CHILD_SESSION, parentRunId: 'task-t',
    hop: 2, grantId: GRANT_CHILD, at: AT + 2
  })
}

function pruneEvents(sink: EventSink): void {
  const report = pruneOrchestrationInDb(sink.handle.db, {
    now: AT + 60 * DAY,
    eventRetentionMs: 30 * DAY
  })
  expect(report.deletedEvents).toBeGreaterThan(0)
}

/** Creates the parent's managed delegation wake for a settled direct task and returns its run id. */
function wakeForSettledTask(sink: EventSink, taskId = 'task-1'): { wakeRunId: string; refKey: string } {
  submitAgentRun(sink, {
    runId: taskId, sessionKey: TASK_SESSION, parentRunId: PARENT_RUN,
    hop: 1, grantId: GRANT_TASK, at: AT + 1
  })
  expect(effect(sink, taskId, 'settled', {}, AT + 2).kind).toBe('accepted')
  syncDelegationDeliveriesForParent(sink, PARENT_RUN, { now: AT + 3 })
  const wake = buildWakeRecords(sink, PARENT_RUN)[0]!
  return { wakeRunId: wake.runId, refKey: resultRefKey(taskId, terminalEventForRun(sink, taskId)!.seq) }
}

describe('delegation wake started evidence after event retention', () => {
  it('keeps started=true for a wake admitted before it failed once admission events are pruned', () => {
    const sink = world()
    try {
      const { wakeRunId, refKey } = wakeForSettledTask(sink)
      expect(effect(sink, wakeRunId, 'admitted_and_dispatched', {}, AT + 4).kind).toBe('accepted')
      expect(effect(sink, wakeRunId, 'failed', {}, AT + 5).kind).toBe('accepted')
      expect(wakeRefState(sink, PARENT_RUN, refKey)).toMatchObject({ covered: true, wakeRunId, started: true })

      pruneEvents(sink)
      const remaining = sink.handle.db
        .prepare('SELECT type FROM orch_event WHERE run_id = ? ORDER BY seq')
        .all(wakeRunId) as Array<{ type: string }>
      expect(remaining.map((row) => row.type)).not.toContain('run.admitted')
      expect(remaining.map((row) => row.type)).not.toContain('run.dispatched')
      expect(remaining.map((row) => row.type)).toContain('run.failed')
      expect(sink.getMeta('pruned_through')).toBeTruthy()
      expect(wakeRefState(sink, PARENT_RUN, refKey)).toMatchObject({ covered: true, wakeRunId, started: true })
    } finally { sink.close() }
  })

  it('keeps started=true for a wake cancelled after admission once admission events are pruned', () => {
    const sink = world()
    try {
      const { wakeRunId, refKey } = wakeForSettledTask(sink)
      expect(effect(sink, wakeRunId, 'admitted_and_dispatched', {}, AT + 4).kind).toBe('accepted')
      expect(effect(sink, wakeRunId, 'cancelled', {}, AT + 5).kind).toBe('accepted')
      expect(wakeRefState(sink, PARENT_RUN, refKey)).toMatchObject({ covered: true, wakeRunId, started: true })

      pruneEvents(sink)
      const admitted = sink.handle.db
        .prepare("SELECT 1 FROM orch_event WHERE run_id = ? AND type IN ('run.admitted', 'run.dispatched')")
        .get(wakeRunId)
      expect(admitted).toBeUndefined()
      expect(wakeRefState(sink, PARENT_RUN, refKey)).toMatchObject({ covered: true, wakeRunId, started: true })
    } finally { sink.close() }
  })

  it('keeps started=false for a wake cancelled before dispatch even after adversarial pruning', () => {
    const sink = world()
    try {
      const { wakeRunId, refKey } = wakeForSettledTask(sink)
      expect(exec(sink, 'run.stop', 'stop-unadmitted-wake', {
        runId: wakeRunId, reason: 'delegation_cancelled:task-1'
      }, AT + 4).kind).toBe('accepted')
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('cancelled')

      pruneEvents(sink)
      const turn = sink.handle.db
        .prepare('SELECT delivery FROM orch_p_turn WHERE run_id = ?')
        .get(wakeRunId) as { delivery: string } | undefined
      expect(turn?.delivery).toBe('not_sent')
      const state = wakeRefState(sink, PARENT_RUN, refKey)
      expect(state.covered).toBe(true)
      expect(state.started).not.toBe(true)
    } finally { sink.close() }
  })

  it('keeps started=false for a wake that failed before dispatch with not_sent delivery after pruning', () => {
    const sink = world()
    try {
      const { wakeRunId, refKey } = wakeForSettledTask(sink)
      expect(effect(sink, wakeRunId, 'failed', { delivery: 'not_sent' }, AT + 5).kind).toBe('accepted')
      expect(wakeRefState(sink, PARENT_RUN, refKey).started).not.toBe(true)

      pruneEvents(sink)
      expect(wakeRefState(sink, PARENT_RUN, refKey)).toMatchObject({ covered: true, wakeRunId })
      expect(wakeRefState(sink, PARENT_RUN, refKey).started).not.toBe(true)
    } finally { sink.close() }
  })

  it('keeps delivered evidence after a started result wake is followed by a user takeover', () => {
    const sink = world()
    try {
      const { wakeRunId, refKey } = wakeForSettledTask(sink)
      expect(effect(sink, wakeRunId, 'admitted_and_dispatched', {}, AT + 4).kind).toBe('accepted')
      expect(exec(sink, 'run.submit', 'user-takeover', {
        runId: 'run-user-takeover', sessionKey: TASK_SESSION, provider: 'claude', profile: null,
        cwd: '/w', promptPreview: 'user takeover', claimMode: 'immediate',
        dispatchImmediately: false, origin: 'local'
      }, AT + 10).kind).toBe('accepted')

      const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!)
      expect(snapshot.view.status).toBe('taken_over')
      expect(snapshot.result?.delivery).toEqual({ state: 'delivered', wakeRunId })
      expect(wakeRefState(sink, PARENT_RUN, refKey)).toMatchObject({
        covered: true, delivered: true, wakeRunId
      })
      pruneEvents(sink)
      expect(inspectTask(sink, runRowById(sink, 'task-1')!).result?.delivery).toEqual({
        state: 'delivered', wakeRunId
      })
    } finally { sink.close() }
  })

  it('keeps delivered evidence after a started result wake when its grant is later revoked', () => {
    const sink = world()
    try {
      const { wakeRunId } = wakeForSettledTask(sink)
      expect(effect(sink, wakeRunId, 'admitted_and_dispatched', {}, AT + 4).kind).toBe('accepted')
      expect(exec(sink, 'session_message.revoke', 'revoke-parent-task', {
        grantId: GRANT_TASK
      }, AT + 10).kind).toBe('accepted')

      const read = readDelegationTask(sink, { caller: callerIdentity(), taskId: 'task-1', now: AT + 11 })
      if ('error' in read) throw new Error(read.error.message)
      expect(read.task.status).toBe('revoked')
      expect(read.confirmed).toBe(false)
      expect(read.task.result?.delivery).toEqual({ state: 'delivered', wakeRunId })

      pruneEvents(sink)
      const afterPrune = readDelegationTask(sink, { caller: callerIdentity(), taskId: 'task-1', now: AT + 12 })
      if ('error' in afterPrune) throw new Error(afterPrune.error.message)
      expect(afterPrune.task.status).toBe('revoked')
      expect(afterPrune.task.result?.delivery).toEqual({ state: 'delivered', wakeRunId })
    } finally { sink.close() }
  })

  it('reports an admitted-only result wake as revoked rather than delivered after grant revocation', () => {
    const sink = world()
    try {
      const { wakeRunId, refKey } = wakeForSettledTask(sink)
      expect(effect(sink, wakeRunId, 'admitted', {}, AT + 4).kind).toBe('accepted')
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('admitted')
      expect(wakeRefState(sink, PARENT_RUN, refKey).started).not.toBe(true)
      expect(exec(sink, 'session_message.revoke', 'revoke-parent-task', {
        grantId: GRANT_TASK
      }, AT + 10).kind).toBe('accepted')

      const read = readDelegationTask(sink, { caller: callerIdentity(), taskId: 'task-1', now: AT + 11 })
      if ('error' in read) throw new Error(read.error.message)
      expect(read.task.status).toBe('revoked')
      expect(read.confirmed).toBe(false)
      expect(read.task.result?.delivery).toEqual({ state: 'revoked' })
    } finally { sink.close() }
  })

  it('reports an admitted-only result wake as revoked rather than delivered after takeover', () => {
    const sink = world()
    try {
      const { wakeRunId, refKey } = wakeForSettledTask(sink)
      expect(effect(sink, wakeRunId, 'admitted', {}, AT + 4).kind).toBe('accepted')
      expect(exec(sink, 'run.submit', 'user-takeover', {
        runId: 'run-user-takeover', sessionKey: TASK_SESSION, provider: 'claude', profile: null,
        cwd: '/w', promptPreview: 'user takeover', claimMode: 'immediate',
        dispatchImmediately: false, origin: 'local'
      }, AT + 10).kind).toBe('accepted')

      const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!)
      expect(snapshot.view.status).toBe('taken_over')
      expect(wakeRefState(sink, PARENT_RUN, refKey).started).not.toBe(true)
      expect(snapshot.result?.delivery).toEqual({ state: 'revoked' })
    } finally { sink.close() }
  })

  it('reports a queued wake cancelled by takeover as revoked rather than delivered', () => {
    const sink = world()
    try {
      const { wakeRunId } = wakeForSettledTask(sink)
      expect(exec(sink, 'run.submit', 'user-takeover', {
        runId: 'run-user-takeover', sessionKey: TASK_SESSION, provider: 'claude', profile: null,
        cwd: '/w', promptPreview: 'user takeover', claimMode: 'immediate',
        dispatchImmediately: false, origin: 'local'
      }, AT + 10).kind).toBe('accepted')
      const queued = inspectTask(sink, runRowById(sink, 'task-1')!)
      expect(queued.view.status).toBe('taken_over')
      expect(queued.result?.delivery).toEqual({ state: 'revoked' })
      syncDelegationDeliveriesForParent(sink, PARENT_RUN, { now: AT + 11 })
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('cancelled')

      const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!)
      expect(snapshot.view.status).toBe('taken_over')
      expect(snapshot.result?.delivery).toEqual({ state: 'revoked' })
    } finally { sink.close() }
  })

  it('keeps started and delivered false for a steered queued wake stopped before dispatch after pruning', () => {
    const sink = world()
    try {
      const { wakeRunId, refKey } = wakeForSettledTask(sink)
      expect(exec(sink, 'run.queue_steer', 'steer-wake', {
        runId: wakeRunId, liveRunId: PARENT_RUN, messageId: 'wake-message', promptDigest: sha256Hex(Buffer.from('steer wake', 'utf8'))
      }, AT + 4).kind).toBe('accepted')
      expect(sink.getRun(wakeRunId)).toMatchObject({ lifecycle: 'queued', queueSteerState: 'pending' })
      expect(exec(sink, 'run.stop', 'stop-steered-wake', {
        runId: wakeRunId, reason: 'delegation_cancelled:task-1'
      }, AT + 5).kind).toBe('accepted')
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('cancelled')
      const turn = sink.handle.db
        .prepare('SELECT delivery FROM orch_p_turn WHERE run_id = ?')
        .get(wakeRunId) as { delivery: string } | undefined
      expect(turn?.delivery).toBe('unknown')

      pruneEvents(sink)
      const state = wakeRefState(sink, PARENT_RUN, refKey)
      expect(state).toMatchObject({ covered: true, wakeRunId })
      expect(state.started).not.toBe(true)
      expect(state.delivered).not.toBe(true)
      const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!)
      expect(snapshot.result?.delivery.state).toBe('pending')
    } finally { sink.close() }
  })
})

describe('two-level delegation work subtree and wake classification', () => {
  it('does not let the task session delegation wake block or get cancelled through the task', () => {
    const sink = world()
    try {
      nestedDelegation(sink)
      // C settles while T is still active: the result notification for T queues behind T.
      expect(effect(sink, 'task-c', 'settled', {}, AT + 4).kind).toBe('accepted')
      syncDelegationDeliveriesForRun(sink, 'task-c')
      const wakes = buildWakeRecords(sink, 'task-t')
      expect(wakes).toHaveLength(1)
      const wake = wakes[0]!
      expect(wake.lifecycle).toBe('queued')
      expect(wake.commandId).toBe('agent-wake:delegation:task-t:1')
      const childRef = resultRefKey('task-c', terminalEventForRun(sink, 'task-c')!.seq)
      expect(wake.refs).toEqual([childRef])

      expect(effect(sink, 'task-t', 'settled', {}, AT + 5).kind).toBe('accepted')

      // The delegation wake is a notification for T's session, not task work: T's own terminal
      // result is available and T is not reported active while the wake waits.
      const subtree = workSubtree(sink, 'task-t').map((row) => row.run_id)
      expect(subtree).toContain('task-t')
      expect(subtree).toContain('task-c')
      expect(subtree).not.toContain(wake.runId)
      const snapshot = inspectTask(sink, runRowById(sink, 'task-t')!)
      expect(snapshot.view.status).toBe('completed')
      expect(snapshot.view.activeRunIds).toEqual([])
      expect(snapshot.resultRunId).toBe('task-t')

      // Interrupting an already settled task must not cancel the wake with a reason keyed to T:
      // that would leave the child's ref uncovered and re-generate a second wake.
      const reply = interruptDelegationTask(sink, {
        caller: callerIdentity(), taskId: 'task-t', now: AT + 10
      })
      expect(reply).toMatchObject({ ok: true, outcome: { status: 'settled' } })
      expect(sink.getRun(wake.runId)?.lifecycle).toBe('queued')
      expect(sink.handle.db.prepare('SELECT cancel_reason FROM orch_p_run WHERE run_id = ?')
        .pluck().get(wake.runId)).toBeNull()
      expect(wakeRefState(sink, 'task-t', childRef)).toMatchObject({ covered: true, wakeRunId: wake.runId })

      syncDelegationDeliveriesForParent(sink, 'task-t', { now: AT + 11 })
      expect(buildWakeRecords(sink, 'task-t').map((record) => record.runId)).toEqual([wake.runId])
    } finally { sink.close() }
  })

  it('marks a queued delegation wake stop-requested through the active task stop cascade', () => {
    const sink = world()
    try {
      nestedDelegation(sink)
      expect(effect(sink, 'task-c', 'settled', {}, AT + 4).kind).toBe('accepted')
      syncDelegationDeliveriesForRun(sink, 'task-c')
      const wake = buildWakeRecords(sink, 'task-t')[0]!
      expect(wake.lifecycle).toBe('queued')
      const childRef = wake.refs[0]!

      const reply = interruptDelegationTask(sink, {
        caller: callerIdentity(), taskId: 'task-t', now: AT + 10
      })
      expect(reply).toMatchObject({ ok: true, outcome: { status: 'interrupt_requested' } })
      expect(sink.getRun('task-t')?.stopState).toBe('requested')
      expect(sink.getRun(wake.runId)?.stopState).toBe('requested')
      expect(recheckDelegationWakeBeforeDispatch(sink, wake.runId, AT + 11)).toMatchObject({
        ok: false, wake: true, reason: 'delegation_revoked'
      })
      expect(wakeRefState(sink, 'task-t', childRef)).toMatchObject({ covered: true, wakeRunId: wake.runId })
    } finally { sink.close() }
  })

  it('keeps tasks delegated from a wake turn in the subtree while the wake row itself stays excluded', () => {
    const sink = world()
    try {
      nestedDelegation(sink)
      expect(effect(sink, 'task-c', 'settled', {}, AT + 4).kind).toBe('accepted')
      syncDelegationDeliveriesForRun(sink, 'task-c')
      const wake = buildWakeRecords(sink, 'task-t')[0]!
      expect(effect(sink, 'task-t', 'settled', {}, AT + 5).kind).toBe('accepted')

      submitAgentRun(sink, {
        runId: 'task-wake-child', sessionKey: CHILD_SESSION, parentRunId: wake.runId,
        hop: 2, grantId: GRANT_CHILD, at: AT + 6
      })
      const subtree = workSubtree(sink, 'task-t').map((row) => row.run_id)
      expect(subtree).not.toContain(wake.runId)
      expect(subtree).toContain('task-wake-child')
      const active = inspectTask(sink, runRowById(sink, 'task-t')!)
      expect(active.view.status).toBe('waiting')
      expect(active.view.activeRunIds).toEqual(['task-wake-child'])

      expect(effect(sink, 'task-wake-child', 'settled', {}, AT + 7).kind).toBe('accepted')
      const settled = inspectTask(sink, runRowById(sink, 'task-t')!)
      expect(settled.view.status).toBe('completed')
      expect(settled.resultRunId).toBe('task-t')
    } finally { sink.close() }
  })

  it('keeps background continuation wakes as task work that blocks the result', () => {
    const sink = world()
    try {
      submitAgentRun(sink, {
        runId: 'task-1', sessionKey: TASK_SESSION, parentRunId: PARENT_RUN,
        hop: 1, grantId: GRANT_TASK, at: AT + 1
      })
      expect(effect(sink, 'task-1', 'settled', {}, AT + 2).kind).toBe('accepted')
      expect(wakeBackgroundSession(sink, {
        runId: 'task-1', taskIds: ['bg-1'], reason: 'continuation'
      }, undefined, AT + 3).status).toBe('recorded')
      const backgroundWake = sink.handle.db
        .prepare("SELECT run_id FROM orch_p_run WHERE intent_command_id LIKE 'agent-wake:background:%'")
        .pluck().get() as string
      expect(backgroundWake).toBeTruthy()

      expect(workSubtree(sink, 'task-1').map((row) => row.run_id)).toContain(backgroundWake)
      const waiting = inspectTask(sink, runRowById(sink, 'task-1')!)
      expect(waiting.view.status).toBe('waiting')
      expect(waiting.view.waitingFor).toBe('work')
      expect(waiting.view.activeRunIds).toEqual([backgroundWake])
      expect(waiting.result).toBeUndefined()

      expect(effect(sink, backgroundWake, 'admitted_and_dispatched', {}, AT + 4).kind).toBe('accepted')
      expect(effect(sink, backgroundWake, 'settled', {}, AT + 5).kind).toBe('accepted')
      const completed = inspectTask(sink, runRowById(sink, 'task-1')!)
      expect(completed.view.status).toBe('completed')
      expect(completed.resultRunId).toBe('task-1')
    } finally { sink.close() }
  })
})
