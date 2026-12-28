import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { canonicalJson, sha256Hex } from './canonical-json'
import { EventSink } from './event-sink'
import { resumeBodyErasure } from './event-sink-maintenance'
import { claimNextEffect, failEffect, succeedEffect } from './effect-outbox'
import { recoverOrchestrationOnStartup } from './recovery'
import { pruneOrchestrationInDb } from './orchestration-retention'
import type { OrchestrationCommand } from './orchestrator-commands'

const DAY = 24 * 3_600_000
const AT = 1_700_000_000_000
const CWD = '/tmp/ws'
const WORKSPACE_KEY = 'ws-key'

function withSink(run: (sink: EventSink) => void): void {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-delegation-body-'))
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    run(sink)
  } finally {
    sink.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
}

function exec(
  sink: EventSink,
  type: string,
  commandId: string,
  payload: Record<string, unknown>,
  options: { at?: number; actor?: string; scope?: 'local' | 'system' } = {}
): void {
  const at = options.at ?? AT
  const result = sink.execute({
    type,
    commandId,
    actor: options.actor ?? 'user:local',
    scope: options.scope ?? 'local',
    at,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as unknown as OrchestrationCommand)
  expect(result.kind, `${type}: ${result.kind === 'rejected' ? result.reason : result.kind}`).toBe('accepted')
}

function createParent(sink: EventSink, sessionKey: string, runId: string): void {
  exec(sink, 'session.create', `create:${sessionKey}`, {
    sessionKey, provider: 'claude', profile: null, cwd: CWD, title: 'Parent'
  })
  exec(sink, 'run.submit', `submit:${runId}`, {
    runId, sessionKey, provider: 'claude', profile: null, cwd: CWD,
    ordinal: 1, claimMode: 'immediate', permissionMode: 'default'
  }, { at: AT + 1 })
}

function delegate(
  sink: EventSink,
  input: {
    parentSessionKey: string; parentRunId: string; clientRequestId: string; task: string; at?: number; external?: boolean
  }
): { delegationId: string; childSessionKey: string; firstRunId: string; sha256: string } {
  const at = input.at ?? AT + 10
  const external = input.external ?? true
  const ids = { delegationId: randomUUID(), childSessionKey: randomUUID(), firstRunId: randomUUID() }
  const body = sink.bodyStore.prepareBody(input.task, external)
  expect(body.storage).toBe(external ? 'external' : 'inline')
  const actor = `agent:p-${input.parentSessionKey}`
  const payload = {
    ...ids,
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
  const result = sink.execute({
    type: 'session.delegate',
    commandId: `delegate:${input.parentSessionKey}:${input.clientRequestId}`,
    actor,
    scope: 'local',
    at,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload)),
    agent: {
      sessionKey: input.parentSessionKey,
      providerSessionKey: `p-${input.parentSessionKey}`,
      runId: input.parentRunId,
      hop: 0,
      grantId: '',
      permissionMode: 'default',
      workspaceKey: WORKSPACE_KEY
    }
  } as unknown as OrchestrationCommand)
  expect(result.kind, result.kind === 'rejected' ? result.reason : result.kind).toBe('accepted')
  expect(sink.getDelegation(ids.delegationId)?.body.storage).toBe(external ? 'external' : 'inline')
  if (external) expect(sink.bodyStore.hasExternalBody(body.sha256)).toBe(true)
  return { ...ids, sha256: body.sha256 }
}

function deleteSession(sink: EventSink, sessionKey: string, at = AT + 100): void {
  const outcome = sink.deleteSession({ sessionKey, cwd: CWD, actor: 'system', scope: 'system', at })
  expect(outcome.status).toBe('deleted')
}

function runMaintenance(sink: EventSink, now: number): number {
  const report = pruneOrchestrationInDb(sink.handle.db, { now })
  resumeBodyErasure(sink.handle.db, sink.bodyStore)
  return report.queuedBodyErasures
}

