import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSessionCredentialRegistry } from './session-credential-registry'
import { createToolGroupRegistry } from './tool-group'
import { startSessionInjectionHost, type SessionInjectionHost } from './session-injection-host'
import { startMcpBaseServer, type McpBaseServer } from './base-server'
import { createHistoryGroup, createHistorySnapshotStore } from './groups/history'
import { memoryHistoryReaderSource } from '../../main/conversation-history-reader'

const hosts: SessionInjectionHost[] = []
const servers: McpBaseServer[] = []
const roots: string[] = []

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.shutdown()))
  await Promise.all(servers.splice(0).map((server) => server.close().catch(() => {})))
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function host(providerRoot = tmpdir(), credentials = createSessionCredentialRegistry()): Promise<{
  host: SessionInjectionHost
  credentials: ReturnType<typeof createSessionCredentialRegistry>
}> {
  const groups = createToolGroupRegistry()
  const snapshots = createHistorySnapshotStore()
  snapshots.keep('run-1', { snapshotId: 'snap-1', source: memoryHistoryReaderSource([]) })
  groups.register(createHistoryGroup(snapshots))
  const started = await startSessionInjectionHost({
    credentials,
    groups,
    privateRoot: providerRoot,
    resolveCaller: ({ credentialHash }) => {
      for (const credential of probe.values()) {
        const record = credentials.resolve(credential)
        if (record && record.credentialHash === credentialHash) {
          return {
            ok: true,
            caller: {
              sessionKey: record.sessionKey,
              providerSessionKey: record.providerSessionKey,
              providerId: record.providerId,
              runId: 'run-1',
              hop: 0,
              grantId: 'grant-1'
            },
            groups: record.groups
          }
        }
      }
      return { ok: false, code: 'unknown_credential' }
    }
  })
  hosts.push(started)
  return { host: started, credentials }
}

/** Credentials this test has seen, so the resolver can find the matching record. */
const probe = new Map<string, string>()

const scope = {
  sessionKey: 'session-a',
  providerSessionKey: 'provider-a',
  providerId: 'codex' as const,
  groups: ['history.read']
}

