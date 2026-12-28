import { rm } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { setup, ssh, statusSnapshot } from './desktop-client-fixtures'
import { REMOTE_PROTOCOL_VERSION } from '../../shared/desktop-remote'
import { DesktopStatusSubscription } from './desktop-client-session-catalog'

describe('DesktopRemoteClient session catalog bindings', () => {
  it('keeps a verified project identity through native adoption without promoting other managed sessions', async () => {
    const root = '77777777-7777-4777-8777-777777777777'
    const row = { sessionKey: root, conversationId: root, cwd: '/repo', ts: 44, title: 'Goal', revSeq: 1,
      pendingQuestions: 1, provider: 'codex', profile: null, archivedAt: null, pinnedAt: null,
      activeRunId: 'running', catalog: { nativeSessionId: 'native' } }
    const read = async (sessions: unknown[]) => {
      const sub = new DesktopStatusSubscription({ hostId: 'host',
        read: async query => query.known ? new Promise<never>(() => {}) : statusSnapshot('host', { sessions }),
        onChange: () => {}
      })
      try { await sub.open(); return sub.sessions() } finally { sub.close() }
    }
    const [main] = await read([{ ...row, projectMain: true }])
    expect(main).toMatchObject({ sessionId: root, projectMain: true, externalSessionId: 'native', pendingQuestions: 1 })
    expect((await read([row]))[0]).not.toHaveProperty('projectMain')
    await expect(read([{ ...row, projectMain: true, conversationId: 'different' }])).rejects.toThrow('invalid_subscribe_session')
  })

  it('accepts the real composite connection id when focus enters or leaves a session', async () => {
    const viewed = vi.fn()
    const attention = { baseline: vi.fn(), catalog: vi.fn(() => []), viewed, disconnect: vi.fn(), forget: vi.fn() }
    const fixture = await setup({ attention })
    try {
      const pending = await fixture.client.pair({ label: 'Attention', ssh, invitation: fixture.invitation })
      const context = { cwd: '/workspace', providerId: 'pi', externalSessionId: 'native-session' }
      await fixture.client.setViewedSession(pending.connection.id, context)
      await fixture.client.setViewedSession(pending.connection.id, null)
      expect(viewed).toHaveBeenNthCalledWith(1, pending.connection.id, context)
      expect(viewed).toHaveBeenNthCalledWith(2, pending.connection.id, null)
    } finally { await fixture.client.dispose(); await rm(fixture.directory, { recursive: true, force: true }) }
  })

  it('preserves catalog projectCwd on worktree sessions and pinnedAt/removedProjectPaths on catalog snapshots', async () => {
    const parked = new Promise<never>(() => {})
    const fixture = await setup({
      catalogSnapshot: () => ({
        revision: 'a'.repeat(32),
        info: { kind: 'info', protocol: REMOTE_PROTOCOL_VERSION, hostId: fixture.host.hostId, execution: 'canonical', subscribe: 1, projectActions: true },
        projects: [{ path: '/repo/trade-telemetry', label: 'Trade Telemetry', pinnedAt: 42 }],
        removedProjectPaths: ['/repo/removed'],
        providers: []
      }),
      subscribeResponse: (request) => request.known ? parked : statusSnapshot(fixture.host.hostId, {
        sessions: [{
          sessionKey: 'wt-session', provider: 'codex', profile: null,
          cwd: '/userData/worktrees/hash/4c2ad716-bf6d823388ef',
          conversationId: null, title: null, ts: 100, pinnedAt: null, archivedAt: null,
          activeRunId: null, pendingQuestions: 0, revSeq: 1,
          catalog: { nativeSessionId: 'wt-native', projectCwd: '/repo/trade-telemetry', preview: 'worktree task', runtimeProvider: 'codex_cli' }
        }]
      })
    })
    try {
      const pending = await fixture.client.pair({ label: 'Worktree', ssh, invitation: fixture.invitation })
      await fixture.client.finishPairing(pending.connection.id)
      await fixture.client.connect(pending.connection.id)
      const catalog = await fixture.client.catalog(pending.connection.id)
      expect(catalog.projectActions).toBe(true)
      expect(catalog.projects).toEqual([{ path: '/repo/trade-telemetry', label: 'Trade Telemetry', pinnedAt: 42 }])
      expect(catalog.removedProjectPaths).toEqual(['/repo/removed'])
      expect(catalog.sessions).toMatchObject([{
        sessionId: 'wt-session',
        externalSessionId: 'wt-native',
        cwd: '/userData/worktrees/hash/4c2ad716-bf6d823388ef',
        projectCwd: '/repo/trade-telemetry'
      }])
    } finally { await fixture.client.dispose(); await rm(fixture.directory, { recursive: true, force: true }) }
  })
})
