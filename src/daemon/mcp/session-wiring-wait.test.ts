import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { openOrchestrationDatabase, type OrchestrationDbHandle } from '../../host-runtime/orchestration/db'
import type { SessionMessageResult } from '../../shared/session-messaging'
import { startMcpBaseServer, type McpBaseServer } from './base-server'
import { createSessionCredentialRegistry } from './session-credential-registry'
import { createSessionWiring } from './session-wiring'
import type { SessionInterruptReply, SessionMessageCommands } from './groups/session-ports'

let dir = ''
let handle: OrchestrationDbHandle
let server: McpBaseServer
let credential = ''
const waits: number[] = []
const interrupts: Array<Record<string, unknown>> = []

const commands: SessionMessageCommands = {
  send: async (): Promise<SessionMessageResult> => ({ status: 'rejected', code: 'target_not_allowed', message: 'no grant' }),
  interrupt: async (input): Promise<SessionInterruptReply> => {
    interrupts.push(input as unknown as Record<string, unknown>)
    return { status: 'accepted', result: { runId: input.runId ?? 'run-a', status: 'interrupt_requested', seq: 9 } }
  }
}

function bump(seq: number): void {
  handle.db.prepare('UPDATE orch_p_session SET rev_seq = ? WHERE session_key = ?').run(seq, 'sess-a')
}

async function callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await fetch(server.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  })
  const body = (await response.json()) as { result?: { content?: { text: string }[] } }
  return JSON.parse(body.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'scry-session-wait-'))
  handle = openOrchestrationDatabase({ userDataDir: dir, isNetworkFilesystem: () => false })
  handle.db
    .prepare(
      `INSERT INTO orch_p_session
         (session_key, provider, profile, cwd, title, ts, last_run_id, last_run_outcome,
          active_run_id, pending_questions, rev_seq, root_session_key)
       VALUES ('sess-a', 'codex', NULL, '/work', 'wait session', 10, NULL, NULL, 'run-a', 0, 1, NULL)`
    )
    .run()
  const registry = createSessionCredentialRegistry()
  const wiring = createSessionWiring({
    registry,
    attribute: () => ({ runId: 'run-a', hop: 0, grantId: 'grant-1' }),
    db: handle.db,
    commit: {
      commitSeq: () => 1,
      // The push edge: the first wait bumps the session's version, later ones just yield.
      waitForWake: async () => {
        waits.push(Date.now())
        if (waits.length === 1) bump(2)
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    },
    commands,
    orchestration: () => ({ available: true })
  })
  credential = registry.issue({
    sessionKey: 'sess-a',
    providerSessionKey: 'ps-a',
    providerId: 'codex',
    groups: ['session', 'capabilities']
  }).credential
  server = await startMcpBaseServer({ credentials: registry, groups: wiring.groups, resolveCaller: wiring.resolveCaller })
})

afterAll(async () => {
  await server.close()
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('wait and interrupt through the real endpoint', () => {
  it('returns as soon as the subscription edge moves the session version', async () => {
    const payload = await callTool('scry_session_wait', { sessionKey: 'sess-a', timeoutMs: 500 })
    expect(payload.timedOut).toBe(false)
    expect(payload.next).toBe('end_turn')
    expect(payload.seq).toBe(2)
    expect(vi.isMockFunction(payload)).toBe(false)
  })

  it('answers call_again on a quiet session and waits on the edge instead of scanning', async () => {
    const before = waits.length
    const payload = await callTool('scry_session_wait', { sessionKey: 'sess-a', sinceSeq: 2, timeoutMs: 200 })
    expect(payload.timedOut).toBe(true)
    expect(payload.next).toBe('call_again')
    // A timer scan would call the edge many times; the edge is consulted once per wake.
    expect(waits.length - before).toBeLessThanOrEqual(15)
    expect(waits.length - before).toBeGreaterThan(0)
  })

  it('answers call_again when the version moved but the asked condition never met', async () => {
    // sess-a still has an active run, so `session_idle` cannot be observed. A version bump is not
    // the condition the caller asked for; a timeout there must not end the caller's turn.
    const payload = await callTool('scry_session_wait', {
      sessionKey: 'sess-a',
      sinceSeq: 1,
      until: 'session_idle',
      timeoutMs: 200
    })
    expect(payload.timedOut).toBe(true)
    expect(payload.next).toBe('call_again')
  })

  it('reports a missing session instead of waiting for one that does not exist', async () => {
    const payload = await callTool('scry_session_wait', { sessionKey: 'missing', timeoutMs: 50 })
    expect(payload.code).toBe('session_not_found')
  })

  it('passes the interrupt to A and reports its answer verbatim', async () => {
    const payload = await callTool('scry_session_interrupt', { sessionKey: 'sess-a', runId: 'run-a', reason: 'stop it' })
    expect(interrupts).toHaveLength(1)
    expect(interrupts[0]?.sessionKey).toBe('sess-a')
    expect((interrupts[0]?.caller as { runId: string }).runId).toBe('run-a')
    // The tool reports A's own outcome, not an envelope of its own making.
    expect(payload.status).toBe('interrupt_requested')
    expect(payload.runId).toBe('run-a')
  })
})
