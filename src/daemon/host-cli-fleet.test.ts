import 'reflect-metadata'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { webcrypto } from 'node:crypto'
import { cryptoProvider } from '@peculiar/x509'
import { afterEach, describe, expect, it } from 'vitest'
import { buildIdentity } from '../shared/build-identity'
import { ensureHostIdentity, type HostIdentity } from '../main/remote/host-identity'
import { createHostController, type HostControllerBinding } from '../main/remote/host-controller-factory'
import type { HostController } from '../main/remote/host-controller'
import { InnerMtlsHost } from '../main/remote/inner-mtls-host'
import { PairingTransport } from '../main/remote/pairing-transport'
import { ProviderOperationGate } from '../main/provider-operation-gate'
import { RunOutputFileStore } from '../main/remote/run-output-file'
import type { AuthenticatedRemoteRoute } from '../main/remote/authenticated-remote-route'
import { FLEET_INBOUND_OP } from '../main/remote/fleet-inbound-seam'
import { FleetTransport } from './fleet-transport'
import { encodeFleetInvitation, parseFleetInvitation, type FleetInvitation } from './fleet-transport-protocol'
import { runHostCli, type HostCliIo } from './host-cli'
import { startTestDaemon } from './host-process.harness'
import { cleanupTempDirs } from './host-process.fixtures'

cryptoProvider.set(webcrypto as unknown as Parameters<typeof cryptoProvider.set>[0])

const cleanups: Array<() => void | Promise<void>> = []
const extraDirs: string[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup() } catch { /* cleanup must not hide test failure */ }
  }
  cleanupTempDirs()
  for (const dir of extraDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function shortTempDir(prefix = 'scry-fc-'): string {
  const base = process.platform === 'darwin' ? '/tmp' : tmpdir()
  const dir = mkdtempSync(join(base, prefix))
  extraDirs.push(dir)
  return dir
}

function makeIo(overrides: Partial<HostCliIo> & { answers?: string[] } = {}) {
  const stdoutLines: string[] = []
  const stderrLines: string[] = []
  const queue = [...(overrides.answers ?? [])]
  const io: HostCliIo = {
    stdinIsTTY: true,
    stdoutIsTTY: true,
    stdout: (text) => stdoutLines.push(text),
    stderr: (text) => stderrLines.push(text),
    prompt: async () => queue.shift() ?? '',
    env: { ...process.env, SCRY_EXPERIMENTAL_HOST_CLI: '1' },
    platform: process.platform,
    homeDir: tmpdir(),
    clientIdentity: buildIdentity('test'),
    ...overrides
  }
  return { io, out: () => stdoutLines.join(''), err: () => stderrLines.join('') }
}

function invitationFor(host: { identity: HostIdentity; machineId: string; pairPort: number; runPort: number }, code: {
  pairingId: string; secret: string; expiresAt: number
}): FleetInvitation {
  return {
    version: 1,
    hostId: host.identity.hostId,
    anchorPEM: host.identity.caCertificatePEM,
    anchorSHA256: host.identity.anchorSHA256,
    pairingId: code.pairingId,
    secret: code.secret,
    expiresAt: code.expiresAt,
    machineId: host.machineId,
    endpoint: {
      kind: 'direct',
      pairHost: '127.0.0.1',
      pairPort: host.pairPort,
      runHost: '127.0.0.1',
      runPort: host.runPort
    }
  }
}

interface PeerHost {
  machineId: string
  dir: string
  identity: HostIdentity
  binding: HostControllerBinding
  controller: HostController
  innerHost: InnerMtlsHost
  pairing: PairingTransport
  fleet: FleetTransport
  pairPort: number
  runPort: number
  replaceFleet(next: FleetTransport): void
}

async function createPeerHost(): Promise<PeerHost> {
  const dir = shortTempDir('scry-fc-host-')
  const machineId = 'peer-host-machine'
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
  let fleetRoute: AuthenticatedRemoteRoute | undefined
  const route: AuthenticatedRemoteRoute = {
    op: FLEET_INBOUND_OP,
    handle: async (peer, request) => fleetRoute ? await fleetRoute.handle(peer, request) : { error: 'fleet_unavailable' }
  }
  const runServer = await identity.issueHostServer()
  const innerHost = new InnerMtlsHost({
    controller,
    serverCertPEM: runServer.certificatePEM,
    serverKeyPEM: runServer.privateKeyPEM,
    caPEM: identity.caCertificatePEM,
    remoteRoutes: [route]
  })
  const runPort = (await innerHost.listen()).port
  cleanups.push(() => innerHost.close())
  const fleet = await FleetTransport.open({
    stateDirectory: join(dir, 'fleet'),
    localId: machineId,
    label: 'Peer Host',
    host: { authority: controller.authority, hostId: identity.hostId, anchorSHA256: identity.anchorSHA256 }
  })
  cleanups.push(() => fleet.close())
  fleet.handle(async (peerId, request) => ({ from: machineId, peerId, request }))
  fleetRoute = fleet.remoteRoute
  const host: PeerHost = {
    machineId,
    dir,
    identity,
    binding,
    controller,
    innerHost,
    pairing,
    fleet,
    pairPort,
    runPort,
    replaceFleet(next) {
      host.fleet = next
      next.handle(async (peerId, request) => ({ from: machineId, peerId, request }))
      fleetRoute = next.remoteRoute
    }
  }
  return host
}

async function withEnv<T>(values: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]))
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try { return await run() } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

