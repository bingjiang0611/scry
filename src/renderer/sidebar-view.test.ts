import { describe, expect, it } from 'vitest'
import { SIDEBAR_TAB_STORAGE_KEY, SIDEBAR_VIEW_STORAGE_KEY, persistSidebarTab, persistSidebarView, readStoredSidebarTab, readStoredSidebarView, toggleSidebarViewShortcut } from './sidebar-view'

const storageOf = (initial: Record<string, string> = {}): Storage => {
  const values = new Map(Object.entries(initial))
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value)
  } as Storage
}

describe('sidebar view persistence', () => {
  it('restores the tab the user left on instead of always defaulting to projects', () => {
    const storage = storageOf()
    persistSidebarView('activity', storage)
    expect(storage.getItem(SIDEBAR_VIEW_STORAGE_KEY)).toBe('activity')
    expect(readStoredSidebarView(storage)).toBe('activity')
  })

  it('defaults to projects for missing, unknown or unreadable storage', () => {
    expect(readStoredSidebarView(storageOf())).toBe('projects')
    expect(readStoredSidebarView(storageOf({ [SIDEBAR_VIEW_STORAGE_KEY]: 'nonsense' }))).toBe('projects')
    expect(readStoredSidebarView(undefined)).toBe('projects')
    expect(readStoredSidebarView({ getItem: () => { throw new Error('denied') } })).toBe('projects')
  })

  it('does not fail the tab switch when storage rejects the write', () => {
    expect(() => persistSidebarView('activity', { setItem: () => { throw new Error('denied') } })).not.toThrow()
  })
})


describe('sidebar view shortcut', () => {
  it('switches from scheduling to sessions before toggling the visible view', () => {
    expect(toggleSidebarViewShortcut({ tab: 'scheduling', view: 'projects' })).toEqual({ tab: 'sessions', view: 'activity' })
    expect(toggleSidebarViewShortcut({ tab: 'sessions', view: 'activity' })).toEqual({ tab: 'sessions', view: 'projects' })
  })
})

describe('sidebar top-level tab persistence', () => {
  it('restores sessions/scheduling and falls back safely', () => {
    const storage = storageOf()
    expect(readStoredSidebarTab(storage)).toBe('sessions')
    persistSidebarTab('scheduling', storage)
    expect(storage.getItem(SIDEBAR_TAB_STORAGE_KEY)).toBe('scheduling')
    expect(readStoredSidebarTab(storage)).toBe('scheduling')
    expect(readStoredSidebarTab(storageOf({ [SIDEBAR_TAB_STORAGE_KEY]: 'invalid' }))).toBe('sessions')
    expect(readStoredSidebarTab({ getItem: () => { throw new Error('denied') } })).toBe('sessions')
    expect(() => persistSidebarTab('scheduling', { setItem: () => { throw new Error('denied') } })).not.toThrow()
  })
})
