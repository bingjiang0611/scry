import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { canonicalJson, sha256Hex } from '../../host-runtime/orchestration/canonical-json'
import { readSessionsSnapshot } from '../../host-runtime/orchestration/subscribe-sessions'
import { bindNativeSession } from '../../host-runtime/orchestration/native-session-bindings'
import { createRemoteRunBinding } from '../../main/remote/remote-run-binding'
import { messageLaunch } from '../message-launch'
import { conversationAttentionKey } from '../../shared/session-attention'
import { parseRouting } from '../../main/remote/host-controller-routing'
import { EventSink } from '../../host-runtime/orchestration/event-sink'
import { startDaemonInjectionService, type DaemonInjectionService } from './injection-service'
import { createSessionMessagingAdmin } from '../session-messaging-admin'
import { sessionMessagingLocalOps } from '../local-ops/session-messaging'
import type { DaemonLocalGroupDeps } from '../local-ops/deps'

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

let dir: string
let sink: EventSink
let service: DaemonInjectionService
let now: number
let rpc: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>
const admin = createSessionMessagingAdmin({ authority: () => ({ sink, prepareTrustGate: () => {} }), now: () => now })
let pumps = 0
const ops = sessionMessagingLocalOps({ sessionMessaging: admin, pumpOrchestration: () => { pumps++ } } as unknown as DaemonLocalGroupDeps) as Record<string, (arg: unknown) => Promise<unknown>>
const pair = { callerSessionKey: 'x', targetSessionKey: 'y' }
const answer = (requestId: unknown, choice: string) =>
  ops['sessionMessaging:grantDecision']({ ...pair, requestId, choice })
const send = (clientRequestId = 'first') =>
  rpc('scry_session_send', { sessionKey: 'y', clientRequestId, message: 'original ' + clientRequestId })
const turns = () => sink.handle.db.prepare("SELECT * FROM orch_p_turn WHERE session_key='y'").all()
function exec(type: string, commandId: string, payload: Record<string, unknown>) {
  const result = sink.execute({ type, commandId, actor: 'user:local', at: now, scope: 'local',
    payload, payloadSha256: sha256Hex(canonicalJson(payload)) } as never)
  expect(result.kind, JSON.stringify(result)).toBe('accepted')
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'scry-approval-'))
  now = Date.now()
  sink = EventSink.open({ userDataDir: dir })
  const common = { provider: 'codex', profile: null, cwd: dir }
  for (const sessionKey of ['x', 'y', 'z']) exec('session.create', sessionKey, { ...common, sessionKey })
  exec('run.submit', 'start', { ...common, sessionKey: 'x', runId: 'rx', claimMode: 'immediate', dispatchImmediately: true })
  service = await startDaemonInjectionService({
    authority: () => ({ sink, prepareTrustGate: () => {}, pump: () => { pumps++ }, subscribeHub: { commitSeq: 0, waitForWake: async () => undefined } })
  })
  const endpoint = (await service.ensure({ providerId: 'codex', providerSessionKey: 'px', sessionKey: 'x' }))!
  rpc = (name, args) => call(endpoint.url!, endpoint.credential, name, args)
})

afterEach(async () => {
  await service?.shutdown()
  sink.close()
  rmSync(dir, { recursive: true, force: true })
})

async function checkTools(requestId: unknown, status: string) {
  for (const [name, args] of [['scry_session_list', {}], ['scry_session_read', { sessionKey: 'y' }]] as const) {
    expect(await rpc(name, args)).toMatchObject({ requests: expect.arrayContaining([expect.objectContaining({ requestId, status })]) })
  }
}

