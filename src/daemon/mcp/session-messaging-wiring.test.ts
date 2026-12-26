import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { canonicalJson, sha256Hex } from '../../host-runtime/orchestration/canonical-json'
import { EventSink } from '../../host-runtime/orchestration/event-sink'
import { ConversationStore } from '../../main/conversation-store'
import { createToolGroupRegistry } from './tool-group'
import type { AgentCallerIdentity, ToolGroup, ToolCallContext } from './tool-group'
import {
  registerSessionMessagingGroups,
  type SessionMessagingAuthority
} from './session-messaging-wiring'
import { buildWakeRecords, syncDelegationDeliveriesForRun } from '../session-delegation-delivery'
import { acceptSessionDelegate, delegationReservation } from '../session-delegation'
import { workspaceKeyForCwd } from '../workspace-key'
import { SESSION_GROUP_TIMEOUT_MS } from './groups/session-tool-limits'

/**
 * The session-messaging wiring owns the wait-mode reservation and the task-read hand-off. These
 * cases call the registered session group directly so a caller AbortSignal, a controlled
 * subscription hook and the real delegation delivery can be sequenced deterministically.
 */

const PARENT_SESSION = 'parent'
const PARENT_RUN = 'parent-run-id'
const CALLER: AgentCallerIdentity = {
  sessionKey: PARENT_SESSION,
  providerSessionKey: 'p-parent',
  providerId: 'claude',
  runId: PARENT_RUN,
  hop: 0,
  grantId: ''
}

let dir = ''
let sink: EventSink
let store: ConversationStore
let commandSeq = 0

function exec(type: string, commandId: string, payload: Record<string, unknown>): void {
  const result = sink.execute({
    type,
    commandId,
    actor: 'user:local',
    scope: 'local',
    at: 1_700_000_000_000,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
  expect(result.kind, `${type} ${commandId}`).toBe('accepted')
}

function providerEffect(runId: string, step: string, extra: Record<string, unknown> = {}) {
  const payload = { runId, step, ...extra }
  return sink.execute({
    type: 'run.effect_result',
    commandId: `wiring-effect:${runId}:${step}:${++commandSeq}`,
    actor: 'effect:provider.run.start',
    scope: 'system',
    at: 1_700_000_000_000 + commandSeq,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
}

function writeResultArchive(runId: string, text: string): string {
  const relative = `trace-archive-turns-v1/${runId}.json`
  const file = join(dir, relative)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ turns: [{ runId, items: [{ stage: 'text', text }] }] }), 'utf8')
  return relative
}

function settleRun(runId: string, text: string): void {
  const before = sink.getRun(runId)?.lifecycle
  if (before === 'recorded' || before === 'queued') {
    expect(providerEffect(runId, 'admitted_and_dispatched').kind).toBe('accepted')
  }
  expect(providerEffect(runId, 'finalized', { contentRef: writeResultArchive(runId, text) }).kind).toBe('accepted')
  expect(providerEffect(runId, 'settled').kind).toBe('accepted')
  syncDelegationDeliveriesForRun(sink, runId)
}

function childTaskId(): string {
  const row = sink.handle.db
    .prepare(
      `SELECT run_id FROM orch_p_run
        WHERE parent_run_id = ? AND origin = 'agent' AND intent_command_id LIKE 'session-delegation-complete:%'
        ORDER BY intent_seq DESC LIMIT 1`
    )
    .get(PARENT_RUN) as { run_id: string } | undefined
  if (!row) throw new Error('the delegated child run was not created')
  return row.run_id
}

function call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): ToolCallContext {
  return {
    caller: CALLER,
    granted: ['session', 'capabilities'],
    group: 'session',
    tool,
    args,
    seq: 1,
    ...(signal ? { signal } : {})
  }
}

function sessionGroup(authority: SessionMessagingAuthority): ToolGroup {
  const registry = createToolGroupRegistry()
  registerSessionMessagingGroups(registry, () => authority)
  const group = registry.get('session')
  if (!group) throw new Error('the session group was not registered')
  return group
}

function payload(result: { content: readonly { text: string }[] }): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>
}

function filesUnder(path: string): string[] {
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    const full = join(path, entry.name)
    return entry.isDirectory() ? filesUnder(full) : [full]
  })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'scry-delegation-wiring-'))
  sink = EventSink.open({ userDataDir: dir })
  store = new ConversationStore(dir)
  commandSeq = 0
  exec('session.create', 'parent', {
    sessionKey: PARENT_SESSION, provider: 'claude', profile: null, cwd: dir, title: 'Parent'
  })
  exec('run.submit', 'parent-run', {
    runId: PARENT_RUN, sessionKey: PARENT_SESSION, provider: 'claude', profile: null, cwd: dir,
    claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
  })
})

