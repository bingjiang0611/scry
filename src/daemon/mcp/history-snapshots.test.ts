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

  it('keeps the latest snapshot readable when a run registers twice', () => {
    const store = createHistorySnapshotStore()
    const router = createHistorySnapshotRouter(store)
    for (const snapshotId of ['first', 'second']) {
      expect(router.keep('ps', { runId: 'r', snapshotId, items: items(2) })).toBe(true)
    }
    expect(store.get('r')?.snapshotId).toBe('second')
    router.release('ps')
    expect(store.get('r')).toBeUndefined()
  })

  it('fails closed for a run without items and never guesses', () => {
    const store = createHistorySnapshotStore()
    const log: string[] = []
    const router = createHistorySnapshotRouter(store, (line) => log.push(line))
    expect(router.keep('ps-1', { runId: 'run-0', snapshotId: 'snap-0', items: [] })).toBe(false)
    expect(store.get('run-0')).toBeUndefined()
    expect(log).toEqual([])
  })

  it('fails closed instead of answering a partial snapshot', () => {
    const store = createHistorySnapshotStore()
    const log: string[] = []
    const router = createHistorySnapshotRouter(store, (line) => log.push(line))
    // Duplicate refs make the reader reject the whole snapshot; a run must not answer half of it.
    const shared = items(1)[0]
    expect(router.keep('ps-1', { runId: 'run-x', snapshotId: 'snap-x', items: [shared, shared] })).toBe(false)
    expect(store.get('run-x')).toBeUndefined()
    expect(log).toEqual(['daemon.mcp-history unavailable run=run-x Error'])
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
