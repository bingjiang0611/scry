import 'reflect-metadata'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPairSync } from 'node:crypto'
import type { FleetCaller } from '../shared/fleet-host'
import type { FleetPort, FleetRequest, FleetResult } from '../shared/fleet'
import type { FleetPushApnsRequest, FleetPushApnsResponse, FleetPushApnsTransport } from './fleet-push-apns'
import { createFleetPush } from './fleet-push'
import { createFleetRemoteRoute } from './fleet-remote'
import { requestOn, withPairedHost } from '../main/remote/desktop-host-fixtures'
import type { RemoteHostService } from '../main/remote/remote-host-service'

const TOKEN = 'AB'.repeat(32)
const keyPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const privateKeyPem = keyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

let directory: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'scry-fleet-routes-'))
})

afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
})

function writePushConfig(): void {
  const keyPath = join(directory, 'AuthKey_TESTKEY123.p8')
  writeFileSync(keyPath, privateKeyPem, { mode: 0o600 })
  chmodSync(keyPath, 0o600)
  const configPath = join(directory, 'fleet-push.json')
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    bundleId: 'com.scry.remote',
    teamId: 'TEAMID1234',
    keyId: 'KEYID12345',
    environment: 'sandbox',
    identity: { kind: 'file', path: keyPath }
  }), { mode: 0o600 })
  chmodSync(configPath, 0o600)
}

function fakeTransport(sent: FleetPushApnsRequest[]): FleetPushApnsTransport {
  return {
    async send(request): Promise<FleetPushApnsResponse> {
      sent.push(request)
      return { status: 200 }
    }
  }
}

function fleetRequest() {
  return { op: 'fleet', request: { op: 'machine.list' } }
}

function pushStatus() {
  return { op: 'fleetPush', method: 'status' }
}

describe('fleet and fleetPush over the real paired host', () => {
  it('reaches both routes, binds the verified peer, and fails closed after revocation', async () => {
    writePushConfig()
    const sent: FleetPushApnsRequest[] = []
    const calls: Array<{ caller: FleetCaller; request: FleetRequest }> = []
    let active: RemoteHostService | undefined
    const push = createFleetPush({
      stateDirectory: directory,
      authorizesDevice: (peer) => active?.authority.authorizesCertificate(peer, 'network') === true,
      transport: fakeTransport(sent)
    })
    const fleetRoute = createFleetRemoteRoute({
      authorize: (peer) => {
        const pairing = active?.authority
        if (!pairing || !pairing.authorizesCertificate(peer, 'network')) return undefined
        return pairing.grantScope(peer) === 'remote' ? 'remote' : undefined
      },
      fleet: (caller) => ({
        request: (async (request: FleetRequest) => {
          calls.push({ caller, request })
          return { machines: [] } as unknown as FleetResult<FleetRequest>
        }) as FleetPort['request']
      })
    })

    await withPairedHost(async (host) => {
      active = host.service
      const fleet = await requestOn(host.lanes, 'control', 'fleet-list', {
        endpoint: host.endpoint,
        request: fleetRequest(),
        replayable: true
      })
      expect(fleet).toEqual({ fleet: { machines: [] } })
      expect(calls).toEqual([{
        caller: { surface: 'iphone', scope: 'remote', peer: host.fingerprint },
        request: { op: 'machine.list' }
      }])

      const notAllowed = await requestOn(host.lanes, 'control', 'fleet-start', {
        endpoint: host.endpoint,
        request: {
          op: 'fleet',
          request: {
            op: 'session.create', clientRequestId: 'c1', machineId: 'm1',
            workspace: { kind: 'path', path: '/tmp/w' },
            model: { provider: 'pi', model: 'auto' }, prompt: 'hi'
          }
        },
        replayable: true
      })
      expect(notAllowed).toEqual({ error: 'fleet_op_not_allowed' })
      expect(calls).toHaveLength(1)

      const register = await requestOn(host.lanes, 'control', 'push-register', {
        endpoint: host.endpoint,
        request: { op: 'fleetPush', method: 'register', token: TOKEN, platform: 'ios' },
        replayable: true
      })
      expect(register).toEqual({ fleetPush: { enabled: true, registered: true } })
      const status = await requestOn(host.lanes, 'control', 'push-status', {
        endpoint: host.endpoint,
        request: pushStatus(),
        replayable: true
      })
      expect(status).toEqual({ fleetPush: { enabled: true, registered: true } })

      const accepted = await push.notify('attention')
      expect(accepted).toMatchObject({ status: 'accepted', accepted: 1 })
      expect(sent).toHaveLength(1)

      await host.service.revokeDevice(host.deviceId)
      const fleetAfterRevoke = await requestOn(host.lanes, 'control', 'fleet-after-revoke', {
        endpoint: host.endpoint,
        request: fleetRequest(),
        replayable: true
      })
      expect(fleetAfterRevoke).toEqual({ error: 'device_not_authorized' })
      const pushAfterRevoke = await requestOn(host.lanes, 'control', 'push-after-revoke', {
        endpoint: host.endpoint,
        request: pushStatus(),
        replayable: true
      })
      expect(pushAfterRevoke).toEqual({ error: 'device_not_authorized' })
      expect(push.registrationStatus(host.fingerprint)).toMatchObject({ registered: false })
      expect(await push.notify('attention')).toMatchObject({ status: 'no_devices', accepted: 0, skipped: 0 })
      expect(sent).toHaveLength(1)
    }, {
      remoteRoutes: [fleetRoute, push.remoteRoute],
      onPeerRevoked: (peer) => push.revokePeer(peer)
    })
  })

  it('keeps an older host without fleet routes compatible and leaks no internals', async () => {
    await withPairedHost(async (host) => {
      expect(await requestOn(host.lanes, 'control', 'old-host-fleet', {
        endpoint: host.endpoint,
        request: fleetRequest(),
        replayable: true
      })).toEqual({ error: 'unknown_op' })
      expect(await requestOn(host.lanes, 'control', 'old-host-push', {
        endpoint: host.endpoint,
        request: pushStatus(),
        replayable: true
      })).toEqual({ error: 'unknown_op' })
    })
  })
})
