import { describe, expect, it, vi } from 'vitest'
import { ExecutionTargetRouter, executionTargetPayloadHash } from './execution-targets'

const peer = 'a'.repeat(64)
const target = { id: 'connection-id', binding: 'b'.repeat(64) }
const response = { projects: [{ path: '/mac2/project', label: 'project' }] }

function router(client = {
  executionTargets: vi.fn(async () => [{ ...target, hostId: 'mac2', label: 'Mac2', state: 'connected' as const }]),
  mobileRequest: vi.fn(async () => response),
  mobileSubmit: vi.fn(async (_input: { payloadHash: string; request: Record<string, unknown> }) => ({ runId: 'run', status: 'recorded' })),
  mobileIntentStatus: vi.fn(async () => ({ intent: { runId: 'run', state: 'recorded' } }))
}) {
  let authorized = true
  return {
    client,
    revoke: () => { authorized = false },
    router: new ExecutionTargetRouter({ authorizePeer: (value) => {
      if (value !== peer || !authorized) throw new Error('device_not_authorized')
    }, client, gateway: { hostId: 'mac1', label: 'Mac1' } })
  }
}

describe('execution target production dispatcher', () => {
  it('returns frozen discovery metadata and excludes no-op local routing', async () => {
    const fixture = router()
    await expect(fixture.router.discovery(peer)).resolves.toEqual({ executionTargets: {
      version: 1, gateway: { hostId: 'mac1', label: 'Mac1' },
      targets: [{ ...target, hostId: 'mac2', label: 'Mac2', state: 'connected' }]
    } })
  })

  it('rejects revoked peers, changed bindings, recursive routes, and desktop authority before transport', async () => {
    const client = {
      executionTargets: vi.fn(async () => []),
      mobileRequest: vi.fn(async (value: { id: string; binding: string }) => {
        if (value.binding !== target.binding) throw new Error('execution_target_binding_changed')
        return response
      }),
      mobileSubmit: vi.fn(async () => ({ runId: 'run', status: 'recorded' })),
      mobileIntentStatus: vi.fn(async () => ({ intent: { runId: 'run', state: 'recorded' } }))
    }
    const fixture = router(client)
    await expect(fixture.router.dispatch(peer, { op: 'target', target: { ...target, binding: 'c'.repeat(64) }, request: { op: 'projects' } })).rejects.toThrow('execution_target')
    await expect(fixture.router.dispatch(peer, { op: 'target', target, request: { op: 'target', target, request: { op: 'projects' } } })).rejects.toThrow('invalid_target_request')
    await expect(fixture.router.dispatch(peer, { op: 'target', target, request: { op: 'desktopDirectory', query: {} } })).rejects.toThrow('invalid_target_request')
    client.mobileRequest.mockClear()
    fixture.revoke()
    await expect(fixture.router.discovery(peer)).rejects.toThrow('device_not_authorized')
    expect(client.mobileRequest).not.toHaveBeenCalled()
  })

  it('forwards approved mobile operations with a binding stamp and rejects desktop directory selection', async () => {
    const fixture = router()
    await expect(fixture.router.dispatch(peer, { op: 'target', target, request: { op: 'projects' } })).resolves.toEqual({ ...response, executionTarget: target })
    await expect(fixture.router.dispatch(peer, { op: 'target', target, request: { op: 'desktopWorkbench', query: {} } })).rejects.toThrow('invalid_target_request')
    expect(fixture.client.mobileRequest).toHaveBeenCalledWith(target, { op: 'projects' }, expect.any(Function))
  })

  it('forwards validated subscribe frames and excludes local-only fields', async () => {
    const fixture = router()
    const request = { op: 'subscribe', views: ['detail'], session: { sessionKey: 'mac2-session' },
      known: { hostId: 'mac2', logId: 'log-a', seq: 9 }, waitMs: 25_000 }
    await expect(fixture.router.dispatch(peer, { op: 'target', target, request })).resolves.toHaveProperty('executionTarget', target)
    expect(fixture.client.mobileRequest).toHaveBeenLastCalledWith(target,
      { ...request, subscriptionId: expect.stringMatching(/^[a-f0-9]{32}$/) }, expect.any(Function))
    fixture.client.mobileRequest.mockClear()
    for (const invalid of [{ subscriptionId: 'a'.repeat(32) }, { detailWatch: 'open' }, { trackedRunIds: ['run-private'] }, { waitMs: 25_001 }, { session: { sessionKey: '' } },
      { known: { hostId: 'mac1', logId: 'log-a', seq: -1 } }, { deviceLabel: 'spoofed' }]) {
      await expect(fixture.router.dispatch(peer, { op: 'target', target, request: { ...request, ...invalid } }))
        .rejects.toThrow('invalid_target_request')
    }
    expect(fixture.client.mobileRequest).not.toHaveBeenCalled()
  })

  it('forwards explicit file downloads without widening the workspace browser or allowing writes', async () => {
    const fixture = router()
    const request = { op: 'fileDownload', query: { action: 'open', cwd: '/mac2/project', target: 'http://127.0.0.1:49732/bolder-v1.html?x=1' } }
    await expect(fixture.router.dispatch(peer, { op: 'target', target, request })).resolves.toHaveProperty('executionTarget', target)
    expect(fixture.client.mobileRequest).toHaveBeenLastCalledWith(target, request, expect.any(Function))
    for (const changed of [{ write: true }, { method: 'POST' }]) {
      await expect(fixture.router.dispatch(peer, { op: 'target', target, request: { ...request, query: { ...request.query, ...changed } } })).rejects.toThrow('invalid_request')
    }
    fixture.client.mobileRequest.mockClear()
    await expect(fixture.router.dispatch(peer, { op: 'target', target, request: { ...request, query: { ...request.query, target: 'http://example.com/' } } })).rejects.toThrow('invalid_local_url')
    expect(fixture.client.mobileRequest).not.toHaveBeenCalled()
  })

  it('preserves mobile history byte budgets and the authorized workspace root', async () => {
    const fixture = router()
    const page = { op: 'historyPage', agentProfileId: 'profile-b', providerId: 'pi', cwd: '/mac2/project', externalSessionId: 'session', cursor: 0, limit: 256 * 1024 }
    await fixture.router.dispatch(peer, { op: 'target', target, request: page })
    expect(fixture.client.mobileRequest).toHaveBeenLastCalledWith(target, page, expect.any(Function))
    await expect(fixture.router.dispatch(peer, { op: 'target', target, request: { ...page, limit: 256 * 1024 + 1 } })).rejects.toThrow('invalid_target_request')
    const root = { op: 'workspace', query: { action: 'list', cwd: '/mac2/project', path: '' } }
    await fixture.router.dispatch(peer, { op: 'target', target, request: root })
    expect(fixture.client.mobileRequest).toHaveBeenLastCalledWith(target, root, expect.any(Function))
  })

  // A forwarded turns page carries the host's signed source-version token
  // (4*64 + 1 + 32 hex chars + 5 ':' = 294). Binding it to 256 bytes rejected
  // every real page, so a name-conflict lookup could never page a target's
  // history past the first window.
  it('forwards the 294-char signed history snapshot and still bounds it', async () => {
    const fixture = router()
    const hex = 'a'.repeat(64)
    const snapshot = [hex, hex, '0', hex, hex, 'b'.repeat(32)].join(':')
    expect(snapshot.length).toBe(294)
    const page = { op: 'historyTurnsPage', historyScope: 'session', agentProfileId: null, providerId: 'pi',
      cwd: '/mac2/project', externalSessionId: 'session', before: 4, limit: 3, snapshot }
    await fixture.router.dispatch(peer, { op: 'target', target, request: page })
    expect(fixture.client.mobileRequest).toHaveBeenLastCalledWith(target, page, expect.any(Function))
    await expect(fixture.router.dispatch(peer, { op: 'target', target,
      request: { ...page, snapshot: 'a'.repeat(513) } })).rejects.toThrow('invalid_target_request')
  })

  it('treats a question ID named target as answer data, not routing authority', async () => {
    const fixture = router()
    const request = { op: 'answerQuestion', runId: 'run', answerId: 'answer', response: { requestId: 'question', answers: { target: ['Mac2'] } } }
    await expect(fixture.router.dispatch(peer, { op: 'target', target, request })).resolves.toHaveProperty('executionTarget', target)
    await expect(fixture.router.dispatch(peer, { op: 'target', target, request: { ...request, deviceLabel: 'spoofed phone' } })).rejects.toThrow('invalid_target_request')
  })

  it('canonicalizes routing JSON so restart key order does not change the durable payload', async () => {
    const fixture = router()
    const request = { op: 'submit', intentId: '123e4567-e89b-42d3-a456-426614174000', detail: '{"providerId":"pi","cwd":"/project"}' }
    await fixture.router.dispatch(peer, { op: 'target', target, request })
    await fixture.router.dispatch(peer, { op: 'target', target, request: { ...request, detail: '{"cwd":"/project","providerId":"pi"}' } })
    const [first, second] = fixture.client.mobileSubmit.mock.calls.map((call) => call[0])
    expect(first.payloadHash).toBe(second.payloadHash)
    expect(first.request).toEqual(second.request)
  })

  it('routes project opens, scoped history and submits to the selected machine through distinct capabilities', async () => {
    const fixture = router()
    const rootId = '123e4567-e89b-42d3-a456-426614174000'
    const address = { rootId, conversationId: rootId }
    const cwd = '/mac2/project'
    const send = (request: Record<string, unknown>) => fixture.router.dispatch(peer, { op: 'target', target, request })
    await send({ op: 'projectChat', cwd })
    await send({ op: 'projectHistory', cwd, ...address, before: 6 })
    await expect(send({ op: 'projectHistory', cwd, ...address, before: -1 })).rejects.toThrow('invalid_target_request')
    await expect(send({ op: 'projectChat', cwd, rootId: 'bad' })).rejects.toThrow('invalid_target_request')
    expect(fixture.client.mobileRequest).toHaveBeenCalledTimes(2)
    const detail = JSON.stringify({ cwd, providerId: 'codex', prompt: 'go', projectChat: address })
    const request = { op: 'projectSubmit', intentId: rootId, detail }
    await send(request)
    const normalized = { ...request, detail: JSON.stringify({
      cwd, projectChat: { conversationId: rootId, rootId }, prompt: 'go', providerId: 'codex'
    }) }
    expect(fixture.client.mobileSubmit).toHaveBeenCalledWith(expect.objectContaining({
      target, phonePeerFingerprint: peer, phoneIntentId: rootId,
      request: normalized, payloadHash: executionTargetPayloadHash(normalized)
    }))
    expect(fixture.client.mobileRequest).toHaveBeenCalledTimes(2)
  })

  it('uses the upstream UUID and stable payload hash for submit while stripping authority metadata', async () => {
    const fixture = router()
    const request = { op: 'submit', intentId: '123e4567-e89b-42d3-a456-426614174000', detail: '{"cwd":"/project","providerId":"claude"}' }
    await fixture.router.dispatch(peer, { op: 'target', target, request })
    expect(fixture.client.mobileSubmit).toHaveBeenCalledWith(expect.objectContaining({
      target, phonePeerFingerprint: peer, phoneIntentId: request.intentId,
      payloadHash: executionTargetPayloadHash(request), request
    }))
  })

  it('passes the expected log to the actual submit and receipt routes', async () => {
    const fixture = router()
    const intentId = '123e4567-e89b-42d3-a456-426614174000'
    const request = { op: 'submitAtLog', intentId, knownLogId: 'expected-log', detail: '{"cwd":"/project"}' }
    await fixture.router.dispatch(peer, { op: 'target', target, request })
    expect(fixture.client.mobileSubmit).toHaveBeenCalledWith(expect.objectContaining({ request }))
    await fixture.router.dispatch(peer, { op: 'target', target,
      request: { op: 'intentStatusAtLog', intentId, knownLogId: 'expected-log' } })
    expect(fixture.client.mobileIntentStatus).toHaveBeenCalledWith(expect.objectContaining({
      phoneIntentId: intentId, knownLogId: 'expected-log'
    }))
    await expect(fixture.router.dispatch(peer, { op: 'target', target,
      request: { op: 'submitAtLog', intentId, detail: request.detail } })).rejects.toThrow('invalid_target_request')
  })

  it('forwards only the read-only desktop info capability probe and rejects privileged desktop queries', async () => {
    const fixture = router()
    await fixture.router.dispatch(peer, { op: 'target', target, request: { op: 'desktop', query: { kind: 'info' } } })
    expect(fixture.client.mobileRequest).toHaveBeenCalledWith(target, { op: 'desktop', query: { kind: 'info' } }, expect.any(Function))
    fixture.client.mobileRequest.mockClear()
    for (const query of [
      { kind: 'directory' }, { kind: 'workbench' }, { kind: 'history' }, { kind: 'trace' },
      { kind: 'info', extra: true }, { kind: 'info', settledTail: true }
    ]) {
      await expect(fixture.router.dispatch(peer, { op: 'target', target, request: { op: 'desktop', query } }))
        .rejects.toThrow('invalid_target_request')
    }
    await expect(fixture.router.dispatch(peer, { op: 'target', target, request: { op: 'desktop' } })).rejects.toThrow('invalid_target_request')
    expect(fixture.client.mobileRequest).not.toHaveBeenCalled()
  })

  it('accepts legacy and detail-qualified provider requests with bounded fields', async () => {
    const fixture = router()
    const requests = [
      { op: 'providers' },
      { op: 'providers', detail: 'metadata' },
      { op: 'providers', detail: 'selected', providerId: 'claude', cwd: '/mac2/project', agentProfileId: 'profile-b' },
      { op: 'providers', detail: 'selected', providerId: 'claude', cwd: '/mac2/project' }
    ]
    for (const request of requests) {
      await fixture.router.dispatch(peer, { op: 'target', target, request })
      expect(fixture.client.mobileRequest).toHaveBeenLastCalledWith(target, request, expect.any(Function))
    }
    fixture.client.mobileRequest.mockClear()
    for (const request of [
      { op: 'providers', detail: 'full' },
      { op: 'providers', detail: null },
      { op: 'providers', detail: 'selected', providerId: 'claude' },
      { op: 'providers', detail: 'selected', cwd: '/mac2/project' },
      { op: 'providers', detail: 'selected', providerId: '', cwd: '/mac2/project' },
      { op: 'providers', providerId: 'claude\0x' },
      { op: 'providers', cwd: '/mac2/project', extra: true }
    ]) {
      await expect(fixture.router.dispatch(peer, { op: 'target', target, request })).rejects.toThrow('invalid_target_request')
    }
    expect(fixture.client.mobileRequest).not.toHaveBeenCalled()
  })

  it('forwards queued submit, tool panels, session delete and includeBackground turns', async () => {
    const fixture = router()
    const intentId = '123e4567-e89b-42d3-a456-426614174000'
    const submit = { op: 'submitAtLog', intentId, knownLogId: 'expected-log', detail: '{"cwd":"/project"}', mode: 'queue' }
    await fixture.router.dispatch(peer, { op: 'target', target, request: submit })
    expect(fixture.client.mobileSubmit).toHaveBeenCalledWith(expect.objectContaining({ request: submit }))
    await fixture.router.dispatch(peer, { op: 'target', target, request: { ...submit, op: 'submit', knownLogId: undefined } })
    await expect(fixture.router.dispatch(peer, { op: 'target', target, request: { ...submit, mode: 'steer' } })).rejects.toThrow('invalid_target_request')

    const panel = { op: 'toolPanel', kind: 'mcpTrust', providerId: 'claude' }
    await fixture.router.dispatch(peer, { op: 'target', target, request: panel })
    expect(fixture.client.mobileRequest).toHaveBeenLastCalledWith(target, panel, expect.any(Function))
    for (const request of [
      { op: 'toolPanel', kind: 'analytics', rangeDays: 30 },
      { op: 'toolPanel', kind: 'llmPerformance' }
    ]) await fixture.router.dispatch(peer, { op: 'target', target, request })
    for (const request of [
      { op: 'toolPanel', kind: 'analytics', rangeDays: 14 },
      { op: 'toolPanel', kind: 'llmPerformance', rangeDays: 7 },
      { op: 'toolPanel', kind: 'mcpTrust' },
      { op: 'toolPanel', panel: 'analytics' },
      { op: 'toolPanel', kind: 'unknown' }
    ]) {
      await expect(fixture.router.dispatch(peer, { op: 'target', target, request })).rejects.toThrow('invalid_target_request')
    }

    const deletion = { op: 'sessionDelete', request: { providerId: 'claude', cwd: '/mac2/project', externalSessionId: 'session', agentProfileId: 'profile-b', confirmed: true } }
    await fixture.router.dispatch(peer, { op: 'target', target, request: deletion })
    expect(fixture.client.mobileRequest).toHaveBeenLastCalledWith(target, deletion, expect.any(Function))
    for (const request of [
      { op: 'sessionDelete', request: { ...deletion.request, confirmed: false } },
      { op: 'sessionDelete', request: { ...deletion.request, confirmed: undefined } },
      { op: 'sessionDelete', request: { ...deletion.request, providerId: '' } },
      { op: 'sessionDelete', request: { ...deletion.request, extra: true } },
      { op: 'sessionDelete' }
    ]) {
      await expect(fixture.router.dispatch(peer, { op: 'target', target, request })).rejects.toThrow('invalid_target_request')
    }

    const turns = { op: 'historyTurnsPage', historyScope: 'session', agentProfileId: null, providerId: 'pi', cwd: '/mac2/project', externalSessionId: 'session', before: 0, limit: 3, snapshot: 'snap', includeBackground: true }
    await fixture.router.dispatch(peer, { op: 'target', target, request: turns })
    expect(fixture.client.mobileRequest).toHaveBeenLastCalledWith(target, turns, expect.any(Function))
    await expect(fixture.router.dispatch(peer, { op: 'target', target, request: { ...turns, includeBackground: 'yes' } })).rejects.toThrow('invalid_target_request')

    const context = { cwd: '/mac2/project', providerId: 'claude', externalSessionId: 'session' }
    for (const action of [{ kind: 'rename', title: 'renamed' }, { kind: 'pin', pinned: true }, { kind: 'archive', archived: true }]) {
      const request = { op: 'sessionAction', context, action }
      await fixture.router.dispatch(peer, { op: 'target', target, request })
      expect(fixture.client.mobileRequest).toHaveBeenLastCalledWith(target, request, expect.any(Function))
    }
    for (const request of [
      { op: 'sessionAction', context: { ...context, cwd: '' }, action: { kind: 'pin', pinned: true } },
      { op: 'sessionAction', context: { ...context, extra: true }, action: { kind: 'pin', pinned: true } },
      { op: 'sessionAction', context, action: { kind: 'pin', pinned: 'yes' } },
      { op: 'sessionAction', context, action: { kind: 'archive', archived: true, title: 'extra' } },
      { op: 'sessionAction', context, action: { kind: 'delete' } }
    ]) {
      await expect(fixture.router.dispatch(peer, { op: 'target', target, request })).rejects.toThrow('invalid_target_request')
    }
  })
})
