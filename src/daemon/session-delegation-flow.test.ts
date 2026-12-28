import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { bindNativeSession } from '../host-runtime/orchestration/native-session-bindings'
import {
  buildWakeRecords,
  hasActiveDelegationWaiter,
  syncDelegationDeliveries,
  syncDelegationDeliveriesForRun
} from './session-delegation-delivery'
import { delegationReservation, executeDelegationCreateEffect } from './session-delegation'
import { ConversationStore } from '../main/conversation-store'
import { projectChatTasks, projectCoordinatorNote } from './project-chat-tasks'
import { startDaemonInjectionService, type DaemonInjectionService } from './mcp/injection-service'
import type { SessionMessagingAuthority } from './mcp/session-messaging-wiring'

/**
 * End-to-end delegation through the real daemon MCP endpoint. The task is created by
 * `scry_session_delegate` against a temporary SQLite database and conversation store; the
 * Provider side is a controlled harness that only emits the same run effects a real Provider
 * does. No pre-built agent run or hand-inserted delegation row is used.
 */

const PARENT_SESSION = 'parent'
const PARENT_RUN = 'parent-run-id'

class TransientConversationStore extends ConversationStore {
  transientReadFailures = 0

  override async read(id: string) {
    if (this.transientReadFailures > 0) {
      this.transientReadFailures -= 1
      throw new Error('storage temporarily unavailable')
    }
    return super.read(id)
  }
}

let dir: string
let sink: EventSink
let store: TransientConversationStore
let service: DaemonInjectionService
let rpc: (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>>
let pumps = 0
let commandSeq = 0
let wakeSeq = 0
let waitBudget: number | undefined
let stopRequests: string[]
let onPump: (() => void) | undefined
const wakeWaiters = new Set<() => void>()
const preparedTrust: Array<{ runId: string; provider: string; cwd: string }> = []

function prepareTrustGate(runId: string, provider: string, cwd: string): void {
  preparedTrust.push({ runId, provider, cwd })
}

const hub: SessionMessagingAuthority['subscribeHub'] = {
  get commitSeq() {
    return wakeSeq
  },
  waitForWake: (timeoutMs: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      wakeWaiters.delete(done)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, Math.max(1, timeoutMs))
    wakeWaiters.add(done)
    signal?.addEventListener('abort', done, { once: true })
  })
}

function notify(): void {
  wakeSeq += 1
  for (const wake of [...wakeWaiters]) wake()
}

function exec(type: string, commandId: string, payload: Record<string, unknown>): ReturnType<EventSink['execute']> {
  const result = sink.execute({
    type,
    commandId,
    actor: 'user:local',
    scope: 'local',
    at: 1_700_000_000_000,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
  expect(result.kind, `${type} ${commandId}: ${result.kind === 'rejected' ? result.reason : ''}`).toBe('accepted')
  return result
}

async function call(url: string, credential: string, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    ...(signal ? { signal } : {})
  })
  const body = (await response.json()) as { result?: { content?: { text?: string }[]; isError?: boolean } }
  const text = body.result?.content?.[0]?.text
  return text ? JSON.parse(text) as Record<string, unknown> : { code: 'no_content', isError: body.result?.isError }
}

function providerEffect(runId: string, step: string, extra: Record<string, unknown> = {}): ReturnType<EventSink['execute']> {
  const payload = { runId, step, ...extra }
  return sink.execute({
    type: 'run.effect_result',
    commandId: `flow-effect:${runId}:${step}:${++commandSeq}`,
    actor: 'effect:provider.run.start',
    scope: 'system',
    at: 1_700_000_000_000 + commandSeq,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
}

function dispatchRun(runId: string): void {
  const lifecycle = sink.getRun(runId)?.lifecycle
  if (lifecycle !== 'recorded' && lifecycle !== 'queued') return
  expect(providerEffect(runId, 'admitted_and_dispatched').kind).toBe('accepted')
}

function writeResultArchive(runId: string, text: string): string {
  const relative = `trace-archive-turns-v1/${runId}.json`
  const file = join(dir, relative)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ turns: [{ runId, items: [{ stage: 'text', text }] }] }), 'utf8')
  return relative
}

function settleRun(runId: string, text?: string): void {
  dispatchRun(runId)
  if (text !== undefined) {
    expect(providerEffect(runId, 'finalized', { contentRef: writeResultArchive(runId, text) }).kind).toBe('accepted')
  }
  expect(providerEffect(runId, 'settled').kind, `settle ${runId}`).toBe('accepted')
  // The real daemon does this from its terminal hook; the controlled harness calls it explicitly.
  syncDelegationDeliveriesForRun(sink, runId)
  notify()
}

