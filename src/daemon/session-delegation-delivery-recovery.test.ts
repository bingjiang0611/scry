import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import type { AgentCallerIdentity } from '../shared/session-messaging'
import {
  awaitDelegation,
  buildWakeRecords,
  confirmDelegationResult,
  consumeDelegationBlocker,
  hasActiveDelegationWaiter,
  inspectTask,
  noticeReceipt,
  questionRefKey,
  resultRefKey,
  runRowById,
  syncDelegationDeliveriesForParent,
  terminalEventForRun,
  waitDelegationTask,
  wakeRefState
} from './session-delegation-delivery'

const AT = 1_700_000_000_000
const CALLER_SESSION = 'sess-a'
const TARGET_SESSION = 'sess-b'
const CALLER_RUN = 'run-parent'
const GRANT_ID = 'grant:g1'
const WORKSPACE = 'git:/w'
const PEER = `peer:${'c'.repeat(64)}`

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

interface FaultWorld {
  sink: EventSink
  userData: string
  failWhen(predicate: (command: { type: string; commandId: string }) => boolean, opts?: { once?: boolean; times?: number }): void
  clearFailure(): void
}

/** Real sink with a commit hook that simulates a rolled-back command receipt (like receipt-retry). */
function world(): FaultWorld {
  const userData = mkdtempSync(join(tmpdir(), 'scry-delegation-recovery-'))
  dirs.push(userData)
  let armed = false
  let remaining = 0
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
    if (armed && remaining > 0 && predicate?.(command)) {
      remaining -= 1
      if (remaining === 0) armed = false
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
    failWhen(next, opts) {
      predicate = next
      remaining = opts?.once === true ? 1 : (opts?.times ?? Number.POSITIVE_INFINITY)
      armed = true
    },
    clearFailure() {
      armed = false
      predicate = undefined
      remaining = 0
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

/**
 * A descendant orchestration run under a delegated task (the shape the delegation outbox or a
 * provider-native child uses). Submitted through the local run.submit path so the test does not
 * depend on the settled task still having an active agent identity.
 */
function submitNested(sink: EventSink, runId: string, parentRunId: string, at: number) {
  const payload = {
    runId,
    sessionKey: TARGET_SESSION,
    provider: 'claude',
    profile: null,
    cwd: '/w',
    promptPreview: `nested ${runId}`,
    claimMode: 'immediate',
    dispatchImmediately: true,
    origin: 'agent',
    parentRunId,
    permissionMode: 'auto_accept_edits',
    hop: 2,
    grantId: GRANT_ID,
    workspaceKey: WORKSPACE
  }
  return exec(sink, 'run.submit', `nested:${runId}`, payload, at)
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

function activeWakes(sink: EventSink) {
  return buildWakeRecords(sink, CALLER_RUN).filter((record) =>
    record.lifecycle !== 'cancelled' && record.refs.length > 0)
}

function wakePrompt(sink: EventSink, wakeRunId: string): string {
  const events = sink.listEvents().filter((row) =>
    row.runId === wakeRunId && (row.type === 'run.intent_recorded' || row.type === 'turn.began' || row.type === 'run.queue_edited'))
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const payload = events[index]!.payload as { userTextPreview?: string; promptPreview?: string }
    const text = payload.userTextPreview ?? payload.promptPreview
    if (typeof text === 'string' && text.length > 0) return text
  }
  return ''
}

function openedQuestionKey(sink: EventSink, taskId: string, runId: string, questionId: string): string {
  const event = sink.listEvents().find((row) =>
    row.type === 'run.question_opened' && row.runId === runId &&
    (row.payload as { questionId?: string }).questionId === questionId)
  if (!event) throw new Error(`question ${questionId} was not opened`)
  return questionRefKey(taskId, event.seq)
}

function wakeStopReceipts(sink: EventSink): Array<{ status: string }> {
  return sink.handle.db.prepare(
    `SELECT status FROM orch_command
      WHERE command_id LIKE 'delegation-wake-stop:%' ORDER BY rowid`
  ).all() as Array<{ status: string }>
}

describe('delegation delivery recovery while blocked', () => {
  it.each(['queued', 'recorded'])('withdraws a %s result until the last blocked descendant settles', (lifecycle) => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      if (lifecycle === 'recorded') expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 2).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 3 })
      const resultKey = resultRefKey('task-1', terminalEventForRun(sink, 'task-1')!.seq)
      const initial = activeWakes(sink)
      expect(initial).toHaveLength(1)
      expect(initial[0]!.lifecycle).toBe(lifecycle)
      expect(initial[0]!.refs).toEqual([resultKey])

      // An active descendant under the settled task makes its snapshot blocked. The own-run result
      // is progress, not the task's final consumable result, so the wake drops it while
      // only the open blockers remain deliverable.
      expect(submitNested(sink, 'task-nested', 'task-1', AT + 4).kind).toBe('accepted')
      expect(sink.getRun('task-nested')?.lifecycle).toBe('dispatched')
      expect(effect(sink, 'task-nested', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 5).kind).toBe('accepted')
      expect(effect(sink, 'task-nested', 'question_opened', { questionId: 'q2', questionKind: 'question' }, AT + 6).kind).toBe('accepted')
      const q1Key = openedQuestionKey(sink, 'task-1', 'task-nested', 'q1')
      const q2Key = openedQuestionKey(sink, 'task-1', 'task-nested', 'q2')

      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 7 })
      const mixed = activeWakes(sink)
      expect(mixed).toHaveLength(1)
      expect(mixed[0]!.lifecycle).toBe(lifecycle)
      expect(mixed[0]!.refs).toEqual(expect.arrayContaining([q1Key, q2Key]))
      expect(mixed[0]!.refs).not.toContain(resultKey)
      expect(mixed[0]!.refs).toHaveLength(2)
      expect(wakePrompt(sink, mixed[0]!.runId)).not.toContain('摘要=BODY')
      const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!)
      expect(snapshot.view.status).toBe('blocked')
      expect(snapshot.resultRunId).toBe('task-1')
      expect(snapshot.result).toBeUndefined()
      expect(snapshot.blockers.map((blocker) => blocker.key)).toEqual([q1Key, q2Key])
      expect(wakeRefState(sink, CALLER_RUN, resultKey)).toMatchObject({ covered: false })

      // A queued wake can be edited, a recorded one must be replaced. Both keep the sibling
      // blocker and leave the result pending for terminal delivery.
      expect(consumeDelegationBlocker(sink, CALLER_RUN, [q1Key], AT + 8)).toBe(1)
      expect(wakeRefState(sink, CALLER_RUN, q1Key).covered).toBe(true)
      const recovered = activeWakes(sink)
      expect(recovered).toHaveLength(1)
      expect(recovered[0]!.lifecycle).toBe(lifecycle)
      expect(recovered[0]!.refs).toEqual([q2Key])
      expect(wakeRefState(sink, CALLER_RUN, resultKey)).toMatchObject({ covered: false })

      // Consuming the second blocker leaves the task blocked without resurrecting the result as a
      // completed notice; the final result still waits for the descendant work to finish.
      expect(consumeDelegationBlocker(sink, CALLER_RUN, [q2Key], AT + 9)).toBe(1)
      expect(activeWakes(sink)).toEqual([])
      expect(wakeRefState(sink, CALLER_RUN, resultKey)).toMatchObject({ covered: false })

      expect(effect(sink, 'task-nested', 'settled', {}, AT + 10).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 11 })
      const terminal = activeWakes(sink)
      expect(terminal).toHaveLength(1)
      expect(terminal[0]!.lifecycle).toBe(lifecycle)
      expect(terminal[0]!.refs).toEqual([resultKey])
      expect(wakePrompt(sink, terminal[0]!.runId)).toContain('状态=完成')
      expect(wakePrompt(sink, terminal[0]!.runId)).toContain('摘要=BODY')
    } finally { sink.close() }
  })

  it('does not resurrect an already consumed result into the blocked task wake', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      const resultKey = resultRefKey('task-1', terminalEventForRun(sink, 'task-1')!.seq)
      const confirmed = confirmDelegationResult(sink, {
        taskId: 'task-1',
        parentRunId: CALLER_RUN,
        version: terminalEventForRun(sink, 'task-1')!.seq,
        resultRunId: 'task-1',
        now: AT + 2
      })
      expect(confirmed.confirmed).toBe(true)
      expect(wakeRefState(sink, CALLER_RUN, resultKey).covered).toBe(true)

      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 3).kind).toBe('accepted')
      expect(submitNested(sink, 'task-nested', 'task-1', AT + 4).kind).toBe('accepted')
      expect(effect(sink, 'task-nested', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 5).kind).toBe('accepted')
      expect(effect(sink, 'task-nested', 'question_opened', { questionId: 'q2', questionKind: 'question' }, AT + 6).kind).toBe('accepted')
      const q1Key = openedQuestionKey(sink, 'task-1', 'task-nested', 'q1')
      const q2Key = openedQuestionKey(sink, 'task-1', 'task-nested', 'q2')

      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 7 })
      const wakes = activeWakes(sink)
      expect(wakes).toHaveLength(1)
      expect(wakes[0]!.lifecycle).toBe('recorded')
      expect(wakes[0]!.refs).toEqual([q1Key, q2Key])
      expect(buildWakeRecords(sink, CALLER_RUN).every((record) => !record.refs.includes(resultKey))).toBe(true)

      expect(consumeDelegationBlocker(sink, CALLER_RUN, [q1Key], AT + 8)).toBe(1)
      const afterConsume = activeWakes(sink)
      expect(afterConsume).toHaveLength(1)
      expect(afterConsume[0]!.refs).toEqual([q2Key])
      expect(buildWakeRecords(sink, CALLER_RUN).every((record) => !record.refs.includes(resultKey))).toBe(true)
    } finally { sink.close() }
  })
})

