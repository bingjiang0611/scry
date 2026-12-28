import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { pruneOrchestrationInDb } from '../host-runtime/orchestration/orchestration-retention'
import type { AgentCallerIdentity } from '../shared/session-messaging'
import {
  awaitDelegation,
  buildWakeRecords,
  cancelDelegationDeliveriesForGrant,
  cancelDelegationDeliveriesForTask,
  confirmDelegationResult,
  consumeDelegationBlocker,
  hasActiveDelegationWaiter,
  interruptDelegationTask,
  isWakeRunCancellable,
  noticeReceipt,
  NOTICE_RECEIPT_PREFIX,
  questionRefKey,
  readDelegationTask,
  resultRefKey,
  recheckDelegationWakeBeforeDispatch,
  releaseDelegationWaiter,
  reserveDelegationWaiter,
  syncDelegationDeliveries,
  syncDelegationDeliveriesForParent,
  terminalEventForRun,
  waitDelegationTask,
  writeClaimReceipt,
  writeNoticeReceipt,
  MAX_WAKE_REFS
} from './session-delegation-delivery'
import { inspectTask, runRowById, wakeRefState } from './session-delegation-model'
import { submitAgentWake } from './agent-wake'
import { attachDaemonOrchestrationAuthority } from './orchestration-authority'
import { ConversationStore } from '../main/conversation-store'
import { RunRegistry } from '../main/run-registry'

const AT = 1_700_000_000_000
const CALLER_SESSION = 'sess-a'
const TARGET_SESSION = 'sess-b'
const CALLER_RUN = 'run-parent'
const GRANT_ID = 'grant:g1'
const WORKSPACE = 'git:/w'
const PEER = `peer:${'b'.repeat(64)}`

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
  const userData = mkdtempSync(join(tmpdir(), 'scry-delegation-'))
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

function submitTask(
  sink: EventSink,
  runId: string,
  opts: { queued?: boolean; parentRunId?: string; at?: number; sessionKey?: string; grantId?: string } = {}
) {
  const parentRunId = opts.parentRunId ?? CALLER_RUN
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
    parentRunId,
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
      runId: parentRunId,
      hop: 0,
      grantId,
      permissionMode: 'auto_accept_edits',
      workspaceKey: WORKSPACE
    }
  } as never)
}

function addTargetSession(sink: EventSink, sessionKey: string, grantId: string): void {
  expect(exec(sink, 'session.create', sessionKey, {
    sessionKey, provider: 'claude', profile: null, cwd: '/w'
  }).kind).toBe('accepted')
  expect(exec(sink, 'session_message.grant', grantId.replace(/^grant:/, ''), {
    grantId, callerSessionKey: CALLER_SESSION, targetSessionKey: sessionKey
  }).kind).toBe('accepted')
}

