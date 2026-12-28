import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { ConversationStore } from '../main/conversation-store'
import { startDaemonInjectionService, type DaemonInjectionService } from './mcp/injection-service'
import type { SessionMessagingAuthority } from './mcp/session-messaging-wiring'
import { createSessionCredentialRegistry } from './mcp/session-credential-registry'
import { resolveAgentCaller } from './mcp/agent-caller'
import {
  awaitDelegation,
  interruptDelegationTask,
  readDelegationTask,
  waitDelegationTask
} from './session-delegation-delivery'
import { workspaceKeyForCwd } from './workspace-key'

/**
 * Caller scope is proven against the real credential registry and the host's projection
 * mapping: credentials are registered through the daemon MCP endpoint, so the caller identity
 * comes from resolveAgentCaller's App run id (`appRunId ?? runId`), not from a hand-built
 * AgentCallerIdentity. The cases collide session, internal run and App run identifiers and
 * require parent-run ownership for reads, waits and stops.
 */

const AT = 1_700_000_000_000
const CALLER_SESSION = 'sess-caller'
const FOREIGN_SESSION = 'sess-foreign'
const CHILD_SESSION = 'sess-child'
const STOP_CHILD_SESSION = 'sess-child-stop'
const CALLER_RUN = 'run-caller'
const CALLER_PROVIDER_SESSION = 'ps-caller'
const FOREIGN_PROVIDER_SESSION = 'ps-foreign'
const FOREIGN_GRANT = 'grant:foreign-child'
const FOREIGN_STOP_GRANT = 'grant:foreign-stop-child'
const ATTACK_GRANT = 'grant:caller-child'
const ATTACK_STOP_GRANT = 'grant:caller-stop-child'

interface TestWorld {
  dir: string
  sink: EventSink
  store: ConversationStore
  service: DaemonInjectionService
  requestStops: string[]
  setWaitHook: (hook: (() => void) | undefined) => void
  call: (
    url: string,
    credential: string,
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ) => Promise<Record<string, unknown>>
  ensure: (sessionKey: string, providerSessionKey: string) => Promise<{ url: string; credential: string }>
}

let world: TestWorld

async function createWorld(): Promise<TestWorld> {
  const dir = mkdtempSync(join(tmpdir(), 'scry-delegation-caller-scope-'))
  const sink = EventSink.open({ userDataDir: dir })
  const store = new ConversationStore(dir)
  const requestStops: string[] = []
  let waitHook: (() => void) | undefined
  const hub: SessionMessagingAuthority['subscribeHub'] = {
    commitSeq: 0,
    waitForWake: async (timeoutMs, signal) => {
      if (signal?.aborted) return
      const hook = waitHook
      if (hook) {
        waitHook = undefined
        hook()
        return
      }
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', done)
          resolve()
        }
        const timer = setTimeout(done, Math.max(1, timeoutMs))
        signal?.addEventListener('abort', done, { once: true })
      })
    }
  }
  const service = await startDaemonInjectionService({
    authority: () => ({
      sink,
      pump: () => {},
      subscribeHub: hub,
      conversationStore: () => store,
      prepareTrustGate: () => {},
      requestRunStop: (runId) => {
        requestStops.push(runId)
        return true
      },
      delegationWaitTimeoutMs: 200
    }),
    log: () => {}
  })
  return {
    dir,
    sink,
    store,
    service,
    requestStops,
    setWaitHook: (hook) => { waitHook = hook },
    call: (url, credential, tool, args, signal) => call(url, credential, tool, args, signal),
    ensure: async (sessionKey, providerSessionKey) => {
      const injection = await service.ensure({ sessionKey, providerSessionKey, providerId: 'claude' })
      if (!injection?.url || !injection.credential) throw new Error('session endpoint unavailable')
      return { url: injection.url, credential: injection.credential }
    }
  }
}

