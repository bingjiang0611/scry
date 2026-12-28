import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import type { AgentCallerIdentity } from '../shared/session-messaging'
import {
  awaitDelegation,
  buildWakeRecords,
  hasActiveDelegationWaiter,
  questionRefKey,
  readDelegationTask,
  releaseDelegationWaiter,
  reserveDelegationWaiter,
  syncDelegationDeliveriesForParent,
  waitDelegationTask
} from './session-delegation-delivery'
import { noticeReceipt } from './session-delegation-model'

const AT = 1_700_000_000_000
const CALLER_SESSION = 'sess-a'
const TARGET_SESSION = 'sess-b'
const CALLER_RUN = 'run-parent'
const GRANT_ID = 'grant:g1'
const WORKSPACE = 'git:/w'
const PEER = `peer:${'e'.repeat(64)}`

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

function world(): { sink: EventSink; userData: string } {
  const userData = mkdtempSync(join(tmpdir(), 'scry-delegation-waiters-'))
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
  return { sink, userData }
}

function submitTask(sink: EventSink, runId: string, at = AT) {
  const payload = {
    runId,
    sessionKey: TARGET_SESSION,
    provider: 'claude',
    profile: null,
    cwd: '/w',
    promptPreview: `task ${runId}`,
    claimMode: 'immediate',
    dispatchImmediately: true,
    origin: 'agent',
    parentRunId: CALLER_RUN,
    permissionMode: 'auto_accept_edits',
    hop: 1,
    grantId: GRANT_ID,
    workspaceKey: WORKSPACE
  }
  return sink.execute({
    type: 'run.submit',
    commandId: `task:${runId}`,
    actor: 'agent:psess-a',
    scope: 'system',
    at,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload)),
    agent: {
      sessionKey: CALLER_SESSION,
      providerSessionKey: 'psess-a',
      runId: CALLER_RUN,
      hop: 0,
      grantId: GRANT_ID,
      permissionMode: 'auto_accept_edits',
      workspaceKey: WORKSPACE
    }
  } as never)
}

function finalizeText(sink: EventSink, userData: string, runId: string, text: string) {
  const relative = `trace-archive-turns-v1/${runId}.json`
  const file = join(userData, relative)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({
    turns: [{ runId, items: [{ stage: 'text', text }] }]
  }), 'utf8')
  return effect(sink, runId, 'finalized', { contentRef: relative })
}

function openedKey(sink: EventSink, taskId: string, questionId: string): string {
  const event = sink.listEvents().find((row) =>
    row.type === 'run.question_opened' && row.runId === taskId &&
    (row.payload as { questionId?: string }).questionId === questionId)
  if (!event) throw new Error(`question ${questionId} was not opened`)
  return questionRefKey(taskId, event.seq)
}

describe('task read with an aborted caller signal', () => {
  it('does not confirm the result or withdraw the queued wake', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')

      const controller = new AbortController()
      controller.abort()
      const aborted = readDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        signal: controller.signal,
        now: AT + 3
      })
      expect('error' in aborted).toBe(true)
      if (!('error' in aborted)) return
      expect(aborted.error.code).toBe('invalid_request')
      expect(sink.getRun(wake.runId)?.lifecycle).toBe('queued')

      const live = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 4 })
      if ('error' in live) throw new Error(live.error.message)
      expect(live.confirmed).toBe(true)
      expect(live.alreadyConfirmed).toBeUndefined()
      expect(live.result?.text).toBe('BODY')
      expect(sink.getRun(wake.runId)?.lifecycle).toBe('cancelled')
    } finally { sink.close() }
  })

  it('does not release an active waiter for the task', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      reserveDelegationWaiter(sink, 'task-1', CALLER_RUN, CALLER_RUN)
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(true)

      const controller = new AbortController()
      controller.abort()
      const aborted = readDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        signal: controller.signal,
        now: AT + 2
      })
      expect('error' in aborted).toBe(true)
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(true)

      const live = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 3 })
      if ('error' in live) throw new Error(live.error.message)
      expect(live.confirmed).toBe(true)
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(false)
    } finally { sink.close() }
  })
})

