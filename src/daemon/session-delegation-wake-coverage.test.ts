import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import type { AgentCallerIdentity } from '../shared/session-messaging'
import {
  buildWakeRecords,
  claimReceipt,
  consumeDelegationBlocker,
  interruptDelegationTask,
  questionRefKey,
  readDelegationTask,
  recheckDelegationWakeBeforeDispatch,
  resultRefKey,
  syncDelegationDeliveriesForParent,
  terminalEventForRun,
  writeNoticeReceipt
} from './session-delegation-delivery'
import { wakeRefState } from './session-delegation-model'
import { createSessionMessagingAdmin } from './session-messaging-admin'
import { recordSessionMetadata } from './orchestration-session-metadata'

const AT = 1_700_000_000_000
const CALLER_SESSION = 'sess-a'
const TARGET_SESSION = 'sess-b'
const CALLER_RUN = 'run-parent'
const GRANT_ID = 'grant:g1'
const WORKSPACE = 'git:/w'
const PEER = `peer:${'c'.repeat(64)}`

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
  const userData = mkdtempSync(join(tmpdir(), 'scry-delegation-wake-coverage-'))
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

function addTargetSession(sink: EventSink, sessionKey: string, grantId: string): void {
  expect(exec(sink, 'session.create', sessionKey, {
    sessionKey, provider: 'claude', profile: null, cwd: '/w'
  }).kind).toBe('accepted')
  expect(exec(sink, 'session_message.grant', grantId.replace(/^grant:/, ''), {
    grantId, callerSessionKey: CALLER_SESSION, targetSessionKey: sessionKey
  }).kind).toBe('accepted')
}

function finalizeText(sink: EventSink, userData: string, runId: string, text: string) {
  writeArchiveItems(userData, runId, [{ stage: 'text', text }])
  return effect(sink, runId, 'finalized', { contentRef: `trace-archive-turns-v1/${runId}.json` })
}

function writeArchiveItems(userData: string, runId: string, items: readonly Record<string, unknown>[]) {
  const relative = `trace-archive-turns-v1/${runId}.json`
  const file = join(userData, relative)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ turns: [{ runId, items }] }), 'utf8')
  return relative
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

function activeWakes(sink: EventSink, parentRunId = CALLER_RUN) {
  return buildWakeRecords(sink, parentRunId).filter((record) =>
    record.lifecycle !== 'cancelled' && record.refs.length > 0)
}

