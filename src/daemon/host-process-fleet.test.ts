import 'reflect-metadata'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { FleetNotification, FleetPort, FleetRequest, FleetResult } from '../shared/fleet'
import type { FleetCaller, FleetNotificationOutlet } from '../shared/fleet-host'
import type { FleetHostContext } from './fleet-host'
import { cleanupTempDirs, localSubscription } from './host-process.fixtures'
import { startTestDaemon } from './host-process.harness'

afterEach(cleanupTempDirs)

const notification: FleetNotification = {
  id: 'fleet-host-1',
  kind: 'schedule_run',
  severity: 'failure',
  title: 'Scry · 计划失败',
  body: '夜间巡检没有完成',
  scheduleId: 'sched-1',
  runId: 'run-1',
  sessionKey: null,
  channels: ['desktop', 'iphone'],
  createdAt: 1_700_000_000_000,
  readAt: null
}

describe('daemon fleet bridge seam', () => {
  it('routes a local fleet request to the injected port and publishes desktop hints', async () => {
    const calls: Array<{ caller: FleetCaller; request: unknown }> = []
    let outlet: FleetNotificationOutlet | undefined
    let context: FleetHostContext | undefined
    let disposed = false
    const daemon = await startTestDaemon({
      fleet: (host) => {
        context = host
        outlet = host.outlet
        return {
          ports: (caller): FleetPort => ({
            request: (async (request: FleetRequest) => {
              calls.push({ caller, request })
              return { machines: [] } as unknown as FleetResult<FleetRequest>
            }) as FleetPort['request']
          }),
          dispose: () => { disposed = true }
        }
      }
    })
    try {
      const reply = await daemon.localOp('fleetDesktop', 'request', [{ op: 'machine.list' }])
      expect(reply).toEqual({ result: { machines: [] } })
      expect(context?.stateDirectory).toBe(join(daemon.userDataDir, 'daemon', 'fleet'))
      expect(context?.fleetPush).toBe(daemon.host.fleetPush)
      const localPeer = daemon.host.service.authority.inspectLocal().grants[0]!.certificateSHA256
      expect(context?.authorizesDevice(localPeer)).toBe(false)
      expect(daemon.host.fleetPush.status()).toEqual({ enabled: false, reason: 'not_configured' })
      expect(calls).toEqual([{
        caller: { surface: 'desktop', scope: 'local', peer: expect.stringMatching(/^[0-9a-f]{64}$/) },
        request: { op: 'machine.list' }
      }])
      const invalid = await daemon.localOp('fleetDesktop', 'request', [{ op: 'machine.list', extra: 1 }])
      expect(invalid).toEqual({ error: 'invalid_request' })

      const handshake = await daemon.request(localSubscription())
      outlet!.publish(notification)
      const notices = await daemon.request(localSubscription(handshake.subscribe))
      expect(notices.subscribe.hints).toContainEqual({ kind: 'fleetNotification', notification })
    } finally {
      await daemon.dispose()
      expect(disposed).toBe(true)
    }
  }, 30_000)
})
