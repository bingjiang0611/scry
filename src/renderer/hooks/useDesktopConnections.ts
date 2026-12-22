import { useSyncExternalStore } from 'react'
import type { DesktopRemoteConnection } from '@shared/desktop-remote'
import type { DesktopConnectionsSnapshot } from '../desktop-connections-store'
import { subscribeDesktopConnections, desktopConnectionsSnapshot } from '../desktop-connections-store'
import { REMOTE_ACCESS_COPY as copy } from '../constants/copy'

export function useDesktopConnections(): DesktopConnectionsSnapshot {
  return useSyncExternalStore(subscribeDesktopConnections, desktopConnectionsSnapshot, desktopConnectionsSnapshot)
}

export function desktopConnectionLabel(connection: DesktopRemoteConnection, error: string | null, refreshing = false): string {
  return refreshing ? copy.loadingDesktopStatus : error ? copy.status.unknown : connection.reconnecting ? copy.reconnecting : copy.status[connection.state]
}