function submitUserRun(sink: EventSink, runId: string, opts: { queued?: boolean; at?: number; sessionKey?: string } = {}) {
  return exec(sink, 'run.submit', `user:${runId}`, {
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

function openLateQuestion(sink: EventSink, runId: string, questionId: string, openedSeq: number): void {
  sink.handle.db.prepare(
    `INSERT INTO orch_p_interaction (run_id, question_id, kind, source, state, opened_seq)
     VALUES (?, ?, 'question', 'provider', 'open', ?)`
  ).run(runId, questionId, openedSeq)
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

describe('C2 delegation result delivery', () => {
  it('wakes once per result and merges a second result into the queued wake', () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(sink.getRun('task-1')?.lifecycle).toBe('dispatched')
      effect(sink, 'task-1', 'settled')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 1 })
      let records = buildWakeRecords(sink, CALLER_RUN)
      expect(records).toHaveLength(1)
      const wakeRunId = records[0]!.runId
      expect(records[0]!.refs).toHaveLength(1)
      expect(wakePrompt(sink, wakeRunId)).toContain('task-1')
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('queued')
      expect(sink.getRun(wakeRunId)).toMatchObject({ origin: 'agent', parentRunId: CALLER_RUN })

      expect(submitTask(sink, 'task-2', { at: AT + 10 }).kind).toBe('accepted')
      effect(sink, 'task-2', 'settled', {}, AT + 20)
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 21 })
      records = buildWakeRecords(sink, CALLER_RUN)
      expect(records).toHaveLength(1)
      expect(records[0]!.runId).toBe(wakeRunId)
      expect(records[0]!.refs).toHaveLength(2)
      const prompt = wakePrompt(sink, wakeRunId)
      expect(prompt).toContain('task-1')
      expect(prompt).toContain('task-2')
    } finally { sink.close() }
  })

  it('keeps every result ref when one wake carries several settled tasks', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 10 }).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 15).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 20).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 21).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'A'.repeat(160))
      finalizeText(sink, userData, 'task-2', `${'B'.repeat(160)} two`)
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 22 })
      let records = buildWakeRecords(sink, CALLER_RUN)
      expect(records).toHaveLength(1)
      const wake = records[0]!
      expect(wake.refs).toHaveLength(2)
      expect(wake.refs.some((key) => key.includes('task-1'))).toBe(true)
      expect(wake.refs.some((key) => key.includes('task-2'))).toBe(true)
      expect(wakePrompt(sink, wake.runId)).toContain('task-2')

      expect(effect(sink, wake.runId, 'admitted_and_dispatched', {}, AT + 23).kind).toBe('accepted')
      expect(effect(sink, wake.runId, 'settled', {}, AT + 24).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 25 })
      records = buildWakeRecords(sink, CALLER_RUN)
      expect(records).toHaveLength(1)
    } finally { sink.close() }
  })

  it('does not claim a settled result when the caller aborts as the wait settles', async () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'race body')
      const controller = new AbortController()
      queueMicrotask(() => controller.abort())
      const waited = await awaitDelegation(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 100,
        signal: controller.signal,
        waitForChange: async () => { throw new Error('terminal task must not wait') },
        now: () => AT + 2
      })
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited).toMatchObject({ aborted: true, next: 'async', timedOut: false })
      expect(waited.confirmed).toBeUndefined()
      expect(waited.result).toBeUndefined()
      const records = buildWakeRecords(sink, CALLER_RUN)
      expect(records).toHaveLength(1)
      expect(records[0]!.refs.some((key) => key.includes('task-1'))).toBe(true)
      const read = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 3 })
      if ('error' in read) throw new Error(read.error.message)
      expect(read).toMatchObject({ confirmed: true })
      expect(read.alreadyConfirmed).toBeUndefined()
    } finally { sink.close() }
  })

  it('does not consume a pending blocker when the caller aborts as the wait begins', async () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }).kind).toBe('accepted')
      const opened = sink.listEvents().find((event) =>
        event.type === 'run.question_opened' && event.runId === 'task-1')!
      const blockKey = questionRefKey('task-1', opened.seq)
      const controller = new AbortController()
      queueMicrotask(() => controller.abort())
      const waited = await awaitDelegation(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 100,
        signal: controller.signal,
        waitForChange: async () => { throw new Error('blocked task must not wait') },
        now: () => AT + 2
      })
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited).toMatchObject({ aborted: true, next: 'async', timedOut: false })
      expect(waited.blocker).toBeUndefined()
      expect(noticeReceipt(sink, blockKey)).toBe(false)
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(false)
      const records = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.includes(blockKey))
      expect(records).toHaveLength(1)

      const handled = await awaitDelegation(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 100,
        waitForChange: async () => { throw new Error('blocked task must not wait') },
        now: () => AT + 3
      })
      if ('error' in handled) throw new Error(handled.error.message)
      expect(handled).toMatchObject({ next: 'end_turn' })
      expect(handled.blocker).toMatchObject({ questionId: 'q1' })
      expect(buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.includes(blockKey))).toHaveLength(0)
    } finally { sink.close() }
  })

  it('returns async on timeout while work continues, then wakes once when it settles', async () => {
    const { sink } = world()
    try {
      submitTask(sink, 'task-1')
      let attempts = 0
      const waited = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 15,
        waitForChange: async () => {
          attempts += 1
          await new Promise((resolve) => setTimeout(resolve, 3))
        }
      })
      expect(waited).toMatchObject({ timedOut: true, next: 'async' })
      if ('error' in waited) throw new Error(waited.error.message)
      expect(attempts).toBeGreaterThan(0)
      expect(waited.wakeRunId).toBeUndefined()
      expect(buildWakeRecords(sink, CALLER_RUN)).toHaveLength(0)

      effect(sink, 'task-1', 'settled')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 1 })
      const records = buildWakeRecords(sink, CALLER_RUN)
      expect(records).toHaveLength(1)
      expect(records[0]!.lifecycle).toBe('queued')
      const wakeRunId = records[0]!.runId
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('queued')

      const again = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 5,
        waitForChange: async () => { throw new Error('settled task must not wait') }
      })
      if ('error' in again) throw new Error(again.error.message)
      expect(again).toMatchObject({ timedOut: false, next: 'read_result' })
      expect(buildWakeRecords(sink, CALLER_RUN).filter((record) => record.lifecycle === 'queued')).toHaveLength(1)
    } finally { sink.close() }
  })

  it('surfaces a pending question immediately as a blocker and withdraws its notice', async () => {
    const { sink } = world()
    try {
      submitTask(sink, 'task-1')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }).kind).toBe('accepted')
      const waited = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async () => { throw new Error('blocker must not wait') }
      })
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited).toMatchObject({ timedOut: false, next: 'handle_blocker' })
      expect(waited.task.blocker).toMatchObject({ kind: 'question', questionId: 'q1', canAnswer: false })
      const records = buildWakeRecords(sink, CALLER_RUN)
      expect(records.every((record) => record.lifecycle === 'cancelled' || record.refs.length === 0)).toBe(true)
      expect(sink.handle.db.prepare("SELECT run_id FROM orch_p_run WHERE parent_run_id = ? AND lifecycle = 'queued'").all(CALLER_RUN)).toEqual([])
      // Closing the question clears the block; the task is still running.
      expect(effect(sink, 'task-1', 'question_closed', { questionId: 'q1' }).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 100 })
      expect(buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.some((key) => key.startsWith('question:')))).toHaveLength(0)
    } finally { sink.close() }
  })

  it('reads the result body once, confirms it and cancels the queued wake', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      effect(sink, 'task-1', 'settled')
      finalizeText(sink, userData, 'task-1', 'RESULT: finished body')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 1 })
      const wakeRunId = buildWakeRecords(sink, CALLER_RUN)[0]!.runId
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('queued')

      const first = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', maxCharsPerItem: 10, now: AT + 2 })
      if ('error' in first) throw new Error(first.error.message)
      expect(first.confirmed).toBe(true)
      expect(first.result).toMatchObject({
        outcome: 'completed',
        text: 'RESULT: fi',
        textTruncated: true,
        nextTextOffset: 10,
        delivery: { state: 'confirmed' }
      })
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('cancelled')

      const rest = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', maxCharsPerItem: 100, textOffset: 10, now: AT + 3 })
      if ('error' in rest) throw new Error(rest.error.message)
      expect(rest.confirmed).toBe(false)
      expect(rest.alreadyConfirmed).toBe(true)
      expect(rest.result).toMatchObject({ text: 'nished body', nextTextOffset: null, delivery: { state: 'confirmed' } })
    } finally { sink.close() }
  })

  it('keeps synchronous read and asynchronous wait confirmation mutually exclusive', async () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      const wakeRunId = buildWakeRecords(sink, CALLER_RUN)[0]!.runId

      const asyncWait = awaitDelegation(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 1_000,
        waitForChange: async () => { throw new Error('settled task must not wait') },
        now: () => AT + 3
      })
      const syncRead = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 4 })
      if ('error' in syncRead) throw new Error(syncRead.error.message)
      expect(syncRead.confirmed).toBe(true)
      const waited = await asyncWait
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited).toMatchObject({ next: 'end_turn', confirmed: false, alreadyConfirmed: true })
      expect(waited.result?.text).toBe('BODY')
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('cancelled')
      const terminal = terminalEventForRun(sink, 'task-1')!
      const claimKey = resultRefKey('task-1', terminal.seq)
      const claimReceipts = sink.listEvents().filter((event) =>
        event.type === 'delegation.consumed' &&
        (event.payload as { refKey?: string }).refKey === claimKey &&
        (event.payload as { resultRunId?: string }).resultRunId === 'task-1')
      expect(claimReceipts).toHaveLength(1)
    } finally { sink.close() }
  })

  it('confirms a settled result only once for two concurrent asynchronous waits', async () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      const input = {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 1_000,
        waitForChange: async () => { throw new Error('settled task must not wait') },
        now: () => AT + 3
      }
      const [first, second] = await Promise.all([
        awaitDelegation(sink, input),
        awaitDelegation(sink, input)
      ])
      if ('error' in first) throw new Error(first.error.message)
      if ('error' in second) throw new Error(second.error.message)
      const confirmed = [first, second].filter((result) => result.confirmed === true)
      const already = [first, second].filter((result) => result.alreadyConfirmed === true)
      expect(confirmed).toHaveLength(1)
      expect(already).toHaveLength(1)
      expect(confirmed[0]!.result?.text).toBe('BODY')
      expect(already[0]!.result?.text).toBe('BODY')
    } finally { sink.close() }
  })

  it('wait returns read_result without reading or confirming, then the task read confirms', async () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      effect(sink, 'task-1', 'settled')
      finalizeText(sink, userData, 'task-1', 'BODY')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 1 })
      const wakeRunId = buildWakeRecords(sink, CALLER_RUN)[0]!.runId

      const waited = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 1_000,
        waitForChange: async () => { throw new Error('settled task must not wait') }
      })
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited.next).toBe('read_result')
      expect(waited.timedOut).toBe(false)
      expect(waited.task.result?.delivery.state).toBe('delivered')
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('queued')

      const read = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 2 })
      if ('error' in read) throw new Error(read.error.message)
      expect(read.confirmed).toBe(true)
      expect(read.result?.text).toBe('BODY')
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('cancelled')
    } finally { sink.close() }
  })

  it('interrupts one task, keeps another task and the user queue alive', () => {
    const { sink } = world()
    try {
      submitTask(sink, 'task-1')
      submitTask(sink, 'task-2', { queued: true, at: AT + 5 })
      submitUserRun(sink, 'run-user', { queued: true, at: AT + 10 })
      expect(sink.getRun('task-2')?.lifecycle).toBe('queued')
      expect(sink.getRun('run-user')?.lifecycle).toBe('queued')

      const reply = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 20
      })
      expect(reply.ok).toBe(true)
      if (!reply.ok) throw new Error(reply.message)
      expect(reply.outcome).toMatchObject({ runId: 'task-1', status: 'interrupt_requested' })
      expect(sink.getRun('task-1')?.stopState).toBe('requested')
      expect(sink.getRun('task-2')?.lifecycle).toBe('queued')
      expect(sink.getRun('task-2')?.queueHeld).not.toBe(true)
      expect(sink.getRun('run-user')?.lifecycle).toBe('queued')
      expect(sink.getRun('run-user')?.queueHeld).not.toBe(true)

      effect(sink, 'task-1', 'cancelled', {}, AT + 30)
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 31 })
      const snapshot = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 32 })
      if ('error' in snapshot) throw new Error(snapshot.error.message)
      expect(snapshot.task.status).toBe('taken_over')
      expect(snapshot.confirmed).toBe(false)
      expect(sink.getRun('run-user')?.lifecycle).toBe('queued')
    } finally { sink.close() }
  })

  it('keeps task interrupt reasons as delegation control tokens instead of storing caller text', () => {
    const { sink, userData } = world()
    try {
      const reason = 'caller free text: delegation_cancelled:other,secret-token'
      addTargetSession(sink, 'sess-c', 'grant:g2')
      expect(submitTask(sink, 'task-wake', { at: AT, sessionKey: 'sess-c', grantId: 'grant:g2' }).kind).toBe('accepted')
      expect(effect(sink, 'task-wake', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-wake', 'wake body')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      const wakeRunId = buildWakeRecords(sink, CALLER_RUN)[0]!.runId
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('queued')
      expect(submitTask(sink, 'task-active', { at: AT + 3 }).kind).toBe('accepted')
      expect(submitTask(sink, 'task-queued', { queued: true, at: AT + 4 }).kind).toBe('accepted')
      expect(sink.getRun('task-queued')?.lifecycle).toBe('queued')

      for (const taskId of ['task-wake', 'task-queued', 'task-active']) {
        // Untyped caller text from an old caller must still never reach the ledger.
        const input = {
          caller: caller(),
          taskId,
          reason,
          requestRunStop: () => true,
          now: AT + 10
        }
        const reply = interruptDelegationTask(sink, input)
        expect(reply.ok, taskId).toBe(true)
      }

      const reasonOf = (runId: string, type: string) => {
        const row = sink.listEvents().find((event) => event.runId === runId && event.type === type)
        return row?.payload.reason
      }
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('cancelled')
      expect(reasonOf(wakeRunId, 'run.cancelled')).toBe('delegation_cancelled:task-wake')
      expect(reasonOf('task-queued', 'run.cancelled')).toBe('delegation_cancelled:task-queued')
      expect(reasonOf('task-active', 'run.stop_requested')).toBe('delegation_cancelled:task-active')
      expect(JSON.stringify(sink.listEvents())).not.toContain('secret-token')
    } finally {
      sink.close()
    }
  })

  it('cancels a queued task immediately without stopping the running sibling', () => {
    const { sink } = world()
    try {
      submitTask(sink, 'task-1')
      submitTask(sink, 'task-2', { queued: true, at: AT + 5 })
      const reply = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-2',
        requestRunStop: () => true,
        now: AT + 10
      })
      expect(reply.ok).toBe(true)
      if (!reply.ok) throw new Error(reply.message)
      expect(reply.outcome.status).toBe('cancelled')
      expect(reply.outcome.cancelledRunIds).toContain('task-2')
      expect(sink.getRun('task-2')?.lifecycle).toBe('cancelled')
      expect(sink.getRun('task-1')).toMatchObject({ lifecycle: 'dispatched', stopState: null })
    } finally { sink.close() }
  })

  it('treats later user input in the task session as takeover and withdraws the wake', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      effect(sink, 'task-1', 'settled')
      finalizeText(sink, userData, 'task-1', 'done')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 1 })
      const wakeRunId = buildWakeRecords(sink, CALLER_RUN)[0]!.runId
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('queued')

      submitUserRun(sink, 'run-user-takeover', { at: AT + 10 })
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 11 })
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('cancelled')

      const read = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 12 })
      if ('error' in read) throw new Error(read.error.message)
      expect(read.task.status).toBe('taken_over')
      expect(read.confirmed).toBe(false)
      expect(read.result?.delivery.state).toBe('revoked')
    } finally { sink.close() }
  })

  it('keeps a confirmed result and terminal status after a later user run takes over the task session', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'done')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      const confirmed = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 3 })
      if ('error' in confirmed) throw new Error(confirmed.error.message)
      expect(confirmed.confirmed).toBe(true)

      expect(submitUserRun(sink, 'run-user-takeover', { at: AT + 10 }).kind).toBe('accepted')
      const read = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 12 })
      if ('error' in read) throw new Error(read.error.message)
      expect(read.task.status).toBe('completed')
      expect(read.confirmed).toBe(false)
      expect(read.alreadyConfirmed).toBe(true)
      expect(read.result?.text).toBe('done')
      expect(read.result?.delivery).toEqual({ state: 'confirmed' })
    } finally { sink.close() }
  })

  it('keeps a confirmed result delivery after its grant is later revoked', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'done')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      const confirmed = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 3 })
      if ('error' in confirmed) throw new Error(confirmed.error.message)
      expect(confirmed.confirmed).toBe(true)

      expect(exec(sink, 'session_message.revoke', 'revoke-g1', { grantId: GRANT_ID }, AT + 10).kind).toBe('accepted')
      const read = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 12 })
      if ('error' in read) throw new Error(read.error.message)
      expect(read.task.status).toBe('completed')
      expect(read.alreadyConfirmed).toBe(true)
      expect(read.result?.text).toBe('done')
      expect(read.result?.delivery).toEqual({ state: 'confirmed' })
    } finally { sink.close() }
  })

  it('cancels a queued wake before dispatch once its grant is revoked', async () => {
    const { sink } = world()
    try {
      submitTask(sink, 'task-1')
      effect(sink, 'task-1', 'settled')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 1 })
      const wakeRunId = buildWakeRecords(sink, CALLER_RUN)[0]!.runId
      expect(exec(sink, 'session_message.revoke', 'revoke-g1', { grantId: GRANT_ID }, AT + 2).kind).toBe('accepted')

      const recheck = recheckDelegationWakeBeforeDispatch(sink, wakeRunId, AT + 3)
      expect(recheck).toMatchObject({ ok: false, wake: true, reason: 'delegation_revoked' })
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('cancelled')

      const waited = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 100,
        waitForChange: async () => { throw new Error('revoked task must not wait') }
      })
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited.task.status).toBe('revoked')
      expect(waited.next).toBe('end_turn')
    } finally { sink.close() }
  })

  it('merges a result arriving before a recorded wake starts, cancelling the old generation', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 10 }).kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 15).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 20).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'one')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 21 })
      let records = buildWakeRecords(sink, CALLER_RUN)
      expect(records).toHaveLength(1)
      const firstWake = records[0]!
      expect(firstWake.lifecycle).toBe('recorded')
      expect(firstWake.refs).toHaveLength(1)

      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 25).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 30).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-2', 'two')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 31 })
      records = buildWakeRecords(sink, CALLER_RUN)
      expect(records).toHaveLength(2)
      expect(records[0]!.runId).toBe(firstWake.runId)
      expect(records[0]!.lifecycle).toBe('cancelled')
      expect(records[1]!.lifecycle).toBe('recorded')
      expect(records[1]!.refs).toHaveLength(2)
      expect(records[1]!.refs.some((key) => key.includes('task-1'))).toBe(true)
      expect(records[1]!.refs.some((key) => key.includes('task-2'))).toBe(true)
    } finally { sink.close() }
  })

  it('cancels a recorded wake immediately when its grant is revoked before dispatch', () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 2).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 3 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('recorded')
      expect(exec(sink, 'session_message.revoke', 'revoke-g1-recorded', { grantId: GRANT_ID }, AT + 4).kind).toBe('accepted')
      const recheck = recheckDelegationWakeBeforeDispatch(sink, wake.runId, AT + 5)
      expect(recheck).toMatchObject({ ok: false, wake: true, reason: 'delegation_revoked' })
      expect(sink.getRun(wake.runId)?.lifecycle).toBe('cancelled')
    } finally { sink.close() }
  })

  it('freezes a started wake and schedules the next generation after it ends', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 2).kind).toBe('accepted')
      effect(sink, 'task-1', 'settled', {}, AT + 3)
      finalizeText(sink, userData, 'task-1', 'one')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      const firstWake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(firstWake.lifecycle).toBe('recorded')
      expect(effect(sink, firstWake.runId, 'admitted_and_dispatched', {}, AT + 5).kind).toBe('accepted')
      expect(sink.getRun(firstWake.runId)?.lifecycle).toBe('dispatched')

      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 15).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 20).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-2', 'two')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 21 })
      expect(buildWakeRecords(sink, CALLER_RUN)).toHaveLength(1)

      expect(effect(sink, firstWake.runId, 'settled', {}, AT + 30).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 31 })
      const records = buildWakeRecords(sink, CALLER_RUN)
      expect(records).toHaveLength(2)
      expect(records[1]!.lifecycle).toBe('recorded')
      expect(records[1]!.refs).toHaveLength(1)
      expect(records[1]!.refs[0]).toContain('task-2')
    } finally { sink.close() }
  })


  it('lets a delegation wake continuation read and interrupt the task under its parent run', async () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 3).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'wake body')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('recorded')
      expect(effect(sink, wake.runId, 'admitted_and_dispatched', {}, AT + 5).kind).toBe('accepted')
      const wakeCaller: AgentCallerIdentity = {
        sessionKey: CALLER_SESSION,
        providerSessionKey: 'psess-wake',
        runId: wake.runId,
        hop: 1,
        grantId: GRANT_ID
      }
      const read = readDelegationTask(sink, { caller: wakeCaller, taskId: 'task-1', now: AT + 6 })
      if ('error' in read) throw new Error(read.error.message)
      expect(read.confirmed).toBe(true)
      expect(read.result?.text).toBe('wake body')

      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 10).kind).toBe('accepted')
      const reply = interruptDelegationTask(sink, {
        caller: wakeCaller,
        taskId: 'task-2',
        requestRunStop: () => true,
        now: AT + 11
      })
      expect(reply.ok).toBe(true)
      if (!reply.ok) throw new Error(reply.message)
      expect(reply.outcome).toMatchObject({ runId: 'task-2', status: 'interrupt_requested' })
      expect(sink.getRun('task-2')?.stopState).toBe('requested')
    } finally { sink.close() }
  })


  it("rejects a grandchild task instead of resolving it as the caller's direct task", async () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(exec(sink, 'session.create', 'sess-c', {
        sessionKey: 'sess-c', provider: 'claude', profile: null, cwd: '/w'
      }, AT + 1).kind).toBe('accepted')
      expect(exec(sink, 'session_message.grant', 'g2', {
        grantId: 'grant:g2', callerSessionKey: TARGET_SESSION, targetSessionKey: 'sess-c'
      }, AT + 2).kind).toBe('accepted')
      const nestedPayload = {
        runId: 'task-grandchild',
        sessionKey: 'sess-c',
        provider: 'claude',
        profile: null,
        cwd: '/w',
        promptPreview: 'nested task',
        claimMode: 'immediate',
        dispatchImmediately: true,
        origin: 'agent',
        parentRunId: 'task-1',
        permissionMode: 'auto_accept_edits',
        hop: 2,
        grantId: 'grant:g2',
        workspaceKey: WORKSPACE
      }
      expect(sink.execute({
        type: 'run.submit',
        commandId: 'nested-task',
        actor: 'agent:psess-b',
        scope: 'system',
        at: AT + 3,
        payload: nestedPayload,
        payloadSha256: sha256Hex(canonicalJson(nestedPayload)),
        agent: {
          sessionKey: TARGET_SESSION,
          providerSessionKey: 'psess-b',
          runId: 'task-1',
          hop: 1,
          grantId: 'grant:g2',
          permissionMode: 'auto_accept_edits',
          workspaceKey: WORKSPACE
        }
      } as never).kind).toBe('accepted')
      expect(sink.getRun('task-grandchild')?.lifecycle).toBe('dispatched')

      const direct = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 4 })
      expect('error' in direct).toBe(false)
      const read = readDelegationTask(sink, { caller: caller(), taskId: 'task-grandchild', now: AT + 4 })
      expect(read).toMatchObject({ error: { code: 'target_not_allowed' } })
      const waited = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-grandchild',
        timeoutMs: 100,
        waitForChange: async () => { throw new Error('grandchild task must not be awaited') }
      })
      expect(waited).toMatchObject({ error: { code: 'target_not_allowed' } })
      const reply = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-grandchild',
        requestRunStop: () => { throw new Error('grandchild task must not be stopped') },
        now: AT + 5
      })
      expect(reply).toMatchObject({ ok: false, code: 'target_not_allowed' })
      expect(sink.getRun('task-grandchild')).toMatchObject({ lifecycle: 'dispatched', stopState: null })
    } finally { sink.close() }
  })

  it('reports an accepted system stop request even when live abort reports false', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 3).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'wake body')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(effect(sink, wake.runId, 'admitted_and_dispatched', {}, AT + 5).kind).toBe('accepted')
      const wakeCaller: AgentCallerIdentity = {
        sessionKey: CALLER_SESSION,
        providerSessionKey: 'psess-wake',
        runId: wake.runId,
        hop: 1,
        grantId: GRANT_ID
      }
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 10).kind).toBe('accepted')
      expect(submitUserRun(sink, 'run-user', { queued: true, at: AT + 11 }).kind).toBe('accepted')
      expect(sink.getRun('run-user')?.lifecycle).toBe('queued')

      const reply = interruptDelegationTask(sink, {
        caller: wakeCaller,
        taskId: 'task-2',
        requestRunStop: () => false,
        now: AT + 12
      })
      expect(reply.ok).toBe(true)
      if (!reply.ok) throw new Error(reply.message)
      expect(reply.outcome).toMatchObject({ runId: 'task-2', status: 'interrupt_requested' })
      expect(sink.getRun('task-2')?.stopState).toBe('requested')
      expect(sink.getRun('run-user')?.queueHeld).not.toBe(true)
    } finally { sink.close() }
  })

  it("does not report success or release another run's held queue when the task stop is refused", () => {
    const { sink } = world()
    try {
      expect(submitUserRun(sink, 'run-holder').kind).toBe('accepted')
      expect(submitUserRun(sink, 'run-held', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(exec(sink, 'run.stop', 'stop-holder', { runId: 'run-holder' }, AT + 2).kind).toBe('accepted')
      expect(sink.getRun('run-held')?.queueHeld).toBe(true)
      expect(effect(sink, 'run-holder', 'cancelled', {}, AT + 3).kind).toBe('accepted')
      expect(submitTask(sink, 'task-1', { queued: true, at: AT + 4 }).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'dispatched', {}, AT + 4).kind).toBe('accepted')
      expect(sink.getRun('task-1')?.lifecycle).toBe('dispatched')
      expect(sink.getRun('run-held')?.queueHeld).toBe(true)

      const originalExecute = sink.execute.bind(sink)
      sink.execute = ((command, extras) => {
        if (command.type === 'run.stop' && command.payload.runId === 'task-1') {
          return { kind: 'rejected', reason: 'injected_refusal', sticky: false } as never
        }
        return originalExecute(command, extras)
      }) as EventSink['execute']

      const reply = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 5
      })
      expect(reply).toMatchObject({ ok: false, code: 'invalid_request' })
      expect(sink.getRun('task-1')).toMatchObject({ lifecycle: 'dispatched', stopState: null })
      expect(sink.getRun('run-held')).toMatchObject({ lifecycle: 'queued', queueHeld: true })
    } finally { sink.close() }
  })

  it('requeues an unconsumed result on restart through the startup sync even if a wait was active', () => {
    const { sink, userData } = world()
    let reopened: EventSink | undefined
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'restart body')
      // A live in-memory wait suppresses the wake; the process is gone on restart, so the same
      // unconsumed result must turn into an asynchronous wake from the startup sync.
      reserveDelegationWaiter(sink, 'task-1', CALLER_RUN, CALLER_RUN)
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      expect(buildWakeRecords(sink, CALLER_RUN)).toHaveLength(0)
      sink.close()
      reopened = EventSink.open({ userDataDir: userData, authorizedActors: [PEER] })
      syncDelegationDeliveries(reopened, { now: AT + 10 })
      const records = buildWakeRecords(reopened, CALLER_RUN)
      expect(records).toHaveLength(1)
      expect(['queued', 'recorded']).toContain(records[0]!.lifecycle)
      expect(records[0]!.refs.some((key) => key.includes('task-1'))).toBe(true)
    } finally {
      if (reopened) reopened.close()
      else sink.close()
    }
  })

  it('leaves a cascade-stopping queued wake to its stop instead of cancelling it again', () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      const wakeRunId = buildWakeRecords(sink, CALLER_RUN)[0]!.runId
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('queued')
      expect(exec(sink, 'run.stop', 'stop-parent', { runId: CALLER_RUN }, AT + 3).kind).toBe('accepted')
      expect(sink.getRun(wakeRunId)).toMatchObject({ lifecycle: 'queued', stopState: 'requested' })
      const cancelsBefore = sink.listEvents().filter((event) => event.runId === wakeRunId && event.type === 'run.cancelled').length
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      expect(sink.getRun(wakeRunId)).toMatchObject({ lifecycle: 'queued', stopState: 'requested' })
      expect(sink.listEvents().filter((event) => event.runId === wakeRunId && event.type === 'run.cancelled')).toHaveLength(cancelsBefore)
      const recheck = recheckDelegationWakeBeforeDispatch(sink, wakeRunId, AT + 5)
      expect(recheck).toMatchObject({ ok: false, wake: true, reason: 'delegation_revoked' })
    } finally { sink.close() }
  })

  it('does not re-queue a blocker returned by wait while the question stays open', async () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }).kind).toBe('accepted')
      const waited = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async () => { throw new Error('blocker must not wait') }
      })
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited).toMatchObject({ timedOut: false, next: 'handle_blocker' })

      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 100 })
      const activeQuestionWakes = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.some((key) => key.startsWith('question:')))
      expect(activeQuestionWakes).toEqual([])
    } finally { sink.close() }
  })

  it('re-queues a valid sibling result when a shared recorded wake loses a taken-over task', () => {
    const { sink, userData } = world()
    try {
      addTargetSession(sink, 'sess-c', 'grant:g2')
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { sessionKey: 'sess-c', grantId: 'grant:g2', at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 4).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'one')
      finalizeText(sink, userData, 'task-2', 'two')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('recorded')
      expect(wake.refs).toHaveLength(2)

      expect(submitUserRun(sink, 'run-user-c', { sessionKey: 'sess-c', at: AT + 10 }).kind).toBe('accepted')
      const recheck = recheckDelegationWakeBeforeDispatch(sink, wake.runId, AT + 11)
      expect(recheck).toMatchObject({ ok: false, wake: true })
      expect(sink.getRun(wake.runId)?.lifecycle).toBe('cancelled')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 12 })

      const records = buildWakeRecords(sink, CALLER_RUN)
      const active = records.filter((record) => record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(active).toHaveLength(1)
      expect(active[0]!.refs.some((key) => key.includes('task-1'))).toBe(true)
      expect(active[0]!.refs.some((key) => key.includes('task-2'))).toBe(false)
    } finally { sink.close() }
  })

  it('re-queues a valid sibling result when one task grant is revoked from a shared wake', () => {
    const { sink, userData } = world()
    try {
      addTargetSession(sink, 'sess-c', 'grant:g2')
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { sessionKey: 'sess-c', grantId: 'grant:g2', at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 4).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'one')
      finalizeText(sink, userData, 'task-2', 'two')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('recorded')
      expect(wake.refs).toHaveLength(2)

      expect(exec(sink, 'session_message.revoke', 'revoke-g1-shared', { grantId: GRANT_ID }, AT + 10).kind).toBe('accepted')
      expect(cancelDelegationDeliveriesForGrant(sink, GRANT_ID, AT + 11)).toBe(1)

      const records = buildWakeRecords(sink, CALLER_RUN)
      const active = records.filter((record) => record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(active).toHaveLength(1)
      expect(active[0]!.refs.some((key) => key.includes('task-2'))).toBe(true)
      expect(active[0]!.refs.some((key) => key.includes('task-1'))).toBe(false)
    } finally { sink.close() }
  })

  it('keeps the old recorded wake intact when its replacement merge cannot cancel it', () => {
    const { sink, userData } = world()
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

      const originalExecute = sink.execute.bind(sink)
      sink.execute = ((command, extras) => {
        if (command.type === 'run.effect_result' && command.payload.runId === first.runId && command.payload.step === 'cancelled') {
          return { kind: 'rejected', reason: 'injected_refusal', sticky: false } as never
        }
        return originalExecute(command, extras)
      }) as EventSink['execute']
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 12 })
      sink.execute = originalExecute as EventSink['execute']

      const records = buildWakeRecords(sink, CALLER_RUN)
      expect(records).toHaveLength(1)
      expect(records[0]!.runId).toBe(first.runId)
      expect(records[0]!.lifecycle).toBe('recorded')
    } finally { sink.close() }
  })

  it('re-queues both recorded results when the replacement wake submit fails', () => {
    const { sink, userData } = world()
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

      const originalExecute = sink.execute.bind(sink)
      let refused = 0
      sink.execute = ((command, extras) => {
        if (command.type === 'run.submit' && refused === 0) {
          refused += 1
          return { kind: 'rejected', reason: 'injected_refusal', sticky: false } as never
        }
        return originalExecute(command, extras)
      }) as EventSink['execute']
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 12 })
      sink.execute = originalExecute as EventSink['execute']

      expect(refused).toBe(1)
      const active = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(active).toHaveLength(1)
      expect(active[0]!.refs.some((key) => key.includes('task-1'))).toBe(true)
      expect(active[0]!.refs.some((key) => key.includes('task-2'))).toBe(true)
    } finally { sink.close() }
  })

  it('keeps the merged cancellation reason bounded and rebuilds long refs after retention', () => {
    const { sink } = world()
    try {
      addTargetSession(sink, 'sess-c', 'grant:g2')
      const day = 24 * 3_600_000
      const longTask = (index: number): string => `t${String(index).padStart(2, '0')}${'x'.repeat(497)}`
      const tasks = Array.from({ length: MAX_WAKE_REFS + 1 }, (_, index) => longTask(index))
      const step = 61_000
      for (const [index, taskId] of tasks.slice(0, MAX_WAKE_REFS).entries()) {
        const at = AT + index * step
        const target = index === 0 ? { sessionKey: 'sess-c', grantId: 'grant:g2' } : {}
        expect(submitTask(sink, taskId, { ...target, at }).kind).toBe('accepted')
        expect(effect(sink, taskId, 'settled', {}, at + 1).kind).toBe('accepted')
      }
      const ninthAt = AT + MAX_WAKE_REFS * step
      expect(submitTask(sink, tasks[MAX_WAKE_REFS]!, { at: ninthAt }).kind).toBe('accepted')
      const wakeAt = ninthAt + 1
      expect(effect(sink, CALLER_RUN, 'settled', {}, wakeAt).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: wakeAt + 1 })
      const first = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(first.lifecycle).toBe('recorded')
      expect(first.refs).toHaveLength(MAX_WAKE_REFS)
      expect(`delegation_wake_merged:${first.refs.join(',')}`.length).toBeGreaterThan(4096)

      expect(exec(sink, 'session_message.revoke', 'revoke-g2-long', { grantId: 'grant:g2' }, wakeAt + 2).kind).toBe('accepted')
      expect(effect(sink, tasks[MAX_WAKE_REFS]!, 'settled', {}, wakeAt + 3).kind).toBe('accepted')

      const originalExecute = sink.execute.bind(sink)
      let refused = 0
      sink.execute = ((command, extras) => {
        if (command.type === 'run.submit') {
          refused += 1
          return { kind: 'rejected', reason: 'injected_refusal', sticky: false } as never
        }
        return originalExecute(command, extras)
      }) as EventSink['execute']
      const mergeAt = wakeAt + 10
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: mergeAt })
      sink.execute = originalExecute as EventSink['execute']

      expect(refused).toBeGreaterThan(0)
      expect(buildWakeRecords(sink, CALLER_RUN).find((record) => record.runId === first.runId)?.lifecycle).toBe('cancelled')
      expect(sink.handle.db.prepare('SELECT cancel_reason FROM orch_p_run WHERE run_id = ?')
        .pluck().get(first.runId)).toBe('delegation_wake_merged')

      expect(effect(sink, first.runId, 'finalized', {}, mergeAt + 1).kind).toBe('accepted')
      const pruneNow = mergeAt + 2 * day
      pruneOrchestrationInDb(sink.handle.db, { now: pruneNow, eventRetentionMs: day })
      expect(sink.handle.db.prepare(
        "SELECT COUNT(*) FROM orch_event WHERE run_id = ? AND type = 'run.cancelled'"
      ).pluck().get(first.runId)).toBe(0)
      expect(buildWakeRecords(sink, CALLER_RUN).find((record) => record.runId === first.runId)?.cancelReason)
        .toBe('delegation_wake_merged')

      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: pruneNow + 1 })
      const active = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(active).toHaveLength(1)
      const expected = tasks.slice(1).map((taskId) =>
        resultRefKey(taskId, terminalEventForRun(sink, taskId)!.seq)).sort()
      expect([...active[0]!.refs].sort()).toEqual(expected)
    } finally { sink.close() }
  })

  it('keeps a full recorded wake intact when another result is waiting, then delivers it after the wake ends', () => {
    const { sink } = world()
    try {
      const tasks = Array.from({ length: MAX_WAKE_REFS + 1 }, (_, index) => `task-${index + 1}`)
      for (const [index, taskId] of tasks.entries()) {
        const at = AT + index * 61_000
        expect(submitTask(sink, taskId, { at }).kind).toBe('accepted')
        expect(effect(sink, taskId, 'settled', {}, at + 1).kind).toBe('accepted')
      }
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 600_000).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 600_001 })
      let records = buildWakeRecords(sink, CALLER_RUN)
      expect(records).toHaveLength(1)
      const wake = records[0]!
      expect(wake.lifecycle).toBe('recorded')
      expect(wake.refs).toHaveLength(MAX_WAKE_REFS)

      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 600_002 })
      records = buildWakeRecords(sink, CALLER_RUN)
      expect(records).toHaveLength(1)
      expect(records[0]!.runId).toBe(wake.runId)
      expect(records[0]!.lifecycle).toBe('recorded')

      expect(effect(sink, wake.runId, 'admitted_and_dispatched', {}, AT + 600_003).kind).toBe('accepted')
      expect(effect(sink, wake.runId, 'settled', {}, AT + 600_004).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 600_005 })
      const later = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.runId !== wake.runId && record.refs.length > 0)
      expect(later).toHaveLength(1)
      expect(later[0]!.refs).toEqual([expect.stringContaining(tasks[MAX_WAKE_REFS]!)])
    } finally { sink.close() }
  })

  it('repairs a partially invalid recorded wake without dropping the valid sibling', () => {
    const { sink, userData } = world()
    try {
      addTargetSession(sink, 'sess-c', 'grant:g2')
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { sessionKey: 'sess-c', grantId: 'grant:g2', at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 4).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'one')
      finalizeText(sink, userData, 'task-2', 'two')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('recorded')
      expect(wake.refs).toHaveLength(2)

      expect(submitUserRun(sink, 'run-user-b', { at: AT + 10 }).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 11 })
      const active = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(active).toHaveLength(1)
      expect(active[0]!.lifecycle).toBe('recorded')
      expect(active[0]!.refs.some((key) => key.includes('task-2'))).toBe(true)
      expect(active[0]!.refs.some((key) => key.includes('task-1'))).toBe(false)
    } finally { sink.close() }
  })

  it('replaces a partially invalid recorded wake and adds the new result in the same sync', () => {
    const { sink, userData } = world()
    try {
      addTargetSession(sink, 'sess-c', 'grant:g2')
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { sessionKey: 'sess-c', grantId: 'grant:g2', at: AT + 1 }).kind).toBe('accepted')
      expect(submitTask(sink, 'task-3', { queued: true, sessionKey: 'sess-c', grantId: 'grant:g2', at: AT + 2 }).kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 4).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 5).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'one')
      finalizeText(sink, userData, 'task-2', 'two')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 6 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('recorded')
      expect(wake.refs).toHaveLength(2)

      expect(submitUserRun(sink, 'run-user-b', { at: AT + 10 }).kind).toBe('accepted')
      expect(effect(sink, 'task-3', 'dispatched', {}, AT + 11).kind).toBe('accepted')
      expect(effect(sink, 'task-3', 'settled', {}, AT + 12).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-3', 'three')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 13 })
      const active = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(active).toHaveLength(1)
      expect(active[0]!.lifecycle).toBe('recorded')
      expect(active[0]!.refs.some((key) => key.includes('task-2'))).toBe(true)
      expect(active[0]!.refs.some((key) => key.includes('task-3'))).toBe(true)
      expect(active[0]!.refs.some((key) => key.includes('task-1'))).toBe(false)
    } finally { sink.close() }
  })

  it('does not re-deliver a blocker returned by wait while a frozen wake is live', async () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 3).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'one')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('recorded')
      expect(effect(sink, wake.runId, 'admitted_and_dispatched', {}, AT + 5).kind).toBe('accepted')
      const wakeCaller: AgentCallerIdentity = {
        sessionKey: CALLER_SESSION,
        providerSessionKey: 'psess-wake',
        runId: wake.runId,
        hop: 1,
        grantId: GRANT_ID
      }
      const read = readDelegationTask(sink, { caller: wakeCaller, taskId: 'task-1', now: AT + 6 })
      if ('error' in read) throw new Error(read.error.message)
      expect(read.confirmed).toBe(true)

      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 7).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 8).kind).toBe('accepted')
      const waited = await waitDelegationTask(sink, {
        caller: wakeCaller,
        taskId: 'task-2',
        timeoutMs: 10_000,
        waitForChange: async () => { throw new Error('blocker must not wait') }
      })
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited).toMatchObject({ timedOut: false, next: 'handle_blocker' })
      expect(sink.getRun('task-2')?.lifecycle).toBe('dispatched')

      expect(effect(sink, wake.runId, 'settled', {}, AT + 10).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 11 })
      const activeQuestionWakes = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.some((key) => key.startsWith('question:')))
      expect(activeQuestionWakes).toEqual([])
    } finally { sink.close() }
  })

  it('treats a blocker held by a live wake as consumed instead of waiting out the deadline', async () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 1).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      const q1Key = wake.refs.find((key) => key.startsWith('question:'))!
      expect(effect(sink, wake.runId, 'admitted_and_dispatched', {}, AT + 3).kind).toBe('accepted')
      expect(sink.getRun(wake.runId)?.lifecycle).toBe('dispatched')
      const wakeCaller: AgentCallerIdentity = {
        sessionKey: CALLER_SESSION,
        providerSessionKey: 'psess-wake',
        runId: wake.runId,
        hop: 1,
        grantId: GRANT_ID
      }
      const waited = await waitDelegationTask(sink, {
        caller: wakeCaller,
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async () => { throw new Error('blocker held by a live wake must not wait') }
      })
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited).toMatchObject({ timedOut: false, next: 'handle_blocker' })
      expect(noticeReceipt(sink, q1Key)).toBe(true)
      expect(sink.getRun(wake.runId)?.lifecycle).toBe('dispatched')
      let clock = AT + 4
      const again = await waitDelegationTask(sink, {
        caller: wakeCaller,
        taskId: 'task-1',
        timeoutMs: 100,
        waitForChange: async (budget) => { clock += budget + 1 },
        now: () => clock
      })
      expect(again).toMatchObject({ next: 'async', timedOut: true, task: { status: 'blocked' } })
      expect(sink.getRun(wake.runId)?.lifecycle).toBe('dispatched')
    } finally { sink.close() }
  })

  it('does not release a steered queued run through a stale heldBy stop event', () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitUserRun(sink, 'run-user', { queued: true, at: AT + 10 }).kind).toBe('accepted')
      expect(sink.getRun('run-user')?.lifecycle).toBe('queued')
      expect(exec(sink, 'run.stop', 'user-stop-task-1', { runId: 'task-1' }, AT + 20).kind).toBe('accepted')
      expect(sink.getRun('run-user')?.queueHeld).toBe(true)
      expect(exec(sink, 'run.release_queue', 'user-release', { runId: 'run-user', reason: 'user' }, AT + 30).kind).toBe('accepted')
      expect(sink.getRun('run-user')?.queueHeld).not.toBe(true)
      const steerDigest = sha256Hex(Buffer.from('steer me', 'utf8'))
      expect(exec(sink, 'run.queue_steer', 'user-steer', {
        runId: 'run-user', liveRunId: 'task-1', messageId: 'm1', promptDigest: steerDigest
      }, AT + 40).kind).toBe('accepted')
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true, queueSteerState: 'pending' })

      const reply = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 50
      })
      expect(reply.ok).toBe(true)
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true, queueSteerState: 'pending' })
    } finally { sink.close() }
  })

  it('re-inspects a blocked task after the abort-check yield before reporting a blocker', async () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 1).kind).toBe('accepted')
      const opened = sink.listEvents().find((event) =>
        event.type === 'run.question_opened' && event.runId === 'task-1')!
      const q1Key = questionRefKey('task-1', opened.seq)
      let clock = AT
      queueMicrotask(() => {
        effect(sink, 'task-1', 'question_closed', { questionId: 'q1' }, AT + 2)
      })
      const waited = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 5,
        signal: new AbortController().signal,
        waitForChange: async () => { clock += 10 },
        now: () => clock
      })
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited.next).not.toBe('handle_blocker')
      expect(waited).toMatchObject({ timedOut: true, next: 'async' })
      expect(noticeReceipt(sink, q1Key)).toBe(false)
      expect(buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.includes(q1Key))).toEqual([])
    } finally { sink.close() }
  })

  it('does not consume the same blocker twice for two concurrent waiters', async () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 1).kind).toBe('accepted')
      const opened = sink.listEvents().find((event) =>
        event.type === 'run.question_opened' && event.runId === 'task-1')!
      const q1Key = questionRefKey('task-1', opened.seq)
      let clock = AT
      const waitForChange = async () => { clock += 10 }
      const input = {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 5,
        signal: new AbortController().signal,
        waitForChange,
        now: () => clock
      }
      const [first, second] = await Promise.all([
        waitDelegationTask(sink, input),
        waitDelegationTask(sink, input)
      ])
      if ('error' in first) throw new Error(first.error.message)
      if ('error' in second) throw new Error(second.error.message)
      const handled = [first, second].filter((result) => result.next === 'handle_blocker')
      expect(handled).toHaveLength(1)
      expect(handled[0]!.task.blocker).toMatchObject({ questionId: 'q1' })
      expect(noticeReceipt(sink, q1Key)).toBe(true)
      const consumes = sink.listEvents().filter((event) =>
        event.type === 'delegation.consumed' &&
        (event.payload as { refKey?: string }).refKey === q1Key)
      expect(consumes).toHaveLength(1)
    } finally { sink.close() }
  })

  it('keeps another waiter active when one concurrent wait for the same task times out', async () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      let clock = AT
      let releaseSecond: (() => void) | undefined
      const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve })
      const second = waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        now: () => clock,
        waitForChange: async () => { await secondGate }
      })
      const first = waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 5,
        now: () => clock,
        waitForChange: async () => { clock += 10 }
      })
      const firstResult = await first
      if ('error' in firstResult) throw new Error(firstResult.error.message)
      expect(firstResult).toMatchObject({ timedOut: true, next: 'async' })
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(true)

      expect(effect(sink, 'task-1', 'settled', {}, AT + 20).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 21 })
      expect(buildWakeRecords(sink, CALLER_RUN)).toHaveLength(0)

      releaseSecond?.()
      const secondResult = await second
      if ('error' in secondResult) throw new Error(secondResult.error.message)
      expect(secondResult.next).toBe('read_result')
    } finally { sink.close() }
  })

  it('releases only the reserved waiter without clearing an active wait for the same task', async () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      reserveDelegationWaiter(sink, 'task-1', CALLER_RUN, CALLER_RUN)
      let release: (() => void) | undefined
      const gate = new Promise<void>((resolve) => { release = resolve })
      const waiting = waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async () => { await gate }
      })
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(true)
      releaseDelegationWaiter(sink, 'task-1')
      expect(hasActiveDelegationWaiter(sink, 'task-1')).toBe(true)

      expect(effect(sink, 'task-1', 'settled', {}, AT + 10).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 11 })
      expect(buildWakeRecords(sink, CALLER_RUN)).toHaveLength(0)

      release?.()
      const waited = await waiting
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited.next).toBe('read_result')
    } finally { sink.close() }
  })

  it('consumes a blocker before a pump can dispatch its wake', async () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }).kind).toBe('accepted')
      let dispatched = 0
      let clock = AT + 1
      const pump = () => {
        for (const record of buildWakeRecords(sink, CALLER_RUN)) {
          const row = sink.getRun(record.runId)
          if (!row || (row.lifecycle !== 'queued' && row.lifecycle !== 'recorded')) continue
          if (!record.refs.some((key) => key.startsWith('question:'))) continue
          expect(effect(sink, record.runId, 'admitted_and_dispatched', {}, ++clock).kind).toBe('accepted')
          dispatched += 1
        }
      }
      const waited = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async () => { throw new Error('blocker must not wait') },
        pump,
        now: () => clock
      })
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited).toMatchObject({ timedOut: false, next: 'handle_blocker' })
      expect(dispatched).toBe(0)
      expect(buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.some((key) => key.startsWith('question:')))).toEqual([])
    } finally { sink.close() }
  })

  it('does not release a queue hold created by a previous user stop of the interrupted task', () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitUserRun(sink, 'run-user', { queued: true, at: AT + 10 }).kind).toBe('accepted')
      expect(exec(sink, 'run.stop', 'user-stop-task-1', { runId: 'task-1' }, AT + 20).kind).toBe('accepted')
      expect(sink.getRun('task-1')?.stopState).toBe('requested')
      expect(sink.getRun('run-user')?.queueHeld).toBe(true)

      const reply = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 30
      })
      expect(reply.ok).toBe(true)
      expect(sink.getRun('run-user')).toMatchObject({ lifecycle: 'queued', queueHeld: true })
      expect(sink.listEvents().filter((event) => event.runId === 'run-user' && event.type === 'run.queue_released')).toHaveLength(0)
    } finally { sink.close() }
  })

  it('does not release a pre-existing held queue entry when interrupting another task', () => {
    const { sink } = world()
    try {
      expect(submitUserRun(sink, 'run-holder').kind).toBe('accepted')
      expect(submitUserRun(sink, 'run-held', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(exec(sink, 'run.stop', 'stop-run-holder', { runId: 'run-holder' }, AT + 2).kind).toBe('accepted')
      expect(sink.getRun('run-held')?.queueHeld).toBe(true)
      expect(effect(sink, 'run-holder', 'cancelled', {}, AT + 3).kind).toBe('accepted')
      expect(submitTask(sink, 'task-1', { queued: true, at: AT + 4 }).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'dispatched', {}, AT + 5).kind).toBe('accepted')
      expect(sink.getRun('task-1')?.lifecycle).toBe('dispatched')
      expect(sink.getRun('run-held')?.queueHeld).toBe(true)

      const reply = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 10
      })
      expect(reply.ok).toBe(true)
      expect(sink.getRun('run-held')).toMatchObject({ lifecycle: 'queued', queueHeld: true })
    } finally { sink.close() }
  })

  it('releases a held queued run in a descendant session after interrupting the task tree', () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(exec(sink, 'session.create', 'sess-c', {
        sessionKey: 'sess-c', provider: 'claude', profile: null, cwd: '/w'
      }, AT + 1).kind).toBe('accepted')
      expect(exec(sink, 'session_message.grant', 'g2', {
        grantId: 'grant:g2', callerSessionKey: TARGET_SESSION, targetSessionKey: 'sess-c'
      }, AT + 2).kind).toBe('accepted')
      const nestedPayload = {
        runId: 'task-nested',
        sessionKey: 'sess-c',
        provider: 'claude',
        profile: null,
        cwd: '/w',
        promptPreview: 'nested task',
        claimMode: 'immediate',
        dispatchImmediately: true,
        origin: 'agent',
        parentRunId: 'task-1',
        permissionMode: 'auto_accept_edits',
        hop: 2,
        grantId: 'grant:g2',
        workspaceKey: WORKSPACE
      }
      expect(sink.execute({
        type: 'run.submit',
        commandId: 'nested-task',
        actor: 'agent:psess-b',
        scope: 'system',
        at: AT + 3,
        payload: nestedPayload,
        payloadSha256: sha256Hex(canonicalJson(nestedPayload)),
        agent: {
          sessionKey: TARGET_SESSION,
          providerSessionKey: 'psess-b',
          runId: 'task-1',
          hop: 1,
          grantId: 'grant:g2',
          permissionMode: 'auto_accept_edits',
          workspaceKey: WORKSPACE
        }
      } as never).kind).toBe('accepted')
      expect(sink.getRun('task-nested')?.lifecycle).toBe('dispatched')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 5).kind).toBe('accepted')
      expect(submitUserRun(sink, 'run-user-c', { queued: true, sessionKey: 'sess-c', at: AT + 6 }).kind).toBe('accepted')
      expect(sink.getRun('run-user-c')?.lifecycle).toBe('queued')

      const reply = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 10
      })
      expect(reply.ok).toBe(true)
      expect(sink.getRun('run-user-c')?.lifecycle).toBe('queued')
      expect(sink.getRun('run-user-c')?.queueHeld).not.toBe(true)
    } finally { sink.close() }
  })

  it('records a consumed blocker notice while the parent run is still active', async () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 3).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      const occupied = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(occupied.refs.some((key) => key.includes('task-2'))).toBe(true)
      expect(effect(sink, occupied.runId, 'admitted_and_dispatched', {}, AT + 5).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 6).kind).toBe('accepted')
      const opened = sink.listEvents().find((event) => event.type === 'run.question_opened' && event.runId === 'task-1')!
      const blockKey = questionRefKey('task-1', opened.seq)

      const waited = await waitDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        timeoutMs: 10_000,
        waitForChange: async () => { throw new Error('blocker must not wait') },
        now: () => AT + 7
      })
      if ('error' in waited) throw new Error(waited.error.message)
      expect(waited).toMatchObject({ timedOut: false, next: 'handle_blocker' })
      expect(sink.getRun(CALLER_RUN)).toMatchObject({ lifecycle: 'dispatched', stopState: null })
      expect(sink.listEvents().some((event) => event.type === 'run.stop_requested' && event.runId === CALLER_RUN)).toBe(false)
      expect(noticeReceipt(sink, blockKey)).toBe(true)
      const receipt = sink.getReceipt(`${NOTICE_RECEIPT_PREFIX}${blockKey}`, 'system')
      expect(receipt).toMatchObject({ status: 'accepted' })
      expect(receipt?.type).not.toBe('run.stop')

      expect(effect(sink, occupied.runId, 'settled', {}, AT + 50).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 51 })
      expect(buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.includes(blockKey))).toEqual([])
    } finally { sink.close() }
  })

  it('accepts the delegation consume receipt only from the system actor', () => {
    const { sink } = world()
    try {
      const payload = { parentRunId: CALLER_RUN, refKey: 'question:task-1@1' }
      const accepted = sink.execute({
        type: 'delegation.consume', commandId: 'consume-1', actor: 'system', scope: 'system', at: AT + 1,
        payload, payloadSha256: sha256Hex(canonicalJson(payload))
      } as never)
      expect(accepted.kind).toBe('accepted')
      expect(sink.listEvents().some((event) =>
        event.type === 'delegation.consumed' && event.runId === CALLER_RUN &&
        (event.payload as { refKey?: string }).refKey === 'question:task-1@1')).toBe(true)
      expect(sink.getRun(CALLER_RUN)).toMatchObject({ lifecycle: 'dispatched', stopState: null })
      const duplicate = sink.execute({
        type: 'delegation.consume', commandId: 'consume-1', actor: 'system', scope: 'system', at: AT + 1,
        payload, payloadSha256: sha256Hex(canonicalJson(payload))
      } as never)
      expect(duplicate.kind).toBe('duplicate')
      const wrongPayload = { parentRunId: CALLER_RUN, refKey: 'question:task-1@2' }
      const rejected = sink.execute({
        type: 'delegation.consume', commandId: 'consume-2', actor: PEER, scope: 'local', at: AT + 2,
        payload: wrongPayload, payloadSha256: sha256Hex(canonicalJson(wrongPayload))
      } as never)
      expect(rejected.kind).toBe('rejected')
      expect(sink.listEvents().some((event) =>
        event.type === 'delegation.consumed' && (event.payload as { refKey?: string }).refKey === 'question:task-1@2')).toBe(false)
    } finally { sink.close() }
  })

  it('does not edit or cancel a stopping queued wake', () => {
    const { sink } = world()
    try {
      addTargetSession(sink, 'sess-c', 'grant:g2')
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { sessionKey: 'sess-c', grantId: 'grant:g2', at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 3).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      expect(exec(sink, 'run.stop', 'stop-parent-cascade', { runId: CALLER_RUN }, AT + 5).kind).toBe('accepted')
      expect(sink.getRun(wake.runId)).toMatchObject({ lifecycle: 'queued', stopState: 'requested' })
      expect(isWakeRunCancellable(runRowById(sink, wake.runId))).toBe(false)
      const editsBefore = sink.listEvents().filter((event) => event.runId === wake.runId && event.type === 'run.queue_edited').length

      expect(cancelDelegationDeliveriesForTask(sink, 'task-1', 'delegation_cancelled', AT + 6)).toBe(0)
      expect(sink.getRun(wake.runId)).toMatchObject({ lifecycle: 'queued', stopState: 'requested' })
      expect(sink.listEvents().filter((event) => event.runId === wake.runId && event.type === 'run.queue_edited')).toHaveLength(editsBefore)
    } finally { sink.close() }
  })

  it('does not confirm or cancel a stopping recorded wake', () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 2).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 3 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('recorded')
      expect(exec(sink, 'run.stop', `stop-${wake.runId}`, { runId: wake.runId }, AT + 4).kind).toBe('accepted')
      expect(sink.getRun(wake.runId)).toMatchObject({ lifecycle: 'recorded', stopState: 'requested' })
      expect(isWakeRunCancellable(runRowById(sink, wake.runId))).toBe(false)
      const terminal = terminalEventForRun(sink, 'task-1')!

      const confirmed = confirmDelegationResult(sink, {
        taskId: 'task-1',
        parentRunId: CALLER_RUN,
        version: terminal.seq,
        resultRunId: 'task-1',
        now: AT + 5
      })
      expect(confirmed.confirmed).toBe(true)
      expect(confirmed.wakeRunId).toBeUndefined()
      expect(sink.getRun(wake.runId)).toMatchObject({ lifecycle: 'recorded', stopState: 'requested' })
    } finally { sink.close() }
  })

  it('does not cancel a stopping recorded blocker wake when consuming its blocker', () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 2).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 3 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('recorded')
      expect(wake.refs.some((key) => key.startsWith('question:'))).toBe(true)
      expect(exec(sink, 'run.stop', `stop-${wake.runId}`, { runId: wake.runId }, AT + 4).kind).toBe('accepted')
      expect(sink.getRun(wake.runId)).toMatchObject({ lifecycle: 'recorded', stopState: 'requested' })
      expect(isWakeRunCancellable(runRowById(sink, wake.runId))).toBe(false)

      expect(consumeDelegationBlocker(sink, CALLER_RUN, wake.refs, AT + 5)).toBe(0)
      expect(sink.getRun(wake.runId)).toMatchObject({ lifecycle: 'recorded', stopState: 'requested' })
    } finally { sink.close() }
  })

  it('keeps remaining result summaries when confirming one result edits a queued wake', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 4).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'first body')
      finalizeText(sink, userData, 'task-2', 'second body')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      expect(wake.refs).toHaveLength(2)

      const read = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 6 })
      if ('error' in read) throw new Error(read.error.message)
      expect(read.confirmed).toBe(true)
      const prompt = wakePrompt(sink, wake.runId)
      expect(prompt).toContain('task-2')
      expect(prompt).toContain('摘要=second body')
      expect(prompt).not.toContain('正文=不可用')
    } finally { sink.close() }
  })

  it('keeps remaining result summaries when cancelling one task edits a queued wake', () => {
    const { sink, userData } = world()
    try {
      addTargetSession(sink, 'sess-c', 'grant:g2')
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { sessionKey: 'sess-c', grantId: 'grant:g2', at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 3).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'first body')
      finalizeText(sink, userData, 'task-2', 'second body')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      expect(wake.refs).toHaveLength(2)

      expect(exec(sink, 'session_message.revoke', 'revoke-g1-cancel', { grantId: GRANT_ID }, AT + 5).kind).toBe('accepted')
      expect(cancelDelegationDeliveriesForTask(sink, 'task-1', 'delegation_cancelled', AT + 6)).toBe(1)
      const after = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(after.runId).toBe(wake.runId)
      expect(after.lifecycle).toBe('queued')
      expect(after.refs.some((key) => key.includes('task-1'))).toBe(false)
      expect(after.refs.some((key) => key.includes('task-2'))).toBe(true)
      const prompt = wakePrompt(sink, wake.runId)
      expect(prompt).toContain('task-2')
      expect(prompt).toContain('摘要=second body')
      expect(prompt).not.toContain('正文=不可用')
    } finally { sink.close() }
  })

  it('repairs a recorded wake whose result ref already has a claim receipt', () => {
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
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('recorded')
      expect(wake.refs).toHaveLength(2)
      const consumedKey = wake.refs.find((key) => key.includes('task-1'))!
      expect(writeClaimReceipt(sink, consumedKey, 'task-1', AT + 7)).toEqual({ written: true, already: false })

      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 8 })
      const active = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(active).toHaveLength(1)
      expect(active[0]!.lifecycle).toBe('recorded')
      expect(active[0]!.refs.some((key) => key.includes('task-1'))).toBe(false)
      expect(active[0]!.refs.some((key) => key.includes('task-2'))).toBe(true)
      expect(wakePrompt(sink, active[0]!.runId)).not.toContain('task-1')
      expect(sink.getRun(wake.runId)?.lifecycle).toBe('cancelled')
    } finally { sink.close() }
  })

  it('repairs a recorded wake whose blocker notice was already consumed', () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 4).kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 5).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 6 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('recorded')
      expect(wake.refs).toHaveLength(2)
      const opened = sink.listEvents().find((event) => event.type === 'run.question_opened' && event.runId === 'task-1')!
      const questionKey = questionRefKey('task-1', opened.seq)
      expect(wake.refs).toContain(questionKey)
      expect(writeNoticeReceipt(sink, CALLER_RUN, questionKey, AT + 7)).toBe(true)

      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 8 })
      const active = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(active).toHaveLength(1)
      expect(active[0]!.lifecycle).toBe('recorded')
      expect(active[0]!.refs.some((key) => key.includes('task-2'))).toBe(true)
      expect(active[0]!.refs).not.toContain(questionKey)
      expect(wakePrompt(sink, active[0]!.runId)).not.toContain('question:task-1')
    } finally { sink.close() }
  })

  it('fails the queued wake recheck when removing invalid refs cannot edit the wake', () => {
    const { sink, userData } = world()
    try {
      addTargetSession(sink, 'sess-c', 'grant:g2')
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
      expect(submitUserRun(sink, 'run-user-taken-over', { sessionKey: 'sess-c', at: AT + 5 }).kind).toBe('accepted')

      const originalExecute = sink.execute.bind(sink)
      sink.execute = ((command, extras) => {
        if (command.type === 'run.queue_edit') {
          return { kind: 'rejected', reason: 'injected_refusal', sticky: false } as never
        }
        return originalExecute(command, extras)
      }) as EventSink['execute']
      const failed = recheckDelegationWakeBeforeDispatch(sink, wake.runId, AT + 6)
      sink.execute = originalExecute as EventSink['execute']
      expect(failed).toMatchObject({ ok: false, wake: true, reason: 'delegation_wake_recheck_failed', lifecycle: 'queued' })
      expect(sink.getRun(wake.runId)?.lifecycle).toBe('queued')

      const recovered = recheckDelegationWakeBeforeDispatch(sink, wake.runId, AT + 7)
      expect(recovered).toMatchObject({ ok: true, wake: true, edited: true })
      const active = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(active).toHaveLength(1)
      expect(active[0]!.refs.some((key) => key.includes('task-1'))).toBe(true)
      expect(active[0]!.refs.some((key) => key.includes('task-2'))).toBe(false)
      expect(wakePrompt(sink, wake.runId)).toContain('摘要=one')
    } finally { sink.close() }
  })

  it('does not dispatch a settled result as final while background work keeps the task waiting, including restart', () => {
    const { sink, userData } = world()
    let reopened: EventSink | undefined
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      expect(wake.refs).toHaveLength(1)
      const resultKey = wake.refs[0]!

      writeArchiveItems(userData, 'task-1', [
        { stage: 'text', text: 'BODY' },
        { stage: 'runtime:background_work', backgroundWork: activeBackgroundWork }
      ])
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 3 })
      const paused = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(paused.flatMap((record) => record.refs)).not.toContain(resultKey)
      expect(paused.every((record) => !wakePrompt(sink, record.runId).includes('状态=完成'))).toBe(true)
      expect(wakeRefState(sink, CALLER_RUN, resultKey)).toMatchObject({ covered: false })
      const waiting = inspectTask(sink, runRowById(sink, 'task-1')!)
      expect(waiting.view.status).toBe('waiting')
      expect(waiting.result).toBeUndefined()

      sink.close()
      reopened = EventSink.open({ userDataDir: userData, authorizedActors: [PEER] })
      syncDelegationDeliveriesForParent(reopened, CALLER_RUN, { now: AT + 4 })
      const afterRestart = buildWakeRecords(reopened, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(afterRestart.flatMap((record) => record.refs)).not.toContain(resultKey)

      writeArchiveItems(userData, 'task-1', [{ stage: 'text', text: 'BODY' }])
      syncDelegationDeliveriesForParent(reopened, CALLER_RUN, { now: AT + 5 })
      const resumed = buildWakeRecords(reopened, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(resumed).toHaveLength(1)
      expect(resumed[0]!.refs).toEqual([resultKey])
      expect(wakePrompt(reopened, resumed[0]!.runId)).toContain('状态=完成')
      const read = readDelegationTask(reopened, { caller: caller(), taskId: 'task-1', now: AT + 6 })
      if ('error' in read) throw new Error(read.error.message)
      expect(read.result?.text).toBe('BODY')
      expect(read.confirmed).toBe(true)
    } finally {
      if (reopened) reopened.close()
      else sink.close()
    }
  })

  it('ignores a stale interaction on a terminal run without withdrawing its queued result', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      const resultKey = wake.refs[0]!

      openLateQuestion(sink, 'task-1', 'q-late', 9001)
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 3 })
      expect(inspectTask(sink, runRowById(sink, 'task-1')!)).toMatchObject({
        view: { status: 'completed' }, blockers: []
      })
      const pending = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(pending).toHaveLength(1)
      expect(pending[0]!.refs).toEqual([resultKey])
      expect(wakePrompt(sink, pending[0]!.runId)).toContain('摘要=BODY')

      expect(effect(sink, 'task-1', 'question_closed', { questionId: 'q-late' }, AT + 4).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
      const resumed = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(resumed).toHaveLength(1)
      expect(resumed[0]!.refs).toContain(resultKey)
      expect(resumed[0]!.refs.some((key) => key.startsWith('question:'))).toBe(false)
      const read = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 6 })
      if ('error' in read) throw new Error(read.error.message)
      expect(read.confirmed).toBe(true)
    } finally { sink.close() }
  })
})

