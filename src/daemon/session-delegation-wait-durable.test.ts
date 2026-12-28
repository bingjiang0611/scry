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
  claimReceipt,
  confirmDelegationResult,
  consumeDelegationBlocker,
  hasActiveDelegationWaiter,
  inspectTask,
  noticeReceipt,
  questionRefKey,
  recheckDelegationWakeBeforeDispatch,
  releaseDelegationWaiter,
  reserveDelegationWaiter,
  resultRefKey,
  runRowById,
  syncDelegationDeliveriesForParent,
  terminalEventForRun,
  wakeRefState,
  writeClaimReceipt
} from './session-delegation-delivery'

const AT = 1_700_000_000_000
const CALLER_SESSION = 'sess-a'
const TARGET_SESSION = 'sess-b'
const CALLER_RUN = 'run-parent'
const GRANT_ID = 'grant:g1'
const WORKSPACE = 'git:/w'
const PEER = `peer:${'d'.repeat(64)}`

const activeBackgroundWork = {
  providerId: 'qoder',
  phase: 'working',
  quiet: false,
  lastEventAt: 1,
  tasks: [{ taskId: 'bg-1', toolUseId: 't1', tool: 'Agent', description: 'background child', observedAt: 1, state: 'running' }],
  coverage: 'partial',
  taskStop: 'unavailable'
}

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

interface FaultWorld {
  sink: EventSink
  userData: string
  failWhen(predicate: (command: { type: string; commandId: string }) => boolean): void
  clearFailure(): void
}

function world(): FaultWorld {
  const userData = mkdtempSync(join(tmpdir(), 'scry-delegation-wait-durable-'))
  dirs.push(userData)
  let armed = false
  let failing = false
  let predicate: ((command: { type: string; commandId: string }) => boolean) | undefined
  const sink = EventSink.open({
    userDataDir: userData,
    authorizedActors: [PEER],
    beforeCommitHook: () => {
      if (!failing) return
      throw new Error('simulated delegation commit rollback')
    }
  })
  const originalExecute = sink.execute.bind(sink)
  sink.execute = ((command, extras) => {
    if (armed && predicate?.(command)) {
      failing = true
      try {
        return originalExecute(command, extras)
      } finally {
        failing = false
      }
    }
    return originalExecute(command, extras)
  }) as EventSink['execute']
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
  return {
    sink,
    userData,
    failWhen(next) {
      predicate = next
      armed = true
    },
    clearFailure() {
      armed = false
      predicate = undefined
    }
  }
}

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

function submitTask(sink: EventSink, runId: string, opts: { queued?: boolean; at?: number } = {}) {
  const payload = {
    runId,
    sessionKey: TARGET_SESSION,
    provider: 'claude',
    profile: null,
    cwd: '/w',
    promptPreview: `task ${runId}`,
    claimMode: opts.queued ? 'queued' : 'immediate',
    dispatchImmediately: opts.queued !== true,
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
    at: opts.at ?? AT,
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

function submitUserRun(sink: EventSink, runId: string, at: number) {
  return exec(sink, 'run.submit', `user:${runId}`, {
    runId,
    sessionKey: TARGET_SESSION,
    provider: 'claude',
    profile: null,
    cwd: '/w',
    promptPreview: `user ${runId}`,
    claimMode: 'queued',
    dispatchImmediately: false,
    origin: 'local'
  }, at)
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

function writeArchiveItems(userData: string, runId: string, items: readonly Record<string, unknown>[]) {
  const relative = `trace-archive-turns-v1/${runId}.json`
  const file = join(userData, relative)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ turns: [{ runId, items }] }), 'utf8')
  return relative
}

function activeWakes(sink: EventSink, parentRunId = CALLER_RUN) {
  return buildWakeRecords(sink, parentRunId).filter((record) =>
    (record.lifecycle === 'queued' || record.lifecycle === 'recorded') && record.refs.length > 0)
}

