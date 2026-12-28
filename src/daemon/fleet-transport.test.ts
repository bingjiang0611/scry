import 'reflect-metadata'
import { describe, it, expect, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, webcrypto } from 'node:crypto'
import { createServer as createHttpServer, type IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import { cryptoProvider } from '@peculiar/x509'
import { ensureHostIdentity, type HostIdentity } from '../main/remote/host-identity'
import { createHostController, type HostControllerBinding } from '../main/remote/host-controller-factory'
import type { HostController } from '../main/remote/host-controller'
import { InnerMtlsHost } from '../main/remote/inner-mtls-host'
import { PairingTransport } from '../main/remote/pairing-transport'
import { ProviderOperationGate } from '../main/provider-operation-gate'
import { RunOutputFileStore } from '../main/remote/run-output-file'
import { RemoteHostService } from '../main/remote/remote-host-service'
import { ReverseTunnelTransport } from '../main/remote/relay-client'
import { createRelayConnectWS } from '../main/remote/relay-connect-ws'
import {
  FLEET_MAX_REQUEST_BYTES, encodeFleetRequest, parseFleetInvitation, type FleetEndpoint, type FleetInvitation
} from './fleet-transport-protocol'
import { FleetTransport } from './fleet-transport'
import { FleetLane } from './fleet-transport-client'
import { FLEET_INBOUND_OP } from '../main/remote/fleet-inbound-seam'
import type { AuthenticatedRemoteRoute } from '../main/remote/authenticated-remote-route'
import { loadOrCreateFleetIdentity, loadPeers, openHostRegistry } from './fleet-transport-store'
import { startTestDaemon } from './host-process.harness'
import { dispatchRemoteRequest } from '../main/remote/inner-mtls-dispatch'
import { createFleetPeerRoute } from '../main/remote/fleet-inbound-seam'
import { HOST_PROTOCOL_VERSION } from '../main/remote/remote-protocol'

cryptoProvider.set(webcrypto as unknown as Parameters<typeof cryptoProvider.set>[0])

const cleanups: Array<() => void | Promise<void>> = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup() } catch { /* cleanup must not hide test failure */ }
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix = 'scry-fleet-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

async function waitUntil(condition: () => boolean, timeoutMs = 5_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function invitationFor(node: { identity: HostIdentity; pairPort: number; runPort: number }, code: {
  pairingId: string; secret: string; expiresAt: number
}): FleetInvitation {
  return {
    version: 1,
    hostId: node.identity.hostId,
    anchorPEM: node.identity.caCertificatePEM,
    anchorSHA256: node.identity.anchorSHA256,
    pairingId: code.pairingId,
    secret: code.secret,
    expiresAt: code.expiresAt,
    endpoint: {
      kind: 'direct',
      pairHost: '127.0.0.1',
      pairPort: node.pairPort,
      runHost: '127.0.0.1',
      runPort: node.runPort
    }
  }
}

interface HostNode {
  name: string
  machineId: string
  dir: string
  identity: HostIdentity
  binding: HostControllerBinding
  controller: HostController
  innerHost: InnerMtlsHost
  pairing: PairingTransport
  fleet?: FleetTransport
  pairPort: number
  runPort: number
  logs: string[]
  invitation(): Promise<{ invitation: FleetInvitation; code: { pairingId: string; secret: string; expiresAt: number } }>
}

async function createHostNode(name: string, machineId: string, options: {
  withFleet?: boolean
  withHandler?: boolean
  limits?: { maxResponseBytes?: number; maxRequestBytes?: number }
  timeouts?: { handlerTimeoutMs?: number }
} = {}): Promise<HostNode> {
  const dir = tempDir('scry-fleet-host-')
  const identity = await ensureHostIdentity(join(dir, 'identity'))
  const binding = await createHostController({
    stateDirectory: join(dir, 'controller'),
    hostId: identity.hostId,
    anchorSHA256: identity.anchorSHA256,
    verifyCSR: identity.verifyCSR,
    issue: identity.issue,
    authorizeWorkspace: (cwd) => cwd,
    startRun: async () => {},
    gate: new ProviderOperationGate(),
    createOutputStore: (directory) => new RunOutputFileStore(directory),
    readSessionStatus: () => 'not_observed'
  })
  cleanups.push(() => binding.close())
  const controller = binding.controller
  const server = await identity.issueHostServer()
  const pairing = new PairingTransport({
    authority: controller.authority,
    serverCertPEM: server.certificatePEM,
    serverKeyPEM: server.privateKeyPEM
  })
  const pairPort = (await pairing.listen()).port
  cleanups.push(() => pairing.close())
  const logs: string[] = []
  let fleet: FleetTransport | undefined
  if (options.withFleet !== false) {
    fleet = await FleetTransport.open({
      stateDirectory: join(dir, 'fleet'),
      localId: machineId,
      label: name,
      host: { authority: controller.authority, hostId: identity.hostId, anchorSHA256: identity.anchorSHA256 },
      ...(options.limits ? { limits: options.limits } : {}),
      ...(options.timeouts ? { timeouts: options.timeouts } : {}),
      log: (line) => { logs.push(line) }
    })
    if (options.withHandler !== false) {
      fleet.handle(async (peerId, request) => ({ from: machineId, peerId, request }))
    }
    cleanups.push(() => fleet?.close())
  }
  const runServer = await identity.issueHostServer()
  const innerHost = new InnerMtlsHost({
    controller,
    serverCertPEM: runServer.certificatePEM,
    serverKeyPEM: runServer.privateKeyPEM,
    caPEM: identity.caCertificatePEM,
    ...(fleet?.remoteRoute ? { remoteRoutes: [fleet.remoteRoute] } : {})
  })
  const runPort = (await innerHost.listen()).port
  cleanups.push(() => innerHost.close())
  return {
    name,
    machineId,
    dir,
    identity,
    binding,
    controller,
    innerHost,
    pairing,
    ...(fleet ? { fleet } : {}),
    pairPort,
    runPort,
    logs,
    async invitation() {
      const code = await controller.authority.begin()
      return { invitation: invitationFor({ identity, pairPort, runPort }, code), code }
    }
  }
}

interface ClientTransport {
  transport: FleetTransport
  dir: string
  logs: string[]
  localId: string
}

async function createClient(
  localId: string,
  options: {
    now?: () => number
    label?: string
    timeouts?: {
      connectMs?: number; callMs?: number; reconnectMinMs?: number; reconnectMaxMs?: number;
      pingIntervalMs?: number; pairingPollMs?: number; handlerTimeoutMs?: number
    }
    limits?: { maxOutbound?: number; maxRequestBytes?: number; maxResponseBytes?: number; maxPeers?: number }
  } = {}
): Promise<ClientTransport> {
  const dir = tempDir('scry-fleet-client-')
  const logs: string[] = []
  const transport = await FleetTransport.open({
    stateDirectory: join(dir, 'fleet'),
    localId,
    now: options.now,
    label: options.label ?? localId,
    timeouts: {
      connectMs: 2_000,
      callMs: 2_000,
      reconnectMinMs: 20,
      reconnectMaxMs: 80,
      pingIntervalMs: 2_000,
      pairingPollMs: 20,
      ...options.timeouts
    },
    ...(options.limits ? { limits: options.limits } : {}),
    log: (line) => { logs.push(line) }
  })
  cleanups.push(() => transport.close())
  return { transport, dir, logs, localId }
}

async function pairClientToHost(client: ClientTransport, host: HostNode) {
  const { invitation, code } = await host.invitation()
  host.fleet!.expectPeerPairing(code.pairingId, client.localId, host.name, code.expiresAt)
  const pending = await client.transport.pairPeer({ id: host.machineId, label: host.name }, invitation)
  expect(pending.state).toBe('pending')
  const grant = await host.controller.authority.confirmLocal(code.pairingId, pending.publicKeySHA256, { approvedVia: 'host_cli' })
  const binding = host.fleet!.approvePeerPairing({
    pairingId: code.pairingId,
    identityKey: pending.publicKeySHA256,
    deviceId: grant.deviceId,
    label: grant.deviceLabel
  })
  const paired = await client.transport.finishPairing(host.machineId)
  expect(paired.state).toBe('paired')
  expect(paired.deviceId).toBe(grant.deviceId)
  return { invitation, pending, grant, binding, paired }
}

async function rawLaneFor(client: ClientTransport, hostId: string, endpoint: FleetEndpoint): Promise<FleetLane> {
  const stateDirectory = join(client.dir, 'fleet')
  const identity = await loadOrCreateFleetIdentity(stateDirectory, client.localId)
  const peer = loadPeers(stateDirectory, identity.publicKeySHA256).get(hostId)
  if (!peer?.certificatePEM) throw new Error('test_client_peer_missing')
  const lane = await FleetLane.open({
    endpoint,
    hostId: peer.hostId,
    credentials: { caPEM: peer.anchorPEM, certPEM: peer.certificatePEM, keyPEM: identity.keyPEM },
    connectTimeoutMs: 2_000
  })
  cleanups.push(() => lane.close())
  return lane
}

// Minimal RFC 6455 relay matching the real relay's role in Scry: host legs
// dial /host and devices dial /; the relay only glues opaque binary frames by
// (hostId, mode). Text frames are relay control and never enter the tunnel.
interface RelayLeg {
  socket: Socket
  role: 'host' | 'device'
  mode: 'run' | 'pair'
  hostId: string
  peer?: RelayLeg
  pending: Buffer
  backlog: Buffer[]
  alive: boolean
}

interface LoopbackWsRelay {
  port: number
  close(): Promise<void>
}

function readWsFrames(buffer: Buffer): { frames: Array<{ opcode: number; payload: Buffer }>; rest: Buffer } {
  const frames: Array<{ opcode: number; payload: Buffer }> = []
  let offset = 0
  while (buffer.length - offset >= 2) {
    const opcode = buffer[offset] & 0x0f
    const masked = (buffer[offset + 1] & 0x80) !== 0
    let length = buffer[offset + 1] & 0x7f
    let header = 2
    if (length === 126) {
      if (buffer.length - offset < 4) break
      length = buffer.readUInt16BE(offset + 2)
      header = 4
    } else if (length === 127) {
      if (buffer.length - offset < 10) break
      length = Number(buffer.readBigUInt64BE(offset + 2))
      header = 10
    }
    const maskLength = masked ? 4 : 0
    if (buffer.length - offset < header + maskLength + length) break
    const payload = Buffer.from(buffer.subarray(offset + header + maskLength, offset + header + maskLength + length))
    if (masked) {
      const mask = buffer.subarray(offset + header, offset + header + 4)
      for (let index = 0; index < payload.length; index++) payload[index] ^= mask[index % 4]
    }
    frames.push({ opcode, payload })
    offset += header + maskLength + length
  }
  return { frames, rest: buffer.subarray(offset) }
}

function wsFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length
  let header: Buffer
  if (length < 126) header = Buffer.from([0x80 | opcode, length])
  else if (length <= 0xffff) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  return Buffer.concat([header, payload])
}

