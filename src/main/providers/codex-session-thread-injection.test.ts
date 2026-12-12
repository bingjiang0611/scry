import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const appServer = vi.hoisted(() => ({
  created: [] as Array<{ args: string[]; env: Record<string, string> }>
}))

vi.mock('./codex-app-server', () => ({
  CodexAppServerResponseError: class extends Error {},
  CodexAppServerClient: class {
    shutdown = vi.fn(async () => {})
    close = vi.fn()
    request = vi.fn(async () => ({}))
    start = vi.fn(async () => {})
    private readonly loadedThreads = new Set<string>()
    noteLoadedThread(threadId: string) { this.loadedThreads.add(threadId) }
    hasLoadedThread(threadId: string) { return this.loadedThreads.has(threadId) }
    constructor(options: { args: string[]; env: Record<string, string> }) {
      appServer.created.push({ args: options.args, env: options.env })
    }
    get pid() { return 4242 }
  }
}))

vi.mock('../claude-locate', () => ({
  resolveRuntimeCliBin: () => '/bin/codex',
  runtimeCliEnv: () => ({}),
  shellEnv: () => ({})
}))

import { createCodexClientPool } from './codex-client-pool'
import { codexAccess, codexThreadParams } from './codex-protocol'
import { prepareOrchestrationInjection, type OrchestrationInjection } from './orchestration-injection'
import type { HistoryReaderConnection } from '../conversation-history-reader'

const homes: string[] = []
function home(): string {
  const directory = mkdtempSync(join(tmpdir(), 'scry-codex-thread-'))
  homes.push(directory)
  return directory
}

afterEach(() => {
  while (homes.length > 0) rmSync(homes.pop()!, { recursive: true, force: true })
  appServer.created.length = 0
})

const CREDENTIAL = 'b'.repeat(64)
const URL = 'http://127.0.0.1:43219/mcp'

function injection(credential = CREDENTIAL): Promise<OrchestrationInjection> {
  return prepareOrchestrationInjection({
    providerId: 'codex',
    providerSessionKey: 'provider-a',
    url: URL,
    credential,
    revoke: () => 0
  })
}

describe('Codex thread-level orchestration config', () => {
  // The credential follows the Provider session, so a thread resumed after an app-server
  // restart must carry the session's current server too; otherwise the tools gate fails closed.
  it('carries the session server in both thread/start and thread/resume', async () => {
    const prepared = await injection()
    const access = codexAccess('default')
    const threadConfig = { mcp_servers: prepared.serverConfig() }
    const start = codexThreadParams({ cwd: '/repo', access, threadConfig })
    const resume = codexThreadParams({ resume: 'thread-1', cwd: '/repo', access, threadConfig })

    expect(start.method).toBe('thread/start')
    const config = start.params.config as { mcp_servers: Record<string, Record<string, unknown>> }
    expect(config.mcp_servers.scry_mcp).toMatchObject({
      url: URL,
      http_headers: { Authorization: `Bearer ${CREDENTIAL}` }
    })
    expect(resume.method).toBe('thread/resume')
    expect(resume.params).toHaveProperty('config', threadConfig)
  })

  it('keeps the credential out of the app-server argv and env', async () => {
    const pool = createCodexClientPool({ homeDir: home() })
    pool.getClient(undefined, [], undefined, undefined, undefined, await injection())

    expect(appServer.created).toHaveLength(1)
    const { args, env } = appServer.created[0]
    expect(args.join('\n')).not.toContain(CREDENTIAL)
    expect(Object.values(env).join('\n')).not.toContain(CREDENTIAL)
    expect(args.join('\n')).not.toContain('scry_mcp')
  })

  it('reuses one app-server across runs of one session even when the run reader differs', async () => {
    const pool = createCodexClientPool({ homeDir: home() })
    const prepared = await injection()
    const first: HistoryReaderConnection = { url: 'http://127.0.0.1:1/mcp', token: 'one', snapshotId: 's1' }
    const second: HistoryReaderConnection = { url: 'http://127.0.0.1:2/mcp', token: 'two', snapshotId: 's2' }

    pool.getClient(undefined, [], undefined, undefined, first, prepared)
    pool.getClient(undefined, [], undefined, undefined, second, prepared)

    expect(appServer.created).toHaveLength(1)
  })

  it('opens a new app-server when the session credential changes', async () => {
    const pool = createCodexClientPool({ homeDir: home() })
    pool.getClient(undefined, [], undefined, undefined, undefined, await injection())
    pool.getClient(undefined, [], undefined, undefined, undefined, await injection('c'.repeat(64)))

    expect(appServer.created).toHaveLength(2)
  })

  it('keeps the per-run history reader when no session injection exists', async () => {
    const pool = createCodexClientPool({ homeDir: home() })
    const reader: HistoryReaderConnection = { url: 'http://127.0.0.1:1/mcp', token: 'legacy-token', snapshotId: 's1' }

    pool.getClient(undefined, [], undefined, undefined, reader)
    pool.getClient(undefined, [], undefined, undefined, { ...reader, snapshotId: 's2' })

    expect(appServer.created).toHaveLength(2)
    expect(appServer.created[0].env.SCRY_HISTORY_READER_TOKEN).toBe('legacy-token')
  })
})