describe('session injection host', () => {
  it('issues one credential per Provider session and reuses it across runs', async () => {
    const { host: injectionHost, credentials } = await host()
    const first = await injectionHost.ensure(scope)
    const second = await injectionHost.ensure(scope)

    expect(first).toBeDefined()
    expect(first!.credential).toBe(second!.credential)
    expect(credentials.resolve(first!.credential)?.generation).toBe(1)
    expect(injectionHost.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
  })

  it('periodically sweeps the idle credential and disposes its held injection', async () => {
    let at = 0
    const credentials = createSessionCredentialRegistry({ now: () => at, idleTtlMs: 30_000 })
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const { host: injectionHost } = await host(tmpdir(), credentials)
      const stale = (await injectionHost.ensure(scope))!
      const cleaned = vi.fn()
      stale.onDispose!(cleaned)
      at = 20_000
      const fresh = (await injectionHost.ensure({ ...scope, providerSessionKey: 'provider-fresh' }))!
      at = 35_000
      await vi.advanceTimersByTimeAsync(60 * 60_000)
      expect(credentials.peek(stale.credential)).toBeUndefined()
      expect(cleaned).toHaveBeenCalledOnce()
      expect(credentials.peek(fresh.credential)).toBeDefined()
      await injectionHost.shutdown()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('issues a different credential to a different Provider session', async () => {
    const { host: injectionHost } = await host()
    const first = await injectionHost.ensure(scope)
    const second = await injectionHost.ensure({ ...scope, providerSessionKey: 'provider-b' })
    expect(first!.credential).not.toBe(second!.credential)
  })

  it('replaces the credential when the same key is reused with a different grant set', async () => {
    const { host: injectionHost, credentials } = await host()
    const first = await injectionHost.ensure(scope)
    const second = await injectionHost.ensure({ ...scope, groups: ['history.read', 'session'] })

    expect(second!.credential).not.toBe(first!.credential)
    expect(credentials.resolve(first!.credential)).toBeUndefined()
    expect(credentials.resolve(second!.credential)?.groups).toEqual(['history.read', 'session'])
  })

  it('writes no eager private file for Qoder and revokes the credential on release', async () => {
    const root = await mkdtemp(join(tmpdir(), 'scry-injection-host-'))
    roots.push(root)
    const { host: injectionHost, credentials } = await host(root)
    const injection = await injectionHost.ensure({ ...scope, providerId: 'qoder' })

    // Qoder's endpoint now rides the launch's own --mcp-config file, so the host writes none here.
    expect(injection!.extraArgs()).toEqual({})
    expect(await readdir(root)).toEqual([])

    expect(await injectionHost.releaseProviderSession('provider-a')).toBeGreaterThan(0)
    expect(credentials.resolve(injection!.credential)).toBeUndefined()
  })

  it('revokes every Provider session of a deleted session', async () => {
    const { host: injectionHost, credentials } = await host()
    const first = await injectionHost.ensure(scope)
    const second = await injectionHost.ensure({ ...scope, providerSessionKey: 'provider-b' })

    await injectionHost.releaseSession('session-a')

    expect(credentials.resolve(first!.credential)).toBeUndefined()
    expect(credentials.resolve(second!.credential)).toBeUndefined()
  })

  it('keeps serving a tool call after the first run and resolves the current run again', async () => {
    const { host: injectionHost } = await host()
    const injection = await injectionHost.ensure(scope)
    probe.set('provider-a', injection!.credential)
    const call = () => fetch(injectionHost.url!, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${injection!.credential}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    })

    expect((await call()).status).toBe(200)
    expect((await call()).status).toBe(200)
  })

  it('answers unavailable instead of failing when the endpoint is gone', async () => {
    const credentials = createSessionCredentialRegistry()
    const groups = createToolGroupRegistry()
    const server = await startMcpBaseServer({
      credentials,
      groups,
      resolveCaller: () => ({ ok: false, code: 'unknown_credential' })
    })
    servers.push(server)
    await server.close()
    const injectionHost = await startSessionInjectionHost({
      credentials,
      groups,
      server,
      resolveCaller: () => ({ ok: false, code: 'unknown_credential' })
    })
    hosts.push(injectionHost)

    expect(injectionHost.isAvailable()).toBe(false)
    // No endpoint means no URL and no injection: the caller runs the Provider exactly as it
    // would without the tools, which is what keeps a run completing while the base is down.
    expect(injectionHost.url).toBeUndefined()
    expect(await injectionHost.ensure(scope)).toBeUndefined()
  })

  // A fresh run starts before the Provider names its own session, so it is keyed on the App run
  // id. Adoption re-keys that same credential onto the Provider's name. Without it the second
  // turn computes a different scope, takes a second credential, and the pool key derived from it
  // opens a second app-server while the first still holds the thread's writer.
  it('keeps one credential when a fresh run adopts the name its Provider chose', async () => {
    const { host: injectionHost, credentials } = await host()
    const provisional = { sessionKey: 'app-run-1', providerSessionKey: 'psession:app-run-1', providerId: 'codex' as const, groups: ['history.read'] }
    const first = await injectionHost.ensure(provisional)
    expect(first).toBeDefined()

    const adopted = injectionHost.adopt(
      { sessionKey: provisional.sessionKey, providerSessionKey: provisional.providerSessionKey },
      {
        sessionKey: 'psession:native-1',
        providerSessionKey: 'psession:native-1',
        identity: { sessionId: 'native-1', provider: 'codex', profile: null, cwd: undefined }
      }
    )
    expect(adopted).toBe(1)

    // The second turn resumes by the native id and must find the first turn's credential.
    const second = await injectionHost.ensure({
      sessionKey: 'psession:native-1',
      providerSessionKey: 'psession:native-1',
      providerId: 'codex',
      groups: ['history.read']
    })
    expect(second!.credential).toBe(first!.credential)
    expect(credentials.resolve(first!.credential)?.generation).toBe(1)

    // Releasing under the adopted name must still drop the credential the session holds.
    expect(await injectionHost.releaseProviderSession('psession:native-1')).toBeGreaterThan(0)
    expect(credentials.resolve(first!.credential)).toBeUndefined()
    const afterRelease = await injectionHost.ensure({
      sessionKey: 'psession:native-1',
      providerSessionKey: 'psession:native-1',
      providerId: 'codex',
      groups: ['history.read']
    })
    expect(afterRelease!.credential).not.toBe(first!.credential)
  })

  it('answers zero adoption when nothing is held under the provisional name', async () => {
    const { host: injectionHost } = await host()
    expect(injectionHost.adopt(
      { sessionKey: 'never-held', providerSessionKey: 'never-held' },
      { sessionKey: 'psession:native-1', providerSessionKey: 'psession:native-1', identity: { sessionId: 'native-1', provider: 'codex', profile: null, cwd: undefined } }
    )).toBe(0)
  })

  it('revokes everything and stops listening on shutdown', async () => {
    const { host: injectionHost, credentials } = await host()
    const injection = await injectionHost.ensure(scope)
    await injectionHost.shutdown()
    expect(credentials.resolve(injection!.credential)).toBeUndefined()
    expect(injectionHost.isAvailable()).toBe(false)
  })

  it('revives a soft-expired held credential on trusted ensure so a live subprocess keeps working', async () => {
    let current = 1_000
    const credentials = createSessionCredentialRegistry({ now: () => current, idleTtlMs: 30_000 })
    const groups = createToolGroupRegistry()
    const snapshots = createHistorySnapshotStore()
    snapshots.keep('run-1', { snapshotId: 'snap-1', source: memoryHistoryReaderSource([]) })
    groups.register(createHistoryGroup(snapshots))
    const injectionHost = await startSessionInjectionHost({
      credentials,
      groups,
      resolveCaller: ({ credential }) => {
        const record = credentials.resolve(credential)
        return record
          ? {
              ok: true,
              caller: {
                sessionKey: record.sessionKey,
                providerSessionKey: record.providerSessionKey,
                providerId: record.providerId,
                runId: 'run-1',
                hop: 0,
                grantId: 'grant-1'
              },
              groups: record.groups
            }
          : { ok: false, code: 'expired' }
      }
    })
    hosts.push(injectionHost)

    const first = await injectionHost.ensure(scope)
    expect(first).toBeDefined()
    const call = (token: string) => fetch(injectionHost.url!, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    })

    // Idle past the TTL: an unrefreshed MCP call is rejected with 401 and marks the token expired.
    current += 60_000
    expect((await call(first!.credential)).status).toBe(401)
    expect(credentials.peek(first!.credential)?.expired).toBe(true)

    // Starting the next turn via ensure() touches the held credential so the same subprocess token works again.
    const second = await injectionHost.ensure(scope)
    expect(second!.credential).toBe(first!.credential)
    expect((await call(second!.credential)).status).toBe(200)
  })

  it('re-issues a fresh credential instead of poisoning the session when a held credential was swept or revoked', async () => {
    let current = 1_000
    const credentials = createSessionCredentialRegistry({ now: () => current, idleTtlMs: 30_000 })
    const groups = createToolGroupRegistry()
    const snapshots = createHistorySnapshotStore()
    snapshots.keep('run-1', { snapshotId: 'snap-1', source: memoryHistoryReaderSource([]) })
    groups.register(createHistoryGroup(snapshots))
    const injectionHost = await startSessionInjectionHost({
      credentials,
      groups,
      resolveCaller: ({ credential }) => {
        const record = credentials.resolve(credential)
        return record
          ? {
              ok: true,
              caller: {
                sessionKey: record.sessionKey,
                providerSessionKey: record.providerSessionKey,
                providerId: record.providerId,
                runId: 'run-1',
                hop: 0,
                grantId: 'grant-1'
              },
              groups: record.groups
            }
          : { ok: false, code: 'unknown_credential' }
      }
    })
    hosts.push(injectionHost)

    const first = await injectionHost.ensure(scope)
    current += 60_000
    expect(credentials.sweep()).toBe(1)

    const reissued = await injectionHost.ensure(scope)
    expect(reissued).toBeDefined()
    expect(reissued!.credential).not.toBe(first!.credential)
    const response = await fetch(injectionHost.url!, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reissued!.credential}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    })
    expect(response.status).toBe(200)
  })
})
