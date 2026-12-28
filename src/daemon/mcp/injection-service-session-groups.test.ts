import 'reflect-metadata'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { canonicalJson, sha256Hex } from '../../host-runtime/orchestration/canonical-json'
import { conversationAttentionKey } from '../../shared/session-attention'
import { RunRegistry } from '../../main/run-registry'
import { ConversationStore } from '../../main/conversation-store'
import { attachDaemonOrchestrationAuthority, type DaemonOrchestrationAuthority } from '../orchestration-authority'
import type { EventSink } from '../../host-runtime/orchestration/event-sink'
import { startDaemonInjectionService, type DaemonInjectionService } from './injection-service'
import type { SessionMessagingAuthority } from './session-messaging-wiring'

/**
 * The session group reaches a Provider only if the endpoint registers it and grants it. Both are
 * easy to lose: registration is lazy because the authority starts late, and the grant is a list the
 * daemon composes. This test enters through the real endpoint, so neither can silently regress.
 */

const PEER = `peer:${'c'.repeat(64)}`
const AT = 1_700_000_000_000
let dir = ''
let sink: EventSink
const services: DaemonInjectionService[] = []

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
  expect(result.kind, `${type} ${commandId}`).toBe('accepted')
}

async function call(url: string, credential: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  })
  const body = (await response.json()) as { result?: { content?: { text: string }[] } }
  return JSON.parse(body.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
}

async function callRaw(url: string, credential: string, name: string): Promise<{ result?: unknown; error?: unknown }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } })
  })
  // An unknown tool may be answered with an empty body and a refusal status, not a JSON error.
  const body = await response.text()
  if (!body) return { error: `empty response ${response.status}` }
  return JSON.parse(body) as { result?: unknown; error?: unknown }
}

let authority: DaemonOrchestrationAuthority

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'scry-injection-groups-')))
  const store = new ConversationStore(dir)
  authority = await attachDaemonOrchestrationAuthority({
    userDataDir: dir, env: {}, conversationStore: () => store, runs: new RunRegistry(),
    requestRunStop: () => false, log: () => undefined, maintenanceIntervalMs: null
  })
  sink = authority.sink
  sink.authorizeActor(PEER)
  exec('session.create', 'sess-a', { sessionKey: 'sess-a', provider: 'codex', profile: null, cwd: dir })
  exec('session.create', 'sess-b', { sessionKey: 'sess-b', provider: 'codex', profile: null, cwd: dir })
  exec('session_message.grant', 'g-ab', { callerSessionKey: 'sess-a', targetSessionKey: 'sess-b' })
  exec('run.submit', 'submit-a', {
    runId: 'run-a',
    sessionKey: 'sess-a',
    provider: 'codex',
    profile: null,
    cwd: dir,
    claimMode: 'immediate',
    promptPreview: 'hi'
  })
})

