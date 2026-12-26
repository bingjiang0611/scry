import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { submitAgentWake } from '../../daemon/agent-wake'
import { parentSelection } from '../../daemon/session-delegation'
import { buildWakeRecords, computeWakeCoverage, parseRefKey } from '../../daemon/session-delegation-model'
import { syncDelegationDeliveriesForParent, terminalEventForRun } from '../../daemon/session-delegation-delivery'
import { buildSubmitCommandForAuthority } from './authority-dispatch'
import { canonicalJson, sha256Hex } from './canonical-json'
import { claimNextEffect, succeedEffect } from './effect-outbox'
import { EventSink } from './event-sink'
import { resumeBodyErasure } from './event-sink-maintenance'
import { migrateOrchestrationDatabase } from './migrations'
import { pruneOrchestrationInDb } from './orchestration-retention'
import { recoverOrchestrationOnStartup } from './recovery'
import { ORCHESTRATION_MIGRATIONS, ORCHESTRATION_SCHEMA_VERSION } from './schema'

const require = createRequire(import.meta.url)
const HOUR = 3_600_000
const DAY = 24 * HOUR

function withSink(run: (sink: EventSink, userDataDir: string) => void): void {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-retention-recovery-'))
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    run(sink, userDataDir)
  } finally {
    sink.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
}

function execute(sink: EventSink, command: Record<string, unknown>): ReturnType<EventSink['execute']> {
  return sink.execute({
    ...command,
    payloadSha256: sha256Hex(canonicalJson(command.payload))
  } as never)
}

function runEffect(sink: EventSink, runId: string, step: string, at: number, extra: Record<string, unknown> = {}): void {
  const commandId = `effect:test:${runId}:${step}:${at}`
  expect(execute(sink, {
    type: 'run.effect_result',
    commandId,
    actor: 'effect:test',
    scope: 'system',
    at,
    payload: { runId, step, ...(step === 'settled' ? { settledAt: at } : {}), ...extra }
  }).kind).toBe('accepted')
}

/** Claims and settles every pending start effect, the way the dispatcher does after a launch. */
function drainStartEffects(sink: EventSink, at: number): void {
  for (;;) {
    const claimed = claimNextEffect({ db: sink.handle.db, owner: 'worker', now: at }).effect
    if (!claimed) return
    expect(claimed.kind).toBe('provider.run.start')
    expect(succeedEffect({ db: sink.handle.db, effectId: claimed.effectId, owner: 'worker', now: at + 1 })).toBe(true)
  }
}

function runStartPayload(sink: EventSink, runId?: string): { body?: { inline?: string } } | undefined {
  const raw = (runId
    ? sink.handle.db
      .prepare("SELECT payload FROM orch_outbox WHERE run_id = ? AND kind = 'provider.run.start' ORDER BY causation_seq DESC LIMIT 1")
      .pluck()
      .get(runId)
    : sink.handle.db
      .prepare("SELECT payload FROM orch_outbox WHERE kind = 'provider.run.start' ORDER BY causation_seq DESC LIMIT 1")
      .pluck()
      .get()) as string | undefined
  return raw === undefined ? undefined : JSON.parse(raw) as { body?: { inline?: string } }
}

function finalizedText(sink: EventSink, userDataDir: string, runId: string, text: string, at: number): void {
  const relative = `trace-archive-turns-v1/${runId}.json`
  const file = join(userDataDir, relative)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ turns: [{ runId, items: [{ stage: 'text', text }] }] }), 'utf8')
  runEffect(sink, runId, 'finalized', at, { contentRef: relative })
}

function submitDispatchedRun(
  sink: EventSink,
  input: { runId: string; sessionKey: string; at: number; parentRunId?: string; promptPreview: string }
): void {
  expect(execute(sink, {
    type: 'run.submit',
    commandId: `submit:${input.runId}`,
    actor: 'system',
    scope: 'system',
    at: input.at,
    payload: {
      runId: input.runId,
      sessionKey: input.sessionKey,
      provider: 'claude',
      profile: null,
      cwd: '/w',
      promptPreview: input.promptPreview,
      claimMode: 'immediate',
      dispatchImmediately: true,
      origin: input.parentRunId ? 'agent' : 'local',
      ...(input.parentRunId ? { parentRunId: input.parentRunId, permissionMode: 'full_access', hop: 1 } : {})
    }
  }).kind).toBe('accepted')
}

