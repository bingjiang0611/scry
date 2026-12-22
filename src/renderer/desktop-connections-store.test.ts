import { describe, expect, it, vi } from 'vitest'
import type { DesktopRemoteConnection } from '@shared/desktop-remote'
import type { VisibilityPollingEnvironment } from './hooks/useVisibilityPolling'
import { createDesktopConnectionsStore } from './desktop-connections-store'

function testEnvironment(hidden = false): VisibilityPollingEnvironment & { setHidden: (value: boolean) => void; tick: () => void } {
  const listeners = new Set<() => void>()
  let interval: (() => void) | undefined
  let isHidden = hidden
  return {
    isHidden: () => isHidden,
    addVisibilityListener: listener => { listeners.add(listener) },
    removeVisibilityListener: listener => { listeners.delete(listener) },
    setInterval: callback => { interval = callback; return 1 },
    clearInterval: () => { interval = undefined },
    setHidden: value => { isHidden = value; for (const listener of listeners) listener() },
    tick: () => interval?.()
  }
}

function connection(id: string, state: DesktopRemoteConnection['state'] = 'connected'): DesktopRemoteConnection {
  return {
    id,
    label: id,
    hostId: id,
    anchorSHA256: 'sha256',
    ssh: { hostname: '127.0.0.1', port: 22, username: 'test' },
    state,
    expiresAt: 0
  }
}

describe('desktop connections store', () => {
  it('deduplicates overlapping refreshes and publishes the loaded snapshot', async () => {
    const environment = testEnvironment()
    let resolve!: (connections: DesktopRemoteConnection[]) => void
    const list = vi.fn(() => new Promise<DesktopRemoteConnection[]>(done => { resolve = done }))
    const store = createDesktopConnectionsStore({ list, environment })
    const first = store.refresh()
    const second = store.refresh()
    expect(list).toHaveBeenCalledTimes(1)
    resolve([connection('mac2')])
    await Promise.all([first, second])
    expect(store.getSnapshot()).toEqual({
      connections: [connection('mac2')],
      loaded: true,
      refreshing: false,
      error: null
    })
  })

  it('marks visibility refreshes stale and ignores a late response from the previous read', async () => {
    const environment = testEnvironment()
    const pending: Array<(connections: DesktopRemoteConnection[]) => void> = []
    const list = vi.fn(() => new Promise<DesktopRemoteConnection[]>(done => { pending.push(done) }))
    const store = createDesktopConnectionsStore({ list, environment })
    const observed: boolean[] = []
    const unsubscribe = store.subscribe(() => { observed.push(store.getSnapshot().refreshing) })
    environment.setHidden(true)
    environment.setHidden(false)
    expect(list).toHaveBeenCalledTimes(1)
    expect(observed).toContain(true)
    pending[0]([connection('stale', 'disconnected')])
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    expect(store.getSnapshot().connections).toEqual([])
    pending[1]([connection('fresh')])
    await vi.waitFor(() => expect(store.getSnapshot().loaded).toBe(true))
    expect(store.getSnapshot().connections).toEqual([connection('fresh')])
    unsubscribe()
  })

  it('keeps the last good connections and maps read errors', async () => {
    const environment = testEnvironment()
    const list = vi.fn<() => Promise<DesktopRemoteConnection[]>>()
      .mockResolvedValueOnce([connection('mac2')])
      .mockRejectedValueOnce(new Error('ssh offline'))
    const errorText = vi.fn((error: unknown) => `copy:${(error as Error).message}`)
    const store = createDesktopConnectionsStore({ list, errorText, environment })
    await store.refresh()
    await store.refresh()
    expect(store.getSnapshot()).toEqual({
      connections: [connection('mac2')],
      loaded: true,
      refreshing: false,
      error: 'copy:ssh offline'
    })
  })

  it('starts polling on the first listener and stops after the last unsubscribes', async () => {
    const environment = testEnvironment()
    const list = vi.fn(async () => [connection('mac2')])
    const store = createDesktopConnectionsStore({ list, environment })
    const unsubscribe = store.subscribe(() => {})
    expect(list).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(store.getSnapshot().loaded).toBe(true))
    environment.tick()
    expect(list).toHaveBeenCalledTimes(2)
    unsubscribe()
    environment.tick()
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('keeps the snapshot identity when a polling result is unchanged', async () => {
    const environment = testEnvironment()
    const list = vi.fn(async () => [connection('mac2')])
    const store = createDesktopConnectionsStore({ list, environment })
    const observed = vi.fn()
    const unsubscribe = store.subscribe(observed)
    await vi.waitFor(() => expect(store.getSnapshot().loaded).toBe(true))
    const before = store.getSnapshot()
    const published = observed.mock.calls.length
    await store.refresh()
    expect(store.getSnapshot()).toBe(before)
    expect(observed).toHaveBeenCalledTimes(published)
    unsubscribe()
  })

  it('does not poll an empty host list until a manual refresh finds hosts', async () => {
    const environment = testEnvironment()
    const list = vi.fn<() => Promise<DesktopRemoteConnection[]>>()
      .mockResolvedValueOnce([])
      .mockResolvedValue([connection('mac2')])
    const store = createDesktopConnectionsStore({ list, environment })
    const unsubscribe = store.subscribe(() => {})
    expect(list).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(store.getSnapshot().loaded).toBe(true))
    environment.tick()
    expect(list).toHaveBeenCalledTimes(1)
    await store.refresh()
    environment.tick()
    expect(list).toHaveBeenCalledTimes(3)
    unsubscribe()
  })
})
