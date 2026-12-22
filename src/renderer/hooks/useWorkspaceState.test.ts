import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectMeta } from '../env'
import { useWorkspaceState } from './useWorkspaceState'

const harness = vi.hoisted(() => ({
  states: [] as unknown[],
  refs: new Map<number, { current: unknown }>(),
  cursor: 0
}))

vi.mock('react', () => ({
  useState(initial: unknown) {
    const index = harness.cursor++
    if (!(index in harness.states)) {
      harness.states[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial
    }
    const set = (next: unknown): void => {
      harness.states[index] = typeof next === 'function'
        ? (next as (current: unknown) => unknown)(harness.states[index])
        : next
    }
    return [harness.states[index], set]
  },
  useRef(initial: unknown) {
    const index = harness.cursor++
    if (!harness.refs.has(index)) harness.refs.set(index, { current: initial })
    return harness.refs.get(index)
  },
  useCallback(callback: unknown) { return callback },
  useEffect() {}
}))

function mountHook() {
  harness.cursor = 0
  return useWorkspaceState()
}

async function flushPromises(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
}

describe('useWorkspaceState project refresh', () => {
  beforeEach(() => {
    harness.states = []
    harness.refs.clear()
    harness.cursor = 0
  })

  it('coalesces overlapping refreshes and runs one trailing refresh', async () => {
    const resolvers: Array<(projects: ProjectMeta[]) => void> = []
    const listProjects = vi.fn(() => new Promise<ProjectMeta[]>(resolve => { resolvers.push(resolve) }))
    const catalogHealth = vi.fn(async () => ({ status: 'ready' as const, source: 'empty' as const }))
    vi.stubGlobal('window', { scry: { listProjects, catalogHealth } })

    const { loadProjects } = mountHook()
    loadProjects()
    loadProjects()
    loadProjects()
    await flushPromises()
    expect(listProjects).toHaveBeenCalledTimes(1)
    expect(catalogHealth).toHaveBeenCalledTimes(1)

    resolvers[0]([])
    await flushPromises()
    expect(listProjects).toHaveBeenCalledTimes(2)
    expect(catalogHealth).toHaveBeenCalledTimes(2)

    loadProjects()
    loadProjects()
    await flushPromises()
    expect(listProjects).toHaveBeenCalledTimes(2)
    resolvers[1]([])
    await flushPromises()
    expect(listProjects).toHaveBeenCalledTimes(3)
    resolvers[2]([])
    await flushPromises()

    loadProjects()
    await flushPromises()
    expect(listProjects).toHaveBeenCalledTimes(4)
    resolvers[3]([])
    await flushPromises()
  })

  it('drops an in-flight snapshot when a newer refresh is queued', async () => {
    const resolvers: Array<(projects: ProjectMeta[]) => void> = []
    const listProjects = vi.fn(() => new Promise<ProjectMeta[]>(resolve => { resolvers.push(resolve) }))
    const catalogHealth = vi.fn(async () => ({ status: 'ready' as const, source: 'empty' as const }))
    vi.stubGlobal('window', { scry: { listProjects, catalogHealth } })

    const { loadProjects } = mountHook()
    loadProjects()
    await flushPromises()
    loadProjects()
    resolvers[0]([{ cwd: '/stale', name: 'stale', mtime: 0, sessions: [] }])
    await flushPromises()
    expect(listProjects).toHaveBeenCalledTimes(2)
    expect(mountHook().projects).toEqual([])

    resolvers[1]([{ cwd: '/current', name: 'current', mtime: 0, sessions: [] }])
    await flushPromises()
    expect(mountHook().projects).toEqual([{ cwd: '/current', name: 'current', mtime: 0, sessions: [] }])
  })
})

describe('useWorkspaceState refresh errors', () => {
  beforeEach(() => {
    harness.states = []
    harness.refs.clear()
    harness.cursor = 0
  })

  it('allows a later refresh after a synchronous bridge error', async () => {
    const listProjects = vi.fn(() => { throw new Error('bridge unavailable') })
    const catalogHealth = vi.fn(async () => ({ status: 'ready' as const, source: 'empty' as const }))
    vi.stubGlobal('window', { scry: { listProjects, catalogHealth } })

    const { loadProjects } = mountHook()
    loadProjects()
    await flushPromises()
    expect(listProjects).toHaveBeenCalledTimes(1)

    const recovered = vi.fn(async () => [] as ProjectMeta[])
    window.scry.listProjects = recovered
    loadProjects()
    await flushPromises()
    expect(recovered).toHaveBeenCalledTimes(1)
  })
})
