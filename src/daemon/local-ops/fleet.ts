import { localOpCaller, type LocalOpHandler } from '../../main/remote/host-local-ops'
import { parseFleetRequest, type FleetRequest } from '../../shared/fleet'
import { fleetErrorCode } from '../../shared/fleet-host'
import type { DaemonLocalOpGroup } from './deps'

function parseOne(args: unknown[]): FleetRequest {
  if (args.length !== 1) throw new Error('invalid_request')
  try {
    return parseFleetRequest(args[0])
  } catch {
    throw new Error('invalid_request')
  }
}

// The desktop surface may use every fleet op; the injected factory still decides whether
// this caller is authorized. Invalid requests and unknown outcomes are never retried.
export const fleetLocalOps: DaemonLocalOpGroup = (deps) => ({
  'fleet:request': (async (...args: unknown[]) => {
    const request = parseOne(args)
    const peer = localOpCaller() ?? null
    const port = deps.fleet?.({ surface: 'desktop', scope: 'local', peer })
    if (!port) throw new Error('fleet_unavailable')
    try {
      return await port.request(request)
    } catch (error) {
      throw new Error(fleetErrorCode(error))
    }
  }) as LocalOpHandler
})
