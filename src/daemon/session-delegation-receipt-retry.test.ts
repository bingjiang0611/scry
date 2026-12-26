import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import type { AgentCallerIdentity } from '../shared/session-messaging'
import { submitAgentWake } from './agent-wake'
import {
  awaitDelegation,
  buildWakeRecords,
  cancelDelegationDeliveriesForGrant,
  claimReceipt,
  consumeDelegationBlocker,
  hasActiveDelegationWaiter,
  interruptDelegationTask,
  noticeReceipt,
  questionRefKey,
  readDelegationTask,
  recheckDelegationWakeBeforeDispatch,
  resultRefKey,
  syncDelegationDeliveriesForParent,
  terminalEventForRun,
  waitDelegationTask,
  wakeRefState,
  writeClaimReceipt
} from './session-delegation-delivery'

const AT = 1_700_000_000_000
const CALLER_SESSION = 'sess-a'
const TARGET_SESSION = 'sess-b'
const CALLER_RUN = 'run-parent'
const GRANT_ID = 'grant:g1'
const WORKSPACE = 'git:/w'
const PEER = `peer:${'b'.repeat(64)}`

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

/**
 * A real orchestration sink whose commit hook can simulate a non-fatal rollback. The sink's own
 * `rejectAfterRollback` path writes the rejected command receipt, so tests exercise the sticky
 * receipt lifecycle instead of a synthetic execute override.
 */