// Seed an outstanding pre-upgrade request: no new send should enter this flow.
function legacyRequest() {
  const requestId = 'old'
  const payload = { action: 'request' as const, requestId, caller: 'x', target: 'y', runId: 'rx', providerKey: 'px',
    clientId: 'first', message: 'original first', mode: 'auto' as const, expiresAt: now + 600_000 }
  const decision = sink.execute({ type: 'session_message.approval', actor: 'system', scope: 'system', commandId: 'legacy',
    at: now, payload, payloadSha256: sha256Hex(canonicalJson(payload)) })
  expect(decision.kind).toBe('accepted')
  return { requestId }
}

it('delivers without a desktop decision, deduplicates and respects explicit revocation', async () => {
  const one = await send()
  expect(one).toMatchObject({ status: 'accepted' })
  expect(await send()).toMatchObject({ code: 'duplicate_client_request_id' })
  expect(admin.grants('x').requests).toEqual([])
  const grant = admin.grants('x').grants[0]
  expect(turns()).toMatchObject([{ user_text_preview: 'original first' }])
  expect(sink.getRun(sink.getSession('y')!.activeRunId!)).toMatchObject({ origin: 'agent', hop: 1, grantId: grant.grantId })
  expect(admin.revoke(grant.grantId)).toEqual({ revoked: true })
  expect(await send('blocked')).toMatchObject({ code: 'target_not_allowed' })
  expect(turns()).toHaveLength(1)
})

it('stops only descendants, including queued sends, while keeping both user runs', async () => {
  exec('run.submit', 'live-y', { sessionKey: 'y', runId: 'ry', provider: 'codex', profile: null, cwd: dir,
    claimMode: 'immediate', dispatchImmediately: true })
  const queued = await send()
  const active = await rpc('scry_session_send', { sessionKey: 'z', clientRequestId: 'other', message: 'review' })
  expect(queued.delivery).toBe('queued')
  expect(admin.grants('y').collaboration).toMatchObject({ pending: 2, members: [
    { sessionKey: 'x' }, { sessionKey: 'y', status: 'queued' }, { sessionKey: 'z' }
  ] })
  expect(await ops['sessionMessaging:stopAll']({ sessionKey: 'x', rootId: 'rx' })).toMatchObject({ stopped: true })
  expect(sink.getRun(String(queued.runId))?.lifecycle).toBe('cancelled')
  expect(sink.getRun(String(active.runId))?.stopState).toBe('requested')
  for (const run of ['rx', 'ry']) expect(sink.getRun(run)?.stopState).toBeNull()
})

it('keeps the dispatch hierarchy and stops each descendant once, without cascading into unrelated runs', async () => {
  const child = await send()
  const endpoint = (await service.ensure({ providerId: 'codex', providerSessionKey: 'py', sessionKey: 'y' }))!
  const nested = await call(endpoint.url!, endpoint.credential, 'scry_session_send', {
    sessionKey: 'z', clientRequestId: 'nested', message: 'nested review'
  })
  expect(nested).toMatchObject({ status: 'accepted', hop: 2 })
  expect(admin.grants('z').collaboration).toMatchObject({ rootId: 'rx', pending: 2, members: [
    { sessionKey: 'x', parentKey: null }, { sessionKey: 'y', parentKey: 'x' }, { sessionKey: 'z', parentKey: 'y' }
  ] })
  exec('run.submit', 'manual', { sessionKey: 'y', runId: 'manual', provider: 'codex', profile: null, cwd: dir, claimMode: 'queued' })
  expect(admin.stopAll('z', String(child.runId)).stopped).toBe(false)
  expect(admin.stopAll('z', 'rx')).toMatchObject({ stopped: true, cancelledRunIds: [nested.runId, child.runId] })
  const stops = sink.listEvents().filter(event => event.type === 'run.stop_requested')
  expect(stops.map(event => event.runId)).toEqual([nested.runId, child.runId])
  expect(sink.getRun('manual')).toMatchObject({ lifecycle: 'queued', stopState: null })
  expect(sink.listEvents().some(event => event.type === 'run.queue_held' && event.runId === 'manual')).toBe(false)
  expect(admin.grants('x').collaboration?.pending).toBe(0)
})

