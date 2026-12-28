import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { describe, expect, it, onTestFinished } from 'vitest'
import { decrypt, encrypt, setup, ssh, statusRun, statusSnapshot } from './desktop-client-fixtures'
import { DesktopRemoteClient } from './desktop-client'
import { projectHistoryPage, projectSnapshot } from './desktop-client-project-chat'
import { sessionQueueRows } from './desktop-client-run'

const cwd = '/remote/work'
const rootId = randomUUID()
const childId = randomUUID()
const target = { rootId, conversationId: rootId }
const snapshot = { cwd, rootId, hasMore: false, tasks: [
  { taskId: 'child', title: 'Task', parentRunId: 'parent', status: 'waiting', conversationId: childId }
] }
const page = { offset: 1, totalTurns: 3, hasOlder: true, source: 'managed_conversation', snapshot: 'version',
  completeness: 'partial', turns: [{ runId: 'trace-2', userText: 'task', items: [{ kind: 'output', text: 'reply' }] }] }
const context = { cwd, providerId: 'codex', projectChat: target }

async function paired(result: () => unknown = () => ({ runId: randomUUID(), status: 'recorded' })) {
  const fixture = await setup()
  const { client, tlsRequest } = fixture
  onTestFinished(async () => { await client.dispose(); await rm(fixture.directory, { recursive: true, force: true }) })
  const { connection: { id } } = await client.pair({ label: 'paired', ssh, invitation: fixture.invitation })
  await client.finishPairing(id)
  await client.connect(id)
  await client.catalog(id)
  const calls: Record<string, unknown>[] = []
  const original = tlsRequest.getMockImplementation()!
  tlsRequest.mockImplementation(async options => {
    const request = options.request as Record<string, unknown>
    calls.push(request)
    if (request.op === 'projectChat') return { projectChat: snapshot }
    if (request.op === 'projectHistory') return { page }
    if (request.op === 'projectSubmit') return result()
    if (request.op === 'answerQuestion') return { answer: { status: 'answered' } }
    if (request.op === 'stop') return { stop: { status: 'requested' } }
    return original(options)
  })
  return { id, client, calls }
}

