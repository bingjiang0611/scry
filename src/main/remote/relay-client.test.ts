import { REMOTE_PROTOCOL_VERSION } from '../../shared/desktop-remote'
import 'reflect-metadata'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer as netServer, connect as netConnect, type Socket, type Server } from 'node:net'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'
import { once } from 'node:events'
import { PassThrough } from 'node:stream'
import { randomUUID, webcrypto } from 'node:crypto'
import { Pkcs10CertificateRequestGenerator, cryptoProvider } from '@peculiar/x509'
import { ensureHostIdentity, type HostIdentity } from './host-identity'
import { HostController, type RemoteIntentRouting } from './host-controller'
import { createHostController } from './host-controller-factory'
import { createHostProjectionFixture } from './host-controller-fixtures'
import { RunOutputFileStore } from './run-output-file'
import { InnerMtlsHost } from './inner-mtls-host'
import { RelayClient, ReverseTunnelTransport, type OutboundLeg } from './relay-client'
import { ProviderOperationGate } from '../provider-operation-gate'

type PeculiarCrypto = Parameters<typeof cryptoProvider.set>[0]
cryptoProvider.set(webcrypto as unknown as PeculiarCrypto)

const AUTHORIZED = '/authorized/project'
const dirs: string[] = []
const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  // LIFO teardown: close the client (destroys the warm-pool legs) before the
  // relay, so the relay's server.close() is not left waiting on open sockets.
  for (const c of cleanups.splice(0).reverse()) await c()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

// A minimal loopback stand-in for the public relay: it accepts outbound host
// legs on one port and device connections on another, and cross-pipes the first
// waiting device to the first ready host leg (raw byte shuttling only).
function loopbackRelay(): Promise<{ hostPort: number; devicePort: number; close: () => Promise<void> }> {
  const hostLegs: Socket[] = []
  const devices: Socket[] = []
  const pair = () => {
    while (hostLegs.length && devices.length) {
      const h = hostLegs.shift()!
      const d = devices.shift()!
      h.on('error', () => {}); d.on('error', () => {})
      h.pipe(d); d.pipe(h)
    }
  }
  const hostServer: Server = netServer((s) => { s.on('error', () => {}); hostLegs.push(s); pair() })
  const deviceServer: Server = netServer((s) => { s.on('error', () => {}); devices.push(s); pair() })
  return Promise.all([
    new Promise<void>((r) => hostServer.listen(0, '127.0.0.1', r)),
    new Promise<void>((r) => deviceServer.listen(0, '127.0.0.1', r))
  ]).then(() => ({
    hostPort: (hostServer.address() as { port: number }).port,
    devicePort: (deviceServer.address() as { port: number }).port,
    close: () => Promise.all([
      new Promise<void>((r) => hostServer.close(() => r())),
      new Promise<void>((r) => deviceServer.close(() => r()))
    ]).then(() => {})
  }))
}

