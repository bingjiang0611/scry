import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { canonicalJson, sha256Hex } from '../../host-runtime/orchestration/canonical-json'
import { EventSink } from '../../host-runtime/orchestration/event-sink'
import { startDaemonInjectionService, type DaemonInjectionService } from './injection-service'
import { sessionAuthorityFrom } from './session-messaging-wiring'
import type { AgentSteerResult } from '../../shared/runtime'

/**
 * Steering and interrupting another session's live turn must go through the daemon's own
 * run-control, and must never report a success the Provider did not prove. These cases enter from
 * the real endpoint, so the tool mapping, the grant gate and the chain-ownership rule are all
 * exercised together.
 */

const PEER = `peer:${'d'.repeat(64)}`
const AT = 1_700_000_000_000
let dir = ''
let sink: EventSink
const services: DaemonInjectionService[] = []
const steered: { messageId: string; prompt: string }[] = []
const stopped: string[] = []
let steerAnswer: AgentSteerResult = { status: 'accepted', providerTurnId: 'turn-1' }
let steerAvailable = true
let abortAnswer = true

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

const authority = sessionAuthorityFrom({
  orchestration: () => ({ sink, prepareTrustGate: () => {}, subscribeHub: { commitSeq: 0, waitForWake: async () => undefined } }),
  // The live registry knows only the App id; the fake has no entry for a ledger id.
  runs: () => ({
    get: (runId) =>
      runId === 'run-b'
        ? {
            state: { items: [{ steerCapability: { status: steerAvailable ? 'available' : 'unavailable' } }] },
            control: {
              steer: async (input) => {
                steered.push({ messageId: input.messageId, prompt: input.prompt })
                return steerAnswer
              }
            }
          }
        : undefined
  }),
  requestRunStop: (runId) => {
    stopped.push(runId)
    return abortAnswer
  }
})

async function call(url: string, credential: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  })
  const body = (await response.json()) as { result?: { content?: { text: string }[] } }
  // A refusal is answered as tool error text; parse it the same way and keep the code readable.
  const text = body.result?.content?.[0]?.text
  if (!text) return { code: 'no_content' }
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return { code: 'unparsed', message: text }
  }
}

async function sessionFor(sessionKey: string, providerSessionKey: string): Promise<{ url: string; credential: string }> {
  const service = await startDaemonInjectionService({ authority })
  services.push(service)
  const injection = await service.ensure({ sessionKey, providerSessionKey, providerId: 'codex' })
  if (!injection?.url) throw new Error('the endpoint did not start')
  return { url: injection.url, credential: injection.credential }
}