afterEach(() => {
  sink?.close()
  rmSync(dir, { recursive: true, force: true })
})

function authorityWith(overrides: Partial<SessionMessagingAuthority>): SessionMessagingAuthority {
  return {
    sink,
    pump: () => {},
    subscribeHub: { commitSeq: 0, waitForWake: async () => {} },
    conversationStore: () => store,
    prepareTrustGate: () => {},
    delegationWaitTimeoutMs: 30_000,
    ...overrides
  }
}

describe('wait-mode delegate reservation hand-off', () => {
  it.each(['wait', 'async'] as const)('reports failed creation in %s mode if the parent is deleted while saving the draft', async (mode) => {
    const clientRequestId = 'deleted-during-create'
    const { delegationId, childSessionKey, firstRunId } = delegationReservation(PARENT_SESSION, clientRequestId)
    const persist = store.persist.bind(store)
    vi.spyOn(store, 'persist').mockImplementationOnce(async (conversation, exclusive) => {
      await persist(conversation, exclusive)
      sink.deleteSession({ sessionKey: PARENT_SESSION, cwd: dir, actor: 'system', scope: 'system', at: Date.now() })
    })
    const result = await sessionGroup(authorityWith({})).handle(call('scry_session_delegate', {
      clientRequestId, task: '保存期间删除父会话', providerId: 'claude', mode
    }))
    expect(sink.getSession(PARENT_SESSION)).toBeUndefined()
    expect(sink.getDelegation(delegationId)).toBeUndefined()
    expect(sink.getRun(firstRunId)).toBeUndefined()
    expect(await store.read(childSessionKey)).toBeNull()
    const body = payload(result)
    expect(body).toMatchObject({
      status: 'accepted', stage: 'failed', taskId: firstRunId, failureReason: expect.any(String)
    })
    expect(body.wait).toBeUndefined()
  })

  it('reports only the replacement as pending while cleanup of a previous generation must retry', async () => {
    const clientRequestId = 'replaced-during-create'
    const { delegationId, firstRunId, childSessionKey } = delegationReservation(PARENT_SESSION, clientRequestId)
    const caller = { ...CALLER, runId: 'new-parent-run', providerSessionKey: 'new-parent-key' }
    const request = { clientRequestId, task: '替代委派', providerId: 'claude', mode: 'wait' as const }
    vi.spyOn(store, 'discardDelegationDraft')
      .mockRejectedValueOnce(new Error('storage busy'))
      .mockRejectedValueOnce(new Error('storage still busy'))
    const persist = store.persist.bind(store)
    vi.spyOn(store, 'persist').mockImplementationOnce(async (conversation, exclusive) => {
      await persist(conversation, exclusive)
      sink.deleteSession({ sessionKey: PARENT_SESSION, cwd: dir, actor: 'system', scope: 'system', at: Date.now() })
      exec('session.create', 'new-parent', {
        sessionKey: PARENT_SESSION, provider: 'claude', profile: null, cwd: dir, title: 'New parent'
      })
      exec('run.submit', 'new-parent-run', {
        runId: 'new-parent-run', sessionKey: PARENT_SESSION, provider: 'claude', profile: null, cwd: dir,
        claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
      })
      await acceptSessionDelegate({ caller, request }, { sink, now: Date.now, prepareTrustGate: () => {} })
    })
    const group = sessionGroup(authorityWith({
      subscribeHub: { commitSeq: 0, waitForWake: async () => settleRun(firstRunId, 'replacement-result') }
    }))
    const result = await group.handle(call('scry_session_delegate', {
      clientRequestId, task: '原始委派', providerId: 'claude', mode: 'wait'
    }))
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'accepted', parentRunId: 'new-parent-run' })
    expect(sink.getRun(firstRunId)).toBeUndefined()
    const body = payload(result)
    expect(body).toMatchObject({
      status: 'accepted', stage: 'failed', taskId: firstRunId, parentRunId: PARENT_RUN, failureReason: expect.any(String)
    })
    expect(body.wait).toBeUndefined()
    expect((await store.read(childSessionKey))?.delegation?.parentRunId).toBe(PARENT_RUN)

    const replacement = await group.handle({ ...call('scry_session_delegate', request), caller })
    expect(payload(replacement)).toMatchObject({
      stage: 'accepted', parentRunId: caller.runId, wait: { next: 'async', reason: 'creation_pending' }
    })
    const retry = await group.handle({ ...call('scry_session_delegate', request), caller })
    expect(payload(retry)).toMatchObject({
      stage: 'ready', parentRunId: caller.runId, wait: { next: 'end_turn', result: { text: 'replacement-result' } }
    })
    expect((await store.read(childSessionKey))?.delegation?.parentRunId).toBe(caller.runId)
    expect(sink.getRun(firstRunId)?.parentRunId).toBe(caller.runId)
  })

  it('queues a settled result as an async wake when the wait is aborted after the child settled', async () => {
    const controller = new AbortController()
    let waits = 0
    let taskId = ''
    const authority = authorityWith({
      subscribeHub: {
        commitSeq: 0,
        waitForWake: async () => {
          waits += 1
          taskId = childTaskId()
          settleRun(taskId, 'WAIT-ABORT-BODY')
          controller.abort()
        }
      }
    })
    const group = sessionGroup(authority)
    const result = await group.handle(call(
      'scry_session_delegate',
      { clientRequestId: 'wait-settle-abort', task: '等待中中止', providerId: 'claude', mode: 'wait' },
      controller.signal
    ))
    expect(waits).toBe(1)
    const body = payload(result)
    expect(body).toMatchObject({
      status: 'accepted',
      taskId,
      wait: { timedOut: false, aborted: true, next: 'async', task: { taskId, status: 'completed' } }
    })
    const active = buildWakeRecords(sink, PARENT_RUN).filter((record) =>
      record.lifecycle !== 'cancelled' && record.refs.some((key) => key.startsWith(`result:${taskId}@`)))
    expect(active).toHaveLength(1)
    expect(['queued', 'recorded']).toContain(active[0]!.lifecycle)
    expect((body.wait as { wakeRunId?: string }).wakeRunId).toBe(active[0]!.runId)

    const read = payload(await group.handle(call('scry_session_read', { taskId })))
    expect(read).toMatchObject({
      confirmed: true,
      task: { taskId, status: 'completed' },
      result: { text: 'WAIT-ABORT-BODY' }
    })
    expect(read.alreadyConfirmed).toBeUndefined()
  })

  it('queues a settled result as an async wake when the wait times out after the child settled', async () => {
    let waits = 0
    let taskId = ''
    const authority = authorityWith({
      delegationWaitTimeoutMs: 5,
      subscribeHub: {
        commitSeq: 0,
        waitForWake: async () => {
          waits += 1
          taskId = childTaskId()
          settleRun(taskId, 'WAIT-TIMEOUT-BODY')
          await new Promise((resolve) => setTimeout(resolve, 30))
        }
      }
    })
    const group = sessionGroup(authority)
    const result = await group.handle(call(
      'scry_session_delegate',
      { clientRequestId: 'wait-settle-timeout', task: '等待中超时', providerId: 'claude', mode: 'wait' }
    ))
    expect(waits).toBe(1)
    const body = payload(result)
    expect(body).toMatchObject({
      status: 'accepted',
      taskId,
      wait: { timedOut: true, next: 'async', task: { taskId, status: 'completed' } }
    })
    const active = buildWakeRecords(sink, PARENT_RUN).filter((record) =>
      record.lifecycle !== 'cancelled' && record.refs.some((key) => key.startsWith(`result:${taskId}@`)))
    expect(active).toHaveLength(1)
    expect(['queued', 'recorded']).toContain(active[0]!.lifecycle)
    expect((body.wait as { wakeRunId?: string }).wakeRunId).toBe(active[0]!.runId)

    const read = payload(await group.handle(call('scry_session_read', { taskId })))
    expect(read).toMatchObject({
      confirmed: true,
      result: { text: 'WAIT-TIMEOUT-BODY' }
    })
    expect(read.alreadyConfirmed).toBeUndefined()
  })

  it('keeps an accepted wait delegation when trust preparation throws after completion and queues async delivery', async () => {
    let trustCalls = 0
    const group = sessionGroup(authorityWith({
      prepareTrustGate: () => {
        trustCalls += 1
        if (trustCalls >= 3) throw new Error('trust baseline unreadable')
      }
    }))
    const result = await group.handle(call(
      'scry_session_delegate',
      { clientRequestId: 'trust-throw-after-complete', task: '完成提交后可信准备抛错', providerId: 'claude', mode: 'wait' }
    ))
    expect(result.isError).toBeUndefined()
    expect(payload(result)).toMatchObject({
      status: 'accepted',
      stage: 'ready',
      waitError: { code: 'orchestration_unavailable', message: 'trust baseline unreadable' }
    })
    const taskId = childTaskId()
    settleRun(taskId, 'TRUST-THROW-BODY')
    const active = buildWakeRecords(sink, PARENT_RUN).filter((record) =>
      record.lifecycle !== 'cancelled' && record.refs.some((key) => key.startsWith(`result:${taskId}@`)))
    expect(active).toHaveLength(1)
    expect(['queued', 'recorded']).toContain(active[0]!.lifecycle)
  })

  it('returns the accepted pending wait shape when completion cannot read the accepted row', async () => {
    const { delegationId } = delegationReservation(PARENT_SESSION, 'completion-read-throws')
    const original = sink.getDelegation.bind(sink)
    let reads = 0
    const spy = vi.spyOn(sink, 'getDelegation').mockImplementation((id) => {
      if (id === delegationId) {
        reads += 1
        if (reads === 2) throw new Error('delegation store locked')
      }
      return original(id)
    })
    try {
      const group = sessionGroup(authorityWith({}))
      const result = await group.handle(call(
        'scry_session_delegate',
        { clientRequestId: 'completion-read-throws', task: '完成读取抛错仍保持已受理', providerId: 'claude', mode: 'wait' }
      ))
      expect(result.isError).toBeUndefined()
      expect(payload(result)).toMatchObject({
        status: 'accepted',
        stage: 'accepted',
        wait: { stage: 'accepted', timedOut: false, next: 'async', reason: 'creation_pending' }
      })
      expect(reads).toBeGreaterThanOrEqual(2)
    } finally {
      spy.mockRestore()
    }
  })

  it('counts the wait budget from the request start when target resolution is slow', async () => {
    const controller = new AbortController()
    const waitBudgets: number[] = []
    let now = 1_700_000_000_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const workspaceKey = workspaceKeyForCwd(dir)
      const group = sessionGroup(authorityWith({
        delegationWaitTimeoutMs: 20_000,
        resolveDelegateTarget: async () => {
          now += 25_000
          return {
            ok: true,
            target: {
              providerId: 'claude',
              agentProfileId: null,
              runtimeProvider: null,
              permissionMode: 'full_access',
              cwd: dir,
              workspaceKey
            }
          }
        },
        subscribeHub: {
          commitSeq: 0,
          waitForWake: async (budget) => {
            waitBudgets.push(budget)
            controller.abort()
          }
        }
      }))
      const result = await group.handle(call(
        'scry_session_delegate',
        { clientRequestId: 'slow-create-wait-budget', task: '慢创建后的等待预算', providerId: 'claude', mode: 'wait' },
        controller.signal
      ))
      expect(result.isError).toBeUndefined()
      expect(waitBudgets).toHaveLength(1)
      expect(waitBudgets[0]).toBeGreaterThan(0)
      expect(waitBudgets[0]).toBeLessThanOrEqual(SESSION_GROUP_TIMEOUT_MS - 25_000)
      expect(payload(result)).toMatchObject({
        status: 'accepted',
        wait: { timedOut: false, aborted: true, next: 'async' }
      })
    } finally {
      clock.mockRestore()
    }
  })

  it('keeps the configured wait budget when target resolution is fast', async () => {
    const controller = new AbortController()
    const waitBudgets: number[] = []
    const workspaceKey = workspaceKeyForCwd(dir)
    const group = sessionGroup(authorityWith({
      delegationWaitTimeoutMs: 20_000,
      resolveDelegateTarget: async () => ({
        ok: true,
        target: {
          providerId: 'claude',
          agentProfileId: null,
          runtimeProvider: null,
          permissionMode: 'full_access',
          cwd: dir,
          workspaceKey
        }
      }),
      subscribeHub: {
        commitSeq: 0,
        waitForWake: async (budget) => {
          waitBudgets.push(budget)
          controller.abort()
        }
      }
    }))
    await group.handle(call(
      'scry_session_delegate',
      { clientRequestId: 'fast-create-wait-budget', task: '快创建等待预算', providerId: 'claude', mode: 'wait' },
      controller.signal
    ))
    expect(waitBudgets).toHaveLength(1)
    expect(waitBudgets[0]).toBeGreaterThan(15_000)
    expect(waitBudgets[0]).toBeLessThanOrEqual(20_000)
  })

  it('caps a longer configured wait below the MCP tool timeout', async () => {
    const controller = new AbortController()
    const waitBudgets: number[] = []
    const workspaceKey = workspaceKeyForCwd(dir)
    const group = sessionGroup(authorityWith({
      delegationWaitTimeoutMs: 30_000,
      resolveDelegateTarget: async () => ({
        ok: true,
        target: {
          providerId: 'claude',
          agentProfileId: null,
          runtimeProvider: null,
          permissionMode: 'full_access',
          cwd: dir,
          workspaceKey
        }
      }),
      subscribeHub: {
        commitSeq: 0,
        waitForWake: async (budget) => {
          waitBudgets.push(budget)
          controller.abort()
        }
      }
    }))
    await group.handle(call(
      'scry_session_delegate',
      { clientRequestId: 'capped-wait-budget', task: '等待预算不越过工具超时', providerId: 'claude', mode: 'wait' },
      controller.signal
    ))
    expect(waitBudgets).toHaveLength(1)
    expect(waitBudgets[0]).toBeGreaterThan(25_000)
    expect(waitBudgets[0]).toBeLessThanOrEqual(SESSION_GROUP_TIMEOUT_MS - 1_000)
  })
})