async function deviceKeyAndCSR() {
  const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const pkcs8 = await webcrypto.subtle.exportKey('pkcs8', keys.privateKey)
  const b64 = Buffer.from(pkcs8).toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '')
  const keyPEM = `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----\n`
  const csr = await Pkcs10CertificateRequestGenerator.create({ name: 'CN=device', keys, signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' } })
  return { keyPEM, csrPEM: csr.toString('pem') }
}

async function pairDevice(identity: HostIdentity, controller: HostController) {
  const { keyPEM, csrPEM } = await deviceKeyAndCSR()
  const verified = await identity.verifyCSR(csrPEM)
  const pair = await controller.authority.begin()
  await controller.authority.prove({ pairingId: pair.pairingId, secret: pair.secret, csrPEM, deviceLabel: 'iPhone' }, verified.publicKeySHA256)
  const grant = await controller.authority.confirmLocal(pair.pairingId, verified.publicKeySHA256)
  return { keyPEM, certPEM: grant.certificatePEM }
}

async function deviceCall(devicePort: number, caPEM: string, certPEM: string, keyPEM: string, request: unknown) {
  const raw: Socket = netConnect({ port: devicePort, host: '127.0.0.1' })
  await once(raw, 'connect')
  const socket: TLSSocket = tlsConnect({ socket: raw, ca: caPEM, cert: certPEM, key: keyPEM, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', checkServerIdentity: () => undefined })
  await once(socket, 'secureConnect')
  // Speak the wire like a client: every request declares its protocol version.
  const framed = request && typeof request === 'object' && !Array.isArray(request) ? { protocol: REMOTE_PROTOCOL_VERSION, ...request as Record<string, unknown> } : request
  socket.write(JSON.stringify(framed) + '\n')
  let buffer = ''
  for await (const chunk of socket) { buffer += (chunk as Buffer).toString('utf8'); if (buffer.includes('\n')) break }
  socket.destroy()
  return JSON.parse(buffer.split('\n')[0])
}

describe('RelayClient (device -> relay -> host reverse tunnel, loopback)', () => {
  it('backs off a whole failed pool, including immediate rejection after upgrade, and cancels on close', async () => {
    vi.useFakeTimers()
    const legs: PassThrough[] = []
    const transport = new ReverseTunnelTransport({ readyEvent: 'relaySession', connect: () => {
      const leg = new PassThrough(); legs.push(leg); return leg
    } })
    try {
      await transport.start(() => {})
      for (const leg of legs.slice()) leg.destroy(new Error('not upgraded'))
      await vi.advanceTimersByTimeAsync(900)
      expect(legs).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(600)
      expect(legs).toHaveLength(4)
      for (const leg of legs.slice(2)) { leg.emit('connect'); leg.destroy() }
      await vi.advanceTimersByTimeAsync(1_900)
      expect(legs).toHaveLength(4)
      await transport.close()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(legs).toHaveLength(4)
    } finally { await transport.close(); vi.useRealTimers() }
  })

  it('keeps a heartbeat-monitored WSS leg across idle recycling and replaces it on loss', async () => {
    vi.useFakeTimers()
    const legs: PassThrough[] = []
    const transport = new ReverseTunnelTransport({ readyEvent: 'relaySession', poolSize: 1, idleLegMs: 55_000, connect: () => {
      const leg = new PassThrough(); legs.push(leg); return leg
    } })
    try {
      await transport.start(() => {})
      legs[0].emit('connect')
      legs[0].emit('relayHeartbeat')
      await vi.advanceTimersByTimeAsync(60_000)
      expect(legs).toHaveLength(1)
      legs[0].destroy(new Error('relay_leg_stale'))
      await vi.advanceTimersByTimeAsync(10)
      expect(legs).toHaveLength(2)
    } finally { await transport.close(); vi.useRealTimers() }
  })

  it('replenishes consumed long-lived legs before close, with a bounded total', async () => {
    const legs: PassThrough[] = []
    const transport = new ReverseTunnelTransport({ connect: () => {
      const leg = new PassThrough(); legs.push(leg); return leg
    }, poolSize: 2 })
    await transport.start(() => {})
    try {
      expect(legs).toHaveLength(2)
      legs[0].emit('relaySession')
      legs[1].emit('relaySession')
      expect(legs).toHaveLength(4) // two occupied + two immediately replenished
      legs[0].emit('relaySession')
      expect(legs).toHaveLength(4) // one consumption per leg
      for (let i = 2; i < 8; i++) legs[i].emit('relaySession')
      expect(legs).toHaveLength(8) // bounded even for hostile ciphertext
      const closed = once(legs[0], 'close')
      legs[0].destroy(); await closed
      expect(legs).toHaveLength(9) // one slot freed, not two
    } finally { await transport.close() }
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(legs.every((leg) => leg.destroyed)).toBe(true)
    expect(legs).toHaveLength(9) // shutdown cannot replenish
  })

  it('reports disjoint opening, waiting and active legs within the finite limit', async () => {
    const legs: PassThrough[] = []
    const transport = new ReverseTunnelTransport({ connect: () => {
      const leg = new PassThrough(); legs.push(leg); return leg
    }, poolSize: 4 })
    await transport.start(() => {})
    try {
      expect(transport.diagnostics()).toEqual({ waiting: 0, active: 0, opening: 4, limit: 16 })
      legs[0].emit('connect')
      expect(transport.diagnostics()).toEqual({ waiting: 1, active: 0, opening: 3, limit: 16 })
      legs[0].emit('relaySession')
      expect(transport.diagnostics()).toEqual({ waiting: 0, active: 1, opening: 4, limit: 16 })
      const state = transport.diagnostics()
      expect(state.waiting + state.active + state.opening).toBeLessThanOrEqual(state.limit)
    } finally {
      await transport.close()
    }
  })

  it('counts WSS outer-ready reserve without starting inner TLS before device bytes', async () => {
    const legs: PassThrough[] = []
    const started = vi.fn()
    const transport = new ReverseTunnelTransport({ readyEvent: 'relaySession', poolSize: 4, connect: () => {
      const leg = new PassThrough(); legs.push(leg); return leg
    } })
    await transport.start(started)
    try {
      for (const leg of [...legs]) leg.emit('connect')
      expect(transport.diagnostics()).toEqual({ waiting: 4, active: 0, opening: 0, limit: 16 })
      expect(started).not.toHaveBeenCalled()
      legs[0].emit('relaySession')
      expect(started).toHaveBeenCalledExactlyOnceWith(legs[0])
      expect(transport.diagnostics()).toEqual({ waiting: 3, active: 1, opening: 1, limit: 16 })
    } finally { await transport.close() }
  })

  it('recycles a waiting leg that stays idle but never a leg carrying a device session', async () => {
    vi.useFakeTimers()
    const legs: PassThrough[] = []
    const transport = new ReverseTunnelTransport({ connect: () => {
      const leg = new PassThrough(); legs.push(leg); return leg
    }, poolSize: 2, idleLegMs: 1_000 })
    await transport.start(() => {})
    try {
      legs[0].emit('relaySession')
      expect(legs).toHaveLength(3)
      await vi.advanceTimersByTimeAsync(1_001)
      expect(legs[0].destroyed).toBe(false) // busy device session is kept
      expect(legs[1].destroyed).toBe(true)
      expect(legs[2].destroyed).toBe(true)
      expect(legs.filter((leg) => !leg.destroyed)).toHaveLength(3) // two fresh waiting + one busy
    } finally {
      await transport.close()
      vi.useRealTimers()
    }
  })

  it('refresh replaces idle legs, and with includeActive also legs carrying phone lanes', async () => {
    const legs: PassThrough[] = []
    const transport = new ReverseTunnelTransport({ readyEvent: 'relaySession', poolSize: 2, connect: () => {
      const leg = new PassThrough(); legs.push(leg); return leg
    } })
    await transport.start(() => {})
    try {
      for (const leg of [...legs]) leg.emit('connect')
      legs[0].emit('relaySession')
      // One active (legs[0]), two waiting (legs[1], legs[2]).
      expect(transport.diagnostics()).toMatchObject({ active: 1, waiting: 1, opening: 1 })
      transport.refresh()
      await new Promise((resolve) => setImmediate(resolve))
      expect(legs[0].destroyed).toBe(false)
      expect(legs[1].destroyed).toBe(true)
      expect(legs[2].destroyed).toBe(true)
      expect(transport.diagnostics()).toMatchObject({ active: 1, opening: 2 })
      transport.refresh({ includeActive: true })
      await new Promise((resolve) => setImmediate(resolve))
      expect(legs[0].destroyed).toBe(true)
      expect(transport.diagnostics()).toMatchObject({ active: 0, waiting: 0, opening: 2 })
      expect(legs.filter((leg) => !leg.destroyed)).toHaveLength(2)
    } finally { await transport.close() }
  })

  it('bridges relay-delivered device sessions into the inner-mTLS host end-to-end', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scry-relay-')); dirs.push(dir)
    const identity = await ensureHostIdentity(join(dir, 'identity'))
    const seen: RemoteIntentRouting[] = []
    const { projection, onLedgerEvent } = createHostProjectionFixture()
    const binding = await createHostController({
      stateDirectory: dir, hostId: identity.hostId, anchorSHA256: identity.anchorSHA256,
      verifyCSR: identity.verifyCSR, issue: identity.issue,
      authorizeWorkspace: (cwd) => { if (cwd !== AUTHORIZED) throw new Error('no'); return cwd },
      startRun: async ({ routing }) => { seen.push(routing) }, gate: new ProviderOperationGate(), onLedgerEvent,
      createOutputStore: (directory) => new RunOutputFileStore(directory)
    })
    cleanups.push(() => binding.close())
    const controller = binding.controller
    const server = await identity.issueHostServer()
    const host = new InnerMtlsHost({ controller, serverCertPEM: server.certificatePEM, serverKeyPEM: server.privateKeyPEM, caPEM: identity.caCertificatePEM })

    const relay = await loopbackRelay()
    cleanups.push(() => relay.close())
    const transport = new ReverseTunnelTransport({ connect: () => netConnect({ port: relay.hostPort, host: '127.0.0.1' }) as unknown as OutboundLeg, poolSize: 3 })
    const client = new RelayClient({ host, transport })
    await client.start()
    cleanups.push(() => client.close())

    const device = await pairDevice(identity, controller)
    const caPEM = identity.caCertificatePEM

    const submit = await deviceCall(relay.devicePort, caPEM, device.certPEM, device.keyPEM, { op: 'submit', intentId: randomUUID(), detail: JSON.stringify({ cwd: AUTHORIZED, providerId: 'claude', prompt: 'go' }) })
    expect(submit.status).toBe('recorded')
    await controller.idle()
    expect(seen).toEqual([{ cwd: AUTHORIZED, providerId: 'claude', prompt: 'go' }])

    // A second session must reuse the warm pool (proves the tunnel replenishes).
    const projects = await deviceCall(relay.devicePort, caPEM, device.certPEM, device.keyPEM, { op: 'projects' })
    expect(projects.projects).toEqual([])
    expect(projection.getRun(submit.runId)?.lifecycle).toBe('settled')
    const lifecycle = projection.listEvents().filter(event => event.runId === submit.runId &&
      ['run.intent_recorded', 'run.dispatched', 'run.settled'].includes(event.type))
    expect(lifecycle.map(event => event.type)).toEqual(['run.intent_recorded', 'run.dispatched', 'run.settled'])
  })

  it('refuses a CA-trusted but ungranted device through the relay without running the executor', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scry-relay-')); dirs.push(dir)
    const identity = await ensureHostIdentity(join(dir, 'identity'))
    let ran = 0
    const binding = await createHostController({
      stateDirectory: dir, hostId: identity.hostId, anchorSHA256: identity.anchorSHA256,
      verifyCSR: identity.verifyCSR, issue: identity.issue,
      authorizeWorkspace: (cwd) => cwd, startRun: async () => { ran++ }, gate: new ProviderOperationGate(),
      createOutputStore: (directory) => new RunOutputFileStore(directory)
    })
    cleanups.push(() => binding.close())
    const controller = binding.controller
    const server = await identity.issueHostServer()
    const host = new InnerMtlsHost({ controller, serverCertPEM: server.certificatePEM, serverKeyPEM: server.privateKeyPEM, caPEM: identity.caCertificatePEM })
    const relay = await loopbackRelay()
    cleanups.push(() => relay.close())
    const client = new RelayClient({ host, transport: new ReverseTunnelTransport({ connect: () => netConnect({ port: relay.hostPort, host: '127.0.0.1' }) as unknown as OutboundLeg, poolSize: 2 }) })
    await client.start()
    cleanups.push(() => client.close())

    // CA-signed but never granted: completes the inner handshake, refused by fingerprint.
    const { keyPEM, csrPEM } = await deviceKeyAndCSR()
    const verified = await identity.verifyCSR(csrPEM)
    const stranger = await identity.issue({ ...verified, deviceId: randomUUID() })
    const reply = await deviceCall(relay.devicePort, identity.caCertificatePEM, stranger.certificatePEM, keyPEM, { op: 'submit', intentId: randomUUID(), detail: JSON.stringify({ cwd: AUTHORIZED, providerId: 'claude' }) })
    expect(reply.error).toBe('device_not_authorized')
    await controller.idle()
    expect(ran).toBe(0)
  })
})
