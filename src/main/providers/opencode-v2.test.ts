import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createOpenCodeV2Client } from './opencode-v2'
import { openCodeHookObserverSource, openCodeSafeConfig } from './opencode-server'

const encoder = new TextEncoder()

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function sseResponse(events: unknown[], keepOpen = false): Response {
  return new Response(new ReadableStream({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
      if (!keepOpen) controller.close()
    }
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

const authHeaders = { Authorization: 'Basic test' }

const baseMessages = [
  { id: 'msg_u1', type: 'user', text: 'hello', time: { created: 1 } },
  {
    id: 'msg_a1',
    type: 'assistant',
    time: { created: 2, completed: 3 },
    model: { id: 'model-a', providerID: 'provider' },
    content: [{ type: 'text', text: 'ok' }],
    tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 1, write: 0 } },
    cost: 0.25,
    finish: 'stop'
  }
]

function promptEvents(sessionID: string): unknown[] {
  return [
    { type: 'server.connected', data: {}, id: 'ev0', created: 1 },
    { type: 'session.inbox.enqueued', data: { sessionID, inboxID: 'msg_u1' }, id: 'ev1', created: 2 },
    { type: 'session.inbox.delivered', data: { sessionID, inboxID: 'msg_u1' }, id: 'ev2', created: 3 },
    { type: 'session.step.started', data: { sessionID, assistantMessageID: 'msg_a1' }, id: 'ev3', created: 4 },
    { type: 'session.execution.succeeded', data: { sessionID }, id: 'ev4', created: 5 }
  ]
}

describe('OpenCode v2 client adapter', () => {
  it('creates sessions with v2 permissions/model, maps catalogs, and runs a prompt', async () => {
    const calls: Array<{ method: string; path: string; query: string; body: any }> = []
    const fetchImpl = (async (input: Request | URL) => {
      const request = input instanceof Request ? input : new Request(input)
      const url = new URL(request.url)
      const body = request.method === 'GET' ? undefined : JSON.parse(await request.text())
      calls.push({ method: request.method, path: url.pathname, query: url.search, body })
      if (request.method === 'POST' && url.pathname === '/api/session') {
        return jsonResponse({ data: { id: 'ses_1', location: { directory: '/repo' } } })
      }
      if (request.method === 'GET' && url.pathname === '/api/model') {
        return jsonResponse({ location: { directory: '/repo' }, data: [{ id: 'provider/model-a', modelID: 'model-a', providerID: 'provider', variants: [] }] })
      }
      if (request.method === 'GET' && url.pathname === '/api/skill') {
        return jsonResponse({ location: { directory: '/repo' }, data: [{ id: 's', name: 's', path: '/repo/.agents/skills/s/SKILL.md' }] })
      }
      if (request.method === 'GET' && url.pathname === '/api/event') return sseResponse(promptEvents('ses_1'))
      if (request.method === 'POST' && url.pathname === '/api/session/ses_1/model') return jsonResponse({ data: { id: 'ses_1' } })
      if (request.method === 'POST' && url.pathname === '/api/session/ses_1/prompt') {
        return jsonResponse({ data: { id: 'msg_u1', type: 'user' } })
      }
      if (request.method === 'GET' && url.pathname === '/api/session/ses_1/message') {
        return jsonResponse({ data: baseMessages, cursor: { previous: null, next: null } })
      }
      return jsonResponse({ message: 'unexpected' }, 404)
    }) as typeof globalThis.fetch
    const client: any = createOpenCodeV2Client({ baseUrl: 'http://127.0.0.1:1', directory: '/repo', headers: authHeaders, fetch: fetchImpl })

    const created = await client.session.create({
      directory: '/repo',
      permission: [{ permission: '*', pattern: '*', action: 'ask' }],
      model: { id: 'model-a', providerID: 'provider', variant: 'high' }
    })
    expect(created.data.id).toBe('ses_1')
    const createBody = calls.find((call) => call.path === '/api/session')!.body
    expect(createBody).toMatchObject({
      location: { directory: '/repo' },
      permissions: [{ action: '*', resource: '*', effect: 'ask' }],
      model: { id: 'model-a', providerID: 'provider', variant: 'high' }
    })

    const models = await client.v2.model.list({ location: { directory: '/repo' } })
    expect(models.data.data[0].id).toBe('model-a')
    const skills = await client.v2.skill.list({ location: { directory: '/repo' } })
    expect(skills.data.data[0].location).toBe('/repo/.agents/skills/s/SKILL.md')

    const result = await client.session.prompt({
      sessionID: 'ses_1',
      directory: '/repo',
      model: { providerID: 'provider', modelID: 'model-a' },
      variant: 'high',
      parts: [
        { type: 'text', text: 'hello' },
        { type: 'file', mime: 'text/plain', filename: 'a.txt', url: 'data:text/plain;base64,aGk=' }
      ]
    })
    expect(result.data.info).toMatchObject({
      id: 'msg_a1',
      parentID: 'msg_u1',
      role: 'assistant',
      modelID: 'model-a',
      providerID: 'provider',
      finish: 'stop',
      tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 1, write: 0 } },
      cost: 0.25
    })
    expect(result.data.parts).toEqual([{ type: 'text', text: 'ok', messageID: 'msg_a1' }])
    expect(calls.find((call) => call.path === '/api/session/ses_1/model')!.body).toEqual({
      model: { id: 'model-a', providerID: 'provider', variant: 'high' }
    })
    expect(calls.find((call) => call.path === '/api/session/ses_1/prompt')!.body).toEqual({
      text: 'hello',
      files: [{ uri: 'data:text/plain;base64,aGk=', name: 'a.txt' }]
    })
    expect(calls.filter((call) => call.path === '/api/session/ses_1/message').every((call) => call.query.includes('limit=200'))).toBe(true)
    expect(calls.find((call) => call.path === '/api/session/ses_1/message')!.query).toContain('order=asc')
  })

  it('normalizes v2 events and resolves through v2 reply endpoints', async () => {
    const calls: Array<{ method: string; path: string; body: any }> = []
    const events = [
      { type: 'permission.asked', id: 'ev1', created: 10, data: { id: 'per_1', sessionID: 'ses_1', action: 'shell', resources: ['echo hi'] } },
      {
        type: 'form.created',
        id: 'ev2',
        created: 11,
        data: { form: { id: 'form_1', sessionID: 'ses_1', title: 'Choice', fields: [{ key: 'choice', title: 'Pick', type: 'string', options: [{ value: 'a', label: 'A' }] }] } }
      },
      { type: 'session.tool.input.started', id: 'ev3', created: 12, data: { sessionID: 'ses_1', assistantMessageID: 'msg_a1', id: 'call_1', name: 'shell' } },
      { type: 'session.tool.called', id: 'ev4', created: 13, data: { sessionID: 'ses_1', assistantMessageID: 'msg_a1', id: 'call_1', input: { command: 'echo hi' } } },
      { type: 'session.tool.success', id: 'ev5', created: 14, data: { sessionID: 'ses_1', assistantMessageID: 'msg_a1', id: 'call_1', content: [{ type: 'text', text: 'hi' }] } },
      { type: 'session.text.delta', id: 'ev6', created: 15, data: { sessionID: 'ses_1', assistantMessageID: 'msg_a1', delta: 'ok' } }
    ]
    const fetchImpl = (async (input: Request | URL) => {
      const request = input instanceof Request ? input : new Request(input)
      const url = new URL(request.url)
      const text = request.method === 'GET' ? '' : await request.text()
      const body = text ? JSON.parse(text) : undefined
      calls.push({ method: request.method, path: url.pathname, body })
      if (url.pathname === '/api/event') return sseResponse(events)
      return jsonResponse({ data: true })
    }) as typeof globalThis.fetch
    const client: any = createOpenCodeV2Client({ baseUrl: 'http://127.0.0.1:1', directory: '/repo', headers: authHeaders, fetch: fetchImpl })
    const subscription: any = await client.event.subscribe({ directory: '/repo' })
    const normalized: any[] = []
    for await (const event of subscription.stream) normalized.push(event)
    expect(normalized.map((event) => event.type)).toEqual([
      'permission.v2.asked',
      'question.v2.asked',
      'session.tool.input.started',
      'session.next.tool.called',
      'session.next.tool.success',
      'session.next.text.delta'
    ])
    expect(normalized[0].properties).toMatchObject({ id: 'per_1', sessionID: 'ses_1', action: 'shell' })
    expect(normalized[1].properties.questions[0]).toMatchObject({ question: 'Pick', options: [{ label: 'A' }], multiple: false })
    expect(normalized[3].properties).toMatchObject({ callID: 'call_1', tool: 'shell', input: { command: 'echo hi' } })
    expect(normalized[4].properties).toMatchObject({ callID: 'call_1', tool: 'shell', result: [{ type: 'text', text: 'hi' }] })
    await client.v2.session.permission.reply({ sessionID: 'ses_1', requestID: 'per_1', reply: 'once' })
    await client.v2.session.question.reply({ sessionID: 'ses_1', requestID: 'form_1', questionV2Reply: { answers: [['a']] } })
    await client.v2.session.question.reject({ sessionID: 'ses_1', requestID: 'form_1' })
    expect(calls).toEqual([
      { method: 'GET', path: '/api/event', body: undefined },
      { method: 'POST', path: '/api/session/ses_1/permission/per_1/reply', body: { decision: 'once' } },
      { method: 'POST', path: '/api/session/ses_1/form/form_1/reply', body: { answer: { choice: 'a' } } },
      { method: 'DELETE', path: '/api/session/ses_1/form/form_1', body: undefined }
    ])
  })

  it('translates through-boundary forks and pins message pagination budget', async () => {
    const calls: Array<{ method: string; path: string; query: string; body: any }> = []
    const rows = [
      { id: 'msg_u1', type: 'user', text: 'one', time: { created: 1 } },
      { id: 'msg_a1', type: 'assistant', time: { created: 2 }, content: [{ type: 'text', text: 'a1' }] },
      { id: 'msg_u2', type: 'user', text: 'two', time: { created: 3 } }
    ]
    const fetchImpl = (async (input: Request | URL) => {
      const request = input instanceof Request ? input : new Request(input)
      const url = new URL(request.url)
      const body = request.method === 'GET' ? undefined : JSON.parse(await request.text())
      calls.push({ method: request.method, path: url.pathname, query: url.search, body })
      if (url.pathname === '/api/session/ses_1/message') {
        const cursor = url.searchParams.get('cursor')
        return jsonResponse({ data: cursor ? [] : rows, cursor: { previous: null, next: null } })
      }
      if (url.pathname === '/api/session/ses_1/fork') return jsonResponse({ data: { id: 'ses_2' } })
      return jsonResponse({ message: 'unexpected' }, 404)
    }) as typeof globalThis.fetch
    const client: any = createOpenCodeV2Client({ baseUrl: 'http://127.0.0.1:1', directory: '/repo', headers: authHeaders, fetch: fetchImpl })
    const forked = await client.session.fork({ sessionID: 'ses_1', messageID: 'msg_a1' })
    expect(forked.data.id).toBe('ses_2')
    expect(calls.find((call) => call.path === '/api/session/ses_1/fork')!.body).toEqual({ before: 'msg_u2' })
  })
})