describe('delegate request cancellation', () => {
  it('refuses an already-aborted delegate call without accepting a task or creating a child run', async () => {
    const group = sessionGroup(authorityWith({}))
    const aborted = new AbortController()
    aborted.abort()
    const result = await group.handle(call(
      'scry_session_delegate',
      { clientRequestId: 'aborted-before-accept', task: '取消前已断开', providerId: 'claude' },
      aborted.signal
    ))
    expect(result.isError).toBe(true)
    expect(payload(result)).toMatchObject({ code: 'invalid_request' })
    expect(sink.getDelegationByClientRequest(PARENT_SESSION, 'aborted-before-accept')).toBeUndefined()
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_delegation').get()).toMatchObject({ count: 0 })
    expect(sink.handle.db.prepare("SELECT COUNT(*) AS count FROM orch_outbox WHERE kind='session.delegate.create'").get()).toMatchObject({ count: 0 })
  })

  it('does not accept a delegation when the request aborts while the host resolves the target', async () => {
    const controller = new AbortController()
    const workspaceKey = workspaceKeyForCwd(dir)
    const task = 'A'.repeat(9_000)
    const bodySha256 = sha256Hex(Buffer.from(task, 'utf8'))
    let resolved = 0
    const group = sessionGroup(authorityWith({
      resolveDelegateTarget: async () => {
        resolved += 1
        await Promise.resolve()
        controller.abort()
        return {
          ok: true,
          target: {
            providerId: 'claude',
            agentProfileId: null,
            runtimeProvider: null,
            permissionMode: 'full_access',
            cwd: dir,
            workspaceKey
          }
        }
      }
    }))
    const result = await group.handle(call(
      'scry_session_delegate',
      { clientRequestId: 'aborted-during-resolve', task, providerId: 'claude', mode: 'wait' },
      controller.signal
    ))
    expect(resolved).toBe(1)
    expect(result.isError).toBe(true)
    expect(payload(result)).toMatchObject({ code: 'invalid_request' })
    expect(sink.bodyStore.hasExternalBody(bodySha256)).toBe(false)
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_delegation').get()).toMatchObject({ count: 0 })
    expect(sink.handle.db.prepare("SELECT COUNT(*) AS count FROM orch_outbox WHERE kind='session.delegate.create'").get()).toMatchObject({ count: 0 })
  })

  it('keeps an accepted wait delegation and queues its result asynchronously when the request aborts after acceptance', async () => {
    const controller = new AbortController()
    let abortedTrustGate = 0
    const authority = authorityWith({
      prepareTrustGate: () => {
        if (abortedTrustGate === 0) {
          abortedTrustGate += 1
          controller.abort()
        }
      }
    })
    const group = sessionGroup(authority)
    const result = await group.handle(call(
      'scry_session_delegate',
      { clientRequestId: 'abort-after-accept', task: '受理后取消等待', providerId: 'claude', mode: 'wait' },
      controller.signal
    ))
    expect(result.isError).toBeUndefined()
    expect(payload(result)).toMatchObject({
      status: 'accepted',
      wait: { timedOut: false, aborted: true, next: 'async' }
    })
    const taskId = childTaskId()
    settleRun(taskId, 'ABORT-AFTER-ACCEPT-BODY')
    const active = buildWakeRecords(sink, PARENT_RUN).filter((record) =>
      record.lifecycle !== 'cancelled' && record.refs.some((key) => key.startsWith(`result:${taskId}@`)))
    expect(active).toHaveLength(1)
    expect(['queued', 'recorded']).toContain(active[0]!.lifecycle)
    const read = payload(await group.handle(call('scry_session_read', { taskId })))
    expect(read).toMatchObject({
      confirmed: true,
      task: { taskId, status: 'completed' },
      result: { text: 'ABORT-AFTER-ACCEPT-BODY' }
    })
  })
})

