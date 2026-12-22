import type { RemoteStatus } from '@shared/remote'
import { projectRemote, type RemotePairingViewModel } from './remote-pairing'
import { createVisibilityPollingController, type VisibilityPollingEnvironment } from './hooks/useVisibilityPolling'

export interface RemotePairingSnapshot {
  view: RemotePairingViewModel | null
  refreshing: boolean
  readError: string | null
}

export interface RemotePairingStoreOptions {
  read: () => Promise<RemoteStatus>
  project?: (status: RemoteStatus) => RemotePairingViewModel
  errorText?: (error: unknown) => string
  intervalMs?: number
  environment?: VisibilityPollingEnvironment
}

export interface RemotePairingStore {
  refresh: () => Promise<void>
  invalidate: () => void
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => RemotePairingSnapshot
}

export function createRemotePairingStore(options: RemotePairingStoreOptions): RemotePairingStore {
  const { read, project = projectRemote, errorText = error => String((error as Error)?.message ?? error), intervalMs = 2000, environment } = options
  const isHidden = environment?.isHidden ?? (() => typeof document !== 'undefined' && document.hidden)
  let snapshot: RemotePairingSnapshot = { view: null, refreshing: true, readError: null }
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
        const status = await read()
        if (request !== revision) return
        snapshot = { view: project(status), refreshing: false, readError: null }
      } catch (error) {
        if (request !== revision) return
        snapshot = { view: null, refreshing: false, readError: errorText(error) }
      }
      publish()
    })().finally(() => {
      if (inFlight?.revision === request) inFlight = undefined
    })
    inFlight = { revision: request, promise }
    return promise
  }
  const invalidate = (): void => {
    revision += 1
    snapshot = { ...snapshot, refreshing: true }
    publish()
  }
  let polling: ReturnType<typeof createVisibilityPollingController> | undefined
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener)
    if (listeners.size === 1) {
      polling = createVisibilityPollingController(refresh, intervalMs, environment, invalidate)
      polling.start()
    }
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) {
        polling?.stop()
        polling = undefined
        revision += 1
        inFlight = undefined
        snapshot = { view: null, refreshing: true, readError: null }
      }
    }
  }
  return { refresh, invalidate, subscribe, getSnapshot: () => snapshot }
}

const store = createRemotePairingStore({
  read: () => window.scry.remoteStatus()
})
export const refreshRemotePairing = store.refresh
export const invalidateRemotePairing = store.invalidate
export const subscribeRemotePairing = store.subscribe
export const remotePairingSnapshot = store.getSnapshot