describe('delegation waiter reservations', () => {
  it('releases one reservation for a shared task and keeps the other active', () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      reserveDelegationWaiter(sink, 'task-1', CALLER_RUN, CALLER_RUN)
      reserveDelegationWaiter(sink, 'task-1', CALLER_RUN, CALLER_RUN)

      releaseDelegationWaiter(sink, 'task-1')
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(true)
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      expect(buildWakeRecords(sink, CALLER_RUN)).toHaveLength(0)

      releaseDelegationWaiter(sink, 'task-1')
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(false)
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 3 })
      const records = buildWakeRecords(sink, CALLER_RUN)
      expect(records).toHaveLength(1)
      expect(records[0]!.refs.some((key) => key.startsWith('result:task-1@'))).toBe(true)
    } finally { sink.close() }
  })

  it('releases only the reservation handle it was given, and repeating a release is a no-op', () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      const first = reserveDelegationWaiter(sink, 'task-1', CALLER_RUN, CALLER_RUN)
      const second = reserveDelegationWaiter(sink, 'task-1', CALLER_RUN, CALLER_RUN)

      releaseDelegationWaiter(sink, first)
      releaseDelegationWaiter(sink, first)
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(true)
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      expect(buildWakeRecords(sink, CALLER_RUN)).toHaveLength(0)

      releaseDelegationWaiter(sink, second)
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(false)
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 3 })
      expect(buildWakeRecords(sink, CALLER_RUN).filter((record) => record.lifecycle !== 'cancelled')).toHaveLength(1)
    } finally { sink.close() }
  })
})

describe('result claim failure with a concurrent waiter', () => {
  it('keeps another waiter active and does not queue a wake when the claim is withheld', async () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      let releaseWait: (() => void) | undefined
      const gate = new Promise<void>((resolve) => { releaseWait = resolve })
      const second = awaitDelegation(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async () => { await gate },
        now: () => AT + 2
      })
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(true)
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')

      const originalExecute = sink.execute.bind(sink)
      sink.execute = ((command, extras) => {
        if (command.type === 'delegation.consume') {
          return { kind: 'rejected', reason: 'injected_refusal', sticky: false } as never
        }
        return originalExecute(command, extras)
      }) as EventSink['execute']
      let pumps = 0
      const claimed = readDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        now: AT + 3,
        pump: () => { pumps += 1 }
      })
      sink.execute = originalExecute as EventSink['execute']
      if ('error' in claimed) throw new Error(claimed.error.message)
      expect(claimed).toMatchObject({ confirmed: false })
      expect(claimed.result).toBeUndefined()
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(true)
      expect(pumps).toBe(0)
      expect(buildWakeRecords(sink, CALLER_RUN).filter((record) => record.lifecycle !== 'cancelled')).toHaveLength(0)

      releaseWait?.()
      const waited = await second
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited).toMatchObject({ next: 'end_turn', confirmed: true })
      expect(waited.result?.text).toBe('BODY')
      expect(waited.wakeStarted).toBeUndefined()
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      expect(buildWakeRecords(sink, CALLER_RUN).filter((record) => record.lifecycle !== 'cancelled')).toHaveLength(0)
    } finally { sink.close() }
  })
})

