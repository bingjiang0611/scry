import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { canonicalJson, sha256Hex } from './canonical-json'
import { EventSink } from './event-sink'
import type { OrchestrationCommand } from './orchestrator-commands'
import { SubscribeEngine } from './subscribe-engine'
import { SubscribeHub } from './subscribe-hub'
import type { SubscribeEventItem } from '../../shared/orchestration-subscribe'

const AT = 1_700_000_000_000
const CWD = '/tmp/ws'
const OTHER_CWD = '/tmp/other-ws'
const WORKSPACE_KEY = 'ws-key'

function withSink(run: (sink: EventSink) => Promise<void>): Promise<void> {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-delegation-events-'))
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  return (async () => {
    try {
      await run(sink)
    } finally {
      sink.close()
      rmSync(userDataDir, { recursive: true, force: true })
    }
  })()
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

function createParent(sink: EventSink, sessionKey: string, runId: string, cwd = CWD): void {
  exec(sink, 'session.create', `create:${sessionKey}`, {
    sessionKey, provider: 'claude', profile: null, cwd, title: 'Parent'
  })
  exec(sink, 'run.submit', `submit:${runId}`, {
    runId, sessionKey, provider: 'claude', profile: null, cwd,
    ordinal: 1, claimMode: 'immediate', permissionMode: 'default'
  }, { at: AT + 1 })
}

function delegate(
  sink: EventSink,
  input: { parentSessionKey: string; parentRunId: string; clientRequestId: string }
): { delegationId: string; childSessionKey: string; firstRunId: string } {
  const ids = { delegationId: randomUUID(), childSessionKey: randomUUID(), firstRunId: randomUUID() }
  const body = sink.bodyStore.prepareBody('受管委派的订阅事件测试任务', true)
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
    at: AT + 10,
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
  return ids
}

function failDelegation(sink: EventSink, delegationId: string): void {
  exec(sink, 'session.delegation.fail', `delegation-fail:${delegationId}`, {
    delegationId, reason: 'provider_unavailable'
  }, { at: AT + 20, actor: 'system', scope: 'system' })
}

function completeDelegation(sink: EventSink, delegationId: string, grantId: string): void {
  const result = completeAttempt(sink, delegationId, grantId)
  expect(result.kind, result.kind === 'rejected' ? result.reason : result.kind).toBe('accepted')
}

function completeAttempt(sink: EventSink, delegationId: string, grantId: string) {
  const runBody = sink.bodyStore.prepareBody(JSON.stringify({
    providerId: 'claude', cwd: CWD, prompt: '受管委派的订阅事件测试任务', permissionMode: 'default'
  }), true)
  const payload = { delegationId, grantId, runBody }
  return sink.execute({
    type: 'session.delegation.complete',
    commandId: `delegation-complete:${delegationId}`,
    actor: 'system',
    scope: 'system',
    at: AT + 20,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as unknown as OrchestrationCommand)
}

function remoteEngine(sink: EventSink, authorizedCwds: ReadonlySet<string>): { hub: SubscribeHub; engine: SubscribeEngine; close(): void } {
  const hub = new SubscribeHub()
  const engine = new SubscribeEngine({
    sink,
    hub,
    hostId: 'host-delegation',
    authorizePeer: () => undefined,
    grantScope: () => 'remote',
    remoteCwdAuthorizer: () => (cwd) => authorizedCwds.has(cwd)
  })
  return { hub, engine, close: () => hub.close() }
}

async function knownCursor(
  engine: SubscribeEngine,
  peer: string,
  sessionKey: string
): Promise<{ hostId: string; logId: string; seq: number }> {
  const reply = await engine.subscribe(peer, { views: ['detail'], session: { sessionKey }, waitMs: 0 })
  expect(reply.mode).toBe('snapshot')
  return { hostId: reply.hostId, logId: reply.logId, seq: reply.seq }
}

async function eventsSince(
  engine: SubscribeEngine,
  peer: string,
  sessionKey: string,
  known: { hostId: string; logId: string; seq: number }
): Promise<SubscribeEventItem[]> {
  const reply = await engine.subscribe(peer, {
    views: ['detail'], session: { sessionKey }, known, waitMs: 0
  })
  return reply.mode === 'events' ? reply.events : []
}

describe('parent-scoped delegation lifecycle events for remote subscribers (F72)', () => {
  it('delivers session.delegation_failed to an authorized remote parent subscriber and not to an unauthorized one', async () => {
    await withSink(async (sink) => {
      createParent(sink, 'parent', 'parent-run')
      const task = delegate(sink, { parentSessionKey: 'parent', parentRunId: 'parent-run', clientRequestId: 'req-fail' })
      const authorized = remoteEngine(sink, new Set([CWD]))
      const unauthorized = remoteEngine(sink, new Set([OTHER_CWD]))
      try {
        const authorizedPeer = 'a'.repeat(64)
        const unauthorizedPeer = 'b'.repeat(64)
        const authorizedKnown = await knownCursor(authorized.engine, authorizedPeer, 'parent')
        const unauthorizedKnown = await knownCursor(unauthorized.engine, unauthorizedPeer, 'parent')

        failDelegation(sink, task.delegationId)

        const authorizedEvents = await eventsSince(authorized.engine, authorizedPeer, 'parent', authorizedKnown)
        expect(authorizedEvents).toContainEqual(expect.objectContaining({
          type: 'session.delegation_failed',
          sessionKey: 'parent',
          cwd: CWD
        }))
        const unauthorizedEvents = await eventsSince(unauthorized.engine, unauthorizedPeer, 'parent', unauthorizedKnown)
        expect(unauthorizedEvents.filter((event) => event.type === 'session.delegation_failed')).toEqual([])
      } finally {
        authorized.close()
        unauthorized.close()
      }
    })
  })

  it('delivers session.delegation_ready to an authorized remote parent subscriber and not to an unauthorized one', async () => {
    await withSink(async (sink) => {
      createParent(sink, 'parent', 'parent-run')
      const task = delegate(sink, { parentSessionKey: 'parent', parentRunId: 'parent-run', clientRequestId: 'req-ready' })
      const authorized = remoteEngine(sink, new Set([CWD]))
      const unauthorized = remoteEngine(sink, new Set([OTHER_CWD]))
      try {
        const authorizedPeer = 'c'.repeat(64)
        const unauthorizedPeer = 'd'.repeat(64)
        const authorizedKnown = await knownCursor(authorized.engine, authorizedPeer, 'parent')
        const unauthorizedKnown = await knownCursor(unauthorized.engine, unauthorizedPeer, 'parent')

        completeDelegation(sink, task.delegationId, 'grant:auto:req-ready')

        const authorizedEvents = await eventsSince(authorized.engine, authorizedPeer, 'parent', authorizedKnown)
        expect(authorizedEvents).toContainEqual(expect.objectContaining({
          type: 'session.delegation_ready',
          sessionKey: 'parent',
          cwd: CWD
        }))
        const unauthorizedEvents = await eventsSince(unauthorized.engine, unauthorizedPeer, 'parent', unauthorizedKnown)
        expect(unauthorizedEvents.filter((event) => event.type === 'session.delegation_ready')).toEqual([])
      } finally {
        authorized.close()
        unauthorized.close()
      }
    })
  })

  it('scopes the failed event to the parent workspace, never the child target cwd', async () => {
    await withSink(async (sink) => {
      createParent(sink, 'parent', 'parent-run')
      const task = delegate(sink, { parentSessionKey: 'parent', parentRunId: 'parent-run', clientRequestId: 'req-moved' })
      // The parent session later resolves to another workspace; the reserved child target cwd stays CWD.
      exec(sink, 'session.import', 'move-parent', {
        sessionKey: 'parent', cwd: OTHER_CWD, ts: AT + 15, provider: 'claude', profile: null, evidence: ['test']
      }, { at: AT + 15 })
      const parentWorkspace = remoteEngine(sink, new Set([OTHER_CWD]))
      const childWorkspace = remoteEngine(sink, new Set([CWD]))
      try {
        const parentPeer = 'e'.repeat(64)
        const childCwdPeer = 'f'.repeat(64)
        const parentKnown = await knownCursor(parentWorkspace.engine, parentPeer, 'parent')
        const childCwdKnown = await knownCursor(childWorkspace.engine, childCwdPeer, 'parent')

        failDelegation(sink, task.delegationId)

        const parentEvents = await eventsSince(parentWorkspace.engine, parentPeer, 'parent', parentKnown)
        expect(parentEvents).toContainEqual(expect.objectContaining({
          type: 'session.delegation_failed',
          sessionKey: 'parent',
          cwd: OTHER_CWD
        }))
        expect(parentEvents.some((event) => event.cwd === CWD)).toBe(false)
        const childCwdEvents = await eventsSince(childWorkspace.engine, childCwdPeer, 'parent', childCwdKnown)
        expect(childCwdEvents.filter((event) => event.type === 'session.delegation_failed')).toEqual([])
      } finally {
        parentWorkspace.close()
        childWorkspace.close()
      }
    })
  })

  it('enforces effective permission across Providers in the session.delegate core decision', async () => {
    await withSink(async (sink) => {
      createParent(sink, 'parent', 'parent-run')
      const submit = (suffix: string, providerId: string, permissionMode: string) => {
        const ids = { delegationId: randomUUID(), childSessionKey: randomUUID(), firstRunId: randomUUID() }
        const body = sink.bodyStore.prepareBody(`跨 Provider 权限测试 ${suffix}`, true)
        const actor = 'agent:p-parent'
        const payload = {
          ...ids,
          parentSessionKey: 'parent',
          parentRunId: 'parent-run',
          callerActor: actor,
          clientRequestId: suffix,
          intentSha256: sha256Hex(`intent:parent:${suffix}`),
          title: '权限测试',
          taskSha256: body.sha256,
          body,
          target: {
            providerId,
            agentProfileId: null,
            runtimeProvider: null,
            permissionMode,
            cwd: CWD,
            workspaceKey: WORKSPACE_KEY
          },
          callerPermissionMode: 'default',
          hop: 1
        }
        return sink.execute({
          type: 'session.delegate',
          commandId: `delegate:parent:${suffix}`,
          actor,
          scope: 'local',
          at: AT + 10,
          payload,
          payloadSha256: sha256Hex(canonicalJson(payload)),
          agent: {
            sessionKey: 'parent',
            providerSessionKey: 'p-parent',
            runId: 'parent-run',
            hop: 0,
            grantId: '',
            permissionMode: 'default',
            workspaceKey: WORKSPACE_KEY
          }
        } as unknown as OrchestrationCommand)
      }
      const wider = submit('wider-codex', 'codex', 'default')
      expect(wider.kind === 'rejected' ? wider.reason : undefined).toBe('permission_wider_than_caller')
      const compatible = submit('compatible-opencode', 'opencode', 'default')
      expect(compatible.kind).toBe('accepted')
    })
  })

  it('judges session.delegate by the active run provider, not a queued run that overwrote the session provider', async () => {
    await withSink(async (sink) => {
      exec(sink, 'session.create', 'create:parent', { sessionKey: 'parent', provider: 'codex', profile: null, cwd: CWD, title: 'Parent' })
      exec(sink, 'run.submit', 'submit:parent-run', {
        runId: 'parent-run', sessionKey: 'parent', provider: 'codex', profile: null, cwd: CWD,
        ordinal: 1, claimMode: 'immediate', permissionMode: 'auto_review'
      }, { at: AT + 1 })
      exec(sink, 'run.submit', 'submit:queued-run', {
        runId: 'queued-run', sessionKey: 'parent', provider: 'claude', profile: null, cwd: CWD,
        ordinal: 2, claimMode: 'queued', permissionMode: 'default'
      }, { at: AT + 2 })
      expect(sink.getSession('parent')?.provider).toBe('claude')
      expect(sink.getSession('parent')?.activeRunId).toBe('parent-run')
      expect(sink.getRun('parent-run')?.provider).toBe('codex')
      const ids = { delegationId: randomUUID(), childSessionKey: randomUUID(), firstRunId: randomUUID() }
      const body = sink.bodyStore.prepareBody('活动 run Provider 权限测试', true)
      const actor = 'agent:p-parent'
      const payload = {
        ...ids,
        parentSessionKey: 'parent',
        parentRunId: 'parent-run',
        callerActor: actor,
        clientRequestId: 'active-provider',
        intentSha256: sha256Hex('intent:parent:active-provider'),
        title: '权限测试',
        taskSha256: body.sha256,
        body,
        target: {
          providerId: 'claude',
          agentProfileId: null,
          runtimeProvider: null,
          permissionMode: 'auto_review',
          cwd: CWD,
          workspaceKey: WORKSPACE_KEY
        },
        callerPermissionMode: 'auto_review',
        hop: 1
      }
      const result = sink.execute({
        type: 'session.delegate',
        commandId: 'delegate:parent:active-provider',
        actor,
        scope: 'local',
        at: AT + 10,
        payload,
        payloadSha256: sha256Hex(canonicalJson(payload)),
        agent: {
          sessionKey: 'parent',
          providerSessionKey: 'p-parent',
          runId: 'parent-run',
          hop: 0,
          grantId: '',
          permissionMode: 'auto_review',
          workspaceKey: WORKSPACE_KEY
        }
      } as unknown as OrchestrationCommand)
      expect(result.kind === 'rejected' ? result.reason : result.kind).toBe('permission_wider_than_caller')
    })
  })

  it('checks completion against the parent run provider after the parent session provider changes', async () => {
    await withSink(async (sink) => {
      exec(sink, 'session.create', 'create:parent', { sessionKey: 'parent', provider: 'codex', profile: null, cwd: CWD, title: 'Parent' })
      exec(sink, 'run.submit', 'submit:parent-run', {
        runId: 'parent-run', sessionKey: 'parent', provider: 'codex', profile: null, cwd: CWD,
        ordinal: 1, claimMode: 'immediate', permissionMode: 'auto_review'
      }, { at: AT + 1 })
      const ids = { delegationId: randomUUID(), childSessionKey: randomUUID(), firstRunId: randomUUID() }
      const body = sink.bodyStore.prepareBody('完成时活动 run Provider 权限测试', true)
      const actor = 'agent:p-parent'
      const payload = {
        ...ids,
        parentSessionKey: 'parent',
        parentRunId: 'parent-run',
        callerActor: actor,
        clientRequestId: 'complete-active-provider',
        intentSha256: sha256Hex('intent:parent:complete-active-provider'),
        title: '权限测试',
        taskSha256: body.sha256,
        body,
        target: {
          providerId: 'codex',
          agentProfileId: null,
          runtimeProvider: null,
          permissionMode: 'auto_review',
          cwd: CWD,
          workspaceKey: WORKSPACE_KEY
        },
        callerPermissionMode: 'auto_review',
        hop: 1
      }
      const accepted = sink.execute({
        type: 'session.delegate',
        commandId: 'delegate:parent:complete-active-provider',
        actor,
        scope: 'local',
        at: AT + 10,
        payload,
        payloadSha256: sha256Hex(canonicalJson(payload)),
        agent: {
          sessionKey: 'parent',
          providerSessionKey: 'p-parent',
          runId: 'parent-run',
          hop: 0,
          grantId: '',
          permissionMode: 'auto_review',
          workspaceKey: WORKSPACE_KEY
        }
      } as unknown as OrchestrationCommand)
      expect(accepted.kind).toBe('accepted')
      exec(sink, 'run.submit', 'submit:queued-run', {
        runId: 'queued-run', sessionKey: 'parent', provider: 'claude', profile: null, cwd: CWD,
        ordinal: 2, claimMode: 'queued', permissionMode: 'default'
      }, { at: AT + 12 })
      expect(sink.getSession('parent')?.provider).toBe('claude')
      const runBody = sink.bodyStore.prepareBody(JSON.stringify({
        providerId: 'codex', cwd: CWD, prompt: '完成时活动 run Provider 权限测试', permissionMode: 'auto_review'
      }), true)
      const completed = sink.execute({
        type: 'session.delegation.complete',
        commandId: `delegation-complete:${ids.delegationId}`,
        actor: 'system',
        scope: 'system',
        at: AT + 20,
        payload: { delegationId: ids.delegationId, grantId: 'grant:test', runBody },
        payloadSha256: sha256Hex(canonicalJson({ delegationId: ids.delegationId, grantId: 'grant:test', runBody }))
      } as unknown as OrchestrationCommand)
      expect(completed.kind === 'rejected' ? completed.reason : completed.kind).toBe('accepted')
    })
  })

  it('rejects completion when a new user run takes over the parent session after a natural end', async () => {
    await withSink(async (sink) => {
      exec(sink, 'session.create', 'create:parent', { sessionKey: 'parent', provider: 'claude', profile: null, cwd: CWD, title: 'Parent' })
      exec(sink, 'run.submit', 'submit:parent-run', {
        runId: 'parent-run', sessionKey: 'parent', provider: 'claude', profile: null, cwd: CWD,
        ordinal: 1, claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'default'
      }, { at: AT + 1 })
      const task = delegate(sink, { parentSessionKey: 'parent', parentRunId: 'parent-run', clientRequestId: 'req-takeover' })
      exec(sink, 'run.effect_result', 'settle-parent', { runId: 'parent-run', step: 'settled' }, { at: AT + 12 })
      expect(sink.getRun('parent-run')).toMatchObject({ lifecycle: 'settled', stopState: null })
      expect(sink.getSession('parent')?.activeRunId).toBeNull()
      exec(sink, 'run.submit', 'submit:takeover-run', {
        runId: 'takeover-run', sessionKey: 'parent', provider: 'claude', profile: null, cwd: CWD,
        ordinal: 2, claimMode: 'immediate', permissionMode: 'default'
      }, { at: AT + 14 })
      expect(sink.getSession('parent')?.activeRunId).toBe('takeover-run')

      const completed = completeAttempt(sink, task.delegationId, 'grant:test')
      expect(completed.kind).toBe('rejected')
      if (completed.kind === 'rejected') {
        expect(completed.reason).toBe('invalid_target')
        expect(completed.result).toMatchObject({ code: 'caller_not_active' })
      }
      expect(sink.getSession(task.childSessionKey)).toBeUndefined()
      expect(sink.getRun(task.firstRunId)).toBeUndefined()
    })
  })

  it('keeps completion allowed after a natural end with an unrelated queued run or an active system wake', async () => {
    await withSink(async (sink) => {
      exec(sink, 'session.create', 'create:parent', { sessionKey: 'parent', provider: 'claude', profile: null, cwd: CWD, title: 'Parent' })
      exec(sink, 'run.submit', 'submit:parent-run', {
        runId: 'parent-run', sessionKey: 'parent', provider: 'claude', profile: null, cwd: CWD,
        ordinal: 1, claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'default'
      }, { at: AT + 1 })
      const queued = delegate(sink, { parentSessionKey: 'parent', parentRunId: 'parent-run', clientRequestId: 'req-queued' })
      exec(sink, 'run.submit', 'submit:queued-run', {
        runId: 'queued-run', sessionKey: 'parent', provider: 'claude', profile: null, cwd: CWD,
        ordinal: 2, claimMode: 'queued', permissionMode: 'default'
      }, { at: AT + 2 })
      exec(sink, 'run.effect_result', 'settle-parent', { runId: 'parent-run', step: 'settled' }, { at: AT + 12 })
      expect(sink.getSession('parent')?.activeRunId).toBeNull()
      expect(sink.getRun('queued-run')).toMatchObject({ lifecycle: 'queued' })
      expect(completeAttempt(sink, queued.delegationId, 'grant:queued').kind).toBe('accepted')

      exec(sink, 'session.create', 'create:parent2', { sessionKey: 'parent2', provider: 'claude', profile: null, cwd: CWD, title: 'Parent2' })
      exec(sink, 'run.submit', 'submit:parent2-run', {
        runId: 'parent2-run', sessionKey: 'parent2', provider: 'claude', profile: null, cwd: CWD,
        ordinal: 1, claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'default'
      }, { at: AT + 1 })
      const woken = delegate(sink, { parentSessionKey: 'parent2', parentRunId: 'parent2-run', clientRequestId: 'req-wake' })
      exec(sink, 'run.effect_result', 'settle-parent2', { runId: 'parent2-run', step: 'settled' }, { at: AT + 12 })
      exec(sink, 'run.submit', 'agent-wake:delegation:parent2-run:wake-1', {
        runId: 'wake-run', sessionKey: 'parent2', provider: 'claude', profile: null, cwd: CWD,
        claimMode: 'immediate', origin: 'agent', parentRunId: 'parent2-run'
      }, { at: AT + 14, actor: 'system', scope: 'system' })
      expect(sink.getSession('parent2')?.activeRunId).toBe('wake-run')
      expect(sink.getRun('wake-run')?.ownerActor).toBe('system')
      expect(completeAttempt(sink, woken.delegationId, 'grant:wake').kind).toBe('accepted')
    })
  })

  it('keeps the failed event unreadable when the parent workspace is no longer known', async () => {
    await withSink(async (sink) => {
      createParent(sink, 'parent', 'parent-run')
      const task = delegate(sink, { parentSessionKey: 'parent', parentRunId: 'parent-run', clientRequestId: 'req-orphan' })
      sink.handle.db.prepare('DELETE FROM orch_p_session WHERE session_key = ?').run('parent')
      const everything = remoteEngine(sink, new Set([CWD, OTHER_CWD]))
      try {
        const peer = 'g'.repeat(64)
        const known = await knownCursor(everything.engine, peer, 'parent')

        failDelegation(sink, task.delegationId)

        const emitted = sink.handle.db.prepare(`
          SELECT cwd FROM orch_event WHERE type = 'session.delegation_failed' ORDER BY seq DESC LIMIT 1
        `).get() as { cwd: string | null }
        expect(emitted.cwd).toBeNull()
        const events = await eventsSince(everything.engine, peer, 'parent', known)
        expect(events).toEqual([])
      } finally {
        everything.close()
      }
    })
  })
})