describe('retention keeps structural metadata while clearing prunable bodies on schedule', () => {
  it('keeps a running parent selection after the finished start body and outbox row are pruned', () => {
    withSink((sink) => {
      const at = 1_700_000_000_000
      const detail = JSON.stringify({
        providerId: 'pi',
        cwd: '/w',
        prompt: 'parent task secret',
        agentProfileId: 'pi:default',
        modelId: 'gpt-5',
        modelProviderId: 'openai',
        effort: 'high',
        permissionMode: 'full_access'
      })
      const built = buildSubmitCommandForAuthority({
        sink,
        actor: 'user:local',
        leaseOwner: 'test',
        pendingTtlMs: 60_000,
        now: at,
        sessionKey: 's-parent',
        input: { grantScope: 'local', commandId: 'submit-parent', runId: 'parent-run', detail },
        preparedBody: undefined
      })
      expect(execute(sink, built.cmd as unknown as Record<string, unknown>).kind).toBe('accepted')
      expect(runStartPayload(sink, 'parent-run')?.body?.inline).toContain('parent task secret')
      drainStartEffects(sink, at)
      runEffect(sink, 'parent-run', 'admitted_and_dispatched', at + 2)
      expect(sink.getRun('parent-run')?.lifecycle).toBe('dispatched')
      expect(parentSelection(sink, 'parent-run')).toEqual({
        model: { id: 'gpt-5', providerId: 'openai' },
        effort: 'high'
      })

      // The finished start effect is cleared on the next maintenance pass, even while the run lives.
      pruneOrchestrationInDb(sink.handle.db, { now: at + 6 * HOUR })
      expect(runStartPayload(sink, 'parent-run')?.body?.inline).toBeUndefined()
      const row = sink.handle.db
        .prepare('SELECT prompt_preview, model_id, model_provider_id, effort, delegation_refs FROM orch_p_run WHERE run_id = ?')
        .get('parent-run') as {
          prompt_preview: string | null
          model_id: string | null
          model_provider_id: string | null
          effort: string | null
          delegation_refs: string | null
        }
      // The selection lives in structural columns, not in the preview.
      expect(row).toEqual({
        prompt_preview: 'parent task secret',
        model_id: 'gpt-5',
        model_provider_id: 'openai',
        effort: 'high',
        delegation_refs: null
      })
      expect(parentSelection(sink, 'parent-run')).toEqual({
        model: { id: 'gpt-5', providerId: 'openai' },
        effort: 'high'
      })

      // Past the 72h done-row window the outbox row is gone and the selection still survives.
      pruneOrchestrationInDb(sink.handle.db, { now: at + 80 * HOUR })
      expect(sink.handle.db.prepare(
        "SELECT COUNT(*) FROM orch_outbox WHERE run_id = 'parent-run' AND kind = 'provider.run.start'"
      ).pluck().get()).toBe(0)
      expect(parentSelection(sink, 'parent-run')).toEqual({
        model: { id: 'gpt-5', providerId: 'openai' },
        effort: 'high'
      })

      runEffect(sink, 'parent-run', 'settled', at + 81 * HOUR)
      pruneOrchestrationInDb(sink.handle.db, { now: at + 82 * HOUR })
      expect(parentSelection(sink, 'parent-run')).toEqual({
        model: { id: 'gpt-5', providerId: 'openai' },
        effort: 'high'
      })
    })
  })

  it('drops an arbitrary cancellation reason from the run projection after retention prunes the event', () => {
    withSink((sink) => {
      const at = 1_700_000_000_000
      const parentRunId = 'parent-run-secret'
      expect(execute(sink, {
        type: 'session.create',
        commandId: 'create-parent-secret',
        actor: 'system',
        scope: 'system',
        at,
        payload: { sessionKey: 's-parent-secret', provider: 'claude', profile: null, cwd: '/w' }
      }).kind).toBe('accepted')
      submitDispatchedRun(sink, { runId: parentRunId, sessionKey: 's-parent-secret', at, promptPreview: 'parent task' })
      submitDispatchedRun(sink, { runId: 'task-secret', sessionKey: 's-child-secret', at: at + 10, parentRunId, promptPreview: 'task' })
      runEffect(sink, 'task-secret', 'cancelled', at + 20, { reason: '用户要求停止：RESULT-SECRET 诊断正文' })
      runEffect(sink, 'task-secret', 'finalized', at + 21)

      pruneOrchestrationInDb(sink.handle.db, { now: at + 22 + 2 * DAY, eventRetentionMs: DAY })
      expect(sink.handle.db.prepare(
        "SELECT COUNT(*) FROM orch_event WHERE run_id = 'task-secret' AND type = 'run.cancelled'"
      ).pluck().get()).toBe(0)

      const projected = sink.handle.db
        .prepare('SELECT terminal_seq, cancel_reason FROM orch_p_run WHERE run_id = ?')
        .get('task-secret') as { terminal_seq: number | null; cancel_reason: string | null }
      expect(projected.terminal_seq).toEqual(expect.any(Number))
      expect(projected.cancel_reason).toBeNull()
      const terminal = terminalEventForRun(sink, 'task-secret')
      expect(terminal).toMatchObject({ seq: projected.terminal_seq, type: 'run.cancelled' })
      expect(terminal?.payload).toEqual({})
      const raw = JSON.stringify(sink.handle.db.prepare('SELECT * FROM orch_p_run WHERE run_id = ?').get('task-secret'))
      expect(raw).not.toContain('RESULT-SECRET')
    })
  })

  it('drops arbitrary cancellation text on a managed wake row after retention', () => {
    withSink((sink) => {
      const at = 1_700_000_000_000
      const parentRunId = 'parent-run-wake-secret'
      expect(execute(sink, {
        type: 'session.create',
        commandId: 'create-parent-wake-secret',
        actor: 'system',
        scope: 'system',
        at,
        payload: { sessionKey: 's-parent-wake-secret', provider: 'claude', profile: null, cwd: '/w' }
      }).kind).toBe('accepted')
      submitDispatchedRun(sink, { runId: parentRunId, sessionKey: 's-parent-wake-secret', at, promptPreview: 'parent task' })
      submitDispatchedRun(sink, { runId: 'task-1', sessionKey: 's-child-1', at: at + 10, parentRunId, promptPreview: 'task task-1' })
      submitDispatchedRun(sink, { runId: 'task-2', sessionKey: 's-child-2', at: at + 11, parentRunId, promptPreview: 'task task-2' })
      runEffect(sink, 'task-1', 'settled', at + 20)
      runEffect(sink, 'task-2', 'settled', at + 21)
      syncDelegationDeliveriesForParent(sink, parentRunId, { now: at + 30 })
      const wake = buildWakeRecords(sink, parentRunId)[0]!
      expect(wake.lifecycle).toBe('queued')
      expect(wake.refs).toHaveLength(2)

      runEffect(sink, wake.runId, 'cancelled', at + 31, { reason: 'user stopped: RESULT-SECRET 原文诊断' })
      runEffect(sink, wake.runId, 'finalized', at + 32)
      pruneOrchestrationInDb(sink.handle.db, { now: at + 33 + 2 * DAY, eventRetentionMs: DAY })
      expect(sink.handle.db.prepare(
        'SELECT COUNT(*) FROM orch_event WHERE run_id = ? AND type = \'run.cancelled\''
      ).pluck().get(wake.runId)).toBe(0)

      const records = buildWakeRecords(sink, parentRunId)
      expect(records[0]).toMatchObject({ runId: wake.runId, lifecycle: 'cancelled', cancelReason: null })
      // An unknown cancellation still covers the wake refs, exactly like any unrecognised reason.
      expect([...computeWakeCoverage(sink, records).covered].sort()).toEqual([...wake.refs].sort())
      const raw = JSON.stringify(sink.handle.db.prepare('SELECT * FROM orch_p_run WHERE run_id = ?').get(wake.runId))
      expect(raw).not.toContain('RESULT-SECRET')
    })
  })

  it('keeps a managed wake ref-list cancellation control field after retention prunes the event', () => {
    withSink((sink) => {
      const at = 1_700_000_000_000
      const parentRunId = 'parent-run-wake-control'
      expect(execute(sink, {
        type: 'session.create',
        commandId: 'create-parent-wake-control',
        actor: 'system',
        scope: 'system',
        at,
        payload: { sessionKey: 's-parent-wake-control', provider: 'claude', profile: null, cwd: '/w' }
      }).kind).toBe('accepted')
      submitDispatchedRun(sink, { runId: parentRunId, sessionKey: 's-parent-wake-control', at, promptPreview: 'parent task' })
      submitDispatchedRun(sink, { runId: 'task-1', sessionKey: 's-child-a', at: at + 10, parentRunId, promptPreview: 'task task-1' })
      submitDispatchedRun(sink, { runId: 'task-2', sessionKey: 's-child-b', at: at + 11, parentRunId, promptPreview: 'task task-2' })
      runEffect(sink, 'task-1', 'settled', at + 20)
      runEffect(sink, 'task-2', 'settled', at + 21)
      syncDelegationDeliveriesForParent(sink, parentRunId, { now: at + 30 })
      const wake = buildWakeRecords(sink, parentRunId)[0]!
      expect(wake.lifecycle).toBe('queued')
      const consumedRef = wake.refs.find((key) => key.includes('task-1'))!
      const otherRef = wake.refs.find((key) => key.includes('task-2'))!
      const reason = `delegation_result_consumed:${consumedRef}`

      runEffect(sink, wake.runId, 'cancelled', at + 31, { reason })
      runEffect(sink, wake.runId, 'finalized', at + 32)
      pruneOrchestrationInDb(sink.handle.db, { now: at + 33 + 2 * DAY, eventRetentionMs: DAY })
      expect(sink.handle.db.prepare(
        'SELECT COUNT(*) FROM orch_event WHERE run_id = ? AND type = \'run.cancelled\''
      ).pluck().get(wake.runId)).toBe(0)

      const records = buildWakeRecords(sink, parentRunId)
      expect(records[0]).toMatchObject({ runId: wake.runId, lifecycle: 'cancelled', cancelReason: reason })
      const covered = computeWakeCoverage(sink, records).covered
      expect(covered.has(consumedRef)).toBe(true)
      expect(covered.has(otherRef)).toBe(false)
    })
  })

  it('keeps every wake ref for coverage after inline bodies, outbox rows, and events are pruned', () => {
    withSink((sink, userDataDir) => {
      const at = 1_700_000_000_000
      const parentRunId = 'parent-run'
      expect(execute(sink, {
        type: 'session.create',
        commandId: 'create-parent',
        actor: 'system',
        scope: 'system',
        at,
        payload: { sessionKey: 's-parent', provider: 'claude', profile: null, cwd: '/w' }
      }).kind).toBe('accepted')
      submitDispatchedRun(sink, { runId: parentRunId, sessionKey: 's-parent', at, promptPreview: 'parent task' })
      const taskIds = ['task-1', 'task-2', 'task-3']
      for (const [index, taskId] of taskIds.entries()) {
        submitDispatchedRun(sink, {
          runId: taskId,
          sessionKey: `s-child-${String(index + 1)}`,
          at: at + 10 + index,
          parentRunId,
          promptPreview: `task ${taskId}`
        })
      }
      drainStartEffects(sink, at + 20)
      for (const [index, taskId] of taskIds.entries()) {
        runEffect(sink, taskId, 'settled', at + 30 + index)
        finalizedText(sink, userDataDir, taskId, `RESULT-SECRET-${taskId} ${'x'.repeat(220)}`, at + 40 + index)
      }

      syncDelegationDeliveriesForParent(sink, parentRunId, { now: at + 50 })
      let records = buildWakeRecords(sink, parentRunId)
      expect(records).toHaveLength(1)
      const wakeRunId = records[0]!.runId
      expect(records[0]!.refs).toHaveLength(3)
      expect(records[0]!.refs.map((key) => parseRefKey(key)?.taskId).sort()).toEqual([...taskIds].sort())
      expect([...computeWakeCoverage(sink, records).covered].sort()).toEqual([...records[0]!.refs].sort())
      const projected = sink.handle.db
        .prepare('SELECT prompt_preview, delegation_refs FROM orch_p_run WHERE run_id = ?')
        .get(wakeRunId) as { prompt_preview: string | null; delegation_refs: string | null }
      // Only ref keys are structural; the 200-char preview cannot carry every ref and is not used.
      expect(JSON.parse(projected.delegation_refs!)).toEqual(records[0]!.refs)
      expect(projected.delegation_refs).not.toContain('RESULT-SECRET')
      expect(projected.prompt_preview).not.toContain(records[0]!.refs[2]!)
      expect(runStartPayload(sink, wakeRunId)?.body?.inline).toContain('委派结果通知')

      runEffect(sink, wakeRunId, 'admitted_and_dispatched', at + 60)
      expect(sink.getRun(wakeRunId)?.lifecycle).toBe('dispatched')
      drainStartEffects(sink, at + 61)

      // The wake run is still live, yet its finished outbox inline body is cleared on schedule.
      pruneOrchestrationInDb(sink.handle.db, { now: at + 6 * HOUR })
      expect(runStartPayload(sink, wakeRunId)?.body?.inline).toBeUndefined()
      records = buildWakeRecords(sink, parentRunId)
      expect(records[0]!.refs).toEqual(JSON.parse(projected.delegation_refs!))
      expect([...computeWakeCoverage(sink, records).covered].sort()).toEqual([...records[0]!.refs].sort())

      // Terminal wake: the prompt body stays gone and coverage still comes from structural refs.
      runEffect(sink, wakeRunId, 'settled', at + 7 * HOUR)
      pruneOrchestrationInDb(sink.handle.db, { now: at + 8 * HOUR })
      records = buildWakeRecords(sink, parentRunId)
      expect(records[0]!.refs).toEqual(JSON.parse(projected.delegation_refs!))
      expect([...computeWakeCoverage(sink, records).covered].sort()).toEqual([...records[0]!.refs].sort())
      expect(runStartPayload(sink, wakeRunId)?.body?.inline).toBeUndefined()

      // Later prune removes the finished outbox row and old events; coverage still comes from the projection.
      pruneOrchestrationInDb(sink.handle.db, { now: at + 80 * HOUR, eventRetentionMs: DAY })
      expect(sink.handle.db.prepare('SELECT COUNT(*) FROM orch_outbox WHERE run_id = ?').pluck().get(wakeRunId)).toBe(0)
      expect(sink.handle.db.prepare("SELECT COUNT(*) FROM orch_event WHERE run_id = ? AND type = 'run.intent_recorded'").pluck().get(wakeRunId)).toBe(0)
      records = buildWakeRecords(sink, parentRunId)
      expect(records[0]!.refs).toEqual(JSON.parse(projected.delegation_refs!))
      expect([...computeWakeCoverage(sink, records).covered].sort()).toEqual([...records[0]!.refs].sort())
    })
  })

  it('scrubs arbitrary cancellation text from a retained stream-head terminal event without erasing its structural state', () => {
    withSink((sink) => {
      const at = 1_700_000_000_000
      expect(execute(sink, {
        type: 'session.create',
        commandId: 'create-stopped-head',
        actor: 'system',
        scope: 'system',
        at,
        payload: { sessionKey: 's-stopped-head', provider: 'claude', profile: null, cwd: '/w' }
      }).kind).toBe('accepted')
      expect(execute(sink, {
        type: 'run.submit',
        commandId: 'submit-live-head',
        actor: 'system',
        scope: 'system',
        at: at + 1,
        payload: {
          runId: 'run-live-head',
          sessionKey: 's-stopped-head',
          provider: 'claude',
          profile: null,
          cwd: '/w',
          promptPreview: 'live turn',
          claimMode: 'immediate',
          dispatchImmediately: false,
          origin: 'local'
        }
      }).kind).toBe('accepted')
      expect(execute(sink, {
        type: 'run.submit',
        commandId: 'submit-queued-head',
        actor: 'system',
        scope: 'system',
        at: at + 2,
        payload: {
          runId: 'run-queued-head',
          sessionKey: 's-stopped-head',
          provider: 'claude',
          profile: null,
          cwd: '/w',
          promptPreview: 'queued turn',
          claimMode: 'queued',
          dispatchImmediately: false,
          origin: 'local'
        }
      }).kind).toBe('accepted')
      const secret = '用户要求停止：QUEUED-HEAD-SECRET 诊断正文'
      expect(execute(sink, {
        type: 'run.stop',
        commandId: 'stop-queued-head',
        actor: 'system',
        scope: 'system',
        at: at + 3,
        payload: { runId: 'run-queued-head', reason: secret }
      }).kind).toBe('accepted')

      const headBefore = sink.handle.db.prepare(
        "SELECT seq, type, payload FROM orch_event WHERE stream = 'run:run-queued-head' ORDER BY seq DESC LIMIT 1"
      ).get() as { seq: number; type: string; payload: string }
      expect(headBefore.type).toBe('run.cancelled')
      expect(headBefore.payload).toContain('QUEUED-HEAD-SECRET')
      expect(JSON.stringify(sink.handle.db.prepare("SELECT payload FROM orch_event WHERE type = 'turn.delivery' AND run_id = 'run-queued-head'").all())).toContain('QUEUED-HEAD-SECRET')

      pruneOrchestrationInDb(sink.handle.db, { now: at + 12 * HOUR, eventRetentionMs: DAY })
      expect(JSON.stringify(sink.handle.db.prepare("SELECT payload FROM orch_event WHERE run_id = 'run-queued-head'").all())).toContain('QUEUED-HEAD-SECRET')

      pruneOrchestrationInDb(sink.handle.db, { now: at + 2 * DAY, eventRetentionMs: DAY })
      const headAfter = sink.handle.db.prepare(
        "SELECT seq, type, payload FROM orch_event WHERE stream = 'run:run-queued-head' ORDER BY seq DESC LIMIT 1"
      ).get() as { seq: number; type: string; payload: string }
      expect(headAfter).toMatchObject({ seq: headBefore.seq, type: 'run.cancelled' })
      expect(headAfter.payload).not.toContain('QUEUED-HEAD-SECRET')
      expect(JSON.stringify(sink.handle.db.prepare('SELECT * FROM orch_event').all())).not.toContain('QUEUED-HEAD-SECRET')
      const terminal = terminalEventForRun(sink, 'run-queued-head')
      expect(terminal).toMatchObject({ seq: headBefore.seq, type: 'run.cancelled' })
      expect(terminal?.payload).not.toHaveProperty('reason')
      expect(JSON.stringify(terminal)).not.toContain('QUEUED-HEAD-SECRET')
      expect(sink.getRun('run-queued-head')?.lifecycle).toBe('cancelled')
    })
  })

  it('keeps a managed wake structural cancellation reason on a retained stream-head event', () => {
    withSink((sink) => {
      const at = 1_700_000_000_000
      const parentRunId = 'parent-run-head-structural'
      expect(execute(sink, {
        type: 'session.create',
        commandId: 'create-parent-head-structural',
        actor: 'system',
        scope: 'system',
        at,
        payload: { sessionKey: 's-parent-head-structural', provider: 'claude', profile: null, cwd: '/w' }
      }).kind).toBe('accepted')
      submitDispatchedRun(sink, { runId: parentRunId, sessionKey: 's-parent-head-structural', at, promptPreview: 'parent task' })
      submitDispatchedRun(sink, { runId: 'task-head-1', sessionKey: 's-child-head-1', at: at + 10, parentRunId, promptPreview: 'task task-1' })
      submitDispatchedRun(sink, { runId: 'task-head-2', sessionKey: 's-child-head-2', at: at + 11, parentRunId, promptPreview: 'task task-2' })
      runEffect(sink, 'task-head-1', 'settled', at + 20)
      runEffect(sink, 'task-head-2', 'settled', at + 21)
      syncDelegationDeliveriesForParent(sink, parentRunId, { now: at + 30 })
      const wake = buildWakeRecords(sink, parentRunId)[0]!
      expect(wake.lifecycle).toBe('queued')
      const consumedRef = wake.refs.find((key) => key.includes('task-head-1'))!
      const reason = `delegation_result_consumed:${consumedRef}`
      runEffect(sink, wake.runId, 'cancelled', at + 31, { reason })

      const headBefore = sink.handle.db.prepare(
        'SELECT seq, type, payload FROM orch_event WHERE stream = ? ORDER BY seq DESC LIMIT 1'
      ).get(`run:${wake.runId}`) as { seq: number; type: string; payload: string }
      expect(headBefore.type).toBe('run.cancelled')

      pruneOrchestrationInDb(sink.handle.db, { now: at + 33 + 2 * DAY, eventRetentionMs: DAY })
      const headAfter = sink.handle.db.prepare(
        'SELECT seq, type, payload FROM orch_event WHERE stream = ? ORDER BY seq DESC LIMIT 1'
      ).get(`run:${wake.runId}`) as { seq: number; type: string; payload: string }
      expect(headAfter).toMatchObject({ seq: headBefore.seq, type: 'run.cancelled' })
      expect(terminalEventForRun(sink, wake.runId)?.payload.reason).toBe(reason)
      expect(buildWakeRecords(sink, parentRunId)[0]).toMatchObject({ runId: wake.runId, lifecycle: 'cancelled', cancelReason: reason })
      expect(computeWakeCoverage(sink, buildWakeRecords(sink, parentRunId)).covered.has(consumedRef)).toBe(true)
    })
  })

  it('keeps a cancelled wake reason after retention prunes its terminal event so undelivered refs are rebuilt', () => {
    withSink((sink) => {
      const at = 1_700_000_000_000
      const parentRunId = 'parent-run'
      expect(execute(sink, {
        type: 'session.create',
        commandId: 'create-parent-cancel',
        actor: 'system',
        scope: 'system',
        at,
        payload: { sessionKey: 's-parent', provider: 'claude', profile: null, cwd: '/w' }
      }).kind).toBe('accepted')
      submitDispatchedRun(sink, { runId: parentRunId, sessionKey: 's-parent', at, promptPreview: 'parent task' })
      submitDispatchedRun(sink, { runId: 'task-1', sessionKey: 's-child-1', at: at + 10, parentRunId, promptPreview: 'task task-1' })
      submitDispatchedRun(sink, { runId: 'task-2', sessionKey: 's-child-2', at: at + 11, parentRunId, promptPreview: 'task task-2' })
      runEffect(sink, 'task-1', 'settled', at + 20)
      runEffect(sink, 'task-2', 'settled', at + 21)

      syncDelegationDeliveriesForParent(sink, parentRunId, { now: at + 30 })
      let records = buildWakeRecords(sink, parentRunId)
      expect(records).toHaveLength(1)
      const wake = records[0]!
      expect(wake.lifecycle).toBe('queued')
      expect(wake.refs).toHaveLength(2)
      const wakeRefs = [...wake.refs].sort()

      // A non-covering cancellation reason recorded through the public effect entry: its refs must
      // stay pending, not be treated as delivered after the terminal event is pruned.
      runEffect(sink, wake.runId, 'cancelled', at + 31, { reason: 'delegation_wake_recheck_failed' })
      // A newer event on the same run stream makes run.cancelled eligible for retention while the
      // projected run row (and its delegation_refs) remain.
      runEffect(sink, wake.runId, 'finalized', at + 32)
      pruneOrchestrationInDb(sink.handle.db, { now: at + 32 + 2 * DAY, eventRetentionMs: DAY })
      expect(sink.handle.db.prepare(
        "SELECT COUNT(*) FROM orch_event WHERE run_id = ? AND type = 'run.cancelled'"
      ).pluck().get(wake.runId)).toBe(0)
      expect(sink.handle.db.prepare(
        "SELECT COUNT(*) FROM orch_event WHERE run_id IN ('task-1', 'task-2') AND type = 'run.settled'"
      ).pluck().get()).toBe(2)

      records = buildWakeRecords(sink, parentRunId)
      expect(records[0]).toMatchObject({
        runId: wake.runId,
        lifecycle: 'cancelled',
        cancelReason: 'delegation_wake_recheck_failed'
      })
      expect(computeWakeCoverage(sink, records).covered.has(wake.refs[0]!)).toBe(false)

      syncDelegationDeliveriesForParent(sink, parentRunId, { now: at + 32 + 2 * DAY + 1 })
      const active = buildWakeRecords(sink, parentRunId).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(active).toHaveLength(1)
      expect([...active[0]!.refs].sort()).toEqual(wakeRefs)

      // A later event pushes each task's terminal event off its stream head; the durable terminal seq
      // keeps the result version and wake refs stable after retention prunes those events too.
      const taskTerminalSeq = terminalEventForRun(sink, 'task-1')!.seq
      runEffect(sink, 'task-1', 'finalized', at + 34)
      runEffect(sink, 'task-2', 'finalized', at + 35)
      pruneOrchestrationInDb(sink.handle.db, { now: at + 36 + 2 * DAY, eventRetentionMs: DAY })
      expect(sink.handle.db.prepare(
        "SELECT COUNT(*) FROM orch_event WHERE run_id IN ('task-1', 'task-2') AND type = 'run.settled'"
      ).pluck().get()).toBe(0)
      expect(terminalEventForRun(sink, 'task-1')).toMatchObject({ seq: taskTerminalSeq, type: 'run.settled' })
      const afterPrune = buildWakeRecords(sink, parentRunId).filter((record) =>
        record.lifecycle !== 'cancelled' && record.refs.length > 0)
      expect(afterPrune).toHaveLength(1)
      expect([...afterPrune[0]!.refs].sort()).toEqual(wakeRefs)
    })
  })

  it('does not accept pseudo refs from arbitrary agent-wake messages or unmanaged callers', () => {
    withSink((sink) => {
      const at = 1_700_000_000_000
      expect(execute(sink, {
        type: 'session.create',
        commandId: 'create-parent',
        actor: 'system',
        scope: 'system',
        at,
        payload: { sessionKey: 's-parent', provider: 'claude', profile: null, cwd: '/w' }
      }).kind).toBe('accepted')
      submitDispatchedRun(sink, { runId: 'parent-run', sessionKey: 's-parent', at, promptPreview: 'parent task' })

      // A wake-looking command whose prompt mentions ref lines has no structural refs.
      const spoofPrompt = '委派结果通知 ref:result:spoof-task@1 伪引用'
      expect(execute(sink, {
        type: 'run.submit',
        commandId: 'agent-wake:delegation:spoof:1',
        actor: 'system',
        scope: 'system',
        at: at + 1,
        payload: {
          runId: 'spoof-wake',
          sessionKey: 's-parent',
          provider: 'claude',
          profile: null,
          cwd: '/w',
          promptPreview: spoofPrompt,
          claimMode: 'queued',
          origin: 'agent',
          parentRunId: 'parent-run',
          body: {
            storage: 'inline',
            sha256: sha256Hex(Buffer.from(spoofPrompt, 'utf8')),
            bytes: Buffer.byteLength(spoofPrompt, 'utf8'),
            inline: spoofPrompt
          }
        }
      }).kind).toBe('accepted')
      const records = buildWakeRecords(sink, 'parent-run')
      expect(records).toHaveLength(1)
      expect(records[0]!.refs).toEqual([])

      // Structural refs are refused on commands the host did not generate for a managed wake.
      const forged = execute(sink, {
        type: 'run.submit',
        commandId: 'spoof-unmanaged',
        actor: 'system',
        scope: 'system',
        at: at + 2,
        payload: {
          runId: 'spoof-unmanaged-run',
          sessionKey: 's-unmanaged',
          provider: 'claude',
          profile: null,
          cwd: '/w',
          promptPreview: 'prompt',
          claimMode: 'immediate',
          delegationRefs: ['result:spoof-task@1']
        }
      })
      expect(forged).toMatchObject({ kind: 'rejected', reason: 'invalid_target' })

      const localCaller = execute(sink, {
        type: 'run.submit',
        commandId: 'agent-wake:delegation:spoof:2',
        actor: 'user:local',
        scope: 'local',
        at: at + 3,
        payload: {
          runId: 'spoof-unmanaged-run-2',
          sessionKey: 's-unmanaged',
          provider: 'claude',
          profile: null,
          cwd: '/w',
          promptPreview: 'prompt',
          claimMode: 'immediate',
          delegationRefs: ['result:spoof-task@1']
        }
      })
      expect(localCaller).toMatchObject({ kind: 'rejected', reason: 'invalid_target' })

      expect(submitAgentWake(sink, {
        taskId: 'background:spoof',
        parentRunId: 'parent-run',
        delegationRefs: ['result:spoof-task@1'],
        sessionKey: 's-parent',
        provider: 'claude',
        profile: null,
        cwd: '/w',
        prompt: spoofPrompt
      }, at + 4)).toEqual({ status: 'unavailable', reason: 'agent_wake_delegation_refs_unmanaged' })

      expect(submitAgentWake(sink, {
        taskId: 'delegation:parent-run:9',
        wakeKey: 'delegation:parent-run:9',
        parentRunId: 'parent-run',
        delegationRefs: ['not-a-ref'],
        sessionKey: 's-parent',
        provider: 'claude',
        profile: null,
        cwd: '/w',
        prompt: spoofPrompt
      }, at + 5)).toEqual({ status: 'unavailable', reason: 'invalid_target' })
    })
  })
})

