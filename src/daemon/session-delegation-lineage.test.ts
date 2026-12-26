import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import type { AgentCallerIdentity } from '../shared/session-messaging'
import { interruptDelegationTask } from './session-delegation-delivery'
import { inspectTask, runRowById } from './session-delegation-model'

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

function world(): EventSink {
  const userData = mkdtempSync(join(tmpdir(), 'scry-delegation-lineage-'))
  dirs.push(userData)
  const sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER] })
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

function grantBetween(sink: EventSink, grantId: string, from: string, to: string, at: number): void {
  expect(exec(sink, 'session.create', to, {
    sessionKey: to, provider: 'claude', profile: null, cwd: '/w'
  }, at).kind).toBe('accepted')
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
  at?: number
}

function submitAgentRun(sink: EventSink, input: AgentRunInput): void {
  const at = input.at ?? AT
  const providerSessionKey = `psess-${input.parentSessionKey.replace(/^sess-/, '')}`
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
      permissionMode: 'auto_accept_edits',
      workspaceKey: WORKSPACE
    }
  } as never).kind).toBe('accepted')
}

function stopRequestedEvents(sink: EventSink, runId: string) {
  return sink.listEvents().filter((event) => event.runId === runId && event.type === 'run.stop_requested')
}

describe('delegation work subtree lineage', () => {
  it('stops an active descendant whose intermediate parent is already terminal', () => {
    const sink = world()
    try {
      submitAgentRun(sink, {
        runId: 'task-g', sessionKey: TARGET_SESSION, parentRunId: CALLER_RUN,
        parentSessionKey: CALLER_SESSION, parentHop: 0, grantId: GRANT_ID
      })
      grantBetween(sink, 'grant:g2', TARGET_SESSION, 'sess-c', AT + 1)
      submitAgentRun(sink, {
        runId: 'task-p', sessionKey: 'sess-c', parentRunId: 'task-g',
        parentSessionKey: TARGET_SESSION, parentHop: 1, grantId: 'grant:g2', at: AT + 2
      })
      grantBetween(sink, 'grant:g3', 'sess-c', 'sess-d', AT + 3)
      submitAgentRun(sink, {
        runId: 'task-r', sessionKey: 'sess-d', parentRunId: 'task-p',
        parentSessionKey: 'sess-c', parentHop: 2, grantId: 'grant:g3', at: AT + 4
      })
      expect(effect(sink, 'task-p', 'settled', {}, AT + 5).kind).toBe('accepted')
      expect(sink.getRun('task-p')?.lifecycle).toBe('settled')
      expect(sink.getRun('task-r')).toMatchObject({ lifecycle: 'dispatched', stopState: null })

      const reply = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-g',
        requestRunStop: () => true,
        now: AT + 10
      })
      expect(reply.ok).toBe(true)
      if (!reply.ok) throw new Error(reply.message)
      expect(sink.getRun('task-g')?.stopState).toBe('requested')
      expect(sink.getRun('task-p')).toMatchObject({ lifecycle: 'settled', stopState: null })
      expect(sink.getRun('task-r')?.stopState).toBe('requested')
      const directStops = stopRequestedEvents(sink, 'task-r')
      expect(directStops).toHaveLength(1)
      expect(directStops[0]?.payload).toMatchObject({
        runId: 'task-r',
        reason: 'delegation_cancelled:task-g'
      })
      expect(directStops[0]?.payload).not.toHaveProperty('cascadeRoot')
    } finally {
      sink.close()
    }
  })

  it('does not stop an active descendant again when its active parent cascade reaches it', () => {
    const sink = world()
    try {
      submitAgentRun(sink, {
        runId: 'task-g', sessionKey: TARGET_SESSION, parentRunId: CALLER_RUN,
        parentSessionKey: CALLER_SESSION, parentHop: 0, grantId: GRANT_ID
      })
      grantBetween(sink, 'grant:g2', TARGET_SESSION, 'sess-c', AT + 1)
      submitAgentRun(sink, {
        runId: 'task-p', sessionKey: 'sess-c', parentRunId: 'task-g',
        parentSessionKey: TARGET_SESSION, parentHop: 1, grantId: 'grant:g2', at: AT + 2
      })
      grantBetween(sink, 'grant:g3', 'sess-c', 'sess-d', AT + 3)
      submitAgentRun(sink, {
        runId: 'task-r', sessionKey: 'sess-d', parentRunId: 'task-p',
        parentSessionKey: 'sess-c', parentHop: 2, grantId: 'grant:g3', at: AT + 4
      })
      grantBetween(sink, 'grant:g4', CALLER_SESSION, 'sess-sibling', AT + 5)
      submitAgentRun(sink, {
        runId: 'task-sibling', sessionKey: 'sess-sibling', parentRunId: CALLER_RUN,
        parentSessionKey: CALLER_SESSION, parentHop: 0, grantId: 'grant:g4', at: AT + 7
      })

      const reply = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-g',
        requestRunStop: () => true,
        now: AT + 10
      })
      expect(reply.ok).toBe(true)
      if (!reply.ok) throw new Error(reply.message)
      expect(sink.getRun('task-g')?.stopState).toBe('requested')
      const cascaded = stopRequestedEvents(sink, 'task-r')
      expect(cascaded).toHaveLength(1)
      expect(cascaded[0]?.payload).toMatchObject({ runId: 'task-r', cascadeRoot: 'task-g' })
      expect(cascaded[0]?.payload).not.toHaveProperty('reason')
      expect(sink.getRun('task-sibling')).toMatchObject({ lifecycle: 'dispatched', stopState: null })
    } finally {
      sink.close()
    }
  })

  function seedSessionMessageRun(sink: EventSink, withQuestion: boolean): void {
    submitAgentRun(sink, {
      runId: 'task-1', sessionKey: TARGET_SESSION, parentRunId: CALLER_RUN,
      parentSessionKey: CALLER_SESSION, parentHop: 0, grantId: GRANT_ID
    })
    grantBetween(sink, 'grant:g2', TARGET_SESSION, 'sess-c', AT + 1)
    submitAgentRun(sink, {
      runId: 'msg-run', sessionKey: 'sess-c', parentRunId: 'task-1',
      parentSessionKey: TARGET_SESSION, parentHop: 1, grantId: 'grant:g2',
      commandId: 'session-message:sess-b:req-1', at: AT + 2
    })
    grantBetween(sink, 'grant:g3', 'sess-c', 'sess-d', AT + 3)
    submitAgentRun(sink, {
      runId: 'msg-child', sessionKey: 'sess-d', parentRunId: 'msg-run',
      parentSessionKey: 'sess-c', parentHop: 2, grantId: 'grant:g3', at: AT + 4
    })
    if (withQuestion) {
      expect(effect(sink, 'msg-run', 'question_opened', {
        questionId: 'q-msg', questionKind: 'question'
      }, AT + 5).kind).toBe('accepted')
    }
    expect(effect(sink, 'task-1', 'settled', {}, AT + 6).kind).toBe('accepted')
  }

  it('does not report a session-message run or its descendants as a task blocker or active work', () => {
    const sink = world()
    try {
      seedSessionMessageRun(sink, true)

      const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!, { includeText: true })
      expect(snapshot.view.status).toBe('completed')
      expect(snapshot.view.activeRunIds).toEqual([])
      expect(snapshot.blockers).toEqual([])
    } finally {
      sink.close()
    }
  })

  it('does not stop a session-message run or its descendants when interrupting the task', () => {
    const sink = world()
    try {
      seedSessionMessageRun(sink, false)

      const reply = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 10
      })
      expect(reply.ok).toBe(true)
      if (!reply.ok) throw new Error(reply.message)
      expect(reply.outcome.status).toBe('settled')
      expect(sink.getRun('msg-run')).toMatchObject({ lifecycle: 'dispatched', stopState: null })
      expect(sink.getRun('msg-child')).toMatchObject({ lifecycle: 'dispatched', stopState: null })
      expect(stopRequestedEvents(sink, 'msg-run')).toEqual([])
      expect(stopRequestedEvents(sink, 'msg-child')).toEqual([])
    } finally {
      sink.close()
    }
  })
})