beforeEach(() => {
  stopped.length = 0
  dir = mkdtempSync(join(tmpdir(), 'scry-run-control-'))
  sink = EventSink.open({ userDataDir: dir, authorizedActors: [PEER] })
  exec('session.create', 'sess-a', { sessionKey: 'sess-a', provider: 'codex', profile: null, cwd: '/w' })
  exec('session.create', 'sess-b', { sessionKey: 'sess-b', provider: 'codex', profile: null, cwd: '/w' })
  exec('session.create', 'sess-c', { sessionKey: 'sess-c', provider: 'codex', profile: null, cwd: '/w' })
  // D and E carry two different run id spaces, the way a ledger-started run does: the projection
  // keys the run by the ledger id while the App (and `agent-caller`) names it by the trace id.
  exec('session.create', 'sess-d', { sessionKey: 'sess-d', provider: 'codex', profile: null, cwd: '/w' })
  exec('session.create', 'sess-e', { sessionKey: 'sess-e', provider: 'codex', profile: null, cwd: '/w' })
  exec('session_message.grant', 'g-de', { callerSessionKey: 'sess-d', targetSessionKey: 'sess-e' })
  exec('session_message.grant', 'g-ab', { callerSessionKey: 'sess-a', targetSessionKey: 'sess-b' })
  // C may message B too, but it did not start B's turn: that is the case the ownership rule decides.
  exec('session_message.grant', 'g-cb', { callerSessionKey: 'sess-c', targetSessionKey: 'sess-b' })
  // A starts a turn; B's turn is the one an agent-started message created from A's run.
  exec('run.submit', 'submit-a', {
    runId: 'run-a',
    sessionKey: 'sess-a',
    provider: 'codex',
    profile: null,
    cwd: '/w',
    claimMode: 'immediate',
    promptPreview: 'hi'
  })
  exec('run.submit', 'submit-c', {
    runId: 'run-c',
    sessionKey: 'sess-c',
    provider: 'codex',
    profile: null,
    cwd: '/w',
    claimMode: 'immediate',
    promptPreview: 'hi from c'
  })
  exec('run.submit', 'submit-b', {
    runId: 'run-b',
    sessionKey: 'sess-b',
    provider: 'codex',
    profile: null,
    cwd: '/w',
    claimMode: 'immediate',
    origin: 'agent',
    parentRunId: 'run-a',
    hop: 1,
    promptPreview: 'from a'
  })
  exec('run.submit', 'submit-d', {
    runId: 'ledger-d',
    sessionKey: 'sess-d',
    provider: 'codex',
    profile: null,
    cwd: '/w',
    claimMode: 'immediate',
    promptPreview: 'd'
  })
  exec('run.submit', 'submit-e', {
    runId: 'ledger-e',
    sessionKey: 'sess-e',
    provider: 'codex',
    profile: null,
    cwd: '/w',
    claimMode: 'immediate',
    origin: 'agent',
    parentRunId: 'ledger-d',
    hop: 1,
    promptPreview: 'from d'
  })
  // The App binds its trace id to the ledger run; `agent-caller` names the caller by that id.
  sink.handle.db.prepare("UPDATE orch_p_run SET app_run_id = 'trace-d' WHERE run_id = 'ledger-d'").run()
  sink.handle.db.prepare("UPDATE orch_p_run SET app_run_id = 'trace-e' WHERE run_id = 'ledger-e'").run()
})

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.shutdown()))
  sink?.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('session run-control', () => {
  it('steers the target live turn when the Provider can take it', async () => {
    steerAvailable = true
    const a = await sessionFor('sess-a', 'psess-a-steer')
    const reply = await call(a.url, a.credential, 'scry_session_send', {
      sessionKey: 'sess-b',
      message: 'insert this',
      clientRequestId: 'req-steer'
    })
    expect(reply, JSON.stringify(reply)).toMatchObject({ status: 'accepted', delivery: 'steered' })
    expect(steered.at(-1)?.prompt).toBe('insert this')
  })

  it('interrupts a run this caller started', async () => {
    const a = await sessionFor('sess-a', 'psess-a-interrupt')
    const reply = await call(a.url, a.credential, 'scry_session_interrupt', { sessionKey: 'sess-b', scope: 'run' })
    expect(reply, JSON.stringify(reply)).toMatchObject({ status: 'interrupt_requested', runId: 'run-b' })
    expect(stopped).toContain('run-b')
    expect(sink.getRun('run-b')?.stopState).toBe('requested')
  })

  it('cancels a queued child without calling live run-control', async () => {
    exec('run.submit', 'submit-queued-b', {
      runId: 'queued-b', sessionKey: 'sess-b', provider: 'codex', profile: null, cwd: '/w',
      claimMode: 'queued', origin: 'agent', parentRunId: 'run-a', hop: 1, promptPreview: 'queued child'
    })
    expect(sink.getRun('queued-b')?.lifecycle).toBe('queued')
    const a = await sessionFor('sess-a', 'psess-a-queued')
    const reply = await call(a.url, a.credential, 'scry_session_interrupt', { sessionKey: 'sess-b', runId: 'queued-b' })
    expect(reply, JSON.stringify(reply)).toMatchObject({ status: 'cancelled', runId: 'queued-b' })
    expect(sink.getRun('queued-b')?.lifecycle).toBe('cancelled')
    expect(stopped).toEqual([])
  })

  it('refuses to interrupt a chain this caller did not start', async () => {
    const c = await sessionFor('sess-c', 'psess-c-interrupt')
    const before = stopped.length
    const reply = await call(c.url, c.credential, 'scry_session_interrupt', { sessionKey: 'sess-b', scope: 'run' })
    expect(reply.status).toBeUndefined()
    expect(String(reply.code)).toBe('target_not_allowed')
    // Nothing new was asked of run-control: the refusal happened before any stop was issued.
    expect(stopped.slice(before)).toEqual([])
  })

  it('reaches the live run when the ledger id differs from the App id the caller carries', async () => {
    // `agent-caller` names the caller by the App id (`trace-d`), the projection keys the chain by
    // `ledger-*`. Both the ownership walk and the stop have to cross that boundary.
    const d = await sessionFor('sess-d', 'psess-d-ledger')
    const before = stopped.length
    const reply = await call(d.url, d.credential, 'scry_session_interrupt', { sessionKey: 'sess-e', scope: 'run' })
    expect(reply, JSON.stringify(reply)).toMatchObject({ status: 'interrupt_requested', runId: 'ledger-e' })
    expect(stopped.slice(before)).toEqual(['trace-e'])
  })

  it('does not claim an interrupt when the live abort did not happen', async () => {
    abortAnswer = false
    try {
      const d = await sessionFor('sess-d', 'psess-d-noabort')
      const before = stopped.length
      const reply = await call(d.url, d.credential, 'scry_session_interrupt', { sessionKey: 'sess-e', scope: 'run' })
      // The stop was attempted against the live registry, and it answered no: nothing was stopped.
      expect(stopped.slice(before)).toEqual(['trace-e'])
      expect(reply.status, JSON.stringify(reply)).toBeUndefined()
      expect(String(reply.code)).toBe('invalid_request')
      expect(String(reply.message)).toContain('没有真正停止')
    } finally {
      abortAnswer = true
    }
  })
})
