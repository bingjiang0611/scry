import { afterEach, describe, expect, it, vi } from 'vitest'
import { DESKTOP_HISTORY_CHUNK_BYTES } from '../../shared/desktop-remote'
import { HISTORY_PAGE_BUDGET } from '../../shared/session-history'
import { desktopReaderFixture, removeFixtureRoots } from './desktop-host-reader.fixtures'
import { discardTraceArchiveTurns } from '../transcript-archive-discard'

const roots: string[] = []
afterEach(() => { vi.restoreAllMocks(); removeFixtureRoots(roots) })
function fixture() {
  const created = desktopReaderFixture()
  roots.push(created.root)
  return created
}

describe('desktop history page budget', () => {
  it('pages real structured archive turns and rejects a stale page snapshot', async () => {
    // Fixture chronology must not depend on writes crossing a wall-clock millisecond.
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 9, 14))
    const f = fixture()
    for (let i = 0; i < 3; i++) expect(f.archive(i)).toBe(true)
    const first = await f.read({ kind: 'history', context: f.context })
    if (first.kind !== 'history') throw new Error('wrong kind')
    expect(first.history.status).toBe('available')
    // D6/G7: the newest page carries up to 10 turns instead of the old 2.
    expect(first.history.turns.map(turn => turn.userText)).toEqual(['prompt 0', 'prompt 1', 'prompt 2'])
    expect(first.history.turns[2].items[0]).toMatchObject({ kind: 'model', text: 'answer 2', id: 'event-2' })
    expect(first.history.hasOlder).toBe(false)
    const older = await f.read({ kind: 'history', context: f.context, before: 2, snapshot: first.history.snapshot })
    expect(older).toMatchObject({ kind: 'history', history: { turns: [{ userText: 'prompt 0' }, { userText: 'prompt 1' }], hasOlder: false } })
    f.archive(3)
    await expect(f.read({ kind: 'history', context: f.context, before: first.history.before, snapshot: first.history.snapshot })).rejects.toThrow('history_snapshot_changed')
  })

  // D6/G7: the device page is bounded by the same byte budget as the Mac — 1 MiB on the newest page,
  // 2 MiB below a cursor. Whole turns are dropped from the oldest side and the offset moves with them.
  it('cuts the device page by the page byte budget instead of shipping an oversized page', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 9, 14))
    const f = fixture()
    const heavy = 'x'.repeat(400 * 1024)
    for (let i = 0; i < 12; i++) expect(f.archive(i, `${i}-${heavy}`)).toBe(true)
    const first = await f.read({ kind: 'history', context: f.context })
    if (first.kind !== 'history') throw new Error('wrong kind')
    expect(Buffer.byteLength(JSON.stringify(first.history.turns), 'utf8')).toBeLessThanOrEqual(HISTORY_PAGE_BUDGET.first.bytes)
    // The newest turn always survives; the older ones are still reachable through `before`.
    expect(first.history.turns.at(-1)?.userText).toBe('prompt 11')
    expect(first.history.turns.length).toBeLessThan(HISTORY_PAGE_BUDGET.first.turns)
    expect(first.history.hasOlder).toBe(true)
    expect(first.history.before).toBe(12 - first.history.turns.length)
    const older = await f.read({ kind: 'history', context: f.context, before: first.history.before, snapshot: first.history.snapshot })
    if (older.kind !== 'history') throw new Error('wrong kind')
    expect(Buffer.byteLength(JSON.stringify(older.history.turns), 'utf8')).toBeLessThanOrEqual(HISTORY_PAGE_BUDGET.older.bytes)
    // A page below a cursor carries more than the newest one: 2 MiB against 1 MiB.
    expect(older.history.turns.length).toBeGreaterThan(first.history.turns.length)
    expect(older.history.turns.at(-1)?.userText).toBe(`prompt ${11 - first.history.turns.length}`)
  })

  // G6: a discarded turn stays in the archive but leaves every page, so the byte-budget walk must keep
  // counting the turns it actually serves — otherwise the cursor repeats or skips the pages around it.
  it('walks past a discarded turn without losing or repeating a served turn', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 9, 14))
    const f = fixture()
    const heavy = 'x'.repeat(400 * 1024)
    for (let i = 0; i < 12; i++) expect(f.archive(i, `${i}-${heavy}`)).toBe(true)
    await discardTraceArchiveTurns({
      userDataDir: f.userDataDir, cwd: f.context.cwd, sessionId: f.context.externalSessionId,
      providerId: 'codex', runIds: new Set(['run-5', 'run-6']), at: 1
    })
    const served: string[] = []
    let before: number | undefined
    let snapshot: string | undefined
    for (let page = 0; page < 10; page += 1) {
      const read = await f.read({ kind: 'history', context: f.context, ...(before === undefined ? {} : { before }), ...(snapshot === undefined ? {} : { snapshot }) })
      if (read.kind !== 'history') throw new Error('wrong kind')
      served.push(...read.history.turns.map(turn => turn.userText))
      snapshot = read.history.snapshot
      if (!read.history.hasOlder) break
      before = read.history.before
    }
    // Twelve archived turns, two discarded: the ten that remain are served exactly once each. Pages come
    // newest first, so the union is compared by turn, not by the order the pages arrived in.
    const kept = [0, 1, 2, 3, 4, 7, 8, 9, 10, 11]
    const order = (value: string) => Number(value.replace('prompt ', ''))
    expect(served).toHaveLength(kept.length)
    expect([...served].sort((left, right) => order(left) - order(right))).toEqual(kept.map(index => `prompt ${index}`))
  })

  it('losslessly chunks oversized single turns without changing history pagination', async () => {
    const f = fixture()
    const text = '中文🙂\"\n'.repeat(400_000)
    expect(f.archive(0)).toBe(true)
    expect(f.archive(1, text)).toBe(true)
    // Old clients retain their bounded response contract.
    await expect(f.read({ kind: 'history', context: f.context })).rejects.toThrow('desktop_evidence_response_too_large')
    const query = { kind: 'history' as const, context: f.context, byteChunks: true as const }
    const first = await f.read(query)
    if (first.kind !== 'history_chunk') throw new Error('expected chunked history')
    expect(first.totalBytes).toBeGreaterThan(4 * 1024 * 1024)
    const chunks: Buffer[] = []
    let page = first
    let offset = 0
    while (offset < first.totalBytes) {
      expect(page).toMatchObject({ id: first.id, offset, totalBytes: first.totalBytes })
      expect(Buffer.byteLength(JSON.stringify({ desktop: page }))).toBeLessThan(4 * 1024 * 1024)
      const bytes = Buffer.from(page.data, 'base64')
      expect(bytes.length).toBe(Math.min(DESKTOP_HISTORY_CHUNK_BYTES, first.totalBytes - offset))
      chunks.push(bytes)
      offset += bytes.length
      if (offset < first.totalBytes) {
        const next = await f.read({ ...query, chunk: { id: first.id, offset } })
        if (next.kind !== 'history_chunk') throw new Error('missing continuation')
        page = next
      }
    }
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    // D6/G7: the page is now bounded by the 1 MiB byte budget, so the oversized turn is the page and the
    // turn before it is reachable through `before`. The turn itself is still delivered whole.
    expect(result).toMatchObject({ kind: 'history', history: { status: 'available', hasOlder: true, before: 1 } })
    expect(result.history.turns.map((turn: { userText: string }) => turn.userText)).toEqual(['prompt 1'])
    expect(result.history.turns[0].items[0].text).toBe(text)
  })

  it('binds cursors to context and authorization while pinning bytes to one snapshot', async () => {
    const f = fixture()
    f.archive(0, 'x'.repeat(5 * 1024 * 1024))
    const query = { kind: 'history' as const, context: f.context, byteChunks: true as const }
    const first = await f.read(query)
    if (first.kind !== 'history_chunk') throw new Error('expected chunked history')
    const continuation = { ...query, chunk: { id: first.id, offset: DESKTOP_HISTORY_CHUNK_BYTES } }
    await expect(f.read({ ...continuation, context: { ...f.context, agentProfileId: 'other' } })).rejects.toThrow('invalid_history_chunk')
    await expect(f.read({ ...continuation, before: 0 })).rejects.toThrow('invalid_history_chunk')
    await expect(f.read({ ...continuation, chunk: { id: first.id, offset: 1 } })).rejects.toThrow('invalid_history_chunk')
    f.archive(1)
    // A continuation finishes the already-captured page, not the new archive.
    await expect(f.read(continuation)).resolves.toMatchObject({ kind: 'history_chunk', id: first.id, totalBytes: first.totalBytes, data: Buffer.alloc(DESKTOP_HISTORY_CHUNK_BYTES, 'x').toString('base64') })
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000)
    await expect(f.read(continuation)).rejects.toThrow('invalid_history_chunk')
    f.revoke()
    await expect(f.read(continuation)).rejects.toThrow('workspace_not_authorized')
  })

  it('evicts abandoned pages within the cache bound and releases completed pages', async () => {
    const f = fixture()
    f.archive(0, 'x'.repeat(5 * 1024 * 1024))
    const query = { kind: 'history' as const, context: f.context, byteChunks: true as const }
    const ids: string[] = []
    for (let i = 0; i < 5; i++) {
      const page = await f.read(query)
      if (page.kind !== 'history_chunk') throw new Error('expected chunked history')
      ids.push(page.id)
    }
    await expect(f.read({ ...query, chunk: { id: ids[0], offset: DESKTOP_HISTORY_CHUNK_BYTES } })).rejects.toThrow('invalid_history_chunk')
    // Read the final chunk directly to prove terminal pages are released.
    const first = await f.read(query)
    if (first.kind !== 'history_chunk') throw new Error('expected chunked history')
    const offset = Math.floor((first.totalBytes - 1) / DESKTOP_HISTORY_CHUNK_BYTES) * DESKTOP_HISTORY_CHUNK_BYTES
    await expect(f.read({ ...query, chunk: { id: first.id, offset } })).resolves.toMatchObject({ kind: 'history_chunk', offset })
    await expect(f.read({ ...query, chunk: { id: first.id, offset } })).rejects.toThrow('invalid_history_chunk')
  })

})