describe('blocked wait requires durable blocker consumption before handle_blocker', () => {
  it.each([false, true])('returns a lone blocker once, then surfaces only a later approval (reopen=%s)', async (reopen) => {
    const { sink, userData } = world()
    let current = sink
    try {
      expect(submitTask(current, 'task-1').kind).toBe('accepted')
      expect(effect(current, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 1).kind).toBe('accepted')
      let clock = AT + 2
      const input = {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 100,
        waitForChange: async (budget: number) => { clock += budget + 1 },
        now: () => clock
      }
      expect(await waitDelegationTask(current, input)).toMatchObject({
        next: 'handle_blocker',
        task: { status: 'blocked', blocker: { questionId: 'q1' } }
      })
      expect(activeWakes(current)).toEqual([])
      if (reopen) {
        current.close()
        current = EventSink.open({ userDataDir: userData, authorizedActors: [PEER] })
      }
      expect(await waitDelegationTask(current, input)).toMatchObject({
        next: 'async', timedOut: true, task: { status: 'blocked' }
      })
      expect(effect(current, 'task-1', 'question_opened', { questionId: 'q2', questionKind: 'permission' }, ++clock).kind).toBe('accepted')
      expect(await awaitDelegation(current, input)).toMatchObject({
        next: 'end_turn',
        blocker: { kind: 'approval', questionId: 'q2' },
        task: { status: 'blocked', blocker: { kind: 'approval', questionId: 'q2' } }
      })
      expect(await waitDelegationTask(current, input)).toMatchObject({ next: 'async', timedOut: true })
      expect(activeWakes(current)).toEqual([])
    } finally { current.close() }
  })

  it('does not treat a dispatched wake as proof that a direct wait consumed the blocker', async () => {
    const { sink, failWhen, clearFailure } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 1).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      const wake = activeWakes(sink)[0]!
      expect(effect(sink, wake.runId, 'admitted_and_dispatched', {}, AT + 3).kind).toBe('accepted')
      let clock = AT + 4
      const input = {
        caller: { ...caller(), providerSessionKey: 'psess-wake', runId: wake.runId, hop: 1 },
        taskId: 'task-1',
        timeoutMs: 100,
        waitForChange: async (budget: number) => { clock += budget + 1 },
        now: () => clock
      }
      failWhen((command) => command.type === 'delegation.consume')
      expect(await waitDelegationTask(sink, input)).toMatchObject({ next: 'async', timedOut: true })
      expect(noticeReceipt(sink, wake.refs[0]!)).toBe(false)
      clearFailure()
      expect(await waitDelegationTask(sink, input)).toMatchObject({
        next: 'handle_blocker', task: { blocker: { questionId: 'q1' } }
      })
      expect(await waitDelegationTask(sink, input)).toMatchObject({ next: 'async', timedOut: true })
      expect(sink.getRun(wake.runId)?.lifecycle).toBe('dispatched')
    } finally { sink.close() }
  })

  it('recovers a single rejected wake cancellation receipt by retrying once instead of returning handle_blocker', async () => {
    const { sink, failWhen, clearFailure } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 1).kind).toBe('accepted')
      const q1Key = openedQuestionKey(sink, 'task-1', 'task-1', 'q1')

      failWhen((command) =>
        command.type === 'run.stop' && command.commandId.startsWith('delegation-wake-stop:'), { once: true })
      const waited = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async () => { throw new Error('one transient rejection must not wait') },
        now: () => AT + 2
      })
      clearFailure()
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited).toMatchObject({ timedOut: false, next: 'handle_blocker' })
      expect(wakeStopReceipts(sink).map((row) => row.status)).toEqual(['rejected', 'accepted'])
      expect(activeWakes(sink)).toEqual([])
      expect(wakeRefState(sink, CALLER_RUN, q1Key).covered).toBe(true)
      expect(noticeReceipt(sink, q1Key)).toBe(false)
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(false)

      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 3 })
      expect(activeWakes(sink)).toEqual([])
    } finally { sink.close() }
  })

  it('hands off to the bounded async wait when the blocker wake cancellation keeps being rejected', async () => {
    const { sink, failWhen, clearFailure } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 1).kind).toBe('accepted')
      const q1Key = openedQuestionKey(sink, 'task-1', 'task-1', 'q1')

      failWhen((command) =>
        command.type === 'run.stop' && command.commandId.startsWith('delegation-wake-stop:'))
      let clock = AT + 2
      let waits = 0
      const first = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async (budgetMs: number) => {
          waits += 1
          clock += budgetMs + 1
        },
        now: () => clock
      })
      if ('error' in first) throw new Error(first.error.message)
      expect(first).toMatchObject({ timedOut: true, next: 'async' })
      expect(waits).toBe(1)
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(false)
      expect(wakeStopReceipts(sink).map((row) => row.status)).toEqual(['rejected', 'rejected'])
      expect(noticeReceipt(sink, q1Key)).toBe(false)
      // The still-queued wake keeps the blocker in coverage, but that is not durable consumption.
      expect(wakeRefState(sink, CALLER_RUN, q1Key).covered).toBe(true)
      const held = activeWakes(sink)
      expect(held).toHaveLength(1)
      expect(held[0]!.lifecycle).toBe('queued')
      expect(held[0]!.refs).toEqual([q1Key])
      expect(first.wakeRunId).toBe(held[0]!.runId)

      clearFailure()
      const recovered = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async () => { throw new Error('blocker must not wait after recovery') },
        now: () => AT + 50
      })
      if ('error' in recovered) throw new Error(recovered.error.message)
      expect(recovered).toMatchObject({ timedOut: false, next: 'handle_blocker' })
      expect(wakeStopReceipts(sink).map((row) => row.status)).toEqual(['rejected', 'rejected', 'accepted'])
      expect(wakeRefState(sink, CALLER_RUN, q1Key).covered).toBe(true)
      expect(noticeReceipt(sink, q1Key)).toBe(false)
      expect(activeWakes(sink)).toEqual([])
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 51 })
      expect(activeWakes(sink)).toEqual([])
    } finally { sink.close() }
  })

  it('does not return handle_blocker while writes are indeterminate', async () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 1).kind).toBe('accepted')
      const q1Key = openedQuestionKey(sink, 'task-1', 'task-1', 'q1')
      const spy = vi.spyOn(sink, 'isWriteIndeterminate').mockReturnValue(true)
      try {
        let clock = AT + 2
        let waits = 0
        const waited = await waitDelegationTask(sink, {
          caller: caller(),
          taskId: 'task-1',
          timeoutMs: 10_000,
          waitForChange: async (budgetMs: number) => {
            waits += 1
            clock += budgetMs + 1
          },
          now: () => clock
        })
        if ('error' in waited) throw new Error(waited.error.message)
        expect(waited).toMatchObject({ timedOut: true, next: 'async' })
        expect(waits).toBe(1)
        expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(false)
        expect(noticeReceipt(sink, q1Key)).toBe(false)
        expect(wakeStopReceipts(sink)).toEqual([])
        expect(activeWakes(sink)).toEqual([])
      } finally {
        spy.mockRestore()
      }

      const recovered = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async () => { throw new Error('blocker must not wait after recovery') },
        now: () => AT + 50
      })
      if ('error' in recovered) throw new Error(recovered.error.message)
      expect(recovered).toMatchObject({ timedOut: false, next: 'handle_blocker' })
      expect(wakeRefState(sink, CALLER_RUN, q1Key).covered).toBe(true)
      expect(activeWakes(sink)).toEqual([])
    } finally { sink.close() }
  })
})
