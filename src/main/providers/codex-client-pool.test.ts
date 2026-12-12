import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSessionCredentialRegistry } from '../../daemon/mcp/session-credential-registry'
import { startDaemonInjectionService } from '../../daemon/mcp/injection-service'
import { createProcessSessionObserver } from '../../daemon/provider-session-recording'

const appServer = vi.hoisted(() => ({
  created: [] as Array<{ pid: number; shutdown: ReturnType<typeof vi.fn> }>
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
    constructor() {
      appServer.created.push(this as unknown as { pid: number; shutdown: ReturnType<typeof vi.fn> })
    }
    get pid() {
      return appServer.created.indexOf(this as never) + 1000
    }
  }
}))

vi.mock('../claude-locate', () => ({
  resolveRuntimeCliBin: () => '/bin/codex',
  runtimeCliEnv: () => ({}),
  shellEnv: () => ({})
}))

import { codexIdleWindowMs, createCodexClientPool } from './codex-client-pool'

const homes: string[] = []
function home(): string {
  const directory = mkdtempSync(join(tmpdir(), 'scry-codex-pool-'))
  homes.push(directory)
  return directory
}

afterEach(() => {
  while (homes.length > 0) rmSync(homes.pop()!, { recursive: true, force: true })
  appServer.created.length = 0
})

// C1: a Codex app-server is a session. The pool is the only place that knows when one opened, which
// thread it carries, and why it was released — so the records come from here, not from log lines.
describe('Codex client pool sessions', () => {
  it('revokes the adopted credential immediately when the pool releases the first turn', async () => {
    const credentials = createSessionCredentialRegistry({})
    const log: string[] = []
    const service = await startDaemonInjectionService({ credentials, log: line => log.push(line) })
    const sessions = createProcessSessionObserver(() => undefined)
    const from = { sessionKey: 'run', providerSessionKey: 'temporary', providerId: 'codex' as const }
    const to = { sessionKey: 'thread', providerSessionKey: 'native' }
    const cwd = home()
    const pool = createCodexClientPool({ homeDir: cwd, sessions })
    try {
      const injection = (await service.ensure(from))!
      await pool.request('turn/start', {}, cwd, [], undefined, undefined, undefined, injection)
      const client = pool.getClient(cwd, [], undefined, undefined, undefined, injection)
      pool.noteLoadedThread(client, 'thread')
      expect(service.adopt(from, to)).toBe(1)
      expect(credentials.peek(injection.credential)?.record.providerSessionKey).toBe('native')
      await pool.shutdownClient(client)
      expect(credentials.peek(injection.credential)).toBeUndefined()
      await vi.waitFor(() => expect(log).toContain('daemon.mcp-revoked scope=provider count=1'))
      expect(log.join(' ')).not.toContain(injection.credential)
    } finally {
      await pool.closeAll()
      await service.shutdown()
    }
  })

  it('opens one client per key and reports it once', () => {
    const reasons: Array<[string, string]> = []
    const opened: Array<[string, string]> = []
    const pool = createCodexClientPool({
      homeDir: home(),
      sessions: {
        onOpened: (key, provider) => opened.push([key, provider]),
        onReleased: (key, reason) => reasons.push([key, reason])
      }
    })
    const first = pool.getClient('/tmp/work-a')
    const second = pool.getClient('/tmp/work-a')
    expect(second).toBe(first)
    expect(appServer.created).toHaveLength(1)
    expect(opened).toHaveLength(1)
    expect(opened[0]?.[1]).toBe('codex')
    expect(reasons).toEqual([])
  })

  it('reports the native thread and the release reason', async () => {
    const native: Array<[string, string]> = []
    const reasons: Array<[string, string]> = []
    const pool = createCodexClientPool({
      homeDir: home(),
      sessions: {
        onNativeSessionId: (key, threadId) => native.push([key, threadId]),
        onReleased: (key, reason) => reasons.push([key, reason])
      }
    })
    const client = pool.getClient('/tmp/work-b')
    pool.recordNativeSession(client, 'thread-42')
    expect(native).toHaveLength(1)
    expect(native[0]?.[1]).toBe('thread-42')
    await pool.closeAll()
    expect(reasons).toHaveLength(1)
    expect(reasons[0]?.[1]).toBe('shutdown')
  })

  it('releases an idle client after the C1 window and says why', async () => {
    vi.useFakeTimers()
    try {
      const reasons: Array<[string, string]> = []
      const pool = createCodexClientPool({
        homeDir: home(),
        idleWindowMs: 1_000,
        sessions: { onReleased: (key, reason) => reasons.push([key, reason]) }
      })
      pool.getClient('/tmp/work-c')
      pool.scheduleClientShutdown(pool.getClient('/tmp/work-c'))
      await vi.advanceTimersByTimeAsync(1_001)
      expect(reasons.map((entry) => entry[1])).toEqual(['idle'])
    } finally {
      vi.useRealTimers()
    }
  })

  // G6: 倒回对话 runs on the process that owns the thread. If the idle deadline can release that
  // process mid-rewind, the revert would either fail or land on a thread nobody owns any more.
  it('G6: keeps the session alive while a rewind runs on it, then restarts the idle clock', async () => {
    vi.useFakeTimers()
    try {
      const reasons: string[] = []
      const pool = createCodexClientPool({
        homeDir: home(),
        idleWindowMs: 1_000,
        sessions: { onReleased: (_key, reason) => reasons.push(reason) }
      })
      const client = pool.getClient('/tmp/work-rewind')
      pool.recordNativeSession(client, 'thread-rewind')
      pool.noteLoadedThread(client, 'thread-rewind')
      // The turn that carried the thread has ended, so the release clock is already running.
      pool.scheduleClientShutdown(client)
      let finish!: () => void
      const rewinding = pool.requestOnOwnedThread('thread-rewind', async (owned) => {
        expect(owned).toBe(client)
        await new Promise<void>((resolve) => { finish = resolve })
        return 'reverted'
      })
      await vi.advanceTimersByTimeAsync(1_500)
      expect(reasons).toEqual([])
      finish()
      await expect(rewinding).resolves.toBe('reverted')
      expect(reasons).toEqual([])
      await vi.advanceTimersByTimeAsync(1_001)
      expect(reasons).toEqual(['idle'])
    } finally {
      vi.useRealTimers()
    }
  })

  // G4: the baseline dropped the global session cap, so a fourth workspace must not cost the first
  // client its process.
  it('G4: opens past eight live clients instead of evicting the least recently used', async () => {
    const reasons: Array<[string, string]> = []
    const pool = createCodexClientPool({
      homeDir: home(),
      sessions: { onReleased: (key, reason) => reasons.push([key, reason]) }
    })
    for (let index = 0; index < 9; index += 1) pool.getClient(`/tmp/work-${index}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(appServer.created).toHaveLength(9)
    expect(reasons).toEqual([])
    await pool.closeAll()
  })

  it('G4: reads the idle window from the capability table and the environment', () => {
    // Codex keeps a resumable native session, so the short window applies.
    expect(codexIdleWindowMs({})).toBe(2 * 60_000)
    // The environment override exists so a test reaches the window without waiting two minutes.
    expect(codexIdleWindowMs({ SCRY_CODEX_IDLE_MS: '60000' })).toBe(60_000)
    expect(codexIdleWindowMs({ SCRY_CODEX_IDLE_MS: 'abc' })).toBe(2 * 60_000)
  })
})
