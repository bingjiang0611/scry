import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProviderContext } from '@shared/provider'

const hooks = vi.hoisted(() => ({
  slots: [] as unknown[],
  index: 0,
  input: '',
  listCommands: vi.fn()
}))

vi.mock('react', () => ({
  useRef: (initial: unknown) => {
    const slot = hooks.index++
    if (!(slot in hooks.slots)) hooks.slots[slot] = { current: initial }
    return hooks.slots[slot]
  },
  useState: (initial: unknown) => {
    const slot = hooks.index++
    if (!(slot in hooks.slots)) {
      hooks.slots[slot] = typeof initial === 'function' ? (initial as () => unknown)() : initial
    }
    return [hooks.slots[slot], (value: unknown) => {
      hooks.slots[slot] = typeof value === 'function' ? (value as (current: unknown) => unknown)(hooks.slots[slot]) : value
    }]
  },
  useCallback: (fn: unknown) => {
    hooks.index++
    return fn
  },
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => {
    hooks.index++
    return getSnapshot()
  }
}))

vi.mock('../app-model', () => ({
  providerContextCacheKey: (context: ProviderContext) => `${context.providerId}\0${context.agentProfileId ?? ''}\0${context.cwd ?? ''}`,
  failedSlashCatalog: (cache: Map<string, unknown>, key: string, error: unknown) => {
    cache.delete(key)
    return { commands: [], reason: error instanceof Error ? error.message : String(error) }
  }
}))

const { useAppSlashCommands } = await import('./useAppSlashCommands')

const draftStore = {
  getSnapshot: () => new Map([['draft', { input: hooks.input }]]),
  subscribe: () => () => {}
}
const context: ProviderContext = { providerId: 'pi', cwd: '/repo' }
const originalWindow = (globalThis as { window?: unknown }).window

function render(providerContext: ProviderContext = context) {
  hooks.index = 0
  return useAppSlashCommands(providerContext, draftStore as never, 'draft')
}

beforeEach(() => {
  hooks.slots = []
  hooks.index = 0
  hooks.input = ''
  hooks.listCommands = vi.fn(async () => ({ data: [{ name: 'help', description: 'help', source: 'custom' }], reason: null }))
  ;(globalThis as { window?: unknown }).window = { scry: { listCommands: hooks.listCommands } }
})

afterEach(() => {
  ;(globalThis as { window?: unknown }).window = originalWindow
})

describe('useAppSlashCommands', () => {
  it('does not request the catalog until the menu is opened, and caches the result', async () => {
    const first = render()
    expect(hooks.listCommands).not.toHaveBeenCalled()

    first.refreshSlashCatalog()
    await vi.waitFor(() => expect(hooks.listCommands).toHaveBeenCalledTimes(1))
    expect(hooks.listCommands).toHaveBeenCalledWith(context)

    const second = render()
    expect(second.slashCmds).toEqual([{ name: 'help', description: 'help', source: 'custom' }])
    second.refreshSlashCatalog()
    await Promise.resolve()
    expect(hooks.listCommands).toHaveBeenCalledTimes(1)
  })

  it('retries explicitly and isolates another provider context', async () => {
    const first = render()
    first.refreshSlashCatalog()
    await vi.waitFor(() => expect(hooks.listCommands).toHaveBeenCalledTimes(1))

    first.retrySlash()
    first.refreshSlashCatalog()
    await vi.waitFor(() => expect(hooks.listCommands).toHaveBeenCalledTimes(2))

    const other = render({ providerId: 'codex', cwd: '/repo' })
    other.refreshSlashCatalog()
    await vi.waitFor(() => expect(hooks.listCommands).toHaveBeenCalledTimes(3))
    expect(hooks.listCommands).toHaveBeenLastCalledWith({ providerId: 'codex', cwd: '/repo' })
  })
})
