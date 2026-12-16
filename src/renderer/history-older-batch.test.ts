import { describe, expect, it, vi } from 'vitest'
import type { LoadedSessionTurn, SessionHistoryPage } from '@shared/session-history'
import { OLDER_BATCH_LIMITS, loadOlderPages, withinOlderRapidWindow } from './history-older-batch'

function turn(
  id: string,
  options: { items?: number; userText?: string; attachments?: boolean } = {}
): LoadedSessionTurn {
  return {
    runId: id,
    userText: options.userText ?? id,
    done: true,
    ...(options.attachments
      ? { attachments: [{ kind: 'image' as const, name: 'shot.png', mimeType: 'image/png' as const, dataBase64: '' }] }
      : {}),
    items: Array.from({ length: options.items ?? 0 }, (_, index) => ({
      id: `${id}-${index}`, runId: id, text: '', ts: '2026-12-16T00:00:00Z', kind: 'model', stage: 'text'
    }))
  }
}

function page(
  offset: number,
  ids: string[],
  options: { hasOlder?: boolean; totalTurns?: number; items?: number; userText?: string; attachments?: boolean } = {}
): SessionHistoryPage {
  return {
    turns: ids.map((id) => turn(id, options)),
    offset,
    totalTurns: options.totalTurns ?? 100,
    hasOlder: options.hasOlder ?? true,
    completeness: 'partial'
  }
}

describe('withinOlderRapidWindow', () => {
  it('treats a missing settle time as a cold, single-page load', () => {
    expect(withinOlderRapidWindow(null, 1000)).toBe(false)
  })

  it('treats scroll demands within the window as continuous', () => {
    expect(withinOlderRapidWindow(1000, 1000)).toBe(true)
    expect(withinOlderRapidWindow(1000, 1000 + OLDER_BATCH_LIMITS.rapidWindowMs)).toBe(true)
    expect(withinOlderRapidWindow(1000, 1001 + OLDER_BATCH_LIMITS.rapidWindowMs)).toBe(false)
  })
})

describe('loadOlderPages', () => {
  it('loads a single page when the previous load was not rapid', async () => {
    const asked: number[] = []
    const result = await loadOlderPages({
      before: 10,
      rapid: false,
      superseded: () => false,
      loadPage: async (before) => {
        asked.push(before)
        return page(before - 2, [`r${before - 2}`, `r${before - 1}`])
      }
    })
    expect(asked).toEqual([10])
    expect(result?.turns.map((item) => item.runId)).toEqual(['r8', 'r9'])
  })

  it('merges continuous pages up to the configured page cap', async () => {
    const asked: number[] = []
    const result = await loadOlderPages({
      before: 20,
      rapid: true,
      superseded: () => false,
      loadPage: async (before) => {
        asked.push(before)
        return page(before - 1, [`r${before - 1}`])
      }
    })
    expect(asked).toHaveLength(OLDER_BATCH_LIMITS.maxPages)
    expect(result?.turns).toHaveLength(OLDER_BATCH_LIMITS.maxPages)
    expect(result?.offset).toBe(20 - OLDER_BATCH_LIMITS.maxPages)
    expect(result ? result.offset + result.turns.length : null).toBe(20)
  })

  it('stops appending once fetched items reach the batch cap', async () => {
    const asked: number[] = []
    const result = await loadOlderPages({
      before: 20,
      rapid: true,
      superseded: () => false,
      loadPage: async (before) => {
        asked.push(before)
        return page(before - 2, [`r${before - 2}`, `r${before - 1}`], { items: 150 })
      }
    })
    const pages = Math.ceil(OLDER_BATCH_LIMITS.maxItems / 300)
    expect(asked).toHaveLength(pages)
    expect(result?.turns).toHaveLength(pages * 2)
  })

  it('stops appending once fetched text reaches the character cap', async () => {
    const asked: number[] = []
    const result = await loadOlderPages({
      before: 10,
      rapid: true,
      superseded: () => false,
      loadPage: async (before) => {
        asked.push(before)
        return page(before - 1, [`r${before - 1}`], { userText: 'x'.repeat(OLDER_BATCH_LIMITS.maxChars) })
      }
    })
    expect(asked).toEqual([10])
    expect(result?.turns).toHaveLength(1)
  })

  it('does not append more pages once a page carries attachments', async () => {
    const asked: number[] = []
    const result = await loadOlderPages({
      before: 10,
      rapid: true,
      superseded: () => false,
      loadPage: async (before) => {
        asked.push(before)
        return page(before - 1, [`r${before - 1}`], { attachments: true })
      }
    })
    expect(asked).toEqual([10])
    expect(result?.turns).toHaveLength(1)
  })

  it('stops issuing page requests after the elapsed budget is spent', async () => {
    let now = 0
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      now += 30
      return now
    })
    try {
      const asked: number[] = []
      const result = await loadOlderPages({
        before: 30,
        rapid: true,
        superseded: () => false,
        loadPage: async (before) => {
          asked.push(before)
          return page(before - 1, [`r${before - 1}`])
        }
      })
      const pages = Math.floor(OLDER_BATCH_LIMITS.maxElapsedMs / 30) + 1
      expect(asked).toHaveLength(pages)
      expect(result?.turns).toHaveLength(pages)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('stops at the beginning of the session', async () => {
    const asked: number[] = []
    const result = await loadOlderPages({
      before: 4,
      rapid: true,
      superseded: () => false,
      loadPage: async (before) => {
        asked.push(before)
        return page(before - 2, [`r${before - 2}`, `r${before - 1}`], { hasOlder: false })
      }
    })
    expect(asked).toEqual([4])
    expect(result?.hasOlder).toBe(false)
  })

  it.each([page(10, []), { ...page(9, ['r9']), workspaceMissing: true as const }])(
    'does not prepend missing or empty history %#',
    async invalid => {
      const result = await loadOlderPages({
        before: 10, rapid: true, superseded: () => false, loadPage: async () => invalid
      })
      expect(result).toBeNull()
    }
  )

  it('rejects a page whose cursor does not line up with the requested window', async () => {
    const result = await loadOlderPages({
      before: 10,
      rapid: true,
      superseded: () => false,
      loadPage: async (before) => page(before - 3, ['r7', 'r8'])
    })
    expect(result).toBeNull()
  })

  it('rejects pages that disagree on the session turn count', async () => {
    const result = await loadOlderPages({
      before: 10,
      rapid: true,
      superseded: () => false,
      loadPage: async (before) => before === 10
        ? page(8, ['r8', 'r9'])
        : page(6, ['r6', 'r7'], { totalTurns: 101 })
    })
    expect(result?.turns.map((item) => item.runId)).toEqual(['r8', 'r9'])
  })

  it('keeps the pages already fetched when a later page fails', async () => {
    const result = await loadOlderPages({
      before: 10,
      rapid: true,
      superseded: () => false,
      loadPage: async (before) => before === 8 ? null : page(8, ['r8', 'r9'])
    })
    expect(result?.turns.map((item) => item.runId)).toEqual(['r8', 'r9'])
  })

  it('returns no page when the session changes mid-batch', async () => {
    let switched = false
    const asked: number[] = []
    const result = await loadOlderPages({
      before: 10,
      rapid: true,
      superseded: () => switched,
      loadPage: async (before) => {
        asked.push(before)
        switched = true
        return page(before - 2, [`r${before - 2}`, `r${before - 1}`])
      }
    })
    expect(asked).toEqual([10])
    expect(result).toBeNull()
  })
})
