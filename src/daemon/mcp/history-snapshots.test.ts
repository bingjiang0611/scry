import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createHistorySnapshotStore } from './groups/history'
import { createHistorySnapshotRouter } from './history-snapshots'
import type { HistoryReaderItem } from '../../main/conversation-history-reader'

const items = (count: number): HistoryReaderItem[] =>
  Array.from({ length: count }, (_, index) => {
    const text = `line ${index + 1}`
    return {
      ref: {
        runId: 'r1',
        itemId: index % 2 === 0 ? 'user' : 'assistant',
        contentHash: createHash('sha256').update(text).digest('hex')
      },
      text
    }
  })

describe('history snapshots per Provider session', () => {
  it('replaces the previous run so a second turn answers from its own snapshot', () => {
    const store = createHistorySnapshotStore()
    const log: string[] = []
    const router = createHistorySnapshotRouter(store, (line) => log.push(line))
    expect(router.keep('ps-1', { runId: 'run-1', snapshotId: 'snap-1', items: items(2) })).toBe(true)
    expect(log).toEqual([])
    expect(router.keep('ps-1', { runId: 'run-2', snapshotId: 'snap-2', items: items(3) })).toBe(true)
    expect(store.get('run-1')).toBeUndefined()
    expect(store.get('run-2')?.snapshotId).toBe('snap-2')
  })

  it('fails closed for a run without items and never guesses', () => {
    const store = createHistorySnapshotStore()
    const log: string[] = []
    const router = createHistorySnapshotRouter(store, (line) => log.push(line))
    expect(router.keep('ps-1', { runId: 'run-0', snapshotId: 'snap-0', items: [] })).toBe(false)
    expect(store.get('run-0')).toBeUndefined()
    expect(log).toEqual([])
  })

  it('drops every run of a released Provider session', () => {
    const store = createHistorySnapshotStore()
    const router = createHistorySnapshotRouter(store)
    router.keep('ps-1', { runId: 'run-1', snapshotId: 'snap-1', items: items(2) })
    router.release('ps-1')
    expect(store.get('run-1')).toBeUndefined()
    expect(router.keep('ps-1', { runId: 'run-2', snapshotId: 'snap-2', items: items(2) })).toBe(true)
  })
})