describe('C2 delivery atomicity', () => {
  it('edits a queued wake through A to AB to A to AC to A without reusing an edit receipt', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(submitTask(sink, 'task-3', { queued: true, at: AT + 2 }).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 3).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'one')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      let wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      const wakeRunId = wake.runId
      expect(wake.lifecycle).toBe('queued')
      const aKey = wake.refs[0]!

      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 10).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 11).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-2', 'two')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 12 })
      wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.refs).toHaveLength(2)
      const bKey = wake.refs.find((key) => key.includes('task-2'))!
      expect(bKey).toBeDefined()
      expect(writeClaimReceipt(sink, bKey, 'task-2', AT + 13)).toEqual({ written: true, already: false })
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 14 })
      wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.refs).toEqual([aKey])

      expect(effect(sink, 'task-3', 'dispatched', {}, AT + 20).kind).toBe('accepted')
      expect(effect(sink, 'task-3', 'settled', {}, AT + 21).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-3', 'three')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 22 })
      wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.refs).toHaveLength(2)
      const cKey = wake.refs.find((key) => key.includes('task-3'))!
      expect(cKey).toBeDefined()
      expect(wakePrompt(sink, wakeRunId)).toContain('task-3')
      expect(writeClaimReceipt(sink, cKey, 'task-3', AT + 23)).toEqual({ written: true, already: false })
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 24 })

      wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.runId).toBe(wakeRunId)
      expect(wake.lifecycle).toBe('queued')
      expect(wake.refs).toEqual([aKey])
      const prompt = wakePrompt(sink, wakeRunId)
      expect(prompt).toContain('task-1')
      expect(prompt).not.toContain('task-3')

      const read = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 25 })
      if ('error' in read) throw new Error(read.error.message)
      expect(read.confirmed).toBe(true)
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('cancelled')
    } finally { sink.close() }
  })

  it('retries a queued wake edit after a recorded rejection receipt for the same refs', () => {
    const { sink, userData } = world()
    try {
      addTargetSession(sink, 'sess-c', 'grant:g2')
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { sessionKey: 'sess-c', grantId: 'grant:g2', at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 3).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'one')
      finalizeText(sink, userData, 'task-2', 'two')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      const aKey = wake.refs.find((key) => key.includes('task-1'))!
      const bKey = wake.refs.find((key) => key.includes('task-2'))!
      expect(writeClaimReceipt(sink, bKey, 'task-2', AT + 5)).toEqual({ written: true, already: false })

      const row = runRowById(sink, wake.runId)!
      const base = `delegation-wake-edit:${wake.runId}:${row.rev_seq}:${sha256Hex(Buffer.from(aKey, 'utf8')).slice(0, 16)}`
      const badPayload = { runId: wake.runId, promptPreview: 'bad', delegationRefs: [] }
      const rejected = sink.execute({
        type: 'run.queue_edit',
        commandId: base,
        actor: 'system',
        scope: 'system',
        at: AT + 6,
        payload: badPayload,
        payloadSha256: sha256Hex(canonicalJson(badPayload))
      } as never)
      expect(rejected.kind).toBe('rejected')
      expect(sink.getReceipt(base, 'system')?.status).toBe('rejected')

      const recheck = recheckDelegationWakeBeforeDispatch(sink, wake.runId, AT + 7)
      expect(recheck).toMatchObject({ ok: true, wake: true, edited: true })
      expect(buildWakeRecords(sink, CALLER_RUN)[0]!.refs).toEqual([aKey])
    } finally { sink.close() }
  })

  it('does not pump a queued wake or claim success when merging a result cannot edit it', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 2).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'one')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 3 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      expect(wake.refs).toHaveLength(1)
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 10).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 11).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-2', 'two')

      const originalExecute = sink.execute.bind(sink)
      sink.execute = ((command, extras) => {
        if (command.type === 'run.queue_edit') {
          return { kind: 'rejected', reason: 'injected_refusal', sticky: false } as never
        }
        return originalExecute(command, extras)
      }) as EventSink['execute']
      let refusedPumps = 0
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 12, pump: () => { refusedPumps += 1 } })
      sink.execute = originalExecute as EventSink['execute']
      expect(refusedPumps).toBe(0)
      const refused = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(refused.refs).toHaveLength(1)
      expect(refused.refs[0]).toContain('task-1')

      let recoveredPumps = 0
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 13, pump: () => { recoveredPumps += 1 } })
      expect(recoveredPumps).toBe(1)
      const recovered = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(recovered.refs).toHaveLength(2)
      expect(recovered.refs.some((key) => key.includes('task-2'))).toBe(true)
    } finally { sink.close() }
  })

  it('requeues a queued wake when the pre-dispatch recheck cannot edit it', async () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'scry-delegation-authority-'))
    dirs.push(userDataDir)
    const conversationStore = new ConversationStore(userDataDir)
    const authority = await attachDaemonOrchestrationAuthority({
      userDataDir,
      env: {},
      conversationStore: () => conversationStore,
      runs: new RunRegistry(),
      requestRunStop: () => false,
      log: () => undefined
    })
    try {
      const sink = authority.sink
      const systemExec = (type: string, commandId: string, payload: Record<string, unknown>, at = AT) => sink.execute({
        type,
        commandId,
        actor: 'system',
        scope: 'system',
        at,
        payload,
        payloadSha256: sha256Hex(canonicalJson(payload))
      } as never)
      expect(systemExec('session.create', 'auth-sess-a', {
        sessionKey: CALLER_SESSION, provider: 'claude', profile: null, cwd: userDataDir
      }).kind).toBe('accepted')
      expect(systemExec('session.create', 'auth-sess-b', {
        sessionKey: TARGET_SESSION, provider: 'claude', profile: null, cwd: userDataDir
      }).kind).toBe('accepted')
      expect(systemExec('run.submit', 'auth-parent', {
        runId: CALLER_RUN,
        sessionKey: CALLER_SESSION,
        provider: 'claude',
        profile: null,
        cwd: userDataDir,
        claimMode: 'immediate',
        dispatchImmediately: true,
        permissionMode: 'auto_accept_edits'
      }, AT + 1).kind).toBe('accepted')
      expect(systemExec('run.submit', 'auth-task-1', {
        runId: 'task-1',
        sessionKey: TARGET_SESSION,
        provider: 'claude',
        profile: null,
        cwd: userDataDir,
        promptPreview: 'task task-1',
        claimMode: 'immediate',
        dispatchImmediately: true,
        origin: 'agent',
        parentRunId: CALLER_RUN,
        permissionMode: 'auto_accept_edits',
        hop: 1
      }, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 3).kind).toBe('accepted')
      const validKey = resultRefKey('task-1', terminalEventForRun(sink, 'task-1')!.seq)
      const submittedWake = submitAgentWake(sink, {
        taskId: `delegation:${CALLER_RUN}:1`,
        wakeKey: `delegation:${CALLER_RUN}:1`,
        parentRunId: CALLER_RUN,
        delegationRefs: [validKey, 'result:missing@1'],
        sessionKey: CALLER_SESSION,
        provider: 'claude',
        profile: null,
        cwd: userDataDir,
        prompt: 'wake',
        promptPreview: 'wake'
      }, AT + 4)
      expect(submittedWake.status).toBe('recorded')
      const wakeRunId = submittedWake.runId!
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('queued')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 5).kind).toBe('accepted')

      const originalExecute = sink.execute.bind(sink)
      sink.execute = ((command, extras) => {
        if (command.type === 'run.queue_edit') {
          return { kind: 'rejected', reason: 'injected_refusal', sticky: false } as never
        }
        return originalExecute(command, extras)
      }) as EventSink['execute']
      const detail = JSON.stringify({
        cwd: userDataDir,
        providerId: 'claude',
        conversation: { conversationId: 'wake-check', ordinal: 1 },
        prompt: 'wake'
      })
      const check = authority.hooks.beforeDispatch({
        runId: wakeRunId,
        detail,
        grantScope: 'local',
        isPeerAuthorized: () => true,
        authorizeWorkspace: (cwd) => cwd,
        isProviderAuthenticating: () => false
      })
      sink.execute = originalExecute as EventSink['execute']
      expect(check).toMatchObject({ ok: false, action: 'requeue', reason: 'delegation_wake_recheck_failed' })
      expect(!check.ok && 'retryAfterMs' in check && typeof check.retryAfterMs).toBe('number')
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('queued')
      expect(sink.listEvents().some((event) => event.runId === wakeRunId && event.type === 'run.cancelled')).toBe(false)
      const keptRefs = buildWakeRecords(sink, CALLER_RUN)
        .filter((record) => record.lifecycle !== 'cancelled')
        .flatMap((record) => record.refs)
      expect(keptRefs).toContain(validKey)

      const recovered = recheckDelegationWakeBeforeDispatch(sink, wakeRunId, AT + 6)
      expect(recovered).toMatchObject({ ok: true, wake: true, edited: true })
      const edited = buildWakeRecords(sink, CALLER_RUN).find((record) => record.runId === wakeRunId)!
      expect(edited.lifecycle).toBe('queued')
      expect(edited.refs).toEqual([validKey])
    } finally {
      await authority.close()
    }
  })

  it('omits wakeRunId from a confirmed result when the cancelled wake never started', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')

      const read = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 3 })
      if ('error' in read) throw new Error(read.error.message)
      expect(read.confirmed).toBe(true)
      expect(read.wakeStarted).toBeUndefined()
      expect(read.wakeRunId).toBeUndefined()
      expect(read.result?.delivery).toEqual({ state: 'confirmed' })
      expect(sink.getRun(wake.runId)?.lifecycle).toBe('cancelled')
    } finally { sink.close() }
  })

  it('reports wakeRunId when the delivering wake had already started', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 2).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 3 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('recorded')
      expect(effect(sink, wake.runId, 'admitted_and_dispatched', {}, AT + 4).kind).toBe('accepted')
      const wakeCaller: AgentCallerIdentity = {
        sessionKey: CALLER_SESSION,
        providerSessionKey: 'psess-wake',
        runId: wake.runId,
        hop: 1,
        grantId: GRANT_ID
      }
      const read = readDelegationTask(sink, { caller: wakeCaller, taskId: 'task-1', now: AT + 5 })
      if ('error' in read) throw new Error(read.error.message)
      expect(read).toMatchObject({ confirmed: true, wakeStarted: true, wakeRunId: wake.runId })
      expect(read.result?.delivery).toEqual({ state: 'confirmed', wakeRunId: wake.runId })
    } finally { sink.close() }
  })

  it('scopes revoked recorded-wake repair to the revoked task and re-wakes a sibling open blocker', () => {
    const { sink } = world()
    try {
      addTargetSession(sink, 'sess-c', 'grant:g2')
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, sessionKey: 'sess-c', grantId: 'grant:g2', at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 4).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'question_opened', { questionId: 'q2', questionKind: 'question' }, AT + 5).kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 6).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 7 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('recorded')
      expect(wake.refs).toHaveLength(3)
      const opened = sink.listEvents().filter((event) => event.type === 'run.question_opened' && event.runId === 'task-2')
      const q1Key = questionRefKey('task-2', opened.find((event) => (event.payload as { questionId?: string }).questionId === 'q1')!.seq)
      const q2Key = questionRefKey('task-2', opened.find((event) => (event.payload as { questionId?: string }).questionId === 'q2')!.seq)
      expect(wake.refs).toEqual(expect.arrayContaining([q1Key, q2Key]))

      expect(effect(sink, 'task-2', 'question_closed', { questionId: 'q1' }, AT + 8).kind).toBe('accepted')
      expect(exec(sink, 'session_message.revoke', 'revoke-g1-scoped', { grantId: GRANT_ID }, AT + 9).kind).toBe('accepted')
      const recheck = recheckDelegationWakeBeforeDispatch(sink, wake.runId, AT + 10)
      expect(recheck).toMatchObject({ ok: false, wake: true, reason: 'delegation_revoked:task-1' })
      expect(sink.getRun(wake.runId)?.lifecycle).toBe('cancelled')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 11 })

      const active = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(active).toHaveLength(1)
      expect(active[0]!.refs).toEqual([q2Key])
      expect(active[0]!.refs).not.toContain(q1Key)
    } finally { sink.close() }
  })

  it('scopes taken-over recorded-wake repair to the taken-over task and re-wakes a sibling open blocker', () => {
    const { sink } = world()
    try {
      addTargetSession(sink, 'sess-c', 'grant:g2')
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, sessionKey: 'sess-c', grantId: 'grant:g2', at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 4).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'question_opened', { questionId: 'q2', questionKind: 'question' }, AT + 5).kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 6).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 7 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('recorded')
      expect(wake.refs).toHaveLength(3)
      const opened = sink.listEvents().filter((event) => event.type === 'run.question_opened' && event.runId === 'task-2')
      const q2Key = questionRefKey('task-2', opened.find((event) => (event.payload as { questionId?: string }).questionId === 'q2')!.seq)

      expect(effect(sink, 'task-2', 'question_closed', { questionId: 'q1' }, AT + 8).kind).toBe('accepted')
      expect(submitUserRun(sink, 'run-user-takeover-b', { sessionKey: 'sess-b', at: AT + 9 }).kind).toBe('accepted')
      const recheck = recheckDelegationWakeBeforeDispatch(sink, wake.runId, AT + 10)
      expect(recheck).toMatchObject({ ok: false, wake: true, reason: 'delegation_taken_over:task-1' })
      expect(sink.getRun(wake.runId)?.lifecycle).toBe('cancelled')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 11 })

      const active = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(active).toHaveLength(1)
      expect(active[0]!.refs).toEqual([q2Key])
    } finally { sink.close() }
  })

  it('releases a valid sibling blocker when consuming one ref cannot edit the queue', () => {
    const { sink } = world()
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

      const originalExecute = sink.execute.bind(sink)
      sink.execute = ((command, extras) => {
        if (command.type === 'run.queue_edit') {
          return { kind: 'rejected', reason: 'injected_refusal', sticky: false } as never
        }
        return originalExecute(command, extras)
      }) as EventSink['execute']
      const consumed = consumeDelegationBlocker(sink, CALLER_RUN, [q1Key], AT + 6)
      sink.execute = originalExecute as EventSink['execute']
      expect(consumed).toBe(1)
      expect(noticeReceipt(sink, q2Key)).toBe(false)
      const active = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(active).toHaveLength(1)
      expect(active[0]!.refs).toEqual([q2Key])
    } finally { sink.close() }
  })

  it('releases a remaining result when confirming one result cannot edit the queued wake', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 4).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'first body')
      finalizeText(sink, userData, 'task-2', 'second body')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      expect(wake.refs).toHaveLength(2)

      const originalExecute = sink.execute.bind(sink)
      sink.execute = ((command, extras) => {
        if (command.type === 'run.queue_edit') {
          return { kind: 'rejected', reason: 'injected_refusal', sticky: false } as never
        }
        return originalExecute(command, extras)
      }) as EventSink['execute']
      const read = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 6 })
      sink.execute = originalExecute as EventSink['execute']
      if ('error' in read) throw new Error(read.error.message)
      expect(read.confirmed).toBe(true)
      const active = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(active).toHaveLength(1)
      expect(active[0]!.refs.some((key) => key.includes('task-2'))).toBe(true)
      expect(active[0]!.refs.some((key) => key.includes('task-1'))).toBe(false)
    } finally { sink.close() }
  })

  it('re-wakes valid refs of a queued wake cancelled by a failed pre-dispatch recheck', () => {
    const { sink, userData } = world()
    try {
      addTargetSession(sink, 'sess-c', 'grant:g2')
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
      expect(effect(sink, wake.runId, 'cancelled', { reason: 'delegation_wake_recheck_failed' }, AT + 5).kind).toBe('accepted')
      expect(buildWakeRecords(sink, CALLER_RUN)[0]).toMatchObject({
        lifecycle: 'cancelled',
        cancelReason: 'delegation_wake_recheck_failed'
      })

      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 6 })
      const active = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(active).toHaveLength(1)
      expect(active[0]!.refs).toHaveLength(2)
      expect(active[0]!.refs.some((key) => key.includes('task-1'))).toBe(true)
      expect(active[0]!.refs.some((key) => key.includes('task-2'))).toBe(true)
    } finally { sink.close() }
  })

  it('does not re-wake refs of a queued wake the user stopped directly', () => {
    const { sink, userData } = world()
    try {
      addTargetSession(sink, 'sess-c', 'grant:g2')
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { sessionKey: 'sess-c', grantId: 'grant:g2', at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 3).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'one')
      finalizeText(sink, userData, 'task-2', 'two')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      expect(exec(sink, 'run.stop', `user-stop-${wake.runId}`, { runId: wake.runId }, AT + 5).kind).toBe('accepted')
      expect(sink.getRun(wake.runId)).toMatchObject({ lifecycle: 'cancelled', stopState: 'requested' })

      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 6 })
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 7 })
      const active = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(active).toEqual([])
    } finally { sink.close() }
  })

  it('releases a sibling result when a user stop cannot edit the shared queued wake', () => {
    const { sink, userData } = world()
    try {
      addTargetSession(sink, 'sess-c', 'grant:g2')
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

      const originalExecute = sink.execute.bind(sink)
      sink.execute = ((command, extras) => {
        if (command.type === 'run.queue_edit') {
          return { kind: 'rejected', reason: 'injected_refusal', sticky: false } as never
        }
        return originalExecute(command, extras)
      }) as EventSink['execute']
      const cancelled = cancelDelegationDeliveriesForTask(sink, 'task-1', 'delegation_cancelled', AT + 5)
      sink.execute = originalExecute as EventSink['execute']
      expect(cancelled).toBe(1)
      const records = buildWakeRecords(sink, CALLER_RUN)
      const stoppedWake = records.find((record) => record.runId === wake.runId)!
      expect(stoppedWake.lifecycle).toBe('cancelled')
      expect(stoppedWake.cancelReason).toBe('delegation_cancelled:task-1')
      const active = records.filter((record) => record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(active).toHaveLength(1)
      expect(active[0]!.refs.some((key) => key.includes('task-2'))).toBe(true)
      expect(active[0]!.refs.some((key) => key.includes('task-1'))).toBe(false)
    } finally { sink.close() }
  })

  it('releases a sibling result when revoking one task cannot edit the queued wake', () => {
    const { sink, userData } = world()
    try {
      addTargetSession(sink, 'sess-c', 'grant:g2')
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

      expect(exec(sink, 'session_message.revoke', 'revoke-g1-edit-fail', { grantId: GRANT_ID }, AT + 5).kind).toBe('accepted')
      const originalExecute = sink.execute.bind(sink)
      sink.execute = ((command, extras) => {
        if (command.type === 'run.queue_edit') {
          return { kind: 'rejected', reason: 'injected_refusal', sticky: false } as never
        }
        return originalExecute(command, extras)
      }) as EventSink['execute']
      const cancelled = cancelDelegationDeliveriesForGrant(sink, GRANT_ID, AT + 6)
      sink.execute = originalExecute as EventSink['execute']
      expect(cancelled).toBe(1)
      const active = buildWakeRecords(sink, CALLER_RUN).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(active).toHaveLength(1)
      expect(active[0]!.refs.some((key) => key.includes('task-2'))).toBe(true)
      expect(active[0]!.refs.some((key) => key.includes('task-1'))).toBe(false)
    } finally { sink.close() }
  })
})
