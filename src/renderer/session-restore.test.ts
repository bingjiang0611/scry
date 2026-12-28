import { describe, expect, it } from 'vitest'
import {
  SESSION_SELECTION_STORAGE_KEY,
  loadStoredConversation,
  parseStoredSessionSelection,
  persistSessionSelection,
  sessionSelectionAfterTurnDone,
  readStoredSessionSelection
} from './session-restore'

const storageOf = (initial: Record<string, string> = {}): Storage => {
  const values = new Map(Object.entries(initial))
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key)
  } as Storage
}

const selection = {
  cwd: '/workspace/app',
  sessionId: 'session-1',
  providerId: 'pi' as const,
  externalSessionId: 'provider-session-1',
  agentProfileId: 'pi:default'
}

const conversationSummary = (overrides: Record<string, unknown> = {}) => ({
  id: 'conversation-1',
  cwd: '/workspace/app',
  title: 'Hello',
  revision: 1,
  turnCount: 0,
  ...overrides
})

const storedConversation = {
  cwd: '/workspace/app',
  sessionId: null,
  providerId: 'claude' as const,
  conversationId: 'conversation-1'
}

describe('stored session selection', () => {
  it('round-trips the session the user was looking at', () => {
    const storage = storageOf()
    persistSessionSelection(selection, storage)
    expect(readStoredSessionSelection(storage)).toEqual(selection)
  })

  it('keeps the workspace-only state when the user was on a new conversation', () => {
    const storage = storageOf()
    persistSessionSelection({ cwd: '/workspace/app', sessionId: null, providerId: 'claude' }, storage)
    expect(readStoredSessionSelection(storage)).toEqual({ cwd: '/workspace/app', sessionId: null, providerId: 'claude', externalSessionId: undefined, agentProfileId: undefined })
  })

  it('round-trips the conversation the user was reading without storing turns', () => {
    const storage = storageOf()
    persistSessionSelection(storedConversation, storage)
    expect(readStoredSessionSelection(storage)).toEqual(storedConversation)
    expect(Object.keys(JSON.parse(storage.getItem(SESSION_SELECTION_STORAGE_KEY)!)).sort())
      .toEqual(['conversationId', 'cwd', 'providerId', 'sessionId'])
  })

  it('remembers the exact project root when restoring an open work thread', () => {
    const storage = storageOf()
    const thread = { ...storedConversation, projectRootId: 'project-root' }
    persistSessionSelection(thread, storage)
    expect(readStoredSessionSelection(storage)).toEqual(thread)
  })

  it('keeps records written before conversations were remembered readable', () => {
    const storage = storageOf({ [SESSION_SELECTION_STORAGE_KEY]: JSON.stringify(selection) })
    expect(readStoredSessionSelection(storage)?.conversationId).toBeUndefined()
  })

  it('clears the record instead of leaving a stale session behind', () => {
    const storage = storageOf({ [SESSION_SELECTION_STORAGE_KEY]: JSON.stringify(selection) })
    persistSessionSelection(null, storage)
    expect(storage.getItem(SESSION_SELECTION_STORAGE_KEY)).toBeNull()
    expect(readStoredSessionSelection(storage)).toBeNull()
  })

  it('refuses records it cannot re-open honestly', () => {
    expect(parseStoredSessionSelection(null)).toBeNull()
    expect(parseStoredSessionSelection('{')).toBeNull()
    expect(parseStoredSessionSelection('[]')).toBeNull()
    expect(parseStoredSessionSelection(JSON.stringify({ sessionId: 'a', providerId: 'pi' }))).toBeNull()
    expect(parseStoredSessionSelection(JSON.stringify({ cwd: '/w', providerId: 'nope' }))).toBeNull()
    expect(parseStoredSessionSelection(JSON.stringify({ cwd: '/w', providerId: 'legacy_unknown' }))).toBeNull()
  })

  it('survives storage read/write rejection', () => {
    expect(readStoredSessionSelection({ getItem: () => { throw new Error('denied') } })).toBeNull()
    expect(() => persistSessionSelection(selection, {
      setItem: () => { throw new Error('denied') },
      removeItem: () => { throw new Error('denied') }
    })).not.toThrow()
  })
})

describe('remembered conversation restore', () => {
  it('re-opens the conversation only while its id and cwd still match', async () => {
    expect(await loadStoredConversation(storedConversation, async () => conversationSummary()))
      .toEqual(conversationSummary())
  })

  it('also restores a conversation owned by a worktree cwd', async () => {
    const stored = { ...storedConversation, cwd: '/workspace/app/.worktrees/turn-1' }
    expect(await loadStoredConversation(stored, async () => conversationSummary({ cwd: stored.cwd })))
      .toEqual(conversationSummary({ cwd: stored.cwd }))
  })

  it('leaves the workspace-only view when the record moved, archived or was deleted', async () => {
    expect(await loadStoredConversation(storedConversation, async () => conversationSummary({ cwd: '/workspace/other' }))).toBeNull()
    expect(await loadStoredConversation(storedConversation, async () => conversationSummary({ archivedAt: 1 }))).toBeNull()
    expect(await loadStoredConversation(storedConversation, async () => conversationSummary({ deletion: { status: 'complete', fingerprint: 'f' } }))).toBeNull()
    expect(await loadStoredConversation(storedConversation, async () => conversationSummary({ id: 'other-conversation' }))).toBeNull()
  })

  it('distinguishes a missing conversation from a failed read so startup can report it', async () => {
    expect(await loadStoredConversation(storedConversation, async () => null)).toBeNull()
    await expect(loadStoredConversation(storedConversation, async () => { throw new Error('offline') })).rejects.toThrow('offline')
  })

  it('reads nothing for older records without a conversation id', async () => {
    let reads = 0
    expect(await loadStoredConversation({ ...storedConversation, conversationId: undefined }, async () => {
      reads += 1
      return conversationSummary()
    })).toBeNull()
    expect(reads).toBe(0)
  })

  it('accepts a remembered Rotom session and keeps Rotom when a turn records its Provider', () => {
    const stored = parseStoredSessionSelection(JSON.stringify({
      cwd: '/work/rotom', sessionId: 'rotom-session', providerId: 'rotom', agentProfileId: 'rotom:default'
    }))
    expect(stored).toEqual({ cwd: '/work/rotom', sessionId: 'rotom-session', providerId: 'rotom', agentProfileId: 'rotom:default' })
    expect(sessionSelectionAfterTurnDone(
      { runId: 'run', sessionId: 'rotom-session', providerId: 'rotom', agentProfileId: 'rotom:default' },
      'run', { cwd: '/work/rotom', providerId: 'claude' }
    )).toMatchObject({ providerId: 'rotom', agentProfileId: 'rotom:default' })
  })
})