describe('scry-host fleet pairing entry points', () => {
  it('pairs with fleet-pair and fleet-approve, shows status, and revoke removes the explicit binding', async () => {
    await withEnv({
      SCRY_EXPERIMENTAL_HOST_CLI: '1',
      SCRY_REMOTE_HOST: '1',
      SCRY_REMOTE_RELAY_ENABLED: '0',
      SCRY_REMOTE_LAN: '0'
    }, async () => {
      const logs: string[] = []
      const daemon = await startTestDaemon({ root: shortTempDir('scry-fc-daemon-'), log: (line) => logs.push(line) })
      try {
        expect((await daemon.localOp('localHostAdmin', 'setCliApproval', [true])).error).toBeUndefined()
        const env = { ...process.env, SCRY_EXPERIMENTAL_HOST_CLI: '1' }

        const idIo = makeIo({ userDataDir: daemon.userDataDir, env })
        expect(await runHostCli(['fleet-id', '--json'], idIo.io)).toBe(0)
        const identity = JSON.parse(idIo.out()) as { machineId: string; publicKeySHA256: string; hostId: string; host: boolean }
        expect(identity).toMatchObject({ machineId: daemon.host.fleet!.localId, publicKeySHA256: daemon.host.fleet!.publicKeySHA256, host: true })
        expect(identity.hostId).toBe(daemon.host.service.hostId)

        daemon.host.fleet!.handle(async (peerId, request) => ({ peerId, request }))
        const client = await FleetTransport.open({
          stateDirectory: join(shortTempDir('scry-fc-client-'), 'fleet'),
          localId: 'client-machine',
          label: 'Client Mini',
          timeouts: { connectMs: 2_000, callMs: 2_000, reconnectMinMs: 20, reconnectMaxMs: 80, pairingPollMs: 20 }
        })
        cleanups.push(() => client.close())

        const pairIo = makeIo({ userDataDir: daemon.userDataDir, env })
        expect(await runHostCli(['fleet-pair', 'client-machine', '--label', 'Client Mini'], pairIo.io)).toBe(0)
        const invitationLine = pairIo.out().split('\n').find((line) => line.startsWith('scry1:'))
        expect(invitationLine).toBeDefined()
        const invitation = parseFleetInvitation(invitationLine!)
        expect(invitation.machineId).toBe(identity.machineId)
        expect(invitation.endpoint.kind).toBe('direct')
        expect(pairIo.out()).toContain('ssh -N -L 127.0.0.1:')
        expect(logs.join('\n')).not.toContain(invitation.secret)
        expect(logs.join('\n')).not.toContain(invitationLine!)

        const pending = await client.pairPeer({ id: identity.machineId, label: 'Host' }, invitationLine!)
        expect(pending.state).toBe('pending')

        const approveIo = makeIo({
          userDataDir: daemon.userDataDir,
          env,
          answers: [pending.publicKeySHA256.slice(0, 16), 'yes']
        })
        expect(await runHostCli(['fleet-approve'], approveIo.io)).toBe(0)
        expect(approveIo.out()).toContain('client-machine')
        const paired = await client.finishPairing(identity.machineId)
        expect(paired.state).toBe('paired')
        expect(await client.call(identity.machineId, { op: 'echo', via: 'cli' })).toEqual({
          peerId: 'client-machine', request: { op: 'echo', via: 'cli' }
        })

        const statusIo = makeIo({ userDataDir: daemon.userDataDir, env })
        expect(await runHostCli(['fleet-status', '--json'], statusIo.io)).toBe(0)
        const status = JSON.parse(statusIo.out()) as { hosts: Array<{ machineId: string; deviceId: string; identityKey: string }>; pendingHostPairings: unknown[] }
        expect(status.hosts).toEqual([expect.objectContaining({
          machineId: 'client-machine', identityKey: pending.publicKeySHA256, deviceId: paired.deviceId
        })])
        expect(status.pendingHostPairings).toEqual([])

        const grant = daemon.host.service.authority.inspectLocal().grants.find((item) => item.publicKeySHA256 === pending.publicKeySHA256)
        expect(grant).toBeDefined()
        const revokeIo = makeIo({ userDataDir: daemon.userDataDir, env })
        expect(await runHostCli(['revoke', grant!.deviceId, '--yes'], revokeIo.io)).toBe(0)
        expect(daemon.host.fleet!.hosts()).toEqual([])
        await expect(client.call(identity.machineId, { op: 'echo' })).rejects.toThrow('device_not_authorized')
      } finally {
        await daemon.dispose()
      }
    })
  }, 45_000)

  it('joins a host with fleet-join --wait, survives restarts on both sides, and forgets the outbound peer', async () => {
    await withEnv({
      SCRY_EXPERIMENTAL_HOST_CLI: '1',
      SCRY_REMOTE_HOST: '1',
      SCRY_REMOTE_RELAY_ENABLED: '0',
      SCRY_REMOTE_LAN: '0'
    }, async () => {
      const root = shortTempDir('scry-fc-join-')
      const peerHost = await createPeerHost()
      let daemon = await startTestDaemon({ root })
      let restarted: Awaited<ReturnType<typeof startTestDaemon>> | undefined
      try {
        expect((await daemon.localOp('localHostAdmin', 'setCliApproval', [true])).error).toBeUndefined()
        const env = { ...process.env, SCRY_EXPERIMENTAL_HOST_CLI: '1' }
        const clientMachineId = daemon.host.fleet!.localId
        const code = await peerHost.controller.authority.begin()
        peerHost.fleet.expectPeerPairing(code.pairingId, clientMachineId, 'Client daemon', code.expiresAt)
        const invitation = encodeFleetInvitation(invitationFor(peerHost, code))

        let approved = false
        const joinIo = makeIo({
          userDataDir: daemon.userDataDir,
          env,
          sleep: async () => {
            if (approved) return
            approved = true
            const awaiting = peerHost.controller.authority.inspectLocal().pairings.find((item) => item.state === 'awaiting_local_confirmation' && item.pairingId === code.pairingId)
            if (!awaiting || awaiting.state !== 'awaiting_local_confirmation') throw new Error('host_pairing_not_ready')
            const grant = await peerHost.controller.authority.confirmLocal(code.pairingId, awaiting.proof.publicKeySHA256, { approvedVia: 'host_cli' })
            peerHost.fleet.approvePeerPairing({
              pairingId: code.pairingId,
              identityKey: awaiting.proof.publicKeySHA256,
              deviceId: grant.deviceId,
              label: grant.deviceLabel
            })
          }
        })
        expect(await runHostCli(['fleet-join', invitation, '--wait', '--label', 'Peer Host'], joinIo.io)).toBe(0)
        expect(joinIo.out()).toContain('已配对')

        expect(await daemon.host.fleet!.call(peerHost.machineId, { op: 'echo', step: 'initial' })).toEqual({
          from: peerHost.machineId, peerId: clientMachineId, request: { op: 'echo', step: 'initial' }
        })
        const statusIo = makeIo({ userDataDir: daemon.userDataDir, env })
        expect(await runHostCli(['fleet-status', '--json'], statusIo.io)).toBe(0)
        expect((JSON.parse(statusIo.out()) as { peers: Array<{ id: string; state: string }> }).peers).toEqual([
          expect.objectContaining({ id: peerHost.machineId, state: 'paired' })
        ])

        // Restart the host's fleet state on the same device identity and bindings.
        peerHost.fleet.close()
        const reopenedHostFleet = await FleetTransport.open({
          stateDirectory: join(peerHost.dir, 'fleet'),
          localId: peerHost.machineId,
          label: 'Peer Host',
          host: { authority: peerHost.controller.authority, hostId: peerHost.identity.hostId, anchorSHA256: peerHost.identity.anchorSHA256 }
        })
        cleanups.push(() => reopenedHostFleet.close())
        peerHost.replaceFleet(reopenedHostFleet)
        expect(peerHost.fleet.hosts()).toEqual([expect.objectContaining({ machineId: clientMachineId })])
        expect(await daemon.host.fleet!.call(peerHost.machineId, { op: 'echo', step: 'host-restarted' })).toEqual({
          from: peerHost.machineId, peerId: clientMachineId, request: { op: 'echo', step: 'host-restarted' }
        })

        // Restart the client daemon and verify the persisted daemon-owned peer reconnects.
        await daemon.dispose()
        restarted = await startTestDaemon({ root })
        expect((await restarted.localOp('localHostAdmin', 'setCliApproval', [true])).error).toBeUndefined()
        expect(restarted.host.fleet!.localId).toBe(clientMachineId)
        expect(await restarted.host.fleet!.call(peerHost.machineId, { op: 'echo', step: 'client-restarted' })).toEqual({
          from: peerHost.machineId, peerId: clientMachineId, request: { op: 'echo', step: 'client-restarted' }
        })

        const rejoinIo = makeIo({ userDataDir: restarted.userDataDir, env })
        expect(await runHostCli(['fleet-join', encodeFleetInvitation(invitationFor(peerHost, await peerHost.controller.authority.begin()))], rejoinIo.io)).toBe(1)
        expect(rejoinIo.err()).toContain('fleet-forget')
        expect(await restarted.host.fleet!.call(peerHost.machineId, { op: 'echo', step: 'after-rejected-rejoin' })).toEqual({
          from: peerHost.machineId, peerId: clientMachineId, request: { op: 'echo', step: 'after-rejected-rejoin' }
        })

        const forgetIo = makeIo({ userDataDir: restarted.userDataDir, env })
        expect(await runHostCli(['fleet-forget', peerHost.machineId, '--yes'], forgetIo.io)).toBe(0)
        await expect(restarted.host.fleet!.call(peerHost.machineId, { op: 'echo' })).rejects.toThrow('fleet_unknown_peer')
      } finally {
        if (restarted) await restarted.dispose()
        else await daemon.dispose()
      }
    })
  }, 60_000)
})