function openQuestion(runId: string, questionId: string, kind: 'question' | 'permission'): void {
  expect(providerEffect(runId, 'question_opened', { questionId, questionKind: kind }).kind).toBe('accepted')
  syncDelegationDeliveriesForRun(sink, runId)
  notify()
}

function closeQuestion(runId: string, questionId: string): void {
  expect(providerEffect(runId, 'question_closed', { questionId }).kind).toBe('accepted')
  syncDelegationDeliveriesForRun(sink, runId)
  notify()
}

async function waitForWaiter(): Promise<void> {
  for (let attempt = 0; attempt < 200 && wakeWaiters.size === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  expect(wakeWaiters.size).toBeGreaterThan(0)
}

function childRunForParent(): string | undefined {
  const row = sink.handle.db
    .prepare(
      `SELECT run_id FROM orch_p_run
        WHERE parent_run_id = ? AND origin = 'agent' AND intent_command_id LIKE 'session-delegation-complete:%'
        ORDER BY intent_seq DESC LIMIT 1`
    )
    .get(PARENT_RUN) as { run_id: string } | undefined
  return row?.run_id
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'scry-delegation-flow-'))
  sink = EventSink.open({ userDataDir: dir })
  store = new TransientConversationStore(dir)
  pumps = 0
  commandSeq = 0
  wakeSeq = 0
  waitBudget = undefined
  stopRequests = []
  onPump = undefined
  wakeWaiters.clear()
  preparedTrust.length = 0
  exec('session.create', 'parent', {
    sessionKey: PARENT_SESSION, provider: 'claude', profile: null, cwd: dir, title: 'Parent secret title'
  })
  exec('run.submit', 'parent-run', {
    runId: PARENT_RUN, sessionKey: PARENT_SESSION, provider: 'claude', profile: null, cwd: dir,
    claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
  })
  service = await startDaemonInjectionService({
    authority: () => ({
      sink,
      pump: () => {
        pumps += 1
        onPump?.()
      },
      subscribeHub: hub,
      conversationStore: () => store,
      prepareTrustGate,
      requestRunStop: (runId) => {
        stopRequests.push(runId)
        return true
      },
      ...(waitBudget !== undefined ? { delegationWaitTimeoutMs: waitBudget } : {})
    })
  })
  const endpoint = (await service.ensure({
    providerId: 'claude', providerSessionKey: 'p-parent', sessionKey: PARENT_SESSION
  }))!
  rpc = (name, args, signal) => call(endpoint.url!, endpoint.credential, name, args, signal)
})

