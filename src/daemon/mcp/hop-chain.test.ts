import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { canonicalJson, sha256Hex } from '../../host-runtime/orchestration/canonical-json'
import { EventSink } from '../../host-runtime/orchestration/event-sink'
import { SESSION_MESSAGING_LIMITS } from '../../shared/session-messaging-limits'
import { startMcpBaseServer, type McpBaseServer } from './base-server'
import { createSessionCredentialRegistry } from './session-credential-registry'
import { createSessionWiring } from './session-wiring'
import { sendSessionMessage } from '../session-messaging'
import type { SessionInterruptReply, SessionMessageCommands } from './groups/session-ports'
import type { NativeSessionIdentity } from '../../host-runtime/orchestration/native-session-lookup'

/**
 * The hop ceiling is only real if the chain survives the projection. Two agents forward to each
 * other through the real endpoint; the fourth forward would be hop 4, which the limit forbids.
 * Before the projection carried `hop`, every attribution read 0 and the ping-pong never stopped.
 */

const PEER = `peer:${'b'.repeat(64)}`
const AT = 1_700_000_000_000
const SESSIONS = { a: 'sess-a', b: 'sess-b' } as const

let dir = ''
let sink: EventSink
let server: McpBaseServer
let view: ReturnType<EventSink['readView']>
const credentials = createSessionCredentialRegistry({})

function exec(type: string, commandId: string, payload: Record<string, unknown>): void {
  const result = sink.execute({
    type,
    commandId,
    actor: PEER,
    scope: 'local',
    at: AT,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
  expect(result.kind, `${type} ${commandId}: ${result.kind === 'rejected' ? result.reason : ''}`).toBe('accepted')
}

async function rpc(bearer: string, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await fetch(server.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  })
  expect(response.status).toBe(200)
  const body = (await response.json()) as { result?: Record<string, unknown> }
  const content = (body.result?.content ?? []) as { text: string }[]
  return JSON.parse(content[0]!.text) as Record<string, unknown>
}

function commands(): SessionMessageCommands {
  return {
    send: (input) =>
      sendSessionMessage(input, {
        sink,
        now: () => AT,
        newRunId: () => `run-${Math.random().toString(36).slice(2, 8)}`,
        callerPermissionMode: () => 'default',
        targetPermissionMode: () => 'default',
        steer: async () => ({ kind: 'unsupported' }) as never,
        steerSupported: () => false,
        stop: () => true
      }),
    interrupt: async (): Promise<SessionInterruptReply> => ({
      status: 'accepted',
      result: { runId: 'run-any', status: 'interrupt_requested', seq: 1 }
    })
  }
}

function credFor(sessionKey: string, providerSessionKey: string): string {
  const issued = credentials.issue({
    sessionKey,
    providerSessionKey,
    providerId: 'codex',
    identity: { sessionId: providerSessionKey, provider: 'codex', profile: null, cwd: '/w' } as NativeSessionIdentity,
    groups: ['session', 'history', 'capabilities']
  } as never)
  return typeof issued === 'string' ? issued : issued.credential
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'scry-hop-chain-'))
  sink = EventSink.open({ userDataDir: dir, authorizedActors: [PEER] })
  exec('session.create', 'sess-a', { sessionKey: SESSIONS.a, provider: 'codex', profile: null, cwd: '/w' })
  exec('session.create', 'sess-b', { sessionKey: SESSIONS.b, provider: 'codex', profile: null, cwd: '/w' })
  exec('session_message.grant', 'g-ab', { callerSessionKey: SESSIONS.a, targetSessionKey: SESSIONS.b })
  exec('session_message.grant', 'g-ba', { callerSessionKey: SESSIONS.b, targetSessionKey: SESSIONS.a })
  // Both sessions start from a user run, hop 0: this is the ordinary case the real machine hits.
  exec('run.submit', 'submit-a', {
    runId: 'run-a0',
    sessionKey: SESSIONS.a,
    provider: 'codex',
    profile: null,
    cwd: '/w',
    claimMode: 'immediate',
    promptPreview: 'hello'
  })
  exec('run.submit', 'submit-b', {
    runId: 'run-b0',
    sessionKey: SESSIONS.b,
    provider: 'codex',
    profile: null,
    cwd: '/w',
    claimMode: 'immediate',
    promptPreview: 'hello'
  })
  view = sink.readView()
  const wiring = createSessionWiring({
    registry: credentials,
    attribute: ({ sessionKey }) => {
      const session = view.getSession(sessionKey)
      const activeRunId = session?.activeRunId ?? undefined
      const run = activeRunId ? view.getRun(activeRunId) : undefined
      if (!run || !activeRunId) return undefined
      // The projection is the only source of the chain: no caller argument is consulted.
      return { runId: activeRunId, hop: run.hop ?? 0, grantId: run.grantId ?? '' }
    },
    db: sink.handle.db,
    commit: { commitSeq: () => 0, waitForWake: async () => undefined } as never,
    commands: commands(),
    orchestration: () => ({ available: true })
  })
  server = await startMcpBaseServer({ credentials, resolveCaller: wiring.resolveCaller, groups: wiring.groups })
})

afterAll(async () => {
  await server?.close()
  sink?.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('the hop chain survives the projection', () => {
  it('rejects the fourth forward with hop_limit_exceeded while the first three travel', async () => {
    const a = credFor(SESSIONS.a, 'psess-a')
    const b = credFor(SESSIONS.b, 'psess-b')
    const seen: Array<{ from: string; hop: number; status: string }> = []
    let bearer = a
    let target: string = SESSIONS.b
    for (let step = 1; step <= SESSION_MESSAGING_LIMITS.maxHop + 1; step += 1) {
      // The daemon settles the previous turn before the next one starts; do the same, so the target
      // is idle and the send takes the immediate path a real machine takes.
      const activeId = view.getSession(target)?.activeRunId
      if (activeId) {
        const lifecycle = view.getRun(activeId)?.lifecycle
        // queued → dispatched → settled is the legal path; the daemon walks it as turns end.
        if (lifecycle === 'queued' || lifecycle === 'recorded') {
          exec('run.effect_result', `dispatch-${step}`, { runId: activeId, step: 'admitted_and_dispatched' })
        }
        exec('run.effect_result', `settle-${step}`, { runId: activeId, step: 'settled' })
      }
      const payload = await rpc(bearer, 'tools/call', {
        name: 'scry_session_send',
        arguments: { sessionKey: target, message: `hop ${step}`, clientRequestId: `req-${step}` }
      })
      seen.push({ from: target === SESSIONS.b ? SESSIONS.a : SESSIONS.b, hop: Number(payload.hop ?? -1), status: String(payload.status ?? payload.code) })
      if (step > SESSION_MESSAGING_LIMITS.maxHop) {
        expect(payload.code).toBe('hop_limit_exceeded')
        break
      }
      expect(payload, JSON.stringify(payload)).toMatchObject({ status: 'accepted', hop: step })
      // The daemon's next turn is the run this hop created; keep it live so the next caller reads it.
      // The target's new run is what the next attribution reads.
      const next = target === SESSIONS.b ? b : a
      bearer = next
      target = target === SESSIONS.b ? SESSIONS.a : SESSIONS.b
    }
    const hops = seen.map((row) => row.hop)
    expect(hops.slice(0, SESSION_MESSAGING_LIMITS.maxHop)).toEqual([1, 2, 3])
  })
})
