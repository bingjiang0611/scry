import type { DesktopRemoteCatalog, DesktopRemoteUpdate } from '@shared/desktop-remote'

// One host catalog per saved connection, shared by the sidebar, location picker,
// hosts page and remote conversation. The catalog is a host snapshot: it is kept
// after a disconnect so the user still sees which machine owns a session, but it
// is never proof that the host is reachable or that a Provider still works.
export interface RemoteCatalogEntry {
  catalog?: DesktopRemoteCatalog
  loading: boolean
  stale?: boolean
  error?: string
  unreadSessionKeys?: ReadonlySet<string>
}
export type RemoteCatalogSnapshot = ReadonlyMap<string, RemoteCatalogEntry>

let snapshot: RemoteCatalogSnapshot = new Map()
const listeners = new Set<() => void>()
const revisions = new Map<string, number>()
const inFlight = new Map<string, { revision: number; promise: Promise<void> }>()
let viewedSessionKey: string | null = null

function documentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden
}

export function subscribeRemoteCatalogs(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function getRemoteCatalogSnapshot(): RemoteCatalogSnapshot {
  return snapshot
}

export function getRemoteCatalogEntry(connectionId: string): RemoteCatalogEntry | undefined {
  return snapshot.get(connectionId)
}

export function viewRemoteSession(key: string | null, focused: boolean): void {
  viewedSessionKey = focused ? key : null
  if (!viewedSessionKey) return
  for (const [connectionId, entry] of snapshot) {
    if (!entry.unreadSessionKeys?.has(viewedSessionKey)) continue
    const unreadSessionKeys = new Set(entry.unreadSessionKeys)
    unreadSessionKeys.delete(viewedSessionKey)
    publish(connectionId, { ...entry, unreadSessionKeys })
  }
}

export function remoteCatalogUnread(catalog: DesktopRemoteCatalog, viewedKey: string | null): ReadonlySet<string> {
  const unread = new Set<string>(catalog.unreadSessionKeys ?? [])
  if (viewedKey) unread.delete(viewedKey)
  return unread
}

function publish(connectionId: string, entry: RemoteCatalogEntry): void {
  const next = new Map(snapshot)
  next.set(connectionId, entry)
  snapshot = next
  for (const listener of listeners) listener()
}

export function refreshRemoteCatalog(connectionId: string): Promise<void> {
  const pending = inFlight.get(connectionId)
  if (pending) {
    if (pending.revision === revisions.get(connectionId)) return pending.promise
    return pending.promise.then(() => {
      if (!documentHidden() && snapshot.has(connectionId)) return refreshRemoteCatalog(connectionId)
    })
  }
  const revision = (revisions.get(connectionId) ?? 0) + 1
  revisions.set(connectionId, revision)
  const previous = snapshot.get(connectionId)
  publish(connectionId, { ...previous, loading: true })
  const promise = (async () => {
    try {
      const catalog = await window.scry.desktopRemote.catalog(connectionId)
      if (revisions.get(connectionId) !== revision) return
      const unreadSessionKeys = remoteCatalogUnread(catalog, viewedSessionKey)
      publish(connectionId, { catalog, loading: false, stale: false, unreadSessionKeys })
    } catch (error) {
      if (revisions.get(connectionId) !== revision) return
      publish(connectionId, {
        ...snapshot.get(connectionId),
        loading: false,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  })().finally(() => { inFlight.delete(connectionId) })
  inFlight.set(connectionId, { revision, promise })
  return promise
}

// Forgetting a host must not leave its projects reachable from the picker.
export function forgetRemoteCatalog(connectionId: string): void {
  revisions.set(connectionId, (revisions.get(connectionId) ?? 0) + 1)
  if (!snapshot.has(connectionId)) return
  const next = new Map(snapshot)
  next.delete(connectionId)
  snapshot = next
  for (const listener of listeners) listener()
}

// A push update invalidates any older in-flight read before replacing the entry.
export function applyRemoteCatalogUpdate(update: DesktopRemoteUpdate): void {
  const connectionId = update.connectionId
  if (update.catalog || update.stale) {
    revisions.set(connectionId, (revisions.get(connectionId) ?? 0) + 1)
  }
  if (update.catalog) {
    const unreadSessionKeys = remoteCatalogUnread(update.catalog, viewedSessionKey)
    publish(connectionId, { catalog: update.catalog, loading: false, stale: false, unreadSessionKeys })
  } else if (update.stale) {
    publish(connectionId, { ...snapshot.get(connectionId), loading: false, stale: true })
  }
}

// Hiding the window keeps the last known host snapshot but marks it stale, so a
// visible refresh cannot present old activity as current.
export function invalidateRemoteCatalog(connectionId: string): void {
  revisions.set(connectionId, (revisions.get(connectionId) ?? 0) + 1)
  const retained = snapshot.get(connectionId)
  if (retained) publish(connectionId, { ...retained, stale: true })
}

export interface RemoteCatalogWatchEnvironment {
  isHidden: () => boolean
  addVisibilityListener: (listener: () => void) => void
  removeVisibilityListener: (listener: () => void) => void
  subscribeUpdate: (listener: (update: DesktopRemoteUpdate) => void) => (() => void) | undefined
}

const browserWatchEnvironment = (): RemoteCatalogWatchEnvironment => ({
  isHidden: () => typeof document !== 'undefined' && document.hidden,
  addVisibilityListener: listener => document.addEventListener('visibilitychange', listener),
  removeVisibilityListener: listener => document.removeEventListener('visibilitychange', listener),
  subscribeUpdate: listener => window.scry.onDesktopRemoteUpdate?.(listener)
})

// Keep host session activity fresh while the window is visible. Failed reads keep
// the last snapshot, and hiding marks retained snapshots stale until a fresh read.
export function watchConnectedRemoteCatalogs(
  connectionIds: readonly string[],
  environment: RemoteCatalogWatchEnvironment = browserWatchEnvironment()
): () => void {
  const ids = new Set(connectionIds)
  if (ids.size === 0) return () => {}
  const unsubscribe = environment.subscribeUpdate((update) => {
    if (ids.has(update.connectionId)) applyRemoteCatalogUpdate(update)
  })
  const refreshVisible = (): void => {
    for (const id of ids) {
      if (environment.isHidden()) invalidateRemoteCatalog(id)
      else void refreshRemoteCatalog(id)
    }
  }
  refreshVisible()
  environment.addVisibilityListener(refreshVisible)
  return () => {
    unsubscribe?.()
    environment.removeVisibilityListener(refreshVisible)
  }
}