function openedQuestionKey(sink: EventSink, taskId: string, runId: string, questionId: string): string {
  const event = sink.listEvents().find((row) =>
    row.type === 'run.question_opened' && row.runId === runId &&
    (row.payload as { questionId?: string }).questionId === questionId)
  if (!event) throw new Error(`question ${questionId} was not opened`)
  return questionRefKey(taskId, event.seq)
}

function blockAwakeCancellation(failWhen: FaultWorld['failWhen']): void {
  failWhen((command) => command.type === 'run.stop' && command.commandId.startsWith('delegation-wake-stop:'))
}

describe('delegation wait remains registered and bounded while recovering a blocker wake', () => {
  it('suppresses a duplicate result wake while a rejected blocker consumption waits', async () => {
    const { sink, userData, failWhen, clearFailure } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 1).kind).toBe('accepted')
      const q1Key = openedQuestionKey(sink, 'task-1', 'task-1', 'q1')
      blockAwakeCancellation(failWhen)

      let waiterDuringWait: boolean | undefined
      let pumps = 0
      let wakeRefsDuringWait: string[] = []
      const waited = await awaitDelegation(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        now: () => AT + 2,
        pump: () => { pumps += 1 },
        waitForChange: async () => {
          waiterDuringWait = hasActiveDelegationWaiter(sink, 'task-1')
          expect(effect(sink, 'task-1', 'settled', {}, AT + 2).kind).toBe('accepted')
          finalizeText(sink, userData, 'task-1', 'BODY')
          syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2, pump: () => { pumps += 1 } })
          wakeRefsDuringWait = activeWakes(sink).flatMap((record) => record.refs)
        }
      })
      clearFailure()
      if ('error' in waited) throw new Error(waited.error.message)

      expect(waiterDuringWait).toBe(true)
      expect(wakeRefsDuringWait.some((key) => key.startsWith('result:task-1@'))).toBe(false)
      expect(pumps).toBe(0)
      expect(waited).toMatchObject({ timedOut: false, next: 'end_turn', confirmed: true })
      expect(waited.result?.text).toBe('BODY')

      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 3 })
      expect(activeWakes(sink)).toEqual([])
      expect(noticeReceipt(sink, q1Key)).toBe(false)
    } finally { sink.close() }
  })

  it('hands a still-blocked task to async wake when the bounded recovery wait exhausts its deadline', async () => {
    const { sink, failWhen } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 1).kind).toBe('accepted')
      const q1Key = openedQuestionKey(sink, 'task-1', 'task-1', 'q1')
      blockAwakeCancellation(failWhen)

      let clock = AT + 2
      let waits = 0
      let waiterDuringWait: boolean | undefined
      const waited = await awaitDelegation(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 5_000,
        now: () => clock,
        waitForChange: async (budgetMs: number) => {
          waits += 1
          waiterDuringWait = hasActiveDelegationWaiter(sink, 'task-1')
          clock += budgetMs + 1
        }
      })
      if ('error' in waited) throw new Error(waited.error.message)

      expect(waits).toBe(1)
      expect(waiterDuringWait).toBe(true)
      expect(waited).toMatchObject({ timedOut: true, next: 'async' })
      expect(noticeReceipt(sink, q1Key)).toBe(false)
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(false)
      const held = activeWakes(sink)
      expect(held).toHaveLength(1)
      expect(held[0]!.lifecycle).toBe('queued')
      expect(held[0]!.refs).toEqual([q1Key])
      expect(waited.wakeRunId).toBe(held[0]!.runId)
    } finally { sink.close() }
  })

  it('aborts the recovery wait on caller abort without consuming the blocker', async () => {
    const { sink, failWhen } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 1).kind).toBe('accepted')
      const q1Key = openedQuestionKey(sink, 'task-1', 'task-1', 'q1')
      blockAwakeCancellation(failWhen)
      const controller = new AbortController()

      let waiterDuringWait: boolean | undefined
      const waited = await awaitDelegation(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        signal: controller.signal,
        now: () => AT + 2,
        waitForChange: async () => {
          waiterDuringWait = hasActiveDelegationWaiter(sink, 'task-1')
          controller.abort()
          throw Object.assign(new Error('aborted'), { name: 'AbortError' })
        }
      })
      if ('error' in waited) throw new Error(waited.error.message)

      expect(waiterDuringWait).toBe(true)
      expect(waited).toMatchObject({ timedOut: false, aborted: true, next: 'async' })
      expect(noticeReceipt(sink, q1Key)).toBe(false)
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(false)
      const held = activeWakes(sink)
      expect(held).toHaveLength(1)
      expect(held[0]!.refs).toEqual([q1Key])
      expect(waited.wakeRunId).toBe(held[0]!.runId)
    } finally { sink.close() }
  })

  it('ends the recovery wait when the task is taken over instead of waiting out the deadline', async () => {
    const { sink, failWhen } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 1).kind).toBe('accepted')
      const q1Key = openedQuestionKey(sink, 'task-1', 'task-1', 'q1')
      blockAwakeCancellation(failWhen)

      let waiterDuringWait: boolean | undefined
      const waited = await awaitDelegation(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        now: () => AT + 2,
        waitForChange: async () => {
          waiterDuringWait = hasActiveDelegationWaiter(sink, 'task-1')
          expect(submitUserRun(sink, 'run-user-takeover', AT + 3).kind).toBe('accepted')
        }
      })
      if ('error' in waited) throw new Error(waited.error.message)

      expect(waiterDuringWait).toBe(true)
      expect(waited).toMatchObject({ timedOut: false, next: 'end_turn' })
      expect(waited.task.status).toBe('taken_over')
      expect(noticeReceipt(sink, q1Key)).toBe(false)
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(false)
    } finally { sink.close() }
  })
})