describe('paired project conversations', () => {
  it('pins the project to the connection and uses only direct conversations returned by the host', async () => {
    const { client, id, calls } = await paired()
    await expect(client.submit(id, { context, prompt: 'local id' })).rejects.toThrow('invalid_project_chat_target')
    await expect(client.projectChat(id, { cwd })).resolves.toEqual(snapshot)
    await expect(client.projectChat(id, { cwd, rootId })).resolves.toEqual(snapshot)
    const child = { rootId, conversationId: childId }
    await expect(client.projectHistory(id, { cwd, ...child, before: 2 })).resolves.toEqual(page)
    await expect(client.projectHistory(id, { cwd, rootId, conversationId: randomUUID() })).rejects.toThrow('invalid_project_chat_target')
    await expect(client.projectHistory(id, { cwd: '/different', ...target })).rejects.toThrow('invalid_project_chat_target')
    await expect(client.submit(id, { context: { ...context, externalSessionId: 'native' }, prompt: 'invalid' })).rejects.toThrow('invalid_project_chat_target')
    await expect(client.submit(id, { context: { ...context, projectChat: { rootId: childId, conversationId: childId } },
      prompt: 'wrong owner' })).rejects.toThrow('invalid_project_chat_target')
    const receipt = await client.submit(id, { context: { ...context, projectChat: child }, prompt: 'follow up', mode: 'queue' })
    expect(receipt.context).toEqual({ ...context, projectChat: child })
    expect(receipt.status).toBe('recorded')
    expect(calls.map(call => call.op)).toEqual(['projectChat', 'projectChat', 'projectHistory', 'projectSubmit'])
    expect(calls[0]).not.toHaveProperty('rootId')
    expect(calls[1]).toMatchObject({ cwd, rootId })
    expect(calls[2]).toMatchObject({ cwd, ...child, before: 2 })
    expect(calls[3]).toMatchObject({ intentId: receipt.intentId, mode: 'queue', knownLogId: 'fixture-log' })
    expect(JSON.parse(String(calls[3].detail))).toEqual({ cwd, providerId: 'codex', prompt: 'follow up', projectChat: child })
    await client.disconnect(id)
    await client.connect(id)
    await expect(client.projectHistory(id, { cwd, ...target })).rejects.toThrow('invalid_project_chat_target')
  })

  it('keeps lost delivery fenced to the same root and never retries a project send as an ordinary draft', async () => {
    const { client, id, calls } = await paired(() => { throw new Error('reply lost') })
    await client.projectChat(id, { cwd })
    const receipt = await client.submit(id, { context, prompt: 'send once' })
    expect(receipt).toMatchObject({ context, connectionId: id, status: 'unknown' })
    expect(await client.intents(id)).toEqual([receipt])
    await expect(client.submit(id, { context: { cwd, providerId: 'codex' }, prompt: 'ordinary' })).rejects.toThrow('unknown_receipts_pending')
    expect(calls.map(call => call.op)).toEqual(['projectChat', 'projectSubmit'])
  })

  it('leaves no unknown fence on a definite unsupported response', async () => {
    const { client, id, calls } = await paired(() => ({ error: 'unknown_op' }))
    await client.projectChat(id, { cwd })
    await expect(client.submit(id, { context, prompt: 'unsupported' })).rejects.toThrow('desktop_remote_unknown_op')
    expect(await client.intents(id)).toEqual([])
    expect(calls.map(call => call.op)).toEqual(['projectChat', 'projectSubmit'])
  })

  it.each(['session_run_active', 'provider_authenticating', 'capacity_exceeded', 'command_payload_conflict'])(
    'keeps the draft recoverable after an explicit %s refusal', async error => {
      let refused = true
      const { client, id } = await paired(() => refused ? { error } : { runId: randomUUID(), status: 'recorded' })
      await client.projectChat(id, { cwd })
      await expect(client.submit(id, { context, prompt: 'first' })).rejects.toThrow(error)
      expect(await client.intents(id)).toEqual([])
      refused = false
      await expect(client.submit(id, { context, prompt: 'retry' })).resolves.toMatchObject({ status: 'recorded' })
    })

  it('keeps the unresolved phone receipt when a later attempt is explicitly refused', async () => {
    let first = true
    const { client, id } = await paired(() => {
      if (first) { first = false; throw new Error('reply_lost') }
      return { error: 'session_run_active' }
    })
    const input = {
      target: (await client.executionTargets())[0], phonePeerFingerprint: 'a'.repeat(64),
      phoneIntentId: randomUUID(), payloadHash: 'b'.repeat(64),
      request: { op: 'projectSubmit', detail: JSON.stringify({ ...context, prompt: 'phone' }) }
    }
    expect(await client.mobileSubmit(input)).toEqual({ error: 'target_delivery_unknown' })
    const [receipt] = await client.intents(id)
    expect(await client.mobileSubmit(input)).toEqual({ error: 'target_delivery_unknown' })
    expect(await client.intents(id)).toMatchObject([{ intentId: receipt.intentId, status: 'unknown' }])
  })

  it('forwards projectSubmit only with its owner, preserving the phone receipt and host binding', async () => {
    const { client, id, calls } = await paired()
    const peer = (await client.executionTargets())[0]
    const detail = JSON.stringify({ ...context, prompt: 'phone' })
    const phoneIntentId = randomUUID()
    const input = { target: peer, phonePeerFingerprint: 'a'.repeat(64), phoneIntentId, payloadHash: 'b'.repeat(64),
      request: { op: 'projectSubmit', detail, intentId: phoneIntentId, knownLogId: 'log', mode: 'queue' } }
    await expect(client.mobileSubmit({ ...input, target: { id, binding: '0'.repeat(64) } })).rejects.toThrow('execution_target_binding_changed')
    await expect(client.mobileSubmit({ ...input, request: { ...input.request, op: 'submit' } })).rejects.toThrow('invalid_project_chat_target')
    await expect(client.mobileSubmit({ ...input, request: { ...input.request, detail: JSON.stringify({ ...context, resume: 'native' }) } })).rejects.toThrow('invalid_project_chat_target')
    await expect(client.mobileSubmit(input)).resolves.toMatchObject({ status: 'recorded' })
    await expect(client.mobileSubmit(input)).resolves.toMatchObject({ status: 'duplicate' })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ op: 'projectSubmit', detail, knownLogId: 'log', mode: 'queue' })
    const [receipt] = await client.intents(id)
    expect(calls[0].intentId).toBe(receipt.intentId)
    expect(receipt.intentId).not.toBe(phoneIntentId)
    expect(receipt).toMatchObject({ context, origin: { phoneIntentId, targetBinding: peer.binding } })
  })

  it('resolves a lost phone receipt after terminal cleanup and restart without creating another execution', async () => {
    const runId = randomUUID()
    let hostId: string
    const fixture = await setup({ subscribeResponse: request => request.known ? new Promise(() => {}) :
      statusSnapshot(hostId, { runs: [statusRun(runId, { cwd, sessionKey: rootId, provider: 'codex', lifecycle: 'settled' })] })
    })
    hostId = fixture.host.hostId
    let client = fixture.client
    onTestFinished(async () => { await client.dispose(); await rm(fixture.directory, { recursive: true, force: true }) })
    const { connection: { id } } = await client.pair({ label: 'Target', ssh, invitation: fixture.invitation })
    await client.finishPairing(id)
    await client.connect(id)
    const target = (await client.executionTargets())[0]
    const original = fixture.tlsRequest.getMockImplementation()!
    const admitted = new Map<string, string>()
    fixture.tlsRequest.mockImplementation(async options => {
      const request = options.request as { op: string; intentId: string; detail: string }
      if (request.op === 'intentStatusAtLog') return admitted.has(request.intentId)
        ? { intent: { runId, state: 'settled' } } : { error: 'unknown_intent' }
      if (request.op !== 'projectSubmit') return original(options)
      if (admitted.has(request.intentId)) return admitted.get(request.intentId) === request.detail
        ? { runId, status: 'duplicate' } : { error: 'command_payload_conflict' }
      admitted.set(request.intentId, request.detail)
      return { runId, status: 'recorded' }
    })
    const phoneIntentId = randomUUID()
    const phone = { target, phonePeerFingerprint: 'a'.repeat(64), phoneIntentId, knownLogId: 'fixture-log' }
    const detail = JSON.stringify({ ...context, prompt: 'original' })
    const input = { ...phone, payloadHash: 'b'.repeat(64), request: {
      op: 'projectSubmit', intentId: phoneIntentId, knownLogId: phone.knownLogId, detail
    } }
    await expect(client.mobileSubmit(input)).resolves.toMatchObject({ status: 'recorded', runId })
    await expect(client.runStatus(id, runId)).resolves.toMatchObject({ state: 'settled' })
    expect(await client.intents(id)).toEqual([])
    await client.dispose()
    client = new DesktopRemoteClient({ directory: fixture.directory, encrypt, decrypt },
      { openTunnel: fixture.openTunnel, tlsRequest: fixture.tlsRequest, openLane: fixture.openLane })
    await client.connect(id)
    await expect(client.mobileIntentStatus(phone)).resolves.toEqual({ intent: { runId, state: 'settled' } })
    await expect(client.mobileIntentStatus({ ...phone, phonePeerFingerprint: 'd'.repeat(64) })).rejects.toThrow('unknown_intent')
    await expect(client.mobileSubmit(input)).resolves.toMatchObject({ status: 'duplicate', runId })
    expect(admitted.size).toBe(1)
    await client.runStatus(id, runId)
    await expect(client.mobileSubmit({ ...input, payloadHash: 'e'.repeat(64),
      request: { ...input.request, detail: JSON.stringify({ ...context, prompt: 'different' }) }
    })).rejects.toThrow('intent_payload_conflict')
    expect(admitted.size).toBe(1)
    expect(await client.intents(id)).toEqual([])
  })

  it('keeps wake controls on the host ID while trace and answer IDs retain their own formats', async () => {
    const { client, id, calls } = await paired()
    const wake = 'ab4051da-bd90-5bec-8687-25578b2814bd'
    await expect(client.trace(id, context, wake)).rejects.toThrow('invalid_run_id')
    await client.answer(id, wake, { questionId: 'q', runId: 'run-task-abc', behavior: 'cancelled' })
    await client.stop(id, wake)
    expect(calls.find(item => item.op === 'answerQuestion')).toMatchObject({
      runId: wake, response: { runId: wake, questionId: 'q' }, answerId: expect.stringMatching(/^[a-f0-9]{8}-[a-f0-9]{4}-4/)
    })
    expect(calls.find(item => item.op === 'stop')).toMatchObject({ runId: wake })
  })

  it('accepts wake IDs on active turns only, never as project or task identities', () => {
    const wake = 'ab4051da-bd90-5bec-8687-25578b2814bd'
    const versions = { ...snapshot, activeRunId: wake, tasks: [{ ...snapshot.tasks[0], activeRunId: wake }] }
    expect(projectSnapshot(versions, { cwd })).toEqual(versions)
    expect(() => projectSnapshot({ ...snapshot, rootId: wake }, { cwd })).toThrow('invalid_project_chat_response')
    expect(() => projectSnapshot({ ...snapshot, tasks: [{ ...snapshot.tasks[0], conversationId: wake }] }, { cwd }))
      .toThrow('invalid_project_chat_response')
    for (const activeRunId of [wake.toUpperCase(), wake.replace('-5bec-', '-1bec-'), wake.replace('-8687-', '-0687-')]) {
      expect(() => projectSnapshot({ ...snapshot, activeRunId }, { cwd })).toThrow('invalid_project_chat_response')
    }
  })

  it('rejects foreign snapshots and non-public or non-advancing history', () => {
    const query = { cwd, ...target, before: 2 }
    const verified = { ...page, pageComplete: true }
    expect(projectHistoryPage(verified, query)).toEqual(verified)
    expect(() => projectHistoryPage({ ...page, pageComplete: 'true' }, query)).toThrow('invalid_history_response')
    expect(() => projectHistoryPage({ ...page, completeness: 'complete' }, query)).toThrow('invalid_history_response')
    expect(() => projectHistoryPage({ ...verified, offset: 0, totalTurns: 1, hasOlder: false }, { cwd, ...target }))
      .toThrow('invalid_history_response')
    const versions = { ...snapshot, historyRevision: 5, tasks: [{ ...snapshot.tasks[0], historyRevision: 3 }] }
    expect(projectSnapshot(versions, query)).toEqual(versions)
    expect(() => projectSnapshot({ ...snapshot, historyRevision: -1 }, query)).toThrow('invalid_project_chat_response')
    expect(() => projectSnapshot({ ...snapshot, tasks: [{ ...snapshot.tasks[0], historyRevision: 0.2 }] }, query))
      .toThrow('invalid_project_chat_response')
    expect(() => projectSnapshot({ ...snapshot, cwd: '/different' }, query)).toThrow('invalid_project_chat_response')
    expect(() => projectSnapshot({ ...snapshot, rootId: randomUUID() }, query)).toThrow('invalid_project_chat_response')
    expect(() => projectHistoryPage({ ...page, source: 'trace_archive' }, query)).toThrow('invalid_history_response')
    expect(() => projectHistoryPage({ ...page, turns: [], offset: 2 }, query)).toThrow('invalid_history_response')
    expect(() => projectHistoryPage({ ...page, turns: [{ ...page.turns[0], items: [{ kind: 'reasoning', text: 'private' }] }] }, query)).toThrow('invalid_history_response')
  })

  it('keeps same-folder queues for the parent, child and ordinary draft distinct', () => {
    const rows = [rootId, childId, null].map((sessionKey, index) => ({
      sessionKey, runId: String(index), lifecycle: 'queued', provider: 'codex', profile: null, cwd, intentSeq: index
    })) as unknown as import('../../shared/orchestration-subscribe').SubscribeActiveRunRow[]
    expect(sessionQueueRows(rows, context).map(row => row.runId)).toEqual(['0'])
    expect(sessionQueueRows(rows, { ...context, projectChat: { rootId, conversationId: childId } }).map(row => row.runId)).toEqual(['1'])
  })
})