afterAll(async () => {
  await Promise.all(services.splice(0).map((service) => service.shutdown()))
  await authority?.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('the injection service registers the session group', () => {
  it('does not advertise or grant publication to an unmanaged session', async () => {
    const service = await startDaemonInjectionService({ userDataDir: dir, authority: () => authority })
    services.push(service)
    const injection = await service.ensure({ sessionKey: 'sess-a', providerSessionKey: 'native', providerId: 'codex' })
    const capabilities = await call(injection!.url!, injection!.credential, 'scry_capabilities', {})
    expect(JSON.stringify(capabilities)).toContain('scry_session_list')
    expect(JSON.stringify(capabilities)).not.toContain('scry_artifact_publish')
    const refused = await callRaw(injection!.url!, injection!.credential, 'scry_artifact_publish')
    expect(refused.error).toBeTruthy()
  })

  it('grants dingtalk.read by default and drops it after an explicit opt-out', async () => {
    const keys = ['sess-dingtalk-default', 'sess-dingtalk-off', 'sess-dingtalk-on']
    for (const key of keys) {
      exec('session.create', `create-${key}`, { sessionKey: key, provider: 'codex', profile: null, cwd: dir })
      exec('run.submit', `submit-${key}`, {
        runId: `run-${key}`, sessionKey: key, provider: 'codex', profile: null, cwd: dir,
        claimMode: 'immediate', promptPreview: 'dingtalk'
      })
    }
    const service = await startDaemonInjectionService({ userDataDir: dir, authority: () => authority })
    services.push(service)
    try {
      const fallback = await service.ensure({ sessionKey: 'sess-dingtalk-default', providerSessionKey: 'psess-dingtalk-default', providerId: 'codex' })
      const fallbackCapabilities = await call(fallback!.url!, fallback!.credential, 'scry_capabilities', {})
      expect(JSON.stringify(fallbackCapabilities)).toContain('scry_dingtalk_search_conversations')
      writeFileSync(join(dir, 'dingtalk.json'), JSON.stringify({ agentRead: false }))
      const off = await service.ensure({ sessionKey: 'sess-dingtalk-off', providerSessionKey: 'psess-dingtalk-off', providerId: 'codex' })
      const offCapabilities = await call(off!.url!, off!.credential, 'scry_capabilities', {})
      expect(JSON.stringify(offCapabilities)).not.toContain('scry_dingtalk_')
      writeFileSync(join(dir, 'dingtalk.json'), JSON.stringify({ agentRead: true }))
      const on = await service.ensure({ sessionKey: 'sess-dingtalk-on', providerSessionKey: 'psess-dingtalk-on', providerId: 'codex' })
      const onCapabilities = await call(on!.url!, on!.credential, 'scry_capabilities', {})
      expect(JSON.stringify(onCapabilities)).toContain('scry_dingtalk_search_conversations')
    } finally {
      rmSync(join(dir, 'dingtalk.json'), { force: true })
    }
  })

  it('advertises and dispatches scry_artifact_publish for a managed conversation session', async () => {
    const managedKey = conversationAttentionKey('conversation-artifact')
    exec('session.create', 'managed-session', { sessionKey: managedKey, provider: 'codex', profile: null, cwd: dir })
    exec('run.submit', 'managed-run', {
      runId: 'run-managed', sessionKey: managedKey, provider: 'codex', profile: null, cwd: dir,
      claimMode: 'immediate', promptPreview: 'design'
    })
    const service = await startDaemonInjectionService({ userDataDir: dir, authority: () => authority })
    services.push(service)
    const injection = await service.ensure({
      sessionKey: managedKey, projectionKeys: ['conversation-artifact'],
      providerSessionKey: 'psess-managed', providerId: 'codex'
    })
    const capabilities = await call(injection!.url!, injection!.credential, 'scry_capabilities', {})
    expect(JSON.stringify(capabilities)).toContain('scry_artifact_publish')
    const published = await call(injection!.url!, injection!.credential, 'scry_artifact_publish', {})
    expect(published, JSON.stringify(published)).toMatchObject({ code: 'invalid_request' })
  })

  it('refuses sends without a trust snapshot even when the group can serve reads', async () => {
    const service = await startDaemonInjectionService({ authority: () => ({ sink, subscribeHub: authority.subscribeHub }) })
    services.push(service)
    const injection = await service.ensure({ sessionKey: 'sess-a', providerSessionKey: 'psess-no-gate', providerId: 'codex' })
    const pending = sink.listOutbox()
    const refused = await call(injection!.url!, injection!.credential, 'scry_session_send', {
      sessionKey: 'sess-b', message: 'not authorized', clientRequestId: 'req-no-gate'
    })
    expect(refused).toMatchObject({ code: 'orchestration_unavailable' })
    expect(sink.listOutbox()).toEqual(pending)
  })

  it('serves the session tools and sends once the authority is there', async () => {
    const service = await startDaemonInjectionService({ authority: () => authority })
    services.push(service)
    const injection = await service.ensure({ sessionKey: 'sess-a', providerSessionKey: 'psess-a', providerId: 'codex' })
    expect(injection?.url).toBeTruthy()
    const capabilities = await call(injection!.url!, injection!.credential, 'scry_capabilities', {})
    expect(JSON.stringify(capabilities)).toContain('session')
    const sent = await call(injection!.url!, injection!.credential, 'scry_session_send', {
      sessionKey: 'sess-b',
      message: 'hello',
      clientRequestId: 'req-1'
    })
    expect(sent, JSON.stringify(sent)).toMatchObject({ status: 'accepted', hop: 1, grantId: 'grant:g-ab' })
    const baseline = sink.getMeta(`mcp-trust-baseline:${sent.runId}`)
    expect(JSON.parse(baseline ?? 'null')).toMatchObject({ available: true, cwd: dir, providerId: 'codex' })
  })

  it('waits for an authority that arrives late, inside the ceiling', async () => {
    // Ready only from the third probe on: a single attempt (ceiling 0) must miss it, and only a
    // real wait can reach it. Wall-clock delays let other async work hide the behaviour.
    let probes = 0
    const service = await startDaemonInjectionService({
      authority: () => (++probes >= 3 ? authority : undefined),
      authorityWaitMs: 500
    })
    services.push(service)
    const injection = await service.ensure({ sessionKey: 'sess-a', providerSessionKey: 'psess-late', providerId: 'codex' })
    // A real call, not a listing: only a registered tool answers with a result.
    const sent = await call(injection!.url!, injection!.credential, 'scry_session_send', {
      sessionKey: 'sess-b',
      message: 'late authority',
      clientRequestId: 'req-late'
    })
    expect(sent, JSON.stringify(sent)).toMatchObject({ status: 'accepted' })
  })

  it('gives two sessions that wait at once the same groups, without a second registration', async () => {
    // Registration throws on a second attempt, so two concurrent waits must share one. Each session
    // must serve the tools: a throw here would reach the run as "no injection at all".
    let probes = 0
    const service = await startDaemonInjectionService({
      authority: () => (++probes >= 3 ? authority : undefined),
      authorityWaitMs: 500
    })
    services.push(service)
    const [first, second] = await Promise.all([
      service.ensure({ sessionKey: 'sess-a', providerSessionKey: 'psess-race-1', providerId: 'codex' }),
      service.ensure({ sessionKey: 'sess-a', providerSessionKey: 'psess-race-2', providerId: 'codex' })
    ])
    for (const [index, injection] of [first, second].entries()) {
      // Read-only, so this case cannot consume the target queue the later cases rely on.
      const listed = await call(injection!.url!, injection!.credential, 'scry_session_list', { limit: 1 })
      expect(listed, `session ${index}: ${JSON.stringify(listed)}`).toMatchObject({ sessions: expect.any(Array) })
    }
  })

  it('falls back to history on timeout and gives the next session the full groups', async () => {
    let ready: SessionMessagingAuthority | undefined
    const service = await startDaemonInjectionService({ authority: () => ready, authorityWaitMs: 20 })
    services.push(service)
    const first = await service.ensure({ sessionKey: 'sess-a', providerSessionKey: 'psess-early', providerId: 'codex' })
    expect(first?.sessionTools).not.toBe(true)
    const refused = await callRaw(first!.url!, first!.credential, 'scry_session_send')
    expect(refused.error, JSON.stringify(refused)).toBeTruthy()
    ready = authority
    const second = await service.ensure({ sessionKey: 'sess-a', providerSessionKey: 'psess-second', providerId: 'codex' })
    expect(second?.sessionTools).toBe(true)
    const sent = await call(second!.url!, second!.credential, 'scry_session_send', {
      sessionKey: 'sess-b',
      message: 'second session',
      clientRequestId: 'req-second'
    })
    expect(sent, JSON.stringify(sent)).toMatchObject({ status: 'accepted' })
  })

  it('keeps the history group alone while the authority is absent', async () => {
    const service = await startDaemonInjectionService({})
    services.push(service)
    const injection = await service.ensure({ sessionKey: 'sess-a', providerSessionKey: 'psess-absent', providerId: 'codex' })
    // The tool list is the endpoint's own registry, so absence is what proves nothing was granted.
    const refused = await callRaw(injection!.url!, injection!.credential, 'scry_session_send')
    expect(refused.error, JSON.stringify(refused)).toBeTruthy()
  })

  it('logs identifier-only revocation records when credentials are revoked and stays silent on no-ops', async () => {
    const logs: string[] = []
    const service = await startDaemonInjectionService({ log: (line) => logs.push(line) })
    services.push(service)

    const pKey = 'qoder\0\0/private/workspace/path\0native-rev-1'
    const first = await service.ensure({ sessionKey: 'sess-rev-1', providerSessionKey: pKey, providerId: 'qoder' })
    expect(first?.credential).toBeTruthy()
    const revokedProvider = await service.releaseProviderSession(pKey)
    expect(revokedProvider).toBeGreaterThan(0)
    const providerLines = logs.filter((line) => line.startsWith('daemon.mcp-revoke '))
    expect(providerLines).toHaveLength(1)
    expect(providerLines[0]).toContain('scope=provider')
    expect(providerLines[0]).toContain('provider=qoder')
    expect(providerLines[0]).toContain('session=native-rev-1')
    expect(providerLines[0]).not.toContain('/private/workspace/path')
    expect(providerLines[0]).not.toContain(first!.credential)

    // Negative control: revoking an already-released or unknown key emits no fake revocation log.
    expect(await service.releaseProviderSession(pKey)).toBe(0)
    expect(await service.releaseSession('sess-never-held')).toBe(0)
    expect(logs.filter((line) => line.startsWith('daemon.mcp-revoke '))).toHaveLength(1)

    // Session-scoped revocation also logs only the session identifier.
    const second = await service.ensure({ sessionKey: 'sess-rev-2', providerSessionKey: 'opencode\0\0/w\0native-rev-2', providerId: 'opencode' })
    expect(second?.credential).toBeTruthy()
    expect(await service.releaseSession('sess-rev-2')).toBeGreaterThan(0)
    const allRevokes = logs.filter((line) => line.startsWith('daemon.mcp-revoke '))
    expect(allRevokes).toHaveLength(2)
    expect(allRevokes[1]).toContain('scope=session')
    expect(allRevokes[1]).toContain('session=sess-rev-2')
    expect(allRevokes[1]).not.toContain(second!.credential)
  })
})