async function call(
  url: string,
  credential: string,
  tool: string,
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
    ...(signal ? { signal } : {})
  })
  const body = (await response.json()) as { result?: { content?: { text?: string }[]; isError?: boolean } }
  const text = body.result?.content?.[0]?.text
  return text ? JSON.parse(text) as Record<string, unknown> : { code: 'no_content', isError: body.result?.isError }
}

function exec(type: string, commandId: string, payload: Record<string, unknown>, at = AT) {
  const result = world.sink.execute({
    type,
    commandId,
    actor: 'user:local',
    scope: 'local',
    at,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
  expect(result.kind, `${type} ${commandId}: ${result.kind === 'rejected' ? result.reason : ''}`).toBe('accepted')
  return result
}

function effect(runId: string, step: string, extra: Record<string, unknown> = {}, at = AT) {
  const payload = {
    runId,
    step,
    ...(step === 'settled' ? { settledAt: at } : {}),
    ...extra
  }
  return world.sink.execute({
    type: 'run.effect_result',
    commandId: `effect:${runId}:${step}:${String(extra.questionId ?? '')}:${at}`,
    actor: 'effect:provider.run.start',
    scope: 'system',
    at,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
}

function createSession(sessionKey: string): void {
  exec('session.create', `session:${sessionKey}`, {
    sessionKey,
    provider: 'claude',
    profile: null,
    cwd: world.dir,
    title: sessionKey
  })
}

function submitLocalRun(runId: string, sessionKey: string, opts: { queued?: boolean } = {}): void {
  exec('run.submit', `local:${runId}`, {
    runId,
    sessionKey,
    provider: 'claude',
    profile: null,
    cwd: world.dir,
    promptPreview: `local ${runId}`,
    claimMode: opts.queued ? 'queued' : 'immediate',
    dispatchImmediately: opts.queued !== true,
    permissionMode: 'auto_accept_edits',
    origin: 'local'
  })
}

function setAppRunId(runId: string, appRunId: string): void {
  expect(effect(runId, 'session_bound', { catalogRunId: appRunId }).kind).toBe('accepted')
}

function grant(grantId: string, callerSessionKey: string, targetSessionKey: string): void {
  // The grant command derives its stored id from the command id: `grant:<commandId>`.
  exec('session_message.grant', grantId.replace(/^grant:/, ''), { grantId, callerSessionKey, targetSessionKey })
}

function submitTask(input: {
  runId: string
  parentRunId: string
  parentSessionKey: string
  parentProviderSessionKey: string
  targetSessionKey: string
  grantId: string
  queued?: boolean
}): void {
  const workspaceKey = workspaceKeyForCwd(world.dir)
  const payload = {
    runId: input.runId,
    sessionKey: input.targetSessionKey,
    provider: 'claude',
    profile: null,
    cwd: world.dir,
    promptPreview: `task ${input.runId}`,
    claimMode: input.queued ? 'queued' : 'immediate',
    dispatchImmediately: input.queued !== true,
    origin: 'agent',
    parentRunId: input.parentRunId,
    permissionMode: 'auto_accept_edits',
    hop: 1,
    grantId: input.grantId,
    workspaceKey
  }
  const result = world.sink.execute({
    type: 'run.submit',
    commandId: `task:${input.runId}`,
    actor: `agent:${input.parentProviderSessionKey}`,
    scope: 'system',
    at: AT,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload)),
    agent: {
      sessionKey: input.parentSessionKey,
      providerSessionKey: input.parentProviderSessionKey,
      runId: input.parentRunId,
      hop: 0,
      grantId: input.grantId,
      permissionMode: 'auto_accept_edits',
      workspaceKey
    }
  } as never)
  expect(result.kind, `task ${input.runId}: ${result.kind === 'rejected' ? result.reason : ''}`).toBe('accepted')
}

function writeResultArchive(runId: string, text: string): string {
  const relative = `trace-archive-turns-v1/${runId}.json`
  const file = join(world.dir, relative)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ turns: [{ runId, items: [{ stage: 'text', text }] }] }), 'utf8')
  return relative
}

