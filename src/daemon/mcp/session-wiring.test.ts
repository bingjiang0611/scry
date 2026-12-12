import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openOrchestrationDatabase, type OrchestrationDbHandle } from '../../host-runtime/orchestration/db'
import type { SessionMessageRequest, SessionMessageResult } from '../../shared/session-messaging'
import { startMcpBaseServer, type McpBaseServer } from './base-server'
import { createSessionCredentialRegistry } from './session-credential-registry'
import { createSessionWiring, type SessionWiring } from './session-wiring'
import type { SessionInterruptReply, SessionMessageCommands } from './groups/session-ports'

const commands: SessionMessageCommands = {
  send: async (input: { caller: unknown; request: SessionMessageRequest }): Promise<SessionMessageResult> => ({
    status: 'rejected',
    code: 'target_not_allowed',
    message: `no grant for ${input.request.targetSessionKey}`
  }),
  interrupt: async (): Promise<SessionInterruptReply> => ({
    status: 'accepted',
    result: { runId: 'run-b', status: 'interrupt_requested', seq: 1 }
  })
}

let dir = ''
let handle: OrchestrationDbHandle
let server: McpBaseServer
let wiring: SessionWiring
let credential = ''

async function rpc(
  bearer: string,
  method: string,
  params: Record<string, unknown> = {}
): Promise<{ result?: Record<string, unknown>; status: number }> {
  const response = await fetch(server.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  })
  if (!response.ok) return { status: response.status }
  const body = (await response.json()) as { result?: Record<string, unknown> }
  return { status: response.status, result: body.result }
}

function payload(result: Record<string, unknown> | undefined): Record<string, unknown> {
  const content = (result?.content ?? []) as { text: string }[]
  return JSON.parse(content[0]!.text) as Record<string, unknown>
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'scry-session-wiring-'))
  handle = openOrchestrationDatabase({ userDataDir: dir, isNetworkFilesystem: () => false })
  handle.db
    .prepare(
      `INSERT INTO orch_p_session
         (session_key, provider, profile, cwd, title, ts, last_run_id, last_run_outcome,
          active_run_id, pending_questions, rev_seq, root_session_key)
       VALUES ('sess-a', 'codex', NULL, '/work', 'wiring session', 10, NULL, NULL, 'run-a', 0, 1, NULL)`
    )
    .run()
  const registry = createSessionCredentialRegistry()
  wiring = createSessionWiring({
    registry,
    attribute: () => ({ runId: 'run-a', hop: 0, grantId: 'grant-1' }),
    db: handle.db,
    commit: { commitSeq: () => 1, waitForWake: async () => {} },
    commands,
    orchestration: () => ({ available: true })
  })
  const issued = registry.issue({
    sessionKey: 'sess-a',
    providerSessionKey: 'ps-a',
    providerId: 'codex',
    groups: ['session', 'capabilities']
  })
  credential = issued.credential
  server = await startMcpBaseServer({ credentials: registry, groups: wiring.groups, resolveCaller: wiring.resolveCaller })
})

afterAll(async () => {
  await server.close()
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('session wiring', () => {
  it('serves the session group and the capabilities group through one real credential', async () => {
    const listed = await rpc(credential, 'tools/list')
    const names = ((listed.result?.tools ?? []) as { name: string }[]).map((tool) => tool.name)
    expect(names).toContain('scry_session_list')
    expect(names).toContain('scry_capabilities')
  })

  it('resolves the credential to the run A attributes instead of trusting the request', async () => {
    const called = await rpc(credential, 'tools/call', { name: 'scry_session_list', arguments: { limit: 10 } })
    const body = payload(called.result)
    expect((body.sessions as { sessionKey: string }[]).map((row) => row.sessionKey)).toEqual(['sess-a'])
  })

  it('reports capabilities for the granted groups only', async () => {
    const called = await rpc(credential, 'tools/call', { name: 'scry_capabilities', arguments: {} })
    const body = payload(called.result)
    expect((body.groups as { id: string }[]).map((group) => group.id).sort()).toEqual(['capabilities', 'session'])
  })

  it('refuses a credential the registry does not know', async () => {
    const denied = await rpc('not-a-credential', 'tools/list')
    expect(denied.status).toBe(401)
  })

  it('refuses a known credential whose caller run A cannot attribute', async () => {
    const registry = createSessionCredentialRegistry()
    const orphan = createSessionWiring({
      registry,
      attribute: () => undefined,
      db: handle.db,
      commit: { commitSeq: () => 1, waitForWake: async () => {} },
      commands,
      orchestration: () => ({ available: true })
    })
    const { credential: unknownRun } = registry.issue({
      sessionKey: 'sess-a',
      providerSessionKey: 'ps-orphan',
      providerId: 'codex',
      groups: ['session']
    })
    const resolution = orphan.resolveCaller({ credential: unknownRun, credentialHash: 'x' })
    expect(resolution).toEqual({ ok: false, code: 'no_active_run' })
  })
})