describe('task read signal wiring', () => {
  it('does not confirm a settled result or withdraw its wake when the request signal is already aborted', async () => {
    const group = sessionGroup(authorityWith({}))
    const accepted = payload(await group.handle(call(
      'scry_session_delegate',
      { clientRequestId: 'aborted-read', task: '读取前已中断', providerId: 'claude' }
    )))
    const taskId = String(accepted.taskId)
    settleRun(taskId, 'ABORTED-READ-BODY')
    const queued = buildWakeRecords(sink, PARENT_RUN)
    expect(queued).toHaveLength(1)
    expect(queued[0]!.lifecycle).toBe('queued')

    const aborted = new AbortController()
    aborted.abort()
    const rejected = await group.handle(call('scry_session_read', { taskId }, aborted.signal))
    expect(rejected.isError).toBe(true)
    expect(payload(rejected)).toMatchObject({ code: 'invalid_request' })
    expect(sink.getRun(queued[0]!.runId)?.lifecycle).toBe('queued')

    const read = payload(await group.handle(call('scry_session_read', { taskId })))
    expect(read).toMatchObject({
      confirmed: true,
      result: { text: 'ABORTED-READ-BODY' }
    })
    expect(read.alreadyConfirmed).toBeUndefined()
    expect(sink.getRun(queued[0]!.runId)?.lifecycle).toBe('cancelled')
  })
})

