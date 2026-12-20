import { afterEach, describe, expect, it, vi } from 'vitest'
import { startMcpBaseServer, MCP_SERVER_ALIASES, MCP_SERVER_NAME, type McpBaseServer, type McpBaseServerOptions } from './base-server'
import { createSessionCredentialRegistry, type SessionCredentialScope } from './session-credential-registry'
import { createToolGroupRegistry, type AgentCallerIdentity, type ToolGroup } from './tool-group'

const scope: SessionCredentialScope = {
  sessionKey: 'session-a',
  providerSessionKey: 'provider-a',
  providerId: 'codex',
  groups: ['history.read']
}

const caller: AgentCallerIdentity = {
  sessionKey: 'session-a',
  providerSessionKey: 'provider-a',
  providerId: 'codex',
  runId: 'run-1',
  hop: 0,
  grantId: 'grant-1'
}

function historyGroup(overrides: Partial<ToolGroup> = {}): ToolGroup {
  return {
    id: 'history.read',
    schemaVersion: 3,
    access: 'read',
    tools: [{
      name: 'scry_thread_read',
      description: 'Read frozen history',
      inputSchema: { type: 'object', additionalProperties: false, properties: { itemId: { type: 'string' } } },
      annotations: { readOnlyHint: true }
    }],
    limits: { perRun: 20, perMinute: 6, maxConcurrent: 2, timeoutMs: 200 },
    providers: {},
    handle: async ({ args }) => ({ content: [{ type: 'text', text: JSON.stringify({ args }) }] }),
    ...overrides
  }
}

interface Harness {
  server: McpBaseServer
  credential: string
  groups: ReturnType<typeof createToolGroupRegistry>
  registry: ReturnType<typeof createSessionCredentialRegistry>
  limits: Array<{ kind: string; reason?: string; group?: string; runId?: string }>
}

const open: Harness[] = []

async function harness(options: {
  groups?: ToolGroup[]
  scope?: Partial<SessionCredentialScope>
  resolveCaller?: McpBaseServerOptions['resolveCaller']
  extra?: Partial<McpBaseServerOptions>
} = {}): Promise<Harness> {
  const registry = createSessionCredentialRegistry()
  const groups = createToolGroupRegistry()
  for (const group of options.groups ?? [historyGroup()]) groups.register(group)
  const credentialScope = { ...scope, ...options.scope }
  const { credential } = registry.issue(credentialScope)
  const limits: Harness['limits'] = []
  const server = await startMcpBaseServer({
    credentials: registry,
    groups,
    resolveCaller: options.resolveCaller ?? (({ credentialHash }) => {
      const record = registry.resolve(credential)
      return record && record.credentialHash === credentialHash
        ? { ok: true, caller, groups: record.groups }
        : { ok: false, code: 'unknown_credential' }
    }),
    onLimitHit: (hit) => limits.push(hit),
    ...options.extra
  })
  const result = { server, credential, groups, registry, limits }
  open.push(result)
  return result
}

function post(server: McpBaseServer, body: unknown, init: { credential?: string; headers?: Record<string, string> } = {}): Promise<Response> {
  return fetch(server.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(init.credential === '' ? {} : { Authorization: `Bearer ${init.credential ?? ''}` }),
      ...init.headers
    },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  })
}

const request = (method: string, params?: unknown, id: number | string = 1): Record<string, unknown> =>
  ({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })

afterEach(async () => {
  await Promise.all(open.splice(0).map((item) => item.server.close()))
})

