import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSessionCredentialRegistry } from '../../daemon/mcp/session-credential-registry'
import { startDaemonInjectionService } from '../../daemon/mcp/injection-service'
import { createProcessSessionObserver } from '../../daemon/provider-session-recording'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { environment } = vi.hoisted(() => ({ environment: { value: {} as NodeJS.ProcessEnv } }))
vi.mock('../claude-locate', () => ({ runtimeCliEnv: () => environment.value }))
import { createOpenCodeServerPool } from './opencode-server-pool'

const roots: string[] = []
const children: ChildProcessWithoutNullStreams[] = []

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
  }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture(options: { sessionIdleMs?: number; metadataIdleMs?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'scry opencode pool '))
  roots.push(root)
  const executable = join(root, 'fake-opencode')
  environment.value = { HOME: root, PATH: process.env.PATH }
  await writeFile(executable, `#!${process.execPath}
const http = require('node:http')
process.on('SIGTERM', () => {})
const port = Number(process.argv.find(arg => arg.startsWith('--port=')).slice(7))
http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json')
  const path = req.url.split('?')[0]
  if (req.method === 'POST' && path === '/session') return res.end('{"id":"thread"}')
  if (req.method === 'POST' && path === '/session/thread/message') return res.end('{"info":{"id":"answer"}}')
  res.end('{}')
}).listen(port, '127.0.0.1')
`)
  await chmod(executable, 0o700)
  const cwd = await mkdtemp(join(root, 'workspace-'))
  return { root, executable, cwd, options }
}

// C1: an OpenCode server is a session. One server serves every conversation in one workspace, and
// the pool is the only place that knows when it opened and why it closed.
describe('OpenCode server pool sessions', () => {
  it('revokes the adopted credential immediately when the pool releases the first turn', async () => {
    const credentials = createSessionCredentialRegistry({})
    const log: string[] = []
    const service = await startDaemonInjectionService({ credentials, log: line => log.push(line) })
    const sessions = createProcessSessionObserver(() => undefined)
    const from = { sessionKey: 'run', providerSessionKey: 'temporary', providerId: 'opencode' as const }
    const { executable, cwd } = await fixture()
    const pool = createOpenCodeServerPool(() => executable, undefined, undefined, sessions)
    try {
      const injection = (await service.ensure(from))!
      const state = await pool.serverFor({ providerId: 'opencode', cwd }, undefined, undefined, injection)
      const { data } = await state.client.session.create({ directory: cwd })
      expect(data?.id).toBe('thread')
      const turn = await state.client.session.prompt({
        directory: cwd, sessionID: data!.id, parts: [{ type: 'text', text: 'hello' }]
      })
      expect(turn.data?.info.id).toBe('answer')
      expect(service.adopt(from, { sessionKey: data!.id, providerSessionKey: 'native:' + data!.id })).toBe(1)
      expect(credentials.peek(injection.credential)?.record.providerSessionKey).toBe('native:thread')
      await pool.dispose()
      expect(credentials.peek(injection.credential)).toBeUndefined()
      await vi.waitFor(() => expect(log.join(' ')).toMatch(/daemon\.mcp-revoke scope=provider.*revoked=1/))
      expect(log.join(' ')).not.toContain(injection.credential)
      expect(log.join(' ')).not.toContain(cwd)
    } finally {
      await pool.dispose()
      await service.shutdown()
    }
  })

  it('opens one server per workspace and reports it once', async () => {
    const { executable, cwd, options } = await fixture()
    const opened: Array<[string, string]> = []
    const released: Array<[string, string]> = []
    const pool = createOpenCodeServerPool(
      () => executable,
      undefined,
      undefined,
      {
        onOpened: (key, provider) => opened.push([key, provider]),
        onReleased: (key, reason) => released.push([key, reason])
      },
      options
    )
    const first = await pool.serverFor({ providerId: 'opencode', cwd })
    const second = await pool.serverFor({ providerId: 'opencode', cwd })
    expect(second.pid).toBe(first.pid)
    expect(second.url).toBe(first.url)
    expect(opened).toHaveLength(1)
    expect(opened[0]?.[1]).toBe('opencode')
    await pool.dispose()
    expect(released).toEqual([[cwd, 'shutdown']])
  })

  it('releases an idle server after the C1 window and says why', async () => {
    const { executable, cwd } = await fixture()
    const released: Array<[string, string]> = []
    const pool = createOpenCodeServerPool(
      () => executable,
      undefined,
      undefined,
      { onReleased: (key, reason) => released.push([key, reason]) },
      { sessionIdleMs: 300 }
    )
    pool.lease(cwd)!.release()
    await new Promise((resolve) => setTimeout(resolve, 1_200))
    expect(released.map((entry) => entry[1])).toContain('idle')
    await pool.dispose()
  })

  it('evicts the oldest idle server at the process cap and revokes only its adopted credential', async () => {
    const { executable, cwd } = await fixture()
    const released: Array<[string, string | undefined]> = []
    const pool = createOpenCodeServerPool(
      () => executable,
      undefined,
      undefined,
      { onReleased: (_key, reason, _at, _generation, orchestrationKey) => released.push([reason, orchestrationKey]) },
      { sessionIdleMs: 60_000, maxServers: 1 }
    )
    const injection = (credential: string) => ({
      tier: 'private-file' as const,
      serverName: 'scry_mcp' as const,
      url: 'http://127.0.0.1:1/mcp',
      credential,
      releaseKey: () => `session:${credential}`,
      serverConfig: () => ({}),
      env: () => ({}),
      extraArgs: () => ({}),
      configFragment: () => ({ mcp: { scry_mcp: { type: 'http', url: 'http://127.0.0.1:1/mcp' } } }),
      dispose: async () => {}
    })
    try {
      const first = await pool.serverFor({ providerId: 'opencode', cwd }, undefined, undefined, injection('first'))
      expect(first.pid).toBeDefined()
      const second = await pool.serverFor({ providerId: 'opencode', cwd }, undefined, undefined, injection('second'))
      expect(second.pid).not.toBe(first.pid)
      await vi.waitFor(() => expect(released).toContainEqual(['idle', 'session:first']))
      expect(released.some(([, key]) => key === 'session:second')).toBe(false)
    } finally {
      await pool.dispose()
    }
  })
})