describe('F37: external delegation task body erasure', () => {
  it('erases the task body when the parent session is deleted', () => {
    withSink((sink) => {
      createParent(sink, 'parent', 'parent-run')
      const task = delegate(sink, {
        parentSessionKey: 'parent', parentRunId: 'parent-run', clientRequestId: 'req-parent',
        task: 'P'.repeat(9_000)
      })

      deleteSession(sink, 'parent')

      expect(sink.getDelegation(task.delegationId)).toBeUndefined()
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(false)
    })
  })

  it('erases the task body when the reserved child session is deleted', () => {
    withSink((sink) => {
      createParent(sink, 'parent', 'parent-run')
      const task = delegate(sink, {
        parentSessionKey: 'parent', parentRunId: 'parent-run', clientRequestId: 'req-child',
        task: 'C'.repeat(9_000)
      })

      deleteSession(sink, task.childSessionKey)

      expect(sink.getDelegation(task.delegationId)).toBeUndefined()
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(false)
    })
  })

  it.each(['parent', 'child'] as const)('cancels a pending create effect when the %s session is deleted', (target) => {
    withSink((sink) => {
      createParent(sink, 'parent', 'parent-run')
      const task = delegate(sink, {
        parentSessionKey: 'parent', parentRunId: 'parent-run', clientRequestId: `req-pending-${target}`,
        task: 'Q'.repeat(9_000)
      })
      deleteSession(sink, target === 'parent' ? 'parent' : task.childSessionKey)

      expect(sink.getDelegation(task.delegationId)).toBeUndefined()
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(false)
      expect(sink.handle.db.prepare("SELECT COUNT(*) AS count FROM orch_outbox WHERE kind='session.delegate.create'").get())
        .toMatchObject({ count: 0 })
    })
  })

  it.each(['parent', 'child'] as const)('keeps a running create task body until terminal, then erases it (%s delete)', (target) => {
    withSink((sink) => {
      createParent(sink, 'parent', 'parent-run')
      const task = delegate(sink, {
        parentSessionKey: 'parent', parentRunId: 'parent-run', clientRequestId: `req-running-${target}`,
        task: 'R'.repeat(9_000)
      })
      const claimed = claimNextEffect({ db: sink.handle.db, owner: 'owner', now: AT + 20, kind: 'session.delegate.create' }).effect
      expect(claimed).toBeDefined()
      expect((JSON.parse(claimed!.payload) as { taskSha256?: string }).taskSha256).toBe(task.sha256)

      deleteSession(sink, target === 'parent' ? 'parent' : task.childSessionKey)

      expect(sink.getDelegation(task.delegationId)).toBeUndefined()
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(true)
      expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_body_erase WHERE sha256 = ?').get(task.sha256))
        .toMatchObject({ count: 1 })

      expect(failEffect({ db: sink.handle.db, effectId: claimed!.effectId, owner: 'owner', now: AT + 30, reason: 'dispatch_failed' })).toBe(true)
      expect(resumeBodyErasure(sink.handle.db, sink.bodyStore)).toMatchObject({ erased: 1 })
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(false)
      expect(sink.handle.db.prepare('SELECT * FROM orch_body_erase').all()).toEqual([])
    })
  })

  it('keeps a running create body across restart and erases it after the recovered effect fails', () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'scry-delegation-body-restart-'))
    let sink = EventSink.open({ userDataDir, fullfsync: false })
    try {
      createParent(sink, 'parent', 'parent-run')
      const task = delegate(sink, {
        parentSessionKey: 'parent', parentRunId: 'parent-run', clientRequestId: 'req-restart',
        task: 'X'.repeat(9_000)
      })
      const claimed = claimNextEffect({ db: sink.handle.db, owner: 'owner', now: AT + 20, kind: 'session.delegate.create' }).effect!
      deleteSession(sink, 'parent')
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(true)
      sink.close()
      sink = EventSink.open({ userDataDir, fullfsync: false })
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(true)
      const recovered = recoverOrchestrationOnStartup({ sink, leaseOwner: 'restart-owner', now: AT + 50 })
      expect(recovered.requeuedReplayableEffects).toBeGreaterThanOrEqual(1)
      expect(sink.handle.db.prepare('SELECT state FROM orch_outbox WHERE effect_id = ?').get(claimed.effectId))
        .toEqual({ state: 'pending' })
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(true)

      const requeued = claimNextEffect({
        db: sink.handle.db, owner: 'restart-owner', now: AT + 60, kind: 'session.delegate.create'
      }).effect!
      expect((JSON.parse(requeued.payload) as { taskSha256?: string }).taskSha256).toBe(task.sha256)
      expect(failEffect({
        db: sink.handle.db, effectId: requeued.effectId, owner: 'restart-owner', now: AT + 70, reason: 'dispatch_failed'
      })).toBe(true)
      expect(resumeBodyErasure(sink.handle.db, sink.bodyStore)).toMatchObject({ erased: 1 })
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(false)
      expect(sink.handle.db.prepare('SELECT * FROM orch_body_erase').all()).toEqual([])
      expect(sink.getDelegation(task.delegationId)).toBeUndefined()
      expect(sink.getSession(task.childSessionKey)).toBeUndefined()
    } finally {
      sink.close()
      rmSync(userDataDir, { recursive: true, force: true })
    }
  })

  it('erases immediately when deletion follows a terminal create effect', () => {
    withSink((sink) => {
      createParent(sink, 'parent', 'parent-run')
      const task = delegate(sink, {
        parentSessionKey: 'parent', parentRunId: 'parent-run', clientRequestId: 'req-terminal-before-delete',
        task: 'T'.repeat(9_000)
      })
      const claimed = claimNextEffect({ db: sink.handle.db, owner: 'owner', now: AT + 20, kind: 'session.delegate.create' }).effect!
      expect(succeedEffect({ db: sink.handle.db, effectId: claimed.effectId, owner: 'owner', now: AT + 30 })).toBe(true)

      deleteSession(sink, 'parent')

      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(false)
      expect(sink.handle.db.prepare('SELECT * FROM orch_body_erase').all()).toEqual([])
    })
  })

  it('redacts session.delegated payloads when the delegating parent session is deleted', () => {
    withSink((sink) => {
      createParent(sink, 'parent', 'parent-run')
      const task = delegate(sink, {
        parentSessionKey: 'parent', parentRunId: 'parent-run', clientRequestId: 'req-event',
        task: 'E'.repeat(9_000)
      })
      const eventPayload = (): string | undefined => (sink.handle.db.prepare(
        "SELECT payload FROM orch_event WHERE type = 'session.delegated' AND session_key = ?"
      ).get(task.childSessionKey) as { payload: string } | undefined)?.payload
      expect(JSON.parse(eventPayload()!).body.storage).toBe('external')

      deleteSession(sink, 'parent')

      expect(JSON.parse(eventPayload()!)).toEqual({ redacted: true })
      expect(sink.handle.db.prepare("SELECT payload FROM orch_event WHERE type = 'session.delegated' AND session_key = ?").get(task.childSessionKey)).toEqual({ payload: JSON.stringify({ redacted: true }) })
    })
  })

  it('redacts inline session.delegated task text when the delegating parent session is deleted', () => {
    withSink((sink) => {
      createParent(sink, 'parent', 'parent-run')
      const task = delegate(sink, {
        parentSessionKey: 'parent', parentRunId: 'parent-run', clientRequestId: 'req-inline',
        task: 'INLINE-SECRET-TASK', external: false
      })

      deleteSession(sink, 'parent')

      expect(sink.handle.db.prepare("SELECT payload FROM orch_event WHERE type = 'session.delegated' AND session_key = ?").get(task.childSessionKey)).toEqual({ payload: JSON.stringify({ redacted: true }) })
    })
  })

  it('keeps a shared task body while another delegation row still references it', () => {
    withSink((sink) => {
      createParent(sink, 'parent-a', 'parent-run-a')
      createParent(sink, 'parent-b', 'parent-run-b')
      const task = 'S'.repeat(9_000)
      const first = delegate(sink, {
        parentSessionKey: 'parent-a', parentRunId: 'parent-run-a', clientRequestId: 'req-shared', task
      })
      const second = delegate(sink, {
        parentSessionKey: 'parent-b', parentRunId: 'parent-run-b', clientRequestId: 'req-shared', task
      })
      expect(second.sha256).toBe(first.sha256)

      deleteSession(sink, 'parent-a')

      expect(JSON.parse((sink.handle.db.prepare(
        "SELECT payload FROM orch_event WHERE type = 'session.delegated' AND session_key = ?"
      ).get(second.childSessionKey) as { payload: string }).payload).body.storage).toBe('external')
      expect(sink.getDelegationByClientRequest('parent-b', 'req-shared')).toBeDefined()
      expect(sink.bodyStore.hasExternalBody(first.sha256)).toBe(true)

      deleteSession(sink, 'parent-b')

      expect(sink.bodyStore.hasExternalBody(first.sha256)).toBe(false)
    })
  })

  it('retention erases a failed delegation task body only after the retention window', () => {
    withSink((sink) => {
      createParent(sink, 'parent', 'parent-run')
      const task = delegate(sink, {
        parentSessionKey: 'parent', parentRunId: 'parent-run', clientRequestId: 'req-failed',
        task: 'F'.repeat(9_000)
      })
      exec(sink, 'session.delegation.fail', 'delegation-fail', {
        delegationId: task.delegationId, reason: 'provider_unavailable'
      }, { at: AT + 20, actor: 'system', scope: 'system' })
      expect(sink.getDelegation(task.delegationId)?.stage).toBe('failed')

      expect(runMaintenance(sink, AT + DAY)).toBe(0)
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(true)

      expect(runMaintenance(sink, AT + 31 * DAY)).toBe(1)
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(false)
    })
  })

  it('retention counts the failure time for a delegation that fails after a long accepted wait', () => {
    withSink((sink) => {
      createParent(sink, 'parent', 'parent-run')
      const task = delegate(sink, {
        parentSessionKey: 'parent', parentRunId: 'parent-run', clientRequestId: 'req-late-fail',
        task: 'L'.repeat(9_000)
      })
      const failedAt = AT + 35 * DAY
      exec(sink, 'session.delegation.fail', 'delegation-late-fail', {
        delegationId: task.delegationId, reason: 'provider_unavailable'
      }, { at: failedAt, actor: 'system', scope: 'system' })
      expect(sink.getDelegation(task.delegationId)?.stage).toBe('failed')

      expect(runMaintenance(sink, failedAt + DAY)).toBe(0)
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(true)

      expect(runMaintenance(sink, failedAt + 31 * DAY)).toBe(1)
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(false)
    })
  })

  it('retention keeps a task body that another accepted delegation still needs', () => {
    withSink((sink) => {
      createParent(sink, 'parent-a', 'parent-run-a')
      createParent(sink, 'parent-b', 'parent-run-b')
      const task = 'A'.repeat(9_000)
      const first = delegate(sink, {
        parentSessionKey: 'parent-a', parentRunId: 'parent-run-a', clientRequestId: 'req-keep-a', task
      })
      const second = delegate(sink, {
        parentSessionKey: 'parent-b', parentRunId: 'parent-run-b', clientRequestId: 'req-keep-b', task
      })
      expect(second.sha256).toBe(first.sha256)
      exec(sink, 'session.delegation.fail', 'delegation-fail-a', {
        delegationId: first.delegationId, reason: 'provider_unavailable'
      }, { at: AT + 20, actor: 'system', scope: 'system' })

      expect(runMaintenance(sink, AT + 31 * DAY)).toBe(1)
      expect(sink.getDelegation(second.delegationId)?.stage).toBe('accepted')
      expect(sink.bodyStore.hasExternalBody(first.sha256)).toBe(true)
      expect(sink.handle.db.prepare('SELECT * FROM orch_body_erase').all()).toEqual([])

      exec(sink, 'session.delegation.fail', 'delegation-fail-b', {
        delegationId: second.delegationId, reason: 'provider_unavailable'
      }, { at: AT + 40, actor: 'system', scope: 'system' })
      expect(runMaintenance(sink, AT + 32 * DAY)).toBe(1)
      expect(sink.bodyStore.hasExternalBody(first.sha256)).toBe(false)
    })
  })

  it('retention erases a completed delegation task body once its first run settles past retention', () => {
    withSink((sink) => {
      createParent(sink, 'parent', 'parent-run')
      const text = 'D'.repeat(9_000)
      const task = delegate(sink, {
        parentSessionKey: 'parent', parentRunId: 'parent-run', clientRequestId: 'req-done', task: text
      })
      // The host wraps the task into the child run detail, so the run body has its own digest.
      const runBody = sink.bodyStore.prepareBody(JSON.stringify({
        providerId: 'claude', cwd: CWD, prompt: text, permissionMode: 'default'
      }), true)
      expect(runBody.sha256).not.toBe(task.sha256)
      exec(sink, 'session.delegation.complete', 'delegation-complete', {
        delegationId: task.delegationId, grantId: 'grant:auto:req-done', runBody
      }, { at: AT + 20, actor: 'system', scope: 'system' })
      expect(sink.getDelegation(task.delegationId)?.stage).toBe('ready')
      sink.handle.db
        .prepare("UPDATE orch_p_run SET lifecycle = 'settled', settled_at = ? WHERE run_id = ?")
        .run(AT + 20, task.firstRunId)

      expect(runMaintenance(sink, AT + 20 + DAY)).toBe(0)
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(true)

      expect(runMaintenance(sink, AT + 20 + 31 * DAY)).toBeGreaterThanOrEqual(1)
      expect(sink.bodyStore.hasExternalBody(task.sha256)).toBe(false)
    })
  })
})
