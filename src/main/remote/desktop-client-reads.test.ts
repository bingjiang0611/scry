import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { DesktopRemoteClient } from './desktop-client'
import { REMOTE_PROTOCOL_VERSION, DESKTOP_HISTORY_CHUNK_BYTES, DESKTOP_HISTORY_MAX_BYTES } from '../../shared/desktop-remote'
import { setup, ssh, statusRun, statusSnapshot, encrypt, decrypt } from './desktop-client-fixtures'

describe('DesktopRemoteClient history, trace and session reads', () => {
  it('reads managed worktree choices through the authenticated host reader without accepting a client path result', async () => {
    const fixture = await setup()
    try {
      const pending = await fixture.client.pair({ label: 'Worktrees', ssh, invitation: fixture.invitation })
      const id = pending.connection.id
      await fixture.client.finishPairing(id)
      await fixture.client.connect(id)
      const request = { cwd: '/workspace', kind: 'branches' as const, query: 'topic' }
      const value = { status: 'unavailable' as const, reason: 'repository unavailable' }
      fixture.tlsRequest.mockResolvedValueOnce({ desktop: { kind: 'workspaceChoices', value } })
      await expect(fixture.client.workspaceChoices(id, request)).resolves.toEqual(value)
      expect(fixture.tlsRequest).toHaveBeenLastCalledWith(expect.objectContaining({ request: {
        protocol: REMOTE_PROTOCOL_VERSION, op: 'desktop', query: { kind: 'workspaceChoices', request }
      } }))
      const available = { status: 'available' as const, data: {
        repositoryId: 'a'.repeat(64), root: '/workspace', revision: 'b'.repeat(64), branch: 'main', head: 'c'.repeat(40),
        dirty: false, writeBlocker: null, commonDirBusy: false, observedAt: 1,
        defaultBase: { kind: 'local' as const, name: 'refs/heads/main', head: 'c'.repeat(40) },
        page: { kind: 'branches' as const, items: [{ kind: 'local' as const, name: 'refs/heads/main', head: 'c'.repeat(40), worktreeIds: [] }] },
        nextCursor: null, limited: false
      } }
      fixture.tlsRequest.mockResolvedValueOnce({ desktop: { kind: 'workspaceChoices', value: available } })
      await expect(fixture.client.workspaceChoices(id, request)).resolves.toEqual(available)
      const withOptions = (extra: object) => {
        const value = { ...available, data: { ...available.data, ...extra } }
        fixture.tlsRequest.mockResolvedValueOnce({ desktop: { kind: 'workspaceChoices', value } })
        return fixture.client.workspaceChoices(id, request)
      }
      const dependencies = { status: 'reused', source: 'cache', files: 1, bytes: 12 }
      await expect(withOptions({ dependencyReuse: false, dependencies: { ...dependencies, path: '/private' } }))
        .resolves.toEqual({ ...available, data: { ...available.data, dependencyReuse: false, dependencies } })
      for (const extra of [{ dependencyReuse: 1 }, { dependencies: { ...dependencies, bytes: -1 } }])
        await expect(withOptions(extra)).rejects.toThrow('invalid_workspace_choices_response')
      fixture.tlsRequest.mockResolvedValueOnce({ desktop: { kind: 'validateWorkspaceBranch', value: { status: 'available', data: { name: 'topic' } } } })
      await expect(fixture.client.validateWorkspaceBranch(id, { cwd: '/workspace', repositoryId: 'a'.repeat(64), name: 'topic' }))
        .resolves.toEqual({ status: 'available', data: { name: 'topic' } })
      fixture.tlsRequest.mockResolvedValueOnce({ desktop: { kind: 'workspaceChoices', value: { status: 'available', data: {
        repositoryId: 'a'.repeat(64), root: '', revision: 'b'.repeat(64), branch: null, head: null,
        dirty: false, writeBlocker: null, commonDirBusy: false, observedAt: 1,
        page: { kind: 'branches', items: [] }, nextCursor: null, limited: false
      } } } })
      await expect(fixture.client.workspaceChoices(id, request)).rejects.toThrow('invalid_workspace_choices_response')
      fixture.tlsRequest.mockResolvedValueOnce({ desktop: { kind: 'workspaceChoices', value: { status: 'invented' } } })
      await expect(fixture.client.workspaceChoices(id, request)).rejects.toThrow('invalid_workspace_choices_response')
    } finally { await fixture.client.dispose(); await rm(fixture.directory, { recursive: true, force: true }) }
  })

  it('reassembles bounded history chunks and rejects malformed or non-progressing pages', async () => {
    const fixture = await setup()
    try {
      const pending = await fixture.client.pair({ label: 'History', ssh, invitation: fixture.invitation })
      const id = pending.connection.id
      await fixture.client.finishPairing(id)
      await fixture.client.connect(id)
      const context = { cwd: '/workspace', providerId: 'pi', externalSessionId: 'session' }
      const history = { historyScope: 'session', turns: [{ userText: 'prompt', items: [{ id: 'event', ts: '2026-10-14', runId: 'run', kind: 'model', stage: 'text', text: 'x'.repeat(DESKTOP_HISTORY_CHUNK_BYTES) }] }], hasOlder: true, before: 5, snapshot: 'stamp', source: 'trace_archive', status: 'available' }
      const result = { kind: 'history', history }
      const bytes = Buffer.from(JSON.stringify(result))
      const first = { kind: 'history_chunk', id: randomUUID(), offset: 0, totalBytes: bytes.length, data: bytes.subarray(0, DESKTOP_HISTORY_CHUNK_BYTES).toString('base64') }
      const second = { ...first, offset: DESKTOP_HISTORY_CHUNK_BYTES, data: bytes.subarray(DESKTOP_HISTORY_CHUNK_BYTES).toString('base64') }
      fixture.tlsRequest.mockResolvedValueOnce({ desktop: first }).mockResolvedValueOnce({ desktop: second })
      const loaded = await fixture.client.history(id, context, 7, 'stamp')
      expect(loaded).toMatchObject(history)
      expect(fixture.tlsRequest).toHaveBeenLastCalledWith(expect.objectContaining({ request: { protocol: REMOTE_PROTOCOL_VERSION, op: 'desktop', query: { kind: 'history', historyScope: 'session', context, before: 7, snapshot: 'stamp', byteChunks: true, images: true, chunk: { id: first.id, offset: DESKTOP_HISTORY_CHUNK_BYTES } } } }))
      // The scope stamp is required even when no byte chunking is needed.
      fixture.tlsRequest.mockResolvedValueOnce({ desktop: result })
      await expect(fixture.client.history(id, context)).resolves.toMatchObject(history)
      fixture.tlsRequest.mockResolvedValueOnce({ desktop: { ...result, history: { ...history, historyScope: undefined } } })
      await expect(fixture.client.history(id, context)).rejects.toThrow('history_scope_unverified')
      for (const invalid of [
        { ...first, id: 'invalid' }, { ...first, totalBytes: DESKTOP_HISTORY_MAX_BYTES + 1 },
        { ...first, totalBytes: 0 }, { ...first, offset: 1 },
        { ...first, data: first.data.slice(1) }, { ...first, data: '!'.repeat(first.data.length) }
      ]) {
        fixture.tlsRequest.mockResolvedValueOnce({ desktop: invalid })
        await expect(fixture.client.history(id, context)).rejects.toThrow('invalid_history_response')
      }
      for (const invalid of [first, { ...second, id: randomUUID() }, { ...second, totalBytes: bytes.length + 1 }, { ...second, data: '' }, result]) {
        fixture.tlsRequest.mockResolvedValueOnce({ desktop: first }).mockResolvedValueOnce({ desktop: invalid })
        await expect(fixture.client.history(id, context)).rejects.toThrow('invalid_history_response')
      }
      fixture.tlsRequest.mockResolvedValueOnce({ desktop: { ...first, totalBytes: 1, data: Buffer.from('{').toString('base64') } })
      await expect(fixture.client.history(id, context)).rejects.toThrow('invalid_history_response')
    } finally { await fixture.client.dispose(); await rm(fixture.directory, { recursive: true, force: true }) }
  })

  it('reassembles bounded live trace chunks with the same context and validation', async () => {
    const fixture = await setup()
    try {
      const pending = await fixture.client.pair({ label: 'Trace', ssh, invitation: fixture.invitation })
      const id = pending.connection.id
      await fixture.client.finishPairing(id)
      await fixture.client.connect(id)
      const context = { cwd: '/workspace', providerId: 'pi', agentProfileId: 'pi:rotom', externalSessionId: 'session' }
      const text = '中文🙂"\n'.repeat(Math.ceil(DESKTOP_HISTORY_CHUNK_BYTES / 8))
      const run = { runId: 'remote-run-mvl1omap-a', ...context, userText: 'prompt', done: false, items: [{ id: 'event', ts: '2026-10-14', runId: 'remote-run-mvl1omap-a', kind: 'model', stage: 'text_delta', text }] }
      const bytes = Buffer.from(JSON.stringify({ kind: 'trace', run, imageCount: 0 }))
      const first = { kind: 'history_chunk', id: randomUUID(), offset: 0, totalBytes: bytes.length, data: bytes.subarray(0, DESKTOP_HISTORY_CHUNK_BYTES).toString('base64') }
      const second = { ...first, offset: DESKTOP_HISTORY_CHUNK_BYTES, data: bytes.subarray(DESKTOP_HISTORY_CHUNK_BYTES).toString('base64') }
      fixture.tlsRequest.mockResolvedValueOnce({ desktop: first }).mockResolvedValueOnce({ desktop: second })
      const loaded = await fixture.client.trace(id, context, 'remote-run-mvl1omap-a', 0)
      expect(loaded?.items[0]?.text).toBe(text)
      expect(fixture.tlsRequest).toHaveBeenLastCalledWith(expect.objectContaining({ request: { protocol: REMOTE_PROTOCOL_VERSION, op: 'desktop', query: { kind: 'trace', context, runId: 'remote-run-mvl1omap-a', images: true, byteChunks: true, chunk: { id: first.id, offset: DESKTOP_HISTORY_CHUNK_BYTES } } } }))
      for (const invalid of [{ ...second, id: randomUUID() }, { ...second, offset: 1 }, { ...second, data: '' }]) {
        fixture.tlsRequest.mockResolvedValueOnce({ desktop: first }).mockResolvedValueOnce({ desktop: invalid })
        await expect(fixture.client.trace(id, context, 'remote-run-mvl1omap-a', 0)).rejects.toThrow('invalid_trace_response')
      }
      fixture.tlsRequest.mockResolvedValueOnce({ desktop: first }).mockResolvedValueOnce({ desktop: second })
      const delta = await fixture.client.traceDelta(id, context, 'remote-run-mvl1omap-a', undefined, 0)
      expect(delta.kind === 'snapshot' ? delta.run?.items[0]?.text : undefined).toBe(text)
      expect(fixture.tlsRequest).toHaveBeenLastCalledWith(expect.objectContaining({ request: expect.objectContaining({ query: expect.objectContaining({ kind: 'trace', byteChunks: true, chunk: { id: first.id, offset: DESKTOP_HISTORY_CHUNK_BYTES } }) }) }))
    } finally { await fixture.client.dispose(); await rm(fixture.directory, { recursive: true, force: true }) }
  })

  it('validates bounded directory pages and forwards explicit selection without a run intent', async () => {
    const fixture = await setup()
    try {
      const pending = await fixture.client.pair({ label: 'Directories', ssh, invitation: fixture.invitation })
      const id = pending.connection.id
      await fixture.client.finishPairing(id)
      await fixture.client.connect(id)
      const page = { current: { path: '/custom folder ', label: 'custom folder ' }, directories: [], cursor: 0, total: 0, hasMore: false, snapshot: 'a'.repeat(64) }
      fixture.tlsRequest.mockResolvedValueOnce({ directory: { action: 'list', page } })
      await expect(fixture.client.directories(id, '/custom folder ')).resolves.toEqual(page)
      for (const invalid of [null, { action: 'list', page: null }, { action: 'list', page: { ...page, cursor: 1 } }, { action: 'list', page: { ...page, hasMore: true } }, { action: 'list', page: { ...page, snapshot: 'invalid' } }]) {
        fixture.tlsRequest.mockResolvedValueOnce({ directory: invalid })
        await expect(fixture.client.directories(id)).rejects.toThrow('invalid_directory_response')
      }
      const before = fixture.tlsRequest.mock.calls.length
      await expect(fixture.client.directories(id, '/custom', 1)).rejects.toThrow('invalid_directory_request')
      await expect(fixture.client.selectDirectory(id, 'a\0b')).rejects.toThrow('invalid_directory_path')
      expect(fixture.tlsRequest.mock.calls).toHaveLength(before)
      fixture.tlsRequest.mockResolvedValueOnce({ directory: { action: 'select', project: page.current } })
      await expect(fixture.client.selectDirectory(id, page.current.path)).resolves.toEqual(page.current)
      expect(fixture.tlsRequest).toHaveBeenLastCalledWith(expect.objectContaining({ request: { protocol: REMOTE_PROTOCOL_VERSION, op: 'desktopDirectory', query: { action: 'select', path: page.current.path } } }))
      expect(await fixture.client.intents(id)).toEqual([])
    } finally { await fixture.client.dispose(); await rm(fixture.directory, { recursive: true, force: true }) }
  })

  it('validates command catalogs and gates session actions on the host capability', async () => {
    const fixture = await setup()
    try {
      const pending = await fixture.client.pair({ label: 'Parity', ssh, invitation: fixture.invitation })
      const id = pending.connection.id
      await fixture.client.finishPairing(id)
      await fixture.client.connect(id)
      fixture.tlsRequest.mockResolvedValueOnce({ commands: { commands: [{ name: 'review', description: 'Review', source: 'builtin' }] } })
      await expect(fixture.client.commands(id, { cwd: '/workspace', providerId: 'claude' })).resolves.toEqual({ commands: [{ name: 'review', description: 'Review', source: 'builtin' }] })
      fixture.tlsRequest.mockResolvedValueOnce({ commands: { commands: [{ name: 'skill:no-description', description: '' }] } })
      await expect(fixture.client.commands(id, { cwd: '/workspace', providerId: 'pi' })).resolves.toEqual({ commands: [{ name: 'skill:no-description', description: '' }] })
      fixture.tlsRequest.mockResolvedValueOnce({ commands: { commands: [{ name: 'bad', description: 'bad', source: 'invalid' }] } })
      await expect(fixture.client.commands(id, { cwd: '/workspace', providerId: 'claude' })).rejects.toThrow('invalid_catalog_response')
      const before = fixture.tlsRequest.mock.calls.length
      await expect(fixture.client.sessionAction(id, { cwd: '/workspace', providerId: 'claude', externalSessionId: 'session-1' }, { kind: 'pin', pinned: true })).rejects.toThrow('desktop_session_actions_unsupported')
      expect(fixture.tlsRequest.mock.calls.slice(before).map((call) => (call[0] as { request: { op?: string } }).request.op)).toEqual(['desktop'])
      fixture.tlsRequest.mockResolvedValueOnce({ desktop: { kind: 'info', protocol: REMOTE_PROTOCOL_VERSION, hostId: fixture.host.hostId, execution: 'canonical', sessionActions: true } })
      fixture.tlsRequest.mockResolvedValueOnce({ sessionAction: 'yes' })
      await expect(fixture.client.sessionAction(id, { cwd: '/workspace', providerId: 'claude', externalSessionId: 'session-1' }, { kind: 'pin', pinned: true })).rejects.toThrow('invalid_session_action_response')
      await expect(fixture.client.projectAction(id, '/workspace', { kind: 'pin', pinned: true })).rejects.toThrow('desktop_project_actions_unsupported')
      fixture.tlsRequest.mockResolvedValueOnce({ desktop: { kind: 'info', protocol: REMOTE_PROTOCOL_VERSION, hostId: fixture.host.hostId, execution: 'canonical', projectActions: true } })
      fixture.tlsRequest.mockResolvedValueOnce({ projectAction: true })
      await expect(fixture.client.projectAction(id, '/workspace', { kind: 'rename', name: '  Custom  ' })).resolves.toBe(true)
      expect(fixture.tlsRequest.mock.calls.at(-1)?.[0].request).toMatchObject({ op: 'projectAction', cwd: '/workspace', action: { kind: 'rename', name: 'Custom' } })
      fixture.tlsRequest.mockResolvedValueOnce({ desktop: { kind: 'info', protocol: REMOTE_PROTOCOL_VERSION, hostId: fixture.host.hostId, execution: 'canonical', projectActions: true } })
      fixture.tlsRequest.mockResolvedValueOnce({ projectAction: 'nope' })
      await expect(fixture.client.projectAction(id, '/workspace', { kind: 'remove' })).rejects.toThrow('invalid_project_action_response')
      await expect(fixture.client.projectAction(id, '/workspace', { kind: 'rename', name: '   ' })).rejects.toThrow('invalid_project_action')
    } finally { await fixture.client.dispose(); await rm(fixture.directory, { recursive: true, force: true }) }
  })

  it('persists the host-confirmed native session binding for first-run receipts across client restart', async () => {
    const runId = randomUUID()
    const parked = new Promise<never>(() => {})
    const fixture = await setup({
      submitResponse: () => ({ runId, status: 'recorded' }),
      subscribeResponse: request => request.known ? parked : statusSnapshot(fixture.host.hostId, {
        runs: [statusRun(runId, { externalSessionId: 'native-adopted' })]
      })
    })
    let reloaded: DesktopRemoteClient | undefined
    try {
      const pending = await fixture.client.pair({ label: 'Adoption', ssh, invitation: fixture.invitation })
      const id = pending.connection.id
      await fixture.client.finishPairing(id)
      await fixture.client.connect(id)
      await fixture.client.submit(id, { context: { cwd: '/workspace', providerId: 'pi' }, prompt: 'new session' })
      await expect(fixture.client.runStatus(id, runId)).resolves.toMatchObject({ externalSessionId: 'native-adopted' })
      const operations = fixture.tlsRequest.mock.calls.map(call => (call[0].request as { op?: string }).op)
      expect(operations).toContain('subscribe')
      expect(operations).not.toContain('output')
      reloaded = new DesktopRemoteClient({ directory: fixture.directory, encrypt, decrypt }, { openTunnel: fixture.openTunnel, tlsRequest: fixture.tlsRequest })
      await expect(reloaded.intents(id)).resolves.toMatchObject([{ runId, context: { cwd: '/workspace', providerId: 'pi', externalSessionId: 'native-adopted' } }])
      expect(fixture.tlsRequest.mock.calls.filter(call => (call[0].request as { op?: string }).op === 'submit')).toHaveLength(1)
    } finally { await reloaded?.dispose(); await fixture.client.dispose(); await rm(fixture.directory, { recursive: true, force: true }) }
  })

  it('resolves a device-started live run on the opened session to its bound trace identity', async () => {
    const ledgerRunId = randomUUID()
    let runs = [statusRun(ledgerRunId, { externalSessionId: 'session-a', traceRunId: 'run-phone-1' })]
    const parked = new Promise<never>(() => {})
    const fixture = await setup({ subscribeResponse: request => request.known ? parked : statusSnapshot(fixture.host.hostId, { runs }) })
    try {
      const pending = await fixture.client.pair({ label: 'Live', ssh, invitation: fixture.invitation })
      const id = pending.connection.id
      await fixture.client.finishPairing(id)
      await fixture.client.connect(id)
      const scope = { cwd: '/workspace', providerId: 'pi', externalSessionId: 'session-a' }
      await expect(fixture.client.liveRun(id, scope)).resolves.toEqual({ runId: ledgerRunId, origin: 'remote', state: 'running', scryRunId: 'run-phone-1' })
      const operations = fixture.tlsRequest.mock.calls.map(call => (call[0].request as { op?: string }).op)
      expect(operations).toContain('subscribe')
      expect(operations).not.toContain('watch')
      expect(operations).not.toContain('liveRuns')
      await fixture.client.disconnect(id)
      runs = [statusRun(ledgerRunId, { externalSessionId: 'session-b' })]
      await fixture.client.connect(id)
      await expect(fixture.client.liveRun(id, scope)).resolves.toBeNull()
      await fixture.client.disconnect(id)
      runs = [statusRun(ledgerRunId, { externalSessionId: 'session-a', lifecycle: 'done' })]
      await fixture.client.connect(id)
      await expect(fixture.client.liveRun(id, scope)).rejects.toThrow('invalid_subscribe_run')
      await expect(fixture.client.liveRun(id, { cwd: '/workspace', providerId: 'pi' })).rejects.toThrow('session_required')
    } finally { await fixture.client.dispose(); await rm(fixture.directory, { recursive: true, force: true }) }
  })
})
