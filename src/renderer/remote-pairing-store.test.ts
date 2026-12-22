import { describe, expect, it, vi } from 'vitest'
import type { RemoteStatus } from '@shared/remote'
import type { VisibilityPollingEnvironment } from './hooks/useVisibilityPolling'
import { createRemotePairingStore } from './remote-pairing-store'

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

const disabled: RemoteStatus = { enabled: false }

describe('remote pairing store', () => {
  it('deduplicates overlapping refreshes and publishes the projected view', async () => {
    const environment = testEnvironment()
    let resolve!: (status: RemoteStatus) => void
    const read = vi.fn(() => new Promise<RemoteStatus>(done => { resolve = done }))
    const store = createRemotePairingStore({ read, environment })
    const first = store.refresh()
    const second = store.refresh()
    expect(read).toHaveBeenCalledTimes(1)
    resolve(disabled)
    await Promise.all([first, second])
    expect(store.getSnapshot()).toEqual({
      view: { kind: 'disabled' },
      refreshing: false,
      readError: null
    })
  })

  it('marks visibility refreshes stale and ignores a late response from the previous read', async () => {
    const environment = testEnvironment()
    const pending: Array<(status: RemoteStatus) => void> = []
    const read = vi.fn(() => new Promise<RemoteStatus>(done => { pending.push(done) }))
    const store = createRemotePairingStore({ read, environment })
    const observed: boolean[] = []
    const unsubscribe = store.subscribe(() => { observed.push(store.getSnapshot().refreshing) })
    environment.setHidden(true)
    environment.setHidden(false)
    expect(read).toHaveBeenCalledTimes(1)
    expect(observed).toContain(true)
    pending[0]({ enabled: false })
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    expect(store.getSnapshot().view).toBeNull()
    pending[1](disabled)
    await vi.waitFor(() => expect(store.getSnapshot().view?.kind).toBe('disabled'))
    expect(store.getSnapshot().readError).toBeNull()
    unsubscribe()
  })

  it('clears the stale view and maps read errors', async () => {
    const environment = testEnvironment()
    const read = vi.fn<() => Promise<RemoteStatus>>()
      .mockResolvedValueOnce(disabled)
      .mockRejectedValueOnce(new Error('daemon offline'))
    const errorText = vi.fn((error: unknown) => `copy:${(error as Error).message}`)
    const store = createRemotePairingStore({ read, errorText, environment })
    await store.refresh()
    await store.refresh()
    expect(store.getSnapshot()).toEqual({
      view: null,
      refreshing: false,
      readError: 'copy:daemon offline'
    })
  })

  it('starts polling on the first listener and stops after the last unsubscribes', async () => {
    const environment = testEnvironment()
    const read = vi.fn(async () => disabled)
    const store = createRemotePairingStore({ read, environment })
    const unsubscribe = store.subscribe(() => {})
    expect(read).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(store.getSnapshot().view?.kind).toBe('disabled'))
    environment.tick()
    expect(read).toHaveBeenCalledTimes(2)
    unsubscribe()
    environment.tick()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('resets retained state on teardown and does not let a stalled old read block or overwrite a remount', async () => {
    const environment = testEnvironment()
    const pending: Array<(status: RemoteStatus) => void> = []
    const read = vi.fn(() => new Promise<RemoteStatus>(done => { pending.push(done) }))
    const store = createRemotePairingStore({ read, environment })
    const unsubscribe = store.subscribe(() => {})
    expect(read).toHaveBeenCalledTimes(1)
    unsubscribe()
    expect(store.getSnapshot()).toEqual({ view: null, refreshing: true, readError: null })

    const remount = store.subscribe(() => {})
    expect(read).toHaveBeenCalledTimes(2)
    pending[1](disabled)
    await vi.waitFor(() => expect(store.getSnapshot().view?.kind).toBe('disabled'))
    pending[0]({ enabled: false })
    await Promise.resolve()
    expect(store.getSnapshot().view).toEqual({ kind: 'disabled' })
    remount()
  })
})