describe('MCP base server', () => {
  it('answers initialize under the shared server name and keeps the history alias', async () => {
    const { server, credential } = await harness()
    const response = await post(server, request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } }), { credential })
    const payload = await response.json() as { result: { serverInfo: { name: string }; instructions: string } }

    expect(response.status).toBe(200)
    expect(payload.result.serverInfo.name).toBe(MCP_SERVER_NAME)
    expect(payload.result.instructions).toContain(MCP_SERVER_ALIASES[0])
  })

  it('refuses a request without the credential, with a foreign Host or with an Origin header', async () => {
    const { server } = await harness()

    expect((await post(server, request('tools/list'), { credential: '' })).status).toBe(403)
    expect((await post(server, request('tools/list'), { headers: { Origin: 'http://evil.test' } })).status).toBe(403)
    expect((await post(server, request('tools/list'), { headers: { Host: 'evil.test' } })).status).toBe(403)
    expect((await post(server, request('tools/list'), { credential: 'f'.repeat(64) })).status).toBe(401)
  })

  it('lists only the granted tools, with the group and schema version in _meta', async () => {
    const { server, credential } = await harness()
    const response = await post(server, request('tools/list'), { credential })
    const payload = await response.json() as { result: { tools: Array<{ name: string; _meta: Record<string, unknown> }> } }

    expect(payload.result.tools.map((tool) => tool.name)).toEqual(['scry_thread_read'])
    expect(payload.result.tools[0]._meta).toEqual({ group: 'history.read', schemaVersion: 3, readOnly: true })
  })

  it('hides a granted group whose Provider record says unavailable', async () => {
    const { server, credential } = await harness({ groups: [historyGroup({ providers: { codex: 'unavailable' } })] })
    const response = await post(server, request('tools/list'), { credential })
    const payload = await response.json() as { result: { tools: unknown[] } }
    expect(payload.result.tools).toEqual([])
  })

  it('runs a granted tool through the group handler and returns its content', async () => {
    const handle = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'read' }] }))
    const { server, credential } = await harness({ groups: [historyGroup({ handle })] })
    const response = await post(server, request('tools/call', { name: 'scry_thread_read', arguments: { itemId: 'x' } }), { credential })
    const payload = await response.json() as { result: { content: Array<{ text: string }> } }

    expect(response.status).toBe(200)
    expect(payload.result.content[0].text).toBe('read')
    expect(handle).toHaveBeenCalledWith(expect.objectContaining({ args: { itemId: 'x' }, group: 'history.read', seq: 1 }))
  })

  it('rejects a tool that the granted groups do not expose', async () => {
    const { server, credential, limits } = await harness()
    const response = await post(server, request('tools/call', { name: 'scry_session_send' }), { credential })
    const payload = await response.json() as { error: { data: { code: string } } }

    expect(payload.error.data.code).toBe('unknown_tool')
    expect(limits.map((hit) => hit.kind)).toEqual(['unknown_tool'])
  })

  it('clears the tool deadline after a successful call', async () => {
    const timeoutMs = 12_345
    const schedule = vi.spyOn(globalThis, 'setTimeout')
    const clear = vi.spyOn(globalThis, 'clearTimeout')
    try {
      const { server, credential } = await harness({
        groups: [historyGroup({ limits: { ...historyGroup().limits, timeoutMs } })]
      })
      const response = await post(server, request('tools/call', { name: 'scry_thread_read' }), { credential })
      expect(await response.json()).toHaveProperty('result')
      const deadline = schedule.mock.results[schedule.mock.calls.findIndex(([, delay]) => delay === timeoutMs)]?.value
      expect(deadline).toBeDefined()
      expect(clear).toHaveBeenCalledWith(deadline)
    } finally {
      schedule.mockRestore()
      clear.mockRestore()
    }
  })

  it('evicts inactive run budgets and sequences without resetting active ones', async () => {
    let at = 0
    let runId = 'old-run'
    const handle = vi.fn(historyGroup().handle)
    const { server, credential } = await harness({
      groups: [historyGroup({ handle })],
      extra: { now: () => at },
      resolveCaller: () => ({ ok: true, caller: { ...caller, runId }, groups: ['history.read'] })
    })
    const call = async () => {
      const response = await post(server, request('tools/call', { name: 'scry_thread_read' }), { credential })
      expect(await response.json()).toHaveProperty('result')
    }
    await call()
    at += 23 * 60 * 60_000
    runId = 'active-run'
    await call()
    at += 2 * 60 * 60_000
    await call()
    runId = 'old-run'
    await call()
    expect(handle.mock.calls.map(([ctx]) => ctx.seq)).toEqual([1, 1, 2, 1])
  })

  it('answers a timeout instead of holding the request open', async () => {
    const { server, credential } = await harness({
      groups: [historyGroup({ handle: () => new Promise(() => {}) })]
    })
    const started = Date.now()
    const response = await post(server, request('tools/call', { name: 'scry_thread_read' }), { credential })
    const payload = await response.json() as { error: { data: { code: string } } }

    expect(payload.error.data.code).toBe('timeout')
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('refuses a call when the group is already at its concurrency cap, and counts the hit', async () => {
    let release: () => void = () => {}
    const { server, credential, limits } = await harness({
      groups: [historyGroup({
        limits: { perRun: 20, perMinute: 6, maxConcurrent: 1, timeoutMs: 2_000 },
        handle: () => new Promise((resolve) => { release = () => resolve({ content: [{ type: 'text', text: 'done' }] }) })
      })]
    })
    const first = post(server, request('tools/call', { name: 'scry_thread_read' }, 1), { credential })
    await new Promise((resolve) => setTimeout(resolve, 100))
    const second = await post(server, request('tools/call', { name: 'scry_thread_read' }, 2), { credential })
    const payload = await second.json() as { error: { data: { code: string } } }

    expect(payload.error.data.code).toBe('busy')
    release()
    expect((await first).status).toBe(200)
    expect(limits).toEqual([expect.objectContaining({ kind: 'busy', group: 'history.read', runId: 'run-1' })])
  })

  it('enforces the per-run and per-minute group limits with one observable counter', async () => {
    const { server, credential, limits } = await harness({
      groups: [historyGroup({ limits: { perRun: 2, perMinute: 1, maxConcurrent: 4, timeoutMs: 500 } })]
    })
    const call = (id: number) => post(server, request('tools/call', { name: 'scry_thread_read' }, id), { credential })

    expect((await call(1)).status).toBe(200)
    const limited = await call(2)
    const payload = await limited.json() as { error: { data: { code: string } } }
    expect(payload.error.data.code).toBe('rate_limited')
    expect(limits.map((hit) => hit.kind)).toEqual(['rate_limited'])
  })

  it('refuses a request body over the 32 KiB limit before parsing it', async () => {
    const { server, credential } = await harness()
    const response = await post(server, request('tools/call', { name: 'scry_thread_read', arguments: { pad: 'x'.repeat(33 * 1024) } }), { credential })
    expect(response.status).toBe(413)
  })

  it('rejects a non-POST method and a foreign path', async () => {
    const { server, credential } = await harness()
    const get = await fetch(server.url, { headers: { Authorization: `Bearer ${credential}` } })
    expect(get.status).toBe(405)
    const wrongPath = await fetch(server.url.replace('/mcp', '/other'), { method: 'POST', headers: { Authorization: `Bearer ${credential}` }, body: '{}' })
    expect(wrongPath.status).toBe(405)
  })

  it('stops serving and reports unavailable once closed', async () => {
    const { server, credential } = await harness()
    await server.close()
    expect(server.isAvailable()).toBe(false)
    await expect(post(server, request('tools/list'), { credential })).rejects.toThrow()
  })

  it('refuses a credential the registry no longer holds even when attribution would accept it', async () => {
    const { server, credential, registry, limits } = await harness()
    registry.revokeSession('session-a')
    expect((await post(server, request('tools/list'), { credential })).status).toBe(401)
    expect(limits).toEqual([{ kind: 'unauthorized', reason: 'unknown_credential' }])
  })

  it('reports expired reason without leaking the credential when an idle token hits 401', async () => {
    let current = 1_000
    const registry = createSessionCredentialRegistry({ now: () => current, idleTtlMs: 1_000 })
    const groups = createToolGroupRegistry()
    groups.register(historyGroup())
    const { credential } = registry.issue(scope)
    const limits: Harness['limits'] = []
    const server = await startMcpBaseServer({
      credentials: registry,
      groups,
      resolveCaller: () => ({ ok: false, code: 'expired' }),
      onLimitHit: (hit) => limits.push(hit)
    })
    open.push({ server, credential, groups, registry, limits })

    current += 2_000
    expect((await post(server, request('tools/list'), { credential })).status).toBe(401)
    expect(limits).toEqual([{ kind: 'unauthorized', reason: 'expired' }])
    expect(JSON.stringify(limits)).not.toContain(credential)
  })
})
