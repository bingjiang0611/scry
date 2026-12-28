import { describe, expect, it, vi } from 'vitest'
import { handleLocalOp } from '../../main/remote/host-local-ops'
import type { FleetCaller, FleetPortFactory } from '../../shared/fleet-host'
import type { FleetPort, FleetRequest, FleetResult } from '../../shared/fleet'
import type { DaemonLocalGroupDeps } from './deps'
import { fleetLocalOps } from './fleet'

function handler(factory?: FleetPortFactory) {
  const deps = { fleet: factory } as unknown as DaemonLocalGroupDeps
  return fleetLocalOps(deps)['fleet:request']!
}

describe('fleet desktop local op', () => {
  it('validates one request, binds the local peer, and returns the port result', async () => {
    const calls: Array<{ caller: FleetCaller; request: FleetRequest }> = []
    const factory = vi.fn((caller: FleetCaller): FleetPort => ({
      request: (async (request: FleetRequest) => {
        calls.push({ caller, request })
        return { machines: [] } as unknown as FleetResult<FleetRequest>
      }) as FleetPort['request']
    }))
    const reply = await handleLocalOp(
      new Map([['fleetDesktop:request', handler(factory)]]),
      { op: 'fleetDesktop', method: 'request', args: [{ op: 'machine.list' }] },
      'peer-fingerprint'
    )
    expect(reply).toEqual({ result: { machines: [] } })
    expect(calls).toEqual([{
      caller: { surface: 'desktop', scope: 'local', peer: 'peer-fingerprint' },
      request: { op: 'machine.list' }
    }])
  })

  it('rejects invalid arguments and unknown fields before calling the factory', async () => {
    const factory = vi.fn()
    const run = handler(factory)
    await expect(run()).rejects.toThrow('invalid_request')
    await expect(run({ op: 'machine.list', extra: true })).rejects.toThrow('invalid_request')
    await expect(run({ op: 'unknown.op' })).rejects.toThrow('invalid_request')
    expect(factory).not.toHaveBeenCalled()
  })

  it('refuses without a factory and sanitizes port errors', async () => {
    await expect(handler()({ op: 'machine.list' })).rejects.toThrow('fleet_unavailable')
    await expect(handler(() => ({
      request: async () => { throw new Error('schedule_not_found') }
    }))({ op: 'machine.list' })).rejects.toThrow('schedule_not_found')
    await expect(handler(() => ({
      request: async () => { throw new Error('internal detail: /Users/me/secret') }
    }))({ op: 'machine.list' })).rejects.toThrow(/^fleet_error$/)
  })
})