afterEach(async () => {
  await service?.shutdown()
  sink.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('delegation end to end through the daemon MCP endpoint', () => {
  it.each(['full_access', 'default'] as const)('returns related project work with a new receipt and wake under %s', async mode => {
    const { id: root, cwd } = await store.openProjectMain(dir)
    const session = { provider: 'codex', profile: null, cwd, sessionKey: root }
    exec('session.create', 'project', { ...session, conversationId: root })
    const start = (runId: string) => exec('run.submit', runId, {
      ...session, runId, claimMode: 'immediate', dispatchImmediately: true, permissionMode: runId === 'project-first' ? 'default' : mode
    })
    start('project-first')
    const endpoint = (await service!.ensure({
      providerId: 'codex', providerSessionKey: 'project-provider', sessionKey: root
    }))!
    const invoke = (tool: string, args: Record<string, unknown>) => call(endpoint.url!, endpoint.credential, tool, args)
    const original = await invoke('scry_session_delegate', {
      clientRequestId: 'first', title: '工作台定时任务入口', task: '把定时任务放在工作台'
    })
    expect(original).toMatchObject({ status: 'accepted', stage: 'ready' })
    const child = String(original.sessionKey)
    const initial = String(original.taskId)
    const doc = (await store.read(child))!
    await store.begin(child, {
      commandId: initial, runId: 'app-first', expectedRevision: doc.revision,
      target: { providerId: 'codex', continuationKey: 'native-key' },
      payloadHash: sha256Hex('first'), items: [], selectedItems: []
    })
    await store.settle(child, 'app-first', {
      status: 'accepted', nativeSessionId: 'native-original', outcome: 'completed', nativeItems: []
    }, [])
    bindNativeSession(sink, { sessionId: 'native-original', provider: 'codex', profile: null, cwd }, child)
    settleRun(initial, 'first outcome')
    expect(await invoke('scry_session_read', { taskId: initial })).toMatchObject({ confirmed: true })
    settleRun('project-first')
    start('project-second')
    const note = projectCoordinatorNote(sink, root, cwd, 'project-second')!
    expect(note).not.toContain('native-original')
    expect(note).not.toContain(child)
    const continueThread = /"continueThread":"([a-f0-9]{32})"/.exec(note)?.[1]
    expect(continueThread).toBeDefined()
    const request = { clientRequestId: 'more', task: '再调整这个入口的图标', continueThread }
    expect(await invoke('scry_session_delegate', { ...request, providerId: 'codex' })).toMatchObject({ code: 'invalid_request' })
    expect(await invoke('scry_session_delegate', { ...request, continueThread: 'a'.repeat(32) }))
      .toMatchObject({ code: 'target_not_allowed' })
    // Pause the first caller before it reads the child. The faster retry can
    // commit and begin the next conversation turn before that read resumes.
    const read = store.read.bind(store)
    let paused = false
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const held = vi.spyOn(store, 'read').mockImplementation(async id => {
      if (id === child && !paused) {
        paused = true
        await gate
      }
      return read(id)
    })
    const slow = invoke('scry_session_delegate', request)
    let reply
    try {
      await expect.poll(() => paused).toBe(true)
      reply = await invoke('scry_session_delegate', request)
      expect(reply).toMatchObject({ status: 'accepted', target: { permissionMode: 'default' } })
      await store.begin(child, {
        commandId: String(reply.taskId), runId: 'app-next', expectedRevision: (await read(child))!.revision,
        target: { providerId: 'codex', continuationKey: 'native-key' },
        payloadHash: sha256Hex('more'), items: [], selectedItems: []
      })
    } finally {
      held.mockRestore()
      release()
    }
    const retry = await slow
    expect(reply, JSON.stringify(reply)).toMatchObject({ status: 'accepted', sessionKey: child, parentRunId: 'project-second' })
    const taskId = String(reply.taskId)
    expect(retry).toMatchObject({ taskId, sessionKey: child })
    expect(taskId).not.toBe(initial)
    const run = sink.getRun(taskId)!
    const effect = sink.handle.db.prepare("SELECT payload FROM orch_outbox WHERE kind='provider.run.start' AND run_id=?")
      .get(taskId) as { payload: string }
    expect(JSON.parse(sink.bodyStore.readBody(JSON.parse(effect.payload).body).toString())).toMatchObject({
      resume: 'native-original', prompt: request.task
    })
    expect(run.grantId).toBe(sink.getRun(initial)?.grantId)
    expect(await invoke('scry_session_delegate', request)).toMatchObject({ taskId })
    expect(await invoke('scry_session_delegate', { ...request, task: 'changed' })).toMatchObject({ code: 'command_payload_conflict' })
    expect(await invoke('scry_session_delegate', { clientRequestId: request.clientRequestId, task: request.task }))
      .toMatchObject({ code: 'command_payload_conflict' })
    expect(await invoke('scry_session_delegate', { ...request, clientRequestId: 'overlap' })).toMatchObject({ code: 'target_not_allowed' })
    expect(await invoke('scry_session_read', { taskId: initial })).toMatchObject({ code: 'target_not_allowed' })
    expect(projectChatTasks(sink, root, cwd).tasks).toMatchObject([{ taskId: initial, conversationId: child, status: 'waiting' }])
    settleRun(taskId, 'second outcome')
    expect(buildWakeRecords(sink, 'project-second').some(w => w.refs.some(k => k.startsWith('result:' + taskId + '@')))).toBe(true)
    expect(await invoke('scry_session_read', { taskId })).toMatchObject({ confirmed: true, result: { text: 'second outcome' } })
    expect(projectChatTasks(sink, root, cwd).tasks).toMatchObject([{ taskId: initial, conversationId: child, delivery: 'confirmed' }])
    expect(await invoke('scry_session_delegate', { ...request, clientRequestId: 'stale' })).toMatchObject({ code: 'target_not_allowed' })
    expect(sink.listSessionRunsAfter(child, 0).map(item => item.runId)).toEqual([initial, taskId])
    exec('session_message.revoke', 'revoke-project-grant', { grantId: run.grantId })
    expect(projectCoordinatorNote(sink, root, cwd, 'project-second')).not.toContain('"continueThread"')
  })

  it('defaults to async delivery and lets a task read confirm the queued wake', async () => {
    const result = await rpc('scry_session_delegate', {
      clientRequestId: 'async-default', task: '整理构建日志', title: '构建日志', providerId: 'claude'
    })
    expect(result).toMatchObject({ status: 'accepted', stage: 'ready', target: { providerId: 'claude', cwd: dir } })
    const taskId = String(result.taskId)
    const childSessionKey = String(result.sessionKey)
    expect(preparedTrust).toContainEqual({ runId: taskId, provider: 'claude', cwd: dir })
    expect(result.runId).toBe(taskId)
    expect(sink.getSession(childSessionKey)).toMatchObject({ parentSessionKey: PARENT_SESSION, createdBy: 'agent:p-parent' })
    expect(sink.getRun(taskId)).toMatchObject({ origin: 'agent', parentRunId: PARENT_RUN, sessionKey: childSessionKey })
    const outbox = sink.handle.db
      .prepare("SELECT state FROM orch_outbox WHERE kind='provider.run.start' AND run_id=?")
      .get(taskId) as { state: string } | undefined
    expect(outbox).toEqual({ state: 'pending' })
    expect(result.wait).toBeUndefined()

    const resultText = `RESULT-BODY-ALPHA ${'x'.repeat(200)} TAIL-MARKER-OMEGA`
    const summaryPrefix = resultText.slice(0, 40)
    settleRun(taskId, resultText)
    let records = buildWakeRecords(sink, PARENT_RUN)
    expect(records).toHaveLength(1)
    expect(records[0]!.lifecycle).toBe('queued')
    expect(records[0]!.refs).toHaveLength(1)
    expect(records[0]!.refs[0]).toContain(`result:${taskId}@`)
    const wakeRunId = records[0]!.runId
    expect(sink.getRun(wakeRunId)).toMatchObject({ origin: 'agent', parentRunId: PARENT_RUN })
    expect(records[0]!.prompt).toContain(`摘要=${summaryPrefix}`)
    expect(records[0]!.prompt).toContain(`ref:${records[0]!.refs[0]}`)
    expect(records[0]!.prompt).not.toContain('TAIL-MARKER-OMEGA')
    expect(records[0]!.prompt).not.toContain(resultText)

    const read = await rpc('scry_session_read', { taskId, maxCharsPerItem: 500 })
    expect(read).toMatchObject({
      confirmed: true,
      task: { taskId, status: 'completed' },
      result: { runId: taskId, outcome: 'completed', text: resultText, delivery: { state: 'confirmed' } },
      items: []
    })
    expect((read.result as { text?: string }).text).toContain('TAIL-MARKER-OMEGA')
    expect(sink.getRun(wakeRunId)?.lifecycle).toBe('cancelled')
    expect(sink.getReceipt(`delegation-claim:result:${taskId}@${String(read.result && (read.result as { version: number }).version)}`, 'system'))
      .toMatchObject({ status: 'accepted' })
    syncDelegationDeliveries(sink)
    records = buildWakeRecords(sink, PARENT_RUN)
    expect(records.filter((record) => record.lifecycle !== 'cancelled' && record.refs.length > 0)).toHaveLength(0)
  })

  it('task wait returns a settled result without reading or confirming it, then task read confirms and no wake exists', async () => {
    const result = await rpc('scry_session_delegate', {
      clientRequestId: 'wait-read', task: '等待结果', providerId: 'claude'
    })
    const taskId = String(result.taskId)
    const waiting = rpc('scry_session_wait', { taskId, timeoutMs: 3_000 })
    await waitForWaiter()
    settleRun(taskId, 'WAIT-READ-BODY')
    const waited = await waiting
    expect(waited).toMatchObject({
      timedOut: false,
      next: 'read_result',
      task: { taskId, status: 'completed' }
    })
    expect(waited.result).toBeUndefined()
    const queuedAfterWait = buildWakeRecords(sink, PARENT_RUN).filter((record) => record.lifecycle !== 'cancelled')
    expect(queuedAfterWait).toHaveLength(1)
    expect(queuedAfterWait[0]!.refs.some((key) => key.startsWith(`result:${taskId}@`))).toBe(true)
    expect(sink.getReceipt(`delegation-claim:result:${taskId}@${String((queuedAfterWait[0]!.refs[0] ?? '').split('@')[1])}`, 'system')).toBeUndefined()

    const read = await rpc('scry_session_read', { taskId })
    expect(read).toMatchObject({
      confirmed: true,
      result: { text: 'WAIT-READ-BODY', delivery: { state: 'confirmed' } }
    })
    expect(buildWakeRecords(sink, PARENT_RUN).filter((record) => record.lifecycle !== 'cancelled')).toHaveLength(0)
  })

  it('mode=wait returns a synchronously settled child directly even when completion races ahead of the wait', async () => {
    let settledDuringCreation = 0
    onPump = () => {
      const child = childRunForParent()
      if (!child || sink.getRun(child)?.lifecycle !== 'recorded') return
      settledDuringCreation += 1
      settleRun(child, 'WAIT-RACE-BODY')
    }
    const result = await rpc('scry_session_delegate', {
      clientRequestId: 'wait-race', task: '同步等待竞争', providerId: 'claude', mode: 'wait'
    })
    expect(settledDuringCreation).toBe(1)
    expect(result).toMatchObject({
      status: 'accepted',
      stage: 'dispatching',
      wait: {
        timedOut: false,
        next: 'end_turn',
        confirmed: true,
        task: { status: 'completed' },
        result: { outcome: 'completed', text: 'WAIT-RACE-BODY', delivery: { state: 'confirmed' } }
      }
    })
    const taskId = String(result.taskId)
    expect(sink.getRun(taskId)).toBeDefined()
    expect(buildWakeRecords(sink, PARENT_RUN)).toHaveLength(0)
  })

  it('mode=wait keeps the accepted identity and hands off to async when creation transiently retries', async () => {
    store.transientReadFailures = 1
    const result = await rpc('scry_session_delegate', {
      clientRequestId: 'wait-retry', task: '创建瞬态失败后转异步', providerId: 'claude', mode: 'wait'
    })
    const reserved = delegationReservation(PARENT_SESSION, 'wait-retry')
    expect(result).toMatchObject({
      status: 'accepted',
      taskId: reserved.firstRunId,
      runId: reserved.firstRunId,
      sessionKey: reserved.childSessionKey,
      stage: 'accepted',
      wait: { stage: 'accepted', timedOut: false, next: 'async', reason: 'creation_pending' }
    })
    expect(result.waitError).toBeUndefined()
    expect(result.wait).not.toHaveProperty('task')
    expect(sink.getRun(reserved.firstRunId)).toBeUndefined()
    expect(sink.getSession(reserved.childSessionKey)).toBeUndefined()
    expect(hasActiveDelegationWaiter(sink, reserved.firstRunId)).toBe(false)
    expect(buildWakeRecords(sink, PARENT_RUN)).toHaveLength(0)

    const pending = sink.handle.db
      .prepare("SELECT payload FROM orch_outbox WHERE kind='session.delegate.create' AND state='pending'")
      .get() as { payload: string } | undefined
    expect(pending).toBeDefined()
    expect(await executeDelegationCreateEffect(sink, JSON.parse(pending!.payload), {
      conversationStore: () => store,
      pump: () => { pumps += 1 },
      prepareTrustGate
    })).toBe('done')
    expect(preparedTrust).toContainEqual({ runId: reserved.firstRunId, provider: 'claude', cwd: dir })
    settleRun(reserved.firstRunId, 'AFTER-RETRY-BODY')
    const records = buildWakeRecords(sink, PARENT_RUN)
    expect(records).toHaveLength(1)
    expect(records[0]!.lifecycle).toBe('queued')
    expect(records[0]!.refs.some((key) => key.includes(`result:${reserved.firstRunId}@`))).toBe(true)
    const read = await rpc('scry_session_read', { taskId: reserved.firstRunId })
    expect(read).toMatchObject({ confirmed: true, result: { text: 'AFTER-RETRY-BODY' } })
  })

  it('mode=wait releases the waiter and leaves the created task to async delivery when the MCP request is interrupted', async () => {
    const controller = new AbortController()
    const pending = rpc('scry_session_delegate', {
      clientRequestId: 'wait-aborted', task: '等待端中断', providerId: 'claude', mode: 'wait'
    }, controller.signal)
    await waitForWaiter()
    const reserved = delegationReservation(PARENT_SESSION, 'wait-aborted')
    const taskId = reserved.firstRunId
    controller.abort()
    await expect(pending).rejects.toThrow()
    expect(sink.getRun(taskId)).toMatchObject({ origin: 'agent', parentRunId: PARENT_RUN })

    for (let attempt = 0; attempt < 200 && hasActiveDelegationWaiter(sink, taskId); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(hasActiveDelegationWaiter(sink, taskId)).toBe(false)
    expect(buildWakeRecords(sink, PARENT_RUN)).toHaveLength(0)

    settleRun(taskId, 'AFTER-ABORT-BODY')
    const records = buildWakeRecords(sink, PARENT_RUN)
    expect(records).toHaveLength(1)
    expect(records[0]!.lifecycle).toBe('queued')
    expect(records[0]!.refs.some((key) => key.includes(`result:${taskId}@`))).toBe(true)
    const read = await rpc('scry_session_read', { taskId })
    expect(read).toMatchObject({ confirmed: true, result: { text: 'AFTER-ABORT-BODY' } })
    expect(read.alreadyConfirmed).toBeUndefined()
  })

  it('mode=wait turns a timed-out wait into an asynchronous wake without losing the created run', async () => {
    waitBudget = 30
    const result = await rpc('scry_session_delegate', {
      clientRequestId: 'wait-timeout', task: '等待超时后转异步', providerId: 'claude', mode: 'wait'
    })
    const taskId = String(result.taskId)
    expect(result).toMatchObject({
      status: 'accepted',
      taskId,
      stage: 'ready',
      wait: { timedOut: true, next: 'async', task: { taskId, status: 'waiting' } }
    })
    expect((result.wait as Record<string, unknown>).result).toBeUndefined()
    expect(sink.getRun(taskId)).toMatchObject({ origin: 'agent', parentRunId: PARENT_RUN })
    expect(buildWakeRecords(sink, PARENT_RUN)).toHaveLength(0)

    settleRun(taskId, 'AFTER-TIMEOUT-BODY')
    const records = buildWakeRecords(sink, PARENT_RUN)
    expect(records).toHaveLength(1)
    expect(records[0]!.lifecycle).toBe('queued')
    expect(records[0]!.refs.some((key) => key.includes(`result:${taskId}@`))).toBe(true)
    const read = await rpc('scry_session_read', { taskId })
    expect(read).toMatchObject({ confirmed: true, result: { text: 'AFTER-TIMEOUT-BODY' } })
  })

  it('task wait surfaces questions and approvals as blockers and withdraws their queued notices', async () => {
    const result = await rpc('scry_session_delegate', {
      clientRequestId: 'blockers', task: '需要提问和审批', providerId: 'claude'
    })
    const taskId = String(result.taskId)
    dispatchRun(taskId)

    openQuestion(taskId, 'q-question', 'question')
    expect(buildWakeRecords(sink, PARENT_RUN).some((record) => record.refs.some((key) => key.startsWith('question:')))).toBe(true)
    const questionWait = await rpc('scry_session_wait', { taskId, timeoutMs: 2_000 })
    expect(questionWait).toMatchObject({
      timedOut: false,
      next: 'handle_blocker',
      task: { status: 'blocked', blocker: { kind: 'question', questionId: 'q-question', canAnswer: false } }
    })
    expect(buildWakeRecords(sink, PARENT_RUN).filter((record) =>
      record.lifecycle === 'queued' && record.refs.length > 0)).toHaveLength(0)
    closeQuestion(taskId, 'q-question')

    openQuestion(taskId, 'q-approval', 'permission')
    const approvalWait = await rpc('scry_session_wait', { taskId, timeoutMs: 2_000 })
    expect(approvalWait).toMatchObject({
      timedOut: false,
      next: 'handle_blocker',
      task: { status: 'blocked', blocker: { kind: 'approval', questionId: 'q-approval', canAnswer: false } }
    })
    expect((approvalWait.task as { blocker?: { hint?: string } }).blocker?.hint).toContain('审批交用户')
    expect(buildWakeRecords(sink, PARENT_RUN).filter((record) =>
      record.lifecycle === 'queued' && record.refs.length > 0)).toHaveLength(0)
    closeQuestion(taskId, 'q-approval')

    settleRun(taskId, 'AFTER-BLOCKERS')
    const read = await rpc('scry_session_read', { taskId })
    expect(read).toMatchObject({ confirmed: true, task: { status: 'completed' }, result: { text: 'AFTER-BLOCKERS' } })
  })

  it('returns one blocker per wait and keeps a simultaneous second blocker pending for the next wake', async () => {
    const result = await rpc('scry_session_delegate', {
      clientRequestId: 'multi-blockers', task: '同时产生两个阻塞', providerId: 'claude'
    })
    const taskId = String(result.taskId)
    dispatchRun(taskId)
    openQuestion(taskId, 'q-first', 'question')
    openQuestion(taskId, 'q-second', 'permission')

    const first = await rpc('scry_session_wait', { taskId, timeoutMs: 2_000 })
    expect(first).toMatchObject({
      timedOut: false,
      next: 'handle_blocker',
      task: { status: 'blocked', blocker: { kind: 'question', questionId: 'q-first' } }
    })
    const active = buildWakeRecords(sink, PARENT_RUN).filter((record) =>
      record.lifecycle !== 'cancelled' && record.refs.some((key) => key.startsWith('question:')))
    expect(active).toHaveLength(1)
    expect(active[0]!.prompt).toContain('问题=q-second')
    expect(active[0]!.prompt).not.toContain('问题=q-first')

    closeQuestion(taskId, 'q-first')
    const second = await rpc('scry_session_wait', { taskId, timeoutMs: 2_000 })
    expect(second).toMatchObject({
      timedOut: false,
      next: 'handle_blocker',
      task: { status: 'blocked', blocker: { kind: 'approval', questionId: 'q-second' } }
    })
    expect(buildWakeRecords(sink, PARENT_RUN).filter((record) =>
      record.lifecycle !== 'cancelled' && record.refs.some((key) => key.startsWith('question:')))).toHaveLength(0)

    closeQuestion(taskId, 'q-second')
    settleRun(taskId, 'BOTH-BLOCKERS-DONE')
    const read = await rpc('scry_session_read', { taskId })
    expect(read).toMatchObject({
      confirmed: true,
      task: { status: 'completed' },
      result: { text: 'BOTH-BLOCKERS-DONE' }
    })
  })

  it('returns the next unreceipted blocker on a second wait while the first stays open', async () => {
    const result = await rpc('scry_session_delegate', {
      clientRequestId: 'multi-open-blockers', task: '前一个阻塞未处理时再次等待', providerId: 'claude'
    })
    const taskId = String(result.taskId)
    dispatchRun(taskId)
    openQuestion(taskId, 'q-first', 'question')
    openQuestion(taskId, 'q-second', 'permission')

    const first = await rpc('scry_session_wait', { taskId, timeoutMs: 2_000 })
    expect(first).toMatchObject({
      timedOut: false,
      next: 'handle_blocker',
      task: { status: 'blocked', blocker: { kind: 'question', questionId: 'q-first' } }
    })
    const second = await rpc('scry_session_wait', { taskId, timeoutMs: 2_000 })
    expect(second).toMatchObject({
      timedOut: false,
      next: 'handle_blocker',
      task: { status: 'blocked', blocker: { kind: 'approval', questionId: 'q-second' } }
    })
    expect(buildWakeRecords(sink, PARENT_RUN).filter((record) =>
      record.lifecycle !== 'cancelled' && record.refs.some((key) => key.startsWith('question:')))).toHaveLength(0)
  })

  it('interrupts one delegated task through the task selector without stopping its sibling', async () => {
    const first = await rpc('scry_session_delegate', {
      clientRequestId: 'interrupt-1', task: '第一个任务', providerId: 'claude'
    })
    const second = await rpc('scry_session_delegate', {
      clientRequestId: 'interrupt-2', task: '第二个任务', providerId: 'claude'
    })
    const firstId = String(first.taskId)
    const secondId = String(second.taskId)
    dispatchRun(firstId)
    dispatchRun(secondId)

    const stopped = await rpc('scry_session_interrupt', { taskId: firstId })
    expect(stopped).toMatchObject({ runId: firstId, status: 'interrupt_requested' })
    expect(stopRequests).toContain(firstId)
    expect(sink.getRun(firstId)?.stopState).toBe('requested')
    expect(sink.getRun(secondId)).toMatchObject({ lifecycle: 'dispatched', stopState: null })

    expect(providerEffect(firstId, 'interrupted').kind).toBe('accepted')
    syncDelegationDeliveriesForRun(sink, firstId)
    notify()
    const read = await rpc('scry_session_read', { taskId: firstId })
    expect(read).toMatchObject({ confirmed: false, task: { status: 'stopped' } })
    expect(sink.getRun(secondId)).toMatchObject({ lifecycle: 'dispatched', stopState: null })
    expect(buildWakeRecords(sink, PARENT_RUN)).toHaveLength(0)
  })

  it('reports the cancelled queued wake when interrupting a settled delegated task', async () => {
    const result = await rpc('scry_session_delegate', {
      clientRequestId: 'interrupt-wake', task: '完成后取消排队唤醒', providerId: 'claude'
    })
    const taskId = String(result.taskId)
    settleRun(taskId, 'SETTLED-BODY')
    expect(buildWakeRecords(sink, PARENT_RUN).filter((record) => record.lifecycle === 'queued')).toHaveLength(1)

    const stopped = await rpc('scry_session_interrupt', { taskId })
    expect(stopped).toMatchObject({ runId: taskId, status: 'settled', wakeCancelled: 1 })
    expect(buildWakeRecords(sink, PARENT_RUN).filter((record) => record.lifecycle === 'queued')).toHaveLength(0)
  })

  it('wakes per item, merges siblings while queued, and opens the next generation after the wake starts', async () => {
    const ids: string[] = []
    for (const key of ['multi-1', 'multi-2', 'multi-3']) {
      const result = await rpc('scry_session_delegate', {
        clientRequestId: key, task: `任务 ${key}`, providerId: 'claude'
      })
      ids.push(String(result.taskId))
    }
    const [first, second, third] = ids as [string, string, string]

    settleRun(first, 'one')
    let records = buildWakeRecords(sink, PARENT_RUN)
    expect(records).toHaveLength(1)
    const wake1 = records[0]!
    expect(wake1.lifecycle).toBe('queued')
    expect(wake1.refs).toHaveLength(1)
    expect(wake1.refs[0]).toContain(`result:${first}@`)

    settleRun(second, 'two')
    records = buildWakeRecords(sink, PARENT_RUN)
    expect(records).toHaveLength(1)
    expect(records[0]!.runId).toBe(wake1.runId)
    expect(records[0]!.refs).toHaveLength(2)
    expect(records[0]!.prompt).toContain(first)
    expect(records[0]!.prompt).toContain(second)

    expect(providerEffect(wake1.runId, 'admitted_and_dispatched').kind).toBe('accepted')
    expect(sink.getRun(wake1.runId)?.lifecycle).toBe('dispatched')
    settleRun(third, 'three')
    records = buildWakeRecords(sink, PARENT_RUN)
    expect(records).toHaveLength(1)
    expect(records[0]!.refs.some((key) => key.includes(third))).toBe(false)

    expect(providerEffect(wake1.runId, 'settled').kind).toBe('accepted')
    syncDelegationDeliveriesForRun(sink, wake1.runId)
    notify()
    records = buildWakeRecords(sink, PARENT_RUN)
    expect(records).toHaveLength(2)
    expect(records[0]!.refs).toHaveLength(2)
    const nextWake = records[1]!
    expect(nextWake.lifecycle === 'queued' || nextWake.lifecycle === 'recorded').toBe(true)
    expect(nextWake.refs).toHaveLength(1)
    expect(nextWake.refs[0]).toContain(`result:${third}@`)
    expect(records.filter((record) => record.refs.some((key) => key.includes(third)))).toHaveLength(1)
  })

  it('does not treat an ordinary session send as a delegatable task or a wake source', async () => {
    exec('session.create', 'peer', { sessionKey: 'peer', provider: 'claude', profile: null, cwd: dir })
    exec('session_message.grant', 'ordinary-grant', {
      callerSessionKey: PARENT_SESSION,
      targetSessionKey: 'peer'
    })
    const sent = await rpc('scry_session_send', {
      sessionKey: 'peer', clientRequestId: 'ordinary-1', message: '普通会话消息'
    })
    expect(sent).toMatchObject({ status: 'accepted' })
    const sentRunId = String(sent.runId)
    expect(sink.getRun(sentRunId)).toMatchObject({ origin: 'agent', parentRunId: PARENT_RUN })
    const command = sink.handle.db
      .prepare('SELECT intent_command_id FROM orch_p_run WHERE run_id=?')
      .get(sentRunId) as { intent_command_id: string | null }
    expect(command.intent_command_id?.startsWith('session-message:')).toBe(true)

    settleRun(sentRunId, 'ORDINARY-REPLY')
    syncDelegationDeliveries(sink)
    expect(buildWakeRecords(sink, PARENT_RUN)).toHaveLength(0)
    const read = await rpc('scry_session_read', { taskId: sentRunId })
    expect(read).toMatchObject({ code: 'target_not_allowed' })
  })
})
