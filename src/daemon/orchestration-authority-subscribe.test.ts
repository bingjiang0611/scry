import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import type { SessionProjectionRow } from '../host-runtime/orchestration/types'
import { authoritySubscribeDeps } from './orchestration-authority-subscribe'
import { HISTORY_PAGE_BUDGET } from '../shared/session-history'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function projectionWithTurns(count: number): { sink: EventSink; session: SessionProjectionRow } {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-w28c-d6-'))
  roots.push(userDataDir)
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  for (let ordinal = 1; ordinal <= count; ordinal += 1) {
    sink.handle.db.prepare(
      `INSERT INTO orch_p_turn (session_key, ordinal, run_id, ordinal_origin, user_text_preview, delivery, rev_seq)
       VALUES ('session-1', ?, ?, 'native', ?, 'sent', ?)`
    ).run(ordinal, `run-${ordinal}`, `第 ${ordinal} 轮`, ordinal)
  }
  return {
    sink,
    session: {
      sessionKey: 'session-1', conversationId: null, provider: 'codex', profile: 'work', cwd: '/tmp/中文工作区',
      title: null, ts: 1, pinnedAt: null, archivedAt: null, lastRunId: null, lastRunOutcome: null,
      activeRunId: null, pendingQuestions: 0, legacy: false, revSeq: 1,
      catalog: { nativeSessionId: 'native-1' } as SessionProjectionRow['catalog'],
      parentSessionKey: null, rootSessionKey: null, lineage: null, createdBy: null
    }
  }
}

function serviceOf(read: ReturnType<typeof vi.fn>) {
  return {
    controller: { readHistoryTurnsPage: read, readDesktop: vi.fn() },
    authority: { grantScope: () => 'remote' as const },
    hostId: 'host-1'
  }
}

import { applyServedPageCursor } from '../host-runtime/orchestration/subscribe-detail-page'

/**
 * D6/G7: the device pages bodies with the same `d6:` cursor the host hands out, so a page below a
 * cursor is the page below that turn — not the newest page again, which is what made the first page
 * and the cursor two unrelated windows. The projection and the host's history list number their turns
 * differently, so a history page continues from the offset the host itself served.
 */
describe('D6/G7: device detail paging continues the d6 cursor', () => {
  it('serves the newest 10 turns on the first read and 40 turns below the history cursor', async () => {
    const { sink, session } = projectionWithTurns(HISTORY_PAGE_BUDGET.older.turns + 20)
    try {
      const read = vi.fn(async (_peer: unknown, { before, limit }: { before?: number; limit?: number }) => ({
        turns: [], offset: before === undefined ? 0 : before, totalTurns: 60, hasOlder: true,
        snapshot: 'snap', source: 'indexed_archive' as const, completeness: 'partial' as const, limit
      }))
      const deps = authoritySubscribeDeps(() => serviceOf(read) as never, () => ['/tmp/中文工作区'])
      const first = deps.readRemoteFirstPage!
      await first('peer', session, 'turns', undefined, undefined)
      expect(read.mock.calls[0]?.[1]).toMatchObject({ limit: HISTORY_PAGE_BUDGET.first.turns })

      await first('peer', session, 'turns', undefined, 'd6:h50')
      expect(read.mock.calls[1]?.[1]).toMatchObject({ limit: HISTORY_PAGE_BUDGET.older.turns, before: 50 })
    } finally { sink.close() }
  })

  it('continues a history page from the offset it served, not from a projected turn count', async () => {
    // 20 projected turns, 60 history turns: counting the projection below a cursor would answer 20
    // and serve the turns between 20 and 50 again.
    const { sink, session } = projectionWithTurns(20)
    try {
      const read = vi.fn(async (_peer: unknown, { before }: { before?: number }) => ({
        turns: [], offset: before === undefined ? 0 : before, totalTurns: 60, hasOlder: true,
        snapshot: 'snap', source: 'indexed_archive' as const, completeness: 'partial' as const
      }))
      const deps = authoritySubscribeDeps(() => serviceOf(read) as never, () => ['/tmp/中文工作区'])
      const page = await deps.readRemoteFirstPage!('peer', session, 'turns', undefined, undefined)
      const detail: { nextCursor?: string } = {}
      applyServedPageCursor(detail, sink.handle.db, session.sessionKey, page!, true)
      expect(detail.nextCursor).toBe('d6:h0')
      await deps.readRemoteFirstPage!('peer', session, 'turns', undefined, detail.nextCursor)
      expect(read.mock.calls[1]?.[1]).toMatchObject({ before: 0 })
    } finally { sink.close() }
  })

  it('never maps a projection cursor onto the history list', async () => {
    const { sink, session } = projectionWithTurns(60)
    try {
      const readDesktop = vi.fn(async (_peer: unknown, _query: unknown) => ({ kind: 'history', history: {
        turns: [], hasOlder: true, source: 'trace_archive', status: 'available'
      } }))
      const service = { controller: { readHistoryTurnsPage: vi.fn(), readDesktop },
        authority: { grantScope: () => 'remote' as const }, hostId: 'host-1' }
      const deps = authoritySubscribeDeps(() => service as never, () => ['/tmp/中文工作区'])
      const page = await deps.readRemoteFirstPage!('peer', session, undefined, undefined, 'd6:41')
      // A projection ordinal cannot be turned into a history offset, so the read starts at the newest
      // page instead of answering a page the caller did not ask for.
      expect(readDesktop.mock.calls[0]?.[1]).not.toMatchObject({ before: expect.anything() })
      expect(page).toMatchObject({ kind: 'remoteHistory' })
      await deps.readRemoteFirstPage!('peer', session, undefined, undefined, 'd6:h40')
      expect(readDesktop.mock.calls[1]?.[1]).toMatchObject({ before: 40 })
    } finally { sink.close() }
  })
})
