import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { openOrchestrationDatabase, type OrchestrationDbHandle } from '../../../host-runtime/orchestration/db'
import type { AgentCallerIdentity, SessionMessageRequest, SessionMessageResult } from '../../../shared/session-messaging'
import { startContractBaseServer, type ContractBaseServer } from '../__fixtures__/contract-base-server'
import { registerToolGroup, unregisterToolGroup } from '../tool-group'
import { createCapabilitiesToolGroup } from './capabilities'
import { createSessionToolGroup, type SessionInterruptReply, type SessionMessageCommands } from './session'
import { createSessionToolSource } from './session-source'

const CALLER: AgentCallerIdentity = {
  sessionKey: 'sess-a',
  providerSessionKey: 'ps-a',
  runId: 'run-a',
  hop: 0,
  grantId: 'grant-1'
}
const CREDENTIAL = 'test-credential-0123456789'

let dir = ''
let handle: OrchestrationDbHandle

function session(sessionKey: string, ts: number, revSeq: number, options: { activeRunId?: string; title?: string } = {}): void {
  handle.db
    .prepare(
      `INSERT INTO orch_p_session
         (session_key, provider, profile, cwd, title, ts, last_run_id, last_run_outcome,
          active_run_id, pending_questions, rev_seq, root_session_key)
       VALUES (?, 'codex', NULL, '/work', ?, ?, NULL, NULL, ?, 0, ?, NULL)`
    )
    .run(sessionKey, options.title ?? sessionKey, ts, options.activeRunId ?? null, revSeq)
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

async function rpc(
  server: ContractBaseServer,
  method: string,
  params: Record<string, unknown> = {},
  credential = CREDENTIAL
): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> {
  const response = await fetch(server.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  })
  if (response.status === 401 || response.status === 403) return { error: { code: response.status, message: 'denied' } }
  return (await response.json()) as { result?: Record<string, unknown>; error?: { code: number; message: string } }
}

function toolPayload(response: { result?: Record<string, unknown> }): Record<string, unknown> {
  const content = (response.result?.content ?? []) as { text: string }[]
  return JSON.parse(content[0]!.text) as Record<string, unknown>
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'scry-session-entry-'))
  handle = openOrchestrationDatabase({ userDataDir: dir, isNetworkFilesystem: () => false })
  session('sess-a', 10, 1, { title: 'A' })
  session('sess-b', 20, 2, { title: 'B', activeRunId: 'run-b' })
  run('run-b', 'sess-b', 2, 'dispatched', 'fix the login flow')
  turn('sess-b', 1, 'run-b', 2, 'fix the login flow')
})

afterAll(() => {
  try {
    handle.close({ skipCheckpoint: true })
  } catch {
    // already closed
  }
  rmSync(dir, { recursive: true, force: true })
})