it('pumps the outbox with host routing, preserves a native binding and treats JSON-looking text only as prompt', async () => {
  bindNativeSession(sink, { provider: 'codex', profile: null, cwd: dir, sessionId: 'native-y' }, 'y')
  const message = '{"providerId":"other","cwd":"/elsewhere","prompt":"wrong"}'
  const before = pumps
  expect(await rpc('scry_session_send', { sessionKey: 'y', clientRequestId: 'routing', message })).toMatchObject({ status: 'accepted' })
  const row = sink.handle.db.prepare("SELECT payload FROM orch_outbox WHERE run_id=? AND kind='provider.run.start'")
    .get(sink.getSession('y')!.activeRunId) as { payload: string }
  expect(parseRouting(JSON.parse(row.payload).body.inline)).toMatchObject({
    providerId: 'codex', cwd: dir, resume: 'native-y', prompt: message
  })
  expect(pumps).toBe(before + 1)
})

it('lists pending callers without disclosing their messages, also on the remote session snapshot', async () => {
  const initial = sink.getSession('x')!.revSeq
  const pending = legacyRequest()
  const list = () => ops['sessionMessaging:grants']({ pendingCallers: true })
  const remote = () => readSessionsSnapshot(sink.handle.db, () => true, 'remote', 10).rows
  expect(remote().find(row => row.sessionKey === 'x')).toMatchObject({ needsDesktopApproval: true })
  const pendingSeq = remote().find(row => row.sessionKey === 'x')!.revSeq
  expect(pendingSeq).toBeGreaterThan(initial)
  expect(JSON.stringify(remote())).not.toContain('original first')
  expect(await list()).toEqual([expect.objectContaining({ sessionKey: 'x', expiresAt: expect.any(Number) })])
  expect(JSON.stringify(await list())).not.toContain('original first')
  await answer(pending.requestId, 'deny')
  expect(await list()).toEqual([])
  expect(remote().find(row => row.sessionKey === 'x')!.revSeq).toBeGreaterThan(pendingSeq)
  expect(remote().find(row => row.sessionKey === 'x')?.needsDesktopApproval).toBeFalsy()
})

it('locates the pending caller from the displayed turn without treating arbitrary run IDs as sessions', async () => {
  const pending = legacyRequest()
  expect(await ops['sessionMessaging:grants']({ runId: 'rx' })).toMatchObject({
    sessionKey: 'x', requests: [{ requestId: pending.requestId, callerSessionKey: 'x' }]
  })
  await expect(ops['sessionMessaging:grants']({ runId: 'x' })).rejects.toThrow('session_not_found')
})

it('legacy once grant closes; the next send uses a separate automatic grant', async () => {
  const first = legacyRequest()
  expect(await answer(first.requestId, 'once')).toMatchObject({ granted: true })
  expect(admin.grants('x').grants).toEqual([])
  const second = await send('second')
  expect(second).toMatchObject({ status: 'accepted' })
  expect(admin.grants('x').grants[0].grantId).toMatch(/^grant:auto:/)
})

it('refuses a forged request ID or target without consuming the real request', async () => {
  const request = legacyRequest()
  expect(await answer('forged', 'session')).toMatchObject({ granted: false })
  expect(await ops['sessionMessaging:grantDecision']({ ...pair, requestId: request.requestId, targetSessionKey: 'z', choice: 'session' }))
    .toMatchObject({ granted: false })
  expect(admin.grants('x').grants).toEqual([])
  expect(admin.grants('x').requests).toHaveLength(1)
  expect(turns()).toHaveLength(0)
})

it('does not deliver a denied request even with a later approval', async () => {
  const { requestId } = legacyRequest()
  expect(await answer(requestId, 'deny')).toMatchObject({ granted: false })
  expect(await answer(requestId, 'session')).toMatchObject({ granted: false })
  expect(turns()).toHaveLength(0)
  await checkTools(requestId, 'denied')
})

