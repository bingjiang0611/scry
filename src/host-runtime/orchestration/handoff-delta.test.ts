import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EventSink } from './event-sink'
import { handoffCoverageRecord, planHandoffDelta } from './handoff-delta'
import { ORCHESTRATION_SCHEMA_VERSION } from './schema'

const turn = (ordinal: number, bytes = 100) => ({ ordinal, bytes })

// F: incremental handoff. The cursor is what makes "only the delta" possible; without it every
// Provider switch re-sent the whole conversation or gave up.

describe('F: incremental handoff planning', () => {
  it('hands over only the turns after the recorded cursor', () => {
    const delta = planHandoffDelta({ syncedThrough: 2, turns: [turn(1), turn(2), turn(3), turn(4)], envelopeBytes: 10 })
    expect(delta.selected.map((item) => item.ordinal)).toEqual([3, 4])
    expect(delta.omitted).toEqual([])
    expect(delta.truncation).toBe('none')
    expect(delta.fromOrdinal).toBe(2)
  })

  it('advances the cursor to the last turn it actually carried', () => {
    const delta = planHandoffDelta({ syncedThrough: 1, turns: [turn(1), turn(2), turn(3)], envelopeBytes: 0 })
    expect(delta.nextSyncedThrough).toBe(3)
    // A session that already holds everything advances nothing and sends nothing.
    const caughtUp = planHandoffDelta({ syncedThrough: 3, turns: [turn(1), turn(2), turn(3)], envelopeBytes: 0 })
    expect(caughtUp.selected).toEqual([])
    expect(caughtUp.nextSyncedThrough).toBe(3)
  })

  it('cuts at the first turn that does not fit and records the truncation', () => {
    const delta = planHandoffDelta({
      syncedThrough: null,
      turns: [turn(1, 100), turn(2, 100), turn(3, 100), turn(4, 100)],
      envelopeBytes: 20,
      budgetBytes: 250
    })
    expect(delta.selected.map((item) => item.ordinal)).toEqual([1, 2])
    expect(delta.omitted.map((item) => item.ordinal)).toEqual([3, 4])
    expect(delta.truncation).toBe('budget')
    expect(delta.nextSyncedThrough).toBe(2)
    const record = handoffCoverageRecord({ sessionKey: 'native:x', delta, wholeHistory: false })
    expect(record).toMatchObject({ fromOrdinal: 0, throughOrdinal: 2, selectedTurns: 2, omittedTurns: 2, truncation: 'budget' })
  })

  it('hands over the whole visible history when there is no cursor', () => {
    const delta = planHandoffDelta({ syncedThrough: null, turns: [turn(1), turn(2)], envelopeBytes: 0 })
    expect(delta.selected.map((item) => item.ordinal)).toEqual([1, 2])
    expect(delta.fromOrdinal).toBe(0)
    expect(handoffCoverageRecord({ sessionKey: 'native:x', delta, wholeHistory: true }))
      .toMatchObject({ wholeHistory: true, selectedTurns: 2 })
  })
})

describe('F: the cursor lives on the Provider session row', () => {
  it('adds the column with a migration and reads NULL as "no cursor"', () => {
    const userData = mkdtempSync(join(tmpdir(), 'scry-f-cursor-'))
    const sink = EventSink.open({ userDataDir: userData })
    try {
      expect(sink.handle.db.pragma('user_version', { simple: true })).toBe(ORCHESTRATION_SCHEMA_VERSION)
      const columns = sink.handle.db.prepare('PRAGMA table_info(orch_provider_session)').all() as Array<{ name: string }>
      expect(columns.map((column) => column.name)).toContain('synced_through_ordinal')
      // A row written before the column existed stays NULL: unknown is not zero.
      sink.handle.db.prepare(
        "INSERT INTO orch_provider_session (key, provider, session_key, opened_at, last_used_at) VALUES ('k', 'pi', 's', 1, 1)"
      ).run()
      const row = sink.handle.db
        .prepare("SELECT synced_through_ordinal AS synced FROM orch_provider_session WHERE key = 'k'")
        .get() as { synced: number | null }
      expect(row.synced).toBeNull()
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })
})