function settleTask(runId: string, text: string): void {
  const relative = writeResultArchive(runId, text)
  expect(effect(runId, 'finalized', { contentRef: relative }).kind).toBe('accepted')
  expect(effect(runId, 'settled').kind).toBe('accepted')
}

function stopRun(runId: string): void {
  exec('run.stop', `stop:${runId}`, { runId })
}

beforeEach(async () => {
  world = await createWorld()
})

afterEach(async () => {
  await world.service.shutdown()
  world.sink.close()
  rmSync(world.dir, { recursive: true, force: true })
})

describe('delegation caller scope against real registered callers', () => {
  it('authorizes the owning session through its host-mapped App run id and still permits an owned stop', async () => {
    createSession(CALLER_SESSION)
    createSession(CHILD_SESSION)
    submitLocalRun(CALLER_RUN, CALLER_SESSION)
    setAppRunId(CALLER_RUN, 'app-caller')
    grant(ATTACK_GRANT, CALLER_SESSION, CHILD_SESSION)
    submitTask({
      runId: 'task-own-read',
      parentRunId: CALLER_RUN,
      parentSessionKey: CALLER_SESSION,
      parentProviderSessionKey: CALLER_PROVIDER_SESSION,
      targetSessionKey: CHILD_SESSION,
      grantId: ATTACK_GRANT
    })
    settleTask('task-own-read', 'OWN-RESULT')
    submitTask({
      runId: 'task-own-stop',
      parentRunId: CALLER_RUN,
      parentSessionKey: CALLER_SESSION,
      parentProviderSessionKey: CALLER_PROVIDER_SESSION,
      targetSessionKey: CHILD_SESSION,
      grantId: ATTACK_GRANT
    })
    const caller = await world.ensure(CALLER_SESSION, CALLER_PROVIDER_SESSION)

    const read = await world.call(caller.url, caller.credential, 'scry_session_read', { taskId: 'task-own-read' })
    expect(read).toMatchObject({
      confirmed: true,
      task: { taskId: 'task-own-read', status: 'completed' },
      result: { text: 'OWN-RESULT' }
    })

    const stopped = await world.call(caller.url, caller.credential, 'scry_session_interrupt', { taskId: 'task-own-stop' })
    expect(stopped).toMatchObject({ runId: 'task-own-stop', status: 'interrupt_requested' })
    expect(world.requestStops).toEqual(['task-own-stop'])
  })

  it('rejects a cross-session read, wait and stop when the caller App run id collides with the foreign parent internal run id', async () => {
    const collisionId = 'collision-parent-run'
    createSession(CALLER_SESSION)
    createSession(FOREIGN_SESSION)
    createSession(CHILD_SESSION)
    createSession(STOP_CHILD_SESSION)
    submitLocalRun(collisionId, FOREIGN_SESSION)
    submitLocalRun(CALLER_RUN, CALLER_SESSION)
    setAppRunId(CALLER_RUN, collisionId)
    grant(FOREIGN_GRANT, FOREIGN_SESSION, CHILD_SESSION)
    grant(FOREIGN_STOP_GRANT, FOREIGN_SESSION, STOP_CHILD_SESSION)
    grant(ATTACK_GRANT, CALLER_SESSION, CHILD_SESSION)
    grant(ATTACK_STOP_GRANT, CALLER_SESSION, STOP_CHILD_SESSION)
    submitTask({
      runId: 'task-foreign-read',
      parentRunId: collisionId,
      parentSessionKey: FOREIGN_SESSION,
      parentProviderSessionKey: FOREIGN_PROVIDER_SESSION,
      targetSessionKey: CHILD_SESSION,
      grantId: FOREIGN_GRANT
    })
    settleTask('task-foreign-read', 'FOREIGN-SECRET')
    submitLocalRun('stop-child-active', STOP_CHILD_SESSION)
    submitTask({
      runId: 'task-foreign-stop',
      parentRunId: collisionId,
      parentSessionKey: FOREIGN_SESSION,
      parentProviderSessionKey: FOREIGN_PROVIDER_SESSION,
      targetSessionKey: STOP_CHILD_SESSION,
      grantId: FOREIGN_STOP_GRANT,
      queued: true
    })
    const attacker = await world.ensure(CALLER_SESSION, CALLER_PROVIDER_SESSION)
    const owner = await world.ensure(FOREIGN_SESSION, FOREIGN_PROVIDER_SESSION)

    const read = await world.call(attacker.url, attacker.credential, 'scry_session_read', { taskId: 'task-foreign-read' })
    expect(read).toMatchObject({ code: 'target_not_allowed' })
    expect(read.result).toBeUndefined()

    const waited = await world.call(attacker.url, attacker.credential, 'scry_session_wait', {
      taskId: 'task-foreign-read',
      timeoutMs: 50
    })
    expect(waited).toMatchObject({ code: 'target_not_allowed' })

    const stopped = await world.call(attacker.url, attacker.credential, 'scry_session_interrupt', { taskId: 'task-foreign-stop' })
    expect(stopped).toMatchObject({ code: 'target_not_allowed' })
    expect(world.requestStops).toEqual([])
    expect(world.sink.getRun('task-foreign-stop')).toMatchObject({ lifecycle: 'queued', stopState: null })

    const ownerRead = await world.call(owner.url, owner.credential, 'scry_session_read', { taskId: 'task-foreign-read' })
    expect(ownerRead).toMatchObject({
      confirmed: true,
      task: { taskId: 'task-foreign-read', status: 'completed' },
      result: { text: 'FOREIGN-SECRET' }
    })
  })

  it('rejects a cross-session read, wait and stop when the caller and foreign parent share an App run id', async () => {
    const sharedAppRunId = 'shared-app-run'
    createSession(CALLER_SESSION)
    createSession(FOREIGN_SESSION)
    createSession(CHILD_SESSION)
    createSession(STOP_CHILD_SESSION)
    submitLocalRun('run-foreign-parent', FOREIGN_SESSION)
    setAppRunId('run-foreign-parent', sharedAppRunId)
    submitLocalRun(CALLER_RUN, CALLER_SESSION)
    setAppRunId(CALLER_RUN, sharedAppRunId)
    grant(FOREIGN_GRANT, FOREIGN_SESSION, CHILD_SESSION)
    grant(FOREIGN_STOP_GRANT, FOREIGN_SESSION, STOP_CHILD_SESSION)
    grant(ATTACK_GRANT, CALLER_SESSION, CHILD_SESSION)
    grant(ATTACK_STOP_GRANT, CALLER_SESSION, STOP_CHILD_SESSION)
    submitTask({
      runId: 'task-foreign-read',
      parentRunId: 'run-foreign-parent',
      parentSessionKey: FOREIGN_SESSION,
      parentProviderSessionKey: FOREIGN_PROVIDER_SESSION,
      targetSessionKey: CHILD_SESSION,
      grantId: FOREIGN_GRANT
    })
    settleTask('task-foreign-read', 'FOREIGN-SECRET')
    submitLocalRun('stop-child-active', STOP_CHILD_SESSION)
    submitTask({
      runId: 'task-foreign-stop',
      parentRunId: 'run-foreign-parent',
      parentSessionKey: FOREIGN_SESSION,
      parentProviderSessionKey: FOREIGN_PROVIDER_SESSION,
      targetSessionKey: STOP_CHILD_SESSION,
      grantId: FOREIGN_STOP_GRANT,
      queued: true
    })
    const attacker = await world.ensure(CALLER_SESSION, CALLER_PROVIDER_SESSION)
    const owner = await world.ensure(FOREIGN_SESSION, FOREIGN_PROVIDER_SESSION)

    const read = await world.call(attacker.url, attacker.credential, 'scry_session_read', { taskId: 'task-foreign-read' })
    expect(read).toMatchObject({ code: 'target_not_allowed' })
    expect(read.result).toBeUndefined()

    const waited = await world.call(attacker.url, attacker.credential, 'scry_session_wait', {
      taskId: 'task-foreign-read',
      timeoutMs: 50
    })
    expect(waited).toMatchObject({ code: 'target_not_allowed' })

    const stopped = await world.call(attacker.url, attacker.credential, 'scry_session_interrupt', { taskId: 'task-foreign-stop' })
    expect(stopped).toMatchObject({ code: 'target_not_allowed' })
    expect(world.requestStops).toEqual([])
    expect(world.sink.getRun('task-foreign-stop')).toMatchObject({ lifecycle: 'queued', stopState: null })

    const ownerRead = await world.call(owner.url, owner.credential, 'scry_session_read', { taskId: 'task-foreign-read' })
    expect(ownerRead).toMatchObject({
      confirmed: true,
      task: { taskId: 'task-foreign-read', status: 'completed' },
      result: { text: 'FOREIGN-SECRET' }
    })
  })

  it('rejects a same-session sibling run collision instead of granting the active caller another run’s task', async () => {
    const queuedParentRun = 'queued-parent-run'
    createSession(CALLER_SESSION)
    createSession(CHILD_SESSION)
    submitLocalRun(CALLER_RUN, CALLER_SESSION)
    submitLocalRun(queuedParentRun, CALLER_SESSION, { queued: true })
    setAppRunId(CALLER_RUN, queuedParentRun)
    grant(ATTACK_GRANT, CALLER_SESSION, CHILD_SESSION)
    submitTask({
      runId: 'task-sibling-read',
      parentRunId: queuedParentRun,
      parentSessionKey: CALLER_SESSION,
      parentProviderSessionKey: 'ps-queued-parent',
      targetSessionKey: CHILD_SESSION,
      grantId: ATTACK_GRANT
    })
    settleTask('task-sibling-read', 'SIBLING-SECRET')
    submitLocalRun('child-active', CHILD_SESSION)
    submitTask({
      runId: 'task-sibling-stop',
      parentRunId: queuedParentRun,
      parentSessionKey: CALLER_SESSION,
      parentProviderSessionKey: 'ps-queued-parent',
      targetSessionKey: CHILD_SESSION,
      grantId: ATTACK_GRANT,
      queued: true
    })
    const attacker = await world.ensure(CALLER_SESSION, CALLER_PROVIDER_SESSION)

    const read = await world.call(attacker.url, attacker.credential, 'scry_session_read', { taskId: 'task-sibling-read' })
    expect(read).toMatchObject({ code: 'target_not_allowed' })
    expect(read.result).toBeUndefined()

    const waited = await world.call(attacker.url, attacker.credential, 'scry_session_wait', {
      taskId: 'task-sibling-read',
      timeoutMs: 50
    })
    expect(waited).toMatchObject({ code: 'target_not_allowed' })

    const stopped = await world.call(attacker.url, attacker.credential, 'scry_session_interrupt', { taskId: 'task-sibling-stop' })
    expect(stopped).toMatchObject({ code: 'target_not_allowed' })
    expect(world.requestStops).toEqual([])
    expect(world.sink.getRun('task-sibling-stop')).toMatchObject({ lifecycle: 'queued', stopState: null })
  })

  it('rejects a same-session sibling collision while the active caller run is stopping', async () => {
    const queuedParentRun = 'queued-parent-run'
    createSession(CALLER_SESSION)
    createSession(CHILD_SESSION)
    submitLocalRun(CALLER_RUN, CALLER_SESSION)
    submitLocalRun(queuedParentRun, CALLER_SESSION, { queued: true })
    setAppRunId(CALLER_RUN, queuedParentRun)
    grant(ATTACK_GRANT, CALLER_SESSION, CHILD_SESSION)
    submitTask({
      runId: 'task-sibling-read',
      parentRunId: queuedParentRun,
      parentSessionKey: CALLER_SESSION,
      parentProviderSessionKey: 'ps-queued-parent',
      targetSessionKey: CHILD_SESSION,
      grantId: ATTACK_GRANT
    })
    settleTask('task-sibling-read', 'SIBLING-SECRET')
    submitLocalRun('child-active', CHILD_SESSION)
    submitTask({
      runId: 'task-sibling-stop',
      parentRunId: queuedParentRun,
      parentSessionKey: CALLER_SESSION,
      parentProviderSessionKey: 'ps-queued-parent',
      targetSessionKey: CHILD_SESSION,
      grantId: ATTACK_GRANT,
      queued: true
    })
    const attacker = await world.ensure(CALLER_SESSION, CALLER_PROVIDER_SESSION)
    stopRun(CALLER_RUN)
    expect(world.sink.getRun(CALLER_RUN)?.stopState).toBe('requested')

    const read = await world.call(attacker.url, attacker.credential, 'scry_session_read', { taskId: 'task-sibling-read' })
    expect(read).toMatchObject({ code: 'target_not_allowed' })
    expect(read.result).toBeUndefined()

    const waited = await world.call(attacker.url, attacker.credential, 'scry_session_wait', {
      taskId: 'task-sibling-read',
      timeoutMs: 50
    })
    expect(waited).toMatchObject({ code: 'target_not_allowed' })

    const stopped = await world.call(attacker.url, attacker.credential, 'scry_session_interrupt', { taskId: 'task-sibling-stop' })
    expect(stopped).toMatchObject({ code: 'target_not_allowed' })
    expect(world.requestStops).toEqual([])
    expect(world.sink.getRun('task-sibling-stop')).toMatchObject({ lifecycle: 'queued', stopState: null })
  })

  it('rejects a stale App run id after the caller settled instead of borrowing a queued sibling on retry', async () => {
    const queuedParentRun = 'queued-parent-run'
    createSession(CALLER_SESSION)
    createSession(CHILD_SESSION)
    submitLocalRun(CALLER_RUN, CALLER_SESSION)
    submitLocalRun(queuedParentRun, CALLER_SESSION, { queued: true })
    setAppRunId(CALLER_RUN, queuedParentRun)
    grant(ATTACK_GRANT, CALLER_SESSION, CHILD_SESSION)
    submitTask({
      runId: 'task-sibling-read',
      parentRunId: queuedParentRun,
      parentSessionKey: CALLER_SESSION,
      parentProviderSessionKey: 'ps-queued-parent',
      targetSessionKey: CHILD_SESSION,
      grantId: ATTACK_GRANT
    })
    settleTask('task-sibling-read', 'SIBLING-SECRET')
    submitLocalRun('child-active', CHILD_SESSION)
    submitTask({
      runId: 'task-sibling-stop',
      parentRunId: queuedParentRun,
      parentSessionKey: CALLER_SESSION,
      parentProviderSessionKey: 'ps-queued-parent',
      targetSessionKey: CHILD_SESSION,
      grantId: ATTACK_GRANT,
      queued: true
    })
    expect(effect(CALLER_RUN, 'settled', {}, AT + 1).kind).toBe('accepted')
    const staleCaller = {
      sessionKey: CALLER_SESSION,
      providerSessionKey: CALLER_PROVIDER_SESSION,
      runId: queuedParentRun,
      hop: 0,
      grantId: ATTACK_GRANT
    }

    const assertRejected = async (): Promise<void> => {
      const read = readDelegationTask(world.sink, { caller: staleCaller, taskId: 'task-sibling-read', now: AT + 2 })
      expect(read).toMatchObject({ error: { code: 'target_not_allowed' } })
      const waited = await waitDelegationTask(world.sink, {
        caller: staleCaller,
        taskId: 'task-sibling-read',
        timeoutMs: 50,
        waitForChange: async () => { throw new Error('stale caller must not wait on the sibling task') },
        now: () => AT + 3
      })
      expect(waited).toMatchObject({ error: { code: 'target_not_allowed' } })
      const stopped = interruptDelegationTask(world.sink, {
        caller: staleCaller,
        taskId: 'task-sibling-stop',
        requestRunStop: (runId) => {
          world.requestStops.push(runId)
          return true
        },
        now: AT + 4
      })
      expect(stopped).toMatchObject({ ok: false, code: 'target_not_allowed' })
      expect(world.requestStops).toEqual([])
      expect(world.sink.getRun('task-sibling-stop')).toMatchObject({ lifecycle: 'queued', stopState: null })
    }

    await assertRejected()
    await assertRejected()
  })

  it('rejects a stale App run id after a retry moved the session to a new active run', async () => {
    const queuedParentRun = 'queued-parent-run'
    createSession(CALLER_SESSION)
    createSession(CHILD_SESSION)
    submitLocalRun(CALLER_RUN, CALLER_SESSION)
    setAppRunId(CALLER_RUN, queuedParentRun)
    expect(effect(CALLER_RUN, 'settled', {}, AT + 1).kind).toBe('accepted')
    submitLocalRun('run-retry', CALLER_SESSION)
    expect(world.sink.getSession(CALLER_SESSION)?.activeRunId).toBe('run-retry')
    submitLocalRun(queuedParentRun, CALLER_SESSION, { queued: true })
    grant(ATTACK_GRANT, CALLER_SESSION, CHILD_SESSION)
    submitTask({
      runId: 'task-sibling-read',
      parentRunId: queuedParentRun,
      parentSessionKey: CALLER_SESSION,
      parentProviderSessionKey: 'ps-queued-parent',
      targetSessionKey: CHILD_SESSION,
      grantId: ATTACK_GRANT
    })
    settleTask('task-sibling-read', 'SIBLING-SECRET')
    submitLocalRun('child-active', CHILD_SESSION)
    submitTask({
      runId: 'task-sibling-stop',
      parentRunId: queuedParentRun,
      parentSessionKey: CALLER_SESSION,
      parentProviderSessionKey: 'ps-queued-parent',
      targetSessionKey: CHILD_SESSION,
      grantId: ATTACK_GRANT,
      queued: true
    })
    const staleCaller = {
      sessionKey: CALLER_SESSION,
      providerSessionKey: CALLER_PROVIDER_SESSION,
      runId: queuedParentRun,
      hop: 0,
      grantId: ATTACK_GRANT
    }

    const read = readDelegationTask(world.sink, { caller: staleCaller, taskId: 'task-sibling-read', now: AT + 2 })
    expect(read).toMatchObject({ error: { code: 'target_not_allowed' } })
    const waited = await waitDelegationTask(world.sink, {
      caller: staleCaller,
      taskId: 'task-sibling-read',
      timeoutMs: 50,
      waitForChange: async () => { throw new Error('stale caller must not wait on the sibling task') },
      now: () => AT + 3
    })
    expect(waited).toMatchObject({ error: { code: 'target_not_allowed' } })
    const stopped = interruptDelegationTask(world.sink, {
      caller: staleCaller,
      taskId: 'task-sibling-stop',
      requestRunStop: (runId) => {
        world.requestStops.push(runId)
        return true
      },
      now: AT + 4
    })
    expect(stopped).toMatchObject({ ok: false, code: 'target_not_allowed' })
    expect(world.requestStops).toEqual([])
    expect(world.sink.getRun('task-sibling-stop')).toMatchObject({ lifecycle: 'queued', stopState: null })
  })

  it('still authorizes a direct daemon caller by its internal run id when the App id differs', async () => {
    createSession(CALLER_SESSION)
    createSession(CHILD_SESSION)
    submitLocalRun(CALLER_RUN, CALLER_SESSION)
    setAppRunId(CALLER_RUN, 'app-caller')
    grant(ATTACK_GRANT, CALLER_SESSION, CHILD_SESSION)
    submitTask({
      runId: 'task-own-read',
      parentRunId: CALLER_RUN,
      parentSessionKey: CALLER_SESSION,
      parentProviderSessionKey: CALLER_PROVIDER_SESSION,
      targetSessionKey: CHILD_SESSION,
      grantId: ATTACK_GRANT
    })
    settleTask('task-own-read', 'OWN-RESULT')
    const directCaller = {
      sessionKey: CALLER_SESSION,
      providerSessionKey: CALLER_PROVIDER_SESSION,
      runId: CALLER_RUN,
      hop: 0,
      grantId: ATTACK_GRANT
    }

    const read = readDelegationTask(world.sink, { caller: directCaller, taskId: 'task-own-read', now: AT + 1 })
    expect(read).toMatchObject({
      confirmed: true,
      task: { taskId: 'task-own-read', status: 'completed' },
      result: { text: 'OWN-RESULT' }
    })
  })
})