describe('OpenCode v2 host config and observer', () => {
  it('writes v2 config shape for plugins, skills and MCP servers', () => {
    const execution = {
      cwd: '/repo',
      fingerprint: 'fp',
      env: {},
      targets: [
        { targetId: 't1', name: 'remote', enabled: true, config: { type: 'remote', url: 'http://127.0.0.1:9/mcp', headers: { Authorization: 'Bearer x' }, timeout: 500 } },
        { targetId: 't2', name: 'local', enabled: true, config: { type: 'local', command: 'node', args: ['server.js'], env: { A: '1' } } }
      ]
    }
    const config = openCodeSafeConfig(execution as any, {
      cwd: '/repo',
      instructions: ['/repo/AGENTS.md'],
      skillRoot: '/repo/.agents/skills',
      plugins: [],
      pluginFingerprint: 'p',
      fingerprint: 'f',
      contentFingerprint: 'c'
    }, '/tmp/scry-hook-observer', ['/tmp/plugin.mjs'], 'v2')
    expect(config).toEqual({
      mcp: {
        servers: {
          remote: {
            type: 'remote',
            url: 'http://127.0.0.1:9/mcp',
            headers: { Authorization: 'Bearer x' },
            timeout: { startup: 500, catalog: 500, execution: 500 }
          },
          local: {
            type: 'local',
            command: ['node', 'server.js'],
            environment: { A: '1' }
          }
        }
      },
      instructions: ['/repo/AGENTS.md'],
      skills: ['/repo/.agents/skills'],
      plugins: ['/tmp/scry-hook-observer']
    })
  })

  it('exports a v2 setup hook and records execute hook events', async () => {
    const root = await mkdtemp(join(tmpdir(), 'scry-oc-v2-hooks-'))
    try {
      const trace = join(root, 'trace.jsonl')
      const plugin = join(root, 'observer.mjs')
      await writeFile(plugin, openCodeHookObserverSource(trace), { mode: 0o600 })
      const module = await import(`${pathToFileURL(plugin).href}?v2=${Date.now()}`)
      expect(module.default.id).toBe('scry-hook-observer')
      const registrations: Record<string, (input: unknown) => Promise<void>> = {}
      await module.default.setup({
        tool: {
          hook: async (name: string, callback: (input: unknown) => Promise<void>) => {
            registrations[name] = callback
          }
        }
      })
      await registrations['execute.before']!({ tool: 'shell', sessionID: 'ses_1', agent: 'build', messageID: 'msg_1', id: 'call_1', input: {} })
      await registrations['execute.after']!({ tool: 'shell', sessionID: 'ses_1', agent: 'build', messageID: 'msg_1', id: 'call_1', input: {}, status: 'completed', result: {} })
      const records = (await readFile(trace, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
      expect(records).toEqual([
        expect.objectContaining({ stage: 'hook_started', sessionId: 'ses_1', callId: 'call_1', tool: 'shell' }),
        expect.objectContaining({ stage: 'hook_response', sessionId: 'ses_1', callId: 'call_1', tool: 'shell' })
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