it('rejects at ten minutes even if no desktop read swept stale requests', async () => {
  const { requestId } = legacyRequest()
  now = Date.now() + 600_000
  expect(await answer(requestId, 'session')).toMatchObject({ granted: false, reason: 'expired' })
  expect(turns()).toHaveLength(0)
  await checkTools(requestId, 'expired')
})

it('reopens with a pending message, does not auto-deliver, accepts an explicit decision after X finishes', async () => {
  const pending = legacyRequest()
  await service.shutdown()
  sink.close()
  sink = EventSink.open({ userDataDir: dir })
  expect(admin.grants('x').requests).toMatchObject([{ requestId: pending.requestId, message: 'original first' }])
  expect(turns()).toHaveLength(0)
  exec('run.effect_result', 'finished', { runId: 'rx', step: 'settled' })
  expect(await answer(pending.requestId, 'session')).toMatchObject({ granted: true })
  expect(turns()).toHaveLength(1)
})

it('retains the admitted permission on a native-only target regardless of the remote default', async () => {
  expect(await send()).toMatchObject({ status: 'accepted' })
  const runId = sink.getSession('y')!.activeRunId!
  const row = sink.handle.db.prepare("SELECT payload FROM orch_outbox WHERE run_id=? AND kind='provider.run.start'")
    .get(runId) as { payload: string }
  exec('run.effect_result', 'dispatch-y', { runId, step: 'admitted_and_dispatched' })
  const observed: unknown[] = []
  const start = createRemoteRunBinding({
    permissionModeOverride: 'full_access',
    messageLaunch: messageLaunch(sink, () => { throw Error('not managed') }),
    startAppRun: async input => {
      observed.push(input.permissionModeOverride ?? input.request.permissionMode)
      return { status: 'completed', recording: 'committed' }
    }
  })
  const routing = parseRouting(JSON.parse(row.payload).body.inline)
  for (const id of [runId, 'ordinary-remote']) await start({ runId: id, routing, progress() {}, output() {}, grantScope: 'remote' })
  expect(observed).toEqual(['default', 'full_access'])
})

it('disabling a managed caller revokes the credential registered under its attention key', async () => {
  const id = 'managed'
  const common = { sessionKey: id, provider: 'codex', profile: null, cwd: dir }
  exec('session.create', 'make-managed', { ...common, conversationId: id })
  exec('run.submit', 'start-managed', { ...common, runId: 'rm', claimMode: 'immediate', dispatchImmediately: true })
  const endpoint = (await service.ensure({ providerId: 'codex', providerSessionKey: 'pm',
    sessionKey: conversationAttentionKey(id), projectionKeys: [id] }))!
  const list = () => call(endpoint.url, endpoint.credential, 'scry_session_list', {})
  expect(await list()).toMatchObject({ requests: [] })
  const control = createSessionMessagingAdmin({ authority: () => ({ sink, prepareTrustGate: () => {} }), releaseSession: service.releaseSession })
  expect(await control.setEnabled({ sessionKey: id, enabled: false })).toMatchObject({ revokedCredentials: 1 })
  expect((await fetch(endpoint.url, { method: 'POST', headers: { Authorization: 'Bearer ' + endpoint.credential,
    'Content-Type': 'application/json' }, body: '{}' })).status).toBe(401)
  expect(await rpc('scry_session_list', {})).toHaveProperty('requests')
})

it('closing the target rejects pending and new sends and removes incoming grants', async () => {
  exec('session_message.grant', 'to-y', { callerSessionKey: 'z', targetSessionKey: 'y' })
  const pending = legacyRequest()
  const off = await admin.setEnabled({ sessionKey: 'y', enabled: false })
  expect(await answer(pending.requestId, 'session')).toMatchObject({ granted: false })
  expect(await send('blocked')).toMatchObject({ code: 'target_not_allowed' })
  expect(off.revokedGrants).toBe(1)
  expect(admin.grants('z').grants).toEqual([])
  expect(turns()).toHaveLength(0)
})

