import { useEffect, useSyncExternalStore } from 'react'
import type { DesktopRemoteConnection, RemoteSessionRef } from '@shared/desktop-remote'
import { remoteSessionAttentionKey } from '@shared/remote-session-attention'
import {
  applyRemoteCatalogUpdate,
  getRemoteCatalogEntry,
  getRemoteCatalogSnapshot,
  invalidateRemoteCatalog,
  refreshRemoteCatalog,
  subscribeRemoteCatalogs,
  viewRemoteSession
} from '../remote-catalog-store'

export type { RemoteCatalogEntry } from '../remote-catalog-store'

export function useViewedRemoteSession(connectionId?: string, session?: RemoteSessionRef, connected = true): void {
  const key = connectionId && session?.externalSessionId ? remoteSessionAttentionKey(connectionId, session) : null
  useEffect(() => {
    const context = session?.externalSessionId ? {
      cwd: session.cwd, providerId: session.providerId, externalSessionId: session.externalSessionId,
      ...(session.agentProfileId ? { agentProfileId: session.agentProfileId } : {})
    } : null
    let lastFocused = false
    const update = (): void => {
      const focused = connected && document.hasFocus()
      lastFocused = focused
      viewRemoteSession(key, focused)
      if (connectionId) void window.scry.desktopRemote.setViewedSession(connectionId, focused ? context : null).catch(() => {})
    }
    update()
    window.addEventListener('focus', update)
    window.addEventListener('blur', update)
    return () => {
      window.removeEventListener('focus', update)
      window.removeEventListener('blur', update)
      viewRemoteSession(null, false)
      if (connectionId && lastFocused) void window.scry.desktopRemote.setViewedSession(connectionId, null).catch(() => {})
    }
  }, [connected, connectionId, key, session?.agentProfileId, session?.cwd, session?.externalSessionId, session?.providerId])
}

export function useRemoteCatalogs() {
  return useSyncExternalStore(subscribeRemoteCatalogs, getRemoteCatalogSnapshot, getRemoteCatalogSnapshot)
}

export function useRemoteCatalog(connectionId: string) {
  return useSyncExternalStore(
    subscribeRemoteCatalogs,
    () => getRemoteCatalogEntry(connectionId),
    () => getRemoteCatalogEntry(connectionId)
  )
}

// Keep host session activity fresh even when its conversation is not open.
// A failed read retains history, but its error invalidates live activity badges.
export function useConnectedCatalogLoader(connections: readonly DesktopRemoteConnection[], readError: string | null, refreshing = false): void {
  const connected = readError || refreshing ? [] : connections.filter(connection => connection.state === 'connected')
  const subscribedIds = connected.map(connection => connection.id).join('\u0000')
  useEffect(() => {
    if (!subscribedIds) return
    const ids = new Set(subscribedIds.split('\u0000'))
    const unsubscribe = window.scry.onDesktopRemoteUpdate?.((update) => {
      if (ids.has(update.connectionId)) applyRemoteCatalogUpdate(update)
    })
    const refreshVisible = (): void => {
      for (const id of ids) {
        if (typeof document !== 'undefined' && document.hidden) invalidateRemoteCatalog(id)
        else void refreshRemoteCatalog(id)
      }
    }
    refreshVisible()
    document.addEventListener('visibilitychange', refreshVisible)
    return () => {
      unsubscribe?.()
      document.removeEventListener('visibilitychange', refreshVisible)
    }
  }, [subscribedIds])
}
