import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import type { AgentCallerIdentity } from '../shared/session-messaging'
import {
  buildWakeRecords,
  interruptDelegationTask,
  syncDelegationDeliveriesForParent
} from './session-delegation-delivery'
import { directTasks, inspectTask, messageRefKey, runRowById, workSubtree } from './session-delegation-model'
import { answerMessage } from './message-approval'

const AT = 1_700_000_000_000
const PEER = `peer:${'b'.repeat(64)}`
const CALLER_SESSION = 'sess-a'
const TARGET_SESSION = 'sess-b'
const CALLER_RUN = 'run-parent'
const GRANT_ID = 'grant:g1'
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

function systemExec(sink: EventSink, type: string, commandId: string, payload: Record<string, unknown>, at = AT) {
  return sink.execute({
    type,
    commandId,
    actor: 'system',
    scope: 'system',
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
    commandId: `effect:${runId}:${step}:${String(extra.questionId ?? '')}:${at}`,
    actor: 'effect:provider.run.start',
    scope: 'system',
    at,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
}

function caller(): AgentCallerIdentity {
  return {
    sessionKey: CALLER_SESSION,
    providerSessionKey: 'psess-a',
    runId: CALLER_RUN,
    hop: 0,
    grantId: GRANT_ID
  }
}

function openWorld(beforeCommitHook?: () => void): EventSink {
  const userData = mkdtempSync(join(tmpdir(), 'scry-delegation-stop-boundary-'))
  dirs.push(userData)
  return openWorldAt(userData, beforeCommitHook)
}

function openWorldAt(userData: string, beforeCommitHook?: () => void): EventSink {
  const sink = EventSink.open({
    userDataDir: userData,
    authorizedActors: [PEER],
    ...(beforeCommitHook ? { beforeCommitHook } : {})
  })
  expect(exec(sink, 'session.create', 'sess-a', { sessionKey: CALLER_SESSION, provider: 'claude', profile: null, cwd: '/w' }).kind).toBe('accepted')
  expect(exec(sink, 'session.create', 'sess-b', { sessionKey: TARGET_SESSION, provider: 'claude', profile: null, cwd: '/w' }).kind).toBe('accepted')
  expect(exec(sink, 'run.submit', 'submit-parent', {
    runId: CALLER_RUN,
    sessionKey: CALLER_SESSION,
    provider: 'claude',
    profile: null,
    cwd: '/w',
    claimMode: 'immediate',
    dispatchImmediately: true,
    permissionMode: 'auto_accept_edits'
  }).kind).toBe('accepted')
  expect(exec(sink, 'session_message.grant', 'g1', {
    grantId: GRANT_ID,
    callerSessionKey: CALLER_SESSION,
    targetSessionKey: TARGET_SESSION
  }).kind).toBe('accepted')
  return sink
}

function world(): EventSink {
  return openWorld()
}

interface CommitFault {
  sink: EventSink
  failOnce(predicate: (command: { type: string; commandId: string }) => boolean): void
  clearFailure(): void
}

/**
 * Opens a real orchestration sink whose commit hook can roll back one matching command. The sink's
 * own rollback path writes the sticky rejected receipt, so retries face the real duplicate receipt.
 */
function faultWorld(): CommitFault {
  let armed = false
  let failing = false
  let predicate: ((command: { type: string; commandId: string }) => boolean) | undefined
  const sink = openWorld(() => {
    if (failing) throw new Error('simulated delegation commit rollback')
  })
  const originalExecute = sink.execute.bind(sink)
  sink.execute = ((command, extras) => {
    if (armed && predicate?.(command)) {
      armed = false
      failing = true
      try {
        return originalExecute(command, extras)
      } finally {
        failing = false
      }
    }
    return originalExecute(command, extras)
  }) as EventSink['execute']
  return {
    sink,
    failOnce(next) {
      predicate = next
      armed = true
    },
    clearFailure() {
      armed = false
      predicate = undefined
    }
  }
}

function addSession(sink: EventSink, sessionKey: string, at: number): void {
  expect(exec(sink, 'session.create', sessionKey, {
    sessionKey, provider: 'claude', profile: null, cwd: '/w'
  }, at).kind).toBe('accepted')
}

function grantBetween(sink: EventSink, grantId: string, from: string, to: string, at: number): void {
  addSession(sink, to, at)
  expect(exec(sink, 'session_message.grant', grantId.replace(/^grant:/, ''), {
    grantId, callerSessionKey: from, targetSessionKey: to
  }, at + 1).kind).toBe('accepted')
}

interface AgentRunInput {
  runId: string
  sessionKey: string
  parentRunId: string
  parentSessionKey: string
  parentHop: number
  grantId: string
  commandId?: string
  providerSessionKey?: string
  queued?: boolean
  at?: number
  permissionMode?: string
}

function submitAgentRun(sink: EventSink, input: AgentRunInput): void {
  const at = input.at ?? AT
  const permissionMode = input.permissionMode ?? 'auto_accept_edits'
  const providerSessionKey = input.providerSessionKey ?? `psess-${input.parentSessionKey.replace(/^sess-/, '')}`
  const payload = {
    runId: input.runId,
    sessionKey: input.sessionKey,
    provider: 'claude',
    profile: null,
    cwd: '/w',
    promptPreview: `task ${input.runId}`,
    claimMode: input.queued ? 'queued' : 'immediate',
    dispatchImmediately: input.queued !== true,
    origin: 'agent',
    parentRunId: input.parentRunId,
    permissionMode,
    hop: input.parentHop + 1,
    grantId: input.grantId,
    workspaceKey: WORKSPACE
  }
  expect(sink.execute({
    type: 'run.submit',
    commandId: input.commandId ?? `task:${input.runId}`,
    actor: `agent:${providerSessionKey}`,
    scope: 'system',
    at,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload)),
    agent: {
      sessionKey: input.parentSessionKey,
      providerSessionKey,
      runId: input.parentRunId,
      hop: input.parentHop,
      grantId: input.grantId,
      permissionMode,
      workspaceKey: WORKSPACE
    }
  } as never).kind).toBe('accepted')
}

function stopRequestedEvents(sink: EventSink, runId: string) {
  return sink.listEvents().filter((event) => event.runId === runId && event.type === 'run.stop_requested')
}

function submitTask(sink: EventSink, runId: string, opts: { queued?: boolean; at?: number } = {}): void {
  submitAgentRun(sink, {
    runId, sessionKey: TARGET_SESSION, parentRunId: CALLER_RUN,
    parentSessionKey: CALLER_SESSION, parentHop: 0, grantId: GRANT_ID,
    ...(opts.queued ? { queued: true } : {}),
    ...(opts.at !== undefined ? { at: opts.at } : {})
  })
}

function requestMessageApproval(
  sink: EventSink,
  runId: string,
  at = AT + 1,
  opts: { caller?: string; target?: string; requestId?: string; providerKey?: string } = {}
): void {
  const caller = opts.caller ?? TARGET_SESSION
  const target = opts.target ?? 'sess-c'
  const requestId = opts.requestId ?? 'req-1'
  const providerKey = opts.providerKey ?? 'psess-b'
  expect(systemExec(sink, 'session_message.approval', `approval:${requestId}`, {
    action: 'request',
    caller,
    target,
    requestId,
    runId,
    providerKey,
    clientId: `client-${requestId}`,
    expiresAt: at + 60_000,
    message: 'hello',
    mode: 'queue'
  }, at).kind).toBe('accepted')
}

function submitUserRun(sink: EventSink, runId: string, opts: { queued?: boolean; at?: number; sessionKey?: string; commandId?: string } = {}) {
  return exec(sink, 'run.submit', opts.commandId ?? `user:${runId}`, {
    runId,
    sessionKey: opts.sessionKey ?? TARGET_SESSION,
    provider: 'claude',
    profile: null,
    cwd: '/w',
    promptPreview: `user ${runId}`,
    claimMode: opts.queued ? 'queued' : 'immediate',
    dispatchImmediately: false,
    origin: 'local'
  }, opts.at ?? AT)
}