function world(): FaultWorld {
  const userData = mkdtempSync(join(tmpdir(), 'scry-delegation-receipt-'))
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

function submitTask(
  sink: EventSink,
  runId: string,
  opts: { queued?: boolean; at?: number; sessionKey?: string; grantId?: string } = {}
) {
  const sessionKey = opts.sessionKey ?? TARGET_SESSION
  const grantId = opts.grantId ?? GRANT_ID
  const payload = {
    runId,
    sessionKey,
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
    grantId,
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
      grantId,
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

function activeWakeRecords(sink: EventSink) {
  return buildWakeRecords(sink, CALLER_RUN).filter((record) =>
    record.lifecycle !== 'cancelled' && record.refs.length > 0)
}

function wakeCommandId(parentRunId: string, generation: number): string {
  return `agent-wake:delegation:${parentRunId}:${generation}`
}

describe('delegation receipt retry lifecycle', () => {
  it('recovers a replaced delegation wake after a rolled-back submit receipt', () => {
    const { sink, userData, failWhen, clearFailure } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 3).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'one')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      const first = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(first.lifecycle).toBe('recorded')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 10).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 11).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-2', 'two')

      failWhen((command) =>
        command.type === 'run.submit' && command.commandId.startsWith('agent-wake:delegation:'), { once: true })
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 12 })
      clearFailure()

      const base = wakeCommandId(CALLER_RUN, 2)
      expect(sink.getReceipt(base, 'system')?.status).toBe('rejected')
      const active = activeWakeRecords(sink)
      expect(active).toHaveLength(1)
      expect(active[0]!.lifecycle).not.toBe('cancelled')
      expect(active[0]!.refs.some((key) => key.includes('task-1'))).toBe(true)
      expect(active[0]!.refs.some((key) => key.includes('task-2'))).toBe(true)
      expect(sink.getReceipt(`${base}:1`, 'system')?.status).toBe('accepted')

      // Repeated delivery must not create another wake or re-consume the recovered refs.
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 13 })
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 14 })
      const afterRepeat = activeWakeRecords(sink)
      expect(afterRepeat).toHaveLength(1)
      expect(afterRepeat[0]!.runId).toBe(active[0]!.runId)
      expect(afterRepeat[0]!.refs).toEqual(active[0]!.refs)
      expect(sink.getReceipt(`${base}:2`, 'system')).toBeUndefined()
    } finally { sink.close() }
  })

  it('recovers when a retry payload differs from the rolled-back receipt', () => {
    const { sink, userData, failWhen, clearFailure } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(submitTask(sink, 'task-3', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 3).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'one')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      expect(buildWakeRecords(sink, CALLER_RUN)[0]!.lifecycle).toBe('recorded')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 10).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 11).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-2', 'two')

      failWhen((command) =>
        command.type === 'run.submit' && command.commandId.startsWith('agent-wake:delegation:'))
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 12 })
      clearFailure()
      const base = wakeCommandId(CALLER_RUN, 2)
      expect(sink.getReceipt(base, 'system')?.status).toBe('rejected')

      // A third result changes the replacement payload, which would make the old command id a
      // sticky command_payload_conflict if the retry kept reusing it.
      expect(effect(sink, 'task-3', 'dispatched', {}, AT + 20).kind).toBe('accepted')
      expect(effect(sink, 'task-3', 'settled', {}, AT + 21).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-3', 'three')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 22 })

      const active = activeWakeRecords(sink)
      expect(active).toHaveLength(1)
      expect(active[0]!.refs.some((key) => key.includes('task-1'))).toBe(true)
      expect(active[0]!.refs.some((key) => key.includes('task-2'))).toBe(true)
      expect(active[0]!.refs.some((key) => key.includes('task-3'))).toBe(true)
      expect(sink.getReceipt(`${base}:2`, 'system')?.status).toBe('accepted')
    } finally { sink.close() }
  })

  it('keeps a consumed blocker covered when the notice receipt write rolls back', () => {
    const { sink, failWhen, clearFailure } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'question_opened', { questionId: 'q2', questionKind: 'question' }, AT + 4).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      const opened = sink.listEvents().filter((event) => event.type === 'run.question_opened')
      const q1Key = questionRefKey('task-1', opened.find((event) => event.runId === 'task-1')!.seq)
      const q2Key = questionRefKey('task-2', opened.find((event) => event.runId === 'task-2')!.seq)
      expect(wake.refs).toEqual(expect.arrayContaining([q1Key, q2Key]))

      failWhen((command) =>
        command.type === 'delegation.consume' && command.commandId.startsWith('delegation-notice:'))
      const consumed = consumeDelegationBlocker(sink, CALLER_RUN, [q1Key], AT + 6)
      clearFailure()

      expect(consumed).toBe(1)
      expect(sink.getReceipt(`delegation-notice:${q1Key}`, 'system')?.status).toBe('rejected')
      const active = activeWakeRecords(sink)
      expect(active).toHaveLength(1)
      expect(active[0]!.refs).toEqual([q2Key])
      expect(active[0]!.refs).not.toContain(q1Key)
      expect(wakeRefState(sink, CALLER_RUN, q1Key).covered).toBe(true)

      // A later sync must not rebuild the consumed blocker into the wake again.
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 7 })
      const afterRepeat = activeWakeRecords(sink)
      expect(afterRepeat).toHaveLength(1)
      expect(afterRepeat[0]!.refs).toEqual([q2Key])
    } finally { sink.close() }
  })

  it('retries a queued wake edit past more than eight rolled-back attempts', () => {
    const { sink, userData, failWhen, clearFailure } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 4).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'one')
      finalizeText(sink, userData, 'task-2', 'two')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      expect(wake.refs).toHaveLength(2)
      const aKey = wake.refs.find((key) => key.includes('task-1'))!
      const bKey = wake.refs.find((key) => key.includes('task-2'))!
      expect(writeClaimReceipt(sink, bKey, 'task-2', AT + 5)).toEqual({ written: true, already: false })

      let editAttempts = 0
      failWhen((command) => {
        if (command.type !== 'run.queue_edit') return false
        editAttempts += 1
        return true
      })
      for (let index = 0; index < 9; index += 1) {
        const before = editAttempts
        const check = recheckDelegationWakeBeforeDispatch(sink, wake.runId, AT + 10 + index)
        expect(editAttempts - before).toBeLessThanOrEqual(1)
        expect(check).toMatchObject({ ok: false, wake: true, reason: 'delegation_wake_recheck_failed' })
      }
      clearFailure()
      const recovered = recheckDelegationWakeBeforeDispatch(sink, wake.runId, AT + 30)
      expect(recovered).toMatchObject({ ok: true, wake: true, edited: true })
      expect(buildWakeRecords(sink, CALLER_RUN)[0]!.refs).toEqual([aKey])
    } finally { sink.close() }
  })

  it('confirms a delegation result after a rolled-back claim receipt', () => {
    const { sink, userData, failWhen, clearFailure } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'body')
      const version = terminalEventForRun(sink, 'task-1')!.seq
      const refKey = resultRefKey('task-1', version)

      failWhen((command) =>
        command.type === 'delegation.consume' && command.commandId.startsWith('delegation-claim:'))
      const first = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 5 })
      clearFailure()
      if ('error' in first) throw new Error(first.error.message)
      expect(first.confirmed).toBe(false)
      expect(first.result).toBeUndefined()
      const base = `delegation-claim:${refKey}`
      expect(sink.getReceipt(base, 'system')?.status).toBe('rejected')
      expect(sink.getReceipt(`${base}:1`, 'system')?.status).toBe('rejected')

      const second = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 6 })
      if ('error' in second) throw new Error(second.error.message)
      expect(second.confirmed).toBe(true)
      expect(second.alreadyConfirmed).toBeUndefined()
      expect(second.result?.text).toBe('body')
      expect(claimReceipt(sink, refKey)).toBe(true)
      expect(sink.getReceipt(`${base}:2`, 'system')?.status).toBe('accepted')

      const third = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 7 })
      if ('error' in third) throw new Error(third.error.message)
      expect(third.confirmed).toBe(false)
      expect(third.alreadyConfirmed).toBe(true)
      expect(third.result?.delivery.state).toBe('confirmed')
      const consumed = sink.listEvents().filter((event) =>
        event.type === 'delegation.consumed' && (event.payload as { refKey?: string }).refKey === refKey)
      expect(consumed).toHaveLength(1)
    } finally { sink.close() }
  })

  it('withholds the result body and keeps the async wake when claim receipts keep rolling back', () => {
    const { sink, userData, failWhen, clearFailure } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'secret body')
      const version = terminalEventForRun(sink, 'task-1')!.seq
      const refKey = resultRefKey('task-1', version)
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      expect(activeWakeRecords(sink)[0]!.refs).toEqual([refKey])

      failWhen((command) =>
        command.type === 'delegation.consume' && command.commandId.startsWith('delegation-claim:'))
      const read = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 3 })
      clearFailure()
      if ('error' in read) throw new Error(read.error.message)
      expect(read.confirmed).toBe(false)
      expect(read.result).toBeUndefined()
      expect(read.task.result).toBeUndefined()
      expect(JSON.stringify(read)).not.toContain('secret body')
      expect(claimReceipt(sink, refKey)).toBe(false)
      const base = `delegation-claim:${refKey}`
      expect(sink.getReceipt(base, 'system')?.status).toBe('rejected')
      expect(sink.getReceipt(`${base}:1`, 'system')?.status).toBe('rejected')
      expect(activeWakeRecords(sink)[0]!.refs).toEqual([refKey])
    } finally { sink.close() }
  })

  it('hands a waited result to async delivery when its claim receipt cannot be written', async () => {
    const { sink, userData, failWhen, clearFailure } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'secret body')
      const version = terminalEventForRun(sink, 'task-1')!.seq
      const refKey = resultRefKey('task-1', version)
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      expect(activeWakeRecords(sink)[0]!.refs).toEqual([refKey])

      failWhen((command) =>
        command.type === 'delegation.consume' && command.commandId.startsWith('delegation-claim:'))
      let waits = 0
      const waited = await awaitDelegation(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        now: () => AT + 3,
        waitForChange: async () => { waits += 1 }
      })
      clearFailure()
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited).toMatchObject({ timedOut: false, next: 'async' })
      expect(waited.result).toBeUndefined()
      expect(waited.task.result).toBeUndefined()
      expect(JSON.stringify(waited)).not.toContain('secret body')
      expect(waits).toBe(0)
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(false)
      expect(claimReceipt(sink, refKey)).toBe(false)
      expect(activeWakeRecords(sink)[0]!.refs).toEqual([refKey])
    } finally { sink.close() }
  })

  it('does not resurrect an interrupted settled task when its notice receipt rolls back', () => {
    const { sink, userData, failWhen, clearFailure } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 4).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'one')
      finalizeText(sink, userData, 'task-2', 'two')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      expect(wake.refs).toHaveLength(2)
      const task1Key = wake.refs.find((key) => key.includes('task-1'))!
      const task2Key = wake.refs.find((key) => key.includes('task-2'))!

      failWhen((command) =>
        command.type === 'delegation.consume' && command.commandId === `delegation-notice:${task1Key}`)
      const reply = interruptDelegationTask(sink, {
        caller: caller(), taskId: 'task-1', requestRunStop: () => true, now: AT + 6
      })
      clearFailure()
      expect(reply.ok).toBe(true)
      if (!reply.ok) throw new Error(reply.message)
      expect(reply.outcome.wakeCancelled).toBe(1)
      expect(sink.getReceipt(`delegation-notice:${task1Key}`, 'system')?.status).toBe('rejected')

      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 7 })
      const active = activeWakeRecords(sink)
      expect(active).toHaveLength(1)
      expect(active[0]!.refs).toEqual([task2Key])
      expect(active[0]!.refs).not.toContain(task1Key)
      expect(wakeRefState(sink, CALLER_RUN, task1Key).covered).toBe(true)
      expect(noticeReceipt(sink, task1Key)).toBe(false)
    } finally { sink.close() }
  })

  it('does not partially edit a queued wake when one of two task notice receipts rolls back', () => {
    const { sink, userData, failWhen, clearFailure } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q2', questionKind: 'question' }, AT + 4).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 5).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-2', 'two')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 6 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      const opened = sink.listEvents().filter((event) =>
        event.type === 'run.question_opened' && event.runId === 'task-1')
      const q1Key = questionRefKey('task-1', opened[0]!.seq)
      const q2Key = questionRefKey('task-1', opened[1]!.seq)
      const task2Key = resultRefKey('task-2', terminalEventForRun(sink, 'task-2')!.seq)
      expect(wake.refs).toEqual(expect.arrayContaining([q1Key, q2Key, task2Key]))

      failWhen((command) =>
        command.type === 'delegation.consume' && command.commandId === `delegation-notice:${q2Key}`)
      const reply = interruptDelegationTask(sink, {
        caller: caller(), taskId: 'task-1', requestRunStop: () => true, now: AT + 7
      })
      clearFailure()
      expect(reply.ok).toBe(true)
      if (!reply.ok) throw new Error(reply.message)
      expect(sink.getRun('task-1')?.stopState).toBe('requested')
      expect(sink.getReceipt(`delegation-notice:${q1Key}`, 'system')?.status).toBe('accepted')
      expect(sink.getReceipt(`delegation-notice:${q2Key}`, 'system')?.status).toBe('rejected')

      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 8 })
      const active = activeWakeRecords(sink)
      expect(active).toHaveLength(1)
      expect(active[0]!.refs).toEqual([task2Key])
      expect(wakeRefState(sink, CALLER_RUN, q1Key).covered).toBe(true)
      expect(wakeRefState(sink, CALLER_RUN, q2Key).covered).toBe(true)
      expect(noticeReceipt(sink, q1Key)).toBe(true)
      expect(noticeReceipt(sink, q2Key)).toBe(false)
    } finally { sink.close() }
  })

  it('keeps a sibling deliverable when a revoked task notice receipt rolls back', () => {
    const { sink, userData, failWhen, clearFailure } = world()
    try {
      expect(exec(sink, 'session.create', 'sess-c', {
        sessionKey: 'sess-c', provider: 'claude', profile: null, cwd: '/w'
      }).kind).toBe('accepted')
      expect(exec(sink, 'session_message.grant', 'g2', {
        grantId: 'grant:g2', callerSessionKey: CALLER_SESSION, targetSessionKey: 'sess-c'
      }).kind).toBe('accepted')
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { sessionKey: 'sess-c', grantId: 'grant:g2', at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 3).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'one')
      finalizeText(sink, userData, 'task-2', 'two')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      expect(wake.refs).toHaveLength(2)
      const task1Key = wake.refs.find((key) => key.includes('task-1'))!
      const task2Key = wake.refs.find((key) => key.includes('task-2'))!

      expect(exec(sink, 'session_message.revoke', 'revoke-g1-rollback', { grantId: GRANT_ID }, AT + 5).kind).toBe('accepted')
      failWhen((command) =>
        command.type === 'delegation.consume' && command.commandId === `delegation-notice:${task1Key}`)
      expect(cancelDelegationDeliveriesForGrant(sink, GRANT_ID, AT + 6)).toBe(1)
      clearFailure()
      expect(sink.getReceipt(`delegation-notice:${task1Key}`, 'system')?.status).toBe('rejected')

      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 7 })
      const active = activeWakeRecords(sink)
      expect(active).toHaveLength(1)
      expect(active[0]!.refs).toEqual([task2Key])
      expect(active[0]!.refs).not.toContain(task1Key)

      expect(exec(sink, 'session_message.revoke', 'revoke-g2-rollback', { grantId: 'grant:g2' }, AT + 8).kind).toBe('accepted')
      expect(cancelDelegationDeliveriesForGrant(sink, 'grant:g2', AT + 9)).toBe(1)
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 10 })
      expect(activeWakeRecords(sink)).toEqual([])
      expect(wakeRefState(sink, CALLER_RUN, task1Key).covered).toBe(true)
      expect(wakeRefState(sink, CALLER_RUN, task2Key).covered).toBe(true)
    } finally { sink.close() }
  })

  it('does not report a rejected duplicate wake receipt as recorded', () => {
    const { sink, failWhen, clearFailure } = world()
    try {
      const wake = {
        taskId: 'probe-task',
        sessionKey: TARGET_SESSION,
        provider: 'claude',
        profile: null,
        cwd: '/w',
        prompt: 'wake probe'
      }
      failWhen((command) => command.type === 'run.submit' && command.commandId === 'agent-wake:probe-task', { once: true })
      const failed = submitAgentWake(sink, wake, AT + 100)
      clearFailure()
      expect(failed.status).toBe('unavailable')
      expect(sink.getReceipt('agent-wake:probe-task', 'system')?.status).toBe('rejected')

      const duplicate = submitAgentWake(sink, wake, AT + 101)
      expect(duplicate.status).toBe('unavailable')
      expect(sink.listEvents().filter((event) => event.type === 'run.intent_recorded' && event.sessionKey === TARGET_SESSION)).toEqual([])
    } finally { sink.close() }
  })

  it('durably consumes a blocker returned without a queued wake after a rolled-back notice receipt', async () => {
    const { sink, failWhen, clearFailure } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 3).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      const occupied = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(effect(sink, occupied.runId, 'admitted_and_dispatched', {}, AT + 5).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 6).kind).toBe('accepted')
      const opened = sink.listEvents().find((event) => event.type === 'run.question_opened' && event.runId === 'task-1')!
      const blockKey = questionRefKey('task-1', opened.seq)

      failWhen((command) =>
        command.type === 'delegation.consume' && command.commandId.startsWith('delegation-notice:'), { once: true })
      const waited = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async () => { throw new Error('blocker must not wait') },
        now: () => AT + 7
      })
      clearFailure()
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited).toMatchObject({ timedOut: false, next: 'handle_blocker' })
      const base = `delegation-notice:${blockKey}`
      expect(sink.getReceipt(base, 'system')?.status).toBe('rejected')
      expect(sink.getReceipt(`${base}:1`, 'system')?.status).toBe('accepted')
      expect(noticeReceipt(sink, blockKey)).toBe(true)

      expect(effect(sink, occupied.runId, 'settled', {}, AT + 50).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 51 })
      expect(activeWakeRecords(sink).filter((record) => record.refs.includes(blockKey))).toEqual([])
      const consumed = sink.listEvents().filter((event) =>
        event.type === 'delegation.consumed' && (event.payload as { refKey?: string }).refKey === blockKey)
      expect(consumed).toHaveLength(1)
    } finally { sink.close() }
  })

  it('keeps the returned blocker consumed and its sibling queued when notice and cancel receipts both roll back', async () => {
    const { sink, userData, failWhen, clearFailure } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 4).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-2', 'two')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      const q1Key = wake.refs.find((key) => key.startsWith('question:'))!
      const task2Key = wake.refs.find((key) => key.startsWith('result:'))!
      expect(wake.refs).toEqual([q1Key, task2Key])

      failWhen((command) =>
        (command.type === 'delegation.consume' && command.commandId.startsWith('delegation-notice:')) ||
        (command.type === 'run.stop' && command.commandId.startsWith('delegation-wake-stop:')), { times: 2 })
      const waited = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async () => { throw new Error('blocker must not wait') },
        now: () => AT + 6
      })
      clearFailure()
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited).toMatchObject({ timedOut: false, next: 'handle_blocker' })
      const active = activeWakeRecords(sink)
      expect(active).toHaveLength(1)
      expect(active[0]!.lifecycle).toBe('queued')
      expect(active[0]!.refs).toEqual([task2Key])
      expect(noticeReceipt(sink, q1Key)).toBe(true)
      const statuses = (sink.handle.db.prepare(
        `SELECT status FROM orch_command
          WHERE command_id LIKE 'delegation-notice:%' OR command_id LIKE 'delegation-wake-stop:%'
          ORDER BY rowid`
      ).all() as Array<{ status: string }>).map((row) => row.status)
      expect(statuses).toContain('rejected')
      expect(statuses).toContain('accepted')
    } finally { sink.close() }
  })

  it('retries a rolled-back queued wake cancel after a restart instead of trusting a rejected duplicate', () => {
    const fault = world()
    let sink = fault.sink
    let active = true
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, fault.userData, 'task-1', 'body')
      const refKey = resultRefKey('task-1', terminalEventForRun(sink, 'task-1')!.seq)
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake).toMatchObject({ lifecycle: 'queued', refs: [refKey] })
      expect(writeClaimReceipt(sink, refKey, 'task-1', AT + 3)).toEqual({ written: true, already: false })

      fault.failWhen((command) =>
        command.type === 'run.stop' && command.commandId.startsWith('delegation-wake-stop:'), { once: true })
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      const cancelReceipts = (): Array<{ status: string }> => sink.handle.db.prepare(
        `SELECT status FROM orch_command
          WHERE command_id LIKE 'delegation-wake-stop:%' ORDER BY rowid`
      ).all() as Array<{ status: string }>
      expect(cancelReceipts().map((row) => row.status)).toEqual(['rejected'])
      expect(sink.getRun(wake.runId)?.lifecycle).toBe('queued')

      sink.close()
      active = false
      sink = EventSink.open({ userDataDir: fault.userData, authorizedActors: [PEER] })
      active = true
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
      expect(sink.getRun(wake.runId)?.lifecycle).toBe('cancelled')
      expect(cancelReceipts().map((row) => row.status)).toEqual(['rejected', 'accepted'])
      expect(buildWakeRecords(sink, CALLER_RUN)[0]).toMatchObject({
        lifecycle: 'cancelled',
        cancelReason: `delegation_result_consumed:${refKey}`
      })
    } finally { if (active) sink.close() }
  })

  it('retries a rolled-back queued wake cancel past more than eight rejected attempts', () => {
    const { sink, userData, failWhen, clearFailure } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'body')
      const refKey = resultRefKey('task-1', terminalEventForRun(sink, 'task-1')!.seq)
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      expect(writeClaimReceipt(sink, refKey, 'task-1', AT + 3)).toEqual({ written: true, already: false })

      let failures = 0
      failWhen((command) => {
        if (command.type !== 'run.stop' || !command.commandId.startsWith('delegation-wake-stop:')) return false
        failures += 1
        return failures <= 9
      })
      for (let index = 0; index < 9; index += 1) {
        syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 10 + index })
      }
      clearFailure()
      expect(sink.getRun(wake.runId)?.lifecycle).toBe('queued')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 20 })
      expect(sink.getRun(wake.runId)?.lifecycle).toBe('cancelled')
      const statuses = (sink.handle.db.prepare(
        `SELECT status FROM orch_command
          WHERE command_id LIKE 'delegation-wake-stop:%' ORDER BY rowid`
      ).all() as Array<{ status: string }>).map((row) => row.status)
      expect(statuses).toHaveLength(10)
      expect(statuses.slice(0, 9).every((status) => status === 'rejected')).toBe(true)
      expect(statuses[9]).toBe('accepted')
    } finally { sink.close() }
  })

  it('retries a rolled-back recorded wake cancel without duplicating or wedging the replacement', () => {
    const { sink, userData, failWhen, clearFailure } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(submitTask(sink, 'task-3', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 2).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'one')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 3).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      const first = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(first.lifecycle).toBe('recorded')
      expect(first.refs).toHaveLength(1)

      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 10).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 11).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-2', 'two')
      failWhen((command) =>
        command.type === 'run.effect_result' && command.commandId.startsWith('delegation-wake-stop:'), { once: true })
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 12 })
      clearFailure()
      expect(sink.getRun(first.runId)?.lifecycle).toBe('recorded')

      // The same timestamp replays the rejected receipt as a duplicate; it must not be trusted as
      // a cancellation, or a replacement would be recorded while the old wake is still live.
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 12 })
      expect(sink.getRun(first.runId)?.lifecycle).toBe('cancelled')
      let active = activeWakeRecords(sink)
      expect(active).toHaveLength(1)
      expect(active[0]!.refs.some((key) => key.includes('task-1'))).toBe(true)
      expect(active[0]!.refs.some((key) => key.includes('task-2'))).toBe(true)
      expect(sink.getRun(active[0]!.runId)?.lifecycle).toBe('recorded')
      const secondWake = active[0]!

      // A retry at a later timestamp must reuse the same command payload instead of hitting a
      // sticky command_payload_conflict; the old wake is cancelled before the replacement starts.
      expect(effect(sink, 'task-3', 'dispatched', {}, AT + 20).kind).toBe('accepted')
      expect(effect(sink, 'task-3', 'settled', {}, AT + 21).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-3', 'three')
      failWhen((command) =>
        command.type === 'run.effect_result' && command.commandId.startsWith('delegation-wake-stop:'), { once: true })
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 22 })
      clearFailure()
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 23 })
      expect(sink.getRun(secondWake.runId)?.lifecycle).toBe('cancelled')
      active = activeWakeRecords(sink)
      expect(active).toHaveLength(1)
      expect(active[0]!.runId).not.toBe(secondWake.runId)
      expect(active[0]!.refs.some((key) => key.includes('task-1'))).toBe(true)
      expect(active[0]!.refs.some((key) => key.includes('task-2'))).toBe(true)
      expect(active[0]!.refs.some((key) => key.includes('task-3'))).toBe(true)
      expect(sink.getRun(active[0]!.runId)?.lifecycle).toBe('recorded')
      const statuses = (sink.handle.db.prepare(
        `SELECT status FROM orch_command
          WHERE command_id LIKE 'delegation-wake-stop:%' ORDER BY rowid`
      ).all() as Array<{ status: string }>).map((row) => row.status)
      expect(statuses).toEqual(['rejected', 'accepted', 'rejected', 'accepted'])
    } finally { sink.close() }
  })

  it('bounds rejected blocker notice retries with the wait deadline instead of spinning and keeps the sibling deliverable', async () => {
    const { sink, userData, failWhen, clearFailure } = world()
    const previousExecute = sink.execute
    let noticeAttempts = 0
    const sentinel = new Error('sentinel: blocker notice retry did not yield')
    sink.execute = ((command, extras) => {
      if (command.type === 'delegation.consume' && command.commandId.startsWith('delegation-notice:')) {
        noticeAttempts += 1
        if (noticeAttempts >= 5) throw sentinel
      }
      return previousExecute(command, extras)
    }) as EventSink['execute']
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 4).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-2', 'two')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      const q1Key = wake.refs.find((key) => key.startsWith('question:'))!
      const task2Key = wake.refs.find((key) => key.startsWith('result:'))!
      expect(wake.refs).toEqual([q1Key, task2Key])

      failWhen((command) =>
        (command.type === 'delegation.consume' && command.commandId.startsWith('delegation-notice:')) ||
        (command.type === 'run.stop' && command.commandId.startsWith('delegation-wake-stop:')))

      let clock = AT + 6
      const waitForChange = async (budgetMs: number): Promise<void> => { clock += budgetMs + 1 }
      const first = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange,
        now: () => clock
      })
      expect('error' in first).toBe(false)
      if ('error' in first) throw new Error(first.error.message)
      expect(first).toMatchObject({ timedOut: true, next: 'async' })
      expect(noticeAttempts).toBe(2)
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(false)

      // Rejected receipts left by an earlier wait are history, not permission to spin again.
      clock = AT + 30
      const second = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange,
        now: () => clock
      })
      if ('error' in second) throw new Error(second.error.message)
      expect(second).toMatchObject({ timedOut: true, next: 'async' })
      expect(noticeAttempts).toBe(4)
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(false)
      expect(activeWakeRecords(sink)[0]!.refs).toEqual([q1Key, task2Key])

      clearFailure()
      sink.execute = previousExecute as EventSink['execute']
      clock = AT + 60
      const recovered = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async () => { throw new Error('blocker must not wait') },
        now: () => clock
      })
      if ('error' in recovered) throw new Error(recovered.error.message)
      expect(recovered).toMatchObject({ timedOut: false, next: 'handle_blocker' })
      expect(noticeReceipt(sink, q1Key)).toBe(true)
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(false)
      const active = activeWakeRecords(sink)
      expect(active).toHaveLength(1)
      expect(active[0]!.refs).toEqual([task2Key])

      const read = readDelegationTask(sink, { caller: caller(), taskId: 'task-2', now: AT + 70 })
      if ('error' in read) throw new Error(read.error.message)
      expect(read.confirmed).toBe(true)
      expect(read.result?.text).toBe('two')
    } finally {
      clearFailure()
      sink.execute = previousExecute as EventSink['execute']
      sink.close()
    }
  })

  it('cancels a wait whose blocker notice receipts keep rolling back and retries after recovery without losing the sibling', async () => {
    const { sink, userData, failWhen, clearFailure } = world()
    const previousExecute = sink.execute
    let noticeAttempts = 0
    const sentinel = new Error('sentinel: aborted wait retried a rejected notice synchronously')
    sink.execute = ((command, extras) => {
      if (command.type === 'delegation.consume' && command.commandId.startsWith('delegation-notice:')) {
        noticeAttempts += 1
        if (noticeAttempts >= 3) throw sentinel
      }
      return previousExecute(command, extras)
    }) as EventSink['execute']
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 4).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-2', 'two')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      const q1Key = wake.refs.find((key) => key.startsWith('question:'))!
      const task2Key = wake.refs.find((key) => key.startsWith('result:'))!
      expect(wake.refs).toEqual([q1Key, task2Key])

      failWhen((command) =>
        (command.type === 'delegation.consume' && command.commandId.startsWith('delegation-notice:')) ||
        (command.type === 'run.stop' && command.commandId.startsWith('delegation-wake-stop:')))

      const controller = new AbortController()
      let waits = 0
      const waited = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        signal: controller.signal,
        waitForChange: async () => {
          waits += 1
          controller.abort()
          const error = new Error('aborted')
          error.name = 'AbortError'
          throw error
        },
        now: () => AT + 6
      })
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited).toMatchObject({ timedOut: false, aborted: true, next: 'async' })
      expect(noticeAttempts).toBe(2)
      expect(waits).toBe(1)
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(false)
      expect(activeWakeRecords(sink)[0]!.refs).toEqual([q1Key, task2Key])

      clearFailure()
      sink.execute = previousExecute as EventSink['execute']
      const retried = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async () => { throw new Error('blocker must not wait') },
        now: () => AT + 20
      })
      if ('error' in retried) throw new Error(retried.error.message)
      expect(retried).toMatchObject({ timedOut: false, next: 'handle_blocker' })
      expect(noticeReceipt(sink, q1Key)).toBe(true)
      expect(activeWakeRecords(sink)[0]!.refs).toEqual([task2Key])
    } finally {
      clearFailure()
      sink.execute = previousExecute as EventSink['execute']
      sink.close()
    }
  })
})
