import type { DesktopRemoteConnection } from '@shared/desktop-remote'
import { REMOTE_ACCESS_COPY as copy } from './constants/copy'
import { createVisibilityPollingController, type VisibilityPollingEnvironment } from './hooks/useVisibilityPolling'

export interface DesktopConnectionsSnapshot {
  connections: DesktopRemoteConnection[]
  loaded: boolean
  refreshing: boolean
  error: string | null
}

export interface DesktopConnectionsStoreOptions {
  list: () => Promise<DesktopRemoteConnection[]>
  errorText?: (error: unknown) => string
  intervalMs?: number
  environment?: VisibilityPollingEnvironment
}

export interface DesktopConnectionsStore {
  refresh: () => Promise<void>
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => DesktopConnectionsSnapshot
}

// Main owns persisted identities and SSH state. Retained host identities are
// history, not proof of reachability while a visibility refresh is pending.
export function createDesktopConnectionsStore(options: DesktopConnectionsStoreOptions): DesktopConnectionsStore {
  const { list, errorText = copy.errorText, intervalMs = 3000, environment } = options
  const isHidden = environment?.isHidden ?? (() => typeof document !== 'undefined' && document.hidden)
  let snapshot: DesktopConnectionsSnapshot = { connections: [], loaded: false, refreshing: true, error: null }
  const listeners = new Set<() => void>()
  let revision = 0
  let inFlight: { revision: number; promise: Promise<void> } | undefined
  const publish = (): void => { for (const listener of listeners) listener() }
  const refresh = (): Promise<void> => {
    if (inFlight) {
      return inFlight.revision === revision ? inFlight.promise : inFlight.promise.then(() => {
        if (!isHidden()) return refresh()
      })
    }
    const request = ++revision
    const promise = (async () => {
      try {
        const connections = await list()
        if (request !== revision) return
        const unchanged = snapshot.loaded && snapshot.error === null && !snapshot.refreshing &&
          JSON.stringify(connections) === JSON.stringify(snapshot.connections)
        if (unchanged) {
          polling.syncSchedule()
          return
        }
        snapshot = { connections, loaded: true, refreshing: false, error: null }
      } catch (error) {
        if (request !== revision) return
        snapshot = { ...snapshot, refreshing: false, error: errorText(error) }
      }
      publish()
      polling.syncSchedule()
    })().finally(() => { inFlight = undefined })
    inFlight = { revision: request, promise }
    return promise
  }
  const polling = createVisibilityPollingController(refresh, intervalMs, environment, () => {
    revision += 1
    snapshot = { ...snapshot, refreshing: true }
    publish()
  }, () => snapshot.connections.length > 0 || snapshot.error !== null)
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener)
    if (listeners.size === 1) polling.start()
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) { polling.stop(); revision += 1 }
    }
  }
  return { refresh, subscribe, getSnapshot: () => snapshot }
}

const store = createDesktopConnectionsStore({
  list: () => window.scry.desktopRemote.list()
})
export const refreshDesktopConnections = store.refresh
export const subscribeDesktopConnections = store.subscribe
export const desktopConnectionsSnapshot = store.getSnapshot
