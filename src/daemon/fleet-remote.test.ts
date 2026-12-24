import { describe, expect, it, vi } from 'vitest'
import { dispatchRemoteRequest } from '../main/remote/inner-mtls-dispatch'
import { REMOTE_PROTOCOL_VERSION } from '../shared/desktop-remote'
import type { FleetCaller, FleetPortFactory } from '../shared/fleet-host'
import type { FleetPort, FleetRequest, FleetResult } from '../shared/fleet'
import { createFleetRemoteRoute } from './fleet-remote'

const PEER = 'a'.repeat(64)

function portFactory(result: unknown = { machines: [] }) {
  const calls: Array<{ caller: FleetCaller; request: FleetRequest }> = []
  const factory: FleetPortFactory = vi.fn((caller: FleetCaller): FleetPort => ({
    request: (async (request: FleetRequest) => {
      calls.push({ caller, request })
      return result as FleetResult<FleetRequest>
    }) as FleetPort['request']
  }))
  return { factory, calls }
}

describe('fleet remote route', () => {
  it('denies peers without a verified remote-scope grant before parsing', async () => {
    const factory = vi.fn()
    const route = createFleetRemoteRoute({ authorize: () => undefined, fleet: factory })
    await expect(route.handle(PEER, { op: 'fleet', request: { op: 'machine.list' } }))
      .resolves.toEqual({ error: 'device_not_authorized' })
    expect(factory).not.toHaveBeenCalled()
  })

  it('allows remote management ops and binds the verified peer identity', async () => {
    const { factory, calls } = portFactory()
    const route = createFleetRemoteRoute({ authorize: (peer) => peer === PEER ? 'remote' : undefined, fleet: factory })
    await expect(route.handle(PEER, { op: 'fleet', request: { op: 'schedule.list' } }))
      .resolves.toEqual({ fleet: { machines: [] } })
    expect(calls).toEqual([{
      caller: { surface: 'iphone', scope: 'remote', peer: PEER },
      request: { op: 'schedule.list', limit: 50 }
    }])
  })

  it('rejects unknown fields and malformed envelopes', async () => {
    const route = createFleetRemoteRoute({ authorize: () => 'remote', fleet: portFactory().factory })
    await expect(route.handle(PEER, { op: 'fleet', request: { op: 'machine.list' }, extra: 1 }))
      .resolves.toEqual({ error: 'invalid_request' })
    await expect(route.handle(PEER, { op: 'fleet', request: { op: 'machine.list', extra: true } }))
      .resolves.toEqual({ error: 'invalid_request' })
    await expect(route.handle(PEER, { op: 'fleet', request: 'machine.list' }))
      .resolves.toEqual({ error: 'invalid_request' })
  })

  it('does not allow starting, steering, waiting on, or interrupting runs from a paired phone', async () => {
    const { factory, calls } = portFactory()
    const route = createFleetRemoteRoute({ authorize: () => 'remote', fleet: factory })
    const denied = [
      { op: 'session.create', clientRequestId: 'c1', machineId: 'm1', workspace: { kind: 'path', path: '/tmp/w' }, model: { provider: 'pi', model: 'auto' }, prompt: 'hi' },
      { op: 'session.send', sessionKey: 's1', message: 'hi', clientRequestId: 'c2' },
      { op: 'session.wait', sessionKey: 's1' },
      { op: 'session.interrupt', sessionKey: 's1' }
    ]
    for (const request of denied) {
      await expect(route.handle(PEER, { op: 'fleet', request })).resolves.toEqual({ error: 'fleet_op_not_allowed' })
    }
    expect(calls).toEqual([])
  })

  it('reports unavailable port and sanitized port failures', async () => {
    const route = createFleetRemoteRoute({ authorize: () => 'remote' })
    await expect(route.handle(PEER, { op: 'fleet', request: { op: 'machine.list' } }))
      .resolves.toEqual({ error: 'fleet_unavailable' })
    const failing = createFleetRemoteRoute({
      authorize: () => 'remote',
      fleet: () => ({ request: (async () => { throw new Error('fleet_not_ready') }) as FleetPort['request'] })
    })
    await expect(failing.handle(PEER, { op: 'fleet', request: { op: 'machine.list' } }))
      .resolves.toEqual({ error: 'fleet_not_ready' })
  })

  it('runs through dispatch after transport metadata is stripped and grant is re-authorized', async () => {
    const { factory, calls } = portFactory({ schedules: [] })
    const route = createFleetRemoteRoute({ authorize: () => 'remote', fleet: factory })
    const controller = {
      authorizeDevicePeer: vi.fn(),
      authority: { updateDeviceLabel: vi.fn(async () => undefined) }
    }
    const reply = await dispatchRemoteRequest(
      controller as never,
      PEER,
      {
        protocol: REMOTE_PROTOCOL_VERSION,
        keepAlive: true,
        deviceLabel: 'iPhone',
        op: 'fleet',
        request: { op: 'schedule.list' }
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      [route]
    )
    expect(reply).toEqual({ fleet: { schedules: [] } })
    expect(controller.authority.updateDeviceLabel).toHaveBeenCalledWith(PEER, 'iPhone')
    expect(controller.authorizeDevicePeer).toHaveBeenCalledWith(PEER)
    expect(calls[0]?.request).toEqual({ op: 'schedule.list', limit: 50 })
  })

  it('keeps old clients compatible: unknown ops still answer unknown_op', async () => {
    const controller = { authorizeDevicePeer: vi.fn() }
    const reply = await dispatchRemoteRequest(
      controller as never,
      PEER,
      { protocol: REMOTE_PROTOCOL_VERSION, op: 'notAFleetOp' },
      undefined, undefined, undefined, undefined, undefined, false, []
    )
    expect(reply).toEqual({ error: 'unknown_op' })
  })
})
