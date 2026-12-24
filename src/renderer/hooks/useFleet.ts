import { useSyncExternalStore } from 'react'
import { pickFleetCopy, type FleetCopy } from '../constants/fleet-copy'
import {
  fleetLocaleSnapshot,
  fleetSessionsSnapshot,
  fleetSnapshot,
  fleetUnreadSnapshot,
  subscribeFleet,
  type FleetState
} from '../fleet-store'

export function useFleet(): FleetState {
  return useSyncExternalStore(subscribeFleet, fleetSnapshot, fleetSnapshot)
}

export function useFleetUnreadBadge(): number | null {
  return useSyncExternalStore(subscribeFleet, fleetUnreadSnapshot, fleetUnreadSnapshot)
}

export function useFleetCopy(): FleetCopy {
  const locale = useSyncExternalStore(subscribeFleet, fleetLocaleSnapshot, fleetLocaleSnapshot)
  return pickFleetCopy(locale)
}

export function useFleetSessions(): FleetState['sessions'] {
  return useSyncExternalStore(subscribeFleet, fleetSessionsSnapshot, fleetSessionsSnapshot)
}