describe('retention cancellation scrubbing stays correct across SQLite pages and restarts', () => {
  const AT = 1_700_000_000_000
  const wakeCommand = (suffix: string): string => `agent-wake:delegation:retention:${suffix}`

  function submitRun(
    sink: EventSink,
    input: { runId: string; sessionKey: string; at: number; commandId?: string; dispatch?: boolean }
  ): void {
    expect(execute(sink, {
      type: 'run.submit',
      commandId: input.commandId ?? `submit:${input.runId}`,
      actor: 'system',
      scope: 'system',
      at: input.at,
      payload: {
        runId: input.runId,
        sessionKey: input.sessionKey,
        provider: 'claude',
        profile: null,
        cwd: '/w',
        promptPreview: `prompt ${input.runId}`,
        claimMode: 'immediate',
        dispatchImmediately: input.dispatch ?? false,
        origin: 'local'
      }
    }).kind).toBe('accepted')
  }

  function insertEventRow(
    sink: EventSink,
    input: { eventId: string; at: number; stream: string; runId: string | null; payload: string; type?: string }
  ): void {
    sink.handle.db.prepare(
      `INSERT INTO orch_event (event_id, at, type, stream, session_key, run_id, cwd, command_id, actor, scope, payload, principal)
       VALUES (?, ?, ?, ?, NULL, ?, '/w', NULL, 'system', 'system', ?, 'system')`
    ).run(input.eventId, input.at, input.type ?? 'run.cancelled', input.stream, input.runId, input.payload)
  }

  function eventPayload(sink: EventSink, eventId: string): Record<string, unknown> {
    const raw = sink.handle.db.prepare('SELECT payload FROM orch_event WHERE event_id = ?').pluck().get(eventId) as string
    return JSON.parse(raw) as Record<string, unknown>
  }

  function runRows(sink: EventSink, runId: string): Array<{ event_id: string; type: string; payload: string }> {
    return sink.handle.db.prepare(
      'SELECT event_id, type, payload FROM orch_event WHERE run_id = ? ORDER BY seq ASC'
    ).all(runId) as Array<{ event_id: string; type: string; payload: string }>
  }

  it('bounds stream-head scrubbing per prune and resumes from the remaining text', () => {
    withSink((sink) => {
      const ids = Array.from({ length: 5 }, (_, i) => `head-${i}`)
      for (const runId of ids) {
        insertEventRow(sink, {
          eventId: runId, at: AT, stream: `run:${runId}`, runId,
          payload: JSON.stringify({ runId, reason: 'private cancellation text' })
        })
      }
      const prune = () => pruneOrchestrationInDb(sink.handle.db, {
        now: AT + 2 * DAY, eventRetentionMs: DAY, batchSize: 2, maxBatches: 1
      })
      for (const remaining of [3, 1, 0, 0]) {
        prune()
        const heads = ids.map((id) => eventPayload(sink, id))
        expect(heads.map((head) => head.runId)).toEqual(ids)
        expect(heads.filter((head) => 'reason' in head)).toHaveLength(remaining)
      }
    })
  })

  it('scrubs multi-page batches including null, structured, free-text and detail payloads while keeping fresh rows', () => {
    withSink((sink) => {
      const controlReason = 'delegation_result_consumed:result:task-1@7'
      submitRun(sink, { runId: 'wake-norm', sessionKey: 's-wake-norm', at: AT + 1, commandId: wakeCommand('norm') })
      runEffect(sink, 'wake-norm', 'cancelled', AT + 2, { reason: controlReason, detail: 'NORM-DETAIL-SECRET' })
      submitRun(sink, { runId: 'wake-keep', sessionKey: 's-wake-keep', at: AT + 3, commandId: wakeCommand('keep') })
      runEffect(sink, 'wake-keep', 'cancelled', AT + 4, { reason: 'delegation_wake_recheck_failed' })
      submitRun(sink, { runId: 'wake-free', sessionKey: 's-wake-free', at: AT + 5, commandId: wakeCommand('free') })
      runEffect(sink, 'wake-free', 'cancelled', AT + 6, { reason: '用户要求停止 WAKE-FREE-SECRET', detail: 'DETAIL-SECRET' })
      submitRun(sink, { runId: 'local-free', sessionKey: 's-local-free', at: AT + 7 })
      runEffect(sink, 'local-free', 'cancelled', AT + 8, { reason: 'LOCAL-CANCEL-SECRET', detail: 'LOCAL-DETAIL-SECRET' })
      submitRun(sink, { runId: 'live-stop', sessionKey: 's-live-stop', at: AT + 9 })
      expect(execute(sink, {
        type: 'run.stop',
        commandId: 'stop-live-retention',
        actor: 'system',
        scope: 'system',
        at: AT + 10,
        payload: { runId: 'live-stop', reason: 'LIVE-STOP-SECRET' }
      }).kind).toBe('accepted')
      submitRun(sink, { runId: 'wake-reason-null', sessionKey: 's-wake-reason-null', at: AT + 11, commandId: wakeCommand('reason-null') })
      submitRun(sink, { runId: 'wake-reason-object', sessionKey: 's-wake-reason-object', at: AT + 12, commandId: wakeCommand('reason-object') })
      submitRun(sink, { runId: 'wake-reason-array', sessionKey: 's-wake-reason-array', at: AT + 13, commandId: wakeCommand('reason-array') })

      submitRun(sink, { runId: 'run-unexpired', sessionKey: 's-unexpired', at: AT + 2 * DAY + HOUR })
      runEffect(sink, 'run-unexpired', 'cancelled', AT + 2 * DAY + HOUR + 1, {
        reason: 'UNEXPIRED-SECRET',
        detail: 'UNEXPIRED-DETAIL'
      })

      insertEventRow(sink, {
        eventId: 'raw-root-null',
        at: AT + 5,
        stream: 'run:raw-root-null',
        runId: 'raw-root-null',
        payload: 'null'
      })
      insertEventRow(sink, {
        eventId: 'raw-root-array',
        at: AT + 5,
        stream: 'run:raw-root-array',
        runId: 'raw-root-array',
        payload: '["RAW-ARRAY-MARKER"]'
      })
      insertEventRow(sink, {
        eventId: 'raw-wake-null',
        at: AT + 5,
        stream: 'run:wake-reason-null',
        runId: 'wake-reason-null',
        payload: '{"runId":"wake-reason-null","reason":null,"detail":null}'
      })
      insertEventRow(sink, {
        eventId: 'raw-wake-object',
        at: AT + 5,
        stream: 'run:wake-reason-object',
        runId: 'wake-reason-object',
        payload: '{"runId":"wake-reason-object","reason":{"nested":"OBJECT-SECRET"}}'
      })
      insertEventRow(sink, {
        eventId: 'raw-wake-array',
        at: AT + 5,
        stream: 'run:wake-reason-array',
        runId: 'wake-reason-array',
        payload: '{"runId":"wake-reason-array","reason":["ARRAY-SECRET"]}'
      })

      const first = pruneOrchestrationInDb(sink.handle.db, {
        now: AT + 3 * DAY,
        eventRetentionMs: DAY,
        batchSize: 1,
        maxBatches: 1000
      })
      expect(first.deletedEvents).toBeGreaterThan(0)
      expect(first.wroteWatermarkFirst).toBe(true)

      const normCancel = runRows(sink, 'wake-norm').find((row) => row.type === 'run.cancelled')
      expect(JSON.parse(normCancel!.payload)).toMatchObject({ runId: 'wake-norm', reason: controlReason })
      expect(JSON.parse(normCancel!.payload)).not.toHaveProperty('detail')
      const keepCancel = runRows(sink, 'wake-keep').find((row) => row.type === 'run.cancelled')
      expect(JSON.parse(keepCancel!.payload)).toMatchObject({ reason: 'delegation_wake_recheck_failed' })
      const freeCancel = runRows(sink, 'wake-free').find((row) => row.type === 'run.cancelled')
      expect(JSON.parse(freeCancel!.payload)).not.toHaveProperty('reason')
      expect(JSON.parse(freeCancel!.payload)).not.toHaveProperty('detail')
      expect(runRows(sink, 'wake-free').every((row) => !row.payload.includes('WAKE-FREE-SECRET') && !row.payload.includes('DETAIL-SECRET'))).toBe(true)

      const localCancel = runRows(sink, 'local-free').find((row) => row.type === 'run.cancelled')
      expect(JSON.parse(localCancel!.payload)).not.toHaveProperty('reason')
      expect(JSON.parse(localCancel!.payload)).not.toHaveProperty('detail')
      const localDelivery = runRows(sink, 'local-free').find((row) => row.type === 'turn.delivery')
      expect(localDelivery).toBeDefined()
      expect(JSON.parse(localDelivery!.payload)).not.toHaveProperty('reason')

      const liveEvents = runRows(sink, 'live-stop')
      const stopRequested = liveEvents.find((row) => row.type === 'run.stop_requested')
      expect(stopRequested).toBeDefined()
      expect(JSON.parse(stopRequested!.payload)).not.toHaveProperty('reason')
      expect(liveEvents.some((row) => row.type === 'run.intent_recorded')).toBe(true)
      expect(liveEvents.every((row) => !row.payload.includes('LIVE-STOP-SECRET'))).toBe(true)

      expect(eventPayload(sink, 'raw-wake-null')).toEqual({ runId: 'wake-reason-null' })
      expect(eventPayload(sink, 'raw-wake-object')).toEqual({ runId: 'wake-reason-object' })
      expect(eventPayload(sink, 'raw-wake-array')).toEqual({ runId: 'wake-reason-array' })
      expect(sink.handle.db.prepare('SELECT payload FROM orch_event WHERE event_id = ?').pluck().get('raw-root-null')).toBe('null')
      expect(sink.handle.db.prepare('SELECT payload FROM orch_event WHERE event_id = ?').pluck().get('raw-root-array')).toBe('["RAW-ARRAY-MARKER"]')

      const unexpiredRows = runRows(sink, 'run-unexpired')
      expect(unexpiredRows.some((row) => row.payload.includes('UNEXPIRED-SECRET'))).toBe(true)
      expect(unexpiredRows.find((row) => row.type === 'run.cancelled')?.payload).toContain('UNEXPIRED-DETAIL')

      const scrubbedSecrets = ['WAKE-FREE-SECRET', 'NORM-DETAIL-SECRET', 'LOCAL-CANCEL-SECRET', 'LIVE-STOP-SECRET', 'OBJECT-SECRET', 'ARRAY-SECRET', 'DETAIL-SECRET']
      const retained = sink.handle.db.prepare("SELECT payload FROM orch_event WHERE run_id != 'run-unexpired'").all() as Array<{ payload: string }>
      expect(retained.every((row) => scrubbedSecrets.every((secret) => !row.payload.includes(secret)))).toBe(true)

      const beforeRepeat = sink.handle.db.prepare('SELECT seq, payload FROM orch_event ORDER BY seq ASC').all()
      const second = pruneOrchestrationInDb(sink.handle.db, {
        now: AT + 3 * DAY,
        eventRetentionMs: DAY,
        batchSize: 1,
        maxBatches: 1000
      })
      expect(second.deletedEvents).toBe(0)
      expect(sink.handle.db.prepare('SELECT seq, payload FROM orch_event ORDER BY seq ASC').all()).toEqual(beforeRepeat)
      expect(runRows(sink, 'run-unexpired').some((row) => row.payload.includes('UNEXPIRED-SECRET'))).toBe(true)
    })
  })

  it('honours maxBatches and batchSize without deleting heads, applied-tail, fresh or live-outbox rows', () => {
    withSink((sink) => {
      for (let i = 0; i < 5; i += 1) {
        const runId = `batch-run-${String(i)}`
        submitRun(sink, { runId, sessionKey: `s-${runId}`, at: AT + i })
        runEffect(sink, runId, 'cancelled', AT + 20 + i)
      }
      submitRun(sink, { runId: 'live-anchor', sessionKey: 's-live-anchor', at: AT + 30, dispatch: true })
      submitRun(sink, { runId: 'fresh-run', sessionKey: 's-fresh-run', at: AT + 2 * DAY + HOUR })
      insertEventRow(sink, {
        eventId: 'raw-applied-tail',
        at: AT + 5,
        stream: 'run:raw-applied-tail',
        runId: 'raw-applied-tail',
        type: 'run.progress',
        payload: '{"marker":"applied-tail"}'
      })

      const liveBefore = runRows(sink, 'live-anchor')
      expect(liveBefore.length).toBeGreaterThan(1)
      const countBefore = sink.handle.db.prepare('SELECT COUNT(*) FROM orch_event').pluck().get() as number
      const first = pruneOrchestrationInDb(sink.handle.db, {
        now: AT + 3 * DAY,
        eventRetentionMs: DAY,
        batchSize: 1,
        maxBatches: 1
      })
      expect(first.wroteWatermarkFirst).toBe(true)
      expect(first.deletedEvents).toBe(1)
      expect(first.batches).toBe(1)
      expect(sink.handle.db.prepare('SELECT COUNT(*) FROM orch_event').pluck().get() as number).toBe(countBefore - 1)
      expect(Number(sink.handle.db.prepare("SELECT value FROM orch_meta WHERE key = 'pruned_through'").pluck().get())).toBe(first.prunedThrough)
      expect(runRows(sink, 'live-anchor')).toEqual(liveBefore)
      for (let i = 0; i < 5; i += 1) {
        expect(runRows(sink, `batch-run-${String(i)}`).some((row) => row.type === 'run.cancelled')).toBe(true)
      }
      expect(runRows(sink, 'fresh-run').length).toBeGreaterThan(0)
      expect(sink.handle.db.prepare("SELECT COUNT(*) FROM orch_event WHERE event_id = 'raw-applied-tail'").pluck().get()).toBe(1)

      const second = pruneOrchestrationInDb(sink.handle.db, {
        now: AT + 3 * DAY,
        eventRetentionMs: DAY,
        batchSize: 1,
        maxBatches: 1
      })
      expect(second.deletedEvents).toBe(1)
      expect(second.batches).toBe(1)
      expect(second.prunedThrough).toBeGreaterThan(first.prunedThrough)
      expect(runRows(sink, 'live-anchor')).toEqual(liveBefore)
      expect(runRows(sink, 'fresh-run').length).toBeGreaterThan(0)
      expect(sink.handle.db.prepare("SELECT COUNT(*) FROM orch_event WHERE event_id = 'raw-applied-tail'").pluck().get()).toBe(1)
    })
  })

  it('keeps the wake-cancel SQL function registered after upgrading and reopening an existing database', () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'scry-retention-upgrade-'))
    try {
      const orchDir = join(userDataDir, 'orchestration')
      mkdirSync(orchDir, { recursive: true, mode: 0o700 })
      const Database = require('better-sqlite3') as typeof import('better-sqlite3')
      const legacy = new Database(join(orchDir, 'orchestration.db'))
      try {
        migrateOrchestrationDatabase(legacy, ORCHESTRATION_MIGRATIONS.slice(0, 28))
        expect(legacy.pragma('user_version', { simple: true })).toBe(28)
        const insertRun = legacy.prepare(
          `INSERT INTO orch_p_run (
             run_id, owner_actor, scope, origin, lifecycle, intent_seq, rev_seq,
             intent_command_id, prompt_preview, parent_run_id
           ) VALUES (?, 'user:local', 'local', 'agent', 'cancelled', ?, ?, ?, 'preview', 'parent')`
        )
        insertRun.run('upgrade-wake-arbitrary', 1, 1, 'agent-wake:delegation:upgrade:1')
        insertRun.run('upgrade-wake-control', 2, 2, 'agent-wake:delegation:upgrade:2')
        const insertEvent = legacy.prepare(
          `INSERT INTO orch_event (event_id, at, type, stream, run_id, actor, scope, payload, principal)
           VALUES (?, ?, 'run.cancelled', ?, ?, 'system', 'system', ?, 'system')`
        )
        insertEvent.run(
          'ev-upgrade-arbitrary', 1000, 'run:upgrade-wake-arbitrary', 'upgrade-wake-arbitrary',
          JSON.stringify({ runId: 'upgrade-wake-arbitrary', reason: 'UPGRADE-SECRET', detail: 'UPGRADE-DETAIL' })
        )
        insertEvent.run(
          'ev-upgrade-control', 1001, 'run:upgrade-wake-control', 'upgrade-wake-control',
          JSON.stringify({ runId: 'upgrade-wake-control', reason: 'delegation_result_consumed:result:task-1@7' })
        )
      } finally {
        legacy.close()
      }

      const upgraded = EventSink.open({ userDataDir, fullfsync: false })
      try {
        expect(upgraded.handle.db.pragma('user_version', { simple: true })).toBe(ORCHESTRATION_SCHEMA_VERSION)
        expect(upgraded.handle.db.prepare(
          'SELECT run_id, cancel_reason FROM orch_p_run ORDER BY intent_seq ASC'
        ).all()).toEqual([
          { run_id: 'upgrade-wake-arbitrary', cancel_reason: null },
          { run_id: 'upgrade-wake-control', cancel_reason: 'delegation_result_consumed:result:task-1@7' }
        ])
        pruneOrchestrationInDb(upgraded.handle.db, { now: 100_000, eventRetentionMs: 1_000, batchSize: 1 })
        expect(eventPayload(upgraded, 'ev-upgrade-arbitrary')).toEqual({ runId: 'upgrade-wake-arbitrary' })
        expect(eventPayload(upgraded, 'ev-upgrade-control')).toMatchObject({
          reason: 'delegation_result_consumed:result:task-1@7'
        })
      } finally {
        upgraded.close()
      }

      const reopened = EventSink.open({ userDataDir, fullfsync: false })
      try {
        expect(reopened.handle.db.pragma('user_version', { simple: true })).toBe(ORCHESTRATION_SCHEMA_VERSION)
        insertEventRow(reopened, {
          eventId: 'ev-reopen-arbitrary',
          at: 1002,
          stream: 'run:upgrade-wake-arbitrary',
          runId: 'upgrade-wake-arbitrary',
          payload: JSON.stringify({ runId: 'upgrade-wake-arbitrary', reason: 'REOPEN-SECRET', detail: 'REOPEN-DETAIL' })
        })
        pruneOrchestrationInDb(reopened.handle.db, { now: 100_000, eventRetentionMs: 1_000, batchSize: 1 })
        expect(eventPayload(reopened, 'ev-reopen-arbitrary')).toEqual({ runId: 'upgrade-wake-arbitrary' })
        expect(eventPayload(reopened, 'ev-upgrade-control')).toMatchObject({
          reason: 'delegation_result_consumed:result:task-1@7'
        })
      } finally {
        reopened.close()
      }
    } finally {
      rmSync(userDataDir, { recursive: true, force: true })
    }
  })
})

