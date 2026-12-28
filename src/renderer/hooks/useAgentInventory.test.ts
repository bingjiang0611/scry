import { afterEach, expect, it, vi } from 'vitest'
import type { DetectedAgent } from '../env'
import { useAgentInventory } from './useAgentInventory'

const hooks = vi.hoisted(() => ({ slots: [] as unknown[], index: 0 }))

vi.mock('react', () => ({
  useCallback: (fn: unknown) => fn,
  useRef: (current: unknown) => hooks.slots[hooks.index++] ??= { current },
  useState: (initial: unknown) => {
    const slot = hooks.index++
    if (!(slot in hooks.slots)) hooks.slots[slot] = initial
    return [hooks.slots[slot], (update: unknown) => {
      hooks.slots[slot] = typeof update === 'function' ? update(hooks.slots[slot]) : update
    }]
  },
  useEffect: (effect: () => unknown) => {
    const slot = hooks.index++
    if (!(slot in hooks.slots)) hooks.slots[slot] = effect()
  }
}))

const direct = {
  id: 'rotom:0123456789abcdef', registrationId: 'rotom:0123456789abcdef',
  name: 'Direct', bin: 'rotom', path: '/custom/bin/rotom'
}
const legacy = { ...direct, registrationId: 'pi:0123456789abcdef', name: 'Old' }
const ordinary = { id: 'pi:default', name: 'Pi', bin: 'pi', path: '/custom/bin/pi' }
function pendingScan() {
  let resolve!: (agents: DetectedAgent[]) => void
  const promise = new Promise<DetectedAgent[]>(done => { resolve = done })
  return { promise, resolve }
}

function render() {
  hooks.index = 0
  return useAgentInventory(direct.id, 'active-session')
}

afterEach(() => {
  hooks.slots.length = 0
  vi.unstubAllGlobals()
})

it('keeps removal authoritative over a late scan and preserves the active session identity', async () => {
  const fast = pendingScan()
  const old = pendingScan()
  const remove = vi.fn(async () => true)
  const detect = vi.fn().mockResolvedValueOnce([direct, ordinary])
    .mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce([legacy, ordinary])
    .mockResolvedValueOnce([ordinary])
  vi.stubGlobal('window', { setTimeout: vi.fn(), scry: { detect, detectFast: () => fast.promise, removePiProfile: remove } })
  render().rescan()
  await vi.waitFor(() => expect(render().agents).toEqual([direct, ordinary]))
  await render().removePiProfile('pi:default')
  expect(remove).not.toHaveBeenCalled()
  render().rescan()
  await render().removePiProfile(direct.registrationId)
  await vi.waitFor(() => expect(render().agents).toEqual([legacy, ordinary]))
  await render().removePiProfile(direct.registrationId)
  expect(remove).toHaveBeenCalledTimes(1)
  await render().removePiProfile(legacy.registrationId)
  await vi.waitFor(() => expect(render().agents).toEqual([ordinary]))
  old.resolve([legacy, ordinary])
  fast.resolve([direct, ordinary])
  await Promise.all([old.promise, fast.promise])
  expect(render().agents).toEqual([ordinary])
  expect(render().selectedId).toBe(direct.id)
  expect(remove.mock.calls).toEqual([[direct.registrationId], [legacy.registrationId]])
})