async function startLoopbackWsRelay(): Promise<LoopbackWsRelay> {
  const server = createHttpServer()
  const sockets = new Set<Socket>()
  const queues = new Map<string, { host: RelayLeg[]; device: RelayLeg[] }>()
  const send = (leg: RelayLeg, opcode: number, payload: Buffer): void => {
    if (!leg.alive || leg.socket.destroyed) return
    leg.socket.write(wsFrame(opcode, payload))
  }
  const flush = (from: RelayLeg, to: RelayLeg): void => {
    for (const payload of from.backlog.splice(0)) send(to, 0x2, payload)
  }
  const link = (leg: RelayLeg, peer: RelayLeg): void => {
    leg.peer = peer
    peer.peer = leg
    flush(leg, peer)
    flush(peer, leg)
  }
  const detach = (leg: RelayLeg): void => {
    leg.alive = false
    sockets.delete(leg.socket)
    const queue = queues.get(`${leg.hostId}\0${leg.mode}`)
    if (queue) {
      const list = leg.role === 'host' ? queue.host : queue.device
      const index = list.indexOf(leg)
      if (index >= 0) list.splice(index, 1)
    }
    const peer = leg.peer
    leg.peer = undefined
    if (peer) {
      peer.peer = undefined
      peer.alive = false
      try { peer.socket.destroy() } catch { /* closed */ }
    }
  }
  server.on('upgrade', (request: IncomingMessage, socket: Socket) => {
    const url = new URL(request.url ?? '/', 'http://relay.invalid')
    const role: RelayLeg['role'] = url.pathname === '/host' ? 'host' : 'device'
    const mode: RelayLeg['mode'] = url.searchParams.get('mode') === 'pair' ? 'pair' : 'run'
    const hostId = url.searchParams.get('host') ?? ''
    const accept = createHash('sha1')
      .update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    sockets.add(socket)
    const leg: RelayLeg = { socket, role, mode, hostId, pending: Buffer.alloc(0), backlog: [], alive: true }
    const key = `${hostId}\0${mode}`
    const queue = queues.get(key) ?? { host: [], device: [] }
    queues.set(key, queue)
    const opposite = role === 'host' ? queue.device : queue.host
    const peer = opposite.shift()
    if (peer && peer.alive) link(leg, peer)
    else (role === 'host' ? queue.host : queue.device).push(leg)
    socket.on('data', (chunk: Buffer) => {
      const parsed = readWsFrames(Buffer.concat([leg.pending, chunk]))
      leg.pending = Buffer.from(parsed.rest)
      for (const frame of parsed.frames) {
        if (frame.opcode === 0x2) {
          if (leg.peer?.alive) send(leg.peer, 0x2, frame.payload)
          else leg.backlog.push(frame.payload)
        } else if (frame.opcode === 0x1) {
          if (frame.payload.toString('utf8').includes('"t":"ping"')) send(leg, 0x1, Buffer.from('{"t":"pong"}'))
        } else if (frame.opcode === 0x8) {
          send(leg, 0x8, Buffer.alloc(0))
          socket.destroy()
        } else if (frame.opcode === 0x9) {
          send(leg, 0xa, frame.payload)
        }
      }
    })
    socket.on('error', () => detach(leg))
    socket.on('close', () => detach(leg))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  return {
    port: (server.address() as { port: number }).port,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

describe('FleetTransport daemon-to-daemon channel (real TLS + real host authority)', () => {
  it('pairs as a daemon device, binds machineId, carries calls, and keeps daemon-owned state private', async () => {
    const host = await createHostNode('Host Mac', 'host-machine')
    const seen: Array<{ peerId: string; request: unknown }> = []
    host.fleet!.handle(async (peerId, request) => {
      seen.push({ peerId, request })
      return { from: host.machineId, peerId, request }
    })
    const client = await createClient('client-machine', { label: 'Client Mini' })
    const { paired, pending } = await pairClientToHost(client, host)

    const result = await client.transport.call(host.machineId, { op: 'echo', claimedPeerId: 'spoofed' })
    expect(result).toEqual({
      from: 'host-machine',
      peerId: 'client-machine',
      request: { op: 'echo', claimedPeerId: 'spoofed' }
    })
    // The handler sees the verified, bound machine id, never a request field.
    expect(seen).toHaveLength(1)
    expect(seen[0].peerId).toBe('client-machine')

    expect(host.fleet!.hosts()).toEqual([expect.objectContaining({
      machineId: 'client-machine',
      identityKey: pending.publicKeySHA256,
      deviceId: paired.deviceId
    })])
    expect(client.transport.peers()).toEqual([{ id: host.machineId, label: 'Host Mac', online: true }])
    expect(host.fleet!.peers()).toEqual([])

    // State lives in the daemon-owned private directory with 0600 files.
    const clientState = join(client.dir, 'fleet')
    expect(statSync(clientState).mode & 0o777).toBe(0o700)
    for (const file of ['device-identity.json', 'peers.json']) {
      expect(statSync(join(clientState, file)).mode & 0o777).toBe(0o600)
    }
    const hostState = join(host.dir, 'fleet')
    expect(statSync(join(hostState, 'host-registry.json')).mode & 0o777).toBe(0o600)

    // Restart: the daemon reloads its own persisted identity and peer grant; no
    // App credential or re-pairing is involved.
    client.transport.close()
    const reopened = await FleetTransport.open({
      stateDirectory: clientState,
      localId: client.localId,
      label: 'Client Mini',
      timeouts: { connectMs: 2_000, callMs: 2_000, reconnectMinMs: 20, reconnectMaxMs: 80, pingIntervalMs: 2_000 },
      log: (line) => { client.logs.push(line) }
    })
    cleanups.push(() => reopened.close())
    expect(reopened.initialConnectionPending(host.machineId)).toBe(false)
    await reopened.start()
    expect(reopened.initialConnectionPending(host.machineId)).toBe(true)
    await waitUntil(() => reopened.peers().some((peer) => peer.online), 3_000, 'reopened peer online')
    expect(reopened.initialConnectionPending(host.machineId)).toBe(false)
    expect(await reopened.call(host.machineId, { op: 'echo', afterRestart: true })).toMatchObject({
      from: 'host-machine', peerId: 'client-machine'
    })
    expect(openHostRegistry(hostState).list().map((entry) => entry.machineId)).toEqual(['client-machine'])
  }, 30_000)

  it('reconnects after a dropped lane and stops reconnecting once the host revokes the grant', async () => {
    const host = await createHostNode('Host Mac', 'host-machine')
    const client = await createClient('client-machine', { timeouts: { pingIntervalMs: 80, reconnectMinMs: 20, reconnectMaxMs: 80 } })
    const { grant, paired } = await pairClientToHost(client, host)
    await client.transport.call(host.machineId, { op: 'echo' })
    const fingerprint = grant.certificateSHA256

    const connectedBefore = client.logs.filter((line) => line === 'fleet.connected peer=host-machine').length
    host.innerHost.closePeer(fingerprint)
    await waitUntil(() => client.logs.filter((line) => line === 'fleet.connected peer=host-machine').length > connectedBefore, 3_000, 'reconnect after drop')
    expect(await client.transport.call(host.machineId, { op: 'echo', afterReconnect: true })).toMatchObject({
      peerId: 'client-machine'
    })

    await host.controller.authority.revoke(grant.deviceId)
    await waitUntil(() => client.logs.includes('fleet.unauthorized peer=host-machine'), 3_000, 'revocation detected')
    await waitUntil(() => client.transport.peers().every((peer) => !peer.online), 2_000, 'peer offline after revocation')
    const connectedAtRevocation = client.logs.filter((line) => line === 'fleet.connected peer=host-machine').length
    await expect(client.transport.call(host.machineId, { op: 'echo' })).rejects.toThrow('device_not_authorized')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(client.logs.filter((line) => line === 'fleet.connected peer=host-machine').length).toBe(connectedAtRevocation)
    expect(paired.deviceId).toBe(grant.deviceId)
  }, 30_000)

  it('does not replay a write whose response was lost when the connection drops', async () => {
    const host = await createHostNode('Host Mac', 'host-machine')
    const client = await createClient('client-machine', { timeouts: { reconnectMinMs: 20, reconnectMaxMs: 80 } })
    const { grant } = await pairClientToHost(client, host)
    const writes: unknown[] = []
    const firstWriteStarted = deferred<void>()
    host.fleet!.handle(async (peerId, request) => {
      writes.push({ peerId, request })
      if (writes.length === 1) {
        firstWriteStarted.resolve()
        host.innerHost.closePeer(grant.certificateSHA256)
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
      return { applied: writes.length }
    })

    await expect(client.transport.call(host.machineId, { op: 'schedule.write', value: 1 })).rejects.toThrow()
    await firstWriteStarted.promise
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(writes).toHaveLength(1)
    await waitUntil(() => client.logs.includes('fleet.connected peer=host-machine'), 3_000, 'reconnect after lost reply')
    expect(await client.transport.call(host.machineId, { op: 'schedule.write', value: 2 })).toEqual({ applied: 2 })
    expect(writes).toHaveLength(2)
  }, 30_000)

  it('rejects a machineId conflict, keeps the binding across restarts, and allows rebinding after revocation', async () => {
    const host = await createHostNode('Host Mac', 'host-machine')
    const calls: Array<{ peerId: string; count: number }> = []
    host.fleet!.handle(async (peerId) => {
      calls.push({ peerId, count: calls.length + 1 })
      return { peerId, count: calls.length }
    })
    const first = await createClient('machine-a')
    const firstPair = await pairClientToHost(first, host)
    expect(await first.transport.call(host.machineId, { op: 'echo' })).toMatchObject({ peerId: 'machine-a' })

    // Persisted binding survives a fresh registry read.
    const persisted = openHostRegistry(join(host.dir, 'fleet')).list()
    expect(persisted).toEqual([expect.objectContaining({ machineId: 'machine-a', identityKey: firstPair.pending.publicKeySHA256 })])

    const second = await createClient('machine-a')
    const secondInvitation = await host.invitation()
    host.fleet!.expectPeerPairing(secondInvitation.code.pairingId, 'machine-a', 'Client Mini', secondInvitation.code.expiresAt)
    const secondPending = await second.transport.pairPeer({ id: host.machineId, label: host.name }, secondInvitation.invitation)
    const secondGrant = await host.controller.authority.confirmLocal(secondInvitation.code.pairingId, secondPending.publicKeySHA256, { approvedVia: 'host_cli' })
    expect(() => host.fleet!.approvePeerPairing({
      pairingId: secondInvitation.code.pairingId,
      identityKey: secondPending.publicKeySHA256,
      deviceId: secondGrant.deviceId,
      label: secondGrant.deviceLabel
    })).toThrow('fleet_machine_conflict')
    const secondPaired = await second.transport.finishPairing(host.machineId)
    expect(secondPaired.state).toBe('paired')
    await expect(second.transport.call(host.machineId, { op: 'echo' })).rejects.toThrow('fleet_peer_not_bound')
    expect(calls).toHaveLength(1)

    // Revoking the first identity frees the machineId for the new verified key.
    await host.controller.authority.revoke(firstPair.grant.deviceId)
    const secondBinding = host.fleet!.approvePeerPairing({
      pairingId: secondInvitation.code.pairingId,
      identityKey: secondPending.publicKeySHA256,
      deviceId: secondGrant.deviceId,
      label: secondGrant.deviceLabel
    })
    expect(secondBinding.machineId).toBe('machine-a')
    expect(await second.transport.call(host.machineId, { op: 'echo' })).toMatchObject({ peerId: 'machine-a' })
    expect(calls).toHaveLength(2)
    expect(openHostRegistry(join(host.dir, 'fleet')).list()).toEqual([expect.objectContaining({
      machineId: 'machine-a', identityKey: secondPending.publicKeySHA256
    })])

    // The same verified key can no longer claim another machineId.
    const raw = await rawLaneFor(second, host.machineId, secondInvitation.invitation.endpoint)
    const mismatch = await raw.call(encodeFleetRequest({ op: 'echo' }, 'other-machine'), 2_000)
    expect(mismatch).toEqual({ ok: false, error: 'fleet_machine_mismatch' })
    expect(calls).toHaveLength(2)
  }, 30_000)

  it('rejects re-pairing an actively paired peer without discarding its certificate, and pairs again after forget', async () => {
    const host = await createHostNode('Host Mac', 'host-machine')
    host.fleet!.handle(async (peerId, request) => ({ peerId, request }))
    const client = await createClient('client-machine', { timeouts: { pairingPollMs: 20, reconnectMinMs: 20, reconnectMaxMs: 80 } })
    const first = await pairClientToHost(client, host)
    expect(await client.transport.call(host.machineId, { op: 'echo' })).toMatchObject({ peerId: 'client-machine' })

    const retry = await host.invitation()
    host.fleet!.expectPeerPairing(retry.code.pairingId, client.localId, host.name, retry.code.expiresAt)
    await expect(client.transport.pairPeer({ id: host.machineId, label: host.name }, retry.invitation))
      .rejects.toThrow('fleet_peer_already_paired')
    const stored = loadPeers(join(client.dir, 'fleet'), client.transport.publicKeySHA256).get(host.machineId)
    expect(stored?.deviceId).toBe(first.grant.deviceId)
    expect(stored?.certificatePEM).toBeDefined()
    expect(stored?.pending).toBeUndefined()
    expect(await client.transport.call(host.machineId, { op: 'echo', intact: true })).toMatchObject({ peerId: 'client-machine' })

    await client.transport.removePeer(host.machineId)
    await host.controller.authority.revoke(first.grant.deviceId)
    host.fleet!.revokeHostBinding(first.binding.deviceId)
    const next = await host.invitation()
    host.fleet!.expectPeerPairing(next.code.pairingId, client.localId, host.name, next.code.expiresAt)
    const pending = await client.transport.pairPeer({ id: host.machineId, label: host.name }, next.invitation)
    expect(pending.state).toBe('pending')
    const grant = await host.controller.authority.confirmLocal(next.code.pairingId, pending.publicKeySHA256, { approvedVia: 'host_cli' })
    host.fleet!.approvePeerPairing({
      pairingId: next.code.pairingId,
      identityKey: pending.publicKeySHA256,
      deviceId: grant.deviceId,
      label: grant.deviceLabel
    })
    expect((await client.transport.finishPairing(host.machineId)).state).toBe('paired')
    expect(await client.transport.call(host.machineId, { op: 'echo', repaired: true })).toMatchObject({ peerId: 'client-machine' })
  }, 30_000)

  it('allows re-pairing after the host revoked the bound grant', async () => {
    const host = await createHostNode('Host Mac', 'host-machine')
    host.fleet!.handle(async (peerId, request) => ({ peerId, request }))
    const client = await createClient('client-machine', { timeouts: { pairingPollMs: 20, reconnectMinMs: 20, reconnectMaxMs: 80 } })
    const first = await pairClientToHost(client, host)
    await host.controller.authority.revoke(first.grant.deviceId)
    await waitUntil(() => client.logs.includes('fleet.unauthorized peer=host-machine'), 3_000, 'revocation detected')
    await expect(client.transport.call(host.machineId, { op: 'echo' })).rejects.toThrow('device_not_authorized')

    const next = await host.invitation()
    host.fleet!.expectPeerPairing(next.code.pairingId, client.localId, host.name, next.code.expiresAt)
    const pending = await client.transport.pairPeer({ id: host.machineId, label: host.name }, next.invitation)
    expect(pending.state).toBe('pending')
    const grant = await host.controller.authority.confirmLocal(next.code.pairingId, pending.publicKeySHA256, { approvedVia: 'host_cli' })
    host.fleet!.approvePeerPairing({
      pairingId: next.code.pairingId,
      identityKey: pending.publicKeySHA256,
      deviceId: grant.deviceId,
      label: grant.deviceLabel
    })
    const paired = await client.transport.finishPairing(host.machineId)
    expect(paired).toMatchObject({ state: 'paired', deviceId: grant.deviceId })
    expect(await client.transport.call(host.machineId, { op: 'echo', repaired: true })).toMatchObject({ peerId: 'client-machine' })
  }, 30_000)

  it('retires an expired invitation when the pairing host stops answering', async () => {
    let now = Date.now()
    const host = await createHostNode('Host', 'host-machine')
    const client = await createClient('client-machine', { now: () => now })
    const { invitation, code } = await host.invitation()
    host.fleet!.expectPeerPairing(code.pairingId, client.localId, host.name, code.expiresAt)
    const pending = await client.transport.pairPeer({ id: host.machineId, label: host.name }, invitation)
    expect(pending.state).toBe('pending')
    const retained = () => readFileSync(join(client.dir, 'fleet', 'peers.json'), 'utf8').includes(code.pairingId)
    expect(retained()).toBe(true)
    await host.pairing.close()
    await expect(client.transport.finishPairing(host.machineId)).rejects.toThrow()
    expect(retained()).toBe(true)
    now = code.expiresAt + 5_000
    await waitUntil(() => !retained(), 2_000, 'expired pairing to be cleared offline')
    await expect(client.transport.finishPairing(host.machineId)).rejects.toThrow('fleet_pairing_not_pending')
  })

  it('checks pairing expiry against trusted now rather than a caller-supplied boundAt', () => {
    const registry = openHostRegistry(tempDir('scry-fleet-registry-'))
    const pairingId = '11111111-1111-4111-8111-111111111111'
    const deviceId = '22222222-2222-4222-8222-222222222222'
    registry.expectPairing({ pairingId, machineId: 'client-machine', label: 'Client Mini', expiresAt: 10_000 }, 1_000)
    expect(() => registry.approvePairing({
      pairingId, identityKey: 'a'.repeat(64), deviceId, label: 'Client Mini', boundAt: 9_000
    }, () => true, 10_001)).toThrow('fleet_pairing_expired')
    expect(registry.approvePairing({
      pairingId, identityKey: 'a'.repeat(64), deviceId, label: 'Client Mini', boundAt: 9_000
    }, () => true, 9_500)).toMatchObject({ machineId: 'client-machine', boundAt: 9_000 })
  })

  it('requires the fleet capability and an attached handler, and keeps the lane usable after fleet_unavailable', async () => {
    const legacyHost = await createHostNode('Legacy Host', 'legacy-machine', { withFleet: false })
    const client = await createClient('client-machine')
    const legacyInvitation = await legacyHost.invitation()
    const pending = await client.transport.pairPeer({ id: legacyHost.machineId, label: legacyHost.name }, legacyInvitation.invitation)
    await legacyHost.controller.authority.confirmLocal(legacyInvitation.code.pairingId, pending.publicKeySHA256, { approvedVia: 'host_cli' })
    expect((await client.transport.finishPairing(legacyHost.machineId)).state).toBe('paired')
    await expect(client.transport.call(legacyHost.machineId, { op: 'echo' })).rejects.toThrow('fleet_protocol_unsupported')

    const host = await createHostNode('Host Mac', 'host-machine', { withHandler: false })
    const client2 = await createClient('client-two')
    await pairClientToHost(client2, host)
    await expect(client2.transport.call(host.machineId, { op: 'echo' })).rejects.toThrow('fleet_unavailable')
    host.fleet!.handle(async (peerId, request) => ({ peerId, request }))
    expect(await client2.transport.call(host.machineId, { op: 'echo', attached: true })).toEqual({
      peerId: 'client-two', request: { op: 'echo', attached: true }
    })
  }, 30_000)

  it('enforces request/response bounds, call timeouts, handler timeout, and concurrency ceilings', async () => {
    const host = await createHostNode('Host Mac', 'host-machine', {
      limits: { maxResponseBytes: 1_024 },
      timeouts: { handlerTimeoutMs: 2_000 }
    })
    const client = await createClient('client-machine', {
      limits: { maxRequestBytes: 1_024, maxOutbound: 1 },
      timeouts: { callMs: 150, connectMs: 2_000 }
    })
    const { invitation } = await pairClientToHost(client, host)

    await expect(client.transport.call(host.machineId, { huge: 'x'.repeat(2_000) })).rejects.toThrow('fleet_request_too_large')
    await expect(client.transport.call(host.machineId, { unsupported: BigInt(1) })).rejects.toThrow('fleet_request_not_serializable')

    host.fleet!.handle(async () => 'y'.repeat(2_000))
    await expect(client.transport.call(host.machineId, { op: 'echo' })).rejects.toThrow('fleet_response_too_large')

    const gate = deferred<void>()
    let handlerCalls = 0
    host.fleet!.handle(async () => {
      handlerCalls += 1
      await gate.promise
      return { ok: true }
    })
    const slow = client.transport.call(host.machineId, { op: 'slow' })
    await waitUntil(() => handlerCalls === 1, 2_000, 'handler started')
    await expect(client.transport.call(host.machineId, { op: 'second' })).rejects.toThrow('fleet_busy')
    await expect(slow).rejects.toThrow('fleet_timeout')
    gate.resolve()
    // The abandoned reply is ignored and the kept-alive multiplexed lane remains usable.
    host.fleet!.handle(async (_peerId, request) => ({ ok: true, request }))
    expect(await client.transport.call(host.machineId, { op: 'afterTimeout' })).toEqual({ ok: true, request: { op: 'afterTimeout' } })

    // Inbound per-peer ceiling: 9 concurrent requests over one verified lane, 8 accepted.
    const host2 = await createHostNode('Ceiling Host', 'ceiling-machine', { timeouts: { handlerTimeoutMs: 5_000 } })
    const client2 = await createClient('ceiling-client', { timeouts: { pingIntervalMs: 5_000 } })
    const paired2 = await pairClientToHost(client2, host2)
    const inboundGate = deferred<void>()
    let started = 0
    host2.fleet!.handle(async (_peerId, request) => {
      started += 1
      await inboundGate.promise
      return request
    })
    const lane = await rawLaneFor(client2, host2.machineId, paired2.invitation.endpoint)
    const envelope = encodeFleetRequest({ op: 'ceiling' }, client2.localId)
    const calls = Array.from({ length: 9 }, () => lane.call(envelope, 5_000))
    let busy = 0
    for (const call of calls) {
      void call.then((reply) => { if (!reply.ok && reply.error === 'fleet_busy') busy += 1 }, () => {})
    }
    await waitUntil(() => started === 8, 3_000, '8 handlers started')
    await waitUntil(() => busy === 1, 3_000, '9th request refused busy')
    inboundGate.resolve()
    const replies = await Promise.all(calls)
    expect(replies.filter((reply) => reply.ok)).toHaveLength(8)
    expect(replies.filter((reply) => !reply.ok && reply.error === 'fleet_busy')).toHaveLength(1)

    // Handler deadline is enforced by the host, not only by the caller.
    const host3 = await createHostNode('Deadline Host', 'deadline-machine', { timeouts: { handlerTimeoutMs: 80 } })
    const client3 = await createClient('deadline-client', { timeouts: { callMs: 2_000 } })
    await pairClientToHost(client3, host3)
    host3.fleet!.handle(async () => new Promise(() => {}))
    await expect(client3.transport.call(host3.machineId, { op: 'never' })).rejects.toThrow('fleet_handler_timeout')
    expect(invitation.endpoint.kind).toBe('direct')
  }, 30_000)

  it('holds timed-out handler capacity until settlement, releases it on rejection or synchronous throw, and never retries', async () => {
    const host = await createHostNode('Timeout Capacity Host', 'timeout-capacity-machine', {
      timeouts: { handlerTimeoutMs: 100 }
    })
    const client = await createClient('timeout-capacity-client', { timeouts: { pingIntervalMs: 5_000 } })
    const paired = await pairClientToHost(client, host)
    const lane = await rawLaneFor(client, host.machineId, paired.invitation.endpoint)

    const gates: Array<{ promise: Promise<void>; resolve: () => void; reject: (error: Error) => void }> = []
    let started = 0
    let settled = 0
    host.fleet!.handle(async () => {
      const index = started
      started += 1
      if (!gates[index]) {
        let resolve!: () => void
        let reject!: (error: Error) => void
        const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej })
        gates[index] = { promise, resolve, reject }
      }
      try {
        await gates[index].promise
      } finally {
        settled += 1
      }
      return { index }
    })

    const request = (op: string) => encodeFleetRequest({ op }, client.localId)
    const requestedAt = Date.now()
    const timedOut = Array.from({ length: 8 }, (_, index) => lane.call(request(`hang-${index}`), 5_000))
    await waitUntil(() => started === 8, 2_000, '8 timed-out handlers started')
    const replies = await Promise.all(timedOut)
    expect(Date.now() - requestedAt).toBeLessThan(1_000)
    expect(replies).toEqual(Array.from({ length: 8 }, () => ({ ok: false, error: 'fleet_handler_timeout' })))
    expect(started).toBe(8)
    expect(settled).toBe(0)

    // The timeout reply is immediate while the abandoned handlers still hold
    // both the per-peer and global capacity. Closing the lane does not free
    // capacity for handlers that are still running on the host.
    lane.close()
    const reopenedLane = await rawLaneFor(client, host.machineId, paired.invitation.endpoint)
    expect(await reopenedLane.call(request('over-ceiling'), 500)).toEqual({ ok: false, error: 'fleet_busy' })
    expect(started).toBe(8)

    // Late resolve and late reject each release one slot only when the handler
    // truly settles; the abandoned requests are never retried.
    for (const gate of gates.slice(0, 4)) gate.resolve()
    for (const gate of gates.slice(4)) gate.reject(new Error('late_failure'))
    await waitUntil(() => settled === 8, 2_000, 'timed-out handlers settled')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(started).toBe(8)

    host.fleet!.handle(async (_peerId, request) => ({ ok: true, request }))
    expect(await reopenedLane.call(request('after-settle'), 2_000)).toEqual({
      ok: true,
      result: { ok: true, request: { op: 'after-settle' } }
    })

    // A synchronous throw settles the same way as a rejected handler promise.
    host.fleet!.handle(() => { throw new Error('sync_handler_failure') })
    expect(await reopenedLane.call(request('sync-throw'), 2_000)).toEqual({ ok: false, error: 'sync_handler_failure' })
    host.fleet!.handle(async (_peerId, request) => ({ ok: true, request }))
    expect(await reopenedLane.call(request('after-sync-throw'), 2_000)).toEqual({
      ok: true,
      result: { ok: true, request: { op: 'after-sync-throw' } }
    })
  }, 30_000)

  it('rejects bad invitations and cancelled or denied pairing without trusting the request', async () => {
    const host = await createHostNode('Host Mac', 'host-machine')
    const client = await createClient('client-machine')

    await expect(client.transport.pairPeer({ id: host.machineId, label: 'Host' }, 'not-a-code')).rejects.toThrow('fleet_invalid_invitation')
    await expect(client.transport.pairPeer({ id: client.localId, label: 'Host' }, (await host.invitation()).invitation))
      .rejects.toThrow('fleet_invalid_machine_id')

    const expired = (await host.invitation()).invitation
    await expect(client.transport.pairPeer({ id: host.machineId, label: 'Host' }, { ...expired, expiresAt: Date.now() - 10 }))
      .rejects.toThrow('fleet_invalid_invitation')

    const badSecret = (await host.invitation()).invitation
    await expect(client.transport.pairPeer({ id: host.machineId, label: 'Host' }, { ...badSecret, secret: 'A'.repeat(43) }))
      .rejects.toThrow('invalid_pairing_proof')
    expect(client.transport.peers()).toEqual([])

    const cancelled = await host.invitation()
    const pending = await client.transport.pairPeer({ id: host.machineId, label: 'Host' }, cancelled.invitation)
    expect(pending.state).toBe('pending')
    await host.controller.authority.cancel(cancelled.code.pairingId)
    await expect(client.transport.finishPairing(host.machineId)).rejects.toThrow('pairing_not_active')
    await expect(client.transport.finishPairing(host.machineId)).rejects.toThrow('fleet_pairing_not_pending')

    // The scry1 code format encodes to the existing relay invitation fields.
    const invitation = (await host.invitation()).invitation
    const encoded = `scry1:${Buffer.from(JSON.stringify({
      relayHost: 'scry-relay.example.workers.dev', relayPort: 443, relayTLS: 'system',
      hostId: invitation.hostId, pairingId: invitation.pairingId, secret: invitation.secret, anchorPEM: invitation.anchorPEM
    })).toString('base64url')}`
    const parsed = parseFleetInvitation(encoded, Date.now())
    expect(parsed.endpoint).toEqual({ kind: 'relay', relayHost: 'scry-relay.example.workers.dev', relayPort: 443, relayTLS: 'system' })
    await expect(client.transport.pairPeer({ id: host.machineId, label: 'Host' }, `${encoded.slice(0, -4)}AAAA`)).rejects.toThrow()
  }, 30_000)

  it('registers the fleet transport on the daemon host process with daemon-owned identity', async () => {
    const saved = process.env.SCRY_REMOTE_HOST
    delete process.env.SCRY_REMOTE_HOST
    const daemon = await startTestDaemon()
    try {
      expect(daemon.host.fleet).toBeDefined()
      expect(daemon.host.fleet!.localId).toBe(daemon.host.service.hostId)
      expect(daemon.host.fleet!.remoteRoute?.op).toBe(FLEET_INBOUND_OP)
      const identityPath = join(daemon.userDataDir, 'daemon', 'fleet', 'device-identity.json')
      expect(statSync(identityPath).mode & 0o777).toBe(0o600)
      expect(JSON.parse(readFileSync(identityPath, 'utf8'))).toMatchObject({ machineId: daemon.host.service.hostId })
      // The identity keypair is independent of the App's encrypted connection store.
      const clientDir = join(daemon.userDataDir, 'remote')
      const remoteFiles = (() => { try { return statSync(clientDir) } catch { return undefined } })()
      expect(remoteFiles).toBeDefined()
    } finally {
      await daemon.dispose()
      if (saved !== undefined) process.env.SCRY_REMOTE_HOST = saved
    }
  }, 30_000)

  it('validates persisted peer state and refuses a corrupted file instead of rotating keys', async () => {
    const host = await createHostNode('Host Mac', 'host-machine')
    const client = await createClient('client-machine')
    await pairClientToHost(client, host)
    const stateDirectory = join(client.dir, 'fleet')
    const peersPath = join(stateDirectory, 'peers.json')
    const original = readFileSync(peersPath, 'utf8')
    writeFileSync(peersPath, original.replace('"version":1', '"version":2'))
    await expect(FleetTransport.open({
      stateDirectory,
      localId: 'client-machine'
    })).rejects.toThrow('fleet_peers_corrupt')
    writeFileSync(peersPath, original)

    const identityPath = join(stateDirectory, 'device-identity.json')
    const identity = readFileSync(identityPath, 'utf8')
    await expect(FleetTransport.open({
      stateDirectory,
      localId: 'different-machine'
    })).rejects.toThrow('fleet_machine_identity_changed')
    expect(readFileSync(identityPath, 'utf8')).toBe(identity)

    // A peer bound to a different local device identity is dropped instead of
    // being used with a mismatched key; a fresh operator-approved pairing is needed.
    const cloneDir = tempDir('scry-fleet-clone-')
    mkdirSync(join(cloneDir, 'fleet'), { recursive: true, mode: 0o700 })
    writeFileSync(join(cloneDir, 'fleet', 'peers.json'), original, { mode: 0o600 })
    const stale = await FleetTransport.open({ stateDirectory: join(cloneDir, 'fleet'), localId: 'client-machine' })
    try {
      expect(stale.peers()).toEqual([])
    } finally { stale.close() }

    // Request envelopes enforce the byte cap and reject non-JSON values.
    expect(() => encodeFleetRequest('z'.repeat(FLEET_MAX_REQUEST_BYTES), 'client-machine')).toThrow('fleet_request_too_large')
  }, 30_000)

  it('completes pairing in the background after operator approval without an explicit finish', async () => {
    const host = await createHostNode('Host Mac', 'host-machine')
    const client = await createClient('client-machine', { timeouts: { pairingPollMs: 20, reconnectMinMs: 20 } })
    const { invitation, code } = await host.invitation()
    host.fleet!.expectPeerPairing(code.pairingId, client.localId, host.name, code.expiresAt)
    const pending = await client.transport.pairPeer({ id: host.machineId, label: host.name }, invitation)
    const grant = await host.controller.authority.confirmLocal(code.pairingId, pending.publicKeySHA256, { approvedVia: 'host_cli' })
    host.fleet!.approvePeerPairing({ pairingId: code.pairingId, identityKey: pending.publicKeySHA256, deviceId: grant.deviceId, label: grant.deviceLabel })
    await waitUntil(() => client.transport.peers().some((peer) => peer.online), 3_000, 'background pairing completion')
    expect(await client.transport.call(host.machineId, { op: 'echo' })).toMatchObject({ peerId: 'client-machine' })
  }, 30_000)

  it('resumes a pending pairing poll after a daemon restart instead of losing the invitation', async () => {
    const host = await createHostNode('Host Mac', 'host-machine')
    const client = await createClient('client-machine', { timeouts: { pairingPollMs: 20 } })
    const { invitation, code } = await host.invitation()
    host.fleet!.expectPeerPairing(code.pairingId, client.localId, host.name, code.expiresAt)
    const pending = await client.transport.pairPeer({ id: host.machineId, label: host.name }, invitation)
    const stateDirectory = join(client.dir, 'fleet')
    client.transport.close()

    const reopened = await FleetTransport.open({
      stateDirectory,
      localId: client.localId,
      label: 'client-machine',
      timeouts: { connectMs: 2_000, callMs: 2_000, reconnectMinMs: 20, reconnectMaxMs: 80, pingIntervalMs: 2_000, pairingPollMs: 20 }
    })
    cleanups.push(() => reopened.close())
    const grant = await host.controller.authority.confirmLocal(code.pairingId, pending.publicKeySHA256, { approvedVia: 'host_cli' })
    host.fleet!.approvePeerPairing({ pairingId: code.pairingId, identityKey: pending.publicKeySHA256, deviceId: grant.deviceId, label: grant.deviceLabel })
    await reopened.start()
    await waitUntil(() => reopened.peers().some((peer) => peer.online), 3_000, 'resumed pending pairing')
    expect(await reopened.call(host.machineId, { op: 'echo', resumed: true })).toMatchObject({ peerId: 'client-machine' })
  }, 30_000)

  it('pairs from a scry1 invitation over the existing relay and reuses persisted state after restart', async () => {
    const relay = await startLoopbackWsRelay()
    cleanups.push(() => relay.close())
    const root = tempDir('scry-fleet-relay-host-')
    let hostFleetRoute: AuthenticatedRemoteRoute | undefined
    const lateRoute: AuthenticatedRemoteRoute = {
      op: FLEET_INBOUND_OP,
      handle: async (peer, request) => hostFleetRoute ? await hostFleetRoute.handle(peer, request) : { error: 'fleet_unavailable' }
    }
    const service = await RemoteHostService.create({
      stateDirectory: root,
      remoteRoutes: [lateRoute],
      authorizeWorkspace: (cwd) => cwd,
      startRun: async () => {},
      gate: new ProviderOperationGate(),
      createOutputStore: (directory) => new RunOutputFileStore(directory),
      createTransport: (ctx) => new ReverseTunnelTransport({
        connect: () => createRelayConnectWS({
          url: `ws://127.0.0.1:${relay.port}`,
          hostId: ctx.hostId,
          token: 'isolated-fixture',
          mode: ctx.mode,
          pingIntervalMs: 60_000,
          pongTimeoutMs: 120_000
        }).connect(),
        poolSize: 2
      }),
      relayAdvertisement: { host: '127.0.0.1', port: relay.port, tls: 'plaintext' }
    })
    cleanups.push(() => service.dispose())
    const hostFleet = await FleetTransport.open({
      stateDirectory: join(root, 'fleet'),
      localId: 'relay-host-machine',
      label: 'Relay Host',
      host: { authority: service.authority, hostId: service.hostId, anchorSHA256: service.anchorSHA256 }
    })
    cleanups.push(() => hostFleet.close())
    hostFleetRoute = hostFleet.remoteRoute
    hostFleet.handle(async (peerId, request) => ({ peerId, request }))
    await service.start()
    const emitted = await service.beginPairing()
    expect(emitted.deviceCode).toMatch(/^scry1:/)
    hostFleet.expectPeerPairing(emitted.pairingId, 'relay-client', 'Relay Host', emitted.expiresAt)

    const client = await createClient('relay-client', { timeouts: { pairingPollMs: 1_000, connectMs: 3_000 } })
    const pending = await client.transport.pairPeer({ id: 'relay-host-machine', label: 'Relay Host' }, emitted.deviceCode!)
    expect(pending.state).toBe('pending')
    const grant = await service.confirmPairing(emitted.pairingId, pending.publicKeySHA256)
    hostFleet.approvePeerPairing({
      pairingId: emitted.pairingId,
      identityKey: pending.publicKeySHA256,
      deviceId: grant.deviceId,
      label: grant.deviceLabel
    })
    const paired = await client.transport.finishPairing('relay-host-machine')
    expect(paired.state).toBe('paired')
    expect(await client.transport.call('relay-host-machine', { op: 'echo', over: 'relay' })).toEqual({
      peerId: 'relay-client', request: { op: 'echo', over: 'relay' }
    })
    expect(hostFleet.hosts()).toEqual([expect.objectContaining({ machineId: 'relay-client' })])

    client.transport.close()
    const reopened = await FleetTransport.open({
      stateDirectory: join(client.dir, 'fleet'),
      localId: 'relay-client',
      label: 'relay-client',
      timeouts: { connectMs: 3_000, callMs: 3_000, reconnectMinMs: 30, reconnectMaxMs: 100, pingIntervalMs: 5_000 }
    })
    cleanups.push(() => reopened.close())
    expect(await reopened.call('relay-host-machine', { op: 'echo', restarted: true })).toEqual({
      peerId: 'relay-client', request: { op: 'echo', restarted: true }
    })
  }, 30_000)

  it('rejects ordinary remote grants and self-reported machineIds until the operator explicitly approves a fleet binding', async () => {
    const host = await createHostNode('Host Mac', 'host-machine')
    let handlerCalls = 0
    host.fleet!.handle(async () => { handlerCalls += 1; return { ok: true } })
    const client = await createClient('unbound-machine')
    const { invitation, code } = await host.invitation()
    const pending = await client.transport.pairPeer({ id: host.machineId, label: host.name }, invitation)
    const grant = await host.controller.authority.confirmLocal(code.pairingId, pending.publicKeySHA256, { approvedVia: 'host_cli' })
    expect((await client.transport.finishPairing(host.machineId)).state).toBe('paired')

    // A normal remote grant is not a fleet association; approving without a
    // locally created fleet-pair expectation also fails closed.
    expect(() => host.fleet!.approvePeerPairing({
      pairingId: code.pairingId,
      identityKey: pending.publicKeySHA256,
      deviceId: grant.deviceId,
      label: grant.deviceLabel
    })).toThrow('fleet_pairing_not_expected')
    await expect(client.transport.call(host.machineId, { op: 'echo' })).rejects.toThrow('fleet_peer_not_bound')
    const raw = await rawLaneFor(client, host.machineId, invitation.endpoint)
    expect(await raw.call(encodeFleetRequest({ op: 'echo' }, 'claimed-machine'), 2_000)).toEqual({
      ok: false, error: 'fleet_peer_not_bound'
    })
    expect(handlerCalls).toBe(0)
    expect(host.fleet!.hosts()).toEqual([])
  }, 30_000)

  it('keeps the phone fleet route separate from fleetPeer remote routes', async () => {
    const calls: string[] = []
    let authorized = 0
    const controller = { authorizeDevicePeer: () => { authorized += 1 }, authority: {} } as never
    const phoneRoute: AuthenticatedRemoteRoute = {
      op: 'fleet',
      handle: async () => { calls.push('fleet'); return { fleet: 'phone' } }
    }
    const fleetPeerRoute = createFleetPeerRoute({
      handle: async (peer, envelope) => {
        calls.push(`fleetPeer:${peer.fingerprint}:${envelope.machineId}`)
        return { ok: true }
      }
    })
    const routes = [fleetPeerRoute, phoneRoute]
    const dispatch = (parsed: Record<string, unknown>, peer = 'a'.repeat(64)) =>
      dispatchRemoteRequest(controller, peer, { protocol: HOST_PROTOCOL_VERSION, ...parsed },
        undefined, undefined, undefined, undefined, undefined, false, routes)

    await expect(dispatch({ op: 'fleet', request: { op: 'machine.list' } })).resolves.toEqual({ fleet: 'phone' })
    expect(calls).toEqual(['fleet'])
    expect(authorized).toBe(1)

    await expect(dispatch({
      op: 'fleetPeer',
      fleetPeer: { version: 1, machineId: 'client-machine', request: { op: 'echo' } }
    }, 'b'.repeat(64))).resolves.toEqual({ fleetPeer: { version: 1, result: { ok: true } } })
    expect(calls).toEqual(['fleet', `fleetPeer:${'b'.repeat(64)}:client-machine`])
    expect(authorized).toBe(2)

    await expect(dispatch({
      op: 'fleetPeer',
      request: { op: 'echo' },
      fleet: { version: 1, machineId: 'client-machine', request: { op: 'echo' } }
    })).resolves.toEqual({ error: 'invalid_request' })
    expect(calls).toHaveLength(2)

    const advertised = await dispatch({ op: 'ping' }) as { pong: { capabilities: string[] } }
    expect(advertised.pong.capabilities).toContain('fleetPeer')
    const unavailable = await dispatchRemoteRequest(controller, 'c'.repeat(64), { protocol: HOST_PROTOCOL_VERSION, op: 'ping' },
      undefined, undefined, undefined, undefined, undefined, false,
      [{ ...fleetPeerRoute, available: () => false }, phoneRoute])
    expect((unavailable as { pong: { capabilities: string[] } }).pong.capabilities).not.toContain('fleetPeer')
  })

})