describe('reading of waiting settled tasks keeps progress pending until terminal', () => {
  it('keeps a waiting settled task pending across blocker consumption and rebuilds its final result after background clears', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 2).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      const resultKey = resultRefKey('task-1', terminalEventForRun(sink, 'task-1')!.seq)
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 3).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      expect(activeWakes(sink)).toHaveLength(1)
      expect(activeWakes(sink)[0]!.refs).toEqual([resultKey])

      writeArchiveItems(userData, 'task-1', [
        { stage: 'text', text: 'BODY' },
        { stage: 'runtime:background_work', backgroundWork: activeBackgroundWork }
      ])
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
      const waiting = inspectTask(sink, runRowById(sink, 'task-1')!)
      expect(waiting.view.status).toBe('waiting')
      expect(waiting.resultRunId).toBe('task-1')
      expect(activeWakes(sink)).toEqual([])
      expect(wakeRefState(sink, CALLER_RUN, resultKey)).toMatchObject({ covered: false })

      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 6).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'question_opened', { questionId: 'q2', questionKind: 'question' }, AT + 7).kind).toBe('accepted')
      const q2Key = openedQuestionKey(sink, 'task-2', 'task-2', 'q2')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 8 })
      const mixed = activeWakes(sink)
      expect(mixed).toHaveLength(1)
      expect(mixed[0]!.lifecycle).toBe('recorded')
      expect(mixed[0]!.refs).toEqual([q2Key])
      expect(wakeRefState(sink, CALLER_RUN, resultKey)).toMatchObject({ covered: false })

      expect(consumeDelegationBlocker(sink, CALLER_RUN, [q2Key], AT + 9)).toBe(1)
      expect(activeWakes(sink)).toEqual([])
      expect(wakeRefState(sink, CALLER_RUN, resultKey)).toMatchObject({ covered: false })

      writeArchiveItems(userData, 'task-1', [{ stage: 'text', text: 'BODY' }])
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 10 })
      const rebuilt = activeWakes(sink)
      expect(rebuilt).toHaveLength(1)
      expect(rebuilt[0]!.lifecycle).toBe('recorded')
      expect(rebuilt[0]!.refs).toEqual([resultKey])
      expect(wakeRefState(sink, CALLER_RUN, resultKey).covered).toBe(true)
      expect(claimReceipt(sink, resultKey)).toBe(false)
      expect(noticeReceipt(sink, resultKey)).toBe(false)
    } finally { sink.close() }
  })

  it('does not resurrect a consumed waiting result when repairing a blocked sibling', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 2).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      const version = terminalEventForRun(sink, 'task-1')!.seq
      const resultKey = resultRefKey('task-1', version)
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 3).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      expect(activeWakes(sink)[0]!.refs).toEqual([resultKey])

      const confirmed = confirmDelegationResult(sink, {
        taskId: 'task-1',
        parentRunId: CALLER_RUN,
        version,
        resultRunId: 'task-1',
        now: AT + 5
      })
      expect(confirmed.confirmed).toBe(true)
      expect(claimReceipt(sink, resultKey)).toBe(true)

      writeArchiveItems(userData, 'task-1', [
        { stage: 'text', text: 'BODY' },
        { stage: 'runtime:background_work', backgroundWork: activeBackgroundWork }
      ])
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 6).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'question_opened', { questionId: 'q2', questionKind: 'question' }, AT + 7).kind).toBe('accepted')
      const q2Key = openedQuestionKey(sink, 'task-2', 'task-2', 'q2')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 8 })
      const mixed = activeWakes(sink)
      expect(mixed).toHaveLength(1)
      expect(mixed[0]!.refs).toEqual([q2Key])

      expect(consumeDelegationBlocker(sink, CALLER_RUN, [q2Key], AT + 9)).toBe(1)
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 10 })
      expect(activeWakes(sink).every((record) => !record.refs.includes(resultKey))).toBe(true)
      expect(claimReceipt(sink, resultKey)).toBe(true)
      expect(wakeRefState(sink, CALLER_RUN, resultKey)).toMatchObject({ covered: true })
    } finally { sink.close() }
  })

  it('does not rebuild a waiting result while a synchronous waiter owns the task and wakes it after ownership clears', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 2).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      const resultKey = resultRefKey('task-1', terminalEventForRun(sink, 'task-1')!.seq)
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 3).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      writeArchiveItems(userData, 'task-1', [
        { stage: 'text', text: 'BODY' },
        { stage: 'runtime:background_work', backgroundWork: activeBackgroundWork }
      ])
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 6).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'question_opened', { questionId: 'q2', questionKind: 'question' }, AT + 7).kind).toBe('accepted')
      const q2Key = openedQuestionKey(sink, 'task-2', 'task-2', 'q2')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 8 })
      expect(activeWakes(sink)[0]!.refs).toEqual([q2Key])

      const reservation = reserveDelegationWaiter(sink, 'task-1', CALLER_RUN, 'run-waiter')
      expect(consumeDelegationBlocker(sink, CALLER_RUN, [q2Key], AT + 9)).toBe(1)
      expect(activeWakes(sink)).toEqual([])

      writeArchiveItems(userData, 'task-1', [{ stage: 'text', text: 'BODY' }])
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 10 })
      expect(activeWakes(sink)).toEqual([])

      releaseDelegationWaiter(sink, reservation)
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 11 })
      const rebuilt = activeWakes(sink)
      expect(rebuilt).toHaveLength(1)
      expect(rebuilt[0]!.refs).toEqual([resultKey])
    } finally { sink.close() }
  })
})