describe('delegation wake coverage', () => {
  it('does not report delivered for a stopping wake that never started', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 2).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 3 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('recorded')
      const refKey = wake.refs[0]!
      expect(exec(sink, 'run.stop', `stop-${wake.runId}`, { runId: wake.runId }, AT + 4).kind).toBe('accepted')
      expect(sink.getRun(wake.runId)).toMatchObject({ lifecycle: 'recorded', stopState: 'requested' })

      expect(wakeRefState(sink, CALLER_RUN, refKey)).toMatchObject({ covered: true, delivered: false })
    } finally { sink.close() }
  })

  it('does not report delivered for a notice-receipted ref still present in a live wake', () => {
    const { sink } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 1).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      const q1Key = wake.refs.find((key) => key.startsWith('question:'))!
      expect(writeNoticeReceipt(sink, CALLER_RUN, q1Key, AT + 3)).toBe(true)
      expect(buildWakeRecords(sink, CALLER_RUN)[0]!.refs).toContain(q1Key)

      expect(wakeRefState(sink, CALLER_RUN, q1Key)).toMatchObject({ covered: true, delivered: false })
    } finally { sink.close() }
  })

  it('reports the started wake run id when the delivering wake settled without consuming the result', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 2).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'first body')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 4).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
      let records = buildWakeRecords(sink, CALLER_RUN)
      expect(records).toHaveLength(1)
      const firstWake = records[0]!
      expect(firstWake.lifecycle).toBe('recorded')
      expect(firstWake.refs).toHaveLength(1)
      expect(effect(sink, firstWake.runId, 'admitted_and_dispatched', {}, AT + 6).kind).toBe('accepted')
      expect(effect(sink, firstWake.runId, 'settled', {}, AT + 7).kind).toBe('accepted')

      expect(effect(sink, 'task-2', 'settled', {}, AT + 8).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-2', 'second body')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 9 })
      records = buildWakeRecords(sink, CALLER_RUN)
      const secondWake = records.find((record) => record.runId !== firstWake.runId)
      expect(secondWake).toBeDefined()
      expect(effect(sink, secondWake!.runId, 'admitted_and_dispatched', {}, AT + 10).kind).toBe('accepted')
      const wakeCaller: AgentCallerIdentity = {
        sessionKey: CALLER_SESSION,
        providerSessionKey: 'psess-wake2',
        runId: secondWake!.runId,
        hop: 1,
        grantId: GRANT_ID
      }
      const read = readDelegationTask(sink, { caller: wakeCaller, taskId: 'task-1', now: AT + 11 })
      if ('error' in read) throw new Error(read.error.message)
      expect(read).toMatchObject({ confirmed: true, wakeStarted: true, wakeRunId: firstWake.runId })
      expect(read.result?.delivery).toEqual({ state: 'confirmed', wakeRunId: firstWake.runId })
    } finally { sink.close() }
  })

  it('does not re-add a cancelled settled task to a shared queued wake', () => {
    const { sink, userData } = world()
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

      const reply = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 6
      })
      expect(reply.ok).toBe(true)
      if (!reply.ok) throw new Error(reply.message)
      expect(reply.outcome.wakeCancelled).toBe(1)

      const active = activeWakes(sink)
      expect(active).toHaveLength(1)
      expect(active[0]!.lifecycle).toBe('queued')
      expect(active[0]!.refs.some((key) => key.includes('task-1'))).toBe(false)
      expect(active[0]!.refs.some((key) => key.includes('task-2'))).toBe(true)
    } finally { sink.close() }
  })

  it('still cancels the shared wake when the interrupted task is its only ref', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'only')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')

      const reply = interruptDelegationTask(sink, {
        caller: caller(),
        taskId: 'task-1',
        requestRunStop: () => true,
        now: AT + 3
      })
      expect(reply.ok).toBe(true)
      if (!reply.ok) throw new Error(reply.message)
      expect(reply.outcome.wakeCancelled).toBe(1)
      expect(buildWakeRecords(sink, CALLER_RUN)[0]).toMatchObject({
        runId: wake.runId,
        lifecycle: 'cancelled',
        cancelReason: 'delegation_cancelled:task-1'
      })
      expect(activeWakes(sink)).toEqual([])
    } finally { sink.close() }
  })

  it('cancels a queued wake with refused edit and re-wakes only the valid sibling on production revoke', () => {
    const { sink, userData } = world()
    try {
      addTargetSession(sink, 'sess-c', 'grant:g2')
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, sessionKey: 'sess-c', grantId: 'grant:g2', at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 4).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'one')
      finalizeText(sink, userData, 'task-2', 'two')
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
      const admin = createSessionMessagingAdmin({ authority: () => ({ sink, prepareTrustGate: () => {} }), now: () => AT + 6 })
      const revoked = admin.revoke(GRANT_ID)
      sink.execute = originalExecute as EventSink['execute']
      expect(revoked).toEqual({ revoked: true })

      const active = activeWakes(sink)
      expect(active).toHaveLength(1)
      expect(active[0]!.refs.some((key) => key.includes('task-1'))).toBe(false)
      expect(active[0]!.refs.some((key) => key.includes('task-2'))).toBe(true)
      const old = buildWakeRecords(sink, CALLER_RUN).find((record) => record.runId === wake.runId)!
      expect(old.lifecycle).toBe('cancelled')
      expect(old.cancelReason).toBe('delegation_revoked:task-1')
    } finally { sink.close() }
  })

  it('edits the queued wake in place when the production revoke can edit it', () => {
    const { sink, userData } = world()
    try {
      addTargetSession(sink, 'sess-c', 'grant:g2')
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, sessionKey: 'sess-c', grantId: 'grant:g2', at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 4).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'one')
      finalizeText(sink, userData, 'task-2', 'two')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      expect(wake.refs).toHaveLength(2)

      const admin = createSessionMessagingAdmin({ authority: () => ({ sink, prepareTrustGate: () => {} }), now: () => AT + 6 })
      expect(admin.revoke(GRANT_ID)).toEqual({ revoked: true })

      const active = activeWakes(sink)
      expect(active).toHaveLength(1)
      expect(active[0]!.runId).toBe(wake.runId)
      expect(active[0]!.lifecycle).toBe('queued')
      expect(active[0]!.refs.some((key) => key.includes('task-1'))).toBe(false)
      expect(active[0]!.refs.some((key) => key.includes('task-2'))).toBe(true)
    } finally { sink.close() }
  })

  it('rejects a result read from a caller whose stop is already requested', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      const resultKey = resultRefKey('task-1', terminalEventForRun(sink, 'task-1')!.seq)

      expect(exec(sink, 'run.stop', 'stop-parent-before-read', { runId: CALLER_RUN }, AT + 3).kind).toBe('accepted')
      expect(sink.getRun(CALLER_RUN)?.stopState).toBe('requested')

      const read = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 4 })
      expect(read).toMatchObject({ error: { code: 'target_not_allowed' } })
      expect(claimReceipt(sink, resultKey)).toBe(false)
      const stored = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(stored.refs).toContain(resultKey)
      expect(stored.lifecycle).toBe('queued')
    } finally { sink.close() }
  })

  it('marks wakeRefState.started only for wakes that actually admitted a run', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 2).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 3 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('recorded')
      const refKey = wake.refs[0]!

      const recorded = wakeRefState(sink, CALLER_RUN, refKey)
      expect(recorded.covered).toBe(true)
      expect(recorded.started).not.toBe(true)

      expect(effect(sink, wake.runId, 'admitted_and_dispatched', {}, AT + 4).kind).toBe('accepted')
      const admitted = wakeRefState(sink, CALLER_RUN, refKey)
      expect(admitted).toMatchObject({ covered: true, wakeRunId: wake.runId, started: true })

      expect(effect(sink, wake.runId, 'settled', {}, AT + 5).kind).toBe('accepted')
      const settled = wakeRefState(sink, CALLER_RUN, refKey)
      expect(settled).toMatchObject({ covered: true, wakeRunId: wake.runId, started: true })
    } finally { sink.close() }
  })

  it('marks a failed wake as started only when admission was recorded', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 4).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'first')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
      const firstWake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(firstWake.lifecycle).toBe('recorded')
      const firstKey = firstWake.refs[0]!
      expect(effect(sink, firstWake.runId, 'failed', {}, AT + 6).kind).toBe('accepted')
      const failedBeforeStart = wakeRefState(sink, CALLER_RUN, firstKey)
      expect(failedBeforeStart.covered).toBe(true)
      expect(failedBeforeStart.started).not.toBe(true)

      expect(effect(sink, 'task-2', 'settled', {}, AT + 7).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-2', 'second')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 8 })
      const secondWake = buildWakeRecords(sink, CALLER_RUN).find((record) => record.runId !== firstWake.runId)!
      expect(secondWake.lifecycle).toBe('recorded')
      const secondKey = secondWake.refs[0]!
      expect(effect(sink, secondWake.runId, 'admitted_and_dispatched', {}, AT + 9).kind).toBe('accepted')
      expect(effect(sink, secondWake.runId, 'failed', {}, AT + 10).kind).toBe('accepted')
      const failedAfterStart = wakeRefState(sink, CALLER_RUN, secondKey)
      expect(failedAfterStart).toMatchObject({ covered: true, wakeRunId: secondWake.runId, started: true })
    } finally { sink.close() }
  })

  it('does not mark a recorded wake cancelled before dispatch as started', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, CALLER_RUN, 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 2).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 3 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('recorded')
      const refKey = wake.refs[0]!
      expect(exec(sink, 'session_message.revoke', 'revoke-recorded-start', { grantId: GRANT_ID }, AT + 4).kind).toBe('accepted')
      expect(recheckDelegationWakeBeforeDispatch(sink, wake.runId, AT + 5)).toMatchObject({
        ok: false,
        wake: true,
        reason: 'delegation_revoked'
      })

      const cancelled = wakeRefState(sink, CALLER_RUN, refKey)
      expect(cancelled.covered).toBe(true)
      expect(cancelled.started).not.toBe(true)
    } finally { sink.close() }
  })

  it('keeps a sibling result summary when consuming a blocker edits the queued wake', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 4).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-2', 'second body')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      expect(wake.refs).toHaveLength(2)
      const opened = sink.listEvents().find((event) =>
        event.type === 'run.question_opened' && event.runId === 'task-1')
      const q1Key = questionRefKey('task-1', opened!.seq)

      expect(consumeDelegationBlocker(sink, CALLER_RUN, [q1Key], AT + 6)).toBe(1)
      const active = activeWakes(sink)
      expect(active).toHaveLength(1)
      expect(active[0]!.lifecycle).toBe('queued')
      expect(active[0]!.refs.some((key) => key.includes('task-2'))).toBe(true)
      const prompt = wakePrompt(sink, active[0]!.runId)
      expect(prompt).toContain('摘要=second body')
      expect(prompt).not.toContain('正文=不可用')
    } finally { sink.close() }
  })

  it('withdraws a waiting sibling result when consuming a blocker and delivers it after background work clears', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 4).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-2', 'second body')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      expect(wake.refs).toHaveLength(2)
      const resultKey = wake.refs.find((key) => key.startsWith('result:'))!
      writeArchiveItems(userData, 'task-2', [
        { stage: 'text', text: 'second body' },
        { stage: 'runtime:background_work', backgroundWork: activeBackgroundWork }
      ])
      const opened = sink.listEvents().find((event) =>
        event.type === 'run.question_opened' && event.runId === 'task-1')
      const q1Key = questionRefKey('task-1', opened!.seq)

      expect(consumeDelegationBlocker(sink, CALLER_RUN, [q1Key], AT + 6)).toBe(1)
      expect(wakeRefState(sink, CALLER_RUN, q1Key).covered).toBe(true)
      expect(wakeRefState(sink, CALLER_RUN, resultKey)).toMatchObject({ covered: false })
      expect(activeWakes(sink)).toEqual([])

      writeArchiveItems(userData, 'task-2', [{ stage: 'text', text: 'second body' }])
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 7 })
      const resumed = activeWakes(sink)
      expect(resumed).toHaveLength(1)
      expect(resumed[0]!.lifecycle).toBe('queued')
      expect(resumed[0]!.refs).toEqual([resultKey])
      expect(wakePrompt(sink, resumed[0]!.runId)).toContain('摘要=second body')
    } finally { sink.close() }
  })

  it('drops an already revoked sibling result when consuming a blocker falls back to cancel', () => {
    const { sink, userData } = world()
    try {
      addTargetSession(sink, 'sess-c', 'grant:g2')
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(submitTask(sink, 'task-2', { queued: true, sessionKey: 'sess-c', grantId: 'grant:g2', at: AT + 1 }).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'dispatched', {}, AT + 2).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'question_opened', { questionId: 'q1', questionKind: 'question' }, AT + 3).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 4).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-2', 'two')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')
      expect(wake.refs).toHaveLength(2)
      const opened = sink.listEvents().find((event) =>
        event.type === 'run.question_opened' && event.runId === 'task-1')
      const q1Key = questionRefKey('task-1', opened!.seq)
      expect(exec(sink, 'session_message.revoke', 'revoke-sibling-g2', { grantId: 'grant:g2' }, AT + 6).kind).toBe('accepted')

      expect(consumeDelegationBlocker(sink, CALLER_RUN, [q1Key], AT + 7)).toBe(1)
      expect(activeWakes(sink).some((record) => record.refs.some((key) => key.includes('task-2')))).toBe(false)
      expect(buildWakeRecords(sink, CALLER_RUN).find((record) => record.runId === wake.runId)?.lifecycle).toBe('cancelled')
    } finally { sink.close() }
  })

  it('merges a second result into the queued wake without duplicating covered refs', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'one')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(wake.lifecycle).toBe('queued')

      expect(submitTask(sink, 'task-2', { at: AT + 3 }).kind).toBe('accepted')
      expect(effect(sink, 'task-2', 'settled', {}, AT + 4).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-2', 'two')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 5 })
      const merged = activeWakes(sink)
      expect(merged).toHaveLength(1)
      expect(merged[0]!.runId).toBe(wake.runId)
      expect(merged[0]!.refs).toHaveLength(2)
      expect(wakePrompt(sink, wake.runId)).toContain('摘要=two')

      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 6 })
      expect(buildWakeRecords(sink, CALLER_RUN)[0]!.refs).toHaveLength(2)
    } finally { sink.close() }
  })

  it('rebuilds the pending wake when a session is restored through the metadata command', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(activeWakes(sink)).toHaveLength(1)

      const ref = { externalSessionId: CALLER_SESSION, providerId: 'claude' as const, cwd: '/w' }
      expect(recordSessionMetadata(sink, { ...ref, change: { kind: 'archive', archived: true }, actor: PEER }, AT + 3).status)
        .toBe('recorded')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      expect(activeWakes(sink)).toEqual([])
      expect(buildWakeRecords(sink, CALLER_RUN)[0]!.cancelReason).toBe('delegation_wake_merged')

      expect(recordSessionMetadata(sink, { ...ref, change: { kind: 'archive', archived: false }, actor: PEER }, AT + 5).status)
        .toBe('recorded')
      const restored = activeWakes(sink)
      expect(restored).toHaveLength(1)
      expect(restored[0]!.refs).toEqual(wake.refs)
    } finally { sink.close() }
  })

  it('does not resurrect a task whose grant was revoked during a temporary archive', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      expect(activeWakes(sink)).toHaveLength(1)

      const ref = { externalSessionId: CALLER_SESSION, providerId: 'claude' as const, cwd: '/w' }
      expect(recordSessionMetadata(sink, { ...ref, change: { kind: 'archive', archived: true }, actor: PEER }, AT + 3).status)
        .toBe('recorded')
      const admin = createSessionMessagingAdmin({ authority: () => ({ sink, prepareTrustGate: () => {} }), now: () => AT + 4 })
      expect(admin.revoke(GRANT_ID).revoked).toBe(true)
      let pumps = 0
      expect(recordSessionMetadata(sink, { ...ref, change: { kind: 'archive', archived: false }, actor: PEER }, AT + 5, {
        pump: () => { pumps += 1 }
      }).status).toBe('recorded')
      expect(activeWakes(sink)).toEqual([])
      expect(pumps).toBe(0)
    } finally { sink.close() }
  })

  it('does not duplicate a result read while the session was archived when it is restored', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      expect(activeWakes(sink)).toHaveLength(1)

      const ref = { externalSessionId: CALLER_SESSION, providerId: 'claude' as const, cwd: '/w' }
      expect(recordSessionMetadata(sink, { ...ref, change: { kind: 'archive', archived: true }, actor: PEER }, AT + 3).status)
        .toBe('recorded')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      const read = readDelegationTask(sink, { caller: caller(), taskId: 'task-1', now: AT + 5 })
      if ('error' in read) throw new Error(read.error.message)
      expect(read).toMatchObject({ confirmed: true, result: { text: 'BODY' } })
      expect(recordSessionMetadata(sink, { ...ref, change: { kind: 'archive', archived: false }, actor: PEER }, AT + 6).status)
        .toBe('recorded')
      expect(activeWakes(sink)).toEqual([])
    } finally { sink.close() }
  })

  it('restores an unread result wake after a temporary archive instead of covering it as revoked', () => {
    const { sink, userData } = world()
    try {
      expect(submitTask(sink, 'task-1').kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      finalizeText(sink, userData, 'task-1', 'BODY')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 2 })
      const wake = buildWakeRecords(sink, CALLER_RUN)[0]!
      expect(activeWakes(sink)).toHaveLength(1)

      expect(exec(sink, 'session.archive', 'archive-sess-a', { sessionKey: CALLER_SESSION }, AT + 3).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 4 })
      expect(activeWakes(sink)).toEqual([])
      expect(sink.getRun(wake.runId)?.lifecycle).toBe('cancelled')

      expect(exec(sink, 'session.restore', 'restore-sess-a', { sessionKey: CALLER_SESSION }, AT + 5).kind).toBe('accepted')
      syncDelegationDeliveriesForParent(sink, CALLER_RUN, { now: AT + 6 })
      const restored = activeWakes(sink)
      expect(restored).toHaveLength(1)
      expect(restored[0]!.refs).toEqual(wake.refs)
      expect(wakeRefState(sink, CALLER_RUN, wake.refs[0]!)).toMatchObject({ covered: true, delivered: true })
    } finally { sink.close() }
  })
})