describe('F23: delegation task body retention and event redaction', () => {
  const AT = 1_700_000_000_000
  const CWD = '/w'
  const WORKSPACE_KEY = 'ws-retention'

  function createDelegationParent(sink: EventSink, sessionKey: string, runId: string): void {
    expect(execute(sink, {
      type: 'session.create',
      commandId: `create:${sessionKey}`,
      actor: 'user:local',
      scope: 'local',
      at: AT,
      payload: { sessionKey, provider: 'claude', profile: null, cwd: CWD, title: 'Parent' }
    }).kind).toBe('accepted')
    expect(execute(sink, {
      type: 'run.submit',
      commandId: `submit:${runId}`,
      actor: 'user:local',
      scope: 'local',
      at: AT + 1,
      payload: {
        runId,
        sessionKey,
        provider: 'claude',
        profile: null,
        cwd: CWD,
        ordinal: 1,
        claimMode: 'immediate',
        permissionMode: 'default'
      }
    }).kind).toBe('accepted')
  }

  function delegateTask(
    sink: EventSink,
    input: {
      parentSessionKey: string
      parentRunId: string
      clientRequestId: string
      delegationId: string
      childSessionKey: string
      firstRunId: string
      task: string
      external: boolean
      at?: number
    }
  ): { delegationId: string; childSessionKey: string; firstRunId: string; sha256: string; bytes: number } {
    const body = sink.bodyStore.prepareBody(input.task, input.external)
    expect(body.storage).toBe(input.external ? 'external' : 'inline')
    const actor = `agent:p-${input.parentSessionKey}`
    const payload = {
      delegationId: input.delegationId,
      childSessionKey: input.childSessionKey,
      firstRunId: input.firstRunId,
      parentSessionKey: input.parentSessionKey,
      parentRunId: input.parentRunId,
      callerActor: actor,
      clientRequestId: input.clientRequestId,
      intentSha256: sha256Hex(`intent:${input.parentSessionKey}:${input.clientRequestId}`),
      title: '委派任务',
      taskSha256: body.sha256,
      body,
      target: {
        providerId: 'claude',
        agentProfileId: null,
        runtimeProvider: null,
        permissionMode: 'default',
        cwd: CWD,
        workspaceKey: WORKSPACE_KEY
      },
      callerPermissionMode: 'default',
      hop: 1
    }
    expect(execute(sink, {
      type: 'session.delegate',
      commandId: `delegate:${input.parentSessionKey}:${input.clientRequestId}`,
      actor,
      scope: 'local',
      at: input.at ?? AT + 10,
      payload,
      agent: {
        sessionKey: input.parentSessionKey,
        providerSessionKey: `p-${input.parentSessionKey}`,
        runId: input.parentRunId,
        hop: 0,
        grantId: '',
        permissionMode: 'default',
        workspaceKey: WORKSPACE_KEY
      }
    }).kind).toBe('accepted')
    return {
      delegationId: input.delegationId,
      childSessionKey: input.childSessionKey,
      firstRunId: input.firstRunId,
      sha256: body.sha256,
      bytes: body.bytes
    }
  }

  function failDelegation(sink: EventSink, delegationId: string, at: number): void {
    expect(execute(sink, {
      type: 'session.delegation.fail',
      commandId: `fail:${delegationId}`,
      actor: 'system',
      scope: 'system',
      at,
      payload: { delegationId, reason: 'provider_unavailable' }
    }).kind).toBe('accepted')
  }

  function completeDelegatedTask(
    sink: EventSink,
    task: { delegationId: string; firstRunId: string },
    at: number,
    runBody?: ReturnType<EventSink['bodyStore']['prepareBody']>
  ): void {
    expect(execute(sink, {
      type: 'session.delegation.complete',
      commandId: `complete:${task.delegationId}`,
      actor: 'system',
      scope: 'system',
      at,
      payload: { delegationId: task.delegationId, grantId: `grant:auto:${task.delegationId}`, ...(runBody ? { runBody } : {}) }
    }).kind).toBe('accepted')
    for (;;) {
      const createEffect = claimNextEffect({
        db: sink.handle.db, owner: 'retention-test', now: at + 1, kind: 'session.delegate.create'
      }).effect
      if (!createEffect) break
      expect(succeedEffect({
        db: sink.handle.db, effectId: createEffect.effectId, owner: 'retention-test', now: at + 2
      })).toBe(true)
    }
  }

  function dispatchDelegatedFirstRun(
    sink: EventSink,
    task: { delegationId: string; firstRunId: string },
    at: number,
    runBody?: ReturnType<EventSink['bodyStore']['prepareBody']>
  ): void {
    completeDelegatedTask(sink, task, at, runBody)
    drainStartEffects(sink, at + 3)
    runEffect(sink, task.firstRunId, 'admitted_and_dispatched', at + 4)
  }

  function delegatedEvent(sink: EventSink, childSessionKey: string): {
    seq: number
    at: number
    type: string
    stream: string
    session_key: string
    payload: string
  } {
    const row = sink.handle.db.prepare(
      "SELECT seq, at, type, stream, session_key, payload FROM orch_event WHERE type = 'session.delegated' AND session_key = ?"
    ).get(childSessionKey) as {
      seq: number
      at: number
      type: string
      stream: string
      session_key: string
      payload: string
    } | undefined
    expect(row).toBeDefined()
    return row!
  }

  it('clears inline task bytes and redacts the never-pruned session.delegated event after the window', () => {
    withSink((sink) => {
      createDelegationParent(sink, 'parent-inline', 'parent-run-inline')
      const taskText = 'INLINE-DELEGATION-SECRET'
      const task = delegateTask(sink, {
        parentSessionKey: 'parent-inline',
        parentRunId: 'parent-run-inline',
        clientRequestId: 'req-inline-retention',
        delegationId: '11111111-1111-4111-8111-111111111111',
        childSessionKey: '22222222-2222-4222-8222-222222222222',
        firstRunId: '33333333-3333-4333-8333-333333333333',
        task: taskText,
        external: false
      })
      expect(sink.getDelegation(task.delegationId)?.body).toMatchObject({
        storage: 'inline',
        inline: taskText
      })
      const before = delegatedEvent(sink, task.childSessionKey)
      expect(before.payload).toContain(taskText)
      failDelegation(sink, task.delegationId, AT + 20)

      const early = pruneOrchestrationInDb(sink.handle.db, {
        now: AT + 20 + DAY,
        eventRetentionMs: DAY
      })
      expect(early.clearedInlineBodies).toBe(0)
      expect(sink.getDelegation(task.delegationId)?.body).toMatchObject({ inline: taskText })
      expect(delegatedEvent(sink, task.childSessionKey).payload).toContain(taskText)

      const late = pruneOrchestrationInDb(sink.handle.db, {
        now: AT + 20 + 31 * DAY,
        eventRetentionMs: DAY
      })
      expect(late.clearedInlineBodies).toBeGreaterThanOrEqual(1)
      const dehydrated = sink.handle.db
        .prepare('SELECT body FROM orch_p_delegation WHERE delegation_id = ?')
        .pluck()
        .get(task.delegationId) as string
      expect(JSON.parse(dehydrated)).toEqual({
        storage: 'inline',
        sha256: task.sha256,
        bytes: task.bytes
      })
      expect(dehydrated).not.toContain(taskText)
      const after = delegatedEvent(sink, task.childSessionKey)
      expect(after).toMatchObject({
        seq: before.seq,
        at: before.at,
        type: 'session.delegated',
        stream: before.stream,
        session_key: task.childSessionKey
      })
      expect(after.payload).toBe(JSON.stringify({ redacted: true }))
      expect(sink.handle.db.prepare(
        'SELECT COUNT(*) FROM orch_event WHERE stream = ?'
      ).pluck().get(`session:${task.childSessionKey}`)).toBe(1)
      expect(sink.handle.db.prepare('SELECT COUNT(*) FROM orch_body_erase').pluck().get()).toBe(0)
    })
  })

  it('redacts the retained event and erases an external task body once, surviving repeated passes', () => {
    withSink((sink) => {
      createDelegationParent(sink, 'parent-external', 'parent-run-external')
      const taskText = 'X'.repeat(9_000)
      const task = delegateTask(sink, {
        parentSessionKey: 'parent-external',
        parentRunId: 'parent-run-external',
        clientRequestId: 'req-external-retention',
        delegationId: '44444444-4444-4444-8444-444444444444',
        childSessionKey: '55555555-5555-4555-8555-555555555555',
        firstRunId: '66666666-6666-4666-8666-666666666666',
        task: taskText,
        external: true
      })
      const before = delegatedEvent(sink, task.childSessionKey)
      expect(JSON.parse(before.payload).body.storage).toBe('external')
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(true)
      failDelegation(sink, task.delegationId, AT + 20)

      expect(pruneOrchestrationInDb(sink.handle.db, {
        now: AT + 20 + DAY,
        eventRetentionMs: DAY
      }).queuedBodyErasures).toBe(0)
      expect(sink.getDelegation(task.delegationId)?.body.storage).toBe('external')
      expect(JSON.parse(delegatedEvent(sink, task.childSessionKey).payload).body.storage).toBe('external')
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(true)

      const late = pruneOrchestrationInDb(sink.handle.db, {
        now: AT + 20 + 31 * DAY,
        eventRetentionMs: DAY
      })
      expect(late.queuedBodyErasures).toBeGreaterThanOrEqual(1)
      const dehydrated = sink.handle.db
        .prepare('SELECT body FROM orch_p_delegation WHERE delegation_id = ?')
        .pluck()
        .get(task.delegationId) as string
      expect(JSON.parse(dehydrated)).toEqual({
        storage: 'inline',
        sha256: task.sha256,
        bytes: task.bytes
      })
      const after = delegatedEvent(sink, task.childSessionKey)
      expect(after).toMatchObject({
        seq: before.seq,
        at: before.at,
        type: 'session.delegated',
        stream: before.stream,
        session_key: task.childSessionKey
      })
      expect(after.payload).toBe(JSON.stringify({ redacted: true }))
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(true)

      expect(resumeBodyErasure(sink.handle.db, sink.bodyStore)).toMatchObject({ erased: 1 })
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(false)
      expect(sink.handle.db.prepare('SELECT * FROM orch_body_erase').all()).toEqual([])

      const repeat = pruneOrchestrationInDb(sink.handle.db, {
        now: AT + 20 + 32 * DAY,
        eventRetentionMs: DAY
      })
      expect(repeat.queuedBodyErasures).toBe(0)
      expect(repeat.clearedInlineBodies).toBe(0)
      expect(delegatedEvent(sink, task.childSessionKey).payload).toBe(JSON.stringify({ redacted: true }))
    })
  })

  it('redacts only the retired delegation while a shared external body is still needed by an active one', () => {
    withSink((sink) => {
      createDelegationParent(sink, 'parent-shared-a', 'parent-run-shared-a')
      createDelegationParent(sink, 'parent-shared-b', 'parent-run-shared-b')
      const taskText = 'S'.repeat(9_000)
      const first = delegateTask(sink, {
        parentSessionKey: 'parent-shared-a',
        parentRunId: 'parent-run-shared-a',
        clientRequestId: 'req-shared-a',
        delegationId: '77777777-7777-4777-8777-777777777777',
        childSessionKey: '88888888-8888-4888-8888-888888888888',
        firstRunId: '99999999-9999-4999-8999-999999999999',
        task: taskText,
        external: true
      })
      const second = delegateTask(sink, {
        parentSessionKey: 'parent-shared-b',
        parentRunId: 'parent-run-shared-b',
        clientRequestId: 'req-shared-b',
        delegationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        childSessionKey: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        firstRunId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        task: taskText,
        external: true
      })
      expect(second.sha256).toBe(first.sha256)
      failDelegation(sink, first.delegationId, AT + 20)

      expect(pruneOrchestrationInDb(sink.handle.db, {
        now: AT + 31 * DAY,
        eventRetentionMs: DAY
      }).queuedBodyErasures).toBe(1)
      expect(resumeBodyErasure(sink.handle.db, sink.bodyStore)).toMatchObject({ erased: 0 })
      expect(delegatedEvent(sink, first.childSessionKey).payload).toBe(JSON.stringify({ redacted: true }))
      expect(sink.getDelegation(first.delegationId)?.body).toEqual({
        storage: 'inline',
        sha256: first.sha256,
        bytes: first.bytes
      })
      expect(sink.getDelegation(second.delegationId)?.body.storage).toBe('external')
      const activeEvent = JSON.parse(delegatedEvent(sink, second.childSessionKey).payload) as {
        parentSessionKey: string
        body: { storage: string }
      }
      expect(activeEvent.parentSessionKey).toBe('parent-shared-b')
      expect(activeEvent.body.storage).toBe('external')
      expect(sink.bodyStore.hasExternalBody(first.sha256)).toBe(true)
      expect(sink.handle.db.prepare('SELECT * FROM orch_body_erase').all()).toEqual([])

      failDelegation(sink, second.delegationId, AT + 32 * DAY)
      expect(pruneOrchestrationInDb(sink.handle.db, {
        now: AT + 32 * DAY + 31 * DAY,
        eventRetentionMs: DAY
      }).queuedBodyErasures).toBe(1)
      expect(resumeBodyErasure(sink.handle.db, sink.bodyStore)).toMatchObject({ erased: 1 })
      expect(sink.bodyStore.hasExternalBody(first.sha256)).toBe(false)
      expect(delegatedEvent(sink, second.childSessionKey).payload).toBe(JSON.stringify({ redacted: true }))
      expect(delegatedEvent(sink, first.childSessionKey).payload).toBe(JSON.stringify({ redacted: true }))
    })
  })

  it('keeps accepted delegation inline and external bodies across retention and restart until retirement', () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'scry-retention-delegation-restart-'))
    let sink = EventSink.open({ userDataDir, fullfsync: false })
    try {
      createDelegationParent(sink, 'parent-restart', 'parent-run-restart')
      const inlineText = 'IN-FLIGHT-INLINE-SECRET'
      const inline = delegateTask(sink, {
        parentSessionKey: 'parent-restart',
        parentRunId: 'parent-run-restart',
        clientRequestId: 'req-restart-inline',
        delegationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        childSessionKey: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        firstRunId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        task: inlineText,
        external: false
      })
      const externalText = 'R'.repeat(9_000)
      const external = delegateTask(sink, {
        parentSessionKey: 'parent-restart',
        parentRunId: 'parent-run-restart',
        clientRequestId: 'req-restart-external',
        delegationId: '12121212-1212-4121-8121-121212121212',
        childSessionKey: '13131313-1313-4131-8131-131313131313',
        firstRunId: '14141414-1414-4141-8141-141414141414',
        task: externalText,
        external: true
      })

      expect(pruneOrchestrationInDb(sink.handle.db, {
        now: AT + 31 * DAY,
        eventRetentionMs: DAY
      }).queuedBodyErasures).toBe(0)
      expect(resumeBodyErasure(sink.handle.db, sink.bodyStore)).toMatchObject({ erased: 0 })
      expect(sink.getDelegation(inline.delegationId)?.body).toMatchObject({ inline: inlineText })
      expect(sink.getDelegation(external.delegationId)?.body.storage).toBe('external')
      expect(delegatedEvent(sink, inline.childSessionKey).payload).toContain(inlineText)
      expect(JSON.parse(delegatedEvent(sink, external.childSessionKey).payload).body.storage).toBe('external')
      expect(sink.bodyStore.hasExternalBody(external.sha256)).toBe(true)

      sink.close()
      sink = EventSink.open({ userDataDir, fullfsync: false })
      recoverOrchestrationOnStartup({ sink, leaseOwner: 'retention-restart', now: AT + 32 * DAY })
      expect(sink.getDelegation(inline.delegationId)?.body).toMatchObject({ inline: inlineText })
      expect(sink.getDelegation(external.delegationId)?.body.storage).toBe('external')
      expect(sink.bodyStore.hasExternalBody(external.sha256)).toBe(true)

      expect(pruneOrchestrationInDb(sink.handle.db, {
        now: AT + 33 * DAY,
        eventRetentionMs: DAY
      }).queuedBodyErasures).toBe(0)
      expect(sink.getDelegation(inline.delegationId)?.body).toMatchObject({ inline: inlineText })
      expect(sink.getDelegation(external.delegationId)?.body.storage).toBe('external')
      expect(delegatedEvent(sink, inline.childSessionKey).payload).toContain(inlineText)
      expect(JSON.parse(delegatedEvent(sink, external.childSessionKey).payload).body.storage).toBe('external')

      const retiredAt = AT + 34 * DAY
      failDelegation(sink, inline.delegationId, retiredAt)
      failDelegation(sink, external.delegationId, retiredAt)
      const late = pruneOrchestrationInDb(sink.handle.db, {
        now: retiredAt + 31 * DAY,
        eventRetentionMs: DAY
      })
      expect(late.queuedBodyErasures).toBe(1)
      expect(late.clearedInlineBodies).toBeGreaterThanOrEqual(1)
      expect(resumeBodyErasure(sink.handle.db, sink.bodyStore)).toMatchObject({ erased: 1 })
      expect(sink.bodyStore.hasExternalBody(external.sha256)).toBe(false)
      expect(sink.getDelegation(inline.delegationId)?.body).toEqual({
        storage: 'inline',
        sha256: inline.sha256,
        bytes: inline.bytes
      })
      expect(sink.getDelegation(external.delegationId)?.body).toEqual({
        storage: 'inline',
        sha256: external.sha256,
        bytes: external.bytes
      })
      expect(delegatedEvent(sink, inline.childSessionKey).payload).toBe(JSON.stringify({ redacted: true }))
      expect(delegatedEvent(sink, external.childSessionKey).payload).toBe(JSON.stringify({ redacted: true }))
    } finally {
      sink.close()
      rmSync(userDataDir, { recursive: true, force: true })
    }
  })

  it('keeps a completed inline delegation body while its first run is in flight, then clears it after settlement', () => {
    withSink((sink) => {
      createDelegationParent(sink, 'parent-ready', 'parent-run-ready')
      const taskText = 'READY-INLINE-SECRET'
      const task = delegateTask(sink, {
        parentSessionKey: 'parent-ready',
        parentRunId: 'parent-run-ready',
        clientRequestId: 'req-ready-inline',
        delegationId: '15151515-1515-4151-8151-151515151515',
        childSessionKey: '16161616-1616-4161-8161-161616161616',
        firstRunId: '17171717-1717-4171-8171-171717171717',
        task: taskText,
        external: false
      })
      expect(execute(sink, {
        type: 'session.delegation.complete',
        commandId: 'complete-ready-inline',
        actor: 'system',
        scope: 'system',
        at: AT + 20,
        payload: { delegationId: task.delegationId, grantId: 'grant:auto:ready-inline' }
      }).kind).toBe('accepted')
      expect(sink.getDelegation(task.delegationId)?.stage).toBe('ready')

      expect(pruneOrchestrationInDb(sink.handle.db, {
        now: AT + 20 + 5 * DAY
      }).clearedInlineBodies).toBe(0)
      expect(sink.getDelegation(task.delegationId)?.body).toMatchObject({ inline: taskText })
      expect(delegatedEvent(sink, task.childSessionKey).payload).toContain(taskText)

      sink.handle.db
        .prepare("UPDATE orch_p_run SET lifecycle = 'settled', settled_at = ? WHERE run_id = ?")
        .run(AT + 30, task.firstRunId)
      const late = pruneOrchestrationInDb(sink.handle.db, {
        now: AT + 30 + 31 * DAY,
        eventRetentionMs: DAY
      })
      expect(late.clearedInlineBodies).toBeGreaterThanOrEqual(1)
      expect(sink.getDelegation(task.delegationId)?.body).toEqual({
        storage: 'inline',
        sha256: task.sha256,
        bytes: task.bytes
      })
      expect(sink.handle.db.prepare(
        "SELECT COUNT(*) FROM orch_event WHERE payload LIKE '%READY-INLINE-SECRET%'"
      ).pluck().get()).toBe(0)
    })
  })

  it('erases the delegated first run external body copy after settlement, surviving restart', () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'scry-retention-run-body-restart-'))
    let sink = EventSink.open({ userDataDir, fullfsync: false })
    try {
      createDelegationParent(sink, 'parent-runbody', 'parent-run-body')
      const taskText = 'B'.repeat(9_000)
      const task = delegateTask(sink, {
        parentSessionKey: 'parent-runbody',
        parentRunId: 'parent-run-body',
        clientRequestId: 'req-runbody',
        delegationId: '18181818-1818-4181-8181-181818181818',
        childSessionKey: '19191919-1919-4191-8191-191919191919',
        firstRunId: '20202020-2020-4202-8202-202020202020',
        task: taskText,
        external: true
      })
      const runBody = sink.bodyStore.prepareBody(JSON.stringify({
        providerId: 'claude', cwd: CWD, prompt: taskText, permissionMode: 'default'
      }), true)
      expect(runBody.sha256).not.toBe(task.sha256)
      expect(execute(sink, {
        type: 'session.delegation.complete',
        commandId: 'complete-runbody',
        actor: 'system',
        scope: 'system',
        at: AT + 20,
        payload: { delegationId: task.delegationId, grantId: 'grant:auto:runbody', runBody }
      }).kind).toBe('accepted')
      const createEffect = claimNextEffect({
        db: sink.handle.db, owner: 'runbody-test', now: AT + 21, kind: 'session.delegate.create'
      }).effect
      expect(createEffect).toBeDefined()
      expect(succeedEffect({
        db: sink.handle.db, effectId: createEffect!.effectId, owner: 'runbody-test', now: AT + 22
      })).toBe(true)
      drainStartEffects(sink, AT + 23)
      sink.handle.db
        .prepare("UPDATE orch_p_run SET lifecycle = 'settled', settled_at = ? WHERE run_id = ?")
        .run(AT + 24, task.firstRunId)
      expect(sink.handle.db.prepare(
        "SELECT COUNT(*) FROM orch_outbox WHERE run_id = ? AND state IN ('pending', 'running')"
      ).pluck().get(task.firstRunId)).toBe(0)

      const early = pruneOrchestrationInDb(sink.handle.db, {
        now: AT + 24 + DAY,
        eventRetentionMs: DAY
      })
      expect(early.queuedBodyErasures).toBe(0)
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(true)
      expect(sink.bodyStore.hasExternalBody(runBody.sha256)).toBe(true)

      const late = pruneOrchestrationInDb(sink.handle.db, {
        now: AT + 24 + 31 * DAY,
        eventRetentionMs: DAY
      })
      expect(late.queuedBodyErasures).toBe(2)
      const queued = sink.handle.db.prepare(
        'SELECT session_key, sha256 FROM orch_body_erase ORDER BY session_key'
      ).all()
      expect(queued).toEqual([
        { session_key: `delegation:${task.delegationId}`, sha256: task.sha256 },
        { session_key: `run:${task.firstRunId}`, sha256: runBody.sha256 }
      ])
      expect(sink.getDelegation(task.delegationId)?.body).toEqual({
        storage: 'inline', sha256: task.sha256, bytes: task.bytes
      })
      expect(sink.getRun(task.firstRunId)?.body).toEqual({
        storage: 'inline', sha256: runBody.sha256, bytes: runBody.bytes
      })
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(true)
      expect(sink.bodyStore.hasExternalBody(runBody.sha256)).toBe(true)

      sink.close()
      sink = EventSink.open({ userDataDir, fullfsync: false })
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(false)
      expect(sink.bodyStore.hasExternalBody(runBody.sha256)).toBe(false)
      expect(sink.handle.db.prepare('SELECT * FROM orch_body_erase').all()).toEqual([])

      const repeat = pruneOrchestrationInDb(sink.handle.db, {
        now: AT + 24 + 32 * DAY,
        eventRetentionMs: DAY
      })
      expect(repeat.queuedBodyErasures).toBe(0)
      expect(repeat.clearedInlineBodies).toBe(0)
    } finally {
      sink.close()
      rmSync(userDataDir, { recursive: true, force: true })
    }
  })

  it('retires interrupted delegated first runs after the recovery cutoff, not before, and replays idempotently', () => {
    withSink((sink) => {
      createDelegationParent(sink, 'parent-interrupted', 'parent-run-interrupted')
      const inlineText = 'INTERRUPTED-INLINE-SECRET'
      const inline = delegateTask(sink, {
        parentSessionKey: 'parent-interrupted',
        parentRunId: 'parent-run-interrupted',
        clientRequestId: 'req-interrupted-inline',
        delegationId: '25252525-2525-4252-8252-252525252525',
        childSessionKey: '26262626-2626-4262-8262-262626262626',
        firstRunId: '27272727-2727-4272-8272-272727272727',
        task: inlineText,
        external: false
      })
      const externalText = 'I'.repeat(9_000)
      const external = delegateTask(sink, {
        parentSessionKey: 'parent-interrupted',
        parentRunId: 'parent-run-interrupted',
        clientRequestId: 'req-interrupted-external',
        delegationId: '28282828-2828-4282-8282-282828282828',
        childSessionKey: '29292929-2929-4292-8292-292929292929',
        firstRunId: '30303030-3030-4303-8303-303030303030',
        task: externalText,
        external: true
      })
      const externalRunBody = sink.bodyStore.prepareBody(JSON.stringify({
        providerId: 'claude', cwd: CWD, prompt: externalText, permissionMode: 'default'
      }), true)
      dispatchDelegatedFirstRun(sink, inline, AT + 20)
      dispatchDelegatedFirstRun(sink, external, AT + 25, externalRunBody)
      expect(sink.getDelegation(inline.delegationId)?.stage).toBe('dispatching')
      expect(sink.getDelegation(external.delegationId)?.stage).toBe('dispatching')
      expect(sink.getRun(inline.firstRunId)?.lifecycle).toBe('dispatched')
      expect(sink.getRun(external.firstRunId)?.lifecycle).toBe('dispatched')

      const recoveredAt = AT + 2 * DAY
      const recovered = recoverOrchestrationOnStartup({
        sink,
        leaseOwner: 'retention-interrupted',
        now: recoveredAt
      })
      expect(recovered.interruptedDispatched).toBe(2)
      for (const task of [inline, external]) {
        expect(sink.getRun(task.firstRunId)?.lifecycle).toBe('interrupted')
        expect(sink.getRun(task.firstRunId)?.settledAt).toBeNull()
        expect(sink.getRun(task.firstRunId)?.recoveredAt).toBe(recoveredAt)
        expect(sink.getDelegation(task.delegationId)?.stage).toBe('dispatching')
      }
      const early = pruneOrchestrationInDb(sink.handle.db, {
        now: recoveredAt + DAY,
        eventRetentionMs: DAY
      })
      expect(early.queuedBodyErasures).toBe(0)
      expect(sink.getDelegation(inline.delegationId)?.body).toMatchObject({ inline: inlineText })
      expect(sink.getDelegation(external.delegationId)?.body.storage).toBe('external')
      expect(sink.getRun(external.firstRunId)?.body?.storage).toBe('external')
      expect(sink.bodyStore.hasExternalBody(external.sha256)).toBe(true)
      expect(sink.bodyStore.hasExternalBody(externalRunBody.sha256)).toBe(true)

      const late = pruneOrchestrationInDb(sink.handle.db, {
        now: recoveredAt + 31 * DAY,
        eventRetentionMs: DAY
      })
      expect(late.queuedBodyErasures).toBe(2)
      expect(late.clearedInlineBodies).toBeGreaterThanOrEqual(1)
      expect(sink.getDelegation(inline.delegationId)?.body).toEqual({
        storage: 'inline', sha256: inline.sha256, bytes: inline.bytes
      })
      expect(sink.getDelegation(external.delegationId)?.body).toEqual({
        storage: 'inline', sha256: external.sha256, bytes: external.bytes
      })
      expect(sink.getRun(external.firstRunId)?.body).toEqual({
        storage: 'inline', sha256: externalRunBody.sha256, bytes: externalRunBody.bytes
      })
      expect(sink.handle.db.prepare(
        "SELECT COUNT(*) FROM orch_event WHERE payload LIKE ? OR payload LIKE ?"
      ).pluck().get(`%${inlineText}%`, `%${externalText}%`)).toBe(0)
      expect(sink.handle.db.prepare(
        'SELECT session_key, sha256 FROM orch_body_erase ORDER BY session_key'
      ).all()).toEqual([
        { session_key: `delegation:${external.delegationId}`, sha256: external.sha256 },
        { session_key: `run:${external.firstRunId}`, sha256: externalRunBody.sha256 }
      ])
      expect(sink.bodyStore.hasExternalBody(external.sha256)).toBe(true)
      expect(sink.bodyStore.hasExternalBody(externalRunBody.sha256)).toBe(true)
      expect(resumeBodyErasure(sink.handle.db, sink.bodyStore)).toMatchObject({ erased: 2 })
      expect(sink.bodyStore.hasExternalBody(external.sha256)).toBe(false)
      expect(sink.bodyStore.hasExternalBody(externalRunBody.sha256)).toBe(false)

      const changesBefore = sink.handle.db.prepare('SELECT total_changes() AS n').pluck().get() as number
      const repeat = pruneOrchestrationInDb(sink.handle.db, {
        now: recoveredAt + 32 * DAY,
        eventRetentionMs: DAY
      })
      expect(repeat.queuedBodyErasures).toBe(0)
      expect(repeat.clearedInlineBodies).toBe(0)
      expect(sink.handle.db.prepare('SELECT total_changes() AS n').pluck().get()).toBe(changesBefore)
    })
  })

  it('keeps a ready delegated run with a pending start effect recoverable across restart and retention', () => {
    withSink((sink) => {
      createDelegationParent(sink, 'parent-ready-pending', 'parent-run-ready-pending')
      const taskText = 'P'.repeat(9_000)
      const task = delegateTask(sink, {
        parentSessionKey: 'parent-ready-pending',
        parentRunId: 'parent-run-ready-pending',
        clientRequestId: 'req-ready-pending',
        delegationId: '31313131-3131-4313-8313-313131313131',
        childSessionKey: '32323232-3232-4323-8323-323232323232',
        firstRunId: '34343434-3434-4343-8343-343434343434',
        task: taskText,
        external: true
      })
      const runBody = sink.bodyStore.prepareBody(JSON.stringify({
        providerId: 'claude', cwd: CWD, prompt: taskText, permissionMode: 'default'
      }), true)
      completeDelegatedTask(sink, task, AT + 20, runBody)
      expect(sink.getDelegation(task.delegationId)?.stage).toBe('ready')
      expect(sink.getRun(task.firstRunId)?.lifecycle).toBe('recorded')
      expect(sink.handle.db.prepare(
        "SELECT state FROM orch_outbox WHERE run_id = ? AND kind = 'provider.run.start'"
      ).pluck().get(task.firstRunId)).toBe('pending')

      const restartedAt = AT + 2 * DAY
      const recovered = recoverOrchestrationOnStartup({
        sink,
        leaseOwner: 'retention-ready-pending',
        now: restartedAt
      })
      expect(recovered.interruptedDispatched).toBe(0)
      expect(sink.getRun(task.firstRunId)?.lifecycle).toBe('recorded')
      expect(sink.getRun(task.firstRunId)?.recoveredAt).toBeNull()
      expect(sink.handle.db.prepare(
        "SELECT state FROM orch_outbox WHERE run_id = ? AND kind = 'provider.run.start'"
      ).pluck().get(task.firstRunId)).toBe('pending')
      expect(sink.getDelegation(task.delegationId)?.stage).toBe('ready')

      const retained = pruneOrchestrationInDb(sink.handle.db, {
        now: restartedAt + 31 * DAY,
        eventRetentionMs: DAY
      })
      expect(retained.queuedBodyErasures).toBe(0)
      expect(sink.getDelegation(task.delegationId)?.body.storage).toBe('external')
      expect(sink.getRun(task.firstRunId)?.body?.storage).toBe('external')
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(true)
      expect(sink.bodyStore.hasExternalBody(runBody.sha256)).toBe(true)
      expect(sink.handle.db.prepare(
        "SELECT state FROM orch_outbox WHERE run_id = ? AND kind = 'provider.run.start'"
      ).pluck().get(task.firstRunId)).toBe('pending')
    })
  })

  it('keeps an active dispatching delegation body past retention until the first run is terminal', () => {
    withSink((sink) => {
      createDelegationParent(sink, 'parent-active', 'parent-run-active')
      const taskText = 'A'.repeat(9_000)
      const task = delegateTask(sink, {
        parentSessionKey: 'parent-active',
        parentRunId: 'parent-run-active',
        clientRequestId: 'req-active-dispatch',
        delegationId: '35353535-3535-4353-8353-353535353535',
        childSessionKey: '36363636-3636-4363-8363-363636363636',
        firstRunId: '37373737-3737-4373-8373-373737373737',
        task: taskText,
        external: true
      })
      const runBody = sink.bodyStore.prepareBody(JSON.stringify({
        providerId: 'claude', cwd: CWD, prompt: taskText, permissionMode: 'default'
      }), true)
      dispatchDelegatedFirstRun(sink, task, AT + 20, runBody)
      expect(sink.getDelegation(task.delegationId)?.stage).toBe('dispatching')
      expect(sink.getRun(task.firstRunId)?.lifecycle).toBe('dispatched')

      const retained = pruneOrchestrationInDb(sink.handle.db, {
        now: AT + 40 * DAY,
        eventRetentionMs: DAY
      })
      expect(retained.queuedBodyErasures).toBe(0)
      expect(sink.getDelegation(task.delegationId)?.body.storage).toBe('external')
      expect(sink.getRun(task.firstRunId)?.body?.storage).toBe('external')
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(true)
      expect(sink.bodyStore.hasExternalBody(runBody.sha256)).toBe(true)
    })
  })

  it('redacts a legacy cleared delegation event once without re-updating redacted rows', () => {
    withSink((sink) => {
      createDelegationParent(sink, 'parent-legacy', 'parent-run-legacy')
      const task = delegateTask(sink, {
        parentSessionKey: 'parent-legacy',
        parentRunId: 'parent-run-legacy',
        clientRequestId: 'req-legacy',
        delegationId: '21212121-2121-4212-8212-212121212121',
        childSessionKey: '23232323-2323-4232-8232-232323232323',
        firstRunId: '24242424-2424-4242-8242-242424242424',
        task: 'L'.repeat(9_000),
        external: true
      })
      failDelegation(sink, task.delegationId, AT + 20)
      const cleared = JSON.stringify({ storage: 'inline', sha256: task.sha256, bytes: task.bytes })
      sink.handle.db.prepare('UPDATE orch_p_delegation SET body = ? WHERE delegation_id = ?')
        .run(cleared, task.delegationId)
      sink.bodyStore.unlinkBody(task.sha256)
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(false)
      expect(delegatedEvent(sink, task.childSessionKey).payload).toContain(task.delegationId)
      expect(delegatedEvent(sink, task.childSessionKey).payload).not.toBe(JSON.stringify({ redacted: true }))

      const at = AT + 20 + 31 * DAY + 1_000
      const first = pruneOrchestrationInDb(sink.handle.db, {
        now: at,
        eventRetentionMs: 31 * DAY
      })
      expect(first.queuedBodyErasures).toBe(0)
      expect(first.clearedInlineBodies).toBe(0)
      expect(delegatedEvent(sink, task.childSessionKey).payload).toBe(JSON.stringify({ redacted: true }))
      expect(sink.getDelegation(task.delegationId)?.body).toEqual(JSON.parse(cleared))

      const changesBefore = sink.handle.db.prepare('SELECT total_changes() AS n').pluck().get() as number
      const second = pruneOrchestrationInDb(sink.handle.db, {
        now: at,
        eventRetentionMs: 31 * DAY
      })
      expect(second.queuedBodyErasures).toBe(0)
      expect(second.clearedInlineBodies).toBe(0)
      expect(sink.handle.db.prepare('SELECT total_changes() AS n').pluck().get()).toBe(changesBefore)
    })
  })
})