describe('task interrupt reason boundary', () => {
  it('cancels a delegated task with a compatibility reason without echoing or persisting its text', async () => {
    const group = sessionGroup(authorityWith({ requestRunStop: () => true }))
    const accepted = payload(await group.handle(call(
      'scry_session_delegate',
      { clientRequestId: 'task-cancel-compat-reason', task: '后台任务', providerId: 'claude' }
    )))
    const taskId = String(accepted.taskId)
    const token = 'caller-secret-free-text-do-not-store-7f3a'
    const interrupted = await group.handle(call('scry_session_interrupt', { taskId, reason: token }))
    expect(interrupted.isError).toBeUndefined()
    expect(payload(interrupted)).toMatchObject({ runId: taskId })
    expect(JSON.stringify(payload(interrupted))).not.toContain(token)

    const stopEvents = sink.listEvents().filter((event) =>
      event.runId === taskId && (event.type === 'run.cancelled' || event.type === 'run.stop_requested'))
    expect(stopEvents.length).toBeGreaterThan(0)
    for (const event of stopEvents) {
      expect(event.payload.reason).toBe(`delegation_cancelled:${taskId}`)
    }
    expect(JSON.stringify(sink.listEvents())).not.toContain(token)
    expect(filesUnder(dir).filter((file) => readFileSync(file).includes(token))).toEqual([])
  })

  it('rejects an overlong compatibility reason for a taskId without cancelling or persisting it', async () => {
    const group = sessionGroup(authorityWith({ requestRunStop: () => true }))
    const accepted = payload(await group.handle(call(
      'scry_session_delegate',
      { clientRequestId: 'task-cancel-long-reason', task: '后台任务二', providerId: 'claude' }
    )))
    const taskId = String(accepted.taskId)
    const token = `overlong-caller-reason-${'x'.repeat(480)}`
    const before = sink.getRun(taskId)
    const rejected = await group.handle(call('scry_session_interrupt', { taskId, reason: token }))
    expect(rejected.isError).toBe(true)
    expect(payload(rejected)).toMatchObject({ code: 'invalid_request' })
    expect(JSON.stringify(payload(rejected))).not.toContain('overlong-caller-reason-')
    const after = sink.getRun(taskId)
    expect(after?.lifecycle).toBe(before?.lifecycle)
    expect(after?.stopState).toBe(before?.stopState)
    expect(JSON.stringify(sink.listEvents())).not.toContain('overlong-caller-reason-')
    expect(filesUnder(dir).filter((file) => readFileSync(file).includes('overlong-caller-reason-'))).toEqual([])
  })
})