describe('wake recheck withholds baseline-less refs without falsely consuming them', () => {
  function twoTaskQueuedWake(): { sink: EventSink; userData: string; wakeRunId: string; keys: { r1: string; r2: string } } {
    const { sink, userData } = world()
    expect(submitTask(sink, 'task-1').kind).toBe('accepted')
    expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
    expect(effect(sink, 'task-2', 'dispatched', {}, AT + 2).kind).toBe('accepted')
    expect(effect(sink, 'task-1', 'settled', {}, AT + 3).kind).toBe('accepted')
    expect(effect(sink, 'task-2', 'settled', {}, AT + 4).kind).toBe('accepted')
    finalizeText(sink, userData, 'task-1', 'one')
    finalizeText(sink, userData, 'task-2', 'two')
    syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
    const wake = activeWakes(sink)[0]!
    expect(wake.lifecycle).toBe('queued')
    const r1 = resultRefKey('task-1', terminalEventForRun(sink, 'task-1')!.seq)
    const r2 = resultRefKey('task-2', terminalEventForRun(sink, 'task-2')!.seq)
    expect(wake.refs).toEqual(expect.arrayContaining([r1, r2]))
    expect(wake.refs).toHaveLength(2)
    return { sink, userData, wakeRunId: wake.runId, keys: { r1, r2 } }
  }

  it('delivers provable refs from a mixed queued wake and leaves the baseline-less ref pending', () => {
    const { sink, userData, wakeRunId, keys } = twoTaskQueuedWake()
    try {
      const recheck = recheckDelegationWakeBeforeDispatch(sink, wakeRunId, AT + 5, {
        canProveBaseline: (taskId) => taskId !== 'task-1'
      })
      expect(recheck).toMatchObject({ ok: true, wake: true, edited: true })
      const edited = activeWakes(sink)
      expect(edited).toHaveLength(1)
      expect(edited[0]!.refs).toEqual([keys.r2])
      expect(noticeReceipt(sink, keys.r1)).toBe(false)
      expect(claimReceipt(sink, keys.r1)).toBe(false)
      expect(wakeRefState(sink, CALLER_RUN, keys.r1).covered).toBe(false)
      expect(inspectTask(sink, runRowById(sink, 'task-1')!).result?.delivery).toEqual({ state: 'pending' })
      expect(inspectTask(sink, runRowById(sink, 'task-2')!).result?.delivery.state).toBe('delivered')

      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 6 })
      expect(activeWakes(sink)[0]!.refs).toEqual([keys.r2])

      expect(effect(sink, wakeRunId, 'admitted_and_dispatched', {}, AT + 7).kind).toBe('accepted')
      expect(effect(sink, wakeRunId, 'settled', {}, AT + 8).kind).toBe('accepted')
      expect(submitTask(sink, 'task-3', { queued: true, at: AT + 9 }).kind).toBe('accepted')
      expect(effect(sink, 'task-3', 'dispatched', {}, AT + 10).kind).toBe('accepted')
      expect(effect(sink, 'task-3', 'settled', {}, AT + 11).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-3', 'three')
      const r3 = resultRefKey('task-3', terminalEventForRun(sink, 'task-3')!.seq)
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 12 })
      const fresh = activeWakes(sink)
      expect(fresh).toHaveLength(1)
      expect(fresh[0]!.refs).toEqual([r3])
      expect(noticeReceipt(sink, keys.r1)).toBe(false)
      expect(inspectTask(sink, runRowById(sink, 'task-1')!).result?.delivery).toEqual({ state: 'pending' })
    } finally { sink.close() }
  })

  it('defers a mixed queued wake when removing the baseline-less ref cannot edit the queue', () => {
    const { sink, wakeRunId, keys } = twoTaskQueuedWake()
    try {
      const originalExecute = sink.execute.bind(sink)
      sink.execute = ((command, extras) => {
        if (command.type === 'run.queue_edit') {
          return { kind: 'rejected', reason: 'injected_refusal', sticky: false } as never
        }
        return originalExecute(command, extras)
      }) as EventSink['execute']
      const deferred = recheckDelegationWakeBeforeDispatch(sink, wakeRunId, AT + 5, {
        canProveBaseline: (taskId) => taskId !== 'task-1'
      })
      sink.execute = originalExecute as EventSink['execute']
      expect(deferred).toMatchObject({ ok: false, wake: true, reason: 'delegation_wake_recheck_failed', lifecycle: 'queued' })
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('queued')
      expect(activeWakes(sink)[0]!.refs).toEqual(expect.arrayContaining([keys.r1, keys.r2]))
      expect(noticeReceipt(sink, keys.r1)).toBe(false)
      expect(claimReceipt(sink, keys.r1)).toBe(false)

      const recovered = recheckDelegationWakeBeforeDispatch(sink, wakeRunId, AT + 6, {
        canProveBaseline: (taskId) => taskId !== 'task-1'
      })
      expect(recovered).toMatchObject({ ok: true, wake: true, edited: true })
      expect(activeWakes(sink)[0]!.refs).toEqual([keys.r2])
      expect(noticeReceipt(sink, keys.r1)).toBe(false)
      expect(inspectTask(sink, runRowById(sink, 'task-1')!).result?.delivery).toEqual({ state: 'pending' })
    } finally { sink.close() }
  })

  it('delivers provable refs from a recorded mixed wake while leaving the baseline-less ref unconsumed', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 4).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'one')
      finalizeText(sink, userData, 'task-2', 'two')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 5).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 6 })
      const wake = activeWakes(sink)[0]!
      expect(wake.lifecycle).toBe('recorded')
      const r1 = resultRefKey('task-1', terminalEventForRun(sink, 'task-1')!.seq)
      const r2 = resultRefKey('task-2', terminalEventForRun(sink, 'task-2')!.seq)
      expect(wake.refs).toEqual(expect.arrayContaining([r1, r2]))

      const recheck = recheckDelegationWakeBeforeDispatch(sink, wake.runId, AT + 7, {
        canProveBaseline: (taskId) => taskId !== 'task-1'
      })
      expect(recheck).toMatchObject({ ok: false, wake: true, reason: 'delegation_baseline_unprovable', lifecycle: 'cancelled' })
      expect(sink.getRun(wake.runId)?.lifecycle).toBe('cancelled')
      expect(noticeReceipt(sink, r1)).toBe(false)
      expect(claimReceipt(sink, r1)).toBe(false)
      expect(wakeRefState(sink, CALLER_RUN, r1).covered).toBe(false)
      expect(inspectTask(sink, runRowById(sink, 'task-1')!).result?.delivery).toEqual({ state: 'pending' })

      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 8 })
      const rebuilt = activeWakes(sink)
      expect(rebuilt).toHaveLength(1)
      expect(rebuilt[0]!.lifecycle).toBe('recorded')
      expect(rebuilt[0]!.refs).toEqual([r2])
      expect(noticeReceipt(sink, r1)).toBe(false)
      expect(inspectTask(sink, runRowById(sink, 'task-1')!).result?.delivery).toEqual({ state: 'pending' })
    } finally { sink.close() }
  })

  it('keeps an already claimed ref consumed instead of resurrecting or re-receipting it', () => {
    const { sink, wakeRunId, keys } = twoTaskQueuedWake()
    try {
      expect(writeClaimReceipt(sink, keys.r1, 'task-1', AT + 5)).toEqual({ written: true, already: false })
      const recheck = recheckDelegationWakeBeforeDispatch(sink, wakeRunId, AT + 6, {
        canProveBaseline: (taskId) => taskId !== 'task-1'
      })
      expect(recheck).toMatchObject({ ok: true, wake: true, edited: true })
      expect(activeWakes(sink)[0]!.refs).toEqual([keys.r2])
      expect(claimReceipt(sink, keys.r1)).toBe(true)
      expect(noticeReceipt(sink, keys.r1)).toBe(false)
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 7 })
      expect(activeWakes(sink)[0]!.refs).toEqual([keys.r2])
      expect(inspectTask(sink, runRowById(sink, 'task-1')!).result?.delivery).toEqual({ state: 'confirmed' })
    } finally { sink.close() }
  })

  it('keeps an all-baseline-less wake fail-closed without receipting or editing it', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'one')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      const wake = activeWakes(sink)[0]!
      const r1 = resultRefKey('task-1', terminalEventForRun(sink, 'task-1')!.seq)
      expect(wake.refs).toEqual([r1])

      const recheck = recheckDelegationWakeBeforeDispatch(sink, wake.runId, AT + 3, {
        canProveBaseline: () => false
      })
      expect(recheck).toEqual({ ok: true, wake: true })
      expect(noticeReceipt(sink, r1)).toBe(false)
      expect(claimReceipt(sink, r1)).toBe(false)
      expect(activeWakes(sink)[0]!.refs).toEqual([r1])
      expect(wakeRefState(sink, CALLER_RUN, r1).wakeRunId).toBe(wake.runId)
    } finally { sink.close() }
  })
})