describe('delegation stop boundary', () => {
  it('stops active work-subtree runs and their descendants without stopping session-message runs', () => {
    const sink = world()
    try {
      submitTask(sink, 'task-1')
      grantBetween(sink, 'grant:g2', TARGET_SESSION, 'sess-c', AT + 1)
      submitAgentRun(sink, {
        runId: 'msg-run', sessionKey: 'sess-c', parentRunId: 'task-1',
        parentSessionKey: TARGET_SESSION, parentHop: 1, grantId: 'grant:g2',
        commandId: 'session-message:sess-b:req-1', at: AT + 2
      })
      grantBetween(sink, 'grant:g3', 'sess-c', 'sess-d', AT + 3)
      submitAgentRun(sink, {
        runId: 'msg-child', sessionKey: 'sess-d', parentRunId: 'msg-run',
        parentSessionKey: 'sess-c', parentHop: 2, grantId: 'grant:g3', at: AT + 5
      })
      grantBetween(sink, 'grant:g4', TARGET_SESSION, 'sess-e', AT + 6)
      submitAgentRun(sink, {
        runId: 'work-child', sessionKey: 'sess-e', parentRunId: 'task-1',
        parentSessionKey: TARGET_SESSION, parentHop: 1, grantId: 'grant:g4', at: AT + 8
      })
      grantBetween(sink, 'grant:g5', 'sess-e', 'sess-f', AT + 9)
      submitAgentRun(sink, {
        runId: 'work-grandchild', sessionKey: 'sess-f', parentRunId: 'work-child',
        parentSessionKey: 'sess-e', parentHop: 2, grantId: 'grant:g5', at: AT + 11
      })

      const reply = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 20
      })
      expect(reply.ok).toBe(true)
      if (!reply.ok) throw new Error(reply.message)
      expect(reply.outcome.status).toBe('interrupt_requested')
      expect(sink.getRun('task-1')?.stopState).toBe('requested')
      expect(sink.getRun('work-child')?.stopState).toBe('requested')
      expect(sink.getRun('work-grandchild')?.stopState).toBe('requested')
      expect(stopRequestedEvents(sink, 'work-child')[0]?.payload).toMatchObject({ cascadeRoot: 'task-1' })
      expect(stopRequestedEvents(sink, 'work-grandchild')[0]?.payload).toMatchObject({ cascadeRoot: 'task-1' })

      expect(sink.getRun('msg-run')).toMatchObject({ lifecycle: 'dispatched', stopState: null })
      expect(sink.getRun('msg-child')).toMatchObject({ lifecycle: 'dispatched', stopState: null })
      expect(stopRequestedEvents(sink, 'msg-run')).toEqual([])
      expect(stopRequestedEvents(sink, 'msg-child')).toEqual([])
    } finally {
      sink.close()
    }
  })

  it('keeps ordinary run.stop cascading into session-message children', () => {
    const sink = world()
    try {
      submitTask(sink, 'task-1')
      grantBetween(sink, 'grant:g2', TARGET_SESSION, 'sess-c', AT + 1)
      submitAgentRun(sink, {
        runId: 'msg-run', sessionKey: 'sess-c', parentRunId: 'task-1',
        parentSessionKey: TARGET_SESSION, parentHop: 1, grantId: 'grant:g2',
        commandId: 'session-message:sess-b:req-1', at: AT + 2
      })

      expect(exec(sink, 'run.stop', 'user-stop-task-1', { runId: 'task-1' }, AT + 10).kind).toBe('accepted')
      expect(sink.getRun('task-1')?.stopState).toBe('requested')
      expect(sink.getRun('msg-run')?.stopState).toBe('requested')
      expect(stopRequestedEvents(sink, 'msg-run')).toHaveLength(1)
    } finally {
      sink.close()
    }
  })

  it('keeps an active task blocked by its own open interaction and pending message approval', () => {
    const sink = world()
    try {
      submitTask(sink, 'task-1')
      addSession(sink, 'sess-c', AT + 1)
      requestMessageApproval(sink, 'task-1', AT + 2)
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q-1', questionKind: 'question' }, AT + 3).kind).toBe('accepted')

      const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!, { now: AT + 4 })
      expect(snapshot.view.status).toBe('blocked')
      expect(snapshot.blockers.map((blocker) => blocker.kind)).toEqual(['question', 'message_approval'])
    } finally {
      sink.close()
    }
  })

  it('ignores open interactions and stale message approvals on a terminal task and exposes its result', () => {
    const sink = world()
    try {
      submitTask(sink, 'task-1')
      addSession(sink, 'sess-c', AT + 1)
      requestMessageApproval(sink, 'task-1', AT + 2)
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q-1', questionKind: 'question' }, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 4).kind).toBe('accepted')

      const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!, { now: AT + 5 })
      expect(snapshot.view.status).toBe('completed')
      expect(snapshot.view.blocker).toBeUndefined()
      expect(snapshot.blockers).toEqual([])
      expect(snapshot.result?.outcome).toBe('completed')

      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 6 })
      const wakes = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(wakes).toHaveLength(1)
      expect(wakes[0]!.refs).toContain(snapshot.resultKey)
      expect(wakes[0]!.refs.some((key) => key.startsWith('question:') || key.startsWith('message:'))).toBe(false)
    } finally {
      sink.close()
    }
  })

  it('ignores an open interaction on a terminal child run while the task root is still active', () => {
    const sink = world()
    try {
      submitTask(sink, 'task-1')
      grantBetween(sink, 'grant:g2', TARGET_SESSION, 'sess-c', AT + 1)
      submitAgentRun(sink, {
        runId: 'task-child', sessionKey: 'sess-c', parentRunId: 'task-1',
        parentSessionKey: TARGET_SESSION, parentHop: 1, grantId: 'grant:g2', at: AT + 2
      })
      expect(effect(sink, 'task-child', 'question_opened', { questionId: 'q-child', questionKind: 'question' }, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-child', 'settled', {}, AT + 4).kind).toBe('accepted')

      const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!, { now: AT + 5 })
      expect(snapshot.view.status).toBe('waiting')
      expect(snapshot.view.activeRunIds).toEqual(['task-1'])
      expect(snapshot.blockers).toEqual([])
    } finally {
      sink.close()
    }
  })

  it('stops a live descendant when its ancestor is already stopping without a cascade', () => {
    const sink = world()
    try {
      submitTask(sink, 'task-1')
      grantBetween(sink, 'grant:g2', TARGET_SESSION, 'sess-c', AT + 1)
      submitAgentRun(sink, {
        runId: 'work-child', sessionKey: 'sess-c', parentRunId: 'task-1',
        parentSessionKey: TARGET_SESSION, parentHop: 1, grantId: 'grant:g2', at: AT + 3
      })
      grantBetween(sink, 'grant:g3', 'sess-c', 'sess-d', AT + 4)
      submitAgentRun(sink, {
        runId: 'msg-run', sessionKey: 'sess-d', parentRunId: 'work-child',
        parentSessionKey: 'sess-c', parentHop: 2, grantId: 'grant:g3',
        commandId: 'session-message:sess-c:req-1', at: AT + 6
      })
      grantBetween(sink, 'grant:g4', 'sess-c', 'sess-e', AT + 7)
      submitAgentRun(sink, {
        runId: 'work-grandchild', sessionKey: 'sess-e', parentRunId: 'work-child',
        parentSessionKey: 'sess-c', parentHop: 2, grantId: 'grant:g4', at: AT + 9
      })
      // A member-only stop requests task-1 without cascading into its children.
      expect(exec(sink, 'run.stop', 'member-stop-task-1', { runId: 'task-1', scope: 'collaboration_member' }, AT + 10).kind).toBe('accepted')
      expect(sink.getRun('task-1')?.stopState).toBe('requested')
      expect(sink.getRun('work-child')).toMatchObject({ lifecycle: 'dispatched', stopState: null })

      const first = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 12
      })
      expect(first.ok).toBe(true)
      if (!first.ok) throw new Error(first.message)
      expect(sink.getRun('work-child')?.stopState).toBe('requested')
      const stopped = stopRequestedEvents(sink, 'work-child')
      expect(stopped).toHaveLength(1)
      expect(stopped[0]?.payload).toMatchObject({ runId: 'work-child', reason: 'delegation_cancelled:task-1' })
      expect(sink.getRun('work-grandchild')?.stopState).toBe('requested')
      expect(stopRequestedEvents(sink, 'work-grandchild')[0]?.payload).toMatchObject({ cascadeRoot: 'work-child' })
      expect(sink.getRun('msg-run')).toMatchObject({ lifecycle: 'dispatched', stopState: null })
      expect(stopRequestedEvents(sink, 'msg-run')).toEqual([])

      const retry = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 13
      })
      expect(retry.ok).toBe(true)
      expect(stopRequestedEvents(sink, 'work-child')).toHaveLength(1)
      expect(stopRequestedEvents(sink, 'work-grandchild')).toHaveLength(1)
    } finally {
      sink.close()
    }
  })

  it('releases its own queue hold when an interrupt is retried after the release fails', () => {
    const sink = world()
    try {
      submitTask(sink, 'task-1')
      expect(submitUserRun(sink, 'run-user', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      const originalExecute = sink.execute.bind(sink)
      let releaseAttempts = 0
      sink.execute = ((command, extras) => {
        if (command.type === 'run.release_queue') {
          releaseAttempts += 1
          return { kind: 'rejected', reason: 'injected_refusal', sticky: false } as never
        }
        return originalExecute(command, extras)
      }) as EventSink['execute']

      const first = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 10
      })
      sink.execute = originalExecute as EventSink['execute']
      expect(first).toMatchObject({ ok: false, code: 'invalid_request' })
      expect(releaseAttempts).toBe(1)
      expect(sink.getRun('task-1')?.stopState).toBe('requested')
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true })

      const retry = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 20
      })
      expect(retry.ok).toBe(true)
      if (!retry.ok) throw new Error(retry.message)
      expect(retry.outcome.status).toBe('interrupt_requested')
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued' })
      expect(sink.getRun('run-user')?.queueHeld).not.toBe(true)
    } finally {
      sink.close()
    }
  })

  it('keeps a later user stop hold when retrying a partial delegation cancel', () => {
    const sink = world()
    try {
      submitTask(sink, 'task-1')
      expect(submitUserRun(sink, 'run-user', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      const originalExecute = sink.execute.bind(sink)
      sink.execute = ((command, extras) => {
        if (command.type === 'run.release_queue') {
          return { kind: 'rejected', reason: 'injected_refusal', sticky: false } as never
        }
        return originalExecute(command, extras)
      }) as EventSink['execute']
      const first = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 10
      })
      sink.execute = originalExecute as EventSink['execute']
      expect(first).toMatchObject({ ok: false, code: 'invalid_request' })
      expect(sink.getRun('run-user')?.queueHeld).toBe(true)
      // The user stops the already-requested task again; this hold now belongs to that user stop.
      expect(exec(sink, 'run.stop', 'user-restop-task-1', { runId: 'task-1' }, AT + 15).kind).toBe('accepted')
      expect(sink.getRun('run-user')?.queueHeld).toBe(true)

      const retry = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 20
      })
      expect(retry.ok).toBe(true)
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true })
    } finally {
      sink.close()
    }
  })

  it('releases a descendant-session queue hold when an interrupt is retried after the release fails', () => {
    const sink = world()
    try {
      submitTask(sink, 'task-1')
      grantBetween(sink, 'grant:g2', TARGET_SESSION, 'sess-c', AT + 1)
      submitAgentRun(sink, {
        runId: 'task-nested', sessionKey: 'sess-c', parentRunId: 'task-1',
        parentSessionKey: TARGET_SESSION, parentHop: 1, grantId: 'grant:g2', at: AT + 3
      })
      expect(effect(sink, 'task-1', 'settled', {}, AT + 4).kind).toBe('accepted')
      expect(submitUserRun(sink, 'run-user-c', { queued: true, sessionKey: 'sess-c', at: AT + 5 }).kind).toBe('accepted')
      const originalExecute = sink.execute.bind(sink)
      sink.execute = ((command, extras) => {
        if (command.type === 'run.release_queue') {
          return { kind: 'rejected', reason: 'injected_refusal', sticky: false } as never
        }
        return originalExecute(command, extras)
      }) as EventSink['execute']

      const first = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 10
      })
      sink.execute = originalExecute as EventSink['execute']
      expect(first).toMatchObject({ ok: false, code: 'invalid_request' })
      expect(sink.getRun('task-nested')?.stopState).toBe('requested')
      expect(sink.getRun('run-user-c')).toMatchObject({ lifecycle: 'queued', queueHeld: true })

      const retry = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 20
      })
      expect(retry.ok).toBe(true)
      expect(sink.getRun('run-user-c')).toMatchObject({ lifecycle: 'queued' })
      expect(sink.getRun('run-user-c')?.queueHeld).not.toBe(true)
    } finally {
      sink.close()
    }
  })

  it('surfaces a pending message approval on a cross-session child run without granting approval', () => {
    const sink = world()
    try {
      submitTask(sink, 'task-1')
      grantBetween(sink, 'grant:g2', TARGET_SESSION, 'sess-c', AT + 1)
      submitAgentRun(sink, {
        runId: 'task-child', sessionKey: 'sess-c', parentRunId: 'task-1',
        parentSessionKey: TARGET_SESSION, parentHop: 1, grantId: 'grant:g2', at: AT + 3
      })
      addSession(sink, 'sess-d', AT + 4)
      requestMessageApproval(sink, 'task-child', AT + 6, {
        caller: 'sess-c', target: 'sess-d', requestId: 'req-child', providerKey: 'psess-c'
      })

      const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!, { now: AT + 7 })
      expect(snapshot.view.status).toBe('blocked')
      expect(snapshot.view.waitingFor).toBe('none')
      expect(snapshot.view.blocker).toMatchObject({
        kind: 'message_approval', requestId: 'req-child', canAnswer: false
      })
      expect(snapshot.blockers.map((blocker) => blocker.kind)).toEqual(['message_approval'])

      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 8 })
      const wakes = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(wakes.flatMap((record) => record.refs)).toContain(messageRefKey('task-1', 'req-child'))

      expect(answerMessage({ sink, prepareTrustGate: () => {} }, {
        callerSessionKey: TARGET_SESSION, targetSessionKey: 'sess-d', requestId: 'req-child', choice: 'once'
      }, AT + 9)).toMatchObject({ granted: false, reason: 'invalid_request' })
      expect(answerMessage({ sink, prepareTrustGate: () => {} }, {
        callerSessionKey: CALLER_SESSION, targetSessionKey: 'sess-d', requestId: 'req-child', choice: 'once'
      }, AT + 9)).toMatchObject({ granted: false, reason: 'invalid_request' })
      expect(sink.handle.db.prepare(
        'SELECT 1 FROM orch_p_session_message_grant WHERE caller_session_key=? AND target_session_key=?'
      ).get('sess-c', 'sess-d')).toBeUndefined()
      expect(sink.handle.db.prepare('SELECT 1 FROM orch_p_run WHERE session_key=?').get('sess-d')).toBeUndefined()
      expect(sink.listEvents().filter((event) =>
        event.type === 'session_message.grant_recorded' && event.payload?.targetSessionKey === 'sess-d')).toEqual([])

      const expired = inspectTask(sink, runRowById(sink, 'task-1')!, { now: AT + 70_000 })
      expect(expired.view.status).toBe('waiting')
      expect(expired.blockers).toEqual([])
    } finally {
      sink.close()
    }
  })

  it('retries the live stop of an already-requested run without recording a second stop request', () => {
    const sink = world()
    try {
      submitTask(sink, 'task-1')
      const stops: string[] = []
      const first = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: (runId) => {
          stops.push(runId)
          return false
        },
        now: AT + 10
      })
      expect(first.ok).toBe(true)
      expect(sink.getRun('task-1')?.stopState).toBe('requested')
      expect(stops).toEqual(['task-1'])
      expect(stopRequestedEvents(sink, 'task-1')).toHaveLength(1)

      // The first live abort failed; the retry must drive the live stop again while the recorded
      // stop request stays a single ledger command.
      stops.length = 0
      const retry = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: (runId) => {
          stops.push(runId)
          return true
        },
        now: AT + 20
      })
      expect(retry.ok).toBe(true)
      if (!retry.ok) throw new Error(retry.message)
      expect(retry.outcome.status).toBe('interrupt_requested')
      expect(stops).toEqual(['task-1'])
      expect(stopRequestedEvents(sink, 'task-1')).toHaveLength(1)
    } finally {
      sink.close()
    }
  })

  it('retries live stops for requested descendants too without touching session-message runs', () => {
    const sink = world()
    try {
      submitTask(sink, 'task-1')
      grantBetween(sink, 'grant:g2', TARGET_SESSION, 'sess-c', AT + 1)
      submitAgentRun(sink, {
        runId: 'work-child', sessionKey: 'sess-c', parentRunId: 'task-1',
        parentSessionKey: TARGET_SESSION, parentHop: 1, grantId: 'grant:g2', at: AT + 3
      })
      grantBetween(sink, 'grant:g3', 'sess-c', 'sess-d', AT + 4)
      submitAgentRun(sink, {
        runId: 'msg-run', sessionKey: 'sess-d', parentRunId: 'work-child',
        parentSessionKey: 'sess-c', parentHop: 2, grantId: 'grant:g3',
        commandId: 'session-message:sess-c:req-1', at: AT + 6
      })
      const stops: string[] = []
      const first = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: (runId) => {
          stops.push(runId)
          return false
        },
        now: AT + 10
      })
      expect(first.ok).toBe(true)
      // The first pass stops only the live root; the cascade records the child's stop request.
      expect(stops).toEqual(['task-1'])
      expect(sink.getRun('work-child')?.stopState).toBe('requested')
      expect(stopRequestedEvents(sink, 'work-child')).toHaveLength(1)

      stops.length = 0
      const retry = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: (runId) => {
          stops.push(runId)
          return true
        },
        now: AT + 20
      })
      expect(retry.ok).toBe(true)
      expect(stops).toEqual(['task-1', 'work-child'])
      expect(stopRequestedEvents(sink, 'work-child')).toHaveLength(1)
      expect(sink.getRun('msg-run')).toMatchObject({ lifecycle: 'dispatched', stopState: null })
      expect(stopRequestedEvents(sink, 'msg-run')).toEqual([])
    } finally {
      sink.close()
    }
  })

  it('fails when a queued work-subtree stop is rejected while an active stop still advances', () => {
    const { sink, failOnce, clearFailure } = faultWorld()
    try {
      submitTask(sink, 'task-1')
      grantBetween(sink, 'grant:g2', TARGET_SESSION, 'sess-c', AT + 1)
      expect(submitUserRun(sink, 'run-holder-c', { sessionKey: 'sess-c', at: AT + 2 }).kind).toBe('accepted')
      submitAgentRun(sink, {
        runId: 'task-q', sessionKey: 'sess-c', parentRunId: 'task-1',
        parentSessionKey: TARGET_SESSION, parentHop: 1, grantId: 'grant:g2', queued: true, at: AT + 3
      })
      expect(sink.getRun('task-q')?.lifecycle).toBe('queued')
      failOnce((command) =>
        command.type === 'run.stop' && command.commandId === 'delegation-task-cancel:task-q')
      const first = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 10
      })
      clearFailure()
      expect(first).toMatchObject({ ok: false, code: 'invalid_request' })
      expect(sink.getRun('task-1')?.stopState).toBe('requested')
      expect(sink.getRun('task-q')?.lifecycle).toBe('queued')
      expect(sink.getReceipt('delegation-task-cancel:task-q', 'system')).toMatchObject({ status: 'rejected' })

      const retry = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 20
      })
      expect(retry.ok).toBe(true)
      expect(sink.getRun('task-q')?.lifecycle).toBe('cancelled')
    } finally {
      sink.close()
    }
  })

  it('retries a queued task stop after its commit rolled back with a sticky rejection', () => {
    const { sink, failOnce, clearFailure } = faultWorld()
    try {
      submitTask(sink, 'task-1')
      submitTask(sink, 'task-queued', { queued: true, at: AT + 1 })
      expect(sink.getRun('task-queued')?.lifecycle).toBe('queued')
      failOnce((command) =>
        command.type === 'run.stop' && command.commandId === 'delegation-task-cancel:task-queued')
      const first = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-queued',
        requestRunStop: () => true,
        now: AT + 10
      })
      clearFailure()
      expect(first.ok).toBe(false)
      expect(sink.getRun('task-queued')?.lifecycle).toBe('queued')
      expect(sink.getReceipt('delegation-task-cancel:task-queued', 'system')).toMatchObject({ status: 'rejected' })

      const retry = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-queued',
        requestRunStop: () => true,
        now: AT + 20
      })
      expect(retry.ok).toBe(true)
      if (!retry.ok) throw new Error(retry.message)
      expect(retry.outcome.status).toBe('cancelled')
      expect(retry.outcome.cancelledRunIds).toContain('task-queued')
      expect(sink.getRun('task-queued')?.lifecycle).toBe('cancelled')
      expect(sink.getRun('task-1')).toMatchObject({ lifecycle: 'dispatched', stopState: null })
    } finally {
      sink.close()
    }
  })

  it('retries a descendant system stop after its commit rolled back with a sticky rejection', () => {
    const { sink, failOnce, clearFailure } = faultWorld()
    try {
      submitTask(sink, 'task-1')
      grantBetween(sink, 'grant:g2', TARGET_SESSION, 'sess-c', AT + 1)
      submitAgentRun(sink, {
        runId: 'task-child', sessionKey: 'sess-c', parentRunId: 'task-1',
        parentSessionKey: TARGET_SESSION, parentHop: 1, grantId: 'grant:g2', at: AT + 3
      })
      // A member-only stop requests task-1 without cascading into its child, so the child is
      // stopped by this task cancel's system command rather than by the ancestor cascade.
      expect(exec(sink, 'run.stop', 'member-stop-task-1', { runId: 'task-1', scope: 'collaboration_member' }, AT + 5).kind).toBe('accepted')
      expect(sink.getRun('task-child')).toMatchObject({ lifecycle: 'dispatched', stopState: null })
      failOnce((command) =>
        command.type === 'run.stop' && command.commandId === 'delegation-task-cancel:task-child')
      const first = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 10
      })
      clearFailure()
      expect(first).toMatchObject({ ok: false, code: 'invalid_request' })
      expect(sink.getRun('task-1')?.stopState).toBe('requested')
      expect(sink.getRun('task-child')).toMatchObject({ lifecycle: 'dispatched', stopState: null })
      expect(sink.getReceipt('delegation-task-cancel:task-child', 'system')).toMatchObject({ status: 'rejected' })

      const retry = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 20
      })
      expect(retry.ok).toBe(true)
      expect(sink.getRun('task-child')?.stopState).toBe('requested')
      expect(stopRequestedEvents(sink, 'task-child')).toHaveLength(1)
    } finally {
      sink.close()
    }
  })

  it('retries a same-session active task stop after its commit rolled back with a sticky rejection', () => {
    const { sink, failOnce, clearFailure } = faultWorld()
    try {
      submitTask(sink, 'task-1')
      failOnce((command) => command.type === 'run.stop')
      const first = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 10
      })
      clearFailure()
      expect(first).toMatchObject({ ok: false, code: 'invalid_request' })
      expect(sink.getRun('task-1')).toMatchObject({ lifecycle: 'dispatched', stopState: null })

      const retry = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 20
      })
      expect(retry.ok).toBe(true)
      if (!retry.ok) throw new Error(retry.message)
      expect(retry.outcome.status).toBe('interrupt_requested')
      expect(sink.getRun('task-1')?.stopState).toBe('requested')
      expect(stopRequestedEvents(sink, 'task-1')).toHaveLength(1)
      expect(sink.getReceipt('delegation-task-cancel:task-1', 'agent:psess-a')).toMatchObject({ status: 'rejected' })
      expect(sink.getReceipt('delegation-task-cancel:task-1:1', 'agent:psess-a')).toMatchObject({ status: 'accepted' })
    } finally {
      sink.close()
    }
  })

  it('releases its own fresh hold over an orphaned task hold while another task retries', () => {
    const sink = world()
    try {
      grantBetween(sink, 'grant:g2', TARGET_SESSION, 'sess-c', AT + 1)
      expect(exec(sink, 'session_message.grant', 'g3', {
        grantId: 'grant:g3', callerSessionKey: CALLER_SESSION, targetSessionKey: 'sess-c'
      }, AT + 3).kind).toBe('accepted')
      submitTask(sink, 'task-1', { at: AT + 4 })
      submitAgentRun(sink, {
        runId: 'task-2', sessionKey: 'sess-c', parentRunId: CALLER_RUN,
        parentSessionKey: CALLER_SESSION, parentHop: 0, grantId: 'grant:g3', at: AT + 5
      })
      submitAgentRun(sink, {
        runId: 'work-child', sessionKey: 'sess-c', parentRunId: 'task-1',
        parentSessionKey: TARGET_SESSION, parentHop: 1, grantId: 'grant:g2', queued: true, at: AT + 6
      })
      expect(submitUserRun(sink, 'run-user', { queued: true, sessionKey: 'sess-c', at: AT + 7 }).kind).toBe('accepted')
      const originalExecute = sink.execute.bind(sink)
      sink.execute = ((command, extras) => {
        if (command.type === 'run.release_queue' && (command.payload as { runId?: string }).runId === 'run-user') {
          return { kind: 'rejected', reason: 'injected_refusal', sticky: false } as never
        }
        return originalExecute(command, extras)
      }) as EventSink['execute']
      const hold = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-2',
        requestRunStop: () => true,
        now: AT + 10
      })
      sink.execute = originalExecute as EventSink['execute']
      expect(hold).toMatchObject({ ok: false, code: 'invalid_request' })
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true })
      expect(sink.getRun('work-child')?.lifecycle).toBe('queued')
      expect(effect(sink, 'task-2', 'cancelled', {}, AT + 11).kind).toBe('accepted')
      expect(effect(sink, 'work-child', 'dispatched', {}, AT + 12).kind).toBe('accepted')
      expect(sink.getRun('work-child')?.lifecycle).toBe('dispatched')

      expect(exec(sink, 'run.stop', 'member-stop-task-1', { runId: 'task-1', scope: 'collaboration_member' }, AT + 13).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'cancelled', {}, AT + 14).kind).toBe('accepted')
      expect(sink.getRun('task-1')?.lifecycle).toBe('cancelled')
      expect(sink.getRun('work-child')).toMatchObject({ lifecycle: 'dispatched', stopState: null })

      const descendantHold = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 20
      })
      expect(descendantHold.ok).toBe(true)
      expect(sink.getRun('work-child')?.stopState).toBe('requested')
      const stopped = stopRequestedEvents(sink, 'work-child')
      expect(stopped).toHaveLength(1)
      expect(stopped[0]?.payload).toMatchObject({ runId: 'work-child', reason: 'delegation_cancelled:task-1' })
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued' })
      expect(sink.getRun('run-user')?.queueHeld).not.toBe(true)

      const retry = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-2',
        requestRunStop: () => true,
        now: AT + 30
      })
      expect(retry.ok).toBe(true)
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued' })
      expect(sink.getRun('run-user')?.queueHeld).not.toBe(true)
      expect(sink.getRun('work-child')?.stopState).toBe('requested')

      expect(effect(sink, 'work-child', 'cancelled', {}, AT + 31).kind).toBe('accepted')
      const afterDescendantTerminal = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-2',
        requestRunStop: () => true,
        now: AT + 40
      })
      expect(afterDescendantTerminal.ok).toBe(true)
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued' })
      expect(sink.getRun('run-user')?.queueHeld).not.toBe(true)
    } finally {
      sink.close()
    }
  })

  it('releases its fresh queue hold over another task hold that went terminal', () => {
    const sink = world()
    try {
      submitTask(sink, 'task-1')
      submitTask(sink, 'task-2', { queued: true, at: AT + 1 })
      expect(submitUserRun(sink, 'run-user', { queued: true, at: AT + 2 }).kind).toBe('accepted')
      const originalExecute = sink.execute.bind(sink)
      sink.execute = ((command, extras) => {
        if (command.type === 'run.release_queue' && (command.payload as { runId?: string }).runId === 'run-user') {
          return { kind: 'rejected', reason: 'injected_refusal', sticky: false } as never
        }
        return originalExecute(command, extras)
      }) as EventSink['execute']
      const first = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 10
      })
      sink.execute = originalExecute as EventSink['execute']
      expect(first).toMatchObject({ ok: false, code: 'invalid_request' })
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true })
      expect(sink.getRun('task-2')?.queueHeld).not.toBe(true)

      expect(effect(sink, 'task-1', 'cancelled', {}, AT + 11).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 12).kind).toBe('accepted')
      expect(sink.getRun('task-2')?.lifecycle).toBe('dispatched')

      const other = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-2',
        requestRunStop: () => true,
        now: AT + 20
      })
      expect(other.ok).toBe(true)
      expect(sink.getRun('task-2')?.stopState).toBe('requested')
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued' })
      expect(sink.getRun('run-user')?.queueHeld).not.toBe(true)

      const retry = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 30
      })
      expect(retry.ok).toBe(true)
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued' })
      expect(sink.getRun('run-user')?.queueHeld).not.toBe(true)
      expect(sink.getRun('task-2')?.stopState).toBe('requested')

      expect(effect(sink, 'task-2', 'cancelled', {}, AT + 31).kind).toBe('accepted')
      const afterOtherTerminal = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 40
      })
      expect(afterOtherTerminal.ok).toBe(true)
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued' })
      expect(sink.getRun('run-user')?.queueHeld).not.toBe(true)
    } finally {
      sink.close()
    }
  })

  it('recovers its own queue hold when its stop re-holds an entry over an inactive task hold', () => {
    const sink = world()
    try {
      submitTask(sink, 'task-1')
      expect(submitUserRun(sink, 'run-user', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      const originalExecute = sink.execute.bind(sink)
      sink.execute = ((command, extras) => {
        if (command.type === 'run.release_queue' && (command.payload as { runId?: string }).runId === 'run-user') {
          return { kind: 'rejected', reason: 'injected_refusal', sticky: false } as never
        }
        return originalExecute(command, extras)
      }) as EventSink['execute']
      const first = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 10
      })
      sink.execute = originalExecute as EventSink['execute']
      expect(first).toMatchObject({ ok: false, code: 'invalid_request' })
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true })
      expect(effect(sink, 'task-1', 'cancelled', {}, AT + 11).kind).toBe('accepted')
      expect(sink.getRun('task-1')?.lifecycle).toBe('cancelled')

      submitTask(sink, 'task-2', { queued: true, at: AT + 12 })
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 13).kind).toBe('accepted')
      expect(sink.getRun('task-2')?.lifecycle).toBe('dispatched')
      const other = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-2',
        requestRunStop: () => true,
        now: AT + 20
      })
      expect(other.ok).toBe(true)
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued' })
      expect(sink.getRun('run-user')?.queueHeld).not.toBe(true)

      const retry = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-2',
        requestRunStop: () => true,
        now: AT + 30
      })
      expect(retry.ok).toBe(true)
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued' })
      expect(sink.getRun('run-user')?.queueHeld).not.toBe(true)
    } finally {
      sink.close()
    }
  })

  function prepareOverlappingDelegationHolds(sink: EventSink): void {
    grantBetween(sink, 'grant:g4', CALLER_SESSION, 'sess-d', AT + 1)
    grantBetween(sink, 'grant:g2', TARGET_SESSION, 'sess-c', AT + 4)
    expect(exec(sink, 'session_message.grant', 'g5', {
      grantId: 'grant:g5', callerSessionKey: 'sess-d', targetSessionKey: 'sess-c'
    }, AT + 8).kind).toBe('accepted')
    submitTask(sink, 'task-1', { at: AT + 10 })
    submitAgentRun(sink, {
      runId: 'task-2', sessionKey: 'sess-d', parentRunId: CALLER_RUN,
      parentSessionKey: CALLER_SESSION, parentHop: 0, grantId: 'grant:g4', at: AT + 12
    })
    submitAgentRun(sink, {
      runId: 'stopped-by-2', sessionKey: 'sess-c', parentRunId: 'task-2',
      parentSessionKey: 'sess-d', parentHop: 1, grantId: 'grant:g5', at: AT + 14
    })
    submitAgentRun(sink, {
      runId: 'work-child', sessionKey: 'sess-c', parentRunId: 'task-1',
      parentSessionKey: TARGET_SESSION, parentHop: 1, grantId: 'grant:g2', queued: true, at: AT + 16
    })
    expect(submitUserRun(sink, 'run-user', { queued: true, sessionKey: 'sess-c', at: AT + 18 }).kind).toBe('accepted')
    expect(exec(sink, 'run.stop', 'member-stop-task-1', {
      runId: 'task-1', scope: 'collaboration_member'
    }, AT + 20).kind).toBe('accepted')
    expect(exec(sink, 'run.stop', 'member-stop-task-2', {
      runId: 'task-2', scope: 'collaboration_member'
    }, AT + 21).kind).toBe('accepted')
    const originalExecute = sink.execute.bind(sink)
    sink.execute = ((command, extras) => {
      if (command.type === 'run.release_queue' && (command.payload as { runId?: string }).runId === 'run-user') {
        return { kind: 'rejected', reason: 'injected_refusal', sticky: false } as never
      }
      return originalExecute(command, extras)
    }) as EventSink['execute']
    const failed = interruptDelegationTask(sink, {
      caller: caller(), taskId: 'task-2', requestRunStop: () => true, now: AT + 30
    })
    sink.execute = originalExecute as EventSink['execute']
    expect(failed).toMatchObject({ ok: false, code: 'invalid_request' })
    expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true })
    expect(sink.getRun('work-child')?.queueHeld).not.toBe(true)
    expect(sink.getRun('stopped-by-2')).toMatchObject({ lifecycle: 'dispatched', stopState: 'requested' })
    expect(sink.getRun('task-2')?.stopState).toBe('requested')
    expect(effect(sink, 'stopped-by-2', 'cancelled', {}, AT + 40).kind).toBe('accepted')
    expect(effect(sink, 'work-child', 'dispatched', {}, AT + 45).kind).toBe('accepted')
    expect(sink.getRun('work-child')?.lifecycle).toBe('dispatched')
    const first = interruptDelegationTask(sink, {
      caller: caller(), taskId: 'task-1', requestRunStop: () => true, now: AT + 60
    })
    expect(first).toMatchObject({ ok: false, code: 'invalid_request' })
    expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true })
    expect(sink.getRun('work-child')?.stopState).toBe('requested')
    const retry = interruptDelegationTask(sink, {
      caller: caller(), taskId: 'task-2', requestRunStop: () => true, now: AT + 70
    })
    expect(retry).toMatchObject({ ok: false, code: 'invalid_request' })
    expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true })
  }

  it('releases overlapping delegation holds only after the last active delegation ends, across restart', () => {
    const userData = mkdtempSync(join(tmpdir(), 'scry-delegation-stop-boundary-'))
    dirs.push(userData)
    let sink = openWorldAt(userData)
    try {
      prepareOverlappingDelegationHolds(sink)
      sink.close()
      sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER] })
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true })
      expect(interruptDelegationTask(sink, {
        caller: caller(), taskId: 'task-2', requestRunStop: () => true, now: AT + 80
      })).toMatchObject({ ok: false, code: 'invalid_request' })
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true })

      expect(effect(sink, 'task-2', 'cancelled', {}, AT + 90).kind).toBe('accepted')
      const released = interruptDelegationTask(sink, {
        caller: caller(), taskId: 'task-1', requestRunStop: () => true, now: AT + 100
      })
      expect(released.ok).toBe(true)
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued' })
      expect(sink.getRun('run-user')?.queueHeld).not.toBe(true)
      expect(sink.handle.db.prepare('SELECT queue_held AS queueHeld FROM orch_p_run WHERE run_id = ?')
        .get('run-user')).toMatchObject({ queueHeld: 0 })
    } finally {
      sink.close()
    }
  })

  it('keeps three overlapping delegation holds until every other active stop ends', () => {
    const sink = world()
    try {
      grantBetween(sink, 'grant:g4', CALLER_SESSION, 'sess-d', AT + 1)
      grantBetween(sink, 'grant:g2', TARGET_SESSION, 'sess-c', AT + 4)
      expect(exec(sink, 'session_message.grant', 'g5', {
        grantId: 'grant:g5', callerSessionKey: 'sess-d', targetSessionKey: 'sess-c'
      }, AT + 8).kind).toBe('accepted')
      grantBetween(sink, 'grant:g6', CALLER_SESSION, 'sess-e', AT + 9)
      expect(exec(sink, 'session_message.grant', 'g7', {
        grantId: 'grant:g7', callerSessionKey: 'sess-e', targetSessionKey: 'sess-c'
      }, AT + 11).kind).toBe('accepted')
      submitTask(sink, 'task-1', { at: AT + 13 })
      submitAgentRun(sink, {
        runId: 'task-2', sessionKey: 'sess-d', parentRunId: CALLER_RUN,
        parentSessionKey: CALLER_SESSION, parentHop: 0, grantId: 'grant:g4', at: AT + 15
      })
      submitAgentRun(sink, {
        runId: 'task-3', sessionKey: 'sess-e', parentRunId: CALLER_RUN,
        parentSessionKey: CALLER_SESSION, parentHop: 0, grantId: 'grant:g6', at: AT + 16
      })
      submitAgentRun(sink, {
        runId: 'work-2', sessionKey: 'sess-c', parentRunId: 'task-2',
        parentSessionKey: 'sess-d', parentHop: 1, grantId: 'grant:g5', at: AT + 17
      })
      submitAgentRun(sink, {
        runId: 'work-1', sessionKey: 'sess-c', parentRunId: 'task-1',
        parentSessionKey: TARGET_SESSION, parentHop: 1, grantId: 'grant:g2', queued: true, at: AT + 18
      })
      submitAgentRun(sink, {
        runId: 'work-3', sessionKey: 'sess-c', parentRunId: 'task-3',
        parentSessionKey: 'sess-e', parentHop: 1, grantId: 'grant:g7', queued: true, at: AT + 19
      })
      expect(submitUserRun(sink, 'run-user', { queued: true, sessionKey: 'sess-c', at: AT + 20 }).kind).toBe('accepted')
      for (const taskId of ['task-1', 'task-2', 'task-3']) {
        expect(exec(sink, 'run.stop', `member-stop-${taskId}`, {
          runId: taskId, scope: 'collaboration_member'
        }, AT + 21).kind).toBe('accepted')
      }
      const originalExecute = sink.execute.bind(sink)
      let failRelease = true
      sink.execute = ((command, extras) => {
        if (failRelease && command.type === 'run.release_queue' &&
            (command.payload as { runId?: string }).runId === 'run-user') {
          return { kind: 'rejected', reason: 'injected_refusal', sticky: false } as never
        }
        return originalExecute(command, extras)
      }) as EventSink['execute']
      const first = interruptDelegationTask(sink, {
        caller: caller(), taskId: 'task-2', requestRunStop: () => true, now: AT + 30
      })
      failRelease = false
      sink.execute = originalExecute as EventSink['execute']
      expect(first).toMatchObject({ ok: false, code: 'invalid_request' })
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true })

      expect(effect(sink, 'work-2', 'cancelled', {}, AT + 34).kind).toBe('accepted')
      expect(effect(sink, 'work-1', 'dispatched', {}, AT + 35).kind).toBe('accepted')
      const second = interruptDelegationTask(sink, {
        caller: caller(), taskId: 'task-1', requestRunStop: () => true, now: AT + 40
      })
      expect(second).toMatchObject({ ok: false, code: 'invalid_request' })
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true })

      expect(effect(sink, 'work-1', 'cancelled', {}, AT + 42).kind).toBe('accepted')
      expect(effect(sink, 'work-3', 'dispatched', {}, AT + 43).kind).toBe('accepted')
      const third = interruptDelegationTask(sink, {
        caller: caller(), taskId: 'task-3', requestRunStop: () => true, now: AT + 45
      })
      expect(third).toMatchObject({ ok: false, code: 'invalid_request' })
      expect(interruptDelegationTask(sink, {
        caller: caller(), taskId: 'task-3', requestRunStop: () => true, now: AT + 50
      })).toMatchObject({ ok: false, code: 'invalid_request' })

      expect(effect(sink, 'task-1', 'cancelled', {}, AT + 56).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'cancelled', {}, AT + 58).kind).toBe('accepted')
      const released = interruptDelegationTask(sink, {
        caller: caller(), taskId: 'task-3', requestRunStop: () => true, now: AT + 60
      })
      expect(released.ok).toBe(true)
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued' })
      expect(sink.getRun('run-user')?.queueHeld).not.toBe(true)
    } finally {
      sink.close()
    }
  })

  it('releases overlapping delegation holds when the newer task ends before the older task retries', () => {
    const sink = world()
    try {
      prepareOverlappingDelegationHolds(sink)
      expect(effect(sink, 'work-child', 'cancelled', {}, AT + 78).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'cancelled', {}, AT + 80).kind).toBe('accepted')
      const released = interruptDelegationTask(sink, {
        caller: caller(), taskId: 'task-2', requestRunStop: () => true, now: AT + 90
      })
      expect(released.ok).toBe(true)
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued' })
      expect(sink.getRun('run-user')?.queueHeld).not.toBe(true)
    } finally {
      sink.close()
    }
  })

  it("does not clear a user's pre-existing queue hold when retrying its own stop", () => {
    const sink = world()
    try {
      grantBetween(sink, 'grant:g2', CALLER_SESSION, 'sess-c', AT + 1)
      expect(submitUserRun(sink, 'run-holder', { sessionKey: 'sess-c', at: AT + 2 }).kind).toBe('accepted')
      expect(submitUserRun(sink, 'run-user', { queued: true, sessionKey: 'sess-c', at: AT + 3 }).kind).toBe('accepted')
      expect(exec(sink, 'run.stop', 'user-stop-holder', { runId: 'run-holder' }, AT + 4).kind).toBe('accepted')
      expect(sink.getRun('run-user')?.queueHeld).toBe(true)
      expect(effect(sink, 'run-holder', 'cancelled', {}, AT + 5).kind).toBe('accepted')
      submitAgentRun(sink, {
        runId: 'task-c1', sessionKey: 'sess-c', parentRunId: CALLER_RUN,
        parentSessionKey: CALLER_SESSION, parentHop: 0, grantId: 'grant:g2', queued: true, at: AT + 6
      })
      expect(effect(sink, 'task-c1', 'dispatched', {}, AT + 7).kind).toBe('accepted')
      expect(sink.getRun('task-c1')?.lifecycle).toBe('dispatched')

      const first = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-c1',
        requestRunStop: () => true,
        now: AT + 10
      })
      expect(first.ok).toBe(true)
      expect(sink.getRun('task-c1')?.stopState).toBe('requested')
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true })

      const retry = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-c1',
        requestRunStop: () => true,
        now: AT + 20
      })
      expect(retry.ok).toBe(true)
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true })
    } finally {
      sink.close()
    }
  })

  it('releases its own queue hold after a release commit rolled back with a sticky rejection', () => {
    const { sink, failOnce, clearFailure } = faultWorld()
    try {
      submitTask(sink, 'task-1')
      expect(submitUserRun(sink, 'run-user', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      failOnce((command) => command.type === 'run.release_queue')
      const first = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 10
      })
      clearFailure()
      expect(first).toMatchObject({ ok: false, code: 'invalid_request' })
      expect(sink.getRun('task-1')?.stopState).toBe('requested')
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true })
      expect(sink.listEvents().filter((event) => event.type === 'run.queue_released')).toEqual([])
      expect(sink.handle.db.prepare(
        "SELECT command_id, status FROM orch_command WHERE command_id LIKE 'delegation-release-user:run-user:%' AND status = 'rejected'"
      ).all()).toHaveLength(1)

      const retry = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 20
      })
      expect(retry.ok).toBe(true)
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued' })
      expect(sink.getRun('run-user')?.queueHeld).not.toBe(true)
    } finally {
      sink.close()
    }
  })

  it('does not treat a free-text stop reason as proof of delegation hold ownership', () => {
    const sink = world()
    try {
      submitTask(sink, 'task-1')
      expect(submitUserRun(sink, 'run-user', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(exec(sink, 'run.stop', 'user-forged-reason', {
        runId: 'task-1', reason: 'delegation_cancelled:task-1'
      }, AT + 2).kind).toBe('accepted')
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true })

      const retry = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 10
      })
      expect(retry.ok).toBe(true)
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true })
    } finally {
      sink.close()
    }
  })

  it('keeps an approved cross-session message run outside delegation work and stops', () => {
    const sink = world()
    try {
      submitTask(sink, 'task-1')
      grantBetween(sink, 'grant:g2', TARGET_SESSION, 'sess-c', AT + 1)
      submitAgentRun(sink, {
        runId: 'task-child', sessionKey: 'sess-c', parentRunId: 'task-1',
        parentSessionKey: TARGET_SESSION, parentHop: 1, grantId: 'grant:g2', at: AT + 3
      })
      addSession(sink, 'sess-d', AT + 4)
      requestMessageApproval(sink, 'task-child', AT + 6, {
        caller: 'sess-c', target: 'sess-d', requestId: 'req-child', providerKey: 'psess-c'
      })
      expect(answerMessage({ sink, prepareTrustGate: () => {} }, {
        callerSessionKey: 'sess-c', targetSessionKey: 'sess-d', requestId: 'req-child', choice: 'once'
      }, AT + 9)).toMatchObject({ granted: true })
      const approved = sink.handle.db
        .prepare("SELECT run_id, intent_command_id FROM orch_p_run WHERE session_key = 'sess-d'")
        .get() as { run_id: string; intent_command_id: string } | undefined
      expect(approved?.intent_command_id).toMatch(/^session-message:/)
      expect(workSubtree(sink, 'task-1').map((row) => row.run_id)).not.toContain(approved?.run_id)
      expect(directTasks(sink, 'task-child').map((row) => row.run_id)).not.toContain(approved?.run_id)

      const reply = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 10
      })
      expect(reply.ok).toBe(true)
      expect(sink.getRun(approved!.run_id)?.stopState).toBeNull()
      expect(stopRequestedEvents(sink, approved!.run_id)).toEqual([])
    } finally {
      sink.close()
    }
  })

  it('reports an interrupt as incomplete when an accepted release leaves its queue hold set', () => {
    const sink = world()
    try {
      submitTask(sink, 'task-1')
      expect(submitUserRun(sink, 'run-user', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      const originalExecute = sink.execute.bind(sink)
      let releaseAttempts = 0
      sink.execute = ((command, extras) => {
        if (command.type === 'run.release_queue') {
          releaseAttempts += 1
          return { kind: 'accepted' } as never
        }
        return originalExecute(command, extras)
      }) as EventSink['execute']

      const first = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 10
      })
      sink.execute = originalExecute as EventSink['execute']
      expect(first).toMatchObject({ ok: false, code: 'invalid_request' })
      expect(releaseAttempts).toBe(1)
      expect(sink.getRun('task-1')?.stopState).toBe('requested')
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true })

      const retry = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 20
      })
      expect(retry.ok).toBe(true)
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued' })
      expect(sink.getRun('run-user')?.queueHeld).not.toBe(true)
    } finally {
      sink.close()
    }
  })
})

