import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { openOrchestrationDatabase, type OrchestrationDbHandle } from '../../../host-runtime/orchestration/db'
import type { SessionMessageRequest, SessionMessageResult } from '../../../shared/session-messaging'
import { startMcpBaseServer, type McpBaseServer } from '../base-server'
import { createSessionCredentialRegistry, type SessionCredentialRegistry } from '../session-credential-registry'
import { createToolGroupRegistry, type AgentCallerIdentity, type ToolGroupRegistry } from '../tool-group'
import { createCapabilitiesToolGroup } from './capabilities'
import { createSessionToolGroup, type SessionInterruptReply, type SessionMessageCommands } from './session'
import { createSessionToolSource } from './session-source'

const CALLER: AgentCallerIdentity = {
  sessionKey: 'sess-a',
  providerSessionKey: 'ps-a',
  providerId: 'codex',
  runId: 'run-a',
  hop: 0,
  grantId: 'grant-1'
}

let dir = ''
let handle: OrchestrationDbHandle
const servers: McpBaseServer[] = []

function session(sessionKey: string, ts: number, revSeq: number, options: { activeRunId?: string } = {}): void {
  handle.db
    .prepare(
      `INSERT INTO orch_p_session
         (session_key, provider, profile, cwd, title, ts, last_run_id, last_run_outcome,
          active_run_id, pending_questions, rev_seq, root_session_key)
       VALUES (?, 'codex', NULL, '/work', ?, ?, NULL, NULL, ?, 0, ?, NULL)`
    )
    .run(sessionKey, sessionKey, ts, options.activeRunId ?? null, revSeq)
}

function run(runId: string, sessionKey: string, revSeq: number, lifecycle: string, preview: string): void {
  handle.db
    .prepare(
      `INSERT INTO orch_p_run
         (run_id, session_key, owner_actor, scope, origin, provider, profile, cwd, prompt_preview, lifecycle, intent_seq, rev_seq)
       VALUES (?, ?, 'agent:session', 'local', 'agent', 'codex', NULL, '/work', ?, ?, 1, ?)`
    )
    .run(runId, sessionKey, preview, lifecycle, revSeq)
}

function turn(sessionKey: string, ordinal: number, runId: string, revSeq: number, preview: string): void {
  handle.db
    .prepare(
      `INSERT INTO orch_p_turn
         (session_key, ordinal, run_id, ordinal_origin, user_text_preview, delivery, rev_seq, author)
       VALUES (?, ?, ?, 'native', ?, 'accepted', ?, 'agent')`
    )
    .run(sessionKey, ordinal, runId, preview, revSeq)
}

async function entry(options: {
  granted?: readonly string[]
  commitSeq?: () => number
  waitForWake?: (timeoutMs: number) => Promise<void>
  commands?: SessionMessageCommands
}): Promise<{ server: McpBaseServer; credential: string; registry: SessionCredentialRegistry; groups: ToolGroupRegistry }> {
  const source = createSessionToolSource({
    db: handle.db,
    commit: {
      commitSeq: options.commitSeq ?? (() => 2),
      waitForWake: options.waitForWake ?? (async () => {})
    }
  })
  const commands =
    options.commands ??
    ({
      send: vi.fn(async (): Promise<SessionMessageResult> => ({
        status: 'accepted',
        runId: 'run-b',
        messageId: 'm1',
        delivery: 'queued',
        hop: 1,
        grantId: 'grant-1',
        seq: 3
      })),
      interrupt: vi.fn(async (): Promise<SessionInterruptReply> => ({
        status: 'accepted',
        result: { runId: 'run-b', status: 'interrupt_requested', seq: 4 }
      }))
    } satisfies SessionMessageCommands)
  const registry = createSessionCredentialRegistry()
  const groups = createToolGroupRegistry()
  groups.register(createSessionToolGroup({ source, commands }))
  groups.register(createCapabilitiesToolGroup({ orchestration: () => ({ available: true }) }))
  const granted = (options.granted ?? ['session', 'capabilities']) as readonly `history.read`[] | readonly string[]
  const { credential } = registry.issue({
    sessionKey: CALLER.sessionKey,
    providerSessionKey: CALLER.providerSessionKey,
    providerId: CALLER.providerId,
    groups: granted as never
  })
  const server = await startMcpBaseServer({
    credentials: registry,
    groups,
    resolveCaller: () => ({ ok: true, caller: CALLER, groups: granted as never })
  })
  servers.push(server)
  return { server, credential, registry, groups }
}

async function rpc(
  server: McpBaseServer,
  credential: string,
  method: string,
  params: Record<string, unknown> = {}
): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> {
  const response = await fetch(server.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  })
  if (response.status === 401 || response.status === 403) return { error: { code: response.status, message: 'denied' } }
  return (await response.json()) as { result?: Record<string, unknown>; error?: { code: number; message: string } }
}

