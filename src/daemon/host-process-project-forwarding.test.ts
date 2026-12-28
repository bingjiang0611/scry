import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { DesktopRemoteClient } from '../main/remote/desktop-client'
import { decrypt, encrypt, ssh } from '../main/remote/desktop-client-fixtures'
import { parseInvitation } from '../main/remote/desktop-client-validation'
import { connectDesktopLane } from '../main/remote/desktop-lane'
import { desktopTlsRequest } from '../main/remote/desktop-transport'
import { ExecutionTargetRouter } from '../main/remote/execution-targets'
import { cleanupTempDirs, tempDir } from './host-process.fixtures'
import { startTestDaemon } from './host-process.harness'

afterEach(() => {
  vi.unstubAllEnvs()
  cleanupTempDirs()
})

it('reconciles a forwarded project turn on the execution host after the gateway forgets the live run', async () => {
  const daemon = await startTestDaemon()
  const directory = tempDir()
  const inputs = join(directory, 'provider-inputs')
  vi.stubEnv('SCRY_ELECTRON_SMOKE_INPUTS', inputs)
  // Only the SSH port forwarding is replaced. The desktop client still pairs and
  // exchanges frames with the daemon's real, authenticated loopback listeners.
  const client = () => new DesktopRemoteClient({ directory, encrypt, decrypt }, {
    openTunnel: async ({ pairPort, runPort }) => ({
      pairPath: String(pairPort), runPath: String(runPort), alive: true, close: async () => {}
    }),
    tlsRequest: options => desktopTlsRequest({ ...options, path: undefined, host: '127.0.0.1', port: Number(options.path) }),
    openLane: endpoint => connectDesktopLane({ ...endpoint, path: undefined, host: '127.0.0.1', port: Number(endpoint.path) })
  })
  let desktop = client()
  try {
    const { service } = daemon.host
    const invitation = await service.beginDesktopPairing()
    const pending = await desktop.pair({ label: 'Execution target', ssh, invitation })
    await service.confirmPairing(parseInvitation(invitation).pairingId, pending.publicKeySHA256)
    const id = pending.connection.id
    await desktop.finishPairing(id)
    await desktop.connect(id)
    await desktop.catalog(id)
    const cwd = daemon.workspace
    const { rootId } = await desktop.projectChat(id, { cwd })
    const phonePeer = 'a'.repeat(64)
    const gateway = new ExecutionTargetRouter({
      gateway: { hostId: randomUUID(), label: 'Gateway' }, client: () => desktop,
      authorizePeer: peer => { if (peer !== phonePeer) throw new Error('device_not_authorized') }
    })
    const { binding } = (await desktop.executionTargets())[0]
    const send = (request: Record<string, unknown>) =>
      gateway.dispatch(phonePeer, { op: 'target', target: { id, binding }, request })
    expect(await send({ op: 'projectChat', cwd })).toMatchObject({ projectChat: { rootId } })
    const intentId = randomUUID()
    const projectChat = { rootId, conversationId: rootId }
    const request = {
      op: 'projectSubmit', intentId,
      detail: JSON.stringify({ cwd, providerId: 'codex', prompt: 'side chat report forwarded', projectChat })
    }
    const first = await send(request)
    expect(first).toMatchObject({ status: 'recorded', runId: expect.any(String) })
    const runId = String(first.runId)
    await expect.poll(() => desktop.runStatus(id, runId), { timeout: 20_000 }).toMatchObject({ state: 'settled' })
    expect(await desktop.intents(id)).toEqual([])
    await desktop.dispose()
    desktop = client()
    await desktop.connect(id)
    expect(await send({ op: 'intentStatusAtLog', intentId })).toMatchObject({ intent: { runId, state: 'settled' } })
    expect(await send(request)).toMatchObject({ runId, status: 'duplicate' })
    await desktop.runStatus(id, runId)
    await expect(send({ ...request, detail: request.detail.replace('forwarded', 'changed') })).rejects.toThrow('intent_payload_conflict')
    expect(await desktop.intents(id)).toEqual([])
    expect(await send({ op: 'projectHistory', cwd, ...projectChat })).toMatchObject({
      page: { totalTurns: 1, turns: [{ userText: 'side chat report forwarded' }] }
    })
    expect(readFileSync(inputs, 'utf8').trim().split('\n')).toHaveLength(1)
  } finally {
    await desktop.dispose()
    await daemon.dispose()
  }
}, 60_000)
