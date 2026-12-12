import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * One run must reach its thread through one app-server. The pool keys a client by the
 * Provider session (the orchestration credential), so every request a run makes has to
 * carry that injection; a request that omits it resolves a different key, starts a second
 * app-server, and the Provider answers `thread not found` for a thread the first one owns.
 */
const appServer = vi.hoisted(() => ({
  request: vi.fn(),
  start: vi.fn(),
  onNotification: vi.fn(),
  onRequest: vi.fn(),
  failureForCurrentGeneration: vi.fn(),
  shutdown: vi.fn(),
  options: [] as Array<Record<string, unknown>>
}))

vi.mock('./codex-app-server', () => ({
  CodexAppServerResponseError: class extends Error {},
  CodexAppServerClient: class {
    request = appServer.request
    requestRunning = appServer.request
    start = appServer.start
    onNotification = appServer.onNotification
    onRequest = appServer.onRequest
    failureForCurrentGeneration = appServer.failureForCurrentGeneration
    shutdown = appServer.shutdown
    pid = 123
    private readonly loadedThreads = new Set<string>()
    noteLoadedThread(threadId: string) { this.loadedThreads.add(threadId) }
    hasLoadedThread(threadId: string) { return this.loadedThreads.has(threadId) }
    constructor(options: Record<string, unknown>) {
      appServer.options.push(options)
    }
    close() {}
  }
}))

vi.mock('../claude-locate', () => ({
  resolveRuntimeCliBin: () => '/bin/codex',
  runtimeCliEnv: () => ({}),
  shellEnv: () => ({})
}))

import { createCodexAdapter } from './codex'
import { ORCHESTRATION_SERVER_NAME } from './orchestration-injection'
import type { OrchestrationInjection } from './orchestration-injection'

function orchestration(): OrchestrationInjection {
  return {
    tier: 'in-memory',
    serverName: ORCHESTRATION_SERVER_NAME,
    url: 'http://127.0.0.1:1/mcp',
    credential: 'credential-for-this-session',
    serverConfig: () => ({
      [ORCHESTRATION_SERVER_NAME]: {
        url: 'http://127.0.0.1:1/mcp',
        http_headers: { Authorization: 'Bearer credential-for-this-session' },
        enabled: true,
        startup_timeout_sec: 10,
        tool_timeout_sec: 35
      }
    }),
    env: () => ({ SCRY_MCP_URL: 'http://127.0.0.1:1/mcp', SCRY_MCP_TOKEN: 'credential-for-this-session' }),
    extraArgs: () => ({}),
    configFragment: () => ({}),
    releaseKey: () => 'credential-for-this-session',
    dispose: async () => {}
  }
}

describe('a run with a session injection stays on one app-server', () => {
  beforeEach(() => {
    appServer.options.length = 0
    appServer.request.mockReset()
    appServer.start.mockReset().mockResolvedValue(undefined)
    appServer.onNotification.mockReset()
    appServer.onRequest.mockReset().mockReturnValue(() => {})
    appServer.failureForCurrentGeneration.mockReset().mockReturnValue(new Promise(() => {}))
    appServer.shutdown.mockReset().mockResolvedValue(undefined)
  })

  it('sends turn/start through the app-server that opened the thread', async () => {
    let notify: ((method: string, params: unknown) => void) | undefined
    appServer.onNotification.mockImplementation((listener: (method: string, params: unknown) => void) => {
      notify = listener
      return () => {}
    })
    appServer.request.mockImplementation(async (method: string, params: unknown) => {
      if (method === 'account/read') return { account: { type: 'chatgpt' } }
      if (method === 'thread/start') return { thread: { id: 'thread-1' }, model: 'reported-model' }
      if (method === 'mcpServerStatus/list') {
        const threadId = (params as { threadId: string }).threadId
        // A thread is only known to the app-server that created it.
        if (threadId !== 'thread-1') throw new Error(`thread not found: ${threadId}`)
        return { data: [{ name: ORCHESTRATION_SERVER_NAME, serverInfo: { name: 'scry' }, tools: { scry_thread_read: {} } }] }
      }
      if (method === 'turn/start') {
        const threadId = (params as { threadId: string }).threadId
        if (threadId !== 'thread-1') throw new Error(`thread not found: ${threadId}`)
        notify?.('turn/completed', { threadId, turn: { status: 'completed' } })
        return { turn: { id: 'turn-1' } }
      }
      throw new Error(`unexpected request: ${method}`)
    })

    const adapter = createCodexAdapter()
    const run = adapter.run({
      runId: 'run-1',
      prompt: 'hello',
      cwd: '/repo',
      attachments: [],
      emit: () => {},
      orchestration: orchestration()
    })
    await run.promise

    expect(appServer.options).toHaveLength(1)
  })
})