describe('delegation cancel across deleted and rebuilt run generations', () => {
  const ROTATED_KEY = 'psess-a-rotated'
  const REBUILT_TARGET = 'sess-b-rebuilt'
  const REBUILT_CHILD = 'sess-c-rebuilt'

  function rotatedCaller(): AgentCallerIdentity {
    return { ...caller(), providerSessionKey: ROTATED_KEY }
  }

  function rebuildTarget(sink: EventSink, at: number): void {
    expect(sink.deleteSession({
      sessionKey: TARGET_SESSION, cwd: '/w', actor: 'system', scope: 'system', at
    }).status).toBe('deleted')
    expect(exec(sink, 'session.create', 'sess-b-rebuilt', {
      sessionKey: REBUILT_TARGET, provider: 'claude', profile: null, cwd: '/w'
    }, at + 1).kind).toBe('accepted')
    expect(exec(sink, 'session_message.grant', 'g2', {
      grantId: 'grant:g2', callerSessionKey: CALLER_SESSION, targetSessionKey: REBUILT_TARGET
    }, at + 2).kind).toBe('accepted')
  }

  it('does not reuse an accepted queued cancel receipt from a deleted generation', () => {
    const { sink, failOnce, clearFailure } = faultWorld()
    try {
      expect(submitUserRun(sink, 'run-holder', { at: AT + 1 }).kind).toBe('accepted')
      submitAgentRun(sink, {
        runId: 'task-q', sessionKey: TARGET_SESSION, parentRunId: CALLER_RUN,
        parentSessionKey: CALLER_SESSION, parentHop: 0, grantId: GRANT_ID, queued: true, at: AT + 2
      })
      expect(sink.getRun('task-q')?.lifecycle).toBe('queued')
      const old = interruptDelegationTask(sink, {
        caller: caller(), taskId: 'task-q', requestRunStop: () => true, now: AT + 5
      })
      expect(old.ok).toBe(true)
      if (!old.ok) throw new Error(old.message)
      expect(old.outcome.status).toBe('cancelled')
      expect(sink.getRun('task-q')?.lifecycle).toBe('cancelled')
      expect(sink.getReceipt('delegation-task-cancel:task-q', 'system')).toMatchObject({ status: 'accepted' })

      rebuildTarget(sink, AT + 10)
      expect(sink.getRun('task-q')).toBeUndefined()
      expect(sink.getReceipt('delegation-task-cancel:task-q', 'system')).toMatchObject({ status: 'accepted' })

      expect(submitUserRun(sink, 'run-holder-rebuilt', { at: AT + 20, sessionKey: REBUILT_TARGET }).kind).toBe('accepted')
      submitAgentRun(sink, {
        runId: 'task-q', sessionKey: REBUILT_TARGET, parentRunId: CALLER_RUN,
        parentSessionKey: CALLER_SESSION, parentHop: 0, grantId: 'grant:g2',
        commandId: 'task-gen2:task-q', providerSessionKey: ROTATED_KEY, queued: true, at: AT + 21
      })
      expect(sink.getRun('task-q')?.lifecycle).toBe('queued')

      failOnce((command) =>
        command.type === 'run.stop' &&
        (command as { payload?: { runId?: string } }).payload?.runId === 'task-q')
      const failed = interruptDelegationTask(sink, {
        caller: rotatedCaller(), taskId: 'task-q', requestRunStop: () => true, now: AT + 30
      })
      clearFailure()
      expect(failed).toMatchObject({ ok: false, code: 'invalid_request' })
      expect(sink.getRun('task-q')?.lifecycle).toBe('queued')

      const retry = interruptDelegationTask(sink, {
        caller: rotatedCaller(), taskId: 'task-q', requestRunStop: () => true, now: AT + 40
      })
      expect(retry.ok).toBe(true)
      if (!retry.ok) throw new Error(retry.message)
      expect(retry.outcome.status).toBe('cancelled')
      expect(retry.outcome.cancelledRunIds).toContain('task-q')
      expect(sink.getRun('task-q')?.lifecycle).toBe('cancelled')
      const stopEvents = stopRequestedEvents(sink, 'task-q')
      expect(stopEvents.length).toBeGreaterThanOrEqual(2)

      const again = interruptDelegationTask(sink, {
        caller: rotatedCaller(), taskId: 'task-q', requestRunStop: () => true, now: AT + 50
      })
      expect(again.ok).toBe(true)
      expect(stopRequestedEvents(sink, 'task-q')).toHaveLength(stopEvents.length)
    } finally {
      sink.close()
    }
  })

  it('does not reuse an accepted active cancel receipt from a deleted generation', () => {
    const sink = world()
    try {
      submitTask(sink, 'task-1', { at: AT + 1 })
      const old = interruptDelegationTask(sink, {
        caller: caller(), taskId: 'task-1', requestRunStop: () => true, now: AT + 5
      })
      expect(old.ok).toBe(true)
      if (!old.ok) throw new Error(old.message)
      expect(old.outcome.status).toBe('interrupt_requested')
      expect(sink.getRun('task-1')?.stopState).toBe('requested')
      expect(sink.getReceipt('delegation-task-cancel:task-1', 'agent:psess-a')).toMatchObject({ status: 'accepted' })

      rebuildTarget(sink, AT + 10)
      expect(sink.getRun('task-1')).toBeUndefined()
      expect(sink.getReceipt('delegation-task-cancel:task-1', 'agent:psess-a')).toMatchObject({ status: 'accepted' })

      submitAgentRun(sink, {
        runId: 'task-1', sessionKey: REBUILT_TARGET, parentRunId: CALLER_RUN,
        parentSessionKey: CALLER_SESSION, parentHop: 0, grantId: 'grant:g2',
        commandId: 'task-gen2:task-1', at: AT + 20
      })
      expect(sink.getRun('task-1')?.stopState ?? null).toBeNull()
      const before = stopRequestedEvents(sink, 'task-1').length

      const fresh = interruptDelegationTask(sink, {
        caller: caller(), taskId: 'task-1', requestRunStop: () => true, now: AT + 30
      })
      expect(fresh.ok).toBe(true)
      if (!fresh.ok) throw new Error(fresh.message)
      expect(fresh.outcome.status).toBe('interrupt_requested')
      expect(sink.getRun('task-1')?.stopState).toBe('requested')
      const after = stopRequestedEvents(sink, 'task-1').length
      expect(after).toBe(before + 1)

      const retry = interruptDelegationTask(sink, {
        caller: caller(), taskId: 'task-1', requestRunStop: () => true, now: AT + 40
      })
      expect(retry.ok).toBe(true)
      expect(stopRequestedEvents(sink, 'task-1')).toHaveLength(after)
    } finally {
      sink.close()
    }
  })

  it('does not reuse an accepted active cancel receipt across a rotated providerSessionKey generation', () => {
    const sink = world()
    try {
      submitTask(sink, 'task-1', { at: AT + 1 })
      const old = interruptDelegationTask(sink, {
        caller: rotatedCaller(), taskId: 'task-1', requestRunStop: () => true, now: AT + 5
      })
      expect(old.ok).toBe(true)
      expect(sink.getRun('task-1')?.stopState).toBe('requested')

      rebuildTarget(sink, AT + 10)
      submitAgentRun(sink, {
        runId: 'task-1', sessionKey: REBUILT_TARGET, parentRunId: CALLER_RUN,
        parentSessionKey: CALLER_SESSION, parentHop: 0, grantId: 'grant:g2',
        commandId: 'task-gen2:task-1', providerSessionKey: ROTATED_KEY, at: AT + 20
      })
      expect(sink.getRun('task-1')?.stopState ?? null).toBeNull()
      const before = stopRequestedEvents(sink, 'task-1').length

      const fresh = interruptDelegationTask(sink, {
        caller: rotatedCaller(), taskId: 'task-1', requestRunStop: () => true, now: AT + 30
      })
      expect(fresh.ok).toBe(true)
      if (!fresh.ok) throw new Error(fresh.message)
      expect(fresh.outcome.status).toBe('interrupt_requested')
      expect(sink.getRun('task-1')?.stopState).toBe('requested')
      expect(stopRequestedEvents(sink, 'task-1').length).toBe(before + 1)
    } finally {
      sink.close()
    }
  })

  it('does not reuse an accepted descendant cancel receipt from a deleted generation', () => {
    const sink = world()
    try {
      submitTask(sink, 'task-1', { at: AT + 1 })
      grantBetween(sink, 'grant:g2', TARGET_SESSION, 'sess-c', AT + 2)
      submitAgentRun(sink, {
        runId: 'task-child', sessionKey: 'sess-c', parentRunId: 'task-1',
        parentSessionKey: TARGET_SESSION, parentHop: 1, grantId: 'grant:g2', at: AT + 4
      })
      expect(exec(sink, 'run.stop', 'member-stop-old-task-1', {
        runId: 'task-1', scope: 'collaboration_member'
      }, AT + 5).kind).toBe('accepted')
      const old = interruptDelegationTask(sink, {
        caller: caller(), taskId: 'task-1', requestRunStop: () => true, now: AT + 6
      })
      expect(old.ok).toBe(true)
      if (!old.ok) throw new Error(old.message)
      expect(sink.getRun('task-child')?.stopState).toBe('requested')
      expect(sink.getReceipt('delegation-task-cancel:task-child', 'system')).toMatchObject({ status: 'accepted' })

      expect(sink.deleteSession({
        sessionKey: TARGET_SESSION, cwd: '/w', actor: 'system', scope: 'system', at: AT + 10
      }).status).toBe('deleted')
      expect(sink.deleteSession({
        sessionKey: 'sess-c', cwd: '/w', actor: 'system', scope: 'system', at: AT + 11
      }).status).toBe('deleted')
      expect(sink.getRun('task-1')).toBeUndefined()
      expect(sink.getRun('task-child')).toBeUndefined()
      expect(sink.getReceipt('delegation-task-cancel:task-child', 'system')).toMatchObject({ status: 'accepted' })
      expect(exec(sink, 'session.create', 'sess-b-rebuilt', {
        sessionKey: REBUILT_TARGET, provider: 'claude', profile: null, cwd: '/w'
      }, AT + 12).kind).toBe('accepted')
      expect(exec(sink, 'session_message.grant', 'g3', {
        grantId: 'grant:g3', callerSessionKey: CALLER_SESSION, targetSessionKey: REBUILT_TARGET
      }, AT + 13).kind).toBe('accepted')
      expect(exec(sink, 'session.create', 'sess-c-rebuilt', {
        sessionKey: REBUILT_CHILD, provider: 'claude', profile: null, cwd: '/w'
      }, AT + 14).kind).toBe('accepted')
      expect(exec(sink, 'session_message.grant', 'g4', {
        grantId: 'grant:g4', callerSessionKey: REBUILT_TARGET, targetSessionKey: REBUILT_CHILD
      }, AT + 15).kind).toBe('accepted')

      submitAgentRun(sink, {
        runId: 'task-1', sessionKey: REBUILT_TARGET, parentRunId: CALLER_RUN,
        parentSessionKey: CALLER_SESSION, parentHop: 0, grantId: 'grant:g3',
        commandId: 'task-gen2:task-1', providerSessionKey: ROTATED_KEY, at: AT + 20
      })
      submitAgentRun(sink, {
        runId: 'task-child', sessionKey: REBUILT_CHILD, parentRunId: 'task-1',
        parentSessionKey: REBUILT_TARGET, parentHop: 1, grantId: 'grant:g4',
        commandId: 'task-gen2:task-child', providerSessionKey: 'psess-b-rotated', at: AT + 21
      })
      expect(exec(sink, 'run.stop', 'member-stop-gen2-task-1', {
        runId: 'task-1', scope: 'collaboration_member'
      }, AT + 22).kind).toBe('accepted')
      expect(sink.getRun('task-child')?.stopState ?? null).toBeNull()

      const fresh = interruptDelegationTask(sink, {
        caller: rotatedCaller(), taskId: 'task-1', requestRunStop: () => true, now: AT + 30
      })
      expect(fresh.ok).toBe(true)
      if (!fresh.ok) throw new Error(fresh.message)
      expect(fresh.outcome.status).toBe('interrupt_requested')
      expect(sink.getRun('task-child')?.stopState).toBe('requested')
      const childStops = stopRequestedEvents(sink, 'task-child').length

      const retry = interruptDelegationTask(sink, {
        caller: rotatedCaller(), taskId: 'task-1', requestRunStop: () => true, now: AT + 40
      })
      expect(retry.ok).toBe(true)
      expect(stopRequestedEvents(sink, 'task-child')).toHaveLength(childStops)
    } finally {
      sink.close()
    }
  })

  it('releases a fresh generation hold after a failed release and keeps same-instance retries idempotent', () => {
    const { sink, failOnce, clearFailure } = faultWorld()
    try {
      submitTask(sink, 'task-1', { at: AT + 1 })
      expect(submitUserRun(sink, 'run-user', { queued: true, at: AT + 2 }).kind).toBe('accepted')
      const old = interruptDelegationTask(sink, {
        caller: caller(), taskId: 'task-1', requestRunStop: () => true, now: AT + 5
      })
      expect(old.ok).toBe(true)
      expect(sink.getRun('task-1')?.stopState).toBe('requested')
      expect(sink.getRun('run-user')?.queueHeld).not.toBe(true)

      rebuildTarget(sink, AT + 10)
      submitAgentRun(sink, {
        runId: 'task-1', sessionKey: REBUILT_TARGET, parentRunId: CALLER_RUN,
        parentSessionKey: CALLER_SESSION, parentHop: 0, grantId: 'grant:g2',
        commandId: 'task-gen2:task-1', providerSessionKey: ROTATED_KEY, at: AT + 20
      })
      expect(submitUserRun(sink, 'run-user', {
        queued: true, at: AT + 21, sessionKey: REBUILT_TARGET, commandId: 'user-gen2:run-user'
      }).kind).toBe('accepted')
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued' })

      failOnce((command) =>
        command.type === 'run.release_queue' &&
        (command as { payload?: { runId?: string } }).payload?.runId === 'run-user')
      const failed = interruptDelegationTask(sink, {
        caller: rotatedCaller(), taskId: 'task-1', requestRunStop: () => true, now: AT + 30
      })
      clearFailure()
      expect(failed).toMatchObject({ ok: false, code: 'invalid_request' })
      expect(sink.getRun('task-1')?.stopState).toBe('requested')
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true })

      const retry = interruptDelegationTask(sink, {
        caller: rotatedCaller(), taskId: 'task-1', requestRunStop: () => true, now: AT + 40
      })
      expect(retry.ok).toBe(true)
      if (!retry.ok) throw new Error(retry.message)
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued' })
      expect(sink.getRun('run-user')?.queueHeld).not.toBe(true)
      const stops = stopRequestedEvents(sink, 'task-1').length

      const again = interruptDelegationTask(sink, {
        caller: rotatedCaller(), taskId: 'task-1', requestRunStop: () => true, now: AT + 50
      })
      expect(again.ok).toBe(true)
      expect(stopRequestedEvents(sink, 'task-1')).toHaveLength(stops)
    } finally {
      sink.close()
    }
  })

  it('stops a nested task behind a wake node once when the task root cascade covers it', () => {
    const sink = world()
    try {
      submitTask(sink, 'task-1')
      grantBetween(sink, 'grant:g2', TARGET_SESSION, 'sess-c', AT + 1)
      submitAgentRun(sink, {
        runId: 'task-2', sessionKey: 'sess-c', parentRunId: 'task-1',
        parentSessionKey: TARGET_SESSION, parentHop: 1, grantId: 'grant:g2', at: AT + 3
      })
      expect(effect(sink, 'task-2', 'settled', {}, AT + 4).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, 'task-1', { now: AT + 5 })
      const wake = buildWakeRecords(sink, 'task-1')[0]!
      expect(sink.getRun(wake.runId)).toMatchObject({ lifecycle: 'queued' })

      grantBetween(sink, 'grant:g3', TARGET_SESSION, 'sess-d', AT + 6)
      submitAgentRun(sink, {
        runId: 'nested-task', sessionKey: 'sess-d', parentRunId: wake.runId,
        parentSessionKey: TARGET_SESSION, parentHop: 1, grantId: 'grant:g3', at: AT + 8,
        permissionMode: 'default'
      })

      const reply = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 10
      })
      expect(reply.ok).toBe(true)
      if (!reply.ok) throw new Error(reply.message)
      expect(sink.getRun('task-1')?.stopState).toBe('requested')
      expect(sink.getRun('nested-task')?.stopState).toBe('requested')
      expect(stopRequestedEvents(sink, wake.runId)).toHaveLength(1)
      expect(stopRequestedEvents(sink, 'nested-task')).toHaveLength(1)
    } finally {
      sink.close()
    }
  })
})
