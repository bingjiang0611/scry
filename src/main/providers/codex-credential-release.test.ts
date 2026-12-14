import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createSessionCredentialRegistry } from '../../daemon/mcp/session-credential-registry'
import { startDaemonInjectionService } from '../../daemon/mcp/injection-service'
import { createProcessSessionObserver } from '../../daemon/provider-session-recording'
import { createCodexClientPool } from './codex-client-pool'

vi.mock('../claude-locate', () => ({ runtimeCliEnv: () => ({}), shellEnv: () => ({}) }))

it('revokes the adopted credential immediately when the pool releases the first turn', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'scry-codex-release-'))
  const executable = join(cwd, 'codex')
  const fixture = new URL('./fixtures/codex-app-server.mjs', import.meta.url)
  await writeFile(executable, `#!${process.execPath}\nimport(${JSON.stringify(fixture.href)})\n`, { mode: 0o700 })
  vi.stubEnv('SCRY_CODEX_PATH', executable)
  vi.stubEnv('SCRY_CODEX_SOURCE_HOME', join(cwd, '.codex'))
  const credentials = createSessionCredentialRegistry({})
  const log: string[] = []
  const service = await startDaemonInjectionService({ credentials, log: line => log.push(line) })
  const sessions = createProcessSessionObserver(() => undefined)
  const pool = createCodexClientPool({ homeDir: cwd, sessions })
  try {
    const from = { sessionKey: 'run', providerSessionKey: 'temporary', providerId: 'codex' as const }
    const injection = (await service.ensure(from))!
    const client = pool.getClient(cwd, [], undefined, undefined, undefined, injection)
    const { thread } = await client.request<{ thread: { id: string } }>('thread/start', { cwd })
    expect(thread.id).toBe('thread-1')
    pool.noteLoadedThread(client, thread.id)
    const completed = new Promise<unknown>(resolve => client.onNotification((name, params) => {
      if (name === 'turn/completed') resolve(params)
    }))
    await client.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'hello' }] })
    expect(await completed).toMatchObject({ threadId: thread.id, turn: { status: 'completed' } })
    expect(service.adopt(from, { sessionKey: thread.id, providerSessionKey: 'native:' + thread.id })).toBe(1)
    expect(credentials.peek(injection.credential)?.record.providerSessionKey).toBe('native:thread-1')
    await pool.shutdownClient(client)
    expect(credentials.peek(injection.credential)).toBeUndefined()
    await vi.waitFor(() => expect(log.join(' ')).toMatch(/daemon\.mcp-revoke scope=provider.*revoked=1/))
    expect(log.join(' ')).not.toContain(injection.credential)
    expect(log.join(' ')).not.toContain(cwd)
  } finally {
    vi.unstubAllEnvs()
    await pool.closeAll()
    await service.shutdown()
    await rm(cwd, { recursive: true, force: true })
  }
})