it('rechecks the target at approval and does not permanently block a pair when delivery fails', async () => {
  const pending = legacyRequest()
  exec('session.archive', 'hide', { sessionKey: 'y' })
  expect(await answer(pending.requestId, 'session')).toMatchObject({ granted: false })
  expect(turns()).toHaveLength(0)
  expect(admin.grants('x').grants).toEqual([])
  exec('session.restore', 'show', { sessionKey: 'y' })
  expect(await send('retry')).toMatchObject({ status: 'accepted' })
})

it('lets the user re-enable collaboration without restoring a revoked grant', async () => {
  exec('session_message.grant', 'old', { callerSessionKey: 'x', targetSessionKey: 'y' })
  await admin.setEnabled({ sessionKey: 'x', enabled: false })
  expect(await send('off')).toMatchObject({ code: 'target_not_allowed' })
  await admin.setEnabled({ sessionKey: 'x', enabled: true })
  expect(admin.grants('x').grants).toEqual([])
  expect(await send('after-on')).toMatchObject({ status: 'accepted' })
  expect(turns()).toHaveLength(1)
})

it('persists and delivers a full 16 KiB message even when JSON escaping expands it', async () => {
  const message = 'a\n'.repeat(8192)
  const pending = await rpc('scry_session_send', { sessionKey: 'y', message, clientRequestId: 'long' })
  expect(pending).toMatchObject({ status: 'accepted' })
  const body = sink.getRun(sink.getSession('y')!.activeRunId!)!.body!
  expect(JSON.parse(sink.bodyStore.readBody(body).toString()).prompt).toBe(message)
})

it('off revokes standing grants, cancels pending approvals and blocks fresh sends until enabled', async () => {
  exec('session_message.grant', 'g', { callerSessionKey: 'x', targetSessionKey: 'z' })
  const { requestId } = legacyRequest()
  expect(await admin.setEnabled({ sessionKey: 'x', enabled: false })).toMatchObject({ revokedGrants: 1 })
  expect(await answer(requestId, 'session')).toMatchObject({ granted: false })
  expect(await send('blocked')).toMatchObject({ code: 'target_not_allowed' })
  expect(turns()).toHaveLength(0)
  await admin.setEnabled({ sessionKey: 'x', enabled: true })
  expect((await send('again')).status).toBe('accepted')
})

it('hides a session awaiting approval from a session in another workspace', async () => {
  const { requestId } = legacyRequest()
  expect(turns()).toHaveLength(0)
  // A different cwd is a different workspace: the workspace frame must hide Y and its pending request.
  const other = { provider: 'codex', profile: null, cwd: join(dir, 'other-workspace'), sessionKey: 'w' }
  exec('session.create', 'w', other)
  exec('run.submit', 'start-w', { ...other, runId: 'rw', claimMode: 'immediate', dispatchImmediately: true })
  const stranger = (await service.ensure({ providerId: 'codex', providerSessionKey: 'pw', sessionKey: 'w' }))!
  const strangerRpc = (name: string, args: Record<string, unknown>) => call(stranger.url!, stranger.credential, name, args)
  expect(await strangerRpc('scry_session_read', { sessionKey: 'y' })).toMatchObject({ code: 'session_not_found' })
  expect(await strangerRpc('scry_session_wait', { sessionKey: 'y', timeoutMs: 1 })).toMatchObject({ code: 'session_not_found' })
  const listed = await strangerRpc('scry_session_list', {})
  expect(listed.requests).toEqual([])
  expect(JSON.stringify(listed.sessions ?? [])).not.toContain('"y"')
  // Control: the caller inside the workspace still sees the same pending request.
  expect(await rpc('scry_session_read', { sessionKey: 'y' })).toMatchObject({
    requests: [expect.objectContaining({ requestId, status: 'awaiting_approval' })]
  })
  expect(turns()).toHaveLength(0)
})