function payload(response: { result?: Record<string, unknown> }): Record<string, unknown> {
  const content = (response.result?.content ?? []) as { text: string }[]
  return JSON.parse(content[0]!.text) as Record<string, unknown>
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'scry-session-entry-'))
  handle = openOrchestrationDatabase({ userDataDir: dir, isNetworkFilesystem: () => false })
  session('sess-a', 10, 1)
  session('sess-b', 20, 2, { activeRunId: 'run-b' })
  run('run-b', 'sess-b', 2, 'dispatched', 'fix the login flow')
  turn('sess-b', 1, 'run-b', 2, 'fix the login flow')
})

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.close()
})

afterAll(() => {
  try {
    handle.close({ skipCheckpoint: true })
  } catch {
    // already closed
  }
  rmSync(dir, { recursive: true, force: true })
})

describe('session tools through the daemon base server', () => {
  it('serves session tools and capabilities, and refuses a wrong credential', async () => {
    const { server, credential } = await entry({})
    const denied = await rpc(server, 'wrong-credential', 'initialize')
    expect(denied.error?.code).toBe(401)

    const init = await rpc(server, credential, 'initialize')
    expect(init.result?.serverInfo).toMatchObject({ name: 'scry_mcp' })

    const listed = await rpc(server, credential, 'tools/list')
    const tools = listed.result?.tools as { name: string; _meta: { group: string } }[]
    expect(tools.map((tool) => tool.name)).toEqual([
      'scry_session_list',
      'scry_session_read',
      'scry_session_send',
      'scry_session_delegate',
      'scry_session_wait',
      'scry_session_interrupt',
      'scry_capabilities'
    ])
    expect(tools[0]?._meta.group).toBe('session')

    const list = await rpc(server, credential, 'tools/call', { name: 'scry_session_list', arguments: { scope: 'all' } })
    expect(payload(list).total).toBe(2)

    const read = await rpc(server, credential, 'tools/call', { name: 'scry_session_read', arguments: { sessionKey: 'sess-b' } })
    expect((payload(read).items as { text: string }[])[0]).toMatchObject({ text: 'fix the login flow' })

    const clamped = await rpc(server, credential, 'tools/call', {
      name: 'scry_session_read',
      arguments: { sessionKey: 'sess-b', limit: 51 }
    })
    expect(clamped.result?.isError).toBe(true)
    expect(payload(clamped).code).toBe('invalid_request')

    const missing = await rpc(server, credential, 'tools/call', { name: 'scry_session_read', arguments: { sessionKey: 'nope' } })
    expect(payload(missing).code).toBe('session_not_found')

    const capabilities = await rpc(server, credential, 'tools/call', { name: 'scry_capabilities', arguments: {} })
    expect(payload(capabilities).provider).toBe('codex')
    expect(payload(capabilities).sessionMessagingLimits).toMatchObject({ maxHop: 3, queuedPerTarget: 3 })

    const unknown = await rpc(server, credential, 'tools/call', { name: 'scry_session_nope', arguments: {} })
    expect(unknown.error !== undefined || unknown.result?.isError === true).toBe(true)
  })

  it('does not advertise read or wait as read-only because task selectors consume results and notices', async () => {
    const { server, credential } = await entry({})
    const listed = await rpc(server, credential, 'tools/list')
    const tools = listed.result?.tools as { name: string; annotations?: { readOnlyHint?: boolean } }[]
    const readOnlyHint = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint]))
    expect(readOnlyHint).toMatchObject({
      scry_session_list: true,
      scry_session_read: false,
      scry_session_wait: false,
      scry_session_interrupt: false
    })
  })

  it('documents and enforces that a task interrupt compatibility reason is validated but dropped', async () => {
    const core = {
      send: vi.fn(async (): Promise<SessionMessageResult> => ({
        status: 'accepted',
        runId: 'run-b',
        messageId: 'm1',
        delivery: 'queued',
        hop: 1,
        grantId: 'grant-1',
        seq: 3
      })),
      interrupt: vi.fn(async (): Promise<SessionInterruptReply> => ({
        status: 'accepted',
        result: { runId: 'run-b', status: 'interrupt_requested', seq: 4 }
      }))
    } satisfies SessionMessageCommands
    const { server, credential } = await entry({ commands: core })
    const listed = await rpc(server, credential, 'tools/list')
    const tools = listed.result?.tools as { name: string; description?: string }[]
    const interruptTool = tools.find((tool) => tool.name === 'scry_session_interrupt')
    expect(interruptTool?.description).toContain('`reason` is recorded only for `sessionKey` interrupts')
    expect(interruptTool?.description).toContain(
      '`reason` with `taskId` is schema-validated only and is never recorded, hashed, or forwarded'
    )

    const token = 'caller secret compatibility text'
    const accepted = await rpc(server, credential, 'tools/call', {
      name: 'scry_session_interrupt',
      arguments: { taskId: 'task-1', reason: token }
    })
    expect(accepted.result?.isError).toBeUndefined()
    expect(payload(accepted)).toMatchObject({ runId: 'run-b', status: 'interrupt_requested' })
    expect(core.interrupt).toHaveBeenCalledWith({ caller: CALLER, taskId: 'task-1', scope: 'run' })
    expect(JSON.stringify(accepted)).not.toContain(token)

    core.interrupt.mockClear()
    const longToken = 'x'.repeat(501)
    const rejected = await rpc(server, credential, 'tools/call', {
      name: 'scry_session_interrupt',
      arguments: { taskId: 'task-1', reason: longToken }
    })
    expect(rejected.result?.isError).toBe(true)
    expect(payload(rejected).code).toBe('invalid_request')
    expect(core.interrupt).not.toHaveBeenCalled()
    expect(JSON.stringify(rejected)).not.toContain(longToken)
  })

  it('hands send and interrupt to the orchestration core with the resolved identity', async () => {
    const core = {
      send: vi.fn(async (): Promise<SessionMessageResult> => ({
        status: 'accepted',
        runId: 'run-b',
        messageId: 'm1',
        delivery: 'queued',
        hop: 1,
        grantId: 'grant-1',
        seq: 3
      })),
      interrupt: vi.fn(async (): Promise<SessionInterruptReply> => ({
        status: 'accepted',
        result: { runId: 'run-b', status: 'interrupt_requested', seq: 4 }
      }))
    } satisfies SessionMessageCommands
    const { server, credential } = await entry({ commands: core })

    const sent = await rpc(server, credential, 'tools/call', {
      name: 'scry_session_send',
      arguments: { sessionKey: 'sess-b', message: 'please continue', clientRequestId: 'req-1' }
    })
    const request: SessionMessageRequest = {
      targetSessionKey: 'sess-b',
      message: 'please continue',
      clientRequestId: 'req-1'
    }
    expect(core.send).toHaveBeenCalledWith({ caller: CALLER, request })
    expect(payload(sent)).toMatchObject({ status: 'accepted', delivery: 'queued' })

    const interrupted = await rpc(server, credential, 'tools/call', {
      name: 'scry_session_interrupt',
      arguments: { sessionKey: 'sess-b', scope: 'session' }
    })
    expect(core.interrupt).toHaveBeenCalledWith({ caller: CALLER, sessionKey: 'sess-b', scope: 'session' })
    expect(payload(interrupted)).toMatchObject({ status: 'interrupt_requested' })
  })

  it('allows repeated list, read and wait in the same run', async () => {
    const { server, credential } = await entry({})
    for (let i = 0; i < 8; i++) {
      const list = await rpc(server, credential, 'tools/call', { name: 'scry_session_list', arguments: { scope: 'all' } })
      expect(list.error).toBeUndefined()
      expect(payload(list)).toMatchObject({ total: 2 })
      const read = await rpc(server, credential, 'tools/call', { name: 'scry_session_read', arguments: { sessionKey: 'sess-b' } })
      expect(read.error).toBeUndefined()
      expect(payload(read).items).toHaveLength(1)
      const wait = await rpc(server, credential, 'tools/call', {
        name: 'scry_session_wait', arguments: { sessionKey: 'sess-b', sinceSeq: 0 }
      })
      expect(wait.error).toBeUndefined()
      expect(payload(wait)).toMatchObject({ timedOut: false })
    }
  })

  it('returns wait when the subscription pushes a change instead of scanning on a timer', async () => {
    let seq = 2
    const hub: { wake?: () => void } = {}
    const { server, credential } = await entry({
      commitSeq: () => seq,
      waitForWake: (timeoutMs: number) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, timeoutMs)
          hub.wake = () => {
            clearTimeout(timer)
            resolve()
          }
        })
    })

    const pending = rpc(server, credential, 'tools/call', {
      name: 'scry_session_wait',
      arguments: { sessionKey: 'sess-b', sinceSeq: 2, timeoutMs: 5000 }
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    seq = 7
    handle.db.prepare("UPDATE orch_p_run SET lifecycle = 'settled', rev_seq = 7 WHERE run_id = 'run-b'").run()
    handle.db.prepare("UPDATE orch_p_session SET rev_seq = 7, active_run_id = NULL WHERE session_key = 'sess-b'").run()
    hub.wake?.()
    expect(payload(await pending)).toMatchObject({ timedOut: false, next: 'end_turn', seq: 7 })
  })

  it('does not serve a group the credential was not granted', async () => {
    const { server, credential } = await entry({ granted: ['session'] })
    const listed = await rpc(server, credential, 'tools/list')
    const names = (listed.result?.tools as { name: string }[]).map((tool) => tool.name)
    expect(names).toContain('scry_session_list')
    expect(names).not.toContain('scry_capabilities')
  })
})
