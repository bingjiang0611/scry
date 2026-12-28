import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi, type MockInstance } from 'vitest'
import { ensureHostIdentity } from './host-identity'
import { desktopTlsRequest, type DesktopSshTunnel } from './desktop-transport'
import { DesktopRemoteClient } from './desktop-client'
import { connectDesktopLane } from './desktop-lane'
import { faultyLaneConnector } from './desktop-lane-fixtures'
import { createHostController } from './host-controller-factory'
import { createHostProjectionFixture } from './host-controller-fixtures'
import { InnerMtlsHost } from './inner-mtls-host'
import type { MacRunView } from './host-controller'
import { PairingTransport } from './pairing-transport'
import { RunOutputFileStore } from './run-output-file'
import { ProviderOperationGate } from '../provider-operation-gate'
import { listDesktopDirectories, selectDesktopDirectory } from './desktop-directory-picker'
import { createDesktopHostReader } from './desktop-host-reader'
import type { ActiveRun } from '../../shared/trace'
import { prepareRunAttachments, storeAttachmentReference } from '../attachment-store'
import { upsertTraceArchiveTurn } from '../transcript-archive'
import { decrypt, encrypt, ssh } from './desktop-client-fixtures'
import { fixtureSubscription } from './desktop-client-real-host.fixtures'
import { ExecutionTargetRouter } from './execution-targets'
import { REMOTE_PROTOCOL_VERSION } from '../../shared/desktop-remote'