describe('task wait with simultaneous blockers', () => {
  it('releases the waiter when the standalone wait returns read_result so the unread result wakes later', async () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')

      const waited = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async () => { throw new Error('terminal task must not wait') },
        now: () => AT + 2
      })
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited).toMatchObject({ timedOut: false, next: 'read_result' })
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(false)

      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 3 })
      const records = buildWakeRecords(sink, CALLER_RUN)
      expect(records).toHaveLength(1)
      expect(records[0]!.refs.some((key) => key.startsWith('result:task-1@'))).toBe(true)
    } finally { sink.close() }
  })

  it('consumes only the blocker returned by the wait and keeps the other pending', async () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q2', questionKind: 'permission' }).kind).toBe('accepted')
      const q1Key = openedKey(sink, 'task-1', 'q1')
      const q2Key = openedKey(sink, 'task-1', 'q2')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 1 })

      const waited = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async () => { throw new Error('blocker must not wait') },
        now: () => AT + 2
      })
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited).toMatchObject({
        timedOut: false,
        next: 'handle_blocker',
        task: { status: 'blocked', blocker: { kind: 'question', questionId: 'q1' } }
      })
      const active = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.some((key) => key.startsWith('question:')))
      expect(active).toHaveLength(1)
      expect(active[0]!.refs).toContain(q2Key)
      expect(active[0]!.refs).not.toContain(q1Key)

      expect(effect(sink, 'task-1', 'question_closed', { questionId: 'q1' }, AT + 3).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      const second = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async () => { throw new Error('blocker must not wait') },
        now: () => AT + 5
      })
      if ('error' in second) throw new Error(second.error.message)
      expect(second).toMatchObject({
        timedOut: false,
        next: 'handle_blocker',
        task: { status: 'blocked', blocker: { kind: 'approval', questionId: 'q2' } }
      })
      expect(buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.some((key) => key.startsWith('question:')))).toHaveLength(0)
    } finally { sink.close() }
  })

  it('returns and consumes the next unreceipted blocker while an earlier one stays open', async () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q2', questionKind: 'permission' }).kind).toBe('accepted')
      const q1Key = openedKey(sink, 'task-1', 'q1')
      const q2Key = openedKey(sink, 'task-1', 'q2')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 1 })

      const first = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async () => { throw new Error('blocker must not wait') },
        now: () => AT + 2
      })
      if ('error' in first) throw new Error(first.error.message)
      expect(first).toMatchObject({
        next: 'handle_blocker',
        task: { status: 'blocked', blocker: { kind: 'question', questionId: 'q1' } }
      })
      expect(noticeReceipt(sink, q1Key)).toBe(true)

      const second = await awaitDelegation(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async () => { throw new Error('blocker must not wait') },
        now: () => AT + 3
      })
      if ('error' in second) throw new Error(second.error.message)
      expect(second).toMatchObject({
        next: 'end_turn',
        blocker: { kind: 'approval', questionId: 'q2' },
        task: { status: 'blocked', blocker: { kind: 'approval', questionId: 'q2' } }
      })
      expect(noticeReceipt(sink, q1Key)).toBe(true)
      expect(buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.includes(q2Key))).toEqual([])
    } finally { sink.close() }
  })
})

describe('standalone wait result handoff', () => {
  it('queues an unread result wake when wait returns read_result, and read still cancels it', async () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')

      const waited = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async () => { throw new Error('terminal task must not wait') },
        now: () => AT + 2
      })
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited).toMatchObject({ timedOut: false, next: 'read_result' })
      const records = buildWakeRecords(sink, CALLER_RUN).filter((record) => record.lifecycle !== 'cancelled')
      expect(records).toHaveLength(1)
      expect(records[0]!.refs.some((key) => key.startsWith('result:task-1@'))).toBe(true)

      const read = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 3 })
      if ('error' in read) throw new Error(read.error.message)
      expect(read.confirmed).toBe(true)
      expect(read.result?.text).toBe('BODY')
      expect(buildWakeRecords(sink, CALLER_RUN).filter((record) => record.lifecycle !== 'cancelled')).toEqual([])
    } finally { sink.close() }
  })

  it('queues one wake after the last of two standalone waiters releases the unread result', async () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      const input = {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async () => { throw new Error('terminal task must not wait') },
        now: () => AT + 2
      }
      const [first, second] = await Promise.all([
        waitDelegationTask(sink, input),
        waitDelegationTask(sink, input)
      ])
      for (const result of [first, second]) {
        if ('error' in result) throw new Error(result.error.message)
        expect(result).toMatchObject({ timedOut: false, next: 'read_result' })
      }
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(false)
      const active = buildWakeRecords(sink, CALLER_RUN).filter((record) => record.lifecycle !== 'cancelled')
      expect(active).toHaveLength(1)
      expect(active[0]!.refs.filter((key) => key.startsWith('result:task-1@'))).toHaveLength(1)
    } finally { sink.close() }
  })
})
