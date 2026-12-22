import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DesktopRemoteCatalog } from '@shared/desktop-remote'
import {
  applyRemoteCatalogUpdate,
  forgetRemoteCatalog,
  getRemoteCatalogEntry,
  invalidateRemoteCatalog,
  refreshRemoteCatalog,
  watchConnectedRemoteCatalogs
} from './remote-catalog-store'

function catalog(label: string): DesktopRemoteCatalog {
  return {
    projects: [{ path: `/remote/${label}`, label }],
    providers: [],
    providerEvidence: 'host_snapshot',
    sessions: []
  }
}

const connectionId = 'mac2'
const catalogRead = vi.fn<() => Promise<DesktopRemoteCatalog>>()

beforeEach(() => {
  catalogRead.mockReset()
  vi.stubGlobal('window', { scry: { desktopRemote: { catalog: catalogRead } } })
  forgetRemoteCatalog(connectionId)
})

afterEach(() => {
  forgetRemoteCatalog(connectionId)
  vi.unstubAllGlobals()
})

describe('remote catalog store', () => {
  it('coalesces overlapping reads for the same host and clears loading on success', async () => {
    let resolve!: (value: DesktopRemoteCatalog) => void
    catalogRead.mockReturnValue(new Promise<DesktopRemoteCatalog>(done => { resolve = done }))

    const first = refreshRemoteCatalog(connectionId)
    const second = refreshRemoteCatalog(connectionId)

    expect(catalogRead).toHaveBeenCalledTimes(1)
    expect(second).toBe(first)
    expect(getRemoteCatalogEntry(connectionId)).toEqual({ loading: true })

    const response = catalog('initial')
    resolve(response)
    await second
    expect(getRemoteCatalogEntry(connectionId)).toMatchObject({ catalog: response, loading: false, stale: false })
  })

  it('keeps a pushed update when an older catalog read resolves later', async () => {
    let resolve!: (value: DesktopRemoteCatalog) => void
    catalogRead.mockReturnValue(new Promise<DesktopRemoteCatalog>(done => { resolve = done }))

    const pending = refreshRemoteCatalog(connectionId)
    const pushed = catalog('pushed')
    applyRemoteCatalogUpdate({ connectionId, catalog: pushed })
    resolve(catalog('older'))
    await pending

    expect(getRemoteCatalogEntry(connectionId)?.catalog).toBe(pushed)
    expect(getRemoteCatalogEntry(connectionId)).toMatchObject({ loading: false, stale: false })
  })

  it('keeps the last snapshot and reports a failed refresh', async () => {
    const retained = catalog('retained')
    catalogRead.mockResolvedValueOnce(retained)
    await refreshRemoteCatalog(connectionId)

    catalogRead.mockRejectedValueOnce(new Error('offline'))
    await refreshRemoteCatalog(connectionId)

    expect(getRemoteCatalogEntry(connectionId)).toMatchObject({
      catalog: retained,
      loading: false,
      error: 'offline'
    })
  })

  it('marks a retained snapshot stale without discarding its history', async () => {
    const retained = catalog('retained')
    catalogRead.mockResolvedValueOnce(retained)
    await refreshRemoteCatalog(connectionId)

    invalidateRemoteCatalog(connectionId)

    expect(getRemoteCatalogEntry(connectionId)).toMatchObject({ catalog: retained, stale: true })
  })

  it('forgets a host even if its read is still in flight', async () => {
    let resolve!: (value: DesktopRemoteCatalog) => void
    catalogRead.mockReturnValue(new Promise<DesktopRemoteCatalog>(done => { resolve = done }))

    const pending = refreshRemoteCatalog(connectionId)
    forgetRemoteCatalog(connectionId)
    resolve(catalog('late'))
    await pending

    expect(getRemoteCatalogEntry(connectionId)).toBeUndefined()
  })

  it('watches connected catalogs, filters pushed updates, and marks retained history stale when hidden', async () => {
    const visibilityListeners = new Set<() => void>()
    let pushListener: ((update: { connectionId: string; catalog?: DesktopRemoteCatalog }) => void) | undefined
    let unsubscribed = false
    let hidden = false
    const environment = {
      isHidden: () => hidden,
      addVisibilityListener: (listener: () => void) => { visibilityListeners.add(listener) },
      removeVisibilityListener: (listener: () => void) => { visibilityListeners.delete(listener) },
      subscribeUpdate: (listener: (update: { connectionId: string; catalog?: DesktopRemoteCatalog }) => void) => {
        pushListener = listener
        return () => { unsubscribed = true }
      }
    }
    catalogRead.mockResolvedValue(catalog('watched'))

    const stop = watchConnectedRemoteCatalogs([connectionId], environment)
    expect(catalogRead).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(getRemoteCatalogEntry(connectionId)?.catalog).toEqual(catalog('watched')))

    pushListener?.({ connectionId: 'other-host', catalog: catalog('ignored') })
    expect(getRemoteCatalogEntry('other-host')).toBeUndefined()

    hidden = true
    for (const listener of visibilityListeners) listener()
    expect(getRemoteCatalogEntry(connectionId)?.stale).toBe(true)

    stop()
    expect(unsubscribed).toBe(true)
    expect(visibilityListeners.size).toBe(0)
  })
})