describe('DesktopRemoteClient over real host TLS', () => {
  it.each([false, true])('completes production wire lifecycle independently of output capture failure (%s)', async (captureFailure) => {
    const directory = await mkdtemp(join(tmpdir(), 'scry-desktop-client-real-'))
    const identity = await ensureHostIdentity(join(directory, 'identity'))
    const rememberDirectory = vi.fn()
    const imageBytes = Buffer.alloc(600 * 1024)
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(imageBytes)
    let receivedImage: string | undefined
    let liveRun: ActiveRun | null = null
    let hostUiRuns: MacRunView[] = []
    let outputReads: MockInstance | undefined
    let providerStarts = 0
    const projection = fixtureSubscription(identity.hostId, () => binding.controller, () => hostUiRuns)
    const persisted = createHostProjectionFixture()
    const binding = await createHostController({
      stateDirectory: directory,
      attachmentDirectory: join(directory, 'upload-staging'),
      hostId: identity.hostId,
      anchorSHA256: identity.anchorSHA256,
      verifyCSR: identity.verifyCSR,
      issue: identity.issue,
      authorizeWorkspace: (cwd) => cwd,
      startRun: async ({ progress, runId, output, routing }) => {
        providerStarts += 1
        receivedImage = routing.attachments?.[0]?.dataBase64
        const attachments = prepareRunAttachments(directory, 'run-real-1', [{ kind: 'image', name: 'screenshot.png', mimeType: 'image/png', dataBase64: receivedImage! }])
        liveRun = { runId: 'run-real-1', providerId: 'claude', cwd: '/workspace', externalSessionId: 'session-real', userText: '', attachments, items: [], done: true }
        expect(upsertTraceArchiveTurn({ userDataDir: directory, cwd: '/workspace', providerId: 'claude', sessionId: 'session-real',
          turn: { runId: 'run-real-1', providerTurnId: 'native-real-1', agentProfileId: null, userText: '', attachments: attachments.map(image => storeAttachmentReference(directory, 'run-real-1', image)), items: [], done: true } })).toBe(true)
        progress(JSON.stringify({ event: 'bound', ledgerRunId: runId, scryRunId: 'run-real-1', providerId: 'claude', cwd: '/workspace' }))
        progress(JSON.stringify({ event: 'session', externalSessionId: 'session-real' }))
        if (captureFailure) {
          output({ kind: 'tool_result', text: 'x'.repeat(512 * 1024 + 1) })
          throw new Error('403 model access restricted')
        }
      },
      gate: new ProviderOperationGate(),
      onLedgerEvent: (event, meta) => {
        projection.onLedgerEvent(event)
        persisted.onLedgerEvent(event, meta)
      },
      createOutputStore: (path) => {
        const store = new RunOutputFileStore(path)
        outputReads = vi.spyOn(store, 'since')
        if (captureFailure) outputReads.mockImplementation(() => { throw new Error('output_store_unavailable') })
        return store
      },
      listProjects: () => [{ path: '/workspace', label: 'workspace' }],
      desktopDirectories: { list: listDesktopDirectories, select: path => selectDesktopDirectory(path, rememberDirectory) },
      listProviders: () => [{ id: 'claude', label: 'Claude', available: true }],
      listSessions: () => [{ sessionId: 'session-real', externalSessionId: 'session-real', providerId: 'claude', cwd: '/workspace', label: 'real', ts: Date.now() }],
      sessionCatalogRevision: () => 'revision-real',
      // A run typed on the host's own UI: the desktop client has no receipt for it.
      macRuns: { list: () => hostUiRuns, stop: () => false, answer: () => false },
      readDesktop: createDesktopHostReader({
        userDataDir: directory, hostId: () => identity.hostId, authorizeWorkspace: cwd => cwd,
        authorizeSession: (context) => {
          const known = context.cwd === '/workspace' && context.providerId === 'claude' && context.externalSessionId === 'session-real'
            || context.cwd === directory && context.providerId === 'pi' && context.externalSessionId === 'large-session'
          if (!known) throw new Error('history_session_not_found')
        },
        getRun: () => liveRun, subscribe: 1
      })
    })
    const server = await identity.issueHostServer()
    const pairingTransport = new PairingTransport({ authority: binding.controller.authority, serverCertPEM: server.certificatePEM, serverKeyPEM: server.privateKeyPEM })
    const innerHost = new InnerMtlsHost({ controller: binding.controller, serverCertPEM: server.certificatePEM, serverKeyPEM: server.privateKeyPEM, caPEM: identity.caCertificatePEM, networkSubscribe: projection.read })
    const pairAddress = await pairingTransport.listen()
    const runAddress = await innerHost.listen()
    const wire: unknown[] = []
    let dropSubmitResponse = true
    let dropBeforeDelivery = false
    let lateSubmit: Parameters<typeof tlsRequest>[0] | undefined
    // Pairing stays one-shot; the run channel uses real TLS lanes to the real host.
    const tlsRequest = async (options: { path?: string; caPEM: string; certPEM: string; keyPEM: string; request: unknown; signal?: AbortSignal }): Promise<unknown> => {
      wire.push(options.request)
      const address = options.path === `pair:${pairAddress.port}` ? pairAddress : runAddress
      return await desktopTlsRequest({ ...options, path: undefined, host: address.host, port: address.port })
    }
    const openLane = faultyLaneConnector(endpoint => connectDesktopLane({ ...endpoint, path: undefined, host: runAddress.host, port: runAddress.port }), (request, endpoint) => {
      wire.push(request)
      if (request.op !== 'submit') return 'deliver'
      if (dropBeforeDelivery) { dropBeforeDelivery = false; lateSubmit = { ...endpoint, request }; return 'drop_before_delivery' }
      if (dropSubmitResponse) { dropSubmitResponse = false; return 'drop_reply' }
      return 'deliver'
    })
    const openTunnel = async (): Promise<DesktopSshTunnel> => ({ pairPath: `pair:${pairAddress.port}`, runPath: `run:${runAddress.port}`, alive: true, close: async () => {} })
    let client = new DesktopRemoteClient({ directory: join(directory, 'client'), encrypt, decrypt }, { openTunnel, tlsRequest, openLane })
    try {
      const pairing = await binding.controller.authority.begin()
      const invitation = `scry-desktop1:${Buffer.from(JSON.stringify({ version: 1, hostId: identity.hostId, anchorPEM: identity.caCertificatePEM, pairPort: pairAddress.port, runPort: runAddress.port, pairingId: pairing.pairingId, secret: pairing.secret, expiresAt: pairing.expiresAt })).toString('base64url')}`
      const pending = await client.pair({ label: 'real desktop', ssh, invitation })
      await binding.controller.authority.confirmLocal(pairing.pairingId, pending.publicKeySHA256)
      const paired = await client.finishPairing(pending.connection.id)
      expect(paired.state).toBe('paired')
      await client.dispose()
      client = new DesktopRemoteClient({ directory: join(directory, 'client'), encrypt, decrypt }, { openTunnel, tlsRequest, openLane })
      await client.restoreConnections()
      await expect(client.list()).resolves.toMatchObject([{ id: pending.connection.id, state: 'connected' }])
      const catalog = await client.catalog(pending.connection.id)
      expect(catalog.projects).toEqual([{ path: '/workspace', label: 'workspace' }])
      expect(catalog.sessions[0].externalSessionId).toBe('session-real')
      expect(catalog.directorySelection).toBe(true)
      const folders = await client.directories(pending.connection.id, directory)
      expect(folders.current.path).toBe(await fs.realpath(directory))
      expect(rememberDirectory).not.toHaveBeenCalled()
      const selectedDirectory = await client.selectDirectory(pending.connection.id, directory)
      expect(selectedDirectory.path).toBe(await fs.realpath(directory))
      expect(rememberDirectory).toHaveBeenCalledExactlyOnceWith(selectedDirectory.path)
      expect(wire.some(request => (request as { op?: string }).op === 'submit')).toBe(false)
      const pairingRequests = wire.filter((request) => (request as { operation?: string }).operation?.startsWith('pair.')).length
      await client.updateSsh(pending.connection.id, { ...ssh, hostname: 'changed.example' })
      await client.connect(pending.connection.id)
      await expect(client.catalog(pending.connection.id)).resolves.toMatchObject({ projects: catalog.projects })
      expect(wire.filter((request) => (request as { operation?: string }).operation?.startsWith('pair.'))).toHaveLength(pairingRequests)
      await expect(client.history(pending.connection.id, { cwd: '/workspace', providerId: 'claude', externalSessionId: 'session-real' })).resolves.toMatchObject({ turns: [] })
      const sessionContext = { cwd: '/workspace', providerId: 'claude', externalSessionId: 'session-real' }
      await expect(client.liveRun(pending.connection.id, sessionContext)).resolves.toBeNull()
      hostUiRuns = [
        { runId: 'run-other-1', providerId: 'claude', cwd: '/workspace', externalSessionId: 'session-other', prompt: 'other', questions: [], stopping: false },
        { runId: 'run-hostui-1', providerId: 'claude', cwd: '/workspace', externalSessionId: 'session-real', prompt: '继续', questions: [], stopping: false }
      ]
      projection.wake()
      await expect.poll(() => client.liveRun(pending.connection.id, sessionContext)).toEqual({ runId: 'run-hostui-1', origin: 'mac', state: 'running', scryRunId: 'run-hostui-1' })
      await expect(client.liveRun(pending.connection.id, { ...sessionContext, agentProfileId: 'other-profile' })).resolves.toBeNull()
      hostUiRuns = []
      projection.wake()
      if (!captureFailure) {
        const context = { cwd: directory, providerId: 'pi' as const, externalSessionId: 'large-session' }
        const text = '中文🙂\"\n'.repeat(400_000)
        // Synchronous writes may share a millisecond; the fixture must carry chronology.
        const archiveClock = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 9, 14))
        try {
          for (let i = 0; i < 3; i++) {
            const timestamp = Date.UTC(2026, 9, 14, 0, 0, i)
            expect(upsertTraceArchiveTurn({
              cwd: directory, userDataDir: directory, sessionId: context.externalSessionId, providerId: 'pi',
              turn: {
                runId: `history-${i}`, agentProfileId: null, userText: `prompt ${i}`, done: true, ts: timestamp,
                items: [{ id: `event-${i}`, ts: new Date(timestamp).toISOString(), runId: `history-${i}`,
                  kind: 'model', stage: 'text', text: i === 2 ? text : `answer ${i}` }]
              }
            })).toBe(true)
          }
        } finally {
          archiveClock.mockRestore()
        }
        // D6/G7: the newest page is bounded by 1 MiB, so the oversized turn is the page and the two
        // turns before it come from the next older read. The oversized turn itself still arrives whole.
        const history = await client.history(pending.connection.id, context)
        expect(history.turns.map(turn => turn.userText)).toEqual(['prompt 2'])
        expect(history.turns[0].items[0].text).toBe(text)
        expect(history.hasOlder).toBe(true)
        expect(history.before).toBe(2)
        const older = await client.history(pending.connection.id, context, history.before, history.snapshot)
        expect(older.turns.map(turn => turn.userText)).toEqual(['prompt 0', 'prompt 1'])
        expect(older.hasOlder).toBe(false)
      }
      await expect(client.trace(pending.connection.id, { cwd: '/workspace', providerId: 'claude' }, 'run-real-1')).resolves.toBeNull()
      expect(wire).toContainEqual(expect.objectContaining({ op: 'desktop', query: expect.objectContaining({ kind: 'trace', runId: 'run-real-1' }) }))
      const unknownIntent = await client.submit(pending.connection.id, { context: { cwd: '/workspace', providerId: 'claude' }, prompt: '', attachments: [
        { kind: 'image', name: 'screenshot.png', mimeType: 'image/png', size: imageBytes.length, dataBase64: imageBytes.toString('base64') }
      ] })
      expect(unknownIntent.status).toBe('unknown')
      const intent = await client.resolveIntent(pending.connection.id, unknownIntent.intentId)
      expect(intent.status).toBe('recorded')
      await binding.controller.idle()
      // Keep byte-for-byte equality without deep-walking 600 KiB in the test runner.
      expect(Buffer.from(receivedImage ?? '', 'base64').equals(imageBytes)).toBe(true)
      expect(wire.filter(request => (request as { op?: string }).op === 'attachmentChunk')).toHaveLength(3)
      const submitted = wire.find(request => (request as { op?: string }).op === 'submit') as { detail: string }
      expect(submitted.detail.length).toBeLessThan(2048)
      expect(JSON.parse(submitted.detail).attachments[0].dataBase64).toBe('')
      const imageContext = { cwd: '/workspace', providerId: 'claude', externalSessionId: 'session-real' }
      const trace = await client.trace(pending.connection.id, imageContext, 'run-real-1')
      expect(Buffer.from(trace!.attachments![0].dataBase64, 'base64').equals(imageBytes)).toBe(true)
      const imageReads = () => wire.filter(request => (request as { query?: { kind?: string } }).query?.kind === 'image').length
      const initialImageReads = imageReads()
      await client.trace(pending.connection.id, imageContext, 'run-real-1', 1)
      expect(imageReads()).toBe(initialImageReads)
      liveRun = null
      const imageHistory = await client.history(pending.connection.id, imageContext)
      expect(Buffer.from(imageHistory.turns[0].attachments![0].dataBase64, 'base64').equals(imageBytes)).toBe(true)
      const expectedState = captureFailure ? 'failed' : 'settled'
      await expect.poll(() => client.runStatus(pending.connection.id, intent.runId!)).toMatchObject({ state: expectedState, scryRunId: 'run-real-1', externalSessionId: 'session-real' })
      await expect(client.runStatus(pending.connection.id, intent.runId!)).resolves.toMatchObject({ state: expectedState, scryRunId: 'run-real-1', externalSessionId: 'session-real' })
      await expect(client.intents(pending.connection.id)).resolves.toEqual([])
      expect(outputReads).not.toHaveBeenCalled()
      const subscriptions = wire.filter((request) => (request as { op?: string }).op === 'subscribe')
      expect(subscriptions[0]).not.toHaveProperty('known')
      expect(subscriptions.at(-1)).toHaveProperty('known.seq', expect.any(Number))
      expect(wire.some((request) => ['watch', 'liveRuns', 'output'].includes((request as { op: string }).op))).toBe(false)
      const grant = binding.controller.authority.inspectLocal().grants[0]
      expect(providerStarts).toBe(1)
      dropBeforeDelivery = true
      const absent = await client.submit(pending.connection.id, { context: { cwd: '/another-project', providerId: 'pi' }, prompt: 'must never execute' })
      await expect(client.intentStatus(pending.connection.id, absent.intentId)).resolves.toMatchObject({ status: 'unknown' })
      const fenced = await client.resolveIntent(pending.connection.id, absent.intentId)
      expect(fenced.status).toBe('recorded')
      expect(binding.controller.intentStatus(grant.certificateSHA256, { intentId: absent.intentId })).toEqual({ runId: fenced.runId, state: 'cancelled' })
      await expect(tlsRequest(lateSubmit!)).resolves.toEqual({ error: 'intent_payload_conflict' })
      await binding.controller.idle()
      expect(providerStarts).toBe(1)
      expect(wire.some(request => (request as { op?: string }).op === 'stop')).toBe(false)
      if (captureFailure) {
        expect(persisted.events.filter((event) => event.detail === 'output_capture_failed')).toHaveLength(1)
        expect(persisted.projection.listEvents().find((event) => event.type === 'run.failed')?.payload.reason)
          .toBe('403 model access restricted')
      }
      expect(wire.some((request) => (request as { op?: string }).op === 'desktop')).toBe(true)
      const wrongIdentity = await ensureHostIdentity(join(directory, 'wrong-anchor'))
      const changedInvitation = `scry-desktop1:${Buffer.from(JSON.stringify({ version: 1, hostId: identity.hostId, anchorPEM: wrongIdentity.caCertificatePEM, pairPort: pairAddress.port, runPort: runAddress.port, pairingId: randomUUID(), secret: Buffer.from('changed-secret').toString('base64url'), expiresAt: Date.now() + 60_000 })).toString('base64url')}`
      await expect(client.pair({ label: 'changed anchor', ssh, invitation: changedInvitation })).rejects.toThrow('host_anchor_changed_forget_required')
      const wrongPairing = await ensureHostIdentity(join(directory, 'wrong-ca'))
      const wrongCaInvitation = `scry-desktop1:${Buffer.from(JSON.stringify({ version: 1, hostId: wrongPairing.hostId, anchorPEM: wrongPairing.caCertificatePEM, pairPort: pairAddress.port, runPort: runAddress.port, pairingId: randomUUID(), secret: Buffer.from('wrong-secret').toString('base64url'), expiresAt: Date.now() + 60_000 })).toString('base64url')}`
      await expect(client.pair({ label: 'wrong CA', ssh, invitation: wrongCaInvitation })).rejects.toThrow()
      await binding.controller.authority.revoke(grant.deviceId)
      projection.wake()
      await expect.poll(() => client.runStatus(pending.connection.id, intent.runId!).then(
        () => undefined, (error: Error) => error.message
      )).toBe('desktop_remote_device_not_authorized')
      await expect(client.directories(pending.connection.id, directory)).rejects.toThrow()
      await expect(client.selectDirectory(pending.connection.id, directory)).rejects.toThrow()
      expect(rememberDirectory).toHaveBeenCalledTimes(1)
      await expect(client.catalog(pending.connection.id)).rejects.toThrow('desktop_remote_device_not_authorized')
    } finally {
      await client.dispose()
      await innerHost.close()
      await pairingTransport.close()
      await binding.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('forwards desktop info, provider discovery and queued submit through ExecutionTargetRouter to a real host', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'scry-execution-target-real-'))
    const identity = await ensureHostIdentity(join(directory, 'identity'))
    let submitted: { cwd?: string; providerId?: string; prompt?: string } | undefined
    const binding = await createHostController({
      stateDirectory: directory,
      hostId: identity.hostId,
      anchorSHA256: identity.anchorSHA256,
      verifyCSR: identity.verifyCSR,
      issue: identity.issue,
      authorizeWorkspace: cwd => cwd,
      startRun: async ({ routing }) => { submitted = routing },
      gate: new ProviderOperationGate(),
      createOutputStore: (path) => new RunOutputFileStore(path),
      listProviders: () => [
        { id: 'claude', label: 'Claude', available: true },
        { id: 'claude', label: 'Claude', available: true, agentProfileId: 'profile-a' }
      ],
      listProviderControls: async query => ({
        id: query.providerId, label: 'Claude', available: true,
        ...(query.agentProfileId ? { agentProfileId: query.agentProfileId } : {}),
        permissions: [{ id: 'default', label: 'Default' }]
      }),
      sessionDelete: async (_request, authorize) => {
        authorize()
        return { ok: true, cancelled: false, deleted: ['catalog'], retained: [], failed: [] }
      },
      readDesktop: createDesktopHostReader({
        userDataDir: directory, hostId: () => identity.hostId, subscribe: 1,
        authorizeWorkspace: cwd => cwd, getRun: () => null
      })
    })
    const server = await identity.issueHostServer()
    const pairingTransport = new PairingTransport({ authority: binding.controller.authority, serverCertPEM: server.certificatePEM, serverKeyPEM: server.privateKeyPEM })
    const innerHost = new InnerMtlsHost({ controller: binding.controller, serverCertPEM: server.certificatePEM, serverKeyPEM: server.privateKeyPEM, caPEM: identity.caCertificatePEM })
    const pairAddress = await pairingTransport.listen()
    const runAddress = await innerHost.listen()
    const tlsRequest = async (options: { path?: string; caPEM: string; certPEM: string; keyPEM: string; request: unknown; signal?: AbortSignal }): Promise<unknown> => {
      const address = options.path === `pair:${pairAddress.port}` ? pairAddress : runAddress
      return await desktopTlsRequest({ ...options, path: undefined, host: address.host, port: address.port })
    }
    const wire: unknown[] = []
    const openLane = faultyLaneConnector(endpoint => connectDesktopLane({ ...endpoint, path: undefined, host: runAddress.host, port: runAddress.port }), (request) => {
      wire.push(request)
      return 'deliver'
    })
    const openTunnel = async (): Promise<DesktopSshTunnel> => ({ pairPath: `pair:${pairAddress.port}`, runPath: `run:${runAddress.port}`, alive: true, close: async () => {} })
    let client = new DesktopRemoteClient({ directory: join(directory, 'client'), encrypt, decrypt }, { openTunnel, tlsRequest, openLane })
    try {
      const pairing = await binding.controller.authority.begin()
      const invitation = `scry-desktop1:${Buffer.from(JSON.stringify({ version: 1, hostId: identity.hostId, anchorPEM: identity.caCertificatePEM, pairPort: pairAddress.port, runPort: runAddress.port, pairingId: pairing.pairingId, secret: pairing.secret, expiresAt: pairing.expiresAt })).toString('base64url')}`
      const pending = await client.pair({ label: 'target host', ssh, invitation })
      await binding.controller.authority.confirmLocal(pairing.pairingId, pending.publicKeySHA256)
      await client.finishPairing(pending.connection.id)
      await client.dispose()
      client = new DesktopRemoteClient({ directory: join(directory, 'client'), encrypt, decrypt }, { openTunnel, tlsRequest, openLane })
      await client.restoreConnections()
      const targets = await client.executionTargets()
      expect(targets).toHaveLength(1)
      expect(targets[0]).toMatchObject({ hostId: identity.hostId, state: 'connected' })
      const target = { id: targets[0]!.id, binding: targets[0]!.binding }
      const phonePeer = 'c'.repeat(64)
      const router = new ExecutionTargetRouter({
        authorizePeer: value => { if (value !== phonePeer) throw new Error('device_not_authorized') },
        client, gateway: { hostId: identity.hostId, label: 'mac3' }
      })
      const dispatch = (request: Record<string, unknown>) => router.dispatch(phonePeer, { op: 'target', target, request })

      const info = await dispatch({ op: 'desktop', query: { kind: 'info' } })
      expect(info).toMatchObject({
        executionTarget: target,
        desktop: { kind: 'info', protocol: REMOTE_PROTOCOL_VERSION, hostId: identity.hostId, execution: 'canonical', providerDiscovery: 2 }
      })
      const metadata = await dispatch({ op: 'providers', detail: 'metadata' })
      expect(metadata).toMatchObject({ executionTarget: target, providerDiscovery: 2 })
      expect(metadata.providers).toContainEqual(expect.objectContaining({ id: 'claude', available: true }))
      const selected = await dispatch({ op: 'providers', detail: 'selected', providerId: 'claude', cwd: '/workspace', agentProfileId: 'profile-a' })
      expect(selected).toMatchObject({ executionTarget: target, providerDiscovery: 2 })
      expect(selected.providers).toEqual([expect.objectContaining({ id: 'claude', agentProfileId: 'profile-a' })])

      const intentId = randomUUID()
      const detail = JSON.stringify({ cwd: '/workspace', providerId: 'claude', prompt: 'ship it' })
      const submittedIntent = await dispatch({ op: 'submit', intentId, detail, mode: 'queue' })
      expect(submittedIntent).toMatchObject({ executionTarget: target, status: 'recorded' })
      expect(submittedIntent.runId).toMatch(/^[0-9a-f-]{36}$/)
      expect(wire).toContainEqual(expect.objectContaining({ op: 'submit', mode: 'queue' }))
      await binding.controller.idle()
      expect(submitted).toMatchObject({ cwd: '/workspace', providerId: 'claude', prompt: 'ship it' })

      const panel = await dispatch({ op: 'toolPanel', kind: 'analytics', rangeDays: 7 })
      expect(panel).toMatchObject({ executionTarget: target, toolPanel: { kind: 'analytics' } })
      const deleted = await dispatch({ op: 'sessionDelete', request: { providerId: 'claude', cwd: '/workspace', externalSessionId: 'session-real', agentProfileId: 'profile-a', confirmed: true } })
      expect(deleted).toMatchObject({ executionTarget: target, sessionDelete: { ok: true, deleted: ['catalog'] } })
    } finally {
      await client.dispose()
      await innerHost.close()
      await pairingTransport.close()
      await binding.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
})