describe('delegation wait result after the parent stops', () => {
  it('reports next async through the MCP task wait when the parent stops while waiting', async () => {
    createSession(CALLER_SESSION)
    createSession(CHILD_SESSION)
    submitLocalRun(CALLER_RUN, CALLER_SESSION)
    setAppRunId(CALLER_RUN, 'app-caller')
    grant(ATTACK_GRANT, CALLER_SESSION, CHILD_SESSION)
    submitTask({
      runId: 'task-wait',
      parentRunId: CALLER_RUN,
      parentSessionKey: CALLER_SESSION,
      parentProviderSessionKey: CALLER_PROVIDER_SESSION,
      targetSessionKey: CHILD_SESSION,
      grantId: ATTACK_GRANT
    })
    const caller = await world.ensure(CALLER_SESSION, CALLER_PROVIDER_SESSION)
    world.setWaitHook(() => stopRun(CALLER_RUN))

    const waited = await world.call(caller.url, caller.credential, 'scry_session_wait', {
      taskId: 'task-wait',
      timeoutMs: 1_000
    })
    expect(waited).toMatchObject({
      aborted: true,
      reason: 'parent_stopped',
      timedOut: false,
      next: 'async',
      task: { taskId: 'task-wait', status: 'waiting' }
    })
    expect(world.sink.getRun('task-wait')?.lifecycle).toBe('dispatched')
  })

  it('reports next async when an explicit mode wait is invalidated by parent stop', async () => {
    createSession(CALLER_SESSION)
    createSession(CHILD_SESSION)
    submitLocalRun(CALLER_RUN, CALLER_SESSION)
    setAppRunId(CALLER_RUN, 'app-caller')
    grant(ATTACK_GRANT, CALLER_SESSION, CHILD_SESSION)
    submitTask({
      runId: 'task-wait',
      parentRunId: CALLER_RUN,
      parentSessionKey: CALLER_SESSION,
      parentProviderSessionKey: CALLER_PROVIDER_SESSION,
      targetSessionKey: CHILD_SESSION,
      grantId: ATTACK_GRANT
    })
    const registry = createSessionCredentialRegistry()
    const { credential } = registry.issue({
      sessionKey: CALLER_SESSION,
      providerSessionKey: CALLER_PROVIDER_SESSION,
      providerId: 'claude',
      groups: ['session']
    })
    const resolution = resolveAgentCaller({ credential, registry, view: world.sink.readView() })
    expect(resolution.ok).toBe(true)
    if (!resolution.ok) return

    const waited = await awaitDelegation(world.sink, {
      caller: resolution.caller,
      taskId: 'task-wait',
      timeoutMs: 1_000,
      waitForChange: async () => { stopRun(CALLER_RUN) },
      now: () => AT + 10
    })
    expect(waited).toMatchObject({ aborted: true, timedOut: false, next: 'async' })
    expect(world.sink.getRun('task-wait')?.lifecycle).toBe('dispatched')
  })
})