describe('session tools through the daemon base contract', () => {
  it('lists the five session tools and capabilities, and refuses a wrong credential', async () => {
    let seq = 2
    const commands = {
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
    const source = createSessionToolSource({
      db: handle.db,
      commit: { commitSeq: () => seq, waitForWake: async () => {} }
    })
    registerToolGroup(createSessionToolGroup({ source, commands }))
    registerToolGroup(createCapabilitiesToolGroup({ orchestration: () => ({ available: true }) }))
    const server = await startContractBaseServer({
      groups: [],
      granted: ['session', 'capabilities'],
      caller: CALLER,
      providerId: 'codex',
      credential: CREDENTIAL,
      commitSeq: () => seq
    })
    try {
      const denied = await rpc(server, 'initialize', {}, 'wrong')
      expect(denied.error?.code).toBe(401)
      const init = await rpc(server, 'initialize')
      expect(init.result?.serverInfo).toMatchObject({ name: 'scry_mcp' })
      const listed = await rpc(server, 'tools/list')
      const names = (listed.result?.tools as { name: string }[]).map((tool) => tool.name)
      expect(names).toEqual([
        'scry_session_list',
        'scry_session_read',
        'scry_session_send',
        'scry_session_wait',
        'scry_session_interrupt',
        'scry_capabilities'
      ])

      const list = await rpc(server, 'tools/call', { name: 'scry_session_list', arguments: { scope: 'all' } })
      expect(toolPayload(list).total).toBe(2)

      const read = await rpc(server, 'tools/call', { name: 'scry_session_read', arguments: { sessionKey: 'sess-b' } })
      const readItems = toolPayload(read).items as { text: string; ordinal: number }[]
      expect(readItems[0]).toMatchObject({ text: 'fix the login flow', ordinal: 1 })

      const clamped = await rpc(server, 'tools/call', {
        name: 'scry_session_read',
        arguments: { sessionKey: 'sess-b', limit: 51 }
      })
      expect(clamped.result?.isError).toBe(true)
      expect(toolPayload(clamped).code).toBe('invalid_request')

      const missing = await rpc(server, 'tools/call', {
        name: 'scry_session_read',
        arguments: { sessionKey: 'nope' }
      })
      expect(toolPayload(missing).code).toBe('session_not_found')

      const send = await rpc(server, 'tools/call', {
        name: 'scry_session_send',
        arguments: { sessionKey: 'sess-b', message: 'please continue', clientRequestId: 'req-1' }
      })
      const request: SessionMessageRequest = {
        targetSessionKey: 'sess-b',
        message: 'please continue',
        clientRequestId: 'req-1'
      }
      expect(commands.send).toHaveBeenCalledWith({ caller: CALLER, request })
      expect(toolPayload(send)).toMatchObject({ status: 'accepted', delivery: 'queued' })

      const interrupt = await rpc(server, 'tools/call', {
        name: 'scry_session_interrupt',
        arguments: { sessionKey: 'sess-b', scope: 'session' }
      })
      expect(commands.interrupt).toHaveBeenCalledWith({ caller: CALLER, sessionKey: 'sess-b', scope: 'session' })
      expect(toolPayload(interrupt)).toMatchObject({ status: 'interrupt_requested' })

      const capabilities = await rpc(server, 'tools/call', { name: 'scry_capabilities', arguments: {} })
      const capabilityBody = toolPayload(capabilities)
      expect(capabilityBody.provider).toBe('codex')
      expect((capabilityBody.groups as { id: string }[]).map((group) => group.id)).toEqual(
        expect.arrayContaining(['session', 'capabilities'])
      )
      expect(capabilityBody.sessionMessagingLimits).toMatchObject({ maxHop: 3, queuedPerTarget: 3 })

      const unknown = await rpc(server, 'tools/call', { name: 'scry_session_nope', arguments: {} })
      expect(unknown.error?.message).toBe('unknown tool')
    } finally {
      await server.close()
    }
  })

  it('returns when the subscription pushes a change instead of scanning on a timer', async () => {
    let seq = 2
    const hub: { wake?: () => void } = {}
    const source = createSessionToolSource({
      db: handle.db,
      commit: {
        commitSeq: () => seq,
        waitForWake: (timeoutMs: number) =>
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, timeoutMs)
            hub.wake = () => {
              clearTimeout(timer)
              resolve()
            }
          })
      }
    })
    const commands = {
      send: vi.fn(async (): Promise<SessionMessageResult> => ({
        status: 'rejected',
        code: 'invalid_request',
        message: 'not used here'
      })),
      interrupt: vi.fn(async (): Promise<SessionInterruptReply> => ({
        status: 'accepted',
        result: { runId: null, status: 'no_active_run', seq: 0 }
      }))
    }
    registerToolGroup(createSessionToolGroup({ source, commands }))
    const server = await startContractBaseServer({
      groups: [],
      granted: ['session'],
      caller: CALLER,
      providerId: 'codex',
      credential: CREDENTIAL,
      commitSeq: () => seq
    })
    try {
      // An ungranted group is not listed, so the base filters by the credential's groups.
      const listed = await rpc(server, 'tools/list')
      expect((listed.result?.tools as { name: string }[]).map((tool) => tool.name)).not.toContain('scry_capabilities')

      const pending = rpc(server, 'tools/call', {
        name: 'scry_session_wait',
        arguments: { sessionKey: 'sess-b', sinceSeq: 2, timeoutMs: 5000 }
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      // The change lands in the database and on the subscription: wait returns on that edge.
      seq = 7
      handle.db.prepare("UPDATE orch_p_run SET lifecycle = 'settled', rev_seq = 7 WHERE run_id = 'run-b'").run()
      handle.db.prepare("UPDATE orch_p_session SET rev_seq = 7, active_run_id = NULL WHERE session_key = 'sess-b'").run()
      hub.wake?.()
      const settled = await pending
      expect(toolPayload(settled)).toMatchObject({ timedOut: false, next: 'end_turn', seq: 7 })
    } finally {
      await server.close()
      unregisterToolGroup('session')
    }
  })
})
