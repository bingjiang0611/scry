import { ipcRenderer } from 'electron'
import type { FleetPort, FleetRequest, FleetResult } from '../shared/fleet'

export const fleetApi = {
  fleet: {
    request: <R extends FleetRequest>(request: R): Promise<FleetResult<R>> =>
      ipcRenderer.invoke('fleet:request', request)
  } satisfies FleetPort
}
